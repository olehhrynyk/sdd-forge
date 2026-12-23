import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SECRET_PATTERNS } from "./secret-scanner.ts";

export type QaSurface = "ui" | "api" | "data" | "semantic" | "ai" | "cross-surface";
export type QaSeverity = "critical" | "high" | "medium" | "low";
export type QaFindingStatus = "verified" | "flaky";
export type QaEnvironment = "local" | "disposable" | "staging" | "production";
export type QaReproKind =
  | "http"
  | "sql_readonly"
  | "playwright"
  | "schemathesis"
  | "hurl"
  | "odcs"
  | "ui_http"
  | "semantic_model"
  | "semantic_metric"
  | "ai_eval"
  | "ai_safety"
  | "ai_import";

export interface QaEvaluationSummary {
  mode: "deterministic" | "aggregate" | "hard_failure";
  attempts: number;
  passes: number;
  hardFailures: number;
  minSampleSize?: number;
  minPassRate?: number;
  observedPassRate?: number;
}

export interface QaReproDescriptor {
  kind: QaReproKind;
  summary: string;
  method?: string;
  url?: string;
  sql?: string;
  hint?: string;
}

export type QaEvidenceArtifactKind =
  | "playwright-trace"
  | "playwright-video"
  | "cast"
  | "html-replay"
  | "factory-replay";

export interface QaEvidenceArtifact {
  kind: QaEvidenceArtifactKind;
  /** Relative path strictly confined inside the report folder (e.g. "evidence/run-1/QA-001/replay.html"). */
  path: string;
  bytes: number;
  sha256: string;
  durationMs?: number;
  tool: string;
  redaction: "text-redacted" | "unredactable-pixels";
}

export interface QaEvidencePolicy {
  recorded: boolean;
  disclaimer: string;
}

export interface QaFindingInput {
  severity: QaSeverity;
  surface: QaSurface;
  adapter: string;
  failureClass: string;
  title: string;
  target: string;
  expected: string;
  actual: string;
  reproRuns: number;
  reproPassed: number;
  requirementRef?: string;
  evaluation?: QaEvaluationSummary;
  repro: QaReproDescriptor;
  evidence?: string[];
  artifacts?: QaEvidenceArtifact[];
}

export interface QaFinding {
  id: string;
  fingerprint: string;
  status: QaFindingStatus;
  severity: QaSeverity;
  surface: QaSurface;
  adapter: string;
  failureClass: string;
  title: string;
  target: string;
  expected: string;
  actual: string;
  reproRuns: number;
  reproPassed: number;
  occurrences: number;
  requirementRef?: string;
  evaluation?: QaEvaluationSummary;
  repro: QaReproDescriptor;
  evidence: string[];
  artifacts?: QaEvidenceArtifact[];
}

export interface QaSkippedSurface {
  surface: string;
  adapter?: string;
  reason: string;
  /** The config asked for this and it did not run, so `--strict` fails. Without it, this is only a note. */
  required?: boolean;
}

export interface QaFindingsReport {
  schemaVersion: "1.0.0" | "1.1.0";
  generatedAt: string;
  targetRoot: string;
  environment: QaEnvironment;
  minReproRuns: number;
  requirements: string[];
  /** Surfaces with at least one check that gave an answer. */
  surfacesEvaluated: QaSurface[];
  /** How many checks gave an answer. Missing in reports of older versions. */
  checks?: { total: number; bySurface: Partial<Record<QaSurface, number>> };
  toolsDetected: Record<string, boolean>;
  skippedSurfaces: QaSkippedSurface[];
  evidencePolicy?: QaEvidencePolicy;
  budgetUsage?: {
    requestsUsed: number;
    maxRequests: number;
    durationMs: number;
    maxDurationMs: number;
  };
  summary: {
    total: number;
    verified: number;
    flaky: number;
    blockingCount: number;
    bySeverity: Record<QaSeverity, number>;
    bySurface: Record<string, number>;
  };
  findings: QaFinding[];
}

