import fs from "node:fs";
import path from "node:path";
import { frameworkBuild } from "../framework.ts";
import { lockedAppendLineSync, resolveRepoStateDir } from "./concurrency.ts";
import type { FailureOwnerLayer } from "./reliability.ts";
import { isProblemCode, isStage, type Problem, type ProblemCode } from "./problems.ts";
import type { FactoryRunResult } from "./types.ts";

export const INCIDENTS_LEDGER_REL_PATH = ".sdd/audit/incidents.jsonl";

/** `run_stopped`: a run ended without success, and no step of it says why. `event`: something outside the steps of a run. */
export type IncidentKind = "fix_cycle" | "rejected_approach" | "gate_rejection" | "review_issue" | "run_stopped" | "event";
/** The others say how often something happened, not what an agent did wrong. */
const LEARNED_FROM = new Set<IncidentKind>(["fix_cycle", "rejected_approach", "gate_rejection", "review_issue"]);

export interface IncidentEntry {
  timestamp: string;
  run_id: string;
  initiative_id: string;
  kind: IncidentKind;
  /** Structured failure class / rule identifier (e.g. "FIX_CYCLE:implementer", "gate_rejection:gate_3_spec"). */
  failure_class: string;
  /** Stable 16-char sha256 fingerprint combining kind, layer, failure_class, and normalized tokens. */
  fp: string;
  layer: FailureOwnerLayer;
  subsystem: string;
  /** Redacted, bounded (<= 140 char) diagnostic sample. It can name files and tables, so it is for the team only. */
  sample: string;
  /** What went wrong, in words anyone may hear. Records from before codes existed count as `other`. */
  code: ProblemCode;
  stage?: string;
  /** The SDD Forge that recorded it. */
  version?: string;
}

export interface IncidentCluster {
  fp: string;
  kind: IncidentKind;
  failureClass: string;
  layer: FailureOwnerLayer;
  subsystem: string;
  /** Count of distinct non-empty run_ids where this fingerprint appeared (missing run_id collapses to one bucket). */
  distinctRuns: number;
  /** Total raw incident events matching this fingerprint across all runs. */
  totalEvents: number;
  runIds: string[];
  initiatives: string[];
  sample: string;
  firstSeen: string;
  lastSeen: string;
}

export interface IncidentRecurrenceReport {
  minRuns: number;
  totalEntries: number;
  distinctFingerprints: number;
  /** Fingerprints meeting `distinctRuns >= minRuns` (eligible for permanent constraint / Arena promotion). */
  recurring: IncidentCluster[];
  /** Singleton or below-threshold fingerprints kept in backlog to prevent overfitting on one-off accidents. */
  backlog: IncidentCluster[];
}

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "after",
  "before",
  "failed",
  "error",
  "step",
  "task",
  "file",
  "line",
  "lines",
  "code",
  "check",
  "run",
  "runs",
  "stage",
  "cycle",
  "cycles",
]);

/**
 * Redacts likely credentials/emails/control characters and bounds length so persisted incident samples
 * never leak secrets or bloat `.sdd/audit/incidents.jsonl`.
 */
