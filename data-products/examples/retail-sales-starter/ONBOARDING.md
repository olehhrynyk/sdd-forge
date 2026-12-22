# Onboarding Guide — Retail Daily Sales & Margin Starter (`retail-sales-starter`)

This project has been onboarded to **SDD Forge** (`monorepo` mode).

## 1. Where to Drop Project Inputs (Human-Owned Files)

| What You Want to Provide | Exact Path | Notes |
|---|---|---|
| **Requirements / Business Brief** | `inputs/` (e.g. `inputs/requirements.md`) | Drop requirements briefs, specs, or business docs in `inputs/*.md` (and optional synced tickets in `.sdd/tickets/`). Auto-injected into Discovery, Requirements, Spec, Plan, and Review! |
| **Project Configuration & Rules** | `.sdd/config.yaml` | Edit packs, runtimes, Factory drivers/rung, Skill Scout, or `quality_checks` rules, then run `bun run compile --root data-products/examples/retail-sales-starter`. |
| **Immutable Safety & PII Rules** | `.sdd/constitution.md` | Hard constraints enforced by agents, hooks, and gatekeepers. |
| **Domain Glossary** | `.sdd/glossary.md` | Canonical business metrics, formulas, and definitions. |
| **Data Sources, MCPs & CLI Tools** | `.sdd/tools.yaml` | Wire read-only warehouse MCPs (SQLite/Snowflake/BigQuery/Postgres), `dbt`, `pytest`, or `promptfoo`. |
| **Product-Scoped Skills (Optional)** | `.sdd/skills/<name>/SKILL.md` | Drop custom skills/packs here or run `bun run skills scout --root data-products/examples/retail-sales-starter` / `bun run skills add <path> --root data-products/examples/retail-sales-starter`. |
| **Data Product & Schema Contracts** | `odps.yaml` & `contracts/odcs/retail-sales-starter.odcs.yaml` | Open Data Product (ODPS 4.0) & Open Data Contract (ODCS v3.1) validated by `bun run reconcile --root data-products/examples/retail-sales-starter`. |

> **What you can edit:** in `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` and `openspec/project.md`, anything outside the `SDD-FORGE` markers is yours. In `.claude/settings.json` and `.mcp.json`, only the entries SDD Forge added are managed. Everything else it generates (`.claude/commands/`, `.agents/`, `.agent/`, ...) is rewritten by `bun run compile --root data-products/examples/retail-sales-starter`: change `.sdd/` instead. If you did edit a generated file, the previous version is kept in `.sdd/backup/`.

## 2. Installed Prerequisites Snapshot

| Tool | Status | Purpose |
|---|---|---|
| `bun` | Installed | Core SDD Forge runtime & compiler |
| `git` | Installed | Worktrees, PRs & secret hook |
| `claude` | Installed | Claude Code CLI driver (claude-cli) |
| `codex` | Installed | OpenAI Codex CLI driver (codex-cli) |
| `agy` | Installed | Google Antigravity CLI driver (antigravity-cli) |
| `gitleaks` | Not found | Secret scanning (builtin fallback available) |
| `ruff` | Not found | Python/ETL static linter (builtin fallback available) |
| `codegraph` | Installed | Context Graph MCP (builtin fallback available) |

## 3. Exact Commands to Start Building

### Option A — Interactive Pure SDD (Claude Code, Codex, or Antigravity)
Open this project in your coding agent and invoke:
1. `/sdd-start` (or `$sdd-start` in Codex) — runs Discovery → Requirements Q&A → Spec → Plan → TDD Implementation → 2-Axis Review → Verification.

### Option B — Automated Agent Factory (`headless`)
```bash
# 1. Inspect pre-flight token & USD cost estimate
bun run estimate -- --driver claude-cli --root data-products/examples/retail-sales-starter

# 2. Run Factory (parks cleanly at Gate 6 with 4-box Approval Evidence Package)
bun run factory run -- --driver claude-cli --reviewer-driver codex-cli --rung draft --review-phases --yes --root data-products/examples/retail-sales-starter

# 3. Check approvals/blockers & resume after human review
bun run factory inbox
bun run factory resume -- --approve gate_6_promote --actor "owner@company.com" --root data-products/examples/retail-sales-starter
```

### Day-2 Verification & Operations
```bash
bun run compile -- --check --root data-products/examples/retail-sales-starter      # Verify zero drift in compiled projections
bun run reconcile --root data-products/examples/retail-sales-starter               # Strongly typed .sdd/*.yaml schema check + ODCS live reconciliation
bun src/cli.ts check --stage etl --root data-products/examples/retail-sales-starter # Configurable ETL static checks (ruff/sqlfluff/semgrep + builtin)
bun src/cli.ts check --stage ai --root data-products/examples/retail-sales-starter  # Configurable AI Data Product safety checks
bun run report -- --dag --root data-products/examples/retail-sales-starter         # Generate Solution Architecture, ADRs & interactive Execution DAG
```
