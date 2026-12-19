---
id: IMP-021
slug: isolated-adaptive-black-box-qa-harness
title: "Standalone Repo-Agnostic Black-Box QA Harness, Database-Agnostic Read-Only Adapters & Read-Only Findings MCP (`bun run qa` + `/sdd-qa`)"
origin: external-scout
layer: Harness
status: adopted
change_kind: add
arena_score: 19
max_score: 25
advocate_driver: codex-cli+antigravity-cli
skeptic_driver: codex-cli
created_at: "2026-12-19T10:35:00.000Z"
---

# IMP-021: Standalone Repo-Agnostic Black-Box QA Harness, Database-Agnostic Read-Only Adapters & Read-Only Findings MCP

> **Adopted from Arena 005 consensus** — incorporates all Codex Skeptic security & scope refinements (strictly read-only MCP with zero command execution or waiver mutations, redirect SSRF revalidation, loopback-only default, env-only DSNs, read-only SQL wall across all DB engines, 2/2 repro confirmation, and staged scope deferring OS-level LLM read-capsule sandboxing to a dedicated follow-up).

## Implemented Seams
- `schemas/qa-config.schema.json`, `schemas/qa-findings.schema.json`
- `src/qa-findings.ts` (redaction, SHA-256 deduplication, 2/2 `verified` vs. `flaky` classification, JSON + Markdown rendering)
- `src/black-box-qa.ts` (`detectQaEnvironment`, `runBlackBoxQa`, HTTP/OpenAPI + UI HTML/asset + database-agnostic `sqlite`/`postgres`/`mysql`/`duckdb`/`mcp` adapters + optional PATH-detected `playwright`/`schemathesis`/`hurl`)
- `scripts/mcp/qa-findings-mcp.ts` (strictly read-only stdio MCP server: `qa_list_findings`, `qa_get_finding`, `qa_get_repro`)
- `skills/core/sdd-qa/SKILL.md` (portable repo-agnostic report-only black-box QA skill)
- `src/cli.ts` (`qa detect`, `qa run`, `qa mcp`), `package.json` (`"qa": "bun src/cli.ts qa"`)
- `tests/black-box-qa.test.ts`, `docs/guides/black-box-qa.md`
