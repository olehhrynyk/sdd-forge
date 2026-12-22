---
name: sdd-planner
description: Decompose an approved spec into vertical tracer-bullet slices arranged as an acyclic dependency DAG with explicit seams and output paths, persisted to .sdd/context.yaml and the active Spec Engine.
disable-model-invocation: true
---

# SDD Planner (Stage 3 — Planning & Vertical-Slice DAG)

## Overview

Transforms the approved spec and design into an executable dependency graph (DAG) of small, independently verifiable **vertical slices**—never horizontal layer-by-layer tasks.

## When to Use

- After Gate 3 (`spec`) passes.
- During a Tier 2 Partial Re-run to re-plan only the invalidated subgraph.

**When NOT to Use:** Before `spec.md` is approved (Gate 3).

## Process

1. **Read Spec IR & Context**:
   - Load `.sdd/context.yaml`, `.sdd/specs/<module>/spec.md`, `.sdd/specs/<module>/design.md`, and `.sdd/glossary.md`.
2. **Identify Prefactoring Opportunities**:
   - *"Make the change easy, then make the easy change."* If a small structural cleanup unlocks cleaner vertical slices, emit it as an explicit `prefactor` root task.
3. **Decompose Into Vertical Tracer-Bullet Slices**:
   - **As few as possible; one is fine.** Each task costs an implementer and a review of its own. Split only where parts can be built side by side, or where one part would be too large to review in one go. Tasks that change the same files one after the other are one task. Checking the whole is not a task: the reviewers and the verifier do that.
   - Each task must cut a narrow but **complete** path across layers (schema → logic → seam test) so it is independently verifiable.
   - Each task MUST declare:
     - `id` (e.g., `T-01`), `title`, `slice_type` (`vertical_slice` | `prefactor` | `verification` | `infra`)
     - `seam` (public seam under test)
     - `blocked_by` (explicit DAG dependency IDs; must be acyclic)
     - `output_paths` (explicit files this task is allowed to create/modify)
     - `acceptance_criteria` & `spec_refs` (traceability back to spec sections)
4. **Persist & Sync**:
   - Write tasks into `.sdd/context.yaml#tasks` and render `.sdd/specs/<module>/tasks.md`.
   - Project `tasks.md` to active Spec Engine adapter (OpenSpec, GitHub Spec Kit, or Kiro wave-grouped tasks).
   - If `project.issue_tracker.kind` is external (`github`, `linear`, etc.), sync tickets with native blocking links.
5. **Completeness & Gate 4**:
   - Run `/sdd-check planner` (verifies acyclic DAG, 100% spec requirement coverage, valid output paths, zero horizontal-only slicing smells).
   - Enforce **Gate 4** (`human` → STOP for Tech Lead plan & budget sign-off; `auto` → log and proceed).

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "Task 1: build all models. Task 2: build all transforms. Task 3: write all tests." | Horizontal slicing hides integration errors until the end and breaks TDD. Slice vertically so every task proves behavior end-to-end. |
| "One small task per rule keeps each step simple." | Rules in the same function belong together. Four tasks on the same two files are four rounds of implementing and reviewing for one change. |
| "Leave `output_paths` vague; we'll figure it out while coding." | Explicit `output_paths` enable deterministic guard hooks, safe parallel worktrees, and surgical Tier 1 Amendments later. |
| "I already see the full implementation — let me write `src/` and `tests/` right now while planning." | Stage 3 is planning only. Record interfaces, seams, and acceptance criteria in `.sdd/`/`docs/`; writing `src/`, `tests/`, or build manifests before Gate 4 is mechanically blocked and quarantined by the pre-implementation write fence. |

## Exit Criteria

- [ ] Acyclic task DAG written to `.sdd/context.yaml#tasks` and `tasks.md`.
- [ ] Every spec requirement maps to at least one task (`spec_refs`).
- [ ] `/sdd-check planner` returns `PASS` and Gate 4 is satisfied.
