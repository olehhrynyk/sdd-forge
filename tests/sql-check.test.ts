import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateStageGate } from "../src/gatekeeper.ts";
import { loadProject } from "../src/loader.ts";
import { checkSqlAndDataModel } from "../src/sql-check.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Deterministic SQL Creation & Data Model Static Gatekeeper", () => {
  test("passes on clean idempotent CREATE TABLE + MERGE/ON CONFLICT model with hashed PII", () => {
    const cleanSql = `
      CREATE TABLE IF NOT EXISTS mart_customer_orders_daily (
        order_id TEXT PRIMARY KEY,
        order_date_utc DATE NOT NULL,
        customer_email_hash TEXT,
        net_revenue_cents BIGINT NOT NULL
      );

      INSERT INTO mart_customer_orders_daily (order_id, order_date_utc, customer_email_hash, net_revenue_cents)
      SELECT o.order_id, o.order_date_utc, c.customer_email_hash, GREATEST(o.gross_cents - COALESCE(o.discount_cents, 0), 0)
      FROM raw_orders o
      LEFT JOIN stg_customers_dedup c ON o.customer_id = c.customer_id
      WHERE o.order_date_utc = :run_date_utc
      ON CONFLICT(order_id) DO UPDATE SET net_revenue_cents = excluded.net_revenue_cents;
    `;
    const res = checkSqlAndDataModel("models/marts/mart_customer_orders_daily.sql", cleanSql, {
      piiCandidates: ["customer_email", "customer_phone"],
    });
    expect(res.ok).toBe(true);
    expect(res.statementsChecked).toBe(2);
    expect(res.findings).toEqual([]);
  });

  test("rejects SELECT *, blind INSERT, CURRENT_DATE filter, missing IF NOT EXISTS/PK, DROP TABLE, and raw PII columns", () => {
    const badSql = `
      DROP TABLE mart_orders;
      CREATE TABLE mart_orders (
        order_id TEXT,
        customer_email TEXT,
        net_cents INT
      );
      INSERT INTO mart_orders
      SELECT * FROM raw_orders, raw_customers
      WHERE order_date_utc = CURRENT_DATE;
    `;
    const res = checkSqlAndDataModel("models/marts/mart_orders.sql", badSql, {
      piiCandidates: ["customer_email", "customer_phone"],
    });
    expect(res.ok).toBe(false);
    const rules = new Set(res.findings.map((f) => f.rule));
    expect(rules.has("no_destructive_ddl")).toBe(true);
    expect(rules.has("ddl_idempotent_create_table")).toBe(true);
    expect(rules.has("ddl_primary_key_required")).toBe(true);
    expect(rules.has("no_raw_pii_in_target_model")).toBe(true);
    expect(rules.has("idempotent_write_required")).toBe(true);
    expect(rules.has("no_select_star")).toBe(true);
    expect(rules.has("no_nondeterministic_date")).toBe(true);
    expect(rules.has("no_implicit_comma_join")).toBe(true);
  });

  test("local data product src/pipeline.ts passes static SQL/DDL analysis with zero errors", () => {
    const livePath = path.join(REPO_ROOT, "data-products/commerce/customer-orders/src/pipeline.ts");
    const baselinePath = path.join(
      REPO_ROOT,
      "data-products/commerce/customer-orders/.demo-baseline/pipeline.ts.baseline",
    );
    const content = fs.readFileSync(fs.existsSync(livePath) ? livePath : baselinePath, "utf8");
    const res = checkSqlAndDataModel("src/pipeline.ts", content, {
      piiCandidates: ["customer_email", "customer_phone"],
    });
    expect(res.ok).toBe(true);
    expect(res.statementsChecked).toBeGreaterThanOrEqual(4);
  });

  test("Stage 5 review gatekeeper automatically blocks bad SQL creation scripts in declared output_paths", () => {
    const dir = createTempStarterRepo("sdd-sql-gate-");
    tempDirs.push(dir);

    const badModel = path.join(dir, "models/marts/mart_customer_orders_daily.sql");
    fs.mkdirSync(path.dirname(badModel), { recursive: true });
    fs.writeFileSync(
      badModel,
      `CREATE TABLE mart_customer_orders_daily (order_id TEXT, customer_email TEXT);\nINSERT INTO mart_customer_orders_daily SELECT * FROM raw_orders WHERE order_date = CURRENT_DATE;\n`,
      "utf8",
    );

    const project = loadProject(dir);
    const reviewRes = evaluateStageGate(project, "review", { verifyOutputFilesOnDisk: true });
    expect(reviewRes.ok).toBe(false);
    expect(reviewRes.failures.some((f) => f.includes("[no_select_star]"))).toBe(true);
    expect(reviewRes.failures.some((f) => f.includes("[no_raw_pii_in_target_model]"))).toBe(true);
    expect(reviewRes.failures.some((f) => f.includes("[idempotent_write_required]"))).toBe(true);
    expect(reviewRes.failures.some((f) => f.includes("[no_nondeterministic_date]"))).toBe(true);
  });
});
