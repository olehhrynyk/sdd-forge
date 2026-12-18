---
id: IMP-015
slug: activity-aware-silence-watchdog
title: "Activity-Aware Silence Watchdog, Heartbeat Probes & SIGKILL Escalation for CLI Drivers"
origin: external-scout
layer: Harness
status: adopted
change_kind: add
arena_score: 24.4
max_score: 25
advocate_driver: antigravity-cli
skeptic_driver: claude-cli
created_at: "2026-12-18T20:34:38.742Z"
---

# IMP-015: Activity-Aware Silence Watchdog, Heartbeat Probes & SIGKILL Escalation for CLI Drivers

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-015` or reject with `bun run evolve reject IMP-015 -- --reason "..."`.

## 1. Problem & Evidence
In src/factory/drivers/index.ts (runSubprocessAsync, lines 168-213), all four live CLI drivers (ClaudeCliDriver, CodexCliDriver, AntigravityCliDriver, OpenHandsDriver) buffer stdout/stderr via `new Response(proc.stdout).text()` and enforce only a single flat wall-clock timeoutMs (600s in demo, 900s in prod per src/factory/presets.ts:24,46). Consequently: (1) a worker silently wedged at t=15s on a dead HTTP stream, stuck MCP server, or interactive prompt wastes up to 14+ minutes of wall budget and holds a cross-process concurrency slot (IMP-013) while printing blind 'still running' heartbeats; (2) on timeout, runSubprocessAsync sends only SIGTERM with no SIGKILL escalation and no bounded post-exit pipe drain (unlike src/tools-runner.ts:260-276), risking zombie processes and hung pipe reads from orphaned grandchildren; and (3) classifyWorkerFailure (src/factory/reliability.ts:273-290) cannot distinguish a silent hang from an actively working subprocess hitting wall timeout.

**Evidence:**
Verified in microsoft/Agensh (skills/library/silence_watchdog.py + idle_watchdog.py + core/agent/ activity heartbeat file touched <=5s): separating liveness heartbeats from hard wall caps allows early recovery of silently hung coding agents without prematurely killing legitimate long turns. Verified directly in SDD Forge codebase: grep across src/ confirms zero silence/activity watchdog or SIGKILL escalation in src/factory/drivers/index.ts:168-213 (only src/tools-runner.ts:262 has SIGKILL + bounded pipe drain), and src/factory/presets.ts sets perWorkerTimeoutMs to 600_000ms (demo) and 900_000ms (prod).

**Sources / References:**
- https://github.com/microsoft/Agensh
- improvements/inbox/003-analyze-microsoft-agensh-fit-into-sdd-forge.md

## 2. Adversarial AI Arena Scorecard (**24.4 / 25 — PASSED**)
- **Advocate (antigravity-cli) vs. Skeptic (claude-cli)**
- **Skeptic Critique:** Evidence confirmed: runSubprocessAsync lines 168-213 uses buffered new Response(proc.stdout).text() at line 198; SIGTERM-only at line 190 with no SIGKILL; tools-runner.ts:260-266 provides the exact SIGKILL + bounded drain pattern to follow. Gap is real. Two concerns: (1) The PreToolUse hook template modification in src/adapters/runtimes.ts affects ALL compiled drivers across all runtimes; the 'zero overhead when SDD_ACTIVITY_FILE unset' claim must be mechanically enforced in the template emitter, not assumed — a rendered hook that conditionally branches on an env-var check still adds bytes to every compiled prompt. This should be an explicit acceptance criterion. (2) The concurrent codex preflight candidate (agensh-cli-harness-compatibility-preflight) explicitly argues AGAINST adopting the silence watchdog on grounds that 'silence could incorrectly cancel a legitimate long reasoning turn' — an intra-batch contradiction that the design should address (the dual-threshold + heartbeat file approach does partially answer it, but that claim needs to be in the evidence). The SIGKILL escalation and bounded post-exit drain design closely follows the proven tools-runner.ts pattern.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 5/5 | 5/5 | **5/5** |
| Novelty vs. Codebase | 5/5 | 5/5 | **5/5** |
| Simplicity / Zero-Dep Fit | 5/5 | 4/5 | **4.4/5** |
| Alignment with 7 Pillars | 5/5 | 5/5 | **5/5** |
| Evidence Strength | 5/5 | 5/5 | **5/5** |
| **Total** | | | **24.4/25** |

## 3. Architecture & Design
Cherry-pick Agensh's activity-file heartbeat and silence watchdog into a compact zero-dep module src/factory/watchdog.ts (explicitly rejecting Agensh's ACP container daemon and interrupt.json RPC layer):
1. Streaming Subprocess Supervision: Replace buffered `new Response(...).text()` reads in runSubprocessAsync() (src/factory/drivers/index.ts) with incremental ReadableStream readers that update `lastActivityMs` on every stdout/stderr chunk while enforcing a bounded output buffer cap.
2. Multi-Signal Liveness Heartbeat: Before spawning a live CLI subprocess, allocate a temporary per-dispatch heartbeat file path under `<repoStateDir>/heartbeats/<runId>-<seq>.hb` and pass it via `SDD_ACTIVITY_FILE` env var. Update the compiled PreToolUse hook template in src/adapters/runtimes.ts so that when `SDD_ACTIVITY_FILE` is set, tool invocations touch that file (zero overhead when unset). In addition, the watchdog polls `SDD_ACTIVITY_FILE` mtime and optionally checks workspace/worktree file-change activity when streams are quiet, so silent long-running tool calls that modify workspace files reset the silence clock.
3. Dual Thresholds & Graceful Kill Escalation: Add optional `silence_timeout_ms` under `factory.budgets` in src/types.ts (default 180_000ms for live CLI drivers; 0 disables) alongside existing hard `per_worker_timeout_ms`. If `now - lastActivityMs >= silenceTimeoutMs`, terminate early with `timeoutKind: 'silence'`; if total elapsed reaches `timeoutMs`, terminate with `timeoutKind: 'wall'`. On either timeout, send SIGTERM, wait `killGraceMs` (default 3_000ms), escalate to SIGKILL if still alive, race final pipe drains against a 250ms post-exit bound (matching src/tools-runner.ts:272), and clean up the heartbeat file in `finally`.
4. Diagnostic Attribution: Surface `timeoutKind` ('silence' | 'wall') and `lastActivityAgoMs` in WorkerResult.error and factory-timeline*.json so src/factory/reliability.ts (`factory retro` and Flow 2) separates silent harness hangs from legitimate wall-budget overruns.

### Target Files & Seams
- `src/factory/watchdog.ts`
- `src/factory/drivers/index.ts`
- `src/factory/types.ts`
- `src/factory/orchestrator.ts`
- `src/factory/reliability.ts`
- `src/adapters/runtimes.ts`
- `src/types.ts`

## 4. Acceptance Criteria
- [ ] A silent subprocess that produces no stdout/stderr bytes and no heartbeat/worktree touches is terminated after `silenceTimeoutMs` with `timeoutKind: 'silence'` well before `timeoutMs`.
- [ ] An active subprocess that periodically emits stdout/stderr chunks OR touches `SDD_ACTIVITY_FILE` stays alive past `silenceTimeoutMs` until completion or hard `timeoutMs` (`timeoutKind: 'wall'`).
- [ ] A subprocess that traps/ignores SIGTERM is forcibly terminated via SIGKILL after `killGraceMs`, and an orphaned grandchild holding stdout/stderr open cannot hang the parent beyond the bounded post-exit drain window.
- [ ] Setting `silence_timeout_ms: 0` disables silence termination while preserving hard wall timeout and SIGKILL escalation.
- [ ] WorkerResult.error and factory retro clearly report `[silence_timeout]` vs `[wall_timeout]` with `lastActivityAgoMs`.

## 5. Verification & Test Plan
- Fast deterministic unit tests in tests/watchdog.test.ts spawning tiny Bun/sh child scripts: (a) silent sleep killed at silenceTimeoutMs (~150ms) before 2s wall timeout; (b) periodic stdout writer surviving past silenceTimeoutMs and succeeding; (c) silent stdout script touching SDD_ACTIVITY_FILE surviving past silenceTimeoutMs; (d) SIGTERM-trapping script escalated to SIGKILL within killGraceMs; (e) background grandchild holding stdout open returning cleanly within drain timeout.
- Compiler/adapter unit test verifying rendered PreToolUse hook touches SDD_ACTIVITY_FILE only when env var is set and preserves all existing guardrails.
- Reliability unit test verifying classifyWorkerFailure and factory retro categorize silence_timeout vs wall_timeout cleanly.

## 6. Documentation Updates
- README.md (document factory.budgets.silence_timeout_ms and silence vs wall timeout behavior)
- docs/factory.md (document worker watchdog liveness signals and SIGKILL cleanup)
