#!/usr/bin/env bun
/**
 * Incremental Parallel Agent Factory Demo (`bun run demo:factory:changes`)
 *
 * Takes the CURRENT state of `data-products/commerce/customer-orders/` (without wiping to blank!)
 * and implements TWO small independent changes in parallel via the Agent Factory:
 *
 *   Change A (REQ-06 / T-05): Daily Segment Summary module
 *     -> src/segment-summary.ts + tests/segment-summary.test.ts
 *   Change B (REQ-07 / T-06): SLA & Orphan-Rate Alert Checker module
 *     -> src/sla-alerts.ts + tests/sla-alerts.test.ts
 *   Join Task (T-07, blocked_by: [T-05, T-06]):
 *     -> Full seam + property-fuzz + integration verification
 *
 * Supports:
 *   bun run demo:factory:changes                        (offline deterministic mock driver)
 *   bun run demo:factory:changes -- --driver claude-cli (real Claude Code headless workers)
 *   bun run demo:factory:changes -- --driver codex-cli  (real Codex headless workers)
 *
 * Run `bun run clean` anytime to restore v0.1.0 baseline and remove generated files.
 */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { setProjectStack } from "../../../../src/compiler.ts";
import { runFactory } from "../../../../src/factory/orchestrator.ts";
import { approveGate, persistContext } from "../../../../src/factory/state-machine.ts";
import type { FactoryTimelineEntry } from "../../../../src/factory/types.ts";
import { loadProject } from "../../../../src/loader.ts";
import type { FactoryDriverId } from "../../../../src/types.ts";
import { demoSalt, inThisFolder } from "./demo-common.ts";

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");
const BUN = process.execPath;
demoSalt();

function banner(title: string) {
  console.log(`\n======================================================================`);
  console.log(`  ${title}`);
  console.log(`======================================================================`);
}

function runScript(args: string[]) {
  const proc = Bun.spawnSync([BUN, ...args], { cwd: PROJECT_ROOT, stdout: "pipe", stderr: "pipe" });
  const out = new TextDecoder().decode(proc.stdout).trim();
  const err = new TextDecoder().decode(proc.stderr).trim();
  if (proc.exitCode !== 0) {
    throw new Error(`Command failed (${args.join(" ")}):\n${out}\n${err}`);
  }
  return out;
}

