import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRepoStateDir, resolveWorktreesDir, withFileLockSync } from "../factory/concurrency.ts";
import { RunError, type ProblemCode } from "../factory/problems.ts";
import { foldProtectedPath, isImmutableGovernancePath, matchesAllowedOutputPath } from "../factory/scope-guard.ts";
import { runCommand } from "../run-command.ts";
import { assertOnBranch, changesBetween, isOwnRecord } from "./branch-head.ts";
import { checkCandidateAlreadyMerged } from "./delivery.ts";
import { installWorktreeLocalExcludes } from "./engines/direct-fix.ts";
import { isDependencyFile } from "./plan.ts";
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

/**
 * Why a file must not come into the goal's branch, for each one of which that is so. A wildcard of `output_paths` can also
 * match a file that no group may change next to others, so the files themselves are looked at.
 */
function refusedChanges(changes: Map<string, string>, { initiativeId, outputPaths, protectedPaths }: LaneScope): string[] {
  return [...changes].flatMap(([file, change]) => {
    const [before, after] = change.slice(1).split(" ");
    const was = (mode: string) => (after === mode ? "is" : "was");
    if ([before, after].includes("120000")) return [`'${file}' ${was("120000")} a symlink (mode 120000)`];
    if ([before, after].includes("160000")) return [`'${file}' ${was("160000")} another repository (mode 160000)`];
    if (isImmutableGovernancePath(file, protectedPaths)) return [`'${file}' is protected`];
    if (isOwnRecord(file, initiativeId)) return [];
    if (/(?:^|\/)\.sdd(?:\/|$)/.test(foldProtectedPath(file))) return [`'${file}' is in a folder of SDD records, and is not one of this group`];
    if (isDependencyFile(file)) return [`'${file}' is a manifest or a lockfile, and only a group that names it in its output_paths, and so is built alone, may change it`];
    if (!file.startsWith("../") && matchesAllowedOutputPath(file, outputPaths)) return [];
    return [`'${file}' is not in the output_paths of the group`];
  });
}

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

/**
 * Moves the goal's branch and then its folder. A crash in between is why the coordinator writes down an intent first. Throws
 * when the folder is on another branch, because `reset --hard` would move that one.
 */
export function advanceBranch(workDir: string, branchName: string, commitSha: string, oldSha: string): { ok: boolean; detail: string } {
  assertOnBranch(workDir, branchName);
  const moved = runGit(["update-ref", `refs/heads/${branchName}`, commitSha, oldSha], workDir);
  if (!moved.ok) return { ok: false, detail: moved.stderr };
  assertOnBranch(workDir, branchName); // Git may have run a hook
  git(workDir, "reset", "--hard", commitSha);
  return { ok: true, detail: "" };
}

/** What became of an integration that was interrupted, by the commit the goal's branch is at now. */
export function integrationState(workDir: string, tip: string, intent: { oldHeadSha: string; groupHeadSha: string; expectedTreeSha: string }): "merged" | "not_merged" | "unclear" {
  if (tip === intent.oldHeadSha) return "not_merged";
  const parents = git(workDir, "show", "-s", "--format=%P", tip);
  return parents === `${intent.oldHeadSha} ${intent.groupHeadSha}` && git(workDir, "rev-parse", `${tip}^{tree}`) === intent.expectedTreeSha ? "merged" : "unclear";
}

/** No program of the project runs when git writes a folder or reads it: such a hook can change files that git has just checked out. */
const WITHOUT_HOOKS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

interface ExactOptions {
  env?: Record<string, string | undefined>;
  stdin?: Uint8Array;
}
/** The whole output of git. `git` above takes the white space at the end away, which a patch needs. */
function exactOutput(cwd: string, args: string[], options: ExactOptions = {}): Buffer {
  const proc = runCommand(["git", ...WITHOUT_HOOKS, ...args], { cwd, ...options });
  if (proc.exitCode !== 0) throw new RunError("environment", `git ${args[0]} failed in ${cwd}: ${proc.stderr.toString().trim()}`);
  return proc.stdout; // As it is, because a patch can have lines that are not UTF-8
}

