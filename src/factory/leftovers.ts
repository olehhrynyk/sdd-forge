import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getProcessStartTime, isProcessAliveWithIdentity } from "../goal/store.ts";
import { runCommand } from "../run-command.ts";
import { RunError } from "./problems.ts";
import { foldProtectedPath } from "./scope-guard.ts";

/**
 * What is in a worktree and in no commit: found without believing the index of the folder, saved byte by byte, and only then
 * reset. For the folders that a coordinator owns (`src/goal/`). Nothing is read through a symlink, and git tells all names
 * with `-z`, because it writes a name with a tab or a quote in another way otherwise.
 */

function tryGit(cwd: string, ...args: string[]): string | null {
  const proc = runCommand(["git", ...args], { cwd });
  return proc.exitCode === 0 ? proc.stdout.toString().trim() : null;
}
const git = (cwd: string, ...args: string[]): string => exactOutput(cwd, args).toString().trim();

/** The branch a folder is on. Null when it is on none (a detached HEAD). */
export function branchOf(workDir: string): string | null {
  const ref = tryGit(workDir, "symbolic-ref", "--quiet", "HEAD"); // Not `--short`: that is longer when a tag has the same name
  return ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
}

/**
 * Before anything is committed, merged or reset in a folder. Another branch can be at the very same commit, so looking at
 * the commit is not enough: what comes next would go to that branch, and the right one would stay behind.
 */
export function assertOnBranch(workDir: string, expectedBranch: string): void {
  const live = branchOf(workDir);
  if (live === expectedBranch) return;
  throw new RunError(
    "merge-refused",
    `${workDir} is on ${live ? `branch '${live}'` : "no branch (a detached HEAD)"} and not on '${expectedBranch}', where this work belongs. Nothing more was committed, merged or reset there. Put it back with 'git switch ${expectedBranch}', and resume.`,
  );
}

/** No program of the project runs when git writes or reads a folder this way: a hook can change files, or switch the branch. */
export const WITHOUT_HOOKS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

export const some = (items: string[]): string => `${items.slice(0, 10).join(", ")}${items.length > 10 ? `, and ${items.length - 10} more` : ""}`;

interface ExactOptions {
  env?: Record<string, string | undefined>;
  stdin?: Uint8Array;
}
/** The whole output of git. `git` above takes the white space at the end away, which a patch needs. */
export function exactOutput(cwd: string, args: string[], options: ExactOptions = {}): Buffer {
  const proc = runCommand(["git", ...WITHOUT_HOOKS, ...args], { cwd, ...options });
  if (proc.exitCode !== 0) throw new RunError("environment", `git ${args[0]} failed in ${cwd}: ${proc.stderr.toString().trim()}`);
  return proc.stdout; // As it is, because a patch can have lines that are not UTF-8
}

/** Files that git was told to leave out of the folder: a sparse checkout, or `--skip-worktree`. That they are not on disk does not mean that somebody deleted them. */
function leftOut(top: string): string[] {
  const skipped = listed(exactOutput(top, ["ls-files", "-t", "-z"])).filter((entry) => entry.startsWith("S ")).map((entry) => entry.slice(2));
  return skipped.filter((file) => !statInside(top, file));
}

/** Runs `work` with an index of its own, so the one of the folder stays as it is. A new index knows no file yet, so git reads all of them. */
export function withFreshIndex<T>(workDir: string, commit: string, work: (gitWithIndex: (args: string[], stdin?: Uint8Array) => Buffer) => T, moreEnv: Record<string, string> = {}): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-lane-index-"));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index"), ...moreEnv };
  try {
    const run = (args: string[], stdin?: Uint8Array): Buffer => exactOutput(workDir, args, { env, stdin });
    run(["read-tree", commit]);
    const top = git(workDir, "rev-parse", "--show-toplevel");
    const skipped = leftOut(top);
    if (skipped.length > 0) {
      const known = new Set(listed(exactOutput(top, ["ls-files", "-z"], { env })));
      exactOutput(top, ["update-index", "-z", "--skip-worktree", "--stdin"], { env, stdin: Buffer.from(skipped.filter((file) => known.has(file)).map((file) => `${file}\0`).join("")) });
    }
    return work(run);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export const listed = (zeroSeparated: string | Buffer): string[] => zeroSeparated.toString().split("\0").filter(Boolean);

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

/** Null when it is not there. That is so too when a folder on the way is a symlink: what is behind it is not in the worktree. */
export function statInside(top: string, file: string): fs.Stats | null {
  let at = top;
  for (const folder of file.replace(/\/$/, "").split("/").slice(0, -1)) {
    at = path.join(at, folder);
    if (!fs.lstatSync(at, { throwIfNoEntry: false })?.isDirectory()) return null;
  }
  return fs.lstatSync(path.join(top, file.replace(/\/$/, "")), { throwIfNoEntry: false }) ?? null;
}

/** The folders that a file is in, from the top down. */
export const foldersOf = (file: string): string[] => file.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));