function bumpPatch(version: string): string {
  const parts = version.split(".").map((n) => Number(n));
  if (parts.length !== 3 || parts.some(Number.isNaN)) return "0.1.1";
  return `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
}

// Parse optional --driver flag
const argv = process.argv.slice(2);
const driverIdx = argv.indexOf("--driver");
const requestedDriver: FactoryDriverId =
  driverIdx >= 0 && argv[driverIdx + 1] ? (argv[driverIdx + 1] as FactoryDriverId) : "mock";

// Preflight: ensure current state has the base pipeline (if blank, tell user clearly)
if (!fs.existsSync(path.join(PROJECT_ROOT, "src/pipeline.ts"))) {
  console.error("[demo:factory:changes] Base pipeline 'src/pipeline.ts' not found (workspace is blank).");
  console.error("Run 'bun run demo:fresh' first so there is a current state to evolve, then re-run 'bun run demo:factory:changes'.");
  process.exit(1);
}

// Ensure SQLite DB exists and is materialized
if (!fs.existsSync(path.join(PROJECT_ROOT, "data/warehouse.sqlite"))) {
  runScript(["scripts/seed-db.ts"]);
  runScript(["scripts/scan-local.ts"]);
  runScript(["scripts/explain-local.ts"]);
  runScript(["scripts/demo-pipeline.ts"]);
}

banner(`1. Take Current State & Plan 2 Parallel Changes (driver=${requestedDriver})`);
const project = loadProject(PROJECT_ROOT);
const specVersions = project.context.spec_versions ?? [];
const currentVer = specVersions.length > 0 ? specVersions[specVersions.length - 1].version : "0.1.0";
const nextVer = bumpPatch(currentVer);

// Idempotency guard: if T-05/T-06 already exist, reset those 2 tasks to ready so demo can be re-run cleanly
const specPath = path.join(PROJECT_ROOT, ".sdd/specs/customer-orders-local/spec.md");
let specText = fs.readFileSync(specPath, "utf8");
if (!specText.includes("REQ-06:")) {
  specText = specText.replace(
    "- REQ-04:",
    [
      "- REQ-06: When daily orders are materialized, the system shall expose a `buildSegmentSummary(db, runDateUtc)` seam aggregating `order_count`, `total_net_revenue_cents`, and `avg_net_revenue_cents` per `segment`.",
      "- REQ-07: When daily orders are materialized, the system shall expose an `evaluateSlaAlerts(db, runDateUtc, maxOrphanRate)` seam flagging zero-row partitions, high orphan-order ratios, or negative revenue anomalies.",
      "- REQ-04:",
    ].join("\n"),
  );
  fs.writeFileSync(specPath, specText, "utf8");
}

// Keep all existing completed tasks untouched; append 2 parallel vertical slices + 1 join verification slice
const existingTasks = (project.context.tasks ?? []).filter((t) => !["T-05", "T-06", "T-07"].includes(t.id));
const baseDep = existingTasks.some((t) => t.id === "T-02") ? ["T-02"] : [];

project.context.tasks = [
  ...existingTasks,
  {
    id: "T-05",
    title: "Add daily segment revenue summary seam (REQ-06)",
    slice_type: "vertical_slice",
    seam: "buildSegmentSummary",
    status: "ready",
    blocked_by: baseDep,
    output_paths: ["src/segment-summary.ts", "tests/segment-summary.test.ts"],
    acceptance_criteria: [
      "Groups mart_customer_orders_daily by segment for runDateUtc",
      "Computes order_count, total_net_revenue_cents, and safe avg_net_revenue_cents",
    ],
    spec_refs: ["REQ-06"],
  },
  {
    id: "T-06",
    title: "Add SLA & orphan-rate alert checker seam (REQ-07)",
    slice_type: "vertical_slice",
    seam: "evaluateSlaAlerts",
    status: "ready",
    blocked_by: baseDep,
    output_paths: ["src/sla-alerts.ts", "tests/sla-alerts.test.ts"],
    acceptance_criteria: [
      "Detects zero-row partition drops and computes orphan_rate cleanly",
      "Emits structured alert verdicts without exposing raw PII",
    ],
    spec_refs: ["REQ-07"],
  },
  {
    id: "T-07",
    title: "Verify full seam + property-fuzz + new module integration",
    slice_type: "verification",
    seam: "fullSuiteVerify",
    status: "pending",
    blocked_by: ["T-05", "T-06"],
    output_paths: ["src/segment-summary.ts", "src/sla-alerts.ts"],
    acceptance_criteria: [
      "All existing seam tests, 200 property fuzz batches, and both new module suites pass",
    ],
    spec_refs: ["REQ-06", "REQ-07"],
  },
];

project.context.initiative.change_tier = "partial_rerun";
project.context.stage.current = "implementation";
project.context.stage.status = "in_progress";
project.context.gates.gate_3_spec.status = "approved";
project.context.gates.gate_4_plan.status = "approved";
project.context.gates.gate_5_review.status = "pending";
project.context.gates.gate_6_promote.status = "pending";

specVersions.push({
  version: nextVer,
  change_tier: "partial_rerun",
  summary: "Factory parallel changes: REQ-06 segment summary (T-05) + REQ-07 SLA alerts (T-06)",
  affected_tasks: ["T-05", "T-06", "T-07"],
  timestamp: new Date().toISOString(),
});
project.context.spec_versions = specVersions;
persistContext(PROJECT_ROOT, project.context);

// Enable factory layer & re-compile so Kiro waves, OpenSpec deltas, and Spec Kit reflect T-05 || T-06 -> T-07
const compileRes = setProjectStack({ rootDir: PROJECT_ROOT, factory: "all" });
console.log(`Current version: v${currentVer} -> v${nextVer} (existing tasks preserved: ${existingTasks.map((t) => t.id).join(", ")})`);
console.log(`Added parallel wave: [T-05 (REQ-06) || T-06 (REQ-07)] -> T-07`);
console.log(`Compiled ${compileRes.totalFiles} native files (factory=all).`);

// Offline deterministic worker implementation (used when driver === "mock")
const SEGMENT_SUMMARY_CODE = `import type { Database } from "bun:sqlite";

export interface SegmentSummaryRow {
  segment: string;
  order_count: number;
  total_net_revenue_cents: number;
  avg_net_revenue_cents: number;
}

/**
 * Public seam (REQ-06 / T-05): Aggregates mart_customer_orders_daily by segment
 * for a given order_date_utc with safe integer rounding and zero-division guards.
 */
export function buildSegmentSummary(db: Database, runDateUtc: string): SegmentSummaryRow[] {
  return db
    .query<SegmentSummaryRow, [string]>(\`
      SELECT
        segment,
        COUNT(*) AS order_count,
        COALESCE(SUM(net_revenue_cents), 0) AS total_net_revenue_cents,
        CAST(ROUND(CAST(COALESCE(SUM(net_revenue_cents), 0) AS REAL) / NULLIF(COUNT(*), 0)) AS INTEGER) AS avg_net_revenue_cents
      FROM mart_customer_orders_daily
      WHERE order_date_utc = ?1
      GROUP BY segment
      ORDER BY total_net_revenue_cents DESC, segment ASC
    \`)
    .all(runDateUtc);
}
`;

const SEGMENT_SUMMARY_TEST = `import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { buildCustomerOrdersDaily } from "../src/pipeline.ts";
import { buildSegmentSummary } from "../src/segment-summary.ts";

describe("REQ-06 Segment Summary Seam (T-05)", () => {
  test("aggregates order_count, total_net_revenue_cents, and avg_net_revenue_cents per segment", () => {
    const db = new Database(":memory:");
    db.exec(\`
      CREATE TABLE raw_customers (customer_id TEXT, customer_email TEXT, customer_phone TEXT, segment TEXT, updated_at TEXT);
      CREATE TABLE raw_orders (order_id TEXT, order_date_utc TEXT, customer_id TEXT, gross_cents INTEGER, discount_cents INTEGER);
      INSERT INTO raw_customers VALUES
        ('C-1', 'email-token-a', 'phone-token-a', 'vip', '2026-12-09T01:00:00Z'),
        ('C-2', 'email-token-b', 'phone-token-b', 'standard', '2026-12-09T01:00:00Z');
      INSERT INTO raw_orders VALUES
        ('O-1', '2026-12-09', 'C-1', 12000, 2000),
        ('O-2', '2026-12-09', 'C-1',  6000,    0),
        ('O-3', '2026-12-09', 'C-2',  5000, NULL);
    \`);
    buildCustomerOrdersDaily(db, "2026-12-09", "test-salt");

    const summary = buildSegmentSummary(db, "2026-12-09");
    expect(summary).toEqual([
      { segment: "vip", order_count: 2, total_net_revenue_cents: 16000, avg_net_revenue_cents: 8000 },
      { segment: "standard", order_count: 1, total_net_revenue_cents: 5000, avg_net_revenue_cents: 5000 },
    ]);
  });
});
`;

const SLA_ALERTS_CODE = `import type { Database } from "bun:sqlite";

export interface SlaAlertReport {
  ok: boolean;
  runDateUtc: string;
  totalOrders: number;
  orphanOrders: number;
  orphanRate: number;
  alerts: string[];
}

/**
 * Public seam (REQ-07 / T-06): Evaluates operational SLA & data-health alerts
 * on mart_customer_orders_daily (zero-row partition, orphan ratio, negative revenue).
 */
export function evaluateSlaAlerts(
  db: Database,
  runDateUtc: string,
  maxOrphanRate = 0.3,
): SlaAlertReport {
  const stats = db
    .query<{ total: number; orphans: number; negative_rev: number }, [string]>(\`
      SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN customer_email_hash IS NULL THEN 1 ELSE 0 END), 0) AS orphans,
        COALESCE(SUM(CASE WHEN net_revenue_cents < 0 THEN 1 ELSE 0 END), 0) AS negative_rev
      FROM mart_customer_orders_daily
      WHERE order_date_utc = ?1
    \`)
    .get(runDateUtc) ?? { total: 0, orphans: 0, negative_rev: 0 };

  const alerts: string[] = [];
  const orphanRate = stats.total > 0 ? Number((stats.orphans / stats.total).toFixed(3)) : 0;

  if (stats.total === 0) {
    alerts.push(\`CRITICAL: Zero orders materialized for partition \${runDateUtc}\`);
  }
  if (orphanRate > maxOrphanRate) {
    alerts.push(\`WARNING: Orphan customer rate \${orphanRate} exceeds threshold \${maxOrphanRate}\`);
  }
  if (stats.negative_rev > 0) {
    alerts.push(\`CRITICAL: \${stats.negative_rev} row(s) have negative net_revenue_cents\`);
  }

  return {
    ok: alerts.length === 0,
    runDateUtc,
    totalOrders: stats.total,
    orphanOrders: stats.orphans,
    orphanRate,
    alerts,
  };
}
`;

const SLA_ALERTS_TEST = `import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { buildCustomerOrdersDaily } from "../src/pipeline.ts";
import { evaluateSlaAlerts } from "../src/sla-alerts.ts";

describe("REQ-07 SLA & Orphan-Rate Alerts Seam (T-06)", () => {
  test("passes when orphan rate is within threshold and flags alert when exceeded", () => {
    const db = new Database(":memory:");
    db.exec(\`
      CREATE TABLE raw_customers (customer_id TEXT, customer_email TEXT, customer_phone TEXT, segment TEXT, updated_at TEXT);
      CREATE TABLE raw_orders (order_id TEXT, order_date_utc TEXT, customer_id TEXT, gross_cents INTEGER, discount_cents INTEGER);
      INSERT INTO raw_customers VALUES ('C-1', 'email-token-a', 'phone-token-a', 'vip', '2026-12-09T01:00:00Z');
      INSERT INTO raw_orders VALUES
        ('O-1', '2026-12-09', 'C-1', 10000, 0),
        ('O-2', '2026-12-09', 'C-1',  5000, 0),
        ('O-3', '2026-12-09', 'C-1',  4000, 0),
        ('O-4', '2026-12-09', 'C-999', 2000, 0);
    \`);
    buildCustomerOrdersDaily(db, "2026-12-09", "test-salt");

    // 1/4 = 0.25 <= 0.30 -> healthy
    const healthy = evaluateSlaAlerts(db, "2026-12-09", 0.3);
    expect(healthy.ok).toBe(true);
    expect(healthy.orphanRate).toBe(0.25);

    // Tighter threshold 0.10 -> triggers orphan rate warning
    const alerted = evaluateSlaAlerts(db, "2026-12-09", 0.1);
    expect(alerted.ok).toBe(false);
    expect(alerted.alerts[0]).toContain("Orphan customer rate");
  });
});
`;

interface WorkerBrief {
  stage: string;
  taskId?: string;
  role?: string;
  cwd: string;
}

const mockHandler = async (brief: WorkerBrief) => {
  const start = performance.now();
  const ms = () => Math.max(1, Math.round(performance.now() - start));

  if (brief.stage === "implementation") {
    if (brief.taskId === "T-05") {
      fs.writeFileSync(path.join(brief.cwd, "src/segment-summary.ts"), SEGMENT_SUMMARY_CODE, "utf8");
      fs.writeFileSync(path.join(brief.cwd, "tests/segment-summary.test.ts"), SEGMENT_SUMMARY_TEST, "utf8");
      return { ok: true, durationMs: ms(), summary: "Implemented REQ-06 buildSegmentSummary + seam tests" };
    }
    if (brief.taskId === "T-06") {
      fs.writeFileSync(path.join(brief.cwd, "src/sla-alerts.ts"), SLA_ALERTS_CODE, "utf8");
      fs.writeFileSync(path.join(brief.cwd, "tests/sla-alerts.test.ts"), SLA_ALERTS_TEST, "utf8");
      return { ok: true, durationMs: ms(), summary: "Implemented REQ-07 evaluateSlaAlerts + seam tests" };
    }
    if (brief.taskId === "T-07") {
      const testOut = runScript(["scripts/test-audited.ts"]);
      const passLine = testOut.split("\n").find((l) => l.includes("pass")) ?? "all tests passed";
      return { ok: true, durationMs: ms(), summary: `Verified full test suite (${passLine.trim()})` };
    }
  }

  if (brief.stage === "validation") {
    return {
      ok: true,
      durationMs: ms(),
      summary:
        brief.role === "reviewer_standards"
          ? "Standards axis PASS: zero slop, NULLIF guard present, zero PII exposure"
          : "Spec Fidelity axis PASS: REQ-06 and REQ-07 matched verbatim with zero scope creep",
    };
  }

  if (brief.stage === "runtime_verify") {
    runScript(["scripts/demo-pipeline.ts"]);
    runScript(["scripts/reconcile-local.ts"]);
    return { ok: true, durationMs: ms(), summary: "Mart rebuilt & 6/6 live Stage 6 reconciliation checks PASS" };
  }

  return { ok: true, durationMs: ms(), summary: `Completed ${brief.stage}` };
};

banner("2. Execute Agent Factory (Parallel Wave [T-05 || T-06] -> T-07 -> 2-Axis Review -> Stage 6)");
const allTimeline: FactoryTimelineEntry[] = [];
let guard = 0;

while (guard < 8) {
  guard++;
  const res = await inThisFolder(() =>
    runFactory({
      rootDir: PROJECT_ROOT,
      driverId: requestedDriver,
      mockHandler: requestedDriver === "mock" ? mockHandler : undefined,
      vcsProvider: "disabled",
      enforceStageGatekeepers: true,
      verifyOutputFilesOnDisk: true,
    }),
  );

  for (const e of res.timeline) {
    allTimeline.push({ ...e, step: allTimeline.length + 1 });
    const taskTag = e.taskId ? ` [${e.taskId}]` : "";
    console.log(`  [${e.verdict}] ${e.action}${taskTag} (${e.role}/${e.model}, ${e.durationMs}ms): ${e.summary}`);
  }

  if (res.status === "PAUSED_AT_GATE" && res.pausedGate) {
    const g = res.pausedGate;
    const esc = g.escalatedBy.length > 0 ? ` [ESCALATED: ${g.escalatedBy.join(", ")}]` : "";
    console.log(`\n  >>> HUMAN GATE STOP: ${g.gateId}${esc}`);
    approveGate(PROJECT_ROOT, g.gateId, "tech_lead", `Approved v${nextVer} parallel factory changes`);
    console.log(`  >>> Resuming via: bun run sdd:factory -- resume --approve ${g.gateId} --actor "tech_lead"\n`);
    continue;
  }

  if (res.status === "DONE") {
    console.log(`\n✅ Parallel Factory Changes (v${currentVer} -> v${nextVer}) completed cleanly!`);
    break;
  }

  throw new Error(`Factory halted unexpectedly: ${res.status} — ${res.blockedReason}`);
}

// Save consolidated timeline and re-compile so tasks.md checkboxes reflect done
fs.writeFileSync(
  path.join(PROJECT_ROOT, ".sdd/audit/factory-timeline.json"),
  JSON.stringify({ runId: `factory-changes-v${nextVer}`, updated_at: new Date().toISOString(), timeline: allTimeline }, null, 2) + "\n",
  "utf8",
);
setProjectStack({ rootDir: PROJECT_ROOT, factory: "all" });

banner("3. Live Output Preview of Both New Features Against data/warehouse.sqlite");
const { buildSegmentSummary } = await import(path.join(PROJECT_ROOT, "src/segment-summary.ts"));
const { evaluateSlaAlerts } = await import(path.join(PROJECT_ROOT, "src/sla-alerts.ts"));
const roDb = new Database(path.join(PROJECT_ROOT, "data/warehouse.sqlite"), { readonly: true });
const segSummary = buildSegmentSummary(roDb, "2026-12-09");
const slaReport = evaluateSlaAlerts(roDb, "2026-12-09", 0.3);
roDb.close();

console.log("\n[REQ-06] Daily Segment Summary (2026-12-09):");
console.table(segSummary);
console.log("\n[REQ-07] SLA & Orphan-Rate Alert Check (threshold <= 30%):");
console.log(JSON.stringify(slaReport, null, 2));

banner("4. Regenerate Delivery & Governance Report (v" + nextVer + ")");
runScript(["scripts/generate-report.ts"]);
console.log("Updated reports/sdd-delivery-report.md and reports/sdd-delivery-report.html.");
console.log("Run 'bun run clean' anytime to restore the pristine v0.1.0 baseline.");
