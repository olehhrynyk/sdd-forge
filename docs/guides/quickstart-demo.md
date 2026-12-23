# SDD Demo Flows Playbook (With & Without Agent Factory + Changes)

## Prerequisites (30 Seconds)

```bash
# 1. Verify Bun 1.3+, Git, and optional CLI agents (Claude Code, Codex, Antigravity)
bun --version && bun run setup:check

# 2. Point the active workspace to the local SQLite demo Data Product
bun run project use data-products/commerce/customer-orders
bun run project

# 3. The demos hash emails with this. There is no fallback, and any value will do
export CUSTOMER_EMAIL_SALT=only-for-the-demo
```

Every command below runs directly from the **repository root** (`sdd-forge`), targeting the active data product in `.sdd/workspace.yaml`.

---

## Quick Decision Matrix

| Scenario | Without Factory (Pure SDD) | With Agent Factory |
|---|---|---|
| **Offline Baseline (`$0.00`)** | `bun run demo:fresh` | `bun run demo:factory` |
| **Offline + Change (`$0.00`)** | `bun run demo:fresh && bun run demo:change` | `bun run demo:factory && bun run demo:factory:changes` |
| **Add Execution DAG (Opt-In)** | `bun run report -- --dag` | `bun run report -- --dag` |
| **Live Dashboard & Run Replay** | `bun run ui` | `bun run ui` *(or `-- --export replay.html`)* |
| **Live Agent (Claude / Codex)** | `bun run demo:blank` + slash stages (`/sdd-*`) | `bun run demo:blank` + `bun run stack -- --factory headless\|in-session` |
| **Reset to Clean `v0.1.0`** | `bun run demo:clean` | `bun run demo:clean` |

### The Demos Replace the Product in Your Folder

`customer-orders` is committed as a real agent run left it. The demos bring their own, smaller version (`v0.1.0`) and put it in the same place, so git shows many changes afterwards. They commit nothing.

- **Your own work is safe:** when files that are not committed would be lost, the demo changes nothing and names them. `--force` does it anyway, for example `bun run demo:fresh --force`.
- **Back to the committed product:**

  ```bash
  git restore data-products/commerce/customer-orders
  git clean -fd data-products/commerce/customer-orders
  ```

- **`bun run check:all` is for the committed product.** To check what a demo built, use `bun run --cwd data-products/commerce/customer-orders check:all`.

---

## Understanding `PAUSE_FOR_GATE` in the Factory

When you see entries like:

```text
PAUSE_FOR_GATE(gate_2_requirements)  human_gate/human  PAUSED  Awaiting human approval [data-engineering (pii_candidates > 0)]
PAUSE_FOR_GATE(gate_3_spec)          human_gate/human  PAUSED  Awaiting human approval for gate_3_spec
PAUSE_FOR_GATE(gate_4_plan)          human_gate/human  PAUSED  Awaiting human approval for gate_4_plan
```

That is **intentional governance enforcement**:
- Under `governance.profile: strict` (and whenever Domain Pack escalations like `pii_candidates > 0` or `public_visibility == true` fire), the Factory **stops before crossing a human gate**.
- In the **offline script** (`bun run demo:factory`), those human approvals are simulated automatically so you can watch the full pause → approve → resume lifecycle in one command.
- In a **live Factory run** (`bun run factory run`), the CLI exits cleanly at each pause and waits for an authorized reviewer to resume it with:
  ```bash
  bun run factory resume -- --approve <gate_id> --actor "<reviewer-name>" --driver <claude-cli|codex-cli|antigravity-cli|openhands>
  ```

---

## Flow 1: Without Factory (Pure SDD) + Change

### 1A. Offline Demo (No LLM, `$0.00`)

```bash
# 1. Reset and run the full Pure-SDD baseline build (v0.1.0)
bun run demo:fresh

# 2. Apply a Tier 1 Amendment in-place (adds REQ-05 `is_high_value` -> v0.1.1)
#    Recompiles OpenSpec / Spec Kit / Kiro, re-runs seam + 200-batch fuzz tests, updates report
bun run demo:change

# 3. (Optional) Generate the opt-in Execution DAG (agents, tasks, skills, gates)
bun run report -- --dag

# 4. Check what the demo built
bun run --cwd data-products/commerce/customer-orders check:all
```

**Inspect generated outputs:**
- Delivery, ODPS/ODCS, 21-Check Ledger & Cost Report: `data-products/commerce/customer-orders/reports/sdd-delivery-report.html` (and `.md`)
- Opt-in Execution DAG: `data-products/commerce/customer-orders/reports/sdd-execution-dag.html` (and `.md`)

