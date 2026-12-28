import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireConcurrencySlot, resolveRepoStateDir, resolveWorktreesDir, withFileLockSync } from "./factory/concurrency.ts";
import { GIT_AUTHOR_FLAGS } from "./factory/vcs/index.ts";
import { folderOfBranch } from "./factory/worktree.ts";
import { resolveConfinedNoSymlink } from "./goal/spec.ts";
import { isPrivateInboxPath, PRIVATE_INBOX_REFUSAL } from "./private-inbox.ts";
import { runCommand } from "./run-command.ts";
import { scanStagedSecrets } from "./secret-scanner.ts";

/**
 * Every evolve run works in its own Git worktree, so several can run at once and none touches the person's checkout.
 *
 *   sdd/evolve-imp-7f3a9c2-<slug>             one idea: brief, arena log, proposal, later the code; the PR comes from here
 *   sdd/evolve-imp-7f3a9c2-<slug>-attempt-1   work in progress, or work that did not pass
 *   sdd/evolve-run-<run id>                   the log of an arena run without a winner
 */
const PREFIX = "sdd/evolve-";
const RUN_PREFIX = `${PREFIX}run-`;
const ATTEMPT = /-attempt-(\d+)$/;
const WORKTREE_FOLDER = "sdd-evolve-";
/** Longer than any run. The lock of a process that died is taken over at once. */
const LOCK_TTL_MS = 6 * 60 * 60_000;

export function git(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const proc = runCommand(["git", "-c", "core.quotepath=off", ...args], { cwd });
  return { ok: proc.exitCode === 0, stdout: proc.stdout.toString().trim(), stderr: proc.stderr.toString().trim() };
}

function mustGit(args: string[], cwd: string): string {
  const res = git(args, cwd);
  if (!res.ok) throw new Error(`Git: ${res.stderr || res.stdout}`);
  return res.stdout;
}

const lines = (text: string) => text.split(/\r?\n/).filter(Boolean);
const randomHex = (length: number) => crypto.randomBytes(8).toString("hex").slice(0, length);
const branchExists = (root: string, branch: string) => git(["rev-parse", "--verify", `refs/heads/${branch}`], root).ok;

export const hasCommits = (root: string): boolean => git(["rev-parse", "--verify", "HEAD"], root).ok;

/**
 * Random instead of the next number: people and agents on different branches and machines cannot agree on a next number.
 * Older specs keep theirs (IMP-000 to IMP-024).
 */
export function newImprovementId(taken: Iterable<string>): string {
  const used = new Set([...taken].map((id) => id.toUpperCase()));
  for (;;) {
    const id = `IMP-${randomHex(7)}`;
    if (!used.has(id.toUpperCase())) return id;
  }
}

/** Sorts by time in a branch list, and is unique when several start in the same minute. */
export const newRunId = (now = new Date()): string =>
  `${now.toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-")}-${randomHex(4)}`;

export const ideaBranch = (id: string, slug: string): string => `${PREFIX}${id.toLowerCase()}-${slug}`;
export const runBranch = (runId: string): string => `${RUN_PREFIX}${runId}`;

export interface EvolveBranch {
  /** Name without the remote, e.g. `sdd/evolve-imp-7f3a9c2-x`. */
  name: string;
  /** What Git can read: a local branch, or a teammate's under `refs/remotes/`. */
  ref: string;
}

/** Local branches first, then those that exist only on a remote. Attempts are left out. */
export function listEvolveBranches(root: string): EvolveBranch[] {
  const patterns = [`${PREFIX}imp-*`, `${RUN_PREFIX}*`].flatMap((name) => [`refs/heads/${name}`, `refs/remotes/*/${name}`]);
  const res = git(["for-each-ref", "--format=%(refname)", ...patterns], root);
  const byName = new Map<string, EvolveBranch>();
  for (const ref of res.ok ? lines(res.stdout) : []) {
    const name = ref.slice(ref.indexOf(PREFIX));
    if (!byName.has(name) && !ATTEMPT.test(name)) byName.set(name, { name, ref });
  }
  return [...byName.values()];
}

export const listRunsWithoutWinner = (root: string): EvolveBranch[] =>
  listEvolveBranches(root).filter((b) => b.name.startsWith(RUN_PREFIX));

