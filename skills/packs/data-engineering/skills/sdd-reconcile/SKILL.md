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

## With a `reconcile.yaml`

Only when `reconcile.yaml` is in the root of the project. Without it, skip this section: the six checks above are everything.

The mapping says which tables of a source and a target belong together. A program compares them, and you explain its report. This comes on top of the six checks.

1. **Compare.** SQLite: `bun src/cli.ts reconcile compare`, with `--run <id> --cut-off <time>` when loads are recorded. Oracle, Snowflake, PostgreSQL, MySQL and DuckDB: a person or CI runs the queries of `bun src/cli.ts reconcile sql` and the script of `bun src/cli.ts reconcile reladiff`, with a login that you never see. Then `bun src/cli.ts reconcile results --reladiff .reconcile/reladiff` compares what came back.
2. **Ask what still holds:** `bun src/cli.ts reconcile status`. A load after the last comparison makes it outdated.
3. **Explain each group of differences** from `.reconcile/report.md` or `.reconcile/report.json`: its likely cause, and whether you propose `bug` or `expected`. A person decides. Never write `approved_by` or run `reconcile approve`.
4. **Never open, search or copy** `.reconcile/details.json`, `.reconcile/*.csv` or `reports/data-validation/`. They have values of the data. The guard hook refuses it. The names, counts and kinds in the report are enough to find a cause. When they are not, say so in your result.
5. **Read the exit code.** `0`: everything matched. `1`: there are differences without a decision. `2`: something was not compared or is outdated. `1` and `2` are no reason to stop or to change the mapping: they go to the Gate 6 approval for production as open points, and a person decides there. Except for SQLite, Gate 6 is always `1` or `2`, also when `results` found that everything matches: the Factory cannot look into these databases itself.

The Factory compares again by itself before it promotes or merges, so nothing you write into the state changes that result.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "The SQL compiled and dbt tests passed on fixtures, skip live reconciliation." | Fixtures miss skew, unexpected NULLs, silent join fan-outs, and real PII values in production-like data. |

## Exit Criteria

- [ ] All 6 reconciliation checks executed with concrete metrics logged to `.sdd/audit/`.
- [ ] Any failed check recorded as a `blocking` `runtime` issue in `.sdd/context.yaml#issues`.
- [ ] Zero unresolved `blocking` issues before handing off to Gate 6 promotion.
- [ ] With a `reconcile.yaml`: every open point of the report is explained, and no value of the data was opened.
