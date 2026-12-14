<!-- sdd-generated-adr -->
<!-- sdd-decision: D-02 -->
# ADR-0002: Null Handling Rules

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0002` |
| Decision ID | `D-02` |
| Topic | `null_handling_rules` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-11` |
| Initiative | `customer-orders-local` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-2`), the following architectural question required resolution:

> Behavior for NULL gross_cents (reject in Preflight vs treat as 0)? Also: NULL customer_email on a Latest Customer Snapshot?

### Considered Options

- A: Preflight rejects NULL/negative gross_cents and aborts the Run Window with no write
- B: COALESCE gross_cents to 0 and continue
- C: Quarantine offending rows and continue

## Decision

Preflight rejects any Run Window containing NULL or negative gross_cents and aborts before all writes, so gross_cents is never coerced to zero. Compute net_revenue_cents as MAX(0, gross_cents - COALESCE(discount_cents, 0)). A NULL customer_email on the Latest Customer Snapshot yields customer_email_hash = NULL and does not reject the order.

## Rationale

Resolves OQ-2, prevents silent revenue understatement, and applies the constitution's explicit discount null guard and non-negative net-revenue clamp.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`) under `strict` profile.