/** Runs `work` with an index of its own, so the one of the folder stays as it is. A new index knows no file yet, so git reads all of them. */
function withFreshIndex<T>(workDir: string, commit: string, work: (gitWithIndex: (args: string[], stdin?: Uint8Array) => Buffer) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-lane-index-"));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index") };
  try {
    const run = (args: string[], stdin?: Uint8Array): Buffer => exactOutput(workDir, args, { env, stdin });
    run(["read-tree", commit]);
    return work(run);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const listed = (zeroSeparated: string | Buffer): string[] => zeroSeparated.toString().split("\0").filter(Boolean);

/** What was found in the goal's folder, as a patch that applies to the merge by itself. */
export interface LeftoverPatch {
  /** `ignored`: files that git ignores, at a path that the merge writes to. */
  kind: "staged" | "worktree" | "untracked" | "ignored";
  files: string[];
  patch: Buffer;
}

const DIFF = ["diff", "--cached", "--binary", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"];

/** Both forms of `files` count from `worktreeDir`, which is the top of the worktree. Null when nothing differs. */
function leftover(kind: LeftoverPatch["kind"], worktreeDir: string, tipSha: string, files: string[], patch: Buffer, note = ""): LeftoverPatch | null {
  if (patch.length === 0) return null;
  const header = `# ${kind} in ${worktreeDir} after ${tipSha}: ${files.map((file) => JSON.stringify(file)).join(", ")}${note}\n`;
  return { kind, files, patch: Buffer.concat([Buffer.from(header), patch]) };
}

/**
 * The git objects of files with the very bytes that are on disk. `git add` would convert them first (`.gitattributes`,
 * `core.autocrlf`, filters), and then nobody could get the line ends back that somebody had there.
 */
function rawObjects(worktreeDir: string, files: string[]): Map<string, string> {
  const hash = (args: string[], stdin?: Uint8Array): string[] => exactOutput(worktreeDir, ["hash-object", "-w", "--no-filters", ...args], { stdin }).toString().trim().split("\n");
  const objects = new Map<string, string>();
  const plain = files.filter((file) => !/^"|\n/.test(file) && !fs.lstatSync(path.join(worktreeDir, file)).isSymbolicLink());
  if (plain.length > 0) {
    const shas = hash(["--stdin-paths"], Buffer.from(`${plain.join("\n")}\n`));
    if (shas.length !== plain.length) throw new RunError("environment", `git hash-object did not read all files in ${worktreeDir}.`);
    plain.forEach((file, i) => objects.set(file, shas[i]));
  }
  for (const file of files.filter((f) => !objects.has(f))) {
    const full = path.join(worktreeDir, file);
    objects.set(file, hash(["--stdin"], fs.lstatSync(full).isSymbolicLink() ? fs.readlinkSync(full, "buffer") : fs.readFileSync(full))[0]);
  }
  return objects;
}

/** From `tipSha` to what is on disk, for these files only and byte by byte. */
function patchFromDisk(worktreeDir: string, tipSha: string, files: string[]): Buffer {
  if (files.length === 0) return Buffer.alloc(0);
  const isFile = (file: string): boolean => {
    const stat = fs.lstatSync(path.join(worktreeDir, file), { throwIfNoEntry: false });
    return stat !== undefined && !stat.isDirectory();
  };
  const objects = rawObjects(worktreeDir, files.filter(isFile));
  const entries = files.map((file) => {
    const sha = objects.get(file);
    const full = path.join(worktreeDir, file);
    if (sha) {
      const stat = fs.lstatSync(full);
      return `${stat.isSymbolicLink() ? "120000" : stat.mode & 0o100 ? "100755" : "100644"} ${sha}\t${file}\0`;
    }
    // Another repository in the folder. Its files stay on disk, because `git clean -fd` does not go in there
    const nested = fs.existsSync(path.join(full, ".git")) ? runGit(["rev-parse", "--verify", "HEAD"], full).stdout : "";
    if (file.endsWith("/")) return nested ? `160000 ${nested}\t${file.slice(0, -1)}\0` : "";
    return nested ? `160000 ${nested}\t${file}\0` : `0 ${"0".repeat(tipSha.length)}\t${file}\0`; // It is gone
  });
  return withFreshIndex(worktreeDir, tipSha, (run) => {
    run(["update-index", "-z", "--index-info"], Buffer.from(entries.join("")));
    return run([...DIFF, tipSha]);
  });
}

/** Files with a merge conflict in the index. Each side of them is only there, so no reset may run over it. */
export const unmergedFiles = (worktreeDir: string): string[] =>
  [...new Set(listed(exactOutput(worktreeDir, ["ls-files", "--unmerged", "-z"])).map((entry) => entry.slice(entry.indexOf("\t") + 1)))];

/**
 * Files that git ignores and that `git reset --hard <tipSha>` would write over or remove without a word, because the commit
 * has a file there, a folder of that name, or a file where theirs has a folder. `indexTree` says what git tracks now.
 */
export function ignoredInTheWay(worktreeDir: string, indexTree: string, tipSha: string): LeftoverPatch | null {
  const ignored = withFreshIndex(worktreeDir, indexTree, (run) => listed(run(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"])));
  if (ignored.length === 0) return null;
  const ignoresCase = runGit(["config", "--bool", "--get", "core.ignorecase"], worktreeDir).stdout === "true";
  const same = (file: string): string => (ignoresCase ? foldProtectedPath(file) : file);
  const foldersOf = (file: string): string[] => file.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));
  const files = new Set(listed(exactOutput(worktreeDir, ["ls-tree", "-r", "--name-only", "-z", tipSha])).map(same));
  const folders = new Set([...files].flatMap(foldersOf));
  const inTheWay = ignored.filter((file) => {
    const name = same(file.replace(/\/$/, ""));
    return files.has(name) || folders.has(name) || foldersOf(name).some((folder) => files.has(folder));
  });
  return leftover("ignored", worktreeDir, tipSha, inTheWay, patchFromDisk(worktreeDir, tipSha, inTheWay));
}

/**
 * How a crash, and whoever worked there since, left the goal's folder after a merge moved its branch from `oldSha` to
 * `tipSha`. Only two states need nothing to be kept: index and files are both exactly the merge, or both exactly the commit
 * before it, because `reset --hard` had not run yet. In any other state everything that is not as in the merge is kept,
 * also when it looks like the commit before: somebody may have put a file back on purpose. What is staged, what is on disk,
 * what git does not track and what it ignores are patches of their own, because a file can have a different version in each.
 * An index with conflicts cannot be kept as a patch: ask `unmergedFiles` first.
 */
export function leftoversAfterMerge(worktreeDir: string, oldSha: string, tipSha: string): { clean: boolean; patches: LeftoverPatch[] } {
  const treeOf = (sha: string): string => git(worktreeDir, "rev-parse", "--verify", `${sha}^{tree}`);
  const indexTree = git(worktreeDir, "write-tree"); // Fails while the index has conflicts
  // With an index of its own: the one of the folder can be told to look away (`--assume-unchanged`), or know a file only by name (`git add -N`)
  const { onDisk, untracked } = withFreshIndex(worktreeDir, indexTree, (run) => ({
    onDisk: listed(run(["diff", "--name-only", "--no-renames", "-z"])),
    untracked: listed(run(["ls-files", "--others", "--exclude-standard", "-z"])),
  }));
  const isMerge = indexTree === treeOf(tipSha);
  if (onDisk.length === 0 && untracked.length === 0 && isMerge) return { clean: true, patches: [] };
  const ignored = isMerge ? null : ignoredInTheWay(worktreeDir, indexTree, tipSha);
  const isBefore = indexTree === treeOf(oldSha);
  if (onDisk.length === 0 && untracked.length === 0 && isBefore) return { clean: false, patches: ignored ? [ignored] : [] };

  const staged = listed(git(worktreeDir, "diff", "--cached", "--name-only", "--no-renames", "-z", tipSha));
  const note = isBefore ? "\n# The index was as before the merge, so this can be only what the crash left: it takes the merge back." : "";
  return {
    clean: false,
    patches: [
      leftover("staged", worktreeDir, tipSha, staged, exactOutput(worktreeDir, [...DIFF, tipSha]), note),
      leftover("worktree", worktreeDir, tipSha, onDisk, patchFromDisk(worktreeDir, tipSha, onDisk)),
      leftover("untracked", worktreeDir, tipSha, untracked, patchFromDisk(worktreeDir, tipSha, untracked)),
      ignored,
    ].filter((patch) => patch !== null),
  };
}

// --- A checkout for tests ---------------------------------------------------------------------------------------------

/** A folder with exactly `commitSha` and no branch, for as long as `work` takes. One that a killed run left is replaced. Hooks of the project do not run when it is made. */
export async function withDetachedCheckout<T>(rootDir: string, runId: string, name: string, commitSha: string, work: (workDir: string) => Promise<T>): Promise<T> {
  const folder = path.join(resolveWorktreesDir(), LANES, runId, name);
  const remove = () => {
    runGit(["worktree", "remove", "--force", folder], rootDir);
    fs.rmSync(folder, { recursive: true, force: true });
    runGit(["worktree", "prune"], rootDir);
  };
  withWorktreeLock(rootDir, () => {
    remove();
    const add = runGit([...WITHOUT_HOOKS, "worktree", "add", "--detach", folder, commitSha], rootDir);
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
  return new Map(listed(exactOutput(top, ["ls-files", "-z"])).map((file) => [file, describeFile(path.join(top, file))]));
}

function describeFile(file: string): string {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return "missing";
  const mode = (stat.mode & 0o7777).toString(8);
  const sha256 = (content: Uint8Array | string) => crypto.createHash("sha256").update(content).digest("hex");
  if (stat.isSymbolicLink()) return `symlink ${sha256(fs.readlinkSync(file, "buffer"))}`;
  return stat.isFile() ? `file ${mode} ${sha256(fs.readFileSync(file))}` : `other ${mode}`;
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
    ...[...pristine].filter(([file, before]) => describeFile(path.join(top, file)) !== before).map(([file]) => file),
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
