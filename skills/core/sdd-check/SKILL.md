---
name: sdd-check
description: Deterministic completeness, schema, anti-slop, and gatekeeper check run at the end of every SDD stage (explainer, interviewer, spec, planner, code, review) before advancing or triggering a human gate.
---

# SDD Check (Deterministic Stage Gatekeeper)

## Overview

Executable circuit breaker between every SDD stage. Runs `bun src/cli.ts check --stage <stage>` plus `bun run validate` and `bun run upstream:check` so no stage advances on LLM confidence alone.

## When to Use

- Automatically at the end of `/sdd-explainer`, `/sdd-interviewer`, `/sdd-spec`, `/sdd-planner`, `/sdd-code`, and `/sdd-review`.
- Manually anytime via `bun src/cli.ts check --stage <stage>` or `bun run check:all`.

## Stage Verification Commands

```bash
bun src/cli.ts check --stage explainer
bun src/cli.ts check --stage interviewer
bun src/cli.ts check --stage spec
bun src/cli.ts check --stage planner
bun src/cli.ts check --stage code
bun src/cli.ts check --stage review
```

Each check mechanically verifies:
- **`explainer`**: non-empty `entities` & `seams`; zero raw PII emails inside `.sdd/scan-results/`.
- **`interviewer`**: zero `open` questions; 100% Domain Pack `mandatory_topics` confirmed in `decisions`.
- **`spec`**: `## Assumptions`, traceable `REQ-*` IDs, `## Public Testing Seams`, and all Domain Pack `required_sections`.
- **`planner`**: strictly acyclic DAG, 100% `REQ-*` → `spec_refs` traceability, explicit `seam`/`output_paths`/`acceptance_criteria`, and vertical slicing.
- **`code`**: Gate 3 & Gate 4 approved (when `human`), all `done` task `output_paths` exist on disk.
- **`review`**: zero open `blocking` issues, verified `PASS` audit trail, and zero deterministic slop markers (`TODO`/`FIXME`, `@ts-ignore`, `eslint-disable`, debug logs, hardcoded secrets).

## Exit Criteria

- [ ] `bun src/cli.ts check --stage <stage>` exits `0`.
- [ ] Result persisted to `.sdd/context.yaml#checks.<stage>` and `.sdd/audit/`.
