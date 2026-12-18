# Enterprise Tool Integrations Guide (URLs, Secrets, Databases & Schemas)

Out of the box, SDD Forge runs 100% locally (`local-git`, local SQLite MCP, zero external accounts). When adopting on a real engineering team, you configure **URLs, databases, warehouses, schemas, roles, and secret references** purely through declarative files — zero framework core edits required.

---

## 1. Where Each Kind of Configuration Lives (The 3-Layer Rule)

Never mix secrets with version-controlled topology. SDD Forge cleanly separates **what you commit** from **what stays in secret storage**:

| What You Are Configuring | Where It Lives | Committed to Git? | Example |
|---|---|---|---|
| **Endpoints, URLs, accounts, databases, warehouses, schemas, roles, project keys** | `.sdd/tools.yaml` (`env:` + `args:`), `.sdd/config.yaml` (`factory.vcs`, `project.issue_tracker`), `inputs/sources.yaml`, `contracts/odcs/*.odcs.yaml` | **Yes** | `SNOWFLAKE_DATABASE: "PROD_ANALYTICS"`, `SNOWFLAKE_SCHEMA: "GOLD_MARTS"`, `JIRA_URL: "https://acme.atlassian.net"` |
| **Secret placeholders** | `.sdd/tools.yaml` (`env: { KEY: "${KEY}" }`) -> compiled into `.mcp.json` | **Yes** *(placeholder only!)* | `SNOWFLAKE_PASSWORD: "${SNOWFLAKE_PASSWORD}"`, `JIRA_API_TOKEN: "${JIRA_API_TOKEN}"` |
| **Real credentials (PATs, passwords, API keys, service-account JSON)** | Local gitignored `.env` (documented in `.env.example`), OS keychain (`gh auth login`), CI/CD Secrets, Vault / AWS Secrets Manager / Kestra Secrets | **NEVER** *(blocked by pre-commit hook & `bun run secrets:check`)* | `SNOWFLAKE_PASSWORD=...` in `.env` or GitHub Actions Secret |

### How `.sdd/tools.yaml` Compiles Into `.mcp.json`

When you define `kind: "mcp"` with `args:` and `env:` in `.sdd/tools.yaml` and run `bun run compile`:
1. [src/compiler.ts](../../src/compiler.ts) emits `.mcp.json` (and `.agent/plugins/sdd/mcp_config.json` for Antigravity) carrying your exact `command`, `args`, and `env` map verbatim — with `${ENV_VAR}` placeholders intact so **zero secrets ever touch disk**.
2. At runtime, Claude Code / Codex / Antigravity and SDD Forge's own MCP client ([src/mcp-client.ts](../../src/mcp-client.ts), used by `bun run factory doctor`) automatically expand `${VAR}` and `${VAR:-default}` from your shell / CI environment!

```bash
# Always run after editing .sdd/tools.yaml or .sdd/config.yaml:
bun run compile             # Regenerates .mcp.json + compiled agent instructions
bun run secrets:check       # Confirms zero hardcoded secrets are staged
bun run factory doctor      # Runs $0.00 live handshake checks against all configured MCP servers & CLIs
```

---

## 2. Local `.env.example` & Secret Loading Pattern

Create a committed **`.env.example`** at your Data Product root (allowed by `src/secret-scanner.ts`) and keep real values in a gitignored **`.env`** (blocked by `src/secret-scanner.ts`):

