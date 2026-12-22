# How-To Guide: Adopting & Using the Pluggable SDD Framework for Data Products

This guide walks a data engineering team from **zero to production**—covering initial repository setup, running every stage of the Data Product lifecycle (Prep through Stage 6 Reconciliation), switching between agent runtimes (**Claude Code**, **Codex**) and spec engines (**OpenSpec**, **GitHub Spec Kit**, **Kiro**), and handling Day-2 changes cleanly without burning tokens.

---

## 1. Quick-Start Adoption (5-Minute Setup)

Use this checklist to adopt the framework in an existing dbt, SQLMesh, Airflow, Spark, or lakehouse repository (or a greenfield repo).

### Step 1: Onboard Your Repository (One Command)
Instead of copying framework directories by hand, use **`bun run onboard`** to scaffold `.sdd/`, `inputs/`, `odps.yaml`, `contracts/odcs/`, and compiled runtime projections cleanly:

```bash
# Greenfield Data Product inside this monorepo:
bun run onboard -- \
  --domain commerce \
  --name customer-orders-mart \
  --title "Customer Orders Data Product" \
  --packs data-engineering,open-data-product \
  --runtimes all \
  --spec-engine openspec \
  --factory none \
  --use

# OR onboard an existing dbt/SQLMesh/Airflow/Spark repository in place (never touches existing src/ or models/):
bun run onboard -- --target /path/to/your-repo --packs data-engineering,open-data-product --install-hook
```

### Step 2: Review & Tailor `.sdd/config.yaml`
Check your generated `.sdd/config.yaml` (must include `version: "0.1.0"`) to tune governance profile, Domain Packs, runtimes (`claude-code`, `codex`, `antigravity`), and spec engine:

```yaml
version: "0.1.0"

project:
  id: "customer-orders-mart"
  name: "Customer Orders Data Product"
  type: "data-product"

governance:
  # Recommended for regulated/PII data products:
  # - strict:   Human sign-off at Gates 2, 3, 4, 5, 6 (matches sdd-flow-diagram.md)
  # - balanced: Human sign-off at Spec (Gate 3), Review (Gate 5), Promote (Gate 6),
  #             AND auto-escalates Gate 2 to Data Steward whenever PII is detected!
  profile: "strict"

domain_packs:
  - id: "data-engineering"
    path: "skills/packs/data-engineering/pack.yaml"
    enabled: true
    options:
      enforce_pii_steward_gate: true
      require_idempotent_writes: true
  - id: "open-data-product"
    path: "skills/packs/open-data-product/pack.yaml"
    enabled: true

adapters:
  runtimes:
    - id: "claude-code"
      enabled: true
    - id: "codex"
      enabled: true
    - id: "antigravity"
      enabled: true
  spec_engine:
    id: "openspec"                # native-sdd | openspec | github-speckit | kiro
    sync_mode: "canonical-primary" # or engine-primary if editing OpenSpec/Kiro/SpecKit directly
    emit_also: ["github-speckit", "kiro"]
```

### Step 3: Bind Read-Only Warehouse & Pipeline Tools in `.sdd/tools.yaml`
Map logical tool capabilities so skills stay portable across environments. For `kind: "mcp"`, always include `command:`, `args:`, and `env:` (with `${ENV_VAR}` secret placeholders) so `bun run compile` emits `.mcp.json` cleanly (see **[Enterprise Tool Integrations](enterprise-integrations.md)** for full Snowflake/BigQuery/Postgres/Databricks configs):

```yaml
version: "0.1.0"

capabilities:
  db_inspector:
    kind: "mcp"                    # Read-only warehouse MCP compiled into .mcp.json
    server_name: "snowflake_readonly"
    description: "Read-only warehouse schema/metadata inspector & aggregate reconciliation"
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
    read_only: true                # Required! Never grant write access to /sdd-scan
    stages: ["prep", "discovery", "runtime_verify"]
  pipeline_runner:
    kind: "cli"
    command: "dbt build --select state:modified+"
    stages: ["runtime_verify"]
  test_runner:
    kind: "cli"
    command: "dbt test --select state:modified+"
    stages: ["implementation", "validation"]
  secret_scanner:
    kind: "cli"
    command: "gitleaks detect --no-git --source ."
    stages: ["validation"]
```

