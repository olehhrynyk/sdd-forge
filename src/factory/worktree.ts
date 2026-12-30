import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FRAMEWORK_ROOT } from "../framework.ts";
import { TRUTH_MAP, truthMapPointers } from "../goal/truth-map.ts";
import { findTrackedPrivateReconcilePaths, isPrivateReconcileFile, PRIVATE_RECONCILE_GLOBS } from "../reconcile/privacy.ts";
import { runCommand } from "../run-command.ts";
import { isFrameworkSelfRun, trustedTools } from "../self-run.ts";
import type { SddConfig } from "../types.ts";
import {
  acquireConcurrencySlot,
  atomicWriteFileSync,
  resolveRepoStateDir,
  resolveWorktreesDir,
  withFileLockSync,
  type ConcurrencySlotHandle,
} from "./concurrency.ts";
import type { ContainedExecutionContext } from "../sandbox/contained.ts";
import { type AffectedRun, runToolCapability, type ToolsManifest } from "../tools-runner.ts";
import { RunError } from "./problems.ts";
import type { DiffFileChange } from "./scope-guard.ts";
import { listUncommittedFactoryFiles, stashFactoryChanges, unstageHeldFiles } from "./user-changes.ts";

export type TaskWorktree = {
  taskId: string;
  /** Project working directory inside the worktree (equals worktreeRoot for standalone repos, or worktreeRoot/<relSubdir> in monorepos). */
  workDir: string;
} & (
  | { isolated: false; worktreeRoot?: never; branchName?: never; baseSha?: never; baseTreeSha?: never }
  | {
      isolated: true;
      worktreeRoot: string;
      branchName: string;
      /** The checkout point stays fixed even if the worker commits or other tasks merge first. */
      baseSha: string;
      baseTreeSha: string;
    }
);

export interface InitiativeWorktree {
  initiativeId: string;
  isolated: boolean;
  workDir: string;
  worktreeRoot?: string;
  branchName?: string;
  baseBranch?: string;
  leaseHandle?: ConcurrencySlotHandle;
  /** Made just now, as opposed to left by a run that paused. */
  isNew?: boolean;
  /** Files the person changed without committing them, and which this run uses all the same. */
  uncommitted?: { requirements: string[]; settings: string[] };
}

/** What describes the change: it becomes part of it. */
export const REQUIREMENT_PATHS = ["inputs", ".sdd/tickets"];
/** What steers the run: used, but left to the person to commit. */
export const SETTING_PATHS = [".sdd/config.yaml", ".sdd/tools.yaml", ".sdd/constitution.md", TRUTH_MAP, ".sdd/glossary.md", ".sdd/skills.yaml", ".sdd/skills"];

/** State of an initiative, its audit trail and its pull request: the Factory writes them and commits them in every round. */
export const isFactoryRecord = (file: string): boolean => /^\.sdd\/(audit\/|prs\/|(initiatives\/[^/]+\/)?context\.yaml$)/.test(file);
const isSetting = (file: string): boolean => SETTING_PATHS.some((p) => file === p || file.startsWith(`${p}/`));

/** The worktree is made from the last commit. People edit a brief or a setting, start a run and expect it to count. */
function bringUncommitted(rootDir: string, workDir: string, paths: string[], branch: string): string[] {
  if (paths.length === 0) return [];
  const list = (args: string[]) => runGit([...args, "-z", "--", ...paths.map((p) => `:(literal)${p}`)], rootDir).stdout.split("\0").filter(Boolean);
  // What an earlier start of this run took along may have been changed there since
  const files = [...new Set([...list(["diff", "--name-only", "--relative", "HEAD"]), ...list(["ls-files", "--others", "--exclude-standard"])])]
    .filter((file) => !isPrivateReconcileFile(file, path.join(rootDir, file)) && !isRecordedOn(rootDir, file, branch));
  for (const file of files) {
    const target = path.join(workDir, file);
    if (!fs.existsSync(path.join(rootDir, file))) fs.rmSync(target, { force: true });
    else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(rootDir, file), target);
    }
  }
  return files;
}

