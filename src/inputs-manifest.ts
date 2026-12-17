import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type InputCategory = "onboard" | "requirements" | "docs" | "schemas" | "samples" | "evals" | "other";

export interface InputFileEntry {
  /** POSIX path relative to project root, e.g. `inputs/requirements-brief.md` */
  path: string;
  category: InputCategory;
  format: string;
  bytes: number;
  lines?: number;
  /** Full 64-char SHA-256 hex digest of full file bytes */
  sha256: string;
  /** Sanitized metadata-only summary (never contains raw sample/eval data rows) */
  summary: string;
}

export interface InputsManifest {
  exists: boolean;
  inputsSha: string;
  totalFiles: number;
  totalBytes: number;
  truncated: boolean;
  skippedSymlinks: string[];
  files: InputFileEntry[];
}

export interface InputsFingerprintFile {
  path: string;
  sha256: string;
  bytes: number;
}

export interface InputsFingerprint {
  exists: boolean;
  inputsSha: string;
  files: InputsFingerprintFile[];
}

export interface InputsDiff {
  added: string[];
  modified: string[];
  removed: string[];
}

const DEFAULT_MAX_FILES = 100;
const DEFAULT_MAX_PARSE_BYTES = 64 * 1024;

function sanitizeSummary(raw: string, maxLen = 120): string {
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[|`<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function classifyInputPath(relPosixPath: string): InputCategory {
  const norm = relPosixPath.replaceAll("\\", "/").replace(/^\.\//, "");
  const under = norm.startsWith("inputs/") ? norm.slice("inputs/".length) : norm;
  const lower = under.toLowerCase();

  if (lower === "onboard.yaml" || lower === "onboard.yml") return "onboard";
  if (lower.startsWith("docs/")) return "docs";
  if (lower.startsWith("schemas/")) return "schemas";
  if (lower.startsWith("samples/")) return "samples";
  if (lower.startsWith("evals/")) return "evals";
  if (!lower.includes("/") && /^requirements.*\.md$/i.test(lower)) return "requirements";
  if (!lower.includes("/") && lower.endsWith(".md") && lower !== "readme.md") return "requirements";
  return "other";
}

function hashFileFullSha256(fullPath: string): { sha256: string; bytes: number } {
  const buf = fs.readFileSync(fullPath);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  return { sha256, bytes: buf.byteLength };
}

function summarizeInputFile(fullPath: string, category: InputCategory, ext: string, bytes: number): { lines?: number; summary: string } {
  const lowerExt = ext.toLowerCase();
  const isTextLike = [".md", ".txt", ".yaml", ".yml", ".json", ".jsonl", ".sql", ".csv", ".tsv", ".graphql", ".proto", ".avsc"].includes(
    lowerExt,
  );
  if (!isTextLike) {
    return { summary: `binary/opaque (${bytes} bytes)` };
  }

  let text = "";
  try {
    const fd = fs.openSync(fullPath, "r");
    try {
      const readLen = Math.min(bytes, DEFAULT_MAX_PARSE_BYTES);
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, 0);
      text = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { summary: "unreadable" };
  }

  const lines = text.length === 0 ? 0 : text.split(/\r?\n/).length;

  // Strictly metadata-only for samples/ and evals/ — NEVER emit raw cell/row values!
  if (category === "samples" || category === "evals") {
    if (lowerExt === ".csv" || lowerExt === ".tsv") {
      const firstLine = text.split(/\r?\n/)[0] ?? "";
      const sep = lowerExt === ".tsv" ? "\t" : ",";
      const cols = firstLine
        .split(sep)
        .map((c) => c.trim().replace(/^["']|["']$/g, ""))
        .filter((c) => /^[A-Za-z_][A-Za-z0-9_ .-]{0,40}$/.test(c));
      const nonEmptyLines = text.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
      const rowCount = Math.max(0, nonEmptyLines - 1);
      const colPreview = cols.length > 0 ? `; cols=[${cols.slice(0, 8).join(", ")}${cols.length > 8 ? ", ..." : ""}]` : "";
      return { lines, summary: `metadata-only (${rowCount} data row(s)${colPreview})` };
    }
    if (lowerExt === ".jsonl") {
      const nonEmpty = text.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
      return { lines, summary: `metadata-only (${nonEmpty} JSONL record(s))` };
    }
    return { lines, summary: `metadata-only (${lines} line(s), ${bytes} bytes)` };
  }

  if (category === "onboard") {
    return { lines, summary: "Declarative onboarding manifest" };
  }

  if (lowerExt === ".md") {
    const headings = text
      .split(/\r?\n/)
      .filter((l) => /^#{1,2}\s+/.test(l))
      .map((l) => sanitizeSummary(l.replace(/^#{1,2}\s+/, ""), 50))
      .filter(Boolean)
      .slice(0, 3);
    return {
      lines,
      summary: headings.length > 0 ? sanitizeSummary(headings.join(" | "), 120) : `Markdown (${lines} line(s))`,
    };
  }

  if (category === "schemas") {
    if (lowerExt === ".sql") {
      const tables = [...text.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"[\s]*([A-Za-z0-9_.-]+)/gi)]
        .map((m) => m[1])
        .slice(0, 6);
      return {
        lines,
        summary: tables.length > 0 ? `SQL DDL (${tables.join(", ")})` : `SQL schema (${lines} line(s))`,
      };
    }
    return { lines, summary: `${lowerExt.slice(1).toUpperCase() || "TEXT"} schema (${lines} line(s))` };
  }

  return { lines, summary: `${lowerExt.slice(1) || "text"} (${lines} line(s))` };
}

/**
 * Recursively inventories `inputs/` with symlink containment, bounded file count,
 * full-content SHA-256 hashing, and sanitized metadata-only summaries.
 */
export function collectInputsInventory(
  rootDir: string,
  opts?: { maxFiles?: number },
): InputsManifest {
  const inputsDir = path.join(path.resolve(rootDir), "inputs");
  if (!fs.existsSync(inputsDir)) {
    return {
      exists: false,
      inputsSha: "",
      totalFiles: 0,
      totalBytes: 0,
      truncated: false,
      skippedSymlinks: [],
      files: [],
    };
  }

  const maxFiles = opts?.maxFiles ?? DEFAULT_MAX_FILES;
  const realInputsRoot = fs.realpathSync(inputsDir);
  const collected: Array<{ relPath: string; fullPath: string }> = [];
  const skippedSymlinks: string[] = [];
  let truncated = false;

  const walk = (dir: string) => {
    if (collected.length >= maxFiles) {
      truncated = true;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      if (collected.length >= maxFiles) {
        truncated = true;
        return;
      }
      const full = path.join(dir, ent.name);
      const rel = path.relative(path.resolve(rootDir), full).replaceAll(path.sep, "/");

      // Symlink containment check: never follow symlinks escaping inputs/
      if (ent.isSymbolicLink()) {
        try {
          const realTarget = fs.realpathSync(full);
          const relFromRoot = path.relative(realInputsRoot, realTarget);
          if (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
            skippedSymlinks.push(rel);
            continue;
          }
          const st = fs.statSync(realTarget);
          if (st.isDirectory()) {
            walk(realTarget);
          } else if (st.isFile()) {
            collected.push({ relPath: rel, fullPath: realTarget });
          }
        } catch {
          skippedSymlinks.push(rel);
        }
        continue;
      }

      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        collected.push({ relPath: rel, fullPath: full });
      }
    }
  };

  walk(inputsDir);
  collected.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const files: InputFileEntry[] = [];
  let totalBytes = 0;
  const rootHasher = crypto.createHash("sha256");

  for (const item of collected) {
    const category = classifyInputPath(item.relPath);
    const ext = path.extname(item.relPath);
    const { sha256, bytes } = hashFileFullSha256(item.fullPath);
    const { lines, summary } = summarizeInputFile(item.fullPath, category, ext, bytes);
    totalBytes += bytes;
    rootHasher.update(`${item.relPath}:${bytes}:${sha256}\n`);
    files.push({
      path: item.relPath,
      category,
      format: ext ? ext.slice(1).toLowerCase() : "text",
      bytes,
      lines,
      sha256,
      summary,
    });
  }

  const inputsSha = files.length > 0 ? rootHasher.digest("hex").slice(0, 16) : "";
  return {
    exists: true,
    inputsSha,
    totalFiles: files.length,
    totalBytes,
    truncated,
    skippedSymlinks,
    files,
  };
}

/**
 * Deterministic full-content SHA-256 fingerprint of `inputs/**` for provenance & drift detection (IMP-001).
 */
export function computeInputsFingerprint(
  rootDir: string,
  opts?: { maxFiles?: number },
): InputsFingerprint {
  const inv = collectInputsInventory(rootDir, opts);
  return {
    exists: inv.exists && inv.files.length > 0,
    inputsSha: inv.inputsSha,
    files: inv.files.map((f) => ({
      path: f.path,
      sha256: f.sha256.slice(0, 16),
      bytes: f.bytes,
    })),
  };
}

/**
 * Computes exact added/modified/removed input paths between two snapshots.
 */
export function diffInputsFiles(
  previous: InputsFingerprintFile[] | undefined,
  current: InputsFingerprintFile[],
): InputsDiff {
  const prevMap = new Map((previous ?? []).map((f) => [f.path, f.sha256]));
  const currMap = new Map(current.map((f) => [f.path, f.sha256]));

  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];

  for (const [p, sha] of currMap) {
    if (!prevMap.has(p)) {
      added.push(p);
    } else if (prevMap.get(p) !== sha) {
      modified.push(p);
    }
  }
  for (const p of prevMap.keys()) {
    if (!currMap.has(p)) removed.push(p);
  }

  return {
    added: added.sort(),
    modified: modified.sort(),
    removed: removed.sort(),
  };
}

/**
 * Renders the pointer-first `.sdd/inputs-manifest.md` index for progressive disclosure across all agent runtimes.
 */
export function renderInputsManifestMarkdown(manifest: InputsManifest): string {
  const rows = manifest.files
    .map(
      (f) =>
        `| \`${f.path}\` | \`${f.category}\` | \`${f.format}\` | ${f.bytes} | \`${f.sha256.slice(0, 16)}\` | ${f.summary} |`,
    )
    .join("\n");

  const truncationNote = manifest.truncated
    ? "\n> **Note:** `inputs/` exceeded the manifest file cap; only the first sorted entries are listed.\n"
    : "";
  const symlinkNote =
    manifest.skippedSymlinks.length > 0
      ? `\n> **Security:** Skipped ${manifest.skippedSymlinks.length} symlink(s) escaping \`inputs/\`: ${manifest.skippedSymlinks.map((s) => `\`${s}\``).join(", ")}\n`
      : "";

  return `# Project Inputs Manifest (Compiled Read-Only Pointer Index)

> **Generated by SDD Forge compiler — do not hand-edit.**
> Progressive disclosure index of \`inputs/\` (\`inputs_sha=${manifest.inputsSha || "empty"}\`, ${manifest.totalFiles} file(s), ${manifest.totalBytes} bytes).
> Read only the files relevant to your active stage. \`samples/\` and \`evals/\` entries are metadata-only (zero raw rows inlined here).
${truncationNote}${symlinkNote}
| Path | Category | Format | Bytes | SHA-256 (16) | Summary |
|---|---|---|---:|---|---|
${rows || "| *(none)* | — | — | 0 | — | Drop requirements briefs in `inputs/` and run `bun run compile` |"}
`;
}
