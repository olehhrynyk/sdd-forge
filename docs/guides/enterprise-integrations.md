# Enterprise Tool Integrations Guide

Out of the box, SDD Forge runs 100% locally (`local-git`, local SQLite MCP, zero external accounts). When adopting on a real engineering team, swap in your **Git host**, **issue tracker**, **data warehouse**, **governance catalog**, **ETL/BI stack**, and **team notifications** purely via `.sdd/config.yaml` and `.sdd/tools.yaml` — zero framework core edits required.

After editing `.sdd/config.yaml` or `.sdd/tools.yaml`, run:

```bash
bun run compile             # Syncs .mcp.json and compiled runtime instructions
bun run factory doctor      # $0.00 live handshake check for all configured MCP servers & CLI drivers
```

---

## 1. GitHub & GitLab (Branches, PRs / MRs, Reviews & Merges)

SDD Forge creates a branch per initiative (`sdd/<initiative-id>`), posts review findings as PR/MR comments, records approvals, and merges on Gate 6 promotion. Choose either **CLI transport** (fastest) or **MCP transport**:

### Option A — GitHub / GitLab via CLI (`gh` or `glab`)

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
    merge_queue:
      mode: "provider-native"    # Delegates landing to GitHub Merge Queue (--auto) / GitLab Merge Train
```

Or override per run:

```bash
bun run factory run -- --driver claude-cli --vcs github --rung draft
bun run factory run -- --driver claude-cli --vcs gitlab --rung draft
```

### Option B — GitHub / GitLab via MCP Server

If your enterprise routes Git actions through an MCP server (or you want interactive Pure SDD agents to query PRs/issues via MCP), map your MCP server and tool names in `.sdd/config.yaml`:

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

## 2. Issue Trackers (Jira, Linear, Azure DevOps, GitHub Issues)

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

Run `bun run compile` — SDD Forge writes the `mcpServers` entries into `.mcp.json`.

### Ticket-Driven Autonomous Runs (Jira / Linear -> Factory)

To trigger SDD Forge automatically whenever a ticket moves to **"Ready for Dev"**:
- **OpenAI Symphony (`WORKFLOW.md`)**: Enable `bun run stack -- --factory headless --factory-runner symphony` and point Symphony's tracker config at Linear/Jira — each ticket automatically spawns an isolated initiative (`--initiative <TICKET-KEY>`).
- **Kestra (`.kestra/sdd-factory.yaml`)**: Enable `bun run stack -- --factory headless --factory-runner kestra` and attach a Jira/GitHub/GitLab webhook trigger to the generated Kestra flow.

---

## 3. Data Warehouses, Lakehouses & Catalogs (Snowflake, BigQuery, Databricks, Postgres)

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

### Explicit Least-Privilege MCP Policy (`factory.mcp_policy`)

Instead of relying on server-name heuristics, lock down exact MCP server and tool exposure in `.sdd/config.yaml` and validate it with `bun run factory doctor`:

```yaml
factory:
  mcp_policy:
    readonly_servers: ["snowflake_readonly", "sdd_context_graph"]
    allowed_tools:
      snowflake_readonly: ["describe_table", "run_readonly_query"]
      atlassian: ["get_issue", "add_comment"]
    denied_tools:
      atlassian: ["delete_issue"]
```

---

## 4. Documentation & Team Notifications (Confluence, Notion, Slack / Teams)

- **Confluence / Notion:** Wire an MCP server (e.g., `mcp-atlassian` or `@notionhq/notion-mcp-server`) in `.sdd/tools.yaml` scoped to `stages: ["runtime_verify"]` so `/sdd-docs` can publish synced ADRs (`.sdd/adr/*.md`) and `docs/SOLUTION-ARCHITECTURE.md` to your team wiki.
- **Slack / Microsoft Teams:** Pipe `bun run factory inbox` (morning approval & blocker digest) or Kestra `Pause` gate alerts to a Slack/Teams incoming webhook in CI or your Kestra flow so Data Stewards and Tech Leads are notified the moment a 4-box **Human Approval Evidence Package** is ready for sign-off.

---

## 5. Governance Catalogs, ETL/ELT Tools & BI / Semantic Layers (Power BI, Looker)

Connecting SDD Forge to governance catalogs, ETL orchestrators, and BI semantic layers requires **zero changes to core code** — everything plugs into `.sdd/tools.yaml` + a Domain Pack (`skills/packs/<id>/pack.yaml`):

| Tool Category | Integration Effort | Recommended Pattern | Practical Watch-Outs |
|---|---|---|---|
| **Governance Catalogs**<br>*(Unity Catalog, OpenMetadata, DataHub, Purview, Collibra)* | **Low–Medium** | Pull schemas, PII tags, owners & lineage via read-only catalog MCP/API during `/sdd-scan`; publish verified **ODPS 4.0 / ODCS v3.1** contracts & descriptions back at Gate 6 promotion. | Collibra and Purview often use **client-specific metamodels/taxonomies** — keep a thin `ODCS -> catalog` mapping script per client. |
| **Code-First ETL / ELT**<br>*(dbt, SQLMesh, Spark/Databricks, Airflow, Dagster)* | **Low** | Author a Domain Pack (see [developer-customization.md](developer-customization.md)) + bind `dbt parse/test`, `databricks bundle validate`, or Airflow DAG lint in `.sdd/tools.yaml`. Worktrees, seam TDD, and PRs work natively. | Scope Stage 6 verification credentials to dev/sandbox warehouses only. |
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

---

## 6. Credential Hygiene Checklist (Required for All Integrations)

- **Never commit tokens or connection strings** into `.sdd/tools.yaml`, `.sdd/config.yaml`, `inputs/`, or `.mcp.json` — pass them via environment variables (e.g., `GITHUB_TOKEN`, `GITLAB_TOKEN`, `JIRA_API_TOKEN`, `SNOWFLAKE_PASSWORD`) or a gitignored local `.env`.
- Install the secret-scanning pre-commit hook once per clone:
  ```bash
  bun src/cli.ts secrets --install-hook
  ```
- Verify before pushing with `bun run secrets:check` (uses `gitleaks` when installed + bundled zero-dependency fallback).
- Run `bun run factory doctor` to verify all configured MCP servers and CLI drivers before spending any LLM tokens.

---

### Related Guides

- **[Developer Customization & Domain Packs](developer-customization.md)** — Authoring custom Domain Packs, external skill plugins, and code-level extension points.
- **[Drivers, Auth & Budgets](drivers-auth-and-budgets.md)** — Driver CLI configuration, `factory doctor`, `mcp_policy`, and cost/timeout guardrails.
- **[Production Factory Deployment](production-factory-deployment.md)** — Enterprise VPC/air-gapped deployment and CI/CD hardening.