const isDirty = (rootDir: string, file: string): boolean => runGit(["status", "--porcelain", "--", file], rootDir).stdout !== "";

function runGit(args: string[], cwd: string, env?: NodeJS.ProcessEnv): { ok: boolean; stdout: string; stderr: string } {
  const proc = runCommand(["git", ...args], { cwd, env });
  return {
    ok: proc.exitCode === 0,
    stdout: new TextDecoder().decode(proc.stdout).trim(),
    stderr: new TextDecoder().decode(proc.stderr).trim(),
  };
}

function checkedGit(args: string[], cwd: string, env?: NodeJS.ProcessEnv): string {
  const result = runGit(args, cwd, env);
  if (!result.ok) throw new RunError("environment", `git ${args.join(" ")} failed in ${cwd}: ${result.stderr}`);
  return result.stdout;
}

export function slugifyBranchPart(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || "change";
}

/** The branch the change of an initiative is made on. */
export const initiativeBranch = (config: SddConfig | undefined, initiativeId: string): string =>
  `${config?.factory?.vcs?.branch_prefix ?? "sdd/"}${slugifyBranchPart(initiativeId)}`;

/** The folder a branch is checked out in, if any. */
export function folderOfBranch(rootDir: string, branch: string): string | undefined {
  const entry = runGit(["worktree", "list", "--porcelain"], rootDir)
    .stdout.split(/\r?\n\r?\n/)
    .find((w) => w.split(/\r?\n/).includes(`branch refs/heads/${branch}`));
  return entry && /^worktree (.+)$/m.exec(entry)?.[1];
}

/** This project in the folder where `branch` is checked out, if that is another folder. */
export function projectOnBranch(rootDir: string, branch: string): string | undefined {
  const folder = folderOfBranch(rootDir, branch);
  const project = folder && path.join(folder, runGit(["rev-parse", "--show-prefix"], rootDir).stdout);
  return project && fs.existsSync(project) && fs.realpathSync(project) !== fs.realpathSync(rootDir) ? project : undefined;
}

/** This project in Git's main/primary working tree when `rootDir` is a linked worktree, or undefined. */
export function mainCheckoutOf(rootDir: string): string | undefined {
  const list = runGit(["worktree", "list", "--porcelain"], rootDir);
  if (!list.ok) return undefined;
  const first = list.stdout.split(/\r?\n\r?\n/)[0] ?? "";
  const primaryRoot = /^worktree (.+)$/m.exec(first)?.[1];
  if (!primaryRoot) return undefined;
  const prefix = runGit(["rev-parse", "--show-prefix"], rootDir).stdout;
  const project = path.join(primaryRoot, prefix);
  if (!fs.existsSync(project)) return undefined;
  try {
    return fs.realpathSync(project) !== fs.realpathSync(rootDir) ? project : undefined;
  } catch {
    return undefined;
  }
}

export const currentBranch = (rootDir: string): string => runGit(["branch", "--show-current"], rootDir).stdout;

/** Whether a branch has a commit with exactly this version of a file (or without it, when it is deleted here). */
export function isRecordedOn(rootDir: string, file: string, branch: string): boolean {
  const version = fs.existsSync(path.join(rootDir, file)) ? runGit(["hash-object", file], rootDir).stdout : null;
  // One line per commit: `:<mode> <mode> <version before> <version after> <status>\t<file>`
  return runGit(["log", "--format=", "--raw", "--no-abbrev", "--no-renames", `HEAD..${branch}`, "--", `:(literal)${file}`], rootDir)
    .stdout.split(/\r?\n/)
    .map((line) => line.split(" ")[3])
    .some((recorded) => recorded && (version ? recorded === version : /^0+$/.test(recorded)));
}

/**
 * A new folder has only what git has. Installs the rest, and returns what went wrong. Without `env` it gets the environment of
 * this program. `contained`: in a container, which has no network, and never here.
 */
