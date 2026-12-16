---
name: sdd-ai-scan
description: Prep scan for AI/ML/RAG Data Products. Inventories LLM SDK calls, prompt templates, vector stores, embedding dimensions, PII boundaries, and golden eval datasets into .sdd/scan-results/ai-surface.yaml.
disable-model-invocation: true
---

# SDD AI Data Product Scan (`sdd-ai-scan`)

Catalog the AI/ML surface of the active Data Product without executing live paid model calls or storing raw PII.

## Procedure
1. Read `.sdd/config.yaml` and `.sdd/context.yaml`.
2. Run deterministic AI static checks first:
   - `bun src/cli.ts check --stage ai`
3. Inspect codebase for:
   - External LLM / embedding providers (`openai`, `anthropic`, `google-genai`, `litellm`, `bedrock`, local `ollama`) and pinned vs. floating model IDs.
   - Prompt template files, untrusted data inputs, and structured output schemas (Pydantic/Zod/ODCS).
   - Vector stores / embedding indexes (`pgvector`, `qdrant`, `milvus`, `chroma`, `faiss`) and declared vector dimensions.
   - Existing offline eval suites (`promptfoo.yaml`, `evals/`, `ragas`, `deepeval`, ML backtest tests).
4. Write metadata-only summary to `.sdd/scan-results/ai-surface.yaml` (never store raw PII or API keys) and register the path in `.sdd/context.yaml#artifacts.scan_results`.

## Common Rationalizations
- *"We can check PII redaction later in prod."* -> No. Flag every PII field crossing a model boundary during Prep/Discovery so Gate 2 locks the redaction policy.
- *"Model version doesn't matter during prototyping."* -> Pin model IDs and embedding dimensions early to prevent silent drift and broken vector spaces.

## Exit Criteria
- `.sdd/scan-results/ai-surface.yaml` exists, contains zero raw PII/secrets, and lists models, prompts, vector dimensions, PII boundaries, and eval coverage.
- `bun src/cli.ts check --stage ai` output is recorded in `.sdd/audit/`.
