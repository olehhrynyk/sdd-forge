import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildCustomerOrdersDaily } from "../src/build-customer-orders-daily";

const salt = "test-salt";
const window = { from: "2026-12-01", to: "2026-12-03" };

interface MartRow {
  order_id: string;
  order_date_utc: string;
  net_revenue_cents: number;
}

let tmpDir: string;
let db: Database;
let source: Database;

const order = (id: string, date: string, gross: number, discount: number | null = 0) => {
  source.run("INSERT INTO raw_orders VALUES (?, ?, 'c1', ?, ?)", [id, date, gross, discount]);
};
const mart = () =>
  db
    .query("SELECT order_id, order_date_utc, net_revenue_cents FROM mart_customer_orders_daily ORDER BY order_id")
    .all() as MartRow[];
const totals = () =>
  db.query("SELECT COUNT(*) n, SUM(net_revenue_cents) s FROM mart_customer_orders_daily").get();

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "partition-replace-"));
  const file = path.join(tmpDir, "warehouse.sqlite");
  source = new Database(file);
  source.run("CREATE TABLE raw_customers (customer_id TEXT NOT NULL, customer_email TEXT, customer_phone TEXT, segment TEXT, updated_at TEXT NOT NULL)");
  source.run("CREATE TABLE raw_orders (order_id TEXT NOT NULL, order_date_utc TEXT NOT NULL, customer_id TEXT, gross_cents INTEGER, discount_cents INTEGER)");
  db = new Database(file);
});

afterEach(() => {
  db.close();
  source.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("per-date partition replacement", () => {
  test("re-running a window yields identical row counts and revenue sums", () => {
    order("o1", "2026-12-01", 1000, 100);
    order("o2", "2026-12-02", 500);
    order("o3", "2026-12-03", 700, 50);
    buildCustomerOrdersDaily(db, window, salt);
    const first = totals();
    buildCustomerOrdersDaily(db, window, salt);
    expect(totals()).toEqual(first);
    expect(first).toEqual({ n: 3, s: 900 + 500 + 650 });
  });

  test("replaces a partition so rows removed from raw disappear and changed rows update", () => {
    order("o1", "2026-12-01", 1000);
    order("o2", "2026-12-01", 500);
    order("o3", "2026-12-02", 300);
    buildCustomerOrdersDaily(db, window, salt);
    source.run("DELETE FROM raw_orders WHERE order_id = 'o2'");
    source.run("UPDATE raw_orders SET gross_cents = 400 WHERE order_id = 'o1'");
    source.run("DELETE FROM raw_orders WHERE order_id = 'o3'");
    buildCustomerOrdersDaily(db, window, salt);
    expect(mart()).toEqual([{ order_id: "o1", order_date_utc: "2026-12-01", net_revenue_cents: 400 }]);
  });

  test("leaves dates outside the window untouched", () => {
    order("o1", "2026-11-30", 111);
    buildCustomerOrdersDaily(db, { from: "2026-11-30", to: "2026-11-30" }, salt);
    order("o2", "2026-12-01", 222);
    buildCustomerOrdersDaily(db, { from: "2026-12-01", to: "2026-12-01" }, salt);
    expect(mart().map((r) => r.order_id)).toEqual(["o1", "o2"]);
  });

  test("a failing partition rolls back and stops; earlier partitions remain", () => {
    order("o0", "2026-12-01", 100);
    buildCustomerOrdersDaily(db, { from: "2026-12-01", to: "2026-12-01" }, salt);
    db.run(
      "CREATE TRIGGER fail_o3 BEFORE INSERT ON mart_customer_orders_daily WHEN NEW.order_id = 'o3' BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    order("o0b", "2026-12-01", 150);
    order("o2", "2026-12-02", 200);
    order("o3", "2026-12-03", 300);
    order("o4", "2026-12-03", 400);
    source.run("UPDATE raw_orders SET gross_cents = 999 WHERE order_id = 'o0'");
    expect(() => buildCustomerOrdersDaily(db, window, salt)).toThrow("boom");
    const rows = mart();
    expect(rows.map((r) => r.order_id)).toEqual(["o0", "o0b", "o2"]);
    expect(rows.find((r) => r.order_id === "o0")?.net_revenue_cents).toBe(999);
  });

  test("partitions are processed in ascending date order regardless of raw insert order", () => {
    order("o3", "2026-12-03", 300);
    order("o1", "2026-12-01", 100);
    order("o2", "2026-12-02", 200);
    db.run(
      "CREATE TABLE mart_customer_orders_daily (order_id TEXT PRIMARY KEY, order_date_utc TEXT NOT NULL, customer_id TEXT, customer_email_hash TEXT, segment TEXT NOT NULL, gross_cents INTEGER NOT NULL, discount_cents INTEGER NOT NULL, net_revenue_cents INTEGER NOT NULL)",
    );
    db.run("CREATE TABLE insert_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, order_date_utc TEXT)");
    db.run(
      "CREATE TRIGGER log_ins AFTER INSERT ON mart_customer_orders_daily BEGIN INSERT INTO insert_log (order_date_utc) VALUES (NEW.order_date_utc); END",
    );
    buildCustomerOrdersDaily(db, window, salt);
    const dates = (db.query("SELECT order_date_utc d FROM insert_log ORDER BY seq").all() as { d: string }[]).map((r) => r.d);
    expect(dates).toEqual(["2026-12-01", "2026-12-02", "2026-12-03"]);
  });
});
