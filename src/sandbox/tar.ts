/**
 * Archives in the POSIX ustar format, written and read without a program or a package. The reader is for archives that nobody
 * trusts: it looks at every header first and gives nothing back when one of them is wrong, so a caller has not written a byte
 * by then. It only knows ordinary files, folders and, where a caller asks for them, symlinks that stay inside.
 */

const BLOCK = 512;
const MAX_NAME = 100;
const MAX_PREFIX = 155;
const TEXT = new TextDecoder("utf-8", { fatal: true });

export type TarEntry =
  | { kind: "file"; path: string; mode: 0o644 | 0o755; data: Uint8Array }
  | { kind: "dir"; path: string }
  | { kind: "symlink"; path: string; target: string };

export class TarError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TarError";
  }
}
const refuse = (message: string): never => {
  throw new TarError(message);
};

// --- Writing ------------------------------------------------------------------------------------------------------------

/** The two fields that a path is divided into, at a `/`. */
function splitPath(path: string): { name: Buffer; prefix: Buffer } {
  const whole = Buffer.from(path, "utf8");
  if (whole.length <= MAX_NAME) return { name: whole, prefix: Buffer.alloc(0) };
  for (let at = whole.length - 1; at > 0; at--) {
    if (whole[at] !== 0x2f) continue;
    const name = whole.subarray(at + 1);
    if (name.length > MAX_NAME) break;
    if (name.length > 0 && at <= MAX_PREFIX) return { name, prefix: whole.subarray(0, at) };
  }
  return refuse(`The path '${path}' is too long for the archive (${whole.length} bytes, with at most ${MAX_NAME} for its last part and ${MAX_PREFIX} before it).`);
}

function header(entry: TarEntry): Buffer {
  const block = Buffer.alloc(BLOCK);
  const octal = (value: number, at: number, length: number): void => void block.write(value.toString(8).padStart(length - 1, "0"), at, "ascii");
  const isDir = entry.kind === "dir";
  const { name, prefix } = splitPath(isDir ? `${entry.path}/` : entry.path);
  name.copy(block, 0);
  octal(entry.kind === "file" ? entry.mode : isDir ? 0o755 : 0o777, 100, 8);
  octal(0, 108, 8); // Whoever unpacks it owns the files
  octal(0, 116, 8);
  octal(entry.kind === "file" ? entry.data.byteLength : 0, 124, 12);
  octal(0, 136, 12);
  block.write(entry.kind === "file" ? "0" : isDir ? "5" : "2", 156, "ascii");
  if (entry.kind === "symlink") {
    const target = Buffer.from(entry.target, "utf8");
    if (target.length > MAX_NAME) refuse(`The target of the symlink '${entry.path}' is too long for the archive.`);
    target.copy(block, 157);
  }
  block.write("ustar\0" + "00", 257, "latin1");
  prefix.copy(block, 345);
  block.fill(0x20, 148, 156);
  octal(block.reduce((sum, byte) => sum + byte, 0), 148, 7);
  block[154] = 0;
  return block;
}

/** Throws a `TarError` for a path that the format has no room for: nothing is ever left out of an archive without a word. */
export function writeTar(entries: Iterable<TarEntry>): Buffer {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    const problem = pathProblem(entry.path);
    if (problem) refuse(`'${entry.path}' ${problem}.`);
    parts.push(header(entry));
    if (entry.kind !== "file") continue;
    parts.push(entry.data);
    const rest = entry.data.byteLength % BLOCK;
    if (rest > 0) parts.push(Buffer.alloc(BLOCK - rest));
  }
  parts.push(Buffer.alloc(2 * BLOCK));
  return Buffer.concat(parts);
}

// --- Reading ------------------------------------------------------------------------------------------------------------

export interface ReadTarOptions {
  /** Files, folders and symlinks together. */
  maxEntries: number;
  /** Of all files together. */
  maxBytes: number;
  /** Relative ones that do not lead out of the archive. Without this every symlink is an error. */
  allowSymlinks?: boolean;
  /** Whether `A` and `a`, and both Unicode forms of an accent, are the same file where it is unpacked. Left out: as on this computer usually. */
  foldsCase?: boolean;
  /** Says why a path is not taken, or null. On top of what is always refused. */
  refusePath?: (path: string) => string | null;
}

/** What is wrong with the name of an entry, whoever made it. */
function pathProblem(path: string): string | null {
  if (path === "") return "has no name";
  if (path.startsWith("/") || /^[a-z]:/i.test(path)) return "is an absolute path";
  if (/[\0-\x1f\x7f\\]/.test(path)) return "has a control character or a backslash in its name";
  const parts = path.split("/");
  if (parts.includes("..")) return "leads out of the archive";
  if (parts.some((part) => part === "" || part === ".")) return "is not written in its shortest form";
  return null;
}

/** Where a relative symlink leads, from the top of the archive. Null: out of it. */
export function symlinkLeadsTo(path: string, target: string): string | null {
  if (target === "" || target.startsWith("/") || /[\0-\x1f\x7f\\]/.test(target)) return null;
  const at = path.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") at.push(part);
    else if (at.pop() === undefined) return null;
  }
  return at.join("/");
}

