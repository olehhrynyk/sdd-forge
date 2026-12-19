---
id: "005"
title: "Design isolated adaptive black-box QA skill/script for UI, API, and Data scenarios with file/MCP bug reporting"
content_sha256: "2eb0c2dfdc0d290155ec5bc4"
tags: []
captured_at: "2026-12-19T10:21:11.229Z"
status: "pending"
---

# Design isolated adaptive black-box QA skill/script for UI, API, and Data scenarios with file/MCP bug reporting

# Problem Statement & User Requirements

Autonomous coding factories (and coding agents in general) cannot reliably test everything they build: when the same loop writes both code and unit tests, it suffers from confirmation bias / reward hacking.

We want an **isolated, black-box QA skill/script** that works **against ANY repository or running application** (not just SDD Forge Factory projects — though it should also integrate cleanly with SDD Forge when desired):
1. **Inputs**: Throw requirements (Markdown PRD, OpenSpec/SDD `spec.md`, ODCS/OpenAPI contracts, or optional hidden holdout scenarios) + target surface config (`ui_url`, `api_url` / `openapi`, `db` / `odcs`, etc.).
2. **Adaptive Multi-Surface Testing**: Automatically inspects which surfaces exist and adapts to test:
   - **UI** (browser journeys, console/network errors, rendering/DOM checks)
   - **API** (endpoint contracts, status codes, auth/validation/boundary/5xx fuzzing)
   - **Data** (schema/contract reconciliation, null/duplicate/grain/PII/idempotency/invariant checks)
   - **Cross-surface journeys** (e.g. Data -> API -> UI consistency)
3. **Tool-First / Reuse Existing Solutions & Skills (Zero-Dep Core)**:
   - SDD Forge core must stay **zero external npm dependencies** (`package.json` stays dependency-free).
   - Detect and reuse existing battle-tested tools when installed on the machine rather than rebuilding them:
     - **UI**: `@playwright/mcp`, Playwright CLI / Playwright Test Agents (`npx playwright init-agents`), or `garrytan/gstack` `/qa-only` report-only patterns.
     - **API**: `schemathesis` (OpenAPI/GraphQL property fuzzing), `hurl`, plus native zero-dep Bun `fetch` HTTP runner.
     - **Data**: SDD Forge's existing `reconcile` (ODCS v3.1) / `factory fuzz` / read-only SQLite (`bun:sqlite`), plus optional external tools (`duckdb`, `soda`, `dbt`) when present.
   - Check whether existing upstream/public QA skills (e.g. `gstack`'s `/qa-only`, `playwright` agents, `mattpocock/diagnosing-bugs`) should be referenced, adapted, or integrated via `skills/` / `upstream.yaml`.
4. **Structured Repro-Verified Bug Reporting (File AND/OR MCP)**:
   - Output a structured, deduplicated, secret/PII-redacted bug report (JSON + Markdown) with deterministic reproduction steps, expected vs. actual, severity, and artifact/evidence links.
   - Support exposing or pushing bug findings via **file** (works in any repo, zero server required) AND/OR **MCP** (stdio MCP server or MCP client tool so coding agents / Factory fix cycles can query/triage reported bugs directly).

# Key Architectural & Risk Questions for the Arena
1. **Strict Black-Box / Holdout Isolation**: How do we mechanically enforce that the QA agent sees ONLY requirements, contracts, and running targets (never modifying source code, never cherry-picking from implementer unit tests) and works cleanly on *arbitrary non-SDD repos*?
2. **Anti-"Bug Slop" Verification**: How do we prevent flaky/hallucinated LLM bug reports? (e.g. mandatory executable repro proof, 2/2 deterministic re-run check, schema-validated bug ledger, severity rubric, dedup fingerprinting).
3. **Reuse vs. Build Boundary**: What exact thin zero-dep harness/CLI + portable `SKILL.md` should live in SDD Forge vs. delegating to external tools (`@playwright/mcp`, `schemathesis`, `hurl`, `sqlite3`/`duckdb`)? Should we also sync or wrap any existing upstream QA skill?
4. **Safety & Blast-Radius Guardrails**: How do we guarantee an autonomous QA runner NEVER mutates production databases/URLs, enforces loopback/explicit allowlist targets, caps request/step budgets, and redacts secrets/PII in every bug report and MCP response?
5. **File + MCP Interface**: What is the cleanest, simplest bug report schema + stdio MCP surface (reusing SDD Forge's existing zero-dep JSON-RPC stdio MCP pattern in `src/mcp/`) so any agent (Claude Code, Codex, Antigravity, Cursor, or SDD Factory) can consume the bug list?
