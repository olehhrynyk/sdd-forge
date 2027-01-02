# Pluggable SDD & Agent Factory — Philosophy, Architecture & Methodology

This document is the canonical blueprint for the **Pluggable Spec-Driven Development (SDD) & Agent Factory Framework**: its guiding philosophy, 5-layer architecture, end-to-end delivery methodology, pluggability contracts, concurrency model, and automated governance/documentation pipeline.

---

## 1. Core Philosophy & First Principles

1. **Specs & Governance as Code; Orchestration as a Plugin**
   - The framework's real value is the **canonical `.sdd/` state machine, deterministic gatekeepers, Domain Packs, ODPS/ODCS contracts, and audit trail** — not vendor-locked orchestration boilerplate.
   - Keep a zero-dependency local Bun runner (`factory.runner: local`) as the default for instant laptop demos and CI, while compiling natively to production-grade OSS orchestrators (**Kestra**, **OpenAI Symphony**) and sandboxed harnesses (**OpenHands**, **Claude Code**, **Codex**, **Google Antigravity CLI**).
2. **Mechanical Guardrails Before LLM Judgment; LLM Judgment Before Human Interruption**
   - Deterministic scripts (`sdd check --stage ...`, `PreToolUse` hooks, SQL/DDL static checks, ODPS / ODCS validators, SHA-256 upstream lock checks) catch structural, PII, secret, and drift errors for **$0.00** before spending LLM tokens or pausing a human reviewer.
3. **Separation of Powers (Cross-Driver Independence)**
   - The agent that authors a spec or code slice should never be the sole judge of its own work. Independent **read-only reviewers** (`stage_reviewer`, `reviewer_standards`, `reviewer_spec`) and **verification-only Stage 6 verifiers** (`verifier`) can run on a completely different model/driver (e.g., `claude-cli` authoring + `codex-cli`, `antigravity-cli`, or `openhands` auditing) with structured JSON verdicts.
4. **Sparse Context Pointers & Task-Scoped Slicing**
   - Never stuff entire specs or repositories into worker prompts. Workers receive sparse pointers into `.sdd/context.yaml`, task-scoped `REQ-*` spec slices (`src/spec-slicer.ts`, >70% token reduction on large specs), and structural navigation via a pluggable **Data Product Context Graph MCP** (`codegraph` default, `graphify`, or bundled zero-dep `builtin`).
5. **Zero-Trust PII & Secret Hygiene by Construction**
   - Discovery and scanning run through read-only connections / `sqlite_readonly_mcp` that mechanically block `SELECT *` on PII tables and raw PII projections. Test fixtures use opaque non-PII tokens, hashing salts come exclusively from environment variables, and audit TSV rows are redacted and sanitized to single lines.
6. **Git-Native Delivery (Every Change = Branch + PR)**
   - Every initiative creates an isolated branch and Pull Request (`local-git` offline by default; `github` / `gitlab` via CLI or MCP in production). Every independent review posts a structured PR comment; every gate sign-off records a PR approval; Gate 6 promotion merges the PR after generating ADRs and the Solution Architecture Document.
7. **Hackable, Deduplicated, Pinned Craft Skills**
   - Core workflows live as small, portable `SKILL.md` files (`<= 80` lines, explicit `## Exit Criteria`). Curated upstream craft skills (`mattpocock/skills`, `pstack-claude`, `addyosmani/agent-skills`) are deduplicated and SHA-256 locked via `.upstream-lock.json` so CI rejects silent drift or local tampering.

---

## 2. Five-Layer System Architecture