const RAW_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const RAW_PHONE_RE = /(?<!\d)(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}(?!\d)/g;
const RAW_SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const PEM_PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:token|access_token|api_key|apikey|key|secret|password|passwd|auth|jwt|session|sig|signature)=)[^&#\s]+/gi;
const SENSITIVE_HEADER_RE =
  /((?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*[:=]\s*)[^\r\n]+/gi;
const BEARER_OR_BASIC_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const SENSITIVE_KEY_PART =
  "(?:[a-z0-9_.-]*(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|session[_-]?id|credential|jwt)[a-z0-9_.-]*)";
const SENSITIVE_JSON_FIELD_RE = new RegExp(
  `(["']${SENSITIVE_KEY_PART}["']\\s*:\\s*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^,\\s}\\]"']+)`,
  "gi",
);
const SENSITIVE_KV_FIELD_RE = new RegExp(
  `(\\b${SENSITIVE_KEY_PART}\\s*(?:=|:(?!\\/\\/))\\s*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s,}\\]"']+)`,
  "gi",
);
const SENSITIVE_KEY_NAME_RE =
  /(password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|session[_-]?id|credential|jwt)/i;
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

/**
 * Recursively scrubs sensitive key names (passwords, tokens, secrets, API keys) from structured
 * JSON/DB row objects before serialization into findings or evidence.
 */
export function redactSensitiveObject(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === "string") return redactQaText(value, 320);
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactSensitiveObject(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_NAME_RE.test(k)) {
        out[k] = "[REDACTED:secret-field]";
      } else {
        out[k] = redactSensitiveObject(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function redactCreditCards(text: string): string {
  return text.replace(/\b(?:\d[ -]*?){13,19}\b/g, (match) => {
    const digits = match.replace(/[^0-9]/g, "");
    if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) {
      return "[REDACTED:card]";
    }
    return match;
  });
}

/**
 * Redacts credentials (`SECRET_PATTERNS`), auth headers, sensitive URL query parameters,
 * raw email/phone/SSN/credit-card PII, and unsafe control characters, bounding length.
 */
export function redactQaText(raw: unknown, maxLen = 400): string {
  if (raw === null || raw === undefined) return "";
  // Scrub full multiline PEM private-key blocks BEFORE collapsing newlines/control chars
  let text = String(raw).replace(PEM_PRIVATE_KEY_BLOCK_RE, "[REDACTED:private-key-block]");
  text = text.replace(CONTROL_CHARS_RE, " ");
  for (const pat of SECRET_PATTERNS) {
    const flags = pat.regex.flags.includes("g") ? pat.regex.flags : `${pat.regex.flags}g`;
    text = text.replace(new RegExp(pat.regex.source, flags), `[REDACTED:${pat.id}]`);
  }
  text = text.replace(SENSITIVE_QUERY_PARAM_RE, "$1[REDACTED:query-secret]");
  text = text.replace(SENSITIVE_HEADER_RE, "$1[REDACTED:header-secret]");
  text = text.replace(BEARER_OR_BASIC_RE, "$1 [REDACTED:auth-token]");
  text = text.replace(SENSITIVE_JSON_FIELD_RE, '$1"[REDACTED:secret-field]"');
  text = text.replace(SENSITIVE_KV_FIELD_RE, "$1[REDACTED:secret-field]");
  text = text.replace(RAW_EMAIL_RE, "[REDACTED:email]");
  text = text.replace(RAW_SSN_RE, "[REDACTED:ssn]");
  text = text.replace(RAW_PHONE_RE, "[REDACTED:phone]");
  text = redactCreditCards(text);
  text = text.replace(/\s+/g, " ").trim();
  if (text.length > maxLen) {
    return `${text.slice(0, Math.max(0, maxLen - 3))}...`;
  }
  return text;
}

export function sanitizeQaUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? "REDACTED" : "";
      parsed.password = parsed.password ? "REDACTED" : "";
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (/^(token|access_token|api_key|apikey|key|secret|password|passwd|auth|jwt|session|sig|signature)$/i.test(key)) {
        parsed.searchParams.set(key, "REDACTED");
      }
    }
    return redactQaText(parsed.toString(), 320);
  } catch {
    return redactQaText(rawUrl, 320);
  }
}

export function computeFindingFingerprint(input: {
  surface: QaSurface;
  target: string;
  failureClass: string;
  normalizedSignature: string;
}): string {
  const canonical = [
    input.surface.toLowerCase(),
    sanitizeQaUrl(input.target).toLowerCase(),
    input.failureClass.trim().toLowerCase(),
    redactQaText(input.normalizedSignature, 200)
      .toLowerCase()
      .replace(/\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?z\b/g, "<ts>")
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<uuid>")
      .replace(/\b\d+ms\b/g, "<ms>"),
  ].join("|");
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 24);
}

const SEVERITY_RANK: Record<QaSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

/**
 * Classifies findings (`verified` only when reproduced consistently across `minReproRuns`,
 * otherwise non-blocking `flaky`), scrubs all secrets/PII, and deduplicates by SHA-256 fingerprint.
 */
