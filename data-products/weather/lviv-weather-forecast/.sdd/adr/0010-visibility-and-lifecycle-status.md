<!-- sdd-generated-adr -->
<!-- sdd-decision: DEC-OQ-10 -->
# ADR-0010: Visibility And Lifecycle Status

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0010` |
| Decision ID | `DEC-OQ-10` |
| Topic | `visibility_and_lifecycle_status` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-14` |
| Initiative | `lviv-weather-forecast` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-10`), the following architectural question required resolution:

> Visibility and lifecycle status?

### Considered Options

- A: visibility public, status draft until Gate 6 then active (recommended)
- B: stay internal

## Decision

Set visibility to public and lifecycle status to draft through implementation and verification; change status to active only after Gate 6 promotion.

## Rationale

The data is constitutionally public, but an unverified local product must not be represented as active.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`, `open-data-product`) under `strict` profile.