export async function prepareWorktree(
  rootDir: string,
  workDir: string,
  onEvent?: (msg: string) => void,
  opts: {
    env?: Record<string, string>;
    contained?: ContainedExecutionContext | null;
    scratchTop?: string;
    baseRef?: string;
    selfRunRoot?: string;
    manifest?: ToolsManifest | null;
  } = {},
): Promise<string | null> {
  const selfRunRoot = opts.selfRunRoot ?? (isFrameworkSelfRun(rootDir) ? FRAMEWORK_ROOT : undefined);
  const pinned = opts.manifest === undefined
    ? trustedTools(workDir, { baseRef: opts.baseRef ?? "main", callerRootDir: rootDir, selfRunRoot })
    : undefined;
  const effectiveManifest = opts.manifest !== undefined ? opts.manifest : pinned?.manifest;
  const setup = await runToolCapability(workDir, "worktree_setup", {
    timeoutMs: 10 * 60_000,
    ...opts,
    ...(opts.scratchTop ? { stateRootDir: rootDir } : {}),
    ...(effectiveManifest !== undefined ? { manifest: effectiveManifest } : {}),
  });
  if (setup.ran) {
    if (!setup.ok) return `'${setup.command}' (worktree_setup in .sdd/tools.yaml) failed in the new folder: ${setup.outputTail}`;
    onEvent?.(`[ISOLATION] Ran '${setup.command}' in the new folder.`);
  } else if (fs.existsSync(path.join(rootDir, "node_modules")) && !fs.existsSync(path.join(workDir, "node_modules"))) {
    onEvent?.("[ISOLATION] The new folder has no node_modules. If the tests need it, add worktree_setup (for example `npm ci`) to .sdd/tools.yaml.");
  }
  return null;
}

function hasGitFolder(dir: string): boolean {
  return fs.existsSync(path.join(dir, ".git")) || (path.dirname(dir) !== dir && hasGitFolder(path.dirname(dir)));
}

/**
 * Whether there is something to make a worktree from. After a "no" the Factory works in the person's own folder and
 * switches its branch, so a git that fails is asked again, and an error if it keeps failing.
 */
export function isGitRepoWithCommit(rootDir: string): boolean {
  let failure = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) Bun.sleepSync(100);
    const top = runGit(["rev-parse", "--is-inside-work-tree"], rootDir);
    if (top.ok && top.stdout !== "true") return false;
    if (!top.ok && !hasGitFolder(path.resolve(rootDir))) return false;
    if (top.ok && runGit(["rev-parse", "--verify", "HEAD"], rootDir).ok) return true;
    failure = top.ok ? "" : top.stderr || "it failed without a message";
  }
  if (failure) throw new RunError("environment", `git does not answer in ${rootDir}: ${failure}`);
  return false; // No commit yet
}

/**
 * Creates an isolated git worktree + branch for a concurrent DAG task worker.
 * Falls back cleanly to the shared rootDir when worktree_isolation is disabled
 * or the directory is not a git repository with an initial commit.
 */