```mermaid
flowchart TB
    subgraph L1 ["Layer 1: Canonical SDD Core (.sdd/ + skills/core/ + skills/upstream/)"]
        CFG[".sdd/config.yaml & .sdd/workspace.yaml\nProfile, stack, packs, presets, active Data Product"]
        CTX[".sdd/context.yaml (or .sdd/initiatives/<id>/)\nState machine, decisions, DAG, gates, reviews, PR"]
        CONST[".sdd/constitution.md + glossary.md + tools.yaml\nImmutable guardrails, domain terms, MCP map"]
        SKILLS["12 Core Skills (sdd-start..sdd-docs, sdd-factory)\n+ 10 Curated Pinned Upstream Skills (SHA-256 locked)"]
        SPEC_IR[".sdd/specs/<initiative>/\nCanonical spec.md, design.md, tasks.md, current-state.md"]
    end

    subgraph L2 ["Layer 2: Pluggable Domain Packs (skills/packs/)"]
        DP_DE["data-engineering\n/sdd-scan, /sdd-reconcile, PII/MERGE/null/SLA guards"]
        DP_ODPS["open-data-product\nODPS + ODCS authoring & cross-validation"]
        DP_API["backend-api\n/sdd-api-scan, /sdd-smoke-verify, OpenAPI/authz gates"]
    end

    subgraph L3 ["Layer 3: Compiler, Gatekeepers, Slicer & Docs Engine (src/)"]
        COMP["Compiler & Sync Engine\n(compile, --check drift guard, checkbox sync)"]
        GATE["Mechanical Gatekeepers\n(explainer..review + SQL/DDL + ODPS/ODCS)"]
        SLICE["Spec Slicer + Context Graph + Cost Tracker\n(REQ-* slices, codegraph/graphify/builtin, pre-flight USD)"]
        DOCS["ADR & Architecture Docs Engine\n(.sdd/adr/, docs/SOLUTION-ARCHITECTURE.md, HTML/MD reports)"]
    end

    subgraph L4 ["Layer 4: Optional Agent Factory & Pluggable Runners (src/factory/)"]
        SM["Deterministic State Machine\n(planNextFactoryAction: pure function over context.yaml)"]
        RUNNERS["Orchestrator Runners\nlocal (default) | kestra | symphony"]
        DRIVERS["Pluggable Worker Drivers\nclaude-cli | codex-cli | antigravity-cli | openhands | mock"]
        VCS["Pluggable VCS / PR Adapter\nlocal-git (default) | github | gitlab (cli or mcp)"]
    end

    subgraph L5 ["Layer 5: Generator-Owned Artifacts & Deliverables"]
        OUT_RT["Agent Runtimes\n.claude/, CLAUDE.md, .agents/, AGENTS.md, .mcp.json"]
        OUT_SE["Spec Engines\nopenspec/, .specify/, specs/, .kiro/"]
        OUT_ORCH["External Runner Exports (opt-in)\n.kestra/sdd-factory.yaml, WORKFLOW.md"]
        OUT_DOCS["Architecture & Governance Deliverables\n.sdd/adr/, docs/SOLUTION-ARCHITECTURE.md, reports/"]
    end

    L1 --> COMP
    L2 --> COMP
    L1 --> GATE
    L2 --> GATE
    L1 --> SLICE
    L1 --> DOCS
    L1 --> SM
    SM --> RUNNERS
    RUNNERS --> DRIVERS
    RUNNERS --> VCS
    GATE --> SM
    DOCS --> OUT_DOCS
    COMP --> OUT_RT
    COMP --> OUT_SE
    COMP --> OUT_ORCH
```

### Key Architectural Boundary: Pure SDD vs. Full Agent Factory
- **Pure SDD (`stack.factory: none`)**: Use Layers 1–3 + 5 only. Developers drive `/sdd-start` → `/sdd-explainer` → `/sdd-interviewer` → `/sdd-spec` → `/sdd-planner` → `/sdd-code` → `/sdd-review` → `/sdd-verify` → `/sdd-docs` interactively in Claude Code or Codex, with full mechanical checks and zero factory overhead.
- **Agent Factory (`stack.factory: headless | in-session | all`)**: Opt into Layer 4 to execute the exact same canonical `.sdd/` state machine autonomously or with supervised human gates — locally (`runner: local`) or in production (`runner: kestra` + `--driver openhands`).

---

## 3. End-to-End Methodology