const VALID_ARTIFACT_KINDS = new Set<QaEvidenceArtifactKind>([
  "playwright-trace",
  "playwright-video",
  "cast",
  "html-replay",
  "factory-replay",
]);

/**
 * Sanitizes and validates `artifacts[]` metadata, strictly rejecting absolute paths,
 * `..` traversal, backslashes, or unknown artifact kinds. Never reads or embeds raw file bytes.
 */
export function sanitizeQaArtifacts(rawArtifacts?: QaEvidenceArtifact[]): QaEvidenceArtifact[] {
  if (!Array.isArray(rawArtifacts)) return [];
  const clean: QaEvidenceArtifact[] = [];
  for (const a of rawArtifacts) {
    if (!a || typeof a !== "object") continue;
    if (!VALID_ARTIFACT_KINDS.has(a.kind)) continue;
    const rel = String(a.path ?? "").replaceAll("\\", "/").trim();
    if (!rel || rel.startsWith("/") || rel.includes("\0") || /^[A-Za-z]:/.test(rel)) continue;
    const segments = rel.split("/").filter(Boolean);
    if (segments.length === 0 || segments.some((s) => s === ".." || s === ".")) continue;
    const normalizedPath = segments.join("/");
    if (!normalizedPath.startsWith("evidence/")) continue;
    clean.push({
      kind: a.kind,
      path: normalizedPath,
      bytes: Math.max(0, Math.floor(Number(a.bytes) || 0)),
      sha256: String(a.sha256 ?? "").replace(/[^a-f0-9]/gi, "").slice(0, 64),
      ...(typeof a.durationMs === "number" && Number.isFinite(a.durationMs)
        ? { durationMs: Math.max(0, Math.round(a.durationMs)) }
        : {}),
      tool: redactQaText(a.tool ?? "builtin", 48),
      redaction: a.redaction === "unredactable-pixels" ? "unredactable-pixels" : "text-redacted",
    });
    if (clean.length >= 8) break;
  }
  return clean;
}

function cleanSkipped(entry: QaSkippedSurface): QaSkippedSurface {
  return {
    surface: redactQaText(entry.surface ?? "", 40),
    ...(entry.adapter ? { adapter: redactQaText(entry.adapter, 40) } : {}),
    reason: redactQaText(entry.reason ?? "", 480),
    ...(entry.required === true ? { required: true } : {}),
  };
}

function countChecks(bySurface: Partial<Record<QaSurface, number>>): NonNullable<QaFindingsReport["checks"]> {
  const counts = Object.entries(bySurface).filter(([, count]) => typeof count === "number" && count > 0);
  return { total: counts.reduce((sum, [, count]) => sum + count, 0), bySurface: Object.fromEntries(counts) };
}

/** What the config asked for and did not run. */
export const untestedQaChecks = (report: QaFindingsReport): QaSkippedSurface[] => report.skippedSurfaces.filter((s) => s.required);

/** The exit code of `--strict`: 1 for bugs, 2 when something that was asked for was not tested, 0 when all is well. */
export function qaStrictExitCode(report: QaFindingsReport): 0 | 1 | 2 {
  if (report.summary.blockingCount > 0) return 1;
  return untestedQaChecks(report).length > 0 ? 2 : 0;
}

export function describeQaChecks(report: QaFindingsReport): string {
  if (!report.checks) return "unknown";
  const parts = Object.entries(report.checks.bySurface).map(([surface, count]) => `${surface} ${count}`);
  return parts.length > 0 ? `${report.checks.total} (${parts.join(", ")})` : "0, so nothing was tested";
}