export function createTaskWorktree(
  rootDir: string,
  runId: string,
  taskId: string,
  enableWorktrees: boolean,
): TaskWorktree {
  if (!enableWorktrees || !isGitRepoWithCommit(rootDir)) {
    return { taskId, isolated: false, workDir: rootDir };
  }

  const slug = `${runId}-${taskId}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  const branchName = `sdd-factory/${slug}`;
  const baseSha = checkedGit(["rev-parse", "--verify", "HEAD"], rootDir);
  const trackedPrivate = findTrackedPrivateReconcilePaths(rootDir, baseSha);
  if (trackedPrivate.length > 0) {
    throw new RunError("local-changes", `Refusing to create agent worktree from commit ${baseSha.slice(0, 10)}: tracked private reconciliation file(s) present (${trackedPrivate.slice(0, 5).join(", ")}). Remove them from Git first.`);
  }
  const baseTreeSha = checkedGit(["rev-parse", `${baseSha}^{tree}`], rootDir);
  const worktreeRoot = fs.mkdtempSync(path.join(resolveWorktreesDir(), `sdd-wt-${slug}-`));
  const gitLock = path.join(resolveRepoStateDir(rootDir), "locks", "git-worktree.lock");

  try {
    withFileLockSync(
      gitLock,
      () => checkedGit(["worktree", "add", "-b", branchName, worktreeRoot, baseSha], rootDir),
      { owner: `task-wt:${taskId}` },
    );
  } catch (err) {
    fs.rmSync(worktreeRoot, { recursive: true, force: true });
    throw err;
  }

  return {
    taskId,
    isolated: true,
    workDir: resolveWorkDirInWorktree(rootDir, worktreeRoot),
    worktreeRoot,
    branchName,
    baseSha,
    baseTreeSha,
  };
}

/** Freeze the entire checkout without staging anything in the worker's own index. */
export function captureWorktreeTreeSha(workDir: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index") };
    checkedGit(["read-tree", "HEAD"], workDir, env);
    checkedGit(["add", "-A"], workDir, env);
    checkedGit(["reset", "-q", "--", ...PRIVATE_RECONCILE_GLOBS], workDir, env); // Reviewers read this tree, and it gets merged
    const top = checkedGit(["rev-parse", "--show-toplevel"], workDir);
    const staged = checkedGit(["ls-files", "-z"], top, env).split("\0").filter(Boolean);
    const privateFiles = staged.filter((rel) => isPrivateReconcileFile(rel, path.join(top, rel)));
    if (privateFiles.length > 0) {
      checkedGit(["rm", "--cached", "--ignore-unmatch", "-q", "--", ...privateFiles], top, env);
    }
    return checkedGit(["write-tree"], workDir, env);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Keep both sides of renames and paths outside a monorepo project visible to the scope guard. */
export function listWorktreeChangesFromBase(
  workDir: string,
  baseSha: string,
  treeSha = captureWorktreeTreeSha(workDir),
): DiffFileChange[] {
  const top = checkedGit(["rev-parse", "--show-toplevel"], workDir);
  const project = fs.realpathSync(workDir);
  const fields = checkedGit(
    ["diff-tree", "-r", "--no-commit-id", "--name-status", "--no-renames", "-z", baseSha, treeSha, "--"],
    top,
  ).split("\0");
  const changes: DiffFileChange[] = [];
  for (let i = 0; i < fields.length - 1; i += 2) {
    changes.push({
      path: path.relative(project, path.join(top, fields[i + 1])).replaceAll(path.sep, "/"),
      kind: fields[i] === "A" ? "added" : fields[i] === "D" ? "deleted" : "modified",
    });
  }
  return changes;
}

/** The files of a checkout at one moment, committed or not. Null when git cannot tell. */
export function rememberFiles(rootDir: string): { commitSha: string; treeSha: string } | null {
  try {
    return { commitSha: checkedGit(["rev-parse", "--verify", "HEAD"], rootDir), treeSha: captureWorktreeTreeSha(rootDir) };
  } catch {
    return null;
  }
}

/** What `runToolCapability` needs to test only what changed since then. Undefined when that cannot be told, so that everything is tested. */
export function affectedSince(rootDir: string, before: ReturnType<typeof rememberFiles>): AffectedRun | undefined {
  if (!before) return undefined;
  try {
    const changedFiles = listWorktreeChangesFromBase(rootDir, before.treeSha).map((change) => change.path).filter((file) => !isFactoryRecord(file));
    return { changedFiles, baseSha: before.commitSha, noE2e: true };
  } catch {
    return undefined;
  }
}

/** Integrate exactly the tree that passed the audit, regardless of the worker's commit history. */
export function mergeTaskWorktree(
  rootDir: string,
  wt: TaskWorktree,
  opts?: { expectedTreeSha?: string },
): { merged: boolean; commitSha?: string; emptyDiff?: boolean } {
  if (!wt.isolated) return { merged: false };

  const treeSha = opts?.expectedTreeSha ?? captureWorktreeTreeSha(wt.workDir);
  if (treeSha === wt.baseTreeSha) return { merged: false, emptyDiff: true };

  const sha = checkedGit(
    [
      "-c",
      "user.name=SDD Factory Worker",
      "-c",
      "user.email=sdd-factory@local",
      "commit-tree",
      treeSha,
      "-p",
      wt.baseSha,
      "-m",
      `sdd-factory(${wt.taskId}): implement vertical slice`,
    ],
    wt.workDir,
  );
  checkedGit(["update-ref", `refs/heads/${wt.branchName}`, sha], wt.workDir);

  // Stash any dirty orchestrator metadata (e.g., .sdd/audit/*.tsv or .sdd/context.yaml) on parent before merging
  // (never the person's own uncommitted files: a conflicting restore below ends in `stash drop`)
  unstageHeldFiles(rootDir);
  const parentDirty = runGit(["status", "--porcelain", "--untracked-files=no"], rootDir).stdout;
  const stashed = Boolean(parentDirty) && stashFactoryChanges(rootDir, `sdd-factory-pre-merge-${wt.taskId}`);

  const merge = runGit(
    [
      "-c",
      "user.name=SDD Factory",
      "-c",
      "user.email=sdd-factory@local",
      "merge",
      "--no-ff",
      "--no-edit",
      sha,
    ],
    rootDir,
  );
  if (!merge.ok) {
    runGit(["merge", "--abort"], rootDir);
    if (stashed) runGit(["stash", "pop"], rootDir);
    throw new RunError("tasks-collided", `Merge conflict integrating worktree ${wt.taskId} (${wt.branchName}): ${merge.stderr}`);
  }

  if (stashed) {
    const pop = runGit(["stash", "pop"], rootDir);
    if (!pop.ok) {
      // Auto-resolve append-only audit TSV conflict by preserving both sides without conflict markers
      const unmerged = runGit(["diff", "--name-only", "--diff-filter=U"], rootDir).stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const topRes = runGit(["rev-parse", "--show-toplevel"], rootDir);
      const repoRoot = topRes.ok && topRes.stdout ? topRes.stdout : rootDir;
      for (const rel of unmerged) {
        if (rel.endsWith(".tsv")) {
          const full = path.join(repoRoot, rel);
          if (fs.existsSync(full)) {
            const cleaned = fs
              .readFileSync(full, "utf8")
              .split("\n")
              .filter((line) => !/^(<<<<<<<|=======|>>>>>>>)/.test(line))
              .join("\n");
            fs.writeFileSync(full, cleaned, "utf8");
            runGit(["add", rel], repoRoot);
          }
        }
      }
      runGit(["stash", "drop"], rootDir);
    }
  }

  return { merged: true, commitSha: sha };
}

/**
 * Tears down the temporary git worktree and deletes its ephemeral branch.
 */
export function cleanupTaskWorktree(rootDir: string, wt: TaskWorktree): void {
  if (!wt.isolated) return;
  const targetRoot = wt.worktreeRoot;
  const gitLock = path.join(resolveRepoStateDir(rootDir), "locks", "git-worktree.lock");
  withFileLockSync(
    gitLock,
    () => {
      runGit(["worktree", "remove", "--force", targetRoot], rootDir);
      if (fs.existsSync(targetRoot)) {
        fs.rmSync(targetRoot, { recursive: true, force: true });
      }
      runGit(["branch", "-D", wt.branchName], rootDir);
    },
    { owner: `task-wt-cleanup:${wt.taskId}` },
  );
}

function copyTreeIfMissingOrNewer(srcDir: string, destDir: string, overwrite = false): void {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".tmp.") || entry.name === ".runtime" || entry.name === "worktrees") continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeIfMissingOrNewer(srcPath, destPath, overwrite);
    } else if (entry.isFile()) {
      if (overwrite || !fs.existsSync(destPath)) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        atomicWriteFileSync(destPath, fs.readFileSync(srcPath, "utf8"));
      }
    }
  }
}

function resolveWorkDirInWorktree(rootDir: string, worktreeRoot: string): string {
  const topRes = runGit(["rev-parse", "--show-toplevel"], rootDir);
  if (topRes.ok && topRes.stdout) {
    const rel = path.relative(fs.realpathSync(topRes.stdout), fs.realpathSync(rootDir));
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      const candidate = path.join(worktreeRoot, rel);
      fs.mkdirSync(candidate, { recursive: true });
      return candidate;
    }
  }
  return worktreeRoot;
}

/**
 * Acquires an exclusive per-initiative lease and dedicated whole-run git worktree so
 * Stages 0-6, VCS stage commits, Stage 4 sub-worktrees, and scope-guard audits execute
 * in complete isolation without mutating the user's primary `rootDir` checkout.
 * Explicitly seeds untracked `.sdd/` state into the worktree so gitignored/untracked
 * initiative contexts and specs stay isolated across concurrent runs.
 */
export async function acquireInitiativeWorktree(opts: {
  rootDir: string;
  initiativeId: string;
  runId: string;
  baseBranch?: string;
  branchPrefix?: string;
  contextRelPath?: string;
  /** Its other records that people add to in rootDir, such as the pull request with their approval. */
  recordFiles?: string[];
  enableWorktrees?: boolean;
  leaseTimeoutMs?: number;
  /**
   * Which uncommitted files describe the change. A small fix is described by its record alone, a named initiative by the
   * requirements, and the project's main initiative by everything the Factory works with. Default: requirements.
   */
  takeAlong?: "nothing" | "requirements" | "everything";
}): Promise<InitiativeWorktree> {
  const slug = opts.initiativeId.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "") || "default";
  const stateDir = resolveRepoStateDir(opts.rootDir);
  const initLeaseDir = path.join(stateDir, "locks", `initiative-${slug}`);
  const leaseHandle = await acquireConcurrencySlot(initLeaseDir, 1, {
    owner: `initiative:${opts.initiativeId}`,
    runId: opts.runId,
    timeoutMs: opts.leaseTimeoutMs ?? 5_000,
    ttlMs: 90_000,
  });

  if (opts.enableWorktrees === false || !isGitRepoWithCommit(opts.rootDir)) {
    return {
      initiativeId: opts.initiativeId,
      isolated: false,
      workDir: opts.rootDir,
      leaseHandle,
    };
  }

  try {
    const baseCandidate = opts.baseBranch ?? "main";
    const baseExists = runGit(["rev-parse", "--verify", `refs/heads/${baseCandidate}`], opts.rootDir).ok;
    const baseBranch = baseExists ? baseCandidate : runGit(["branch", "--show-current"], opts.rootDir).stdout || "HEAD";
    const branchName = `${opts.branchPrefix ?? "sdd/"}${slugifyBranchPart(opts.initiativeId)}`;
    const repoHash = crypto.createHash("sha256").update(fs.realpathSync(opts.rootDir)).digest("hex").slice(0, 8);
    let worktreeRoot = path.join(resolveWorktreesDir(), `sdd-init-${repoHash}-${slug}`);
    let isNew = false;
    const gitLock = path.join(stateDir, "locks", "git-worktree.lock");

    withFileLockSync(
      gitLock,
      () => {
        runGit(["worktree", "prune"], opts.rootDir);
        // An earlier version kept these folders elsewhere, and SDD_GLOBAL_STATE_DIR can move them
        const usedBy = folderOfBranch(opts.rootDir, branchName);
        if (usedBy && path.basename(usedBy).startsWith("sdd-init-")) worktreeRoot = usedBy;
        else if (usedBy) throw new RunError("local-changes", `'${branchName}' is checked out in ${usedBy}. Switch to another branch there first: git switch ${baseBranch}`);
        // The folder may be left over from an earlier clone at this path, which git no longer knows about
        const alreadyExists =
          fs.existsSync(path.join(worktreeRoot, ".git")) && runGit(["rev-parse", "--git-dir"], worktreeRoot).ok;
        if (!alreadyExists) {
          if (fs.existsSync(worktreeRoot)) {
            fs.rmSync(worktreeRoot, { recursive: true, force: true });
          }
          const branchExists = runGit(["rev-parse", "--verify", `refs/heads/${branchName}`], opts.rootDir).ok;
          const targetRef = branchExists ? `refs/heads/${branchName}` : baseBranch;
          const trackedPrivate = findTrackedPrivateReconcilePaths(opts.rootDir, targetRef);
          if (trackedPrivate.length > 0) {
            throw new RunError("local-changes", `Refusing to create initiative worktree from '${targetRef}': tracked private reconciliation file(s) present (${trackedPrivate.slice(0, 5).join(", ")}). Remove them from Git first.`);
          }
          const addArgs = branchExists
            ? ["worktree", "add", worktreeRoot, branchName]
            : ["worktree", "add", "-b", branchName, worktreeRoot, baseBranch];
          const add = runGit(addArgs, opts.rootDir);
          if (!add.ok) {
            throw new RunError("environment", `Failed to create initiative worktree for '${opts.initiativeId}': ${add.stderr}`);
          }
          isNew = true;
        }
      },
      { owner: `init-wt:${opts.initiativeId}`, runId: opts.runId },
    );

    const workDir = resolveWorkDirInWorktree(opts.rootDir, worktreeRoot);

    // Seed untracked `.sdd/` files (config, constitution, tools, specs, skills, initiative context)
    // from rootDir into the worktree; always sync the active initiative context so human approvals
    // made via `factory resume --approve` on rootDir propagate into the resumed worktree.
    const rootSdd = path.join(opts.rootDir, ".sdd");
    const wtSdd = path.join(workDir, ".sdd");
    // Copying reads and writes through symlinks. This file must neither bring in nor change anything outside
    for (const dir of [opts.rootDir, workDir]) if (fs.lstatSync(path.join(dir, TRUTH_MAP), { throwIfNoEntry: false })) truthMapPointers(dir);
    for (const staticFile of ["config.yaml", "constitution.md", path.basename(TRUTH_MAP), "glossary.md", "tools.yaml", "upstream.yaml"]) {
      const src = path.join(rootSdd, staticFile);
      const dst = path.join(wtSdd, staticFile);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        atomicWriteFileSync(dst, fs.readFileSync(src, "utf8"));
      }
    }
    copyTreeIfMissingOrNewer(path.join(rootSdd, "specs"), path.join(wtSdd, "specs"), false);
    copyTreeIfMissingOrNewer(path.join(rootSdd, "skills"), path.join(wtSdd, "skills"), false);
    const describing = {
      nothing: () => [],
      requirements: () => REQUIREMENT_PATHS,
      everything: () => listUncommittedFactoryFiles(opts.rootDir).filter((f) => !isFactoryRecord(f) && !isSetting(f)),
    };
    const uncommitted = {
      requirements: bringUncommitted(opts.rootDir, workDir, describing[opts.takeAlong ?? "requirements"](), branchName),
      settings: bringUncommitted(opts.rootDir, workDir, SETTING_PATHS, branchName),
    };
    if (opts.contextRelPath) {
      const recordDir = path.dirname(opts.contextRelPath);
      if (recordDir !== ".sdd") copyTreeIfMissingOrNewer(path.join(opts.rootDir, recordDir), path.join(workDir, recordDir), false);
      // Newer in rootDir when someone approved a gate or answered a question there
      const bringIfNewer = (rel: string) => {
        const src = path.join(opts.rootDir, rel);
        const dst = path.join(workDir, rel);
        if (!fs.existsSync(src)) return;
        if ((isNew && isDirty(opts.rootDir, rel)) || !fs.existsSync(dst) || fs.statSync(src).mtimeMs > fs.statSync(dst).mtimeMs) {
          atomicWriteFileSync(dst, fs.readFileSync(src, "utf8"));
        }
      };
      bringIfNewer(opts.contextRelPath);
      for (const file of opts.recordFiles ?? []) bringIfNewer(file);
    }

    return {
      initiativeId: opts.initiativeId,
      isolated: true,
      workDir,
      worktreeRoot,
      branchName,
      baseBranch,
      leaseHandle,
      isNew,
      uncommitted,
    };
  } catch (err) {
    leaseHandle.release();
    throw err;
  }
}

/**
 * Atomically mirrors updated initiative context, audit packages/timelines, and PR ledgers
 * from an isolated initiative worktree back to `rootDir` so operators inspecting `rootDir`
 * via `factory status` / `factory inbox` / `pr list` see live state while `rootDir` stays on `main`.
 */
export function syncInitiativeStateToRoot(
  rootDir: string,
  initWt: InitiativeWorktree,
  contextRelPath: string,
  options: { onlyUncommitted?: boolean } = {},
): void {
  if (!initWt.isolated || path.resolve(initWt.workDir) === path.resolve(rootDir)) return;
  const committed = new Set(options.onlyUncommitted ? runGit(["ls-files", "--", ".sdd"], rootDir).stdout.split("\n") : []);
  const isCommitted = (file: string) => committed.has(path.relative(rootDir, file).replaceAll(path.sep, "/"));

  const srcCtx = path.join(initWt.workDir, contextRelPath);
  const dstCtx = path.join(rootDir, contextRelPath);
  if (fs.existsSync(srcCtx) && !isCommitted(dstCtx)) {
    atomicWriteFileSync(dstCtx, fs.readFileSync(srcCtx, "utf8"));
  }

  // Mirror initiative-scoped audit files (timelines, approval packages)
  const srcAudit = path.join(initWt.workDir, ".sdd/audit");
  const dstAudit = path.join(rootDir, ".sdd/audit");
  if (fs.existsSync(srcAudit)) {
    fs.mkdirSync(dstAudit, { recursive: true });
    for (const name of fs.readdirSync(srcAudit)) {
      if (
        name.startsWith("factory-timeline") ||
        name.startsWith("approval-package") ||
        name.startsWith("typed-reconcile")
      ) {
        const s = path.join(srcAudit, name);
        const d = path.join(dstAudit, name);
        if (fs.statSync(s).isFile() && !isCommitted(d)) {
          atomicWriteFileSync(d, fs.readFileSync(s, "utf8"));
        }
      }
    }
  }

  // Mirror local PR ledgers (.sdd/prs/PR-*.yaml/.md)
  const srcPrs = path.join(initWt.workDir, ".sdd/prs");
  const dstPrs = path.join(rootDir, ".sdd/prs");
  if (fs.existsSync(srcPrs)) {
    fs.mkdirSync(dstPrs, { recursive: true });
    for (const name of fs.readdirSync(srcPrs)) {
      if (/^PR-\d+\.(yaml|md)$/.test(name)) {
        // Merging already committed the final ledger here; a copy would differ only in its timestamp
        const ledger = path.join(dstPrs, name.replace(/\.md$/, ".yaml"));
        if (fs.existsSync(ledger) && /^status: "?merged"?$/m.test(fs.readFileSync(ledger, "utf8"))) continue;
        const s = path.join(srcPrs, name);
        const d = path.join(dstPrs, name);
        if (fs.statSync(s).isFile()) {
          atomicWriteFileSync(d, fs.readFileSync(s, "utf8"));
        }
      }
    }
  }
}

/**
 * Releases the initiative lease and optionally tears down the initiative worktree
 * (keep worktree when paused at a human gate; remove on terminal completion).
 */
export function releaseInitiativeWorktree(
  rootDir: string,
  initWt: InitiativeWorktree,
  opts?: { removeWorktree?: boolean },
): void {
  try {
    if (initWt.isolated && opts?.removeWorktree && initWt.worktreeRoot) {
      const gitLock = path.join(resolveRepoStateDir(rootDir), "locks", "git-worktree.lock");
      withFileLockSync(
        gitLock,
        () => {
          runGit(["worktree", "remove", "--force", initWt.worktreeRoot!], rootDir);
          if (fs.existsSync(initWt.worktreeRoot!)) {
            fs.rmSync(initWt.worktreeRoot!, { recursive: true, force: true });
          }
          runGit(["worktree", "prune"], rootDir);
        },
        { owner: `init-wt-cleanup:${initWt.initiativeId}` },
      );
    }
  } finally {
    initWt.leaseHandle?.release();
  }
}
