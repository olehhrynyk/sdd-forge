<!-- sdd-generated-adr -->
<!-- sdd-decision: DEC-OQ-2 -->
# ADR-0002: Output Ports And Access Protocol

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0002` |
| Decision ID | `DEC-OQ-2` |
| Topic | `output_ports_and_access_protocol` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-14` |
| Initiative | `lviv-weather-forecast` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-2`), the following architectural question required resolution:

> Replace or version the existing mart_lviv_weather_forecast port (REV-3)?

### Considered Options

- A: replace with two SQLite ports mart_lviv_weather_daily + mart_lviv_model_metrics, accessURL data/serving.sqlite, no auth (recommended)
- B: keep old port, add new as v2

## Decision

Replace the obsolete mart_lviv_weather_forecast warehouse port with two local read-only SQLite SQL ports for mart_lviv_weather_daily and mart_lviv_model_metrics at data/serving.sqlite, with authenticationMethod none. Treat this as a breaking v2 product/contract change; do not retain a fictitious legacy port, and require Gate 3 data-product-owner approval of the major-version change.

## Rationale

Only the two SQLite marts are in the ticket and actual consumer architecture; retaining the legacy port would publish a nonexistent and schema-incompatible interface.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`, `open-data-product`) under `strict` profile.
