---
id: IMP-016
slug: file-backed-delm-shared-context-board
title: "File-Backed DeLM Shared Context Board with Deterministic Anti-Fluff Verification for Parallel Waves & Batch Runs"
origin: external-scout
layer: Loop
status: adopted
change_kind: add
arena_score: 23.4
max_score: 25
advocate_driver: antigravity-cli
skeptic_driver: claude-cli
created_at: "2026-12-18T20:34:38.744Z"
---

# IMP-016: File-Backed DeLM Shared Context Board with Deterministic Anti-Fluff Verification for Parallel Waves & Batch Runs

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-016` or reject with `bun run evolve reject IMP-016 -- --reason "..."`.

## 1. Problem & Evidence
In src/factory/orchestrator.ts (RUN_WAVE_TASKS, lines 2078-2244), parallel wave implementers run in isolated git worktrees via Promise.all and only receive a pre-wave snapshot of .sdd/context.yaml plus their own spec slice. Likewise, concurrent initiatives orchestrated via src/factory/dispatcher.ts (factory batch) share <git-common-dir>/sdd-state locks but have zero structured peer-to-peer findings channel. Runtime discoveries (broken test fixtures, environment quirks, verified helper signatures, failed approaches on a shared seam, or active work claims) are lost between parallel tasks, subsequent waves, and sibling initiatives because single-writer .sdd/context.yaml cannot be concurrently mutated without git merge conflicts, .sdd/audit/resolved-issues.jsonl only archives fixed Stage 5 review issues, and context-graph only indexes static code/SQL structure. Importing Agensh's full FastAPI + MySQL + Mattermost + Docker board service would violate SDD Forge's zero-dependency and lightweight CLI pillars, so a zero-dep file-backed adaptation is needed.

**Evidence:**
Verified in microsoft/Agensh (MIT, arXiv:2609.26781, Agensh 1.5): Agensh's DeLM-inspired Shared Context Board (core/board-service/ + core/agent/mcp/board.cjs + verifier.py + notice_shim.cjs) improves cost-performance and time-performance Pareto frontiers for parallel coding agents by sharing length-capped typed gists, mechanically rejecting placeholder evidence, folding duplicates, invalidating superseded candidates on FAIL, expiring stale claims, and delivering cursor-based unread snapshots without prompt bloat. Verified in SDD Forge codebase: src/factory/orchestrator.ts:2090-2121 passes zero cross-worker findings into parallel wave WorkerBriefs, while src/factory/concurrency.ts already provides resolveRepoStateDir(), withFileLockSync(), and atomicWriteFileSync() across linked worktrees, and src/secret-scanner.ts already provides scanContentForSecrets().

**Sources / References:**
- https://github.com/microsoft/Agensh
- improvements/inbox/003-analyze-microsoft-agensh-fit-into-sdd-forge.md

## 2. Adversarial AI Arena Scorecard (**23.4 / 25 — PASSED**)
- **Advocate (antigravity-cli) vs. Skeptic (claude-cli)**
- **Skeptic Critique:** Evidence confirmed: Promise.all at orchestrator.ts:2090-2121 passes zero cross-worker findings; WorkerBrief at lines 2104-2117 has no boardDigest or peerFindings field; concurrency.ts exports resolveRepoStateDir, withFileLockSync, atomicWriteFileSync. The core gap is real. Two concerns: (1) boardDigest injection into ALL WorkerBriefs via orchestrator auto-post is not truly opt-in — once the board is live, every downstream dispatch carries a capped digest, adding per-dispatch token overhead that cannot be suppressed without disabling the board entirely; the design should expose a 'digest_enabled' sub-flag separate from board write access. (2) The lifecycle engine — TTL expiry, cursor tracking, generation fencing, deduplication, supersedure, secret/PII scan on every write, plus the optional MCP stdio server — is materially more complex than the 'simple JSONL board' framing implies; 8 files touched and a new long-lived module with its own state machine. Simplicity_fit downgraded from advocate's 4 to 3. The opt-in MCP server and CLI visibility command are well-scoped. Secrets/PII guard using existing scanContentForSecrets is correct.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 5/5 | 5/5 | **5/5** |
| Novelty vs. Codebase | 5/5 | 5/5 | **5/5** |
| Simplicity / Zero-Dep Fit | 4/5 | 3/5 | **3.4/5** |
| Alignment with 7 Pillars | 5/5 | 5/5 | **5/5** |
| Evidence Strength | 5/5 | 5/5 | **5/5** |
| **Total** | | | **23.4/25** |

## 3. Architecture & Design
Cherry-pick Agensh's DeLM context board mechanics into a zero-dependency module src/factory/context-board.ts (explicitly rejecting Agensh's FastAPI/MySQL/Mattermost/Gitea Docker stack):
1. Storage & Concurrency: Persist append-only JSONL under resolveRepoStateDir(rootDir)/board/<scope>.jsonl (default scope = initiativeId or 'repo' for cross-initiative facts) with cursor state in cursors.json, synchronized via existing withFileLockSync() and atomicWriteFileSync() from src/factory/concurrency.ts so isolated worktrees share findings without dirtying git working trees.
2. Typed Length-Capped Gists & Spill Files: Support types FACT, OBSERVED, FAIL, CLAIM (<=120 chars body) and PATCH_SUMMARY, SUGGESTION (<=300 chars body), optional code/file anchor, author, runId/generation tag, and optional detail spill file G<n>.md (capped at 64 KiB).
3. Deterministic Anti-Fluff & Governance Verifier (adapted from Agensh verifier.py): Mechanically reject PATCH_SUMMARY or SUGGESTION entries lacking a non-empty evidence field or containing placeholder tokens (tbd, pending, unverified, todo, n/a). Run scanContentForSecrets() (src/secret-scanner.ts) and a raw-email PII regex guard on every gist body/evidence/detail before writing so secrets or PII can never propagate across workers.
4. Deduplication, Invalidation & TTL Lifecycle: Fold duplicate (type, anchor, normalizedBody) entries into a repeat counter (xN); posting FAIL on an anchor marks the same author's latest prior PATCH_SUMMARY/SUGGESTION on that anchor as superseded; CLAIM entries auto-expire after a configurable TTL (default 3600s); generation/runId fencing rejects writes from superseded runs.
5. Cross-Driver Delivery & Opt-In MCP Bridge: Even for drivers without live MCP tool use, src/factory/orchestrator.ts deterministically auto-posts verified PATCH_SUMMARY gists (with merged files + test/gate evidence) when wave tasks land and FAIL gists when tasks fail or trip scope-guard/test-gate, then injects a bounded cursor-tracked unread snapshot (max 12 gists / <=2048 bytes) via WorkerBrief.boardDigest rendered in buildSparsePrompt() (src/factory/drivers/index.ts). When factory.context_board.mcp is enabled, src/compiler.ts registers an optional zero-dep stdio JSON-RPC 2.0 MCP server scripts/mcp/context-board-mcp.ts (exposing board_post, board_snapshot, board_grep, board_unfold, mirroring scripts/mcp/context-graph-mcp.ts) for live mid-wave collaboration. Add `bun src/cli.ts factory board [list | grep <q> | clear]` for operator visibility.

### Target Files & Seams
- `src/factory/context-board.ts`
- `scripts/mcp/context-board-mcp.ts`
- `src/factory/types.ts`
- `src/factory/drivers/index.ts`
- `src/factory/orchestrator.ts`
- `src/compiler.ts`
- `src/types.ts`
- `src/cli.ts`

## 4. Acceptance Criteria
- [ ] Posting a PATCH_SUMMARY or SUGGESTION without concrete evidence or with placeholder text (tbd, pending, unverified) is deterministically rejected with a structured error.
- [ ] Posting any gist or detail containing a secret (per src/secret-scanner.ts) or raw email PII is deterministically blocked before disk write.
- [ ] Duplicate (type, anchor, normalizedBody) posts fold into a single active entry with incremented count (x2, x3), matching FAIL marks the author's prior candidate on that anchor superseded, and CLAIM gists older than TTL are excluded from active snapshots.
- [ ] getUnreadSnapshot(readerId) advances a persisted cursor and returns only unread, non-expired, non-superseded gists strictly capped by maxEntries and maxBytes (zero prompt bloat).
- [ ] Orchestrator automatically publishes verified wave PATCH_SUMMARY and FAIL gists and injects bounded unread digests into subsequent wave/fix/review WorkerBriefs across all drivers (claude-cli, codex-cli, antigravity-cli, openhands, mock).
- [ ] Opt-in scripts/mcp/context-board-mcp.ts speaks JSON-RPC 2.0 over stdio via src/mcp-client.ts with zero external npm dependencies.

## 5. Verification & Test Plan
- Unit tests in tests/context-board.test.ts covering length caps, anti-fluff evidence rejection, secret/PII blocking, duplicate (xN) folding, FAIL invalidation, CLAIM TTL expiration, generation fencing, and cursor-based unread snapshot truncation.
- Concurrency test verifying parallel writers across two worktrees using withFileLockSync produce zero corrupted JSONL lines.
- Integration test in tests/factory.test.ts (mock driver) verifying Wave 1 task completion/failure posts verified gists and Wave 2 / fix-cycle WorkerBrief receives the bounded boardDigest.
- MCP stdio test via listMcpToolsSync/callMcpToolSync (src/mcp-client.ts) verifying board_post, board_snapshot, board_grep, and board_unfold on scripts/mcp/context-board-mcp.ts.

## 6. Documentation Updates
- README.md (document opt-in factory.context_board config and `bun src/cli.ts factory board` CLI)
- docs/factory.md or architecture docs describing zero-dep shared context board vs context.yaml responsibilities
