# Specification: Customer Orders Daily Mart

## Problem Statement
Build `mart_customer_orders_daily` in `warehouse.sqlite` from `raw_orders` and `raw_customers`: one row per order, pseudonymized customer identity, guarded net revenue, idempotent per-date writes.

## Assumptions
- `raw_orders` and `raw_customers` have no enforced PKs; uniqueness is checked by Preflight, not trusted (D-03).
- `raw_orders` has no ingestion timestamp, so source load latency is not measurable (D-04).
- `CUSTOMER_EMAIL_SALT` is supplied by the environment at run time (D-01).
- Fixtures are historical (2026-12-08..2026-12-09); freshness is informational only.
- SQLite offers no physical partitioning; `order_date_utc` is a logical partition (D-05).
- All amounts are integer cents.

## Requirements
- REQ-01: The pipeline MUST accept `--from` and `--to` as inclusive ISO-8601 UTC dates with `from <= to`, and reject invalid input before any read or write.
- REQ-02: Preflight MUST run read-only and abort with no write if any of the following holds: the salt is unset or empty; any `gross_cents` in the Run Window is NULL or negative; any `order_id` in the Run Window is NULL; any `order_id` in the Run Window is duplicated anywhere in `raw_orders` (global source uniqueness, across all `order_date_utc` values, not only the window); or any `order_id` in the Run Window already exists in `mart_customer_orders_daily` under a different `order_date_utc` (cross-partition conflict). The Run Partition replacement in REQ-09 therefore never needs to delete outside its own date, and the global `PRIMARY KEY (order_id)` cannot be violated by an insert.
- REQ-03: `deduplicateCustomers(snapshots, salt)` MUST compute `customer_email_hash` per REQ-07 from the supplied salt, and MUST return exactly one Latest Customer Snapshot per non-NULL `customer_id`, ordered by `updated_at` DESC, `segment` ASC, `customer_email_hash` ASC NULLS LAST (snapshots with a NULL `customer_email_hash` sort after all non-NULL hashes).
- REQ-04: `buildCustomerOrdersDaily` MUST LEFT JOIN orders to Latest Customer Snapshots on `customer_id` and emit exactly one row per `order_id`.
- REQ-05: An Orphan Order, or an order with NULL `customer_id`, MUST be retained with `customer_email_hash = NULL` and `segment = 'unknown'`.
- REQ-06: `net_revenue_cents` MUST equal `MAX(0, gross_cents - COALESCE(discount_cents, 0))`.
- REQ-07: `customer_email_hash` MUST equal `SHA-256(salt + ':' + lower(trim(customer_email)))` as hex; NULL email yields NULL hash.
- REQ-08: The mart MUST NOT contain `customer_email` or `customer_phone`, and the salt MUST NOT be persisted or logged.
- REQ-09: Each Run Partition MUST be written in its own transaction by deleting that `order_date_utc` and inserting the rebuilt rows. Blind append is forbidden.
- REQ-10: Re-running any window MUST yield identical row counts and revenue sums.
- REQ-11: Partitions MUST be processed in ascending date order. A partition failure MUST roll back that partition and stop the run; earlier committed partitions remain.
- REQ-12: The mart MUST have `PRIMARY KEY (order_id)` and an index on `order_date_utc`. Raw tables MUST NOT be mutated: file-backed builds MUST read raw tables through a separate `{ readonly: true }` SQLite connection on `db.filename`, and shared `:memory:` test handles MUST install DML guards rejecting `INSERT`/`UPDATE`/`DELETE` on raw tables.
- REQ-13: Each run MUST report `max(raw_orders.order_date_utc)`, `max(raw_customers.updated_at)` and duration. It MUST emit a non-blocking warning when `max(raw_customers.updated_at)` is over 24h before invocation.
- REQ-14: Each Run Partition MUST complete within 5 minutes (300 seconds) on the local reference dataset; a Run Partition exceeding 5 minutes FAILS runtime SLA conformance in verification.
- REQ-15: Every scan, test, and reconciliation run MUST append a verdict row to `.sdd/audit/customer-orders-local.tsv`.

