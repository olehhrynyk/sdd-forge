import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRepoStateDir, resolveWorktreesDir, withFileLockSync } from "../factory/concurrency.ts";
import { RunError, type ProblemCode } from "../factory/problems.ts";
import { isImmutableGovernancePath, matchesAllowedOutputPath } from "../factory/scope-guard.ts";
import { runCommand } from "../run-command.ts";
import { checkCandidateAlreadyMerged } from "./delivery.ts";
import { installWorktreeLocalExcludes } from "./engines/direct-fix.ts";
import { resolveConfinedNoSymlink } from "./spec.ts";
import type { GoalGroupRecord, GoalStatus } from "./types.ts";

/**
 * A lane is the folder and the branch of a group that is built next to others. This file has what lanes do with git and
 * what is decided about them; the coordinator decides when, and keeps the goal's database.
 */

export function runGit(args: string[], cwd: string, env?: Record<string, string | undefined>): { ok: boolean; stdout: string; stderr: string } {
  const proc = runCommand(["git", ...args], { cwd, env });
  return {
    ok: proc.exitCode === 0,
    stdout: new TextDecoder().decode(proc.stdout).trim(),
    stderr: new TextDecoder().decode(proc.stderr).trim(),
  };
}

function git(cwd: string, ...args: string[]): string {
  const result = runGit(args, cwd);
  if (!result.ok) throw new RunError("environment", `git ${args[0]} failed in ${cwd}: ${result.stderr}`);
  return result.stdout;
}

export const headOf = (workDir: string): string => git(workDir, "rev-parse", "--verify", "HEAD");
export const tipOf = (cwd: string, branchName: string): string | null => runGit(["rev-parse", "--verify", "--quiet", `refs/heads/${branchName}`], cwd).stdout || null;
export const commitExists = (cwd: string, sha: string): boolean => runGit(["cat-file", "-e", `${sha}^{commit}`], cwd).ok;
/** False also when git does not have `sha` any more. */
export const isIn = (cwd: string, sha: string | null | undefined, ref: string): boolean =>
  Boolean(sha) && commitExists(cwd, sha!) && checkCandidateAlreadyMerged({ rootDir: cwd, candidateSha: sha!, baseRef: ref });

/**
 * Validates that `workDir` is a git worktree belonging to the exact same repository as `rootDir`
 * and is checked out on `expectedBranch`, BEFORE any destructive recovery or reset runs.
 */
export function assertOwnedGoalWorktree(
  rootDir: string,
  workDir: string,
  expectedBranch: string,
): void {
  if (!fs.existsSync(workDir)) {
    throw new RunError("environment", `Goal worktree directory does not exist: ${workDir}`);
  }
  const rootCommon = runGit(["rev-parse", "--git-common-dir"], rootDir);
  const wtCommon = runGit(["rev-parse", "--git-common-dir"], workDir);
  if (!rootCommon.ok || !wtCommon.ok) {
    throw new RunError("environment", `Cannot verify git repository ownership for goal worktree '${workDir}'.`);
  }
  const realRootCommon = fs.realpathSync(path.resolve(rootDir, rootCommon.stdout));
  const realWtCommon = fs.realpathSync(path.resolve(workDir, wtCommon.stdout));
  if (realRootCommon !== realWtCommon) {
    throw new RunError(
      "environment",
      `Refused operation on '${workDir}': worktree belongs to a different git repository than '${rootDir}'.`,
    );
  }
  const branch = runGit(["branch", "--show-current"], workDir);
  if (!branch.ok || branch.stdout !== expectedBranch) {
    throw new RunError(
      "environment",
      `Goal worktree branch mismatch: expected '${expectedBranch}', found '${branch.stdout || "(detached)"}'.`,
    );
  }
}

/** The project's folder in a worktree: the top of it, or a folder in a repository with several projects. */
export function projectDirIn(rootDir: string, worktreeRoot: string): string {
  const relSubdir = path.relative(fs.realpathSync(git(rootDir, "rev-parse", "--show-toplevel")), fs.realpathSync(rootDir));
  if (!relSubdir || relSubdir.startsWith("..") || path.isAbsolute(relSubdir)) return fs.realpathSync(worktreeRoot);
  const sub = resolveConfinedNoSymlink(worktreeRoot, relSubdir, "goal worktree subdir");
  fs.mkdirSync(sub, { recursive: true });
  return sub;
}

// --- Folders and branches ---------------------------------------------------------------------------------------------

