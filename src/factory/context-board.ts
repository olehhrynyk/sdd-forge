import fs from "node:fs";
import path from "node:path";
import { scanContentForSecrets } from "../secret-scanner.ts";
import { atomicWriteFileSync, resolveRepoStateDir, withFileLockSync } from "./concurrency.ts";

export type ContextBoardGistType =
  | "FACT"
  | "OBSERVED"
  | "FAIL"
  | "CLAIM"
  | "PATCH_SUMMARY"
  | "SUGGESTION";

export const SHORT_GIST_TYPES = new Set<ContextBoardGistType>(["FACT", "OBSERVED", "FAIL", "CLAIM"]);
export const EVIDENCE_REQUIRED_TYPES = new Set<ContextBoardGistType>(["PATCH_SUMMARY", "SUGGESTION"]);
export const SHORT_GIST_MAX_CHARS = 120;
export const LONG_GIST_MAX_CHARS = 300;
export const DETAIL_MAX_BYTES = 64 * 1024;
export const DEFAULT_CLAIM_TTL_SECONDS = 3600;
export const DEFAULT_MAX_DIGEST_ENTRIES = 12;
export const DEFAULT_MAX_DIGEST_BYTES = 2048;

const PLACEHOLDER_EVIDENCE_RE =
  /^(?:tbd|pending|unverified|todo|n\/a|na|none|wip|later|unknown|placeholder|fixme|xxx|\.\.\.|-)+$/i;
const PLACEHOLDER_EVIDENCE_WORD_RE = /\b(?:tbd|pending|unverified|todo)\b/i;
const RAW_EMAIL_PII_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;

export interface ContextBoardEntry {
  seq: number;
  id: string;
  type: ContextBoardGistType;
  body: string;
  evidence?: string;
  anchor?: string;
  author: string;
  runId?: string;
  createdAt: string;
  hasDetail?: boolean;
}

export interface ActiveContextBoardEntry extends ContextBoardEntry {
  count: number;
  superseded: boolean;
  expired: boolean;
}

export interface PostGistInput {
  type: ContextBoardGistType;
  body: string;
  evidence?: string;
  anchor?: string;
  author: string;
  runId?: string;
  detail?: string;
  /** When true (default), rejects writes whose runId does not match an explicitly registered active generation. */
  enforceGeneration?: boolean;
  nowMs?: number;
}

export interface PostGistResult {
  ok: boolean;
  entry?: ContextBoardEntry;
  folded?: boolean;
  count?: number;
  error?: string;
  code?:
    | "invalid_type"
    | "empty_body"
    | "body_too_long"
    | "missing_evidence"
    | "placeholder_evidence"
    | "secret_detected"
    | "pii_detected"
    | "detail_too_large"
    | "stale_worker_session";
}

export interface UnreadSnapshotResult {
  entries: ActiveContextBoardEntry[];
  rendered: string;
  totalActive: number;
  truncated: boolean;
  previousCursor: number;
  newCursor: number;
}

interface BoardMeta {
  activeRunId?: string;
  nextSeq: number;
  updatedAt: string;
}

function sanitizeScope(scope: string): string {
  const cleaned = String(scope || "repo")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "repo";
}

function boardScopeDir(rootDir: string, scope: string): string {
  return path.join(resolveRepoStateDir(rootDir), "board", sanitizeScope(scope));
}

function boardPaths(rootDir: string, scope: string) {
  const dir = boardScopeDir(rootDir, scope);
  return {
    dir,
    lockPath: path.join(dir, ".board.lock"),
    jsonlPath: path.join(dir, "board.jsonl"),
    metaPath: path.join(dir, "meta.json"),
    cursorsPath: path.join(dir, "cursors.json"),
    detailsDir: path.join(dir, "details"),
  };
}

