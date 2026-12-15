<!-- sdd-generated-adr -->
<!-- sdd-decision: DEC-OQ-14 -->
# ADR-0014: Data Quality Objectives And Dimensions

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0014` |
| Decision ID | `DEC-OQ-14` |
| Topic | `data_quality_objectives_and_dimensions` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-14` |
| Initiative | `lviv-weather-forecast` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-14`), the following architectural question required resolution:

> Quality objectives?

### Considered Options

- A: uniqueness 100% on weather_date, completeness 100% on keys, Iceberg-to-SQLite row parity, temp range -50..50 C (recommended)
- B: uniqueness+completeness only

## Decision

Require 100% uniqueness and non-null completeness for weather_date in mart_lviv_weather_daily and run_id in mart_lviv_model_metrics; zero duplicate dates in Iceberg; exact Iceberg-to-daily-mart row-count parity; valid record_type values; temperatures within -50..50 C when non-null; precipitation >=0 and wind >=0 when non-null; prediction fields populated only for forecast rows; and contract/schema consistency. Stage 6 must execute these checks.

## Rationale

These objectives cover key integrity, cross-layer consistency, validity, and prediction semantics while allowing honest source-metric nulls.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`, `open-data-product`) under `strict` profile.
