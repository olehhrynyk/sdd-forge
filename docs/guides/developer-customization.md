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

> **Worked Example:** Inspect [data-products/examples/retail-sales-starter/](../../data-products/examples/retail-sales-starter/) for a complete freshly-onboarded Data Product showing the canonical [`inputs/`](../../data-products/examples/retail-sales-starter/inputs/) layout (`onboard.yaml`, `requirements-brief.md`, `schemas/`, synthetic `samples/`, `README.md`), compiled pointer-first `.sdd/inputs-manifest.md`, `odps.yaml`, `contracts/odcs/`, `ONBOARDING.md`, and compiled projections for Claude Code, Codex, and Antigravity.
>
> **Inputs Provenance & Hygiene Guardrails:**
> - **Pointer-First Progressive Disclosure:** `bun run compile` builds `.sdd/inputs-manifest.md` (strictly metadata-only for `inputs/samples/` and `inputs/evals/` — zero sample cell values leaked) and surfaces it across `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, and Factory worker briefs.
> - **Provenance & Drift Detection (`inputs_sha`):** Full-content SHA-256 digests of `inputs/**` are recorded in `.sdd/context.yaml#artifacts.inputs_sha`, wired into `bun run factory run -- --if-changed`, cited in Human Approval Package Box 2, and checked on Factory resume (invalidating stale Gate 1/2/3 approvals with exact changed-file diagnostics while preserving unaffected green tasks).
> - **Mechanical Hygiene (`bun src/cli.ts check --stage inputs`):** Runs at `$0.00` before Discovery and on Git index blobs during `bun run secrets:check` — blocking hardcoded secrets, inline credentials/DSNs in `inputs/*.yaml` (must use `*_env`), raw non-synthetic PII in `inputs/samples/` & `inputs/evals/`, disallowed binary blobs (`.parquet`, `.xlsx`, `.sqlite`, `.zip`), and oversized files. Live DB/warehouse connections remain single-source-of-truth in `.sdd/tools.yaml`.

### Option B: Adoption Inside an Existing Repository

You do **not** have to move your codebase into `data-products/`. [Install the CLI](../../README.md#install) and run `sdd onboard` in your repository. It adds an `.sdd/` directory next to your code:

```text
your-existing-repo/
├── .sdd/
│   ├── config.yaml        # Stack selection, governance profile, domain packs, model policy
│   ├── context.yaml       # Live state machine (stage, decisions, tasks, gates, checks)
│   ├── constitution.md    # Non-negotiable engineering & security guardrails
│   ├── truth-map.md       # Optional: authoritative screens, routes and data sources (for `sdd goal`)
│   ├── glossary.md        # Canonical domain terms (prevents naming drift)
│   └── tools.yaml         # Logical capabilities -> CLI / MCP bindings
└── (your existing src/, sql/, dbt/, tests/, etc.)
```

Then, from any folder inside your repository:

```bash
sdd stack --runtimes claude-code --spec-engines github-speckit --factory none
sdd compile
sdd reconcile --schemas
```

To use another project than the one you are in, pass `--root <dir>` or set `SDD_ROOT`. Paths in `.sdd/config.yaml` that start with `@sdd/` point into the installed framework; replace one with a path inside your repository to use your own pack or adapter.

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
  gate_overrides:
    gate_2_requirements: "human"  # Explicit per-gate override: human | auto | disabled
    gate_4_plan: "auto"
  token_budget:                   # for information in reports; limits are in dollars, see costs-and-limits.md
    amendment_max: 10000
    partial_rerun_max: 40000
    full_rerun_max: 270000
```

Domain Pack escalations (e.g., `pii_candidates > 0` → force human Data Steward sign-off at Gate 2) automatically upgrade `auto` gates to `human` whenever risk conditions trigger.

Files that decide about others, such as rules, checks and money, can always wait for a person: `factory.needs_person_paths`, see [Small Fixes](small-fixes.md#when-only-a-person-may-let-it-through).

### 3.3 Mix & Match Worker Drivers and Orchestrators

Run any combination of official CLI drivers (`claude-cli`, `codex-cli`, `antigravity-cli`, `openhands`, `mock`) via CLI flags or `.sdd/config.yaml`:

```yaml
factory:
  runner: "local"                # local (default) | kestra | symphony | all
  driver: "claude-cli"           # default authoring driver
  preset: "prod"                 # demo (fast/low effort) | prod (reasoning/high effort)
  review_every_phase: true
  qa_mode: "agent-then-human"
  vcs:
    provider: "github"           # local-git (default) | github | gitlab | disabled
    transport: "cli"             # cli | mcp
    base_branch: "main"
model_policy:                    # tool, model and effort per role: drivers-auth-and-budgets.md, section 3
  roles:
    stage_reviewer: { driver: "codex-cli" }
    reviewer_standards: { driver: "codex-cli" }
    reviewer_spec: { driver: "antigravity-cli" }
    verifier: { driver: "codex-cli" }
```

---

> **Looking for Enterprise Integrations or Operations & Troubleshooting?**
> Those sections now live in their own focused guides:
> - **[Enterprise Tool Integrations Guide](enterprise-integrations.md)** — Connecting GitHub, GitLab, Jira, Linear, Azure DevOps, Snowflake, BigQuery, Postgres, OpenMetadata, dbt, Power BI (`.pbip`/TMDL), and Slack/Teams.
> - **[Automated Operations, Audit Logs & Troubleshooting Guide](troubleshooting-and-operations.md)** — Progressive autonomy rungs, `--if-changed` scheduling, `factory inbox`, `factory doctor`, `fuzz`/`garden`/`retro`, `.sdd/audit/` anatomy, and recovery playbook.
> - **[Drivers, Auth & Budgets Guide](drivers-auth-and-budgets.md)** — Setting up all 5 CLI/HTTP drivers, cross-vendor role routing, budgets, silence watchdog, and `context_board`.

---

## 4. How to Create & Plug In a New Domain Skill Pack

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
3. Add a pack-detection eval case in [evals/cases/routing.cases.json](../../evals/cases/routing.cases.json) and run `bun run evals` to guarantee deterministic pack routing.

---

## 5. How to Plug In External / Community Skill Repositories

Instead of copy-pasting skills from GitHub (which silently drift), pin external skill repos declaratively in [`.sdd/upstream.yaml`](../../.sdd/upstream.yaml):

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

### 5.1 Product-Scoped Skills & Opt-In Skill Scout (`bun run skills`)

Need a niche stack skill (e.g., `pyiceberg-partitioning`, `dbt-snowflake-incremental`, or `powerbi-tmdl-modeling`) for **one Data Product** without polluting every other product in the monorepo? You have two complementary paths—both compile automatically into `.claude/skills/`, `.agents/skills/`, and every configured runtime for that product only:

1. **Manual Drop-In or CLI Install:**
   - Drop any `<skill-name>/SKILL.md` (or a multi-skill pack folder) into `data-products/<domain>/<product>/.sdd/skills/` and run `bun run compile`, **or** install with safety scanning + SHA-256 pinning via CLI:
     ```bash
     bun run skills list                                  # Inspect active core, pack, upstream, and product skills
     bun run skills add ./path/to/my-skill-or-pack        # Safety-scan, SHA-pin in .sdd/skills-lock.json, and compile
     bun run skills add anthropics/skills/skills/pdf      # Install directly from an allowlisted GitHub repo
     bun run skills check                                 # Verify SHA-256 lockfile integrity of product skills
     bun run skills promote pyiceberg-partitioning -- --pack data-engineering  # Promote a proven skill to the shared framework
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
     bun run skills scout -- --apply          # Install allowlisted matches, SHA-pin, and compile projections
     ```
   - **Built-in guardrails:** Every candidate goes through a `$0.00` static safety scanner (blocks prompt-injection overrides, gate bypasses, `curl | sh`, and secret exfiltration) and an overlap deduplicator (skips skills already covered by core/pack/upstream skills). Candidates from non-allowlisted sources are **never** auto-installed; Skill Scout writes `.sdd/audit/skill-scout-proposal.md` for explicit human review.

---

## 6. Extending Core Framework Plugins (Code-Level Extension Points)

When config and Domain Packs aren't enough, SDD Forge exposes clean, zero-dependency TypeScript extension seams:

| What You Want to Add | Where to Add It | Contract / Pattern |
|---|---|---|
| **New Agent Runtime** (e.g. Windsurf) | 1. Add `adapters/runtimes/<id>.yaml`: copy `cursor.yaml` for a tool that reads `AGENTS.md` and `.agents/skills/`, `codex.yaml` for one that needs files of its own<br>2. Add `<id>` to `RuntimeId` in [src/types.ts](../../src/types.ts), [schemas/config.schema.json](../../schemas/config.schema.json) and `SHARED_RUNTIMES` in [src/onboard.ts](../../src/onboard.ts)<br>3. Only for files of its own: emitters in [src/adapters/runtimes.ts](../../src/adapters/runtimes.ts) | Must emit instruction file, skills directory, and `GENERATED BY sdd-framework` header so `compile --check` enforces drift-free builds. |
| **New Spec Engine** | 1. Add `adapters/spec-engines/<id>.yaml`<br>2. Implement emitter + checkbox parser in [src/adapters/spec-engines.ts](../../src/adapters/spec-engines.ts) | Canonical `.sdd/` remains primary; checkbox sync updates `.sdd/context.yaml#tasks`. |
| **New Factory Worker Driver** | 1. Add `<id>` to `FactoryDriverId` in [src/types.ts](../../src/types.ts)<br>2. Implement `WorkerDriver` (`dispatch(brief)`) in [src/factory/drivers/index.ts](../../src/factory/drivers/index.ts)<br>3. Add models in [src/models.ts](../../src/models.ts) & prices in [src/cost-tracker.ts](../../src/cost-tracker.ts) | Always invoke the official, unmodified CLI/SDK, honor `accessMode` (`readonly` / `verify` / `edit`), parse structured JSON verdicts, and classify infra errors via `classifyWorkerFailure()`. |
| **New Orchestrator Runner** (e.g. Airflow, Temporal, GitHub Actions) | Add generator in [src/adapters/factory-runners.ts](../../src/adapters/factory-runners.ts) | Emit thin workflow YAML that shells out to atomic `bun src/cli.ts` commands so zero governance logic is duplicated in the runner. |
| **New VCS / PR Adapter** | Extend [src/factory/vcs/index.ts](../../src/factory/vcs/index.ts) or point `factory.vcs.mcp_command` at your external MCP server | Support idempotent `actionId`s (`ensurePr`, `commitStage`, `postComment`, `recordApproval`, `mergePr`). |

See **[docs/framework/03-pluggability-and-adapters.md](../framework/03-pluggability-and-adapters.md)** for the full formal interface schemas.

---

## 7. Adding Custom Mechanical Checks, Fuzz Probes & Evals

SDD Forge follows **"Mechanical Guardrails Before LLM Judgment"**: any recurring defect caught in review or `bun run factory retro` should be codified into a `$0.00` deterministic check so it can never recur.

1. **Stage Gatekeeper & Configurable ETL / AI Static Rules:**
   - [src/gatekeeper.ts](../../src/gatekeeper.ts) runs [src/sql-check.ts](../../src/sql-check.ts), [src/etl-check.ts](../../src/etl-check.ts) (OSS tool-first: `ruff`, `sqlfluff`, `semgrep` + configurable zero-dep fallback), and [src/ai-check.ts](../../src/ai-check.ts) (PII-to-LLM, unsafe `eval`/SQL on LLM outputs, unbounded LLM loops, floating models, embedding dims + OSS AI tool detection).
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
       comments:                       # Optional diff-scoped code comment policy (Lauren Tan "url_only" discipline)
         mode: "url_only"              # off (default) | url_only | forbid
         severity: "warn"              # warn (default) | error
         scope: "diff"                 # diff (git added lines + new files) | file
         allow: ["url", "shebang", "license", "pragma", "doc_block"]
       pr_size:                        # Optional small-PR & per-task diff budget (halves on NO_UNDO / trust demotion)
         mode: "warn"                  # off | warn (default) | error
         max_changed_files: 20
         max_changed_lines: 400
         per_task_max_lines: 150
         halve_on_no_undo: true
     ```
   - To require positive proof before unattended autonomy (*"prove it before you trust it"*), set `factory.trust_calibration.min_clean_merges_for_autonomy: 3` (default `0`). For legitimately large cohesive slices, add `size_exception: "reason"` to a task in `.sdd/context.yaml` so the waiver stays visible in PR review.
2. **Strongly Typed Schema Validation & ODCS Reconciliation (`bun run reconcile`):**
   - [src/typed-validator.ts](../../src/typed-validator.ts) recursively validates `.sdd/*.yaml` files against `schemas/*.schema.json` with exact JSON-path error diagnostics.
   - [src/typed-reconciler.ts](../../src/typed-reconciler.ts) reads `contracts/odcs/*.odcs.yaml` and verifies live SQLite tables (strictly `{ readonly: true }`) or JSON records for physical-to-logical type compatibility, enforced PKs, row-level types/dates/ranges/enums, zero-PII leaks, deterministic content SHA-256 digests, and executable ODCS `quality[]` rules (`library` + read-only `sql`).
   - Run `bun run reconcile [--contract <path>] [--db <path>] [--json]` and inspect `.sdd/audit/typed-reconcile-<contractId>.json`.
   - [src/reconcile/](../../src/reconcile/) compares a source with a target. See **[data-reconciliation.md](data-reconciliation.md)**.
3. **Adversarial Fuzz Probe:** Add a probe to `runAdversarialFuzzSuite()` in [src/factory/operations.ts](../../src/factory/operations.ts) and test it in [tests/factory-operations.test.ts](../../tests/factory-operations.test.ts).
4. **Offline Routing / Guardrail Eval:** Add JSON cases to [evals/cases/](../../evals/cases/) (`routing.cases.json`, `governance-and-rationalization.cases.json`, `pressure-tests.cases.json`) or a resilience/precision-recall assertion in [evals/run-evals.ts](../../evals/run-evals.ts).
5. **Live LLM Behavioral Pressure Test (Opt-In):** Add a prompt scenario to [evals/promptfoo.yaml](../../evals/promptfoo.yaml) and run `bun run evals:live`.

See **[docs/framework/04-evaluations-and-checks.md](../framework/04-evaluations-and-checks.md)** for the full 5-Level Verification Pyramid.

### 7.1 Self-Improvement & Adversarial AI Arena Pipeline (`bun run evolve`)

SDD Forge includes an opt-in **Self-Improvement & AI Arena** engine ([src/evolve.ts](../../src/evolve.ts)) — see the dedicated **[Self-Improvement & Adversarial AI Arena Guide](self-improvement-arena.md)** for the full playbook (`evolve inbox`, `sources.yaml`, multi-Advocate panels, `--critique` subtractive mode, Flow 2 post-run improvement, and `evolve apply`/`reject`):

```bash
pbpaste | bun run evolve -- inbox add --title "Idea from X" --url "https://x.com/..." --stdin
bun run evolve scout -- --driver codex-cli --skeptic-driver claude-cli --web
bun run evolve scout -- --critique --offline --driver codex-cli --skeptic-driver claude-cli
bun run evolve from-run -- --driver claude-cli --skeptic-driver codex-cli
bun run evolve list
bun run evolve show IMP-7f3a9c2
bun run evolve apply -- IMP-7f3a9c2 --driver claude-cli --skeptic-driver codex-cli
bun run evolve reject -- IMP-7f3a9c2 --reason "Already solved by deterministic hook"
```

---

### 7.2 Working on SDD Forge with SDD Forge

The framework is a project of its own Factory. Its settings are in `.sdd/` at the root of this repository. Always name it, because without `--root .` a command works on the active data product:

```bash
bun src/cli.ts fix "evolve ab --live starts agents without an objective" --root .
bun src/cli.ts fix --approve <id> --root .     # approves exactly this change, and does not merge it
bun src/cli.ts pr merge PR-7 --root .
bun src/cli.ts factory problems --root .
```

1. **It starts from the shared checkout, on `main`, without changes to the framework.** Otherwise the changed version would build and judge itself. From a worktree, on another branch, with uncommitted changes in `src/`, `skills/`, `adapters/`, `schemas/` or `scripts/`, or with `--base` for another branch, it refuses before anything is spent.
2. **The commands that check a change come from the shared checkout,** whatever the change does to `.sdd/tools.yaml`. After a repair, the affected tests run first. Before a person is asked, everything runs once more, without anything remembered: `test_runner` and then `full_check`. What fails there is repaired like any other finding.
3. **Nothing merges by itself.** The rung is `draft`, `auto_merge_on_approve` is off, and approvals, guards, secret scanning, schemas and evals are in `needs_person_paths`.

`compile --root .` writes nothing: `AGENTS.md` and `CLAUDE.md` at the root are written by hand, and the write guard there comes from `bun run guard`.

---

## 8. Golden Rules Before Committing Customizations

1. **Never hand-edit compiled outputs** (text outside the `SDD-FORGE` markers in shared Markdown files, and your own entries in `.claude/settings.json` and `.mcp.json`, are yours) (`.claude/`, `.agents/`, `CLAUDE.md`, `AGENTS.md`, `openspec/`, `.specify/`, `.kiro/`, `.kestra/`). Edit `.sdd/` or `skills/` and run `bun run compile`.
2. **Never hand-edit `skills/upstream/`**. Update `.sdd/upstream.yaml` and run `bun run upstream:sync`.
3. **Keep skills lean (`<= 80` lines)** with concrete `## Common Rationalizations` and `## Exit Criteria`.
4. **Keep core zero-dependency** (Bun 1.3+ built-ins only in `src/` and `scripts/`).
5. **Run the full gate before every PR / push:**
   ```bash
   bun run check:all && bun run secrets:check
   ```
