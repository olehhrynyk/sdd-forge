---
id: IMP-013
slug: multi-pr-concurrency-attestation-and-trust-calibration
title: "Multi-PR Whole-Run Worktree Isolation, Cross-Process Slot Leases, Verification Attestation & Closed-Loop Trust Calibration"
origin: external-scout
layer: Harness+Loop
status: adopted
arena_score: 23.0
max_score: 25
advocate_driver: codex-cli+antigravity-cli
skeptic_driver: claude-cli
created_at: "2026-12-18T16:25:00.000Z"
---

# IMP-013: Multi-PR Whole-Run Worktree Isolation, Cross-Process Slot Leases, Verification Attestation & Closed-Loop Trust Calibration

Adopted Option A (Lean Production Stack) from the 3-vendor Adversarial Arena (`codex-cli` + `antigravity-cli` Advocates vs. `claude-cli` Skeptic, cross-checked against `@poteto` / SpaceX high-throughput PR architecture):

1. **Whole-Run Initiative Git Worktrees & Atomic Concurrency Primitives** (`src/factory/concurrency.ts`, `src/factory/worktree.ts`, `src/factory/state-machine.ts`, `src/factory/vcs/index.ts`):
   - All Stages 0–6 of a sharded initiative execute inside a dedicated git worktree (`acquireInitiativeWorktree`), explicitly seeding untracked `.sdd/` state and mirroring updated context/audit/PR ledgers atomically back to `rootDir` on pause/completion.
   - Cross-process advisory locks use `{ host, pid, run_id, heartbeat_at, ttl_ms }` with active heartbeat renewal under `<git-common-dir>/sdd-state/`; `nextLocalPrId` allocates strictly unique monotonic `PR-N` IDs under lock; `persistContext`, `persistPullRequest`, `saveFactoryTimeline`, `appendAudit`, and `appendFactoryRunLog` are atomic/locked.
2. **Cross-Process Slot Leases, 429 Backpressure & Batch Dispatcher** (`src/factory/concurrency.ts`, `src/factory/dispatcher.ts`, `src/adapters/factory-runners.ts`, `src/cli.ts`):
   - `factory.concurrency.max_concurrent_initiatives` (released immediately on `PAUSED_AT_GATE`) and `max_global_llm_workers` bound cross-process load; `dispatchWithBackpressure` retries transient `429`/`529` with shared provider cooldown and jitter while failing fast on `401`/`403` and defects.
   - `bun src/cli.ts factory batch` drains N initiatives concurrently; Kestra (`concurrency: { limit, behavior: QUEUE }`) and Symphony (`max_concurrent_agents`, `max_retry_backoff_ms`) compile equivalent runner limits.
3. **Head-Bound Verification Attestation, `NO_UNDO` Merge Guard & Provider-Native Merge Queue** (`src/factory/vcs/index.ts`, `src/factory/orchestrator.ts`):
   - Stamps `{ head_sha, base_sha, verified_at, verifier_driver, verdict, undo_tier, checks }` onto PRs before landing; rejects stale `head_sha` commits and blocks unapproved `NO_UNDO` (DDL/PII/ODPS) auto-merges under autonomous actors.
   - Supports `factory.vcs.merge_queue.mode: "provider-native"` (`gh pr merge --auto` for GitHub Merge Queue / `glab mr merge --auto-merge` for GitLab Merge Train).
4. **Closed-Loop Outcome-Calibrated Trust & Morning Digest** (`src/factory/trust-ledger.ts`, `src/factory/reliability.ts`, `src/factory/operations.ts`, `src/cli.ts`):
   - Records `merged | reverted | escaped_defect | held` outcomes in `.sdd/audit/trust-outcomes.jsonl` (`bun src/cli.ts factory outcome`), automatically demotes `autopilot`/`full-autopilot` -> `draft` when rolling revert rate exceeds `max_revert_rate` (default `5%`) or any `NO_UNDO` revert occurs, and surfaces the overnight summary in `bun run factory inbox`.