### 1B. Live Agent Walkthrough (Claude Code / Codex — Pure SDD)

```bash
# Reset to true blank slate (pure SDD, factory=none)
bun run demo:blank
```

Open `data-products/commerce/customer-orders/` in Claude Code or Codex and step through the SDD stages manually (see [LIVE-AGENT-WALKTHROUGH.md](../../data-products/commerce/customer-orders/LIVE-AGENT-WALKTHROUGH.md)):
1. `/sdd-scan` → `/sdd-explainer` → `/sdd-interviewer` (confirm Gate 2 PII rules)
2. `/sdd-spec` (confirm Gate 3) → `/sdd-planner` (confirm Gate 4)
3. `/sdd-code` (TDD slices) → `/sdd-review` (2-axis review, Gate 5) → `/sdd-verify` (Gate 6)
4. **To apply a change later**: run `/sdd-spec` (Tier 1 Amendment bumping `v0.1.0` → `v0.1.1`) → `bun run compile` → `/sdd-code` (only invalidated task(s)) → `/sdd-review` → `bun run report`.

---

## Flow 2: With Agent Factory + Change

### 2A. Offline Full Factory + 2 Parallel Changes Demo (No LLM, `$0.00`)

```bash
# 1. Run full blank-slate -> production Factory build (v0.1.0):
#    - Stages 0b..6 with simulated Gate 2..6 pauses/resumes
#    - Stage 5 parallel 2-axis review -> intentional 1 blocking defect -> FIX_CYCLE -> re-review PASS
#    - Generates delivery report with 18-event Factory Timeline + Cost Analysis
bun run demo:factory

# 2. Take CURRENT state (does NOT wipe to blank) and implement 2 parallel changes via Factory:
#    - Wave fan-out executing both changes concurrently
#    - Parallel 2-axis review + tests + refreshed report
bun run demo:factory:changes

# 3. (Optional) Generate opt-in Execution DAG or launch the read-only Live Dashboard / Run Replay
bun run report -- --dag
bun run ui -- --export /tmp/factory-replay.html   # or `bun run ui` for live 127.0.0.1 SSE dashboard

# 4. Check what the demo built
bun run --cwd data-products/commerce/customer-orders check:all
```

### 2B. Live LLM Headless Factory (Claude CLI / Codex CLI / Antigravity CLI) — Full Step-by-Step

```bash
# 1. Start from a clean blank slate and opt into the Headless Factory layer
bun run demo:blank
bun run stack -- --factory headless

# 2. Preview estimated remaining tokens & USD cost BEFORE spending anything
bun run estimate -- --driver claude-cli       # or --driver codex-cli | antigravity-cli | openhands

# 3. Start the Factory (prints pre-flight estimate and asks `Proceed? [y/N]`; pass -y / --yes to auto-approve)
bun run factory run -- --driver claude-cli    # or --driver antigravity-cli (official unmodified `agy -p`)
```

At each **Human Gate pause**, review the generated artifacts (`.sdd/context.yaml`, `spec.md`, `tasks.md`, diff, or report) and resume with:

```bash
# Gate 2: Requirements & PII sign-off (escalated by data-engineering pack)
bun run factory resume -- --approve gate_2_requirements --actor "data_steward" --driver claude-cli

# Gate 3: Canonical Spec & ODPS/ODCS contract sign-off
bun run factory resume -- --approve gate_3_spec --actor "tech_lead" --driver claude-cli

# Gate 4: Vertical-Slice Task DAG sign-off (unlocks parallel implementation waves)
bun run factory resume -- --approve gate_4_plan --actor "tech_lead" --driver claude-cli

# Gate 5: Parallel Two-Axis Code Review + SQL/DDL static check sign-off
bun run factory resume -- --approve gate_5_review --actor "tech_lead" --driver claude-cli

# Gate 6: Stage 6 Live Reconciliation & Promotion sign-off (add --dag to emit Execution DAG at end)
bun run factory resume -- --approve gate_6_promote --actor "data_product_owner" --driver claude-cli --dag
```

> **CI / Always-Approve Tip:** Pass `--yes` (or `-y`), or set `SDD_AUTO_APPROVE=1` to skip the pre-flight cost `[y/N]` prompt on `factory run` / `factory resume`.

#### Applying a Live Change With the Factory (Zero-Conflict Sharded Initiative)

