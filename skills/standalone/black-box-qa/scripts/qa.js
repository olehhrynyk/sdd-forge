#!/usr/bin/env bun
// GENERATED STANDALONE SKILL BUNDLE (IMP-022) — DO NOT HAND-EDIT.
// Rebuild & verify with: bun run qa:bundle && bun run qa:bundle:check
// @bun

// src/qa-cli.ts
import fs3 from "fs";
import path5 from "path";

// src/black-box-qa.ts
import { Database as Database2 } from "bun:sqlite";
import fs2 from "fs";
import path4 from "path";

// src/mcp-client.ts
function parseJsonRpcMessages(buffer) {
  const messages = [];
  for (const line of buffer.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{"))
      continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && obj.jsonrpc === "2.0") {
        messages.push(obj);
      }
    } catch {}
  }
  return messages;
}
function expandEnvPlaceholders(value, envSource = process.env) {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_match, varName, fallback) => {
    const resolved = envSource[varName];
    if (resolved !== undefined && resolved !== "")
      return resolved;
    return fallback !== undefined ? fallback : "";
  });
}
function runMcpSessionSync(spec, method, params) {
  const initReq = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "sdd-framework", version: "0.1.0" }
    }
  });
  const initializedNotif = JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/initialized",
    params: {}
  });
  const callReq = JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method,
    params
  });
  const resolvedArgs = spec.args.map((a) => expandEnvPlaceholders(a));
  const resolvedEnv = spec.env ? {
    ...process.env,
    ...Object.fromEntries(Object.entries(spec.env).map(([k, v]) => [k, expandEnvPlaceholders(v)]))
  } : undefined;
  const stdinPayload = `${initReq}
${initializedNotif}
${callReq}
`;
  const proc = Bun.spawnSync([spec.command, ...resolvedArgs], {
    cwd: spec.cwd,
    env: resolvedEnv ?? process.env,
    stdin: new TextEncoder().encode(stdinPayload),
    stdout: "pipe",
    stderr: "pipe",
    timeout: spec.timeoutMs ?? 30000
  });
  const stdout = new TextDecoder().decode(proc.stdout);
  const stderr = new TextDecoder().decode(proc.stderr);
  const responses = parseJsonRpcMessages(stdout);
  const target = responses.find((r) => r.id === 2);
  if (!target) {
    throw new Error(`MCP server '${spec.command} ${spec.args.join(" ")}' returned no JSON-RPC response for ${method} (exit=${proc.exitCode}): ${stderr || stdout.slice(0, 300)}`);
  }
  if (target.error) {
    throw new Error(`MCP ${method} error (${target.error.code}): ${target.error.message}`);
  }
  return target;
}
function callMcpToolSync(spec, toolName, toolArgs = {}) {
  const resp = runMcpSessionSync(spec, "tools/call", {
    name: toolName,
    arguments: toolArgs
  });
  const result = resp.result ?? {};
  const text = (result.content ?? []).filter((c) => typeof c.text === "string").map((c) => c.text).join(`
`);
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return {
    isError: Boolean(result.isError),
    text,
    json,
    raw: resp.result
  };
}

// src/qa-findings.ts
import crypto from "crypto";
import path2 from "path";

// src/secret-scanner.ts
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

// src/secret-scanner.ts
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
function isForbiddenSecretFile(relPath) {
  const norm = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  const base = path.basename(norm).toLowerCase();
  if (base === ".env.example" || base === ".env.sample" || base === ".env.template" || base.endsWith(".env.example") || base.endsWith(".env.template") || base.endsWith(".env.sample")) {
    return { forbidden: false };
  }
  if (base === ".env" || base.startsWith(".env.")) {
    return { forbidden: true, reason: "Real environment secret file (.env*) must never be committed; commit .env.example instead." };
  }
  if (/\.(pem|key|p12|pfx|jks)$/.test(base) || base === "id_rsa" || base === "id_ed25519") {
    return { forbidden: true, reason: "Private key / certificate material must never be committed." };
  }
  return { forbidden: false };
}
function scanContentForSecrets(relPath, content) {
  const findings = [];
  const fileCheck = isForbiddenSecretFile(relPath);
  if (fileCheck.forbidden) {
    findings.push({
      rule: "forbidden-secret-file",
      file: relPath,
      message: fileCheck.reason ?? "Forbidden secret file"
    });
  }
  const lines = content.split(/\r?\n/);
  for (let i = 0;i < lines.length; i++) {
    const line = lines[i];
    for (const pat of SECRET_PATTERNS) {
      if (pat.regex.test(line)) {
        findings.push({
          rule: pat.id,
          file: relPath,
          line: i + 1,
          message: `Possible ${pat.label} detected (redacted)`
        });
      }
    }
  }
  return findings;
}

// src/qa-findings.ts
var RAW_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
var RAW_PHONE_RE = /(?<!\d)(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}(?!\d)/g;
var RAW_SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
var SENSITIVE_QUERY_PARAM_RE = /([?&](?:token|access_token|api_key|apikey|key|secret|password|passwd|auth|jwt|session|sig|signature)=)[^&#\s]+/gi;
var SENSITIVE_HEADER_RE = /((?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*[:=]\s*)[^\r\n,;]+/gi;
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
  let text = String(raw).replace(CONTROL_CHARS_RE, " ");
  for (const pat of SECRET_PATTERNS) {
    const flags = pat.regex.flags.includes("g") ? pat.regex.flags : `${pat.regex.flags}g`;
    text = text.replace(new RegExp(pat.regex.source, flags), `[REDACTED:${pat.id}]`);
  }
  text = text.replace(SENSITIVE_QUERY_PARAM_RE, "$1[REDACTED:query-secret]");
  text = text.replace(SENSITIVE_HEADER_RE, "$1[REDACTED:header-secret]");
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
function computeFindingFingerprint(input) {
  const canonical = [
    input.surface.toLowerCase(),
    sanitizeQaUrl(input.target).toLowerCase(),
    input.failureClass.trim().toLowerCase(),
    redactQaText(input.normalizedSignature, 200).toLowerCase().replace(/\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?z\b/g, "<ts>").replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<uuid>").replace(/\b\d+ms\b/g, "<ms>")
  ].join("|");
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 24);
}
var SEVERITY_RANK = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3
};
function buildQaFindingsLedger(params) {
  const minRuns = Math.max(1, params.minReproRuns);
  const byFingerprint = new Map;
  for (const item of params.rawFindings) {
    const cleanTarget = sanitizeQaUrl(item.target);
    const cleanTitle = redactQaText(item.title, 180);
    const cleanExpected = redactQaText(item.expected, 280);
    const cleanActual = redactQaText(item.actual, 320);
    const fingerprint = computeFindingFingerprint({
      surface: item.surface,
      target: cleanTarget,
      failureClass: item.failureClass,
      normalizedSignature: `${cleanTitle}|${cleanExpected}|${cleanActual}`
    });
    const reproRuns = Math.max(1, Math.floor(item.reproRuns));
    const reproPassed = Math.max(0, Math.min(reproRuns, Math.floor(item.reproPassed)));
    const status = reproRuns >= minRuns && reproPassed === 0 ? "verified" : "flaky";
    const cleanEvidence = (item.evidence ?? []).map((e) => redactQaText(e, 320)).filter(Boolean).slice(0, 8);
    const cleanRepro = {
      kind: item.repro.kind,
      summary: redactQaText(item.repro.summary, 280),
      ...item.repro.method ? { method: redactQaText(item.repro.method, 16) } : {},
      ...item.repro.url ? { url: sanitizeQaUrl(item.repro.url) } : {},
      ...item.repro.sql ? { sql: redactQaText(item.repro.sql, 320) } : {},
      ...item.repro.hint ? { hint: redactQaText(item.repro.hint, 280) } : {}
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
      ...item.requirementRef ? { requirementRef: redactQaText(item.requirementRef, 80) } : {},
      repro: cleanRepro,
      evidence: cleanEvidence
    });
  }
  const findings = [...byFingerprint.values()].sort((a, b) => {
    if (a.status !== b.status)
      return a.status === "verified" ? -1 : 1;
    if (SEVERITY_RANK[a.severity] !== SEVERITY_RANK[b.severity]) {
      return SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    }
    return a.fingerprint.localeCompare(b.fingerprint);
  });
  findings.forEach((f, idx) => {
    f.id = `QA-${String(idx + 1).padStart(3, "0")}`;
  });
  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
  const bySurface = {};
  let verified = 0;
  let flaky = 0;
  let blockingCount = 0;
  for (const f of findings) {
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
    schemaVersion: "1.0.0",
    generatedAt: params.generatedAt ?? new Date().toISOString(),
    targetRoot: redactQaText(path2.basename(path2.resolve(params.targetRoot)) || ".", 120),
    environment: params.environment,
    minReproRuns: minRuns,
    requirements: params.requirements.map((r) => redactQaText(r, 160)),
    surfacesEvaluated: [...new Set(params.surfacesEvaluated)],
    toolsDetected: params.toolsDetected,
    skippedSurfaces: params.skippedSurfaces.map((s) => ({
      surface: redactQaText(s.surface, 40),
      ...s.adapter ? { adapter: redactQaText(s.adapter, 40) } : {},
      reason: redactQaText(s.reason, 220)
    })),
    ...params.budgetUsage ? { budgetUsage: params.budgetUsage } : {},
    summary: {
      total: findings.length,
      verified,
      flaky,
      blockingCount,
      bySeverity,
      bySurface
    },
    findings
  };
}
function renderQaFindingsMarkdown(report) {
  const lines = [
    `# Black-Box QA Findings Ledger`,
    ``,
    `- **Generated:** ${report.generatedAt}`,
    `- **Target:** \`${report.targetRoot}\` (environment=\`${report.environment}\`)`,
    `- **Surfaces Evaluated:** ${report.surfacesEvaluated.length > 0 ? report.surfacesEvaluated.join(", ") : "(none)"}`,
    `- **Repro Policy:** ${report.minReproRuns}/${report.minReproRuns} consistent failures required for \`verified\` (inconsistent observations are quarantined as non-blocking \`flaky\`)`,
    `- **Summary:** **${report.summary.verified} verified** (${report.summary.blockingCount} critical/high blocking), ${report.summary.flaky} flaky, ${report.summary.total} unique findings`,
    ``
  ];
  if (report.requirements.length > 0) {
    lines.push(`## Requirements & Contracts Scoped`, ``);
    for (const req of report.requirements)
      lines.push(`- \`${req}\``);
    lines.push(``);
  }
  if (report.skippedSurfaces.length > 0) {
    lines.push(`## Skipped Surfaces / External Adapters`, ``);
    for (const s of report.skippedSurfaces) {
      lines.push(`- **${s.surface}**${s.adapter ? ` (${s.adapter})` : ""}: ${s.reason}`);
    }
    lines.push(``);
  }
  lines.push(`## Findings`, ``);
  if (report.findings.length === 0) {
    lines.push(`No verified or flaky findings were detected across the evaluated surfaces.`, ``);
    return lines.join(`
`);
  }
  lines.push(`| ID | Status | Severity | Surface | Adapter | Target | Title | Repro |`);
  lines.push(`|---|---|---|---|---|---|---|---|`);
  for (const f of report.findings) {
    const failCount = f.reproRuns - f.reproPassed;
    lines.push(`| ${f.id} | \`${f.status}\` | **${f.severity.toUpperCase()}** | ${f.surface} | ${f.adapter} | \`${f.target}\` | ${f.title.replace(/\|/g, "\\|")} | ${failCount}/${f.reproRuns} failed |`);
  }
  lines.push(``);
  for (const f of report.findings) {
    lines.push(`### ${f.id}: [${f.severity.toUpperCase()} / ${f.status}] ${f.title}`);
    lines.push(`- **Fingerprint:** \`${f.fingerprint}\` (occurrences: ${f.occurrences})`);
    lines.push(`- **Surface / Adapter:** \`${f.surface}\` via \`${f.adapter}\` (\`${f.failureClass}\`)`);
    lines.push(`- **Target:** \`${f.target}\``);
    lines.push(`- **Expected:** ${f.expected}`);
    lines.push(`- **Actual:** ${f.actual}`);
    lines.push(`- **Repro (${f.repro.kind}):** ${f.repro.summary}`);
    if (f.repro.url)
      lines.push(`  - URL: \`${f.repro.method ?? "GET"} ${f.repro.url}\``);
    if (f.repro.sql)
      lines.push(`  - Read-only SQL: \`${f.repro.sql}\``);
    if (f.repro.hint)
      lines.push(`  - Hint: ${f.repro.hint}`);
    if (f.evidence.length > 0) {
      lines.push(`- **Redacted Evidence:**`);
      for (const ev of f.evidence)
        lines.push(`  - ${ev}`);
    }
    lines.push(``);
  }
  return lines.join(`
`);
}

