# Local Data Product SDD Demo (Zero MCP / Zero Cloud)

A completely local, self-contained runnable **Data Product** built with **Bun + built-in SQLite (`bun:sqlite`)** to demonstrate the full Pluggable SDD Framework lifecycle without any MCP servers, cloud warehouses, or external API keys.

## Demo Modes (2×2 Quick Reference)

All commands run from `data-products/commerce/customer-orders/`. Set `CUSTOMER_EMAIL_SALT` first, any value will do for the demos.

**The demos replace the files in this folder** with their own version of the product (`v0.1.0`). They stop when work that is not committed would be lost; `--force` does it anyway. To get the committed product back: `git restore . && git clean -fd .`

| Mode | Without Factory (**Pure SDD**, `factory=none`) | With Factory (**Agent Factory**) |
|---|---|---|
| **Local Offline (No LLM)** | `bun run demo:fresh` (v0.1.0 baseline)<br>`bun run demo:change` (in-place v0.1.0 → v0.1.1 amendment) | `bun run demo:factory` (blank slate → full lifecycle)<br>`bun run demo:factory:changes` (takes **current state** & implements 2 parallel changes `[T-05 \|\| T-06] -> T-07`) |
| **Live Agent (Claude Code / Codex)** | `bun run demo:blank`, then walk `/sdd-scan` → `/sdd-reconcile` in [LIVE-AGENT-WALKTHROUGH.md](LIVE-AGENT-WALKTHROUGH.md) | **In-session:** `bun run demo:blank && bun run sdd:stack -- --factory in-session`, then prompt `/sdd-factory` (`$sdd-factory`)<br>**Headless CLI:** `bun run demo:blank && bun run sdd:stack -- --factory headless && bun run sdd:factory -- run --driver claude-cli` *(or `codex-cli`)* |

- **Resume a paused Headless Factory gate:** `bun run sdd:factory -- resume --approve <gate_id> --actor "<name>" --driver claude-cli`
- **Reset between any demos:** `bun run clean` (restores `v0.1.0` pure-SDD baseline and wipes DB, reports, scan/audit logs, and compiled adapters)
- **Narrow your tool stack anytime:** `bun run sdd:stack -- --runtimes claude-code --spec-engines openspec`

---

## Run the Entire Demo in One Command

From `data-products/commerce/customer-orders/`:

```bash
bun run demo:fresh  # Clean back to v0.1.0 first, then run the full baseline demo
bun run demo        # The same without the clean-up, to run it again (idempotent SQLite re-seed, scan, explain, compile, MERGE)
bun run demo:change  # Apply live Tier 1 Amendment (v0.1.0 -> v0.1.1) directly in-place on this folder
bun run demo:factory # Run the optional Agent Factory end-to-end from blank slate (gates + fix loop + timeline)
bun run demo:blank   # Wipe specs/code/tests to a blank slate for a live Claude Code / Codex walkthrough
bun run clean       # Restore v0.1.0 baseline files & wipe DB, reports, scan/audit logs, and compiled adapters
```

> Want to watch **Claude Code** or **Codex** generate the current-state discovery, target-state spec, task DAG, tests, and pipeline code completely from scratch? Run `bun run demo:blank` and follow [LIVE-AGENT-WALKTHROUGH.md](LIVE-AGENT-WALKTHROUGH.md).

This executes the full lifecycle locally in under a second:
1. **Seeds** `data/warehouse.sqlite` with messy source data (duplicate customer snapshots, raw PII in `customer_email`/`customer_phone`, `NULL` discounts, over-discounted order, and an orphan order).
2. **Prep (`/sdd-scan`)** runs read-only `scripts/scan-local.ts` → writes `.sdd/scan-results/local-warehouse.yaml` (metadata + null rates + PII candidate flags, **zero raw PII values**).
3. **Stage 0b (`/sdd-explainer`)** runs `scripts/explain-local.ts` → generates `.sdd/specs/customer-orders-local/current-state.md` documenting observed anomalies and the **As-Is → To-Be Delta**.
4. **Compiles** `.sdd/` into native artifacts for your selected stack (default: **Claude Code**, **Codex**, **OpenSpec**, **GitHub Spec Kit**, and **Kiro**), then runs all deterministic stage gatekeepers (`explainer` → `code`).
5. **Stage 4 Seam TDD + Fuzzing (`bun test`)** verifies `deduplicateCustomers`, `buildCustomerOrdersDaily`, and `reconcileMart` plus **200 randomized property-based invariant batches**.
6. **Stage 6 Run x2 (`scripts/demo-pipeline.ts`)** runs the pipeline twice to prove idempotent `MERGE` writes.
7. **Stage 6 Reconcile (`/sdd-reconcile`)** runs all **6 live data checks** (row counts, duplicate grain, PII leak scan, data quality, SLA runtime, volume bounds) + `sdd check --stage review` anti-slop gatekeeper.
8. **Status (`/sdd-status`)** prints live initiative stage, confirmed decisions, DAG waves, and PII-escalated gates.
9. **Presentation Reports (`bun run report`)** generates both `reports/sdd-delivery-report.md` and `reports/sdd-delivery-report.html` (including As-Is → To-Be Delta and, after `demo:factory`, the Agent Factory Execution Timeline).

---

## Individual Commands

```bash
bun run seed          # Create/reset data/warehouse.sqlite
bun run scan          # Local /sdd-scan (read-only metadata & PII heuristic scan)
bun run explain       # Local /sdd-explainer (generates current-state.md As-Is -> To-Be Delta)
bun run sdd:compile   # Compile .sdd/ -> selected stack (default: all runtimes & spec engines, factory=none)
bun run sdd:stack     # Show or set stack, e.g. bun run sdd:stack -- --runtimes claude-code --spec-engines openspec --factory all
bun run sdd:factory   # Run optional Agent Factory CLI (status | run | resume)
bun run sdd:check     # Verify acyclic DAG, drift, or pass -- --stage <explainer|interviewer|spec|planner|code|review>
bun test              # Run Stage 4 seam-based TDD + 200 property-based invariant fuzz tests
bun run build:mart --from 2026-12-08 --to 2026-12-09   # Build mart_customer_orders_daily (the committed product; v0.1.0 has scripts/demo-pipeline.ts)
bun run reconcile     # Run Stage 6 /sdd-reconcile (6 live data assertions)
bun run report        # Generate reports/sdd-delivery-report.{md,html} presentation reports
bun run sdd:status    # Show current SDD stage, decisions, and escalated gates
bun run sdd:sync      # Sync Spec Engine tasks.md checkboxes back into .sdd/context.yaml
bun run clean         # Restore v0.1.0 baseline files & wipe DB, reports, scan/audit logs, and compiled adapters
```

---

## Interactive Exercise: Demo a Tier 1 Amendment (`PATCH`)

Run the automated in-place amendment demo (`bun run demo:change`), or step through a **Tier 1 Amendment** manually:
1. Open `.sdd/specs/customer-orders-local/spec.md` and add a new requirement (e.g., `REQ-05: When net_revenue_cents >= 10000, the system shall flag is_high_value = 1`).
2. Mark `T-02` as `status: invalidated` in `.sdd/context.yaml` and run `bun run sdd:compile` (watch OpenSpec delta spec and Kiro EARS requirements update automatically!).
3. Add a failing test in `tests/pipeline.test.ts` (Red), implement `is_high_value` in `src/pipeline.ts` (Green), then re-run `bun run demo` to prove all 6 reconciliation checks pass!
