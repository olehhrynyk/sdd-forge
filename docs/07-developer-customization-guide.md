# Developer Guide — Using, Adopting, Customizing & Extending SDD Forge

> **Who this guide is for:** Engineers, tech leads, and platform teams who want to adopt SDD Forge on a real repository, tailor it to a client's approved tools and governance standards, or plug in custom **Domain Skill Packs**, **upstream skill repos**, **MCP tools**, **worker drivers**, and **mechanical checks**.

---

## 1. Quick Start — 3 Ways to Adopt SDD Forge

SDD Forge is designed as an **open-ended, plug-anything framework**: take only the layers your team needs and prune the rest.

### Option A: One-Shot Declarative Onboarding (`bun run onboard`, Recommended)

The fastest, Git-reviewable way to onboard **either** a brand-new domain-organized Data Product (`data-products/<domain>/<name>/`) **or** an existing external repository (`--target /path/to/repo`) is `bun run onboard`:

```bash
# 1. Generate a self-documented manifest template (or inspect the full worked example in data-products/examples/retail-sales-starter/)
bun run onboard -- --init-template my-product.onboard.yaml

# 2. Edit my-product.onboard.yaml (domain/name or target, packs, runtimes, factory drivers, requirements_file)
#    then run non-interactive onboarding (scaffolds .sdd/, imports requirements, writes ODPS/ODCS, ONBOARDING.md, compiles & validates schemas):
bun run onboard -- --from my-product.onboard.yaml --use

# Or onboard directly via CLI flags (monorepo Data Product):
bun run onboard -- --domain finance --name invoice-reconciliation --title "Invoice Reconciliation Mart" \
  --packs data-engineering,open-data-product --requirements ./brief.md --use

# Or onboard an existing external repository (never overwrites existing src/, tests/, or package.json):
bun run onboard -- --target /path/to/existing-repo --packs backend-api --requirements ./brief.md --install-hook
```