/** The first folder on the way to a file that is something else, for example a symlink. What is written there would go somewhere else. Null when all of them are folders, or not there yet. */
export function notAFolder(top: string, file: string): string | null {
  return foldersOf(file).find((folder) => fs.lstatSync(path.join(top, folder), { throwIfNoEntry: false })?.isDirectory() === false) ?? null;
}

/** The very bytes of a file, or where a symlink leads to. Null for anything else, and for what is not there (see `statInside`). */
export function readInside(top: string, file: string): Buffer | null {
  const stat = statInside(top, file);
  if (stat?.isSymbolicLink()) return fs.readlinkSync(path.join(top, file), "buffer");
  return stat?.isFile() ? fs.readFileSync(path.join(top, file)) : null;
}

/** The same, or the same but for its line ends, which `.gitattributes` and `core.autocrlf` may convert. No other filter may change a record. */
export const isSameRecord = (committed: Buffer | null, onDisk: Buffer | null): boolean => {
  if (committed === null || onDisk === null) return committed === onDisk;
  const plain = (bytes: Buffer) => bytes.toString("latin1").replaceAll("\r\n", "\n");
  return committed.equals(onDisk) || plain(committed) === plain(onDisk);
};

/**
 * Files that git tracks in `treeSha` and that do not have the very bytes on disk that git writes for them. `git diff` does
 * not tell all of them: with `text eol=lf`, a file with other line ends is the same to it. `only`: no other file is read.
 */
export function editedBytes(worktreeDir: string, treeSha: string, only?: ReadonlySet<string>): string[] {
  const algorithm = treeSha.length === 64 ? "sha256" : "sha1";
  const isBlob = (sha: string, bytes: Buffer) => crypto.createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest("hex") === sha;
  const differ = listed(exactOutput(worktreeDir, ["ls-tree", "-r", "-z", "--full-tree", treeSha])).flatMap((entry) => {
    const tab = entry.indexOf("\t");
    const [, type, sha] = entry.slice(0, tab).split(" ");
    const file = entry.slice(tab + 1);
    if (type !== "blob" || (only && !only.has(file))) return [];
    const bytes = readInside(worktreeDir, file);
    return bytes === null || isBlob(sha, bytes) ? [] : [file];
  });
  if (differ.length === 0) return [];
  // Git may write something else than it has in the commit (`eol=crlf`, filters), so it writes these ones once more
  const written = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-lane-files-"));
  try {
    withFreshIndex(worktreeDir, treeSha, (run) => run(["checkout-index", "-z", "--stdin", `--prefix=${written}/`], Buffer.from(`${differ.join("\0")}\0`)), { GIT_ATTR_SOURCE: treeSha }); // Not the .gitattributes on disk: that can be changed too
    return differ.filter((file) => !readInside(written, file)?.equals(readInside(worktreeDir, file)!));
  } finally {
    fs.rmSync(written, { recursive: true, force: true });
  }
}

/** These files as a patch that applies to `commitSha`, byte by byte as they are on disk. */
export const editedPatch = (worktreeDir: string, commitSha: string, files: string[]): LeftoverPatch | null =>
  leftover("worktree", worktreeDir, commitSha, files, patchFromDisk(worktreeDir, commitSha, files));