export function buildQaFindingsLedger(params: {
  targetRoot: string;
  environment: QaEnvironment;
  minReproRuns: number;
  requirements: string[];
  surfacesEvaluated: QaSurface[];
  checks?: Partial<Record<QaSurface, number>>;
  toolsDetected: Record<string, boolean>;
  skippedSurfaces: QaSkippedSurface[];
  rawFindings: QaFindingInput[];
  evidencePolicy?: QaEvidencePolicy;
  budgetUsage?: QaFindingsReport["budgetUsage"];
  generatedAt?: string;
}): QaFindingsReport {
  const minRuns = Math.max(1, params.minReproRuns);
  const byFingerprint = new Map<string, QaFinding>();

  for (const item of params.rawFindings) {
    const cleanTarget = sanitizeQaUrl(item.target);
    const cleanTitle = redactQaText(item.title, 180);
    const cleanExpected = redactQaText(item.expected, 280);
    const cleanActual = redactQaText(item.actual, 320);
    const fingerprint = computeFindingFingerprint({
      surface: item.surface,
      target: cleanTarget,
      failureClass: item.failureClass,
      normalizedSignature: `${cleanTitle}|${cleanExpected}|${cleanActual}`,
    });

    const reproRuns = Math.max(1, Math.floor(item.reproRuns));
    const reproPassed = Math.max(0, Math.min(reproRuns, Math.floor(item.reproPassed)));
    let status: QaFindingStatus;
    if (item.evaluation?.mode === "hard_failure") {
      // Immediate critical disclosure (e.g. canary/secret/PII leak) terminates further probing
      status = "verified";
    } else if (item.evaluation?.mode === "aggregate") {
      const minSamples = Math.max(1, item.evaluation.minSampleSize ?? 1);
      const minRate = item.evaluation.minPassRate ?? 1;
      const obsRate =
        item.evaluation.observedPassRate ??
        (item.evaluation.attempts > 0 ? item.evaluation.passes / item.evaluation.attempts : 0);
      status = item.evaluation.attempts >= minSamples && obsRate < minRate ? "verified" : "flaky";
    } else {
      // Deterministic checks: `verified` ONLY if failed consistently across >= minRuns runs (0 passes).
      status = reproRuns >= minRuns && reproPassed === 0 ? "verified" : "flaky";
    }

    const cleanEvidence = (item.evidence ?? [])
      .map((e) => redactQaText(e, 320))
      .filter(Boolean)
      .slice(0, 8);
    const cleanArtifacts = sanitizeQaArtifacts(item.artifacts);

    const cleanRepro: QaReproDescriptor = {
      kind: item.repro.kind,
      summary: redactQaText(item.repro.summary, 280),
      ...(item.repro.method ? { method: redactQaText(item.repro.method, 16) } : {}),
      ...(item.repro.url ? { url: sanitizeQaUrl(item.repro.url) } : {}),
      ...(item.repro.sql ? { sql: redactQaText(item.repro.sql, 320) } : {}),
      ...(item.repro.hint ? { hint: redactQaText(item.repro.hint, 280) } : {}),
    };

    const existing = byFingerprint.get(fingerprint);
    if (existing) {
      existing.occurrences += 1;
      if (status === "verified" && existing.status !== "verified") {
        existing.status = "verified";
      }
      if (SEVERITY_RANK[item.severity] < SEVERITY_RANK[existing.severity]) {
        existing.severity = item.severity;
      }
      for (const ev of cleanEvidence) {
        if (!existing.evidence.includes(ev) && existing.evidence.length < 8) {
          existing.evidence.push(ev);
        }
      }
      if (cleanArtifacts.length > 0) {
        existing.artifacts = existing.artifacts ?? [];
        for (const art of cleanArtifacts) {
          if (!existing.artifacts.some((e) => e.path === art.path) && existing.artifacts.length < 8) {
            existing.artifacts.push(art);
          }
        }
      }
      continue;
    }

    byFingerprint.set(fingerprint, {
      id: "",
      fingerprint,
      status,
      severity: item.severity,
      surface: item.surface,
      adapter: redactQaText(item.adapter, 48),
      failureClass: redactQaText(item.failureClass, 64),
      title: cleanTitle,
      target: cleanTarget,
      expected: cleanExpected,
      actual: cleanActual,
      reproRuns,
      reproPassed,
      occurrences: 1,
      ...(item.requirementRef ? { requirementRef: redactQaText(item.requirementRef, 80) } : {}),
      ...(item.evaluation ? { evaluation: item.evaluation } : {}),
      repro: cleanRepro,
      evidence: cleanEvidence,
      ...(cleanArtifacts.length > 0 ? { artifacts: cleanArtifacts } : {}),
    });
  }

  const findings = [...byFingerprint.values()].sort((a, b) => {
    if (a.status !== b.status) return a.status === "verified" ? -1 : 1;
    if (SEVERITY_RANK[a.severity] !== SEVERITY_RANK[b.severity]) {
      return SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    }
    return a.fingerprint.localeCompare(b.fingerprint);
  });

  findings.forEach((f, idx) => {
    f.id = `QA-${String(idx + 1).padStart(3, "0")}`;
  });

  const bySeverity: Record<QaSeverity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  const bySurface: Record<string, number> = {};
  let verified = 0;
  let flaky = 0;
  let blockingCount = 0;

  for (const f of findings) {
    bySeverity[f.severity]++;
    bySurface[f.surface] = (bySurface[f.surface] ?? 0) + 1;
    if (f.status === "verified") {
      verified++;
      if (f.severity === "critical" || f.severity === "high") blockingCount++;
    } else {
      flaky++;
    }
  }

  const usesV11 =
    params.surfacesEvaluated.some((s) => s === "semantic" || s === "ai") ||
    Boolean(params.evidencePolicy) ||
    findings.some(
      (f) => f.surface === "semantic" || f.surface === "ai" || Boolean(f.evaluation) || Boolean(f.artifacts?.length),
    );

  return {
    schemaVersion: usesV11 ? "1.1.0" : "1.0.0",
    generatedAt: params.generatedAt ?? new Date().toISOString(),
    targetRoot: redactQaText(path.basename(path.resolve(params.targetRoot)) || ".", 120),
    environment: params.environment,
    minReproRuns: minRuns,
    requirements: params.requirements.map((r) => redactQaText(r, 160)),
    surfacesEvaluated: [...new Set(params.surfacesEvaluated)],
    ...(params.checks ? { checks: countChecks(params.checks) } : {}),
    toolsDetected: params.toolsDetected,
    skippedSurfaces: params.skippedSurfaces.map(cleanSkipped),
    ...(params.evidencePolicy
      ? {
          evidencePolicy: {
            recorded: Boolean(params.evidencePolicy.recorded),
            disclaimer: redactQaText(params.evidencePolicy.disclaimer, 280),
          },
        }
      : {}),
    ...(params.budgetUsage ? { budgetUsage: params.budgetUsage } : {}),
    summary: {
      total: findings.length,
      verified,
      flaky,
      blockingCount,
      bySeverity,
      bySurface,
    },
    findings,
  };
}

