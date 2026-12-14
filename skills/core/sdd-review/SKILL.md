---
name: sdd-review
description: Run two-axis parallel review (Standards vs Spec Fidelity) plus evidence-only adversarial interrogation and Doubt-Driven verification before Gate 5 sign-off.
disable-model-invocation: true
---

# SDD Review (Stage 5 — Two-Axis & Evidence-Only Adversarial Review)

## Overview

Composes upstream `mattpocock/code-review` (parallel two-axis separation), `pstack/interrogate` (evidence-only adversarial claims), and `addyosmani/security-and-hardening` into a hard Gate 5 verification pipeline.

## Composed Upstream Skills & References

- **Two-axis parallel review**: `code-review` (`skills/upstream/mattpocock/code-review/SKILL.md`)
- **Evidence-only adversary**: `interrogate` (`skills/upstream/pstack/interrogate/SKILL.md`)
- **Security hardening**: `security-and-hardening` + `skills/upstream/addyosmani/references/security-checklist.md`

## When to Use

- After `bun src/cli.ts check --stage code` returns `PASS`.
- After fixing blocking findings from a previous Gate 5 cycle.

**When NOT to Use:** Before Stage 4 tests and `deslop` pass.

## Process

1. **Deterministic Anti-Slop & Static Gate First**:
   - Run `bun src/cli.ts check --stage review` (scans `output_paths` for TODO/FIXME, `@ts-ignore`, `eslint-disable`, debug logs, and secret leaks) + `tool:linter` + `tool:secret_scanner`.
2. **Parallel Two-Axis Review (Upstream `code-review`)**:
   - **Axis A — Standards Reviewer** (`role: reviewer_standards`): Checks diff against `.sdd/constitution.md`, active Domain Pack checklists, `security-checklist.md`, and Fowler smell baseline.
   - **Axis B — Spec Fidelity Reviewer** (`role: reviewer_spec`): Checks diff strictly against `spec.md` (`REQ-*` lines) and `.sdd/context.yaml#decisions` for missing behavior, scope creep, or mismatches.
   - Present `## Standards` and `## Spec Fidelity` separately — **never merge or rerank across axes**.
3. **Evidence-Only Adversarial Challenge (`interrogate`)**:
   - When governance triggers match (PII, schema migration, irreversible change, cross-boundary contract), strip author reasoning and invoke `role: adversarial_critic`.
   - Per upstream `interrogate`, **every surviving finding MUST cite a reproduced command + observed output**; unverified objections are dropped and counted.
4. **Persist & Gate 5**:
   - Record surviving findings in `.sdd/context.yaml#issues` and append verdicts to `.sdd/audit/` (and PR review comments when VCS is enabled).
   - Any `blocking` issue loops back to `/sdd-code`. Enforce Gate 5 human sign-off per governance profile.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "One reviewer can check both style and spec in a single pass." | Combined review lets nits hide missed `REQ-*` items. Follow upstream `code-review` strict axis separation. |
| "This looks risky — flag it as blocking without verifying." | Per upstream `interrogate`, unverified speculation wastes engineering cycles. Prove findings with command + output or drop them. |

## Exit Criteria

- [ ] `bun src/cli.ts check --stage review` exits `0`.
- [ ] Separate Standards, Spec Fidelity, and (when triggered) evidence-backed Adversarial reports recorded.
- [ ] Zero open `blocking` issues and Gate 5 satisfied.
