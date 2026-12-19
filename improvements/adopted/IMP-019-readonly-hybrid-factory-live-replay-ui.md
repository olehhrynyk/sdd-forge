---
id: IMP-019
slug: readonly-hybrid-factory-live-replay-ui
title: "Read-Only Hybrid Factory Live Dashboard and Deterministic Run Replay"
origin: external-scout
layer: Harness/Loop/Graph
status: adopted
change_kind: add
arena_score: 20.6
max_score: 25
advocate_driver: codex-cli
skeptic_driver: codex-cli
created_at: "2026-12-19T09:37:01.212Z"
---

# IMP-019: Read-Only Hybrid Factory Live Dashboard and Deterministic Run Replay

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-019` or reject with `bun run evolve reject IMP-019 -- --reason "..."`.

## 1. Problem & Evidence
SDD Forge persists rich operational and governance telemetry, but operators must correlate JSON, TSV, YAML, Markdown, slot leases, context-board records, and CLI output manually. The existing HTML DAG is a point-in-time topology report rather than a run console: it cannot show active workers, replay completed steps, aggregate workspace blockers, or present governance evidence in one safe view.

**Evidence:**
The required first command, `sed -n '1,240p' .claude/worker.md`, returned `No such file or directory`; `rg --files -uu | rg '(^|/)worker\\.md$'` confirmed that only nested data-product copies exist, so no root worker instructions were available. `sed -n '140,230p' src/cli.ts` showed factory run, doctor, board, answer, resume, status, batch, outcome, and retro commands but no UI command. `rg -n 'Bun\\.serve|EventSource|text/event-stream|factory ui|factory-ui|Replay|replay' src tests improvements/adopted improvements/proposals improvements/rejected` found no production UI or SSE implementation; the only Bun server match was an OpenHands driver test. `sed -n '1,230p' src/factory/types.ts` showed that `FactoryTimelineEntry` records only completed verdicts, duration, usage, and summary, with no in-progress state. `sed -n '210,270p' src/factory/orchestrator.ts` showed `saveFactoryTimeline()` atomically writing run ID, update time, total usage, and the completed timeline. `rg -n 'saveFactoryTimeline|buildWorkspaceInbox|SDD_ACTIVITY_FILE|factory-runs|slots|approval-package|VerificationAttestation|buildFactoryRetro' src tests` confirmed reusable workspace, cost, governance, trust, heartbeat, and concurrency telemetry. `sed -n '100,215p' src/factory/watchdog.ts` confirmed that activity heartbeats currently use an ephemeral `SDD_ACTIVITY_FILE`, suitable for timeout detection but unavailable to an independent dashboard. `sed -n '470,680p' src/dag-graph.ts` showed an existing zero-dependency, self-contained HTML renderer with HTML escaping. `cat package.json` showed no dependency sections and Bun-based scripts. `find improvements/adopted improvements/proposals improvements/rejected -maxdepth 1 -type f -print | sort` showed IMP-000 through IMP-017 only, with empty proposal and rejected directories. No files were modified and no web search or subagents were used.

**Sources / References:**
- improvements/inbox/004-design-zero-dep-live-ui-for-sdd-forge-run-status-replay-.md

## 2. Adversarial AI Arena Scorecard (**20.6 / 25 — PASSED**)
- **Advocate (codex-cli) vs. Skeptic (codex-cli)**
- **Skeptic Critique:** This is the strongest UI candidate because it preserves a read-only HTTP boundary and explicitly projects allowlisted, bounded fields. `sed -n '130,260p' src/cli.ts` showed no `factory ui` command; the production-server search found no existing UI/SSE implementation; and `sed -n '470,680p' src/dag-graph.ts` confirmed the existing HTML is a static escaped DAG rather than a run console. Scope remains large: snapshot modeling, authentication, SSE plus polling, export, live-state, frontend assets, and security tests should be staged, with the sanitized snapshot/export first and live-state second. The proposed periodic heartbeat while a dispatch promise is pending must not be presented as worker activity: wire it to watchdog-observed stdout/stderr/activity-file timestamps or label it only as orchestrator liveness. Specify numerical record/field caps, per-run live-state ownership, export overwrite policy, and privacy warnings. `find improvements/adopted improvements/proposals improvements/rejected -maxdepth 1 -type f -print | sort` showed only adopted IMP-000 through IMP-017 plus `.gitkeep` in proposals/rejected, confirming no adopted/rejected duplicate. Final `git status --short` listed only `?? improvements/inbox/004-design-zero-dep-live-ui-for-sdd-forge-run-status-replay-.md`; this audit performed no writes.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 5/5 | 4/5 | **4.4/5** |
| Novelty vs. Codebase | 5/5 | 4/5 | **4.4/5** |
| Simplicity / Zero-Dep Fit | 4/5 | 2/5 | **2.8/5** |
| Alignment with 7 Pillars | 5/5 | 4/5 | **4.4/5** |
| Evidence Strength | 4/5 | 5/5 | **4.6/5** |
| **Total** | | | **20.6/25** |

## 3. Architecture & Design
Add `bun run factory ui -- --port 4173` as a zero-dependency, read-only local console, plus `--export <file.html>` for a portable snapshot. A pure `buildFactoryUiSnapshot()` read model should project only allowlisted operational fields from `buildWorkspaceInbox()`, factory timelines and run ledgers, contexts, bounded context-board gists, PR verification metadata, approval-package metadata, arena results, slot leases, and `buildFactoryRetro()`; it must never expose arbitrary paths, environment values, `.env` files, raw worker output, or unrestricted artifact contents. Live mode should use `Bun.serve()` bound explicitly to `127.0.0.1`, serve plain HTML/CSS/JavaScript assets without a build tool, and publish debounced snapshot revisions through SSE with an mtime-polling fallback for unreliable filesystem watchers. Add a small live-state writer around the orchestrator's central driver wrapper: before each dispatch, atomically record bounded run/role/stage/model/task/start metadata; refresh a heartbeat while the dispatch promise is pending; mark completion and remove terminal records afterward. Stale records must be visibly classified by TTL and ignored as proof that a worker is healthy. The UI should provide four views: workspace overview, active workers, step replay with cumulative duration/token/cost and verdicts, and governance actions showing gates, undo tier, attestation status, blockers, and copyable existing CLI commands. Keep all controls observational: do not approve gates, answer questions, execute doctor/fuzz/garden, or launch subprocesses from HTTP. Use a one-time bootstrap token that establishes an HttpOnly SameSite=Strict session cookie, reject non-loopback Host and cross-origin requests, set no-store and restrictive CSP/frame/referrer/content-type headers, escape all displayed text, redact detected credentials, cap records and field sizes, and return no CORS permission. Static export must use the same sanitized snapshot and renderer, embed assets and escaped JSON into one offline HTML file, and compute CSP hashes with built-in crypto. Separate model, server/export, live-state, and static assets so the feature does not become a monolithic template.

### Target Files & Seams
- `src/factory/ui-model.ts`
- `src/factory/ui-server.ts`
- `src/factory/live-state.ts`
- `src/factory/orchestrator.ts`
- `src/cli.ts`
- `assets/factory-ui/index.html`
- `assets/factory-ui/app.js`
- `assets/factory-ui/styles.css`
- `tests/factory-ui.test.ts`
- `README.md`
- `improvements/README.md`

## 4. Acceptance Criteria
- [ ] `bun run factory ui -- --port 4173` serves only on `127.0.0.1`, prints the authenticated bootstrap URL, and never binds to all interfaces.
- [ ] `bun run factory ui -- --export <file.html>` creates one self-contained offline snapshot using the same sanitized read model as the live API.
- [ ] The live overview aggregates products and initiatives, pending gates, open questions, blockers, trust/attestation status, total token and USD usage, and existing recommended CLI commands.
- [ ] The replay view can select every persisted timeline step and deterministically display its action, role, model, task, verdict, duration, summary, timeout classification, and cumulative usage.
- [ ] A slow running worker appears as in progress before its terminal timeline entry exists; its heartbeat advances while pending, terminal completion removes it, and abandoned records become stale after a documented TTL.
- [ ] SSE publishes a monotonic revision after relevant telemetry changes, reconnects using the latest snapshot, and falls back to bounded polling when filesystem watching is unavailable.
- [ ] The HTTP surface contains no mutation endpoint and cannot approve, answer, resume, execute commands, or write project state; only an explicitly requested export path is written.
- [ ] Requests cannot retrieve arbitrary files or paths, environment variables, `.env` contents, raw worker output, or unrestricted artifact bodies.
- [ ] Malicious telemetry strings cannot inject HTML, scripts, URLs, or event handlers, and detected credential material is replaced with a redaction marker in API and export output.
- [ ] The implementation adds no external npm dependency and requires no frontend compiler, bundler, framework, or headless browser.

## 5. Verification & Test Plan
- Build snapshots from temporary single-project, sharded-initiative, and multi-product fixtures; assert stable ordering, bounded fields, workspace totals, gates, commands, trust, costs, and replay accumulation.
- Run an injected slow mock worker and assert that live-state exists before dispatch resolves, heartbeat time increases, completion clears it, and a fabricated old record is classified stale.
- Start the server on an ephemeral loopback port and test bootstrap authentication, cookie flags, loopback Host validation, Origin rejection, security headers, no-store behavior, and absence of CORS permission.
- Attempt traversal and sensitive-path requests such as `../`, encoded traversal, `.env`, arbitrary absolute paths, and unsupported artifact names; assert rejection without revealing path contents.
- Inject `<script>`, `</script>`, event-handler markup, `javascript:` values, control characters, oversized summaries, and representative secret patterns into fixture telemetry; assert escaped or redacted API and export output.
- Open an SSE response with `fetch`, atomically update a fixture timeline, and assert receipt of one newer revision with a refreshed snapshot; simulate watcher failure and verify polling fallback.
- Generate a static export and assert it has no external asset/network references, contains the same semantic snapshot as the live JSON endpoint, and includes a restrictive hash-based CSP.
- Add CLI smoke tests for help text, invalid ports, occupied ports, explicit export overwrite handling, initiative filtering, and clean shutdown.
- Run `bun test tests/factory-ui.test.ts`, then `bun run check:all` and `bun run secrets:check`.

## 6. Documentation Updates
- Document live and export commands, loopback-only behavior, bootstrap authentication, supported filters, and shutdown behavior in README.md.
- Document the intentionally read-only governance boundary and show copy-paste approve, answer, resume, doctor, fuzz, and garden CLI workflows rather than browser execution.
- Document exactly which telemetry fields are projected, which contents are excluded or redacted, live-state TTL semantics, SSE fallback behavior, and the privacy implications of sharing exported snapshots.
- Update improvements/README.md to distinguish the live/replay UI from the existing opt-in execution DAG report.
