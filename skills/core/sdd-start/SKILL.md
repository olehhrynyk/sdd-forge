---
name: sdd-start
description: Initialize an SDD initiative, detect project type and domain packs, create or reset .sdd/context.yaml, and run Phase 0 Capability Map scope check when multiple independent capabilities are bundled.
disable-model-invocation: true
---

# SDD Start (Stage 0a — Initialization & Scope Check)

## Overview

Bootstraps a new or evolving SDD initiative. Detects project signals, activates matching Domain Packs, initializes `.sdd/context.yaml`, and prevents monolithic spec bloat via a Phase 0 Capability Map check.

## When to Use

- Starting a new initiative, feature, or data product in this repo.
- Starting a Tier 3 Full Re-run (`MAJOR` change).

**When NOT to Use:** Small localized fixes. Use `/sdd-fix`, or a Tier 1 Amendment on Stage 4 `/sdd-code` when they belong to a running initiative.

## Process

1. **Read canonical config**: Load `.sdd/config.yaml`, `.sdd/constitution.md`, and `.sdd/glossary.md`.
2. **Detect project archetype & Domain Packs**:
   - Inspect repo markers (e.g., `dbt_project.yml`, `*.sql`, `airflow/` → `data-engineering` pack; `package.json`/API routes → `backend-api`/`frontend-ui`).
   - Confirm active packs, governance profile (`strict` | `balanced` | `fast`), and active Spec Engine adapter (`native-sdd` | `openspec` | `github-speckit` | `kiro`).
3. **Phase 0 Scope Check (Capability Map)**:
   - Ask: does this request bundle multiple independently testable capabilities with distinct consumers or data?
   - **If single capability**: skip Capability Map; set `gates.gate_0_capability_map.status: skipped`.
   - **If multi-capability**: propose `.sdd/specs/capability-map.md` with stable kebab-case module IDs, one-way dependencies (no cycles), and build order. Pause at **Gate 0** if governance profile requires human approval.
4. **Initialize `.sdd/context.yaml`**:
   - Set `stage.status: in_progress` (it is `not_started` until someone begins). From here on, the write guard keeps code changes out until Gates 3 and 4 are passed.
   - Populate `initiative` metadata, active module, configured gates per governance profile + Domain Pack escalations, and initialize `.sdd/audit/<initiative_id>.tsv`.
5. **Check optional Prep hooks**:
   - If an active Domain Pack declares a `prep` skill (e.g., `/sdd-scan` in `data-engineering`), advise running it before `/sdd-explainer` when live schemas/APIs must be inspected.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "I'll just put all 4 modules in one big spec to save time." | Monolithic specs cause tangled task DAGs and expensive re-runs. Reviewing a 10-line Capability Map is cheap; untangling a 1,000-line spec is not. |
| "Skip `.sdd/context.yaml`, we already talked about it in chat." | Chat compacts and resets across subagents and runtimes. Unrecorded decisions are lost decisions. |

## Exit Criteria

- [ ] `.sdd/context.yaml` initialized and passes `tool:sdd_validator`.
- [ ] Active Domain Packs and Governance Profile recorded.
- [ ] Capability Map created and approved (or explicitly skipped for single-module work).
- [ ] Ready to proceed to `/sdd-explainer` (or pack prep hook such as `/sdd-scan`).
