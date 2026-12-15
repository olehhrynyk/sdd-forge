<!-- sdd-generated-adr -->
<!-- sdd-decision: DEC-OQ-7 -->
# ADR-0007: Null Handling Rules

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0007` |
| Decision ID | `DEC-OQ-7` |
| Topic | `null_handling_rules` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-14` |
| Initiative | `lviv-weather-forecast` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-7`), the following architectural question required resolution:

> Null handling for API gaps (null temp/precip) and predicted_* on historical rows?

### Considered Options

- A: reject run if key/date null; null API metric -> NULL stored, excluded from MAE/RMSE; predicted_* NULL on historical rows (recommended)
- B: impute with rolling mean

## Decision

Fail the run on a null or duplicate weather_date. Preserve missing source temperature, precipitation, wind, or weather-code metrics as SQL NULL without imputation; exclude rows missing the evaluated target from MAE/RMSE denominators and report the evaluated count. Keep predicted_temp_mean_c, predicted_precip_mm, and prediction deltas NULL on historical rows, and guard empty metric denominators by returning NULL metrics.

## Rationale

This preserves source truth, prevents fabricated observations, and makes model evaluation coverage explicit.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`, `open-data-product`) under `strict` profile.