```bash
# data-products/<domain>/<product>/.env.example (SAFE TO COMMIT — placeholders only)
# Copy to .env (gitignored) and populate locally, or inject via CI/Vault in staging/prod.

# --- Git Host (GitHub Enterprise / Self-Hosted GitLab) ---
GH_HOST=github.acme.internal
GITHUB_TOKEN=replace-with-pat
GITLAB_HOST=gitlab.acme.internal
GITLAB_TOKEN=replace-with-pat

# --- Issue Tracker & Wiki ---
JIRA_URL=https://acme.atlassian.net
CONFLUENCE_URL=https://acme.atlassian.net/wiki
JIRA_USERNAME=svc-sdd-bot@acme.internal
JIRA_API_TOKEN=replace-with-jira-token
LINEAR_API_KEY=replace-with-linear-key
AZURE_DEVOPS_PAT=replace-with-ado-pat

# --- Warehouse / Database (STRICTLY READ-ONLY SERVICE ROLE FOR DISCOVERY & RECONCILE) ---
SNOWFLAKE_ACCOUNT=acme-eu.west-1
SNOWFLAKE_USER=SVC_SDD_READONLY
SNOWFLAKE_PASSWORD=replace-with-readonly-password
SNOWFLAKE_ROLE=SDD_READONLY_ROLE
SNOWFLAKE_WAREHOUSE=ANALYTICS_RO_WH
SNOWFLAKE_DATABASE=PROD_ANALYTICS
SNOWFLAKE_SCHEMA=GOLD_MARTS

# --- Postgres / BigQuery / Databricks ---
POSTGRES_READONLY_DSN=postgresql://sdd_readonly:replace@db.acme.internal:5432/analytics?sslmode=require
GCP_PROJECT_ID=acme-data-prod
BIGQUERY_DATASET=gold_marts
GOOGLE_APPLICATION_CREDENTIALS=/path/to/readonly-sa.json
DATABRICKS_HOST=https://adb-1234567890.12.azuredatabricks.net
DATABRICKS_HTTP_PATH=/sql/1.0/warehouses/abcd1234
DATABRICKS_TOKEN=replace-with-databricks-pat

# --- Governance Catalog & Power BI ---
OPENMETADATA_HOST_PORT=https://metadata.acme.internal/api
OPENMETADATA_JWT_TOKEN=replace-with-om-jwt
POWERBI_XMLA_ENDPOINT=powerbi://api.powerbi.com/v1.0/myorg/Sales-Analytics-Prod
POWERBI_TENANT_ID=00000000-0000-0000-0000-000000000000
POWERBI_CLIENT_ID=00000000-0000-0000-0000-000000000000
POWERBI_CLIENT_SECRET=replace-with-sp-secret
```

Load `.env` into your shell before running SDD Forge (Bun also automatically loads `.env` in the current working directory):

```bash
set -a && source .env && set +a
bun run factory doctor
```

---

## 3. Databases, Warehouses & Schemas (Snowflake, Postgres, BigQuery, Databricks)

Database & schema configuration spans **three coordinated places**:
1. **Connection & access scope** in `.sdd/tools.yaml` (`env:` + `args:`) -> compiles into `.mcp.json`.
2. **Source table pointers** in `inputs/sources.yaml` (so Discovery `/sdd-scan` knows exact `database.schema.table` names without guessing).
3. **Target output tables & typed column contracts** in `contracts/odcs/<product>.odcs.yaml` (`servers:` + `dataset:`).

### 3.1 `.sdd/tools.yaml` — Exact URL, Database, Warehouse, Schema & Role Config

```yaml
# .sdd/tools.yaml
version: "0.1.0"

capabilities:
  # --- Example A: Snowflake (account, database, schema, warehouse, read-only role) ---
  snowflake_readonly:
    kind: "mcp"
    server_name: "snowflake_readonly"
    description: "Read-only Snowflake schema/metadata inspection and aggregate reconciliation checks"
    stages: ["prep", "discovery", "validation", "runtime_verify"]
    command: "uvx"
    args: ["mcp-snowflake-server", "--readonly"]
    env:
      SNOWFLAKE_ACCOUNT: "${SNOWFLAKE_ACCOUNT:-acme-eu.west-1}"
      SNOWFLAKE_DATABASE: "PROD_ANALYTICS"
      SNOWFLAKE_SCHEMA: "GOLD_MARTS"
      SNOWFLAKE_WAREHOUSE: "ANALYTICS_RO_WH"
      SNOWFLAKE_ROLE: "SDD_READONLY_ROLE"
      SNOWFLAKE_USER: "${SNOWFLAKE_USER}"
      SNOWFLAKE_PASSWORD: "${SNOWFLAKE_PASSWORD}"
    read_only: true
    required: false

  # --- Example B: PostgreSQL (host, port, database, search_path schema via DSN secret) ---
  postgres_readonly:
    kind: "mcp"
    server_name: "postgres_readonly"
    description: "Read-only Postgres catalog and row-count reconciliation on analytics.gold schema"
    stages: ["prep", "discovery", "validation", "runtime_verify"]
    command: "npx"
    args: ["-y", "@modelcontextprotocol/server-postgres", "${POSTGRES_READONLY_DSN}"]
    env:
      PGOPTIONS: "-c default_transaction_read_only=on -c search_path=gold_marts,raw_commerce"
    read_only: true
    required: false

  # --- Example C: BigQuery (GCP project, location, default dataset, service-account key path) ---
  bigquery_readonly:
    kind: "mcp"
    server_name: "bigquery_readonly"
    description: "Read-only BigQuery INFORMATION_SCHEMA and aggregate count verification"
    stages: ["prep", "discovery", "validation", "runtime_verify"]
    command: "npx"
    args: ["-y", "@toolbox-sdk/bigquery-mcp", "--readonly", "--project", "acme-data-prod", "--location", "EU"]
    env:
      BIGQUERY_PROJECT: "acme-data-prod"
      BIGQUERY_DATASET: "gold_marts"
      GOOGLE_APPLICATION_CREDENTIALS: "${GOOGLE_APPLICATION_CREDENTIALS}"
    read_only: true
    required: false

  # --- Example D: Databricks / Unity Catalog (workspace URL, SQL warehouse HTTP path, catalog & schema) ---
  databricks_readonly:
    kind: "mcp"
    server_name: "databricks_readonly"
    description: "Read-only Unity Catalog metadata & SQL warehouse reconciliation"
    stages: ["prep", "discovery", "validation", "runtime_verify"]
    command: "uvx"
    args: ["mcp-databricks-readonly"]
    env:
      DATABRICKS_HOST: "https://adb-1234567890.12.azuredatabricks.net"
      DATABRICKS_HTTP_PATH: "/sql/1.0/warehouses/abcd1234"
      DATABRICKS_CATALOG: "prod_commerce"
      DATABRICKS_SCHEMA: "gold_marts"
      DATABRICKS_TOKEN: "${DATABRICKS_TOKEN}"
    read_only: true
    required: false
```