```mermaid
flowchart TD
    USER(["User / Issue / Webhook"])

    subgraph S0 ["STAGE 0 — PREP & DISCOVERY"]
        SCAN["Prep Hook (/sdd-scan)\nRead-only metadata & PII candidate scan"]
        EXPLAIN["Stage 0b (/sdd-explainer)\nEntities, seams, risks, freshness & current-state.md"]
        REV0["Check + Cross-Driver Phase Review\n(optional --review-phases)"]
        G1{{"Gate 1: Discovery Approval"}}
    end

    subgraph S1 ["STAGE 1 — REQUIREMENTS & TWO-STEP Q&A"]
        INT["Interviewer (/sdd-interviewer)\nGenerate prioritized open questions (OQ-*)"]
        QA{"qa_mode?"}
        HQA["Human Answers\n(CLI factory answer / Kestra Pause form)"]
        AQA["Cross-Driver Answerer Agent\nProposes constitution-compliant decisions (D-*)"]
        REV1["Check + Cross-Driver Phase Review"]
        G2{{"Gate 2: Requirements & PII Steward Sign-Off"}}
    end

    subgraph S2 ["STAGE 2 — SPECIFICATION & CONTRACTS"]
        SPEC["Spec Author (/sdd-spec)\nAssumptions, REQ-*, seams, design.md\n+ ODPS & ODCS + auto-recompile"]
        REV2["Check + Cross-Driver Phase Review"]
        G3{{"Gate 3: Spec & Contract Approval"}}
    end

    subgraph S3 ["STAGE 3 — VERTICAL-SLICE DAG PLANNING"]
        PLAN["Planner (/sdd-planner)\nAcyclic task DAG (T-*), output_paths,\nacceptance_criteria, REQ-* traceability + auto-recompile"]
        REV3["Check + Cross-Driver Phase Review"]
        G4{{"Gate 4: Plan & Budget Approval"}}
    end

    subgraph S4 ["STAGE 4 — PARALLEL WORKTREE TDD"]
        WAVE["Parallel Wave Fan-Out\nIsolated git worktree per task + Spec Slicer\n+ PreToolUse output_paths/PII/secret hook"]
        WREV["Per-Wave Read-Only Review + Bounded Wave Fix"]
        CHK4["Check Stage 4 (code)"]
    end

    subgraph S5 ["STAGE 5 — CONVERGENT TWO-AXIS REVIEW"]
        REV5["Parallel Read-Only Audit\nAxis A: Standards/SQL/PII || Axis B: Spec Fidelity\nCycle 1: Exhaustive | Cycle >1: Regressions only"]
        FIX5["Bounded Repo-Wide Fix Cycle\n(max_fix_cycles circuit breaker)"]
        G5{{"Gate 5: Review Approval"}}
    end

    subgraph S6 ["STAGE 6 — VERIFY, DOCS & PR MERGE"]
        VER["Independent Verifier (accessMode=verify)\nTests, build, 6-check /sdd-reconcile, audit TSV"]
        G6{{"Gate 6: Promote Approval"}}
        ARCH["Auto-Sync ADRs (.sdd/adr/)\n+ docs/SOLUTION-ARCHITECTURE.md + Reports"]
        MERGE(["Merge PR into Base Branch"])
    end

    USER --> SCAN --> EXPLAIN --> REV0 --> G1
    G1 --> INT --> QA
    QA -->|human| HQA --> REV1
    QA -->|agent-then-human| AQA --> REV1
    QA -->|direct| REV1
    REV1 --> G2 --> SPEC --> REV2 --> G3 --> PLAN --> REV3 --> G4
    G4 --> WAVE --> WREV --> CHK4 --> REV5
    REV5 -->|blocking issues| FIX5 --> REV5
    REV5 -->|0 blocking| G5 --> VER --> G6 --> ARCH --> MERGE
```

### Three Factory Operating Modes
| Mode | Flags / Config | How Human Involvement Works |
|---|---|---|
| **Interactive Pure SDD** | `stack.factory: none` | Developer invokes `/sdd-*` skills directly in Claude Code or Codex; mechanical checks enforce every boundary. |
| **Supervised Factory** | `factory run --review-phases --qa-mode human \| agent-then-human` | Agents author & cross-review each stage, pausing at active human gates (`gate_1..gate_6`) via CLI `factory resume` or Kestra UI `Pause` forms. |
| **Autonomous Zero-Human** | `factory run --autonomous --review-phases --qa-mode agent-then-human` | Cross-driver agents author, answer, review, fix, and verify end-to-end; gates auto-approve *only* after mechanical gatekeepers and independent reviewers pass (every auto-approval is logged in the audit TSV and PR ledger). |

### Execution Presets & Pre-Flight Cost Control
- **`--preset demo`** (`config.demo.yaml`): Balanced models (`sonnet` / `gpt-6.2-sol`) with `low` reasoning effort and `600s` per-worker timeout (~4x faster & lower cost, identical mechanical checks).
- **`--preset prod`** (`config.prod.yaml`): Reasoning-tier models (`opus` / `gpt-6.2-sol`) with `high` reasoning effort, `900s` timeout, and strict human-in-the-loop gates.
- **Estimate and limit** ([guide](../guides/costs-and-limits.md)): every `factory run` / `resume` / `fix` (and `bun run estimate`) shows what is left to pay for as a range and the limit that applies, and asks `[y/N]` unless `--yes` / `SDD_AUTO_APPROVE=1` is set. `src/spend/plan.ts` walks `planNextFactoryAction()`, so an estimate cannot miss a role; `src/spend/estimate.ts` simulates the run from measured calls; `src/spend/meter.ts` and `ledger.ts` record every agent call.

