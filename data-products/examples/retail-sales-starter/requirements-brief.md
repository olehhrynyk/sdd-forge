# Requirements Brief — Retail Daily Sales & Margin Analytics Data Product

> Sample human-authored requirements brief imported by `bun run onboard -- --from onboard.yaml`.
> During onboarding, SDD Forge copies this file into `.sdd/tickets/001-requirements.md` and automatically injects it into Discovery, Requirements Q&A, Specification, Planning, and Phase Reviews.

## 1. Business Goal & Problem Statement
Provide regional merchandising and finance teams with a single, reproducible daily summary of gross revenue, net revenue, returns, and gross margin by store and product category. Today analysts reconcile two inconsistent CSV exports by hand, leading to late morning reporting and occasional double-counted restatements.

## 2. Inputs & Data Sources
- **POS Transactions (`raw_pos_transactions`)**: Daily batched transaction rows (`transaction_id`, `store_id`, `category`, `customer_email`, `gross_amount_usd`, `discount_usd`, `cost_usd`, `is_return`, `transaction_date`).
- **Store Reference (`dim_stores`)**: Slowly changing store dimension (`store_id`, `region`, `currency`, `active_flag`).

## 3. Expected Outputs & Serving Layer
- **Serving Output Port**: `mart_retail_sales_starter` in `data/warehouse.sqlite`, governed by `odps.yaml` (ODPS 4.0) and `contracts/odcs/retail-sales-starter.odcs.yaml` (ODCS v3.1).
- **Grain / Primary Key**: 1 row per `(as_of_date, store_id, category)` (`record_id = "{as_of_date}:{store_id}:{category}"`).
- **Metrics**:
  - `order_count` (integer >= 0)
  - `gross_revenue_usd` (number)
  - `net_revenue_usd` (number = `gross_amount_usd - discount_usd - returns`)
  - `gross_margin_usd` (number = `net_revenue_usd - cost_usd`)
  - `unique_customer_hashes` (integer count of distinct salted SHA-256 `customer_email` hashes)

## 4. Non-Functional Requirements, SLAs & Governance
- **PII Protection**: Raw `customer_email` MUST NEVER be persisted to serving marts or logs; hash with SHA-256 + environment salt (`CUSTOMER_HASH_SALT`) before aggregation.
- **Idempotency & Backfills**: Re-running the pipeline for any `--as-of-date YYYY-MM-DD` must delete/replace only that partition and produce byte-identical output checksums.
- **Freshness & Reliability**: Batch completes in <= 5 minutes; 99.5% availability; zero null or duplicate `record_id` values.

## 5. Acceptance Criteria (Definition of Done)
- [ ] All requirements above are traced to `REQ-*` IDs in `.sdd/specs/retail-sales-starter/spec.md`.
- [ ] Public Python/TypeScript seams have red-green unit & integration tests verifying idempotency, return handling, and zero raw PII leakage.
- [ ] `bun run reconcile -- --root data-products/examples/retail-sales-starter` and `bun run compile -- --check --root data-products/examples/retail-sales-starter` pass with zero errors.
