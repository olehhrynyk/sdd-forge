<!-- sdd-generated-adr -->
<!-- sdd-decision: DEC-OQ-3 -->
# ADR-0003: Freshness And Latency Sla

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0003` |
| Decision ID | `DEC-OQ-3` |
| Topic | `freshness_and_latency_sla` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-14` |
| Initiative | `lviv-weather-forecast` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-3`), the following architectural question required resolution:

> Freshness SLA for odps.yaml/ODCS (batch-on-demand pipeline)?

### Considered Options

- A: updated_at_utc within 24h of last run, 99% of runs complete <120s (recommended)
- B: 6h
- C: no freshness SLA, per-run only

## Decision

For the batch-on-demand product, define freshness as updated_at_utc no more than 24 hours before the most recent successful requested run, and define pipeline latency as 99% of runs completing within 120 seconds. Do not claim continuous source freshness between requested runs.

## Rationale

These objectives are measurable at the pipeline boundary and do not imply a scheduler or continuously available service.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`, `open-data-product`) under `strict` profile.