---

## 4. Pluggability Matrix (7 Orthogonal Axes)

| Axis | Default | Supported Plugins | Configured Via |
|---|---|---|---|
| **Agent Runtimes** | `all` (`claude-code`, `codex`) | Claude Code, OpenAI Codex *(extensible via `adapters/runtimes/*.yaml`)* | `stack.runtimes`, `adapters.runtimes` |
| **Spec Engines** | `all` (`openspec`, `github-speckit`, `kiro`) | Native `.sdd/`, OpenSpec, GitHub Spec Kit, Kiro | `stack.spec_engines`, `adapters.spec_engine` |
| **Domain Packs** | `data-engineering` | `data-engineering`, `open-data-product` (ODPS + ODCS), `backend-api` | `domain_packs` in `.sdd/config.yaml` |
| **Worker Drivers** | `mock` *(CLI override per role)* | `claude-cli`, `codex-cli`, `antigravity-cli` (official unmodified `agy -p` CLI, `--sandbox` for readonly/verify), `openhands` (HTTP Agent Server or headless CLI, any LiteLLM/Ollama model), `mock` | `factory.driver`, `factory.role_drivers`, `--driver`, `--reviewer-driver`, `--answerer-driver`, `--verifier-driver` |
| **Orchestrator Runners** | **`local`** *(zero Docker)* | `local` (built-in Bun loop), `kestra` (`.kestra/sdd-factory.yaml` + `infra/kestra-openhands/`), `symphony` (`WORKFLOW.md`), `all` | `factory.runner`, `--factory-runner` |
| **VCS / Pull Requests** | `local-git` (`cli`) | `local-git`, `github`, `gitlab`, `disabled` over `cli` or `mcp` (`git-pr-mcp.ts` / external MCP) | `factory.vcs`, `--vcs`, `--vcs-transport` |
| **Context Graph** | `codegraph` *(auto-fallback `builtin`)* | `codegraph`, `graphify`, `builtin` (bundled `context-graph-mcp.ts`), `none` | `context_graph.provider`, `--context-graph` |

---

## 5. Governance Profiles, Dynamic Escalations & Convergent Review

### Governance Profiles
| Gate / Check | `strict` (Regulated / Data Products) | `balanced` (Default Production SWE) | `fast` (Prototypes / Small Changes) |
|---|---|---|---|
| **Deterministic `/sdd-check <stage>`** | Mandatory blocking | Mandatory blocking | Mandatory blocking |
| **Gate 0: Capability Map** *(multi-module)* | Human | Human | Auto-pass |
| **Gate 1: Discovery** *(when `--review-phases`)* | Human | Human / Auto | Auto-pass |
| **Gate 2: Requirements & Compliance** | Human *(Data Steward + Eng)* | Auto if 0 open questions | Auto-pass |
| **Gate 3: Specification & Contracts** | Human | Human | Auto-pass |
| **Gate 4: Task DAG & Budget** | Human | Auto if DAG valid | Auto-pass |
| **Gate 5: Two-Axis Review** | Human | Human | Auto if 0 blocking |
| **Gate 6: Runtime Verify & Promote** | Human | Human | Auto if checks pass |

### Dynamic Domain-Pack Escalations
Domain packs automatically promote gates from `auto` to `human` and attach required approver roles when risk triggers fire:
- `pii_candidates > 0` → escalates `gate_2_requirements` (`data_steward` + `engineer`) and `gate_6_promote` (`tech_lead`).
- `public_visibility == true` → escalates `gate_2_requirements` (`data_product_owner` + `legal_counsel`) and `gate_6_promote` (`data_product_owner`).
- `breaking_contract_change == true` → escalates `gate_3_spec` (`data_product_owner`).

The triggers read `discovery` in `.sdd/context.yaml` ([src/discovery.ts](../../src/discovery.ts)): the fields of its objects, such as `pii_candidates`, and lines of text, such as `raw_customers (PII: customer_email)`. A text that says there is personal data without naming a column counts too: when in doubt, a person is asked.

