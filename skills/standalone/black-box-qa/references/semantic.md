# Semantic & Enterprise Context Layer Testing Playbook

Load this reference when the target repository defines a semantic layer, BI model, metric catalog, or enterprise context layer for dashboards or Text-to-SQL / AI BI agents.

## Supported Structured Formats (Zero External Deps)

- **dbt Semantic Layer / MetricFlow YAML** (`semantic_models:` + `metrics:`)
- **Cube YAML** (`cubes:` with `measures:` / `dimensions:` / `sql_table:`)
- **Snowflake Cortex Semantic YAML** (`tables:` with `base_table:` / `measures:` / `dimensions:` / `synonyms:`)
- **Power BI `model.bim` JSON** (`model.tables[].measures[]` + `columns[]`)
- **Generic Semantic / Context YAML** (`metrics:` + `dimensions:`)
- **Power BI raw `.tmdl`:** Deliberately skipped unless a structured exporter (`pbi-tools`) is installed to produce `model.bim` JSON (no brittle full-grammar regex guessing).

## Deterministic Hygiene Checks (`$0.00`)

1. **Metric Namespace Collisions:** Case-normalized duplicate metric names across files (`critical`).
2. **Ambiguous Synonyms:** Two distinct metrics/dimensions claiming the same synonym (`high` — causes Text-to-SQL / AI BI agent hallucinations).
3. **Certified KPI Governance:** Certified metrics (`certified: true`) missing required `description`, `owner`, or `grain` (`high`).
4. **PII Dimension Exposure:**
   - Explicitly tagged PII (`pii: true`, `classification: pii`, tag `pii`) exposed without masking → **`critical` blocking**.
   - Name-only heuristic (e.g., `email`, `phone`, `ssn` without `pii: false` / `masked: true`) → **`medium` non-blocking warning**.
5. **Physical Table & Column References:** Verified against the configured read-only `surfaces.data` adapter (`SELECT col FROM table LIMIT 0`). Unresolved Jinja/dynamic expressions are skipped cleanly rather than fabricated as errors.

## Live Metric Reconciliation (Strictly Read-Only)

Compare KPI scalars from the semantic layer against `expected_value` or a read-only `baseline_sql` query within explicit `tolerance_abs` and/or `tolerance_pct` (including zero-baseline handling):
- Allowed sources: **`http_get`** (GET only; POST is blocked), read-only **`mcp`**, or fixed allowlisted **`tool_mf` / `tool_dbt` / `tool_cubejs`** subcommands when installed on `PATH` (zero arbitrary shell commands).