> **Worked Example:** Inspect [data-products/examples/retail-sales-starter/](../data-products/examples/retail-sales-starter/) for a complete freshly-onboarded Data Product showing the canonical [`inputs/`](../data-products/examples/retail-sales-starter/inputs/) layout (`onboard.yaml`, `requirements-brief.md`, `schemas/`, synthetic `samples/`, `README.md`), compiled pointer-first `.sdd/inputs-manifest.md`, `odps.yaml`, `contracts/odcs/`, `ONBOARDING.md`, and compiled projections for Claude Code, Codex, and Antigravity.
>
> **Inputs Provenance & Hygiene Guardrails:**
> - **Pointer-First Progressive Disclosure:** `bun run compile` builds `.sdd/inputs-manifest.md` (strictly metadata-only for `inputs/samples/` and `inputs/evals/` — zero sample cell values leaked) and surfaces it across `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, and Factory worker briefs.
> - **Provenance & Drift Detection (`inputs_sha`):** Full-content SHA-256 digests of `inputs/**` are recorded in `.sdd/context.yaml#artifacts.inputs_sha`, wired into `bun run factory run -- --if-changed`, cited in Human Approval Package Box 2, and checked on Factory resume (invalidating stale Gate 1/2/3 approvals with exact changed-file diagnostics while preserving unaffected green tasks).
> - **Mechanical Hygiene (`bun src/cli.ts check --stage inputs`):** Runs at `$0.00` before Discovery and on Git index blobs during `bun run secrets:check` — blocking hardcoded secrets, inline credentials/DSNs in `inputs/*.yaml` (must use `*_env`), raw non-synthetic PII in `inputs/samples/` & `inputs/evals/`, disallowed binary blobs (`.parquet`, `.xlsx`, `.sqlite`, `.zip`), and oversized files. Live DB/warehouse connections remain single-source-of-truth in `.sdd/tools.yaml`.

### Option B: Manual Adoption Inside an Existing Repository

You do **not** have to move your codebase into `data-products/`. Keep your existing repo layout and add a minimal `.sdd/` directory at its root:

```text
your-existing-repo/
├── .sdd/
│   ├── config.yaml        # Stack selection, governance profile, domain packs, model policy
│   ├── context.yaml       # Live state machine (stage, decisions, tasks, gates, checks)
│   ├── constitution.md    # Non-negotiable engineering & security guardrails
│   ├── glossary.md        # Canonical domain terms (prevents naming drift)
│   └── tools.yaml         # Logical capabilities -> CLI / MCP bindings
└── (your existing src/, sql/, dbt/, tests/, etc.)
```

Point the CLI at your repo using `--root` or `SDD_ROOT`:

```bash
bun src/cli.ts stack --runtimes claude-code --spec-engines github-speckit --factory none --root /path/to/your-repo
bun src/cli.ts compile --root /path/to/your-repo
bun src/cli.ts validate --root /path/to/your-repo
```

### Option C: Choose Your Starting Autonomy Level

| Mode | Configuration / Flag | Best For |
|---|---|---|
| **Pure SDD (No Factory)** | `stack.factory: none` *(default)* | Teams working interactively in Claude Code / Codex using `/sdd-start` → `/sdd-docs` with zero automation overhead |
| **In-Session Factory** | `stack.factory: in-session` | Developers who want `/sdd-factory` to drive parallel slices inside their interactive chat session and pause at human gates |
| **Supervised Headless Factory** | `stack.factory: headless` + `--rung draft` | Teams that want agents to complete all reversible work, produce a **4-box Approval Evidence Package**, and pause once before PR merge |
| **Autonomous Factory** | `--autonomous --review-phases --qa-mode agent-then-human` | Mature pipelines with cross-driver independent reviews (`claude-cli` authoring + `codex-cli` or `antigravity-cli` auditing) |

---

## 2. Everyday Developer Workflow

### Greenfield or Major Initiative
1. **Prep & Discovery:** `/sdd-scan` (read-only metadata scan) → `/sdd-explainer` → `bun src/cli.ts check --stage explainer`
2. **Requirements:** `/sdd-interviewer` (resolves `OQ-*` into confirmed decisions `D-*`) → approve Gate 2
3. **Spec & Contracts:** `/sdd-spec` (writes `spec.md`, `design.md`, and ODPS/ODCS contracts if enabled) → `bun run compile` → approve Gate 3
4. **Task DAG:** `/sdd-planner` (slices vertical tasks `T-01..T-N` with explicit `output_paths` and `spec_refs`) → `bun run compile` → approve Gate 4
5. **Implementation:** `/sdd-code` (TDD per slice inside `output_paths`; use `bun src/cli.ts slice --task T-01` for minimal-token context)
6. **Two-Axis Review & Verify:** `/sdd-review` (Standards + Spec Fidelity) → `/sdd-verify` (live tests + reconciliation) → `bun run docs` (sync ADRs + `SOLUTION-ARCHITECTURE.md`) → `bun run report`

### Day-2 Changes & Parallel Initiatives
- **Small spec amendment (Tier 1):** Update the relevant `REQ-*`, run `bun run compile` (per-REQ `spec_slice_sha` invalidates **only** impacted tasks), implement, verify.
- **Parallel feature / change without blocking `main`:**
  ```bash
  bun run initiative new -- --id add-refund-metrics --title "Add Refund Metrics to Daily Mart"
  bun run factory run -- --initiative add-refund-metrics --driver claude-cli --rung draft
  ```
- **Daily health & operations:**
  ```bash
  bun run factory inbox    # Morning triage across all products & initiatives
  bun run factory fuzz     # 8-probe adversarial invariant suite (REGRESSION vs PRE_EXISTING)
  bun run factory garden   # 0-100 structural health score (--emit-plan for draft cleanup tasks)
  bun run factory retro    # Failure layer attribution, token waste & schedule audit (--emit-constraints)
  ```

---

## 3. Tailoring SDD Forge to Your Client or Team

Almost every customization lives declaratively in `.sdd/config.yaml`, `.sdd/constitution.md`, and `.sdd/tools.yaml` — **no framework fork required**.

### 3.1 Restrict to Only the Client's Approved Stack

```bash
# Example: client only approves Claude Code + GitHub Spec Kit + pure SDD + local builtin graph
bun run stack -- \
  --runtimes claude-code \
  --spec-engines github-speckit \
  --factory none \
  --context-graph builtin
```

With `stack.prune_unselected: true`, `bun run compile` automatically removes unselected `.agents/`, `openspec/`, `.kiro/`, `.kestra/`, or `WORKFLOW.md` files so the repo stays clean.

### 3.2 Tune Governance Strictness & Gate Escalations

In `.sdd/config.yaml`:

```yaml
governance:
  profile: "balanced"   # strict (regulated/data) | balanced (standard SWE) | fast (prototypes)
  gates:
    gate_2_requirements: "human"  # Explicit per-gate override: human | auto | disabled
    gate_4_plan: "auto"
  token_budget:
    amendment_max: 10000
    partial_rerun_max: 40000
    full_rerun_max: 270000
```

Domain Pack escalations (e.g., `pii_candidates > 0` → force human Data Steward sign-off at Gate 2) automatically upgrade `auto` gates to `human` whenever risk conditions trigger.

### 3.3 Mix & Match Worker Drivers and Orchestrators

Run any combination of official CLI drivers (`claude-cli`, `codex-cli`, `antigravity-cli`, `openhands`, `mock`) via CLI flags or `.sdd/config.yaml`:

```yaml
factory:
  runner: "local"                # local (default) | kestra | symphony | all
  driver: "claude-cli"           # default authoring driver
  preset: "prod"                 # demo (fast/low effort) | prod (reasoning/high effort)
  review_every_phase: true
  qa_mode: "agent-then-human"
  role_drivers:
    stage_reviewer: "codex-cli"
    reviewer_standards: "codex-cli"
    reviewer_spec: "antigravity-cli"
    verifier: "codex-cli"
  vcs:
    provider: "github"           # local-git (default) | github | gitlab | disabled
    transport: "cli"             # cli | mcp
    base_branch: "main"
```

---

## 4. Connecting to Real Enterprise Tools (GitHub, GitLab, Jira, Linear, Warehouses & Slack)

Out of the box, SDD Forge runs 100% locally (`local-git`, local SQLite MCP, zero external accounts). When adopting on a real team, swap in your existing **Git host**, **issue tracker**, **data warehouse**, and **docs/chat** tools purely via `.sdd/config.yaml` and `.sdd/tools.yaml` — then run `bun run compile` so `.mcp.json` and agent instructions stay in sync.

### 4.1 GitHub & GitLab (Branches, PRs / MRs, Reviews & Merges)

SDD Forge creates a branch per initiative (`sdd/<initiative-id>`), posts review findings as PR/MR comments, records approvals, and merges on Gate 6 promotion. Choose either **CLI transport** (fastest) or **MCP transport**:

#### Option A — GitHub / GitLab via CLI (`gh` or `glab`)

```bash
# Authenticate once (supports GitHub.com, GitHub Enterprise via GH_HOST, and self-hosted GitLab via GITLAB_HOST)
gh auth login          # or: glab auth login
```

```yaml
# .sdd/config.yaml
factory:
  vcs:
    provider: "github"           # or "gitlab"
    transport: "cli"
    base_branch: "main"
    branch_prefix: "sdd/"
    merge_strategy: "squash"     # merge | squash | ff-only
```

Or override per run:

```bash
bun run factory run -- --driver claude-cli --vcs github --rung draft
bun run factory run -- --driver claude-cli --vcs gitlab --rung draft
```

#### Option B — GitHub / GitLab via MCP Server

If your enterprise routes Git actions through an MCP server (or you want agents in interactive Pure SDD mode to query PRs/issues via MCP), map your MCP server and tool names in `.sdd/config.yaml` and `.sdd/tools.yaml`:

```yaml
# .sdd/config.yaml
factory:
  vcs:
    provider: "github"           # or "gitlab"
    transport: "mcp"
    mcp_server: "github"
    mcp_command: ["npx", "-y", "@modelcontextprotocol/server-github"]
    mcp_tool_map:
      ensure_pr: "create_pull_request"
      post_comment: "add_issue_comment"
      merge_pr: "merge_pull_request"
```

> **Enterprise auth:** Export `GITHUB_PERSONAL_ACCESS_TOKEN` / `GITLAB_PERSONAL_ACCESS_TOKEN` (and `GITLAB_API_URL` for self-hosted GitLab) in your shell or CI secrets — **never** paste tokens into `.sdd/config.yaml` or `.sdd/tools.yaml`.

---

### 4.2 Issue Trackers (Jira, Linear, Azure DevOps, GitHub Issues)

Connect your issue tracker in `.sdd/tools.yaml` so:
- **`/sdd-interviewer`** pulls ticket descriptions, linked epics, and business context automatically.
- **`/sdd-planner`** links `T-01..T-N` slices back to ticket keys (e.g., `DATA-412`).
- **`/sdd-docs` / Factory** posts ADR links, PR URLs, and verification summaries back to the ticket.

```yaml
# .sdd/tools.yaml
version: "0.1.0"

capabilities:
  # Example 1: Jira + Confluence (reads JIRA_URL, JIRA_USERNAME, JIRA_API_TOKEN from env)
  jira_tracker:
    kind: "mcp"
    server_name: "atlassian"
    description: "Read Jira tickets, acceptance criteria, and Confluence ADRs; post delivery updates"
    stages: ["discovery", "requirements", "planning", "runtime_verify"]
    command: "uvx"
    args: ["mcp-atlassian"]
    read_only: false
    required: false

  # Example 2: Linear (reads LINEAR_API_KEY from env)
  linear_tracker:
    kind: "mcp"
    server_name: "linear"
    description: "Fetch Linear issues/cycles and update status on Gate 6 promotion"
    stages: ["discovery", "requirements", "planning", "runtime_verify"]
    command: "npx"
    args: ["-y", "mcp-remote", "https://mcp.linear.app/sse"]
    read_only: false
    required: false

  # Example 3: Azure DevOps Boards & Repos (reads AZURE_DEVOPS_PAT from env)
  ado_tracker:
    kind: "mcp"
    server_name: "azure_devops"
    description: "Read Azure Boards work items and link PRs"
    stages: ["discovery", "requirements", "planning"]
    command: "npx"
    args: ["-y", "@azure-devops/mcp", "my-org"]
    read_only: false
    required: false
```

Run `bun run compile` — SDD Forge automatically writes the `mcpServers` entries into `.mcp.json` (and registers read-only servers for read-only reviewers).

#### Ticket-Driven Autonomous Runs (Jira / Linear → Factory)

To trigger SDD Forge automatically whenever a ticket moves to **"Ready for Dev"**:
- **OpenAI Symphony (`WORKFLOW.md`)**: Enable `bun run stack -- --factory headless --factory-runner symphony` and point Symphony's tracker config at Linear/Jira — each ticket automatically spawns an isolated initiative (`--initiative <TICKET-KEY>`).
- **Kestra (`.kestra/sdd-factory.yaml`)**: Enable `bun run stack -- --factory headless --factory-runner kestra` and attach a Jira/GitHub/GitLab webhook trigger to the generated Kestra flow.

---

### 4.3 Data Warehouses, Lakehouses & Catalogs (Snowflake, BigQuery, Databricks, Postgres)

Replace the demo's local `sqlite_readonly_mcp` with your real warehouse's read-only MCP server in `.sdd/tools.yaml`. Keep `read_only: true` and use a **read-only warehouse role** so Discovery and Stage 6 Reconciliation can never mutate production tables:

```yaml
# .sdd/tools.yaml (add under capabilities:)
  snowflake_readonly:
    kind: "mcp"
    server_name: "snowflake_readonly"
    description: "Read-only Snowflake schema/metadata inspection and aggregate reconciliation checks"
    stages: ["prep", "discovery", "validation", "runtime_verify"]
    command: "uvx"
    args: ["mcp-snowflake-server", "--readonly"]
    read_only: true
    required: false

  bigquery_readonly:
    kind: "mcp"
    server_name: "bigquery_readonly"
    description: "Read-only BigQuery INFORMATION_SCHEMA and aggregate count verification"
    stages: ["prep", "discovery", "validation", "runtime_verify"]
    command: "npx"
    args: ["-y", "@toolbox-sdk/bigquery-mcp", "--readonly"]
    read_only: true
    required: false

  postgres_readonly:
    kind: "mcp"
    server_name: "postgres_readonly"
    description: "Read-only Postgres catalog and row-count reconciliation"
    stages: ["prep", "discovery", "validation", "runtime_verify"]
    command: "npx"
    args: ["-y", "@modelcontextprotocol/server-postgres"]
    read_only: true
    required: false
```

> **Zero-PII rule stays enforced:** Name read-only catalog/warehouse MCP servers with `readonly` / `read_only` / `catalog` / `metadata` so `ClaudeCliDriver` automatically grants them to read-only reviewers (`stage_reviewer`, `reviewer_standards`, `reviewer_spec`) while withholding write-capable MCP servers.

---

### 4.4 Documentation & Team Notifications (Confluence, Notion, Slack / Teams)

- **Confluence / Notion:** Wire an MCP server (e.g., `mcp-atlassian` or `@notionhq/notion-mcp-server`) in `.sdd/tools.yaml` scoped to `stages: ["runtime_verify"]` so `/sdd-docs` can publish synced ADRs (`.sdd/adr/ADR-*.md`) and `docs/SOLUTION-ARCHITECTURE.md` to your team wiki.
- **Slack / Microsoft Teams:** Pipe `bun run factory inbox` (morning approval & blocker digest) or Kestra `Pause` gate alerts to a Slack/Teams incoming webhook in CI or your Kestra flow so Data Stewards and Tech Leads get notified the moment a 4-box **Human Approval Evidence Package** is ready for sign-off.

### 4.5 Data Governance Catalogs, ETL/ELT Tools & BI / Semantic Layers (Power BI, Looker)

Connecting SDD Forge to governance catalogs, ETL orchestrators, and BI semantic layers requires **zero changes to core code** — everything plugs into `.sdd/tools.yaml` + a Domain Pack (`skills/packs/<id>/pack.yaml`):

| Tool Category | Integration Effort | Recommended Pattern | Practical Watch-Outs |
|---|---|---|---|
| **Governance Catalogs**<br>*(Unity Catalog, OpenMetadata, DataHub, Purview, Collibra)* | **Low–Medium** | Pull schemas, PII tags, owners & lineage via read-only catalog MCP/API during `/sdd-scan`; publish verified **ODPS 4.0 / ODCS v3.1** contracts & descriptions back at Gate 6 promotion. | Collibra and Purview often use **client-specific metamodels/taxonomies** — keep a thin `ODCS → catalog` mapping script per client. |
| **Code-First ETL / ELT**<br>*(dbt, SQLMesh, Spark/Databricks, Airflow, Dagster)* | **Low** | Author a Domain Pack (see Section 7) + bind `dbt parse/test`, `databricks bundle validate`, or Airflow DAG lint in `.sdd/tools.yaml`. Worktrees, seam TDD, and PRs work natively. | Scope Stage 6 verification credentials to dev/sandbox warehouses only. |
| **GUI / Low-Code ETL**<br>*(Informatica IICS, Azure Data Factory, SSIS, Talend)* | **Medium** | Operate on Git-exported JSON/ARM templates (e.g., ADF Git mode) or REST APIs for `/sdd-scan`, mapping specs, and Stage 6 reconciliation checks. | Best used for **specs, governance gates, static JSON/XML rule checks, and reconciliation** rather than generating complex visual UI XML from scratch. |
| **BI & Semantic Layers**<br>*(Power BI `.pbip`/TMDL, Looker LookML, MetricFlow)* | **Low (text) / Medium (binary)** | **Power BI `.pbip` + TMDL / PBIR** and **LookML** are Git-native text files: spec KPIs in `spec.md`, slice DAX/model tasks (`T-01..T-N`), run Tabular Editor **Best Practice Analyzer (BPA)** in Stage 5, and reconcile measure totals against upstream marts in Stage 6. | **Legacy binary `.pbix` / `.twbx`** cannot be cleanly diffed in Git worktrees — migrate to `.pbip`/TMDL first, or scope SDD Forge to upstream mart + semantic contracts. |

Example `.sdd/tools.yaml` capabilities for **OpenMetadata**, **dbt**, and **Power BI (`.pbip`/TMDL + BPA)**:

```yaml
# .sdd/tools.yaml (add under capabilities:)
  governance_catalog_metadata:
    kind: "mcp"
    server_name: "openmetadata_catalog"
    description: "Read-only catalog lookup for table schemas, PII tags, owners, and lineage (syncs ODCS at Gate 6)"
    stages: ["prep", "discovery", "validation", "runtime_verify"]
    command: "uvx"
    args: ["mcp-openmetadata", "--readonly"]
    read_only: true
    required: false

  dbt_runner:
    kind: "cli"
    description: "Compile and test dbt models and source freshness against dev target"
    stages: ["implementation", "validation", "runtime_verify"]
    command: "dbt build --target dev"
    read_only: false
    required: false

  powerbi_tmdl_bpa:
    kind: "cli"
    description: "Run Tabular Editor Best Practice Analyzer (BPA) static checks on Power BI .pbip/TMDL semantic model"
    stages: ["validation"]
    command: "TabularEditor semantic-model/definition -A bpa-rules.json -V"
    read_only: true
    required: false

  powerbi_modeling_mcp:
    kind: "mcp"
    server_name: "powerbi_readonly_mcp"
    description: "Query Power BI / Fabric semantic model measures via XMLA to reconcile KPI totals against mart"
    stages: ["discovery", "runtime_verify"]
    command: "npx"
    args: ["-y", "@microsoft/powerbi-modeling-mcp", "--readonly"]
    read_only: true
    required: false
```

### 4.6 Credential Hygiene Checklist (Required for All Integrations)

- **Never commit tokens or connection strings** into `.sdd/tools.yaml`, `.sdd/config.yaml`, or `.mcp.json` — pass them via environment variables (e.g. `GITHUB_TOKEN`, `GITLAB_TOKEN`, `JIRA_API_TOKEN`, `SNOWFLAKE_PASSWORD`) or a gitignored local `.env`.
- Install the secret-scanning pre-commit hook once per clone:
  ```bash
  bun src/cli.ts secrets --install-hook
  ```
- Verify before pushing with `bun run secrets:check` (uses `gitleaks` when installed + bundled zero-dependency fallback).

---

## 5. Configuring Automated Runs & Day-2 Operations (`inbox`, `fuzz`, `garden`, `retro`)

When you move from interactive Pure SDD (`stack.factory: none`) to running automated agents across one or many Data Products, SDD Forge gives you **progressive autonomy rungs**, **zero-spend scheduled polling**, and **four dedicated operations commands** so humans manage exceptions instead of babysitting agent transcripts.

### 5.1 Choose Your Autonomy Rung (`--rung`)

Rather than all-or-nothing automation, climb the ladder rung by rung based on the **cost of undo**:

| Rung | Flag / Config | What Agents Do Automatically | Where It Stops for a Human |
|---|---|---|---|
| **Rung 1: Investigate** | `--rung investigate` | Runs read-only Discovery (`explainer`), Requirements Q&A, Spec & Plan | Stops before writing production code (`gate_4_plan`) |
| **Rung 2: Draft *(Recommended)*** | `--rung draft` | Completes **all reversible work** on a branch (discovery → spec → plan → worktree TDD → 2-axis review → Stage 6 verify → ADRs/docs) and generates a **4-box Human Approval Evidence Package** | Parks **once** at `gate_6_promote` before merging the PR |
| **Rung 3: Autopilot** | `--rung autopilot` | Everything in `draft` + auto-merges **low-risk (`ONE_CLICK_UNDO`)** changes | Still pauses for human sign-off on `CLEANUP_UNDO` / `NO_UNDO` diffs (schema/DDL/PII/auth/contract changes) |
| **Rung 4: Full Autopilot** | `--rung full-autopilot` *(or `--autonomous`)* | End-to-end autonomous delivery including PR merge **only after** all mechanical checks, cross-driver reviews, and Stage 6 verification pass | Stops only on `BLOCKED`, `STALLED`, `BUDGET_EXCEEDED`, or `ENVIRONMENT_FAILURE` |

### 5.2 Configure Persistent Automated Runs (`.sdd/config.yaml`)

Lock your team's automation defaults and safety budgets into `.sdd/config.yaml`:

```yaml
stack:
  factory: "headless"            # Enable headless CLI Factory
  factory_runner: "local"        # local (default) | kestra | symphony | all

factory:
  driver: "claude-cli"           # Default authoring driver (claude-cli | codex-cli | antigravity-cli | openhands)
  preset: "prod"                 # prod (Opus/high effort, 15m timeout) | demo (Sonnet/low effort, 10m)
  autonomy_rung: "draft"         # investigate | draft | autopilot | full-autopilot
  review_every_phase: true       # Independent read-only audit after discovery, requirements, spec & planning
  qa_mode: "agent-then-human"    # human | agent-then-human | direct
  max_parallel_workers: 3
  worktree_isolation: true
  enforce_diff_scope: true       # Mechanical pre-merge output_paths & readonly/verify guard across all drivers
  max_fix_cycles: 3              # Hard circuit breaker preventing infinite review/fix loops
  budgets:
    max_wall_minutes: 45
    per_worker_timeout_ms: 900000
    max_cost_usd: 15.0           # Optional USD cap (overridable via --max-cost <usd>)
    max_tokens: 500000           # Optional token cap (overridable via --max-tokens <n>)
    warn_at_pct: 80              # Soft [BUDGET-WARN] wrap-up signal injected into worker briefs
  role_drivers:                  # Cross-vendor separation of powers
    answerer: "codex-cli"
    stage_reviewer: "codex-cli"
    reviewer_standards: "codex-cli"
    reviewer_spec: "antigravity-cli"
    verifier: "codex-cli"
  verifier_fallback_driver: "claude-cli" # Optional auto-fallback if Stage 6 verifier hits sandbox network/socket restrictions
```

### 5.3 Scheduled & Event-Driven Automation (Avoid Wasted Token Spend!)

> **Critical rule for scheduled runs:** Always pass **`--if-changed`** on cron/scheduled jobs. Before invoking any LLM (or printing a paid estimate), SDD Forge hashes the workspace & pending state and exits immediately with `NO_CHANGE` (`$0.00`) when nothing new requires work — preventing idle 5-minute crons from burning 12x your budget.

```bash
# 1. Local cron / CI scheduled run (zero-spend when idle; parks at Gate 6 with Evidence Package when work is done)
bun run factory run -- --driver claude-cli --rung draft --if-changed --yes

# 2. Scheduled via GitHub Actions (nightly or hourly)
#    Runs `bun run factory run -- --driver claude-cli --vcs github --rung draft --if-changed --yes`
#    and posts the generated 4-box Approval Evidence Package to the PR.

# 3. Scheduled or Webhook-Driven via Kestra (visual Pause forms for Gate 2..6 approvals)
bun run stack -- --factory headless --factory-runner kestra
# Import `.kestra/sdd-factory.yaml` into Kestra (or run `docker compose -f infra/kestra-openhands/docker-compose.yml up -d`)

# 4. Ticket-Driven via OpenAI Symphony (auto-runs when a Linear/Jira ticket moves to Ready)
bun run stack -- --factory headless --factory-runner symphony
```

### 5.4 Daily Morning Triage with `factory inbox`

When multiple Data Products or parallel sharded initiatives run overnight, tech leads and Data Stewards should **never** hunt through logs or check ten branches. Run one command:

```bash
bun run factory inbox
```

`factory inbox` scans every product under `data-products/**` (plus every sharded initiative under `.sdd/initiatives/*`) and prints a single actionable digest grouped into three buckets:

1. **Needs Your Approval (`PAUSED_FOR_GATE` / `PAUSED_FOR_ANSWERS`)** — shows the exact gate, undo-cost tier (`ONE_CLICK_UNDO` / `CLEANUP_UNDO` / `NO_UNDO`), the path to the **4-box Human Approval Evidence Package** (`.sdd/audit/approval-package-<gate>.md`), and the ready-to-paste resume command:
   ```bash
   # Inspect the 4-box Evidence Package (What Changed | Verification Proof | Risks & Undo Cost | Exact Approve Command)
   cat data-products/commerce/customer-orders/.sdd/audit/approval-package-gate_6_promote.md

   # Approve and resume (merges PR & records audit trail)
   bun run factory resume -- --approve gate_6_promote --actor "tech_lead" --yes
   ```
2. **Blocked / Stalled / Environment Failures** — surfaces stuck runs, exhausted fix cycles, or CLI quota/auth failures with the exact blocker reason.
3. **Healthy / Completed** — confirms green products without noise.

> **Tip:** Schedule `bun run factory inbox` in a morning CI job or Kestra flow and post the output to your team's Slack/Teams channel so reviewers only open PRs that actually need human judgment.

### 5.5 Continuous Health, Fuzzing & Self-Improvement (`fuzz`, `garden`, `retro`)

Run these three commands regularly (locally or in CI — all run at **`$0.00`** offline):

| Command | When to Run | What It Does |
|---|---|---|
| **`bun run factory fuzz`** | Every PR / nightly CI | Runs the 8-probe adversarial fuzz suite + live read-only SQLite mart invariants (duplicate keys, NULL/negative amounts, orphan customers, PII leaks, idempotent double-runs). Triages failures into **`REGRESSION`** (blocks CI) vs **`PRE_EXISTING`** against `.sdd/audit/fuzz-baseline.json`. Pass `-- --update-baseline` after intentional baseline updates, or `-- --strict` to fail on any finding. |
| **`bun run factory garden`** | Weekly / before release | Audits structural repo health (`0–100` score): oversized files, leftover `TODO`/`FIXME`, `: any` casts, missing `adr_ref` links, and stale compiled artifacts. Pass **`-- --emit-plan`** to turn findings into reviewable draft cleanup tasks. |
| **`bun run factory retro`** | After live Factory runs / sprint retro | Analyzes `.sdd/audit/factory-runs.tsv` and timelines: attributes failures to **Harness vs. Loop vs. Graph**, flags re-read/cache token waste, audits schedule no-op efficiency, and computes cost per accepted artifact. Pass **`-- --emit-constraints`** (Stage 7) to emit reviewable YAML constraint proposals so recurring defects become permanent `$0.00` checks. |

---

## 6. Data Product Directory Anatomy, Logs & Troubleshooting Playbook

Every Data Product under `data-products/<domain>/<product>/` follows a predictable layout that separates **canonical human/agent state**, **audit & debugging logs**, **living documentation**, and **generated projections**.

### 6.1 Directory & File Map (What Lives Where)

```text
data-products/<domain>/<product>/
├── .sdd/                                       # Canonical SDD State, Specs, Logs & Governance (Source of Truth)
│   ├── config.yaml                             # Stack, governance profile, packs, factory preset/rung/drivers, VCS
│   ├── context.yaml                            # Live state machine: current stage, gates, tasks, open issues, rejected_approaches
│   ├── constitution.md                         # Immutable safety, PII, idempotency & runtime rules
│   ├── glossary.md                             # Canonical domain terms & formulas
│   ├── tools.yaml                              # Logical capabilities -> CLI scripts & MCP servers
│   ├── tickets/                                # Product briefs & local tickets (auto-injected into Discovery/Requirements/Spec/Plan/Review pointers)
│   ├── skills/                                 # Product-scoped skills (manual drop-in or Skill Scout) — compiled ONLY into this product
│   ├── skills-lock.json                        # SHA-256 lockfile for pinned product-scoped skills (`bun run skills check`)
│   ├── specs/<initiative>/                     # Canonical spec.md, design.md, tasks.md, current-state.md
│   ├── initiatives/<other-id>/                 # Isolated state & artifacts for parallel sharded initiatives
│   ├── adr/                                    # Auto-synced Architecture Decision Records (0001-*.md + README.md)
│   ├── prs/                                    # Local Git PR ledger (PR-1.md + PR-1.yaml: diffs, Codex findings, approvals, merge SHA)
│   ├── graph/                                  # Auto-refreshed Data Product Context Graph (context-graph.json, summary.md) [gitignored]
│   └── audit/                                  # PRIMARY DEBUGGING, TELEMETRY & EVIDENCE HUB
│       ├── <initiative>.tsv                    # Append-only chronological audit trail (every scan, worker, review, gate, reconcile, VCS op)
│       ├── factory-timeline.json               # Detailed JSON trace of the latest run (steps, models, durations, tokens, USD, issues)
│       ├── factory-runs.tsv                    # Cross-run ledger (status, rung, fix cycles, tokens, USD) — powers `factory retro`
│       ├── resolved-issues.jsonl               # Auto-archived `status: fixed` findings pruned from `.sdd/context.yaml#issues` on clean pass
│       ├── approval-package-<gate>.md          # 4-box Human Approval Evidence Package (artifacts, ADRs, checks, undo tier, approve cmd)
│       ├── slices/<runId>-T-XX.md              # Exact task-scoped REQ-* spec slice handed to each Stage 4 worker
│       ├── execution-dag.{md,html}             # Visual Execution DAG (`bun run report -- --dag`): agents, waves, skills, edges
│       ├── fuzz-baseline.json                  # Baseline of known fuzz probes for REGRESSION vs PRE_EXISTING triage
│       ├── fuzz-backlog.md                     # Pre-existing fuzz findings tracked separately from release-blocking regressions
│       ├── garden-tasks.yaml                   # Reviewable tech-debt micro-tasks emitted by `factory garden --emit-plan`
│       ├── postmortem-constraints.yaml         # Stage 7 guardrail proposals emitted by `factory retro --emit-constraints`
│       └── last-run-fingerprint.txt            # Workspace hash powering `$0.00` `--if-changed` no-op detection
├── odps.yaml                                   # Open Data Product Specification (ODPS 4.0)
├── contracts/odcs/<product>.odcs.yaml          # Open Data Contract Standard (ODCS v3.1) linked to live tables
├── docs/SOLUTION-ARCHITECTURE.md               # Auto-generated As-Designed / As-Built architecture doc with Mermaid diagrams
├── src/ · scripts/ · tests/ · app/             # Implementation, reconciliation scripts, tests & serving app
├── data/                                       # Local warehouses / Iceberg / SQLite databases [gitignored]
└── .claude/ · .agents/ · .agent/ · openspec/ · CLAUDE.md · AGENTS.md · GEMINI.md · .mcp.json   # GENERATED PROJECTIONS — never hand-edit!
```

### 6.2 Where to Look First When Troubleshooting

| Symptom / Question | Exact File or Command to Inspect | How to Fix / Recover |
|---|---|---|
| **Factory stopped with `BLOCKED` or exhausted `max_fix_cycles`** | 1. `bun run factory inbox`<br>2. `tail -n 40 .sdd/prs/PR-1.md` *(full Codex blocking findings with file:line evidence)*<br>3. `.sdd/context.yaml` (`issues:` & `rejected_approaches:`) | Fix the root cause (or update a cross-task shared file if a single task hit an `output_paths` boundary), run your tests, and resume `bun run factory run` — completed stages and tasks are preserved automatically. |
| **Need chronological proof of what ran and when** | `tail -n 30 .sdd/audit/<initiative>.tsv` and `.sdd/audit/factory-timeline.json` | Every worker dispatch, phase review, fix cycle, gate approval, reconciliation checksum, and PR merge is logged with timestamps, actors, verdicts, and redacted details. |
| **An implementer missed a requirement or built the wrong thing** | Inspect `.sdd/audit/slices/<runId>-T-XX.md` and the task's `spec_refs` / `output_paths` in `.sdd/context.yaml` | Confirm the task maps all required `REQ-*` IDs in `spec_refs` and declares every file it needs in `output_paths`; re-run `bun run compile` before resuming. |
| **A previously approved gate or review suddenly went `STALE` / re-prompted** | Check `invalidated_reason` under `.sdd/context.yaml#gates` or `#phase_reviews` | Expected safety behavior: an upstream artifact changed its `artifact_sha` after approval. Review the updated artifact and re-approve or let `--rung draft` re-verify. |
| **Stage 6 live verifier failed on outbound HTTP or `localhost` socket inside Codex** | Inspect `factory-timeline.json` (`failureKind` / `summary` or `runtime_verify:sandbox_fallback`) | SDD Forge automatically detects Seatbelt/sandbox network & socket errors and retries once with `factory.verifier_fallback_driver` (or your primary `--driver` when different from the verifier). You can also pin `factory.verifier_fallback_driver: "claude-cli"` in `.sdd/config.yaml` or pass `--verifier-driver claude-cli`. |
| **Token spend looks high or scheduled runs keep failing** | `bun run factory retro` + `.sdd/audit/factory-runs.tsv` | Inspect `re-read/cache share %`, top expensive steps (`[SLICE]` / `[SCRIPT]` tags), Harness vs. Graph failure attribution, and ensure scheduled jobs pass `--if-changed`. |
| **`compile:check` failed in CI** | `bun run compile -- --check` | Someone hand-edited a generated projection (`.claude/`, `.agents/`, `openspec/`, etc.) or forgot to recompile after editing `.sdd/`. Run `bun run compile` and commit the synced output. |
| **`factory fuzz` or `factory garden` flagged an issue** | `bun run factory fuzz` and `bun run factory garden` | For fuzz regressions, fix the violated invariant (`REGRESSION` blocks release; use `--update-baseline` only for intentional baseline updates). For garden debt, run `bun run factory garden -- --emit-plan` to inspect `.sdd/audit/garden-tasks.yaml`. |
| **Orphaned git worktrees or leftover branches after `Ctrl+C` / crash** | `git worktree list` and `git branch` | Simply re-run `bun run factory run` — startup recovery-as-reconciliation automatically cleans orphaned `sdd-factory/*` worktrees before dispatching any worker. |

### 6.3 Quick Debugging Command Cheat Sheet

```bash
# 1. Cross-product status & pending human approvals (start here every morning)
bun run factory inbox

# 2. Detailed state machine & next deterministic action for the active product
bun run factory status
bun run status -- --dag

# 3. Inspect full PR diff summary, Codex review findings, and approvals
bun run pr list
bun run pr view PR-1

# 4. Read the chronological audit log & cross-run cost/status ledger
tail -n 30 data-products/<domain>/<product>/.sdd/audit/<product>.tsv
cat data-products/<domain>/<product>/.sdd/audit/factory-runs.tsv

# 5. Deep operational retrospective (failure layers, token waste, schedule health)
bun run factory retro
```

---

## 7. How to Create & Plug In a New Domain Skill Pack

A **Domain Pack** injects domain-specific prep scans, discovery extractors, mandatory requirement topics, spec sections, code safety rules, review checklists, verification skills, and risk-based gate escalations into every compiled runtime automatically.

### Step 1: Create the Pack Directory Structure

Example: creating a **`dbt-snowflake`** Domain Pack under `skills/packs/dbt-snowflake/`:

```text
skills/packs/dbt-snowflake/
├── pack.yaml                          # Pack manifest (hooks, rules, escalations, markers)
├── checklists/
│   └── dbt-snowflake-gates.md         # Stage 5 review checklist referenced by pack.yaml
└── skills/
    ├── sdd-dbt-scan/
    │   └── SKILL.md                   # Optional Prep scan skill (catalogs sources, models, tests)
    └── sdd-dbt-verify/
        └── SKILL.md                   # Stage 6 runtime verification skill (dbt build + freshness)
```

### Step 2: Author `pack.yaml`

Follow `schemas/domain-pack.schema.json` (validated automatically by `bun run validate`):

```yaml
id: "dbt-snowflake"
name: "dbt + Snowflake Analytics Pack"
version: "0.1.0"
description: "Domain Pack for dbt Core/Cloud models on Snowflake adding manifest/lineage scan, incremental MERGE safety rules, warehouse cost guards, and dbt build verification."

applies_to:
  project_types: ["data-product", "analytics-engineering"]
  file_markers:
    - "dbt_project.yml"
    - "profiles.yml"
    - "models/"

required_capabilities:
  - "test_runner"
  - "secret_scanner"

stage_hooks:
  prep:
    skill: "sdd-dbt-scan"
    optional: true
    outputs: ".sdd/scan-results/*.yaml"

  discovery:
    extract:
      - "dbt_sources_and_freshness_slas"
      - "model_materializations_and_grain"
      - "pii_policy_tags_and_masking"
      - "downstream_exposures"

  requirements:
    mandatory_topics:
      - "model_grain_and_primary_key_tests"
      - "incremental_strategy_and_backfill_window"
      - "pii_masking_and_row_access_policies"
      - "snowflake_warehouse_size_and_credit_budget"

  specification:
    required_sections:
      - "Model Lineage & Grain"
      - "Incremental Strategy & Idempotency"
      - "Snowflake Governance & Masking Policies"
      - "Data Quality Tests & Freshness SLAs"

  implementation:
    safety_rules:
      - "Every mart model MUST define unique + not_null schema tests on its declared grain key"
      - "Incremental models MUST declare unique_key + incremental_strategy: merge (never blind append)"
      - "Never hardcode Snowflake database/warehouse names; use source()/ref() and target-aware macros"
      - "Never select raw PII columns into marts without a Snowflake masking policy or salted hash"

  validation:
    checklists:
      - "skills/packs/dbt-snowflake/checklists/dbt-snowflake-gates.md"

  runtime_verify:
    skill: "sdd-dbt-verify"
    checks:
      - "dbt_compile_clean"
      - "dbt_test_zero_failures"
      - "dbt_source_freshness_pass"
      - "idempotent_double_run_equal_counts"

gate_escalations:
  - condition: "pii_candidates > 0"
    gate: "gate_2_requirements"
    force_mode: "human"
    add_approvers:
      - role: "data_steward"
        scope: "Approve Snowflake masking policies and PII exclusions"
  - condition: "breaking_contract_change == true"
    gate: "gate_3_spec"
    force_mode: "human"
    add_approvers:
      - role: "analytics_owner"
        scope: "Approve breaking mart schema or contract changes"
```

### Step 3: Write Pack Skills (`SKILL.md` Contract)

Every skill in `skills/packs/<pack-id>/skills/<skill-name>/SKILL.md` MUST obey the framework's `SKILL.md` contract (enforced by `bun run validate` and Tier 2/4 evals):
- Valid YAML frontmatter with `name` (kebab-case, matching directory name) and concise `description`.
- Keep concise (**`<= 80` lines** recommended; move verbose reference tables to `references/`).
- Include **`## Process`**, **`## Common Rationalizations`** (anti-rationalization table), and **`## Exit Criteria`** (verifiable checklist).

```markdown
---
name: sdd-dbt-scan
description: Optional Prep stage for dbt-snowflake pack. Parses dbt_project.yml, sources, and model lineage into .sdd/scan-results/dbt-surface.yaml without querying raw PII.
disable-model-invocation: true
---

# SDD dbt Scan (Prep)

## Process
1. Run `dbt parse` (or read `manifest.json` + `models/**/*.yml`) to catalog sources, models, materializations, tests, and tags.
2. Flag any column tagged `pii` or matching email/phone/ssn patterns without querying raw cell values.
3. Write `.sdd/scan-results/dbt-surface.yaml` and register it in `.sdd/context.yaml#artifacts.scan_results`.

