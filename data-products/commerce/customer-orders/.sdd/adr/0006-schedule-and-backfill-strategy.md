<!-- sdd-generated-adr -->
<!-- sdd-decision: D-06 -->
# ADR-0006: Schedule And Backfill Strategy

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0006` |
| Decision ID | `D-06` |
| Topic | `schedule_and_backfill_strategy` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-11` |
| Initiative | `customer-orders-local` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-6`), the following architectural question required resolution:

> Invocation model and backfill semantics: how is a Run Window specified, and how are re-runs applied?

### Considered Options

- A: On-demand CLI with --from/--to (inclusive); each Run Partition committed in its own transaction via MERGE/delete-insert on order_date_utc; ascending order; failure leaves earlier partitions committed
- B: Daily scheduled run only, no backfill
- C: Whole-window single transaction

## Decision

Invoke the pipeline on demand through a CLI requiring ISO-8601 UTC calendar-date --from and --to arguments, both inclusive, with from <= to; a single date uses equal values. Process Run Partitions in ascending order. After whole-window read-only Preflight succeeds, apply each date in its own transaction using atomic partition replacement (delete that order_date_utc then insert the fully rebuilt partition), never blind append. Re-runs use the same bounded operation and must produce identical row counts and revenue sums. A partition failure rolls back that partition and stops the run while earlier committed partitions remain. The demo installs no scheduler; document 02:00 UTC daily invocation as the recommended external schedule and use explicit windows for backfills and late-arriving corrections.

## Rationale

Resolves OQ-6, matches the glossary's Run Window transaction boundary, and makes normal runs, backfills, late-arriving corrections, and retries deterministic and idempotent.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`) under `strict` profile.
