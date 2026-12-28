# Production & On-Premises Factory Deployment Guide

This guide explains how to deploy, configure, secure, and customize the **Pluggable SDD Framework** — both in **Pure SDD mode** (`stack.factory: none`) and with the optional **Agent Factory Layer** (`stack.factory: in-session | headless | all`) — inside enterprise, VPC, or on-premises environments.

---

## 1. Choose Your Deployment Topology

```mermaid
flowchart LR
    subgraph TOPO_A ["Topology A: Hybrid Dev + CI Gates (Recommended First Rollout)"]
        DEV["Engineer\n(Claude Code / Codex\n+ Read-Only MCPs)"] -->|Push Feature Branch + Draft PR| CI_A["CI Pipeline\nbun run check:all\nStaging Build + /sdd-reconcile"]
        CI_A -->|CODEOWNERS + Env Approval\nGates 2, 5, 6| PROD_A["Production Deploy\n(CI/CD Only)"]
    end

    subgraph TOPO_B ["Topology B: Unattended On-Prem / CI Factory"]
        TICKET["Jira / GitHub Issue\nLabel: ready-for-sdd"] -->|Webhook| JOB["Ephemeral Runner\n(K8s Job / CI Container)\nsdd factory run"]
        JOB -->|PAUSED_AT_GATE\n0 Idle Compute| PR_GATE["PR / Slack Approval Card\n/sdd-approve gate_2_requirements"]
        PR_GATE -->|Webhook Trigger| RESUME["Fresh Ephemeral Runner\nsdd factory resume --approve ..."]
        RESUME -->|Gate 6 Promoted| PROD_B["Production Deploy\n(GitOps / CI/CD)"]
    end
```

| Criterion | Topology A: Hybrid Dev + CI | Topology B: Unattended CI / K8s Factory |
|---|---|---|
| **Setup Effort** | Low (1–2 hours) | Moderate (CI runner + webhooks + MCP proxy) |
| **Where Agents Run** | Developer laptop / Cloud IDE (`in-session` or local `headless`) | Ephemeral sandboxed CI containers / Kubernetes Jobs |
| **Human Gates 2–6** | PR review + CODEOWNERS + GitHub/GitLab Environment approvals | PR comment `/sdd-approve <gate>` or Jira workflow transition → `sdd factory resume` |
| **Idle Cost at Gates** | Zero | **Zero** (state commits to `.sdd/context.yaml`; container exits cleanly) |

---

## 2. Production `.sdd/config.yaml` Blueprint

Lock down your stack, governance profile, escalation triggers, and factory budgets in `.sdd/config.yaml`:

