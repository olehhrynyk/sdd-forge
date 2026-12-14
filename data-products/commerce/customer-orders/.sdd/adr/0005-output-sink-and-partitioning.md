<!-- sdd-generated-adr -->
<!-- sdd-decision: D-05 -->
# ADR-0005: Output Sink And Partitioning

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0005` |
| Decision ID | `D-05` |
| Topic | `output_sink_and_partitioning` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-11` |
| Initiative | `customer-orders-local` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-5`), the following architectural question required resolution:

> Mart table location: same warehouse.sqlite? Partition model for mart_customer_orders_daily?

### Considered Options

- A: Same warehouse.sqlite, table mart_customer_orders_daily, logical partition by order_date_utc, PK order_id
- B: Separate mart.sqlite file
- C: Parquet/CSV export per date

## Decision

Materialize mart_customer_orders_daily in the existing warehouse.sqlite database. Use order_id as the PRIMARY KEY and create an index on order_date_utc. SQLite has no physical table partitioning here: order_date_utc is the logical Run Partition and the predicate used for bounded replacement and reconciliation. Open source reads without permitting mutation of raw tables.

## Rationale

Resolves OQ-5 with the smallest local-demo sink, enforces Order Grain, and supports bounded date-window re-runs without inventing file-level partitions.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`) under `strict` profile.
