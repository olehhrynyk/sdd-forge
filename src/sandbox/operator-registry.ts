import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertSafeGlobalStateFile } from "../factory/concurrency.ts";
import { RunError } from "../factory/problems.ts";

/**
 * Files that only the operator of this computer may write, because they say which programs run here, with which credentials,
 * and which other computers are trusted: `resolvers.yaml` and `remotes.yaml` in the global state folder, and what they name.
 * No agent, project or goal may be able to put one there. Nothing in here ever makes a file or a folder.
 */

export const RESOLVERS_FILE = "resolvers.yaml";
export const REMOTES_FILE = "remotes.yaml";
const MAX_REGISTRY_BYTES = 256 * 1024;
const WRITABLE_BY_OTHERS = 0o022;

const refuse = (message: string): never => {
  throw new RunError("settings", message);
};

/** `/tmp`, `/var` and `/etc` of macOS, which the system itself makes as links to `/private`. */
const isSystemAlias = (dir: string): boolean =>
  process.platform === "darwin" && /^\/(?:tmp|var|etc)$/.test(dir) && fs.readlinkSync(dir) === `private${dir}`;

const ancestorsOf = (file: string): string[] => {
  const found: string[] = [];
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    found.push(dir);
    if (path.dirname(dir) === dir) return found;
  }
};

/** The folder itself, or one above it, that is a checkout. A linked worktree has a file named `.git`. */
export const enclosingRepository = (dir: string): string | null =>
  [dir, ...ancestorsOf(dir)].find((at) => fs.lstatSync(path.join(at, ".git"), { throwIfNoEntry: false }) !== undefined) ?? null;

const isInside = (top: string, file: string): boolean => {
  const rel = path.relative(top, file);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
/** In both spellings, because `/tmp` and `/private/tmp` are the same folder on macOS. */
const spellings = (file: string): string[] => {
  const abs = path.resolve(file);
  try {
    return [...new Set([abs, fs.realpathSync(abs)])];
  } catch {
    return [abs];
  }
};
const isInProject = (rootDir: string | null | undefined, file: string): boolean =>
  Boolean(rootDir) && spellings(rootDir!).some((top) => spellings(file).some((at) => isInside(top, at)));

/** On POSIX: ours (or of root, for programs of the system), and nobody else can write to it. */
function assertOwned(file: string, stat: fs.Stats, what: string, opts: { rootMayOwn?: boolean } = {}): void {
  const uid = process.getuid?.();
  if (uid === undefined) return; // Windows has neither
  if (stat.uid !== uid && !(opts.rootMayOwn && stat.uid === 0)) refuse(`${what}: '${file}' belongs to another user (uid ${stat.uid}), so it is not trusted.`);
  if ((stat.mode & WRITABLE_BY_OTHERS) !== 0) refuse(`${what}: '${file}' can be written by others (mode ${(stat.mode & 0o777).toString(8)}), so it is not trusted. Take that away: chmod go-w '${file}'`);
}

/** Bun reads `.env` files of the folder it is started in before any code runs. One of them must not say where the operator's files are. */
export function assertNotRedirected(rootDir: string | null | undefined, what: string): void {
  const chosen = process.env.SDD_GLOBAL_STATE_DIR?.trim();
  if (!chosen) return;
  const dirs = new Set<string>();
  const addWithAncestors = (start: string) => {
    const abs = path.resolve(start);
    dirs.add(abs);
    const repo = enclosingRepository(abs);
    if (repo) dirs.add(path.resolve(repo));
  };
  addWithAncestors(process.cwd());
  if (rootDir) addWithAncestors(rootDir);
  for (const dir of dirs) {
    // Case-insensitive match catches `.ENV` on case-insensitive macOS/Windows filesystems as well as `.env.*`
    const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => /^\.env(?:\.|$)/i.test(name) && !/\.(?:example|sample|template|schema)$/i.test(name)) : [];
    for (const name of names) {
      let text: string;
      try {
        text = fs.readFileSync(path.join(dir, name), "utf8");
      } catch {
        continue;
      }
      if (/^\s*(?:export\s+)?SDD_GLOBAL_STATE_DIR\s*[=:]/im.test(text)) refuse(`${what}: '${path.join(dir, name)}' sets SDD_GLOBAL_STATE_DIR. A file of a project must not say where the settings of this computer are. Take it out, or set it in your shell.`);
    }
  }
}

