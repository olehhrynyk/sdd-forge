import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertNoSymlinkOnPath, readPlainFile, withFileLockSync } from "./factory/concurrency.ts";

/**
 * Where `sdd observe` keeps its results, and whether it may watch agents while they work. Off unless a person turned it on.
 *
 * One folder for the main checkout and all its worktrees, in the folder of Git, so nothing of it is ever committed. Everybody
 * asks `resolveObserverStateDir` for it: the commands, the `Stop` hook and the Factory. Reading makes no file and no folder.
 */

/** Something else is where a file or folder of the observer belongs. The message is safe to print. */
export class UnsafeObserverFiles extends Error {
  constructor() {
    super("The folder of the observer cannot be trusted: a link, or something else that does not belong there, is in the place of one of its files. Nothing was changed.");
  }
}

const isThere = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

/** Bounded, pipe-only Git lookup so disabled observer discovery never creates temporary files on disk. Retries once on empty pipe output. */
export function gitRevParsePipe(option: "--show-toplevel" | "--git-common-dir", cwd: string): string {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const proc = Bun.spawnSync(["git", "rev-parse", option], {
        cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        timeout: 5_000,
      });
      if (proc.exitCode !== 0) return "";
      const out = proc.stdout ? Buffer.from(proc.stdout.subarray(0, 64 * 1024)).toString("utf8").trim() : "";
      if (out) return out;
    } catch {
      return "";
    }
  }
  return "";
}

/** Canonical Git common directory for `cwd`, or null outside of a Git repository. Independent of `SDD_STATE_DIR`. */
export function canonicalGitCommonDir(cwd: string): string | null {
  try {
    const here = fs.realpathSync(cwd);
    const common = gitRevParsePipe("--git-common-dir", here);
    if (!common) return null;
    return fs.realpathSync(path.resolve(here, common));
  } catch {
    return null;
  }
}

/** Every owned folder from the state root down to `dir`. A link or non-directory there could lead anywhere. */
function assertOwnFolders(root: string, dir: string): void {
  const rel = path.relative(root, dir);
  const folders = [root];
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    let cur = root;
    for (const part of rel.split(path.sep)) {
      cur = path.join(cur, part);
      folders.push(cur);
    }
  } else {
    folders.push(path.dirname(dir), dir);
  }
  for (const folder of folders) {
    const stat = isThere(folder);
    if (!stat) return;
    if (!stat.isDirectory()) throw new UnsafeObserverFiles();
  }
}

/** The folder, which may not be there yet. Null outside of a Git repository. Throws when it is not safe to use. */
export function locateObserverStateDir(cwd: string, env: Record<string, string | undefined> = process.env): string | null {
  const commonDir = canonicalGitCommonDir(cwd);
  if (!commonDir) return null;
  const override = env.SDD_STATE_DIR;
  let root: string;
  let dir: string;
  if (override) {
    // A relative one would be another folder for each program that reads it
    if (!path.isAbsolute(override)) throw new UnsafeObserverFiles();
    root = path.resolve(override);
    try {
      assertNoSymlinkOnPath(root, "the observer");
    } catch {
      throw new UnsafeObserverFiles();
    }
    // Bind override state to its originating Git repository so unrelated repos sharing SDD_STATE_DIR never mix.
    const repoKey = crypto.createHash("sha256").update(commonDir).digest("hex").slice(0, 16);
    dir = path.join(root, "observer", repoKey);
  } else {
    root = path.join(commonDir, "sdd-state");
    dir = path.join(root, "observer");
  }
  assertOwnFolders(root, dir);
  return dir;
}

/** The same for everything that only watches: null whenever the folder cannot be found or trusted, and then nothing is watched. */
export function resolveObserverStateDir(cwd: string, env?: Record<string, string | undefined>): string | null {
  try {
    return locateObserverStateDir(cwd, env);
  } catch {
    return null;
  }
}

// --- Files ------------------------------------------------------------------------------------

const MAX_BYTES = { "state.json": 4 * 1024, "ledger.jsonl": 64 * 1024 * 1024 } as const;
type ObserverFile = keyof typeof MAX_BYTES;

