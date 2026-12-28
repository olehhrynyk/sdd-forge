import fs from "node:fs";
import path from "node:path";
import { FRAMEWORK_ROOT } from "./framework.ts";
import { readFileAt } from "./guardrails.ts";
import { runCommand } from "./run-command.ts";
import { loadToolsManifest, parseToolsManifest, type ToolsManifest } from "./tools-runner.ts";
import type { SddConfig } from "./types.ts";

/**
 * The Factory on the repository of SDD Forge itself (`--root .`). There an agent changes the program that starts it, checks its
 * work and asks for approval. So a run always comes from the shared checkout on the base branch, and what decides whether the
 * change is good comes from there too: the changed version never builds or judges itself.
 */

/** What makes the running Factory what it is. */
const FRAMEWORK_PATHS = ["src", "skills", "adapters", "schemas", "scripts", ".sdd/config.yaml", ".sdd/tools.yaml", ".sdd/constitution.md"];

/** Inside a Git hook these name the repository of the hook. */
const OWN_REPOSITORY = { GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_COMMON_DIR: undefined };

function git(dir: string, ...args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const proc = runCommand(["git", ...args], { cwd: dir, env: { ...process.env, ...OWN_REPOSITORY } });
  return { ok: proc.exitCode === 0, stdout: proc.stdout.toString().trim(), stderr: proc.stderr.toString().trim() };
}