### Convergent Two-Axis Review & Circuit Breaker
- **Axis A (Standards)** audits constitution invariants, Domain Pack checklists, SQL/data-model hygiene, PII/secret safety, and anti-slop rules.
- **Axis B (Spec Fidelity)** audits strict compliance with `REQ-*` lines and confirmed `D-*` decisions.
- **Cycle 1** performs an exhaustive single-pass audit across all `src/`, `tests/`, and `scripts/` files.
- **Fix Cycles** receive the exact numbered findings and sweep all matching occurrences repo-wide. Every repair in code, also between waves, starts with a test that fails for exactly what the finding says (`SETTLE_COMPLETELY` in `src/factory/review-rules.ts`): in a large run, 10 of 31 blocking findings were repairs that had settled only a part of an earlier one.
- **Later waves** are told the last ten findings that reviewers had in earlier waves of the same change (`listSettledFindings()`), so that a mistake is not made again in the next task.
- **Cycle > 1** performs convergent re-verification of prior blocking findings and fix regressions only (preventing infinite review scope creep), capped by `max_fix_cycles` (circuit breaker halts cleanly as `BLOCKED`).
- **Small fixes** follow the same rule from the second review on (`fixReviewTask()` in `src/fix.ts`): reviewers get the change before and after the repair and the earlier findings. New observations become warnings, which `sdd fix` lists for the person who approves. In each further review, a reviewer repeats its earlier warnings that still apply; the others are closed.
- **Phase reviews** start with the Factory's own check (`sdd check --stage ...`), also after each repair. A failed check goes back to the author without a paid review. Command and result go into `checks` and the audit trail, and to the reviewer. That record is the Factory's: reviewers are told not to hold gaps in it against the author.
- **Which inputs count** is one rule for all reviewers (`src/factory/review-rules.ts`): only those that the request, the requirements, the code or its tests show can block.
- Compiled projections (`openspec/`, `.specify/`, `.kiro/`) automatically recompile after `specification`, `planning`, and `PHASE_FIX` so reviewers never inspect stale projections.

---

## 6. Shared State, Workspace Layout & Concurrency Model

### Domain-Organized Workspace Layout
The framework root stays clean and discovers Data Products organized by domain under `data-products/<domain>/<product>/`, with `.sdd/workspace.yaml` selecting the active target (`bun run project use <path>` or `--root <path>`):

```text
sdd-experiment/
├── src/                                   # Zero-dependency Bun/TS framework core
├── skills/{core,packs,upstream}/          # Canonical & SHA-256-pinned skills
├── adapters/{interfaces,runtimes,spec-engines}/
├── infra/kestra-openhands/                # Opt-in self-hosted Kestra + OpenHands Docker stack
├── scripts/mcp/                           # Bundled zero-dep MCP servers (SQLite RO, Git/PR, Context Graph)
└── data-products/
    └── commerce/
        └── customer-orders/               # Isolated Data Product with its own .sdd/, src/, tests/, odps.yaml, docs/, reports/
```

### Canonical `.sdd/` State Files
| File | Owner | Purpose |
|---|---|---|
| `.sdd/config.yaml` | Human / CLI | Governance profile, active packs, stack selection, factory/runner/VCS/graph config, model policy. |
| `.sdd/context.yaml` | Coordinator / Agents | Live state machine: stage, discovery, decisions, spec versions, task DAG, gates, phase reviews, issues, PR pointer. |
| `.sdd/constitution.md` + `glossary.md` | Tech Lead | Immutable invariants and domain vocabulary compiled into all agent runtimes. |
| `.sdd/truth-map.md` (optional) | Tech Lead | Which screens, routes and data sources are authoritative. Read by the agents of `sdd goal`; no agent can change it. |
| `.sdd/tools.yaml` | Environment | Abstract capability IDs mapped to MCP servers (auto-compiled into `.mcp.json`) or local scripts. |
| `.sdd/specs/<id>/{spec,design,tasks}.md` | Stage 2–3 | Canonical requirements (`REQ-*`), architecture design, public seams, and task DAG. |
| `.sdd/adr/NNNN-*.md` + `README.md` | Stage 1 / `sdd-docs` | MADR-style Architecture Decision Records (manual ADRs preserved verbatim; confirmed decisions auto-synced). |
| `.sdd/audit/<id>.tsv` + `factory-timeline.json` | All stages | Append-only, PII-redacted single-line evidence trail and per-step token/USD telemetry. |