export interface Lane {
  worktreeDir: string;
  branchName: string;
}

const LANES = "goal-groups";

/** Git cannot have `goal/<id>` and `goal/<id>/...` at the same time, so lanes have a prefix of their own. */
export function newLane(goalId: string, runId: string, groupId: string, groupHash: string): Lane {
  const name = `${groupId}-${groupHash.slice(0, 6)}`;
  return {
    branchName: `${LANES}/${goalId.replace(/[^a-z0-9._-]+/gi, "-")}/${name}`,
    // The folder of worktrees is shared by all repositories of this computer, and two of them can have the same goal
    worktreeDir: path.join(resolveWorktreesDir(), LANES, runId, name),
  };
}

export const laneOf = ({ worktreeDir, branchName }: Pick<GoalGroupRecord, "worktreeDir" | "branchName">): Lane | null =>
  worktreeDir && branchName ? { worktreeDir, branchName } : null;

/** `git worktree add` and `remove` write the same files of the repository. Factory takes this lock for its tasks too. */
const withWorktreeLock = <T>(rootDir: string, fn: () => T): T =>
  withFileLockSync(path.join(resolveRepoStateDir(rootDir), "locks", "git-worktree.lock"), fn, { owner: LANES });

/** Opens the lane, and makes what is missing of it: the folder from the branch, and the branch from `startSha`. Returns the project's folder in it. */
export function openLane(rootDir: string, { worktreeDir, branchName }: Lane, startSha: string): string {
  withWorktreeLock(rootDir, () => {
    if (fs.existsSync(path.join(worktreeDir, ".git"))) return assertOwnedGoalWorktree(rootDir, worktreeDir, branchName);
    fs.rmSync(worktreeDir, { recursive: true, force: true }); // Left by a `git worktree add` that was interrupted
    runGit(["worktree", "prune"], rootDir); // Git keeps a branch reserved for a folder that is gone
    const from = tipOf(rootDir, branchName) ? [worktreeDir, branchName] : ["-b", branchName, worktreeDir, startSha];
    const add = runGit(["worktree", "add", ...from], rootDir);
    if (!add.ok) throw new RunError("environment", `Failed to create the worktree '${worktreeDir}' of a group: ${add.stderr}`);
  });
  const workDir = projectDirIn(rootDir, worktreeDir);
  installWorktreeLocalExcludes(workDir);
  return workDir;
}

/** Removes the folder and the branch. What is gone already is no error. */
export function removeLane(rootDir: string, { worktreeDir, branchName }: Lane): void {
  if (!branchName.startsWith(`${LANES}/`) || !worktreeDir.split(path.sep).includes(LANES)) {
    throw new RunError("environment", `Refused to remove '${worktreeDir}' and '${branchName}': they are not the folder and the branch of a group.`);
  }
  withWorktreeLock(rootDir, () => {
    runGit(["worktree", "remove", "--force", worktreeDir], rootDir);
    fs.rmSync(worktreeDir, { recursive: true, force: true });
    runGit(["worktree", "prune"], rootDir);
    runGit(["branch", "-D", branchName], rootDir);
  });
}

// --- What a lane may change -------------------------------------------------------------------------------------------

export interface LaneScope {
  /** Its records are the only files in `.sdd/` that a lane may change. */
  initiativeId: string;
  /** Approved for the group. */
  outputPaths: string[];
  /** The pinned checkers. */
  protectedPaths: string[];
}

/** What Factory writes about this one group. Everything else in `.sdd/` steers the runs or belongs to somebody else. */
const isOwnRecord = (file: string, initiativeId: string): boolean =>
  [
    `.sdd/initiatives/${initiativeId}/context.yaml`,
    `.sdd/initiatives/${initiativeId}/spec.md`,
    `.sdd/audit/${initiativeId}.tsv`,
    ".sdd/audit/resolved-issues.jsonl",
    ".sdd/audit/factory-runs.tsv",
  ].includes(file);

/** What differs between two trees, one text per file: `:<mode> <mode> <blob> <blob> <status>`. Paths count from the project, so other projects of the repository begin with `../`. */
function changesBetween(workDir: string, from: string, to: string): Map<string, string> {
  const project = git(workDir, "rev-parse", "--show-prefix");
  const fields = git(workDir, "diff-tree", "-r", "--raw", "--no-renames", "--no-abbrev", "-z", from, to).split("\0");
  const changes = new Map<string, string>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const file = fields[i + 1];
    changes.set(file.startsWith(project) ? file.slice(project.length) : path.posix.relative(project, file), fields[i]);
  }
  return changes;
}

