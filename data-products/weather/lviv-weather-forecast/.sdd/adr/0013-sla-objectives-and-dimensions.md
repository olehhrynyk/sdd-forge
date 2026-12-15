<!-- sdd-generated-adr -->
<!-- sdd-decision: DEC-OQ-13 -->
# ADR-0013: Sla Objectives And Dimensions

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0013` |
| Decision ID | `DEC-OQ-13` |
| Topic | `sla_objectives_and_dimensions` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-14` |
| Initiative | `lviv-weather-forecast` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-13`), the following architectural question required resolution:

> Uptime/latency objectives for a local read-only SQLite file?

### Considered Options

- A: drop uptime 99.5%/latency 60 min as unsubstantiated; keep freshness + pipeline success only (recommended)
- B: keep as is

## Decision

Remove the unsubstantiated 99.5% uptime and 60-minute service-latency objectives. Declare only measurable batch objectives: updateFrequency 1440 minutes relative to a requested run and 99% pipeline completion within 120000 milliseconds, with success and freshness measured by Stage 6 verification. Do not promise availability for a local SQLite artifact.

## Rationale

A local read-only file has no continuously operated service whose uptime or request latency can be truthfully guaranteed.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`, `open-data-product`) under `strict` profile.
