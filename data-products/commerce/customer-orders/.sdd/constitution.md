# Local Data Product Constitution

1. **Zero Raw PII Downstream**: `customer_email` must be salted SHA-256 hashed (`customer_email_hash`); `customer_phone` must be dropped before mart materialization.
2. **Idempotent MERGE Writes**: Re-running the pipeline for any `order_date_utc` must yield identical row counts and revenue sums.
3. **Explicit Null Guards**: Every nullable financial column (`discount_cents`) must use `COALESCE(..., 0)` and clamp `net_revenue_cents >= 0`.
4. **Seam-First Testing**: Tests assert observable table outputs via public seams (`deduplicateCustomers`, `buildCustomerOrdersDaily`), never private internals.
5. **Evidence in `.sdd/audit/`**: Every scan, test, and reconciliation run appends verifiable verdicts to `.sdd/audit/customer-orders-local.tsv`.
6. **Single-File SQLite Read-Only Raw Boundary**: Because `data/warehouse.sqlite` holds both raw source tables and target marts in one SQLite file, keep the public mart seam single-handle (`buildCustomerOrdersDaily(db, window, salt)`), read raw tables through a separate `{ readonly: true }` connection when file-backed (`db.filename !== ":memory:"`), and guard shared `:memory:` test handles with DML triggers (`INSERT`/`UPDATE`/`DELETE`) rather than requiring DDL-level blocking on a caller-owned writable connection.
