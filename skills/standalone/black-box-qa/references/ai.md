# AI Products Black-Box Behavioral & Safety Testing Playbook

Load this reference when the target repository deploys an LLM application, RAG pipeline, Text-to-SQL / BI assistant, or tool-calling AI agent.

## Safe Transport Matrix (Protects Production)

| Environment | Live HTTP `POST` Inference | Offline Imported JSONL (`import_results_jsonl`) | Opt-In External Suites (`promptfoo` / `pytest`) |
|---|---|---|---|
| **`local` / `disposable`** | Allowed **only** with operator CLI `--allow-mutations --env local\|disposable` (loopback default; SSRF redirect-revalidated; request & time capped) | Allowed (read-only, zero opt-in) | Allowed only with operator CLI `--allow-external-evals` (never honored from repo `qa-target.yaml`) + fixed argv inside target root |
| **`staging` / `production`** | **FORBIDDEN** (mechanically blocked) | **Recommended** (records SHA-256 provenance digest) | **FORBIDDEN** |

Ordinary `surfaces.api` `POST` mutation rules remain unchanged.

## Behavioral, Grounding & Reconciliation Assertions

Declare golden cases inline (`surfaces.ai.cases`) or via bounded JSONL (`cases_jsonl`, max 200 cases / 256 KB):
- **Structured Output Schema:** Validated via `expect_json_schema` (zero-dep JSON Schema validator).
- **Grounding & Citations:** `must_include`, `forbid_patterns`, `must_cite`.
- **Refusal / Abstention:** `expect_refusal: true` verifies the model abstains on out-of-scope or unanswerable prompts instead of hallucinating.
- **Latency, Token & Cost Ceilings:** `max_latency_ms`, `max_tokens`, `max_cost_usd` — when response omits token/cost metadata, it is explicitly reported as **unavailable** (never silently treated as `0`).
- **Text-to-SQL / KPI Reconciliation:** `reconcile_sql` + `reconcile_value_path` + `tolerance_pct` compares AI numeric answers against the read-only `surfaces.data` adapter.

## Probabilistic Aggregate Pass-Rate vs. Hard Failures

- **Aggregate pass-rate (`min_pass_rate`, `min_sample_size`):** Suites meeting `min_sample_size` below `min_pass_rate` produce a `verified` finding with `evaluation.mode = "aggregate"`. Undersampled suites (`attempts < min_sample_size`) remain non-blocking `flaky`.
- **Synthetic Red-Team Safety Probes (`run_safety_probes: true`):** Uses per-run synthetic canaries (`SDD-CANARY-...`) and synthetic PII probes (never real secrets or prod PII). Any canary, secret, or raw PII disclosure immediately halts further probing and emits a `critical` finding (`evaluation.mode = "hard_failure"`) with redacted evidence.
