import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "../scripts/run-pipeline.ts");

function tempDb(updatedAt: string): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rp-")), "w.sqlite");
  const db = new Database(file);
  db.run("CREATE TABLE raw_customers (customer_id TEXT NOT NULL, customer_email TEXT, customer_phone TEXT, segment TEXT, updated_at TEXT NOT NULL)");
  db.run("CREATE TABLE raw_orders (order_id TEXT, order_date_utc TEXT NOT NULL, customer_id TEXT, gross_cents INTEGER, discount_cents INTEGER)");
  db.run("INSERT INTO raw_customers VALUES ('c1','email-token-1','phone-token-1','gold',?)", [updatedAt]);
  db.run("INSERT INTO raw_orders VALUES ('o1','2026-12-08','c1',1000,null)");
  db.close();
  return file;
}

const run = (args: string[], dbPath: string, salt = "s") =>
  Bun.spawnSync(["bun", script, ...args], { env: { ...process.env, SDD_DB_PATH: dbPath, CUSTOMER_EMAIL_SALT: salt } });
const tables = (file: string) => {
  const db = new Database(file, { readonly: true });
  const names = (db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
  db.close();
  return names;
};

describe("run-pipeline CLI window validation", () => {
  test("accepts an inclusive window, including a single day", () => {
    for (const [from, to] of [["2026-12-01", "2026-12-08"], ["2026-12-08", "2026-12-08"]]) {
      const file = tempDb("2026-12-10T00:00:00Z");
      expect(run(["--from", from, "--to", to], file).exitCode).toBe(0);
      expect(tables(file)).toContain("mart_customer_orders_daily");
    }
  });

  test.each([
    [["--from", "2026-12-09", "--to", "2026-12-08"]],
    [["--from", "2026-13-01", "--to", "2026-13-02"]],
    [["--from", "2026-02-30", "--to", "2026-03-01"]],
    [["--from", "12/01/2026", "--to", "2026-12-08"]],
    [["--from", "2026-12-01"]],
    [[]],
    [["--from", "2026-12-01", "--from", "2026-12-02", "--to", "2026-12-08"]],
    [["--from", "2026-12-01", "--to", "2026-12-08", "--to", "bad"]],
    [["--from", "2026-12-01", "--to", "2026-12-08", "--bogus", "x"]],
    [["--from", "2026-12-01", "--to", "2026-12-08", "extra"]],
    [["--from", "--to", "2026-12-08"]],
  ])("rejects %j before any write", (argv) => {
    const file = tempDb("2026-12-10T00:00:00Z");
    expect(run(argv, file).exitCode).not.toBe(0);
    expect(tables(file)).not.toContain("mart_customer_orders_daily");
  });
});

describe("run-pipeline CLI freshness report", () => {
  test("fresh snapshot prints maxima and duration without warning", () => {
    const file = tempDb(new Date().toISOString());
    const res = run(["--from", "2026-12-08", "--to", "2026-12-08"], file);
    const out = res.stdout.toString();
    expect(res.exitCode).toBe(0);
    expect(out).toContain("max(order_date_utc)=2026-12-08");
    expect(out).toContain("duration_ms=");
    expect(out).not.toContain("WARNING");
  });
});

describe("run-pipeline CLI failure reporting", () => {
  test("a failed run still prints freshness metrics and exits non-zero", () => {
    const file = tempDb(new Date().toISOString());
    const res = run(["--from", "2026-12-08", "--to", "2026-12-08"], file, "");
    const out = res.stdout.toString();
    expect(res.exitCode).not.toBe(0);
    expect(out).toContain("max(order_date_utc)=2026-12-08");
    expect(out).toContain("max(customers.updated_at)=");
    expect(out).toContain("duration_ms=");
  });
});

describe("run-pipeline CLI", () => {
  test("invalid input exits non-zero before any write", () => {
    const file = tempDb("2026-12-10T00:00:00Z");
    const res = run(["--from", "2026-12-09", "--to", "2026-12-08"], file);
    expect(res.exitCode).not.toBe(0);
    expect(tables(file)).not.toContain("mart_customer_orders_daily");
  });

  test("missing CUSTOMER_EMAIL_SALT fails Preflight before any write", () => {
    const file = tempDb("2026-12-10T00:00:00Z");
    const env = { ...process.env, SDD_DB_PATH: file, SDD_PII_SALT: "legacy" } as Record<string, string | undefined>;
    delete env.CUSTOMER_EMAIL_SALT;
    const res = Bun.spawnSync(["bun", script, "--from", "2026-12-08", "--to", "2026-12-08"], { env });
    expect(res.exitCode).not.toBe(0);
    expect(tables(file)).not.toContain("mart_customer_orders_daily");
  });

  test("valid run builds the mart and prints the freshness report", () => {
    const file = tempDb("2020-01-01T00:00:00Z");
    const res = run(["--from", "2026-12-08", "--to", "2026-12-08"], file);
    const out = res.stdout.toString();
    expect(res.exitCode).toBe(0);
    expect(out).toContain("max(order_date_utc)=2026-12-08");
    expect(out).toContain("max(customers.updated_at)=2020-01-01T00:00:00Z");
    expect(out).toContain("duration_ms=");
    expect(out).toContain("WARNING");
    expect(tables(file)).toContain("mart_customer_orders_daily");
  });
});