```yaml
version: "0.1.0"

project:
  id: "orders-revenue-mart"
  name: "Enterprise Orders Revenue Data Product"
  type: "data-product"
  issue_tracker:
    kind: "jira" # local | github | gitlab | linear | jira
    config:
      project_key: "DATA"
      ready_label: "ready-for-sdd"

governance:
  profile: "strict" # strict | balanced | fast
  gate_overrides:
    # Example when using balanced: force Data Steward sign-off even if pack isn't triggered
    # gate_2_requirements: "human"
  doubt_driven:
    enabled: true
    max_cycles: 3
    triggers:
      - "pii_detected"
      - "schema_migration"
      - "irreversible_operation"
      - "cross_boundary_contract"

domain_packs:
  - id: "data-engineering"
    path: "skills/packs/data-engineering/pack.yaml"
    enabled: true
    options:
      enforce_pii_steward_gate: true
      require_idempotent_writes: true

# Restrict emitted tooling to only what your organization actually uses
stack:
  runtimes: ["claude-code"]       # or ["claude-code", "codex"] or "all"
  spec_engines: ["openspec"]      # or ["kiro"] | ["github-speckit"] | ["native-sdd"] | "all"
  factory: "all"                  # "none" (pure SDD) | "in-session" | "headless" | "all"
  prune_unselected: true

# Optional Agent Factory safety budgets & isolation
factory:
  driver: "claude-cli"            # claude-cli | codex-cli | antigravity-cli | openhands | in-session | mock
  max_parallel_workers: 3         # Cap concurrent tasks per DAG wave
  worktree_isolation: true        # Isolated git worktree per parallel worker
  enforce_diff_scope: true        # Cross-driver pre-merge diff-scope & readonly/verify mutation guard (IMP-011)
  max_fix_cycles: 2               # Repairs of the same work before a person is asked
  budgets:
    max_wall_minutes: 120         # Time for one run. Wins over factory.preset (60 min demo, 120 min prod)
    per_worker_timeout_ms: 900000 # Time for one agent. Wins over factory.preset (10 min demo, 15 min prod)
    max_cost_usd: 15.0            # For all runs of an initiative (--max-cost <usd> wins). See costs-and-limits.md
    warn_at_pct: 80               # Emit one-time [BUDGET-WARN] wrap-up signal at 80% utilization
    silence_timeout_ms: 0         # Opt-in activity-aware silence kill (0 disables silence kills; SIGTERM->SIGKILL + bounded drain always active, IMP-015)
  preflight_check: false          # Opt-in $0.00 driver binary/flag & .mcp.json preflight before Stage 0 (or run `bun run factory doctor`, IMP-017)
  mcp_policy:                     # Unified cross-driver MCP allowlist/denylist (IMP-017)
    readonly_servers: ["sdd_context_graph", "warehouse-readonly-mcp"]
    allowed_tools:
      sdd_context_graph: ["graph_summary", "graph_search", "graph_neighbors", "graph_impact_radius"]
    denied_tools: {}
  context_board:                  # Opt-in file-backed DeLM shared context board across waves & fix cycles (IMP-016)
    enabled: false
    digest_enabled: true          # Separate sub-flag to toggle unread digest injection into WorkerBriefs
    mcp: false                    # Emit opt-in zero-dep stdio MCP server (`scripts/mcp/context-board-mcp.ts`) into `.mcp.json`
    max_digest_entries: 12
    max_digest_bytes: 2048
    claim_ttl_seconds: 3600
  concurrency:                    # High-concurrency multi-PR isolation, slot leases & 429 backpressure (IMP-013)
    initiative_worktree: true     # Isolate Stages 0-6 per sharded initiative in dedicated git worktree
    max_concurrent_initiatives: 2 # Per-repo active cap (released immediately on PAUSED_AT_GATE)
    max_global_llm_workers: 4     # Cross-process per-driver LLM CLI cap
    rate_limit_max_retries: 3     # Bounded jittered retry + shared cooldown on HTTP 429/529
  trust_calibration:              # Closed-loop revert-rate feedback & auto-demotion (IMP-013)
    enabled: true
    window_size: 20
    max_revert_rate: 0.05         # Auto-demote autopilot/full-autopilot -> draft above 5% revert rate
    demote_on_no_undo_revert: true
  vcs:
    provider: "github"
    merge_queue:
      mode: "provider-native"     # Delegates landing to GitHub Merge Queue (--auto) / GitLab Merge Train

adapters:
  runtimes:
    - id: "claude-code"
      enabled: true
      adapter_spec: "adapters/runtimes/claude-code.yaml"
    - id: "codex"
      enabled: true
      adapter_spec: "adapters/runtimes/codex.yaml"
  spec_engine:
    id: "openspec"
    sync_mode: "canonical-primary"
    adapter_spec: "adapters/spec-engines/openspec.yaml"

model_policy:
  default_tier: "balanced"
  roles:
    explainer:          { tier: "balanced",  effort: "medium" }
    interviewer:        { tier: "reasoning", effort: "high" }
    spec_author:        { tier: "reasoning", effort: "high" }
    planner:            { tier: "reasoning", effort: "high" }
    implementer:        { tier: "balanced",  effort: "medium" }
    reviewer_standards: { tier: "balanced",  effort: "high" }
    reviewer_spec:      { tier: "reasoning", effort: "high" }
    adversarial_critic: { tier: "panel",     effort: "xhigh" }
```

> **Scaling to dozens of concurrent PRs?** See **[docs/framework/05-concurrency-and-high-throughput-prs.md](../framework/05-concurrency-and-high-throughput-prs.md)** for the full whole-run initiative worktree layout, cross-process slot leases, `429` backpressure, `factory batch`, head-bound verification attestation, `NO_UNDO` merge guard, and closed-loop trust calibration (`factory outcome` / `factory inbox`).

---

## 3. Production `.sdd/tools.yaml` & Least-Privilege MCP Policy

