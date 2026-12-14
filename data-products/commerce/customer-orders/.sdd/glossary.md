# Local Data Product Glossary

- **Order Grain**: Exactly 1 row per `order_id` inside `mart_customer_orders_daily`, partitioned by `order_date_utc`.
- **Gross Revenue (`gross_cents`)**: Pre-discount order amount in integer cents.
- **Net Revenue (`net_revenue_cents`)**: `MAX(0, gross_cents - COALESCE(discount_cents, 0))` in integer cents.
- **Pseudonymous Email (`customer_email_hash`)**: Deterministic `SHA-256(salt + ":" + lower(trim(customer_email)))`, replacing raw `customer_email`.
- **Orphan Order**: An order in `raw_orders` whose `customer_id` has no matching row in `raw_customers`; retained via `LEFT JOIN` with `customer_email_hash = NULL` and `segment = 'unknown'`.
- **Customer Snapshot**: One row of `raw_customers`; a customer's attributes as of its `updated_at`. A customer may have many.
- **Latest Customer Snapshot**: The single Customer Snapshot per `customer_id` with the greatest `updated_at`; ties broken by `segment` ASC, then `customer_email_hash` ASC (never by source row order).
- **Run Date / Run Partition**: The one `order_date_utc` a pipeline invocation builds, and the set of mart rows carrying that date.
- **Run Window**: The inclusive, ascending range of Run Dates (`from`..`to`) one invocation builds; a single-date run is a window with `from = to`. Each Run Partition commits in its own transaction.
- **Preflight**: The read-only validation pass over `raw_orders` (order_id uniqueness, required fields, non-negative amounts) that runs before any write in a Run Window; any failure aborts with no write.
