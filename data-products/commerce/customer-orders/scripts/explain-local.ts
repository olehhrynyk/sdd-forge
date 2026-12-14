#!/usr/bin/env bun
/**
 * Local zero-MCP implementation of Stage 0b /sdd-explainer.
 * Inspects data/warehouse.sqlite (read-only), .sdd/scan-results/local-warehouse.yaml,
 * and src/ to generate canonical `.sdd/specs/customer-orders-local/current-state.md`
 * capturing As-Is tables, structural anomalies, PII risks, existing seams, and To-Be gaps.
 * NEVER captures raw PII values.
 */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { callMcpToolSync, type McpServerSpec } from "../../../../src/mcp-client.ts";

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");
const DB_PATH = path.join(PROJECT_ROOT, "data/warehouse.sqlite");
const SCAN_PATH = path.join(PROJECT_ROOT, ".sdd/scan-results/local-warehouse.yaml");
const TOOLS_PATH = path.join(PROJECT_ROOT, ".sdd/tools.yaml");
const TARGET_SPEC_PATH = path.join(PROJECT_ROOT, ".sdd/specs/customer-orders-local/spec.md");
const OUT_PATH = path.join(PROJECT_ROOT, ".sdd/specs/customer-orders-local/current-state.md");
const AUDIT_PATH = path.join(PROJECT_ROOT, ".sdd/audit/customer-orders-local.tsv");
const RUN_DATE = process.env.RUN_DATE_UTC ?? "2026-12-09";

if (!fs.existsSync(DB_PATH)) {
  console.error("Local warehouse not found. Run `bun run seed && bun run scan` first.");
  process.exit(1);
}

const scanData = fs.existsSync(SCAN_PATH)
  ? (Bun.YAML.parse(fs.readFileSync(SCAN_PATH, "utf8")) as {
      tables?: Array<{ name: string; row_count: number; pii_candidates: string[] }>;
    })
  : null;

function resolveSqliteMcpServer(): McpServerSpec | null {
  if (!fs.existsSync(TOOLS_PATH)) return null;
  try {
    const parsed = Bun.YAML.parse(fs.readFileSync(TOOLS_PATH, "utf8")) as {
      capabilities?: Record<string, { kind?: string; command?: string; args?: string[]; read_only?: boolean }>;
    };
    const cap = parsed?.capabilities?.sqlite_readonly_mcp;
    if (!cap || cap.kind !== "mcp" || !cap.command) return null;
    return {
      command: cap.command === "bun" ? process.execPath : cap.command,
      args: Array.isArray(cap.args) ? cap.args : [],
      cwd: PROJECT_ROOT,
    };
  } catch {
    return null;
  }
}

const mcpSpec = resolveSqliteMcpServer();
let inspectionTransport = "direct-sqlite";
let totalCustomerRows = 0;
let distinctCustomers = 0;
let targetDateOrders = 0;
let nullDiscountOrders = 0;
let overDiscountOrders = 0;
let orphanOrders = 0;
let hasMartTable = false;
let enforcedPkSummary = "SQLite source tables `raw_customers` and `raw_orders` declare no `PRIMARY KEY` constraint (`PRAGMA table_info pk=0`)";
let mcpPiiCols: string[] = [];