Running `bun run compile` produces `.mcp.json` automatically with the exact `env` block and secret placeholders (zero plaintext secrets!):

```json
{
  "mcpServers": {
    "snowflake_readonly": {
      "command": "uvx",
      "args": ["mcp-snowflake-server", "--readonly"],
      "env": {
        "SNOWFLAKE_ACCOUNT": "${SNOWFLAKE_ACCOUNT:-acme-eu.west-1}",
        "SNOWFLAKE_DATABASE": "PROD_ANALYTICS",
        "SNOWFLAKE_SCHEMA": "GOLD_MARTS",
        "SNOWFLAKE_WAREHOUSE": "ANALYTICS_RO_WH",
        "SNOWFLAKE_ROLE": "SDD_READONLY_ROLE",
        "SNOWFLAKE_USER": "${SNOWFLAKE_USER}",
        "SNOWFLAKE_PASSWORD": "${SNOWFLAKE_PASSWORD}"
      }
    }
  }
}
```

### 3.2 `inputs/sources.yaml` — Declaring Exact Upstream Tables & Reference Repos

Tell Discovery (`/sdd-scan`) and Stage 2/3 specs **which exact tables and schemas** exist upstream without dumping raw data into Git. Note that `inputs/sources.yaml` is a **reference inventory** indexed into `.sdd/inputs-manifest.md` (and checked by `bun src/cli.ts check --stage inputs` for zero inline credentials); **live MCP connections are always owned by `.sdd/tools.yaml`**:

```yaml
# inputs/sources.yaml
version: "0.1.0"
tables:
  - id: "raw_orders"
    connection: "snowflake_readonly"                 # Matches capability / MCP server in .sdd/tools.yaml
    fqn: "PROD_ANALYTICS.RAW_COMMERCE.ORDERS"        # catalog/database.schema.table
    grain: "1 row per order_id"
    pii_columns: ["customer_email", "shipping_phone"]
    access: "readonly"
  - id: "raw_customers"
    connection: "snowflake_readonly"
    fqn: "PROD_ANALYTICS.RAW_COMMERCE.CUSTOMERS"
    grain: "1 row per (customer_id, updated_at)"
    pii_columns: ["email", "full_name"]
    access: "readonly"

reference_repos:
  - id: "shared-dbt-macros"
    url: "https://github.acme.internal/data-platform/dbt-macros"
    branch: "main"
    focus: "Standard date-spine and salted PII hashing macros"
```

### 3.3 `contracts/odcs/<product>.odcs.yaml` — Binding Target Database & Schema in ODCS v3.1

Declare the physical target database, schema, and table in your ODCS contract (`servers:` + `dataset:`):

