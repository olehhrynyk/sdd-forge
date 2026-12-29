#!/usr/bin/env bun
// GENERATED STANDALONE SKILL BUNDLE (IMP-022) — DO NOT HAND-EDIT.
// Rebuild & verify with: bun run qa:bundle && bun run qa:bundle:check
// source-sha256: 410610b719074ef16a3d2f7caf4bf3a6bbe5e037e62c972b3d65a30258c91625
// body-sha256: 2ff173fc011ed0b4d9a2075562c63ff52744b01600398a70f7d04c9845c1bcc9
// bun-version: 1.3.14
// @bun

// scripts/mcp/qa-findings-mcp.ts
import path2 from "path";

// src/qa-findings.ts
import fs from "fs";
import path from "path";

// src/inputs-manifest.ts
var DEFAULT_MAX_PARSE_BYTES = 64 * 1024;

// src/inputs-hygiene.ts
var DEFAULT_CATEGORY_MAX_BYTES = {
  samples: 256 * 1024,
  evals: 512 * 1024
};
var DEFAULT_BLOCKED_EXTENSIONS = new Set([
  ".parquet",
  ".xlsx",
  ".xls",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".zip",
  ".gz",
  ".tar",
  ".tgz",
  ".7z",
  ".rar",
  ".pdf"
]);
var SYNTHETIC_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "test.local",
  "localhost",
  "company.internal",
  "invalid"
]);
var FORBIDDEN_CREDENTIAL_KEYS = new Set([
  "password",
  "passwd",
  "secret",
  "client_secret",
  "token",
  "access_token",
  "api_key",
  "apikey",
  "dsn",
  "connection_string",
  "private_key"
]);

// src/private-inbox.ts
var INBOX = "improvements/inbox";
var PRIVATE_INBOX = `${INBOX}/private`;
var PRIVATE_INBOX_PATHSPECS = [`:(top,icase)${PRIVATE_INBOX}`, `:(top,icase,glob)**/${PRIVATE_INBOX}/**`];
var PRIVATE_INBOX_REFUSAL = `A note in ${PRIVATE_INBOX}/ stays on this computer and is never committed. Take it out again: git restore --staged ${PRIVATE_INBOX}`;

// src/sandbox/host-guard.ts
import { AsyncLocalStorage } from "async_hooks";
var scope = new AsyncLocalStorage;
var SAFE_GIT_CONFIG_FLAGS = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.sshCommand=false",
  "protocol.ext.allow=never",
  "filter.lfs.smudge=",
  "filter.lfs.clean=",
  "filter.lfs.process=",
  "filter.lfs.required=false"
].flatMap((setting) => ["-c", setting]);
var NETWORK_VERBS = new Set(["fetch", "push", "pull", "clone", "ls-remote", "remote"]);
var DIFF_VERBS = new Set(["diff", "diff-tree", "diff-index", "log", "show"]);
var TEXTCONV_ONLY_VERBS = new Set(["grep", "blame"]);
var OPTIONS_WITH_VALUE = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);

