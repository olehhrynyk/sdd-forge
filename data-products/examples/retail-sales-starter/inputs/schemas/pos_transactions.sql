-- Upstream POS transactions & store dimension DDL (reference input schema)
CREATE TABLE raw_pos_transactions (
  transaction_id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL,
  category TEXT NOT NULL,
  customer_email TEXT,
  gross_amount_usd REAL NOT NULL,
  discount_usd REAL NOT NULL DEFAULT 0.0,
  cost_usd REAL NOT NULL,
  is_return INTEGER NOT NULL DEFAULT 0,
  transaction_date TEXT NOT NULL
);

CREATE TABLE dim_stores (
  store_id TEXT PRIMARY KEY,
  region TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  active_flag INTEGER NOT NULL DEFAULT 1
);
