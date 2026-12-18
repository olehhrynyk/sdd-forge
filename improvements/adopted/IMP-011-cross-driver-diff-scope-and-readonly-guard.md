---
id: IMP-011
slug: cross-driver-diff-scope-and-readonly-guard
title: "Cross-Driver Mechanical Diff-Scope, Parallel Wave Collision & Read-Only Guard"
origin: external-scout
layer: Harness
status: adopted
arena_score: 23.6
max_score: 25
advocate_driver: antigravity-cli
skeptic_driver: claude-cli
created_at: "2026-12-18T13:04:59.688Z"
---

# IMP-011: Cross-Driver Mechanical Diff-Scope, Parallel Wave Collision & Read-Only Guard

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-011` or reject with `bun run evolve reject IMP-011 -- --reason "..."`.

## 1. Problem & Evidence
Task output_paths enforcement currently exists only in the compiled PreToolUse shell hook (src/adapters/runtimes.ts:96-198), which only intercepts Write|Edit|MultiEdit|write_file|edit_file on runtimes that execute hook configs. This creates three concrete cross-driver safety holes: (1) codex-cli (codex exec --approve-for-me), openhands (--always-approve), and antigravity-cli (--dangerously-skip-permissions) bypass PreToolUse hooks, and even on claude-cli any Bash command (sed -i, rm, python -c, cat >) bypasses file-write hooks; yet RUN_WAVE_TASKS (src/factory/orchestrator.ts:1727-1763) calls mergeTaskWorktree() (git add -A && git commit && git merge) without auditing what the worker actually changed against task.output_paths or immutable governance files (.sdd/config.yaml, .sdd/constitution.md); (2) readonly/verify workers (stage_reviewer, reviewer_standards, reviewer_spec, adversarial_critic, verifier) rely purely on prompt prose—even though codex-cli verify uses -s workspace-write (src/factory/drivers/index.ts:337) and antigravity-cli verify uses --sandbox --dangerously-skip-permissions (src/factory/drivers/index.ts:768); and (3) computeTaskWaves() (src/loader.ts:1027-1082) checks DAG acyclicity but never detects overlapping output_paths between sibling tasks scheduled in the same parallel wave, causing deterministic merge conflicts or silent overwrites.

**Evidence:**
Verified directly in src/factory/orchestrator.ts:1727-1763 (RUN_WAVE_TASKS merges worktree diffs with zero scope audit), src/factory/orchestrator.ts:2041-2056 (WAVE_FIX passes expandedOutPaths only in prompt text), src/factory/drivers/index.ts:333-338,761-775 (verify mode grants workspace write permissions on codex-cli and antigravity-cli), src/adapters/runtimes.ts:126,505-510 (PreToolUse ignores Bash and Codex has no hook config wiring), and src/loader.ts:1027-1082 (computeTaskWaves lacks parallel output_paths collision detection). Externally corroborated by poteto/noodle's post-execution git diff --stat guardrails before worktree merge to catch out-of-scope edits and scrubbed tests, OpenAI Harness Engineering's separation of harness-enforced diff/sandbox boundaries from model compliance, and obra/superpowers v7.1.0's worktree cleanliness safety checks.

**Sources / References:**
- https://github.com/poteto/noodle/releases/tag/v0.1.5
- https://github.com/obra/superpowers/releases/tag/v7.1.0
- https://openai.com/index/

## 2. Adversarial AI Arena Scorecard (**23.6 / 25 — PASSED**)
- **Advocate (antigravity-cli) vs. Skeptic (claude-cli)**
- **Skeptic Critique:** All three gaps are directly confirmed. (1) `src/adapters/runtimes.ts:126` explicitly matches only `Write|Edit|MultiEdit|NotebookEdit|write_file|edit_file`—Bash is not intercepted, confirmed. (2) `src/factory/orchestrator.ts:1727-1763` confirms `mergeTaskWorktree()` runs with zero diff audit; `outputPaths` is passed to workers as prompt text at line 2049 but never post-dispatch enforced by the harness. (3) `src/loader.ts:1027-1082` confirms `computeTaskWaves` checks only DAG acyclicity with no sibling output_path collision detection. The three-guard design (`detectWaveOutputPathCollisions` + `auditWorktreeDiffScope` + `captureWorkspaceMutationSnapshot`) is well-scoped to a single new module. Scoring pushback: `simplicity_fit: 4.5` from the advocate is too high—this proposal touches `orchestrator.ts`, `loader.ts`, `gatekeeper.ts`, `types.ts`, and `schemas/config.schema.json` in addition to the new module. This is the broadest surface-area change in the batch. Score should be 3.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 5/5 | 5/5 | **5/5** |
| Novelty vs. Codebase | 5/5 | 5/5 | **5/5** |
| Simplicity / Zero-Dep Fit | 4.5/5 | 3/5 | **3.6/5** |
| Alignment with 7 Pillars | 5/5 | 5/5 | **5/5** |
| Evidence Strength | 5/5 | 5/5 | **5/5** |
| **Total** | | | **23.6/25** |

## 3. Architecture & Design
Add a zero-dependency pure module src/factory/scope-guard.ts with three composable deterministic guards: (1) detectWaveOutputPathCollisions(waves): checks each parallel wave from computeTaskWaves() for any normalized output_path claimed by 2+ sibling tasks in the same wave; wire into evaluateStageGate(project, 'planner') in src/gatekeeper.ts so colliding parallel plans fail at $0.00 during Stage 3. (2) auditWorktreeDiffScope(workDir, allowedOutputPaths, opts): inspects actual added/modified/deleted files via git status --porcelain and git diff --name-status HEAD (with non-git file-snapshot fallback) BEFORE mergeTaskWorktree() runs in RUN_WAVE_TASKS and after WAVE_FIX; rejects merge and records a structured Harness blocking issue (without polluting the parent branch) if a worker touches files outside allowedOutputPaths (excluding permitted .sdd/audit/ scratch logs), mutates immutable governance files (.sdd/config.yaml, .sdd/constitution.md), or deletes existing test files not explicitly listed. (3) captureWorkspaceMutationSnapshot(rootDir) + detectUnauthorizedMutations(rootDir, before, accessMode): wraps readonly and verify worker dispatches in src/factory/orchestrator.ts (RUN_PHASE_REVIEW, WAVE_REVIEW, RUN_TWO_AXIS_REVIEW, adversarial_critic, runtime_verify); flags a Harness blocking violation if readonly mutates any tracked/untracked file outside .sdd/audit/ (reversing tracked mutations via git checkout -- <files> when in a git repo) or if verify mutates production/spec/governance files (src/, tests/, scripts/, contracts/, odps.yaml, .sdd/config.yaml, .sdd/constitution.md). Controlled via optional factory.enforce_diff_scope (default: true for live drivers, opt-in via RunFactoryOptions.enforceDiffScope for mock tests).

### Target Files & Seams
- `src/factory/scope-guard.ts`
- `src/factory/orchestrator.ts`
- `src/loader.ts`
- `src/gatekeeper.ts`
- `src/types.ts`
- `schemas/config.schema.json`
- `tests/scope-guard.test.ts`

## 4. Acceptance Criteria
- [ ] sdd check --stage planner deterministically fails with exact task IDs and colliding paths when two tasks in the same parallel wave declare an overlapping output_path.
- [ ] RUN_WAVE_TASKS audits each task worktree diff BEFORE mergeTaskWorktree(); any out-of-scope file write, governance file edit (.sdd/config.yaml, .sdd/constitution.md), or undeclared test deletion blocks the merge and leaves the parent branch completely clean.
- [ ] WAVE_FIX enforces expandedOutPaths mechanically post-dispatch rather than relying on prompt text.
- [ ] readonly workers (stage_reviewer, reviewer_standards, reviewer_spec) and verify workers (adversarial_critic, verifier) are audited against a pre-dispatch snapshot; unauthorized production/spec/governance file mutations fail deterministically across all drivers (claude-cli, codex-cli, antigravity-cli, openhands).
- [ ] Works identically in git repos and non-git directories (fallback snapshot), introduces zero external npm dependencies, and preserves backward compatibility with existing mock-driver tests.

## 5. Verification & Test Plan
- Unit tests in tests/scope-guard.test.ts covering detectWaveOutputPathCollisions (same-wave collision fails, sequential blocked_by shared path passes).
- Unit tests for auditWorktreeDiffScope in a real temp git worktree: in-scope create/edit passes; out-of-scope file, .sdd/constitution.md mutation, or undeclared test deletion blocks merge and preserves parent branch HEAD.
- Unit tests for captureWorkspaceMutationSnapshot + detectUnauthorizedMutations in readonly mode (blocks and reverts tracked mutation) and verify mode (allows .sdd/audit/ scratch log, blocks src/ or odps.yaml edit).
- Factory orchestrator integration test using mockHandler + enforceDiffScope: true verifying pre-merge rejection and readonly/verify mutation detection.
- Run bun run check:all && bun run secrets:check to verify zero regressions across all existing tests and evals.

## 6. Documentation Updates
- docs/02-architecture.md (document cross-driver Harness pre-merge diff-scope and readonly/verify mutation guards)
- docs/05-production-factory-deployment.md (document factory.enforce_diff_scope security invariant across all drivers)
- README.md (update test count and Pillar 2 mechanical guardrails summary)