### Concurrency & Multi-Initiative Isolation
1. **Intra-Initiative Parallelism (Disjoint Worktrees + Single-Writer Coordinator)**:
   - By Stage 4, `spec.md` is locked (read-only). Concurrent tasks in a DAG wave run in isolated `git worktree` checkouts, mechanically restricted by the `PreToolUse` hook to their declared `output_paths`.
   - Only the coordinator merges finished worktrees and calls `persistContext()` once per wave/fix cycle.
2. **Multi-Initiative Parallelism (Sharded `.sdd/initiatives/<id>/`)**:
   - Independent features/PRs run conflict-free via `bun run initiative new --id <slug> --title "<title>"`, sharding `context.yaml`, `spec.md`, `design.md`, `tasks.md`, and audit timelines under `.sdd/initiatives/<id>/` with zero root merge conflicts.

---

## 7. Three-Tier Change Propagation & Token Budgets

| Tier | Semver | When to Use | Re-Entry Point | Typical Token Cost |
|---|---|---|---|---|
| **Small fix** | None | A bug or small change that one or two sentences describe | [`sdd fix`](../guides/small-fixes.md): straight to **Stage 4** with the description as the spec, then review and verification | About four agent calls |
| **Tier 1: Amendment** | `PATCH` | Localized rule tweak or bug fix affecting 1–2 tasks | Record spec delta → invalidate affected task IDs → **Stage 4 (`/sdd-code`)** with task-scoped spec slice | Lowest (`<= 10k` budget) |
| **Tier 2: Partial Re-run** | `MINOR` | New field/endpoint, changed join/null rule, updated acceptance criteria | **Stage 2 (`/sdd-spec`)** for affected section → re-plan affected DAG subgraph | Moderate (`<= 40k` budget) |
| **Tier 3: Full Re-run** | `MAJOR` | Upstream schema overhaul, new bounded context, or architectural pivot | **Stage 0 (`/sdd-scan` + `/sdd-explainer`)** → full lifecycle | Full (`<= 270k` budget) |

Spec size is mechanically guarded (`spec_max_lines` soft warning at 350 lines, `spec_hard_max_lines` hard failure at 800 lines) to prevent lost-in-the-middle degradation.

---

## 8. Automatic Documentation, ADRs & Observability

- **Living Architecture & ADR Lifecycle (`bun run docs` / `/sdd-docs` / Factory Auto-Sync)**:
  - **Stage 1 (`requirements` / Q&A / Gate 2)**: Automatically writes `.sdd/adr/NNNN-*.md` + `.sdd/adr/README.md` and backfills `decision.adr_ref` in `.sdd/context.yaml` the moment decisions are confirmed — before Spec or Code starts (manual ADRs preserved verbatim).
  - **Stage 2 (`specification` / Gate 3)**: Automatically generates `Draft (As-Designed)` **`docs/SOLUTION-ARCHITECTURE.md`** before Gate 3 review so Tech Leads review architecture before coding begins.
  - **Stage 6 (`DONE` / `bun run report`)**: Refreshes `Final (As-Built & Verified)` **`docs/SOLUTION-ARCHITECTURE.md`** with:
    1. Executive Overview & ODPS Product Identity
    2. **System Context & Data Flow Diagram** (Mermaid `flowchart LR`)
    3. **Components & Technology Stack Diagram** (Mermaid `flowchart TB` with parsed real module import edges) + **7-Layer Technology Stack & Integrations Table**
    4. Data Model, ODCS Contract & Read-Only SQLite Schema Inventory
    5. Complete ADR Log
    6. Security, Privacy & Governance Controls
    7. Operational Runbook, Verification & Cost Telemetry
    8. Artifact Links
- **Presentation & Governance Reports (`bun run report [-- --dag]`)**:
  - Produces `reports/sdd-delivery-report.md` and self-contained offline `reports/sdd-delivery-report.html` evaluating all live checks across 5 categories (Stage Gatekeepers, Framework & Integrity, ODPS & ODCS, Live Schema Conformance, Stage 6 Reconciliation) plus actual vs. estimated USD/token spend.
  - Passing `--dag` emits an opt-in **Execution DAG** (`reports/sdd-execution-dag.md` + `.html`) visualizing every executed agent, task wave, skill, and gate.

---

