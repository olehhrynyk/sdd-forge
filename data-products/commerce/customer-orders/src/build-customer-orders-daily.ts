import { Database } from "bun:sqlite";
import { runPreflight } from "./preflight";
import { deduplicateCustomers, type CustomerSnapshot } from "./dedup-customers";

export interface DateWindow {
  from: string;
  to: string;
}

interface OrderRow {
  order_id: string;
  order_date_utc: string;
  customer_id: string | null;
  gross_cents: number;
  discount_cents: number | null;
}

const RAW_TABLES = ["raw_customers", "raw_orders"] as const;

function protectRawTables(db: Database): void {
  for (const table of RAW_TABLES) {
    for (const op of ["INSERT", "UPDATE", "DELETE"]) {
      db.run(
        `CREATE TEMP TRIGGER IF NOT EXISTS ro_${table}_${op.toLowerCase()} BEFORE ${op} ON main.${table} BEGIN SELECT RAISE(ABORT, '${table} is read-only'); END`,
      );
    }
  }
}

function readRawInputs(
  db: Database,
  window: DateWindow,
  salt: string,
): { snapshots: CustomerSnapshot[]; orders: OrderRow[] } {
  const isFileBacked = Boolean(db.filename && db.filename !== ":memory:");
  const reader = isFileBacked ? new Database(db.filename, { readonly: true }) : db;
  try {
    runPreflight(reader, db, window, salt);
    const snapshots = reader
      .query("SELECT customer_id, customer_email, customer_phone, segment, updated_at FROM raw_customers")
      .all() as CustomerSnapshot[];
    const orders = reader
      .query(
        "SELECT order_id, order_date_utc, customer_id, gross_cents, discount_cents FROM raw_orders WHERE order_date_utc BETWEEN ?1 AND ?2 ORDER BY order_id",
      )
      .all(window.from, window.to) as OrderRow[];
    return { snapshots, orders };
  } finally {
    if (isFileBacked) {
      reader.close();
    }
  }
}

export function buildCustomerOrdersDaily(db: Database, window: DateWindow, salt: string): void {
  const { snapshots, orders } = readRawInputs(db, window, salt);
  protectRawTables(db);
  db.run(`CREATE TABLE IF NOT EXISTS mart_customer_orders_daily (
    order_id TEXT PRIMARY KEY,
    order_date_utc TEXT NOT NULL,
    customer_id TEXT,
    customer_email_hash TEXT,
    segment TEXT NOT NULL,
    gross_cents INTEGER NOT NULL,
    discount_cents INTEGER NOT NULL,
    net_revenue_cents INTEGER NOT NULL
  )`);
  db.run("CREATE INDEX IF NOT EXISTS idx_mart_customer_orders_daily_date ON mart_customer_orders_daily (order_date_utc)");

  const latest = new Map(deduplicateCustomers(snapshots, salt).map((s) => [s.customer_id, s]));

  const insert = db.prepare(
    "INSERT INTO mart_customer_orders_daily VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
  );
  const clear = db.prepare("DELETE FROM mart_customer_orders_daily WHERE order_date_utc = ?1");

  const byDate = new Map<string, OrderRow[]>();
  const staleDates = db
    .query("SELECT DISTINCT order_date_utc d FROM mart_customer_orders_daily WHERE order_date_utc BETWEEN ?1 AND ?2")
    .all(window.from, window.to) as { d: string }[];
  for (const { d } of staleDates) byDate.set(d, []);
  for (const o of orders) {
    const bucket = byDate.get(o.order_date_utc) ?? [];
    bucket.push(o);
    byDate.set(o.order_date_utc, bucket);
  }

  for (const date of [...byDate.keys()].sort()) {
    db.transaction(() => {
      clear.run(date);
      for (const o of byDate.get(date)!) {
        const customer = o.customer_id === null ? undefined : latest.get(o.customer_id);
        const discount = o.discount_cents ?? 0;
        insert.run(
          o.order_id,
          o.order_date_utc,
          o.customer_id,
          customer?.customer_email_hash ?? null,
          customer?.segment ?? "unknown",
          o.gross_cents,
          discount,
          Math.max(0, o.gross_cents - discount),
        );
      }
    })();
  }
}