### Step 4: Customize Guardrails & Vocabulary
1. Edit `.sdd/constitution.md` in your Data Product (see example: [customer-orders/.sdd/constitution.md](../../data-products/commerce/customer-orders/.sdd/constitution.md)) with warehouse-specific non-negotiables (e.g., *"All mart tables must partition by `*_date_utc`"*, *"Salted SHA-256 via KMS secret for email hashing"*).
2. Edit `.sdd/glossary.md` in your Data Product (see example: [customer-orders/.sdd/glossary.md](../../data-products/commerce/customer-orders/.sdd/glossary.md)) with canonical business terms (e.g., exact definition of *Net Revenue*, *Active Customer*, *Order Grain*) so specs, SQL models, and tests never drift in terminology.

### Step 5: Compile Native Adapters & Verify CI Gates
Run the build-time compiler to emit native files for Claude Code, Codex, and your configured Spec Engine(s):

```bash
bun run compile       # Emits CLAUDE.md, .claude/, AGENTS.md, .agents/, openspec/, .specify/, .kiro/
bun run check:all     # Validates schemas, frontmatter, compiled freshness, tests, and evals
```

> **Tip (Multi-Agent Teams):** Commit `.sdd/` and compiled adapter files together, and add `bun run compile:check` to CI so no teammate accidentally edits the generated block in `CLAUDE.md` or `AGENTS.md` instead of `.sdd/`. Text outside the `SDD-FORGE` markers is theirs to change.

---

## 2. End-to-End Walkthrough: Developing a Data Product

Below is the exact stage-by-stage workflow for building a data product (using our sample **`mart.customer_orders_daily`** product).

> **Runtime Command Syntax:** Use `/sdd-*` in **Claude Code** or `$sdd-*` in **Codex**. Every stage reads and writes the exact same `.sdd/context.yaml`, so you can freely switch runtimes between stages.

```
Optional Prep     Stage 0            Stage 1                Stage 2             Stage 3
/sdd-scan   ──▶  /sdd-start    ──▶  /sdd-interviewer  ──▶  /sdd-spec     ──▶  /sdd-planner
                 /sdd-explainer     /sdd-check             /sdd-check         /sdd-check
                 /sdd-check         👤 GATE 2 (PII/SLA)    👤 GATE 3 (Spec)   👤 GATE 4 (DAG)
                                                                                     │
Stage 6 (Promote)                  Stage 5 (Review)            Stage 4 (Build)       ▼
👤 GATE 6 ◀── /sdd-reconcile  ◀──  👤 GATE 5 ◀── /sdd-review ◀── /sdd-check ◀── /sdd-code
              (/sdd-verify)        (2-Axis + Doubt)            (TDD + MERGE)
```

---

### Optional Prep — Live Schema & PII Scan (`/sdd-scan`)
When building against a live warehouse or upstream API:
1. Run `/sdd-scan` (or `$sdd-scan`).
2. The agent invokes read-only `tool:db_inspector` to capture table schemas, column types, null rates, partition keys, freshness timestamps, and heuristic **PII candidate flags** (`customer_email`, `customer_phone`).
3. Outputs are written to `.sdd/scan-results/<source>.yaml` and registered in `.sdd/context.yaml#artifacts.scan_results`.
4. **Safety Rule:** Raw row values containing PII are **never** written to `.sdd/scan-results/`.

---

### Stage 0 — Discovery & Scope (`/sdd-start` → `/sdd-explainer`)
1. Run `/sdd-start`:
   - Detects `data-product` signals (`dbt_project.yml`, `*.sql`, `dags/`), activates the `data-engineering` pack, and initializes `.sdd/context.yaml`.
   - **Phase 0 Capability Map Check:** If your request bundles multiple independent data products (e.g., `orders-mart`, `churn-features`, `finance-recon`), `/sdd-start` pauses at **Gate 0** with a small module table + dependency order so you build one clean spec per product instead of one monolith. For a single data product, Gate 0 is skipped automatically.
