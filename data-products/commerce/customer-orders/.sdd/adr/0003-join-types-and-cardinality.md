<!-- sdd-generated-adr -->
<!-- sdd-decision: D-03 -->
# ADR-0003: Join Types And Cardinality

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0003` |
| Decision ID | `D-03` |
| Topic | `join_types_and_cardinality` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-11` |
| Initiative | `customer-orders-local` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-3`), the following architectural question required resolution:

> Confirm join semantics: raw_orders LEFT JOIN Latest Customer Snapshot on customer_id, 1 row per order_id, orphans kept with hash NULL and segment 'unknown'; duplicate order_id handling?

### Considered Options

- A: LEFT JOIN, orphans retained, Preflight aborts on duplicate order_id
- B: LEFT JOIN, duplicate order_id deduped by latest row
- C: INNER JOIN, drop orphans

## Decision

Deduplicate raw_customers to exactly one Latest Customer Snapshot per non-NULL customer_id using updated_at DESC, segment ASC, then customer_email_hash ASC as deterministic tie-breaks. LEFT JOIN raw_orders to that snapshot on customer_id as N:1, retaining every order, including NULL or unmatched customer_id rows, with customer_email_hash = NULL and segment = 'unknown'. Enforce exactly one mart row per order_id; Preflight rejects duplicate or NULL order_id and aborts the Run Window before any write rather than deduplicating orders.

## Rationale

Resolves OQ-3, prevents customer-snapshot fan-out, preserves orphan orders, and makes the Order Grain an enforced input contract rather than an arbitrary source-row choice.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`) under `strict` profile.
