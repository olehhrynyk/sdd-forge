import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { buildMinimalSubprocessEnv, callMcpToolSync, type McpServerSpec } from "./mcp-client.ts";
import {
  forceRemoveSandboxContainer,
  prepareContainerSandboxInvocation,
  type SandboxEngineMode,
  type SandboxRuntimeMode,
} from "./sandbox/runner.ts";
import { runAiQaSurface, type QaAiConfig } from "./qa-ai.ts";
import {
  createEvidenceQuotaState,
  ensureSelfGitignoredEvidenceDir,
  EVIDENCE_PRIVACY_DISCLAIMER,
  preparePlaywrightRecordingInvocation,
  promotePlaywrightArtifacts,
  pruneEvidenceDirectory,
  writeVerifiedQaFindingReplay,
} from "./qa-evidence.ts";
import {
  buildQaFindingsLedger,
  readResponseBodyBounded,
  redactQaText,
  redactSensitiveObject,
  renderQaFindingsMarkdown,
  resolveConfinedRepoPath,
  sanitizeQaUrl,
  type QaEnvironment,
  type QaFindingInput,
  type QaFindingsReport,
  type QaSeverity,
  type QaSkippedSurface,
  type QaSurface,
} from "./qa-findings.ts";
export { resolveConfinedRepoPath };
import { runSemanticQaSurface, type QaSemanticConfig } from "./qa-semantic.ts";
import { scanContentForSecrets } from "./secret-scanner.ts";
import { reconcileOdcsContractAgainstSqlite } from "./typed-reconciler.ts";

export interface QaApiRouteCheck {
  name?: string;
  method?: "GET" | "HEAD" | "OPTIONS" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  expected_status?: number | number[];
  expect_json_keys?: string[];
  forbid_body_patterns?: string[];
}

export interface QaDataQueryCheck {
  name: string;
  sql: string;
  expect_max_rows?: number;
  expect_min_rows?: number;
  severity?: QaSeverity;
}

export interface QaTargetConfig {
  version?: string;
  environment?: QaEnvironment;
  requirements?: string[];
  allow_hosts?: string[];
  allow_mutations?: boolean;
  /** Explicit opt-in required before executing external test runners (Hurl, Playwright). */
  allow_external_runners?: boolean;
  /** Explicit opt-in required before spawning `.mcp.json` commands during QA. */
  allow_mcp_exec?: boolean;
  /** Ignored in repo config (security fence); recording requires operator CLI --record-video/--record-trace + --env local|disposable. */
  record_video?: boolean;
  record_trace?: boolean;
  min_repro_runs?: number;
  budgets?: {
    max_requests?: number;
    max_duration_ms?: number;
    max_artifact_bytes?: number;
    max_redirects?: number;
  };
  surfaces?: {
    ui?: {
      url?: string;
      routes?: string[];
      playwright_spec?: string;
      expect_text?: string[];
      forbid_text?: string[];
    };
    api?: {
      base_url?: string;
      openapi?: string;
      hurl_dir?: string;
      use_schemathesis?: boolean;
      routes?: QaApiRouteCheck[];
    };
    data?: {
      engine?: "sqlite" | "postgres" | "mysql" | "duckdb" | "mcp";
      path?: string;
      dsn_env?: string;
      odcs?: string;
      mcp_server?: string;
      mcp_tool?: string;
      mcp_config?: string;
      tables?: string[];
      queries?: QaDataQueryCheck[];
    };
    semantic?: QaSemanticConfig;
    ai?: QaAiConfig;
  };
  output?: {
    dir?: string;
    json_path?: string;
    md_path?: string;
  };
}

export interface QaDetectResult {
  targetRoot: string;
  isSddProject: boolean;
  detectedFiles: {
    config?: string;
    requirements: string[];
    openapi: string[];
    odcs: string[];
    sqliteDbs: string[];
    duckdbDbs: string[];
    playwrightConfigs: string[];
    hurlDirs: string[];
    semanticModels: string[];
    aiEvals: string[];
  };
  surfacesAvailable: QaSurface[];
  tools: {
    builtin: string[];
    external: Record<string, { installed: boolean; path?: string }>;
  };
}

export interface QaRunOptions {
  targetRoot: string;
  configPath?: string;
  configOverride?: QaTargetConfig;
  /** Operator-only CLI opt-in: allow non-loopback hosts listed in allow_hosts. */
  allowNonLocal?: boolean;
  /** Operator-only CLI opt-in: allow mutating HTTP verbs (requires explicitEnvironment: local|disposable). */
  allowMutations?: boolean;
  /** Operator-only CLI opt-in: allow executing external test runners (Hurl, Playwright) in local|disposable. */
  allowExternalRunners?: boolean;
  /** Operator-only CLI opt-in: allow spawning `.mcp.json` commands during QA. */
  allowMcpExec?: boolean;
  /** Operator-only CLI allowlist (`--allow-mcp-env V1,V2`) of ambient env vars allowed to expand in QA `.mcp.json` `env` blocks (default: none). */
  allowMcpEnvVars?: string[];
  /** Operator-only CLI opt-in: allow executing external AI eval suites (promptfoo, pytest) in local|disposable. */
  allowExternalEvals?: boolean;
  /** Operator-only CLI opt-in: record failure replay/video evidence on verified 2/2 bugs (requires explicitEnvironment: local|disposable). */
  recordVideo?: boolean;
  /** Operator-only CLI opt-in: record Playwright trace + redacted replay evidence on verified 2/2 bugs (requires explicitEnvironment: local|disposable). */
  recordTrace?: boolean;
  /** Operator-only CLI `--sandbox <host|docker|podman>` opt-in for container-isolated Playwright execution. */
  sandboxMode?: SandboxEngineMode;
  /** Operator-only CLI `--sandbox-runtime <runc|runsc>` (gVisor on Linux). */
  sandboxRuntime?: SandboxRuntimeMode;
  /** Optional digest-pinned Playwright container image override. */
  sandboxImage?: string;
  /** Operator-only CLI `--dsn-env <VAR>` authorization for Postgres/MySQL connections (repo config cannot self-select ambient DB env vars). */
  dsnEnv?: string;
  /** Operator-supplied `--env` value (required alongside `allowMutations`). */
  explicitEnvironment?: QaEnvironment;
  outDir?: string;
  writeReports?: boolean;
  /** Optional override for installed binary probing in deterministic tests. */
  binaryProbe?: (name: string) => string | null;
}

export interface QaRunResult {
  report: QaFindingsReport;
  jsonPath?: string;
  mdPath?: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const FORBIDDEN_SQL_KEYWORDS_RE =
  /\b(insert|update|delete|drop|alter|create|replace|truncate|attach|detach|vacuum|copy|load|exec|execute|call|grant|revoke|merge|reindex|into\s+outfile)\b/i;
const ALLOWED_SQL_START_RE = /^(select|with|pragma|explain)\b/i;
const RAW_EMAIL_BODY_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(lower);
}

/**
 * Enforces loopback-only default + explicit host allowlist + `--allow-non-local` opt-in.
 * Re-run on every HTTP redirect hop to block loopback->internal SSRF bounces.
 */
export function validateQaTargetUrl(
  rawUrl: string,
  policy: { allowHosts: string[]; allowNonLocal: boolean },
): { ok: true; url: URL } | { ok: false; error: string } {
  let parsed: URL;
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
      error: `Non-loopback host '${host}' rejected (requires BOTH config allow_hosts entry AND --allow-non-local flag).`,
    };
  }
  return { ok: true, url: parsed };
}

export function validateQaHttpMethod(
  method: string,
  policy: { allowMutations: boolean; environment: QaEnvironment },
): { ok: true; method: string } | { ok: false; error: string } {
  const upper = method.trim().toUpperCase() || "GET";
  if (SAFE_HTTP_METHODS.has(upper)) {
    return { ok: true, method: upper };
  }
  if (policy.environment === "production") {
    return { ok: false, error: `Mutating HTTP method '${upper}' is unconditionally forbidden when environment=production.` };
  }
  if (!policy.allowMutations || (policy.environment !== "local" && policy.environment !== "disposable")) {
    return {
      ok: false,
      error: `Mutating HTTP method '${upper}' rejected (requires allow_mutations: true AND environment: local|disposable).`,
    };
  }
  return { ok: true, method: upper };
}

const FORBIDDEN_SQL_FUNCTIONS_RE =
  /\b(pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|setval|nextval|pg_advisory_lock|pg_try_advisory_lock|pg_advisory_xact_lock|lo_create|lo_import|lo_export|lo_unlink|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|dblink|dblink_exec|load_file|sys_exec|sys_eval)\s*\(/i;

const STANDARD_HURL_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]);

/**
 * Defense-in-depth static pre-scan of `.hurl` files before spawning `hurl --test --max-redirs 0`.
 * Rejects unresolved template hosts (`{{...}}`), non-allowlisted URLs, non-standard HTTP methods,
 * redirect-following options (`location: true` / `location-trusted: true`), network/file-override
 * options (`connect-to`, `resolve`, `proxy`, `unix-socket`, `output`, `file-root`, `netrc-file`, `cert`, `key`),
 * escaping `file,...;` references, and mutating verbs when `allowMutations` is false.
 * Always paired with operator-only `--allow-external-runners` opt-in.
 */