```yaml
apiVersion: v3.1.0
kind: DataContract
id: customer-orders-daily
version: 1.0.0
servers:
  - server: prod-snowflake
    type: snowflake
    account: acme-eu.west-1
    database: PROD_ANALYTICS
    schema: GOLD_MARTS
    warehouse: ANALYTICS_RO_WH
    environment: prod
  - server: dev-sqlite
    type: sqlite
    path: data/customer_orders.sqlite
    environment: dev
dataset:
  - name: mart_customer_orders_daily
    physicalName: PROD_ANALYTICS.GOLD_MARTS.MART_CUSTOMER_ORDERS_DAILY
```

---

## 4. GitHub & GitLab (Cloud, Enterprise Server & Self-Hosted URLs)

### Option A — CLI Transport (`gh` / `glab`, Fastest)

For **GitHub Enterprise Server** or **self-hosted GitLab**, set `GH_HOST` / `GITLAB_HOST` and authenticate once (stored in your OS keychain — zero tokens in files):

```bash
# GitHub.com or GitHub Enterprise Server
gh auth login --hostname github.acme.internal

# GitLab.com or self-hosted GitLab
glab auth login --hostname gitlab.acme.internal
```

```yaml
# .sdd/config.yaml
factory:
  vcs:
    provider: "github"           # "github" | "gitlab" | "local-git"
    transport: "cli"
    base_branch: "main"
    branch_prefix: "sdd/"
    merge_strategy: "squash"     # merge | squash | ff-only
    merge_queue:
      mode: "provider-native"    # Delegates landing to GitHub Merge Queue (--auto) / GitLab Merge Train
```

### Option B — MCP Server Transport (With Custom Enterprise API URLs)

```yaml
# .sdd/config.yaml
factory:
  vcs:
    provider: "gitlab"           # or "github"
    transport: "mcp"
    mcp_server: "gitlab_enterprise"
    mcp_command: ["npx", "-y", "@modelcontextprotocol/server-gitlab"]
    mcp_tool_map:
      ensure_pr: "create_merge_request"
      post_comment: "create_merge_request_note"
      merge_pr: "merge_merge_request"
```

And declare the enterprise URL + secret placeholder in `.sdd/tools.yaml` so `bun run compile` wires `.mcp.json` cleanly:

```yaml
# .sdd/tools.yaml (under capabilities:)
  gitlab_enterprise:
    kind: "mcp"
    server_name: "gitlab_enterprise"
    description: "Self-hosted GitLab API for MRs, review comments, and merge trains"
    stages: ["implementation", "validation", "runtime_verify"]
    command: "npx"
    args: ["-y", "@modelcontextprotocol/server-gitlab"]
    env:
      GITLAB_API_URL: "https://gitlab.acme.internal/api/v4"
      GITLAB_PERSONAL_ACCESS_TOKEN: "${GITLAB_TOKEN}"
    read_only: false
    required: false
```

---

## 5. Issue Trackers & Wikis (Jira, Confluence, Linear, Azure DevOps)

Declare the **project key / workspace** in `.sdd/config.yaml#project.issue_tracker` and the **URL + secret placeholders** in `.sdd/tools.yaml`:

```yaml
# .sdd/config.yaml
project:
  id: "customer-orders"
  name: "Customer Orders Data Product"
  type: "data-product"
  issue_tracker:
    kind: "jira"                 # Schema enum: local | github | gitlab | linear | jira (use "local" + .sdd/tools.yaml MCP for Azure DevOps)
    config:
      base_url: "https://acme.atlassian.net"
      project_key: "DATA"        # Scopes ticket queries & child slice linking to DATA-*
      epic_key: "DATA-400"
```

