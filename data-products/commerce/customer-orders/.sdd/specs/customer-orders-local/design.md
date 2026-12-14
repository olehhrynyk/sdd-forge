# Design: Customer Orders Daily Mart

## Architecture
Two deep modules behind narrow seams, with one CLI adapter (`scripts/run-pipeline.ts`) that parses `--from/--to`, reads the salt from the environment, and calls the seams.

1. `deduplicateCustomers(snapshots, salt)`: pure function. Input: snapshot rows and the salt. It hashes each email (REQ-07), orders by `updated_at` DESC, `segment` ASC, `customer_email_hash` ASC NULLS LAST, and returns one Latest Customer Snapshot per non-NULL `customer_id` with `customer_email_hash` attached.
2. `buildCustomerOrdersDaily(db, {from, to}, salt)`: runs Preflight over the whole window, then per date in ascending order opens a transaction, deletes `order_date_utc = d`, inserts rebuilt rows, and commits. Any error rolls back that date and rethrows.

## Invariants
- No write occurs until Preflight passes for the whole window (REQ-02).
- The mart schema has no raw PII columns (REQ-08).
- The hash is computed once per snapshot with `lower(trim(email))` (REQ-07).
- The delete+insert on one date happens in a single transaction (REQ-09, REQ-10).

## Data Flow
raw_customers -> hash+dedup -> LEFT JOIN raw_orders (filtered to the date) -> net revenue -> partition replace.

## Decisions Mapping
D-01 -> REQ-02/07/08; D-02 -> REQ-02/06; D-03 -> REQ-02/03/04/05; D-04 -> REQ-13/14; D-05 -> REQ-12; D-06 -> REQ-01/09/10/11.

## Public Testing Seams
See spec.md. Seams are `deduplicateCustomers` and `buildCustomerOrdersDaily`; tests use an in-memory SQLite database seeded with fixture rows.
