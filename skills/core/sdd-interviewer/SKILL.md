---
name: sdd-interviewer
description: Conduct design-tree frontier grilling to resolve every open requirement, risk, and domain-pack decision, persisting confirmed answers to .sdd/context.yaml.
disable-model-invocation: true
---

# SDD Interviewer (Stage 1 — Requirements & Frontier Grilling)

## Overview

Thin SDD orchestration wrapper around upstream `mattpocock/grilling`. Resolves every ambiguous branch of the design tree before specification begins and persists confirmed answers to `.sdd/context.yaml` so they are never re-asked.

## Composed Upstream Skills

- **Interviewing discipline**: `grilling` (`skills/upstream/mattpocock/grilling/SKILL.md`)

## When to Use

- After `bun src/cli.ts check --stage explainer` returns `PASS`.
- When Gate 2 returns `changes_requested` or when a Tier 2 Partial Re-run introduces new ambiguities.

**When NOT to Use:** When all required decisions are already `confirmed` in `.sdd/context.yaml`.

## Process

1. **Read confirmed state first**:
   - Load `.sdd/context.yaml#decisions`, `discovery.open_questions`, and active Domain Pack `stage_hooks.requirements.mandatory_topics` + checklists.
   - **Skip** any question already settled with `status: confirmed` in `.sdd/context.yaml#decisions`.
2. **Delegate Interview Loop to Upstream `grilling`**:
   - Follow `grilling` to walk the unresolved **design-tree frontier** in rounds (numbered questions + recommended default per branch).
   - Never ask questions that can be answered by reading code or `.sdd/scan-results/`.
3. **Persist Every Confirmed Decision**:
   - Record answers in `.sdd/context.yaml#decisions` (`id`, `topic`, `decision`, `rationale`, `status: confirmed`, `confirmed_by`, `confirmed_at`) and mark resolved `open_questions`.
4. **Mechanical Completeness Gate & Gate 2**:
   - Run `bun src/cli.ts check --stage interviewer` (verifies zero open questions and 100% Domain Pack mandatory topic coverage).
   - Enforce **Gate 2** per effective governance mode (including PII escalations).

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "I'll assume sensible defaults for null handling / PII / SLA and move straight to spec." | `sdd check --stage interviewer` will fail on missing mandatory topics; silent assumptions cause data leaks and rework. |
| "Let me ask all 25 questions at once, even dependent ones." | Follow upstream `grilling`: ask only the current frontier whose prerequisites are settled. |

## Exit Criteria

- [ ] `bun src/cli.ts check --stage interviewer` exits `0`.
- [ ] Gate 2 is `approved` (or `auto_passed` per governance profile with zero escalations).