/**
 * The git objects of files with the very bytes that are on disk. `git add` would convert them first (`.gitattributes`,
 * `core.autocrlf`, filters), and then nobody could get the line ends back that somebody had there.
 */
function rawObjects(worktreeDir: string, files: string[]): Map<string, string> {
  const hash = (args: string[], stdin?: Uint8Array): string[] => exactOutput(worktreeDir, ["hash-object", "-w", "--no-filters", ...args], { stdin }).toString().trim().split("\n");
  const objects = new Map<string, string>();
  const plain = files.filter((file) => !/^"|[\r\n]/.test(file) && statInside(worktreeDir, file)?.isFile());
  if (plain.length > 0) {
    const shas = hash(["--stdin-paths"], Buffer.from(`${plain.join("\n")}\n`));
    if (shas.length !== plain.length) throw new RunError("environment", `git hash-object did not read all files in ${worktreeDir}.`);
    plain.forEach((file, i) => objects.set(file, shas[i]));
  }
  for (const file of files.filter((f) => !objects.has(f))) {
    const bytes = readInside(worktreeDir, file);
    if (bytes) objects.set(file, hash(["--stdin"], bytes)[0]);
  }
  return objects;
}

/** From `tipSha` to what is on disk, for these files only and byte by byte. A file behind a symlink is gone, and nothing is read there. */
function patchFromDisk(worktreeDir: string, tipSha: string, files: string[]): Buffer {
  if (files.length === 0) return Buffer.alloc(0);
  const objects = rawObjects(worktreeDir, files);
  const entries = files.map((file) => {
    const sha = objects.get(file);
    const full = path.join(worktreeDir, file);
    const stat = statInside(worktreeDir, file);
    if (sha && stat) {
      return `${stat.isSymbolicLink() ? "120000" : stat.mode & 0o100 ? "100755" : "100644"} ${sha}\t${file}\0`;
    }
    // Another repository in the folder. Its files stay on disk, because `git clean -fd` does not go in there
    const nested = stat?.isDirectory() && fs.existsSync(path.join(full, ".git")) ? tryGit(full, "rev-parse", "--verify", "HEAD") ?? "" : "";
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

/** Before anything is saved, reset or removed in a folder, whatever the reason is. */
export function assertNoConflicts(worktreeDir: string): void {
  releaseDeadLock(indexOf(worktreeDir));
  const files = unmergedFiles(worktreeDir);
  if (files.length === 0) return;
  throw new RunError(
    "merge-refused",
    `There are merge conflicts in ${worktreeDir}: ${some(files)}. Nothing was changed. Keep what you need of them, end the merge there ('git merge --abort', or 'git reset'), and resume.`,
  );
}

const indexOf = (workDir: string): string => path.resolve(workDir, git(workDir, "rev-parse", "--git-path", "index"));
/** Where the next index is prepared, and the lock that git takes for that. */
const preparedAt = (index: string): string[] => [`${index}.sdd-next`, `${index}.sdd-next.lock`];
const LOCK_MARK = "sdd-forge checkpoint";
const LOCK_TRIES = 10;
let ownStartTime: string | null | undefined;

/** A checkpoint that was killed leaves its lock, and then git changes nothing in that folder any more. A lock of anybody else is never touched. */
function releaseDeadLock(index: string): void {
  const lock = `${index}.lock`;
  const stat = fs.lstatSync(lock, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 200) return; // A lock of git has a whole index in it, or nothing yet
  const [, pid, startTime] = new RegExp(`^${LOCK_MARK} (\\d+) (.*)\n$`).exec(fs.readFileSync(lock, "utf8")) ?? [];
  if (!pid || isProcessAliveWithIdentity(Number(pid), startTime || null)) return;
  for (const file of [...preparedAt(index), lock]) fs.rmSync(file, { force: true });
}

export interface LockedIndex {
  /** Puts these lines of `git update-index --index-info` into a copy. Nobody sees it before `install`. */
  prepare: (entries: string[]) => void;
  install: () => void;
}

/**
 * Holds the lock that git itself takes for the index of a folder, so nobody can stage anything meanwhile. When somebody else
 * has it, `work` does not even begin. When `work` fails before `install`, the index is as it was.
 */
export function withLockedIndex<T>(top: string, work: (index: LockedIndex) => T): T {
  const index = indexOf(top);
  const lock = `${index}.lock`;
  const [next] = preparedAt(index);
  ownStartTime ??= getProcessStartTime(process.pid);
  for (let left = LOCK_TRIES; ; left--) {
    try {
      fs.writeFileSync(lock, `${LOCK_MARK} ${process.pid} ${ownStartTime ?? ""}\n`, { flag: "wx" });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw new RunError("environment", `The index of ${top} cannot be written, so nothing was committed: ${err instanceof Error ? err.message : String(err)}`);
      if (left === 0) throw new RunError("environment", `Another program is changing the index of ${top}, so nothing was committed. When none is running, remove '${lock}', and resume.`);
      releaseDeadLock(index);
      Bun.sleepSync(50); // Most programs have it for a moment only
    }
  }
  try {
    return work({
      prepare: (entries) => {
        if (entries.length === 0) return;
        const stat = fs.lstatSync(index, { throwIfNoEntry: false });
        if (stat) {
          fs.copyFileSync(index, next);
          // Git reads a file again that is as new as the index. With a newer index it would miss a change of the same second
          const seconds = Math.floor(stat.mtimeMs / 1000);
          fs.utimesSync(next, seconds, seconds);
        }
        exactOutput(top, ["update-index", "-z", "--index-info"], { env: { ...process.env, GIT_INDEX_FILE: next }, stdin: Buffer.from(entries.join("")) });
      },
      install: () => {
        if (fs.existsSync(next)) fs.renameSync(next, index);
      },
    });
  } finally {
    for (const file of [...preparedAt(index), lock]) fs.rmSync(file, { force: true });
  }
}

/**
 * Files that git ignores and that `git reset --hard <tipSha>` would write over or remove without a word, because the commit
 * has a file there, a folder of that name, or a file where theirs has a folder. `indexTree` says what git tracks now.
 */
export function ignoredInTheWay(worktreeDir: string, indexTree: string, tipSha: string): LeftoverPatch | null {
  const { ignored, repositories } = withFreshIndex(worktreeDir, indexTree, (run) => ({
    ignored: listed(run(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"])),
    repositories: listed(run(["ls-files", "--others", "-z"])).filter((file) => file.endsWith("/")),
  }));
  const inTip = listed(exactOutput(worktreeDir, ["ls-tree", "-r", "-z", tipSha]));
  // Git does not name a repository in the place of a file that it tracks. One that the commit has as such (160000) stays there
  const blobs = inTip.filter((entry) => !entry.startsWith("160000 ")).map((entry) => entry.slice(entry.indexOf("\t") + 1));
  repositories.push(...blobs.filter((file) => statInside(worktreeDir, file)?.isDirectory() && fs.existsSync(path.join(worktreeDir, file, ".git"))));
  if (ignored.length === 0 && repositories.length === 0) return null;
  const ignoresCase = tryGit(worktreeDir, "config", "--bool", "--get", "core.ignorecase") === "true";
  const same = (file: string): string => (ignoresCase ? foldProtectedPath(file) : file);
  const files = new Set(inTip.map((entry) => same(entry.slice(entry.indexOf("\t") + 1))));
  const folders = new Set([...files].flatMap(foldersOf));
  const submodules = new Set(inTip.filter((entry) => entry.startsWith("160000 ")).map((entry) => same(entry.slice(entry.indexOf("\t") + 1))));
  const isInTheWay = (file: string): boolean => {
    const name = same(file.replace(/\/$/, ""));
    if (file.endsWith("/") && submodules.has(name)) return false;
    return files.has(name) || folders.has(name) || foldersOf(name).some((folder) => files.has(folder));
  };
  const replaced = repositories.filter((dir) => isInTheWay(dir));
  if (replaced.length > 0) {
    throw new RunError("merge-refused", `There is another git repository in ${worktreeDir} where ${tipSha.slice(0, 8)} has files: ${some(replaced)}. A patch cannot keep it, so nothing was changed. Move it away, and resume.`);
  }
  const inTheWay = ignored.filter(isInTheWay);
  return leftover("ignored", worktreeDir, tipSha, inTheWay, patchFromDisk(worktreeDir, tipSha, inTheWay));
}

const isIgnoreFile = (file: string): boolean => path.posix.basename(file).toLowerCase() === ".gitignore";

/**
 * Files that git ignores, but only because of a `.gitignore` that is not in `tipSha` or is another one there. After a reset
 * they are files like any other that nobody has saved. `changed` are the files that the reset, and what comes after it, puts back or removes.
 */
function ignoredOnlyNow(worktreeDir: string, indexTree: string, tipSha: string, changed: string[]): string[] {
  const byReset = () => listed(exactOutput(worktreeDir, ["diff-tree", "-r", "--name-only", "--no-renames", "-z", indexTree, tipSha]));
  if (!changed.some(isIgnoreFile) && !byReset().some(isIgnoreFile)) return [];
  const ignored = withFreshIndex(worktreeDir, indexTree, (run) => listed(run(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]))).filter((file) => !file.endsWith("/"));
  if (ignored.length === 0) return [];
  // Git is asked in a folder that has nothing but the .gitignore files that will be there
  const rules = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-lane-ignore-"));
  const put = (file: string, bytes: Buffer) => {
    fs.mkdirSync(path.dirname(path.join(rules, file)), { recursive: true });
    fs.writeFileSync(path.join(rules, file), bytes);
  };
  try {
    for (const entry of listed(exactOutput(worktreeDir, ["ls-tree", "-r", "-z", "--full-tree", tipSha]))) {
      const file = entry.slice(entry.indexOf("\t") + 1);
      if (entry.startsWith("100") && isIgnoreFile(file)) put(file, exactOutput(worktreeDir, ["cat-file", "blob", entry.split(/[ \t]/)[2]]));
    }
    // One that is ignored itself stays, for example the one that Python writes into a `.venv`. Unless what ignores it goes
    const own = ignored.filter((file) => isIgnoreFile(file) && !fs.existsSync(path.join(rules, file)) && statInside(worktreeDir, file)?.isFile());
    for (const file of own) put(file, readInside(worktreeDir, file)!);
    const gitDir = git(worktreeDir, "rev-parse", "--absolute-git-dir");
    for (;;) {
      const asked = runCommand(["git", `--git-dir=${gitDir}`, "--work-tree=.", ...WITHOUT_HOOKS, "check-ignore", "--no-index", "-z", "--stdin"], { cwd: rules, stdin: Buffer.from(ignored.map((file) => `${file}\0`).join("")) });
      if (asked.exitCode > 1) throw new RunError("environment", `git check-ignore failed for ${worktreeDir}: ${asked.stderr.toString().trim()}`);
      const still = new Set(listed(asked.stdout));
      const gone = own.filter((file) => !still.has(file) && fs.existsSync(path.join(rules, file)));
      if (gone.length === 0) return ignored.filter((file) => !still.has(file));
      for (const file of gone) fs.rmSync(path.join(rules, file));
    }
  } finally {
    fs.rmSync(rules, { recursive: true, force: true });
  }
}

/**
 * How a crash, and whoever worked there since, left the goal's folder after a merge moved its branch from `oldSha` to
 * `tipSha`. Only two states need nothing to be kept: index and files are both exactly the merge, or both exactly the commit
 * before it, because `reset --hard` had not run yet. In any other state everything that is not as in the merge is kept,
 * also when it looks like the commit before: somebody may have put a file back on purpose. What is staged, what is on disk,
 * what git does not track and what it ignores are patches of their own, because a file can have a different version in each.
 * A file that is only ignored until the reset counts as one that git does not track.
 * An index with conflicts cannot be kept as a patch: ask `unmergedFiles` first. `unseen` are files of the patches that git
 * takes for unchanged, so `reset --hard` can leave them as they are.
 */
export function leftoversAfterMerge(worktreeDir: string, oldSha: string, tipSha: string): { clean: boolean; patches: LeftoverPatch[]; unseen: string[] } {
  const treeOf = (sha: string): string => git(worktreeDir, "rev-parse", "--verify", `${sha}^{tree}`);
  const indexTree = git(worktreeDir, "write-tree"); // Fails while the index has conflicts
  // With an index of its own: the one of the folder can be told to look away (`--assume-unchanged`), or know a file only by name (`git add -N`)
  const { changed, untracked } = withFreshIndex(worktreeDir, indexTree, (run) => ({
    changed: listed(run(["diff", "--name-only", "--no-renames", "-z"])),
    untracked: listed(run(["ls-files", "--others", "--exclude-standard", "-z"])),
  }));
  const unseen = editedBytes(worktreeDir, indexTree).filter((file) => !changed.includes(file));
  const onDisk = [...changed, ...unseen];
  const isMerge = indexTree === treeOf(tipSha);
  if (onDisk.length === 0 && untracked.length === 0 && isMerge) return { clean: true, patches: [], unseen };
  const ignored = ignoredInTheWay(worktreeDir, indexTree, tipSha);
  const inTheWay = new Set(ignored?.files);
  const isBefore = indexTree === treeOf(oldSha);
  const isUntouched = onDisk.length === 0 && untracked.length === 0 && isBefore; // The index is only what the crash left
  untracked.push(...ignoredOnlyNow(worktreeDir, indexTree, tipSha, [...onDisk, ...untracked]).filter((file) => !inTheWay.has(file)));
  const staged = isUntouched ? [] : listed(exactOutput(worktreeDir, ["diff", "--cached", "--name-only", "--no-renames", "-z", tipSha]));
  const note = isBefore ? "\n# The index was as before the merge, so this can be only what the crash left: it takes the merge back." : "";
  return {
    clean: false,
    unseen,
    patches: [
      isUntouched ? null : leftover("staged", worktreeDir, tipSha, staged, exactOutput(worktreeDir, [...DIFF, tipSha]), note),
      leftover("worktree", worktreeDir, tipSha, onDisk, patchFromDisk(worktreeDir, tipSha, onDisk)),
      leftover("untracked", worktreeDir, tipSha, untracked, patchFromDisk(worktreeDir, tipSha, untracked)),
      ignored,
    ].filter((patch) => patch !== null),
  };
}

export const samePatches = (a: LeftoverPatch[], b: LeftoverPatch[]): boolean => a.length === b.length && a.every(({ kind, patch }, i) => b[i].kind === kind && b[i].patch.equals(patch));

/** A folder of the coordinator with the only commit it may be at, and the only branch when that is known. */
export interface FolderState {
  tipSha: string;
  branch?: string;
}

function assertInPlace(worktreeDir: string, { tipSha, branch }: FolderState): void {
  if (branch) assertOnBranch(worktreeDir, branch);
  assertNoConflicts(worktreeDir);
  const head = git(worktreeDir, "rev-parse", "--verify", "HEAD");
  if (head !== tipSha) throw new RunError("merge-refused", `${worktreeDir} moved from ${tipSha.slice(0, 8)} to ${head.slice(0, 8)} while it was looked at, so nothing more was changed there. Resume to look at it again.`);
}

/**
 * Gives everything that `leftoversAfterMerge` finds to `keep`, and changes nothing. `keep` tells others about it, and they
 * can use the folder meanwhile. What they did is in no patch, so afterwards everything has to be as it was found.
 */
export function saveLeftovers(worktreeDir: string, at: FolderState & { oldSha: string }, keep: (patch: LeftoverPatch) => void): ReturnType<typeof leftoversAfterMerge> {
  const look = () => {
    assertInPlace(worktreeDir, at);
    return leftoversAfterMerge(worktreeDir, at.oldSha, at.tipSha);
  };
  const found = look();
  if (found.patches.length === 0) return found;
  for (const patch of found.patches) keep(patch);
  if (!samePatches(found.patches, look().patches)) {
    throw new RunError("merge-refused", `Somebody changed files in ${worktreeDir} while what was there was being saved, so nothing was reset or removed. Resume to save that too.`);
  }
  return found;
}

/** Git does not reset a file that it was told to look away from (`--assume-unchanged`, or `--skip-worktree` for one that is there): it stops, or leaves the file as it is. */
function lookAtAllFiles(worktreeDir: string): void {
  const told = listed(exactOutput(worktreeDir, ["ls-files", "-v", "-z"])).map((entry) => ({ tag: entry[0], file: entry.slice(2) }));
  const forget = (flag: string, files: string[]) => {
    if (files.length > 0) exactOutput(worktreeDir, ["update-index", "-z", flag, "--stdin"], { stdin: Buffer.from(files.map((file) => `${file}\0`).join("")) });
  };
  forget("--no-assume-unchanged", told.filter(({ tag }) => /[a-z]/.test(tag)).map(({ file }) => file));
  forget("--no-skip-worktree", told.filter(({ tag, file }) => /s/i.test(tag) && statInside(worktreeDir, file)).map(({ file }) => file));
}

/**
 * Makes the folder exactly its last commit. Everything that is in no commit has been saved before; `unseen` and `patches`
 * come from there. A file that git does not track is only removed when one of the patches has it: `git clean` would also
 * remove what came later, and what a `.gitignore` ignored that is another one after the reset.
 */
export function resetTo(worktreeDir: string, at: FolderState, unseen: string[], patches: LeftoverPatch[]): void {
  assertInPlace(worktreeDir, at); // Whatever was looked at before: nobody gets the sides of a conflict back after this
  lookAtAllFiles(worktreeDir);
  for (const file of unseen) if (statInside(worktreeDir, file)) fs.rmSync(path.join(worktreeDir, file));
  git(worktreeDir, "reset", "--hard", at.tipSha);
  const saved = new Set(patches.filter(({ kind }) => kind === "untracked").flatMap(({ files }) => files));
  if (saved.size === 0) return;
  for (const file of listed(exactOutput(worktreeDir, ["ls-files", "--others", "-z"]))) {
    if (!saved.has(file) || file.endsWith("/") || !statInside(worktreeDir, file)) continue; // With a slash it is another repository
    fs.rmSync(path.join(worktreeDir, file));
    removeEmptyFolders(worktreeDir, path.posix.dirname(file));
  }
}

function removeEmptyFolders(top: string, folder: string): void {
  for (let at = folder; at !== "." && fs.readdirSync(path.join(top, at)).length === 0; at = path.posix.dirname(at)) fs.rmdirSync(path.join(top, at));
}

/** Whether a folder is a repository without files (`git init --bare`). It has no `.git`, and can have any name. */
function isBareRepository(dir: string): boolean {
  const stat = (name: string) => fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
  const isFolder = (name: string) => stat(name)?.isDirectory() || stat(name)?.isSymbolicLink(); // Git takes both
  if (!isFolder("objects")) return false;
  const head = stat("HEAD");
  const names = head?.isSymbolicLink() ? /^refs\//.test(fs.readlinkSync(path.join(dir, "HEAD"))) : head?.isFile() && /^(?:ref:\s*\S|[0-9a-f]{40}(?:[0-9a-f]{24})?\s*$)/i.test(fs.readFileSync(path.join(dir, "HEAD"), "utf8"));
  if (!names) return false;
  return Boolean(isFolder("refs")) || Boolean(stat("config")?.isFile() && /^\s*bare\s*(?:=\s*(?:true|yes|on|1)\s*)?$/im.test(fs.readFileSync(path.join(dir, "config"), "utf8")));
}

/** Other git repositories in a folder, wherever they are: git does not name those in a folder that it ignores. Symlinks are not followed. */
export function repositoriesIn(top: string): string[] {
  const found: string[] = [];
  const walk = (folder: string): void => {
    if (isBareRepository(path.join(top, folder))) return void found.push(`${folder || "."}/`);
    for (const entry of fs.readdirSync(path.join(top, folder), { withFileTypes: true })) {
      if (entry.name.toLowerCase() === ".git") {
        if (folder) found.push(`${folder}/`);
      } else if (entry.isDirectory()) walk(path.join(folder, entry.name));
    }
  };
  walk("");
  return found;
}