## Entities & Grain
- Source `raw_customers`: many snapshots per `customer_id`. PII: `customer_email`, `customer_phone`.
- Source `raw_orders`: intended grain `order_id`; nullable `gross_cents`, `discount_cents`.
- Target `mart_customer_orders_daily`: grain one row per `order_id`, logical partition `order_date_utc`, PK `order_id`.

## Transformations & Join Semantics
- Dedup customers to the Latest Customer Snapshot (REQ-03), then `raw_orders LEFT JOIN snapshot ON customer_id` as N:1 (REQ-04).
- Orders are never deduplicated; duplicates anywhere in `raw_orders`, or a cross-date clash with the mart, abort Preflight (REQ-02).
- Net revenue per REQ-06; orphans per REQ-05.

## Data Quality Rules
- `order_id` is NOT NULL and globally unique across `raw_orders` and across all mart partitions (a window order whose `order_id` sits in the mart under another date aborts Preflight); `gross_cents` is NOT NULL and >= 0 (Preflight).
- `net_revenue_cents >= 0` and `discount_cents` is NULL-guarded.
- Mart row count per date equals the source order count for that date.
- No mart column matches an email or phone pattern (verified by `/sdd-reconcile`).

## PII Treatments
| Column | Treatment |
|---|---|
| `customer_email` | Salted SHA-256 into `customer_email_hash`; raw value dropped |
| `customer_phone` | Dropped; never hashed or retained |
| Salt | `CUSTOMER_EMAIL_SALT` env var only; Preflight fails if missing |

Gate 2 `data_steward` approval covers these treatments.

## SLA & Schedule
- On-demand CLI; recommended external schedule is daily at 02:00 UTC. No scheduler is installed.
- Processing SLA: 5 minutes per Run Partition (REQ-14).
- No source freshness SLA is enforced; the informational metrics and 24h warning are in REQ-13.
- Backfills and late-arriving corrections use explicit windows (REQ-09, REQ-10).

## Warnings & Known Caveats
- True `raw_orders` load latency is not measurable (no ingestion timestamp).
- The salt must stay stable across runs, otherwise hashes change and idempotency is lost.
- The Preflight abort is strict: a single bad order blocks its entire window.
- An order whose `order_date_utc` changed in the source after it was loaded (same `order_id`, new date) aborts Preflight via the cross-partition check; repair is out of scope and requires manual removal of the stale mart row.
- The orphan order in the current fixtures surfaces as `segment = 'unknown'`.
- Constitution rule 1 names the column `customer_email_hash`; `customer_phone` is simply absent from the mart.

## Public Testing Seams
| Seam | Catches | Misses |
|---|---|---|
| `deduplicateCustomers(snapshots, salt)` | Tie-break order by hash, multi-snapshot fan-out, NULL `customer_id`, hash value | Join behavior, partition writes |
| `buildCustomerOrdersDaily(db, window, salt)` | Grain, orphans, net revenue clamp, hashing, PII absence, idempotent re-run, rollback, Preflight aborts | CLI argument parsing, wall-clock SLA |

Tests assert observable mart rows only, never private helpers.

## Out of Scope
- Scheduler installation, parquet/CSV export, orphan quarantine, order deduplication, ingestion-latency SLA, salt rotation.

## Doubt-Driven Challenge
Performed inline by spec_author (no nested subagents) against PII and irreversible-write triggers.
- Salt rotation or unset: unset/empty aborts in Preflight (REQ-02); rotation breaks idempotency and is out of scope (Caveats).
- Email case/whitespace variants hashing differently: normalized by `lower(trim())` (REQ-07).
- Tie-break on hash when two snapshots share `updated_at` and `segment`: deterministic because the hash is derived from the supplied salt (REQ-03); identical hashes mean identical emails, so either row is equivalent for output.
- NULL email snapshots tie-break: NULL hash sorts last under ASC with NULLS LAST; stated here as the rule.
- Partial-window failure leaves earlier partitions committed (REQ-11); accepted, re-run is idempotent (REQ-10).
- Salt leakage via logs or errors: forbidden by REQ-08; tests must assert absence.
Outcome: one ambiguity (NULL ordering) resolved above; no unresolved findings.