/** Why a file must not come into the goal's branch, for each one of which that is so. */
function refusedChanges(changes: Map<string, string>, { initiativeId, outputPaths, protectedPaths }: LaneScope): string[] {
  return [...changes].flatMap(([file, change]) => {
    const mode = change.split(" ")[1];
    if (mode === "120000") return [`'${file}' is a symlink (mode 120000)`];
    if (mode === "160000") return [`'${file}' is another repository (mode 160000)`];
    if (isImmutableGovernancePath(file, protectedPaths)) return [`'${file}' is protected`];
    if (isOwnRecord(file, initiativeId) || (!file.startsWith("../") && matchesAllowedOutputPath(file, outputPaths))) return [];
    return [`'${file}' is not in the output_paths of the group`];
  });
}

/** Whether a lane went from one commit to another only by checkpoints of the coordinator, which have nothing but the records of the group. */
export const onlyCheckpointsBetween = (workDir: string, from: string, to: string, initiativeId: string): boolean =>
  isIn(workDir, from, to) &&
  git(workDir, "log", "--format=%ce", `${from}..${to}`).split("\n").every((committer) => committer === "sdd-goal@local") &&
  [...changesBetween(workDir, from, to)].every(([file, change]) => isOwnRecord(file, initiativeId) && /^(?:100644|000000)$/.test(change.split(" ")[1]));

// --- Into the goal's branch -------------------------------------------------------------------------------------------

export type GroupMerge = { ok: true; commitSha: string; treeSha: string } | { ok: false; detail: string; /** No merge by hand helps, because the group did what it may not. */ outOfScope?: boolean };

const some = (items: string[]): string => `${items.slice(0, 10).join(", ")}${items.length > 10 ? `, and ${items.length - 10} more` : ""}`;

/**
 * Makes the commit that brings a group into the goal's branch, and touches neither a branch nor a folder. Refused when
 * anything between the group's base and its head is out of its scope, whoever committed it; when git cannot merge it; and
 * when the merge would change anything that the group did not: git guesses, for example, that a new file belongs into a
 * folder that somebody else renamed.
 */
export function mergeGroup(opts: { workDir: string; goalHead: string; baseSha: string; groupHead: string; message: string; scope: LaneScope }): GroupMerge {
  const { workDir, goalHead, baseSha, groupHead, message, scope } = opts;
  const wanted = changesBetween(workDir, baseSha, groupHead);
  const refused = refusedChanges(wanted, scope);
  if (refused.length > 0) return { ok: false, outOfScope: true, detail: `its branch has changes that the group may not make: ${some(refused)}` };
  const merged = runGit(["merge-tree", "--write-tree", "-X", "no-renames", goalHead, groupHead], workDir);
  const treeSha = merged.stdout.split(/\r?\n/, 1)[0];
  if (!merged.ok || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(treeSha)) {
    return { ok: false, detail: `merge conflict: ${[merged.stderr, merged.stdout.split(/\r?\n/).slice(1).join("\n").trim()].filter(Boolean).join("\n").slice(0, 1_500) || "git merge-tree returned no tree"}` };
  }
  const got = changesBetween(workDir, goalHead, treeSha);
  const refusedMerge = refusedChanges(got, scope);
  if (refusedMerge.length > 0) return { ok: false, outOfScope: true, detail: `the merge has changes that the group may not make: ${some(refusedMerge)}` };
  const unexpected = [...new Set([...wanted.keys(), ...got.keys()])].filter((file) => !isOwnRecord(file, scope.initiativeId) && wanted.get(file) !== got.get(file));
  if (unexpected.length > 0) return { ok: false, detail: `the merge would not be exactly what the group changed: ${some(unexpected)}` };
  const commitSha = git(
    workDir, "-c", "user.name=SDD Goal Coordinator", "-c", "user.email=sdd-goal@local",
    "commit-tree", treeSha, "-p", goalHead, "-p", groupHead, "-m", message,
  );
  return { ok: true, commitSha, treeSha };
}

/** Moves the goal's branch and then its folder. A crash in between is why the coordinator writes down an intent first. */
export function advanceBranch(workDir: string, branchName: string, commitSha: string, oldSha: string): { ok: boolean; detail: string } {
  const moved = runGit(["update-ref", `refs/heads/${branchName}`, commitSha, oldSha], workDir);
  if (!moved.ok) return { ok: false, detail: moved.stderr };
  git(workDir, "reset", "--hard", commitSha);
  return { ok: true, detail: "" };
}

