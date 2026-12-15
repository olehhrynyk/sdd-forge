<!-- sdd-generated-adr -->
<!-- sdd-decision: DEC-OQ-1 -->
# ADR-0001: Pii Classification And Treatment

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0001` |
| Decision ID | `DEC-OQ-1` |
| Topic | `pii_classification_and_treatment` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-14` |
| Initiative | `lviv-weather-forecast` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-1`), the following architectural question required resolution:

> Confirm zero PII and classification 'public' for all columns of both marts and Iceberg table; replace ODCS 'internal' classification?

### Considered Options

- A: public/no PII everywhere, replace ODCS classification (recommended)
- B: keep internal

## Decision

Classify every column in weather.lviv_daily_raw, mart_lviv_weather_daily, and mart_lviv_model_metrics as public and non-PII. Replace the legacy ODCS internal classifications; system-generated run_id and iceberg_snapshot_id are non-personal identifiers. Store and log no credentials or PII.

## Rationale

The source is keyless public meteorological data for a city centroid, and the constitution mandates zero PII and public data only.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`, `open-data-product`) under `strict` profile.
