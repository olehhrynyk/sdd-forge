---
id: IMP-012
slug: factory-token-and-cost-budget-breaker
title: "Cumulative Token & USD Cost Circuit Breaker with Budget Wrap-Up Signals in Factory Loop"
origin: external-scout
layer: Loop
status: adopted
arena_score: 22.8
max_score: 25
advocate_driver: antigravity-cli
skeptic_driver: claude-cli
created_at: "2026-12-18T13:04:59.689Z"
---

# IMP-012: Cumulative Token & USD Cost Circuit Breaker with Budget Wrap-Up Signals in Factory Loop

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-012` or reject with `bun run evolve reject IMP-012 -- --reason "..."`.

## 1. Problem & Evidence
SDD Forge already defines the BUDGET_EXCEEDED terminal status, tracks exact per-step token usage and USD spend via src/cost-tracker.ts, and declares governance.token_budget (amendment_max, partial_rerun_max, full_rerun_max) in .sdd/config.yaml—yet src/factory/orchestrator.ts:530-552 ONLY enforces wall-clock time (max_wall_minutes). Neither factory.budgets.max_cost_usd, factory.budgets.max_tokens, nor governance.token_budget is ever enforced at runtime during Factory execution. On frontier reasoning models with parallel waves, per-wave reviews, two-axis Stage 5 review, adversarial_critic, and fix cycles, an autonomous or draft-rung run can burn tens of dollars in minutes well inside the 60-minute wall-time limit, and workers receive zero warning when a run approaches its configured budget ceiling.

**Evidence:**
Verified directly in src/factory/orchestrator.ts:530-552 (only performance.now() - runStartedAt > maxWallMs triggers BUDGET_EXCEEDED), src/types.ts:264-267 (factory.budgets only has max_wall_minutes and per_worker_timeout_ms), and src/cost-tracker.ts:194-200 (governance.token_budget is computed for reports/estimates only and never enforced by the orchestrator). Externally corroborated by Anthropic's Effective Context Engineering for AI Agents and 2026 Harness Engineering patterns (LangChain / production coding harnesses) that treat token/spend limits as deterministic loop circuit breakers with dynamic wrap-up pressure signals before runaway spend.

**Sources / References:**
- https://www.anthropic.com/engineering
- https://openai.com/index/

## 2. Adversarial AI Arena Scorecard (**22.8 / 25 — PASSED**)
- **Advocate (antigravity-cli) vs. Skeptic (claude-cli)**
- **Skeptic Critique:** Codebase evidence is watertight. `src/factory/orchestrator.ts:530-552` confirms BUDGET_EXCEEDED is triggered solely by `performance.now() - runStartedAt > maxWallMs`—no cost or token check. `src/types.ts:264-267` confirms `factory.budgets` only contains `max_wall_minutes` and `per_worker_timeout_ms`. `src/cost-tracker.ts` token budget computation is confirmed as report-only and never called by the orchestrator. The design is tightly scoped: extend `factory.budgets`, add `evaluateRunBudget()` in `reliability.ts` reusing `sumTokenUsages()`, wire at top of loop and before expensive actions, add CLI flags. Well-contained with zero npm deps. External evidence is weak: both cited URLs (`anthropic.com/engineering` and `openai.com/index/`) are homepages with no specific article or finding—this is effectively no external corroboration at all. Dropping evidence_strength accordingly; the codebase evidence alone still justifies the proposal.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 4.5/5 | 4/5 | **4.2/5** |
| Novelty vs. Codebase | 5/5 | 5/5 | **5/5** |
| Simplicity / Zero-Dep Fit | 5/5 | 5/5 | **5/5** |
| Alignment with 7 Pillars | 5/5 | 5/5 | **5/5** |
| Evidence Strength | 4.5/5 | 3/5 | **3.6/5** |
| **Total** | | | **22.8/25** |

## 3. Architecture & Design
Extend factory.budgets in src/types.ts and schemas/config.schema.json with optional max_cost_usd?: number, max_tokens?: number, enforce_tier_token_budget?: boolean (defaults to false for backward compatibility; when true, binds max_tokens to the active change_tier limit in governance.token_budget), and warn_at_pct?: number (default 80). Add pure deterministic evaluateRunBudget(timeline, elapsedMs, budgets, tierLimit) in src/factory/reliability.ts reusing sumTokenUsages() from src/cost-tracker.ts: returns { exceeded, reason, metric, used, limit, warnThresholdReached, utilizationPct }. Wire evaluateRunBudget() in src/factory/orchestrator.ts at the top of the orchestrator loop AND immediately before dispatching expensive multi-worker actions (RUN_WAVE_TASKS, RUN_TWO_AXIS_REVIEW, RUN_FIX_CYCLE): (1) when exceeded, persist clean .sdd/context.yaml + factory-timeline.json checkpoint, log exact metric breakdown ($X.XX / $Y.YY or N / M tokens) to audit trail and factory-runs.tsv, and return status 'BUDGET_EXCEEDED' so operators can resume cleanly via sdd factory resume with a raised cap; (2) when utilizationPct >= warn_at_pct, emit a one-time [BUDGET-WARN] event and inject a concise single-line budget constraint note into subsequent WorkerBrief objectives so remaining workers prioritize convergence over exploration. Expose --max-cost <usd> and --max-tokens <n> CLI flags on factory run / factory resume in src/cli.ts.

### Target Files & Seams
- `src/types.ts`
- `schemas/config.schema.json`
- `src/factory/reliability.ts`
- `src/factory/orchestrator.ts`
- `src/cli.ts`
- `tests/factory-budget-breaker.test.ts`

## 4. Acceptance Criteria
- [ ] Factory run deterministically terminates with status BUDGET_EXCEEDED and exact spend/token diagnostics before dispatching the next step once cumulative timeline costUsd >= max_cost_usd or totalTokens >= max_tokens.
- [ ] When enforce_tier_token_budget is true and explicit max_tokens is unset, the active context.yaml#initiative.change_tier maps to governance.token_budget (amendment_max / partial_rerun_max / full_rerun_max).
- [ ] When cumulative usage crosses warn_at_pct (default 80%), orchestrator emits a [BUDGET-WARN] event once per run and includes a concise budget-wrapup notice in WorkerBrief.
- [ ] BUDGET_EXCEEDED checkpoints .sdd/context.yaml and factory-timeline.json cleanly so sdd factory resume --max-cost <higher> continues from the exact stage without losing completed tasks.
- [ ] CLI flags --max-cost and --max-tokens override config values cleanly, with zero external npm dependencies and full backward compatibility when unset.

## 5. Verification & Test Plan
- Unit tests for evaluateRunBudget() covering wall-time, max_cost_usd, max_tokens, tier token budget fallback, 80% warning trigger, and unlimited default behavior.
- Orchestrator integration tests with a mock driver emitting deterministic TokenUsage: verifies clean BUDGET_EXCEEDED halt on cost cap and token cap before launching the next stage/wave, verifies [BUDGET-WARN] event emission, and verifies clean resume with a raised budget.
- CLI flag parsing test for --max-cost and --max-tokens.
- Run bun run check:all && bun run secrets:check.

## 6. Documentation Updates
- docs/02-architecture.md (document cumulative token/USD circuit breaker under Loop Reliability & Cost Discipline)
- docs/05-production-factory-deployment.md (document factory.budgets.max_cost_usd, max_tokens, and --max-cost / --max-tokens flags)
- docs/DEMO-FLOW.md (add --max-cost safety cap example for live runs)
