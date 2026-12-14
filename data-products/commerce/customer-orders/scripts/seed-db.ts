#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");
const DB_PATH = path.join(PROJECT_ROOT, "data/warehouse.sqlite");

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
if (fs.existsSync(DB_PATH)) fs.rmSync(DB_PATH);

const db = new Database(DB_PATH);
db.exec(`
  CREATE TABLE raw_customers (
    customer_id TEXT NOT NULL,
    customer_email TEXT,
    customer_phone TEXT,
    segment TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE raw_orders (
    order_id TEXT NOT NULL,
    order_date_utc TEXT NOT NULL,
    customer_id TEXT NOT NULL,
    gross_cents INTEGER,
    discount_cents INTEGER
  );

  -- Intentional messy source data:
  -- 1. C-101 has two historical snapshots (must deduplicate by latest updated_at)
  -- 2. Raw PII in customer_email and customer_phone (must hash email & drop phone)
  INSERT INTO raw_customers VALUES
    ('C-101', 'EMAIL-TOKEN-101', 'phone-token-101', 'standard', '2026-12-08T08:00:00Z'),
    ('C-101', 'email-token-101', 'phone-token-101', 'vip',      '2026-12-09T01:15:00Z'),
    ('C-102', 'email-token-102',   'phone-token-102', 'standard', '2026-12-09T00:45:00Z'),
    ('C-103', 'email-token-103', 'phone-token-103', 'pro',      '2026-12-09T01:05:00Z');

  -- 3. ORD-002 has NULL discount_cents (must COALESCE to 0)
  -- 4. ORD-003 has discount > gross (must clamp net_revenue_cents >= 0)
  -- 5. ORD-004 is an orphan order whose customer_id isn't in raw_customers (must retain via LEFT JOIN)
  INSERT INTO raw_orders VALUES
    ('ORD-001', '2026-12-09', 'C-101', 12000, 2000),
    ('ORD-002', '2026-12-09', 'C-102',  8500, NULL),
    ('ORD-003', '2026-12-09', 'C-103',  1500, 2000),
    ('ORD-004', '2026-12-09', 'C-999',  4200,  200),
    ('ORD-000', '2026-12-08', 'C-101',  9900,    0);
`);
db.close();

console.log(`Seeded local SQLite warehouse at ${path.relative(PROJECT_ROOT, DB_PATH)} (4 customer snapshots, 5 orders).`);
