#!/usr/bin/env bun
/**
 * Local zero-MCP implementation of Stage 6 /sdd-reconcile (Data Engineering Pack).
 * Executes all 6 live checks directly against materialized mart_customer_orders_daily
 * rows in READ-ONLY mode, measures per-partition SLA timings on a scratch copy,
 * reports D-04/REQ-13 source freshness maxima & pipeline duration, and appends
 * verifiable evidence to .sdd/audit/customer-orders-local.tsv on both PASS and FAIL runs.
 */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");
const DB_PATH = process.env.SDD_DB_PATH ?? path.join(PROJECT_ROOT, "data/warehouse.sqlite");
const AUDIT_PATH = path.join(PROJECT_ROOT, ".sdd/audit/customer-orders-local.tsv");
const RUN_DATE = process.env.RUN_DATE_UTC ?? "2026-12-09";
const SLA_CEILING_MS = 300_000;
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const requestedSlaMs = Number(process.env.SLA_MAX_MS ?? SLA_CEILING_MS);
const SLA_MAX_MS =
  Number.isFinite(requestedSlaMs) && requestedSlaMs > 0 ? Math.min(requestedSlaMs, SLA_CEILING_MS) : SLA_CEILING_MS;

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE_REGEX = /\+\d[\d\s().-]{6,}\d|\(\d{3}\)\s*\d{3}[-.\s]?\d{4}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/;

interface PartitionTiming {
  date: string;
  durationMs: number;
}

interface FreshnessMetrics {
  maxOrderDateUtc: string | null;
  maxCustomerUpdatedAt: string | null;
  pipelineDurationMs: number;
  rawOrdersLoadLatency: "not_measurable";
  warnings: string[];
}

interface ReconcileCheck {
  name: string;
  passed: boolean;
  observed: string;
}

interface ReconcileReport {
  ok: boolean;
  runDateUtc: string;
  freshness: FreshnessMetrics;
  checks: ReconcileCheck[];
}

function appendAuditFallback(kind: "scan" | "test" | "reconciliation", verdict: string, evidence: string): void {
  const flat = (s: string) => s.replace(/\s+/g, " ").trim();
  fs.mkdirSync(path.dirname(AUDIT_PATH), { recursive: true });
  const row = [new Date().toISOString(), kind, "local-script", `sdd-${kind}`, flat(verdict), flat(evidence)].join("\t");
  fs.appendFileSync(AUDIT_PATH, `${row}\n`, "utf8");
}

async function executeAudited<T extends { verdict: string; evidence: string }>(
  kind: "scan" | "test" | "reconciliation",
  fn: () => Promise<T>,
): Promise<T> {
  const auditModPath = path.join(PROJECT_ROOT, "src/audit-log.ts");
  let appendRow: ((k: "scan" | "test" | "reconciliation", v: string, e: string) => void) | null = null;
  if (fs.existsSync(auditModPath)) {
    const mod = await import(auditModPath);
    if (typeof mod.appendAuditRow === "function") {
      appendRow = mod.appendAuditRow;
    }
  }
  try {
    const outcome = await fn();
    if (appendRow) appendRow(kind, outcome.verdict, outcome.evidence);
    else appendAuditFallback(kind, outcome.verdict, outcome.evidence);
    return outcome;
  } catch (err) {
    const msg = `error: ${err instanceof Error ? err.message : String(err)}`;
    if (appendRow) appendRow(kind, "FAIL", msg);
    else appendAuditFallback(kind, "FAIL", msg);
    throw err;
  }
}

/** Times each Run Partition by rebuilding it on a scratch copy; the warehouse itself is never written. */
async function measurePartitionTimings(dbPath: string, dates: string[]): Promise<PartitionTiming[]> {
  const salt = process.env.CUSTOMER_EMAIL_SALT;
  if (!salt) {
    throw new Error("CUSTOMER_EMAIL_SALT is required for partition timing; refusing to use a fallback salt.");
  }
  const modularPath = path.join(PROJECT_ROOT, "src/build-customer-orders-daily.ts");
  const baselinePath = path.join(PROJECT_ROOT, "src/pipeline.ts");

  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "reconcile-sla-"));
  const scratchPath = path.join(scratchDir, "warehouse.sqlite");
  fs.copyFileSync(dbPath, scratchPath);
  const scratch = new Database(scratchPath);
  try {
    if (fs.existsSync(modularPath)) {
      const { buildCustomerOrdersDaily } = await import(modularPath);
      return dates.map((date) => {
        const start = performance.now();
        buildCustomerOrdersDaily(scratch, { from: date, to: date }, salt);
        return { date, durationMs: Math.round(performance.now() - start) };
      });
    }
    if (fs.existsSync(baselinePath)) {
      const { buildCustomerOrdersDaily } = await import(baselinePath);
      return dates.map((date) => {
        const start = performance.now();
        buildCustomerOrdersDaily(scratch, date, salt);
        return { date, durationMs: Math.round(performance.now() - start) };
      });
    }
    throw new Error("No mart builder found (expected src/build-customer-orders-daily.ts or src/pipeline.ts).");
  } finally {
    scratch.close();
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
}

