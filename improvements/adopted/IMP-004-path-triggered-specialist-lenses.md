---
id: IMP-004
slug: path-triggered-specialist-lenses
title: "Path-Triggered Specialist Lenses for Spec Slices & Stage 5 / Per-Wave Reviews"
origin: external-scout
layer: Loop
status: adopted
arena_score: 21.1
max_score: 25
advocate_driver: antigravity-cli
skeptic_driver: codex-cli
created_at: "2026-12-17T15:30:31.920Z"
---

# IMP-004: Path-Triggered Specialist Lenses for Spec Slices & Stage 5 / Per-Wave Reviews

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-004` or reject with `bun run evolve reject IMP-004 -- --reason "..."`.

## 1. Problem & Evidence
SDD Forge uses workflow/authority roles (implementer, stage_reviewer, reviewer_standards, reviewer_spec) to avoid chatty org-chart persona bloat, but src/factory/orchestrator.ts currently dispatches static, path-blind prompts and minimal pointers (['.sdd/constitution.md', contextPath]) during WAVE_X_REVIEW (lines 1789-1818) and RUN_TWO_AXIS_REVIEW (lines 2151-2183), and never even passes active Domain Pack validation checklists into reviewer_standards. Meanwhile, src/spec-slicer.ts (lines 76-108) dumps all active pack safety rules indiscriminately without attaching specialist constraints when a task modifies Dockerfiles, CI workflows, Terraform/IaC, auth boundaries, SQL migrations, or test suites. Adding a planner-managed tasks[].hat schema field would introduce redundant config/schema bloat because SddTask already declares output_paths and slice_type.

**Evidence:**
Direct code inspection of src/factory/orchestrator.ts (lines 1680-1711, 1789-1818, 2151-2183) confirms reviewer_standards receives only ['.sdd/constitution.md', contextPath] and static objective prose regardless of modified file paths, and skills/core/sdd-review/SKILL.md references security-checklist.md and Domain Pack checklists that are never mechanically wired into headless Factory WorkerBriefs. Supported by improvements/inbox/002-specialist-hats-and-roles.md (Direction 1 & 5) and Anthropic's context-engineering guidance on progressive disclosure over permanent persona bloat.

**Sources / References:**
- improvements/inbox/002-specialist-hats-and-roles.md
- anthropic-engineering
- anthropics-skills
- vercel-agent-skills

## 2. Adversarial AI Arena Scorecard (**21.1 / 25 — PASSED**)
- **Advocate (antigravity-cli) vs. Skeptic (codex-cli)**
- **Skeptic Critique:** The gap is real: `sed -n '1798,1822p' src/factory/orchestrator.ts` showed wave review pointers limited to constitution, context, and changed files; `sed -n '2150,2182p'` showed reviewer_standards receives only constitution and context despite claiming Domain Pack coverage. `rg -n "review_lenses|specialist-lenses|Matched Specialist Lenses" src schemas skills` found no implementation, while the adopted/proposal inventory contained only IMP-000–002. Scope should be tightened: per-wave resolution must use that wave's reviewed files, not the repository-wide diff; custom lens configuration needs one explicit schema location and glob semantics; and matched prompt text is not literally $0.00 because it adds tokens, only zero additional calls. Path names also cannot reliably identify semantic auth boundaries, so built-ins should be conservative and auditable. Preflight `sed -n '1,240p' .claude/worker.md` returned `No such file or directory`; `find .. -path '*/.claude/worker.md'` found only nested Data Product copies.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 4.8/5 | 3.8/5 | **4.2/5** |
| Novelty vs. Codebase | 4.6/5 | 4.3/5 | **4.4/5** |
| Simplicity / Zero-Dep Fit | 4.8/5 | 3.4/5 | **4/5** |
| Alignment with 7 Pillars | 4.9/5 | 4.2/5 | **4.5/5** |
| Evidence Strength | 4.6/5 | 3.6/5 | **4/5** |
| **Total** | | | **21.1/25** |

## 3. Architecture & Design
Introduce a single zero-dep deterministic lens resolver (src/specialist-lenses.ts) that derives active specialist lenses purely from existing task.output_paths, task.slice_type, and git changed files (reusing listChangedFilesAgainstBase from src/factory/reliability.ts)—requiring zero new fields on SddTask or context.schema.json. Ship 4 concise, falsifiable built-in lenses (devops-infra for Dockerfile/docker-compose/.github/workflows/infra/*.tf/k8s; security-auth for auth/rbac/oauth/jwt/crypto/middleware; data-migration for migrations/*.sql/odps.yaml/contracts/odcs; qa-test-rigor for tests/*.test.*/test_*.py) plus automatic attachment of active Domain Pack stage_hooks.validation.checklists and optional declarative review_lenses entries in pack.yaml or .sdd/config.yaml. Wire into three seams at $0.00 extra LLM cost: (1) src/spec-slicer.ts appends a '## Matched Specialist Lenses' section only for lenses matching task.output_paths so implementers satisfy specialist invariants upfront; (2) src/factory/orchestrator.ts injects matched lens checklist pointers and targeted audit criteria into WAVE_X_REVIEW (stage_reviewer) and RUN_TWO_AXIS_REVIEW (reviewer_standards) WorkerBriefs; (3) src/factory/reliability.ts (buildApprovalPackage) lists activated lenses in Box 3 for human gate auditability.

### Target Files & Seams
- `src/specialist-lenses.ts`
- `src/types.ts`
- `src/spec-slicer.ts`
- `src/factory/orchestrator.ts`
- `src/factory/reliability.ts`
- `schemas/config.schema.json`
- `skills/core/sdd-review/SKILL.md`
- `tests/specialist-lenses.test.ts`

## 4. Acceptance Criteria
- [ ] resolveSpecialistLenses(paths, project) deterministically matches built-in lenses (devops-infra, security-auth, data-migration, qa-test-rigor), active Domain Pack validation checklists, and optional pack/config custom review_lenses with zero external npm dependencies.
- [ ] When no trigger paths match, zero extra lens text or pointers are added and zero extra LLM calls are dispatched ($0.00 overhead).
- [ ] sliceSpecForTask() includes '## Matched Specialist Lenses' only for lenses triggered by task.output_paths.
- [ ] WAVE_X_REVIEW (stage_reviewer) and Stage 5 RUN_TWO_AXIS_REVIEW (reviewer_standards) automatically include matched lens pointers and checklist criteria in their WorkerBrief without spawning extra reviewer agents.
- [ ] buildApprovalPackage() records matched specialist lenses in Box 3 (Checks & Verdicts), and SddTask / context.schema.json remain unchanged (no tasks[].hat bloat).

## 5. Verification & Test Plan
- Unit tests in tests/specialist-lenses.test.ts covering path matching for Dockerfile, .github/workflows/*.yml, infra/*.tf, auth/**, migrations/**, tests/**, custom config/pack lenses, deduplication, and empty-match zero-overhead behavior.
- Spec-slicer unit test verifying sliceSpecForTask() injects matched specialist invariants for an infra/auth task and omits them for a plain docs task.
- Mock-driver Factory orchestrator test verifying reviewer_standards and stage_reviewer WorkerBriefs receive matched lens pointers and checklist criteria while preserving the 2-call Stage 5 review budget.
- Run bun run check:all && bun run secrets:check.

## 6. Documentation Updates
- docs/02-architecture.md (document Path-Triggered Specialist Lenses in Stage 4 slicing & Stage 5 review)
- docs/07-developer-customization-guide.md (document custom review_lenses in pack.yaml and .sdd/config.yaml)
- skills/core/sdd-review/SKILL.md (reflect automatic path-triggered lens and pack checklist attachment)
