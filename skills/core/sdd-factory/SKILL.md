---
name: sdd-factory
description: Optional In-Session SDD Agent Factory orchestrating Discovery through Stage 6 Verification by composing upstream implement-spec and orchestration-patterns with fresh-context workers, isolated git worktrees, and hard Human Gate stops.
disable-model-invocation: true
---

# SDD Factory (Optional In-Session Multi-Agent Orchestrator)

## Overview

Opt-in full-lifecycle Agent Factory (`stack.factory: in-session | all`). Drives an entire SDD initiative from Stage 0 through Stage 6 inside an interactive Claude Code or Codex session by spawning fresh-context specialist workers per stage/task, enforcing `sdd check --stage` after every step, and **pausing cleanly at every active Human Gate**.

## Composed Upstream Skills & Guardrails

- **Task-graph worktree frontier & integration branch**: `implement-spec` (`skills/upstream/mattpocock/implement-spec/SKILL.md`)
- **Anti-over-orchestration & no-nested-personas rule**: `skills/upstream/addyosmani/references/orchestration-patterns.md`

## When to Use

- When `stack.factory` is enabled (`in-session` or `all`) and you want the orchestrator to drive multiple SDD stages or parallel DAG task waves automatically.
- For headless/CI unattended runs, prefer `bun src/cli.ts factory run --driver claude-cli|codex-cli`.

**When NOT to Use:** Pure SDD manual mode (`stack.factory: none`), or single-line fixes where direct invocation is cheaper per `orchestration-patterns.md`.

## Process

1. **Read State & Compute Effective Gates**:
   - Inspect `.sdd/config.yaml` and `.sdd/context.yaml` (or run `bun src/cli.ts factory status`).
   - Identify the current stage, active Human Gates (including Domain Pack escalations), and `factory.max_fix_cycles`.
2. **Walk Stages With Fresh-Context Workers (Never Pollute One Context)**:
   - Every delegated worker MUST open with `Read .claude/worker.md before anything else.` (or `.agents/worker.md` on Codex) and receive only **sparse context pointers**.
   - **No nested recursion**: workers never spawn sub-workers; only this top-level orchestrator fans out.
   - **Stage 0–3 (`explainer` → `interviewer` → `spec` → `planner`)**: Dispatch one specialist worker per stage using the role's model/effort tier from `.sdd/config.yaml#model_policy`. Run `bun src/cli.ts check --stage <stage>` after each; **STOP** at any `human` gate (Gates 2, 3, 4) until explicitly approved.
   - **Stage 4 (`implementation`)**: Compose upstream `implement-spec` across the ready DAG frontier (`computeTaskWaves`). Run independent wave tasks concurrently in isolated git worktrees (capped at `factory.max_parallel_workers`), each applying upstream `tdd` + `deslop`, merge cleanly, and verify `sdd check --stage code`.
   - **Stage 5 (`validation`)**: Fan out **Standards Reviewer** and **Spec Fidelity Reviewer** in parallel (`code-review`), plus evidence-only `interrogate` when triggers apply. If blocking findings exist, run a bounded fix loop (at most `factory.max_fix_cycles` cycles) before halting as `BLOCKED` or pausing at **Gate 5**.
   - **Stage 6 (`runtime_verify`)**: Run pipeline + active Domain Pack verifier (`/sdd-reconcile` or `/sdd-smoke-verify`), verify evidence in `.sdd/audit/`, and pause at **Gate 6** for promotion sign-off.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "Keep everything in this single chat turn to save spawn overhead." | Long contexts turn assumptions into "facts" and cause slop. Fresh-context workers + `worker.md` are mandatory. |
| "Auto-approve Gate 2/3 so the factory finishes faster." | Active `human` gates (especially Domain Pack PII escalations) are hard stops. Pause cleanly and let the human approve. |
| "Keep retrying the failing fix loop until tests pass." | Infinite retry loops burn tokens. Halt as `BLOCKED` once `max_fix_cycles` is reached and surface the diagnostic trail. |

## Exit Criteria

- [ ] Every completed stage passed `bun src/cli.ts check --stage <stage>`.
- [ ] All active Human Gates were respected (paused or explicitly approved in `.sdd/context.yaml`).
- [ ] All worker verdicts logged to `.sdd/audit/` and all temporary git worktrees cleaned up.
