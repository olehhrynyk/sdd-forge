---
id: IMP-003
slug: wire-triggered-evidence-only-adversarial-critic
title: "Wire Triggered Evidence-Only adversarial_critic (doubt_driven) in Factory Stage 5"
origin: external-scout
layer: Loop
status: adopted
arena_score: 22.1
max_score: 25
advocate_driver: antigravity-cli
skeptic_driver: codex-cli
created_at: "2026-12-17T15:30:31.919Z"
---

# IMP-003: Wire Triggered Evidence-Only adversarial_critic (doubt_driven) in Factory Stage 5

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-003` or reject with `bun run evolve reject IMP-003 -- --reason "..."`.

## 1. Problem & Evidence
SDD Forge already scaffolds and validates governance.doubt_driven (enabled, max_cycles, triggers) in src/types.ts (line 192), schemas/config.schema.json (line 44), src/loader.ts (line 353), and src/onboard.ts (line 429); defines model_policy.roles.adversarial_critic (line 436) and WorkerResult issue axis 'doubt' (src/factory/types.ts line 67); renders adversarial_critic in the Stage 5 execution DAG (src/dag-graph.ts line 157); and documents Step 3 evidence-only interrogation (interrogate) in skills/core/sdd-review/SKILL.md (lines 34-36). Yet src/factory/orchestrator.ts and src/factory/state-machine.ts never evaluate doubt_driven triggers or dispatch adversarial_critic. In headless Factory runs, high-risk changes (PII, schema migrations, NO_UNDO infra/contracts, auth boundaries) silently bypass the advertised adversarial security/reliability critic.

**Evidence:**
Verified via grep across src/: doubt_driven and adversarial_critic appear only in src/types.ts:192, src/loader.ts:353/436, src/onboard.ts:429/548, and src/dag-graph.ts:157—zero references exist in src/factory/orchestrator.ts or src/factory/state-machine.ts. Directly addresses the Security/Reliability specialist hat gap in improvements/inbox/002-specialist-hats-and-roles.md using existing config/schema/DAG contracts rather than inventing new persona abstractions.

**Sources / References:**
- improvements/inbox/002-specialist-hats-and-roles.md
- anthropic-engineering
- poteto-noodle

## 2. Adversarial AI Arena Scorecard (**22.1 / 25 — PASSED**)
- **Advocate (antigravity-cli) vs. Skeptic (codex-cli)**
- **Skeptic Critique:** This completes an advertised but missing runtime seam rather than duplicating a feature. `rg -n "doubt_driven|adversarial_critic|axis.*doubt" src/factory src/types.ts src/loader.ts src/onboard.ts src/dag-graph.ts schemas/config.schema.json skills/core/sdd-review/SKILL.md` found configuration, onboarding, DAG documentation, and the `doubt` axis, but no orchestrator/state-machine dispatch. Before adoption, canonicalize trigger names: onboarding emits `irreversible_operation`, while the proposal uses several different names, and the schema currently accepts arbitrary strings. The evidence filter also needs stronger structure because `parseStructuredVerdict()` substitutes missing evidence with `reviewer-output`; nonempty text is not proof of a reproduced command and observed output. Finally, Box 3 cannot report triggers and dropped counts after reload unless that audit state is persisted or deterministically reconstructible, yet the file list omits context types/schema. Restrict PII activation to changed PII-bearing surfaces so ordinary data products do not pay for a critic every cycle. `git status --short` at audit end showed only pre-existing `D improvements/inbox/001-project-inputs-contract.md` and `?? improvements/inbox/002-specialist-hats-and-roles.md`; no files were modified by this audit.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 4.6/5 | 4.3/5 | **4.4/5** |
| Novelty vs. Codebase | 4.4/5 | 4/5 | **4.2/5** |
| Simplicity / Zero-Dep Fit | 4.7/5 | 3.4/5 | **3.9/5** |
| Alignment with 7 Pillars | 4.9/5 | 4.6/5 | **4.7/5** |
| Evidence Strength | 4.9/5 | 4.9/5 | **4.9/5** |
| **Total** | | | **22.1/25** |

## 3. Architecture & Design
Complete the unimplemented governance.doubt_driven loop seam with zero new config keys: (1) add a pure deterministic trigger evaluator evaluateDoubtDrivenTriggers(rootDir, project, changedFiles) in src/factory/reliability.ts that checks config.governance.doubt_driven?.enabled and matches configured triggers (e.g., pii_detected, schema_migration, irreversible_change, no_undo_diff, auth_boundary_changed, cross_boundary_contract) against context.discovery.entities (pii_candidates), classifyDiffUndoTier(), and modified high-risk paths; (2) in src/factory/orchestrator.ts during RUN_TWO_AXIS_REVIEW, ONLY when doubt_driven is enabled, at least one trigger fires, and action.cycle <= (doubt_driven.max_cycles ?? 2), dispatch role 'adversarial_critic' in parallel (or immediately after) using getDriverForRole('adversarial_critic') with cross-vendor fallback to stage_reviewer driver, accessMode: 'verify' (read + command execution, no source edits), author reasoning stripped, and expectStructuredVerdict: true; (3) mechanically enforce the evidence-only filter from skills/core/sdd-review/SKILL.md (interrogate): any axis:'doubt' blocking issue lacking concrete file/command evidence is deterministically dropped and counted (droppedUnverifiedCount) rather than creating speculative fix churn; (4) record adversarial_critic verdict, matched triggers, and dropped-claim count in timeline, PR comments, and buildApprovalPackage() Box 3. Clean/low-risk runs with no matched triggers incur $0.00.

### Target Files & Seams
- `src/factory/reliability.ts`
- `src/factory/orchestrator.ts`
- `src/factory/presets.ts`
- `tests/factory-adversarial-critic.test.ts`

## 4. Acceptance Criteria
- [ ] evaluateDoubtDrivenTriggers() deterministically evaluates existing governance.doubt_driven.triggers against PII candidates, NO_UNDO diffs, migrations, contracts, and auth paths with zero external dependencies.
- [ ] When doubt_driven.enabled is false OR no configured triggers match, RUN_TWO_AXIS_REVIEW executes zero adversarial_critic calls ($0.00 overhead, backwards-compatible with all existing tests).
- [ ] When triggered and within doubt_driven.max_cycles, RUN_TWO_AXIS_REVIEW dispatches adversarial_critic with accessMode: 'verify', stripped author reasoning, and bounded max_cycles.
- [ ] Mechanical evidence-only filter drops any axis:'doubt' issue with empty/unsubstantiated evidence and records the dropped count in timeline and audit trail so unverified speculation cannot block a run.
- [ ] FACTORY_PRESETS (demo/prod) in src/factory/presets.ts include explicit tier/effort entries for adversarial_critic, and buildApprovalPackage() Box 3 reports triggered doubt-driven verdicts.

## 5. Verification & Test Plan
- Unit tests in tests/factory-adversarial-critic.test.ts for evaluateDoubtDrivenTriggers() across PII, migration, NO_UNDO infra, auth path, disabled config, and non-matching docs-only diff cases.
- Unit tests for the mechanical evidence-only claim filter verifying verified findings survive as blocking axis:'doubt' issues while speculative/empty-evidence findings are dropped and counted.
- Mock-driver orchestrator integration tests verifying (a) zero adversarial_critic calls on low-risk runs, (b) triggered dispatch + fix-cycle resolution on PII/migration runs, and (c) max_cycles bound enforcement.
- Run bun run check:all && bun run secrets:check.

## 6. Documentation Updates
- docs/02-architecture.md (note live headless wiring of governance.doubt_driven / adversarial_critic in Stage 5)
- docs/05-production-factory-deployment.md (document role_drivers.adversarial_critic and trigger behavior)