## 9. Harness / Loop / Graph Reliability & Operations Architecture

Beyond the 7-stage SDD workflow, the Factory enforces a production reliability architecture (`src/factory/reliability.ts` & `src/factory/operations.ts`) across four layers:

1. **Harness (Hard Mechanical Walls & Secret Safety)**:
   - **`gitleaks`-first Secret Guard (`src/secret-scanner.ts`)**: Runs on `.git/hooks/pre-commit`, `LocalGitVcsAdapter.commitStage()`, `PreToolUse` hooks, `gatekeeper.ts`, pre-merge diff-scope audits, and `bun run secrets:check`, with a zero-dependency multi-provider/PEM/DB-URL/PII fallback.
   - **Cross-Driver Mechanical Diff-Scope, Parallel Wave Collision & Read-Only Guard (`src/factory/scope-guard.ts`, IMP-011)**: Enforces `output_paths`, immutable governance files (`.sdd/config.yaml`, `.sdd/constitution.md`, `.sdd/truth-map.md`), undeclared test deletions, and pre-merge secret scanning uniformly across **all** drivers (`claude-cli`, `codex-cli`, `antigravity-cli`, `openhands`) — closing `Bash` and non-hook driver bypasses BEFORE `mergeTaskWorktree()` commits/merges. Also rejects colliding `output_paths` across sibling tasks in the same parallel wave during Stage 3 (`sdd check --stage planner`) and audits/reverts unauthorized mutations by `readonly` and `verify` workers (`factory.enforce_diff_scope`, enabled by default for live CLI drivers).
   - **Mechanical Frozen-Node Fence**: Snapshots clean passing tasks' `preserveVerified` files before every Stage 5 `RUN_FIX_CYCLE` and flags `FENCE-<cycle>` violations automatically if a fix worker mutates an already-verified file outside its target scope.
   - **Environment vs. Defect Isolation**: Classifies worker failures (`environment` | `timeout` | `defect`) so auth errors, missing binaries, and timeouts halt immediately as `ENVIRONMENT_FAILURE` without burning code-fix cycles.
2. **Loop (Converging Feedback & Explicit Terminal States)**:
   - Distinct terminal statuses: `DONE`, `NO_CHANGE`, `PAUSED_AT_GATE`, `PAUSED_FOR_ANSWERS`, `BLOCKED`, `STALLED`, `BUDGET_EXCEEDED`, `ENVIRONMENT_FAILURE`.
   - **Limit in dollars (`SpendLimit` in `src/spend/limit.ts`)**: every paid run has one, and it counts all runs of an initiative. A call starts only when its expensive case fits into what is left; parallel calls share it. Every retry after a rate limit counts and has to fit as well.
   - **Token and time limits (`evaluateRunBudget()` in `src/factory/reliability.ts`, IMP-012)**: Enforces `factory.budgets.max_tokens`, optional `enforce_tier_token_budget` (binding to `governance.token_budget` for the active `change_tier`), and `max_wall_minutes` across outer loop steps, inner per-wave `WAVE_REVIEW`/`WAVE_FIX` loops, and Stage 5 `adversarial_critic`. Emits a one-time `[BUDGET-WARN]` wrap-up signal at `warn_at_pct` (default 80%) into subsequent worker briefs and cleanly checkpoints `.sdd/context.yaml` + `factory-timeline.json` on `BUDGET_EXCEEDED` for resume with a raised `--max-cost` / `--max-tokens` cap.
   - **Stall Detection**: Tracks normalized blocking defect signatures + working-tree diff fingerprints across fix cycles and halts early as `STALLED` on zero-progress loops.
   - **Scoped `rejected_approaches` Ledger**: Records failed fix strategies per scope in `.sdd/context.yaml`, injects them into the next fix brief (`DO NOT REPEAT`), and prunes once resolved.