```yaml
# .sdd/tools.yaml (under capabilities:)
  # Example 1: Jira + Confluence (Cloud or Data Center URL + secret placeholder)
  jira_tracker:
    kind: "mcp"
    server_name: "atlassian"
    description: "Read Jira DATA-* tickets & Confluence ADRs; post delivery summaries"
    stages: ["discovery", "requirements", "planning", "runtime_verify"]
    command: "uvx"
    args: ["mcp-atlassian"]
    env:
      JIRA_URL: "https://acme.atlassian.net"
      CONFLUENCE_URL: "https://acme.atlassian.net/wiki"
      JIRA_USERNAME: "${JIRA_USERNAME}"
      JIRA_API_TOKEN: "${JIRA_API_TOKEN}"
      CONFLUENCE_USERNAME: "${JIRA_USERNAME}"
      CONFLUENCE_API_TOKEN: "${JIRA_API_TOKEN}"
    read_only: false
    required: false

  # Example 2: Linear
  linear_tracker:
    kind: "mcp"
    server_name: "linear"
    description: "Fetch Linear issues/cycles and update status on Gate 6 promotion"
    stages: ["discovery", "requirements", "planning", "runtime_verify"]
    command: "npx"
    args: ["-y", "mcp-remote", "https://mcp.linear.app/sse"]
    env:
      LINEAR_API_KEY: "${LINEAR_API_KEY}"
      LINEAR_TEAM_KEY: "DATA"
    read_only: false
    required: false

  # Example 3: Azure DevOps Boards & Repos (organization URL + project name + PAT)
  ado_tracker:
    kind: "mcp"
    server_name: "azure_devops"
    description: "Read Azure Boards work items and link PRs"
    stages: ["discovery", "requirements", "planning"]
    command: "npx"
    args: ["-y", "@azure-devops/mcp", "my-org"]
    env:
      AZURE_DEVOPS_ORG_URL: "https://dev.azure.com/my-org"
      AZURE_DEVOPS_PROJECT: "DataPlatform"
      AZURE_DEVOPS_PAT: "${AZURE_DEVOPS_PAT}"
    read_only: false
    required: false
```

### Ticket-Driven Autonomous Runs (Jira / Linear -> Factory)

- **OpenAI Symphony (`WORKFLOW.md`):** Run `bun run stack -- --factory headless --factory-runner symphony` — each ticket moving to Ready spawns an isolated initiative (`--initiative <TICKET-KEY>`).
- **Kestra (`.kestra/sdd-factory.yaml`):** Run `bun run stack -- --factory headless --factory-runner kestra` and attach a Jira/GitHub/GitLab webhook trigger.

---

## 6. Governance Catalogs, ETL/ELT (dbt) & BI Semantic Layers (Power BI)

```yaml
# .sdd/tools.yaml (under capabilities:)
  # 1. OpenMetadata / DataHub Catalog (API endpoint URL + JWT placeholder)
  governance_catalog_metadata:
    kind: "mcp"
    server_name: "openmetadata_catalog"
    description: "Read-only catalog lookup for schemas, PII tags, owners & lineage"
    stages: ["prep", "discovery", "validation", "runtime_verify"]
    command: "uvx"
    args: ["mcp-openmetadata", "--readonly"]
    env:
      OPENMETADATA_HOST_PORT: "https://metadata.acme.internal/api"
      OPENMETADATA_JWT_TOKEN: "${OPENMETADATA_JWT_TOKEN}"
    read_only: true
    required: false

  # 2. dbt Core / Cloud CLI (points to profiles.yml target; warehouse secrets come from env_var() in profiles.yml)
  dbt_runner:
    kind: "cli"
    description: "Compile and test dbt models and source freshness against dev target"
    stages: ["implementation", "validation", "runtime_verify"]
    command: "dbt build --target dev --profiles-dir .dbt"
    env:
      DBT_TARGET_SCHEMA: "DEV_SDD_CI"
      SNOWFLAKE_PASSWORD: "${SNOWFLAKE_PASSWORD}"
    read_only: false
    required: false

  # 3. Power BI (.pbip / TMDL) static Best Practice Analyzer (local, zero credentials)
  powerbi_tmdl_bpa:
    kind: "cli"
    description: "Run Tabular Editor BPA static checks on Power BI .pbip/TMDL semantic model"
    stages: ["validation"]
    command: "TabularEditor semantic-model/definition -A bpa-rules.json -V"
    read_only: true
    required: false

  # 4. Power BI / Microsoft Fabric XMLA Read-Only Reconciliation MCP
  powerbi_modeling_mcp:
    kind: "mcp"
    server_name: "powerbi_readonly_mcp"
    description: "Query Power BI / Fabric semantic model measures via XMLA to reconcile KPI totals"
    stages: ["discovery", "runtime_verify"]
    command: "npx"
    args: ["-y", "@microsoft/powerbi-modeling-mcp", "--readonly"]
    env:
      POWERBI_XMLA_ENDPOINT: "powerbi://api.powerbi.com/v1.0/myorg/Sales-Analytics-Prod"
      POWERBI_DATASET_NAME: "CustomerOrdersModel"
      POWERBI_TENANT_ID: "${POWERBI_TENANT_ID}"
      POWERBI_CLIENT_ID: "${POWERBI_CLIENT_ID}"
      POWERBI_CLIENT_SECRET: "${POWERBI_CLIENT_SECRET}"
    read_only: true
    required: false
```