## Common Rationalizations
| Rationalization | Rebuttal |
|---|---|
| "I'll just inspect the SQL files manually." | Manual reads miss YAML schema tests, exposures, and masking tags in `manifest.json`. |

## Exit Criteria
- [ ] `.sdd/scan-results/dbt-surface.yaml` written with `raw_pii_values_captured: false`.
- [ ] Path recorded under `.sdd/context.yaml#artifacts.scan_results`.
```

### Step 4: Enable, Compile & Verify Your Pack

1. Register it in your project's `.sdd/config.yaml`:
   ```yaml
   domain_packs:
     - id: "dbt-snowflake"
       path: "skills/packs/dbt-snowflake/pack.yaml"
       enabled: true
   ```
2. Compile and validate:
   ```bash
   bun run compile
   bun run validate
   ```
   The compiler automatically projects your pack's skills into `.claude/skills/`, `.claude/commands/`, `.agents/skills/`, `CLAUDE.md`, and `AGENTS.md`, and appends your `safety_rules` and `checklists` to Stage 4/5 instructions.
3. Add a pack-detection eval case in [evals/cases/pack-detection.yaml](../evals/cases/pack-detection.yaml) and run `bun run evals` to guarantee deterministic pack routing.

---

## 8. How to Plug In External / Community Skill Repositories

Instead of copy-pasting skills from GitHub (which silently drift), pin external skill repos declaratively in [`.sdd/upstream.yaml`](../.sdd/upstream.yaml):

```yaml
sources:
  - id: "dbt-labs"
    repo: "https://github.com/dbt-labs/dbt-agent-skills.git"
    commit: "<pinned-40-char-commit-sha>"
    license: "Apache-2.0"
    sync_mode: "curated"        # "curated" (recommended) or "all"
    skill_dirs:
      - "skills"
    exclude: []
    skills:
      - source_path: "skills/dbt-model-design"
        name: "dbt-model-design"
        stage_binding: "implementation"   # discovery | requirements | specification | planning | implementation | validation | factory