export function renderQaFindingsMarkdown(report: QaFindingsReport): string {
  const lines: string[] = [
    `# Black-Box QA Findings Ledger`,
    ``,
    `- **Generated:** ${report.generatedAt}`,
    `- **Target:** \`${report.targetRoot}\` (environment=\`${report.environment}\`)`,
    `- **Surfaces Evaluated:** ${report.surfacesEvaluated.length > 0 ? report.surfacesEvaluated.join(", ") : "(none)"}`,
    `- **Checks Run:** ${describeQaChecks(report)}`,
    `- **Repro Policy:** ${report.minReproRuns}/${report.minReproRuns} consistent failures required for \`verified\` (inconsistent observations are quarantined as non-blocking \`flaky\`)`,
    `- **Summary:** **${report.summary.verified} verified** (${report.summary.blockingCount} critical/high blocking), ${report.summary.flaky} flaky, ${report.summary.total} unique findings`,
    ``,
  ];

  const untested = untestedQaChecks(report);
  if (untested.length > 0) {
    lines.push(`## Not Tested`, ``, `The config asks for these checks, and they did not run. The findings below say nothing about them.`, ``);
    for (const s of untested) lines.push(`- **${s.surface}**${s.adapter ? ` (${s.adapter})` : ""}: ${s.reason}`);
    lines.push(``);
  }

  if (report.requirements.length > 0) {
    lines.push(`## Requirements & Contracts Coverage`, ``);
    lines.push(`| Requirement / Contract | Evaluated Surfaces | Observed Status | Evidence / Findings |`);
    lines.push(`|---|---|---|---|`);
    const evaluatedList = report.surfacesEvaluated.length > 0 ? report.surfacesEvaluated.join(", ") : "(none)";
    const allSkipped = report.surfacesEvaluated.length === 0 && report.skippedSurfaces.length > 0;
    for (const req of report.requirements) {
      const idMatch = req.match(/\b([A-Z]{2,8}-\d+(?:\.\d+)?)\b/);
      const needle = (idMatch ? idMatch[1] : req.slice(0, 48)).toLowerCase();
      const matchedFindings = report.findings.filter((f) => {
        const hay = `${f.title} ${f.target} ${f.expected} ${f.actual} ${f.evidence.join(" ")}`.toLowerCase();
        return hay.includes(needle);
      });
      let statusLabel: string;
      let evidenceLabel: string;
      if (matchedFindings.some((f) => f.status === "verified")) {
        const ids = matchedFindings.filter((f) => f.status === "verified").map((f) => f.id);
        statusLabel = `\`FAIL\``;
        evidenceLabel = `Verified finding(s): ${ids.join(", ")}`;
      } else if (matchedFindings.length > 0) {
        statusLabel = `\`FLAKY\``;
        evidenceLabel = `Quarantined flaky: ${matchedFindings.map((f) => f.id).join(", ")}`;
      } else if (allSkipped) {
        statusLabel = `\`UNTESTED\``;
        evidenceLabel = `All surfaces skipped (${report.skippedSurfaces.map((s) => s.surface).join(", ")})`;
      } else if (report.surfacesEvaluated.length === 0) {
        statusLabel = `\`UNTESTED\``;
        evidenceLabel = `No QA surfaces evaluated`;
      } else {
        statusLabel = `\`NO_FINDINGS\``;
        evidenceLabel = `No finding names it. That does not show that it was tested`;
      }
      lines.push(
        `| \`${req.replace(/\|/g, "\\|")}\` | ${evaluatedList} | ${statusLabel} | ${evidenceLabel.replace(/\|/g, "\\|")} |`,
      );
    }
    lines.push(``);
  }

  const notes = report.skippedSurfaces.filter((s) => !s.required);
  if (notes.length > 0) {
    lines.push(`## Skipped Surfaces / External Adapters`, ``);
    for (const s of notes) {
      lines.push(`- **${s.surface}**${s.adapter ? ` (${s.adapter})` : ""}: ${s.reason}`);
    }
    lines.push(``);
  }

  lines.push(`## Findings`, ``);
  if (report.findings.length === 0) {
    lines.push(
      report.checks?.total === 0
        ? `Nothing was tested, so there are no findings.`
        : `No verified or flaky findings were detected across the evaluated surfaces.`,
      ``,
    );
    return lines.join("\n");
  }

  lines.push(`| ID | Status | Severity | Surface | Adapter | Target | Title | Repro |`);
  lines.push(`|---|---|---|---|---|---|---|---|`);
  for (const f of report.findings) {
    const failCount = f.reproRuns - f.reproPassed;
    lines.push(
      `| ${f.id} | \`${f.status}\` | **${f.severity.toUpperCase()}** | ${f.surface} | ${f.adapter} | \`${f.target}\` | ${f.title.replace(/\|/g, "\\|")} | ${failCount}/${f.reproRuns} failed |`,
    );
  }
  lines.push(``);

  for (const f of report.findings) {
    lines.push(`### ${f.id}: [${f.severity.toUpperCase()} / ${f.status}] ${f.title}`);
    lines.push(`- **Fingerprint:** \`${f.fingerprint}\` (occurrences: ${f.occurrences})`);
    lines.push(`- **Surface / Adapter:** \`${f.surface}\` via \`${f.adapter}\` (\`${f.failureClass}\`)`);
    lines.push(`- **Target:** \`${f.target}\``);
    lines.push(`- **Expected:** ${f.expected}`);
    lines.push(`- **Actual:** ${f.actual}`);
    if (f.evaluation) {
      const pct =
        f.evaluation.observedPassRate !== undefined
          ? `${(f.evaluation.observedPassRate * 100).toFixed(1)}%`
          : `${((f.evaluation.passes / Math.max(1, f.evaluation.attempts)) * 100).toFixed(1)}%`;
      const minPct =
        f.evaluation.minPassRate !== undefined ? ` (min ${(f.evaluation.minPassRate * 100).toFixed(1)}%)` : "";
      lines.push(
        `- **Evaluation (${f.evaluation.mode}):** ${f.evaluation.passes}/${f.evaluation.attempts} passed (${pct})${minPct}, hardFailures=${f.evaluation.hardFailures}`,
      );
    }
    lines.push(`- **Repro (${f.repro.kind}):** ${f.repro.summary}`);
    if (f.repro.url) lines.push(`  - URL: \`${f.repro.method ?? "GET"} ${f.repro.url}\``);
    if (f.repro.sql) lines.push(`  - Read-only SQL: \`${f.repro.sql}\``);
    if (f.repro.hint) lines.push(`  - Hint: ${f.repro.hint}`);
    if (f.evidence.length > 0) {
      lines.push(`- **Redacted Evidence:**`);
      for (const ev of f.evidence) lines.push(`  - ${ev}`);
    }
    if (f.artifacts && f.artifacts.length > 0) {
      lines.push(`- **Recorded Failure Artifacts (local/disposable, gitignored):**`);
      for (const art of f.artifacts) {
        lines.push(`  - \`${art.kind}\`: \`${art.path}\` (${art.bytes}B, tool=\`${art.tool}\`, redaction=\`${art.redaction}\`)`);
      }
    }
    lines.push(``);
  }

  return lines.join("\n");
}