| Tool Category | Practical Notes |
|---|---|
| **Governance Catalogs** *(Unity Catalog, OpenMetadata, DataHub, Purview, Collibra)* | Pull schemas, PII tags & owners during `/sdd-scan`; publish verified ODPS 4.0 / ODCS v3.1 contracts back at Gate 6. Keep a thin client-specific mapping script if using custom Purview/Collibra taxonomies. |
| **Code-First ETL** *(dbt, SQLMesh, Spark/Databricks, Airflow, Dagster)* | Use `env_var('...')` inside `profiles.yml` and scope Stage 6 credentials strictly to dev/staging schemas (e.g., `DEV_SDD_CI`). |
| **BI & Semantic Layers** *(Power BI `.pbip`/TMDL, LookML)* | Migrate binary `.pbix` to Git-native `.pbip`/TMDL so worktrees, diff-scope guards, and PR reviews work natively. |

---

## 7. Locking Down Tool Access (`factory.mcp_policy`)

Explicitly whitelist which MCP servers read-only reviewers can see and which individual tools can be invoked — then verify every declared tool exists live with `bun run factory doctor`:

```yaml
# .sdd/config.yaml
factory:
  preflight_check: true
  mcp_policy:
    readonly_servers:
      - "snowflake_readonly"
      - "openmetadata_catalog"
      - "powerbi_readonly_mcp"
      - "sdd_context_graph"
    allowed_tools:
      snowflake_readonly: ["describe_table", "list_tables", "run_readonly_query"]
      atlassian: ["jira_get_issue", "jira_add_comment"]
    denied_tools:
      atlassian: ["jira_delete_issue"]
      gitlab_enterprise: ["delete_branch"]
```

---

## 8. Injecting Secrets in CI/CD (GitHub Actions, GitLab CI, Kestra)

Never copy `.env` into CI images. Map your CI secret store directly onto the exact environment variables referenced by `.sdd/tools.yaml`:

```yaml
# Example: .github/workflows/sdd-factory-nightly.yml
jobs:
  factory-draft:
    runs-on: ubuntu-latest
    env:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
      GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
      JIRA_USERNAME: ${{ secrets.JIRA_USERNAME }}
      JIRA_API_TOKEN: ${{ secrets.JIRA_API_TOKEN }}
      SNOWFLAKE_USER: ${{ secrets.SNOWFLAKE_RO_USER }}
      SNOWFLAKE_PASSWORD: ${{ secrets.SNOWFLAKE_RO_PASSWORD }}
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
      - run: bun run secrets:check
      - run: bun run factory doctor -- --driver claude-cli --reviewer-driver codex-cli
      - run: bun run factory run -- --driver claude-cli --reviewer-driver codex-cli --vcs github --rung draft --if-changed --preflight --yes
```

In **Kestra** (`infra/kestra-openhands/`), bind the same variables via Kestra's `{{ secret('SNOWFLAKE_RO_PASSWORD') }}` expressions so raw secrets never appear in flow YAML or execution logs.

---

## 9. Verification & Credential Hygiene Checklist

1. **Install the pre-commit secret hook once per clone:**
   ```bash
   bun src/cli.ts secrets --install-hook
   ```
2. **Recompile `.mcp.json` and check for zero hardcoded secrets:**
   ```bash
   bun run compile
   bun run secrets:check
   ```
3. **Run `$0.00` live preflight handshake against all configured drivers & MCP servers:**
   ```bash
   bun run factory doctor
   ```
4. **Verify least-privilege database role:** Confirm your warehouse service user only has `SELECT` / `USAGE` on target schemas (`GRANT SELECT ON ALL TABLES IN SCHEMA GOLD_MARTS TO ROLE SDD_READONLY_ROLE`) — never `INSERT`, `UPDATE`, `DROP`, or `ALTER`.

---

### Related Guides

- **[Drivers, Auth & Budgets](drivers-auth-and-budgets.md)** — CLI driver auth, `factory doctor`, `mcp_policy`, USD/token breakers, and watchdogs.
- **[Onboarding & `inputs/` Contract](onboarding-and-inputs.md)** — Structuring `inputs/sources.yaml`, `inputs/schemas/`, and PII hygiene.
- **[Production Factory Deployment](production-factory-deployment.md)** — Enterprise VPC/air-gapped deployment, Kestra/Symphony, and security hardening.
- **[Developer Customization & Domain Packs](developer-customization.md)** — Building custom Domain Packs and code-level extension points.
