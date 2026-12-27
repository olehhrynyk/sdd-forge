import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveRepoStateDir, resolveWorktreesDir, withFileLockSync } from "../factory/concurrency.ts";
import {
  assertNoConflicts,
  assertOnBranch,
  exactOutput,
  type LeftoverPatch,
  listed,
  readInside,
  repositoriesIn,
  resetTo,
  saveLeftovers,
  some,
  statInside,
  WITHOUT_HOOKS,
  withFreshIndex,
} from "../factory/leftovers.ts";
import { RunError, type ProblemCode } from "../factory/problems.ts";
import { foldProtectedPath, isImmutableGovernancePath, matchesAllowedOutputPath } from "../factory/scope-guard.ts";
import { runCommand } from "../run-command.ts";
import { SpendLimitReached } from "../spend/limit.ts";
import { changesBetween, isOwnRecord } from "./branch-head.ts";
import { checkCandidateAlreadyMerged } from "./delivery.ts";
import { installWorktreeLocalExcludes } from "./engines/direct-fix.ts";
import { isDependencyFile } from "./plan.ts";
import { resolveConfinedNoSymlink } from "./spec.ts";
import { GlobalStopReached } from "./stop-clock.ts";
import type { GoalGroupRecord, GoalStatus } from "./types.ts";

export { editedBytes, ignoredInTheWay, leftoversAfterMerge } from "../factory/leftovers.ts";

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
const DELIVERIES = "goal-pr";
const inName = (goalId: string): string => goalId.replace(/[^a-z0-9._-]+/gi, "-");

/** Git cannot have `goal/<id>` and `goal/<id>/...` at the same time, so lanes have a prefix of their own. */
export function newLane(goalId: string, runId: string, groupId: string, groupHash: string): Lane {
  const name = `${groupId}-${groupHash.slice(0, 6)}`;
  return {
    branchName: `${LANES}/${inName(goalId)}/${name}`,
    // The folder of worktrees is shared by all repositories of this computer, and two of them can have the same goal
    worktreeDir: path.join(resolveWorktreesDir(), LANES, runId, name),
  };
}

/** Mode A: the branch a group is built on and published from, and its folder. Each `sdd goal reopen` is another attempt, with a branch of its own. */
export function newDeliveryLane(goalId: string, runId: string, groupId: string, groupHash: string, attempt = 0): Lane {
  const name = `${groupId}-${groupHash.slice(0, 6)}${attempt > 0 ? `-a${attempt}` : ""}`;
  return { branchName: `${DELIVERIES}/${inName(goalId)}/${name}`, worktreeDir: path.join(resolveWorktreesDir(), DELIVERIES, runId, name) };
}

/** Removes the folder of a lane and keeps its branch. Git refuses when something in it is in no commit, and then it stays. */
export function removeLaneFolder(rootDir: string, worktreeDir: string): void {
  withWorktreeLock(rootDir, () => void runGit([...WITHOUT_HOOKS, "worktree", "remove", worktreeDir], rootDir));
}

export const laneOf = ({ worktreeDir, branchName }: Pick<GoalGroupRecord, "worktreeDir" | "branchName">): Lane | null =>
  worktreeDir && branchName ? { worktreeDir, branchName } : null;

/** `git worktree add` and `remove` write the same files of the repository. Factory takes this lock for its tasks too. */
export const withWorktreeLock = <T>(rootDir: string, fn: () => T): T =>
  withFileLockSync(path.join(resolveRepoStateDir(rootDir), "locks", "git-worktree.lock"), fn, { owner: LANES });

/** Opens the lane, and makes what is missing of it: the folder from the branch, and the branch from `startSha`. Returns the project's folder in it. */
export function openLane(rootDir: string, { worktreeDir, branchName }: Lane, startSha: string): string {
  withWorktreeLock(rootDir, () => {
    if (isThere(worktreeDir)) {
      assertLaneFolder(rootDir, worktreeDir);
      return assertOwnedGoalWorktree(rootDir, worktreeDir, branchName);
    }
    runGit(["worktree", "prune"], rootDir); // Git keeps a branch reserved for a folder that is gone
    const from = tipOf(rootDir, branchName) ? [worktreeDir, branchName] : ["-b", branchName, worktreeDir, startSha];
    const add = runGit(["worktree", "add", ...from], rootDir);
    if (!add.ok) throw new RunError("environment", `Failed to create the worktree '${worktreeDir}' of a group: ${add.stderr}`);
  });
  const workDir = projectDirIn(rootDir, worktreeDir);
  installWorktreeLocalExcludes(workDir);
  return workDir;
}

/** An empty folder is what a `git worktree add` leaves that was interrupted. Git goes on with that one, and nothing is in it. */
const isThere = (worktreeDir: string): boolean => {
  const stat = fs.lstatSync(worktreeDir, { throwIfNoEntry: false });
  return stat !== undefined && !(stat.isDirectory() && fs.readdirSync(worktreeDir).length === 0);
};

