import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { buildCustomerOrdersDaily } from "../src/build-customer-orders-daily";

const salt = "super-secret-salt";
const day = { from: "2026-12-08", to: "2026-12-08" };

let db: Database;

const order = (id: string | null, gross: number | null, date = "2026-12-08") =>
  db.run("INSERT INTO raw_orders VALUES (?, ?, 'c1', ?, 0)", [id, date, gross]);
const tables = () =>
  (db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
const martCount = () =>
  (db.query("SELECT COUNT(*) AS n FROM mart_customer_orders_daily").get() as { n: number }).n;

beforeEach(() => {
  db = new Database(":memory:");
  db.run("CREATE TABLE raw_customers (customer_id TEXT NOT NULL, customer_email TEXT, customer_phone TEXT, segment TEXT, updated_at TEXT NOT NULL)");
  db.run("CREATE TABLE raw_orders (order_id TEXT, order_date_utc TEXT NOT NULL, customer_id TEXT, gross_cents INTEGER, discount_cents INTEGER)");
});

describe("Preflight aborts before any write", () => {
  test.each([["empty", ""], ["unset", undefined as unknown as string]])("%s salt", (_, s) => {
    order("o1", 100);
    expect(() => buildCustomerOrdersDaily(db, day, s)).toThrow(/salt/i);
    expect(tables()).not.toContain("mart_customer_orders_daily");
  });

  test.each([
    ["NULL gross_cents", () => order("o2", null), /gross_cents/],
    ["negative gross_cents", () => order("o2", -1), /gross_cents/],
    ["NULL order_id", () => order(null, 100), /order_id/],
    ["duplicated order_id in window", () => order("o1", 100), /duplicate/i],
    ["order_id duplicated on another date", () => order("o1", 100, "2026-12-09"), /duplicate/i],
  ])("%s", (_, bad, message) => {
    order("o1", 100);
    bad();
    expect(() => buildCustomerOrdersDaily(db, day, salt)).toThrow(message);
    expect(tables()).not.toContain("mart_customer_orders_daily");
  });

  test("order_id already in mart under a different date", () => {
    order("o1", 100);
    buildCustomerOrdersDaily(db, day, salt);
    db.run("UPDATE mart_customer_orders_daily SET order_date_utc = '2026-12-07'");
    expect(() => buildCustomerOrdersDaily(db, day, salt)).toThrow(/different order_date_utc/);
    expect(db.query("SELECT order_date_utc d FROM mart_customer_orders_daily").get()).toEqual({ d: "2026-12-07" });
    expect(martCount()).toBe(1);
  });

  test("bad rows outside the window do not abort", () => {
    order("o1", 100);
    order("o9", null, "2026-12-01");
    buildCustomerOrdersDaily(db, day, salt);
    expect(martCount()).toBe(1);
  });

  test("errors never contain the salt", () => {
    order("o1", 100);
    order("o1", 100);
    expect(() => buildCustomerOrdersDaily(db, day, salt)).toThrow(/duplicate/i);
    try {
      buildCustomerOrdersDaily(db, day, salt);
    } catch (e) {
      expect(String(e)).not.toContain(salt);
    }
  });
});