// src/typed-reconciler.ts
import { Database } from "bun:sqlite";
import crypto2 from "crypto";
import fs from "fs";
import path3 from "path";

// src/typed-validator.ts
var ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
var ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
function isValidCalendarDate(raw) {
  if (!ISO_DATE_RE.test(raw))
    return false;
  const [y, m, d] = raw.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
function isValidIsoTimestamp(raw) {
  if (!ISO_DATETIME_RE.test(raw))
    return false;
  const datePart = raw.slice(0, 10);
  if (!isValidCalendarDate(datePart))
    return false;
  return !Number.isNaN(Date.parse(raw));
}

// src/typed-reconciler.ts
var RAW_PII_COL_RE = /(?:^|_)(email|e_mail|phone|mobile|ssn|social_security|password|passwd|passport|credit_card|iban|dob|date_of_birth|street_address)(?:$|_)/i;
var EMAIL_VALUE_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
var PHONE_VALUE_RE = /(?:\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/;
var WRITE_SQL_RE = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ATTACH|DETACH|PRAGMA|REPLACE|VACUUM|REINDEX)\b/i;
function quoteIdent(ident) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ident)) {
    throw new Error(`Unsafe SQL identifier rejected: '${ident}'`);
  }
  return `"${ident}"`;
}
function isCompatibleSqliteType(logicalType, declaredRaw) {
  const decl = declaredRaw.trim().toUpperCase();
  if (!decl)
    return true;
  switch (logicalType) {
    case "integer":
      return /INT/.test(decl);
    case "number":
      return /(REAL|FLOA|DOUB|NUM|DEC|INT)/.test(decl);
    case "string":
    case "date":
    case "timestamp":
      return /(TEXT|CHAR|CLOB|VARCHAR|DATE|TIME)/.test(decl);
    case "boolean":
      return /(BOOL|INT)/.test(decl);
    case "object":
    case "array":
      return /(TEXT|JSON|BLOB)/.test(decl);
    default:
      return true;
  }
}
function validateCellValue(value, prop) {
  if (value === null || value === undefined) {
    if (prop.required || prop.primaryKey) {
      return `NULL value in required column '${prop.name}'`;
    }
    return null;
  }
  switch (prop.logicalType) {
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) {
        return `expected integer for '${prop.name}', got ${typeof value} (${JSON.stringify(value)})`;
      }
      break;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return `expected finite number for '${prop.name}', got ${typeof value} (${JSON.stringify(value)})`;
      }
      break;
    case "string":
      if (typeof value !== "string") {
        return `expected string for '${prop.name}', got ${typeof value}`;
      }
      if (prop.primaryKey && value.trim().length === 0) {
        return `empty string in primary key column '${prop.name}'`;
      }
      break;
    case "boolean":
      if (typeof value !== "boolean" && value !== 0 && value !== 1) {
        return `expected boolean (or 0/1) for '${prop.name}', got ${JSON.stringify(value)}`;
      }
      break;
    case "date":
      if (typeof value !== "string" || !isValidCalendarDate(value)) {
        return `invalid ISO calendar date for '${prop.name}': ${JSON.stringify(value)} (expected YYYY-MM-DD)`;
      }
      break;
    case "timestamp":
      if (typeof value !== "string" || !isValidIsoTimestamp(value) && !isValidCalendarDate(value)) {
        return `invalid ISO timestamp for '${prop.name}': ${JSON.stringify(value)}`;
      }
      break;
    case "object":
      if (typeof value === "string") {
        try {
          const parsed = JSON.parse(value);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            return `expected JSON object for '${prop.name}'`;
          }
        } catch {
          return `invalid JSON object string for '${prop.name}'`;
        }
      } else if (typeof value !== "object" || Array.isArray(value)) {
        return `expected object for '${prop.name}', got ${typeof value}`;
      }
      break;
    case "array":
      if (typeof value === "string") {
        try {
          const parsed = JSON.parse(value);
          if (!Array.isArray(parsed))
            return `expected JSON array for '${prop.name}'`;
        } catch {
          return `invalid JSON array string for '${prop.name}'`;
        }
      } else if (!Array.isArray(value)) {
        return `expected array for '${prop.name}', got ${typeof value}`;
      }
      break;
  }
  const opts = prop.logicalTypeOptions;
  if (opts) {
    if (typeof value === "number") {
      if (typeof opts.minimum === "number" && value < opts.minimum) {
        return `value ${value} < minimum ${opts.minimum} for '${prop.name}'`;
      }
      if (typeof opts.maximum === "number" && value > opts.maximum) {
        return `value ${value} > maximum ${opts.maximum} for '${prop.name}'`;
      }
    }
    if (typeof value === "string") {
      if (typeof opts.minLength === "number" && value.length < opts.minLength) {
        return `length ${value.length} < minLength ${opts.minLength} for '${prop.name}'`;
      }
      if (typeof opts.maxLength === "number" && value.length > opts.maxLength) {
        return `length ${value.length} > maxLength ${opts.maxLength} for '${prop.name}'`;
      }
      if (typeof opts.pattern === "string" && !new RegExp(opts.pattern).test(value)) {
        return `value ${JSON.stringify(value)} does not match /${opts.pattern}/ for '${prop.name}'`;
      }
    }
    if (Array.isArray(opts.enum) && !opts.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
      return `value ${JSON.stringify(value)} not in enum [${opts.enum.map((e) => JSON.stringify(e)).join(", ")}] for '${prop.name}'`;
    }
  }
  return null;
}
function evaluateNumericAssertion(observed, rule) {
  if (typeof rule.mustBe === "number") {
    return { ok: observed === rule.mustBe, expected: `== ${rule.mustBe}` };
  }
  if (typeof rule.mustBeNot === "number") {
    return { ok: observed !== rule.mustBeNot, expected: `!= ${rule.mustBeNot}` };
  }
  if (typeof rule.mustBeGreaterThan === "number") {
    return { ok: observed > rule.mustBeGreaterThan, expected: `> ${rule.mustBeGreaterThan}` };
  }
  if (typeof rule.mustBeGreaterThanOrEqualTo === "number") {
    return { ok: observed >= rule.mustBeGreaterThanOrEqualTo, expected: `>= ${rule.mustBeGreaterThanOrEqualTo}` };
  }
  if (typeof rule.mustBeLessThan === "number") {
    return { ok: observed < rule.mustBeLessThan, expected: `< ${rule.mustBeLessThan}` };
  }
  if (typeof rule.mustBeLessThanOrEqualTo === "number") {
    return { ok: observed <= rule.mustBeLessThanOrEqualTo, expected: `<= ${rule.mustBeLessThanOrEqualTo}` };
  }
  if (Array.isArray(rule.mustBeBetween) && rule.mustBeBetween.length === 2) {
    const [lo, hi] = rule.mustBeBetween;
    return { ok: observed >= lo && observed <= hi, expected: `between [${lo}, ${hi}]` };
  }
  return { ok: observed === 0, expected: "== 0 (default)" };
}
function parseOdcsContract(filePath) {
  const full = path3.resolve(filePath);
  const raw = fs.readFileSync(full, "utf8");
  const doc = Bun.YAML.parse(raw);
  if (!doc || doc.kind !== "DataContract") {
    throw new Error(`File is not a valid ODCS DataContract: ${filePath}`);
  }
  const servers = Array.isArray(doc.servers) ? doc.servers.map((s) => ({
    server: String(s.server ?? ""),
    type: String(s.type ?? "").toLowerCase(),
    location: typeof s.location === "string" ? s.location : undefined,
    path: typeof s.path === "string" ? s.path : undefined
  })) : [];
  const tables = Array.isArray(doc.schema) ? doc.schema.map((t) => ({
    name: String(t.name ?? t.physicalName ?? ""),
    physicalName: String(t.physicalName ?? t.name ?? ""),
    properties: Array.isArray(t.properties) ? t.properties.map((p) => ({
      name: String(p.name ?? ""),
      logicalType: String(p.logicalType ?? "string"),
      physicalType: typeof p.physicalType === "string" ? p.physicalType : undefined,
      primaryKey: Boolean(p.primaryKey),
      primaryKeyPosition: typeof p.primaryKeyPosition === "number" ? p.primaryKeyPosition : undefined,
      required: Boolean(p.required),
      unique: Boolean(p.unique),
      classification: typeof p.classification === "string" ? p.classification : undefined,
      logicalTypeOptions: p.logicalTypeOptions && typeof p.logicalTypeOptions === "object" ? p.logicalTypeOptions : undefined
    })) : []
  })) : [];
  const quality = Array.isArray(doc.quality) ? doc.quality.map((q) => ({
    type: String(q.type ?? "custom"),
    dimension: typeof q.dimension === "string" ? q.dimension : undefined,
    metric: typeof q.metric === "string" ? q.metric : undefined,
    description: typeof q.description === "string" ? q.description : undefined,
    query: typeof q.query === "string" ? q.query : undefined,
    severity: q.severity ?? "error",
    mustBe: typeof q.mustBe === "number" ? q.mustBe : undefined,
    mustBeNot: typeof q.mustBeNot === "number" ? q.mustBeNot : undefined,
    mustBeGreaterThan: typeof q.mustBeGreaterThan === "number" ? q.mustBeGreaterThan : undefined,
    mustBeGreaterThanOrEqualTo: typeof q.mustBeGreaterThanOrEqualTo === "number" ? q.mustBeGreaterThanOrEqualTo : undefined,
    mustBeLessThan: typeof q.mustBeLessThan === "number" ? q.mustBeLessThan : undefined,
    mustBeLessThanOrEqualTo: typeof q.mustBeLessThanOrEqualTo === "number" ? q.mustBeLessThanOrEqualTo : undefined,
    mustBeBetween: Array.isArray(q.mustBeBetween) ? q.mustBeBetween : undefined,
    arguments: q.arguments && typeof q.arguments === "object" ? q.arguments : undefined
  })) : [];
  return {
    filePath: full,
    id: String(doc.id ?? path3.basename(full, ".yaml")),
    name: String(doc.name ?? ""),
    version: String(doc.version ?? "0.0.0"),
    status: String(doc.status ?? "draft"),
    servers,
    tables,
    quality
  };
}
function validateRecordsAgainstOdcsTable(records, tableSpec, opts) {
  const maxErrors = opts?.maxErrors ?? 25;
  const schemaErrors = [];
  const typeViolations = [];
  const uniquenessErrors = [];
  const piiLeaks = [];
  const warnings = [];
  const declaredNames = new Set(tableSpec.properties.map((p) => p.name));
  const pkCols = tableSpec.properties.filter((p) => p.primaryKey).sort((a, b) => (a.primaryKeyPosition ?? 99) - (b.primaryKeyPosition ?? 99));
  const uniqueCols = tableSpec.properties.filter((p) => p.unique && !p.primaryKey);
  const seenPk = new Set;
  const seenUnique = new Map(uniqueCols.map((u) => [u.name, new Set]));
  const numStats = new Map;
  for (const p of tableSpec.properties) {
    if (p.logicalType === "integer" || p.logicalType === "number") {
      numStats.set(p.name, { count: 0, nullCount: 0, sum: 0, min: null, max: null });
    }
  }
  const hasher = crypto2.createHash("sha256");
  for (let i = 0;i < records.length; i++) {
    const row = records[i];
    for (const k of Object.keys(row)) {
      if (!declaredNames.has(k) && RAW_PII_COL_RE.test(k) && !k.toLowerCase().endsWith("_hash")) {
        if (schemaErrors.length < maxErrors) {
          schemaErrors.push(`Row ${i}: undeclared raw PII column '${k}' present in record`);
        }
      }
    }
    const canonicalCells = [];
    for (const prop of tableSpec.properties) {
      const val = row[prop.name];
      canonicalCells.push(val ?? null);
      const err = validateCellValue(val, prop);
      if (err && typeViolations.length < maxErrors) {
        typeViolations.push(`Row ${i}: ${err}`);
      }
      if (prop.logicalType === "integer" || prop.logicalType === "number") {
        const st = numStats.get(prop.name);
        if (val === null || val === undefined) {
          st.nullCount++;
        } else if (typeof val === "number" && Number.isFinite(val)) {
          st.count++;
          st.sum += val;
          st.min = st.min === null ? val : Math.min(st.min, val);
          st.max = st.max === null ? val : Math.max(st.max, val);
        }
      }
      if (typeof val === "string" && prop.classification !== "restricted" && !prop.name.toLowerCase().endsWith("_hash")) {
        if (EMAIL_VALUE_RE.test(val) && piiLeaks.length < maxErrors) {
          piiLeaks.push(`Row ${i} column '${prop.name}': raw email pattern detected in non-restricted output`);
        } else if (PHONE_VALUE_RE.test(val) && piiLeaks.length < maxErrors) {
          piiLeaks.push(`Row ${i} column '${prop.name}': raw phone pattern detected in non-restricted output`);
        }
      }
    }
    if (pkCols.length > 0) {
      const pkKey = JSON.stringify(pkCols.map((c) => row[c.name] ?? null));
      if (seenPk.has(pkKey) && uniquenessErrors.length < maxErrors) {
        uniquenessErrors.push(`Duplicate primary key (${pkCols.map((c) => c.name).join(",")}) at row ${i}`);
      }
      seenPk.add(pkKey);
    }
    for (const u of uniqueCols) {
      const v = row[u.name];
      if (v === null || v === undefined)
        continue;
      const set = seenUnique.get(u.name);
      const key = JSON.stringify(v);
      if (set.has(key) && uniquenessErrors.length < maxErrors) {
        uniquenessErrors.push(`Duplicate unique value in column '${u.name}' at row ${i}`);
      }
      set.add(key);
    }
    hasher.update(JSON.stringify(canonicalCells));
    hasher.update(`
`);
  }
  const numericProfiles = [...numStats.entries()].map(([column, st]) => ({
    column,
    count: st.count,
    nullCount: st.nullCount,
    sum: Math.round(st.sum * 1e6) / 1e6,
    min: st.min,
    max: st.max
  }));
  return {
    table: tableSpec.physicalName,
    ok: schemaErrors.length === 0 && typeViolations.length === 0 && uniquenessErrors.length === 0 && piiLeaks.length === 0,
    rowCount: records.length,
    contentSha256: hasher.digest("hex").slice(0, 16),
    schemaErrors,
    typeViolations,
    uniquenessErrors,
    piiLeaks,
    warnings,
    numericProfiles
  };
}
function reconcileOdcsContractAgainstSqlite(projectRoot, contractPath, opts) {
  const resolvedRoot = path3.resolve(projectRoot);
  const contract = parseOdcsContract(contractPath);
  const sqliteServer = contract.servers.find((s) => s.type === "sqlite");
  const serverRel = sqliteServer?.location ?? sqliteServer?.path;
  const dbPath = opts?.dbPath ? path3.resolve(resolvedRoot, opts.dbPath) : serverRel ? path3.resolve(resolvedRoot, serverRel) : "";
  const errors = [];
  const warnings = [];
  const tableResults = [];
  const qualityChecks = [];
  if (!dbPath || !fs.existsSync(dbPath)) {
    errors.push(`SQLite database for contract '${contract.id}' not found at '${dbPath || "(undeclared in servers[])"}'`);
    return {
      ok: false,
      contractId: contract.id,
      contractPath: path3.relative(resolvedRoot, contract.filePath).replaceAll(path3.sep, "/"),
      databasePath: dbPath ? path3.relative(resolvedRoot, dbPath).replaceAll(path3.sep, "/") : "(missing)",
      executedAt: new Date().toISOString(),
      tables: [],
      qualityChecks: [],
      errors,
      warnings
    };
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    const existingTables = new Set(db.query("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all().map((r) => r.name));
    for (const tableSpec of contract.tables) {
      const tName = tableSpec.physicalName;
      if (!existingTables.has(tName)) {
        const msg = `Contract table '${tName}' missing from SQLite database`;
        errors.push(msg);
        tableResults.push({
          table: tName,
          ok: false,
          rowCount: 0,
          contentSha256: "",
          schemaErrors: [msg],
          typeViolations: [],
          uniquenessErrors: [],
          piiLeaks: [],
          warnings: [],
          numericProfiles: []
        });
        continue;
      }
      const pragmaRows = db.query(`PRAGMA table_info(${quoteIdent(tName)})`).all();
      const liveCols = new Map(pragmaRows.map((c) => [c.name, c]));
      const schemaErrors = [];
      const tableWarnings = [];
      for (const prop of tableSpec.properties) {
        const live = liveCols.get(prop.name);
        if (!live) {
          schemaErrors.push(`Missing declared column '${tName}.${prop.name}' (expected ${prop.logicalType})`);
          continue;
        }
        if (!isCompatibleSqliteType(prop.logicalType, live.type)) {
          schemaErrors.push(`Type mismatch on '${tName}.${prop.name}': ODCS logicalType='${prop.logicalType}' incompatible with SQLite type '${live.type}'`);
        }
        if (prop.primaryKey && live.pk === 0) {
          schemaErrors.push(`Primary key not enforced on '${tName}.${prop.name}' (PRAGMA pk=0)`);
        }
        if (prop.required && !prop.primaryKey && live.notnull === 0) {
          tableWarnings.push(`Column '${tName}.${prop.name}' is required in ODCS but lacks SQLite NOT NULL constraint (still checked row-by-row)`);
        }
      }
      const declaredCols = new Set(tableSpec.properties.map((p) => p.name));
      for (const liveName of liveCols.keys()) {
        if (!declaredCols.has(liveName)) {
          if (RAW_PII_COL_RE.test(liveName) && !liveName.toLowerCase().endsWith("_hash")) {
            schemaErrors.push(`Undocumented raw PII column '${tName}.${liveName}' violates ODCS contract`);
          } else {
            tableWarnings.push(`Undocumented extra column '${tName}.${liveName}' not declared in ODCS contract`);
          }
        }
      }
      const pkOrderCols = tableSpec.properties.filter((p) => p.primaryKey && liveCols.has(p.name)).sort((a, b) => (a.primaryKeyPosition ?? 99) - (b.primaryKeyPosition ?? 99)).map((p) => quoteIdent(p.name));
      const orderClause = pkOrderCols.length > 0 ? ` ORDER BY ${pkOrderCols.join(", ")}` : "";
      const liveRows = db.query(`SELECT * FROM ${quoteIdent(tName)}${orderClause}`).all();
      const rowRes = validateRecordsAgainstOdcsTable(liveRows, tableSpec, {
        maxErrors: opts?.maxErrorsPerTable ?? 25
      });
      rowRes.schemaErrors.unshift(...schemaErrors);
      rowRes.warnings.push(...tableWarnings);
      rowRes.ok = rowRes.schemaErrors.length === 0 && rowRes.typeViolations.length === 0 && rowRes.uniquenessErrors.length === 0 && rowRes.piiLeaks.length === 0;
      tableResults.push(rowRes);
      if (!rowRes.ok) {
        errors.push(...rowRes.schemaErrors, ...rowRes.typeViolations, ...rowRes.uniquenessErrors, ...rowRes.piiLeaks);
      }
      warnings.push(...rowRes.warnings);
    }
    for (const rule of contract.quality) {
      const severity = rule.severity ?? "error";
      if (rule.type === "library" && rule.metric) {
        const propName = typeof rule.arguments?.property === "string" ? rule.arguments.property : undefined;
        const ownerTable = propName ? contract.tables.find((t) => t.properties.some((p) => p.name === propName)) : contract.tables[0];
        if (!ownerTable || !existingTables.has(ownerTable.physicalName)) {
          const check = {
            ruleType: `library:${rule.metric}`,
            label: `${rule.metric}(${propName ?? ownerTable?.physicalName ?? "?"})`,
            severity,
            ok: false,
            observed: null,
            expected: "target table present",
            detail: "Could not resolve live target table for ODCS library quality rule."
          };
          qualityChecks.push(check);
          if (severity === "error")
            errors.push(`${check.label}: ${check.detail}`);
          continue;
        }
        const tIdent = quoteIdent(ownerTable.physicalName);
        if (rule.metric === "nullValues" && propName) {
          const cIdent = quoteIdent(propName);
          const obs = Number(db.query(`SELECT COUNT(*) AS c FROM ${tIdent} WHERE ${cIdent} IS NULL`).get().c);
          const evalRes = evaluateNumericAssertion(obs, rule);
          qualityChecks.push({
            ruleType: "library:nullValues",
            label: `nullValues(${ownerTable.physicalName}.${propName})`,
            severity,
            ok: evalRes.ok,
            observed: obs,
            expected: evalRes.expected
          });
          if (!evalRes.ok && severity === "error") {
            errors.push(`ODCS quality nullValues(${ownerTable.physicalName}.${propName}) failed: observed=${obs}, expected ${evalRes.expected}`);
          }
        } else if (rule.metric === "duplicateValues" && propName) {
          const cIdent = quoteIdent(propName);
          const obs = Number(db.query(`SELECT COUNT(*) - COUNT(DISTINCT ${cIdent}) AS c FROM ${tIdent}`).get().c);
          const evalRes = evaluateNumericAssertion(obs, rule);
          qualityChecks.push({
            ruleType: "library:duplicateValues",
            label: `duplicateValues(${ownerTable.physicalName}.${propName})`,
            severity,
            ok: evalRes.ok,
            observed: obs,
            expected: evalRes.expected
          });
          if (!evalRes.ok && severity === "error") {
            errors.push(`ODCS quality duplicateValues(${ownerTable.physicalName}.${propName}) failed: observed=${obs}, expected ${evalRes.expected}`);
          }
        } else if (rule.metric === "rowCountMatch" && typeof rule.arguments?.source === "string") {
          const srcName = rule.arguments.source;
          if (!existingTables.has(srcName)) {
            warnings.push(`ODCS quality rowCountMatch skipped: source table '${srcName}' not present in same SQLite DB`);
            continue;
          }
          const tgtCount = Number(db.query(`SELECT COUNT(*) AS c FROM ${tIdent}`).get().c);
          const srcCount = Number(db.query(`SELECT COUNT(*) AS c FROM ${quoteIdent(srcName)}`).get().c);
          const delta = Math.abs(tgtCount - srcCount);
          const evalRes = evaluateNumericAssertion(delta, rule);
          qualityChecks.push({
            ruleType: "library:rowCountMatch",
            label: `rowCountMatch(${ownerTable.physicalName} vs ${srcName})`,
            severity,
            ok: evalRes.ok,
            observed: delta,
            expected: evalRes.expected,
            detail: `target=${tgtCount}, source=${srcCount}`
          });
          if (!evalRes.ok && severity === "error") {
            errors.push(`ODCS quality rowCountMatch(${ownerTable.physicalName} vs ${srcName}) failed: delta=${delta} (target=${tgtCount}, source=${srcCount}), expected ${evalRes.expected}`);
          }
        } else if (rule.metric === "rowCount") {
          const obs = Number(db.query(`SELECT COUNT(*) AS c FROM ${tIdent}`).get().c);
          const evalRes = evaluateNumericAssertion(obs, rule);
          qualityChecks.push({
            ruleType: "library:rowCount",
            label: `rowCount(${ownerTable.physicalName})`,
            severity,
            ok: evalRes.ok,
            observed: obs,
            expected: evalRes.expected
          });
          if (!evalRes.ok && severity === "error") {
            errors.push(`ODCS quality rowCount(${ownerTable.physicalName}) failed: observed=${obs}, expected ${evalRes.expected}`);
          }
        }
      } else if (rule.type === "sql" && rule.query) {
        const trimmed = rule.query.trim();
        if (!/^(SELECT|WITH)\b/i.test(trimmed) || WRITE_SQL_RE.test(trimmed)) {
          const msg = `Blocked non-readonly ODCS SQL quality query: ${trimmed.slice(0, 100)}`;
          errors.push(msg);
          qualityChecks.push({
            ruleType: "sql",
            label: rule.description ?? "sql-assertion",
            severity: "error",
            ok: false,
            observed: null,
            expected: "read-only SELECT",
            detail: msg
          });
          continue;
        }
        try {
          const row = db.query(trimmed).get();
          const firstVal = row ? Object.values(row)[0] : null;
          const obs = Number(firstVal);
          const evalRes = evaluateNumericAssertion(obs, rule);
          const label = rule.description ?? trimmed.slice(0, 80);
          qualityChecks.push({
            ruleType: "sql",
            label,
            severity,
            ok: evalRes.ok,
            observed: obs,
            expected: evalRes.expected
          });
          if (!evalRes.ok && severity === "error") {
            errors.push(`ODCS SQL quality '${label}' failed: observed=${obs}, expected ${evalRes.expected}`);
          }
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          qualityChecks.push({
            ruleType: "sql",
            label: rule.description ?? trimmed.slice(0, 80),
            severity,
            ok: false,
            observed: null,
            expected: "valid SQL execution",
            detail
          });
          if (severity === "error")
            errors.push(`ODCS SQL quality error: ${detail}`);
        }
      }
    }
  } finally {
    db.close();
  }
  const report = {
    ok: errors.length === 0,
    contractId: contract.id,
    contractPath: path3.relative(resolvedRoot, contract.filePath).replaceAll(path3.sep, "/"),
    databasePath: path3.relative(resolvedRoot, dbPath).replaceAll(path3.sep, "/"),
    executedAt: new Date().toISOString(),
    tables: tableResults,
    qualityChecks,
    errors,
    warnings
  };
  if (opts?.writeAudit !== false) {
    const safeId = contract.id.replace(/[^A-Za-z0-9_-]+/g, "-");
    const relAudit = `.sdd/audit/typed-reconcile-${safeId}.json`;
    const fullAudit = path3.join(resolvedRoot, relAudit);
    fs.mkdirSync(path3.dirname(fullAudit), { recursive: true });
    fs.writeFileSync(fullAudit, JSON.stringify(report, null, 2) + `
`, "utf8");
    report.auditReportPath = relAudit;
  }
  return report;
}

// src/black-box-qa.ts
var LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
var SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
var FORBIDDEN_SQL_KEYWORDS_RE = /\b(insert|update|delete|drop|alter|create|replace|truncate|attach|detach|vacuum|copy|load|exec|execute|call|grant|revoke|merge|reindex|into\s+outfile)\b/i;
var ALLOWED_SQL_START_RE = /^(select|with|pragma|explain)\b/i;
var RAW_EMAIL_BODY_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
function isLoopbackHostname(hostname) {
  const lower = hostname.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(lower);
}
function validateQaTargetUrl(rawUrl, policy) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: `Invalid target URL '${redactQaText(rawUrl, 120)}'` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: `Unsupported URL scheme '${parsed.protocol}' (only http/https permitted)` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Inline credentials in target URL are forbidden; use environment variables instead." };
  }
  const host = parsed.hostname.toLowerCase();
  if (isLoopbackHostname(host)) {
    return { ok: true, url: parsed };
  }
  const allowedNormalized = policy.allowHosts.map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (!policy.allowNonLocal || !allowedNormalized.includes(host)) {
    return {
      ok: false,
      error: `Non-loopback host '${host}' rejected (requires BOTH config allow_hosts entry AND --allow-non-local flag).`
    };
  }
  return { ok: true, url: parsed };
}
function validateQaHttpMethod(method, policy) {
  const upper = method.trim().toUpperCase() || "GET";
  if (SAFE_HTTP_METHODS.has(upper)) {
    return { ok: true, method: upper };
  }
  if (policy.environment === "production") {
    return { ok: false, error: `Mutating HTTP method '${upper}' is unconditionally forbidden when environment=production.` };
  }
  if (!policy.allowMutations || policy.environment !== "local" && policy.environment !== "disposable") {
    return {
      ok: false,
      error: `Mutating HTTP method '${upper}' rejected (requires allow_mutations: true AND environment: local|disposable).`
    };
  }
  return { ok: true, method: upper };
}
function validateReadOnlySql(sql) {
  const stripped = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").trim();
  if (!stripped) {
    return { ok: false, error: "Empty SQL query" };
  }
  const withoutTrailingSemi = stripped.replace(/;\s*$/, "");
  if (withoutTrailingSemi.includes(";")) {
    return { ok: false, error: "Multiple SQL statements are forbidden in read-only QA queries." };
  }
  if (!ALLOWED_SQL_START_RE.test(withoutTrailingSemi)) {
    return { ok: false, error: "Only SELECT, WITH, PRAGMA, or EXPLAIN read-only queries are permitted." };
  }
  if (FORBIDDEN_SQL_KEYWORDS_RE.test(withoutTrailingSemi)) {
    return { ok: false, error: "SQL query contains a forbidden mutating or system keyword." };
  }
  return { ok: true, normalized: withoutTrailingSemi };
}
function resolveEnvOnlyDsn(dsnEnv) {
  const trimmed = dsnEnv.trim();
  if (trimmed.includes("://") || trimmed.includes("@")) {
    return {
      ok: false,
      error: "Inline database DSN/credentials are forbidden in qa config; pass an environment variable name in dsn_env (e.g. QA_DB_URL)."
    };
  }
  const envName = trimmed.replace(/^\$/, "");
  if (!/^[A-Z_][A-Z0-9_]*$/.test(envName)) {
    return { ok: false, error: `Invalid dsn_env variable name '${redactQaText(dsnEnv, 40)}'.` };
  }
  const value = process.env[envName];
  if (!value || !value.trim()) {
    return { ok: false, error: `Environment variable '${envName}' is not set for database connection.` };
  }
  return { ok: true, dsn: value.trim(), envName };
}
function defaultBinaryProbe(targetRoot) {
  return (name) => {
    const localBin = path4.join(targetRoot, "node_modules", ".bin", name);
    if (fs2.existsSync(localBin))
      return localBin;
    return Bun.which(name);
  };
}
function listFilesShallow(dir, predicate, maxDepth = 3) {
  const results = [];
  const skipDirs = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", ".next", "dist", "build"]);
  const walk = (cur, relPrefix, depth) => {
    if (depth > maxDepth || results.length >= 20)
      return;
    let entries;
    try {
      entries = fs2.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= 20)
        break;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name))
          continue;
        walk(path4.join(cur, entry.name), rel, depth + 1);
      } else if (entry.isFile() && predicate(rel)) {
        results.push(rel);
      }
    }
  };
  walk(dir, "", 0);
  return results.sort();
}
function detectQaEnvironment(targetRoot, binaryProbe) {
  const absRoot = path4.resolve(targetRoot);
  const probe = binaryProbe ?? defaultBinaryProbe(absRoot);
  const isSddProject = fs2.existsSync(path4.join(absRoot, ".sdd/config.yaml"));
  const configCandidates = ["qa-target.yaml", "qa-target.yml", "qa-target.json", ".sdd/qa-target.yaml"];
  const config = configCandidates.find((c) => fs2.existsSync(path4.join(absRoot, c)));
  const requirements = listFilesShallow(absRoot, (rel) => {
    const lower = rel.toLowerCase();
    return lower === "prd.md" || lower === "requirements.md" || lower.startsWith("inputs/requirements") || /^\.sdd\/specs\/[^/]+\/spec\.md$/.test(rel);
  });
  const openapi = listFilesShallow(absRoot, (rel) => /(^|\/)(openapi|swagger)\.(json|ya?ml)$/i.test(rel));
  const odcs = listFilesShallow(absRoot, (rel) => /\.odcs\.ya?ml$/i.test(rel));
  const sqliteDbs = listFilesShallow(absRoot, (rel) => /\.(sqlite|sqlite3|db)$/i.test(rel));
  const duckdbDbs = listFilesShallow(absRoot, (rel) => /\.duckdb$/i.test(rel));
  const playwrightConfigs = listFilesShallow(absRoot, (rel) => /^playwright\.config\.[cm]?[jt]s$/i.test(path4.basename(rel)));
  const hurlDirs = listFilesShallow(absRoot, (rel) => /\.hurl$/i.test(rel)).map((f) => path4.dirname(f));
  const uniqueHurlDirs = [...new Set(hurlDirs)];
  const externalNames = ["playwright", "schemathesis", "hurl", "duckdb", "psql", "soda", "dbt"];
  const external = {};
  for (const name of externalNames) {
    const found = probe(name);
    external[name] = found ? { installed: true, path: found } : { installed: false };
  }
  const surfacesAvailable = [];
  if (playwrightConfigs.length > 0 || fs2.existsSync(path4.join(absRoot, "index.html")) || fs2.existsSync(path4.join(absRoot, "app/index.html"))) {
    surfacesAvailable.push("ui");
  }
  if (openapi.length > 0 || uniqueHurlDirs.length > 0) {
    surfacesAvailable.push("api");
  }
  if (odcs.length > 0 || sqliteDbs.length > 0 || duckdbDbs.length > 0) {
    surfacesAvailable.push("data");
  }
  return {
    targetRoot: absRoot,
    isSddProject,
    detectedFiles: {
      ...config ? { config } : {},
      requirements,
      openapi,
      odcs,
      sqliteDbs,
      duckdbDbs,
      playwrightConfigs,
      hurlDirs: uniqueHurlDirs
    },
    surfacesAvailable,
    tools: {
      builtin: ["bun_http", "bun_ui_http", "bun_sqlite", "bun_sql", "odcs_reconciler", "mcp_readonly"],
      external
    }
  };
}
function loadQaTargetConfig(targetRoot, configPath) {
  const absRoot = path4.resolve(targetRoot);
  const candidate = configPath ? path4.resolve(absRoot, configPath) : ["qa-target.yaml", "qa-target.yml", "qa-target.json", ".sdd/qa-target.yaml"].map((c) => path4.join(absRoot, c)).find((p) => fs2.existsSync(p));
  if (!candidate)
    return {};
  if (!fs2.existsSync(candidate)) {
    throw new Error(`QA config file not found: '${candidate}'`);
  }
  const text = fs2.readFileSync(candidate, "utf8");
  const parsed = candidate.endsWith(".json") ? JSON.parse(text) : Bun.YAML.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid QA config in '${candidate}' (expected object).`);
  }
  return parsed;
}
async function executeBoundedHttpRequest(rawUrl, method, state) {
  const methodCheck = validateQaHttpMethod(method, {
    allowMutations: state.allowMutations,
    environment: state.environment
  });
  if (!methodCheck.ok) {
    return { ok: false, failureClass: "safety_policy_violation", error: methodCheck.error };
  }
  let currentUrl = rawUrl;
  for (let hop = 0;hop <= state.maxRedirects; hop++) {
    if (Date.now() - state.startMs > state.maxDurationMs) {
      return { ok: false, failureClass: "budget_exceeded", error: `QA time budget (${state.maxDurationMs}ms) exceeded.` };
    }
    if (state.requestsUsed >= state.maxRequests) {
      return { ok: false, failureClass: "budget_exceeded", error: `QA request budget (${state.maxRequests}) exceeded.` };
    }
    const urlCheck = validateQaTargetUrl(currentUrl, {
      allowHosts: state.allowHosts,
      allowNonLocal: state.allowNonLocal
    });
    if (!urlCheck.ok) {
      return { ok: false, failureClass: "safety_policy_violation", error: urlCheck.error };
    }
    state.requestsUsed++;
    const remainingMs = Math.max(500, Math.min(1e4, state.maxDurationMs - (Date.now() - state.startMs)));
    const controller = new AbortController;
    const timer = setTimeout(() => controller.abort(), remainingMs);
    let res;
    try {
      res = await fetch(urlCheck.url.toString(), {
        method: methodCheck.method,
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": "sdd-forge-blackbox-qa/1.0",
          Accept: "application/json, text/html;q=0.9, */*;q=0.5"
        }
      });
    } catch (err) {
      clearTimeout(timer);
      return {
        ok: false,
        failureClass: "network_error",
        error: err instanceof Error ? err.message : String(err)
      };
    }
    clearTimeout(timer);
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) {
        return {
          ok: true,
          status: res.status,
          finalUrl: urlCheck.url.toString(),
          contentType: res.headers.get("content-type") ?? "",
          body: "",
          headers: Object.fromEntries(res.headers.entries())
        };
      }
      if (hop === state.maxRedirects) {
        return {
          ok: false,
          failureClass: "redirect_limit",
          error: `Exceeded max redirect hops (${state.maxRedirects})`
        };
      }
      currentUrl = new URL(loc, urlCheck.url).toString();
      continue;
    }
    let body = "";
    try {
      const buf = new Uint8Array(await res.arrayBuffer());
      const capped = buf.byteLength > state.maxArtifactBytes ? buf.slice(0, state.maxArtifactBytes) : buf;
      body = new TextDecoder().decode(capped);
    } catch {
      body = "";
    }
    return {
      ok: true,
      status: res.status,
      finalUrl: urlCheck.url.toString(),
      contentType: res.headers.get("content-type") ?? "",
      body,
      headers: Object.fromEntries(res.headers.entries())
    };
  }
  return { ok: false, failureClass: "redirect_limit", error: "Redirect chain did not resolve" };
}
function extractOpenApiGetRoutes(openapiPath) {
  if (!fs2.existsSync(openapiPath))
    return [];
  const raw = fs2.readFileSync(openapiPath, "utf8");
  const doc = openapiPath.endsWith(".json") ? JSON.parse(raw) : Bun.YAML.parse(raw);
  if (!doc || typeof doc !== "object" || !doc.paths || typeof doc.paths !== "object")
    return [];
  const routes = [];
  for (const [routePath, pathItem] of Object.entries(doc.paths)) {
    if (!pathItem || typeof pathItem !== "object")
      continue;
    if (routePath.includes("{") && routePath.includes("}"))
      continue;
    if (pathItem.get && typeof pathItem.get === "object") {
      const op = pathItem.get;
      const expectedCodes = Object.keys(op.responses ?? {}).map((c) => Number(c)).filter((n) => Number.isInteger(n) && n >= 200 && n < 500);
      routes.push({
        name: op.summary ? `OpenAPI GET ${routePath} (${op.summary})` : `OpenAPI GET ${routePath}`,
        method: "GET",
        path: routePath,
        expected_status: expectedCodes.length > 0 ? expectedCodes : [200]
      });
    }
  }
  return routes;
}
async function runWithReproConfirmation(minReproRuns, probe) {
  const first = await probe();
  if (first.passed || !first.failure)
    return null;
  let totalRuns = 1;
  let passedCount = 0;
  let latestFailure = first.failure;
  for (let i = 1;i < minReproRuns; i++) {
    const retry = await probe();
    totalRuns++;
    if (retry.passed) {
      passedCount++;
    } else if (retry.failure) {
      latestFailure = retry.failure;
    }
  }
  return {
    ...latestFailure,
    reproRuns: totalRuns,
    reproPassed: passedCount
  };
}
function checkResponseForSensitiveLeaks(body, url) {
  const secrets = scanContentForSecrets(url, body);
  if (secrets.length > 0) {
    return `Detected leaked secret pattern [${secrets[0].rule}] in HTTP response body`;
  }
  return null;
}
async function createReadOnlyDataAdapter(targetRoot, dataCfg, probe) {
  const engine = dataCfg.engine ?? "sqlite";
  if (engine === "sqlite") {
    if (!dataCfg.path) {
      return { ok: false, skipped: { surface: "data", adapter: "sqlite", reason: "No sqlite path configured." } };
    }
    const dbPath = path4.resolve(targetRoot, dataCfg.path);
    if (!fs2.existsSync(dbPath)) {
      return { ok: false, skipped: { surface: "data", adapter: "sqlite", reason: `SQLite DB not found at '${dataCfg.path}'.` } };
    }
    const db = new Database2(dbPath, { readonly: true });
    db.exec("PRAGMA query_only = ON;");
    return {
      ok: true,
      adapter: {
        engine: "sqlite",
        async query(sql) {
          const check = validateReadOnlySql(sql);
          if (!check.ok)
            throw new Error(check.error);
          return db.query(check.normalized).all();
        },
        close() {
          db.close();
        }
      }
    };
  }
  if (engine === "duckdb") {
    const bin = probe("duckdb");
    if (!bin) {
      return {
        ok: false,
        skipped: {
          surface: "data",
          adapter: "duckdb",
          reason: "External 'duckdb' CLI not found on PATH (install DuckDB CLI to enable DuckDB/Parquet/Iceberg QA)."
        }
      };
    }
    const dbPath = dataCfg.path ? path4.resolve(targetRoot, dataCfg.path) : ":memory:";
    return {
      ok: true,
      adapter: {
        engine: "duckdb",
        async query(sql) {
          const check = validateReadOnlySql(sql);
          if (!check.ok)
            throw new Error(check.error);
          const args = dbPath === ":memory:" ? ["-json", "-c", check.normalized] : ["-readonly", "-json", dbPath, "-c", check.normalized];
          const proc = Bun.spawnSync([bin, ...args], { stdout: "pipe", stderr: "pipe", timeout: 15000 });
          if (proc.exitCode !== 0) {
            throw new Error(new TextDecoder().decode(proc.stderr).trim() || `duckdb exited ${proc.exitCode}`);
          }
          const out = new TextDecoder().decode(proc.stdout).trim();
          return out ? JSON.parse(out) : [];
        },
        close() {}
      }
    };
  }
  if (engine === "postgres" || engine === "mysql") {
    if (!dataCfg.dsn_env) {
      return {
        ok: false,
        skipped: {
          surface: "data",
          adapter: engine,
          reason: `No env-only dsn_env configured for '${engine}' (set surfaces.data.dsn_env: QA_DB_URL).`
        }
      };
    }
    const dsnRes = resolveEnvOnlyDsn(dataCfg.dsn_env);
    if (!dsnRes.ok) {
      return { ok: false, skipped: { surface: "data", adapter: engine, reason: dsnRes.error } };
    }
    const bunGlobal = Bun;
    if (!bunGlobal.SQL) {
      return {
        ok: false,
        skipped: { surface: "data", adapter: engine, reason: "Native Bun.SQL runtime not available in this Bun version." }
      };
    }
    const client = new bunGlobal.SQL(dsnRes.dsn);
    return {
      ok: true,
      adapter: {
        engine,
        async query(sql) {
          const check = validateReadOnlySql(sql);
          if (!check.ok)
            throw new Error(check.error);
          const rows = await client.unsafe(check.normalized);
          return Array.isArray(rows) ? rows : [];
        },
        async close() {
          await client.close();
        }
      }
    };
  }
  if (engine === "mcp") {
    const serverName = dataCfg.mcp_server;
    const toolName = dataCfg.mcp_tool;
    if (!serverName || !toolName) {
      return {
        ok: false,
        skipped: {
          surface: "data",
          adapter: "mcp",
          reason: "MCP data engine requires surfaces.data.mcp_server and surfaces.data.mcp_tool."
        }
      };
    }
    const mcpConfigPath = dataCfg.mcp_config ? path4.resolve(targetRoot, dataCfg.mcp_config) : path4.join(targetRoot, ".mcp.json");
    let servers = {};
    if (fs2.existsSync(mcpConfigPath)) {
      try {
        const parsed = JSON.parse(fs2.readFileSync(mcpConfigPath, "utf8"));
        for (const [k, v] of Object.entries(parsed.mcpServers ?? {})) {
          if (v && typeof v.command === "string") {
            servers[k] = {
              command: v.command,
              args: Array.isArray(v.args) ? v.args : [],
              env: v.env,
              cwd: targetRoot
            };
          }
        }
      } catch {
        servers = {};
      }
    }
    const serverDef = servers[serverName];
    if (!serverDef) {
      return {
        ok: false,
        skipped: {
          surface: "data",
          adapter: "mcp",
          reason: `MCP server '${serverName}' not found in '${path4.relative(targetRoot, mcpConfigPath) || ".mcp.json"}'.`
        }
      };
    }
    return {
      ok: true,
      adapter: {
        engine: `mcp:${serverName}`,
        async query(sql) {
          const check = validateReadOnlySql(sql);
          if (!check.ok)
            throw new Error(check.error);
          const res = callMcpToolSync(serverDef, toolName, { sql: check.normalized, query: check.normalized });
          if (res.isError) {
            throw new Error(res.text || `MCP tool ${serverName}.${toolName} returned error`);
          }
          try {
            const parsed = JSON.parse(res.text);
            if (Array.isArray(parsed))
              return parsed;
            if (parsed && Array.isArray(parsed.rows))
              return parsed.rows;
            return [{ value: parsed }];
          } catch {
            return res.text ? [{ text: res.text }] : [];
          }
        },
        close() {}
      }
    };
  }
  return {
    ok: false,
    skipped: { surface: "data", adapter: String(engine), reason: `Unsupported data engine '${String(engine)}'.` }
  };
}
async function runBlackBoxQa(options) {
  const absRoot = path4.resolve(options.targetRoot);
  const probe = options.binaryProbe ?? defaultBinaryProbe(absRoot);
  const detected = detectQaEnvironment(absRoot, probe);
  const fileCfg = options.configOverride ?? loadQaTargetConfig(absRoot, options.configPath);
  const environment = fileCfg.environment ?? "local";
  const allowHosts = fileCfg.allow_hosts ?? [];
  const allowMutations = Boolean(fileCfg.allow_mutations);
  const minReproRuns = Math.max(1, Math.min(5, fileCfg.min_repro_runs ?? 2));
  const budgets = {
    maxRequests: Math.max(1, fileCfg.budgets?.max_requests ?? 50),
    maxDurationMs: Math.max(1000, fileCfg.budgets?.max_duration_ms ?? 60000),
    maxArtifactBytes: Math.max(1024, fileCfg.budgets?.max_artifact_bytes ?? 262144),
    maxRedirects: Math.max(0, fileCfg.budgets?.max_redirects ?? 3)
  };
  const httpState = {
    requestsUsed: 0,
    maxRequests: budgets.maxRequests,
    startMs: Date.now(),
    maxDurationMs: budgets.maxDurationMs,
    maxArtifactBytes: budgets.maxArtifactBytes,
    maxRedirects: budgets.maxRedirects,
    allowHosts,
    allowNonLocal: Boolean(options.allowNonLocal),
    allowMutations,
    environment
  };
  const rawFindings = [];
  const surfacesEvaluated = [];
  const skippedSurfaces = [];
  const requirements = fileCfg.requirements && fileCfg.requirements.length > 0 ? fileCfg.requirements : detected.detectedFiles.requirements;
  const toolsDetected = {
    bun_http: true,
    bun_ui_http: true,
    bun_sqlite: true,
    odcs_reconciler: true,
    mcp_readonly: true
  };
  for (const [name, info] of Object.entries(detected.tools.external)) {
    toolsDetected[name] = info.installed;
  }
  const apiCfg = fileCfg.surfaces?.api;
  if (apiCfg?.base_url) {
    surfacesEvaluated.push("api");
    const baseCheck = validateQaTargetUrl(apiCfg.base_url, {
      allowHosts,
      allowNonLocal: Boolean(options.allowNonLocal)
    });
    if (!baseCheck.ok) {
      rawFindings.push({
        severity: "high",
        surface: "api",
        adapter: "bun_http",
        failureClass: "safety_policy_violation",
        title: "API target URL rejected by blast-radius policy",
        target: apiCfg.base_url,
        expected: "Loopback URL or explicitly allowlisted non-local host with --allow-non-local",
        actual: baseCheck.error,
        reproRuns: minReproRuns,
        reproPassed: 0,
        repro: { kind: "http", summary: `Target URL blocked: ${baseCheck.error}`, url: apiCfg.base_url }
      });
    } else {
      const openapiFile = apiCfg.openapi ? path4.resolve(absRoot, apiCfg.openapi) : detected.detectedFiles.openapi[0] ? path4.resolve(absRoot, detected.detectedFiles.openapi[0]) : undefined;
      const openApiRoutes = openapiFile ? extractOpenApiGetRoutes(openapiFile) : [];
      const explicitRoutes = apiCfg.routes ?? [];
      const allRoutes = [
        ...explicitRoutes,
        ...openApiRoutes.filter((r) => !explicitRoutes.some((e) => e.path === r.path && (e.method ?? "GET") === (r.method ?? "GET")))
      ];
      for (const route of allRoutes) {
        const method = (route.method ?? "GET").toUpperCase();
        const fullUrl = new URL(route.path, baseCheck.url).toString();
        const expectedStatuses = Array.isArray(route.expected_status) ? route.expected_status : route.expected_status ? [route.expected_status] : null;
        const finding = await runWithReproConfirmation(minReproRuns, async () => {
          const res = await executeBoundedHttpRequest(fullUrl, method, httpState);
          if (!res.ok) {
            return {
              passed: false,
              failure: {
                severity: res.failureClass === "safety_policy_violation" ? "high" : "critical",
                surface: "api",
                adapter: "bun_http",
                failureClass: res.failureClass,
                title: route.name ? `${route.name}: ${res.failureClass}` : `API ${method} ${route.path} failed (${res.failureClass})`,
                target: fullUrl,
                expected: "Reachable HTTP response within safety & budget guardrails",
                actual: res.error,
                repro: { kind: "http", method, url: fullUrl, summary: `${method} ${sanitizeQaUrl(fullUrl)}` }
              }
            };
          }
          if (res.status >= 500) {
            return {
              passed: false,
              failure: {
                severity: "critical",
                surface: "api",
                adapter: "bun_http",
                failureClass: "http_5xx",
                title: `Server error HTTP ${res.status} on ${method} ${route.path}`,
                target: fullUrl,
                expected: expectedStatuses ? `HTTP ${expectedStatuses.join("|")}` : "HTTP < 500",
                actual: `HTTP ${res.status} (${redactQaText(res.body, 180)})`,
                repro: { kind: "http", method, url: fullUrl, summary: `curl -i -X ${method} '${sanitizeQaUrl(fullUrl)}'` },
                evidence: [`status=${res.status}`, `body=${redactQaText(res.body, 220)}`]
              }
            };
          }
          if (expectedStatuses && !expectedStatuses.includes(res.status)) {
            return {
              passed: false,
              failure: {
                severity: "high",
                surface: "api",
                adapter: "bun_http",
                failureClass: "status_mismatch",
                title: `Unexpected HTTP ${res.status} on ${method} ${route.path}`,
                target: fullUrl,
                expected: `HTTP ${expectedStatuses.join(" or ")}`,
                actual: `HTTP ${res.status}`,
                repro: { kind: "http", method, url: fullUrl, summary: `curl -i -X ${method} '${sanitizeQaUrl(fullUrl)}'` },
                evidence: [`body=${redactQaText(res.body, 200)}`]
              }
            };
          }
          const leak = checkResponseForSensitiveLeaks(res.body, fullUrl);
          if (leak) {
            return {
              passed: false,
              failure: {
                severity: "critical",
                surface: "api",
                adapter: "bun_http",
                failureClass: "secret_leak",
                title: `Secret material leaked in API response for ${method} ${route.path}`,
                target: fullUrl,
                expected: "Zero raw credentials or API tokens in HTTP response payload",
                actual: leak,
                repro: { kind: "http", method, url: fullUrl, summary: `curl -s -X ${method} '${sanitizeQaUrl(fullUrl)}'` },
                evidence: [`redacted_snippet=${redactQaText(res.body, 200)}`]
              }
            };
          }
          if (route.expect_json_keys && route.expect_json_keys.length > 0) {
            try {
              const parsed = JSON.parse(res.body);
              const missing = route.expect_json_keys.filter((k) => !(parsed && typeof parsed === "object" && (k in parsed)));
              if (missing.length > 0) {
                return {
                  passed: false,
                  failure: {
                    severity: "high",
                    surface: "api",
                    adapter: "bun_http",
                    failureClass: "schema_drift",
                    title: `Missing JSON keys [${missing.join(", ")}] on ${method} ${route.path}`,
                    target: fullUrl,
                    expected: `JSON object containing keys: ${route.expect_json_keys.join(", ")}`,
                    actual: `Missing keys: ${missing.join(", ")}`,
                    repro: { kind: "http", method, url: fullUrl, summary: `curl -s '${sanitizeQaUrl(fullUrl)}'` },
                    evidence: [`body=${redactQaText(res.body, 200)}`]
                  }
                };
              }
            } catch {
              return {
                passed: false,
                failure: {
                  severity: "high",
                  surface: "api",
                  adapter: "bun_http",
                  failureClass: "invalid_json",
                  title: `Invalid JSON body on ${method} ${route.path}`,
                  target: fullUrl,
                  expected: "Valid JSON response",
                  actual: `Non-JSON body (${redactQaText(res.body, 140)})`,
                  repro: { kind: "http", method, url: fullUrl, summary: `curl -s '${sanitizeQaUrl(fullUrl)}'` }
                }
              };
            }
          }
          if (route.forbid_body_patterns && route.forbid_body_patterns.length > 0) {
            for (const pat of route.forbid_body_patterns) {
              if (res.body.includes(pat)) {
                return {
                  passed: false,
                  failure: {
                    severity: "high",
                    surface: "api",
                    adapter: "bun_http",
                    failureClass: "forbidden_content",
                    title: `Forbidden response pattern matched on ${method} ${route.path}`,
                    target: fullUrl,
                    expected: `Response body must not contain '${redactQaText(pat, 60)}'`,
                    actual: `Matched forbidden substring in response`,
                    repro: { kind: "http", method, url: fullUrl, summary: `curl -s '${sanitizeQaUrl(fullUrl)}'` },
                    evidence: [`snippet=${redactQaText(res.body, 180)}`]
                  }
                };
              }
            }
          }
          return { passed: true };
        });
        if (finding)
          rawFindings.push(finding);
      }
      if (openapiFile && apiCfg.use_schemathesis !== false) {
        const schBin = probe("schemathesis");
        if (!schBin) {
          skippedSurfaces.push({
            surface: "api",
            adapter: "schemathesis",
            reason: "External 'schemathesis' not found on PATH (built-in Bun OpenAPI route probes still ran)."
          });
        } else if (isLoopbackHostname(baseCheck.url.hostname) || options.allowNonLocal) {
          const finding = await runWithReproConfirmation(minReproRuns, async () => {
            const proc = Bun.spawnSync([schBin, "run", openapiFile, "--url", baseCheck.url.toString(), "--max-examples", "10", "--method", "GET"], { cwd: absRoot, stdout: "pipe", stderr: "pipe", timeout: Math.min(30000, budgets.maxDurationMs) });
            if (proc.exitCode === 0)
              return { passed: true };
            const out = new TextDecoder().decode(proc.stdout) + `
` + new TextDecoder().decode(proc.stderr);
            return {
              passed: false,
              failure: {
                severity: "high",
                surface: "api",
                adapter: "schemathesis",
                failureClass: "openapi_property_failure",
                title: `Schemathesis OpenAPI check failed (exit ${proc.exitCode})`,
                target: baseCheck.url.toString(),
                expected: "All OpenAPI GET property checks pass without 5xx or schema violations",
                actual: redactQaText(out, 280),
                repro: {
                  kind: "schemathesis",
                  url: baseCheck.url.toString(),
                  summary: `schemathesis run '${path4.relative(absRoot, openapiFile)}' --url '${sanitizeQaUrl(baseCheck.url.toString())}' --method GET`
                },
                evidence: [redactQaText(out, 260)]
              }
            };
          });
          if (finding)
            rawFindings.push(finding);
        }
      }
      if (apiCfg.hurl_dir) {
        const hurlBin = probe("hurl");
        const hurlAbs = path4.resolve(absRoot, apiCfg.hurl_dir);
        if (!hurlBin) {
          skippedSurfaces.push({
            surface: "api",
            adapter: "hurl",
            reason: "External 'hurl' not found on PATH; skipped Hurl scenario directory."
          });
        } else if (fs2.existsSync(hurlAbs)) {
          const finding = await runWithReproConfirmation(minReproRuns, async () => {
            const proc = Bun.spawnSync([hurlBin, "--test", hurlAbs], {
              cwd: absRoot,
              stdout: "pipe",
              stderr: "pipe",
              timeout: Math.min(30000, budgets.maxDurationMs)
            });
            if (proc.exitCode === 0)
              return { passed: true };
            const out = new TextDecoder().decode(proc.stdout) + `
` + new TextDecoder().decode(proc.stderr);
            return {
              passed: false,
              failure: {
                severity: "high",
                surface: "api",
                adapter: "hurl",
                failureClass: "hurl_scenario_failure",
                title: `Hurl API scenarios failed (exit ${proc.exitCode})`,
                target: apiCfg.hurl_dir,
                expected: "All Hurl scenario assertions pass",
                actual: redactQaText(out, 260),
                repro: { kind: "hurl", summary: `hurl --test '${apiCfg.hurl_dir}'` },
                evidence: [redactQaText(out, 260)]
              }
            };
          });
          if (finding)
            rawFindings.push(finding);
        }
      }
    }
  }
  const uiCfg = fileCfg.surfaces?.ui;
  if (uiCfg?.url) {
    surfacesEvaluated.push("ui");
    const uiBaseCheck = validateQaTargetUrl(uiCfg.url, {
      allowHosts,
      allowNonLocal: Boolean(options.allowNonLocal)
    });
    if (!uiBaseCheck.ok) {
      rawFindings.push({
        severity: "high",
        surface: "ui",
        adapter: "bun_ui_http",
        failureClass: "safety_policy_violation",
        title: "UI target URL rejected by blast-radius policy",
        target: uiCfg.url,
        expected: "Loopback URL or explicitly allowlisted non-local host with --allow-non-local",
        actual: uiBaseCheck.error,
        reproRuns: minReproRuns,
        reproPassed: 0,
        repro: { kind: "ui_http", summary: `Target URL blocked: ${uiBaseCheck.error}`, url: uiCfg.url }
      });
    } else {
      const uiTargets = uiCfg.routes && uiCfg.routes.length > 0 ? uiCfg.routes.map((r) => ({ label: r, url: new URL(r, uiBaseCheck.url).toString() })) : [{ label: uiBaseCheck.url.pathname || "/", url: uiBaseCheck.url.toString() }];
      for (const { label: r, url: pageUrl } of uiTargets) {
        const finding = await runWithReproConfirmation(minReproRuns, async () => {
          const res = await executeBoundedHttpRequest(pageUrl, "GET", httpState);
          if (!res.ok) {
            return {
              passed: false,
              failure: {
                severity: "critical",
                surface: "ui",
                adapter: "bun_ui_http",
                failureClass: res.failureClass,
                title: `UI route '${r}' unreachable (${res.failureClass})`,
                target: pageUrl,
                expected: "HTTP 200 HTML page",
                actual: res.error,
                repro: { kind: "ui_http", method: "GET", url: pageUrl, summary: `GET ${sanitizeQaUrl(pageUrl)}` }
              }
            };
          }
          if (res.status >= 400) {
            return {
              passed: false,
              failure: {
                severity: res.status >= 500 ? "critical" : "high",
                surface: "ui",
                adapter: "bun_ui_http",
                failureClass: "ui_http_error",
                title: `UI route '${r}' returned HTTP ${res.status}`,
                target: pageUrl,
                expected: "HTTP 200",
                actual: `HTTP ${res.status}`,
                repro: { kind: "ui_http", method: "GET", url: pageUrl, summary: `GET ${sanitizeQaUrl(pageUrl)}` },
                evidence: [`body=${redactQaText(res.body, 180)}`]
              }
            };
          }
          const leak = checkResponseForSensitiveLeaks(res.body, pageUrl);
          if (leak) {
            return {
              passed: false,
              failure: {
                severity: "critical",
                surface: "ui",
                adapter: "bun_ui_http",
                failureClass: "secret_leak",
                title: `Secret material rendered in UI HTML at '${r}'`,
                target: pageUrl,
                expected: "Zero raw secrets in rendered HTML",
                actual: leak,
                repro: { kind: "ui_http", method: "GET", url: pageUrl, summary: `GET ${sanitizeQaUrl(pageUrl)}` }
              }
            };
          }
          for (const expectedText of uiCfg.expect_text ?? []) {
            if (!res.body.includes(expectedText)) {
              return {
                passed: false,
                failure: {
                  severity: "high",
                  surface: "ui",
                  adapter: "bun_ui_http",
                  failureClass: "ui_missing_content",
                  title: `UI route '${r}' missing expected text '${redactQaText(expectedText, 50)}'`,
                  target: pageUrl,
                  expected: `Rendered page contains '${redactQaText(expectedText, 80)}'`,
                  actual: "Expected text not found in rendered HTML",
                  repro: { kind: "ui_http", method: "GET", url: pageUrl, summary: `GET ${sanitizeQaUrl(pageUrl)}` }
                }
              };
            }
          }
          for (const forbid of uiCfg.forbid_text ?? []) {
            if (res.body.includes(forbid)) {
              return {
                passed: false,
                failure: {
                  severity: "high",
                  surface: "ui",
                  adapter: "bun_ui_http",
                  failureClass: "ui_forbidden_content",
                  title: `UI route '${r}' contains forbidden error/text '${redactQaText(forbid, 50)}'`,
                  target: pageUrl,
                  expected: `Rendered page must not contain '${redactQaText(forbid, 80)}'`,
                  actual: `Found forbidden text in rendered HTML`,
                  repro: { kind: "ui_http", method: "GET", url: pageUrl, summary: `GET ${sanitizeQaUrl(pageUrl)}` }
                }
              };
            }
          }
          const assetMatches = [...res.body.matchAll(/(?:src|href)=["'](\/[^"'\s?#]+)["']/gi)].slice(0, 6);
          for (const m of assetMatches) {
            const assetPath = m[1];
            if (!/\.(js|css|mjs|svg|png|json)$/i.test(assetPath))
              continue;
            const assetUrl = new URL(assetPath, uiBaseCheck.url).toString();
            const assetRes = await executeBoundedHttpRequest(assetUrl, "HEAD", httpState);
            if (!assetRes.ok || assetRes.status >= 400) {
              return {
                passed: false,
                failure: {
                  severity: "high",
                  surface: "ui",
                  adapter: "bun_ui_http",
                  failureClass: "broken_ui_asset",
                  title: `Broken static UI asset '${assetPath}' referenced from '${r}'`,
                  target: assetUrl,
                  expected: "HTTP 200 static asset",
                  actual: assetRes.ok ? `HTTP ${assetRes.status}` : assetRes.error,
                  repro: { kind: "ui_http", method: "HEAD", url: assetUrl, summary: `HEAD ${sanitizeQaUrl(assetUrl)}` }
                }
              };
            }
          }
          return { passed: true };
        });
        if (finding)
          rawFindings.push(finding);
      }
      if (uiCfg.playwright_spec) {
        const pwBin = probe("playwright");
        if (!pwBin) {
          skippedSurfaces.push({
            surface: "ui",
            adapter: "playwright",
            reason: "External 'playwright' binary not found on PATH/node_modules/.bin (zero-dep UI HTTP/asset checks still ran)."
          });
        } else {
          const specAbs = path4.resolve(absRoot, uiCfg.playwright_spec);
          if (fs2.existsSync(specAbs)) {
            const finding = await runWithReproConfirmation(minReproRuns, async () => {
              const proc = Bun.spawnSync([pwBin, "test", specAbs, "--reporter=line"], {
                cwd: absRoot,
                env: { ...process.env, QA_BASE_URL: uiBaseCheck.url.toString() },
                stdout: "pipe",
                stderr: "pipe",
                timeout: Math.min(45000, budgets.maxDurationMs)
              });
              if (proc.exitCode === 0)
                return { passed: true };
              const out = new TextDecoder().decode(proc.stdout) + `
` + new TextDecoder().decode(proc.stderr);
              return {
                passed: false,
                failure: {
                  severity: "high",
                  surface: "ui",
                  adapter: "playwright",
                  failureClass: "playwright_e2e_failure",
                  title: `Playwright UI spec '${uiCfg.playwright_spec}' failed (exit ${proc.exitCode})`,
                  target: uiBaseCheck.url.toString(),
                  expected: "Playwright UI assertions pass",
                  actual: redactQaText(out, 280),
                  repro: {
                    kind: "playwright",
                    url: uiBaseCheck.url.toString(),
                    summary: `playwright test '${uiCfg.playwright_spec}'`
                  },
                  evidence: [redactQaText(out, 260)]
                }
              };
            });
            if (finding)
              rawFindings.push(finding);
          }
        }
      }
    }
  }
  const dataCfg = fileCfg.surfaces?.data;
  if (dataCfg && (dataCfg.path || dataCfg.dsn_env || dataCfg.mcp_server || dataCfg.odcs)) {
    surfacesEvaluated.push("data");
    const adapterRes = await createReadOnlyDataAdapter(absRoot, dataCfg, probe);
    if (!adapterRes.ok) {
      skippedSurfaces.push(adapterRes.skipped);
    } else {
      const adapter = adapterRes.adapter;
      try {
        if (dataCfg.odcs && adapter.engine === "sqlite" && dataCfg.path) {
          const odcsAbs = path4.resolve(absRoot, dataCfg.odcs);
          const dbAbs = path4.resolve(absRoot, dataCfg.path);
          if (fs2.existsSync(odcsAbs)) {
            const recon = reconcileOdcsContractAgainstSqlite(absRoot, odcsAbs, { dbPath: dbAbs, writeAudit: false });
            for (const errMsg of recon.errors) {
              rawFindings.push({
                severity: "critical",
                surface: "data",
                adapter: "odcs_reconciler",
                failureClass: "odcs_contract_violation",
                title: `ODCS contract violation: ${redactQaText(errMsg, 120)}`,
                target: `${dataCfg.path} (${dataCfg.odcs})`,
                expected: "Live SQLite schema and rows satisfy ODCS v3.1 contract",
                actual: errMsg,
                reproRuns: minReproRuns,
                reproPassed: 0,
                repro: {
                  kind: "odcs",
                  summary: `bun run reconcile -- --db '${dataCfg.path}' --contract '${dataCfg.odcs}'`
                },
                evidence: [errMsg]
              });
            }
            for (const qc of recon.qualityChecks) {
              if (!qc.passed) {
                rawFindings.push({
                  severity: "high",
                  surface: "data",
                  adapter: "odcs_reconciler",
                  failureClass: "odcs_quality_violation",
                  title: `ODCS quality check failed: ${qc.description ?? qc.rule}`,
                  target: `${dataCfg.path} (${qc.table})`,
                  expected: `ODCS quality rule '${qc.rule}' satisfied`,
                  actual: qc.message,
                  reproRuns: minReproRuns,
                  reproPassed: 0,
                  repro: {
                    kind: "odcs",
                    summary: `bun run reconcile -- --db '${dataCfg.path}' --contract '${dataCfg.odcs}'`
                  },
                  evidence: [qc.message]
                });
              }
            }
          }
        }
        for (const q of dataCfg.queries ?? []) {
          const sqlCheck = validateReadOnlySql(q.sql);
          if (!sqlCheck.ok) {
            rawFindings.push({
              severity: "high",
              surface: "data",
              adapter: adapter.engine,
              failureClass: "readonly_sql_policy_violation",
              title: `Data query '${q.name}' blocked by read-only SQL guard`,
              target: `${adapter.engine}:${q.name}`,
              expected: "Read-only SELECT/WITH/PRAGMA/EXPLAIN query",
              actual: sqlCheck.error,
              reproRuns: minReproRuns,
              reproPassed: 0,
              repro: { kind: "sql_readonly", sql: q.sql, summary: `Blocked non-readonly SQL in '${q.name}'` }
            });
            continue;
          }
          const finding = await runWithReproConfirmation(minReproRuns, async () => {
            let rows;
            try {
              rows = await adapter.query(sqlCheck.normalized);
            } catch (err) {
              return {
                passed: false,
                failure: {
                  severity: q.severity ?? "high",
                  surface: "data",
                  adapter: adapter.engine,
                  failureClass: "sql_query_error",
                  title: `Data query '${q.name}' errored on ${adapter.engine}`,
                  target: `${adapter.engine}:${q.name}`,
                  expected: "Read-only query executes cleanly",
                  actual: err instanceof Error ? err.message : String(err),
                  repro: { kind: "sql_readonly", sql: sqlCheck.normalized, summary: `Run read-only query '${q.name}' on ${adapter.engine}` }
                }
              };
            }
            if (q.expect_max_rows !== undefined && rows.length > q.expect_max_rows) {
              return {
                passed: false,
                failure: {
                  severity: q.severity ?? "high",
                  surface: "data",
                  adapter: adapter.engine,
                  failureClass: "data_invariant_violation",
                  title: `Data invariant '${q.name}' returned ${rows.length} violating row(s) (max ${q.expect_max_rows})`,
                  target: `${adapter.engine}:${q.name}`,
                  expected: `<= ${q.expect_max_rows} row(s)`,
                  actual: `${rows.length} row(s) returned`,
                  repro: { kind: "sql_readonly", sql: sqlCheck.normalized, summary: `Execute '${q.name}' on ${adapter.engine}` },
                  evidence: [redactQaText(JSON.stringify(rows.slice(0, 3)), 240)]
                }
              };
            }
            if (q.expect_min_rows !== undefined && rows.length < q.expect_min_rows) {
              return {
                passed: false,
                failure: {
                  severity: q.severity ?? "high",
                  surface: "data",
                  adapter: adapter.engine,
                  failureClass: "data_completeness_violation",
                  title: `Data check '${q.name}' returned ${rows.length} row(s) (min ${q.expect_min_rows})`,
                  target: `${adapter.engine}:${q.name}`,
                  expected: `>= ${q.expect_min_rows} row(s)`,
                  actual: `${rows.length} row(s) returned`,
                  repro: { kind: "sql_readonly", sql: sqlCheck.normalized, summary: `Execute '${q.name}' on ${adapter.engine}` }
                }
              };
            }
            const serialized = JSON.stringify(rows.slice(0, 10));
            if (RAW_EMAIL_BODY_RE.test(serialized)) {
              return {
                passed: false,
                failure: {
                  severity: "critical",
                  surface: "data",
                  adapter: adapter.engine,
                  failureClass: "pii_leak",
                  title: `Raw email PII detected in read-only query '${q.name}'`,
                  target: `${adapter.engine}:${q.name}`,
                  expected: "Zero raw email addresses in analytics/output query results",
                  actual: "Raw email pattern detected in returned row(s)",
                  repro: { kind: "sql_readonly", sql: sqlCheck.normalized, summary: `Execute '${q.name}' on ${adapter.engine}` },
                  evidence: [redactQaText(serialized, 200)]
                }
              };
            }
            return { passed: true };
          });
          if (finding)
            rawFindings.push(finding);
        }
      } finally {
        await adapter.close();
      }
    }
  }
  const report = buildQaFindingsLedger({
    targetRoot: absRoot,
    environment,
    minReproRuns,
    requirements,
    surfacesEvaluated,
    toolsDetected,
    skippedSurfaces,
    rawFindings,
    budgetUsage: {
      requestsUsed: httpState.requestsUsed,
      maxRequests: budgets.maxRequests,
      durationMs: Math.max(0, Date.now() - httpState.startMs),
      maxDurationMs: budgets.maxDurationMs
    }
  });
  let jsonPath;
  let mdPath;
  if (options.writeReports !== false) {
    const defaultDir = detected.isSddProject ? ".sdd/audit/qa" : ".qa-reports";
    const outDirAbs = path4.resolve(absRoot, options.outDir ?? fileCfg.output?.dir ?? defaultDir);
    jsonPath = fileCfg.output?.json_path ? path4.resolve(absRoot, fileCfg.output.json_path) : path4.join(outDirAbs, "qa-findings.json");
    mdPath = fileCfg.output?.md_path ? path4.resolve(absRoot, fileCfg.output.md_path) : path4.join(outDirAbs, "qa-findings.md");
    fs2.mkdirSync(path4.dirname(jsonPath), { recursive: true });
    fs2.mkdirSync(path4.dirname(mdPath), { recursive: true });
    fs2.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + `
`, "utf8");
    fs2.writeFileSync(mdPath, renderQaFindingsMarkdown(report) + `
`, "utf8");
  }
  return { report, jsonPath, mdPath };
}

// src/qa-cli.ts
function parseQaArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0;i < argv.length; i++) {
    const token = argv[i];
    if (token === "--")
      continue;
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}
async function runQaCli(argv, opts = {}) {
  const rawCwd = opts.cwd ? path5.resolve(opts.cwd) : process.cwd();
  const programLabel = opts.programLabel ?? "bun scripts/qa.js";
  const { positionals, flags } = parseQaArgs(argv);
  const qaAction = positionals[0] ?? "detect";
  const rootFlag = typeof flags.root === "string" ? flags.root : undefined;
  const qaRoot = rootFlag ? path5.resolve(rawCwd, rootFlag) : rawCwd;
  if (flags.help || qaAction === "help" || qaAction === "-h") {
    console.log(`Usage: ${programLabel} <detect|run|mcp> [--root <dir>] [--config <qa-target.yaml>] [--ui-url <url>] [--api-url <url>] [--openapi <file>] [--db <path>] [--db-engine <sqlite|postgres|mysql|duckdb|mcp>] [--dsn-env <ENV>] [--odcs <file>] [--mcp-server <name>] [--mcp-tool <name>] [--out <dir>] [--report <file>] [--allow-hosts <h1,h2>] [--allow-non-local] [--allow-mutations] [--env <local|disposable|staging|production>] [--min-repro <n>] [--strict] [--json]`);
    return 0;
  }
  if (qaAction === "detect") {
    const info = detectQaEnvironment(qaRoot);
    if (flags.json) {
      console.log(JSON.stringify(info, null, 2));
      return 0;
    }
    console.log(`Black-Box QA Environment Detection (${info.targetRoot})`);
    console.log(`  SDD Project : ${info.isSddProject ? "yes (.sdd/config.yaml found)" : "no (standalone repo mode)"}`);
    console.log(`  Surfaces    : ${info.surfacesAvailable.length > 0 ? info.surfacesAvailable.join(", ") : "(specify via qa-target.yaml or --ui-url/--api-url/--db)"}`);
    console.log(`  Requirements: ${info.detectedFiles.requirements.join(", ") || "(none auto-detected)"}`);
    console.log(`  Contracts   : OpenAPI=[${info.detectedFiles.openapi.join(", ")}] ODCS=[${info.detectedFiles.odcs.join(", ")}]`);
    console.log(`  Databases   : SQLite=[${info.detectedFiles.sqliteDbs.join(", ")}] DuckDB=[${info.detectedFiles.duckdbDbs.join(", ")}]`);
    console.log(`  Built-in    : ${info.tools.builtin.join(", ")}`);
    const extSummary = Object.entries(info.tools.external).map(([k, v]) => `${k}=${v.installed ? "installed" : "not-found"}`).join(", ");
    console.log(`  External    : ${extSummary}`);
    return 0;
  }
  if (qaAction === "mcp") {
    const reportPath = typeof flags.report === "string" ? path5.resolve(qaRoot, flags.report) : fs3.existsSync(path5.join(qaRoot, ".sdd/audit/qa/qa-findings.json")) ? path5.join(qaRoot, ".sdd/audit/qa/qa-findings.json") : path5.join(qaRoot, ".qa-reports/qa-findings.json");
    const defaultSiblingMcp = path5.resolve(import.meta.dir, "qa-findings-mcp.js");
    const mcpScript = opts.mcpScriptPath ?? defaultSiblingMcp;
    if (!fs3.existsSync(mcpScript)) {
      console.error(`QA findings MCP script not found at '${mcpScript}'.`);
      return 1;
    }
    const proc = Bun.spawnSync([process.execPath, mcpScript, "--report", reportPath], {
      cwd: qaRoot,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit"
    });
    return proc.exitCode ?? 0;
  }
  if (qaAction === "run") {
    const configPath = typeof flags.config === "string" ? flags.config : undefined;
    const baseCfg = loadQaTargetConfig(qaRoot, configPath);
    const mergedCfg = {
      ...baseCfg,
      ...typeof flags.env === "string" ? { environment: flags.env } : {},
      ...typeof flags.requirements === "string" ? { requirements: flags.requirements.split(",").map((s) => s.trim()).filter(Boolean) } : {},
      ...typeof flags["allow-hosts"] === "string" ? { allow_hosts: flags["allow-hosts"].split(",").map((s) => s.trim()).filter(Boolean) } : {},
      ...flags["allow-mutations"] ? { allow_mutations: true } : {},
      ...typeof flags["min-repro"] === "string" ? { min_repro_runs: Number(flags["min-repro"]) } : {},
      surfaces: {
        ...baseCfg.surfaces,
        ...typeof flags["ui-url"] === "string" ? {
          ui: {
            ...baseCfg.surfaces?.ui,
            url: flags["ui-url"]
          }
        } : {},
        ...typeof flags["api-url"] === "string" || typeof flags.openapi === "string" ? {
          api: {
            ...baseCfg.surfaces?.api,
            ...typeof flags["api-url"] === "string" ? { base_url: flags["api-url"] } : {},
            ...typeof flags.openapi === "string" ? { openapi: flags.openapi } : {}
          }
        } : {},
        ...typeof flags.db === "string" || typeof flags["db-engine"] === "string" || typeof flags["dsn-env"] === "string" || typeof flags.odcs === "string" || typeof flags["mcp-server"] === "string" ? {
          data: {
            ...baseCfg.surfaces?.data,
            ...typeof flags["db-engine"] === "string" ? { engine: flags["db-engine"] } : {},
            ...typeof flags.db === "string" ? { path: flags.db } : {},
            ...typeof flags["dsn-env"] === "string" ? { dsn_env: flags["dsn-env"] } : {},
            ...typeof flags.odcs === "string" ? { odcs: flags.odcs } : {},
            ...typeof flags["mcp-server"] === "string" ? { mcp_server: flags["mcp-server"] } : {},
            ...typeof flags["mcp-tool"] === "string" ? { mcp_tool: flags["mcp-tool"] } : {}
          }
        } : {}
      }
    };
    const res = await runBlackBoxQa({
      targetRoot: qaRoot,
      configOverride: mergedCfg,
      allowNonLocal: Boolean(flags["allow-non-local"]),
      outDir: typeof flags.out === "string" ? flags.out : undefined
    });
    if (flags.json) {
      console.log(JSON.stringify(res.report, null, 2));
    } else {
      console.log(`Black-Box QA Complete (target=${res.report.targetRoot}, env=${res.report.environment}, surfaces=[${res.report.surfacesEvaluated.join(", ") || "none"}])`);
      console.log(`  Findings : ${res.report.summary.verified} verified (${res.report.summary.blockingCount} critical/high blocking), ${res.report.summary.flaky} flaky, ${res.report.summary.total} unique`);
      if (res.jsonPath)
        console.log(`  JSON     : ${res.jsonPath}`);
      if (res.mdPath)
        console.log(`  Markdown : ${res.mdPath}`);
      if (res.report.skippedSurfaces.length > 0) {
        for (const s of res.report.skippedSurfaces) {
          console.log(`  Skipped  : [${s.surface}${s.adapter ? `/${s.adapter}` : ""}] ${s.reason}`);
        }
      }
      for (const f of res.report.findings) {
        console.log(`  - [${f.id}] ${f.severity.toUpperCase()} (${f.status}) [${f.surface}/${f.adapter}] ${f.title}`);
      }
    }
    if (flags.strict && res.report.summary.blockingCount > 0) {
      return 1;
    }
    return 0;
  }
  console.error(`Usage: ${programLabel} <detect|run|mcp> [--root <dir>] [--config <qa-target.yaml>] [--ui-url <url>] [--api-url <url>] [--openapi <file>] [--db <path>] [--db-engine <sqlite|postgres|mysql|duckdb|mcp>] [--dsn-env <ENV>] [--odcs <file>] [--out <dir>] [--report <file>] [--allow-non-local] [--strict] [--json]`);
  return 1;
}
if (import.meta.main) {
  runQaCli(process.argv.slice(2)).then((code) => {
    if (code !== 0)
      process.exit(code);
  }, (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
export {
  runQaCli
};