// src/secret-patterns.ts
var SECRET_PATTERNS = [
  { id: "anthropic-api-key", label: "Anthropic API key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { id: "openai-api-key", label: "OpenAI API key", regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { id: "github-pat", label: "GitHub token", regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/ },
  { id: "gitlab-pat", label: "GitLab token", regex: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { id: "aws-access-key", label: "AWS Access Key ID", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: "gcp-api-key", label: "Google/GCP API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: "slack-token", label: "Slack token", regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { id: "stripe-live-key", label: "Stripe live secret key", regex: /\bsk_live_[0-9a-zA-Z]{24,}\b/ },
  {
    id: "private-key-block",
    label: "Private cryptographic key block",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/
  },
  {
    id: "db-url-with-password",
    label: "Database URL with embedded password",
    regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:(?!replace|placeholder|changeme|example|password|\$\{)[^@\s]{6,}@/i
  }
];

// src/qa-findings.ts
var RAW_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
var RAW_PHONE_RE = /(?<!\d)(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}(?!\d)/g;
var RAW_SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
var PEM_PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi;
var SENSITIVE_QUERY_PARAM_RE = /([?&](?:token|access_token|api_key|apikey|key|secret|password|passwd|auth|jwt|session|sig|signature)=)[^&#\s]+/gi;
var SENSITIVE_HEADER_RE = /((?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*[:=]\s*)[^\r\n]+/gi;
var BEARER_OR_BASIC_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
var SENSITIVE_KEY_PART = "(?:[a-z0-9_.-]*(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|session[_-]?id|credential|jwt)[a-z0-9_.-]*)";
var SENSITIVE_JSON_FIELD_RE = new RegExp(`(["']${SENSITIVE_KEY_PART}["']\\s*:\\s*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^,\\s}\\]"']+)`, "gi");
var SENSITIVE_KV_FIELD_RE = new RegExp(`(\\b${SENSITIVE_KEY_PART}\\s*(?:=|:(?!\\/\\/))\\s*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s,}\\]"']+)`, "gi");
var CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
function passesLuhn(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1;i >= 0; i--) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9)
        n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}
function redactCreditCards(text) {
  return text.replace(/\b(?:\d[ -]*?){13,19}\b/g, (match) => {
    const digits = match.replace(/[^0-9]/g, "");
    if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) {
      return "[REDACTED:card]";
    }
    return match;
  });
}
function redactQaText(raw, maxLen = 400) {
  if (raw === null || raw === undefined)
    return "";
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
function sanitizeQaUrl(rawUrl) {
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
var VALID_ARTIFACT_KINDS = new Set([
  "playwright-trace",
  "playwright-video",
  "cast",
  "html-replay",
  "factory-replay"
]);
function sanitizeQaArtifacts(rawArtifacts) {
  if (!Array.isArray(rawArtifacts))
    return [];
  const clean = [];
  for (const a of rawArtifacts) {
    if (!a || typeof a !== "object")
      continue;
    if (!VALID_ARTIFACT_KINDS.has(a.kind))
      continue;
    const rel = String(a.path ?? "").replaceAll("\\", "/").trim();
    if (!rel || rel.startsWith("/") || rel.includes("\x00") || /^[A-Za-z]:/.test(rel))
      continue;
    const segments = rel.split("/").filter(Boolean);
    if (segments.length === 0 || segments.some((s) => s === ".." || s === "."))
      continue;
    const normalizedPath = segments.join("/");
    if (!normalizedPath.startsWith("evidence/"))
      continue;
    clean.push({
      kind: a.kind,
      path: normalizedPath,
      bytes: Math.max(0, Math.floor(Number(a.bytes) || 0)),
      sha256: String(a.sha256 ?? "").replace(/[^a-f0-9]/gi, "").slice(0, 64),
      ...typeof a.durationMs === "number" && Number.isFinite(a.durationMs) ? { durationMs: Math.max(0, Math.round(a.durationMs)) } : {},
      tool: redactQaText(a.tool ?? "builtin", 48),
      redaction: a.redaction === "unredactable-pixels" ? "unredactable-pixels" : "text-redacted"
    });
    if (clean.length >= 8)
      break;
  }
  return clean;
}
function cleanSkipped(entry) {
  return {
    surface: redactQaText(entry.surface ?? "", 40),
    ...entry.adapter ? { adapter: redactQaText(entry.adapter, 40) } : {},
    reason: redactQaText(entry.reason ?? "", 480),
    ...entry.required === true ? { required: true } : {}
  };
}
function countChecks(bySurface) {
  const counts = Object.entries(bySurface).filter(([, count]) => typeof count === "number" && count > 0);
  return { total: counts.reduce((sum, [, count]) => sum + count, 0), bySurface: Object.fromEntries(counts) };
}
var untestedQaChecks = (report) => report.skippedSurfaces.filter((s) => s.required);
function readSanitizedQaFindingsReport(reportPath) {
  const abs = path.resolve(reportPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`QA findings ledger not found at '${abs}'. Run the QA runner first to generate qa-findings.json.`);
  }
  const raw = JSON.parse(fs.readFileSync(abs, "utf8"));
  if (!raw || raw.schemaVersion !== "1.0.0" && raw.schemaVersion !== "1.1.0" || !Array.isArray(raw.findings)) {
    throw new Error(`Invalid QA findings ledger format at '${abs}' (expected schemaVersion "1.0.0" or "1.1.0" and findings[]).`);
  }
  const VALID_SURFACES = new Set(["ui", "api", "data", "semantic", "ai", "cross-surface"]);
  const sanitizedFindings = raw.findings.map((f, idx) => ({
    id: redactQaText(f.id || `QA-${String(idx + 1).padStart(3, "0")}`, 32),
    fingerprint: String(f.fingerprint ?? "").replace(/[^a-f0-9]/gi, "").slice(0, 64) || "0000000000000000",
    status: f.status === "verified" ? "verified" : "flaky",
    severity: ["critical", "high", "medium", "low"].includes(f.severity) ? f.severity : "medium",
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
    ...f.requirementRef ? { requirementRef: redactQaText(f.requirementRef, 80) } : {},
    ...f.evaluation && typeof f.evaluation === "object" ? {
      evaluation: {
        mode: f.evaluation.mode === "aggregate" || f.evaluation.mode === "hard_failure" ? f.evaluation.mode : "deterministic",
        attempts: Math.max(1, Number(f.evaluation.attempts) || 1),
        passes: Math.max(0, Number(f.evaluation.passes) || 0),
        hardFailures: Math.max(0, Number(f.evaluation.hardFailures) || 0),
        ...typeof f.evaluation.minSampleSize === "number" ? { minSampleSize: f.evaluation.minSampleSize } : {},
        ...typeof f.evaluation.minPassRate === "number" ? { minPassRate: f.evaluation.minPassRate } : {},
        ...typeof f.evaluation.observedPassRate === "number" ? { observedPassRate: f.evaluation.observedPassRate } : {}
      }
    } : {},
    repro: {
      kind: f.repro?.kind ?? "http",
      summary: redactQaText(f.repro?.summary ?? "", 280),
      ...f.repro?.method ? { method: redactQaText(f.repro.method, 16) } : {},
      ...f.repro?.url ? { url: sanitizeQaUrl(String(f.repro.url)) } : {},
      ...f.repro?.sql ? { sql: redactQaText(f.repro.sql, 320) } : {},
      ...f.repro?.hint ? { hint: redactQaText(f.repro.hint, 280) } : {}
    },
    evidence: Array.isArray(f.evidence) ? f.evidence.map((e) => redactQaText(e, 320)).slice(0, 8) : [],
    ...Array.isArray(f.artifacts) && sanitizeQaArtifacts(f.artifacts).length > 0 ? { artifacts: sanitizeQaArtifacts(f.artifacts) } : {}
  }));
  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
  const bySurface = {};
  let verified = 0;
  let flaky = 0;
  let blockingCount = 0;
  for (const f of sanitizedFindings) {
    bySeverity[f.severity]++;
    bySurface[f.surface] = (bySurface[f.surface] ?? 0) + 1;
    if (f.status === "verified") {
      verified++;
      if (f.severity === "critical" || f.severity === "high")
        blockingCount++;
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
    ...raw.checks?.bySurface && typeof raw.checks.bySurface === "object" ? { checks: countChecks(raw.checks.bySurface) } : {},
    toolsDetected: raw.toolsDetected && typeof raw.toolsDetected === "object" ? raw.toolsDetected : {},
    skippedSurfaces: Array.isArray(raw.skippedSurfaces) ? raw.skippedSurfaces.map(cleanSkipped) : [],
    ...raw.evidencePolicy && typeof raw.evidencePolicy === "object" ? {
      evidencePolicy: {
        recorded: Boolean(raw.evidencePolicy.recorded),
        disclaimer: redactQaText(raw.evidencePolicy.disclaimer ?? "", 280)
      }
    } : {},
    ...raw.budgetUsage ? { budgetUsage: raw.budgetUsage } : {},
    summary: {
      total: sanitizedFindings.length,
      verified,
      flaky,
      blockingCount,
      bySeverity,
      bySurface
    },
    findings: sanitizedFindings
  };
}

// scripts/mcp/qa-findings-mcp.ts
function resolveReportPath() {
  const args = process.argv.slice(2);
  for (let i = 0;i < args.length; i++) {
    if (args[i] === "--report" && args[i + 1]) {
      return path2.resolve(process.cwd(), args[i + 1]);
    }
  }
  if (process.env.SDD_QA_REPORT?.trim()) {
    return path2.resolve(process.cwd(), process.env.SDD_QA_REPORT.trim());
  }
  return path2.resolve(process.cwd(), ".qa-reports/qa-findings.json");
}
var TOOLS = [
  {
    name: "qa_list_findings",
    description: "List redacted black-box QA findings from the findings ledger, optionally filtered by severity, surface, or status (verified|flaky). `notTested` lists the checks that were asked for and did not run: no findings there does not mean no bugs. Strictly read-only.",
    inputSchema: {
      type: "object",
      properties: {
        severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
        surface: { type: "string", enum: ["ui", "api", "data", "semantic", "ai", "cross-surface"] },
        status: { type: "string", enum: ["verified", "flaky"] },
        limit: { type: "number" }
      }
    }
  },
  {
    name: "qa_get_finding",
    description: "Retrieve full redacted details (expected, actual, evidence, repro descriptor, fingerprint) for a single QA finding ID such as QA-001.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" }
      }
    }
  },
  {
    name: "qa_get_repro",
    description: "Retrieve the deterministic read-only reproduction descriptor (HTTP URL/method, read-only SQL, or tool invocation hint) for a finding ID without executing it.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" }
      }
    }
  }
];
function handleToolCall(reportPath, name, args) {
  let report;
  try {
    report = readSanitizedQaFindingsReport(reportPath);
  } catch (err) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }]
    };
  }
  if (name === "qa_list_findings") {
    const severity = typeof args.severity === "string" ? args.severity : undefined;
    const surface = typeof args.surface === "string" ? args.surface : undefined;
    const status = typeof args.status === "string" ? args.status : undefined;
    const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(100, Math.floor(args.limit)) : 50;
    const filtered = report.findings.filter((f) => {
      if (severity && f.severity !== severity)
        return false;
      if (surface && f.surface !== surface)
        return false;
      if (status && f.status !== status)
        return false;
      return true;
    }).slice(0, limit);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            generatedAt: report.generatedAt,
            targetRoot: report.targetRoot,
            environment: report.environment,
            summary: report.summary,
            checks: report.checks,
            notTested: untestedQaChecks(report),
            returned: filtered.length,
            findings: filtered.map((f) => ({
              id: f.id,
              fingerprint: f.fingerprint,
              status: f.status,
              severity: f.severity,
              surface: f.surface,
              adapter: f.adapter,
              failureClass: f.failureClass,
              title: f.title,
              target: f.target,
              reproRuns: f.reproRuns,
              reproPassed: f.reproPassed,
              occurrences: f.occurrences
            }))
          }, null, 2)
        }
      ]
    };
  }
  if (name === "qa_get_finding") {
    const id = String(args.id ?? "").trim().toUpperCase();
    const found = report.findings.find((f) => f.id.toUpperCase() === id);
    if (!found) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: `Finding '${id}' not found` }) }]
      };
    }
    return {
      content: [{ type: "text", text: JSON.stringify(found, null, 2) }]
    };
  }
  if (name === "qa_get_repro") {
    const id = String(args.id ?? "").trim().toUpperCase();
    const found = report.findings.find((f) => f.id.toUpperCase() === id);
    if (!found) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: `Finding '${id}' not found` }) }]
      };
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            id: found.id,
            status: found.status,
            severity: found.severity,
            surface: found.surface,
            target: found.target,
            expected: found.expected,
            actual: found.actual,
            repro: found.repro,
            evidence: found.evidence,
            ...found.artifacts && found.artifacts.length > 0 ? { artifacts: found.artifacts } : {}
          }, null, 2)
        }
      ]
    };
  }
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: `Unknown or unsupported tool '${name}' (qa-findings-mcp is strictly read-only: qa_list_findings, qa_get_finding, qa_get_repro).`
        })
      }
    ]
  };
}
function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}
`);
}
async function main() {
  const reportPath = resolveReportPath();
  const decoder = new TextDecoder;
  let buffer = "";
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    let newlineIdx = buffer.indexOf(`
`);
    while (newlineIdx !== -1) {
      const rawLine = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      newlineIdx = buffer.indexOf(`
`);
      if (!rawLine)
        continue;
      let req;
      try {
        req = JSON.parse(rawLine);
      } catch {
        continue;
      }
      if (req.method === "initialize") {
        sendMessage({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "sdd-qa-findings-mcp", version: "0.1.0" }
          }
        });
      } else if (req.method === "notifications/initialized") {} else if (req.method === "tools/list") {
        sendMessage({
          jsonrpc: "2.0",
          id: req.id,
          result: { tools: TOOLS }
        });
      } else if (req.method === "tools/call") {
        const name = String(req.params?.name ?? "");
        const args = req.params?.arguments ?? {};
        sendMessage({
          jsonrpc: "2.0",
          id: req.id,
          result: handleToolCall(reportPath, name, args)
        });
      } else if (req.id !== undefined) {
        sendMessage({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32601, message: `Method not found: ${req.method}` }
        });
      }
    }
  }
}
main().catch((err) => {
  process.stderr.write(`sdd-qa-findings-mcp error: ${err instanceof Error ? err.message : String(err)}
`);
  process.exit(1);
});
