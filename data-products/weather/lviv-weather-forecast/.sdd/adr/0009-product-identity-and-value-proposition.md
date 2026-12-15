<!-- sdd-generated-adr -->
<!-- sdd-decision: DEC-OQ-9 -->
# ADR-0009: Product Identity And Value Proposition

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0009` |
| Decision ID | `DEC-OQ-9` |
| Topic | `product_identity_and_value_proposition` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-14` |
| Initiative | `lviv-weather-forecast` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-9`), the following architectural question required resolution:

> Owner/steward identities and product identity?

### Considered Options

- A: replace company.internal placeholders with a single placeholder owner you supply (needs answer)
- B: generic role aliases e.g. weather-owner@example.org

## Decision

Keep productID weather-lviv-weather-forecast-v1 as the stable identity until the v2 breaking contract projection is authored, and name the product Lviv Weather History, Forecast & Prediction Data Product. Its value proposition is a reproducible local comparison of recent Lviv observations, Open-Meteo forecasts, and transparent statistical predictions. Use public role aliases weather-owner@example.org as data holder/owner and weather-steward@example.org as steward/support until named accountable contacts are ratified; release publication must replace placeholders with real accountable identities.

## Rationale

Role aliases remove misleading company.internal identities while keeping ownership responsibilities explicit during draft requirements.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`, `open-data-product`) under `strict` profile.
