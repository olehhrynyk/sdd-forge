<!-- sdd-generated-adr -->
<!-- sdd-decision: DEC-OQ-15 -->
# ADR-0015: Pii And Ethical Compliance

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0015` |
| Decision ID | `DEC-OQ-15` |
| Topic | `pii_and_ethical_compliance` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-14` |
| Initiative | `lviv-weather-forecast` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-15`), the following architectural question required resolution:

> Ethical/usage note: predictions are statistical, not official forecasts?

### Considered Options

- A: add disclaimer in ODPS description and dashboard (recommended)
- B: none

## Decision

State in the ODPS description, documentation, and dashboard that model predictions are experimental statistical estimates, not official weather forecasts or safety advice; disclose the 30-day training window, 7-day horizon, source gaps, uncertainty, and Open-Meteo attribution. Do not use the output for emergency or life-safety decisions.

## Rationale

Transparent limitations prevent the comparison feature from being mistaken for an authoritative forecast while confirming zero-PII processing.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`, `open-data-product`) under `strict` profile.
