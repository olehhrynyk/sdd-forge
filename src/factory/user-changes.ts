import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { listManagedPaths } from "../managed-files.ts";
import { PRIVATE_RECONCILE_GLOBS } from "../reconcile/privacy.ts";
import { runCommand } from "../run-command.ts";
import { atomicWriteFileSync, resolveRepoStateDir } from "./concurrency.ts";
import { notAFolder, resetTo, saveLeftovers, statInside } from "./leftovers.ts";
import { RunError } from "./problems.ts";
import { matchesAllowedOutputPath } from "./scope-guard.ts";

/**
 * Keeps the uncommitted work someone had when a Factory run started out of everything the Factory does with git:
 * its commits, its merges and its reverts.
 *
 * The list lives in the repository's git directory because several processes need it (the orchestrator,
 * the MCP commit server, `pr merge`), and it is keyed by checkout because linked worktrees share that directory.
 */

/** Paths the Factory works with even when they were uncommitted before the run. */
const FACTORY_PREFIXES = [".sdd/", "inputs/", "contracts/odcs/", "reports/"];
const FACTORY_FILES = new Set(["odps.yaml", "docs/SOLUTION-ARCHITECTURE.md"]);
/** Larger files are still held back, just not copied for restoring. */
const MAX_COPY_BYTES = 5 * 1024 * 1024;

interface HeldState {
  /** Repository-root-relative paths. */
  files: string[];
  /** Globs, repository-root-relative, for the Factory's own files that this run keeps out of its commits. */
  leaveOut?: string[];
}

function git(args: string[], cwd: string, stdin?: string): { ok: boolean; stdout: string; stderr: string } {
  const proc = runCommand(["git", ...args], { cwd, ...(stdin !== undefined ? { stdin: Buffer.from(stdin) } : {}) });
  return { ok: proc.exitCode === 0, stdout: proc.stdout.toString(), stderr: proc.stderr.toString().trim() };
}

interface Checkout {
  top: string;
  /** `rootDir` relative to the repository root: "" or "data-products/x/". */
  prefix: string;
  stateFile: string;
  copiesDir: string;
}

/** A checkout's location never changes while it exists, and every commit and scan asks for it. */
const checkoutCache = new Map<string, Checkout>();

function resolveCheckout(rootDir: string): Checkout | null {
  const cacheKey = `${path.resolve(rootDir)}\0${process.env.SDD_STATE_DIR ?? ""}`;
  const cached = checkoutCache.get(cacheKey);
  if (cached) return cached;
  const res = git(["rev-parse", "--show-toplevel", "--show-prefix"], rootDir);
  if (!res.ok) return null;
  const [top, prefix = ""] = res.stdout.split("\n");
  const topDir = fs.realpathSync(top);
  const key = crypto.createHash("sha256").update(topDir).digest("hex").slice(0, 16);
  const stateDir = path.join(resolveRepoStateDir(rootDir), "held");
  const checkout = {
    top: topDir,
    prefix,
    stateFile: path.join(stateDir, `${key}.json`),
    copiesDir: path.join(stateDir, key),
  };
  checkoutCache.set(cacheKey, checkout);
  return checkout;
}

interface DirtyFile {
  path: string;
  /** The staged version differs from both the last commit and the file on disk. */
  partiallyStaged: boolean;
}

function listDirty(cwd: string): DirtyFile[] {
  const tokens = git(["status", "--porcelain=v1", "-z", "-uall"], cwd).stdout.split("\0");
  const out: DirtyFile[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.length < 4) continue;
    const [index, worktree] = token;
    out.push({ path: token.slice(3), partiallyStaged: !" ?".includes(index) && worktree !== " " });
    // A rename is followed by its old path
    if (index === "R" || index === "C") out.push({ path: tokens[++i], partiallyStaged: false });
  }
  return out;
}

function readState(stateFile: string): HeldState | null {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8")) as HeldState;
  } catch {
    return null;
  }
}

