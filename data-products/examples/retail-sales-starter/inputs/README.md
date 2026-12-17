# Project Inputs (`inputs/`)

Drop human-owned project inputs here and run `bun run compile` to refresh the pointer-first `.sdd/inputs-manifest.md` index:

| Path | Purpose | Guardrails |
|---|---|---|
| `inputs/onboard.yaml` | Declarative onboarding manifest | Env-var names only (`*_env`); zero inline secrets/DSNs |
| `inputs/requirements*.md` | Business briefs, PRDs, user stories, acceptance criteria | Auto-injected into Discovery, Requirements, Spec, Plan & Review |
| `inputs/docs/` | Architecture notes, KPI formulas, compliance/SLA policies | Indexed by heading summary in `.sdd/inputs-manifest.md` |
| `inputs/schemas/` | Upstream SQL DDL, OpenAPI, dbt `schema.yml`, ODCS/JSON Schemas | Pointer-first discovery; never copied blindly into prompts |
| `inputs/samples/` | Tiny **synthetic** CSV/JSON fixtures (<= 256 KB) | **No real PII** (use `@example.com` / `555-01xx`); metadata-only in manifest |
| `inputs/evals/` | Golden AI Data Product evaluation sets (`.jsonl`/`.yaml`, <= 512 KB) | **No real PII**; metadata-only in manifest |

> **Live databases, warehouses & MCPs:** Configure read-only live table connections in **`.sdd/tools.yaml`** (single source of truth — never commit raw `.sqlite`/`.parquet`/`.xlsx` dumps or inline credentials in `inputs/`).
> Verify hygiene anytime with `bun src/cli.ts check --stage inputs`.
