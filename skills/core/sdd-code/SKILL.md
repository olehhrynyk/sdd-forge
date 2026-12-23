---
name: sdd-code
description: Implement ready DAG frontier tasks from .sdd/context.yaml using seam-based vertical-slice TDD, Domain Pack safety rules, pre-review anti-slop cleanup, and sparse context pointers.
disable-model-invocation: true
---

# SDD Code (Stage 4 — Implementation & Anti-Slop Pass)

## Overview

Executes ready tasks from `.sdd/context.yaml#tasks` one vertical slice at a time by composing upstream `mattpocock/tdd` with a mandatory pre-review anti-slop pass (`pstack/deslop`), guarded by `PreToolUse` `output_paths` hooks.

## Composed Upstream Skills

- **Vertical-slice red → green loop**: `tdd` (`skills/upstream/mattpocock/tdd/SKILL.md`)
- **Bug diagnosis (when red won't go green)**: `diagnosing-bugs` (`skills/upstream/mattpocock/diagnosing-bugs/SKILL.md`)
- **Mandatory pre-review anti-slop cleanup**: `deslop` (`skills/upstream/pstack/deslop/SKILL.md`)

## When to Use

- After Gate 4 (`planner`) passes (`gate_4_plan: approved`).
- Entry point for a Tier 1 Amendment (`PATCH`) targeting 1–2 invalidated tasks.
- When Gate 5 (`review`) returns blocking issues to fix.

**When NOT to Use:** While Gate 3 or Gate 4 is still pending (`PreToolUse` hook will block writes).

## Process

1. **Compute Ready Frontier & Subagent Kickoff**:
   - Select tasks with status `ready` or `invalidated` whose `blocked_by` are all `done`.
   - Every delegated implementer subagent MUST start with `Read .claude/worker.md before anything else.` (or `.agents/worker.md` on Codex) and receive only **sparse context pointers** (`task.id`, `spec_path`, `design_path`, `output_paths`).
2. **Execute Vertical-Slice TDD (`tdd`) + Domain Pack Safety Rules**:
   - Follow upstream `tdd`: red failing behavioral test at `task.seam` → minimal green code inside `task.output_paths`.
   - **Repairing a review finding**: settle it completely, not only the example it names. First a test that fails for exactly what the finding says and that would also fail after half a repair, then the repair, then the same mistake in the other files of the task.
   - Enforce every active Domain Pack safety rule (e.g., `MERGE`, null guards, salted PII hashing).
3. **Mandatory Anti-Slop Pass (`deslop`) & Configurable Diff/Comment Hygiene**:
   - Before marking a task `done`, run upstream `deslop` on the diff: remove redundant wrappers, dead code, speculative helpers, leftover `TODO`/`FIXME`, `@ts-ignore`, and narrating comments.
   - When `quality_checks.comments` (`url_only` / `forbid`) or `quality_checks.pr_size` (`max_changed_lines` / `per_task_max_lines`) are enabled in `.sdd/config.yaml`, keep diffs compact and never add inline/workaround comments without a real `https://` reference URL (exported docblocks, shebangs, and license headers remain exempt).
4. **Verify & Mechanical Gate**:
   - Run `tool:test_runner` and `tool:linter`; log verdicts to `.sdd/audit/<initiative_id>.tsv`.
   - Update `.sdd/context.yaml#tasks` (and `bun run compile` / `bun run sync`).
   - Run `bun src/cli.ts check --stage code`.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "I'll write all code first and add tests at the end." | Violates upstream `tdd` and produces tautological tests. Work one vertical red → green slice at a time. |
| "Leave a few TODOs and extra helper abstractions for later." | `deslop` and `sdd check --stage review` mechanically reject leftover TODOs, suppressions, and slop. |

## Exit Criteria

- [ ] All targeted frontier tasks pass seam tests and completed the `deslop` pass.
- [ ] `bun src/cli.ts check --stage code` exits `0`.