export interface HeldFilesReport {
  held: string[];
  /** Held files whose staged and on-disk versions differ. The Factory cannot commit around them without losing one. */
  partiallyStaged: string[];
}

/** Uncommitted files, divided into those of the person and those the Factory works with. Null without a first commit. */
function sortDirtyFiles(rootDir: string, taskOutputPaths: string[] = []): { mine: DirtyFile[]; factory: DirtyFile[]; checkout: Checkout } | null {
  const checkout = resolveCheckout(rootDir);
  if (!checkout || !git(["rev-parse", "--verify", "HEAD"], rootDir).ok) return null;
  const { prefix, stateFile } = checkout;

  const previous = readState(stateFile);
  const owned = new Set(listManagedPaths(rootDir));
  const isFactoryFile = (repoPath: string): boolean => {
    if (!repoPath.startsWith(prefix)) return false;
    const rel = repoPath.slice(prefix.length);
    if (FACTORY_PREFIXES.some((p) => rel.startsWith(p)) || FACTORY_FILES.has(rel) || owned.has(rel)) return true;
    return previous !== null && matchesAllowedOutputPath(rel, taskOutputPaths) && !previous.files.includes(repoPath);
  };

  const { mine = [], factory = [] } = Object.groupBy(listDirty(rootDir), (f) => (isFactoryFile(f.path) ? "factory" : "mine"));
  return { mine, factory, checkout };
}

const pathsOf = (files: DirtyFile[], prefix = ""): string[] =>
  [...new Set(files.map((f) => f.path))].filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length)).sort();

/** Project-relative uncommitted files that a run takes along: requirements, specs, contracts and what `compile` wrote. */
export function listUncommittedFactoryFiles(rootDir: string): string[] {
  const sorted = sortDirtyFiles(rootDir);
  return sorted ? pathsOf(sorted.factory, sorted.checkout.prefix) : [];
}

/** Project-relative uncommitted files of the person, for a run that works in another folder and so holds nothing back. */
export function listUncommittedUserFiles(rootDir: string): string[] {
  const sorted = sortDirtyFiles(rootDir);
  return sorted ? pathsOf(sorted.mine, sorted.checkout.prefix) : [];
}

/**
 * Records which uncommitted files belong to the person running the Factory. Call once before a run touches git.
 * `taskOutputPaths` are project-relative: on a resume, uncommitted task output is the Factory's own unfinished work.
 * `leaveOut` are project-relative globs of Factory files that should stay local.
 */
export function holdBackUserFiles(rootDir: string, taskOutputPaths: string[] = [], leaveOut: string[] = []): HeldFilesReport {
  const sorted = sortDirtyFiles(rootDir, taskOutputPaths);
  if (!sorted) return { held: [], partiallyStaged: [] };
  const { mine, checkout } = sorted;
  const { top, prefix, stateFile, copiesDir } = checkout;
  const held = pathsOf(mine);

  fs.rmSync(copiesDir, { recursive: true, force: true });
  for (const file of held) {
    const source = path.join(top, file);
    const stat = statInside(top, file); // Not through a folder that is a symlink now
    if (!stat?.isFile() || stat.size > MAX_COPY_BYTES) continue;
    fs.mkdirSync(path.dirname(path.join(copiesDir, file)), { recursive: true });
    fs.copyFileSync(source, path.join(copiesDir, file));
  }
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  atomicWriteFileSync(stateFile, `${JSON.stringify({ files: held, leaveOut: leaveOut.map((g) => `${prefix}${g}`) } satisfies HeldState, null, 2)}\n`);
  return { held, partiallyStaged: mine.filter((f) => f.partiallyStaged).map((f) => f.path) };
}