/**
 * Throws unless a folder is a worktree of this repository, by what both of them say: its `.git` file names the entry that
 * the repository has about it, and that entry names the folder. Without that git cannot say what in it is in no commit.
 */
function assertLaneFolder(rootDir: string, worktreeDir: string): void {
  const refuse = (why: string): never => {
    throw new RunError("merge-refused", `${worktreeDir} is the folder of a group, but ${why}. So nobody can tell what in it is in no commit, and it was neither used nor removed. Keep what you need of it, remove it yourself, and resume.`);
  };
  const real = (file: string): string | null => {
    try {
      return fs.realpathSync(file);
    } catch {
      return null;
    }
  };
  if (!fs.lstatSync(worktreeDir).isDirectory()) refuse("it is no folder any more");
  const link = path.join(worktreeDir, ".git");
  if (!fs.lstatSync(link, { throwIfNoEntry: false })?.isFile()) refuse("its '.git' file is gone");
  const named = /^gitdir: (.+?)\r?\n?$/.exec(fs.readFileSync(link, "utf8"))?.[1];
  const entry = named ? real(path.resolve(worktreeDir, named)) : null;
  const common = runGit(["rev-parse", "--git-common-dir"], rootDir);
  if (!common.ok) throw new RunError("environment", `git rev-parse failed in ${rootDir}: ${common.stderr}`);
  if (!entry || path.dirname(entry) !== path.join(fs.realpathSync(path.resolve(rootDir, common.stdout)), "worktrees")) refuse("its '.git' file does not lead to this repository");
  const back = path.join(entry!, "gitdir");
  const folder = real(worktreeDir);
  if (!fs.existsSync(back) || real(path.resolve(entry!, fs.readFileSync(back, "utf8").trim())) !== path.join(folder!, ".git")) refuse("this repository has another folder for it");
  const inside = runGit(["rev-parse", "--is-inside-work-tree"], worktreeDir);
  const top = runGit(["rev-parse", "--show-toplevel"], worktreeDir);
  if (inside.stdout !== "true" || !top.ok || real(top.stdout) !== folder) refuse("git does not take it for a worktree");
}

/** Throws unless a lane's folder, when it is there, is one of this repository, on the lane's own branch and in no unfinished merge. Before the lane is merged or removed. */
export function assertLaneInPlace(rootDir: string, { worktreeDir, branchName }: Lane): void {
  if (!isThere(worktreeDir)) return;
  assertLaneFolder(rootDir, worktreeDir);
  assertOnBranch(worktreeDir, branchName);
  assertOwnedGoalWorktree(rootDir, worktreeDir, branchName);
  assertNoConflicts(worktreeDir);
}

