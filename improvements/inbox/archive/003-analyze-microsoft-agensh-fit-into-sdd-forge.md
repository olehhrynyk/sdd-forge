---
id: "003"
title: "Analyze microsoft/Agensh fit into SDD Forge"
source_url: "https://github.com/microsoft/Agensh"
canonical_url: "https://github.com/microsoft/Agensh"
content_sha256: "993673932bf0a27fbbf6aac2"
tags: ["agensh", "multi-agent", "coordination", "shared-context", "model-proxy", "skills", "org-hooks"]
captured_at: "2026-12-18T20:21:48.007Z"
status: "pending"
---

# Analyze microsoft/Agensh fit into SDD Forge

> **Source:** https://github.com/microsoft/Agensh

User request: Analyze with the SDD Forge Adversarial Arena how https://github.com/microsoft/Agensh can fit into SDD Forge.
IMPORTANT: Focus ALL candidate pitches specifically on evaluating `microsoft/Agensh` (either direct integration seam or cherry-picking specific architectural primitives into SDD Forge). Do NOT pitch unrelated ideas.

## Verified Facts from https://github.com/microsoft/Agensh (MIT License, arXiv:2609.26781, Agensh 1.5)
- **What Agensh is:** Microsoft Research's asynchronous multi-agent organization harness scaling teams of 16–1,024 coding agents (Copilot CLI, Codex CLI, Claude Code, Pi) on large repositories (ProgramBench, DeepSWE-Hard). Demonstrates improved cost-performance and time-performance Pareto frontiers vs. single-agent runs at equal agent-hour budgets.
- **Heavy runtime stack (non-zero-dep):** Docker Compose stack with Gitea (shared workspace/PRs/issues), Mattermost (messaging), FastAPI + MySQL shared context board, Nginx edge, per-worker TypeScript `mini-router`, Python `secret-service` (worker identity/account rotation), and Docker worker containers running a root ACP bridge (`core/agent/`).
- **Key architectural primitives inside Agensh:**
  1. **DeLM-Inspired Shared Context Board (`core/board-service/` + `core/agent/mcp/board.cjs`):**
     - Short length-capped typed gists: `FACT`, `OBSERVED`, `FAIL`, `CLAIM` (<=100 chars), `PATCH_SUMMARY`, `SUGGESTION` (<=300 chars) with optional `detail` unfold (`G<n>` up to 1 MiB) and boolean grep over persisted history.
     - **Deterministic anti-fluff verification (`verifier.py`):** Rejects `PATCH_SUMMARY` or `SUGGESTION` missing an `evidence=` field or containing placeholder evidence (`tbd`, `pending`, `unverified`).
     - **Deduplication & lifecycle:** Folds duplicate notes / identical code anchors into `(x2)`; matching `FAIL` invalidates an author's latest candidate; claims expire after TTL (1h default); stale-generation rejection (`stale-worker-session`); cursor-based unread snapshots (`GET /snapshot`) so parallel workers see only unread peer findings without prompt bloat.
     - **`notice_shim.cjs`:** Piggybacks unread peer notices / urgent events as a trailing text block after MCP tool results.
  2. **Event-Triggered Organization Skills & Watchdogs (`skills/infra/` + `skills/library/`):**
     - Separates **agent-side events** (`session.begin|end`, `turn.begin|end`, `tool.begin|end`, plus an `activity` heartbeat file touched <= every 5s to distinguish active long turns from hung silent workers) from **server-side events** (merge to `main`, board note, periodic timers).
     - Concrete library skills:
       - `tester.py`: Independent tester agent maintaining a growing regression test suite against `main` as work lands.
       - `adaptive_n_agent.py`: Automatically shrinks team size when a worker's claim largely duplicates another worker's work.
       - `idle_watchdog.py` / `silence_watchdog.py` / `publish_nudge.py`: Activity-file heartbeat + graceful `session/cancel` interrupt (`interrupt.json`) + nudge when a turn ends without posting progress.
       - `ci_gate.py`, `peer_review.py`, `backlog_sync.py`, `token_budget.py`, `progress_digest.py`.
  3. **Credential-Isolating Local Model Proxy & Egress Filter (`core/proxy/`):**
     - Workers receive placeholder API keys; `model_proxy.py` injects real `UPSTREAM_AUTH_TOKEN` only for allowed API routes (`/responses`, `/messages`, `/chat/completions`), strips human-question tool declarations (`UPSTREAM_DISABLED_TOOLS`), caps tool-result UTF-8 bytes, meters exact SSE/JSON token usage per agent (`usage_meter.py`), enforces hard team token budget (`429 budget_exhausted`), and pairs with an allowlist HTTP/S egress filter (`egress_filter.py`).
  4. **Multi-Harness Normalization (`core/agent/`):**
     - Unified MCP allowlist wrapper (`mcp_allowed_tools.json`) across Copilot, Codex, Claude Code, and Pi.
     - Claude `--replay-user-messages` echo-matching so spontaneous background-bash turns don't hijack prompt/turn boundaries.
     - `VERIFIED_VERSIONS` harness compatibility check (`check_harness.py`) before launch.
     - Containerized generation rotation & deterministic trajectory archiving (`archive.py check`).

## SDD Forge Context to Evaluate Against
- Zero external npm dependencies in framework core (`src/`, `scripts/`).
- Existing capabilities already adopted (`IMP-000`..`IMP-014`):
  - `src/factory/orchestrator.ts` + `src/factory/concurrency.ts` (`IMP-013`): whole-run worktree isolation, cross-process slot leases, 429 backpressure, `factory batch`, provider-native merge queues, head-bound `VerificationAttestation`, trust ledger.
  - `src/factory/scope-guard.ts` (`IMP-011`): mechanical diff-scope & parallel wave collision + readonly guard.
  - `src/factory/reliability.ts` (`IMP-012`): cumulative token/USD circuit breaker (`[BUDGET-WARN]`), soft timeouts, run retros.
  - `src/adapters/factory-runners.ts`: pluggable external orchestrator adapters (`local`, `kestra`, `symphony`).
  - `src/factory/drivers/index.ts`: pluggable worker drivers (`claude-cli`, `codex-cli`, `antigravity-cli`, `openhands`, `mock`).
  - `src/evolve-critique.ts` (`IMP-014`): evidence-gated subtractive evolution.

Evaluate: What (if anything) from `microsoft/Agensh` provides genuine, high-ROI value in SDD Forge — either as a lightweight zero-dep adaptation (e.g., file-backed DeLM gist board for parallel waves / multi-PR initiatives, or activity-file silence watchdog / harness healthcheck, or optional `agensh` factory-runner adapter, or local credential-isolating proxy) — and what should explicitly be rejected as over-engineering or redundant with SDD Forge's existing architecture?