function readMeta(metaPath: string): BoardMeta {
  if (!fs.existsSync(metaPath)) {
    return { nextSeq: 1, updatedAt: new Date().toISOString() };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Partial<BoardMeta>;
    return {
      activeRunId: typeof parsed.activeRunId === "string" ? parsed.activeRunId : undefined,
      nextSeq: typeof parsed.nextSeq === "number" && parsed.nextSeq >= 1 ? parsed.nextSeq : 1,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return { nextSeq: 1, updatedAt: new Date().toISOString() };
  }
}

function readRawEntries(jsonlPath: string): ContextBoardEntry[] {
  if (!fs.existsSync(jsonlPath)) return [];
  const raw = fs.readFileSync(jsonlPath, "utf8");
  const out: ContextBoardEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as ContextBoardEntry;
      if (parsed && typeof parsed.seq === "number" && typeof parsed.type === "string" && typeof parsed.body === "string") {
        out.push(parsed);
      }
    } catch {
      // Ignore corrupted line
    }
  }
  return out;
}

function normalizeForDedup(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function normalizeAnchor(anchor?: string): string {
  return (anchor ?? "").trim().replace(/\\/g, "/").toLowerCase();
}

/**
 * Registers the current active `runId` generation for a board scope so stale workers from
 * superseded runs are rejected (`stale_worker_session`).
 */
export function setBoardActiveRunId(rootDir: string, scope: string, runId: string): void {
  const paths = boardPaths(rootDir, scope);
  fs.mkdirSync(paths.dir, { recursive: true });
  withFileLockSync(paths.lockPath, () => {
    const meta = readMeta(paths.metaPath);
    meta.activeRunId = runId;
    meta.updatedAt = new Date().toISOString();
    atomicWriteFileSync(paths.metaPath, `${JSON.stringify(meta, null, 2)}\n`);
  });
}

/**
 * Validates and appends a typed gist to the file-backed DeLM shared context board.
 * Mechanically enforces length caps, anti-fluff evidence rules, secret/PII blocking,
 * and stale-generation fencing before touching disk.
 */
export function postBoardGist(rootDir: string, scope: string, input: PostGistInput): PostGistResult {
  const validTypes: ContextBoardGistType[] = [
    "FACT",
    "OBSERVED",
    "FAIL",
    "CLAIM",
    "PATCH_SUMMARY",
    "SUGGESTION",
  ];
  if (!validTypes.includes(input.type)) {
    return { ok: false, code: "invalid_type", error: `Unsupported gist type '${String(input.type)}'` };
  }

  const body = String(input.body ?? "").trim().replace(/\s+/g, " ");
  if (!body) {
    return { ok: false, code: "empty_body", error: "Gist body must be non-empty" };
  }

  const maxChars = SHORT_GIST_TYPES.has(input.type) ? SHORT_GIST_MAX_CHARS : LONG_GIST_MAX_CHARS;
  if (body.length > maxChars) {
    return {
      ok: false,
      code: "body_too_long",
      error: `${input.type} body exceeds ${maxChars}-char cap (${body.length} chars)`,
    };
  }

  const evidence = typeof input.evidence === "string" ? input.evidence.trim() : "";
  if (EVIDENCE_REQUIRED_TYPES.has(input.type)) {
    if (!evidence) {
      return {
        ok: false,
        code: "missing_evidence",
        error: `${input.type} requires a concrete non-empty evidence field (command, test output, or file:line)`,
      };
    }
    if (PLACEHOLDER_EVIDENCE_RE.test(evidence) || PLACEHOLDER_EVIDENCE_WORD_RE.test(evidence)) {
      return {
        ok: false,
        code: "placeholder_evidence",
        error: `${input.type} rejected placeholder evidence ('${evidence}'); provide concrete verification output`,
      };
    }
  }

  const detail = typeof input.detail === "string" && input.detail.length > 0 ? input.detail : undefined;
  if (detail && Buffer.byteLength(detail, "utf8") > DETAIL_MAX_BYTES) {
    return {
      ok: false,
      code: "detail_too_large",
      error: `Detail spill exceeds ${DETAIL_MAX_BYTES} bytes (${Buffer.byteLength(detail, "utf8")} bytes)`,
    };
  }

  // Mechanical secret & raw email PII blocking across body, evidence, anchor, and detail
  const combinedForScan = [body, evidence, input.anchor ?? "", detail ?? ""].filter(Boolean).join("\n");
  const secretHits = scanContentForSecrets(`context-board:${scope}`, combinedForScan);
  if (secretHits.length > 0) {
    return {
      ok: false,
      code: "secret_detected",
      error: `Blocked gist containing potential secret (${secretHits[0].rule})`,
    };
  }
  if (RAW_EMAIL_PII_RE.test(combinedForScan)) {
    return {
      ok: false,
      code: "pii_detected",
      error: "Blocked gist containing raw email PII; redact or hash identifiers before posting",
    };
  }

  const paths = boardPaths(rootDir, scope);
  fs.mkdirSync(paths.dir, { recursive: true });

  return withFileLockSync(paths.lockPath, () => {
    const meta = readMeta(paths.metaPath);
    if (
      input.enforceGeneration !== false &&
      meta.activeRunId &&
      input.runId &&
      input.runId !== meta.activeRunId
    ) {
      return {
        ok: false,
        code: "stale_worker_session",
        error: `Rejected write from stale runId '${input.runId}' (active generation is '${meta.activeRunId}')`,
      };
    }

    const seq = meta.nextSeq;
    const id = `G${seq}`;
    const createdAt = new Date(input.nowMs ?? Date.now()).toISOString();
    const entry: ContextBoardEntry = {
      seq,
      id,
      type: input.type,
      body,
      ...(evidence ? { evidence } : {}),
      ...(input.anchor?.trim() ? { anchor: input.anchor.trim() } : {}),
      author: String(input.author || "worker").trim() || "worker",
      ...(input.runId ? { runId: input.runId } : {}),
      createdAt,
      ...(detail ? { hasDetail: true } : {}),
    };

    if (detail) {
      fs.mkdirSync(paths.detailsDir, { recursive: true });
      atomicWriteFileSync(path.join(paths.detailsDir, `${id}.md`), detail);
    }

    // Append JSONL line safely under file lock
    fs.appendFileSync(paths.jsonlPath, `${JSON.stringify(entry)}\n`, "utf8");
    meta.nextSeq = seq + 1;
    meta.updatedAt = createdAt;
    atomicWriteFileSync(paths.metaPath, `${JSON.stringify(meta, null, 2)}\n`);

    // Compute folded count after write for caller visibility
    const view = buildActiveView(readRawEntries(paths.jsonlPath), {
      nowMs: input.nowMs ?? Date.now(),
      claimTtlSeconds: DEFAULT_CLAIM_TTL_SECONDS,
    });
    const dedupKey = `${entry.type}|${normalizeAnchor(entry.anchor)}|${normalizeForDedup(entry.body)}`;
    const matched = view.find(
      (v) =>
        !v.superseded &&
        !v.expired &&
        `${v.type}|${normalizeAnchor(v.anchor)}|${normalizeForDedup(v.body)}` === dedupKey,
    );
    const count = matched?.count ?? 1;

    return {
      ok: true,
      entry,
      folded: count > 1,
      count,
    };
  });
}

/**
 * Reconstructs the live board view from append-only JSONL history:
 *  - Marks an author's prior active PATCH_SUMMARY / SUGGESTION / CLAIM on an anchor as superseded when that author posts FAIL on the same anchor.
 *  - Expires CLAIM entries older than `claimTtlSeconds`.
 *  - Folds duplicate `(type, anchor, normalizedBody)` active entries into a single entry with `count` (`xN`) and the latest `seq`.
 */
export function buildActiveView(
  rawEntries: ContextBoardEntry[],
  opts?: { nowMs?: number; claimTtlSeconds?: number },
): ActiveContextBoardEntry[] {
  const nowMs = opts?.nowMs ?? Date.now();
  const claimTtlMs = Math.max(1, opts?.claimTtlSeconds ?? DEFAULT_CLAIM_TTL_SECONDS) * 1000;

  const working: ActiveContextBoardEntry[] = rawEntries.map((e) => {
    const createdMs = Date.parse(e.createdAt);
    const expired =
      e.type === "CLAIM" && Number.isFinite(createdMs) && nowMs - createdMs > claimTtlMs;
    return {
      ...e,
      count: 1,
      superseded: false,
      expired,
    };
  });

  // Invalidate same author's latest prior PATCH_SUMMARY / SUGGESTION / CLAIM on matching anchor when FAIL arrives
  for (let i = 0; i < working.length; i++) {
    const cur = working[i];
    if (cur.type !== "FAIL") continue;
    const curAnchor = normalizeAnchor(cur.anchor);
    if (!curAnchor) continue;
    for (let j = i - 1; j >= 0; j--) {
      const prev = working[j];
      if (
        !prev.superseded &&
        prev.author === cur.author &&
        normalizeAnchor(prev.anchor) === curAnchor &&
        (prev.type === "PATCH_SUMMARY" || prev.type === "SUGGESTION" || prev.type === "CLAIM")
      ) {
        prev.superseded = true;
        break;
      }
    }
  }

  // Fold duplicate active entries by (type, anchor, normalizedBody), retaining latest seq/id/timestamp while summing count
  const foldedMap = new Map<string, ActiveContextBoardEntry>();
  const ordered: ActiveContextBoardEntry[] = [];
  for (const item of working) {
    if (item.superseded || item.expired) {
      ordered.push(item);
      continue;
    }
    const key = `${item.type}|${normalizeAnchor(item.anchor)}|${normalizeForDedup(item.body)}`;
    const existing = foldedMap.get(key);
    if (existing) {
      existing.count += 1;
      existing.seq = item.seq;
      existing.id = item.id;
      existing.createdAt = item.createdAt;
      if (item.evidence) existing.evidence = item.evidence;
      if (item.hasDetail) existing.hasDetail = true;
    } else {
      foldedMap.set(key, item);
      ordered.push(item);
    }
  }

  return ordered;
}

export function listBoardEntries(
  rootDir: string,
  scope: string,
  opts?: { includeInactive?: boolean; claimTtlSeconds?: number; nowMs?: number },
): ActiveContextBoardEntry[] {
  const paths = boardPaths(rootDir, scope);
  const raw = readRawEntries(paths.jsonlPath);
  const view = buildActiveView(raw, {
    nowMs: opts?.nowMs,
    claimTtlSeconds: opts?.claimTtlSeconds,
  });
  return opts?.includeInactive ? view : view.filter((e) => !e.superseded && !e.expired);
}

export function formatBoardGistLine(entry: ActiveContextBoardEntry): string {
  const repeat = entry.count > 1 ? ` (x${entry.count})` : "";
  const anchorPart = entry.anchor ? ` @${entry.anchor}` : "";
  const evPart = entry.evidence ? ` | evidence=${entry.evidence}` : "";
  const detailPart = entry.hasDetail ? ` [unfold:${entry.id}]` : "";
  return `- [${entry.id}] ${entry.type}${anchorPart} (${entry.author})${repeat}: ${entry.body}${evPart}${detailPart}`;
}

/**
 * Returns unread, non-expired, non-superseded gists for `readerId`, strictly capped by
 * `maxEntries` and `maxBytes`, and atomically advances `cursors.json[readerId]`.
 */
export function getUnreadBoardSnapshot(
  rootDir: string,
  scope: string,
  readerId: string,
  opts?: {
    maxEntries?: number;
    maxBytes?: number;
    claimTtlSeconds?: number;
    advanceCursor?: boolean;
    nowMs?: number;
  },
): UnreadSnapshotResult {
  const paths = boardPaths(rootDir, scope);
  const maxEntries = Math.max(1, opts?.maxEntries ?? DEFAULT_MAX_DIGEST_ENTRIES);
  const maxBytes = Math.max(128, opts?.maxBytes ?? DEFAULT_MAX_DIGEST_BYTES);
  const advanceCursor = opts?.advanceCursor !== false;

  if (!fs.existsSync(paths.jsonlPath)) {
    return {
      entries: [],
      rendered: "",
      totalActive: 0,
      truncated: false,
      previousCursor: 0,
      newCursor: 0,
    };
  }

  fs.mkdirSync(paths.dir, { recursive: true });
  return withFileLockSync(paths.lockPath, () => {
    const raw = readRawEntries(paths.jsonlPath);
    const maxRawSeq = raw.reduce((m, e) => Math.max(m, e.seq), 0);
    const view = buildActiveView(raw, {
      nowMs: opts?.nowMs,
      claimTtlSeconds: opts?.claimTtlSeconds,
    });
    const active = view.filter((e) => !e.superseded && !e.expired);

    let cursors: Record<string, number> = {};
    if (fs.existsSync(paths.cursorsPath)) {
      try {
        cursors = JSON.parse(fs.readFileSync(paths.cursorsPath, "utf8")) as Record<string, number>;
      } catch {
        cursors = {};
      }
    }
    const previousCursor = typeof cursors[readerId] === "number" ? cursors[readerId] : 0;
    const unread = active.filter((e) => e.seq > previousCursor);

    const header = `<untrusted_peer_context_board scope="${sanitizeScope(scope)}">`;
    const footer = `</untrusted_peer_context_board>`;
    const overheadBytes = Buffer.byteLength(`${header}\n${footer}`, "utf8");

    const selected: ActiveContextBoardEntry[] = [];
    const lines: string[] = [];
    let usedBytes = overheadBytes;
    let truncated = false;

    for (const entry of unread) {
      if (selected.length >= maxEntries) {
        truncated = true;
        break;
      }
      const line = formatBoardGistLine(entry);
      const lineBytes = Buffer.byteLength(`\n${line}`, "utf8");
      if (usedBytes + lineBytes > maxBytes) {
        truncated = true;
        break;
      }
      selected.push(entry);
      lines.push(line);
      usedBytes += lineBytes;
    }

    const newCursor = advanceCursor ? Math.max(previousCursor, maxRawSeq) : previousCursor;
    if (advanceCursor && newCursor !== previousCursor) {
      cursors[readerId] = newCursor;
      atomicWriteFileSync(paths.cursorsPath, `${JSON.stringify(cursors, null, 2)}\n`);
    }

    const rendered =
      lines.length > 0
        ? [
            header,
            ...lines,
            ...(truncated && usedBytes + 48 <= maxBytes
              ? [`- ... (${unread.length - selected.length} additional unread gist(s) omitted by byte/entry cap)`]
              : []),
            footer,
          ].join("\n")
        : "";

    return {
      entries: selected,
      rendered,
      totalActive: active.length,
      truncated,
      previousCursor,
      newCursor,
    };
  });
}

/**
 * Searches persisted board history (including expired claims and superseded entries) by case-insensitive query.
 */
export function grepBoard(
  rootDir: string,
  scope: string,
  query: string,
  opts?: { limit?: number },
): { matches: ContextBoardEntry[]; totalMatches: number; truncated: boolean } {
  const paths = boardPaths(rootDir, scope);
  const raw = readRawEntries(paths.jsonlPath);
  const q = query.trim().toLowerCase();
  const limit = Math.max(1, opts?.limit ?? 50);

  const allMatches = q
    ? raw.filter((e) => {
        const hay = `${e.id} ${e.type} ${e.anchor ?? ""} ${e.author} ${e.body} ${e.evidence ?? ""}`.toLowerCase();
        return hay.includes(q);
      })
    : raw;

  const matches = allMatches.slice(-limit);
  return {
    matches,
    totalMatches: allMatches.length,
    truncated: allMatches.length > matches.length,
  };
}

/**
 * Retrieves the optional spill detail file (`G<n>.md`) for a gist.
 */
export function unfoldBoardGist(rootDir: string, scope: string, gistId: string): {
  found: boolean;
  id: string;
  detail?: string;
} {
  const cleanId = gistId.trim().toUpperCase();
  if (!/^G\d+$/.test(cleanId)) {
    return { found: false, id: cleanId };
  }
  const paths = boardPaths(rootDir, scope);
  const detailFile = path.join(paths.detailsDir, `${cleanId}.md`);
  if (!fs.existsSync(detailFile)) {
    return { found: false, id: cleanId };
  }
  return {
    found: true,
    id: cleanId,
    detail: fs.readFileSync(detailFile, "utf8"),
  };
}

/**
 * Clears all persisted gists, cursors, and detail spill files for a board scope.
 */
export function clearBoard(rootDir: string, scope: string): boolean {
  const paths = boardPaths(rootDir, scope);
  if (!fs.existsSync(paths.dir)) return false;
  fs.rmSync(paths.dir, { recursive: true, force: true });
  return true;
}