/** A patch cannot keep a repository, and git says nothing about one in a folder that it ignores. */
function assertNoOtherRepository(worktreeDir: string): void {
  let found: string[];
  try {
    found = repositoriesIn(worktreeDir);
  } catch (err) {
    throw new RunError("merge-refused", `${worktreeDir} was not removed, because not all of it can be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (found.length > 0) throw new RunError("merge-refused", `${worktreeDir} was not removed, because there is another git repository in it: ${some(found)}. A patch cannot keep it. Move it away, and resume.`);
}

/**
 * Removes the folder and the branch. What is gone already is no error. `keep` gets what is in the folder and in no commit,
 * before anything is removed; without it such a folder is refused, as is one that somebody switched to another branch, one
 * that is not at `expectedTip`, and one that git does not know. Only git removes the folder, and only when nothing is in it
 * that a commit does not have. What git ignores goes with it, but no other repository.
 */
export function removeLane(rootDir: string, lane: Lane, keep?: (patch: LeftoverPatch) => void, expectedTip?: string): void {
  const { worktreeDir, branchName } = lane;
  if (!branchName.startsWith(`${LANES}/`) || !worktreeDir.split(path.sep).includes(LANES)) {
    throw new RunError("environment", `Refused to remove '${worktreeDir}' and '${branchName}': they are not the folder and the branch of a group.`);
  }
  withWorktreeLock(rootDir, () => {
    if (isThere(worktreeDir)) {
      const assertRemovable = () => {
        assertLaneInPlace(rootDir, lane);
        assertNoOtherRepository(worktreeDir);
      };
      assertRemovable();
      const at = { tipSha: expectedTip ?? headOf(worktreeDir), branch: branchName };
      const { clean, patches, unseen } = saveLeftovers(worktreeDir, { ...at, oldSha: at.tipSha }, (patch) => {
        if (!keep) throw new RunError("merge-refused", `${worktreeDir} was not removed, because it has changes that are in no commit: ${some(patch.files)}.`);
        keep(patch);
      });
      assertRemovable(); // Whoever was told about the patches can have used the folder
      if (!clean) resetTo(worktreeDir, at, unseen, patches);
      const removed = runGit([...WITHOUT_HOOKS, "worktree", "remove", worktreeDir], rootDir); // Not `--force`: so git looks for changes once more
      if (!removed.ok) throw new RunError("merge-refused", `${worktreeDir} was not removed, because git refused that: ${removed.stderr}`);
    }
    runGit(["worktree", "prune"], rootDir);
    runGit(["branch", "-D", branchName], rootDir);
  });
}

// --- What a lane may change -------------------------------------------------------------------------------------------

export interface LaneScope {
  /** Its records are the only files in `.sdd/` that a lane may change. */
  initiativeId: string;
  /** Repairs of the group have initiatives of their own. */
  repairInitiativeIds?: string[];
  /** Approved for the group. */
  outputPaths: string[];
  /** The group is delivered by itself, so it may change a manifest or lockfile that its `outputPaths` name in full. */
  mayChangeNamedDependencyFiles?: boolean;
  /** The pinned checkers. */
  protectedPaths: string[];
}

/**
 * Why a file must not come into the goal's branch, or into the pull request of the group, for each one of which that is so.
 * A wildcard of `output_paths` can also match a file that no group may change next to others, so the files themselves are
 * looked at.
 */
export function refusedChanges(changes: Map<string, string>, scope: LaneScope): string[] {
  const { initiativeId, repairInitiativeIds = [], outputPaths, protectedPaths, mayChangeNamedDependencyFiles } = scope;
  return [...changes].flatMap(([file, change]) => {
    const [before, after] = change.slice(1).split(" ");
    const was = (mode: string) => (after === mode ? "is" : "was");
    if ([before, after].includes("120000")) return [`'${file}' ${was("120000")} a symlink (mode 120000)`];
    if ([before, after].includes("160000")) return [`'${file}' ${was("160000")} another repository (mode 160000)`];
    if (isImmutableGovernancePath(file, protectedPaths)) return [`'${file}' is protected`];
    if ([initiativeId, ...repairInitiativeIds].some((id) => isOwnRecord(file, id))) return [];
    if (/(?:^|\/)\.sdd(?:\/|$)/.test(foldProtectedPath(file))) return [`'${file}' is in a folder of SDD records, and is not one of this group`];
    if (isDependencyFile(file) && !(mayChangeNamedDependencyFiles && outputPaths.includes(file))) return [`'${file}' is a manifest or a lockfile, and only a group that names it in its output_paths, and so is built alone, may change it`];
    if (!file.startsWith("../") && matchesAllowedOutputPath(file, outputPaths)) return [];
    return [`'${file}' is not in the output_paths of the group`];
  });
}

// --- Into the goal's branch -------------------------------------------------------------------------------------------

export type GroupMerge =
  | { ok: true; commitSha: string; treeSha: string }
  | {
      ok: false;
      detail: string;
      /** No merge by hand helps, because the group did what it may not. */
      outOfScope?: boolean;
      /** Both sides changed the same lines. Everything else that stops a merge is no question of what the code should be. */
      conflict?: boolean;
    };
/** The first line of `git merge-tree --write-tree`, which is there with a conflict too. Null when git failed otherwise. */
export const mergedTreeIn = (stdout: string): string | null => /^(?:[a-f0-9]{40}|[a-f0-9]{64})(?=\r?\n|$)/.exec(stdout)?.[0] ?? null;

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
  const treeSha = mergedTreeIn(merged.stdout);
  if (!merged.ok || !treeSha) {
    return { ok: false, conflict: !merged.ok && treeSha !== null, detail: `merge conflict: ${[merged.stderr, merged.stdout.split(/\r?\n/).slice(1).join("\n").trim()].filter(Boolean).join("\n").slice(0, 1_500) || "git merge-tree returned no tree"}` };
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

/**
 * Moves the goal's branch and then its folder. A crash in between is why the coordinator writes down an intent first. Throws
 * when the folder is on another branch, because `reset --hard` would move that one.
 */
export function advanceBranch(workDir: string, branchName: string, commitSha: string, oldSha: string): { ok: boolean; detail: string } {
  assertOnBranch(workDir, branchName);
  const moved = runGit(["update-ref", `refs/heads/${branchName}`, commitSha, oldSha], workDir);
  if (!moved.ok) return { ok: false, detail: moved.stderr };
  assertOnBranch(workDir, branchName); // Git may have run a hook
  assertNoConflicts(workDir);
  git(workDir, "reset", "--hard", commitSha);
  return { ok: true, detail: "" };
}

/** What became of an integration that was interrupted, by the commit the goal's branch is at now. */
export function integrationState(workDir: string, tip: string, intent: { oldHeadSha: string; groupHeadSha: string; expectedTreeSha: string }): "merged" | "not_merged" | "unclear" {
  if (tip === intent.oldHeadSha) return "not_merged";
  const parents = git(workDir, "show", "-s", "--format=%P", tip);
  return parents === `${intent.oldHeadSha} ${intent.groupHeadSha}` && git(workDir, "rev-parse", `${tip}^{tree}`) === intent.expectedTreeSha ? "merged" : "unclear";
}

// --- A checkout for tests ---------------------------------------------------------------------------------------------

/**
 * A folder with exactly `commitSha` and no branch, for as long as `work` takes. One that a killed run left is replaced. Hooks
 * of the project do not run when it is made, and it has all files, also when the person works with a sparse checkout.
 */
export async function withDetachedCheckout<T>(rootDir: string, runId: string, name: string, commitSha: string, work: (workDir: string) => Promise<T>): Promise<T> {
  const folder = path.join(resolveWorktreesDir(), LANES, runId, name);
  const remove = () => {
    runGit(["worktree", "remove", "--force", folder], rootDir);
    fs.rmSync(folder, { recursive: true, force: true });
    runGit(["worktree", "prune"], rootDir);
  };
  withWorktreeLock(rootDir, () => {
    remove();
    const add = runGit([...WITHOUT_HOOKS, "-c", "core.sparseCheckout=false", "worktree", "add", "--detach", folder, commitSha], rootDir);
    if (!add.ok) throw new RunError("environment", `Failed to create the worktree '${folder}' for tests: ${add.stderr}`);
  });
  try {
    return await work(projectDirIn(rootDir, folder));
  } finally {
    withWorktreeLock(rootDir, remove);
  }
}

/** Every file that git tracks in a checkout, with its kind, its permissions and the SHA-256 of what is on disk. */
export function snapshotCheckout(workDir: string): Map<string, string> {
  const top = git(workDir, "rev-parse", "--show-toplevel");
  // Git alone has written these files (see `withDetachedCheckout`), so they are what `.gitattributes` makes of the commit
  return new Map(listed(exactOutput(top, ["ls-files", "-z"])).map((file) => [file, describeFile(top, file)]));
}

function describeFile(top: string, file: string): string {
  const stat = statInside(top, file);
  if (!stat) return "missing";
  const mode = (stat.mode & 0o7777).toString(8);
  const bytes = readInside(top, file);
  if (!bytes) return `other ${mode}`;
  return `${stat.isSymbolicLink() ? "symlink" : `file ${mode}`} ${crypto.createHash("sha256").update(bytes).digest("hex")}`;
}

/**
 * Why a checkout is not exactly `commitSha` with `treeSha` any more. Null when it is. New files that git does not track are
 * no reason. The files are read again with a new index, because an index can be told to look away (`--assume-unchanged`).
 * And they are compared byte by byte with `pristine`, what git had checked out: for git, a file is the same when only its
 * line ends or another thing that `.gitattributes` converts are different, but not for a test.
 */
export function checkoutProblem(workDir: string, commitSha: string, treeSha: string, pristine: ReadonlyMap<string, string>): string | null {
  const head = runGit(["rev-parse", "--verify", "HEAD"], workDir).stdout;
  if (head !== commitSha) return `HEAD is ${head.slice(0, 8) || "gone"} and not ${commitSha.slice(0, 8)}`;
  if (runGit(["rev-parse", "HEAD^{tree}"], workDir).stdout !== treeSha) return `HEAD does not have the tree ${treeSha.slice(0, 8)}`;
  const top = git(workDir, "rev-parse", "--show-toplevel");
  const status = runGit([...WITHOUT_HOOKS, "status", "--porcelain", "--untracked-files=no"], workDir);
  const changed = [
    ...listed(exactOutput(workDir, ["diff", "--name-only", "-z"])),
    ...listed(exactOutput(workDir, ["diff", "--cached", "--name-only", "-z"])),
    ...withFreshIndex(workDir, commitSha, (run) => listed(run(["diff", "--name-only", "-z"]))),
    ...[...pristine].filter(([file, before]) => describeFile(top, file) !== before).map(([file]) => file),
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
const HALT_ORDER: GoalStatus[] = ["UNKNOWN_EFFECT", "ENVIRONMENT_FAILURE", "BUDGET_EXCEEDED", "PAUSED_VENDOR_LIMIT", "WAITING_FOR_HUMAN", "PAUSED", "FAILED"];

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
  if (err instanceof SpendLimitReached) return { groupId, status: "BUDGET_EXCEEDED", problemCode: "budget", reason };
  if (err instanceof GlobalStopReached) return { groupId, status: "PAUSED", problemCode: err.problem, reason };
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
