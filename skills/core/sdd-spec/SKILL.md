---
name: sdd-spec
description: Author canonical specification and technical design from confirmed .sdd/context.yaml decisions, lock public testing seams, and project to the active Spec Engine adapter (Native, OpenSpec, GitHub Spec Kit, or Kiro).
disable-model-invocation: true
---

# SDD Spec (Stage 2 — Specification)

## Overview

Synthesizes confirmed decisions from `.sdd/context.yaml` into canonical Spec IR (`.sdd/specs/<id>/{spec,design}.md`), composes upstream `codebase-design` & `domain-modeling` to lock deep seams and vocabulary, and projects to OpenSpec / GitHub Spec Kit / Kiro.

## Composed Upstream Skills

- **Module depth & seams**: `codebase-design` (`skills/upstream/mattpocock/codebase-design/SKILL.md`)
- **Domain vocabulary & ADRs**: `domain-modeling` (`skills/upstream/mattpocock/domain-modeling/SKILL.md`)

## When to Use

- After Gate 2 passes.
- Entry point for a Tier 2 Partial Re-run (`MINOR` change affecting a module or spec section).

**When NOT to Use:** Before `sdd check --stage interviewer` passes, or for trivial one-line fixes.

## Process

1. **Synthesize — do not re-interview**:
   - Load `.sdd/context.yaml#decisions`, `.sdd/constitution.md`, `.sdd/glossary.md`, and active Domain Pack `required_sections`.
2. **Apply Upstream `domain-modeling` & `codebase-design`**:
   - Challenge terms against `.sdd/glossary.md` (update glossary/ADRs inline if new concepts emerge).
   - Design deep modules behind narrow **Public Testing Seams** (record what each seam catches and misses under `## Public Testing Seams`).
3. **Write Canonical Spec IR**:
   - Include `## Assumptions`, numbered `REQ-01..N` requirements, all Domain Pack `required_sections`, and `## Out of Scope` in `spec.md`.
   - Write architecture, seams, and invariants in `design.md`.
4. **Compile to Active Spec Engine(s)**:
   - Run `bun run compile` to project into OpenSpec (`ADDED` deltas), GitHub Spec Kit (`spec.md` + `plan.md`), and/or Kiro (EARS `requirements.md` + `design.md`).
5. **Mechanical Gate & Gate 3**:
   - Run `bun src/cli.ts check --stage spec`.
   - Enforce **Gate 3** (`human` → STOP for Tech Lead / independent `stage_reviewer` audit).

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "I'll embed full implementation code in the spec so coding is faster." | Code in specs goes stale immediately. Lock behavior, `REQ-*` IDs, and public seams per `codebase-design`. |
| "Skip listing assumptions; the user knows what they want." | `sdd check --stage spec` mechanically blocks specs missing `## Assumptions`, `## Public Testing Seams`, or required pack sections. |

## Exit Criteria

- [ ] `bun src/cli.ts check --stage spec` exits `0` and `bun run compile:check` exits `0`.
- [ ] Gate 3 is satisfied (`approved` or `auto_passed` per profile).
