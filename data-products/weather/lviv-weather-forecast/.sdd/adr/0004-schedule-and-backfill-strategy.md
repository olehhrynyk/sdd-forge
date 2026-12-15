<!-- sdd-generated-adr -->
<!-- sdd-decision: DEC-OQ-4 -->
# ADR-0004: Schedule And Backfill Strategy

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0004` |
| Decision ID | `DEC-OQ-4` |
| Topic | `schedule_and_backfill_strategy` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-14` |
| Initiative | `lviv-weather-forecast` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-4`), the following architectural question required resolution:

> Scheduling and backfill?

### Considered Options

- A: manual on-demand CLI only; backfill = re-run, past_days=30 window (recommended)
- B: daily cron
- C: extend past_days beyond 30 for backfill

## Decision

Run only through the manual on-demand CLI; configure no cron schedule. The standard replay/backfill is an idempotent rerun of the bounded past_days=30 and forecast_days=7 window, with the run reference date/window parameterized for deterministic historical replay. Broader history is out of scope.

## Rationale

This matches the local product brief while satisfying bounded, repeatable backfill safety.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`, `open-data-product`) under `strict` profile.