function collectFreshnessMetrics(db: Database, timings: PartitionTiming[], now: Date = new Date()): FreshnessMetrics {
  const row = db
    .query<{ max_order_date: string | null; max_customer_updated: string | null }, []>(
      "SELECT (SELECT MAX(order_date_utc) FROM raw_orders) AS max_order_date, (SELECT MAX(updated_at) FROM raw_customers) AS max_customer_updated",
    )
    .get();
  const maxOrderDateUtc = row?.max_order_date ?? null;
  const maxCustomerUpdatedAt = row?.max_customer_updated ?? null;
  const pipelineDurationMs = timings.reduce((sum, t) => sum + t.durationMs, 0);
  const warnings: string[] = [];
  const updatedMs = maxCustomerUpdatedAt === null ? Number.NaN : Date.parse(maxCustomerUpdatedAt);
  if (Number.isNaN(updatedMs) || now.getTime() - updatedMs > STALE_AFTER_MS) {
    warnings.push(`Stale snapshot: max(raw_customers.updated_at)=${maxCustomerUpdatedAt ?? "none"} is older than 24h`);
  }
  return {
    maxOrderDateUtc,
    maxCustomerUpdatedAt,
    pipelineDurationMs,
    rawOrdersLoadLatency: "not_measurable",
    warnings,
  };
}

function reconcileMartDirect(
  db: Database,
  runDateUtc: string,
  timings: PartitionTiming[],
  slaMaxMs: number,
): ReconcileReport {
  const tableExists = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mart_customer_orders_daily'",
    )
    .get();
  if (!tableExists) {
    throw new Error("Table mart_customer_orders_daily does not exist yet. Run `bun run build:mart` first.");
  }

  const freshness = collectFreshnessMetrics(db, timings);
  const checks: ReconcileCheck[] = [];

  // 1. Row count completeness
  const rawCount =
    db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM raw_orders WHERE order_date_utc = ?1")
      .get(runDateUtc)?.n ?? 0;
  const martCount =
    db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM mart_customer_orders_daily WHERE order_date_utc = ?1")
      .get(runDateUtc)?.n ?? 0;
  checks.push({
    name: "row_counts_vs_expected",
    passed: rawCount > 0 && martCount === rawCount,
    observed: `raw=${rawCount}, mart=${martCount}`,
  });

  // 2. Duplicate grain / primary keys
  const distinctCount =
    db
      .query<{ n: number }, [string]>(
        "SELECT COUNT(DISTINCT order_id) AS n FROM mart_customer_orders_daily WHERE order_date_utc = ?1",
      )
      .get(runDateUtc)?.n ?? 0;
  checks.push({
    name: "duplicate_primary_keys",
    passed: martCount === distinctCount,
    observed: `rows=${martCount}, distinct_order_id=${distinctCount}`,
  });

  // 3. PII leak scan (schema column names + output email & phone value patterns)
  const cols = db
    .query<{ name: string }, []>("PRAGMA table_info(mart_customer_orders_daily)")
    .all()
    .map((c) => c.name.toLowerCase());
  const forbiddenCols = cols.filter((c) => c === "customer_email" || c.includes("phone") || c.includes("ssn"));
  const rows = db
    .query<Record<string, unknown>, [string]>(
      "SELECT * FROM mart_customer_orders_daily WHERE order_date_utc = ?1",
    )
    .all(runDateUtc);
  let leakedEmails = 0;
  let leakedPhones = 0;
  for (const r of rows) {
    for (const val of Object.values(r)) {
      if (typeof val !== "string") continue;
      if (EMAIL_REGEX.test(val)) leakedEmails++;
      if (PHONE_REGEX.test(val)) leakedPhones++;
    }
  }
  checks.push({
    name: "pii_leak_scan_in_output",
    passed: forbiddenCols.length === 0 && leakedEmails === 0 && leakedPhones === 0,
    observed: `forbidden_cols=${forbiddenCols.length}, email_pattern_hits=${leakedEmails}, phone_pattern_hits=${leakedPhones}`,
  });

  // 4. Data quality assertions (NOT NULL order_id, non-negative net_revenue_cents, NOT NULL discount_cents)
  const invalidQuality =
    db
      .query<{ n: number }, [string]>(
        `SELECT COUNT(*) AS n FROM mart_customer_orders_daily
         WHERE order_date_utc = ?1 AND (order_id IS NULL OR net_revenue_cents < 0 OR discount_cents IS NULL)`,
      )
      .get(runDateUtc)?.n ?? 0;
  checks.push({
    name: "data_quality_assertions",
    passed: invalidQuality === 0,
    observed: `violations=${invalidQuality}`,
  });

  // 5. SLA runtime conformance (measured per source Run Partition, capped at 300,000 ms)
  const slow = timings.filter((t) => t.durationMs > slaMaxMs);
  const worst = timings.reduce((m, t) => Math.max(m, t.durationMs), 0);
  checks.push({
    name: "sla_runtime_conformance",
    passed: timings.length > 0 && slow.length === 0,
    observed: `partitions=${timings.length}, max_partition_ms=${worst}, total_ms=${freshness.pipelineDurationMs}, sla_ms=${slaMaxMs}, over_sla=[${slow.map((t) => t.date).join(",")}]`,
  });

  // 6. Volume anomaly detection (sanity bounds for daily batch)
  const minExpected = 1;
  const maxExpected = 10000;
  checks.push({
    name: "volume_anomaly_detection",
    passed: martCount >= minExpected && martCount <= maxExpected,
    observed: `rows=${martCount} within [${minExpected}, ${maxExpected}]`,
  });

  return {
    ok: checks.every((c) => c.passed),
    runDateUtc,
    freshness,
    checks,
  };
}