**Golden Rule:** Never mount write-capable production MCPs globally. Use **read-only MCPs** for discovery/reconciliation and **isolated CI/CLI runners** for staging builds, tests, and PR creation.

```yaml
version: "0.1.0"

capabilities:
  # 1. Read-only warehouse metadata & reconciliation MCP (compiled into .mcp.json via `bun run compile`)
  #    See docs/guides/enterprise-integrations.md for full Snowflake, BigQuery, Postgres & Databricks env examples.
  db_inspector:
    kind: "mcp"
    server_name: "warehouse-readonly-mcp"
    description: "Read-only warehouse inspector backed by a PII-masked service role"
    command: "uvx"
    args: ["mcp-snowflake-server", "--readonly"]
    env:
      SNOWFLAKE_ACCOUNT: "${SNOWFLAKE_ACCOUNT}"
      SNOWFLAKE_DATABASE: "PROD_ANALYTICS"
      SNOWFLAKE_SCHEMA: "GOLD_MARTS"
      SNOWFLAKE_WAREHOUSE: "ANALYTICS_RO_WH"
      SNOWFLAKE_ROLE: "SDD_READONLY_ROLE"
      SNOWFLAKE_USER: "${SNOWFLAKE_USER}"
      SNOWFLAKE_PASSWORD: "${SNOWFLAKE_PASSWORD}"
    stages: ["prep", "discovery", "runtime_verify"]
    read_only: true
    required: true

  # 2. Issue tracker MCP (read requirements, create vertical-slice child tickets, sync status)
  issue_tracker:
    kind: "mcp"
    server_name: "jira-mcp"
    description: "Scoped Jira/Linear/GitHub Issues MCP"
    command: "uvx"
    args: ["mcp-atlassian"]
    env:
      JIRA_URL: "https://acme.atlassian.net"
      JIRA_USERNAME: "${JIRA_USERNAME}"
      JIRA_API_TOKEN: "${JIRA_API_TOKEN}"
    stages: ["discovery", "planning", "status"]
    read_only: false
    required: false

  # 3. Internal data catalog / docs MCP (glossary, lineage, ownership)
  data_catalog:
    kind: "mcp"
    server_name: "catalog-readonly-mcp"
    description: "Read-only DataHub / OpenMetadata / Confluence lookup"
    command: "uvx"
    args: ["mcp-openmetadata", "--readonly"]
    env:
      OPENMETADATA_HOST_PORT: "https://metadata.acme.internal/api"
      OPENMETADATA_JWT_TOKEN: "${OPENMETADATA_JWT_TOKEN}"
    stages: ["discovery", "requirements", "specification"]
    read_only: true
    required: false

  # 4. Staging-only pipeline runner (NEVER targets production schemas)
  pipeline_runner:
    kind: "cli"
    description: "Builds modified models in an isolated staging/PR schema"
    command: "dbt build --target staging_pr --select state:modified+"
    stages: ["runtime_verify"]
    read_only: false
    required: true

  # 5. Local test & static validation tools
  test_runner:
    kind: "cli"
    command: "dbt test --target staging_pr --select state:modified+ && bun test"
    stages: ["implementation", "validation"]
    read_only: false
    required: true

  linter:
    kind: "linter"
    command: "sqlfluff lint models/"
    stages: ["implementation", "validation"]
    read_only: true
    required: true

  secret_scanner:
    kind: "cli"
    command: "gitleaks detect --no-git --source ."
    stages: ["validation"]
    read_only: true
    required: true

  # 6. Read-only IaC plan check (agents NEVER run terraform apply)
  infra_plan:
    kind: "cli"
    command: "terraform plan -no-color -input=false"
    stages: ["discovery", "validation"]
    read_only: true
    required: false

  sdd_validator:
    kind: "script"
    command: "bun run check:all"
    stages: ["check", "validation"]
    read_only: true
    required: true
```

### Per-Stage Worker Privilege Matrix

