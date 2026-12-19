---
id: "004"
title: "Design zero-dep live UI for SDD Forge run status, replay & governance"
content_sha256: "01593ac4bb9db278016df4eb"
tags: ["ui", "observability", "dashboard", "replay", "sse", "bun-serve", "governance"]
captured_at: "2026-12-19T09:31:19.112Z"
status: "pending"
---

# Design zero-dep live UI for SDD Forge run status, replay & governance

User request: Design the best approach to add a UI to see the status of SDD Forge runs, similar to Agensh's replay/dashboard or OpenHands/OpenBot run status UIs.
IMPORTANT: Focus ALL candidate pitches specifically on designing a live/replay UI for SDD Forge runs. Do NOT pitch unrelated ideas.

## Verified SDD Forge Context & Existing Telemetry on Disk
- **Zero-dependency core pillar:** `src/` and `scripts/` use Bun 1.3+ built-ins ONLY (`Bun.serve()`, `node:fs`, `node:path`, `node:crypto`). NO React, NO Vite, NO Tailwind/npm frontend build toolchain in framework core.
- **Existing static HTML emitters already in codebase:**
  - `src/dag-graph.ts`: emits static `sdd-execution-dag.html` + `.md` (Mermaid/SVG execution DAG of agents, waves, tasks, skills, gates).
  - `src/report.ts` (or data-product reports): emits static `sdd-delivery-report.html`.
- **Rich live telemetry already persisted on disk:**
  - `buildWorkspaceInbox()` (`src/factory/operations.ts`): cross-product + sharded-initiative status across `data-products/**` and `.sdd/initiatives/*`, pending gates, undo-cost tiers, trust calibration summary.
  - `.sdd/audit/factory-timeline*.json` & `.sdd/audit/factory-runs.tsv` & `.sdd/audit/<initiative>.tsv`: step-by-step worker dispatches, models, durations, tokens, USD cost, `[silence_timeout]`/`[wall_timeout]` (`IMP-015`), and verdicts.
  - `.sdd/context.yaml` + `.sdd/initiatives/*/context.yaml`: stage machine, tasks/waves, gates, open questions, open issues, rejected approaches.
  - `<global-state>/slots/` (`src/factory/concurrency.ts`): active cross-process LLM worker slot leases and 429 cooldown markers.
  - `<git-common-dir>/sdd-state/board/` (`src/factory/context-board.ts`, `IMP-016`): DeLM shared context board gists (`FACT`, `OBSERVED`, `FAIL`, `CLAIM`, `PATCH_SUMMARY`, `SUGGESTION`).
  - `.sdd/prs/PR-*.yaml` + `.md`: branch, diff stats, review comments, head-bound `VerificationAttestation`, `NO_UNDO` tier.
  - `.sdd/audit/approval-package-<gate>.md`: 4-box Human Approval Evidence Packages.
  - `buildFactoryRetro()` (`src/factory/reliability.ts`): Harness/Loop/Graph failure hotspots, token efficiency, timeout breakdown.
  - `improvements/arena-runs/*.json` & `improvements/{proposals,adopted,rejected}/`: Arena runs and downloadable specs.
  - `runFactoryDoctor()` (`src/factory/harness-check.ts`, `IMP-017`): `$0.00` driver + MCP preflight checks.

## Key Design Questions for the Arena to Resolve
1. **Serving architecture:** Local `Bun.serve()` (`bun run factory ui -- --port 4173`, bound strictly to `127.0.0.1`) with SSE/polling live updates vs. static self-contained HTML snapshot export (`--export`) vs. hybrid (live server + static export)?
2. **Scope & security boundary:** Strictly **read-only** observability + Agensh-style step replay + copy-paste CLI approve commands, OR gated interactive controls (e.g., approve gate, answer `PAUSED_FOR_ANSWERS`, run `$0.00` `doctor`/`fuzz`/`garden` with CSRF token & explicit `NO_UNDO` confirmation)?
3. **Real-time updates during active Factory runs:** Currently `saveFactoryTimeline()` writes on step completion — should the orchestrator also emit lightweight live `in_progress` step/heartbeat state (or read `SDD_ACTIVITY_FILE` / active slot leases) so the UI shows *currently running* agents in real time (not only finished steps)?
4. **Simplicity, maintainability & safety:** How to avoid turning a single TS file into an unmaintainable HTML monolith, prevent XSS / path traversal / secret leakage (never exposing raw env vars or `.env` files), and ensure deterministic unit/API tests (`tests/factory-ui.test.ts`) without requiring a headless browser in CI?
