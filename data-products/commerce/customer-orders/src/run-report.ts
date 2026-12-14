import { Database } from "bun:sqlite";
import type { DateWindow } from "./build-customer-orders-daily";

const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function assertIsoDate(flag: string, value: string | undefined): string {
  if (value === undefined || !ISO_DATE.test(value) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
    throw new Error(`${flag} must be an ISO-8601 UTC date (YYYY-MM-DD), got: ${value ?? "<missing>"}`);
  }
  return value;
}

export function parseWindow(argv: string[]): DateWindow {
  const values: Record<"--from" | "--to", string | undefined> = { "--from": undefined, "--to": undefined };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    if (name !== "--from" && name !== "--to") {
      throw new Error(`Unknown argument: ${name}`);
    }
    if (values[name] !== undefined) {
      throw new Error(`Duplicate flag: ${name}`);
    }
    values[name] = assertIsoDate(name, argv[i + 1]);
  }
  const from = assertIsoDate("--from", values["--from"]);
  const to = assertIsoDate("--to", values["--to"]);
  if (from > to) {
    throw new Error(`--from (${from}) must be <= --to (${to})`);
  }
  return { from, to };
}

export interface FreshnessReport {
  maxOrderDateUtc: string | null;
  maxCustomerUpdatedAt: string | null;
  durationMs: number;
  warnings: string[];
}

export function buildFreshnessReport(db: Database, durationMs: number, now: Date = new Date()): FreshnessReport {
  const isFileBacked = Boolean(db.filename && db.filename !== ":memory:");
  const reader = isFileBacked ? new Database(db.filename, { readonly: true }) : db;
  let o: string | null;
  let c: string | null;
  try {
    ({ o, c } = reader
      .query("SELECT (SELECT MAX(order_date_utc) FROM raw_orders) AS o, (SELECT MAX(updated_at) FROM raw_customers) AS c")
      .get() as { o: string | null; c: string | null });
  } finally {
    if (reader !== db) reader.close();
  }
  const warnings: string[] = [];
  const updatedMs = c === null ? Number.NaN : Date.parse(c);
  if (Number.isNaN(updatedMs) || now.getTime() - updatedMs > STALE_AFTER_MS) {
    warnings.push(`Stale snapshot: max(customers.updated_at)=${c ?? "none"} is older than 24h`);
  }
  return { maxOrderDateUtc: o, maxCustomerUpdatedAt: c, durationMs, warnings };
}

export function formatReport(report: FreshnessReport): string {
  return [
    `max(order_date_utc)=${report.maxOrderDateUtc ?? "none"}`,
    `max(customers.updated_at)=${report.maxCustomerUpdatedAt ?? "none"}`,
    `duration_ms=${report.durationMs}`,
    ...report.warnings.map((w) => `WARNING: ${w}`),
  ].join("\n");
}