2. Run `/sdd-explainer`:
   - Reads existing SQL models, dbt configs, and `.sdd/scan-results/*.yaml`.
   - Populates `.sdd/context.yaml#discovery` with:
     - **Entities & grain** (`raw.orders` at `order_id`, `raw.customers` at `customer_id`)
     - **PII candidates** (`customer_email`, `customer_phone`)
     - **Candidate testing seams** (`stg_customers_dedup`, `mart_customer_orders_daily`)
     - **Open questions** structured as a dependency tree (skipping anything already answered by code or scans)
   - Automatically triggers **Domain Pack Gate Escalation**: because `pii_candidates > 0`, `gate_2_requirements` (with `data_steward` + `engineer`) and `gate_6_promote` are forced to `mode: human` even if you run under `balanced` or `fast`.
3. `/sdd-check explainer` runs automatically and must return `PASS` before Stage 1.

---

### Stage 1 — Requirements & Frontier Grilling (`/sdd-interviewer` → Gate 2)
1. Run `/sdd-interviewer`:
   - Reads `.sdd/context.yaml#decisions` first so already-confirmed decisions are **never re-asked**.
   - Walks the **frontier** of unresolved questions and mandatory `data-engineering` topics:
     - `pii_classification_and_treatment` (mask, salted hash, tokenize, or drop?)
     - `join_types_and_cardinality` (`LEFT JOIN` vs `INNER JOIN`, deduplication rule for `N:1`)
     - `null_handling_rules` (`COALESCE` defaults, `NULLIF` zero-division guards, quarantine rules)
     - `freshness_and_latency_sla` (e.g., `< 60 min` after `02:00 UTC`)
     - `output_sink_and_partitioning` (table name, `order_date_utc` partition key)
     - `schedule_and_backfill_strategy` (parameterized `run_date_utc`, idempotent replay window)
   - Records every settled answer into `.sdd/context.yaml#decisions` with `status: confirmed`.
2. `/sdd-check interviewer` verifies zero open blocking questions remain.
3. **👤 Gate 2 (Hard Stop in `strict` or whenever PII detected):**
   - **Data Steward** approves PII treatments; **Engineer** confirms SLA, join semantics, and backfill strategy.
   - In **Headless Factory mode**, approve and resume in one CLI command:
     ```bash
     bun run factory resume -- --approve gate_2_requirements --actor "data_steward" --yes
     ```
   - In **Pure SDD mode**, record the sign-off in `.sdd/context.yaml#gates.gate_2_requirements` (`status: approved`, with `approvers: [{ actor: "data_steward", role: "data_steward", at: "<ISO-8601>" }]`). If corrections are needed, loop back to `/sdd-interviewer`.

---

### Stage 2 — Specification (`/sdd-spec` → Gate 3)
1. Run `/sdd-spec`:
   - Synthesizes confirmed decisions from `.sdd/context.yaml` (no re-interviewing).
   - Lists explicit **Assumptions** at the top of `.sdd/specs/<initiative>/spec.md`.
   - Locks **Public Testing Seams** in `.sdd/specs/<initiative>/design.md` (what each seam catches and misses).
   - Includes all required Data Product sections: *Entities & Grain*, *Transformations & Join Semantics*, *Data Quality Rules*, *PII Treatments*, *SLA & Schedule*, and *Warnings*.
2. Run `bun run compile` to project the canonical spec into your configured Spec Engine(s):
   - **OpenSpec**: `openspec/changes/<id>/proposal.md` + `ADDED Requirements` delta spec with `GIVEN/WHEN/THEN`.
   - **GitHub Spec Kit**: tech-agnostic `specs/<id>/spec.md` + technical `specs/<id>/plan.md`.
   - **Kiro**: EARS-formatted `.kiro/specs/<id>/requirements.md` + `design.md`.
3. `/sdd-check spec` runs; if PII or schema migration triggers apply, a fresh-context **Doubt-Driven adversarial pass** stress-tests the spec for hidden edge cases.
4. **👤 Gate 3:** Tech Lead reviews `spec.md` & seams and marks `gate_3_spec: approved`.

---

### Stage 3 — Vertical-Slice Planning (`/sdd-planner` → Gate 4)
1. Run `/sdd-planner`:
   - Decomposes the spec into an **acyclic DAG of vertical tracer-bullet slices**—never horizontal *"build all SQL first, write all tests last"* tasks.
   - Example DAG in `.sdd/context.yaml#tasks`:
     - `T-01`: Build `stg_customers_dedup` + PII hashing + seam unit test (`blocked_by: []`)
     - `T-02`: Build idempotent `mart_customer_orders_daily` `MERGE` + null guards + double-run idempotency test (`blocked_by: ["T-01"]`)
     - `T-03`: Add data quality & PII-leak reconciliation assertions (`blocked_by: ["T-02"]`)
   - Assigns explicit `output_paths`, `seam`, `acceptance_criteria`, and `spec_refs` to every task.
