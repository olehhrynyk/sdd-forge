---
id: IMP-020
slug: pre-implementation-stage-source-write-fence
title: "Pre-Implementation Stage Write Fence (`discovery` / `requirements` / `specification` / `planning` Source-Mutation Guard)"
origin: external-scout
layer: Loop
status: adopted
change_kind: add
arena_score: 22.6
max_score: 25
advocate_driver: antigravity-cli
skeptic_driver: codex-cli
created_at: "2026-12-19T10:28:05.738Z"
---

# IMP-020: Pre-Implementation Stage Write Fence (`discovery` / `requirements` / `specification` / `planning` Source-Mutation Guard)

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-020` or reject with `bun run evolve reject IMP-020 -- --reason "..."`.

## 1. Problem & Evidence
SDD Forge's mechanical scope walls (`IMP-011`) currently guard ONLY Stage 4 (`implementation`) task `output_paths` and `readonly`/`verify` workers (`stage_reviewer`, `reviewer_standards`, `reviewer_spec`, `adversarial_critic`, `verifier`). Stages 0-3 (`discovery`, `requirements`, `specification`, `planning`) execute with `accessMode: "edit"` and ZERO post-dispatch mutation check in `src/factory/orchestrator.ts:1945-1950`, while `renderPreToolUseHook` in `src/adapters/runtimes.ts:184` enforces write guards ONLY when `ctx.stage?.current === "implementation"`. Consequently, an overzealous frontier model during Stage 2 (`specification`) or Stage 3 (`planning`) can spontaneously implement `src/`, `tests/`, `scripts/`, or `package.json` before human Gate 3 (spec) and Gate 4 (plan) are even approved—bypassing Pillars 2 and 6 completely.

**Evidence:**
Directly corroborated by a production failure documented in `obra/superpowers` v6.4.2 ('Some frontier models, including Opus 5.5, could get overzealous during plan writing and, with certain prompting, would sometimes try to implement the entire project while designing the plan'). Verified directly as an open mechanical gap in SDD Forge at `src/factory/orchestrator.ts:1945-1950` (`accessMode: action.stage === "runtime_verify" ? "verify" : "edit"` and `captureWorkspaceMutationSnapshot` is gated strictly on `action.stage === "runtime_verify"`) and `src/adapters/runtimes.ts:184` (`if (ctx.stage?.current === "implementation")` skips Stages 0-3 entirely).

**Sources / References:**
- https://github.com/obra/superpowers/releases/tag/v6.4.2
- src/factory/orchestrator.ts
- src/adapters/runtimes.ts
- src/factory/scope-guard.ts
- skills/core/sdd-planner/SKILL.md

## 2. Adversarial AI Arena Scorecard (**22.6 / 25 — PASSED**)
- **Advocate (antigravity-cli) vs. Skeptic (codex-cli)**
- **Skeptic Critique:** This is a verified systemic gap and the narrowest candidate. `nl -ba src/factory/orchestrator.ts | sed -n '1928,2015p'` showed Stages 0-3 use `accessMode: "edit"` at line 1945 and capture a mutation snapshot only for `runtime_verify` at 1949-1950. `nl -ba src/adapters/runtimes.ts | sed -n '171,200p'` showed the hook enforces stage scope only when `stage.current === "implementation"`. The external failure mode is directly corroborated by [Superpowers v6.4.2](https://github.com/obra/superpowers/releases/tag/v6.4.2). Two corrections are required before adoption. First, the design introduces `factory.pre_impl_allowed_paths`, but `rg -n "pre_impl_allowed_paths" src schemas` returned no matches and the proposed files omit `src/types.ts` and `schemas/config.schema.json`; either add those schema/type changes or remove configurability from v1. Second, existing `detectUnauthorizedMutations` reverts only tracked modified/deleted paths; newly added files remain. The proposed guard must not silently delete untracked additions under a NO_UNDO posture—move them to a deterministic quarantine under `.sdd/audit/` or record a recoverable patch before cleanup. Keep the fixed default allowlist minimal, apply the post-dispatch check even when dispatch fails, and test shell-based writes because interactive hooks do not cover every driver.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 4.5/5 | 4/5 | **4.2/5** |
| Novelty vs. Codebase | 4.5/5 | 5/5 | **4.8/5** |
| Simplicity / Zero-Dep Fit | 5/5 | 4/5 | **4.4/5** |
| Alignment with 7 Pillars | 5/5 | 4/5 | **4.4/5** |
| Evidence Strength | 4.5/5 | 5/5 | **4.8/5** |
| **Total** | | | **22.6/25** |

## 3. Architecture & Design
Close the Stages 0-3 write-fence gap with a small, defense-in-depth mechanical guard reusing `IMP-011`'s existing snapshot & revert primitives:
1. Pre-Implementation Stage Fence (`src/factory/scope-guard.ts`): export `PRE_IMPLEMENTATION_STAGES = new Set(["discovery", "requirements", "specification", "planning"])` and `detectPreImplementationMutations(rootDir, beforeSnap, stage, opts?)` that allows edits strictly to planning/spec/doc surfaces (`.sdd/`, `docs/`, `openspec/`, `.specify/`, `specs/`, `.kiro/`, `contracts/`, `odps.yaml`, plus optional `allowedExtraPrefixes` via `factory.pre_impl_allowed_paths`) and blocks + reverts any tracked/untracked mutation to implementation or build surfaces (`src/`, `tests/`, `scripts/`, `infra/`, `package.json`, `pyproject.toml`, `tsconfig.json`, `Makefile`, `Dockerfile`) or immutable governance files (`.sdd/config.yaml`, `.sdd/constitution.md`).
2. Factory Loop Enforcement (`src/factory/orchestrator.ts`): in `RUN_STAGE` (`orchestrator.ts:1949-1951`), capture `captureWorkspaceMutationSnapshot(rootDir)` whenever `enforceDiffScope` is enabled AND `PRE_IMPLEMENTATION_STAGES.has(action.stage)` (not just `runtime_verify`); after dispatch, run `detectPreImplementationMutations()` and, on violation, revert unauthorized implementation edits, emit a structured `SCOPE-PREIMPL-<step>` blocking issue, and halt the stage so unapproved code never slips past Gate 3/4.
3. Compiled `PreToolUse` Hook Guard (`src/adapters/runtimes.ts`): extend `renderPreToolUseHook` (`runtimes.ts:184`) so when `ctx.stage?.current` is in `["discovery", "requirements", "specification", "planning"]`, writes to protected implementation paths (`src/`, `tests/`, `scripts/`, `infra/`, `package.json`, `pyproject.toml`) exit 2 immediately at `$0.00` before touching disk across `claude-code`, `codex`, and `antigravity`.
4. Skill Alignment (`skills/core/sdd-planner/SKILL.md`): add a concise anti-rationalization row reminding planners to record decisions, signatures, seams, and assertions rather than writing implementation code (backed by the mechanical pre-implementation fence).

### Target Files & Seams
- `src/factory/scope-guard.ts`
- `src/factory/orchestrator.ts`
- `src/adapters/runtimes.ts`
- `skills/core/sdd-planner/SKILL.md`
- `tests/scope-guard.test.ts`

## 4. Acceptance Criteria
- [ ] `detectPreImplementationMutations()` permits legitimate Stage 0-3 edits (`.sdd/*` excluding immutable `config.yaml`/`constitution.md`, `docs/*`, `openspec/*`, `specs/*`, `.specify/*`, `.kiro/*`, `contracts/*`, `odps.yaml`) and deterministically blocks + reverts writes to `src/`, `tests/`, `scripts/`, `infra/`, `package.json`, or `pyproject.toml`.
- [ ] Headless `runFactory()` with `enforceDiffScope: true` catches and reverts a planning/specification worker that writes to `src/` or `tests/` before Gate 3/4 approval across all drivers (`claude-cli`, `codex-cli`, `antigravity-cli`, `openhands`).
- [ ] Compiled `sdd-pre-tool-use.sh` blocks writes to `src/`, `tests/`, `scripts/`, `infra/`, `package.json`, `pyproject.toml` (exit 2) whenever `.sdd/context.yaml#stage.current` is `discovery`, `requirements`, `specification`, or `planning`, while permitting `.sdd/specs/*` and `docs/*`.
- [ ] Zero regressions to existing mock-driver and live-driver Factory tests, zero external npm dependencies, and `bun run compile:check` passes cleanly.

## 5. Verification & Test Plan
- Unit tests in `tests/scope-guard.test.ts` testing `detectPreImplementationMutations` across `discovery`, `requirements`, `specification`, and `planning` (allows `.sdd/specs/mod/spec.md`, `contracts/orders.odcs.yaml`, `docs/adr.md`; blocks and reverts `src/pipeline.ts`, `tests/pipeline.test.ts`, `package.json`, `.sdd/constitution.md`).
- Orchestrator integration test using `mockHandler` + `enforceDiffScope: true` where a simulated overzealous `planner` worker writes `src/premature.ts`; assert stage fails with `SCOPE-PREIMPL-*` violation and `src/premature.ts` is reverted/removed.
- Subprocess test invoking compiled `sdd-pre-tool-use.sh` with `.sdd/context.yaml` at `stage.current: planning`, verifying exit 2 for `src/app.ts` and exit 0 for `.sdd/specs/core/tasks.md` and `docs/design.md`.
- Run `bun run check:all && bun run secrets:check`.

## 6. Documentation Updates
- docs/framework/02-architecture.md (document Stages 0-3 pre-implementation source-write fence alongside IMP-011 Stage 4 & readonly/verify guards)
- docs/guides/production-factory-deployment.md (note mechanical Gate 3/4 pre-implementation write protection across interactive hooks and headless Factory)
