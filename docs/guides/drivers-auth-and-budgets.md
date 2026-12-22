# Drivers, Auth, Budgets & Harness Reliability Guide

SDD Forge supports **five pluggable Factory worker drivers**, cross-vendor separation of powers, `$0.00` preflight healthchecks (`factory doctor`), cumulative cost/token circuit breakers, activity-aware watchdog supervision, and an opt-in file-backed DeLM shared context board.

---

## 1. Supported Drivers, Installation & Auth Setup

Check installed CLIs first or install missing prerequisites interactively:

```bash
bun run setup:check                                   # Checks bun, git, gitleaks, claude, codex, agy, openhands, codegraph, docker
bun run setup                                         # Interactive installer for missing tools
# Or install CLIs directly:
#   npm i -g @anthropic-ai/claude-code   && claude --version
#   npm i -g @openai/codex               && codex login
```

SDD Forge invokes official, unmodified CLI tools or HTTP servers — **no OAuth scraping and no raw model proxying**:

| Driver ID | CLI / Transport | Auth Setup | Access-Mode Sandboxing (`readonly` / `verify` / `edit`) | Notes & Env Overrides |
|---|---|---|---|---|
| **`claude-cli`** | `claude -p` | `claude` login (OAuth/keychain or `ANTHROPIC_API_KEY`) | `readonly`: only `Read,Glob,Grep` exist (`--tools`)<br>`verify`: `+Bash`<br>`edit`: `+Edit,Write` + `--permission-mode acceptEdits` | Override binary via `SDD_CLAUDE_BIN`. Honors `factory.mcp_policy`. In `readonly` and `verify`, your personal permission settings and MCP servers do not widen this (`--permission-mode dontAsk`). |
| **`codex-cli`** | `codex exec` | `codex login` or `OPENAI_API_KEY` | `readonly`: `-s read-only`<br>`verify`: `-s workspace-write`<br>`edit`: `--approve-for-me` | Override binary via `SDD_CODEX_BIN`, model via `SDD_CODEX_MODEL`. Strongest `--web` search driver (`--search`). |
| **`antigravity-cli`** | `agy -p` | `agy` CLI auth (`~/.gemini/antigravity-cli/settings.json`) | `readonly`: `--sandbox`<br>`verify`: `--sandbox --dangerously-skip-permissions`<br>`edit`: `--dangerously-skip-permissions` | Override binary via `SDD_ANTIGRAVITY_BIN`, model via `SDD_ANTIGRAVITY_MODEL`, keep sandbox in edit via `SDD_ANTIGRAVITY_SANDBOX=1`. |
| **`openhands`** | `openhands --headless --json` **or** HTTP Server | `LLM_API_KEY` / server auth | Passes `SDD_ACCESS_MODE`, omits `--always-approve` in `readonly` | Set `SDD_OPENHANDS_SERVER_URL` (+ `SDD_OPENHANDS_API_KEY`) for containerized HTTP mode, or `SDD_OPENHANDS_BIN` for CLI mode. See [infra/kestra-openhands/](../../infra/kestra-openhands/README.md). |
| **`mock`** | In-process offline | None (`$0.00`) | Deterministic dry/offline tests | Used by `demo:factory` and CI tests. |

---

## 2. Cross-Vendor Role Routing (`role_drivers` & `verifier_fallback_driver`)

The highest-leverage quality upgrade in SDD Forge is **separation of powers**: author with one vendor, review and verify with another, and configure a fallback driver if Stage 6 hits sandbox network/socket limits (e.g., Codex Seatbelt blocking `localhost` binds or outbound HTTP API tests):

```yaml
# .sdd/config.yaml
factory:
  driver: "claude-cli"                # Default authoring & implementation driver
  preset: "prod"                      # "demo" (fast/low effort/10m) | "prod" (reasoning/high effort/15m)
  review_every_phase: true            # Independent read-only audit after Stages 0-3 and each wave
  role_drivers:
    answerer: "codex-cli"             # Stage 1 agent-then-human Q&A
    stage_reviewer: "codex-cli"       # Cross-vendor phase & wave reviewer
    reviewer_standards: "codex-cli"   # Stage 5 Axis A (code/SQL/PII standards)
    reviewer_spec: "antigravity-cli"  # Stage 5 Axis B (spec & REQ-* fidelity)
    verifier: "codex-cli"             # Stage 6 runtime verification
  verifier_fallback_driver: "claude-cli" # Auto-retries Stage 6 once if sandbox blocks sockets/network
```

CLI overrides for a single run:

