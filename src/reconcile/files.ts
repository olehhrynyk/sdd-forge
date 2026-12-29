/**
 * Reads files that came from somewhere else, and writes results that can have data in them. A link could show another
 * file than the one that was named, or send the values of the data into a file that Git tracks.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export class InputError extends Error {}
/** Somebody put a link where a file or folder was expected. */
export class LinkError extends InputError {}

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
const at = (p: string): fs.Stats | undefined => fs.lstatSync(p, { throwIfNoEntry: false });

/**
 * The first link among a folder and those above it, or undefined. The folder itself always counts. Those above it count up to
 * the workspace: `/tmp` and `/var` are links on macOS, and nobody can do anything about that.
 */
function linkAbove(folder: string, workspace: string): string | undefined {
  const top = path.resolve(workspace);
  const isWorkspace = (dir: string) => dir === top || at(path.join(dir, ".git")) !== undefined;
  const folders = [path.resolve(folder)];
  while (path.dirname(folders.at(-1)!) !== folders.at(-1)) folders.push(path.dirname(folders.at(-1)!));
  return folders.find((dir, i) => at(dir)?.isSymbolicLink() && dir !== top && (i === 0 || folders.slice(i + 1).some(isWorkspace)));
}

/** Undefined when nothing is there. Throws for a link, for what is no file, and for a file in a folder that is a link. */
export function checkPlainFile(file: string, workspace = process.cwd()): fs.Stats | undefined {
  if (linkAbove(path.dirname(path.resolve(file)), workspace)) throw new LinkError(`'${file}' is in a folder that is a link. Name the real folder.`);
  const stats = at(file);
  if (stats?.isSymbolicLink()) throw new LinkError(`'${file}' is a link. Name the real file.`);
  if (stats && !stats.isFile()) throw new InputError(`'${file}' is not a file.`);
  return stats;
}

/** Undefined when nothing is there. What was looked at is what is read, also when somebody puts a link there in between. */
export function readPlainFile(file: string, workspace?: string): string | undefined {
  const stats = checkPlainFile(file, workspace);
  if (!stats) return undefined;
  let handle: number;
  try {
    handle = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    throw new InputError(`'${file}' cannot be read: ${(err as NodeJS.ErrnoException).code ?? "unknown error"}.`);
  }
  try {
    const opened = fs.fstatSync(handle);
    if (!opened.isFile() || opened.ino !== stats.ino || opened.dev !== stats.dev) throw new InputError(`'${file}' was replaced while it was read.`);
    return fs.readFileSync(handle, "utf8");
  } finally {
    fs.closeSync(handle);
  }
}

export function readInputFile(file: string, workspace?: string): string {
  return readPlainFile(file, workspace) ?? refuse(`'${file}' does not exist.`);
}

function refuse(message: string): never {
  throw new InputError(message);
}

/**
 * Makes the folder for results, and looks at the files that will be written there. Call it before anything is written or
 * recorded, so that a link stops the run while nothing has happened yet.
 */
export function ensureSafeOutputDir(folder: string, names: readonly string[] = [], opts: { workspace?: string; mode?: number } = {}): void {
  const check = () => {
    if (linkAbove(folder, opts.workspace ?? process.cwd())) throw new LinkError(`The folder for the results '${folder}' is a link, or is in one. Name the real folder.`);
    const stats = at(folder);
    if (stats && !stats.isDirectory()) refuse(`'${folder}' is not a folder.`);
    return stats;
  };
  if (!check()) {
    fs.mkdirSync(folder, { recursive: true, ...(opts.mode === undefined ? {} : { mode: opts.mode }) });
    check();
  }
  for (const name of names) checkTarget(folder, name);
}

function checkTarget(folder: string, name: string): string {
  if (name !== path.basename(name) || name === "" || name === "." || name === "..") refuse(`'${name}' is not the name of a file.`);
  const target = path.join(folder, name);
  const stats = at(target);
  if (stats?.isSymbolicLink()) throw new LinkError(`'${target}' is a link, so nothing is written there. Remove it.`);
  if (stats && !stats.isFile()) refuse(`'${target}' is not a file, so nothing is written there.`);
  return target;
}

/**
 * Writes a file in one piece: a new one next to it takes its place. Nothing is ever written through a link, and a program that
 * is stopped leaves the old file as it was. `mode` is for files with values of the data: 0o600.
 */
export function writeSafeOutputFile(folder: string, name: string, content: string, opts: { workspace?: string; mode?: number } = {}): string {
  ensureSafeOutputDir(folder, [], opts.workspace === undefined ? {} : { workspace: opts.workspace });
  const target = checkTarget(folder, name);
  // The name keeps that of the file, so that whatever protects the one protects the other too
  const fresh = path.join(folder, `.${name}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const handle = fs.openSync(fresh, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, opts.mode ?? 0o644);
  try {
    try {
      fs.writeFileSync(handle, content);
    } finally {
      fs.closeSync(handle);
    }
    checkTarget(folder, name);
    fs.renameSync(fresh, target);
  } catch (err) {
    fs.rmSync(fresh, { force: true });
    throw err;
  }
  return target;
}
