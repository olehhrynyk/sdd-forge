---
id: IMP-018
slug: factory-live-inflight-telemetry
title: "Live In-Flight Worker Telemetry & Heartbeat State Emitter (`src/factory/live-state.ts`)"
origin: external-scout
layer: Loop
status: adopted
change_kind: add
arena_score: 21.6
max_score: 25
advocate_driver: antigravity-cli
skeptic_driver: codex-cli
created_at: "2026-12-19T09:37:01.210Z"
---

# IMP-018: Live In-Flight Worker Telemetry & Heartbeat State Emitter (`src/factory/live-state.ts`)

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-018` or reject with `bun run evolve reject IMP-018 -- --reason "..."`.

## 1. Problem & Evidence
In `src/factory/orchestrator.ts`, `saveFactoryTimeline()` writes `.sdd/audit/factory-timeline*.json` only *after* a worker finishes, and `runWatchedSubprocess()` (`src/factory/watchdog.ts`) keeps `lastActivityMs` purely in-memory while cleaning up `SDD_ACTIVITY_FILE` on exit. Meanwhile, concurrency slot files (`src/factory/concurrency.ts`) are only created when `max_global_llm_workers` is configured and omit task ID, model, worktree, and silence-watchdog state. Consequently, during a 5–15 minute parallel implementation wave or review pass, any live UI (`factory ui`) or `factory status` command appears frozen until a step completes, preventing operators from seeing which agents are actively running vs. nearing `[silence_timeout]`.

**Evidence:**
Direct inspection of `src/factory/orchestrator.ts` (`saveFactoryTimeline`, lines 233–256) and `src/factory/watchdog.ts` (`runWatchedSubprocess`, lines 121–258) confirms zero persisted in-flight worker state during execution. Inbox Drop 004 Question #3 specifically highlights this gap as a core design question for real-time Factory observability.

**Sources / References:**
- improvements/inbox/004-design-zero-dep-live-ui-for-sdd-forge-run-status-replay-.md
- src/factory/orchestrator.ts
- src/factory/watchdog.ts
- src/factory/concurrency.ts

## 2. Adversarial AI Arena Scorecard (**21.6 / 25 — PASSED**)
- **Advocate (antigravity-cli) vs. Skeptic (codex-cli)**
- **Skeptic Critique:** This is a concrete systemic gap and a useful independently testable seam. `sed -n '200,290p' src/factory/orchestrator.ts` showed `saveFactoryTimeline()` serializes completed timeline entries, while `sed -n '1,310p' src/factory/watchdog.ts` showed `lastActivityMs` is memory-only and the heartbeat file is deleted in `finally`. The proposal still needs concurrency correction: `<repo-state>/live/<scope>.json` stores one run per scope, so two processes running the same scope can overwrite each other and one run's `finally` can remove the other's state. `sed -n '106,126p' src/factory/concurrency.ts` confirmed `atomicWriteFileSync()` only makes replacement crash-safe; it does not serialize read-modify-write updates. Use per-run files or the existing file-lock primitive, verify ownership by `runId` before cleanup, bound/redact path-like metadata, and distinguish actual worker activity from a mere orchestrator heartbeat. The seven-file callback plumbing is moderate complexity but does not require an external dependency or weaken governance.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 4/5 | 4/5 | **4/5** |
| Novelty vs. Codebase | 5/5 | 4/5 | **4.4/5** |
| Simplicity / Zero-Dep Fit | 5/5 | 3/5 | **3.8/5** |
| Alignment with 7 Pillars | 5/5 | 4/5 | **4.4/5** |
| Evidence Strength | 5/5 | 5/5 | **5/5** |
| **Total** | | | **21.6/25** |

## 3. Architecture & Design
Introduce a lightweight, crash-safe live-state module (`src/factory/live-state.ts`, ~130 LOC) that persists active in-flight worker telemetry outside tracked git working trees and wires directly into `watchdog.ts` and `orchestrator.ts`:

1. **Non-Dirtying Atomic Live-State Storage (`src/factory/live-state.ts`):**
   - Stores per-scope live run state at `<resolveRepoStateDir(rootDir)>/live/<sanitized-scope>.json` via existing `atomicWriteFileSync()` from `src/factory/concurrency.ts` — never touches `.sdd/` tracked files or triggers false `--if-changed` fingerprint drift.
   - Schema `LiveRunState`: `{ runId, projectId, initiativeId, driver, pid, host, status: "running" | "completed", currentStage, startedAt, updatedAt, activeWorkers: Record<workerKey, { step, action, role, model, taskId?, worktree?, startedAt, lastActivityAt, timeoutMs, silenceTimeoutMs, status: "running" }> }`.
   - Exports `readActiveLiveRuns(rootDir: string): LiveRunState[]` which automatically filters out stale/crashed runs using same-host PID liveness (`process.kill(pid, 0)` returning `ESRCH`) and a fallback TTL (`updatedAt` older than `timeoutMs + 60s`), mirroring `concurrency.ts#isSameHostPidDead` so crashed processes never leave phantom spinners.