if (mcpSpec) {
  inspectionTransport = "mcp:sqlite_readonly_mcp";
  const listRes = callMcpToolSync(mcpSpec, "sqlite_list_tables", {});
  if (listRes.isError || !listRes.json) {
    throw new Error(`sqlite_readonly_mcp sqlite_list_tables failed: ${listRes.text}`);
  }
  const listed = listRes.json as {
    tables: Array<{ name: string; row_count: number; has_enforced_pk: boolean; pii_candidates: string[] }>;
  };
  hasMartTable = listed.tables.some((t) => t.name === "mart_customer_orders_daily");
  mcpPiiCols = listed.tables.flatMap((t) => t.pii_candidates.map((c) => `${t.name}.${c}`));
  const rawMeta = listed.tables.filter((t) => t.name === "raw_customers" || t.name === "raw_orders");
  const anyPk = rawMeta.some((t) => t.has_enforced_pk);
  enforcedPkSummary = anyPk
    ? `Enforced PK detected on source tables via \`sqlite_readonly_mcp\``
    : `SQLite source tables \`raw_customers\` and \`raw_orders\` declare no \`PRIMARY KEY\` constraint (\`has_enforced_pk=false\` verified via \`sqlite_readonly_mcp\`)`;

  const queryCount = (sql: string, params: Array<string | number | null> = []): number => {
    const r = callMcpToolSync(mcpSpec, "sqlite_read_aggregates", { sql, params });
    if (r.isError || !r.json) {
      throw new Error(`sqlite_readonly_mcp aggregate query failed: ${r.text}`);
    }
    const payload = r.json as { rows?: Array<{ n?: number }> };
    return Number(payload.rows?.[0]?.n ?? 0);
  };

  totalCustomerRows = queryCount("SELECT COUNT(*) AS n FROM raw_customers");
  distinctCustomers = queryCount("SELECT COUNT(DISTINCT customer_id) AS n FROM raw_customers");
  targetDateOrders = queryCount("SELECT COUNT(*) AS n FROM raw_orders WHERE order_date_utc = ?1", [RUN_DATE]);
  nullDiscountOrders = queryCount(
    "SELECT COUNT(*) AS n FROM raw_orders WHERE order_date_utc = ?1 AND discount_cents IS NULL",
    [RUN_DATE],
  );
  overDiscountOrders = queryCount(
    "SELECT COUNT(*) AS n FROM raw_orders WHERE order_date_utc = ?1 AND discount_cents > gross_cents",
    [RUN_DATE],
  );
  orphanOrders = queryCount(
    `SELECT COUNT(*) AS n FROM raw_orders o
     WHERE o.order_date_utc = ?1
       AND NOT EXISTS (SELECT 1 FROM raw_customers c WHERE c.customer_id = o.customer_id)`,
    [RUN_DATE],
  );
} else {
  const db = new Database(DB_PATH, { readonly: true });
  totalCustomerRows = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM raw_customers").get()?.n ?? 0;
  distinctCustomers = db.query<{ n: number }, []>("SELECT COUNT(DISTINCT customer_id) AS n FROM raw_customers").get()?.n ?? 0;
  targetDateOrders =
    db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM raw_orders WHERE order_date_utc = ?1").get(RUN_DATE)?.n ?? 0;
  nullDiscountOrders =
    db
      .query<{ n: number }, [string]>(
        "SELECT COUNT(*) AS n FROM raw_orders WHERE order_date_utc = ?1 AND discount_cents IS NULL",
      )
      .get(RUN_DATE)?.n ?? 0;
  overDiscountOrders =
    db
      .query<{ n: number }, [string]>(
        "SELECT COUNT(*) AS n FROM raw_orders WHERE order_date_utc = ?1 AND discount_cents > gross_cents",
      )
      .get(RUN_DATE)?.n ?? 0;
  orphanOrders =
    db
      .query<{ n: number }, [string]>(
        `SELECT COUNT(*) AS n FROM raw_orders o
         WHERE o.order_date_utc = ?1
           AND NOT EXISTS (SELECT 1 FROM raw_customers c WHERE c.customer_id = o.customer_id)`,
      )
      .get(RUN_DATE)?.n ?? 0;
  hasMartTable =
    (db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'mart_customer_orders_daily'",
      )
      .get()?.n ?? 0) > 0;
  db.close();
}

const duplicateCustomerSnapshots = totalCustomerRows - distinctCustomers;
const pipelineExists = fs.existsSync(path.join(PROJECT_ROOT, "src/pipeline.ts"));
const targetSpecExists = fs.existsSync(TARGET_SPEC_PATH);
const piiCols =
  mcpPiiCols.length > 0
    ? mcpPiiCols
    : (scanData?.tables ?? []).flatMap((t) => t.pii_candidates.map((c) => `${t.name}.${c}`));