function assertOrdinary(file: string): void {
  const stat = isThere(file);
  if (stat && !stat.isFile()) throw new UnsafeObserverFiles();
}

function assertDirChain(dir: string): void {
  const parent = path.dirname(dir);
  const folders = path.basename(parent) === "observer" ? [path.dirname(parent), parent, dir] : [parent, dir];
  for (const folder of folders) {
    const stat = isThere(folder);
    if (!stat) return;
    if (!stat.isDirectory()) throw new UnsafeObserverFiles();
  }
}

/** Empty when there is none. */
export function readObserverFile(dir: string, name: ObserverFile): string {
  assertDirChain(dir);
  const file = path.join(dir, name);
  const stat = isThere(file);
  if (!stat) return "";
  if (!stat.isFile()) throw new UnsafeObserverFiles();
  return readPlainFile(file, MAX_BYTES[name])?.toString("utf8") ?? "";
}

/** Only with the lock. */
export function appendToLedger(dir: string, text: string): void {
  const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  assertDirChain(dir);
  const file = path.join(dir, "ledger.jsonl");
  assertOrdinary(file);
  const fd = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new UnsafeObserverFiles();
    fs.writeFileSync(fd, text);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Nobody else turns the observer on or off, or adds to its results, while `work` runs. That is what makes `off` take effect at
 * once: whoever wants to add something looks at the state again when it has the lock.
 */
export function withObserverLock<T>(dir: string, work: () => T, timeoutMs = 15_000): T {
  assertDirChain(dir);
  fs.mkdirSync(dir, { recursive: true });
  assertDirChain(dir);
  const lock = path.join(dir, "observer.lock");
  assertOrdinary(lock);
  return withFileLockSync(lock, work, { owner: "observe", timeoutMs });
}

// --- On and off -------------------------------------------------------------------------------

/** `generation` is new each time it is turned on, so whoever started before that can tell. */
export type ObserveState = { enabled: true; generation: string; enabledAt: string } | { enabled: false; generation: null };

const OFF: ObserveState = { enabled: false, generation: null };
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Off for everything that is missing, damaged or not an ordinary file. */
export function readStateIn(dir: string): ObserveState {
  try {
    const { enabled, generation, enabledAt } = JSON.parse(readObserverFile(dir, "state.json")) as Record<string, unknown>;
    if (enabled !== true || typeof generation !== "string" || !UUID.test(generation)) return OFF;
    if (typeof enabledAt !== "string" || !Number.isFinite(Date.parse(enabledAt))) return OFF;
    return { enabled, generation, enabledAt };
  } catch {
    return OFF;
  }
}

export function readObserveState(cwd: string, env?: Record<string, string | undefined>): ObserveState {
  const dir = resolveObserverStateDir(cwd, env);
  return dir ? readStateIn(dir) : OFF;
}

function writeState(dir: string, state: object): void {
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW = 0 } = fs.constants;
  const file = path.join(dir, "state.json");
  assertOrdinary(file);
  const staged = path.join(dir, `.state.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const fd = fs.openSync(staged, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  try {
    try {
      fs.writeFileSync(fd, `${JSON.stringify(state)}\n`);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(staged, file);
  } catch (err) {
    fs.rmSync(staged, { force: true });
    throw err;
  }
}

/** Says what is in force afterwards. Turning it on twice changes nothing, so what already runs is still recorded. */
export function switchObserver(dir: string, on: boolean): ObserveState {
  assertDirChain(dir);
  const file = path.join(dir, "state.json");
  assertOrdinary(file);
  if (!on && !isThere(file)) return OFF; // Nothing to write, and no folder to make
  return withObserverLock(dir, () => {
    const now = readStateIn(dir);
    if (now.enabled && on) return now;
    const updatedAt = new Date().toISOString();
    const next: ObserveState = on ? { enabled: true, generation: crypto.randomUUID(), enabledAt: updatedAt } : OFF;
    writeState(dir, { ...next, updatedAt });
    return next;
  });
}
