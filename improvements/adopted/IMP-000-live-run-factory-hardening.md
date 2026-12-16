---
id: IMP-000
slug: live-run-factory-hardening
title: Live-Run Factory Hardening (Convergent Re-Review, Wave Escape Hatch, Tight SHAs, Issue Archival, Sandbox Fallback)
origin: post-run
layer: Loop
status: adopted
arena_score: 24
max_score: 25
adopted_commit: df613b2
created_at: "2026-12-15T07:16:00Z"
---

# IMP-000: Live-Run Factory Hardening

## 1. Problem & Evidence
During the live end-to-end Claude + Codex Factory build of `data-products/weather/lviv-weather-forecast`, six systemic framework frictions surfaced:
1. Cycle 2+ phase/wave reviews introduced unrelated net-new findings instead of converging on prior `REV-*` blockers.
2. `WAVE_FIX` hit an `output_paths` catch-22 when a reviewer cited a shared-root-cause file from an earlier wave.
3. Under `--rung draft`, `stage_reviewer` flagged authorized `autonomous:factory` approvals on Gates 1–5.
4. Overly broad `artifact_sha` hashing caused false `STALE` badges across `discovery`, `specification`, and `wave_1..3`.
5. Resolved `status: fixed` issues accumulated in `.sdd/context.yaml` and `.sdd/tickets/*.md` wasn't auto-injected into early stages.
6. Codex Seatbelt network/socket restrictions blocked Stage 6 live HTTP / localhost verification without automatic fallback.

## 2. Arena Scorecard
| Axis | Score | Notes |
|---|---|---|
| Real Impact | 5/5 | Eliminated every manual intervention observed in a full live multi-vendor Factory build |
| Novelty vs. Codebase | 5/5 | None of the 6 behaviors existed prior to `df613b2` |
| Simplicity / Zero-Dep Fit | 5/5 | Pure TypeScript inside `orchestrator.ts` & `reliability.ts`, zero external deps |
| Alignment with 7 Pillars | 5/5 | Preserves human Gate 6 boundary, immutable governance files, and deterministic audit trail |
| Evidence Strength | 4/5 | Observed directly in production-like live run telemetry |
| **Total** | **24/25** | **ADOPTED (`df613b2`)** |

## 3. Architecture & Implemented Files
- `src/types.ts` (`verifier_fallback_driver`, `phase_reviews[].reviewed_files`)
- `src/factory/reliability.ts` (tight `computeStageArtifactSha`, `isSandboxNetworkError`, `archiveResolvedIssues`)
- `src/factory/orchestrator.ts` (convergent Cycle 2+ prompts, `WAVE_FIX` shared-root-cause escape hatch, `--rung draft` policy note, `.sdd/tickets/*.md` pointer auto-injection, Stage 6 sandbox fallback)
- `tests/factory-live-learnings.test.ts` (5 tests / 39 assertions)
