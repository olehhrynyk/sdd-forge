# Stage 5 Review Checklist — AI & ML Data Products Pack

> Run `bun src/cli.ts check --stage ai` first (zero-cost static guardrails) before LLM review.

## Blocking Checks
- [ ] **Zero raw PII crossing external LLM boundaries:** Every prompt/payload redacts or hashes raw emails, phones, SSNs, and credentials (via Microsoft Presidio, deterministic hashing, or column exclusion).
- [ ] **Zero unsafe execution of LLM output:** No `eval()`, `exec()`, `subprocess(..., shell=True)`, or unparameterized SQL interpolation fed by model responses.
- [ ] **Bounded cost & concurrency:** Every LLM/embedding API call enforces `max_tokens`/`max_output_tokens`, explicit `timeout`, and batching/semaphore caps (no unbounded `for row in rows` API calls).
- [ ] **Typed structured outputs:** Every structured extraction/enrichment call validates output against a typed schema (Pydantic/Zod/JSON Schema/ODCS) and handles malformed responses cleanly.
- [ ] **Reproducible provenance:** Model IDs, prompt versions, and embedding model + vector dimensions are pinned (no floating `-latest` aliases in prod).
- [ ] **Offline golden evals pass:** Golden evaluation suite (Promptfoo, RAGAS, DeepEval, or deterministic ML backtest MAE/RMSE) meets the spec's confirmed metric threshold with reproducible evidence.