```

Then run the upstream lifecycle commands:

```bash
bun run upstream:discover -- --source dbt-labs   # Preview available skills in the remote repo
bun run upstream:sync                            # Sync pinned files into skills/upstream/dbt-labs/ + update .upstream-lock.json
bun run upstream:check                           # Offline SHA-256 verification (blocks hand-edits in CI)
bun run compile                                  # Recompile skills into all active runtimes
```

> **Deduplication best practice:** Keep `sync_mode: "curated"` so only one authoritative skill owns each concern (e.g., `tdd` for red-green testing, `deslop` for cleanup, `interrogate` for review verification). Duplicate skills compete in agent context and degrade routing accuracy.

### 8.1 Product-Scoped Skills & Opt-In Skill Scout (`bun run skills`)

Need a niche stack skill (e.g., `pyiceberg-partitioning`, `dbt-snowflake-incremental`, or `powerbi-tmdl-modeling`) for **one Data Product** without polluting every other product in the monorepo? You have two complementary paths—both compile automatically into `.claude/skills/`, `.agents/skills/`, and every configured runtime for that product only:

1. **Manual Drop-In or CLI Install:**
   - Drop any `<skill-name>/SKILL.md` (or a multi-skill pack folder) into `data-products/<domain>/<product>/.sdd/skills/` and run `bun run compile`, **or** install with safety scanning + SHA-256 pinning via CLI:
     ```bash
     bun run skills list                                  # Inspect active core, pack, upstream, and product skills
     bun run skills add ./path/to/my-skill-or-pack        # Safety-scan, SHA-pin in .sdd/skills-lock.json, and compile
     bun run skills add anthropics/skills/skills/pdf      # Install directly from an allowlisted GitHub repo
     bun run skills check                                 # Verify SHA-256 lockfile integrity of product skills
     bun run skills promote pyiceberg-partitioning --pack data-engineering  # Promote a proven skill to the shared framework
     ```

2. **Opt-In Automated Skill Scout (off by default):**
   - Enable in `<product>/.sdd/config.yaml` (or pass `--scout-skills` to `factory run`):
     ```yaml
     factory:
       skill_scout:
         enabled: true                        # Opt-in (default: false)
         hook_stage: "post_requirements"      # post_discovery | post_requirements (default) | pre_implementation
         max_skills: 3                        # Hard cap preventing context bloat
         allowlist:                           # Trusted public + internal org repos/paths
           - "anthropics/skills"
           - "obra/superpowers"
           - "vercel-labs/agent-skills"
           - "skills.sh"
         require_approval_for_unknown: true   # Auto-pin allowlisted; propose .sdd/audit/skill-scout-proposal.md for unknown sources
     ```
   - Or run on demand anytime:
     ```bash
     bun run skills scout                     # Dry-run: inspect detected tech signals, matches, overlaps, and safety scan
     bun run skills scout --apply             # Install allowlisted matches, SHA-pin, and compile projections
     ```
   - **Built-in guardrails:** Every candidate goes through a `$0.00` static safety scanner (blocks prompt-injection overrides, gate bypasses, `curl | sh`, and secret exfiltration) and an overlap deduplicator (skips skills already covered by core/pack/upstream skills). Candidates from non-allowlisted sources are **never** auto-installed; Skill Scout writes `.sdd/audit/skill-scout-proposal.md` for explicit human review.

---

## 9. Extending Core Framework Plugins (Code-Level Extension Points)

When config and Domain Packs aren't enough, SDD Forge exposes clean, zero-dependency TypeScript extension seams:

| What You Want to Add | Where to Add It | Contract / Pattern |
|---|---|---|
| **New Agent Runtime** (e.g. Cursor, Gemini CLI, Windsurf) | 1. Add `adapters/runtimes/<id>.yaml` (copy `codex.yaml`)<br>2. Add runtime-specific emitters in [src/adapters/runtimes.ts](../src/adapters/runtimes.ts)<br>3. Add `<id>` to `RuntimeId` in [src/types.ts](../src/types.ts) | Must emit instruction file, skills directory, and `GENERATED BY sdd-framework` header so `compile --check` enforces drift-free builds. |
| **New Spec Engine** | 1. Add `adapters/spec-engines/<id>.yaml`<br>2. Implement emitter + checkbox parser in [src/adapters/spec-engines.ts](../src/adapters/spec-engines.ts) | Canonical `.sdd/` remains primary; checkbox sync updates `.sdd/context.yaml#tasks`. |
| **New Factory Worker Driver** | 1. Add `<id>` to `FactoryDriverId` in [src/types.ts](../src/types.ts)<br>2. Implement `WorkerDriver` (`dispatch(brief)`) in [src/factory/drivers/index.ts](../src/factory/drivers/index.ts)<br>3. Add pricing/model mapping in [src/cost-tracker.ts](../src/cost-tracker.ts) & [src/factory/orchestrator.ts](../src/factory/orchestrator.ts) | Always invoke the official, unmodified CLI/SDK, honor `accessMode` (`readonly` / `verify` / `edit`), parse structured JSON verdicts, and classify infra errors via `classifyWorkerFailure()`. |
| **New Orchestrator Runner** (e.g. Airflow, Temporal, GitHub Actions) | Add generator in [src/adapters/factory-runners.ts](../src/adapters/factory-runners.ts) | Emit thin workflow YAML that shells out to atomic `bun src/cli.ts` commands so zero governance logic is duplicated in the runner. |
| **New VCS / PR Adapter** | Extend [src/factory/vcs/index.ts](../src/factory/vcs/index.ts) or point `factory.vcs.mcp_command` at your external MCP server | Support idempotent `actionId`s (`ensurePr`, `commitStage`, `postComment`, `recordApproval`, `mergePr`). |

