---
name: sdd-reconcile
description: Stage 6 runtime data verifier for the Data Engineering pack. Validates actual pipeline outputs for row counts, duplicate keys, PII leakage, quality rules, SLA conformance, and volume anomalies before Gate 6 promotion.
disable-model-invocation: true
---

# SDD Reconcile (Data Engineering Pack — Stage 6 Runtime Verifier)

## Overview

Verifies real output data produced by a pipeline run against the approved specification in `.sdd/specs/<module>/spec.md` and confirmed decisions in `.sdd/context.yaml`.

## When to Use

- Invoked by `/sdd-verify` (or directly) after running the data pipeline in staging or CI/CD.
- Re-run whenever Gate 6 returns `investigate`.

**When NOT to Use:** Before Stage 5 (`/sdd-review`) passes and the pipeline has actually executed.

## Verification Checks

Run every check via read-only `tool:db_inspector` and record exact queries + observed metrics in `.sdd/audit/<initiative_id>.tsv`:

1. **Row Counts & Completeness**: Compare source-to-target row counts against expected join/filter ratios from `spec.md`.
2. **Duplicate Grain / Primary Keys**: Confirm `COUNT(*) == COUNT(DISTINCT <grain_key>)` (zero unexpected fan-out).
3. **PII Leak Scan in Output**: Inspect output schema and run pattern assertions confirming every flagged PII column was masked, hashed, tokenized, or excluded per confirmed `decisions`.
4. **Data Quality Assertions**: Execute every NOT NULL, accepted-values, referential integrity, and range rule defined in `spec.md#Data Quality Rules`.
5. **SLA Conformance**: Verify run duration and data freshness meet confirmed SLA thresholds.
6. **Volume Anomaly Detection**: Compare output row/byte counts against historical rolling baseline (flag deviations beyond configured threshold).

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "The SQL compiled and dbt tests passed on fixtures, skip live reconciliation." | Fixtures miss skew, unexpected NULLs, silent join fan-outs, and real PII values in production-like data. |

## Exit Criteria

- [ ] All 6 reconciliation checks executed with concrete metrics logged to `.sdd/audit/`.
- [ ] Any failed check recorded as a `blocking` `runtime` issue in `.sdd/context.yaml#issues`.
- [ ] Zero unresolved `blocking` issues before handing off to Gate 6 promotion.
