---
name: sdd-ai-eval
description: Stage 6 runtime verification for AI/ML/RAG Data Products. Runs static AI safety checks, ODCS contract reconciliation, and configured OSS AI evals (Promptfoo, RAGAS, DeepEval, or ML backtests).
disable-model-invocation: true
---

# SDD AI Data Product Evaluation (`sdd-ai-eval`)

Verify that the AI Data Product meets every safety, schema, grounding, and accuracy threshold before Gate 6 promotion.

## Procedure
1. Run deterministic static AI checks (`$0.00`):
   - `bun src/cli.ts check --stage ai`
2. If the product publishes serving tables or ODCS contracts, run strongly typed reconciliation:
   - `bun src/cli.ts reconcile`
3. Run configured offline/golden AI evaluation tools from `.sdd/tools.yaml` (preferring best-of-breed OSS tools when configured):
   - **Promptfoo:** `npx promptfoo eval` (prompt injection, schema adherence, groundedness)
   - **RAGAS / DeepEval:** pytest/CLI faithfulness, answer relevance, context recall
   - **ML Forecasting / Scoring:** deterministic offline backtest suite (MAE, RMSE, calibration)
4. Verify all confirmed thresholds from `spec.md` pass and append redacted pass/fail evidence to `.sdd/audit/`.

## Common Rationalizations
- *"The sample response looked good in chat, so evals aren't needed."* -> Unacceptable. Run repeatable golden evals and cite observed metric scores.
- *"PII redaction is only needed in the UI, not the batch LLM enrichment job."* -> Every external LLM call must scrub raw PII before egress.

## Exit Criteria
- `bun src/cli.ts check --stage ai` reports 0 blocking errors.
- Configured golden eval suite passes all spec thresholds with exact command & metric output recorded in `.sdd/audit/`.