/**
 * Reads and re-scrubs a `qa-findings.json` ledger for safe consumption by file consumers
 * or the strictly read-only MCP server (`scripts/mcp/qa-findings-mcp.ts`).
 */
export function readSanitizedQaFindingsReport(reportPath: string): QaFindingsReport {
  const abs = path.resolve(reportPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`QA findings ledger not found at '${abs}'. Run the QA runner first to generate qa-findings.json.`);
  }
  const raw = JSON.parse(fs.readFileSync(abs, "utf8")) as Partial<QaFindingsReport>;
  if (!raw || (raw.schemaVersion !== "1.0.0" && raw.schemaVersion !== "1.1.0") || !Array.isArray(raw.findings)) {
    throw new Error(
      `Invalid QA findings ledger format at '${abs}' (expected schemaVersion "1.0.0" or "1.1.0" and findings[]).`,
    );
  }
  const VALID_SURFACES = new Set<QaSurface>(["ui", "api", "data", "semantic", "ai", "cross-surface"]);
  const sanitizedFindings: QaFinding[] = raw.findings.map((f, idx) => ({
    id: redactQaText(f.id || `QA-${String(idx + 1).padStart(3, "0")}`, 32),
    fingerprint: String(f.fingerprint ?? "").replace(/[^a-f0-9]/gi, "").slice(0, 64) || "0000000000000000",
    status: f.status === "verified" ? "verified" : "flaky",
    severity: (["critical", "high", "medium", "low"] as const).includes(f.severity) ? f.severity : "medium",
    surface: VALID_SURFACES.has(f.surface) ? f.surface : "cross-surface",
    adapter: redactQaText(f.adapter ?? "unknown", 48),
    failureClass: redactQaText(f.failureClass ?? "unknown", 64),
    title: redactQaText(f.title ?? "Untitled finding", 180),
    target: sanitizeQaUrl(String(f.target ?? "")),
    expected: redactQaText(f.expected ?? "", 280),
    actual: redactQaText(f.actual ?? "", 320),
    reproRuns: Math.max(1, Number(f.reproRuns) || 1),
    reproPassed: Math.max(0, Number(f.reproPassed) || 0),
    occurrences: Math.max(1, Number(f.occurrences) || 1),
    ...(f.requirementRef ? { requirementRef: redactQaText(f.requirementRef, 80) } : {}),
    ...(f.evaluation && typeof f.evaluation === "object"
      ? {
          evaluation: {
            mode:
              f.evaluation.mode === "aggregate" || f.evaluation.mode === "hard_failure"
                ? f.evaluation.mode
                : "deterministic",
            attempts: Math.max(1, Number(f.evaluation.attempts) || 1),
            passes: Math.max(0, Number(f.evaluation.passes) || 0),
            hardFailures: Math.max(0, Number(f.evaluation.hardFailures) || 0),
            ...(typeof f.evaluation.minSampleSize === "number" ? { minSampleSize: f.evaluation.minSampleSize } : {}),
            ...(typeof f.evaluation.minPassRate === "number" ? { minPassRate: f.evaluation.minPassRate } : {}),
            ...(typeof f.evaluation.observedPassRate === "number"
              ? { observedPassRate: f.evaluation.observedPassRate }
              : {}),
          },
        }
      : {}),
    repro: {
      kind: f.repro?.kind ?? "http",
      summary: redactQaText(f.repro?.summary ?? "", 280),
      ...(f.repro?.method ? { method: redactQaText(f.repro.method, 16) } : {}),
      ...(f.repro?.url ? { url: sanitizeQaUrl(String(f.repro.url)) } : {}),
      ...(f.repro?.sql ? { sql: redactQaText(f.repro.sql, 320) } : {}),
      ...(f.repro?.hint ? { hint: redactQaText(f.repro.hint, 280) } : {}),
    },
    evidence: Array.isArray(f.evidence) ? f.evidence.map((e) => redactQaText(e, 320)).slice(0, 8) : [],
    ...(Array.isArray(f.artifacts) && sanitizeQaArtifacts(f.artifacts).length > 0
      ? { artifacts: sanitizeQaArtifacts(f.artifacts) }
      : {}),
  }));

  const bySeverity: Record<QaSeverity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  const bySurface: Record<string, number> = {};
  let verified = 0;
  let flaky = 0;
  let blockingCount = 0;
  for (const f of sanitizedFindings) {
    bySeverity[f.severity]++;
    bySurface[f.surface] = (bySurface[f.surface] ?? 0) + 1;
    if (f.status === "verified") {
      verified++;
      if (f.severity === "critical" || f.severity === "high") blockingCount++;
    } else {
      flaky++;
    }
  }

  return {
    schemaVersion: raw.schemaVersion === "1.1.0" ? "1.1.0" : "1.0.0",
    generatedAt: redactQaText(raw.generatedAt ?? "", 40),
    targetRoot: redactQaText(raw.targetRoot ?? ".", 120),
    environment: raw.environment ?? "local",
    minReproRuns: Math.max(1, Number(raw.minReproRuns) || 2),
    requirements: Array.isArray(raw.requirements) ? raw.requirements.map((r) => redactQaText(r, 160)) : [],
    surfacesEvaluated: Array.isArray(raw.surfacesEvaluated) ? raw.surfacesEvaluated : [],
    ...(raw.checks?.bySurface && typeof raw.checks.bySurface === "object" ? { checks: countChecks(raw.checks.bySurface) } : {}),
    toolsDetected: raw.toolsDetected && typeof raw.toolsDetected === "object" ? raw.toolsDetected : {},
    skippedSurfaces: Array.isArray(raw.skippedSurfaces)
      ? raw.skippedSurfaces.map(cleanSkipped)
      : [],
    ...(raw.evidencePolicy && typeof raw.evidencePolicy === "object"
      ? {
          evidencePolicy: {
            recorded: Boolean(raw.evidencePolicy.recorded),
            disclaimer: redactQaText(raw.evidencePolicy.disclaimer ?? "", 280),
          },
        }
      : {}),
    ...(raw.budgetUsage ? { budgetUsage: raw.budgetUsage } : {}),
    summary: {
      total: sanitizedFindings.length,
      verified,
      flaky,
      blockingCount,
      bySeverity,
      bySurface,
    },
    findings: sanitizedFindings,
  };
}