/**
 * The path of a file of the operator in the global state folder. On top of what `assertSafeGlobalStateFile` refuses (symlinks),
 * neither the folder nor the file may be in the project or in any checkout, belong to somebody else, or be writable by others.
 * `rootDir` is null where no project is known; whatever is in a repository is refused all the same.
 */
export function assertSafeOperatorRegistryFile(fileName: string, rootDir: string | null, what: string): string {
  assertNotRedirected(rootDir, what);
  const file = assertSafeGlobalStateFile(fileName, what);
  const dir = path.dirname(file);
  if (isInProject(rootDir, dir)) refuse(`${what}: the global state folder ${dir} is inside of the project ${rootDir}, where agents can write. Set SDD_GLOBAL_STATE_DIR to a folder outside of it.`);
  const real = fs.existsSync(dir) ? fs.realpathSync(dir) : dir;
  const repository = enclosingRepository(real);
  if (repository) refuse(`${what}: the global state folder ${dir} is inside of the git repository ${repository}, where agents can write. Set SDD_GLOBAL_STATE_DIR to a folder outside of every checkout.`);
  const folder = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (folder) assertOwned(dir, folder, what);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat) assertOwned(file, stat, what);
  return file;
}

/** What such a file says. Null: there is none. What was opened is looked at once more, in case somebody changed it meanwhile. */
export function readOperatorRegistryFile(fileName: string, rootDir: string | null, what: string): string | null {
  const file = assertSafeOperatorRegistryFile(fileName, rootDir, what);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) refuse(`${what}: '${file}' is not a regular file.`);
    if (stat.size > MAX_REGISTRY_BYTES) refuse(`${what}: '${file}' has more than ${MAX_REGISTRY_BYTES} bytes.`);
    assertOwned(file, stat, what);
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** The mapping at the top of such a file. Null: there is no file. */
export function readOperatorRegistry(fileName: string, rootDir: string | null, what: string): Record<string, unknown> | null {
  const raw = readOperatorRegistryFile(fileName, rootDir, what);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(raw);
  } catch (err) {
    return refuse(`${what}: ${fileName} in the global state folder is no valid YAML: ${err instanceof Error ? err.message : String(err)}`);
  }
  return isMapping(parsed) ? parsed : refuse(`${what}: ${fileName} in the global state folder must be a YAML mapping.`);
}

export const isMapping = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A file that an entry names, by its absolute path without any symlink. */
export function assertOperatorFile(file: string, what: string, opts: { rootDir?: string | null; executable?: boolean; /** Bits that must not be set, besides that others may write. */ forbiddenMode?: number; outsideRepositories?: boolean } = {}): string {
  if (!path.isAbsolute(file) || path.normalize(file) !== file || file.includes("\0")) refuse(`${what} must be an absolute path without '.' and '..', not '${file}'.`);
  for (const dir of ancestorsOf(file)) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return refuse(`${what}: '${file}' does not exist.`);
    if (stat.isSymbolicLink() && !isSystemAlias(dir)) refuse(`${what}: '${file}' is behind the symlink '${dir}'. Name the file itself: ${realOr(file)}`);
    // Whoever can write to a folder can put another file there. In one with the sticky bit only the owner of a file can
    if (stat.isDirectory() && process.getuid && (stat.mode & 0o002) !== 0 && (stat.mode & 0o1000) === 0) refuse(`${what}: everybody can write to the folder '${dir}', so '${file}' is not trusted.`);
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return refuse(`${what}: '${file}' does not exist.`);
  if (stat.isSymbolicLink()) refuse(`${what}: '${file}' is a symlink. Name the file itself: ${realOr(file)}`);
  if (!stat.isFile()) refuse(`${what}: '${file}' is not a regular file.`);
  assertOwned(file, stat, what, { rootMayOwn: true });
  if (process.getuid && opts.forbiddenMode && (stat.mode & opts.forbiddenMode) !== 0) refuse(`${what}: '${file}' is open to others (mode ${(stat.mode & 0o777).toString(8)}). Close it: chmod 600 '${file}'`);
  if (opts.executable && process.getuid && (stat.mode & 0o111) === 0) refuse(`${what}: '${file}' cannot be executed.`);
  if (opts.outsideRepositories) {
    if (isInProject(opts.rootDir, file)) refuse(`${what}: '${file}' is inside of the project, where agents can write.`);
    const repository = enclosingRepository(fs.realpathSync(path.dirname(file)));
    if (repository) refuse(`${what}: '${file}' is inside of the git repository ${repository}, where agents can write.`);
  }
  return file;
}
function realOr(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return "(it leads nowhere)";
  }
}

