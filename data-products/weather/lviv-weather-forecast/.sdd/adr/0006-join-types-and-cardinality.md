<!-- sdd-generated-adr -->
<!-- sdd-decision: DEC-OQ-6 -->
# ADR-0006: Join Types And Cardinality

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0006` |
| Decision ID | `DEC-OQ-6` |
| Topic | `join_types_and_cardinality` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-14` |
| Initiative | `lviv-weather-forecast` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-6`), the following architectural question required resolution:

> How are observed, Open-Meteo forecast and model prediction combined in mart_lviv_weather_daily?

### Considered Options

- A: one row per weather_date from Iceberg (1:1), predictions LEFT JOINed on date; predictions only for forecast dates (recommended)
- B: separate prediction table

## Decision

Use the deduplicated latest Iceberg snapshot as the one-row-per-weather_date driving set. Map observed/Open-Meteo values 1:1 from that row and LEFT JOIN a prediction set that is unique by weather_date; prediction rows exist only for forecast dates. Assert non-null, unique join keys before materialization to prevent fan-out.

## Rationale

A LEFT 1:1 join preserves all source dates while allowing historical prediction columns to remain absent.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`, `open-data-product`) under `strict` profile.