/** What became of an integration that was interrupted, by the commit the goal's branch is at now. */
export function integrationState(workDir: string, tip: string, intent: { oldHeadSha: string; groupHeadSha: string; expectedTreeSha: string }): "merged" | "not_merged" | "unclear" {
  if (tip === intent.oldHeadSha) return "not_merged";
  const parents = git(workDir, "show", "-s", "--format=%P", tip);
  return parents === `${intent.oldHeadSha} ${intent.groupHeadSha}` && git(workDir, "rev-parse", `${tip}^{tree}`) === intent.expectedTreeSha ? "merged" : "unclear";
}

/** The whole output of git. `git` above takes the white space at the end away, which a patch needs. */
function exactOutput(cwd: string, args: string[], env?: Record<string, string | undefined>): string {
  const proc = runCommand(["git", ...args], { cwd, env });
  if (proc.exitCode !== 0) throw new RunError("environment", `git ${args[0]} failed in ${cwd}: ${proc.stderr.toString().trim()}`);
  return proc.stdout.toString();
}

/** Runs `work` with an index of its own, so the one of the folder stays as it is. A new index knows no file yet, so git reads all of them. */
function withFreshIndex<T>(workDir: string, commit: string, work: (gitWithIndex: (...args: string[]) => string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-lane-index-"));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index") };
  try {
    const run = (...args: string[]): string => exactOutput(workDir, args, env);
    run("read-tree", commit);
    return work(run);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const listed = (zeroSeparated: string): string[] => zeroSeparated.split("\0").filter(Boolean);

/**
 * What somebody changed in the goal's folder after a merge moved its branch from `oldSha` to `tipSha`. A crash can come
 * before or in the middle of `reset --hard`, so files that are still as in `oldSha` are no change, unless the index shows
 * that the reset was finished. Null when there is nothing to keep, or else a patch against `tipSha`.
 */
export function editsSinceMerge(worktreeDir: string, oldSha: string, tipSha: string): { files: string[]; patch: string } | null {
  const differsFrom = (sha: string): string[] =>
    withFreshIndex(worktreeDir, sha, (run) => [...listed(run("diff", "--name-only", "--no-renames", "-z")), ...listed(run("ls-files", "--others", "--exclude-standard", "-z"))]);
  const stagedSince = (sha: string): string[] => listed(git(worktreeDir, "diff", "--cached", "--name-only", "--no-renames", "-z", sha));
  const both = (a: string[], b: string[]): string[] => a.filter((file) => b.includes(file));

  const stagedOnTip = stagedSince(tipSha);
  const onDisk = stagedOnTip.length === 0 ? differsFrom(tipSha) : both(differsFrom(tipSha), differsFrom(oldSha));
  const staged = stagedOnTip.length === 0 ? [] : both(stagedOnTip, stagedSince(oldSha));
  const files = [...new Set([...onDisk, ...staged])].sort();
  if (files.length === 0) return null;
  const only = (names: string[]): string[] => ["--binary", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", tipSha, "--", ...names.map((f) => `:(top,literal)${f}`)];
  const { tree, patch } = withFreshIndex(worktreeDir, tipSha, (run) => {
    run("add", "-A", "--", ":/");
    return { tree: run("write-tree").trim(), patch: onDisk.length === 0 ? "" : run("diff", "--cached", ...only(onDisk)) };
  });
  const stagedPatch = staged.length === 0 ? "" : `# Staged:\n${exactOutput(worktreeDir, ["diff", "--cached", ...only(staged)])}`;
  const header = [`# Changed in ${worktreeDir} after ${tipSha}: ${files.join(", ")}`, `# The files as they were: git show ${tree}:<file>`];
  return { files, patch: `${header.join("\n")}\n${patch}${stagedPatch}` };
}

// --- A checkout for tests ---------------------------------------------------------------------------------------------

/** A folder with exactly `commitSha` and no branch, for as long as `work` takes. One that a killed run left is replaced. */
export async function withDetachedCheckout<T>(rootDir: string, runId: string, name: string, commitSha: string, work: (workDir: string) => Promise<T>): Promise<T> {
  const folder = path.join(resolveWorktreesDir(), LANES, runId, name);
  const remove = () => {
    runGit(["worktree", "remove", "--force", folder], rootDir);
    fs.rmSync(folder, { recursive: true, force: true });
    runGit(["worktree", "prune"], rootDir);
  };
  withWorktreeLock(rootDir, () => {
    remove();
    const add = runGit(["worktree", "add", "--detach", folder, commitSha], rootDir);
    if (!add.ok) throw new RunError("environment", `Failed to create the worktree '${folder}' for tests: ${add.stderr}`);
  });
  try {
    return await work(projectDirIn(rootDir, folder));
  } finally {
    withWorktreeLock(rootDir, remove);
  }
}

/**
 * Why a checkout is not exactly `commitSha` with `treeSha` any more. Null when it is. New files that git does not track are
 * no reason. The files are read again with a new index, because an index can be told to look away (`--assume-unchanged`).
 */
export function checkoutProblem(workDir: string, commitSha: string, treeSha: string): string | null {
  const head = runGit(["rev-parse", "--verify", "HEAD"], workDir).stdout;
  if (head !== commitSha) return `HEAD is ${head.slice(0, 8) || "gone"} and not ${commitSha.slice(0, 8)}`;
  if (runGit(["rev-parse", "HEAD^{tree}"], workDir).stdout !== treeSha) return `HEAD does not have the tree ${treeSha.slice(0, 8)}`;
  const status = runGit(["status", "--porcelain", "--untracked-files=no"], workDir);
  const changed = [
    ...listed(git(workDir, "diff", "--name-only", "-z")),
    ...listed(git(workDir, "diff", "--cached", "--name-only", "-z")),
    ...withFreshIndex(workDir, commitSha, (run) => listed(run("diff", "--name-only", "-z"))),
  ];
  if (changed.length > 0) return `files that git tracks were changed: ${some([...new Set(changed)])}`;
  return status.ok && status.stdout === "" ? null : `git status is not clean: ${status.stdout || status.stderr}`;
}

// --- What a batch ends with -------------------------------------------------------------------------------------------

export interface LaneHalt {
  groupId: string;
  status: GoalStatus;
  problemCode: ProblemCode;
  reason: string;
}

/** The first of these that any lane ended with is what the goal ends with, whichever lane was faster. */
const HALT_ORDER: GoalStatus[] = ["UNKNOWN_EFFECT", "ENVIRONMENT_FAILURE", "BUDGET_EXCEEDED", "PAUSED_VENDOR_LIMIT", "WAITING_FOR_HUMAN", "FAILED"];

const STATUS_OF_PROBLEM: Partial<Record<ProblemCode, GoalStatus>> = {
  "unknown-effect": "UNKNOWN_EFFECT",
  environment: "ENVIRONMENT_FAILURE",
  busy: "ENVIRONMENT_FAILURE",
  budget: "BUDGET_EXCEEDED",
  "vendor-limit": "PAUSED_VENDOR_LIMIT",
  "run-interrupted": "FAILED",
};

export function haltOfError(groupId: string, err: unknown): LaneHalt {
  const reason = err instanceof Error ? err.message : String(err);
  if (!(err instanceof RunError)) return { groupId, status: "FAILED", problemCode: "sdd-crashed", reason };
  return { groupId, status: STATUS_OF_PROBLEM[err.problem] ?? "WAITING_FOR_HUMAN", problemCode: err.problem, reason };
}

/** The one that the goal reports. A lane that stopped only because another one did is not the reason for anything. */
export function decisiveHalt(halts: LaneHalt[]): LaneHalt | null {
  const own = halts.filter((h) => h.problemCode !== "run-interrupted");
  const rank = ({ status }: LaneHalt) => (HALT_ORDER.includes(status) ? HALT_ORDER.indexOf(status) : HALT_ORDER.length);
  return (own.length > 0 ? own : halts).toSorted((a, b) => rank(a) - rank(b))[0] ?? null;
}

const BUDGET_POLL_MS = 1_000;

/** Wakes all lanes that wait for money, as soon as a call is over or a lane has ended and the shares are larger. */
export function budgetBell(): { ring: () => void; wait: (signal?: AbortSignal) => Promise<void> } {
  const waiting = new Set<() => void>();
  return {
    ring: () => {
      for (const wake of [...waiting]) wake();
    },
    wait: (signal) =>
      new Promise((resolve) => {
        const wake = () => {
          clearTimeout(poll);
          waiting.delete(wake);
          signal?.removeEventListener("abort", wake);
          resolve();
        };
        const poll = setTimeout(wake, BUDGET_POLL_MS); // To be sure
        waiting.add(wake);
        signal?.addEventListener("abort", wake, { once: true });
      }),
  };
}
