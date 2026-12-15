<!-- sdd-generated-adr -->
<!-- sdd-decision: DEC-OQ-12 -->
# ADR-0012: Pricing Or Internal Access Tiers

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0012` |
| Decision ID | `DEC-OQ-12` |
| Topic | `pricing_or_internal_access_tiers` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-14` |
| Initiative | `lviv-weather-forecast` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-12`), the following architectural question required resolution:

> Pricing plan?

### Considered Options

- A: single free public plan, 0.00 USD (recommended)
- B: keep Internal Domain Consumer plan

## Decision

Publish one free public pricing plan at 0.00 USD, with no billing duration, metering, transaction quota, or internal access tier.

## Rationale

The local file product is freely accessible public data and has no commercial or metered service.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`, `open-data-product`) under `strict` profile.
