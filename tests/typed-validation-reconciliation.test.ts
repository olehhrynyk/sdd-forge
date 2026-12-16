import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseOdcsContract,
  reconcileOdcsContractAgainstSqlite,
  reconcileSourceToTarget,
  runProjectTypedReconciliation,
  validateRecordsAgainstOdcsTable,
} from "../src/typed-reconciler.ts";
import {
  isValidCalendarDate,
  isValidIsoTimestamp,
  validateAgainstJsonSchema,
  validateProjectSchemas,
} from "../src/typed-validator.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Strongly Typed Validation (JSON Schema) & Contract-Driven ODCS Reconciliation", () => {
  test("1. Recursive JSON Schema validator catches nested type, enum, bound, and calendar-date violations while passing real Data Products", () => {
    expect(isValidCalendarDate("2026-12-16")).toBe(true);
    expect(isValidCalendarDate("2026-02-30")).toBe(false);
    expect(isValidIsoTimestamp("2026-12-16T10:00:00Z")).toBe(true);
    expect(isValidIsoTimestamp("not-a-timestamp")).toBe(false);

    const schema = JSON.parse(fs.readFileSync(path.resolve("schemas/config.schema.json"), "utf8"));
    const invalidConfig = {
      version: "bad-semver",
      project: { id: "UPPER_NOT_ALLOWED", name: "Test", type: "data-product" },
      governance: { profile: "yolo" },
      domain_packs: [],
      adapters: { runtimes: [], spec_engine: { id: "openspec", sync_mode: "canonical-primary" } },
      factory: { max_fix_cycles: 99 },
    };
    const res = validateAgainstJsonSchema(invalidConfig, schema);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.path === "$.version" && i.keyword === "pattern")).toBe(true);
    expect(res.issues.some((i) => i.path === "$.project.id" && i.keyword === "pattern")).toBe(true);
    expect(res.issues.some((i) => i.path === "$.governance.profile" && i.keyword === "enum")).toBe(true);
    expect(res.issues.some((i) => i.path === "$.adapters.runtimes" && i.keyword === "minItems")).toBe(true);
    expect(res.issues.some((i) => i.path === "$.factory.max_fix_cycles" && i.keyword === "maximum")).toBe(true);

    // Real Data Products in repo pass strict JSON Schema validation cleanly
    const lvivSchemas = validateProjectSchemas(path.resolve("data-products/weather/lviv-weather-forecast"));
    expect(lvivSchemas.ok).toBe(true);
    expect(lvivSchemas.filesChecked).toBe(4);

    const ordersSchemas = validateProjectSchemas(path.resolve("data-products/commerce/customer-orders"));
    expect(ordersSchemas.ok).toBe(true);
    expect(ordersSchemas.filesChecked).toBe(4);
  });

  test("2. Contract-driven ODCS reconciler passes against both real repo ODCS contracts using isolated CI-safe SQLite fixtures", () => {
    const tmpDir = makeTempDir("sdd-live-odcs-");

    // Seed isolated SQLite DB matching lviv-weather-forecast.odcs.yaml (gitignored data/serving.sqlite is absent on fresh CI clones)
    const lvivDbPath = path.join(tmpDir, "lviv-serving.sqlite");
    const lvivDb = new Database(lvivDbPath);
    lvivDb.exec(`
      CREATE TABLE mart_lviv_weather_daily (
        weather_date TEXT PRIMARY KEY NOT NULL,
        temp_max_c REAL,
        temp_min_c REAL,
        temp_mean_c REAL,
        precipitation_mm REAL,
        wind_max_kmh REAL,
        weather_code INTEGER,
        record_type TEXT NOT NULL,
        predicted_temp_mean_c REAL,
        predicted_precip_mm REAL,
        delta_temp_c REAL,
        iceberg_snapshot_id INTEGER NOT NULL,
        updated_at_utc TEXT NOT NULL
      );
      INSERT INTO mart_lviv_weather_daily VALUES
        ('2026-12-14', 4.0, -1.0, 1.5, 0.0, 10.0, 3, 'historical', NULL, NULL, NULL, 101, '2026-12-14T12:00:00Z'),
        ('2026-12-15', NULL, NULL, NULL, NULL, NULL, NULL, 'forecast', 2.0, 0.5, 0.5, 101, '2026-12-14T12:00:00Z');
      CREATE TABLE mart_lviv_model_metrics (
        run_id TEXT PRIMARY KEY NOT NULL,
        model_name TEXT NOT NULL,
        train_days INTEGER NOT NULL,
        backtest_days INTEGER NOT NULL,
        mae_temp_c REAL,
        rmse_temp_c REAL,
        iceberg_snapshot_id INTEGER NOT NULL,
        evaluated_at_utc TEXT NOT NULL
      );
      INSERT INTO mart_lviv_model_metrics VALUES
        ('run-001', 'linear-trend', 30, 7, 1.4, 1.8, 101, '2026-12-14T12:00:00Z');
    `);
    lvivDb.close();

    const lvivRes = runProjectTypedReconciliation(path.resolve("data-products/weather/lviv-weather-forecast"), {
      dbPath: lvivDbPath,
      includeSchemas: true,
      writeAudit: false,
    });
    expect(lvivRes.ok).toBe(true);
    expect(lvivRes.contracts.length).toBe(1);
    expect(lvivRes.contracts[0].tables.length).toBe(2);
    expect(lvivRes.contracts[0].tables[0].rowCount).toBe(2);
    expect(lvivRes.contracts[0].tables[0].contentSha256).toHaveLength(16);
    expect(lvivRes.contracts[0].qualityChecks.every((q) => q.ok)).toBe(true);

    // Seed isolated SQLite DB matching customer-orders-daily.odcs.yaml
    const ordersDbPath = path.join(tmpDir, "orders-warehouse.sqlite");
    const ordersDb = new Database(ordersDbPath);
    ordersDb.exec(`
      CREATE TABLE raw_orders (order_id TEXT PRIMARY KEY);
      INSERT INTO raw_orders VALUES ('O-1'), ('O-2');
      CREATE TABLE mart_customer_orders_daily (
        order_id TEXT PRIMARY KEY NOT NULL,
        order_date_utc TEXT NOT NULL,
        customer_id TEXT,
        customer_email_hash TEXT,
        segment TEXT NOT NULL,
        gross_cents INTEGER NOT NULL,
        discount_cents INTEGER NOT NULL,
        net_revenue_cents INTEGER NOT NULL
      );
      INSERT INTO mart_customer_orders_daily VALUES
        ('O-1', '2026-12-01', 'C-1', 'deadbeef01', 'enterprise', 10000, 1000, 9000),
        ('O-2', '2026-12-02', NULL, NULL, 'unknown', 5000, 0, 5000);
    `);
    ordersDb.close();

    const ordersRes = runProjectTypedReconciliation(path.resolve("data-products/commerce/customer-orders"), {
      dbPath: ordersDbPath,
      includeSchemas: true,
      writeAudit: false,
    });
    expect(ordersRes.ok).toBe(true);
    expect(ordersRes.contracts[0].tables[0].rowCount).toBe(2);
    expect(ordersRes.contracts[0].tables[0].contentSha256).toHaveLength(16);
    expect(ordersRes.contracts[0].qualityChecks.every((q) => q.ok)).toBe(true);
  });

  test("3. ODCS reconciler catches physical type drift, unenforced PK, raw PII leaks, row-level type errors, and non-readonly SQL queries", () => {
    const dir = makeTempDir("sdd-typed-rec-");
    const dbPath = path.join(dir, "test.sqlite");
    const contractPath = path.join(dir, "contract.odcs.yaml");

    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE bad_mart (
        order_id TEXT,
        order_date TEXT,
        amount_cents TEXT,
        notes TEXT,
        customer_email TEXT
      );
      INSERT INTO bad_mart VALUES ('O-1', '2026-02-30', 'not-an-int', 'reach me at alice@example.com', 'raw@example.com');
      INSERT INTO bad_mart VALUES ('O-1', '2026-12-16', 100, 'ok', 'raw2@example.com');
    `);
    db.close();

    fs.writeFileSync(
      contractPath,
      `apiVersion: "v3.1.0"
kind: "DataContract"
id: "odcs-bad-mart"
name: "bad_mart"
version: "1.0.0"
status: "active"
servers:
  - server: "local"
    type: "sqlite"
    location: "test.sqlite"
schema:
  - name: "bad_mart"
    physicalName: "bad_mart"
    properties:
      - name: "order_id"
        logicalType: "string"
        primaryKey: true
        required: true
      - name: "order_date"
        logicalType: "date"
        required: true
      - name: "amount_cents"
        logicalType: "integer"
        required: true
      - name: "notes"
        logicalType: "string"
        classification: "internal"
quality:
  - type: "sql"
    description: "malicious write attempt"
    query: "DELETE FROM bad_mart"
    mustBe: 0
    severity: "error"
`,
      "utf8",
    );

    const res = reconcileOdcsContractAgainstSqlite(dir, contractPath, { writeAudit: true });
    expect(res.ok).toBe(false);
    expect(res.auditReportPath).toBe(".sdd/audit/typed-reconcile-odcs-bad-mart.json");
    expect(fs.existsSync(path.join(dir, res.auditReportPath!))).toBe(true);

    const tbl = res.tables[0];
    expect(tbl.schemaErrors.some((e) => e.includes("Primary key not enforced"))).toBe(true);
    expect(tbl.schemaErrors.some((e) => e.includes("Type mismatch on 'bad_mart.amount_cents'"))).toBe(true);
    expect(tbl.schemaErrors.some((e) => e.includes("Undocumented raw PII column 'bad_mart.customer_email'"))).toBe(true);
    expect(tbl.typeViolations.some((e) => e.includes("invalid ISO calendar date"))).toBe(true);
    expect(tbl.typeViolations.some((e) => e.includes("expected integer for 'amount_cents'"))).toBe(true);
    expect(tbl.uniquenessErrors.some((e) => e.includes("Duplicate primary key"))).toBe(true);
    expect(tbl.piiLeaks.some((e) => e.includes("raw email pattern"))).toBe(true);
    expect(res.errors.some((e) => e.includes("Blocked non-readonly ODCS SQL quality query"))).toBe(true);
  });

  test("4. Source-to-Target typed reconciliation verifies key parity & metric conservation and catches drift", () => {
    const dir = makeTempDir("sdd-s2t-");
    const dbPath = path.join(dir, "s2t.sqlite");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE raw_tx (id TEXT PRIMARY KEY, gross INTEGER);
      CREATE TABLE mart_tx (id TEXT PRIMARY KEY, gross INTEGER);
      INSERT INTO raw_tx VALUES ('A', 100), ('B', 250);
      INSERT INTO mart_tx VALUES ('A', 100), ('B', 250);
    `);

    const okRes = reconcileSourceToTarget(dbPath, {
      sourceTable: "raw_tx",
      targetTable: "mart_tx",
      keyColumn: "id",
      metricColumns: [{ sourceCol: "gross", targetCol: "gross", tolerance: 0 }],
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.missingInTarget).toBe(0);
    expect(okRes.metricDiffs[0].delta).toBe(0);

    // Introduce missing key + metric drift
    db.exec(`DELETE FROM mart_tx WHERE id = 'B'; UPDATE mart_tx SET gross = 90 WHERE id = 'A';`);
    db.close();

    const failRes = reconcileSourceToTarget(dbPath, {
      sourceTable: "raw_tx",
      targetTable: "mart_tx",
      keyColumn: "id",
      metricColumns: [{ sourceCol: "gross", targetCol: "gross", tolerance: 0 }],
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.missingInTarget).toBe(1);
    expect(failRes.metricDiffs[0].ok).toBe(false);
    expect(failRes.metricDiffs[0].delta).toBe(260);
  });

  test("5. In-memory record validator enforces logicalTypeOptions (enum, range, pattern) and idempotency digest", () => {
    const contract = parseOdcsContract(
      path.resolve("data-products/weather/lviv-weather-forecast/contracts/odcs/lviv-weather-forecast.odcs.yaml"),
    );
    const weatherTable = structuredClone(contract.tables[0]);
    const recTypeProp = weatherTable.properties.find((p) => p.name === "record_type")!;
    recTypeProp.logicalTypeOptions = { enum: ["historical", "forecast"] };
    const tempMaxProp = weatherTable.properties.find((p) => p.name === "temp_max_c")!;
    tempMaxProp.logicalTypeOptions = { minimum: -50, maximum: 50 };

    const validRow = {
      weather_date: "2026-12-16",
      temp_max_c: 4.5,
      temp_min_c: -1.0,
      temp_mean_c: 1.5,
      precipitation_mm: 0,
      wind_max_kmh: 12.0,
      weather_code: 3,
      record_type: "historical",
      predicted_temp_mean_c: null,
      predicted_precip_mm: null,
      delta_temp_c: null,
      iceberg_snapshot_id: 12345,
      updated_at_utc: "2026-12-16T08:00:00Z",
    };

    const run1 = validateRecordsAgainstOdcsTable([validRow], weatherTable);
    const run2 = validateRecordsAgainstOdcsTable([validRow], weatherTable);
    expect(run1.ok).toBe(true);
    expect(run1.contentSha256).toBe(run2.contentSha256);

    const invalidRow = { ...validRow, record_type: "guessed", temp_max_c: 99 };
    const badRes = validateRecordsAgainstOdcsTable([invalidRow], weatherTable);
    expect(badRes.ok).toBe(false);
    expect(badRes.typeViolations.some((v) => v.includes("not in enum"))).toBe(true);
    expect(badRes.typeViolations.some((v) => v.includes("maximum 50"))).toBe(true);
  });
});