const currentStateMd = `# Current-State Discovery Spec (As-Is)

> Generated by \`bun run explain\` (\`/sdd-explainer\`) at \`${new Date().toISOString()}\` | Transport: \`${inspectionTransport}\` | Partition inspected: \`${RUN_DATE}\` | Raw PII captured: \`false\`

## 1. Observed Source Surface (\`data/warehouse.sqlite\`)

| Table | Total Rows | Distinct Keys | PII Candidate Columns |
|---|---:|---:|---|
| \`raw_customers\` | ${totalCustomerRows} | ${distinctCustomers} (\`customer_id\`) | ${piiCols.filter((c) => c.startsWith("raw_customers.")).map((c) => `\`${c.split(".")[1]}\``).join(", ") || "None"} |
| \`raw_orders\` | ${targetDateOrders} (for \`${RUN_DATE}\`) | ${targetDateOrders} (\`order_id\`) | None |

## 2. Observed Data & Schema Anomalies (As-Is)

- **Unenforced source keys**: ${enforcedPkSummary}; \`customer_id\`/\`updated_at\` and \`order_id\` are observed logical candidate keys only.
- **Duplicate customer snapshots**: \`${duplicateCustomerSnapshots}\` extra snapshot row(s) in \`raw_customers\` (\`${totalCustomerRows}\` rows for \`${distinctCustomers}\` unique customers) — naive join will cause order fan-out.
- **Unmasked PII columns**: \`${piiCols.join(", ") || "none"}\` exist in raw form — triggers Data Engineering Pack escalation (\`Gate 2: data_steward\` + \`Gate 6: tech_lead\`).
- **NULL financial values**: \`${nullDiscountOrders}\` order(s) have \`discount_cents IS NULL\` on \`${RUN_DATE}\`.
- **Negative net-revenue risk**: \`${overDiscountOrders}\` order(s) have \`discount_cents > gross_cents\` on \`${RUN_DATE}\`.
- **Orphan foreign keys**: \`${orphanOrders}\` order(s) reference a \`customer_id\` missing from \`raw_customers\` — \`INNER JOIN\` would silently drop revenue.

## 3. Existing Codebase & Warehouse State

- Target mart table \`mart_customer_orders_daily\`: **${hasMartTable ? "Present" : "Not yet materialized"}**
- Pipeline module \`src/pipeline.ts\`: **${pipelineExists ? "Present" : "Not yet implemented"}**
- Target-state spec \`.sdd/specs/customer-orders-local/spec.md\`: **${targetSpecExists ? "Present" : "Pending /sdd-spec"}**

## 4. Current State (As-Is) → Target State (To-Be) ${targetSpecExists ? "Delta" : "Open Questions (Pending Stage 1 Requirements)"}

| Dimension | Current State (As-Is) | ${targetSpecExists ? "Target State (To-Be)" : "Pending Decision (Stage 1 Requirements)"} |
|---|---|---|
| **Customer Grain** | ${totalCustomerRows} snapshots for ${distinctCustomers} customers (${duplicateCustomerSnapshots} duplicate) | ${targetSpecExists ? "1 deduplicated row per `customer_id` (latest `updated_at`)" : "TBD: Confirm customer deduplication rule & tie-breaker"} |
| **Customer PII** | Raw \`customer_email\` & \`customer_phone\` exposed | ${targetSpecExists ? "Salted SHA-256 `customer_email_hash`; `customer_phone` dropped" : "TBD: Confirm PII masking/hashing & drop policy with data_steward"} |
| **Null / Over-Discount** | ${nullDiscountOrders} NULL discount, ${overDiscountOrders} over-discounted order(s) | ${targetSpecExists ? "`COALESCE(discount_cents, 0)` & `net_revenue_cents >= 0` clamp" : "TBD: Confirm NULL discount & over-discount clamping policy"} |
| **Orphan Orders** | ${orphanOrders} order(s) without matching customer record | ${targetSpecExists ? "Retained via `LEFT JOIN` (`segment = 'unknown'`, `email_hash = NULL`)" : "TBD: Confirm retain via LEFT JOIN vs quarantine/drop"} |
| **Idempotency** | No retry-safe mart table | ${targetSpecExists ? "Idempotent `MERGE` (`ON CONFLICT(order_id) DO UPDATE`) per `order_date_utc`" : "TBD: Confirm idempotent write strategy & partition key"} |
`;

fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(OUT_PATH, currentStateMd, "utf8");

fs.mkdirSync(path.dirname(AUDIT_PATH), { recursive: true });
if (!fs.existsSync(AUDIT_PATH)) {
  fs.writeFileSync(AUDIT_PATH, "timestamp\tstage\tactor\tcommand\tverdict\tdetail\n", "utf8");
}
fs.appendFileSync(
  AUDIT_PATH,
  `${new Date().toISOString()}\tdiscovery\tsdd-explainer\tbun scripts/explain-local.ts\tPASS\tdup_customers=${duplicateCustomerSnapshots}, null_discounts=${nullDiscountOrders}, over_discounts=${overDiscountOrders}, orphans=${orphanOrders}, pii_cols=${piiCols.length}\n`,
  "utf8",
);

console.log(`Generated current-state discovery spec -> ${path.relative(PROJECT_ROOT, OUT_PATH)}`);
console.log(
  `Observed anomalies: dup_customers=${duplicateCustomerSnapshots}, null_discounts=${nullDiscountOrders}, over_discounts=${overDiscountOrders}, orphans=${orphanOrders}, pii=${piiCols.length}`,
);