| Worker Role | Allowed Tools / MCPs | Explicitly Denied |
|---|---|---|
| `explainer` | `db_inspector` (RO), `data_catalog` (RO), `issue_tracker` (RO) | Repo code writes, warehouse writes, cloud infra mutations |
| `interviewer` / `spec_author` | `data_catalog` (RO), `.sdd/specs/` writes | Repo code writes, warehouse writes, secrets |
| `planner` | `issue_tracker`, `.sdd/context.yaml` & `tasks.md` writes | Repo code writes, warehouse/infra access |
| `implementer` | Isolated `git worktree`, `test_runner`, `linter`, `PreToolUse` `output_paths` hook | Production DB MCPs, cloud infra MCPs, arbitrary egress |
| `reviewer_standards` / `reviewer_spec` | Read-only git diff, `secret_scanner`, `sdd check --stage review` | All file/DB/infra write tools |
| `reconcile` (Stage 6) | `db_inspector` (RO against staging schema), `pipeline_runner` (staging only) | Production schema writes, code writes |

### Example Read-Only Warehouse Role (Snowflake / Postgres Pattern)
```sql
-- Dedicated least-privilege role for `warehouse-readonly-mcp` (/sdd-scan & /sdd-reconcile)
CREATE ROLE sdd_readonly_inspector;
GRANT USAGE ON WAREHOUSE analytics_xs TO ROLE sdd_readonly_inspector;
GRANT USAGE ON DATABASE analytics TO ROLE sdd_readonly_inspector;
GRANT USAGE ON SCHEMA analytics.raw, analytics.staging_pr TO ROLE sdd_readonly_inspector;
GRANT SELECT ON ALL TABLES IN SCHEMA analytics.raw TO ROLE sdd_readonly_inspector;
GRANT SELECT ON ALL TABLES IN SCHEMA analytics.staging_pr TO ROLE sdd_readonly_inspector;
-- Attach dynamic masking policies on raw PII columns so SELECT never exposes raw values
-- NEVER grant INSERT, UPDATE, MERGE, CREATE, or DROP to sdd_readonly_inspector
```

---

## 4. Enterprise LLM Gateway, Air-Gapped Upstream Mirrors & Secrets

### Routing Workers Through an Internal VPC LLM Endpoint
Configure environment variables in your CI runner / Kubernetes pod — no framework code changes required:

```bash
# Claude CLI via Enterprise AWS Bedrock / GCP Vertex / Internal Proxy
export CLAUDE_CODE_USE_BEDROCK=1          # or CLAUDE_CODE_USE_VERTEX=1
export ANTHROPIC_BASE_URL="https://llm-gateway.internal.corp/anthropic"

# Codex CLI via Enterprise Azure OpenAI / Internal LiteLLM Gateway
export OPENAI_BASE_URL="https://llm-gateway.internal.corp/v1"
```

### Air-Gapped / Internal Git Mirrors for Upstream Craft Skills
For environments without public GitHub egress from CI runners:
1. Mirror `mattpocock/skills`, `michael-denyer/pstack-claude`, and `addyosmani/agent-skills` to internal Git URLs (e.g., `https://git.internal.corp/mirrors/...`).
2. Update `repo:` URLs in `.sdd/upstream.yaml` while keeping exact pinned `commit:` SHAs.
3. Run `bun run upstream:sync` during approved security review windows and commit `skills/upstream/` + `.upstream-lock.json`.
4. CI runs **`bun run upstream:check`** 100% **offline** (zero network calls) verifying SHA-256 hashes of every synced file.

### Secrets Discipline
- Use **short-lived OIDC Workload Identity** (GitHub OIDC / GitLab JWT / K8s ServiceAccount IRSA) to obtain temporary credentials for staging warehouse builds.
- Inject PII hashing salts (`SDD_PII_SALT`) exclusively at runtime from Vault / KMS / Secrets Manager — never commit salts into `.sdd/` or SQL files.
- Keep `.claude/hooks/sdd-pre-tool-use.sh` and `gitleaks` active so any accidental credential write is mechanically blocked (`exit 2`).

### Everything in Containers (`contained`)

By default agents, tests and checks run as the person who starts them (`host`). With `contained` all of them run in containers of Docker or Podman, and a run that cannot do that ends instead of going on without:

```bash
docker build -f assets/sandbox/Dockerfile.worker -t sdd-forge-worker:local \
  --build-arg AGENT_PACKAGES="@anthropic-ai/claude-code @openai/codex" .   # with the tools of your agents
sdd factory doctor --isolation contained        # engine, image, tools in the image, and how each network is confined
sdd goal run --id <id> --isolation contained    # also: sdd goal resume|plan|wake|watch, sdd fix, sdd factory run
```

