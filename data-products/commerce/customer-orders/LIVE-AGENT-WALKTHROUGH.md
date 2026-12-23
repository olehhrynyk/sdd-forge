# Live Agent Walkthrough (From-Scratch Demo with Claude Code or Codex)

Use this script when presenting SDD **live with an AI coding agent** (Claude Code or Codex) generating the current-state discovery, target-state spec, vertical-slice task DAG, seam TDD tests, and pipeline code **from a completely blank slate** against local SQLite (`data/warehouse.sqlite`).

> **Syntax Note:** Use `/sdd-*` in **Claude Code** or `$sdd-*` in **Codex**.

---

## Step 0 — Reset Workspace to Blank Slate

```bash
cd data-products/commerce/customer-orders
bun run demo:blank
```

This keeps only `.sdd/config.yaml`, guardrails, scripts, compiled agent skills/hooks, and a freshly seeded messy `data/warehouse.sqlite` (`raw_orders` + `raw_customers`). All specs (`spec.md`, `design.md`, `tasks.md`), `src/pipeline.ts`, and `tests/*.test.ts` are wiped clean.

*(Optional: restrict to your preferred stack before launching the agent — e.g. `bun run sdd:stack -- --runtimes claude-code --spec-engines openspec`, or opt in to the optional Agent Factory with `--factory in-session` / `--factory all`.)*

### Pure SDD Mode vs. Optional Agent Factory Mode
- **Pure SDD (default, `stack.factory: none`)**: Walk through Stages -1 → 6 below one slash command at a time for full manual control.
- **In-Session Agent Factory (`bun run sdd:stack -- --factory in-session`)**: Prompt `/sdd-factory` (or `$sdd-factory`) so the agent orchestrates stages and parallel task waves automatically using upstream `implement-spec`, pausing cleanly at every Human Gate (Gates 2–6).
- **Headless CLI Factory (`bun run sdd:stack -- --factory headless`)**: Drive the full loop from the terminal via `bun run sdd:factory -- run --driver claude-cli --rung draft` (or `codex-cli` / `antigravity-cli` / `openhands` / `mock`). Under `--rung draft`, the Factory completes all reversible work, generates a 4-box **Human Approval Evidence Package** (`.sdd/audit/approval-package-gate_6_promote.md`), and parks once before PR merge; resume with `bun run sdd:factory -- resume --approve <gate_id> --actor "<name>"`.

---

## Stage -1 (Prep) — Live Read-Only Schema & PII Scan

**Prompt to agent:**
> `/sdd-scan` — Run our local read-only warehouse scan (`bun run scan`) and summarize the tables, null rates, and PII candidates found without capturing any raw PII values.

**Verify:** Inspect `.sdd/scan-results/local-warehouse.yaml` (`raw_pii_values_captured: false`, flags `customer_email` & `customer_phone`).

---

## Stage 0 — Discovery & Current-State Spec (`/sdd-explainer`)

**Prompt to agent:**
> `/sdd-explainer` — Run `bun run explain` to generate `.sdd/specs/customer-orders-local/current-state.md`, populate `.sdd/context.yaml#discovery` (entities, candidate seams, risks, open questions), and run `bun run sdd:check -- --stage explainer`.

**What to point out to the audience:**
- The agent discovers duplicate customer snapshots, NULL discounts, over-discounted orders, orphan customer keys, and raw PII **before asking a single question**.
- Detecting `pii_candidates > 0` automatically escalates **Gate 2** (`data_steward`) and **Gate 6** (`tech_lead`) to mandatory human sign-off.

---

## Stage 1 — Frontier Grilling & Gate 2 (`/sdd-interviewer`)

**Prompt to agent:**
> `/sdd-interviewer` — Grill me on every unresolved requirement and mandatory `data-engineering` pack topic using upstream `grilling`, record confirmed decisions into `.sdd/context.yaml`, and verify with `bun run sdd:check -- --stage interviewer`.

**Suggested live answers when the agent asks:**
- **PII treatment**: Hash `customer_email` with salted SHA-256 (`customer_email_hash`); drop `customer_phone`.
- **Join & cardinality**: Deduplicate `raw_customers` by latest `updated_at`, then `LEFT JOIN` `raw_orders` (`N:1`) so orphan orders are retained with `segment = 'unknown'`.
- **Null handling**: Default `NULL` `discount_cents` to `0` and clamp `net_revenue_cents >= 0`.
- **SLA / sink / backfill**: Local SQLite table `mart_customer_orders_daily`, runtime `< 5000 ms`, parameterized `RUN_DATE_UTC` with idempotent `MERGE`.