```bash
bun run factory run -- \
  --driver claude-cli \
  --reviewer-driver codex-cli \
  --verifier-driver antigravity-cli \
  --preset demo \
  --rung draft
```

---

## 3. Choosing Models

Without any setting, `factory.preset` decides: `demo` uses each vendor's balanced model at low effort, `prod` uses the stronger one for specs, plans and reviews. To choose yourself:

```yaml
# .sdd/config.yaml
model_policy:
  model: "opus"                              # every role
  # model:                                   # or one per CLI
  #   claude-cli: "opus"
  #   codex-cli: "gpt-6.2-sol"
  roles:                                     # single roles win over the line above
    implementer: { model: "sonnet", effort: "medium" }
    reviewer_spec: { tier: "reasoning", effort: "high" }   # or a tier instead of an exact model
```

For one run: `--model opus`, or per role `--model implementer=opus,reviewer_spec=gpt-6.2-sol`. This works for `factory run`, `fix` and `estimate`. `evolve` has its own settings, see [Which models run](self-improvement-arena.md#which-models-run).

**What wins**, from strongest to weakest: `--model`; the CLI's environment variable (`SDD_CLAUDE_MODEL`, `SDD_CODEX_MODEL`, `SDD_ANTIGRAVITY_MODEL`, `SDD_OPENHANDS_MODEL`); the role's `model`; `model_policy.model`; then the tier. For tier and effort: `--preset` on the command line; the role's own settings; `factory.preset`.

- **A model from another vendor is skipped.** `model: "opus"` does not reach a reviewer that runs on Codex; it keeps its default. Names SDD Forge does not recognise, such as those of a gateway, are passed on as they are.
- **Codex and Antigravity use the model from their own settings** unless you choose one here. Estimates and reports then name the tier's usual model, which may not be the one that ran.
- **Prices** are the vendors' list prices of 2026-12-22. When a CLI reports its own cost, that is used instead. If the estimate says `Price unknown`, or you have negotiated rates, add them:

```yaml
model_policy:
  pricing:                                   # USD per 1M tokens
    our-gateway-model: { input: 2.0, output: 8.0, cache_read: 0.2 }
```

---

## 4. `$0.00` Preflight Healthcheck (`factory doctor`) & `mcp_policy` (`IMP-017`)

Upstream CLIs release daily and `.mcp.json` servers can silently break. Run `factory doctor` before paid runs to verify every active driver binary, its exact required CLI flags (cached by executable fingerprint `driver + path + size + mtime`), and live JSON-RPC 2.0 `initialize` + `tools/list` handshakes for every `.mcp.json` server — at **`$0.00` LLM cost**:

```bash
# Check configured drivers + .mcp.json servers
bun run factory doctor

# Override drivers to check, emit JSON, or treat COMPAT-WARN (unknown newer CLI version) as failure
bun run factory doctor -- --driver claude-cli --reviewer-driver codex-cli --verifier-driver antigravity-cli
bun run factory doctor -- --json
bun run factory doctor -- --strict
```

**Expected healthy output (`$0.00`):**

```text
SDD Factory Doctor (362ms, $0.00 LLM cost) — PASS

Drivers:
  [PASS] claude-cli — Driver 'claude-cli' (claude 2.1.327) passed capability preflight (3 flags verified).
  [PASS] codex-cli — Driver 'codex-cli' (codex 0.179.0-alpha.5.1) passed capability preflight (4 flags verified).
  [PASS] antigravity-cli — Driver 'antigravity-cli' (agy 1.5.31) passed capability preflight (2 flags verified).

MCP Servers (.mcp.json):
  [PASS] sqlite_readonly_mcp — MCP server 'sqlite_readonly_mcp' healthy (3 tool(s) advertised).
  [PASS] sdd_context_graph — MCP server 'sdd_context_graph' healthy (4 tool(s) advertised).
```

Enable automatic preflight before Stage 0 (aborts with `ENVIRONMENT_FAILURE` at `$0.00` if any driver or MCP server is broken):

```bash
bun run factory run -- --driver claude-cli --preflight --rung draft
```

Or persist in `.sdd/config.yaml` alongside unified `mcp_policy`:

```yaml
factory:
  preflight_check: true
  mcp_policy:
    readonly_servers: ["sqlite_readonly_mcp", "sdd_context_graph"]
    allowed_tools:
      sdd_context_graph: ["graph_summary", "graph_search", "graph_neighbors", "graph_impact_radius"]
    denied_tools:
      sdd_git_pr: ["pr_merge"]
```

---

## 5. Cumulative Cost & Token Circuit Breakers (`IMP-012`)

Never let a looping run burn unbounded spend. Configure hard ceilings plus a soft wrap-up warning:

```yaml
factory:
  budgets:
    max_wall_minutes: 45             # Hard total run wall-clock cap
    per_worker_timeout_ms: 900000    # Hard per-worker wall cap (15m prod, 10m demo)
    max_cost_usd: 10.0               # Hard cumulative USD cap -> BUDGET_EXCEEDED
    max_tokens: 400000               # Hard cumulative token cap -> BUDGET_EXCEEDED
    enforce_tier_token_budget: false # Optional: bind max_tokens to governance.token_budget[change_tier]
    warn_at_pct: 80                  # Injects one-time [BUDGET-WARN] wrap-up signal at 80% utilization
```

Override on the CLI anytime:

```bash
bun run estimate -- --driver claude-cli --preset demo
bun run factory run -- --driver claude-cli --max-cost 5.0 --max-tokens 250000 --rung draft
```

---

## 6. Activity-Aware Silence Watchdog & SIGKILL Escalation (`IMP-015`)

Every live CLI subprocess runs through `runWatchedSubprocess()` ([src/factory/watchdog.ts](../../src/factory/watchdog.ts)):

- **Always active (zero configuration):**
  - Incremental streaming `stdout`/`stderr` collection (bounded 8 MiB buffer) instead of blocking reads.
  - **`SIGTERM` -> `SIGKILL` escalation** (3s grace window) on timeout so trapped/hung CLIs never leak zombie processes or hold `IMP-013` concurrency slots.
  - **Bounded post-exit pipe drain** (250ms on timeout) so orphaned grandchild processes holding FDs open cannot freeze the orchestrator.
- **Opt-in activity-aware silence kill (`silence_timeout_ms`):**
  - **Defaults to `0` (disabled)** so quiet long-reasoning turns (e.g., Codex/Claude thinking for 3+ minutes before printing) are never falsely terminated.
  - When enabled (`factory.budgets.silence_timeout_ms: 180000` or `--silence-timeout 180`), the watchdog monitors both streaming `stdout`/`stderr` bytes **and** an ephemeral `SDD_ACTIVITY_FILE` heartbeat touched automatically by compiled `PreToolUse` hooks.
  - Terminated runs explicitly tag `[silence_timeout]` vs `[wall_timeout]` in `factory-timeline.json` and `bun run factory retro`.

---

## 7. Opt-In DeLM Shared Context Board (`IMP-016`)

For multi-wave initiatives and parallel batch runs, enable the zero-dependency file-backed **DeLM Shared Context Board** so Wave 1 discoveries, verified `PATCH_SUMMARY` notes, and `FAIL` warnings flow into Wave 2 workers, reviewers, and fix cycles without dirtying Git worktrees or bloating prompts:

```yaml
factory:
  context_board:
    enabled: true            # Default: false (opt-in)
    digest_enabled: true     # Separate sub-flag to toggle unread digest injection into WorkerBriefs
    mcp: false               # Set true + `bun run compile` to expose live stdio MCP tools (board_post/snapshot/grep/unfold)
    max_digest_entries: 12   # Strict entry cap per dispatch
    max_digest_bytes: 2048   # Strict UTF-8 byte cap per dispatch
    claim_ttl_seconds: 3600  # Active CLAIM expiration window
```

Key mechanical guarantees:
- Stored outside Git worktrees under `<git-common-dir>/sdd-state/board/<scope>/` using `withFileLockSync()`.
- Enforces typed length caps (`FACT`/`OBSERVED`/`FAIL`/`CLAIM` <= 120 chars; `PATCH_SUMMARY`/`SUGGESTION` <= 300 chars + optional 64 KiB `G<n>.md` spill), mandatory non-placeholder `evidence=`, secret + raw email PII blocking, `(xN)` deduplication, `FAIL` invalidation, and stale-`runId` fencing.
- Delivered as `<untrusted_peer_context_board>` (explicitly labelled untrusted peer evidence).
- Inspect or clear anytime:
  ```bash
  bun run factory board list
  bun run factory board grep "schema"
  bun run factory board clear
  ```

---

### Related Guides

- **[Enterprise Tool Integrations](enterprise-integrations.md)** — Connecting GitHub/GitLab, Jira/Linear, warehouses, catalogs, and BI tools.
- **[Automated Operations & Troubleshooting](troubleshooting-and-operations.md)** — `factory inbox`, `retro`, `.sdd/audit/` anatomy, and recovery playbook.
- **[Production Factory Deployment](production-factory-deployment.md)** — VPC, air-gapped, and CI/CD deployment hardening.
