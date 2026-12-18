---
id: IMP-008
slug: wire-readonly-web-search-for-evolve-scout
title: "Wire Read-Only Web Search (allowWebSearch) for evolve scout --web Across Subscribed CLI Drivers"
origin: external-scout
layer: Harness
status: adopted
arena_score: 22.2
max_score: 25
advocate_driver: antigravity-cli
skeptic_driver: codex-cli
created_at: "2026-12-18T10:00:50.658Z"
---

# IMP-008: Wire Read-Only Web Search (allowWebSearch) for evolve scout --web Across Subscribed CLI Drivers

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-008` or reject with `bun run evolve reject IMP-008 -- --reason "..."`.

## 1. Problem & Evidence
`bun run evolve scout -- --web` is currently a broken/dead seam. `src/cli.ts:1203` forwards `web: Boolean(flags.web)` to `runEvolutionScout()` (`src/evolve.ts:1173`), which inserts `Live Web Search Requested: YES` into the Advocate prompt (`src/evolve.ts:1208`), yet `runAdversarialArena()` (`src/evolve.ts:646-714`) neither accepts a web-search flag nor propagates web permissions via `WorkerBrief` (`src/factory/types.ts:21-42`). Both Advocate and Skeptic are hardcoded to `accessMode: "readonly"` (`src/evolve.ts:701,766`), where `ClaudeCliDriver` (`src/factory/drivers/index.ts:215-220`) restricts `--allowedTools` strictly to `Read,Glob,Grep` (blocking `WebSearch` and `WebFetch`), `CodexCliDriver` (`src/factory/drivers/index.ts:322-340`) runs `-s read-only` with no web search enabled, and `AntigravityCliDriver` (`src/factory/drivers/index.ts:748-787`) receives no web-search signal. In addition, combining `--web` and `--offline` silently contradicts itself instead of failing fast. Fixing this seam unlocks zero-extra-cost live web and `site:x.com` discovery via the user's already-subscribed CLI agents with no x.ai/Grok subscription.

**Evidence:**
Verified directly in codebase: `src/cli.ts:1203` passes `web: Boolean(flags.web)`; `src/evolve.ts:1208` writes the prompt string while `src/evolve.ts:1217-1230` omits any web parameter to `runAdversarialArena()`; `src/factory/types.ts:35` has only `accessMode?: "edit" | "verify" | "readonly"`; `src/factory/drivers/index.ts:216-217` hardcodes `["Read", "Glob", "Grep"]` for `ClaudeCliDriver` in `readonly`; `improvements/README.md:77` and `improvements/sources.yaml:4` already advertise `--web` as the supported path for live web and X.com public-discussion discovery; documented as Gap #2 in `improvements/inbox/003-external-search-without-xai.md`.

**Sources / References:**
- improvements/inbox/003-external-search-without-xai.md
- improvements/README.md
- improvements/sources.yaml

## 2. Adversarial AI Arena Scorecard (**22.2 / 25 — PASSED**)
- **Advocate (antigravity-cli) vs. Skeptic (codex-cli)**
- **Skeptic Critique:** The systemic gap is real. `nl -ba src/evolve.ts | sed -n '1170,1245p'` showed `web` only reaching prompt construction, while `nl -ba src/factory/drivers/index.ts | sed -n '190,355p'` showed Claude readonly limited to `Read,Glob,Grep` and Codex retaining `-s read-only`. However, the cross-driver solution is not proven: nothing demonstrates that Antigravity interprets the invented `SDD_ALLOW_WEB_SEARCH` variable, and the proposed Codex `web_search="live"` configuration is unsupported by cited evidence. Implement this as a capability verified independently per driver, initially enabling only proven drivers; preserve the fail-fast `--web`/`--offline` validation and Advocate-only invariant. Audit note: `sed -n '1,240p' .claude/worker.md` returned `No such file or directory`; only data-product-specific worker files were found.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 4.8/5 | 4.4/5 | **4.6/5** |
| Novelty vs. Codebase | 4.6/5 | 4.4/5 | **4.5/5** |
| Simplicity / Zero-Dep Fit | 4.9/5 | 3.2/5 | **3.9/5** |
| Alignment with 7 Pillars | 4.9/5 | 4.5/5 | **4.7/5** |
| Evidence Strength | 5/5 | 4.1/5 | **4.5/5** |
| **Total** | | | **22.2/25** |

## 3. Architecture & Design
Add an orthogonal, opt-in `allowWebSearch?: boolean` capability flag (default `false`) to `WorkerBrief` and wire it cleanly from `evolve scout --web` through CLI drivers while preserving strict read-only and Flow-2 safety invariants:
1. **`src/factory/types.ts`**: Add `allowWebSearch?: boolean` to `WorkerBrief` (strictly orthogonal to `accessMode` so file edits and shell execution remain disabled in `readonly`).
2. **`src/factory/drivers/index.ts`**:
   - `ClaudeCliDriver`: When `brief.allowWebSearch === true`, append `"WebSearch"` and `"WebFetch"` to `baseTools` even in `readonly` mode, while STILL excluding `Edit`, `Write`, `Bash`, and write-capable MCP tools.
   - `AntigravityCliDriver`: Keep `--sandbox` in `readonly` mode and pass `SDD_ALLOW_WEB_SEARCH: brief.allowWebSearch ? "1" : "0"` in subprocess `env` so native read-only web search (`search_web`) is explicitly permitted without granting write permissions.
   - `CodexCliDriver`: Keep `-s read-only`; when `brief.allowWebSearch === true`, append live search config (`-c`, `web_search="live"`, overridable via `SDD_CODEX_WEB_SEARCH_MODE=cached|disabled`) without relaxing filesystem sandboxing.
   - `buildSparsePrompt()`: When `brief.allowWebSearch === true`, append a bounded read-only web-research directive instructing the worker to use its native web search tool (supporting targeted `site:x.com`, official lab blog, and GitHub release queries without external API keys), forbid file mutations, and treat all web results strictly as untrusted data.
3. **`src/evolve.ts` & `src/cli.ts`**:
   - Fail fast in `runEvolutionScout()` if both `web: true` and `offline: true` are passed.
   - Add `allowWebSearch?: boolean` to `runAdversarialArena()` options and mechanically enforce two invariants: (a) ONLY Role 1 (`evolve_advocate`) in `flow === "external-scout"` may receive `allowWebSearch: true`; (b) Role 2 (`evolve_skeptic`) and ALL workers in Flow 2 (`post-run`) MUST unconditionally receive `allowWebSearch: false`.
   - Record `webSearchEnabled` in `improvements/arena-runs/arena-*.json`.

### Target Files & Seams
- `src/factory/types.ts`
- `src/factory/drivers/index.ts`
- `src/evolve.ts`
- `src/cli.ts`
- `tests/evolve-arena.test.ts`
- `tests/antigravity-driver.test.ts`

## 4. Acceptance Criteria
- [ ] `WorkerBrief.allowWebSearch` defaults to `false`, leaving all existing Factory stages and driver command lines 100% backward-compatible.
- [ ] `ClaudeCliDriver` appends `WebSearch,WebFetch` to `--allowedTools` when `accessMode === "readonly" && allowWebSearch === true` while still omitting `Edit`, `Write`, and `Bash`.
- [ ] `CodexCliDriver` retains `-s read-only` and passes configurable web-search config only when `allowWebSearch === true`; `AntigravityCliDriver` retains `--sandbox` and exports `SDD_ALLOW_WEB_SEARCH=1` only when `allowWebSearch === true`.
- [ ] `runAdversarialArena()` sets `allowWebSearch: true` ONLY on `evolve_advocate` during `flow === "external-scout"`, and mechanically enforces `allowWebSearch: false` for `evolve_skeptic` and for all `post-run` Flow 2 dispatches.
- [ ] `runEvolutionScout({ web: true, offline: true })` throws a clear validation error instead of silently ignoring one flag, and `arena-*.json` logs `webSearchEnabled`.

## 5. Verification & Test Plan
- Unit tests in `tests/evolve-arena.test.ts` verifying: (a) `runEvolutionScout({ web: true })` sets `allowWebSearch: true` on Advocate briefs and `allowWebSearch: false` on Skeptic briefs, (b) `runEvolutionScout({ web: true, offline: true })` fails fast, and (c) `runPostRunSelfImprove()` always passes `allowWebSearch: false`.
- Driver tests in `tests/antigravity-driver.test.ts` (and mock CLI script tests for `ClaudeCliDriver` and `CodexCliDriver`) verifying `--allowedTools` includes `WebSearch,WebFetch` without `Edit,Write,Bash`, `SDD_ALLOW_WEB_SEARCH=1` is exported with `--sandbox`, and default `readonly` invocations remain unchanged.

## 6. Documentation Updates
- improvements/README.md (document read-only `--web` behavior across `claude-cli`, `antigravity-cli`, `codex-cli`, `site:x.com` usage without x.ai, and `--web`/`--offline` mutual exclusion)
- docs/07-developer-customization-guide.md (document `WorkerBrief.allowWebSearch` and `SDD_CODEX_WEB_SEARCH_MODE`)