/** `IMP-7f3a9c2`, a run id, or a branch name. */
export function findEvolveBranch(root: string, name: string): EvolveBranch | null {
  const wanted = name.trim().toLowerCase();
  const all = listEvolveBranches(root);
  return (
    all.find((b) => b.name === wanted || b.name === `${RUN_PREFIX}${wanted}`) ??
    all.find((b) => b.name.startsWith(`${PREFIX}${wanted}-`)) ??
    null
  );
}

export interface BranchFile {
  branch: string;
  /** Relative to the framework root. */
  filePath: string;
  read: () => string;
}

/** Files below `folder` on every evolve branch. */
export function filesOnBranches(root: string, folder: string): BranchFile[] {
  return listEvolveBranches(root).flatMap(({ name, ref }) => {
    const res = git(["ls-tree", "-r", "--name-only", ref, "--", `${folder}/`], root);
    return (res.ok ? lines(res.stdout) : []).map((filePath) => ({
      branch: name,
      filePath,
      read: () => `${mustGit(["show", `${ref}:./${filePath}`], root)}\n`,
    }));
  });
}

/** What the agents will not see, because they work from the last commit. */
export function uncommittedFiles(root: string): string[] {
  return lines(git(["status", "--porcelain", "--no-renames"], root).stdout)
    .map((line) => line.replace(/^.{1,2} +/, ""))
    .filter((file) => !file.startsWith("improvements/"));
}

interface Lock {
  release: () => void;
}

async function tryLock(root: string, name: string): Promise<Lock | null> {
  try {
    const pool = path.join(resolveRepoStateDir(root), "evolve-locks", name.replace(/[^\w.-]+/g, "-"));
    return await acquireConcurrencySlot(pool, 1, { owner: `evolve:${name}`, ttlMs: LOCK_TTL_MS, timeoutMs: 400 });
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Timed out")) return null;
    throw err;
  }
}