export function auditHurlDirectorySafety(
  hurlDirAbs: string,
  policy: { allowHosts: string[]; allowNonLocal: boolean; allowMutations: boolean; environment: QaEnvironment },
): { ok: true; filesScanned: number } | { ok: false; error: string } {
  const hurlFiles: string[] = [];
  const collect = (cur: string) => {
    const stat = fs.lstatSync(cur);
    if (stat.isSymbolicLink()) {
      throw new Error(`Symlink '${path.basename(cur)}' is forbidden inside Hurl directory.`);
    }
    if (stat.isFile()) {
      if (!cur.endsWith(".hurl")) {
        throw new Error(`Hurl target '${path.basename(cur)}' must be a directory or .hurl file.`);
      }
      hurlFiles.push(cur);
      return;
    }
    for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, e.name);
      if (e.isSymbolicLink()) {
        throw new Error(`Symlink '${e.name}' is forbidden inside Hurl directory.`);
      }
      if (e.isDirectory()) collect(full);
      else if (e.isFile() && e.name.endsWith(".hurl")) hurlFiles.push(full);
    }
  };
  try {
    collect(hurlDirAbs);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (hurlFiles.length === 0) {
    return { ok: false, error: "No .hurl files found to audit in Hurl path." };
  }
  const urlReqLineRe = /^([A-Za-z][A-Za-z0-9_-]*)\s+((?:[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+)|(?:\{\{\S+))/;
  const genericVerbLineRe = /^([A-Z][A-Z0-9_-]{1,23})\s+(\S+)/;
  const httpRespLineRe = /^HTTP(?:\/[\d.*]+)?\s+(?:\d{3}|\*)/i;
  const sectionHeaderRe = /^\[[A-Za-z][A-Za-z0-9_-]*\]$/;
  const redirectOptRe = /^location(?:-trusted)?\s*:\s*(?:true\b|\{\{)/i;
  const forbiddenOptRe = /^(connect-to|resolve|proxy|unix-socket|output|file-root|netrc-file|cert|key)\s*:/i;
  const fileBodyRe = /^file\s*,\s*([^;]+);/i;

  for (const file of hurlFiles) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    let inFence = false;
    let inSection = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("```")) {
        inFence = !inFence;
        continue;
      }
      if (inFence || !trimmed || trimmed.startsWith("#")) continue;

      if (sectionHeaderRe.test(trimmed)) {
        inSection = true;
        continue;
      }

      if (redirectOptRe.test(trimmed)) {
        return {
          ok: false,
          error: `${path.basename(file)}: Hurl redirect following ('${redactQaText(trimmed, 80)}') is forbidden (redirects are not hop-validated by Hurl).`,
        };
      }

      const optMatch = trimmed.match(forbiddenOptRe);
      if (optMatch) {
        return {
          ok: false,
          error: `${path.basename(file)}: Hurl option '${optMatch[1].toLowerCase()}' is forbidden (can bypass host/network/file confinement).`,
        };
      }

      const fileMatch = trimmed.match(fileBodyRe);
      if (fileMatch) {
        const refPath = fileMatch[1].trim();
        if (refPath.includes("..") || refPath.startsWith("/") || refPath.startsWith("~") || /^[A-Za-z]:/.test(refPath)) {
          return {
            ok: false,
            error: `${path.basename(file)}: Hurl file body reference '${redactQaText(refPath, 80)}' escapes local scope.`,
          };
        }
      }

      if (httpRespLineRe.test(trimmed)) {
        inSection = false;
        continue;
      }

      const urlMatch = trimmed.match(urlReqLineRe);
      if (urlMatch) {
        inSection = false;
        const method = urlMatch[1].toUpperCase();
        const rawTarget = urlMatch[2];
        if (!STANDARD_HURL_HTTP_METHODS.has(method)) {
          return {
            ok: false,
            error: `${path.basename(file)}: non-standard HTTP method '${method}' is forbidden in Hurl requests.`,
          };
        }
        const methodCheck = validateQaHttpMethod(method, {
          allowMutations: policy.allowMutations,
          environment: policy.environment,
        });
        if (!methodCheck.ok) {
          return { ok: false, error: `${path.basename(file)}: ${methodCheck.error}` };
        }
        if (rawTarget.includes("{{")) {
          return {
            ok: false,
            error: `${path.basename(file)}: dynamic Hurl template URL '${redactQaText(rawTarget, 80)}' cannot be statically verified against host allowlist.`,
          };
        }
        const urlCheck = validateQaTargetUrl(rawTarget, {
          allowHosts: policy.allowHosts,
          allowNonLocal: policy.allowNonLocal,
        });
        if (!urlCheck.ok) {
          return { ok: false, error: `${path.basename(file)}: ${urlCheck.error}` };
        }
        continue;
      }

      if (!inSection) {
        const verbMatch = trimmed.match(genericVerbLineRe);
        if (verbMatch && verbMatch[1] !== "HTTP") {
          return {
            ok: false,
            error: `${path.basename(file)}: non-standard or unverifiable Hurl request line ('${verbMatch[1]}') is forbidden.`,
          };
        }
      }
    }
  }
  return { ok: true, filesScanned: hurlFiles.length };
}

/**
 * Mechanical read-only SQL wall shared across ALL database adapters (SQLite, Postgres, MySQL, DuckDB, MCP).
 * Always paired with DB-enforced read-only connections/transactions and least-privilege DB roles.
 */
export function validateReadOnlySql(sql: string): { ok: true; normalized: string } | { ok: false; error: string } {
  const stripped = sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .trim();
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
  if (FORBIDDEN_SQL_FUNCTIONS_RE.test(withoutTrailingSemi)) {
    return { ok: false, error: "SQL query invokes a forbidden side-effecting or privileged database function." };
  }
  return { ok: true, normalized: withoutTrailingSemi };
}

export interface ReadOnlySqlClientLike {
  unsafe: (q: string) => Promise<Record<string, unknown>[]>;
  begin?: <T>(fn: (tx: { unsafe: (q: string) => Promise<Record<string, unknown>[]> }) => Promise<T>) => Promise<T>;
  reserve?: () => Promise<{
    unsafe: (q: string) => Promise<Record<string, unknown>[]>;
    release: () => void | Promise<void>;
  }>;
  close: () => Promise<void>;
}

class ReadOnlyRollbackSentinel {
  constructor(public readonly rows: Record<string, unknown>[]) {}
}

/**
 * Executes a validated query on Postgres or MySQL strictly inside a database-enforced
 * `READ ONLY` transaction followed by an unconditional `ROLLBACK` so zero mutations can commit.
 * - MySQL: uses `START TRANSACTION READ ONLY` (never `SET TRANSACTION READ ONLY` inside an active tx, which errors on MySQL).
 * - Postgres: uses `SET TRANSACTION READ ONLY` inside `begin()` + unconditional rollback sentinel (or `BEGIN TRANSACTION READ ONLY`).
 * Note: operators should still connect using a least-privilege read-only database role.
 */
export async function executeSqlInReadOnlyTransaction(
  client: ReadOnlySqlClientLike,
  engine: "postgres" | "mysql",
  sql: string,
): Promise<Record<string, unknown>[]> {
  const check = validateReadOnlySql(sql);
  if (!check.ok) throw new Error(check.error);

  if (engine === "mysql") {
    // MySQL forbids `SET TRANSACTION READ ONLY` after a transaction has started AND pooled clients
    // require a reserved/pinned session so START TRANSACTION READ ONLY, query, and ROLLBACK share one connection.
    if (typeof client.reserve !== "function") {
      throw new Error(
        "MySQL read-only QA requires a pinned connection via client.reserve() so START TRANSACTION READ ONLY, query, and ROLLBACK run on the same session.",
      );
    }
    const conn = await client.reserve();
    try {
      await conn.unsafe("START TRANSACTION READ ONLY");
      try {
        const rows = await conn.unsafe(check.normalized);
        return Array.isArray(rows) ? rows : [];
      } finally {
        try {
          await conn.unsafe("ROLLBACK");
        } catch {
          // Ignore rollback errors if connection already aborted
        }
      }
    } finally {
      await conn.release();
    }
  }

  // Postgres: `SET TRANSACTION READ ONLY` is valid as first statement inside `begin()` before any query
  if (typeof client.begin === "function") {
    try {
      await client.begin(async (tx) => {
        await tx.unsafe("SET TRANSACTION READ ONLY");
        const rows = await tx.unsafe(check.normalized);
        throw new ReadOnlyRollbackSentinel(Array.isArray(rows) ? rows : []);
      });
      return [];
    } catch (err) {
      if (err instanceof ReadOnlyRollbackSentinel) {
        return err.rows;
      }
      throw err;
    }
  }

  await client.unsafe("BEGIN TRANSACTION READ ONLY");
  try {
    const rows = await client.unsafe(check.normalized);
    return Array.isArray(rows) ? rows : [];
  } finally {
    try {
      await client.unsafe("ROLLBACK");
    } catch {
      // Ignore rollback errors if connection already aborted
    }
  }
}

export function resolveEnvOnlyDsn(dsnEnv: string): { ok: true; dsn: string; envName: string } | { ok: false; error: string } {
  const trimmed = dsnEnv.trim();
  if (trimmed.includes("://") || trimmed.includes("@")) {
    return {
      ok: false,
      error: "Inline database DSN/credentials are forbidden in qa config; pass an environment variable name in dsn_env (e.g. QA_DB_URL).",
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

/**
 * Validates that a Postgres/MySQL DSN targets loopback by default, or an explicitly allowlisted
 * remote host when `--allow-non-local` is enabled. Never logs raw DSN credentials on error.
 */
export function validateDsnTargetHost(
  dsn: string,
  policy: { allowHosts: string[]; allowNonLocal: boolean },
): { ok: true; hostname: string } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(dsn);
  } catch {
    return { ok: false, error: "Database DSN is not a valid URL; cannot verify target host against blast-radius policy." };
  }
  const protocol = parsed.protocol.toLowerCase();
  if (!["postgres:", "postgresql:", "mysql:", "mysql2:"].includes(protocol)) {
    return { ok: false, error: `Unsupported database DSN protocol '${protocol}'.` };
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    return { ok: false, error: "Database DSN has no hostname; cannot verify target host." };
  }
  if (isLoopbackHostname(hostname)) {
    return { ok: true, hostname };
  }
  const allowSet = new Set(policy.allowHosts.map((h) => h.trim().toLowerCase()).filter(Boolean));
  if (!policy.allowNonLocal || !allowSet.has(hostname)) {
    return {
      ok: false,
      error: `Refused non-loopback database host '${hostname}'. Add it to allow_hosts AND pass --allow-non-local to permit remote read-only DB QA.`,
    };
  }
  return { ok: true, hostname };
}

/**
 * Resolves external binaries ONLY from system `PATH`, explicitly refusing any binary inside
 * the untrusted target repository (including `node_modules/.bin/*` or relative `.` PATH entries).
 */
export function defaultBinaryProbe(targetRoot: string): (name: string) => string | null {
  let realRoot = path.resolve(targetRoot);
  try {
    realRoot = fs.realpathSync(realRoot);
  } catch {
    // Fallback to lexical path if targetRoot doesn't exist yet
  }
  return (name: string) => {
    const found = Bun.which(name);
    if (!found) return null;
    try {
      const realFound = fs.realpathSync(found);
      if (realFound === realRoot || realFound.startsWith(realRoot + path.sep)) {
        return null;
      }
    } catch {
      return null;
    }
    return found;
  };
}

function listFilesShallow(dir: string, predicate: (rel: string) => boolean, maxDepth = 3): string[] {
  const results: string[] = [];
  const skipDirs = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", ".next", "dist", "build"]);

  const walk = (cur: string, relPrefix: string, depth: number) => {
    if (depth > maxDepth || results.length >= 20) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= 20) break;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        walk(path.join(cur, entry.name), rel, depth + 1);
      } else if (entry.isFile() && predicate(rel)) {
        results.push(rel);
      }
    }
  };

  walk(dir, "", 0);
  return results.sort();
}