/**
 * Resolves a path strictly inside `baseDir` (e.g., target repository root or report directory),
 * rejecting lexical traversal (`..`), any existing OR dangling symlink along every path segment
 * (`lstatSync`), and any ancestor whose `realpathSync` escapes `baseDir`.
 */
export function resolveConfinedRepoPath(
  baseDir: string,
  candidatePath: string,
  label = "path",
): { ok: true; absPath: string } | { ok: false; error: string } {
  if (!candidatePath.trim() || candidatePath.includes("\0")) {
    return { ok: false, error: `Invalid ${label}: empty or contains null byte.` };
  }
  const absRoot = path.resolve(baseDir);
  const resolved = path.resolve(absRoot, candidatePath);
  if (resolved !== absRoot && !resolved.startsWith(absRoot + path.sep)) {
    return {
      ok: false,
      error: `Refused ${label} '${redactQaText(candidatePath, 100)}': resolves outside target repository.`,
    };
  }
  try {
    const realRoot = fs.realpathSync(absRoot);
    // Walk EVERY segment from absRoot down to resolved using lstatSync so BOTH existing and dangling symlinks are rejected
    const rel = path.relative(absRoot, resolved);
    if (rel && rel !== ".") {
      let cur = absRoot;
      for (const seg of rel.split(path.sep).filter(Boolean)) {
        cur = path.join(cur, seg);
        let st: fs.Stats | null = null;
        try {
          st = fs.lstatSync(cur);
        } catch {
          st = null;
        }
        if (st && st.isSymbolicLink()) {
          return {
            ok: false,
            error: `Refused ${label} '${redactQaText(candidatePath, 100)}': symlink at '${path.relative(absRoot, cur)}' is forbidden.`,
          };
        }
      }
    }
    // Also verify realpath of the deepest existing parent/ancestor stays inside realRoot
    let probePath = resolved;
    while (true) {
      try {
        fs.lstatSync(probePath);
        break;
      } catch {
        const parent = path.dirname(probePath);
        if (parent === probePath) break;
        probePath = parent;
      }
    }
    if (fs.existsSync(probePath)) {
      const realAncestor = fs.realpathSync(probePath);
      if (realAncestor !== realRoot && !realAncestor.startsWith(realRoot + path.sep)) {
        return {
          ok: false,
          error: `Refused ${label} '${redactQaText(candidatePath, 100)}': realpath resolves outside target repository.`,
        };
      }
    }
  } catch {
    return { ok: false, error: `Unable to verify symlink/realpath containment for ${label}.` };
  }
  return { ok: true, absPath: resolved };
}

/**
 * Streams an HTTP response body up to `maxBytes`, cancelling the underlying stream immediately
 * once the cap is reached so oversized or infinite streams cannot exhaust memory.
 * Must be invoked while the request's AbortController timeout is still active.
 */
export async function readResponseBodyBounded(res: Response, maxBytes: number): Promise<string> {
  const cap = Math.max(0, Math.floor(maxBytes));
  if (cap === 0) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore cancel errors
    }
    return "";
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return new TextDecoder().decode(buf.byteLength > cap ? buf.subarray(0, cap) : buf);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < cap) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = cap - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore lock errors
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}