For a computer that runs goals nobody watches, require it for everything, in `~/.sdd/runtime/unattended.yaml`. No project, goal or flag can take it back:

```yaml
require_contained: true
sandbox:
  engine: docker
  image: registry.example.com/sdd-worker@sha256:<64 hexadecimal digits>
  require_image_digest: true
  memory: 4g
  cpus: "2"
```

What to know before you switch it on:

- **The image has to have everything.** Tests, `worktree_setup` and checks have no network, and nothing is ever pulled or installed. Browser checks use `playwright_image`.
- **The network of agents is filtered, not cut.** They are told to use an egress filter on this computer. A program that ignores `HTTPS_PROXY` gets around it, so put a firewall on the engine's network when that matters. `require_strict_network: true` refuses agents with a network altogether.
- **Keys:** agents need an API key in the environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`). A login in a keychain or browser does not reach a container.
- **Git LFS files are pointers, and commit hooks do not run** in a contained run.
- **On Linux** use Docker with its system service, or rootless Podman. Agents reach the egress filter over Docker's `bridge` network, so a firewall on this computer has to let that through.

What exactly holds is in the [design](../design/goal-driven-development.md), Phase 4, Slice 4.

### Containers on Another Computer (`remotes.yaml`)

The containers of a run can be on another Linux computer that you reach with ssh. It needs Docker or Podman, the images, git for agents, and the helper, which is one file:

```bash
bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --target=bun-linux-x64 \
  assets/sandbox/sdd-remote-helper.ts --outfile sdd-remote-helper
scp sdd-remote-helper ci@build.example.com:/tmp/ && ssh ci@build.example.com sudo install -m 755 /tmp/sdd-remote-helper /usr/local/bin/
ssh-keyscan build.example.com > ~/.sdd/known_hosts      # compare it with the key on that computer itself
```

Then name it in `~/.sdd/runtime/remotes.yaml`:

```yaml
remotes:
  build:
    transport: ssh
    host: build.example.com
    user: ci                                   # not root, and in the group of the engine
    identity_file: /home/me/.ssh/sdd_build     # readable by you alone
    known_hosts_file: /home/me/.sdd/known_hosts
    remote_helper: /usr/local/bin/sdd-remote-helper
    remote_stage_root: /var/tmp/sdd-remote     # a folder for sdd alone
    engine: docker
    image: registry.example.com/sdd-worker@sha256:<64 hexadecimal digits>
    # allow_model_credentials: true            # sends the keys of your models there, so that agents can run there
    # max_transfer_bytes: 67108864             # of the files, in each direction
```

```bash
sdd factory doctor --remote-node build          # connection, engine, image, and the agents' tools in it
sdd goal run --id <id> --remote-node build      # also: sdd goal resume|plan|approve|wake|watch, sdd fix, sdd factory run
```

A goal can ask for it with `policy.remote_node: build`, and `sandbox.remote_node: build` in `unattended.yaml` requires it for everything. What to know:

- **Without `allow_model_credentials` no agent runs there**, and nothing of the run is done on your computer instead. Set it only for a computer that you trust with the keys.
- **Files that can hold secrets, and all that git ignores, stay here**, also when git tracks them. A test that needs a `.pem` or a `.env` has to make one itself.
- **What `worktree_setup` installs into ignored folders** (`node_modules`) is not there for the next command. Put it into the image.
- **Checks with a `service_harness` cannot run there.** Update the helper together with sdd: they refuse each other when they do not speak the same protocol.

### External Resolvers (`resolvers.yaml`)

Agents can be given what an issue tracker, a database or an API says, without the credentials for it. You say in `~/.sdd/runtime/resolvers.yaml` who may be asked:

```yaml
require_resolver_digest: true                   # every program below needs its SHA-256
resolvers:
  jira:
    kind: http                                  # or mcp, or cli
    version: "1"
    access: read_only                           # nothing else exists
    base_url: https://acme.example.com/rest
    allowed_methods: [GET]
    allowed_paths: [/rest/api/issue]
    auth_env: [JIRA_READ_TOKEN]                 # the name of a variable, never the value
    auth_header: { name: Authorization, env: JIRA_READ_TOKEN, prefix: "Bearer " }
    tenant: acme
    auth_scope: read:issues
  warehouse:
    kind: cli                                   # gets the question as JSON on its input
    version: "3"
    access: read_only
    executable: /usr/local/bin/ask-warehouse    # outside of every repository, no symlink
    executable_sha256: <64 hexadecimal digits>
    auth_env: [WAREHOUSE_READ_PASSWORD]