/** Runs `fn` unless another process is already working on this idea. */
export async function withIdeaLock<T>(root: string, id: string, fn: () => Promise<T>): Promise<T> {
  const lock = await tryLock(root, id.toLowerCase());
  if (!lock) throw new Error(`Another run is already working on ${id}.`);
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

/**
 * Briefs that need no new run: file name -> why. After a merge an uncommitted brief is still in the person's inbox
 * next to its archived copy.
 */
export function answeredBriefs(root: string): Map<string, string> {
  const archive = path.join(root, "improvements/inbox/archive");
  const archived = fs.existsSync(archive) ? fs.readdirSync(archive) : [];
  return new Map([
    ...filesOnBranches(root, "improvements/inbox/archive").map((f) => [path.basename(f.filePath), `it already has a proposal on ${f.branch}`] as const),
    ...archived.map((file) => [file, "it is already in improvements/inbox/archive/"] as const),
  ]);
}

/** How `claimBriefs` calls a brief in the private folder, where a file can have the name of a public one. */
export const PRIVATE_BRIEF = "private/";

/** One run per brief, so nobody pays twice for the same question. `skipped` says which briefs to leave alone, and why. */
export async function claimBriefs(root: string, fileNames: string[]): Promise<Lock & { skipped: Map<string, string> }> {
  const skipped = new Map<string, string>();
  const locks = new Map<string, Lock>();
  for (const file of fileNames) {
    const lock = await tryLock(root, `brief-${file}`);
    if (lock) locks.set(file, lock);
    else skipped.set(file, "another run is working on it");
  }
  // Only now: the run that held a lock until a moment ago may have answered the brief
  const answered = answeredBriefs(root);
  for (const [file, lock] of locks) {
    const reason = answered.get(file);
    if (!reason) continue;
    skipped.set(file, reason);
    lock.release();
    locks.delete(file);
  }
  return { skipped, release: () => locks.forEach((lock) => lock.release()) };
}

export interface EvolveWorktree {
  /** The framework root inside the worktree. */
  dir: string;
  startBranch: (name: string, at: string) => void;
  /** Commits everything. Null when there is nothing to commit. Throws when a secret or a private note is found. */
  commit: (message: string) => string | null;
  remove: () => void;
}

function asWorktree(root: string, folder: string): EvolveWorktree {
  return {
    dir: path.join(folder, git(["rev-parse", "--show-prefix"], root).stdout),
    startBranch: (name, at) => void mustGit(["checkout", "-q", "--no-track", "-b", name, at], folder),
    commit: (message) => {
      mustGit(["add", "-A"], folder);
      if (git(["diff", "--cached", "--quiet"], folder).ok) return null;
      const staged = mustGit(["diff", "--cached", "--name-only", "-z", "--no-renames", "--diff-filter=d"], folder).split("\0");
      if (staged.some(isPrivateInboxPath)) throw new Error(`Not committed. ${PRIVATE_INBOX_REFUSAL}`);
      const scan = scanStagedSecrets(folder);
      if (!scan.ok) throw new Error(`Not committed, it contains secrets: ${scan.findings.map((f) => `${f.file} (${f.rule})`).join(", ")}`);
      mustGit([...GIT_AUTHOR_FLAGS, "commit", "-q", "-m", message], folder);
      return mustGit(["rev-parse", "--short", "HEAD"], folder);
    },
    remove: () =>
      oneAtATime(root, () => {
        git(["worktree", "remove", "--force", folder], root);
        if (fs.existsSync(folder)) fs.rmSync(folder, { recursive: true, force: true });
        git(["worktree", "prune"], root);
      }),
  };
}

/** Git's list of worktrees is shared by everyone in the repository. The Factory uses the same lock. */
const oneAtATime = <T>(root: string, fn: () => T): T =>
  withFileLockSync(path.join(resolveRepoStateDir(root), "locks", "git-worktree.lock"), fn, { owner: "evolve" });

export function addWorktree(root: string, args: (folder: string) => string[], name = WORKTREE_FOLDER): EvolveWorktree {
  const folder = fs.mkdtempSync(path.join(resolveWorktreesDir(), name));
  try {
    oneAtATime(root, () => mustGit(["worktree", "add", "-q", ...args(folder)], root));
  } catch (err) {
    fs.rmSync(folder, { recursive: true, force: true });
    throw err;
  }
  return asWorktree(root, folder);
}

/** Merges `commit` into what is checked out. On a conflict it throws and names the files. */
function bringIn(worktree: EvolveWorktree, commit: string, what: string): void {
  const merge = git([...GIT_AUTHOR_FLAGS, "merge", "-q", "--no-edit", commit], worktree.dir);
  if (merge.ok) return;
  const files = lines(git(["diff", "--name-only", "--diff-filter=U"], worktree.dir).stdout);
  throw new Error(`'${what}' does not fit the current code: ${files.join(", ") || merge.stderr}. Merge the current code into it by hand first.`);
}

/** The last commit, or an evolve branch brought up to date with it. On no branch yet; new ones start at `at`. */
export function openSnapshot(root: string, from?: EvolveBranch): EvolveWorktree & { at: string } {
  const head = mustGit(["rev-parse", "HEAD"], root);
  const worktree = addWorktree(root, (folder) => ["--detach", folder, from?.ref ?? head]);
  try {
    if (from) bringIn(worktree, head, from.name);
    return { ...worktree, at: mustGit(["rev-parse", "HEAD"], worktree.dir) };
  } catch (err) {
    worktree.remove();
    throw err;
  }
}

/**
 * Only a folder made by `addWorktree` may ever be removed; a person's own folder can have any name. Earlier versions made
 * them in the system's temporary folder.
 */
const isTemporary = (folder: string): boolean =>
  path.basename(folder).startsWith(WORKTREE_FOLDER) &&
  [resolveWorktreesDir(), os.tmpdir()].flatMap((dir) => [dir, fs.realpathSync(dir)]).includes(path.dirname(folder));

export interface Attempt extends EvolveWorktree {
  /** Why the attempt that this one continues did not pass. */
  earlierReason?: string;
  /** Whether anything was changed since the start. */
  hasWork: () => boolean;
  /** Everything passed: the idea's branch gets the work. */
  accept: () => void;
  /**
   * Keeps the work and the reason on the attempt's own branch. Returns its name, or null when there is no work at all: nothing
   * was changed, and it does not continue an earlier attempt.
   */
  setAside: (reason: string) => string | null;
}

/**
 * Work on an idea happens on `<branch>-attempt-<n>` and reaches the idea's branch only when it passes. Whatever ends
 * the run, the idea's branch is clean and the work is not lost. Starts from the latest `base`. Call it inside `withIdeaLock`.
 */
export function startAttempt(
  root: string,
  branch: string,
  base: string,
  opts: {
    continueLast?: boolean;
    /** Added when the branch does not have it: a spec that is only in the person's checkout. */
    proposal?: { filePath: string; content: string };
    onEvent?: (msg: string) => void;
  } = {},
): Attempt {
  const attempts = () =>
    lines(git(["for-each-ref", "--format=%(refname:lstrip=2)", `refs/heads/${branch}-attempt-*`], root).stdout)
      .map((name) => ({ name, n: Number(ATTEMPT.exec(name)?.[1]) }))
      .filter(({ n }) => n > 0)
      .sort((a, b) => a.n - b.n);

  const asAttempt = (worktree: EvolveWorktree, name: string, start: string, continues = false): Attempt => ({
    ...worktree,
    hasWork: () =>
      git(["status", "--porcelain"], worktree.dir).stdout !== "" || mustGit(["rev-parse", "HEAD"], worktree.dir) !== start,
    accept: () => {
      mustGit(["checkout", "-q", branch], worktree.dir);
      mustGit(["merge", "-q", "--ff-only", name], worktree.dir);
      git(["branch", "-D", name], worktree.dir);
    },
    setAside: (reason) => {
      const message = `wip(evolve): did not pass\n\n${reason}`;
      if (worktree.commit(message)) return name;
      // Nothing left to commit, but there is work the reason belongs to: the agent committed it itself, or an earlier attempt did
      if (continues || mustGit(["rev-parse", "HEAD"], worktree.dir) !== start) {
        mustGit([...GIT_AUTHOR_FLAGS, "commit", "-q", "--allow-empty", "-m", message], worktree.dir);
        return name;
      }
      mustGit(["checkout", "-q", "--detach"], worktree.dir);
      git(["branch", "-D", name], worktree.dir);
      return null;
    },
  });

  for (const name of [branch, ...attempts().map((a) => a.name)]) {
    const folder = folderOfBranch(root, name);
    if (!folder) continue;
    if (!isTemporary(folder)) {
      throw new Error(`'${name}' is checked out in ${folder}. Switch that folder to another branch first.`);
    }
    // We hold the lock, so the run that left this folder behind is dead. Its work may have cost real money
    const leftover = asWorktree(root, folder);
    if (name !== branch && fs.existsSync(folder)) {
      try {
        const kept = asAttempt(leftover, name, mustGit(["rev-parse", branch], root)).setAside("The run was interrupted.");
        if (kept) opts.onEvent?.(`[EVOLVE] An earlier run was interrupted. Its work is kept on ${kept}.`);
      } catch (err) {
        throw new Error(`The work of an earlier run is still in ${folder}. Clean up or delete that folder first. ${err instanceof Error ? err.message : err}`);
      }
    }
    leftover.remove();
  }

  if (!branchExists(root, branch)) {
    const remote = listEvolveBranches(root).find((b) => b.name === branch);
    mustGit(["branch", "--no-track", branch, remote?.ref ?? base], root);
  }
  const last = attempts().at(-1);
  const from = opts.continueLast && last ? last.name : branch;
  const name = `${branch}-attempt-${(last?.n ?? 0) + 1}`;
  const worktree = addWorktree(root, (folder) => ["--no-track", "-b", name, folder, from]);

  try {
    bringIn(worktree, base, from);
  } catch (err) {
    worktree.remove();
    git(["branch", "-D", name], root);
    throw err;
  }
  if (opts.proposal) {
    const file = resolveConfinedNoSymlink(worktree.dir, opts.proposal.filePath, "proposal");
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      resolveConfinedNoSymlink(worktree.dir, opts.proposal.filePath, "proposal");
      const tmp = path.join(path.dirname(file), `.proposal-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`);
      const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      try {
        fs.writeFileSync(fd, opts.proposal.content, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.renameSync(tmp, file);
      } catch (err) {
        fs.rmSync(tmp, { force: true });
        throw err;
      }
      worktree.commit(`docs(evolve): add ${path.basename(file, ".md")}`);
    }
  }
  return {
    ...asAttempt(worktree, name, mustGit(["rev-parse", "HEAD"], worktree.dir), from !== branch),
    ...(from === branch ? {} : { earlierReason: git(["log", "-1", "--format=%b", from], root).stdout }),
  };
}