/** Held files that are still uncommitted, relative to the repository root. */
export function listHeldUserFiles(rootDir: string): string[] {
  const checkout = resolveCheckout(rootDir);
  const state = checkout && readState(checkout.stateFile);
  if (!state || state.files.length === 0) return [];
  const dirty = new Set(listDirty(rootDir).map((f) => f.path));
  return state.files.filter((f) => dirty.has(f));
}

/** Same list relative to `rootDir`, for comparing with task output paths. Files outside the project are left out. */
export function listHeldProjectFiles(rootDir: string): string[] {
  const held = listHeldUserFiles(rootDir);
  if (held.length === 0) return [];
  const prefix = resolveCheckout(rootDir)?.prefix ?? "";
  return held.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length));
}

const excluding = (held: string[]) => [":/", ...held.map((f) => `:(top,exclude,literal)${f}`)].join("\0");
const PATHSPEC_STDIN = ["--pathspec-from-file=-", "--pathspec-file-nul"];

/**
 * Takes held files out of the index, where they would ride along with our commits and make git refuse any merge.
 * Their content on disk is untouched; `holdBackUserFiles` reports the partly staged ones this would lose data for.
 */
export function unstageHeldFiles(rootDir: string, held: string[] = listHeldUserFiles(rootDir)): void {
  if (held.length === 0) return;
  git(["reset", "-q", ...PATHSPEC_STDIN], rootDir, held.map((f) => `:(top,literal)${f}`).join("\0"));
}

/**
 * Git refuses to merge into a checkout with staged files, even unrelated ones. Takes them out of the index; the result
 * stages them again. Throws for a file whose staged version differs from the one on disk, because that version would be lost.
 */
export function setStagedFilesAside(checkout: string): () => void {
  const list = (...args: string[]) => git(["diff", "--name-only", "--no-renames", "-z", ...args], checkout).stdout.split("\0").filter(Boolean);
  const staged = list("--cached");
  if (staged.length === 0) return () => {};
  const edited = new Set(list());
  const partly = staged.filter((f) => edited.has(f));
  if (partly.length > 0) {
    throw new RunError("local-changes", `Partly staged changes in ${checkout} would be lost: ${partly.join(", ")}. Commit, stash or fully stage them, then run again.`);
  }
  unstageHeldFiles(checkout, staged);
  return () => void git(["add", "-A", ...PATHSPEC_STDIN], checkout, staged.map((f) => `:(top,literal)${f}`).join("\0"));
}

/** Stages every change except held and left-out files, and values of reconciled data. Returns false when there is nothing for the Factory to commit. */
export function stageFactoryChanges(rootDir: string): boolean {
  const held = listHeldUserFiles(rootDir);
  const checkout = resolveCheckout(rootDir);
  const leaveOut = (checkout && readState(checkout.stateFile)?.leaveOut) ?? [];
  const leaveOutPrivate = () => git(["reset", "-q", "--", ...PRIVATE_RECONCILE_GLOBS], rootDir).ok;
  if (held.length === 0 && leaveOut.length === 0) return git(["add", "-A"], rootDir).ok && leaveOutPrivate();
  unstageHeldFiles(rootDir, held);
  const add = git(["add", "-A", ...PATHSPEC_STDIN], rootDir, excluding(held));
  if (!add.ok) throw new RunError("environment", `Could not stage changes without your uncommitted files: ${add.stderr}`);
  // Not part of the exclusions above: git refuses to exclude something that .gitignore already covers
  if (leaveOut.length > 0) git(["reset", "-q", ...PATHSPEC_STDIN], rootDir, leaveOut.map((g) => `:(top,glob)${g}`).join("\0"));
  if (!leaveOutPrivate()) throw new RunError("environment", "Could not keep values of reconciled data out of the commit.");
  return !git(["diff", "--cached", "--quiet"], rootDir).ok;
}

export function hasFactoryChanges(rootDir: string): boolean {
  const held = new Set(listHeldUserFiles(rootDir));
  return listDirty(rootDir).some((f) => !held.has(f.path));
}