```

`goal.yaml` asks, and a group of `plan.yaml` gets the answer:

```yaml
resolvers:                                      # goal.yaml
  - { id: jira, ref: ticket, path: /api/issue/ABC-1 }
# plan.yaml, in a group:   resolver_refs: [ticket]
```

```bash
sdd goal resolvers                              # what this computer has, and whether the credentials are set
sdd goal resolve --id <id> --dry-run            # who would be asked what; without --dry-run it asks
```

- **Approving the plan (`gate_plan`) lets it be asked.** When the question or the entry changes, the plan has to be approved again.
- **Use credentials that can only read.** sdd sends nothing but `GET` and `HEAD`, and calls only the tools that you name, but what a tool or a program does is up to it.
- **The answer is evidence for agents.** It never proves an outcome. Anybody who can write a ticket can write into it, so the agents are told not to follow it.
- **`max_response_bytes`, `timeout_ms`, `allow_private_ips`, `allow_insecure_http` and `max_redirects`** are in the [design](../design/goal-driven-development.md), Phase 4, Slice 5.

---

## 5. CI/CD & Human Gate Templates

### GitHub Actions: PR Check + Pause/Resume Factory (`.github/workflows/sdd-factory.yml`)

```yaml
name: SDD Governance & Optional Factory

on:
  pull_request:
    branches: [main]
  issue_comment:
    types: [created]

permissions:
  contents: write
  pull-requests: write
  id-token: write

jobs:
  # Always runs (works in both Pure SDD and Factory modes)
  sdd-verify:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: oven-sh/setup-bun@v2
      - name: Run deterministic SDD validation, upstream lock, drift check, tests & evals
        run: bun run check:all
      - name: Upload SDD audit & governance reports
        if: always()
        uses: actions/upload-artifact@v7
        with:
          name: sdd-audit-${{ github.run_id }}
          path: |
            .sdd/audit/
            reports/

  # Optional: Resume a paused Factory run when an authorized reviewer comments `/sdd-approve <gate_id>`
  sdd-factory-resume:
    if: >
      github.event_name == 'issue_comment' &&
      github.event.issue.pull_request &&
      startsWith(github.event.comment.body, '/sdd-approve ')
    runs-on: ubuntu-latest
    environment: sdd-human-gates # Enforce GitHub Environment required reviewers (Data Stewards / Tech Leads)
    steps:
      - uses: actions/checkout@v7
        with:
          ref: refs/pull/${{ github.event.issue.number }}/head
      - uses: oven-sh/setup-bun@v2
      - name: Install Claude Code CLI on ephemeral runner
        run: npm install -g @anthropic-ai/claude-code
      - name: Resume SDD Factory after Human Gate sign-off
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          GATE_ID: ${{ github.event.comment.body }}
          APPROVER: ${{ github.actor }}
        run: |
          GATE="$(echo "$GATE_ID" | awk '{print $2}')"
          bun src/cli.ts factory resume \
            --approve "$GATE" \
            --actor "$APPROVER" \
            --driver claude-cli \
            --preflight \
            --yes
      - name: Commit updated .sdd/context.yaml & audit trail
        run: |
          git config user.name "sdd-factory-bot"
          git config user.email "sdd-factory@internal.corp"
          git add .sdd/ && git diff --cached --quiet || git commit -m "sdd-factory: resume after gate approval"
          git push