See **[docs/03-pluggability-and-adapters.md](03-pluggability-and-adapters.md)** for the full formal interface schemas.

---

## 10. Adding Custom Mechanical Checks, Fuzz Probes & Evals

SDD Forge follows **"Mechanical Guardrails Before LLM Judgment"**: any recurring defect caught in review or `bun run factory retro` should be codified into a `$0.00` deterministic check so it can never recur.

1. **Stage Gatekeeper & Configurable ETL / AI Static Rules:**
   - [src/gatekeeper.ts](../src/gatekeeper.ts) runs [src/sql-check.ts](../src/sql-check.ts), [src/etl-check.ts](../src/etl-check.ts) (OSS tool-first: `ruff`, `sqlfluff`, `semgrep` + configurable zero-dep fallback), and [src/ai-check.ts](../src/ai-check.ts) (PII-to-LLM, unsafe `eval`/SQL on LLM outputs, unbounded LLM loops, floating models, embedding dims + OSS AI tool detection).
   - ETL checks activate automatically with the `data-engineering` pack; AI checks activate automatically with the `ai-data-product` pack (`skills/packs/ai-data-product/`), or run on demand via `bun src/cli.ts check --stage etl` / `--stage ai`.
   - Override any rule's severity (`error` | `warn` | `off`) in `.sdd/config.yaml`:
     ```yaml
     quality_checks:
       etl:
         enabled: true
         prefer_external_tools: true
         rules:
           http-missing-timeout: "error"
           non-idempotent-write: "error"
           wall-clock-in-transform: "warn"
       ai:
         enabled: true
         rules:
           pii-to-external-llm: "error"
           floating-model-alias: "warn"
     ```
