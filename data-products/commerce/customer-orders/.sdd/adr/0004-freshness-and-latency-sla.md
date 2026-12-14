<!-- sdd-generated-adr -->
<!-- sdd-decision: D-04 -->
# ADR-0004: Freshness And Latency Sla

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0004` |
| Decision ID | `D-04` |
| Topic | `freshness_and_latency_sla` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-11` |
| Initiative | `customer-orders-local` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-4`), the following architectural question required resolution:

> Freshness/latency SLA for raw_orders (no ingestion timestamp column) and raw_customers (latest snapshot 2026-12-09T01:15:00Z)?

### Considered Options

- A: No enforced SLA for the local demo; record observed max(updated_at)/max(order_date_utc) in reconcile output as informational
- B: Mart rebuilt within N minutes of invocation; staleness warning if max(raw_customers.updated_at) older than 24h
- C: Add an ingestion timestamp to raw_orders and enforce SLA on it

## Decision

For this local demo, enforce no source freshness or ingestion-latency SLA because raw_orders has no ingestion timestamp and the fixtures are intentionally historical. Each run and reconciliation must report max(raw_orders.order_date_utc), max(raw_customers.updated_at), and pipeline duration as informational metrics; emit a non-blocking staleness warning when max(raw_customers.updated_at) is more than 24 hours before invocation. Record true raw_orders load latency as not measurable. The mart processing SLA is completion within 5 minutes per Run Partition on the local reference dataset; exceeding it fails runtime SLA conformance but does not rewrite already committed earlier partitions.

## Rationale

Resolves OQ-4 without claiming an unmeasurable ingestion SLA, while providing an explicit, testable processing-latency target and observable freshness signals. The observed latest customer snapshot is 2026-12-09T01:15:00Z.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`) under `strict` profile.