2. **Throttled Activity Callback in Watchdog (`src/factory/watchdog.ts`):**
   - Add optional `onActivity?: (snap: { lastActivityEpochMs: number; elapsedMs: number }) => void` and `activityCallbackIntervalMs?: number` (default 1500ms) to `WatchedSubprocessOptions`.
   - Invoke `onActivity` (throttled) whenever streaming stdout/stderr chunks arrive or `SDD_ACTIVITY_FILE` mtime advances, with zero change to existing timeout/SIGKILL/drain semantics.

3. **Orchestrator & Driver Lifecycle Hooks (`src/factory/orchestrator.ts`, `src/factory/drivers/index.ts`, `src/factory/types.ts`):**
   - Add optional `onActivity?: (snap: { lastActivityEpochMs: number; elapsedMs: number }) => void` to `WorkerBrief` (passed through CLI drivers to `runWatchedSubprocess`).
   - In `runFactoryCore()`'s `wrapDriver`, register the worker in `LiveRunState` immediately before `driver.dispatch()`, update `lastActivityAt` on throttled `onActivity`, remove the worker in `finally`, and remove/finalize the run state file in `runFactory()`'s `finally` block (even on exceptions or `BUDGET_EXCEEDED`).

4. **Consumers (`factory status` + `factory ui`):**
   - `bun run factory status` prints an `Active Workers` section when a live run is in flight (showing role, taskId, model, elapsed seconds, and seconds since last activity / silence budget remaining).
   - `src/factory/ui-data.ts` (Candidate 1) reads `readActiveLiveRuns()` directly so SSE pushes real-time worker start, live heartbeat age, and completion transitions.

### Target Files & Seams
- `src/factory/live-state.ts`
- `src/factory/types.ts`
- `src/factory/watchdog.ts`
- `src/factory/drivers/index.ts`
- `src/factory/orchestrator.ts`
- `src/cli.ts`
- `tests/factory-live-state.test.ts`

## 4. Acceptance Criteria
- [ ] While a Factory run or parallel implementation wave is executing, `<repo-state-dir>/live/<scope>.json` atomically reflects every currently running worker (`role`, `model`, `taskId`, `worktree`, `startedAt`, `lastActivityAt`, `timeoutMs`, `silenceTimeoutMs`) without modifying any git-tracked file.
- [ ] `runWatchedSubprocess()` fires throttled `onActivity` updates when stdout/stderr chunks or `SDD_ACTIVITY_FILE` mtime updates occur, without altering existing `silenceTimeoutMs` or SIGKILL escalation behavior.
- [ ] When a worker finishes (pass, fail, or timeout) or the orchestrator exits, its entry is removed cleanly in `finally`.
- [ ] `readActiveLiveRuns()` deterministically filters out dead-PID or expired live-state files so crashed runs never display ghost active workers.
- [ ] `bun run factory status` surfaces active in-flight workers and elapsed/last-activity timing when a live run is active, and stays unchanged when idle.

## 5. Verification & Test Plan
- Unit tests in `tests/factory-live-state.test.ts` verifying atomic register/heartbeat/unregister lifecycle for parallel wave workers under a temp `SDD_STATE_DIR`.
- Stale-PID and TTL-expiry tests writing a dead PID / old timestamp live-state file and asserting `readActiveLiveRuns()` ignores and optionally prunes it.
- Watchdog test running a real Bun subprocess via `runWatchedSubprocess()` that emits periodic stdout chunks and touches `SDD_ACTIVITY_FILE`, asserting throttled `onActivity` invocations update `lastActivityEpochMs`.
- Orchestrator integration test using an injectable mock driver that inspects `<repo-state-dir>/live/` mid-dispatch (inside the mock handler) to confirm the worker is visible while in flight and cleaned up after `runFactory()` returns.

## 6. Documentation Updates
- docs/FACTORY-ARCHITECTURE.md: document `<repo-state-dir>/live/` atomic in-flight state and watchdog `onActivity` heartbeat pipeline.
- README.md: note real-time in-flight worker visibility in `factory status` and `factory ui`.