/**
 * Standalone, zero-LLM ($0.00) surface & external tool discovery working in ANY repository
 * (no `.sdd/` directory required). Never downloads or auto-installs packages.
 */
export function detectQaEnvironment(
  targetRoot: string,
  binaryProbe?: (name: string) => string | null,
): QaDetectResult {
  const absRoot = path.resolve(targetRoot);
  const probe = binaryProbe ?? defaultBinaryProbe(absRoot);
  const isSddProject = fs.existsSync(path.join(absRoot, ".sdd/config.yaml"));

  const configCandidates = ["qa-target.yaml", "qa-target.yml", "qa-target.json", ".sdd/qa-target.yaml"];
  const config = configCandidates.find((c) => fs.existsSync(path.join(absRoot, c)));

  const requirements = listFilesShallow(absRoot, (rel) => {
    const lower = rel.toLowerCase();
    return (
      lower === "prd.md" ||
      lower === "requirements.md" ||
      lower.startsWith("inputs/requirements") ||
      /^\.sdd\/specs\/[^/]+\/spec\.md$/.test(rel)
    );
  });

  const openapi = listFilesShallow(absRoot, (rel) =>
    /(^|\/)(openapi|swagger)\.(json|ya?ml)$/i.test(rel),
  );
  const odcs = listFilesShallow(absRoot, (rel) => /\.odcs\.ya?ml$/i.test(rel));
  const sqliteDbs = listFilesShallow(absRoot, (rel) => /\.(sqlite|sqlite3|db)$/i.test(rel));
  const duckdbDbs = listFilesShallow(absRoot, (rel) => /\.duckdb$/i.test(rel));
  const playwrightConfigs = listFilesShallow(absRoot, (rel) => /^playwright\.config\.[cm]?[jt]s$/i.test(path.basename(rel)));
  const hurlDirs = listFilesShallow(absRoot, (rel) => /\.hurl$/i.test(rel)).map((f) => path.dirname(f));
  const uniqueHurlDirs = [...new Set(hurlDirs)];
  const semanticModels = listFilesShallow(absRoot, (rel) => {
    const base = path.basename(rel).toLowerCase();
    return (
      base === "model.bim" ||
      base.endsWith(".tmdl") ||
      /(^|\/)(semantic[_-]?models?|cortex[_-]?semantic|metrics)\.(ya?ml)$/i.test(rel) ||
      /(^|\/)cubes\/[^/]+\.(ya?ml)$/i.test(rel)
    );
  });
  const aiEvals = listFilesShallow(absRoot, (rel) => {
    const base = path.basename(rel).toLowerCase();
    return base === "promptfoo.yaml" || base === "promptfoo.yml" || /(^|\/)evals\/[^/]+\.jsonl$/i.test(rel);
  });

  const externalNames = [
    "playwright",
    "schemathesis",
    "hurl",
    "duckdb",
    "psql",
    "soda",
    "dbt",
    "mf",
    "cubejs",
    "pbi-tools",
    "promptfoo",
    "pytest",
  ] as const;
  const external: Record<string, { installed: boolean; path?: string }> = {};
  for (const name of externalNames) {
    const found = probe(name);
    external[name] = found ? { installed: true, path: found } : { installed: false };
  }

  const surfacesAvailable: QaSurface[] = [];
  if (playwrightConfigs.length > 0 || fs.existsSync(path.join(absRoot, "index.html")) || fs.existsSync(path.join(absRoot, "app/index.html"))) {
    surfacesAvailable.push("ui");
  }
  if (openapi.length > 0 || uniqueHurlDirs.length > 0) {
    surfacesAvailable.push("api");
  }
  if (odcs.length > 0 || sqliteDbs.length > 0 || duckdbDbs.length > 0) {
    surfacesAvailable.push("data");
  }
  if (semanticModels.length > 0) {
    surfacesAvailable.push("semantic");
  }
  if (aiEvals.length > 0) {
    surfacesAvailable.push("ai");
  }

  return {
    targetRoot: absRoot,
    isSddProject,
    detectedFiles: {
      ...(config ? { config } : {}),
      requirements,
      openapi,
      odcs,
      sqliteDbs,
      duckdbDbs,
      playwrightConfigs,
      hurlDirs: uniqueHurlDirs,
      semanticModels,
      aiEvals,
    },
    surfacesAvailable,
    tools: {
      builtin: [
        "bun_http",
        "bun_ui_http",
        "bun_sqlite",
        "bun_sql",
        "odcs_reconciler",
        "mcp_readonly",
        "semantic_parser",
        "ai_eval",
      ],
      external,
    },
  };
}

