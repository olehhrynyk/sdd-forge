# Technical Design: Customer Orders Daily Mart

## Architecture & Module Boundaries
- **Staging layer**: `stg_orders` and `stg_customers_dedup` normalize types, null guards, and PII hashing before joins.
- **Mart layer**: `mart_customer_orders_daily` merges deduplicated staging rows into `mart.customer_orders_daily` keyed by `order_id`.

## Public Testing Seams
1. **Primary Seam (`mart_customer_orders_daily` build interface)**:
   - *Catches*: Grain fan-out, null-guard regressions, PII leakage, non-idempotent double-run duplicates.
   - *Misses*: Warehouse scheduler cron syntax (verified in Stage 6 `/sdd-reconcile`).

## Safety & Invariants
- Idempotent `MERGE` keyed on `order_id` scoped to parameterized `run_date_utc`.
- Salted hash secret injected via runtime secret manager (never committed to SQL or logs).
- Explicit `COALESCE(discount_cents, 0)` and `NULLIF` denominator guards.