const report = await executeAudited("reconciliation", async () => {
  if (!fs.existsSync(DB_PATH)) {
    throw new Error("Local warehouse not found. Run `bun run seed && bun run build:mart` first.");
  }
  const db = new Database(DB_PATH, { readonly: true });
  try {
    const dates = db
      .query<{ d: string }, []>(
        "SELECT DISTINCT order_date_utc AS d FROM raw_orders WHERE order_date_utc IS NOT NULL ORDER BY d",
      )
      .all()
      .map((r) => r.d);
    const timings = await measurePartitionTimings(DB_PATH, dates);
    const result = reconcileMartDirect(db, RUN_DATE, timings, SLA_MAX_MS);
    const checkSummary = result.checks.map((c) => `${c.name}=${c.passed ? "ok" : "fail"}`).join("; ");
    const freshnessSummary = [
      `max_order_date_utc=${result.freshness.maxOrderDateUtc ?? "none"}`,
      `max_customer_updated_at=${result.freshness.maxCustomerUpdatedAt ?? "none"}`,
      `pipeline_duration_ms=${result.freshness.pipelineDurationMs}`,
      `raw_orders_load_latency=${result.freshness.rawOrdersLoadLatency}`,
    ].join(", ");
    return {
      ...result,
      verdict: result.ok ? "PASS" : "FAIL",
      evidence: `${checkSummary}; ${freshnessSummary}`,
    };
  } finally {
    db.close();
  }
});

console.log(`Stage 6 Reconciliation Report (${report.runDateUtc}):`);
console.log(`  max(raw_orders.order_date_utc)=${report.freshness.maxOrderDateUtc ?? "none"}`);
console.log(`  max(raw_customers.updated_at)=${report.freshness.maxCustomerUpdatedAt ?? "none"}`);
console.log(`  pipeline_duration_ms=${report.freshness.pipelineDurationMs}`);
console.log(`  raw_orders_load_latency=${report.freshness.rawOrdersLoadLatency}`);
for (const w of report.freshness.warnings) {
  console.log(`  WARNING: ${w}`);
}
for (const c of report.checks) {
  console.log(`  [${c.passed ? "PASS" : "FAIL"}] ${c.name}: ${c.observed}`);
}

if (!report.ok) {
  console.error("FAIL: Stage 6 reconciliation detected blocking runtime issues. Gate 6 promotion blocked.");
  process.exit(1);
}
console.log("PASS: All 6 Stage 6 reconciliation checks succeeded. Ready for Gate 6 promotion.");