function readNumber(field: Uint8Array, what: string): number {
  const digits = Buffer.from(field).toString("latin1").replace(/[\0 ]+$/, "").trimStart();
  // The first bit set means base 256, for files of more than 8 GB. Nothing here is that large
  if (!/^[0-7]{1,11}$/.test(digits)) return refuse(`The archive has ${what} that cannot be read.`);
  return Number.parseInt(digits, 8);
}
function readText(field: Uint8Array): string {
  const end = field.indexOf(0);
  try {
    return TEXT.decode(end === -1 ? field : field.subarray(0, end));
  } catch {
    return refuse("The archive has a name that is no UTF-8.");
  }
}

const TYPES: Record<string, string> = { "1": "a hard link", "2": "a symlink", "3": "a character device", "4": "a block device", "6": "a named pipe", "7": "a contiguous file", x: "an extended header", g: "an extended header", L: "a GNU long name", K: "a GNU long name", S: "a sparse file" };

/**
 * Reads an archive that anybody can have made. Throws a `TarError` before anything is returned when an entry is no ordinary
 * file or folder, leads somewhere else, has rights such as setuid, is there twice, or is inside of something that is no
 * folder, and when there are too many of them or too much in them. The data are parts of `archive` and not copies.
 */
export function readTar(archive: Uint8Array, opts: ReadTarOptions): TarEntry[] {
  const { foldsCase = process.platform !== "linux" } = opts;
  const entries: TarEntry[] = [];
  const seen = new Map<string, TarEntry["kind"]>();
  let bytes = 0;
  let at = 0;
  for (;;) {
    if (at + BLOCK > archive.byteLength) return refuse("The archive ends in the middle.");
    const block = archive.subarray(at, at + BLOCK);
    at += BLOCK;
    if (block.every((byte) => byte === 0)) break;

    const sum = block.reduce((total, byte, i) => total + (i >= 148 && i < 156 ? 0x20 : byte), 0);
    if (readNumber(block.subarray(148, 156), "a checksum") !== sum) return refuse("The archive has a header with a wrong checksum.");
    if (Buffer.from(block.subarray(257, 263)).toString("latin1") !== "ustar\0") return refuse("The archive is not in the ustar format.");
    const prefix = readText(block.subarray(345, 500));
    const named = `${prefix ? `${prefix}/` : ""}${readText(block.subarray(0, 100))}`;
    const type = String.fromCharCode(block[156] || 0x30);
    const mode = readNumber(block.subarray(100, 108), "rights");
    const size = readNumber(block.subarray(124, 136), "a size");

    const path = type === "5" ? named.replace(/\/$/, "") : named;
    const problem = pathProblem(path) ?? opts.refusePath?.(path);
    if (problem) return refuse(`The archive has '${path.slice(0, 200)}', which ${problem}.`);
    if (type !== "0" && type !== "5" && !(type === "2" && opts.allowSymlinks)) return refuse(`The archive has '${path}', which is ${TYPES[type] ?? `of the unknown kind ${JSON.stringify(type)}`} and not an ordinary file.`);
    if ((mode & 0o7000) !== 0) return refuse(`The archive has '${path}' with special rights (mode ${mode.toString(8)}).`);
    const key = foldsCase ? path.normalize("NFC").toLowerCase() : path;
    if (seen.has(key)) return refuse(`The archive has '${path}' twice.`);
    for (let slash = key.indexOf("/"); slash !== -1; slash = key.indexOf("/", slash + 1)) {
      const parent = seen.get(key.slice(0, slash));
      if (parent !== undefined && parent !== "dir") return refuse(`The archive has '${path}' inside of something that is no folder.`);
    }
    seen.set(key, type === "0" ? "file" : type === "5" ? "dir" : "symlink");
    if (seen.size > opts.maxEntries) return refuse(`The archive has more than ${opts.maxEntries} files and folders.`);
    if (type !== "0" && size !== 0) return refuse(`The archive has '${path}', which has contents and is no file.`);

    if (type === "5") entries.push({ kind: "dir", path });
    else if (type === "2") {
      const target = readText(block.subarray(157, 257));
      if (symlinkLeadsTo(path, target) === null) return refuse(`The archive has the symlink '${path}', which leads out of it.`);
      entries.push({ kind: "symlink", path, target });
    } else {
      bytes += size;
      if (bytes > opts.maxBytes) return refuse(`The files in the archive have more than the ${opts.maxBytes} bytes that are allowed.`);
      if (at + size > archive.byteLength) return refuse("The archive ends in the middle of a file.");
      entries.push({ kind: "file", path, mode: (mode & 0o111) !== 0 ? 0o755 : 0o644, data: archive.subarray(at, at + size) });
      at += Math.ceil(size / BLOCK) * BLOCK;
    }
  }
  // Something may come before its folder. One that comes before what turns out to be a file or a symlink is caught here
  for (const key of seen.keys()) {
    for (let slash = key.indexOf("/"); slash !== -1; slash = key.indexOf("/", slash + 1)) {
      const parent = seen.get(key.slice(0, slash));
      if (parent !== undefined && parent !== "dir") return refuse(`The archive has '${key}' inside of something that is no folder.`);
    }
  }
  if (!archive.subarray(at).every((byte) => byte === 0)) return refuse("The archive has something after its end.");
  return entries;
}
