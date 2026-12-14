---
name: sdd-verify
description: Execute Stage 6 runtime verification after running or deploying the built artifact, delegating to active Domain Pack verifiers (e.g., /sdd-reconcile for Data Engineering) before Gate 6 production promotion.
disable-model-invocation: true
---

# SDD Verify (Stage 6 — Run & Runtime Verification)

## Overview

Proves that the built artifact works against **real runtime behavior and data**, not just static checks and mocked unit tests. Delegates domain-specific assertions to active Domain Pack verifiers (such as `/sdd-reconcile` in the Data Engineering pack).

## When to Use

- After Gate 5 (`review`) passes and the pipeline/service has been executed locally, in staging, or in CI/CD.
- When Gate 6 returns `investigate`.

**When NOT to Use:** Before Stage 5 review has approved the code.

## Process

1. **Confirm Runtime Execution**:
   - Verify the target build/pipeline ran (`tool:pipeline_runner` or user/CI run output) and capture the run ID / commit SHA.
2. **Execute Domain Pack Runtime Verifier(s)**:
   - Check active packs in `.sdd/config.yaml#domain_packs` for `stage_hooks.runtime_verify`:
     - **`data-engineering` pack**: invoke `/sdd-reconcile` (row counts, duplicate keys, PII leak scan in output, quality assertions, SLA timing, volume anomaly).
     - **Default / general software**: run end-to-end integration/smoke checks at public seams against the running artifact and verify observability/error rates.
3. **Record Evidence**:
   - Write concrete pass/fail metrics and command outputs into `.sdd/context.yaml#issues` (if failures) and `.sdd/audit/<initiative_id>.tsv`.
4. **Gate 6 (Production Promotion) & Spec Archival**:
   - Enforce **Gate 6** (`human` → STOP for Tech Lead promotion sign-off; `auto` → log if all assertions green).
   - Once promoted:
     - Set `stage.current: done`, `stage.status: completed`.
     - If using OpenSpec, project archive step (`/opsx:archive` baseline merge); if Kiro, refresh `.kiro/steering/` if architecture evolved.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "Unit tests passed, so production data/runtime will be fine." | Unit tests cannot catch live schema drift, volume anomalies, broken env config, or real PII leakage. Always verify runtime outputs. |

## Exit Criteria

- [ ] Runtime verification executed with concrete command/query evidence logged to `.sdd/audit/`.
- [ ] Zero unresolved `runtime` blocking issues in `.sdd/context.yaml`.
- [ ] Gate 6 promoted (or `auto_passed` per profile) and spec baseline archived.