/** Stashes the Factory's own uncommitted state, leaving held files in place. Returns whether a stash was made. */
export function stashFactoryChanges(rootDir: string, message: string): boolean {
  const held = listHeldUserFiles(rootDir);
  const res =
    held.length === 0
      ? git(["stash", "push", "-m", message], rootDir)
      : git(["stash", "push", "-m", message, ...PATHSPEC_STDIN], rootDir, excluding(held));
  return res.ok && !res.stdout.includes("No local changes to save");
}

/**
 * Undoes a worker's edit to a tracked file. A held file goes back to the person's uncommitted version;
 * anything else goes back to the last commit. False when it was not put back, also because that would write outside of the
 * repository: a worker can have made a symlink of one of its folders.
 */
export function revertWorkerEdit(rootDir: string, relPath: string): boolean {
  const checkout = resolveCheckout(rootDir);
  const repoPath = `${checkout?.prefix ?? ""}${relPath}`;
  if (checkout && readState(checkout.stateFile)?.files.includes(repoPath)) {
    const copy = path.join(checkout.copiesDir, repoPath);
    const target = path.join(checkout.top, repoPath);
    if (!fs.existsSync(copy) || notAFolder(checkout.top, repoPath) || statInside(checkout.top, repoPath)?.isDirectory()) return false;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // A new file that takes the place of the old one: that can be a link to a file elsewhere, which would get the content
    const next = path.join(path.dirname(target), `.${crypto.randomBytes(6).toString("hex")}.sdd-restore`);
    try {
      fs.copyFileSync(copy, next);
      fs.renameSync(next, target);
    } finally {
      fs.rmSync(next, { force: true });
    }
    return true;
  }
  if (!git(["ls-files", "--error-unmatch", "--", relPath], rootDir).ok) return false;
  return git(["checkout", "--", relPath], rootDir).ok;
}

/**
 * Clears any held-file state for a coordinator-owned worktree (E5: hold-back is disabled there).
 */
export function clearHeldUserFiles(rootDir: string): void {
  const checkout = resolveCheckout(rootDir);
  if (!checkout) return;
  fs.rmSync(checkout.stateFile, { force: true });
  fs.rmSync(checkout.copiesDir, { recursive: true, force: true });
}

/**
 * Saves what an interrupted run, or a person, left uncommitted in a worktree of the coordinator, and resets it to its last
 * commit (E5). What is staged, on disk, new, and ignored but in the way are patches of their own, byte by byte. While there
 * are conflicts, or the folder is not on `branch`, nothing is changed; that is looked at again after everything was saved.
 */
export function quarantineAndResetCoordinatorWorktree(
  rootDir: string,
  writePatch: (tag: string, content: Buffer) => string,
  tag = "interrupted-effect",
  branch?: string,
): { hadDirtyFiles: boolean; quarantinePatchPath?: string; dirtyFiles: string[] } {
  clearHeldUserFiles(rootDir);
  const [top, tipSha] = ["--show-toplevel", "HEAD"].map((what) => {
    const res = git(["rev-parse", what], rootDir);
    if (!res.ok) throw new RunError("environment", `Cannot look for uncommitted files in ${rootDir}: ${res.stderr}`);
    return res.stdout.replace(/\n$/, "");
  });
  let quarantinePatchPath: string | undefined;
  const { clean, patches, unseen } = saveLeftovers(top, { tipSha, oldSha: tipSha, branch }, ({ kind, patch }) => {
    const saved = writePatch(`${tag}-${kind}`, patch);
    if (kind !== "staged" || !quarantinePatchPath) quarantinePatchPath = saved; // The files on disk say more than the index
  });
  if (!clean) resetTo(top, { tipSha, branch }, unseen, patches);
  return { hadDirtyFiles: patches.length > 0, quarantinePatchPath, dirtyFiles: [...new Set(patches.flatMap((p) => p.files))] };
}
