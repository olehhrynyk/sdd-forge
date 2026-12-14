import type { Database } from "bun:sqlite";

interface Window {
  from: string;
  to: string;
}

const MART = "mart_customer_orders_daily";

const count = (db: Database, sql: string, ...params: string[]): number =>
  (db.query(sql).get(...params) as { n: number }).n;

export function runPreflight(raw: Database, mart: Database, window: Window, salt: string): void {
  if (typeof salt !== "string" || salt === "") {
    throw new Error("Preflight: email hash salt is unset or empty");
  }
  const inWindow = "order_date_utc BETWEEN ?1 AND ?2";
  const { from, to } = window;

  if (count(raw, `SELECT COUNT(*) n FROM raw_orders WHERE ${inWindow} AND (gross_cents IS NULL OR gross_cents < 0)`, from, to) > 0) {
    throw new Error("Preflight: NULL or negative gross_cents in run window");
  }
  if (count(raw, `SELECT COUNT(*) n FROM raw_orders WHERE ${inWindow} AND order_id IS NULL`, from, to) > 0) {
    throw new Error("Preflight: NULL order_id in run window");
  }
  if (
    count(
      raw,
      `SELECT COUNT(*) n FROM (SELECT order_id FROM raw_orders WHERE order_id IN (SELECT order_id FROM raw_orders WHERE ${inWindow}) GROUP BY order_id HAVING COUNT(*) > 1)`,
      from,
      to,
    ) > 0
  ) {
    throw new Error("Preflight: duplicate order_id in raw_orders");
  }
  const martExists = count(mart, "SELECT COUNT(*) n FROM sqlite_master WHERE type = 'table' AND name = ?1", MART) > 0;
  if (martExists) {
    const rawIds = raw.query(`SELECT order_id, order_date_utc FROM raw_orders WHERE ${inWindow}`).all(from, to) as {
      order_id: string;
      order_date_utc: string;
    }[];
    const existing = mart.query(`SELECT order_id, order_date_utc FROM ${MART}`).all() as typeof rawIds;
    const martDate = new Map(existing.map((r) => [r.order_id, r.order_date_utc]));
    if (rawIds.some((r) => martDate.has(r.order_id) && martDate.get(r.order_id) !== r.order_date_utc)) {
      throw new Error("Preflight: order_id exists in mart under a different order_date_utc");
    }
  }
}