2. Run `bun run compile` so Kiro wave groups (`.kiro/specs/<id>/tasks.md`), OpenSpec `tasks.md`, and Spec Kit `tasks.md` stay synchronized.
3. `/sdd-check planner` verifies the DAG is strictly acyclic and covers 100% of spec requirements.
4. **👤 Gate 4:** Tech Lead approves the task DAG and token/compute budget (`gate_4_plan: approved`).

---

### Stage 4 — Implementation (`/sdd-code` → `/sdd-check code`)
1. Run `/sdd-code`:
   - Inspects `.sdd/context.yaml#tasks` and picks only tasks on the **ready frontier** (all `blocked_by` tasks are `done`).
   - Loads `skills/packs/data-engineering/checklists/data-product-gates.md` automatically.
   - Executes each slice with **seam-based TDD** (red failing test with spec-derived expected output → minimal green SQL/code within `output_paths`):
     - Enforces idempotent `MERGE` / atomic partition overwrite (never blind `INSERT` append).
     - Enforces `COALESCE` / `NULLIF` null guards and deduplicated join keys.
     - Applies confirmed salted PII hashing / exclusion before downstream tables.
     - Parameterizes dates (`run_date_utc`) so historical backfills are deterministic.
2. If teammates or Kiro/OpenSpec check off tasks directly in the Spec Engine's `tasks.md`, sync them back into `.sdd/context.yaml` with:
   ```bash
   bun run sync -- --engine openspec   # or --engine kiro | --engine github-speckit
   ```
   `sync` updates completed tasks to `done` and automatically advances newly unblocked tasks to `ready`.
3. `/sdd-check code` verifies all declared `output_paths` exist and `tool:test_runner` + `tool:linter` exit `0`.

---

### Stage 5 — Two-Axis Validation & Review (`/sdd-review` → Gate 5)
1. Run `/sdd-review`:
   - Runs deterministic static tools first (`tool:linter`, `tool:secret_scanner`).
   - Runs **two strictly independent reviewers in parallel** (findings are never merged or reranked across axes):
     - **Axis 1 — Standards Reviewer**: Audits against `.sdd/constitution.md` and `data-product-gates.md` (checks for non-idempotent writes, unguarded joins/divisions, raw PII in logs/fixtures, hardcoded credentials).
     - **Axis 2 — Spec Fidelity Reviewer**: Audits diff strictly against `spec.md` and `.sdd/context.yaml#decisions` (flags missing requirements, scope creep, or mismatched join/null logic, citing exact spec lines).
   - Runs **Doubt-Driven Adversarial Pass** when high-risk triggers (`pii_detected`, `schema_migration`) are active: strips author reasoning and demands executable evidence for every surviving finding.
2. Any `blocking` finding routes back to `/sdd-code`.
3. **👤 Gate 5:** Tech Lead approves the review report (`gate_5_review: approved`).

---