export function sanitizeIncidentSample(text: string, maxLen = 140): string {
  const cleaned = String(text ?? "")
    .replace(/\r?\n|\t/g, " ")
    // Redact URL credentials (scheme://user:pass@host)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1[REDACTED]@")
    // Redact common bearer/API tokens
    .replace(/\b(?:sk-[a-z0-9_-]{8,}|ghp_[a-z0-9]{12,}|github_pat_[a-z0-9_]{12,}|AKIA[0-9A-Z]{16}|xox[baprs]-[a-z0-9-]{10,})\b/gi, "[REDACTED_TOKEN]")
    .replace(/\b(bearer\s+)[a-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]")
    // Redact named secrets: password=abc, password="a b c", "password": "abc", and escaped JSON. A quote cut off by the caller hides the rest
    .replace(
      /\b([a-z0-9_]*(?:token|secret|password|passwd|api[_-]?key)[a-z0-9_]*(?:\\?["'`])?\s*[=:]\s*)(?:\\(["'`]).*?(?:\\\2|$)|(["'`])(?:\\.|[^\\])*?(?:\3|$)|[^\s,;'"`\\]+)/gi,
      "$1[REDACTED]",
    )
    // Redact emails
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function extractStableTokens(summary: string): string[] {
  const normalized = summary
    .toLowerCase()
    // Remove quoted string literals
    .replace(/"[^"]*"|'[^']*'|`[^`]*`/g, " ")
    // Remove file paths with optional :line:col suffixes
    .replace(/(?:[a-z0-9_.-]+\/)+[a-z0-9_.-]+(?::\d+(?::\d+)?)?/g, " ")
    // Remove standalone file names with extensions
    .replace(/\b[a-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|sql|md|yaml|yml|json|sh|css|html)\b(?::\d+(?::\d+)?)?/g, " ")
    // Remove UUIDs and hex SHAs
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, " ")
    .replace(/\b[0-9a-f]{7,40}\b/g, " ")
    // Remove numbers
    .replace(/\b\d+(?:\.\d+)?\b/g, " ")
    // Keep only alphanumeric/underscore/hyphen words
    .replace(/[^a-z0-9_-]+/g, " ");

  const unique = new Set<string>();
  for (const rawTok of normalized.split(/\s+/)) {
    const tok = rawTok.replace(/^[-_]+|[-_]+$/g, "");
    if (tok.length < 3 || STOPWORDS.has(tok)) continue;
    unique.add(tok);
  }
  return [...unique].sort().slice(0, 8);
}

/**
 * Extracts a deterministic structured rule ID when present (e.g. `FENCE`, `SLOP`, `COMMENT`, `PII`, `BUDGET`).
 */
export function extractRuleIdentifier(text: string): string | undefined {
  const upper = String(text ?? "");
  const bracketMatch = upper.match(/\b(FENCE|SLOP|COMMENT_POLICY|DIFF_BUDGET|BUDGET|PII|SECRETS|SCHEMA|SCOPE_GUARD|GATE_[1-6]_[A-Z]+|REQ-\d+|IMP-(?:\d{3}|[0-9a-f]{7}))\b/i);
  if (bracketMatch) return bracketMatch[1].toUpperCase();
  if (/fence violation|outside output_paths|out[- ]of[- ]scope/i.test(upper)) return "FENCE_VIOLATION";
  if (/silence_timeout|wall_timeout|timed?\s*out/i.test(upper)) return "TIMEOUT";
  if (/slop|@ts-ignore|todo\b|fixme\b/i.test(upper)) return "SLOP_MARKER";
  if (/comment policy|disallowed comment/i.test(upper)) return "COMMENT_POLICY";
  if (/pii|email|ssn|secret/i.test(upper)) return "PII_OR_SECRET";
  if (/odps|odcs|schema|contract/i.test(upper)) return "CONTRACT_SCHEMA";
  return undefined;
}

/**
 * Computes a stable 16-char SHA-256 fingerprint for an incident across files, line numbers, and runs.
 */
export function fingerprintIncident(input: {
  kind: IncidentKind;
  layer: FailureOwnerLayer;
  failureClass: string;
  ruleId?: string;
  summary?: string;
}): string {
  const cleanClass = input.failureClass.trim().toLowerCase();
  const explicitRule = (input.ruleId ?? extractRuleIdentifier(input.summary ?? ""))?.trim().toLowerCase();
  const parts = [input.kind, input.layer.toLowerCase(), cleanClass];
  if (explicitRule) {
    parts.push(`rule:${explicitRule}`);
  } else {
    const tokens = extractStableTokens(input.summary ?? "");
    if (tokens.length > 0) parts.push(...tokens);
  }
  const hasher = new Bun.CryptoHasher("sha256");
  for (const p of parts) {
    hasher.update(p);
    hasher.update("\n---\n");
  }
  return hasher.digest("hex").slice(0, 16);
}

function defaultClassifyLayer(failureClass: string, sample: string): { layer: FailureOwnerLayer; subsystem: string } {
  const text = `${failureClass} ${sample}`.toLowerCase();
  if (
    text.includes("gatekeeper") ||
    text.includes("fence") ||
    text.includes("output_paths") ||
    text.includes("timeout") ||
    text.includes("sandbox") ||
    text.includes("slop") ||
    text.includes("comment") ||
    text.includes("pii") ||
    text.includes("gate_rejection")
  ) {
    return { layer: "Harness", subsystem: "mechanical-guard" };
  }
  if (
    text.includes("spec") ||
    text.includes("odps") ||
    text.includes("odcs") ||
    text.includes("schema") ||
    text.includes("req-") ||
    text.includes("seam")
  ) {
    return { layer: "Graph", subsystem: "spec-contract" };
  }
  return { layer: "Loop", subsystem: "implementation-loop" };
}

/** What `frameworkBuild` writes. */
const VERSION = /^\d+\.\d+\.\d+(?: \([0-9a-f]{7}\))?$/;
/** Only known codes and stages: whatever is written here may be passed on. */
const readProblem = (code: unknown, stage: unknown): Pick<IncidentEntry, "code" | "stage"> => ({
  code: isProblemCode(code) ? code : "other",
  ...(isStage(stage) ? { stage } : {}),
});

/**
 * Appends one bounded, sanitized incident record to `.sdd/audit/incidents.jsonl` under an advisory file lock.
 */
export function recordIncident(
  rootDir: string,
  entry: {
    timestamp?: string;
    runId: string;
    initiativeId: string;
    kind: IncidentKind;
    failureClass: string;
    problem: Problem;
    layer?: FailureOwnerLayer;
    subsystem?: string;
    ruleId?: string;
    sample?: string;
  },
): IncidentEntry {
  const sample = sanitizeIncidentSample(entry.sample ?? entry.failureClass, 140);
  const fallback = defaultClassifyLayer(entry.failureClass, sample);
  const layer = entry.layer ?? fallback.layer;
  const subsystem = entry.subsystem ?? fallback.subsystem;
  const fp = fingerprintIncident({
    kind: entry.kind,
    layer,
    failureClass: entry.failureClass,
    ruleId: entry.ruleId,
    summary: sample,
  });

  const record: IncidentEntry = {
    timestamp: entry.timestamp ?? new Date().toISOString(),
    run_id: String(entry.runId ?? "").trim(),
    initiative_id: String(entry.initiativeId ?? "").trim() || "default",
    kind: entry.kind,
    failure_class: entry.failureClass.trim(),
    fp,
    layer,
    subsystem,
    sample,
    ...readProblem(entry.problem.code, entry.problem.stage),
    version: frameworkBuild(),
  };

  const ledgerPath = path.join(rootDir, INCIDENTS_LEDGER_REL_PATH);
  const lockPath = path.join(resolveRepoStateDir(rootDir), "locks", "incidents-ledger.lock");
  lockedAppendLineSync(ledgerPath, null, JSON.stringify(record), lockPath);
  return record;
}

/** Records something in passing. Whatever goes wrong with that must not reach the run. */
export function noteIncident(...args: Parameters<typeof recordIncident>): void {
  try {
    recordIncident(...args);
  } catch {
    // Not worth a run
  }
}

/**
 * Reads structured incidents from `.sdd/audit/incidents.jsonl`, safely skipping malformed lines.
 */
export function readIncidents(
  rootDir: string,
  opts?: { since?: string; initiativeId?: string },
): IncidentEntry[] {
  const ledgerPath = path.join(rootDir, INCIDENTS_LEDGER_REL_PATH);
  if (!fs.existsSync(ledgerPath)) return [];
  const sinceMs = opts?.since ? Date.parse(opts.since) : NaN;
  const out: IncidentEntry[] = [];
  for (const line of fs.readFileSync(ledgerPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<IncidentEntry>;
      if (!parsed.fp || !parsed.kind || !parsed.failure_class) continue;
      if (opts?.initiativeId && parsed.initiative_id !== opts.initiativeId) continue;
      if (Number.isFinite(sinceMs)) {
        const entryMs = Date.parse(String(parsed.timestamp ?? ""));
        if (!Number.isFinite(entryMs) || entryMs < sinceMs) continue;
      }
      const layer: FailureOwnerLayer =
        parsed.layer === "Harness" || parsed.layer === "Loop" || parsed.layer === "Graph" ? parsed.layer : "Loop";
      out.push({
        timestamp: String(parsed.timestamp ?? ""),
        run_id: String(parsed.run_id ?? ""),
        initiative_id: String(parsed.initiative_id ?? "default"),
        kind: parsed.kind,
        failure_class: String(parsed.failure_class),
        fp: String(parsed.fp),
        layer,
        subsystem: String(parsed.subsystem ?? "general"),
        sample: sanitizeIncidentSample(String(parsed.sample ?? ""), 140),
        ...readProblem(parsed.code, parsed.stage),
        ...(VERSION.test(String(parsed.version)) ? { version: parsed.version } : {}),
      });
    } catch {
      // Ignore malformed JSONL line
    }
  }
  return out;
}

/** A run ends in one of these when it is finished or waits for a person, as planned. */
const EXPECTED_ENDS = new Set<FactoryRunResult["status"]>(["DONE", "NO_CHANGE", "DRY_RUN", "PAUSED_AT_GATE", "PAUSED_FOR_ANSWERS"]);

/**
 * Records what went wrong in a finished run: every step that failed, and why it stopped when no step says so. Several
 * records of one run can have the same code, because they keep different texts to learn from. Whoever counts, counts runs.
 */
export function recordRunProblems(
  rootDir: string,
  input: {
    initiativeId: string;
    result: Pick<FactoryRunResult, "runId" | "status" | "problem" | "blockedReason" | "timeline">;
    classify?: (key: string, sample: string) => { layer: FailureOwnerLayer; subsystem: string };
  },
): IncidentEntry[] {
  const { result, initiativeId } = input;
  const classify = input.classify ?? defaultClassifyLayer;
  const seenInRun = new Set<string>();
  const written: IncidentEntry[] = [];
  for (const e of result.timeline) {
    if (e.verdict !== "FAIL" && e.verdict !== "BLOCKED") continue;
    const failureClass = `${e.action}:${e.role}`;
    const kind: IncidentKind = /REVIEW/i.test(e.action) ? "review_issue" : "fix_cycle";
    const sample = sanitizeIncidentSample(e.summary ?? failureClass, 140);
    const { layer, subsystem } = classify(failureClass, sample);
    const problem = e.problem ?? { code: "other" };
    const key = `${fingerprintIncident({ kind, layer, failureClass, summary: sample })} ${problem.code} ${problem.stage}`;
    if (seenInRun.has(key)) continue;
    seenInRun.add(key);
    written.push(recordIncident(rootDir, { timestamp: e.timestamp, runId: result.runId, initiativeId, kind, failureClass, problem, layer, subsystem, sample }));
  }
  // Null: a person stopped it
  if (EXPECTED_ENDS.has(result.status) || result.problem === null) return written;
  const problem = result.problem ?? { code: "other" };
  if (!written.some((w) => w.code === problem.code && w.stage === problem.stage)) {
    const failureClass = `RUN_STOPPED:${result.status}`;
    written.push(recordIncident(rootDir, { runId: result.runId, initiativeId, kind: "run_stopped", failureClass, problem, sample: result.blockedReason }));
  }
  return written;
}

/**
 * Shared pure recurrence evaluator used by both `factory retro --emit-constraints` and `evolve from-run`.
 * Groups by fingerprint BEFORE any truncation, counts distinct non-empty `run_id`s (collapsing missing
 * run IDs into a single `"unknown-run"` bucket so malformed history cannot falsely cross the threshold),
 * and partitions into `recurring` (`distinctRuns >= minRuns`) vs. `backlog`.
 */
export function evaluateIncidentRecurrence(
  entries: IncidentEntry[],
  opts?: { minRuns?: number; limit?: number },
): IncidentRecurrenceReport {
  const minRuns = Math.max(1, Math.floor(opts?.minRuns ?? 2));
  const grouped = new Map<
    string,
    {
      entry: IncidentEntry;
      runIds: Set<string>;
      initiatives: Set<string>;
      totalEvents: number;
      firstSeen: string;
      lastSeen: string;
    }
  >();

  for (const e of entries) {
    if (!e.fp || !LEARNED_FROM.has(e.kind)) continue;
    const effectiveRunId = e.run_id.trim() || "unknown-run";
    const cur = grouped.get(e.fp);
    if (!cur) {
      grouped.set(e.fp, {
        entry: e,
        runIds: new Set([effectiveRunId]),
        initiatives: new Set([e.initiative_id || "default"]),
        totalEvents: 1,
        firstSeen: e.timestamp,
        lastSeen: e.timestamp,
      });
    } else {
      cur.runIds.add(effectiveRunId);
      cur.initiatives.add(e.initiative_id || "default");
      cur.totalEvents++;
      if (e.timestamp && (!cur.firstSeen || e.timestamp < cur.firstSeen)) cur.firstSeen = e.timestamp;
      if (e.timestamp && (!cur.lastSeen || e.timestamp > cur.lastSeen)) {
        cur.lastSeen = e.timestamp;
        cur.entry = e;
      }
    }
  }

  const allClusters: IncidentCluster[] = [...grouped.values()]
    .map((g) => ({
      fp: g.entry.fp,
      kind: g.entry.kind,
      failureClass: g.entry.failure_class,
      layer: g.entry.layer,
      subsystem: g.entry.subsystem,
      distinctRuns: g.runIds.size,
      totalEvents: g.totalEvents,
      runIds: [...g.runIds].sort(),
      initiatives: [...g.initiatives].sort(),
      sample: g.entry.sample,
      firstSeen: g.firstSeen,
      lastSeen: g.lastSeen,
    }))
    .sort((a, b) => b.distinctRuns - a.distinctRuns || b.totalEvents - a.totalEvents || a.fp.localeCompare(b.fp));

  const recurringAll = allClusters.filter((c) => c.distinctRuns >= minRuns);
  const backlogAll = allClusters.filter((c) => c.distinctRuns < minRuns);
  const limit = opts?.limit;

  return {
    minRuns,
    totalEntries: entries.length,
    distinctFingerprints: allClusters.length,
    recurring: limit ? recurringAll.slice(0, limit) : recurringAll,
    backlog: limit ? backlogAll.slice(0, limit) : backlogAll,
  };
}
