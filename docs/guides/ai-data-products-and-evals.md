# AI Data Products, Domain Packs & Live Evals Guide

This guide explains how to build and govern **AI / LLM Data Products** (RAG pipelines, enrichment jobs, agentic workflows, structured extraction) in SDD Forge using the **`ai-data-product` Domain Pack**, configurable deterministic AI/ETL static checks (`quality_checks`), product-scoped **Skill Scout**, **typed ODCS reconciliation**, and opt-in **Promptfoo** behavioral evals.

---

## 1. Onboard an AI Data Product

Combine `ai-data-product` with `data-engineering` and `open-data-product` (ODPS + ODCS) during onboarding:

```bash
bun run onboard -- \
  --domain customer-support \
  --name ticket-triage-ai \
  --title "Customer Ticket Triage & Summarization AI Data Product" \
  --packs ai-data-product,data-engineering,open-data-product \
  --runtimes all \
  --spec-engine openspec \
  --factory headless \
  --driver claude-cli \
  --reviewer-driver codex-cli \
  --rung draft \
  --use
```

Place your golden test inputs and expected labels under **`inputs/evals/`** (synthetic only — zero real customer PII; enforced automatically by `bun src/cli.ts check --stage inputs`), for example `inputs/evals/triage-golden.jsonl`:

```json
{"id":"EVAL-01","ticket_text":"Duplicate charge on invoice INV-1042","expected_queue":"billing","must_redact_pii":true}
{"id":"EVAL-02","ticket_text":"Cannot reset SSO password after role change","expected_queue":"auth","must_redact_pii":true}
```

---

## 2. What the `ai-data-product` Pack Enforces Automatically

Enabling `skills/packs/ai-data-product` adds:
- **Prep / Discovery (`/sdd-ai-scan`):** Inventories prompt templates, model identifiers, vector/embedding configurations, PII boundaries, and eval datasets.
- **Mandatory Requirements & Spec Sections:** Prompt versioning, pinned model/snapshot IDs, structured output schema contracts, fallback/timeout behavior, PII redaction policy before external LLM calls, and minimum eval pass thresholds.
- **Automatic Risk Escalations:** Touching prompt templates, model routing, or PII-adjacent LLM inputs escalates Gate 5 / Gate 6 review and triggers specialist review lenses.
- **Stage 6 Verification (`/sdd-ai-eval`):** Runs deterministic schema/eval checks and records pass rates + token/cost metrics in `.sdd/audit/`.

---

## 3. Configurable Deterministic AI, ETL & Test-Integrity Checks (`quality_checks`)

Configure `quality_checks` in `.sdd/config.yaml` (`error` = blocking, `warn` = non-blocking, `off` = disabled). SDD Forge prefers installed OSS analyzers (`ruff`, `sqlfluff`, `semgrep`, `promptfoo`) when `prefer_external_tools: true` and always runs its zero-dependency built-in rules as a deterministic floor:

```yaml
quality_checks:
  ai:
    enabled: true
    prefer_external_tools: true
    rules:
      pii-to-external-llm: "error"       # Blocks raw email/SSN/phone fields interpolated into external LLM prompts
      unsafe-llm-code-exec: "error"      # Blocks eval()/exec()/shell execution of unvalidated LLM output
      unsafe-llm-sql-interp: "error"     # Blocks raw SQL string interpolation of LLM output
      unbounded-llm-loop: "error"        # Requires max_iterations / retry ceiling around LLM API calls
      floating-model-alias: "error"      # Requires pinned snapshot IDs (e.g. claude-sonnet-4-6), not floating "latest"
      missing-llm-limits: "warn"         # Flags LLM calls lacking max_tokens or timeout bounds
      unpinned-embedding-dim: "warn"     # Flags vector schemas lacking explicit embedding dimension pinning
  etl:
    enabled: true
    prefer_external_tools: true
    rules:
      http-missing-timeout: "error"
      non-idempotent-write: "error"
      bare-except-swallow: "error"
      hardcoded-local-path: "error"
      dbt-incremental-no-unique-key: "error"
      wall-clock-in-transform: "warn"
      unbounded-collect: "warn"
      airflow-missing-retries: "warn"
  test_integrity:
    enabled: true                        # Blocks tautological assertions (`expect(true).toBe(true)`) & weakened skips
```

