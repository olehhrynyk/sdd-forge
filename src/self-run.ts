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

/** Whether a run on the framework itself may start. `ok` for every other project. */
export function checkFrameworkSelfRunSafety(rootDir: string, opts: { baseBranch?: string; frameworkRoot?: string } = {}): SelfRunSafety {
  const frameworkRoot = path.resolve(opts.frameworkRoot ?? FRAMEWORK_ROOT);
  if (!isFrameworkSelfRun(rootDir, frameworkRoot)) return { isSelfRun: false, ok: true, problems: [] };
  const problems: string[] = [];
  const place = placeOf(frameworkRoot)!;
  if (place.gitDir !== place.commonDir) problems.push(`It was started from the worktree ${frameworkRoot}, so a changed version would build and judge itself. Start it from the shared checkout.`);

  let base = "main";
  try {
    base = (Bun.YAML.parse(fs.readFileSync(path.join(frameworkRoot, ".sdd/config.yaml"), "utf8")) as SddConfig).factory?.vcs?.base_branch ?? base;
  } catch (err) {
    problems.push(`${frameworkRoot}/.sdd/config.yaml cannot be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  const branch = git(frameworkRoot, "branch", "--show-current");
  if (branch.stdout !== base) problems.push(`The shared checkout is on '${branch.stdout || "no branch"}' and not on '${base}'.`);
  if (opts.baseBranch !== undefined && opts.baseBranch !== base) problems.push(`Changes to the framework start from '${base}' and go back there, so --base ${opts.baseBranch} is not possible.`);

  const status = git(frameworkRoot, "status", "--porcelain", "-uall", "--no-renames", "--", ...FRAMEWORK_PATHS);
  if (!status.ok) problems.push(`Git could not say whether the shared checkout has changes: ${status.stderr.split("\n")[0]}`);
  else if (status.stdout) {
    const files = status.stdout.split("\n").map((line) => line.trim().replace(/^\S+\s+/, ""));
    problems.push(`The shared checkout has uncommitted changes, so what runs is not what '${base}' has: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}. Commit them on a branch of their own first.`);
  }
  return { isSelfRun: true, ok: problems.length === 0, problems };
}

/** One text for the person who started it, or null when it may start. */
export function whySelfRunIsRefused(rootDir: string, opts: { baseBranch?: string; frameworkRoot?: string } = {}): string | null {
  const { problems } = checkFrameworkSelfRunSafety(rootDir, opts);
  return problems.length > 0 ? `The Factory cannot work on SDD Forge itself like this:\n${problems.map((p) => `  - ${p}`).join("\n")}` : null;
}

/**
 * The tools that check a change, when they must not come from the change: always for the framework itself, and elsewhere when
 * the change has another `test_runner` than the commit it started from. Undefined when those in the folder are the right ones,
 * also when they are uncommitted settings of the person.
 */
export function trustedTools(
  rootDir: string,
  opts: { baseRef: string; callerRootDir: string; selfRunRoot?: string },
): { manifest: ToolsManifest | null; from: string } | undefined {
  if (opts.selfRunRoot) return { manifest: loadToolsManifest(opts.selfRunRoot), from: "the shared checkout" };
  const own = path.join(rootDir, ".sdd/tools.yaml");
  const now = fs.existsSync(own) ? fs.readFileSync(own, "utf8") : null;
  const persons = path.join(opts.callerRootDir, ".sdd/tools.yaml");
  if (path.resolve(rootDir) !== path.resolve(opts.callerRootDir) && fs.existsSync(persons) && fs.readFileSync(persons, "utf8") === now) return undefined;
  const base = git(rootDir, "merge-base", opts.baseRef, "HEAD");
  if (!base.ok) return undefined; // Without a commit there is nothing else to go by
  const before = readFileAt(rootDir, base.stdout, ".sdd/tools.yaml");
  if (before === null || before === now) return undefined;
  const manifest = parseToolsManifest(before);
  const runner = manifest?.capabilities?.test_runner;
  if (!runner || JSON.stringify(runner) === JSON.stringify(loadToolsManifest(rootDir)?.capabilities?.test_runner)) return undefined;
  return { manifest, from: `the commit ${base.stdout.slice(0, 8)}, because this change has another one` };
}
