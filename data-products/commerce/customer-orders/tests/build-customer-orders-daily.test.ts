import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";
import { buildCustomerOrdersDaily } from "../src/build-customer-orders-daily";

const salt = "test-salt";
const sha = (email: string) => createHash("sha256").update(`${salt}:${email}`).digest("hex");
const day = { from: "2026-12-08", to: "2026-12-08" };

let db: Database;

const order = (id: string, customer: string | null, gross: number, discount: number | null, date = "2026-12-08") =>
  db.run("INSERT INTO raw_orders VALUES (?, ?, ?, ?, ?)", [id, date, customer, gross, discount]);
const customer = (id: string, email: string | null, segment: string | null, updatedAt: string) =>
  db.run("INSERT INTO raw_customers VALUES (?, ?, 'phone-token', ?, ?)", [id, email, segment, updatedAt]);
const mart = () =>
  db.query("SELECT * FROM mart_customer_orders_daily ORDER BY order_id").all() as Record<string, unknown>[];

beforeEach(() => {
  db = new Database(":memory:");
  db.run("CREATE TABLE raw_customers (customer_id TEXT NOT NULL, customer_email TEXT, customer_phone TEXT, segment TEXT, updated_at TEXT NOT NULL)");
  db.run("CREATE TABLE raw_orders (order_id TEXT NOT NULL, order_date_utc TEXT NOT NULL, customer_id TEXT, gross_cents INTEGER, discount_cents INTEGER)");
});

describe("buildCustomerOrdersDaily", () => {
  test("emits one row per order even when the customer has many snapshots", () => {
    customer("c1", "EMAIL-TOKEN-A ", "old", "2026-12-07T00:00:00Z");
    customer("c1", " email-token-a", "new", "2026-12-08T00:00:00Z");
    order("o1", "c1", 1000, 100);
    order("o2", "c1", 500, null);
    buildCustomerOrdersDaily(db, day, salt);
    const rows = mart();
    expect(rows.map((r) => r.order_id)).toEqual(["o1", "o2"]);
    expect(rows[0]).toMatchObject({ segment: "new", customer_email_hash: sha("email-token-a"), net_revenue_cents: 900 });
  });

  test("retains orphan and NULL customer_id orders as unknown with NULL hash", () => {
    order("o1", "ghost", 100, 0);
    order("o2", null, 100, 0);
    buildCustomerOrdersDaily(db, day, salt);
    for (const r of mart()) expect(r).toMatchObject({ segment: "unknown", customer_email_hash: null });
  });

  test("net revenue is clamped at zero and NULL discount counts as zero", () => {
    order("o1", "x", 100, 250);
    order("o2", "x", 100, null);
    buildCustomerOrdersDaily(db, day, salt);
    expect(mart().map((r) => [r.net_revenue_cents, r.discount_cents])).toEqual([[0, 250], [100, 0]]);
  });

  test("only orders inside the window are built", () => {
    order("o1", "x", 100, 0, "2026-12-08");
    order("o2", "x", 100, 0, "2026-12-09");
    buildCustomerOrdersDaily(db, day, salt);
    expect(mart().map((r) => r.order_id)).toEqual(["o1"]);
  });

  test("mart has PK(order_id), an order_date_utc index, and no raw PII columns", () => {
    buildCustomerOrdersDaily(db, day, salt);
    const cols = db.query("PRAGMA table_info(mart_customer_orders_daily)").all() as { name: string; pk: number }[];
    expect(cols.filter((c) => c.pk > 0).map((c) => c.name)).toEqual(["order_id"]);
    expect(cols.map((c) => c.name)).not.toContain("customer_email");
    expect(cols.map((c) => c.name)).not.toContain("customer_phone");
    const idx = db.query("PRAGMA index_list(mart_customer_orders_daily)").all() as { name: string }[];
    const indexed = idx.flatMap((i) => (db.query(`PRAGMA index_info(${i.name})`).all() as { name: string }[]).map((c) => c.name));
    expect(indexed).toContain("order_date_utc");
  });

  test("leaves raw tables unmodified and writes only the mart", () => {
    customer("c1", "email-token-b", "s", "2026-12-08T00:00:00Z");
    order("o1", "c1", 100, 0);
    buildCustomerOrdersDaily(db, day, salt);
    expect(db.query("SELECT count(*) AS n FROM raw_orders").get()).toEqual({ n: 1 });
    expect(db.query("SELECT customer_email FROM raw_customers").get()).toEqual({ customer_email: "email-token-b" });
    const names = (db.query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
    expect(names).toEqual(["mart_customer_orders_daily", "raw_customers", "raw_orders"]);
  });

  test("rejects writes to raw tables after the build", () => {
    customer("c1", "email-token-b", "s", "2026-12-08T00:00:00Z");
    order("o1", "c1", 100, 0);
    buildCustomerOrdersDaily(db, day, salt);
    expect(() => db.run("UPDATE raw_orders SET gross_cents = 1")).toThrow(/read-only/);
    expect(() => db.run("DELETE FROM raw_customers")).toThrow(/read-only/);
    expect(() => db.run("INSERT INTO raw_orders (order_id) VALUES ('x')")).toThrow(/read-only/);
    expect(db.query("SELECT gross_cents FROM raw_orders").get()).toEqual({ gross_cents: 100 });
  });

  test("reads raw tables through a separate readonly connection when file-backed", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-file-ro-"));
    const dbPath = path.join(tmpDir, "warehouse.sqlite");
    const fileDb = new Database(dbPath);
    try {
      fileDb.run("CREATE TABLE raw_customers (customer_id TEXT NOT NULL, customer_email TEXT, customer_phone TEXT, segment TEXT, updated_at TEXT NOT NULL)");
      fileDb.run("CREATE TABLE raw_orders (order_id TEXT NOT NULL, order_date_utc TEXT NOT NULL, customer_id TEXT, gross_cents INTEGER, discount_cents INTEGER)");
      fileDb.run("INSERT INTO raw_customers VALUES ('c1', 'email-token-b', 'phone-token', 'pro', '2026-12-08T00:00:00Z')");
      fileDb.run("INSERT INTO raw_orders VALUES ('o1', '2026-12-08', 'c1', 500, 50)");
      buildCustomerOrdersDaily(fileDb, day, salt);
      const rows = fileDb.query("SELECT * FROM mart_customer_orders_daily").all() as Record<string, unknown>[];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ order_id: "o1", net_revenue_cents: 450, customer_email_hash: sha("email-token-b") });
    } finally {
      fileDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