```

### Recommended `CODEOWNERS` Mapping to Gates 2–6

```text
# Gate 2: Data Stewards must approve PII classifications & decisions
/.sdd/context.yaml                               @org/data-stewards @org/tech-leads
/.sdd/initiatives/*/context.yaml                 @org/data-stewards @org/tech-leads
/skills/packs/data-engineering/checklists/       @org/data-stewards

# Gate 3 & 4: Tech Leads approve canonical specs, constitution, and upstream pins
/.sdd/constitution.md                            @org/tech-leads
/.sdd/upstream.yaml                              @org/tech-leads @org/security
/.sdd/specs/                                     @org/tech-leads
/.sdd/initiatives/*/spec.md                      @org/tech-leads
```

### Running Multiple Independent Factory Initiatives in Parallel

When two teams or PR pipelines run the Factory concurrently on the same repository, isolate each initiative under `.sdd/initiatives/<id>/` so context files, specs, worktree branches (`sdd/factory-<id>-...`), audit trails, and timelines never collide:

```bash
# 1. Scaffold two isolated initiatives (zero shared mutable state)
bun run initiative new -- --id billing-v2 --title "Billing Ledger V2"
bun run initiative new -- --id fraud-alerts --title "Real-Time Fraud Alerts"
bun run initiative list

# 2. Run both Factory pipelines concurrently with bounded slot leases & 429 backpressure (`factory batch`)
bun run factory batch -- --initiatives billing-v2,fraud-alerts --max-concurrent 2 --max-workers 4 --driver claude-cli --rung draft --vcs github

# 3. Approve & resume each initiative independently at its own human gate
bun run factory resume -- --initiative billing-v2 --approve gate_2_requirements --actor "data-steward" --yes
bun run factory resume -- --initiative fraud-alerts --approve gate_3_spec --actor "tech-lead" --yes
```

---

## 6. Customization Playbook

| What You Want to Customize | Exact Files to Add / Edit | Verification Command |
|---|---|---|
| **Use only Claude Code + OpenSpec (no Codex/Kiro)** | Set `stack.runtimes: ["claude-code"]`, `stack.spec_engines: ["openspec"]` in `.sdd/config.yaml` (or run `bun run stack -- --runtimes claude-code --spec-engines openspec`) | `bun run compile:check` |
| **Pure SDD vs. Full Factory** | Set `stack.factory: "none"` (pure SDD) or `"in-session"` / `"headless"` / `"all"` | `bun run stack` |
| **Add a Custom Domain Pack** (e.g., `ml-feature-store`, `terraform-infra`) | Copy `skills/packs/data-engineering/` → `skills/packs/<your-pack>/`, define `pack.yaml` (`stage_hooks`, `gate_escalations`), register in `.sdd/config.yaml#domain_packs` | `bun run validate && bun run compile` |
| **Add a Custom Runtime Adapter** (one that is not [already supported](onboarding-and-inputs.md#which-coding-tools-work)) | Create `adapters/runtimes/<runtime>.yaml` following [runtime-adapter.contract.md](../../adapters/interfaces/runtime-adapter.contract.md) and register handler in `src/adapters/runtimes.ts` | `bun test` |
| **Add a Custom Headless Worker Driver** (e.g., internal K8s sandbox / Daytona / E2B) | Implement `WorkerDriver` in `src/factory/drivers/` (`dispatch(brief) -> WorkerResult`) and wire into `createDriver()` | `bun test tests/factory.test.ts` |
| **Add Organization-Specific Anti-Slop Rules** | Extend `SLOP_PATTERNS` / `RAW_SECRET_PATTERNS` in `src/gatekeeper.ts` and `.claude/hooks/sdd-pre-tool-use.sh` template in `src/adapters/runtimes.ts` | `bun run compile && bun test` |
| **Upgrade Pinned Upstream Skills** | Run `bun run upstream:upgrade`, inspect git diff on `skills/upstream/`, run `bun run compile && bun run check:all` | `bun run check:all` |

---

## 7. Production Readiness Checklist (Before Enabling `stack.factory: headless | all`)

- [ ] `bun run check:all` is a **required CI status check** on `main`.
- [ ] `db_inspector` MCP uses a **read-only, PII-masked** database role (verified with a negative write test).
- [ ] `pipeline_runner` targets **staging/PR schemas only**; production deploy requires CI/CD approval after Gate 6.
- [ ] `CODEOWNERS` protects `.sdd/context.yaml`, `.sdd/constitution.md`, `.sdd/upstream.yaml`, and `.sdd/specs/`.
- [ ] `factory.max_fix_cycles`, `factory.max_parallel_workers`, and `factory.budgets.per_worker_timeout_ms` are bounded.
- [ ] LLM traffic routes exclusively through your approved enterprise/VPC endpoint.
- [ ] `.sdd/audit/` and `reports/sdd-delivery-report.{md,html}` are archived as immutable CI artifacts on every PR.
