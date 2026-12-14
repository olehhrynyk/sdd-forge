# Tasks: Customer Orders Daily Mart

- [ ] T-01: Build staging deduplication & PII hashing slice (`stg_customers_dedup` + seam tests) — blocked_by: none
- [ ] T-02: Build idempotent `mart_customer_orders_daily` MERGE slice with null guards — blocked_by: T-01
- [ ] T-03: Add data quality & PII-leak reconciliation assertions — blocked_by: T-02
