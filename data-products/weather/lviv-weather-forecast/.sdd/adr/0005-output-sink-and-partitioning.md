<!-- sdd-generated-adr -->
<!-- sdd-decision: DEC-OQ-5 -->
# ADR-0005: Output Sink And Partitioning

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0005` |
| Decision ID | `DEC-OQ-5` |
| Topic | `output_sink_and_partitioning` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-14` |
| Initiative | `lviv-weather-forecast` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-5`), the following architectural question required resolution:

> Iceberg write mode and partitioning?

### Considered Options

- A: overwrite whole table per run (keeps grain=date unique), unpartitioned (recommended, ~38 rows)
- B: upsert by date, partition by month

## Decision

Atomically replace the complete weather.lviv_daily_raw Iceberg table contents for each bounded run, enforcing one row per weather_date, and leave the approximately 38-row table unpartitioned. Capture the resulting snapshot ID.

## Rationale

Whole-table atomic replacement is the simplest deterministic and idempotent write for this tiny bounded dataset; partitioning adds no query or SLA benefit.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`, `open-data-product`) under `strict` profile.