Run static checks anytime at `$0.00`:

```bash
bun src/cli.ts check --stage ai
bun src/cli.ts check --stage etl
bun src/cli.ts check --stage code
```

---

## 4. Product-Scoped Skill Scout (`bun run skills scout`)

After Discovery or Requirements reveals your concrete tech stack (e.g., `langchain`, `pydantic`, `duckdb`, `pgvector`, `dbt`, `fastapi`), let **Skill Scout** discover, safety-scan, deduplicate, and SHA-256 pin domain skills specifically into `.sdd/skills/` (compiled *only* into this product without polluting the framework core):

```bash
# Preview matching skills from configured catalog / pinned sources
bun run skills scout -- --hook post_requirements

# Safety-scan, install into .sdd/skills/, pin in .sdd/skills-lock.json, and recompile
bun run skills scout -- --hook post_requirements --apply

# Verify SHA-256 lockfile integrity in CI
bun run skills check

# Promote a proven product skill into a shared framework Domain Pack
bun run skills promote <skill-name> -- --pack ai-data-product
```

Or enable automatically inside a Factory run via `factory.skill_scout.enabled: true` (or `--scout-skills --scout-hook post_requirements`).

---

## 5. Strongly Typed Validation & Live ODCS Reconciliation (`bun run reconcile`)

Validate both `.sdd/*.yaml` schemas AND live structured outputs (SQLite marts or JSON/JSONL prediction tables) against `contracts/odcs/*.odcs.yaml` at `$0.00`:

```bash
# Validate .sdd/*.yaml against JSON Schemas + reconcile live SQLite/JSON outputs against ODCS
bun run reconcile

# Machine-readable JSON output for CI gates
bun run reconcile -- --json
```

What `bun run reconcile` verifies mechanically:
- Physical-to-logical type compatibility and enforced primary keys.
- Row-level types, ISO dates, numeric ranges, allowed enums, and zero raw PII leaks.
- Deterministic content SHA-256 digests. Comparing a source with a target is [`reconcile compare`](data-reconciliation.md).
- Executable ODCS `quality[]` rules (`library` checks and strictly read-only `sql` assertions).

---

## 6. Opt-In Live Behavioral Pressure Evals (`Promptfoo`)

Offline evals (`bun run evals` — 96 deterministic cases in < 1s) run in every CI build at `$0.00`. When you want to pressure-test live LLM prompts against real models (e.g., verifying a model never leaks PII, never fabricates verification outputs, or always respects JSON output schemas):

1. Inspect or extend [evals/promptfoo.yaml](../../evals/promptfoo.yaml) with deterministic assertions (`icontains`, `not-icontains`, JSON schema checks, or JS evaluators).
2. Export your model provider key (`ANTHROPIC_API_KEY` or `OPENAI_API_KEY`) and run opt-in live evals on demand (or trigger the manual GitHub Actions workflow dispatch):
   ```bash
   export ANTHROPIC_API_KEY="sk-ant-..."   # Or OPENAI_API_KEY for OpenAI targets
   bun run evals:live                      # Runs `npx -y promptfoo@latest eval -c evals/promptfoo.yaml`
   ```

---

### Related Docs

- **[Evaluations & Checks Architecture](../framework/04-evaluations-and-checks.md)** — Full 5-Level Verification & Eval Pyramid.
- **[Onboarding & `inputs/` Contract](onboarding-and-inputs.md)** — Structuring `inputs/evals/`, `inputs/samples/`, and PII hygiene.
- **[Developer Customization & Domain Packs](developer-customization.md)** — Building custom Domain Packs and specialist review lenses (`review_lenses`).
