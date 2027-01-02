import fs from "node:fs";
import path from "node:path";

/** The source files of a project, for checks that only read: `sdd factory garden` and `fuzz`. */

/** What is longer was generated or is data. */
export const MAX_GARDEN_FILE_BYTES = 1024 * 1024;

export const IGNORED_WALK_DIRS: ReadonlySet<string> = new Set([".venv", "venv", "__pycache__", "node_modules", ".pytest_cache", ".git", ".mypy_cache"]);

const DEFAULT_EXTENSIONS = [".ts", ".js", ".py", ".sql", ".go", ".rs"];

export interface SourceFile {
  /** From the root, with `/`. */
  rel: string;
  content: string;
}
export type SkippedFileReason = "symlink" | "too_large" | "unreadable";
export interface CollectOptions {
  /** What was left out, so that nobody takes it for clean. */
  onSkip?: (rel: string, reason: SkippedFileReason) => void;
  ignoredDirs?: ReadonlySet<string>;
  maxFileBytes?: number;
}

const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
const posix = (rel: string): string => rel.replaceAll("\\", "/");

/** The text of an ordinary file, or why there is none. It is opened without following a symlink, and never read beyond the limit. */
export function readSourceFile(fullPath: string, maxBytes = MAX_GARDEN_FILE_BYTES): { content: string } | { skipped: SkippedFileReason } {
  const entry = fs.lstatSync(fullPath, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink()) return { skipped: "symlink" };
  let fd: number;
  try {
    fd = fs.openSync(fullPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    return { skipped: (err as NodeJS.ErrnoException).code === "ELOOP" ? "symlink" : "unreadable" };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { skipped: "unreadable" };
    if (stat.size > maxBytes) return { skipped: "too_large" };
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (let n = -1; n !== 0 && length < bytes.length; length += n) n = fs.readSync(fd, bytes, length, bytes.length - length, null);
    return length > maxBytes ? { skipped: "too_large" } : { content: bytes.subarray(0, length).toString("utf8") };
  } catch {
    return { skipped: "unreadable" };
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether a part of the path below the root is a symlink. The root itself may be reached through one (`/tmp` on macOS). */
function leadsThroughSymlink(rootDir: string, relDir: string): boolean {
  let at = rootDir;
  for (const part of posix(relDir).split("/").filter((p) => p && p !== ".")) {
    at = path.join(at, part);
    if (fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
  }
  return false;
}

/** The files of these folders, sorted. A symlink can lead out of the project, so neither a folder nor a file behind one is read. */
export function collectSourceFiles(rootDir: string, relDirs: string[], extensions: readonly string[] = DEFAULT_EXTENSIONS, opts: CollectOptions = {}): SourceFile[] {
  const { onSkip, ignoredDirs = IGNORED_WALK_DIRS, maxFileBytes = MAX_GARDEN_FILE_BYTES } = opts;
  const out: SourceFile[] = [];
  const seen = new Set<string>();
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return onSkip?.(posix(path.relative(rootDir, dir)) || ".", "unreadable");
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = posix(path.relative(rootDir, full));
      if (entry.isSymbolicLink()) {
        if (!ignoredDirs.has(entry.name)) onSkip?.(rel, "symlink");
      } else if (entry.isDirectory()) {
        if (!ignoredDirs.has(entry.name)) walk(full);
      } else if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext)) && !seen.has(rel)) {
        seen.add(rel);
        const read = readSourceFile(full, maxFileBytes);
        if ("content" in read) out.push({ rel, content: read.content });
        else onSkip?.(rel, read.skipped);
      }
    }
  };
  for (const relDir of relDirs) {
    const full = path.join(rootDir, relDir);
    if (leadsThroughSymlink(rootDir, relDir)) onSkip?.(posix(relDir), "symlink");
    else if (fs.lstatSync(full, { throwIfNoEntry: false })?.isDirectory()) walk(full);
  }
  return out;
}

const SEAM_STOPWORDS = new Set(["pure", "cli", "test", "tests", "run", "twice", "with", "and", "from", "plus", "script", "scripts", "comparison", "schema", "harness", "fixtures"]);

export function hasSeamTestReference(seam: string, allTestsText: string, testFiles: SourceFile[], outputPaths: string[] = []): boolean {
  const seamBase = seam.split("(")[0].trim();
  if (!seamBase) return true;
  if (allTestsText.includes(seamBase)) return true;

  // Match dotted / multi-symbol seams (e.g. "ingest.fetch_daily + ingest.write_raw", "scripts/reconcile.py")
  const tokens = seamBase
    .split(/[\s+,/]+/)
    .map((tok) => tok.trim().replace(/^`|`$/g, ""))
    .filter((tok) => tok.length >= 3 && !SEAM_STOPWORDS.has(tok.toLowerCase()));

  const symbolCandidates: string[] = [];
  for (const tok of tokens) {
    symbolCandidates.push(tok);
    if (tok.includes(".")) {
      const parts = tok.split(".").filter((p) => p.length >= 3 && !["py", "ts", "js", "sql"].includes(p));
      symbolCandidates.push(...parts);
    }
  }
  if (symbolCandidates.some((sym) => allTestsText.includes(sym))) return true;

  // Also accept an explicit declared test file in output_paths that contains at least one real test case
  const declaredTestFiles = outputPaths.filter((p) => p.startsWith("tests/"));
  for (const rel of declaredTestFiles) {
    const match = testFiles.find((f) => f.rel === rel);
    if (match && /\b(?:def\s+test_|test\s*\(|it\s*\()/.test(match.content)) {
      return true;
    }
  }
  return false;
}
