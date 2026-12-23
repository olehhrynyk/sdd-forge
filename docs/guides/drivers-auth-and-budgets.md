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

## 2. Cross-Vendor Role Routing (`roles.<role>.driver` & `verifier_fallback_driver`)

The highest-leverage quality upgrade in SDD Forge is **separation of powers**: author with one vendor, review and verify with another, and configure a fallback driver if Stage 6 hits sandbox network/socket limits (e.g., Codex Seatbelt blocking `localhost` binds or outbound HTTP API tests):

```yaml
# .sdd/config.yaml
factory:
  driver: "claude-cli"                # Default authoring & implementation driver
  preset: "prod"                      # "demo" (fast/low effort/10m) | "prod" (reasoning/high effort/15m)
  review_every_phase: true            # Independent read-only audit after Stages 0-3 and each wave
  verifier_fallback_driver: "claude-cli" # Auto-retries Stage 6 once if sandbox blocks sockets/network
model_policy:
  roles:
    answerer: { driver: "codex-cli" }             # Stage 1 agent-then-human Q&A
    stage_reviewer: { driver: "codex-cli" }       # Cross-vendor phase & wave reviewer
    reviewer_standards: { driver: "codex-cli" }   # Stage 5 Axis A (code/SQL/PII standards)
    reviewer_spec: { driver: "antigravity-cli" }  # Stage 5 Axis B (spec & REQ-* fidelity)
    verifier: { driver: "codex-cli" }             # Stage 6 runtime verification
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

## 3. Tool, Model and Effort per Role

`sdd models` shows what every role of a project runs on, and which setting decided it. It costs nothing:

```text
  Role                Tool        Model                     Effort  Set by
  spec_author         claude-cli  claude-opus-5-5           high    roles.spec_author.model; effort: roles.spec_author.effort
  implementer         claude-cli  sonnet                    low     model_policy.model; effort: roles.implementer.effort
  reviewer_spec       codex-cli   gpt-6.2-sol (latest:sol)  medium  model_policy.model; effort: model_policy.effort
```

Each project sets this in its own `.sdd/config.yaml`. Set defaults, then only what differs:

```yaml
model_policy:
  model: { claude-cli: "sonnet", codex-cli: "latest:sol" }   # every role, per tool; or one name for all
  effort: "medium"                                           # every role; or one per tool
  roles:
    spec_author:   { model: "claude-opus-5-5", effort: "high" }
    implementer:   { effort: "low" }
    reviewer_spec: { driver: "codex-cli" }                   # which tool runs this role
```

Run `sdd compile` afterwards, so the instructions for agents name the same models.

**The version is part of the model's name:**

| You write | You get |
|---|---|
| `opus` | The version the tool itself stands for with that name. It can change when the tool is updated |
| `claude-opus-5-5` | Exactly this version |
| `latest:opus` | The newest version you have access to, looked up once a day. For Claude this takes about ten seconds and a cent; `sdd models --refresh` asks again |
| `tool-default` | Whatever is set in the tool on this machine (for Codex `~/.codex/config.toml`). Can differ from colleague to colleague |

Families for `latest:`: `opus`, `sonnet`, `haiku`, `fable` (Claude); `astra`, `sol`, `terra`, `luna` (Codex); `neon`, `carbon`, `helium`, `hydrogen` (Antigravity). OpenHands needs an exact name.

**Effort** is `low`, `medium`, `high`, `xhigh` or `max` (not for Antigravity); Codex also knows `ultra`. `session` leaves it to the tool. OpenHands has no such setting.

**For one run:** `--model opus`, `--model codex-cli=latest:astra`, `--model implementer=opus,reviewer_spec=gpt-6.2-sol`, and the same with `--effort`. This works for `factory run`, `fix`, `estimate` and `models`. `evolve` has its own settings, see [Which models run](self-improvement-arena.md#which-models-run).

**What wins**, from strongest to weakest:

- **Tool:** the driver flags of a run, `roles.<role>.driver`, `factory.role_drivers` (the older place, still read), `factory.driver`. The critic runs where the reviewers do unless it has a tool of its own.
- **Model:** `--model`; the tool's environment variable (`SDD_CLAUDE_MODEL`, `SDD_CODEX_MODEL`, `SDD_ANTIGRAVITY_MODEL`, `SDD_OPENHANDS_MODEL`); `roles.<role>.model`; `model_policy.model`; then `factory.preset`.
- **Effort:** `--effort`; `--preset`; `roles.<role>.effort`; `model_policy.effort`; then `factory.preset`.
- **Time for one agent:** `--timeout`; `--preset`; `factory.budgets.per_worker_timeout_ms`; then `factory.preset`.
- **Time for one run:** `--preset`; `factory.budgets.max_wall_minutes`; then `factory.preset`.

`onboard` used to write 10 minutes for an agent and 60 for a run into every project, whatever its preset. A run tells you when such a line gives less time than the preset. Remove it if you did not choose it.

`factory.preset` is the starting point when nothing is set: `demo` uses each vendor's balanced model at low effort, `prod` the stronger one for specs, plans and reviews.

- **Mistakes stop a run before it costs anything:** an unknown role or effort, a misspelled model, or a model for a role whose tool cannot run it.
- **One name for all roles skips tools of other vendors.** `model: "opus"` does not reach a reviewer that runs on Codex; it keeps its default. Names SDD Forge does not recognise, such as those of a gateway, are passed on as they are.
- **What is shown is what runs.** Every tool is told its model and effort. Claude also reports the exact version, which then appears in the run's output.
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

## 5. Limits for Cost and Time

What a run may cost, where the limit comes from and what happens there: **[Costs and Limits](costs-and-limits.md)**.

```yaml
factory:
  budgets:
    max_cost_usd: 10.0               # For all runs of an initiative. Without it, the estimate suggests one
    max_wall_minutes: 90             # For one run. Without it, factory.preset decides: 60 min demo, 120 min prod
    per_worker_timeout_ms: 1200000   # For one agent call. Without it, factory.preset decides: 10 min demo, 15 min prod
    warn_at_pct: 80                  # From here on agents are asked to finish up
```

```bash
bun run estimate -- --driver claude-cli --preset demo
bun run factory run -- --driver claude-cli --max-cost 5 --rung draft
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
