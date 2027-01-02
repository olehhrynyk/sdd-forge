# SDD Forge — Pluggable SDD & Agent Factory Framework

A domain-agnostic, technology-pluggable **Spec-Driven Development (SDD)** & **Agent Factory** framework with a working **Bun/TypeScript compiler & sync CLI**, **pinned upstream craft skills**, **Harness / Loop / Graph reliability architecture**, **three reference Domain Packs (Data Engineering, Backend API, Open Data Product ODPS + ODCS)**, and a **5-tier eval & test suite (`158` tests, `96` offline evals + opt-in live Promptfoo suite)**.

---

## Install

You need [Bun](https://bun.sh) 1.3+ and Git. Then:

```bash
bun add -g github:olehhrynyk/sdd-forge

cd your-repo
sdd onboard --dry-run   # shows what would be added, writes nothing
sdd onboard
```

Then start with something small. This fixes it on its own branch with a test, two reviews and a check, and waits for your approval:

```bash
sdd fix "DATA-42: Totals are one cent off for refunds"
```

For anything larger, open your coding agent and run `/sdd-start`. It works in Claude Code, Codex and Antigravity, and [in Cursor, GitHub Copilot, Gemini CLI, OpenCode, Zed and Kiro CLI](docs/guides/onboarding-and-inputs.md#which-coding-tools-work) when you name them: `sdd onboard --runtimes claude-code,cursor`.

**Building data products?** Add the data packs: `sdd onboard --packs data-engineering,open-data-product`, or later `sdd stack --packs ...`. They bring the SQL, PII, contract (ODPS and ODCS) and reconciliation checks described below.

`sdd` works from any folder inside your repository. If the command is not found, add `~/.bun/bin` to your `PATH`. Run the install command again to update; add `#<commit>` to pin a version.

Onboarding never replaces your own `CLAUDE.md`, `AGENTS.md`, settings or MCP servers: see [what happens to files you already have](docs/guides/onboarding-and-inputs.md#what-happens-to-files-you-already-have). Everything it generates is meant to be committed. Teammates and CI [only need the `sdd` command](docs/guides/onboarding-and-inputs.md#teammates-and-ci).

> **Two ways to write the same command:** the docs use the form for working inside this repository, `bun src/cli.ts <command>` or `bun run <script> -- <options>`. With the installed CLI, write `sdd <command> <options>`, for example `sdd factory run --rung draft`.

---

## Why We Built SDD Forge

Most AI coding setups hit the same ceiling the moment they move from toy demos to production engineering — especially for **Data Products** and governed systems:

1. **Upgrading the model does not fix missing engineering systems.**
   Models propose actions; only the surrounding **Harness, Loop, and Graph** can enforce permissions, prove an output is real, isolate environment failures from code bugs, and stop blind retry loops. *"The model is rented; the harness, loops, and gates are the system you actually own."*
2. **Agent tools churn faster than production codebases.**
   Runtimes (`Claude Code`, `Codex`, `OpenHands`), spec tools (`OpenSpec`, `GitHub Spec Kit`, `Kiro`), and orchestrators (`local`, `Kestra`, `Symphony`) evolve monthly. Hard-coding team governance into one vendor's prompt files locks you in and drifts immediately. SDD Forge stores **one canonical source of truth in `.sdd/`** and compiles deterministically to whichever stack you pick — with `compile --check` drift detection.
3. **Chat transcripts are a terrible state store (and burn tokens).**
   Long-running chat agents spend 75–98% of their token budget re-reading history, forget what they already tried after compaction, and grade their own homework. SDD Forge keeps state out of chat (`.sdd/context.yaml`), spawns fresh stateless workers with task-scoped spec slices (`sliceSpecForTask`), tracks `rejected_approaches`, and routes verification to **independent cross-driver reviewers**.
4. **Prompt wishes aren't governance — Data Products have real blast radius.**
   Saying *"please don't leak PII or break idempotency"* in a prompt fails under load. SDD Forge enforces safety mechanically at **`$0.00` before LLM review**: `gitleaks`-first secret scanning, read-only SQLite MCP discovery, static SQL/DDL hygiene, ODPS + ODCS contract checks, `PreToolUse` scope walls, frozen-node fences, and `artifact_sha` / per-REQ `spec_slice_sha` staleness invalidation.
5. **Gate on the cost of undo, not model confidence.**
   Interrupting humans at every trivial step creates review fatigue; going blind full-auto ships broken schemas. Autonomy rungs (`--rung draft` / `autopilot`) and deterministic diff undo tiers (`NO_UNDO` / `CLEANUP_UNDO` / `ONE_CLICK_UNDO`) let agents finish every reversible step and park cleanly **once** with a self-contained **4-box Human Approval Evidence Package**.
6. **Compose proven craft instead of reinventing everything.**
   SDD Forge pins and SHA-256-verifies upstream engineering skills while integrating cleanly with enterprise tools (`Kestra`, `OpenHands`, `codegraph`, `gitleaks`) — yet runs locally with **zero external npm dependencies** and **zero Docker required** by default.

Synthesized from:
- **`sdd-flow-diagram.md`** — State-driven SDD lifecycle (`.sdd/context.yaml`), mandatory `/sdd-check` completeness gates, human gates, and 3-tier change propagation (Amendment / Partial Re-run / Full Re-run).
- **[mattpocock/skills](https://github.com/mattpocock/skills)** — Design-tree frontier grilling, seam-based vertical-slice TDD, parallel two-axis code review (Standards vs Spec), sparse context pointers, and `GLOSSARY.md` domain modeling.
- **[michael-denyer/pstack-claude](https://github.com/michael-denyer/pstack-claude)** — Build-time multi-runtime compilation with `--check` drift guards, per-runtime tool-mapping sheets, role-based model/effort policies, and evidence-backed adversarial verification (`deslop`, `interrogate`).
- **[addyosmani/agent-skills](https://github.com/addyosmani/agent-skills)** — Phase 0 Capability Map scope check, structured `SKILL.md` anatomy with anti-rationalization guards, fresh-context Doubt-Driven Development, deterministic lifecycle hooks, and tiered CI evals.

---

## Core Design Principles & Architectural Pillars

SDD Forge is built on **7 non-negotiable pillars** that keep it portable, auditable, and reliable from laptop demos to regulated production environments:

| Pillar | Principle | How SDD Forge Implements It |
|---|---|---|
| **1. Canonical Core, Plug-Anything Edges** | Specs and governance are your durable IP; runtimes, spec tools, LLMs, and orchestrators are swappable adapters. | One source of truth in `.sdd/` compiles deterministically to any combination of Runtimes, Spec Engines, Domain Packs, Worker Drivers (`claude-cli`, `codex-cli`, `antigravity-cli`, `openhands`, `mock`), Orchestrators (`local`, `kestra`, `symphony`), VCS (`local-git`, `github`, `gitlab`), and Context Graphs (`codegraph`, `graphify`, `builtin`) — guarded by `compile --check`. |
| **2. Mechanical Guardrails Before LLM Judgment** | Never pay an LLM (or interrupt a human) to catch defects a deterministic script can block for `$0.00`. | Stage gatekeepers (`sdd check --stage`), `gitleaks`-first secret scanning, static SQL/DDL hygiene, ODPS / ODCS schema validation, `PreToolUse` `output_paths` walls, frozen-node fences, and SHA-256 upstream lock checks run before any LLM review. |
| **3. Separation of Powers (Independent Verification)** | The agent that writes a spec or code slice must never be the sole judge of its own work. | Read-only phase reviewers (`stage_reviewer`), parallel two-axis Stage 5 reviewers (`reviewer_standards` ∥ `reviewer_spec`), and verification-only Stage 6 `verifier` workers can run on completely separate drivers/models with strict JSON verdicts. |
| **4. Harness, Loop & Graph Reliability** | Treat agent execution like a distributed system, not a chat thread. | Explicit state machine over `.sdd/context.yaml`, `artifact_sha` / per-REQ `spec_slice_sha` staleness invalidation, distinct terminal states (`STALLED`, `BUDGET_EXCEEDED`, `ENVIRONMENT_FAILURE`, `NO_CHANGE`), bounded fix-cycle circuit breakers, `rejected_approaches` memory, and idempotent VCS `actionId`s. |
| **5. Sparse Context & Cost Discipline** | Context bloat destroys both quality and budgets; workers should read only what they need. | Fresh stateless workers receive sparse pointers, task-scoped `REQ-*` spec slices (`>70%` token reduction), and structural navigation via Context Graph MCP — paired with pre-flight USD estimates, `$0.00` `--if-changed` no-op skips, and `factory retro` re-read/cache waste audits. |
| **6. Risk-Proportional Human-in-the-Loop** | Gate on the **cost of undo**, not model confidence, and make approvals fast to read. | Governance Profiles (`strict` / `balanced` / `fast`), Domain Pack risk escalations (`pii_candidates > 0` → Data Steward), Autonomy Rungs (`investigate` → `draft` → `autopilot` → `full-autopilot`), diff undo-cost classification, and self-contained **4-box Human Approval Evidence Packages**. |
| **7. Zero-Trust Security, Git-Native Delivery & Living Docs** | Every change is a branch + PR, raw PII/secrets never enter prompts or logs, and architecture docs never rot. | Read-only discovery MCPs, env-only secrets/salts, redacted single-line audit TSVs, per-initiative Git branches/PRs with review comments & merge commits, automatic ADR & Solution Architecture generation (`bun run docs`), and continuous operations (`inbox`, `fuzz`, `garden`, `retro`). |

---

## Documentation (`/docs`)

See **[docs/README.md](docs/README.md)** for the full index. Docs are split into **Framework Reference (`docs/framework/`)** and **Practical Guides (`docs/guides/`)**:

### Framework Architecture & Reference (`docs/framework/`)

| Document | What It Covers | Read This When... |
|---|---|---|
| **[docs/framework/01-reference-analysis.md](docs/framework/01-reference-analysis.md)** | Deep comparison of `sdd-flow-diagram.md`, `mattpocock/skills`, `pstack-claude`, and `addyosmani/agent-skills` | You want the design rationale and trade-offs behind each borrowed primitive |
| **[docs/framework/02-architecture.md](docs/framework/02-architecture.md)** | Canonical blueprint: philosophy, 5-layer architecture, 7-stage methodology, concurrency, ADRs, & **Harness/Loop/Graph reliability** | You want to understand how the entire framework fits together end to end |
| **[docs/framework/03-pluggability-and-adapters.md](docs/framework/03-pluggability-and-adapters.md)** | Formal adapter contracts for Runtimes, Spec Engines, and Domain Packs | You want to add a new runtime (e.g., Cursor, Gemini CLI), spec engine, or domain pack |
| **[docs/framework/04-evaluations-and-checks.md](docs/framework/04-evaluations-and-checks.md)** | Full 5-Level Verification & Eval Pyramid: static checks, 255 tests, 5-tier offline evals (96 evals + precision/recall), fuzz/garden/retro, & opt-in Promptfoo live LLM evals | You want to understand how quality, safety, and regressions are measured at every layer |
| **[docs/framework/05-concurrency-and-high-throughput-prs.md](docs/framework/05-concurrency-and-high-throughput-prs.md)** | High-throughput multi-PR concurrency architecture: whole-run initiative worktrees, cross-process slot leases, `429` backpressure, `factory batch`, head-bound verification attestation, `NO_UNDO` merge guard, provider-native merge queues, & closed-loop trust auto-demotion | You are running dozens of concurrent PRs/initiatives safely across one repo or a fleet |

### Practical Guides (`docs/guides/`)

| Guide | What It Covers | Read This When... |
|---|---|---|
| **[docs/guides/quickstart-demo.md](docs/guides/quickstart-demo.md)** | Copy-paste playbook for offline demos, live Claude/Codex/Antigravity Factory runs, cross-driver Q&A, `--rung draft`, `inbox`, `fuzz`, `garden`, & `retro` | You want to run a live demo or test every CLI workflow step by step |
| **[docs/guides/small-fixes.md](docs/guides/small-fixes.md)** | `sdd fix`: a small change with a test and two reviews, without the full pipeline | You want to fix one thing |
| **[docs/guides/working-in-parallel.md](docs/guides/working-in-parallel.md)** | A folder and a branch for every agent, Factory run and pipeline run, and how to enforce it | You run several agents at once |
| **[docs/guides/onboarding-and-inputs.md](docs/guides/onboarding-and-inputs.md)** | Declarative `bun run onboard`, canonical `inputs/` contract, mechanical PII/secret hygiene, SHA-256 provenance drift, & `.sdd/inputs-manifest.md` | You are onboarding a new Data Product or wiring `inputs/` into an existing repo |
| **[docs/guides/drivers-auth-and-budgets.md](docs/guides/drivers-auth-and-budgets.md)** | All 5 drivers (`claude-cli`, `codex-cli`, `antigravity-cli`, `openhands`, `mock`), `role_drivers`, `factory doctor` & `mcp_policy`, USD/token breakers, silence watchdog, & `context_board` | You are setting up live CLI drivers, cross-vendor reviews, budgets, or reliability controls |
| **[docs/guides/costs-and-limits.md](docs/guides/costs-and-limits.md)** | What a run will cost, what it has cost, and how to stop it in time: estimates, limits, `sdd cost`, the Spend tab |
| **[docs/guides/data-product-adoption.md](docs/guides/data-product-adoption.md)** | Zero-to-production handbook for data engineering teams (Prep → Stage 6 Reconciliation & Day-2 changes) | You are adopting SDD Forge on a real Data Product team |
| **[docs/guides/ai-data-products-and-evals.md](docs/guides/ai-data-products-and-evals.md)** | `ai-data-product` pack, `quality_checks.{ai,etl}`, PII-to-LLM blocking, `skills scout`, typed `reconcile`, & opt-in Promptfoo live evals | You are building or governing an AI/LLM Data Product |
| **[docs/guides/enterprise-integrations.md](docs/guides/enterprise-integrations.md)** | Connecting **GitHub/GitLab, Jira/Linear/ADO, Snowflake/BigQuery/Postgres, OpenMetadata/DataHub, dbt, Power BI (`.pbip`/TMDL)**, & Slack/Teams | You want to wire SDD Forge into your existing enterprise stack |
| **[docs/guides/day2-changes-and-multi-pr.md](docs/guides/day2-changes-and-multi-pr.md)** | Sharded `initiative new`, `factory batch`, morning `factory inbox` triage, merge queues, & closed-loop trust calibration (`factory outcome`) | You are running multiple concurrent PRs and Day-2 changes |
| **[docs/guides/goal-driven-development.md](docs/guides/goal-driven-development.md)** | What waits for you in `sdd goal`: the goal board, approvals of exactly one commit, recordings of browser checks | You approve plans and candidates of goals |
| **[docs/guides/troubleshooting-and-operations.md](docs/guides/troubleshooting-and-operations.md)** | Autonomy rungs, `--if-changed` scheduling, `factory inbox`/`fuzz`/`garden`/`retro`, **`.sdd/audit/` directory anatomy**, & troubleshooting playbook | You are operating scheduled runs or debugging a Factory run |
| **[docs/guides/self-improvement-arena.md](docs/guides/self-improvement-arena.md)** | Adversarial AI Arena (`bun run evolve`): `evolve inbox`, `sources.yaml`, multi-Advocate panels, Flow 2 post-run improvement, & `--critique` harness-shedding | You want to evaluate external ideas or evolve the framework safely |
| **[docs/guides/developer-customization.md](docs/guides/developer-customization.md)** | Creating custom Domain Skill Packs, pinning upstream/community skills, code-level extension points, & adding custom checks/evals | You want to build custom Domain Skill Packs or extend framework plugins |
| **[docs/guides/production-factory-deployment.md](docs/guides/production-factory-deployment.md)** | Enterprise, VPC, and air-gapped deployment, security boundaries, CI/CD, Kestra/Symphony, & governance hardening | You are deploying the Agent Factory into staging/production or air-gapped infrastructure |
| **[infra/kestra-openhands/README.md](infra/kestra-openhands/README.md)** | Optional self-hosted Docker Compose stack for Kestra + OpenHands Agent Server | You want to run the Factory on Kestra with containerized, model-agnostic OpenHands workers |
| **[data-products/commerce/customer-orders/LIVE-AGENT-WALKTHROUGH.md](data-products/commerce/customer-orders/LIVE-AGENT-WALKTHROUGH.md)** | Blank-slate interactive script for presenting live Claude Code / Codex runs against local SQLite | You are giving a live walkthrough with an interactive coding agent |
| **[data-products/commerce/customer-orders/docs/SOLUTION-ARCHITECTURE.md](data-products/commerce/customer-orders/docs/SOLUTION-ARCHITECTURE.md)** | Auto-generated As-Built Solution Architecture Doc (Mermaid Component + Data Flow diagrams, ODPS/ODCS, ADRs) | You want to see what `bun run docs` produces for a real completed Data Product |

---

## Pluggable on 7 Orthogonal Axes

| Axis | Default | Supported Targets | Defined In |
|---|---|---|---|
| **Agent Runtimes** | `all` *(the first three)* | Claude Code (`.claude/`, `CLAUDE.md`, `.mcp.json`), OpenAI Codex (`.agents/`, `AGENTS.md`), Antigravity (`.agent/`, `GEMINI.md`); on request: Cursor, GitHub Copilot, Gemini CLI, OpenCode, Zed, Kiro CLI (shared `.agents/`, `AGENTS.md`) | [adapters/runtimes/](adapters/runtimes/) & [src/adapters/runtimes.ts](src/adapters/runtimes.ts) |
| **Spec Engines** | `all` | Native `.sdd/`, OpenSpec (`openspec/`), GitHub Spec Kit (`.specify/`, `specs/`), Kiro (`.kiro/`) | [adapters/spec-engines/](adapters/spec-engines/) & [src/adapters/spec-engines.ts](src/adapters/spec-engines.ts) |
| **Domain Packs** | none in your repository; the data packs for products in this one | **Data Engineering** (`data-engineering`), **Open Data Product** (`open-data-product`, ODPS + ODCS), **AI Data Product** (`ai-data-product`), **Backend API** (`backend-api`), **DevOps Platform** (`devops-platform`) | [skills/packs/](skills/packs/) |
| **Agent Factory & Drivers** | `none` *(opt-in)* | Modes: `none` \| `in-session` \| `headless` \| `all`; Drivers: `claude-cli` \| `codex-cli` \| `antigravity-cli` \| `openhands` \| `mock` | [src/factory/](src/factory/) & [src/factory/drivers/index.ts](src/factory/drivers/index.ts) |
| **Orchestrator Runners** | **`local`** *(zero Docker)* | `local` (Bun), `kestra` (`.kestra/sdd-factory.yaml` + [infra/kestra-openhands/](infra/kestra-openhands/)), `symphony` (`WORKFLOW.md`) | [src/adapters/factory-runners.ts](src/adapters/factory-runners.ts) |
| **VCS / Pull Requests** | `local-git` (`cli`) | `local-git`, `github`, `gitlab`, `disabled` over `cli` or `mcp` | [src/factory/vcs/index.ts](src/factory/vcs/index.ts) & [scripts/mcp/git-pr-mcp.ts](scripts/mcp/git-pr-mcp.ts) |
| **Context Graph** | `codegraph` *(auto-fallback `builtin`)* | `codegraph`, `graphify`, `builtin` (zero-dep MCP), `none` | [src/context-graph.ts](src/context-graph.ts) & [scripts/mcp/context-graph-mcp.ts](scripts/mcp/context-graph-mcp.ts) |

See **[docs/framework/02-architecture.md](docs/framework/02-architecture.md)** for the full **Philosophy, Architecture & Methodology** blueprint.

Governance strictness is decoupled from workflow logic via **Governance Profiles** (`strict` | `balanced` | `fast`) in `.sdd/config.yaml` (validated by [schemas/config.schema.json](schemas/config.schema.json)), with automatic Domain Pack escalations (e.g., `pii_candidates > 0` → force human Data Steward Gate 2; `auth_boundary_changed` → force Security Reviewer Gate 5).

---

## CLI Commands

Runs directly on Bun 1.3+, without npm dependencies. Only the type check, a tool for developing SDD Forge itself, installs packages:

```bash
bun run project           # List discovered SDD projects & active target (.sdd/workspace.yaml)
bun run project use <dir> # Set active project (e.g., data-products/commerce/customer-orders) for root CLI commands
bun run onboard -- --init-template [file] # Generate a self-documented declarative onboarding manifest (templates/onboard.yaml)
bun run onboard -- --from <onboard.yaml>  # One-shot declarative onboarding (new monorepo Data Product or external --target repo), compiles all runtimes & validates schemas
bun src/cli.ts fix "<what>" [file ...]    # Small change on its own branch: implementer, two reviewers, verifier; `--approve <id>` merges it, `--no-run`/`--done` do it in your session
bun src/cli.ts pipeline ["<command>"]     # Run the pipeline in a folder of its own and keep the results on a `run/...` branch (`--from <branch>` goes on from an earlier run)
bun run initiative list   # List default + sharded parallel initiatives (.sdd/initiatives/<id>/)
bun run upstream:discover # Preview ALL newly available upstream skills across mattpocock, pstack, addyosmani
bun run upstream:sync     # Sync pinned upstream skills/hooks (respects sync_mode: curated | all in .sdd/upstream.yaml)
bun run upstream:sync:all # Fetch latest HEAD & dynamically sync ALL skills + agents from all 3 repos (collision-safe)
bun run upstream:check    # Offline SHA-256 integrity check (fails if upstream files were hand-edited)
bun run upstream:upgrade  # Upgrade pinned upstream SHAs to latest HEAD cleanly
bun run compile           # Compile active project's .sdd/ + upstream for selected stack (default: all tools)
bun run compile:check     # Fail non-zero if any generated artifact is missing, stale, or obsolete
bun run stack             # Inspect/set stack, e.g. -- --runtimes claude-code,cursor --packs data-engineering --spec-engines openspec --factory all
bun run factory status    # Inspect optional Agent Factory mode, active in-flight workers (IMP-018), & next deterministic action
bun run ui                # Read-only loopback live Factory Dashboard & Agensh-style Run Replay (`bun run factory ui [--port 4173] [--open] [--export file.html]`)
bun run qa detect         # Standalone repo-agnostic Black-Box QA (`qa detect`, `qa run`, `qa mcp`) across UI, API, Data (`sqlite|postgres|mysql|duckdb|mcp`), Semantic layers (`dbt/Cube/Cortex/model.bim`), and AI products; also shipped as drop-in `skills/standalone/black-box-qa/` (`qa:bundle`, `qa:bundle:check`)
bun run factory run -- --driver claude-cli --rung draft --yes  # Run Factory (drivers: mock | claude-cli | codex-cli | antigravity-cli | openhands; rungs: investigate | draft | autopilot | full-autopilot; --model picks models; add --if-changed for $0.00 no-op short-circuit)
bun run factory resume -- --approve <gate_id> --actor "<name>" # Resume Factory after reviewing the 4-box Approval Evidence Package
bun run factory inbox     # Multi-product morning approval & blocker digest across data-products/** & sharded initiatives (`-- --quiet`: only what waits for a person)
bun run factory fuzz      # 8-probe adversarial Data Product fuzz suite + REGRESSION vs PRE_EXISTING triage (--update-baseline | --strict)
bun run factory garden    # Structural code-gardening health audit (0-100 score) + unused exports + rules of your own in .sdd/garden-rules/ (`-- --emit-plan` for reviewable draft tasks, `-- --propose-rules` for drafts of rules)
bun src/cli.ts goal board # What waits for you in all goals: the question, what is proven, and the command for a yes (docs/guides/goal-driven-development.md)
bun run factory retro     # Operational retro: Harness/Loop/Graph layer attribution, re-read/cache token audit, schedule health (`-- --emit-constraints` for Stage 7 YAML proposals)
bun run skills list       # Product-scoped skills & opt-in Skill Scout (`skills scout [--apply]`, `skills add <path|repo/skill>`, `skills promote <name>`, `skills check`)
bun run evolve list       # Self-Improvement & AI Arena (`evolve scout [--web | --offline] [--driver a,b --skeptic-driver c]`, `evolve inbox add|list|archive`, `evolve from-run`, `evolve apply IMP-XXX`, `evolve reject IMP-XXX`)
bun run observe scan      # Check finished Claude Code sessions with three free rules: false "tests pass" claims, bypassed hooks (`observe show|label <id>`, `observe stats`); `observe on` checks every turn and Factory worker as it ends
bun run reconcile         # Strongly typed JSON Schema validation (.sdd/*.yaml) + contract-driven ODCS live SQLite reconciliation (`--json`, `--db`, `--contract`)
bun run reconcile compare # Compare a source with a target, down to the cell (SQLite). `reconcile sql`, `reladiff` and `results` for Oracle, Snowflake, PostgreSQL, MySQL and DuckDB
bun run reconcile status  # What still matches after repeated loads (`record-load`, `approve`, `switchover`), and what nobody compared (`inventory`, `lineage`, `plan`)
bun run secrets:check     # gitleaks-first staged secret scanner (plus zero-dep fallback & Git pre-commit hook)
bun src/cli.ts check --stage <inputs|explainer|interviewer|spec|planner|code|review|etl|ai> # Mechanical stage, inputs hygiene (PII/env-only/size), secret, ODPS/ODCS, SQL/DDL, ETL & AI gatekeeper
bun src/cli.ts slice --task <T-01> # Emit task-scoped REQ-* spec slice for low-token implementation
bun run sync              # Sync task checkboxes from Spec Engine tasks.md back into .sdd/context.yaml
bun run status            # Read-only observability view (pass `-- --dag` for opt-in Execution DAG MD+HTML)
bun run docs              # Sync ADRs (.sdd/adr/ + context.yaml adr_ref backfill) & generate docs/SOLUTION-ARCHITECTURE.md
bun run report            # Generate ADRs, Solution Architecture, & Markdown/HTML Delivery Reports (pass `-- --dag` for Execution DAG)
bun src/cli.ts models     # Which tool, model and effort every role runs on, and which setting decided it (docs/guides/drivers-auth-and-budgets.md)
bun run estimate          # What the rest of an initiative will cost, as a range (docs/guides/costs-and-limits.md)
bun src/cli.ts cost       # What agents have cost and where it went (`cost steps`, `cost now` for your own session)
bun run factory doctor    # $0.00 CLI driver binary/flag & .mcp.json stdio handshake preflight (--strict, --json; opt-in --preflight on factory run)
bun run factory board     # Inspect opt-in DeLM Shared Context Board (list [--all] | grep <q> | clear; configured via factory.context_board). Agents share it; for you there is `goal board`
bun run setup:check       # Check all core & optional prerequisites (bun, git, gitleaks, claude, codex, agy, openhands, codegraph, docker)
bun run validate          # Validate schemas, SKILL.md frontmatter, adapter contracts, and active project refs
bun run typecheck         # Check all TypeScript of the framework (about a second; installs its two tools the first time)
bun run test              # Run full test suite in parallel (free, about a minute: compiler, onboard, inputs hygiene/provenance/manifest, specialist lenses, devops pack, test-integrity, test_runner gate, adversarial_critic, pre-impl write fence, watchdog/context-board/harness-check, live-state & read-only replay UI, standalone black-box QA across UI/API/Data/Semantic/AI, security hardening & MCP, evolve search/inbox/feeds/critique, ODPS/ODCS, typed validation/reconcile, SQL/ETL/AI checks, secrets, drivers, reliability, multi-PR concurrency, operations, fuzz, skill scout)
bun run test:e2e          # (On demand, uses your Claude and Codex plans) End-to-end tests with real agents; without a name it only lists them (e2e/README.md)
bun run evals             # Run 5-tier offline eval suite (96 evals: routing, guardrails, parity, anti-slop, resilience & precision/recall)
bun run evals:report      # Run 5-tier evals and emit structured evals/last-report.json scorecard
bun run evals:live        # (Opt-in) Run live LLM behavioral pressure evals with Promptfoo (evals/promptfoo.yaml)
bun run check:all         # Run full CI verification pipeline (upstream:check + validate + compile:check + typecheck + test + evals)
```

---

## Try the Local Demo (`data-products/commerce/customer-orders/`)

See the full step-by-step playbook (Pure SDD + Change, Factory + Change, Human Gate resumes, Live LLM & Cost Estimates) in **[docs/guides/quickstart-demo.md](docs/guides/quickstart-demo.md)**.

Zero MCPs or cloud services required (run directly from repo root):

| Mode | Pure SDD (`factory=none`) | With Agent Factory |
|---|---|---|
| **Local Offline (No LLM, `$0.00`)** | `bun run demo:fresh` → `bun run demo:change` | `bun run demo:factory` → `bun run demo:factory:changes` |
| **Live Agent (Claude / Codex / Antigravity)** | `bun run demo:blank` + [LIVE-AGENT-WALKTHROUGH.md](data-products/commerce/customer-orders/LIVE-AGENT-WALKTHROUGH.md) | `bun run demo:blank && bun run stack -- --factory headless` → `bun run factory run -- --driver claude-cli\|codex-cli\|antigravity-cli` |

Set `CUSTOMER_EMAIL_SALT` to any value first. The demos put their own version of the product in its folder and commit nothing; [how to get the committed one back](docs/guides/quickstart-demo.md#the-demos-replace-the-product-in-your-folder).

Run `bun run demo:clean` anytime to reset back to the `v0.1.0` baseline, or `bun run report -- --dag` to generate the opt-in Execution DAG.

---

## Repository Map

```text
.
├── docs/                                # Documentation split into Framework Reference vs. Practical Guides (docs/README.md)
│   ├── README.md
│   ├── framework/
│   │   ├── 01-reference-analysis.md
│   │   ├── 02-architecture.md           # Philosophy, 5-Layer Architecture & End-to-End SDD/Factory Methodology
│   │   ├── 03-pluggability-and-adapters.md
│   │   ├── 04-evaluations-and-checks.md # 5-Level Verification Pyramid, 5-Tier Offline Evals, Fuzz/Garden, & Opt-In Promptfoo
│   │   └── 05-concurrency-and-high-throughput-prs.md # Multi-PR worktree isolation, slot leases, 429 backpressure, attestation & trust calibration
│   └── guides/                          # 13 focused playbooks (quickstart, onboarding, drivers/budgets, integrations, multi-PR, AI products, black-box QA, arena, ops/troubleshooting, customization, deployment)
│       ├── quickstart-demo.md
│       ├── working-in-parallel.md
│       ├── onboarding-and-inputs.md
│       ├── drivers-auth-and-budgets.md
│       ├── costs-and-limits.md
│       ├── data-product-adoption.md
│       ├── ai-data-products-and-evals.md
│       ├── enterprise-integrations.md
│       ├── day2-changes-and-multi-pr.md
│       ├── black-box-qa.md
│       ├── troubleshooting-and-operations.md
│       ├── self-improvement-arena.md
│       ├── developer-customization.md
│       └── production-factory-deployment.md
├── infra/kestra-openhands/              # Opt-in self-hosted Kestra + OpenHands Docker Compose stack (local stays default)
├── improvements/                        # Curated downloadable improvement specs (`proposals/`, `adopted/`, `rejected/`, `inbox/`, `sources.yaml`, `arena-runs/`)
├── schemas/                             # JSON Schemas for config, context, skills, tools and upstream; the official ODPS and ODCS schemas in official/
├── .sdd/                                # Framework-level workspace config (workspace.yaml active project + upstream.yaml pins)
├── skills/
│   ├── core/                            # 15 portable domain-agnostic SKILL.md workflows (sdd-start..sdd-docs, sdd-qa, + optional sdd-factory)
│   ├── standalone/                      # Copy-anywhere drop-in skill bundles with zero SDD dependency (`black-box-qa/`, `data-product/`, `data-reconcile/`, `agent-cost/`, `agent-observe/`), each with README and self-contained scripts/
│   ├── upstream/                        # Pinned read-only craft skills/hooks synced from mattpocock, pstack, addyosmani (SHA-256 locked)
│   └── packs/
│       ├── data-engineering/            # Pack #1: /sdd-scan, /sdd-reconcile, PII/MERGE/null-guard gates
│       ├── backend-api/                 # Pack #2: /sdd-api-scan, /sdd-smoke-verify, OpenAPI/authz/idempotency gates
│       ├── open-data-product/           # Pack #3: /sdd-odps-scan, /sdd-odps-author, /sdd-odps-verify (ODPS + ODCS)
│       ├── ai-data-product/             # Pack #4: /sdd-ai-scan, /sdd-ai-eval, PII-to-LLM/model-pinning/eval gates & Gate 6 escalation
│       └── devops-platform/             # Pack #5: /sdd-infra-scan, /sdd-deploy-verify, supply-chain/IAM/rollback gates & OSS linter discovery
├── adapters/
│   ├── interfaces/                      # Formal contracts for Runtime Adapters, Spec Engine Adapters, Domain Packs
│   ├── runtimes/                        # claude-code.yaml, codex.yaml, antigravity.yaml (GEMINI.md + .agent/)
│   └── spec-engines/                    # openspec.yaml, github-speckit.yaml, kiro.yaml
├── templates/                           # Self-documented declarative project templates (`onboard.yaml`)
├── assets/factory-ui/                   # Zero-dependency read-only Factory Live Dashboard & Run Replay frontend (`index.html`, `styles.css`, `app.js`)
├── src/                                 # Zero-dependency Bun/TS compiler, onboarder, sync, upstream, gatekeeper, secret/SQL/ETL/AI checks, slicer, DAG, live-state, UI server, reliability & operations
├── tests/                               # 56 test suites (283 tests) + tests/fixtures/starter-project/ isolated reference fixture
├── e2e/                                 # End-to-end tests with real Claude Code and Codex, on demand only (bun run test:e2e)
├── evals/                               # 5-tier offline eval suite (96 evals) + opt-in Promptfoo live LLM pressure evals (promptfoo.yaml)
├── .github/workflows/ci.yml             # Automated GitHub Actions CI (check:all, gitleaks, fuzz, garden + manual live Promptfoo dispatch)
├── data-products/
│   ├── commerce/customer-orders/        # TypeScript/Bun + SQLite Data Product (ODPS + ODCS + 26/26 delivery checks)
│   ├── examples/retail-sales-starter/   # Full declarative `bun run onboard` starter example (`inputs/{onboard.yaml,requirements-brief.md}`, `ONBOARDING.md`, `.sdd/`, ODPS/ODCS, compiled runtimes)
│   └── weather/lviv-weather-forecast/   # End-to-end Python + Open-Meteo -> Apache Iceberg -> SQLite -> HTML App (69 pytest tests, 100/100 garden)
└── scripts/validate-sdd.mjs             # Deterministic structural & frontmatter validator
```

---

## License

Licensed under the **[MIT License](LICENSE)** — free to use, modify, copy, and distribute for commercial or non-commercial purposes. Pinned third-party upstream skills under `skills/upstream/` are likewise MIT-licensed by their respective authors (see `.sdd/upstream.yaml`).