2. **Strongly Typed Schema Validation & ODCS Reconciliation (`bun run reconcile`):**
   - [src/typed-validator.ts](../src/typed-validator.ts) recursively validates `.sdd/*.yaml` files against `schemas/*.schema.json` with exact JSON-path error diagnostics.
   - [src/typed-reconciler.ts](../src/typed-reconciler.ts) reads `contracts/odcs/*.odcs.yaml` and verifies live SQLite tables (strictly `{ readonly: true }`) or JSON records for physical-to-logical type compatibility, enforced PKs, row-level types/dates/ranges/enums, zero-PII leaks, deterministic content SHA-256 digests, source-to-target key/metric conservation, and executable ODCS `quality[]` rules (`library` + read-only `sql`).
   - Run `bun run reconcile [--contract <path>] [--db <path>] [--json]` and inspect `.sdd/audit/typed-reconcile-<contractId>.json`.
3. **Adversarial Fuzz Probe:** Add a probe to `runAdversarialFuzzSuite()` in [src/factory/operations.ts](../src/factory/operations.ts) and test it in [tests/factory-operations.test.ts](../tests/factory-operations.test.ts).
4. **Offline Routing / Guardrail Eval:** Add YAML cases to [evals/cases/](../evals/cases/) (`routing.yaml`, `change-tier.yaml`, `pack-detection.yaml`) or a resilience/precision-recall assertion in [evals/run-evals.ts](../evals/run-evals.ts).
5. **Live LLM Behavioral Pressure Test (Opt-In):** Add a prompt scenario to [evals/promptfoo.yaml](../evals/promptfoo.yaml) and run `bun run evals:live`.