To run a new change (or two changes in parallel!) on an existing Data Product without colliding on `.sdd/context.yaml`:

```bash
# 1. Create an isolated initiative under .sdd/initiatives/<id>/
bun run initiative new -- --id high-value-flag --title "Add High-Value Order Flag"
bun run initiative list

# 2. Preview cost and run Factory scoped to that initiative
bun run estimate -- --initiative high-value-flag --driver claude-cli
bun run factory run -- --initiative high-value-flag --driver claude-cli --yes

# 3. Resume gates for that specific initiative
bun run factory resume -- --initiative high-value-flag --approve gate_3_spec --actor "tech_lead" --driver claude-cli --yes

# 4. Regenerate delivery report + opt-in Execution DAG
bun run report -- --dag
```

#### Cross-Driver Phase Reviews & Two-Step Q&A (Human or Agent-Then-Human)

You can have an **independent reviewer on another driver** (e.g., Claude authors, Codex reviews) audit every phase (`discovery`, `requirements`, `specification`, `planning`) and enforce a **two-step Interviewer Q&A loop** instead of letting the interviewer auto-confirm decisions:

```bash
# Option A: Human answers Interviewer questions directly, Codex reviews each phase
bun run factory run -- --driver claude-cli --review-phases --reviewer-driver codex-cli --qa-mode human

# When paused at gate_1_discovery:
bun run factory resume -- --approve gate_1_discovery --actor "tech_lead" --driver claude-cli --review-phases --reviewer-driver codex-cli --qa-mode human

# When paused with PAUSED_FOR_ANSWERS:
bun run factory answer -- --actor "tech_lead"
bun run factory resume -- --driver claude-cli --review-phases --reviewer-driver codex-cli --qa-mode human

# Option B: Claude asks questions -> Codex proposes answers -> Codex reviews -> Human ratifies Gate 2
bun run factory run -- --driver claude-cli --review-phases --reviewer-driver codex-cli --qa-mode agent-then-human --answerer-driver codex-cli

# Option C: Zero-Human Autonomous Mode (agents handle every stage, wave review, fix loop & Stage 6 verification end-to-end)
# Still enforces ALL deterministic mechanical gatekeepers, SQL/ODPS/ODCS checks, and read-only cross-driver reviews!
# Use `--preset demo` (Sonnet/low effort + 10m timeout) for fast demos, or `--preset prod` (Opus/high effort + 15m timeout) for prod rigor.
bun run factory run -- \
  --driver claude-cli \
  --preset demo \
  --autonomous \
  --review-phases \
  --qa-mode agent-then-human \
  --answerer-driver codex-cli \
  --reviewer-driver codex-cli \
  --verifier-driver codex-cli \
  --yes
# Option D: Cross-vendor mix with Google Antigravity CLI (`agy -p`, ToS Clause 6 compliant)
# Antigravity authors & implements while Codex independently audits and verifies (or vice versa)
bun run factory run -- \
  --driver antigravity-cli \
  --preset demo \
  --rung draft \
  --review-phases \
  --reviewer-driver codex-cli \
  --verifier-driver codex-cli \
  --yes
```

> You can also make these defaults permanent in `.sdd/config.yaml` under `factory.autonomous`, `factory.review_every_phase`, `factory.qa_mode`, `factory.role_drivers` (`stage_reviewer`, `answerer`, `implementer`, `reviewer_standards`, `reviewer_spec`, `verifier`), and `factory.vcs`.

#### Pluggable Branch & Pull-Request Workflow + Local MCP Servers

By default, every Data Product configures `factory.vcs.provider: "local-git"` with `transport: "cli"` (or switchable to `transport: "mcp"` via config or `--vcs-transport mcp` using the bundled local `scripts/mcp/git-pr-mcp.ts` server, or any external GitHub/GitLab MCP server):

- **Every change = a Git branch + PR**: opens `sdd/<initiative-id>` off `main` and creates `.sdd/prs/PR-<n>.yaml` + `.md` (or a real GitHub/GitLab PR when using `github`/`gitlab`).
- **Every review = a PR comment**: `PHASE_REVIEW`, `WAVE_REVIEW`, `TWO_AXIS_REVIEW`, and `runtime_verify` verdicts & blocking findings are posted as structured PR comments.
- **Every final approval = PR merge**: when `gate_6_promote` is approved (human or `--autonomous`), the change branch merges cleanly into `main` (`merge` / `squash` / `ff-only`) with the merge commit SHA recorded in the PR ledger.
- **Read-Only Local SQLite MCP (`sqlite_readonly_mcp`)**: declared in `.sdd/tools.yaml` and automatically compiled into `.mcp.json` so both `bun run factory doctor` and live `explainer` / `verifier` agents inspect `data/warehouse.sqlite` via MCP (`sqlite_list_tables`, `sqlite_describe_table`, `sqlite_read_aggregates`) with mechanical write-blocking and zero-raw-PII enforcement.