export function loadQaTargetConfig(targetRoot: string, configPath?: string): QaTargetConfig {
  const absRoot = path.resolve(targetRoot);
  const candidate = configPath
    ? path.resolve(absRoot, configPath)
    : ["qa-target.yaml", "qa-target.yml", "qa-target.json", ".sdd/qa-target.yaml"]
        .map((c) => path.join(absRoot, c))
        .find((p) => fs.existsSync(p));
  if (!candidate) return {};
  if (!fs.existsSync(candidate)) {
    throw new Error(`QA config file not found: '${candidate}'`);
  }
  const text = fs.readFileSync(candidate, "utf8");
  const parsed = candidate.endsWith(".json") ? JSON.parse(text) : Bun.YAML.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid QA config in '${candidate}' (expected object).`);
  }
  return parsed as QaTargetConfig;
}

interface HttpBudgetState {
  requestsUsed: number;
  maxRequests: number;
  startMs: number;
  maxDurationMs: number;
  maxArtifactBytes: number;
  maxRedirects: number;
  allowHosts: string[];
  allowNonLocal: boolean;
  allowMutations: boolean;
  environment: QaEnvironment;
}

interface BoundedFetchResponse {
  ok: true;
  status: number;
  finalUrl: string;
  contentType: string;
  body: string;
  headers: Record<string, string>;
}

interface BoundedFetchError {
  ok: false;
  failureClass: string;
  error: string;
}

/**
 * Executes a single bounded HTTP request with redirect-hop SSRF revalidation,
 * request/time/body-size budget enforcement, and method guardrails.
 */
async function executeBoundedHttpRequest(
  rawUrl: string,
  method: string,
  state: HttpBudgetState,
): Promise<BoundedFetchResponse | BoundedFetchError> {
  const methodCheck = validateQaHttpMethod(method, {
    allowMutations: state.allowMutations,
    environment: state.environment,
  });
  if (!methodCheck.ok) {
    return { ok: false, failureClass: "safety_policy_violation", error: methodCheck.error };
  }

  let currentUrl = rawUrl;
  for (let hop = 0; hop <= state.maxRedirects; hop++) {
    if (Date.now() - state.startMs > state.maxDurationMs) {
      return { ok: false, failureClass: "budget_exceeded", error: `QA time budget (${state.maxDurationMs}ms) exceeded.` };
    }
    if (state.requestsUsed >= state.maxRequests) {
      return { ok: false, failureClass: "budget_exceeded", error: `QA request budget (${state.maxRequests}) exceeded.` };
    }

    const urlCheck = validateQaTargetUrl(currentUrl, {
      allowHosts: state.allowHosts,
      allowNonLocal: state.allowNonLocal,
    });
    if (!urlCheck.ok) {
      return { ok: false, failureClass: "safety_policy_violation", error: urlCheck.error };
    }

    state.requestsUsed++;
    const remainingMs = Math.max(500, Math.min(10_000, state.maxDurationMs - (Date.now() - state.startMs)));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);
    let res: Response;
    let body = "";
    try {
      res = await fetch(urlCheck.url.toString(), {
        method: methodCheck.method,
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": "sdd-forge-blackbox-qa/1.0",
          Accept: "application/json, text/html;q=0.9, */*;q=0.5",
        },
      });

      if (res.status >= 300 && res.status < 400) {
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        const loc = res.headers.get("location");
        if (!loc) {
          return {
            ok: true,
            status: res.status,
            finalUrl: urlCheck.url.toString(),
            contentType: res.headers.get("content-type") ?? "",
            body: "",
            headers: Object.fromEntries(res.headers.entries()),
          };
        }
        if (hop === state.maxRedirects) {
          return {
            ok: false,
            failureClass: "redirect_limit",
            error: `Exceeded max redirect hops (${state.maxRedirects})`,
          };
        }
        currentUrl = new URL(loc, urlCheck.url).toString();
        continue;
      }

      // Keep AbortController timeout active throughout streaming body read + cap bytes immediately
      body = await readResponseBodyBounded(res, state.maxArtifactBytes);
    } catch (err) {
      return {
        ok: false,
        failureClass: "network_error",
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }

    return {
      ok: true,
      status: res.status,
      finalUrl: urlCheck.url.toString(),
      contentType: res.headers.get("content-type") ?? "",
      body,
      headers: Object.fromEntries(res.headers.entries()),
    };
  }

  return { ok: false, failureClass: "redirect_limit", error: "Redirect chain did not resolve" };
}

const MAX_OPENAPI_BYTES = 2 * 1024 * 1024;

/**
 * Extracts safe read-only GET routes from an OpenAPI 3.x JSON or YAML document (size-bounded).
 */
export function extractOpenApiGetRoutes(openapiPath: string, maxBytes = MAX_OPENAPI_BYTES): QaApiRouteCheck[] {
  if (!fs.existsSync(openapiPath)) return [];
  const stat = fs.statSync(openapiPath);
  if (!stat.isFile() || stat.size > maxBytes) {
    throw new Error(`OpenAPI spec '${path.basename(openapiPath)}' exceeds max allowed size (${maxBytes} bytes).`);
  }
  const raw = fs.readFileSync(openapiPath, "utf8");
  const doc = openapiPath.endsWith(".json") ? JSON.parse(raw) : Bun.YAML.parse(raw);
  if (!doc || typeof doc !== "object" || !doc.paths || typeof doc.paths !== "object") return [];

  const routes: QaApiRouteCheck[] = [];
  for (const [routePath, pathItem] of Object.entries(doc.paths as Record<string, Record<string, unknown>>)) {
    if (!pathItem || typeof pathItem !== "object") continue;
    // Skip paths with unresolved template variables unless simple static paths
    if (routePath.includes("{") && routePath.includes("}")) continue;
    if (pathItem.get && typeof pathItem.get === "object") {
      const op = pathItem.get as { summary?: string; responses?: Record<string, unknown> };
      const expectedCodes = Object.keys(op.responses ?? {})
        .map((c) => Number(c))
        .filter((n) => Number.isInteger(n) && n >= 200 && n < 500);
      routes.push({
        name: op.summary ? `OpenAPI GET ${routePath} (${op.summary})` : `OpenAPI GET ${routePath}`,
        method: "GET",
        path: routePath,
        expected_status: expectedCodes.length > 0 ? expectedCodes : [200],
      });
    }
  }
  return routes;
}

interface ProbeOutcome {
  passed: boolean;
  failure?: Omit<QaFindingInput, "reproRuns" | "reproPassed">;
}

/**
 * Anti-"bug slop" 2/2 deterministic repro verifier:
 * A passing check costs 1 run. A failing check is re-executed up to `minReproRuns` times;
 * only consistent failures (`reproPassed === 0`) become `verified`, while intermittent
 * failures (`reproPassed > 0`) are quarantined as non-blocking `flaky`.
 */
async function runWithReproConfirmation(
  minReproRuns: number,
  probe: () => Promise<ProbeOutcome>,
): Promise<QaFindingInput | null> {
  const first = await probe();
  if (first.passed || !first.failure) return null;

  let totalRuns = 1;
  let passedCount = 0;
  let latestFailure = first.failure;

  for (let i = 1; i < minReproRuns; i++) {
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
    reproPassed: passedCount,
  };
}

function checkResponseForSensitiveLeaks(body: string, url: string): string | null {
  const secrets = scanContentForSecrets(url, body);
  if (secrets.length > 0) {
    return `Detected leaked secret pattern [${secrets[0].rule}] in HTTP response body`;
  }
  return null;
}

// ============================================================================
// Database-Agnostic Read-Only Data Adapter Layer
// ============================================================================

export interface QaReadOnlyDataAdapter {
  engine: string;
  query(sql: string): Promise<Record<string, unknown>[]>;
  close(): Promise<void> | void;
}

async function createReadOnlyDataAdapter(
  targetRoot: string,
  dataCfg: NonNullable<NonNullable<QaTargetConfig["surfaces"]>["data"]>,
  probe: (name: string) => string | null,
  opts?: {
    allowMcpExec?: boolean;
    allowMcpEnvVars?: string[];
    allowExternalRunners?: boolean;
    dsnEnv?: string;
    allowHosts?: string[];
    allowNonLocal?: boolean;
  },
): Promise<{ ok: true; adapter: QaReadOnlyDataAdapter } | { ok: false; skipped: QaSkippedSurface }> {
  const engine = dataCfg.engine ?? "sqlite";

  if (engine === "sqlite") {
    if (!dataCfg.path) {
      return { ok: false, skipped: { surface: "data", adapter: "sqlite", reason: "No sqlite path configured." } };
    }
    const dbCheck = resolveConfinedRepoPath(targetRoot, dataCfg.path, "surfaces.data.path");
    if (!dbCheck.ok) {
      return { ok: false, skipped: { surface: "data", adapter: "sqlite", reason: dbCheck.error } };
    }
    const dbPath = dbCheck.absPath;
    if (!fs.existsSync(dbPath)) {
      return { ok: false, skipped: { surface: "data", adapter: "sqlite", reason: `SQLite DB not found at '${dataCfg.path}'.` } };
    }
    const db = new Database(dbPath, { readonly: true });
    db.exec("PRAGMA query_only = ON;");
    return {
      ok: true,
      adapter: {
        engine: "sqlite",
        async query(sql: string) {
          const check = validateReadOnlySql(sql);
          if (!check.ok) throw new Error(check.error);
          return db.query(check.normalized).all() as Record<string, unknown>[];
        },
        close() {
          db.close();
        },
      },
    };
  }

  if (engine === "duckdb") {
    if (!opts?.allowExternalRunners) {
      return {
        ok: false,
        skipped: {
          surface: "data",
          adapter: "duckdb",
          reason: "External 'duckdb' CLI runner requires operator CLI flag --allow-external-runners.",
        },
      };
    }
    const bin = probe("duckdb");
    if (!bin) {
      return {
        ok: false,
        skipped: {
          surface: "data",
          adapter: "duckdb",
          reason: "External 'duckdb' CLI not found on PATH (install DuckDB CLI to enable DuckDB/Parquet/Iceberg QA).",
        },
      };
    }
    let dbPath = ":memory:";
    if (dataCfg.path) {
      const dbCheck = resolveConfinedRepoPath(targetRoot, dataCfg.path, "surfaces.data.path");
      if (!dbCheck.ok) {
        return { ok: false, skipped: { surface: "data", adapter: "duckdb", reason: dbCheck.error } };
      }
      dbPath = dbCheck.absPath;
    }
    return {
      ok: true,
      adapter: {
        engine: "duckdb",
        async query(sql: string) {
          const check = validateReadOnlySql(sql);
          if (!check.ok) throw new Error(check.error);
          const args = dbPath === ":memory:" ? ["-json", "-c", check.normalized] : ["-readonly", "-json", dbPath, "-c", check.normalized];
          const proc = Bun.spawnSync([bin, ...args], {
            env: buildMinimalSubprocessEnv(),
            stdout: "pipe",
            stderr: "pipe",
            timeout: 15_000,
          });
          if (proc.exitCode !== 0) {
            throw new Error(new TextDecoder().decode(proc.stderr).trim() || `duckdb exited ${proc.exitCode}`);
          }
          const out = new TextDecoder().decode(proc.stdout).trim();
          return out ? (JSON.parse(out) as Record<string, unknown>[]) : [];
        },
        close() {},
      },
    };
  }

  if (engine === "postgres" || engine === "mysql") {
    // Operator CLI `--dsn-env <VAR>` is required so untrusted repo config cannot silently harvest ambient DATABASE_URL credentials
    const authorizedDsnEnv = opts?.dsnEnv?.trim();
    if (!authorizedDsnEnv) {
      return {
        ok: false,
        skipped: {
          surface: "data",
          adapter: engine,
          reason: dataCfg.dsn_env
            ? `Refused repo config dsn_env '${redactQaText(dataCfg.dsn_env, 40)}': '${engine}' connections require explicit operator CLI flag --dsn-env <VAR> (prevents harvesting ambient DB credentials).`
            : `No operator --dsn-env <VAR> provided for '${engine}' (pass --dsn-env QA_DB_URL using a read-only DB role).`,
        },
      };
    }
    const dsnRes = resolveEnvOnlyDsn(authorizedDsnEnv);
    if (!dsnRes.ok) {
      return { ok: false, skipped: { surface: "data", adapter: engine, reason: dsnRes.error } };
    }
    const hostCheck = validateDsnTargetHost(dsnRes.dsn, {
      allowHosts: opts?.allowHosts ?? [],
      allowNonLocal: Boolean(opts?.allowNonLocal),
    });
    if (!hostCheck.ok) {
      return { ok: false, skipped: { surface: "data", adapter: engine, reason: hostCheck.error } };
    }
    // Use Bun 1.3's native built-in SQL client (zero external npm dependencies)
    const bunGlobal = Bun as unknown as {
      SQL?: new (url: string) => ReadOnlySqlClientLike;
    };
    if (!bunGlobal.SQL) {
      return {
        ok: false,
        skipped: { surface: "data", adapter: engine, reason: "Native Bun.SQL runtime not available in this Bun version." },
      };
    }
    const client = new bunGlobal.SQL(dsnRes.dsn);
    return {
      ok: true,
      adapter: {
        engine,
        async query(sql: string) {
          return executeSqlInReadOnlyTransaction(client, engine, sql);
        },
        async close() {
          await client.close();
        },
      },
    };
  }

  if (engine === "mcp") {
    if (!opts?.allowMcpExec) {
      return {
        ok: false,
        skipped: {
          surface: "data",
          adapter: "mcp",
          reason:
            "MCP command execution from .mcp.json requires operator CLI flag --allow-mcp-exec (repo config cannot self-authorize).",
        },
      };
    }
    const serverName = dataCfg.mcp_server;
    const toolName = dataCfg.mcp_tool;
    if (!serverName || !toolName) {
      return {
        ok: false,
        skipped: {
          surface: "data",
          adapter: "mcp",
          reason: "MCP data engine requires surfaces.data.mcp_server and surfaces.data.mcp_tool.",
        },
      };
    }
    const mcpCheck = resolveConfinedRepoPath(targetRoot, dataCfg.mcp_config ?? ".mcp.json", "surfaces.data.mcp_config");
    if (!mcpCheck.ok) {
      return { ok: false, skipped: { surface: "data", adapter: "mcp", reason: mcpCheck.error } };
    }
    const mcpConfigPath = mcpCheck.absPath;
    let servers: Record<string, McpServerSpec> = {};
    if (fs.existsSync(mcpConfigPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8")) as {
          mcpServers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }>;
        };
        for (const [k, v] of Object.entries(parsed.mcpServers ?? {})) {
          if (v && typeof v.command === "string") {
            servers[k] = {
              command: v.command,
              args: Array.isArray(v.args) ? v.args : [],
              env: v.env,
              allowedEnvExpandVars: opts?.allowMcpEnvVars ?? [],
              cwd: targetRoot,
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
          reason: `MCP server '${serverName}' not found in '${path.relative(targetRoot, mcpConfigPath) || ".mcp.json"}'.`,
        },
      };
    }
    return {
      ok: true,
      adapter: {
        engine: `mcp:${serverName}`,
        async query(sql: string) {
          const check = validateReadOnlySql(sql);
          if (!check.ok) throw new Error(check.error);
          const res = callMcpToolSync(serverDef, toolName, { sql: check.normalized, query: check.normalized });
          if (res.isError) {
            throw new Error(res.text || `MCP tool ${serverName}.${toolName} returned error`);
          }
          try {
            const parsed = JSON.parse(res.text);
            if (Array.isArray(parsed)) return parsed as Record<string, unknown>[];
            if (parsed && Array.isArray(parsed.rows)) return parsed.rows as Record<string, unknown>[];
            return [{ value: parsed }];
          } catch {
            return res.text ? [{ text: res.text }] : [];
          }
        },
        close() {},
      },
    };
  }

  return {
    ok: false,
    skipped: { surface: "data", adapter: String(engine), reason: `Unsupported data engine '${String(engine)}'.` },
  };
}

/**
 * Executes an isolated, bounded, tool-first Black-Box QA run across UI, API, and Data surfaces.
 * Works cleanly in any repository (no `.sdd/` required) and emits schema-validated,
 * redacted, 2/2 repro-verified `qa-findings.json` + `qa-findings.md`.
 */
export async function runBlackBoxQa(options: QaRunOptions): Promise<QaRunResult> {
  const absRoot = path.resolve(options.targetRoot);
  const probe = options.binaryProbe ?? defaultBinaryProbe(absRoot);
  const detected = detectQaEnvironment(absRoot, probe);
  const fileCfg = options.configOverride ?? loadQaTargetConfig(absRoot, options.configPath);

  const explicitEnv = options.explicitEnvironment ?? fileCfg.environment;
  const environment: QaEnvironment = explicitEnv ?? "local";
  const allowHosts = fileCfg.allow_hosts ?? [];
  // Security boundary: privileged opt-ins MUST come from operator CLI/options, NEVER from untrusted repo qa-target.yaml!
  const allowExternalRunners = Boolean(options.allowExternalRunners);
  const allowMcpExec = Boolean(options.allowMcpExec);
  const allowMcpEnvVars = options.allowMcpEnvVars ?? [];
  const allowExternalEvals = Boolean(options.allowExternalEvals);
  const authorizedDsnEnv = options.dsnEnv?.trim() || undefined;
  const allowMutations =
    Boolean(options.allowMutations) &&
    (options.explicitEnvironment === "local" || options.explicitEnvironment === "disposable");
  const isLocalOrDisposableExplicit =
    options.explicitEnvironment === "local" || options.explicitEnvironment === "disposable";
  const recordVideo = Boolean(options.recordVideo) && isLocalOrDisposableExplicit;
  const recordTrace = Boolean(options.recordTrace) && isLocalOrDisposableExplicit;
  const recordEvidence = recordVideo || recordTrace;
  const minReproRuns = Math.max(1, Math.min(5, fileCfg.min_repro_runs ?? 2));
  const budgets = {
    maxRequests: Math.max(1, fileCfg.budgets?.max_requests ?? 50),
    maxDurationMs: Math.max(1_000, fileCfg.budgets?.max_duration_ms ?? 60_000),
    maxArtifactBytes: Math.max(1024, fileCfg.budgets?.max_artifact_bytes ?? 262_144),
    maxRedirects: Math.max(0, fileCfg.budgets?.max_redirects ?? 3),
  };

  const httpState: HttpBudgetState = {
    requestsUsed: 0,
    maxRequests: budgets.maxRequests,
    startMs: Date.now(),
    maxDurationMs: budgets.maxDurationMs,
    maxArtifactBytes: budgets.maxArtifactBytes,
    maxRedirects: budgets.maxRedirects,
    allowHosts,
    allowNonLocal: Boolean(options.allowNonLocal),
    allowMutations,
    environment,
  };

  const rawFindings: QaFindingInput[] = [];
  const surfacesEvaluated: QaSurface[] = [];
  const skippedSurfaces: QaSkippedSurface[] = [];

  // Record explicit fail-closed notices if untrusted repo config attempted to self-authorize privileged opt-ins
  if (fileCfg.allow_mutations && !allowMutations) {
    skippedSurfaces.push({
      surface: "policy",
      adapter: "security_fence",
      reason:
        "Ignored repo config 'allow_mutations: true': mutations require explicit operator CLI flags (--allow-mutations --env local|disposable).",
    });
  }
  if (fileCfg.allow_external_runners && !allowExternalRunners) {
    skippedSurfaces.push({
      surface: "policy",
      adapter: "security_fence",
      reason:
        "Ignored repo config 'allow_external_runners: true': external runners require explicit operator CLI flag (--allow-external-runners).",
    });
  }
  if (fileCfg.allow_mcp_exec && !allowMcpExec) {
    skippedSurfaces.push({
      surface: "policy",
      adapter: "security_fence",
      reason:
        "Ignored repo config 'allow_mcp_exec: true': MCP command execution requires explicit operator CLI flag (--allow-mcp-exec).",
    });
  }
  if (fileCfg.surfaces?.ai?.allow_external_evals && !allowExternalEvals) {
    skippedSurfaces.push({
      surface: "policy",
      adapter: "security_fence",
      reason:
        "Ignored repo config 'surfaces.ai.allow_external_evals: true': external AI evals require explicit operator CLI flag (--allow-external-evals).",
    });
  }
  if ((fileCfg.record_video || fileCfg.record_trace) && !recordEvidence) {
    skippedSurfaces.push({
      surface: "policy",
      adapter: "security_fence",
      reason:
        "Ignored repo config 'record_video'/'record_trace': failure recording requires explicit operator CLI flags (--record-video or --record-trace AND --env local|disposable).",
    });
  }
  if ((options.recordVideo || options.recordTrace) && !recordEvidence) {
    skippedSurfaces.push({
      surface: "policy",
      adapter: "security_fence",
      reason:
        "Refused failure evidence recording without explicit operator --env local|disposable (always blocked on staging/production).",
    });
  }

  // Pre-resolve report directory when evidence recording or report writing is enabled so Playwright `.pending/` stays confined inside `<reportDir>/evidence/.pending/`
  const defaultReportDir = detected.isSddProject ? ".sdd/audit/qa" : ".qa-reports";
  let resolvedReportRootAbs: string | undefined;
  let playwrightPendingDirAbs: string | undefined;
  if (options.writeReports !== false || recordEvidence) {
    const preCheck = resolveConfinedRepoPath(
      absRoot,
      options.outDir ?? defaultReportDir,
      options.outDir ? "--out" : "output.dir",
    );
    if (!preCheck.ok) {
      throw new Error(preCheck.error);
    }
    if (preCheck.absPath === absRoot) {
      throw new Error(
        `Refused ${options.outDir ? "--out" : "output.dir"} '${redactQaText(options.outDir ?? defaultReportDir, 80)}': report directory must be a dedicated subdirectory inside target repository (cannot be repository root).`,
      );
    }
    resolvedReportRootAbs = preCheck.absPath;
    if (recordEvidence) {
      ensureSelfGitignoredEvidenceDir(resolvedReportRootAbs);
    }
  }
  const requirements =
    fileCfg.requirements && fileCfg.requirements.length > 0
      ? fileCfg.requirements
      : detected.detectedFiles.requirements;

  const toolsDetected: Record<string, boolean> = {
    bun_http: true,
    bun_ui_http: true,
    bun_sqlite: true,
    odcs_reconciler: true,
    mcp_readonly: true,
    semantic_parser: true,
    ai_eval: true,
  };
  for (const [name, info] of Object.entries(detected.tools.external)) {
    toolsDetected[name] = info.installed;
  }

  // --------------------------------------------------------------------------
  // 1. API SURFACE (OpenAPI / Explicit Routes + Optional Schemathesis / Hurl)
  // --------------------------------------------------------------------------
  const apiCfg = fileCfg.surfaces?.api;
  if (apiCfg?.base_url) {
    surfacesEvaluated.push("api");
    const baseCheck = validateQaTargetUrl(apiCfg.base_url, {
      allowHosts,
      allowNonLocal: Boolean(options.allowNonLocal),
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
        repro: { kind: "http", summary: `Target URL blocked: ${baseCheck.error}`, url: apiCfg.base_url },
      });
    } else {
      let openapiFile: string | undefined;
      const rawOpenApi = apiCfg.openapi ?? detected.detectedFiles.openapi[0];
      if (rawOpenApi) {
        const oaCheck = resolveConfinedRepoPath(absRoot, rawOpenApi, "surfaces.api.openapi");
        if (!oaCheck.ok) {
          rawFindings.push({
            severity: "high",
            surface: "api",
            adapter: "bun_http",
            failureClass: "path_escape_blocked",
            title: `OpenAPI path rejected: ${redactQaText(rawOpenApi, 80)}`,
            target: rawOpenApi,
            expected: "surfaces.api.openapi confined inside target repository without symlinks",
            actual: oaCheck.error,
            reproRuns: minReproRuns,
            reproPassed: 0,
            repro: { kind: "http", summary: `Confine '${rawOpenApi}' inside target repository` },
          });
        } else {
          openapiFile = oaCheck.absPath;
        }
      }
      let openApiRoutes: QaApiRouteCheck[] = [];
      if (openapiFile) {
        try {
          openApiRoutes = extractOpenApiGetRoutes(openapiFile);
        } catch (err) {
          skippedSurfaces.push({
            surface: "api",
            adapter: "openapi",
            reason: err instanceof Error ? err.message : String(err),
          });
          openapiFile = undefined;
        }
      }
      const explicitRoutes = apiCfg.routes ?? [];
      const allRoutes: QaApiRouteCheck[] = [
        ...explicitRoutes,
        ...openApiRoutes.filter((r) => !explicitRoutes.some((e) => e.path === r.path && (e.method ?? "GET") === (r.method ?? "GET"))),
      ];

      for (const route of allRoutes) {
        const method = (route.method ?? "GET").toUpperCase();
        const fullUrl = new URL(route.path, baseCheck.url).toString();
        const expectedStatuses = Array.isArray(route.expected_status)
          ? route.expected_status
          : route.expected_status
            ? [route.expected_status]
            : null;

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
                repro: { kind: "http", method, url: fullUrl, summary: `${method} ${sanitizeQaUrl(fullUrl)}` },
              },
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
                evidence: [`status=${res.status}`, `body=${redactQaText(res.body, 220)}`],
              },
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
                evidence: [`body=${redactQaText(res.body, 200)}`],
              },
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
                evidence: [`redacted_snippet=${redactQaText(res.body, 200)}`],
              },
            };
          }

          if (route.expect_json_keys && route.expect_json_keys.length > 0) {
            try {
              const parsed = JSON.parse(res.body) as Record<string, unknown>;
              const missing = route.expect_json_keys.filter((k) => !(parsed && typeof parsed === "object" && k in parsed));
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
                    evidence: [`body=${redactQaText(res.body, 200)}`],
                  },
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
                  repro: { kind: "http", method, url: fullUrl, summary: `curl -s '${sanitizeQaUrl(fullUrl)}'` },
                },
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
                    evidence: [`snippet=${redactQaText(res.body, 180)}`],
                  },
                };
              }
            }
          }

          return { passed: true };
        });

        if (finding) rawFindings.push(finding);
      }

      // Optional external tool: Schemathesis (requires operator CLI --allow-external-runners + PATH binary)
      if (openapiFile && apiCfg.use_schemathesis !== false) {
        const schBin = probe("schemathesis");
        if (!allowExternalRunners) {
          skippedSurfaces.push({
            surface: "api",
            adapter: "schemathesis",
            reason:
              "External 'schemathesis' CLI runner requires operator CLI flag --allow-external-runners (built-in Bun OpenAPI route probes still ran).",
          });
        } else if (!schBin) {
          skippedSurfaces.push({
            surface: "api",
            adapter: "schemathesis",
            reason: "External 'schemathesis' not found on PATH (built-in Bun OpenAPI route probes still ran).",
          });
        } else if (isLoopbackHostname(baseCheck.url.hostname) || options.allowNonLocal) {
          const finding = await runWithReproConfirmation(minReproRuns, async () => {
            const proc = Bun.spawnSync(
              [schBin, "run", openapiFile, "--url", baseCheck.url.toString(), "--max-examples", "10", "--method", "GET"],
              {
                cwd: absRoot,
                env: buildMinimalSubprocessEnv(),
                stdout: "pipe",
                stderr: "pipe",
                timeout: Math.min(30_000, budgets.maxDurationMs),
              },
            );
            if (proc.exitCode === 0) return { passed: true };
            const out = new TextDecoder().decode(proc.stdout) + "\n" + new TextDecoder().decode(proc.stderr);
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
                  summary: `schemathesis run '${path.relative(absRoot, openapiFile)}' --url '${sanitizeQaUrl(baseCheck.url.toString())}' --method GET`,
                },
                evidence: [redactQaText(out, 260)],
              },
            };
          });
          if (finding) rawFindings.push(finding);
        }
      }

      // Optional external tool: Hurl (fail-closed executable runner: requires opt-in + local/disposable + path confinement + static URL/method pre-scan + minimal env)
      if (apiCfg.hurl_dir) {
        const hurlBin = probe("hurl");
        const hurlConfined = resolveConfinedRepoPath(absRoot, apiCfg.hurl_dir, "surfaces.api.hurl_dir");
        if (!hurlConfined.ok) {
          rawFindings.push({
            severity: "high",
            surface: "api",
            adapter: "hurl",
            failureClass: "path_escape_blocked",
            title: `Hurl directory rejected: ${apiCfg.hurl_dir}`,
            target: apiCfg.hurl_dir,
            expected: "surfaces.api.hurl_dir confined inside target repository",
            actual: hurlConfined.error,
            reproRuns: minReproRuns,
            reproPassed: 0,
            repro: { kind: "hurl", summary: `Confine '${apiCfg.hurl_dir}' inside target repository` },
          });
        } else if (!allowExternalRunners || (environment !== "local" && environment !== "disposable")) {
          skippedSurfaces.push({
            surface: "api",
            adapter: "hurl",
            reason:
              "Hurl runner requires operator CLI flag --allow-external-runners AND environment: local|disposable (repo config cannot self-authorize).",
          });
        } else if (!hurlBin) {
          skippedSurfaces.push({
            surface: "api",
            adapter: "hurl",
            reason: "External 'hurl' not found on PATH; skipped Hurl scenario directory.",
          });
        } else if (fs.existsSync(hurlConfined.absPath)) {
          const hurlSafety = auditHurlDirectorySafety(hurlConfined.absPath, {
            allowHosts,
            allowNonLocal: Boolean(options.allowNonLocal),
            allowMutations,
            environment,
          });
          if (!hurlSafety.ok) {
            rawFindings.push({
              severity: "high",
              surface: "api",
              adapter: "hurl",
              failureClass: "safety_policy_violation",
              title: `Hurl suite '${apiCfg.hurl_dir}' blocked by host/mutation/redirect policy`,
              target: apiCfg.hurl_dir,
              expected: "All Hurl requests comply with loopback/allow_hosts, HTTP method, and zero-redirect policies",
              actual: hurlSafety.error,
              reproRuns: minReproRuns,
              reproPassed: 0,
              repro: { kind: "hurl", summary: `Audit Hurl requests in '${apiCfg.hurl_dir}'` },
            });
          } else {
            const finding = await runWithReproConfirmation(minReproRuns, async () => {
              // Enforce --max-redirs 0 so Hurl never follows unvalidated redirects
              const proc = Bun.spawnSync([hurlBin, "--test", "--max-redirs", "0", hurlConfined.absPath], {
                cwd: absRoot,
                env: buildMinimalSubprocessEnv(),
                stdout: "pipe",
                stderr: "pipe",
                timeout: Math.min(30_000, budgets.maxDurationMs),
              });
              if (proc.exitCode === 0) return { passed: true };
              const out = new TextDecoder().decode(proc.stdout) + "\n" + new TextDecoder().decode(proc.stderr);
              return {
                passed: false,
                failure: {
                  severity: "high",
                  surface: "api",
                  adapter: "hurl",
                  failureClass: "hurl_scenario_failure",
                  title: `Hurl API scenarios failed (exit ${proc.exitCode})`,
                  target: apiCfg.hurl_dir!,
                  expected: "All Hurl scenario assertions pass",
                  actual: redactQaText(out, 260),
                  repro: { kind: "hurl", summary: `hurl --test '${apiCfg.hurl_dir}'` },
                  evidence: [redactQaText(out, 260)],
                },
              };
            });
            if (finding) rawFindings.push(finding);
          }
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // 2. UI SURFACE (Zero-Dep HTML/Asset Smoke + Optional Playwright CLI)
  // --------------------------------------------------------------------------
  const uiCfg = fileCfg.surfaces?.ui;
  if (uiCfg?.url) {
    surfacesEvaluated.push("ui");
    const uiBaseCheck = validateQaTargetUrl(uiCfg.url, {
      allowHosts,
      allowNonLocal: Boolean(options.allowNonLocal),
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
        repro: { kind: "ui_http", summary: `Target URL blocked: ${uiBaseCheck.error}`, url: uiCfg.url },
      });
    } else {
      const uiTargets =
        uiCfg.routes && uiCfg.routes.length > 0
          ? uiCfg.routes.map((r) => ({ label: r, url: new URL(r, uiBaseCheck.url).toString() }))
          : [{ label: uiBaseCheck.url.pathname || "/", url: uiBaseCheck.url.toString() }];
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
                repro: { kind: "ui_http", method: "GET", url: pageUrl, summary: `GET ${sanitizeQaUrl(pageUrl)}` },
              },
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
                evidence: [`body=${redactQaText(res.body, 180)}`],
              },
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
                repro: { kind: "ui_http", method: "GET", url: pageUrl, summary: `GET ${sanitizeQaUrl(pageUrl)}` },
              },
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
                  repro: { kind: "ui_http", method: "GET", url: pageUrl, summary: `GET ${sanitizeQaUrl(pageUrl)}` },
                },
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
                  repro: { kind: "ui_http", method: "GET", url: pageUrl, summary: `GET ${sanitizeQaUrl(pageUrl)}` },
                },
              };
            }
          }
          // Check same-origin static <script src="..."> and <link rel="stylesheet" href="..."> links
          const assetMatches = [...res.body.matchAll(/(?:src|href)=["'](\/[^"'\s?#]+)["']/gi)].slice(0, 6);
          for (const m of assetMatches) {
            const assetPath = m[1];
            if (!/\.(js|css|mjs|svg|png|json)$/i.test(assetPath)) continue;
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
                  repro: { kind: "ui_http", method: "HEAD", url: assetUrl, summary: `HEAD ${sanitizeQaUrl(assetUrl)}` },
                },
              };
            }
          }
          return { passed: true };
        });
        if (finding) rawFindings.push(finding);
      }

      // Optional external tool: Playwright CLI (fail-closed executable runner: requires opt-in + local/disposable + path confinement + minimal env)
      if (uiCfg.playwright_spec) {
        const usePlaywrightSandbox = options.sandboxMode === "docker" || options.sandboxMode === "podman";
        const pwBin = usePlaywrightSandbox ? "playwright" : probe("playwright");
        const specConfined = resolveConfinedRepoPath(absRoot, uiCfg.playwright_spec, "surfaces.ui.playwright_spec");
        if (!specConfined.ok) {
          rawFindings.push({
            severity: "high",
            surface: "ui",
            adapter: "playwright",
            failureClass: "path_escape_blocked",
            title: `Playwright spec path rejected: ${uiCfg.playwright_spec}`,
            target: uiCfg.playwright_spec,
            expected: "surfaces.ui.playwright_spec confined inside target repository",
            actual: specConfined.error,
            reproRuns: minReproRuns,
            reproPassed: 0,
            repro: { kind: "playwright", summary: `Confine '${uiCfg.playwright_spec}' inside target repository` },
          });
        } else if (!pwBin) {
          skippedSurfaces.push({
            surface: "ui",
            adapter: "playwright",
            reason: "External 'playwright' binary not found on PATH/node_modules/.bin (zero-dep UI HTTP/asset checks still ran).",
          });
        } else if (!allowExternalRunners || (environment !== "local" && environment !== "disposable")) {
          skippedSurfaces.push({
            surface: "ui",
            adapter: "playwright",
            reason:
              "Playwright execution runs trusted test code and requires operator CLI flag --allow-external-runners AND environment: local|disposable (repo config cannot self-authorize).",
          });
        } else if (fs.existsSync(specConfined.absPath)) {
          let pwRunIdx = 0;
          let latestFailedPendingDir: string | undefined;
          const finding = await runWithReproConfirmation(minReproRuns, async () => {
            pwRunIdx++;
            let cmd = [pwBin, "test", specConfined.absPath, "--reporter=line"];
            let runPendingDir: string | undefined;
            if (recordEvidence && resolvedReportRootAbs) {
              runPendingDir = path.join(resolvedReportRootAbs, "evidence", ".pending", `pw-run-${pwRunIdx}`);
              cmd = preparePlaywrightRecordingInvocation(pwBin, specConfined.absPath, runPendingDir, {
                recordTrace,
                recordVideo,
              });
            }
            const qaBaseEnv = {
              QA_BASE_URL: uiBaseCheck.url.toString(),
              QA_ALLOWED_HOSTS: [
                ...new Set(["127.0.0.1", "localhost", "::1", ...(options.allowNonLocal ? allowHosts : [])]),
              ].join(","),
              QA_ALLOW_MUTATIONS: allowMutations ? "true" : "false",
            };

            let proc: ReturnType<typeof Bun.spawnSync>;
            if (usePlaywrightSandbox) {
              const targetPort = uiBaseCheck.url.port
                ? Number(uiBaseCheck.url.port)
                : uiBaseCheck.url.protocol === "https:"
                  ? 443
                  : 80;
              const relSpec = path.relative(absRoot, specConfined.absPath).replaceAll("\\", "/");
              const containerSpec = `/work/${relSpec}`;
              const containerCmd = [
                "npx",
                "--no-install",
                "playwright",
                "test",
                containerSpec,
                "--reporter=line",
                "--retries=0",
                ...(runPendingDir
                  ? ["--output=/tmp/pw-out", ...(recordTrace || recordVideo ? ["--trace=retain-on-failure"] : [])]
                  : []),
              ];
              if (runPendingDir) fs.mkdirSync(runPendingDir, { recursive: true });
              const hostAlias = options.sandboxMode === "podman" ? "host.containers.internal" : "host.docker.internal";
              const containerBaseUrl = isLoopbackHostname(uiBaseCheck.url.hostname)
                ? uiBaseCheck.url.toString().replace(uiBaseCheck.url.hostname, hostAlias)
                : uiBaseCheck.url.toString();
              const sbx = await prepareContainerSandboxInvocation({
                engine: options.sandboxMode as "docker" | "podman",
                runtime: options.sandboxRuntime,
                provider: "playwright",
                image: options.sandboxImage,
                workDir: absRoot,
                workDirReadOnly: true,
                extraMounts: runPendingDir
                  ? [{ hostPath: runPendingDir, containerPath: "/tmp/pw-out", readOnly: false }]
                  : [],
                allowLoopbackPorts: isLoopbackHostname(uiBaseCheck.url.hostname) ? [targetPort] : [],
                allowDomains: options.allowNonLocal ? allowHosts : [],
                commandArgs: containerCmd,
                extraEnv: { ...qaBaseEnv, QA_BASE_URL: containerBaseUrl },
                auditLogPath: resolvedReportRootAbs ? path.join(resolvedReportRootAbs, "egress.jsonl") : undefined,
              });
              try {
                proc = Bun.spawnSync(sbx.args, {
                  cwd: absRoot,
                  env: buildMinimalSubprocessEnv(),
                  stdout: "pipe",
                  stderr: "pipe",
                  timeout: Math.min(60_000, budgets.maxDurationMs),
                });
                if (proc.exitCode !== 0 && proc.signalCode) {
                  await forceRemoveSandboxContainer(sbx.engine, sbx.containerName);
                }
              } finally {
                await sbx.cleanup();
              }
            } else {
              proc = Bun.spawnSync(cmd, {
                cwd: absRoot,
                env: buildMinimalSubprocessEnv(qaBaseEnv),
                stdout: "pipe",
                stderr: "pipe",
                timeout: Math.min(45_000, budgets.maxDurationMs),
              });
            }
            if (proc.exitCode === 0) {
              if (runPendingDir && fs.existsSync(runPendingDir)) {
                fs.rmSync(runPendingDir, { recursive: true, force: true });
              }
              return { passed: true };
            }
            if (latestFailedPendingDir && latestFailedPendingDir !== runPendingDir && fs.existsSync(latestFailedPendingDir)) {
              fs.rmSync(latestFailedPendingDir, { recursive: true, force: true });
            }
            latestFailedPendingDir = runPendingDir;
            const out = new TextDecoder().decode(proc.stdout) + "\n" + new TextDecoder().decode(proc.stderr);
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
                  summary: `playwright test '${uiCfg.playwright_spec}'`,
                },
                evidence: [redactQaText(out, 260)],
              },
            };
          });
          if (finding) {
            if (finding.reproPassed === 0 && latestFailedPendingDir) {
              playwrightPendingDirAbs = latestFailedPendingDir;
            } else if (latestFailedPendingDir && fs.existsSync(latestFailedPendingDir)) {
              fs.rmSync(latestFailedPendingDir, { recursive: true, force: true });
            }
            rawFindings.push(finding);
          } else if (latestFailedPendingDir && fs.existsSync(latestFailedPendingDir)) {
            fs.rmSync(latestFailedPendingDir, { recursive: true, force: true });
          }
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // 3. DATA SURFACE (Database-Agnostic) + Shared Read-Only Adapter for Semantic/AI Reconciliation
  // --------------------------------------------------------------------------
  const dataCfg = fileCfg.surfaces?.data;
  let sharedDataAdapter: QaReadOnlyDataAdapter | undefined;

  try {
    if (dataCfg && (dataCfg.path || dataCfg.dsn_env || dataCfg.mcp_server || dataCfg.odcs)) {
      surfacesEvaluated.push("data");
      const adapterRes = await createReadOnlyDataAdapter(absRoot, dataCfg, probe, {
        allowMcpExec,
        allowMcpEnvVars,
        allowExternalRunners,
        dsnEnv: authorizedDsnEnv,
        allowHosts,
        allowNonLocal: Boolean(options.allowNonLocal),
      });
      if (!adapterRes.ok) {
        skippedSurfaces.push(adapterRes.skipped);
      } else {
        sharedDataAdapter = adapterRes.adapter;
        const adapter = sharedDataAdapter;
        // 3a. ODCS contract reconciliation. A contract that is not checked is reported, never silently ignored.
        const skipContract = (reason: string) =>
          skippedSurfaces.push({ surface: "data", adapter: "odcs_reconciler", reason });
        if (dataCfg.odcs && (adapter.engine !== "sqlite" || !dataCfg.path)) {
          skipContract(
            `Contract '${dataCfg.odcs}' was not checked: built-in contract checks need a SQLite file, and the engine is '${adapter.engine}'. Use 'datacontract test' or SQL assertions in 'queries'.`,
          );
        } else if (dataCfg.odcs && dataCfg.path) {
          const odcsCheck = resolveConfinedRepoPath(absRoot, dataCfg.odcs, "surfaces.data.odcs");
          const dbCheck = resolveConfinedRepoPath(absRoot, dataCfg.path, "surfaces.data.path");
          if (odcsCheck.ok && dbCheck.ok && fs.existsSync(odcsCheck.absPath)) {
            const recon = reconcileOdcsContractAgainstSqlite(absRoot, odcsCheck.absPath, {
              dbPath: dbCheck.absPath,
              writeAudit: false,
            });
            for (const reason of recon.notEvaluated) skipContract(reason);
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
                  summary: `Reconcile SQLite DB '${dataCfg.path}' against ODCS contract '${dataCfg.odcs}'`,
                },
                evidence: [errMsg],
              });
            }
            for (const qc of recon.qualityChecks) {
              if (!qc.ok) {
                const detailText = qc.detail ?? `observed=${String(qc.observed)}, expected=${qc.expected}`;
                rawFindings.push({
                  severity: qc.severity === "error" ? "high" : "medium",
                  surface: "data",
                  adapter: "odcs_reconciler",
                  failureClass: "odcs_quality_violation",
                  title: `ODCS quality check failed: ${qc.label} (${qc.ruleType})`,
                  target: `${dataCfg.path} (${dataCfg.odcs})`,
                  expected: qc.expected,
                  actual: detailText,
                  reproRuns: minReproRuns,
                  reproPassed: 0,
                  repro: {
                    kind: "odcs",
                    summary: `Reconcile SQLite DB '${dataCfg.path}' against ODCS contract '${dataCfg.odcs}'`,
                  },
                  evidence: [detailText],
                });
              }
            }
          } else {
            skipContract(
              `Contract '${dataCfg.odcs}' was not checked: ${!odcsCheck.ok ? odcsCheck.error : !dbCheck.ok ? dbCheck.error : "The file does not exist."}`,
            );
          }
        }

        // 3b. User-declared read-only SQL assertions (works on ANY supported DB engine!)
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
              repro: { kind: "sql_readonly", sql: q.sql, summary: `Blocked non-readonly SQL in '${q.name}'` },
            });
            continue;
          }

          const finding = await runWithReproConfirmation(minReproRuns, async () => {
            let rows: Record<string, unknown>[];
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
                  repro: { kind: "sql_readonly", sql: sqlCheck.normalized, summary: `Run read-only query '${q.name}' on ${adapter.engine}` },
                },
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
                  evidence: [redactQaText(JSON.stringify(redactSensitiveObject(rows.slice(0, 3))), 240)],
                },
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
                  repro: { kind: "sql_readonly", sql: sqlCheck.normalized, summary: `Execute '${q.name}' on ${adapter.engine}` },
                },
              };
            }

            // Check sampled values for raw PII email leakage when mart/output tables are queried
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
                  evidence: [redactQaText(JSON.stringify(redactSensitiveObject(rows.slice(0, 3))), 200)],
                },
              };
            }

            return { passed: true };
          });

          if (finding) rawFindings.push(finding);
        }
      }
    }

    // --------------------------------------------------------------------------
    // 4. SEMANTIC / ENTERPRISE CONTEXT LAYER SURFACE (IMP-023)
    // --------------------------------------------------------------------------
    const semCfg = fileCfg.surfaces?.semantic;
    if (semCfg && ((semCfg.models && semCfg.models.length > 0) || (semCfg.metric_checks && semCfg.metric_checks.length > 0))) {
      surfacesEvaluated.push("semantic");
      const semRes = await runSemanticQaSurface({
        targetRoot: absRoot,
        config: semCfg,
        minReproRuns,
        maxDurationMs: budgets.maxDurationMs,
        allowMcpExec,
        allowMcpEnvVars,
        allowExternalRunners,
        binaryProbe: probe,
        validateUrl: (rawUrl) =>
          validateQaTargetUrl(rawUrl, { allowHosts, allowNonLocal: Boolean(options.allowNonLocal) }),
        fetchGet: async (url) => {
          const r = await executeBoundedHttpRequest(url, "GET", httpState);
          return r.ok ? { ok: true, status: r.status, body: r.body } : r;
        },
        validateSql: validateReadOnlySql,
        queryData: sharedDataAdapter ? (sql) => sharedDataAdapter!.query(sql) : undefined,
      });
      rawFindings.push(...semRes.findings);
      skippedSurfaces.push(...semRes.skipped);
    }

    // --------------------------------------------------------------------------
    // 5. AI PRODUCTS BEHAVIORAL & SAFETY SURFACE (IMP-024)
    // --------------------------------------------------------------------------
    const aiCfg = fileCfg.surfaces?.ai;
    if (
      aiCfg &&
      (aiCfg.endpoint_url ||
        aiCfg.import_results_jsonl ||
        aiCfg.promptfoo_config ||
        aiCfg.pytest_suite ||
        (aiCfg.cases && aiCfg.cases.length > 0) ||
        aiCfg.cases_jsonl)
    ) {
      surfacesEvaluated.push("ai");
      const aiRes = await runAiQaSurface({
        targetRoot: absRoot,
        environment,
        config: aiCfg,
        allowLiveAiPost: allowMutations,
        allowExternalEvals,
        minReproRuns,
        maxDurationMs: budgets.maxDurationMs,
        maxRequests: Math.max(1, budgets.maxRequests - httpState.requestsUsed),
        maxArtifactBytes: budgets.maxArtifactBytes,
        maxRedirects: budgets.maxRedirects,
        binaryProbe: probe,
        validateUrl: (rawUrl) =>
          validateQaTargetUrl(rawUrl, { allowHosts, allowNonLocal: Boolean(options.allowNonLocal) }),
        validateSql: validateReadOnlySql,
        queryData: sharedDataAdapter ? (sql) => sharedDataAdapter!.query(sql) : undefined,
      });
      httpState.requestsUsed += aiRes.requestsUsed;
      rawFindings.push(...aiRes.findings);
      skippedSurfaces.push(...aiRes.skipped);
    }
  } finally {
    if (sharedDataAdapter) {
      await sharedDataAdapter.close();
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
    ...(recordEvidence
      ? {
          evidencePolicy: {
            recorded: true,
            disclaimer: EVIDENCE_PRIVACY_DISCLAIMER,
          },
        }
      : {}),
    budgetUsage: {
      requestsUsed: httpState.requestsUsed,
      maxRequests: budgets.maxRequests,
      durationMs: Math.max(0, Date.now() - httpState.startMs),
      maxDurationMs: budgets.maxDurationMs,
    },
  });

  // Retain-on-failure evidence promotion for `verified` (2/2) findings ONLY when operator enabled recording
  if (recordEvidence && resolvedReportRootAbs) {
    const quota = createEvidenceQuotaState();
    const runTag = `run-${Date.now()}`;
    const verifiedFindings = report.findings.filter((f) => f.status === "verified");
    if (verifiedFindings.length > 0) {
      const evidenceRoot = ensureSelfGitignoredEvidenceDir(resolvedReportRootAbs, { cleanPending: false });
      for (const vf of verifiedFindings) {
        const arts = writeVerifiedQaFindingReplay(resolvedReportRootAbs, runTag, vf, quota);
        if (vf.adapter === "playwright" && playwrightPendingDirAbs) {
          arts.push(...promotePlaywrightArtifacts(resolvedReportRootAbs, playwrightPendingDirAbs, runTag, vf.id, quota));
          playwrightPendingDirAbs = undefined;
        }
        if (arts.length > 0) {
          vf.artifacts = [...(vf.artifacts ?? []), ...arts].slice(0, 8);
        }
      }
      pruneEvidenceDirectory(evidenceRoot);
    } else if (playwrightPendingDirAbs && fs.existsSync(playwrightPendingDirAbs)) {
      fs.rmSync(playwrightPendingDirAbs, { recursive: true, force: true });
    }
    const pendingRoot = path.join(resolvedReportRootAbs, "evidence", ".pending");
    if (fs.existsSync(pendingRoot)) {
      fs.rmSync(pendingRoot, { recursive: true, force: true });
    }
  }

  let jsonPath: string | undefined;
  let mdPath: string | undefined;
  if (options.writeReports !== false) {
    const reportRootAbs = resolvedReportRootAbs!;
    const reportRootRel = path.relative(absRoot, reportRootAbs) || ".";

    const confineToReportRoot = (candidate: string, label: string): string => {
      // First enforce repo-root + symlink confinement (preserving clear repo-escape & symlink errors)
      const repoCheck = resolveConfinedRepoPath(absRoot, candidate, label);
      if (!repoCheck.ok) {
        throw new Error(repoCheck.error);
      }
      // Second enforce report-directory confinement so untrusted repo config can NEVER overwrite source/config files
      if (repoCheck.absPath !== reportRootAbs && !repoCheck.absPath.startsWith(reportRootAbs + path.sep)) {
        throw new Error(
          `Refused ${label} '${redactQaText(candidate, 100)}': config output path must stay inside report directory '${reportRootRel}' (cannot overwrite repository source/config files).`,
        );
      }
      return repoCheck.absPath;
    };

    // If operator passed `--out`, ignore repo `output.dir`; otherwise confine repo `output.dir` inside the default report root
    const effectiveOutDir =
      !options.outDir && fileCfg.output?.dir
        ? confineToReportRoot(fileCfg.output.dir, "output.dir")
        : reportRootAbs;

    jsonPath = fileCfg.output?.json_path
      ? confineToReportRoot(fileCfg.output.json_path, "output.json_path")
      : confineToReportRoot(path.join(effectiveOutDir, "qa-findings.json"), "output.json_path");
    mdPath = fileCfg.output?.md_path
      ? confineToReportRoot(fileCfg.output.md_path, "output.md_path")
      : confineToReportRoot(path.join(effectiveOutDir, "qa-findings.md"), "output.md_path");

    fs.mkdirSync(reportRootAbs, { recursive: true });
    fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
    fs.mkdirSync(path.dirname(mdPath), { recursive: true });
    // Re-verify parent realpath stays inside report root + leaf is not a symlink right before writing
    const reportRootReal = fs.realpathSync(reportRootAbs);
    for (const targetFile of [jsonPath, mdPath]) {
      const parentReal = fs.realpathSync(path.dirname(targetFile));
      if (parentReal !== reportRootReal && !parentReal.startsWith(reportRootReal + path.sep)) {
        throw new Error(`Refused report write: parent directory resolves outside report directory '${reportRootRel}'.`);
      }
      try {
        if (fs.lstatSync(targetFile).isSymbolicLink()) {
          throw new Error(`Refused report write: target '${path.basename(targetFile)}' is a symlink.`);
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Refused report write:")) throw err;
      }
    }
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    fs.writeFileSync(mdPath, renderQaFindingsMarkdown(report) + "\n", "utf8");
  }

  return { report, jsonPath, mdPath };
}
