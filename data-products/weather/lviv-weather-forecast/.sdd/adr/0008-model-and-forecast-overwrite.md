<!-- sdd-generated-adr -->
<!-- sdd-decision: DEC-OQ-8 -->
# ADR-0008: Model And Forecast Overwrite

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0008` |
| Decision ID | `DEC-OQ-8` |
| Topic | `model_and_forecast_overwrite` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-14` |
| Initiative | `lviv-weather-forecast` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-8`), the following architectural question required resolution:

> Prediction model and whether new forecasts overwrite prior forecasts for the same date?

### Considered Options

- A: damped trend + AR(1) blend, 7-day holdout backtest; latest run overwrites, history not kept; metrics keep one row per run_id (recommended)
- B: keep forecast vintages (PK weather_date+run_id)

## Decision

Use the deterministic statistical forecaster defined in the glossary: damped linear trend blended with rolling 7-day mean/AR(1), evaluated on the latest 7 eligible historical days. Each successful run atomically overwrites the latest weather_date rows and forecast/prediction values; do not retain forecast vintages. Retain one metrics row per deterministic run_id, with identical reruns upserting rather than duplicating it.

## Rationale

Latest-state serving matches the primary-key contract and local dashboard need; metrics remain auditable without expanding scope to vintage history.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`, `open-data-product`) under `strict` profile.
