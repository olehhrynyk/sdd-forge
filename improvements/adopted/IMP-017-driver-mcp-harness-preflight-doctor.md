---
id: IMP-017
slug: driver-mcp-harness-preflight-doctor
title: "Zero-Cost Driver & MCP Harness Preflight Check (factory doctor) with Unified MCP Tool Policy"
origin: external-scout
layer: Harness
status: adopted
change_kind: add
arena_score: 20.8
max_score: 25
advocate_driver: antigravity-cli
skeptic_driver: claude-cli
created_at: "2026-12-18T20:34:38.745Z"
---

# IMP-017: Zero-Cost Driver & MCP Harness Preflight Check (factory doctor) with Unified MCP Tool Policy

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-017` or reject with `bun run evolve reject IMP-017 -- --reason "..."`.

## 1. Problem & Evidence
SDD Forge dispatches across 4 rapidly changing CLI harnesses (claude-cli, codex-cli, antigravity-cli, openhands) with per-role overrides (factory.role_drivers) and project .mcp.json servers, yet has zero preflight harness validation: checkProjectHealth() in src/compiler.ts:469-492 checks only DAG validity, compile drift, and upstream skill integrity. Missing driver binaries, incompatible CLI flag regressions across frequent upstream releases, or broken .mcp.json servers are only discovered mid-run (e.g., when Stage 5 invokes a cross-vendor stage_reviewer or Stage 6 invokes verifier), wasting earlier stage LLM tokens before aborting with ENVIRONMENT_FAILURE. Furthermore, MCP tool allowlisting is currently implemented only via an ad-hoc server-name regex in ClaudeCliDriver (src/factory/drivers/index.ts:239-244) granting wildcard `mcp__<server>__*`, leaving no unified, auditable cross-driver MCP policy. Note: Agensh's local MITM model_proxy.py is explicitly rejected here because SDD Forge's subscribed CLI drivers use OAuth/keychain auth and AntigravityCliDriver explicitly prohibits raw model proxying (src/factory/drivers/index.ts:736-737).

**Evidence:**
Verified in microsoft/Agensh (core/agent/check_harness.py with VERIFIED_VERSIONS + mcp_allowed_tools.json unified MCP allowlist across Codex, Claude Code, Copilot, and Pi). Corroborated by curated release feeds in this Arena run showing high-frequency CLI churn (anthropics/claude-code v2.1.348-352 introducing parameterized MCP rules and claude -p config flags; openai/codex v0.180.0-alpha.4..8 shipping daily alpha releases) and verified in SDD Forge's codebase where grep confirms zero preflight driver/MCP checks and src/factory/drivers/index.ts:239-244 relies solely on a server-name regex wildcard.

**Sources / References:**
- https://github.com/microsoft/Agensh
- improvements/inbox/003-analyze-microsoft-agensh-fit-into-sdd-forge.md
- https://github.com/anthropics/claude-code/releases/tag/v2.1.352
- https://github.com/openai/codex/releases/tag/rust-v0.180.0-alpha.8

## 2. Adversarial AI Arena Scorecard (**20.8 / 25 — PASSED**)
- **Advocate (antigravity-cli) vs. Skeptic (claude-cli)**
- **Skeptic Critique:** Evidence confirmed: zero preflight exists in src/; ClaudeCliDriver lines 239-244 uses a server-name regex wildcard mcp__<server>__* as sole MCP access control; listMcpToolsSync already exists in src/mcp-client.ts. The gap is real. Main concern: this spec bundles two distinct features — (a) driver binary + flag capability preflight and (b) a new unified MCP tool policy (factory.mcp_policy with readonly_servers, allowed_tools, denied_tools) that replaces the ad-hoc regex. The MCP policy piece adds its own schema surface, a new resolveAllowedMcpTools() helper, and behavioral changes to the dispatch path for ALL drivers; it could stand as its own spec or be scoped narrowly. Bundling raises simplicity_fit from the advocate's 5 to a skeptic's 3. The codex preflight candidate covers the same driver binary/capability gap with executable fingerprint caching absent here; the two proposals should be merged before adoption. Evidence from release feeds (claude-code v2.1.348-352, codex v0.180.0-alpha.4-8 churn) is real but generic — the absence of a preflight in src/ is the actual load-bearing evidence.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 4/5 | 4/5 | **4/5** |
| Novelty vs. Codebase | 4/5 | 4/5 | **4/5** |
| Simplicity / Zero-Dep Fit | 5/5 | 3/5 | **3.8/5** |
| Alignment with 7 Pillars | 5/5 | 5/5 | **5/5** |
| Evidence Strength | 4/5 | 4/5 | **4/5** |
| **Total** | | | **20.8/25** |

## 3. Architecture & Design
Cherry-pick Agensh's check_harness.py and mcp_allowed_tools.json into a deterministic, zero-dependency module src/factory/harness-check.ts (explicitly rejecting Agensh's model_proxy.py and Docker worker images):
1. Driver Binary & Flag Capability Matrix: Collect all unique non-mock drivers active for the project (factory.driver, factory.role_drivers, factory.verifier_fallback_driver, plus CLI overrides). For each driver, run bounded (3s) `--version` and `--help` probes (with an injectable command runner for deterministic tests) to verify binary availability, extract version string, check required CLI flags actually invoked by src/factory/drivers/index.ts (e.g., claude: --output-format, --allowedTools, --no-session-persistence; codex: exec, --ephemeral, -o; agy: --print-timeout, --sandbox; openhands: --headless, --json or reachable SDD_OPENHANDS_SERVER_URL), and emit structured PASS / WARN (version outside tested range) / FAIL diagnostics.
2. Unified MCP Handshake & Tool-Policy Verification: Add optional `factory.mcp_policy` in src/types.ts (`readonly_servers?: string[]`, `allowed_tools?: Record<string, string[]>`, `denied_tools?: Record<string, string[]>`). During preflight, read `.mcp.json` and probe each configured stdio server via existing `listMcpToolsSync()` (src/mcp-client.ts, 5s timeout) to verify the command exists, speaks valid MCP initialize + tools/list, and exposes every declared allowed_tool. Replace the hardcoded server-name regex wildcard in ClaudeCliDriver (src/factory/drivers/index.ts:239-244) with a shared `resolveAllowedMcpTools(cwd, accessMode, policy)` helper that resolves explicit `mcp__<server>__<tool>` entries when configured, blocks denied tools, and warns/fails if a non-readonly MCP server is granted to readonly/verify roles.
3. CLI & Opt-In Orchestrator Gate: Add `bun src/cli.ts factory doctor [--driver <id>] [--reviewer-driver <id>] [--json] [--strict] [--root <dir>]` (zero LLM cost, exits non-zero on FAIL or WARN under --strict). Add opt-in `--preflight` flag / `factory.preflight_check: true` in src/factory/orchestrator.ts (and `factory batch`) to run checkDriverHarness() before Stage 0 and fail fast with ENVIRONMENT_FAILURE at $0.00 before spending tokens.

### Target Files & Seams
- `src/factory/harness-check.ts`
- `src/factory/drivers/index.ts`
- `src/factory/orchestrator.ts`
- `src/types.ts`
- `src/cli.ts`

## 4. Acceptance Criteria
- [ ] `bun src/cli.ts factory doctor` checks every configured driver binary, required CLI flags, and `.mcp.json` stdio servers via `listMcpToolsSync()` at $0.00 LLM cost and prints a clear PASS/WARN/FAIL table (plus `--json` output).
- [ ] Missing driver binary or missing required CLI flag produces a deterministic FAIL with remediation hint; unverified newer/older driver version produces WARN (failing only under `--strict`).
- [ ] Broken or missing `.mcp.json` server command fails preflight before Stage 0 when `--preflight` or `factory.preflight_check: true` is enabled, returning `ENVIRONMENT_FAILURE` with zero LLM calls.
- [ ] `resolveAllowedMcpTools()` enforces `factory.mcp_policy` (`readonly_servers`, `allowed_tools`, `denied_tools`) cleanly across modes while preserving backward compatibility when `mcp_policy` is omitted.
- [ ] Zero external npm dependencies added; no model proxying or OAuth interception introduced.

## 5. Verification & Test Plan
- Unit tests in tests/harness-check.test.ts with injected mock probe runners testing missing binary, unsupported flag drift, unverified version WARN vs --strict FAIL, and OpenHands HTTP vs CLI modes.
- MCP preflight tests using bundled scripts/mcp/context-graph-mcp.ts (healthy) and a broken command (failing) via listMcpToolsSync.
- Unit tests verifying resolveAllowedMcpTools() filters denied_tools, emits explicit tool names when allowed_tools is configured, and restricts readonly/verify access modes.
- Orchestrator test confirming `--preflight` aborts with ENVIRONMENT_FAILURE and 0 worker dispatches when a configured role driver fails harness check.

## 6. Documentation Updates
- README.md (add `bun src/cli.ts factory doctor` quickstart & troubleshooting section)
- docs/factory.md (document `factory.preflight_check` and `factory.mcp_policy` schema)