3. **Graph (Artifact-Bound Approvals, Incremental Invalidation & Undo-Priced Gates)**:
   - **Artifact-Hash-Bound Approvals (`artifact_sha`) & Per-REQ Incremental Invalidation (`spec_slice_sha`)**: Startup recovery-as-reconciliation cleans orphaned worktrees, invalidates gates/phase reviews whose artifacts drifted post-sign-off, and resets **only** tasks whose referenced `REQ-*` spec slice changed (plus transitive `blocked_by` dependents), preserving unaffected green tasks.
   - **Autonomy Rungs (`--rung`), Diff Undo-Cost Tiers (`NO_UNDO` / `CLEANUP_UNDO` / `ONE_CLICK_UNDO`) & Outcome-Calibrated Trust (`src/factory/trust-ledger.ts`, IMP-013)**: `investigate` (read-only), `draft` (completes all reversible work & parks once before promote/merge with a self-contained **4-box Human Approval Evidence Package** at `.sdd/audit/approval-package-<gate>.md`), `autopilot` (auto-steps down to `draft` on `NO_UNDO` diffs, `odps.status=active`, `visibility=public`, or `pii_candidates > 0`), and `full-autopilot`. Post-merge outcomes (`merged | reverted | escaped_defect | held`) are logged in `.sdd/audit/trust-outcomes.jsonl`; exceeding `factory.trust_calibration.max_revert_rate` (default 5%) or recording any `NO_UNDO` revert automatically demotes `autopilot`/`full-autopilot` -> `draft`. A change to `factory.needs_person_paths`, or one that makes a check weaker (`src/guardrails.ts`), waits for a person on every rung, and the approval counts only for exactly that change (`src/factory/merge-policy.ts`).
   - **Multi-PR Whole-Run Worktree Isolation, Slot Leases, 429 Backpressure & Verification Attestation (`src/factory/concurrency.ts`, `src/factory/dispatcher.ts`, IMP-013)**: Sharded initiatives execute Stages 0–6 inside dedicated git worktrees with atomic temp-rename persistence, locked monotonic `PR-N` allocation under `<git-common-dir>/sdd-state/`, cross-process slot leases (`max_concurrent_initiatives` released immediately on `PAUSED_AT_GATE`, `max_global_llm_workers`), shared provider `429` cooldown/jittered retry, head/base-bound `VerificationAttestation` (blocking stale commits and unapproved `NO_UNDO` auto-merges), and `provider-native` GitHub Merge Queue / GitLab Merge Train delegation.
   - **Idempotent External Commitments (`actionId`) & `$0.00` Pre-Flight Change Check (`--if-changed`)**: Deterministic VCS action keys suppress duplicate PR comments/approvals/commits across crash/resume, and `--if-changed` exits `NO_CHANGE` before any agent starts (`$0.00`) when nothing changed since the last run finished, paused or got stuck on the work itself (`needsChange` in `src/factory/problems.ts`). Stops that can pass by themselves are tried again.
4. **Operational Learning & Fleet Scale**:
   - **`bun run factory retro [-- --emit-constraints]`**: Computes Harness/Loop/Graph layer attribution, Cost per Accepted Artifact, Self-Recovery Rate, Re-Read/Cache Token Waste Audit, cross-run Schedule Health (`.sdd/audit/factory-runs.tsv`), and reviewable `.sdd/audit/postmortem-constraints.yaml` drafts (never auto-applied).
   - **`bun run factory inbox`**: Single-screen morning approval & blocker digest across all `data-products/**` and sharded initiatives.
   - **`bun run factory fuzz [-- --update-baseline|--strict]`**: 8-probe adversarial Data Product fuzz suite (including live read-only SQLite mart invariants) with automatic `REGRESSION` (blocks release) vs. `PRE_EXISTING` (queued to `.sdd/audit/fuzz-backlog.md`) triage.
   - **`bun run factory garden [-- --emit-plan|--propose-rules|--ast-grep]`**: `$0.00` code-gardening health sweep (`0–100` score) emitting isolated `--rung draft` cleanup tasks. `src/factory/garden.ts` puts it together: `dead-exports.ts` (exports that nothing uses), `garden-rules.ts` (built-in rules and `.sdd/garden-rules/*.yaml`), `garden-proposals.ts` (drafts from findings that came back), `source-files.ts` (reads no symlink and no file over 1 MiB) and `safe-write.ts` (the one way in which generated files get into a project).
   - **`sdd goal board`** (`src/goal/board.ts`): a read-only projection of all goals into `Planned`, `Building`, `Proving`, `Needs you` and `Merged`, for the person who approves. Not to be confused with `factory board`, the notebook that agents share (`src/factory/context-board.ts`).
   - **5-Tier Eval Suite (`bun run evals`, 90 evals)**: Tier 1 Routing, Tier 2 Guardrails & Governance, Tier 3 Cross-Runtime Parity, Tier 4 Upstream & Anti-Slop, and **Tier 5 Workflow Resilience**.
