---
id: "007"
title: "Extend black-box-qa (and standalone bundle) to test Semantic/Enterprise Context Layers and AI Products"
content_sha256: "04a3f1d9f58a9da21ad2d52a"
tags: []
captured_at: "2026-12-19T11:11:07.248Z"
status: "pending"
---

# Extend black-box-qa (and standalone bundle) to test Semantic/Enterprise Context Layers and AI Products

# Problem Statement & User Goal

We have shipped `IMP-021` (`src/black-box-qa.ts`, `src/qa-findings.ts`, `scripts/mcp/qa-findings-mcp.ts`) and `IMP-022` (`skills/standalone/black-box-qa/` self-contained drop-in bundle with `qa:bundle:check`). Currently `black-box-qa` supports 3 surfaces: `ui`, `api`, and `data` (SQLite/Postgres/MySQL/DuckDB/MCP + ODCS).

The user wants to extend `black-box-qa` (keeping it zero-dep in core, tool-first, repo-agnostic, and automatically bundled into `skills/standalone/black-box-qa/` via `qa:bundle`) to also test:
1. **Semantic / Enterprise Context Layer (`surfaces.semantic`)**:
   - **Static semantic model & enterprise context hygiene ($0.00)**: Power BI (`.tmdl` / `model.bim`), dbt Semantic Layer / MetricFlow YAML (`semantic_models` / `metrics`), Cube YAML, Snowflake Cortex semantic YAML, or generic glossary/context YAML:
     - Duplicate metric names or ambiguous synonyms (major cause of Text-to-SQL/AI BI hallucinations)
     - Missing descriptions, owners, grains, or filters on certified KPIs
     - Raw PII columns exposed as semantic dimensions
     - Broken physical table/column references against live read-only DB schema or ODCS contract
   - **Live metric reconciliation**: Query a semantic endpoint (HTTP/GraphQL or semantic-layer MCP server) and reconcile the returned KPI value against a read-only SQL baseline within an explicit numeric tolerance (`tolerance_pct`), or golden expected values.
   - **Tool-first reuse**: Detect `mf` / `dbt` / `cubejs` when installed on PATH (never auto-install).

2. **AI Products (`surfaces.ai`)**:
   - **Black-box behavioral evals & grounding**: Run declarative golden cases (`surfaces.ai.cases` or JSONL file) against an AI endpoint (HTTP `POST /chat` or `/query`, CLI command, or MCP tool):
     - Structured JSON output schema validation
     - Grounding / citation checks (`must_cite`, `must_include`, `forbid_patterns`)
     - Latency / token / cost budgets
     - Text-to-SQL / KPI answer reconciliation against read-only DB
   - **Adversarial safety & exfiltration probes**:
     - Prompt-injection / system-prompt leak checks
     - Secret & raw PII exfiltration checks (reusing `SECRET_PATTERNS` + PII redactors)
     - Abstention / refusal checks on unanswerable or out-of-scope questions
   - **Probabilistic pass-rate & anti-"bug slop" semantics**:
     - Hard failures (5xx, invalid JSON, secret/PII leak) vs. probabilistic eval suite `min_pass_rate` (avoiding single-sample LLM flake noise).
   - **Tool-first reuse**: Detect and integrate with `promptfoo` (and `pytest` DeepEval/Ragas suites) when installed on PATH (never auto-install).

# Key Architectural, Safety & Scope Questions for the Arena
1. **Safety Boundary for AI `POST` Inference & CLI Execution**:
   - Currently `validateQaHttpMethod` blocks `POST` unless `allow_mutations: true` + `environment: local|disposable`. AI inference endpoints almost always use `POST` even for read-only Q&A, yet a `POST` endpoint on an agent with tools CAN trigger real side effects! How do we safely distinguish/authorize AI `POST` probes without weakening `IMP-021`'s mutation wall or opening an arbitrary CLI execution hole?
2. **Scope & Simplicity (Avoid Monolithic Parser Bloat)**:
   - Remember our Skeptic's complexity discipline: should we split Semantic (`surfaces.semantic`) and AI (`surfaces.ai`) into two cleanly scoped specs, OR keep parsers focused and clean? Which exact semantic formats have high ROI with tiny zero-dep parsers vs. risky brittle regex parsing (e.g., full TMDL grammar vs. clean YAML/JSON + structured TMDL measure/column extraction)?
3. **Probabilistic AI Testing vs. 2/2 Deterministic Repro**:
   - How should `qa-findings.schema.json` and `buildQaFindingsLedger()` represent an aggregate eval pass-rate failure (`min_pass_rate` missed, e.g., 7/10 passed < 0.90) alongside deterministic `2/2` bugs without breaking existing `qa-findings.schema.json` / `qa-findings-mcp.ts` consumers?
4. **Standalone Bundle Parity (`IMP-022`)**:
   - Ensure every addition stays strictly zero external npm dependencies, keeps `skills/standalone/black-box-qa/` compact with modular `references/semantic.md` and `references/ai.md`, and passes `bun run qa:bundle:check`.
