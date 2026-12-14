---
name: sdd-scan
description: Optional Preparation stage for the Data Engineering pack. Scans live read-only databases and APIs to capture schemas, row counts, null rates, and PII candidates into .sdd/scan-results/*.yaml.
disable-model-invocation: true
---

# SDD Scan (Data Engineering Pack — Optional Prep)

## Overview

Inspects live read-only schemas and API metadata before Stage 0 Discovery so `/sdd-explainer` works from actual warehouse facts instead of outdated docs.

## When to Use

- Before `/sdd-explainer` when building or modifying a data product against live databases, warehouses, or APIs.
- At the start of a Tier 3 Full Re-run (`MAJOR`) after upstream schema changes.

**When NOT to Use:** Purely local/synthetic repos with no external data sources configured.

## Process

1. **Verify Read-Only Access**:
   - Resolve `tool:db_inspector` from `.sdd/tools.yaml`. Confirm `read_only: true` before issuing any query.
2. **Collect Metadata Only (Never Dump Raw PII)**:
   - Capture table/view names, column names, data types, nullability, approximate row counts, partition keys, freshness timestamps, and heuristic PII column flags (`email`, `ssn`, `phone`, `dob`, `address`, `ip`, `card`, etc.).
   - **Never** write raw PII sample values into `.sdd/scan-results/`.
3. **Write Scan Artifacts & Update Context**:
   - Save structured results to `.sdd/scan-results/<source-name>.yaml`.
   - Register paths under `.sdd/context.yaml#artifacts.scan_results` and log execution in `.sdd/audit/`.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "Let me paste 20 sample rows into the YAML so the spec agent sees real data." | Pasting real rows risks leaking live PII into git and LLM logs. Record schema, types, null rates, and synthetic patterns only. |

## Exit Criteria

- [ ] `.sdd/scan-results/*.yaml` written with zero raw PII values.
- [ ] Paths registered in `.sdd/context.yaml#artifacts.scan_results`.