See **[docs/06-evaluations-and-checks.md](06-evaluations-and-checks.md)** for the full 5-Level Verification Pyramid.

### 10.1 Self-Improvement & Adversarial AI Arena Pipeline (`bun run evolve`)

SDD Forge includes an opt-in **Self-Improvement & AI Arena** engine ([src/evolve.ts](../src/evolve.ts)) backed by a curated, downloadable spec library under [`improvements/`](../improvements/README.md):

- **Flow 1 — On-Demand Innovation Scout (`bun run evolve scout`):**
  - Gathers external sources from `improvements/sources.yaml` (zero-auth GitHub releases Atom feeds for `poteto/noodle`, `obra/superpowers`, `anthropics/claude-code`, `openai/codex`, RSS feeds like `simonwillison.net`, and skill repos — ETag/TTL-cached in `.sdd/cache/evolve-feeds/`), user-curated notes/X threads via `bun run evolve inbox add`, and optional `--web` agentic search.
  - **Best practice for X.com & `--web`:** Because X gates full thread text behind login/paid APIs, use `pbpaste | bun run evolve inbox add --title "..." --url "https://x.com/..." --stdin` to feed specific X threads cleanly at `$0` API cost, and put **`codex-cli`** in the Advocate role when running `--web` (`--driver codex-cli,antigravity-cli --skeptic-driver claude-cli`) for the strongest live engineering-blog and changelog discovery.
  - Runs a **3-Role Adversarial Arena** (**Advocate** panel vs. cross-vendor **Skeptic** + deterministic **25-point Rubric Judge** requiring `>= 19/25`, `novelty >= 3`, `pillar_alignment >= 3`, and zero Skeptic veto) against the live Codebase Inventory and `adopted/` / `rejected/` specs.
  - Saves each winner as a standalone downloadable spec (`improvements/proposals/IMP-XXX-<slug>.md`) that any user can cherry-pick and apply via `bun run evolve apply IMP-XXX`.