function placeOf(dir: string): { gitDir: string; commonDir: string; prefix: string } | null {
  if (!fs.existsSync(dir)) return null;
  const res = git(dir, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-prefix");
  if (!res.ok) return null;
  const [gitDir, commonDir, prefix = ""] = res.stdout.split(/\r?\n/);
  return { gitDir: fs.realpathSync(gitDir), commonDir: fs.realpathSync(commonDir), prefix };
}

/** Whether `rootDir` is the framework that runs right now, in this checkout or in another one, and not a data product in it. */
export function isFrameworkSelfRun(rootDir: string, frameworkRoot = FRAMEWORK_ROOT): boolean {
  const [target, framework] = [placeOf(rootDir), placeOf(frameworkRoot)];
  return target !== null && framework !== null && framework.prefix === "" && target.prefix === "" && target.commonDir === framework.commonDir;
}

export interface SelfRunSafety {
  isSelfRun: boolean;
  ok: boolean;
  problems: string[];
}

/**
 * Resolves the canonical trusted base branch and commit SHA of the framework repository independently of the
 * currently checked-out branch's mutable `.sdd/config.yaml` (so a feature branch cannot declare itself the base).
 */
export function resolveTrustedFrameworkBase(frameworkRoot = FRAMEWORK_ROOT): { ok: true; branch: string; sha: string } | { ok: false; error: string } {
  const root = path.resolve(frameworkRoot);
  let branch: string | null = null;
  const originHead = git(root, "symbolic-ref", "--short", "refs/remotes/origin/HEAD");
  if (originHead.ok && originHead.stdout) {
    const slash = originHead.stdout.indexOf("/");
    branch = slash > 0 ? originHead.stdout.slice(slash + 1) : originHead.stdout;
  } else {
    for (const candidate of ["main", "master", "trunk"]) {
      if (git(root, "rev-parse", "-q", "--verify", `refs/heads/${candidate}^{commit}`).ok) {
        branch = candidate;
        break;
      }
    }
  }
  if (!branch) {
    return { ok: false, error: "cannot determine the trusted base branch (neither origin/HEAD nor local 'main'/'master'/'trunk' exists)." };
  }
  const shaRes = git(root, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`);
  if (!shaRes.ok || !shaRes.stdout) {
    return { ok: false, error: `the trusted base branch '${branch}' has no local commit.` };
  }
  const baseConfigRaw = readFileAt(root, shaRes.stdout, ".sdd/config.yaml");
  if (baseConfigRaw !== null) {
    try {
      const configured = (Bun.YAML.parse(baseConfigRaw) as SddConfig)?.factory?.vcs?.base_branch;
      if (configured && configured !== branch) {
        return { ok: false, error: `trusted base '${branch}' configures factory.vcs.base_branch='${configured}', which does not match '${branch}'.` };
      }
    } catch (err) {
      return { ok: false, error: `.sdd/config.yaml at '${branch}' cannot be parsed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  return { ok: true, branch, sha: shaRes.stdout };
}

/** Whether a run on the framework itself may start. `ok` for every other project. */
export function checkFrameworkSelfRunSafety(rootDir: string, opts: { baseBranch?: string; frameworkRoot?: string } = {}): SelfRunSafety {
  const frameworkRoot = path.resolve(opts.frameworkRoot ?? FRAMEWORK_ROOT);
  if (!isFrameworkSelfRun(rootDir, frameworkRoot)) return { isSelfRun: false, ok: true, problems: [] };
  const problems: string[] = [];
  const place = placeOf(frameworkRoot)!;
  if (place.gitDir !== place.commonDir) problems.push(`It was started from the worktree ${frameworkRoot}, so a changed version would build and judge itself. Start it from the shared checkout.`);

  const trusted = resolveTrustedFrameworkBase(frameworkRoot);
  const baseLabel = trusted.ok ? `'${trusted.branch}'` : "the base branch";
  if (!trusted.ok) {
    problems.push(`Cannot establish trusted base branch: ${trusted.error}`);
  } else {
    const base = trusted.branch;
    const branch = git(frameworkRoot, "branch", "--show-current");
    if (branch.stdout !== base) problems.push(`The shared checkout is on '${branch.stdout || "no branch"}' and not on '${base}'.`);
    if (opts.baseBranch !== undefined && opts.baseBranch !== base) problems.push(`Changes to the framework start from '${base}' and go back there, so --base ${opts.baseBranch} is not possible.`);
    const head = git(frameworkRoot, "rev-parse", "--verify", "HEAD^{commit}");
    if (!head.ok || head.stdout !== trusted.sha) {
      problems.push(`The shared checkout HEAD does not match trusted base '${base}'.`);
    }
    // Also verify on-disk .sdd/config.yaml was not altered to declare another base branch
    try {
      const diskBase = (Bun.YAML.parse(fs.readFileSync(path.join(frameworkRoot, ".sdd/config.yaml"), "utf8")) as SddConfig)?.factory?.vcs?.base_branch;
      if (diskBase && diskBase !== base) {
        problems.push(`${frameworkRoot}/.sdd/config.yaml sets base_branch='${diskBase}', which does not match trusted base '${base}'.`);
      }
    } catch (err) {
      problems.push(`${frameworkRoot}/.sdd/config.yaml cannot be read: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const status = git(frameworkRoot, "status", "--porcelain", "-uall", "--no-renames", "--", ...FRAMEWORK_PATHS);
  if (!status.ok) problems.push(`Git could not say whether the shared checkout has changes: ${status.stderr.split("\n")[0]}`);
  else if (status.stdout) {
    const files = status.stdout.split("\n").map((line) => line.trim().replace(/^\S+\s+/, ""));
    problems.push(`The shared checkout has uncommitted changes, so what runs is not what ${baseLabel} has: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}. Commit them on a branch of their own first.`);
  }
  return { isSelfRun: true, ok: problems.length === 0, problems };
}

/** One text for the person who started it, or null when it may start. */
export function whySelfRunIsRefused(rootDir: string, opts: { baseBranch?: string; frameworkRoot?: string } = {}): string | null {
  const { problems } = checkFrameworkSelfRunSafety(rootDir, opts);
  return problems.length > 0 ? `The Factory cannot work on SDD Forge itself like this:\n${problems.map((p) => `  - ${p}`).join("\n")}` : null;
}

const PINNED_TOOL_CAPABILITIES = ["worktree_setup", "test_runner", "full_check"] as const;

/**
 * The tools that prepare and check a change, when they must not come from the candidate: always pinned to the immutable
 * trusted base commit for the framework itself, and elsewhere whenever the candidate changes `worktree_setup`, `test_runner`,
 * or `full_check` relative to its base commit.
 */
export function trustedTools(
  rootDir: string,
  opts: { baseRef: string; callerRootDir: string; selfRunRoot?: string },
): { manifest: ToolsManifest | null; from: string } | undefined {
  if (opts.selfRunRoot) {
    const trusted = resolveTrustedFrameworkBase(opts.selfRunRoot);
    if (!trusted.ok) return { manifest: null, from: `unavailable trusted base (${trusted.error})` };
    const raw = readFileAt(opts.selfRunRoot, trusted.sha, ".sdd/tools.yaml");
    return { manifest: raw !== null ? parseToolsManifest(raw) : null, from: `the shared checkout (immutable base commit ${trusted.sha.slice(0, 8)})` };
  }
  const own = path.join(rootDir, ".sdd/tools.yaml");
  const now = fs.existsSync(own) ? fs.readFileSync(own, "utf8") : null;
  const persons = path.join(opts.callerRootDir, ".sdd/tools.yaml");
  if (path.resolve(rootDir) !== path.resolve(opts.callerRootDir) && fs.existsSync(persons) && fs.readFileSync(persons, "utf8") === now) return undefined;
  const base = git(rootDir, "merge-base", opts.baseRef, "HEAD");
  if (!base.ok) return undefined; // Without a commit there is nothing else to go by
  const before = readFileAt(rootDir, base.stdout, ".sdd/tools.yaml");
  if (before === null || before === now) return undefined;
  const manifest = parseToolsManifest(before);
  const current = loadToolsManifest(rootDir);
  const changed = PINNED_TOOL_CAPABILITIES.some(
    (cap) => JSON.stringify(manifest?.capabilities?.[cap] ?? null) !== JSON.stringify(current?.capabilities?.[cap] ?? null),
  );
  if (!changed) return undefined;
  return { manifest, from: `the commit ${base.stdout.slice(0, 8)}, because this change modifies .sdd/tools.yaml` };
}