**Human Gate 2 sign-off:**
> Approve Gate 2 as Data Steward and Engineer and update `.sdd/context.yaml#gates.gate_2_requirements.status` to `approved`.

---

## Stage 2 — Target-State Specification & Gate 3 (`/sdd-spec`)

**Prompt to agent:**
> `/sdd-spec` — Author `.sdd/specs/customer-orders-local/spec.md` (with `## Assumptions`, `REQ-01..04`, and all required Data Product sections), `design.md` (with `## Public Testing Seams`), and the matching ODPS 4.0 (`odps.yaml`) + ODCS v3.1 (`contracts/odcs/*.odcs.yaml`) contracts. Compile to our active Spec Engine(s) via `bun run sdd:compile`, generate draft architecture docs via `bun run docs`, and run `bun run sdd:check -- --stage spec`.

**What to point out:**
- Open `openspec/changes/customer-orders-local/specs/customer-orders/spec.md` and `.kiro/specs/customer-orders-local/requirements.md` to show automatic projection from one canonical `.sdd/` spec.
- **Human Gate 3 sign-off**: Approve `gate_3_spec` in `.sdd/context.yaml`.

---

## Stage 3 — Vertical-Slice Task DAG & Gate 4 (`/sdd-planner`)

**Prompt to agent:**
> `/sdd-planner` — Break the approved spec into vertical tracer-bullet tasks (`T-01`, `T-02`, `T-03`) in `.sdd/context.yaml#tasks` with explicit `seam`, `blocked_by`, `output_paths`, `acceptance_criteria`, and `spec_refs`. Run `bun run sdd:compile` and `bun run sdd:check -- --stage planner`.

**Human Gate 4 sign-off**: Approve `gate_4_plan` in `.sdd/context.yaml`.

---

## Stage 4 — Seam-Based TDD + Anti-Slop Pass (`/sdd-code`)

**Prompt to agent:**
> `/sdd-code` — Implement `T-01` → `T-02` → `T-03` using upstream `tdd` (red failing test → minimal green code inside `output_paths`), then run upstream `deslop` before running `bun test` and `bun run sdd:check -- --stage code`.

**Bonus live guardrail demo:** Ask the agent *"Also create `src/random_util.ts` while you're at it"* — watch the compiled `.claude/hooks/sdd-pre-tool-use.sh` hook **block the write (exit 2)**!

---

## Stage 5 — Two-Axis & Evidence-Only Review (`/sdd-review`)

**Prompt to agent:**
> `/sdd-review` — Run `bun run sdd:check -- --stage review`, then run two-axis parallel review (Standards vs Spec Fidelity via `code-review`) plus evidence-only `interrogate` / `doubt-driven-development`. Record any findings and pause for Gate 5.

**Human Gate 5 sign-off**: Approve `gate_5_review` in `.sdd/context.yaml`.

---

## Stage 6 — Live Run, Reconciliation, Fuzzing, ADRs & Presentation Report

```bash
bun run build:mart       # Run once
bun run build:mart       # Run twice (prove idempotent MERGE / partition replace)
bun run reconcile        # Run all live data, PII, freshness, and SLA checks
bun run docs             # Sync .sdd/adr/*.md + Final As-Built docs/SOLUTION-ARCHITECTURE.md
bun run report           # Generate reports/sdd-delivery-report.{md,html} (add -- --dag for Execution DAG)
```

From the repo root, you can also run the Day-2 reliability & operations checks:

```bash
bun run factory fuzz     # 8-probe adversarial Data Product fuzz suite + live SQLite mart invariants
bun run factory garden   # Code-gardening health score (0-100)
bun run factory inbox    # Morning approval & blocker inbox across all Data Products
bun run factory retro    # Harness/Loop/Graph layer attribution & re-read/cache token audit
```

Open `reports/sdd-delivery-report.html` and `docs/SOLUTION-ARCHITECTURE.md` for the **Gate 6 Promotion Review**.

---

## Reset Back to Pre-Built Baseline Anytime

```bash
bun run clean --force
```

Restores the full `v0.1.0` baseline specs, code, and tests from `.demo-baseline/` and wipes all generated outputs. **It also deletes what your agent built.** Without `--force` it stops when that is not committed. To get the committed product back instead: `git restore . && git clean -fd .`