/** SHA-256 of the bytes of a file that is not a symlink. */
export function digestOfFile(file: string): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) refuse(`'${file}' is not a regular file.`);
    const hash = crypto.createHash("sha256");
    const chunk = Buffer.alloc(1024 * 1024);
    for (let read = fs.readSync(fd, chunk); read > 0; read = fs.readSync(fd, chunk)) hash.update(chunk.subarray(0, read));
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

// --- Reading an entry -----------------------------------------------------------------------------------------------------

/** Reads the fields of one entry. Every one of them has to be known and right: guessing could widen what the operator allowed. */
export class EntryReader {
  constructor(private readonly entry: Record<string, unknown>, private readonly where: string, known: readonly string[]) {
    const other = Object.keys(entry).find((key) => !known.includes(key));
    if (other !== undefined) this.wrong(`has an unknown setting '${other}'. There are ${known.join(", ")}.`);
    const empty = Object.keys(entry).find((key) => entry[key] === null);
    if (empty !== undefined) this.wrong(`: ${empty} has no value.`);
  }
  wrong(message: string): never {
    throw new RunError("settings", `${this.where}${message.startsWith(":") ? "" : " "}${message}`);
  }
  has(name: string): boolean {
    return this.entry[name] !== undefined;
  }
  text(name: string): string | undefined {
    const value = this.entry[name];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !value.trim() || /[\0\r\n]/.test(value)) return this.wrong(`: ${name} must be a text of one line${typeof value === "number" ? ` (put ${value} in quotes)` : ""}, not ${JSON.stringify(value)}.`);
    return value;
  }
  needText(name: string): string {
    return this.text(name) ?? this.wrong(`needs ${name}.`);
  }
  matching(name: string, re: RegExp, expected: string): string | undefined {
    const value = this.text(name);
    return value === undefined || re.test(value) ? value : this.wrong(`: ${name} must be ${expected}, not ${JSON.stringify(value)}.`);
  }
  oneOf<T extends string>(name: string, values: readonly T[]): T | undefined {
    const value = this.entry[name];
    return value === undefined ? undefined : (values.find((v) => v === value) ?? this.wrong(`: ${name} must be ${values.join(" or ")}, not ${JSON.stringify(value)}.`));
  }
  flag(name: string): boolean | undefined {
    const value = this.entry[name];
    return value === undefined || typeof value === "boolean" ? value : this.wrong(`: ${name} must be true or false, not ${JSON.stringify(value)}.`);
  }
  whole(name: string, min: number, max: number): number | undefined {
    const value = this.entry[name];
    if (value === undefined) return undefined;
    return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : this.wrong(`: ${name} must be a whole number from ${min} to ${max}, not ${JSON.stringify(value)}.`);
  }
  texts(name: string): string[] | undefined {
    const value = this.entry[name];
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string" && item !== "" && !/[\0\r\n]/.test(item))) return this.wrong(`: ${name} must be a list of texts, not ${JSON.stringify(value)}.`);
    return value;
  }
}