```bash
# Inspect all local PRs, review comments, approvals & merge commits
bun run pr list
bun run pr view PR-1

# Switch Git/PR transport between local CLI and MCP (config or CLI flag):
bun run factory run -- --vcs local-git --vcs-transport cli ...
bun run factory run -- --vcs local-git --vcs-transport mcp ...
bun run factory run -- --vcs github ...
```

#### Pluggable Orchestrator Runners (`local` | `kestra` | `symphony` | `all`)

Switch the external orchestrator export in one command without rewriting any `.sdd/` spec, skill, or gatekeeper:

```bash
# Default: local Bun orchestrator only (zero extra files)
bun run stack -- --factory-runner local

# Emit Kestra enterprise workflow (.kestra/sdd-factory.yaml with Pause gates + Q&A forms + LoopUntil)
bun run stack -- --factory-runner kestra

# Emit OpenAI Symphony workflow contract (WORKFLOW.md for Linear/GitHub Issues)
bun run stack -- --factory-runner symphony

# Emit all orchestrator targets together (local + Kestra + OpenAI Symphony)
bun run stack -- --factory-runner all
```

#### Pluggable Data Product Context Graph (`codegraph` | `graphify` | `builtin`) & Prerequisites Installer

Every Data Product configures `context_graph.provider: "codegraph"` by default (with automatic zero-dep `sdd_context_graph` MCP fallback when the external binary isn't installed) and connects it into `.mcp.json`, `CLAUDE.md`, `AGENTS.md`, and `.claude/worker.md` for all agents:

```bash
# Check installed vs optional prerequisites (Bun, Git, Claude, Codex, gh, codegraph, graphify, Docker)
bun run setup:check

# Install missing prerequisites interactively (or target specific tools)
bun run setup
bun run setup -- --only codegraph,graphify --yes

# Switch context graph provider for the active Data Product
bun run stack -- --context-graph codegraph
bun run stack -- --context-graph graphify

# Build or query the Data Product's context graph & blast radius directly
bun run graph build
bun run graph summary
bun run graph impact mart_customer_orders_daily
```

### 2C. Live In-Session Factory (`/sdd-factory`)

```bash
bun run demo:blank
bun run stack -- --factory in-session
```

Open `data-products/commerce/customer-orders/` in Claude Code or Codex and invoke `/sdd-factory` (or `$sdd-factory`).

### 2D. Autonomy Rungs (`--rung`), Pre-Flight Change Check & Day-2 Operations

```bash
# Finish ALL reversible work (code, tests, review, verify, open PR + 4-box Approval Package)
# and park cleanly ONCE right before irreversible promote/merge:
bun run factory run -- --driver claude-cli --preset demo --rung draft --review-phases --reviewer-driver codex-cli --yes

# Scheduled run: exits NO_CHANGE at $0.00 if nothing changed since the last run, also when that one got stuck:
bun run factory run -- --driver claude-cli --rung draft --if-changed --yes

# Single-screen morning digest across ALL data-products/** & sharded initiatives:
bun run factory inbox             # -- --quiet: only what waits for a person, for a scheduled message

# 8-probe adversarial Data Product fuzz suite + REGRESSION vs PRE_EXISTING triage:
bun run factory fuzz

# Structural code-gardening health audit (0-100) + reviewable cleanup tasks:
bun run factory garden -- --emit-plan

# Operational retrospective (Harness/Loop/Graph attribution, re-read/cache audit, schedule health) + Stage 7 constraint draft:
bun run factory retro -- --emit-constraints

# Verify staged files contain zero secrets (gitleaks-first + zero-dep fallback):
bun run secrets:check
```

---

## Reset & Cleanup

Reset the demo data product back to its clean `v0.1.0` pure-SDD baseline anytime:

```bash
bun run demo:clean
```

Create a brand-new Data Product in a new domain anytime:

```bash
bun run project new -- --domain finance --name daily-ledger --title "Daily General Ledger"
bun run project use data-products/finance/daily-ledger
bun run compile
```