- **Flow 2 — Configurable Post-Run Self-Improvement (`factory.self_improve` / `bun run evolve from-run`):**
  - Off by default (`factory.self_improve.enabled: false`). When enabled, evaluates a **`$0.00` friction gate** after every Factory run (`BLOCKED`/`STALLED`/`ENVIRONMENT_FAILURE` or `fixCycles >= min_fix_cycles`); healthy runs skip at `$0.00`.
  - Analyzes **run telemetry only** (never searches the internet), filters out one-off Data Product bugs (`scope: "product_bug"`), and emits systemic Harness/Loop/Graph framework specs.
- **Hard Safety Invariants:**
  - Every `evolve apply` runs inside an **isolated git worktree** (`sdd/evolve-IMP-XXX-<slug>`), sets `SDD_SELF_IMPROVE_DEPTH=1` (preventing recursion), runs `checkAntiGuardrailWeakening()` (blocks deleting tests/evals or weakening secret scanner / constitution rules) + `bun run check:all && bun run secrets:check` + cross-vendor review, and opens a **Draft PR** for human merge (**never auto-merges to `main`**).

```bash
bun run evolve scout -- --driver claude-cli --skeptic-driver codex-cli [--web]
bun run evolve from-run -- --driver claude-cli --skeptic-driver codex-cli [--apply]
bun run evolve list
bun run evolve show IMP-000
bun run evolve apply IMP-001 -- --driver claude-cli --skeptic-driver codex-cli
bun run evolve reject IMP-001 -- --reason "Already solved by deterministic hook"
```

---

## 11. Golden Rules Before Committing Customizations

1. **Never hand-edit compiled outputs** (`.claude/`, `.agents/`, `CLAUDE.md`, `AGENTS.md`, `openspec/`, `.specify/`, `.kiro/`, `.kestra/`). Edit `.sdd/` or `skills/` and run `bun run compile`.
2. **Never hand-edit `skills/upstream/`**. Update `.sdd/upstream.yaml` and run `bun run upstream:sync`.
3. **Keep skills lean (`<= 80` lines)** with concrete `## Common Rationalizations` and `## Exit Criteria`.
4. **Keep core zero-dependency** (Bun 1.3+ built-ins only in `src/` and `scripts/`).
5. **Run the full gate before every PR / push:**
   ```bash
   bun run check:all && bun run secrets:check
   ```