### Stage 6 — Run, Reconcile & Promote (`/sdd-verify` / `/sdd-reconcile` → Gate 6)
1. Run the pipeline in staging or CI/CD (e.g., `dbt build --select +mart_customer_orders_daily`).
2. Run `/sdd-verify` (which dispatches to the Data Engineering pack's `/sdd-reconcile`):
   - Validates **actual output data** via read-only `tool:db_inspector`:
     1. **Row counts & completeness** vs expected join/filter ratios
     2. **Duplicate grain / primary keys** (`COUNT(*) == COUNT(DISTINCT order_id)`)
     3. **PII leak scan in output** (verifies zero raw email/phone patterns in target columns)
     4. **Data quality assertions** (`NOT NULL`, `net_revenue_cents >= 0`, referential integrity)
     5. **SLA conformance** (runtime & freshness within confirmed window)
     6. **Volume anomaly detection** vs rolling historical baseline
   - Logs exact queries and observed metrics to `.sdd/audit/<initiative>.tsv`.
3. **👤 Gate 6:** Tech Lead verifies zero blocking runtime issues and promotes the Data Product to production (`stage.current: done`). If using OpenSpec, archive the completed change delta into `openspec/specs/`.

---

## 3. Day-2 Operations: 3-Tier Change Playbook

Never re-run the whole pipeline for a small change. Always pick the **cheapest valid change tier**:

| Change Tier | Typical Data Product Scenario | Re-Entry Stage | Exact Steps | Est. Token Cost |
|---|---|---|---|---|
| **Tier 1: Amendment (`PATCH`)** | Fix a null-guard edge case, adjust a column expression, or add 1 data-quality test (1–2 tasks) | **Stage 4 (`/sdd-code`)** | 1. Edit delta in `.sdd/specs/<id>/spec.md`<br>2. Bump patch in `context.yaml#spec_versions` & set affected task `status: invalidated`<br>3. Run `bun run compile`<br>4. Run `/sdd-code` → `/sdd-review` → `/sdd-reconcile` | **2–10K tokens** |
| **Tier 2: Partial Re-run (`MINOR`)** | Add a new joined dimension, add a new PII column, or change partition/SLA rules | **Stage 2 (`/sdd-spec`)** *(or Stage 1 if new PII requires Data Steward approval)* | 1. Set `initiative.change_tier: partial_rerun`<br>2. Re-run `/sdd-interviewer` (only new questions; confirmed decisions skipped)<br>3. Update affected spec section via `/sdd-spec` → re-plan affected DAG subgraph in `/sdd-planner`<br>4. Execute only affected tasks | **10–40K tokens** |
| **Tier 3: Full Re-run (`MAJOR`)** | Upstream source schema overhaul, primary grain change, or warehouse migration | **Prep / Stage 0 (`/sdd-scan` → `/sdd-explainer`)** | 1. Archive current spec snapshot<br>2. Set `initiative.change_tier: full_rerun`<br>3. Re-scan live warehouse with `/sdd-scan` and walk full lifecycle | **60–270K tokens** |

---

## 4. Anytime Observability & CI Integration

### Checking State & Handing Off Between Tools
Run anytime (read-only, zero file mutations) to see stage, governance profile, escalated gates, and the exact ready task frontier:

```bash
bun run status
```
Or ask your agent `/sdd-status` (Claude Code) / `$sdd-status` (Codex). Because all state lives in `.sdd/context.yaml`, an engineer can run `/sdd-interviewer` and `/sdd-spec` in Claude Code, commit `.sdd/`, and have a teammate (or CI job) execute `/sdd-code` in Codex with zero context loss.

### Recommended GitHub Actions CI Gate
Add a lightweight CI job to enforce schema integrity, zero drift on generated adapter files, acyclic DAGs, and eval health on every PR:

```yaml
name: SDD Governance & Adapter Check
on: [pull_request]

jobs:
  sdd-check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: oven-sh/setup-bun@v2
      - name: Run full SDD validation, drift check, tests, and evals
        run: bun run check:all
```

---

## 5. Troubleshooting Quick Reference

| Symptom | Cause | Fix |
|---|---|---|
| `bun run compile:check` fails with `[stale]` on `CLAUDE.md` or `AGENTS.md` | Text inside the `SDD-FORGE` markers was edited (text outside them is yours and never fails the check) | Move your edit outside the markers, or into `.sdd/constitution.md`, `.sdd/config.yaml`, or `skills/`, then run `bun run compile`. |
| Gate 2 stays `mode=human` even under `profile: fast` | `data-engineering` pack detected `pii_candidates > 0` | Intentional compliance escalation. Obtain Data Steward sign-off in `.sdd/context.yaml#gates.gate_2_requirements`, or confirm the column is non-PII during discovery. |
| `bun src/cli.ts check` reports `Cycle detected in task DAG` | Two tasks mutually reference each other in `blocked_by` | Break the circular dependency by extracting a shared `prefactor` root slice in `.sdd/context.yaml#tasks`. |
| Teammate checked off tasks in Kiro / OpenSpec but `/sdd-status` still shows `ready` | `.sdd/context.yaml` hasn't ingested the Spec Engine's `tasks.md` yet | Run `bun run sync -- --engine <kiro\|openspec\|github-speckit>` to pull checkbox progress into `.sdd/context.yaml`. |
