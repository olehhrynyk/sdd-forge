<!-- sdd-generated-adr -->
<!-- sdd-decision: DEC-OQ-11 -->
# ADR-0011: Licensing And Usage Restrictions

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0011` |
| Decision ID | `DEC-OQ-11` |
| Topic | `licensing_and_usage_restrictions` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-14` |
| Initiative | `lviv-weather-forecast` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-11`), the following architectural question required resolution:

> License (Open-Meteo data is CC BY 4.0, attribution required)?

### Considered Options

- A: CC-BY-4.0 with Open-Meteo attribution (recommended)
- B: CC0
- C: keep INTERNAL-ANALYTICS-1.0

## Decision

License the redistributed data product under SPDX CC-BY-4.0 and visibly attribute Open-Meteo in ODPS metadata, documentation, and the dashboard. Permit redistribution and commercial reuse subject to attribution; impose no additional geographic-residency or field-of-use restrictions.

## Rationale

This carries forward the source attribution obligation without inventing incompatible internal restrictions.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`, `open-data-product`) under `strict` profile.
