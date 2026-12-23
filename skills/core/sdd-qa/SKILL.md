---
name: sdd-qa
description: Standalone, report-only black-box QA workflow for ANY repository across UI, API, and Data surfaces using tool-first adapters, 2/2 deterministic repro verification, and redacted file/MCP bug ledgers.
---

# SDD Black-Box QA (Repo-Agnostic, Report-Only)

## Overview

Independently tests any running UI, API, or Data surface **from requirements and public contracts alone** — never modifying production source code and never trusting implementer unit tests as proof. Inspired by holdout scenario testing and report-only exploratory QA (`/qa-only`), it delegates to installed best-in-class tools first and emits a redacted, 2/2 repro-verified bug ledger (`qa-findings.json` + `qa-findings.md`).

## When to Use

- After an autonomous coding factory or developer finishes a feature and you want independent black-box verification.
- On **any repository** (no `.sdd/` directory required) when given requirements (`PRD.md`, `spec.md`, OpenAPI, ODCS) and live local/staging targets.

**When NOT to Use:** For white-box root-cause debugging and patching of an already-reported bug (hand verified findings off to `diagnosing-bugs` or `/sdd-code`).

## Strict Black-Box & Safety Rules

1. **Report-Only (Zero Code Edits):** Never edit `src/`, `tests/`, migrations, or configs during QA.
2. **Source-Blind First:** Plan scenarios exclusively from requirements (`PRD.md`, `inputs/requirements*.md`, `spec.md`), public contracts (`openapi.*`, `*.odcs.yaml`), and live target behavior — do **not** read implementer code or unit tests to rationalize bugs away.
3. **Blast-Radius Protection:** Default to loopback (`127.0.0.1` / `localhost`) and read-only HTTP (`GET`/`HEAD`/`OPTIONS`) + read-only SQL (`SELECT`/`WITH`/`PRAGMA`/`EXPLAIN`). Never run mutating actions against production targets.
4. **Anti-"Bug Slop" 2/2 Repro Proof:** Never file a bug from a single flaky observation. Re-run every candidate failure at least twice (`2/2` = `verified`; inconsistent `1/2` = non-blocking `flaky`).
5. **Secret & PII Redaction:** Scrub all tokens, auth headers, query secrets, and raw emails/phones/SSNs/cards from every finding and artifact.

## Process

1. **Discover Surfaces & Installed Tools (`$0.00`):**
   - Run `bun run qa detect -- --root <repo>` to inspect available requirements, OpenAPI specs, ODCS contracts, databases, and installed tools (`playwright`, `schemathesis`, `hurl`, `duckdb`, `psql`, `soda`, `dbt`). Never auto-install npm/pip packages.
2. **Execute Deterministic Multi-Surface Baseline:**
   - Run `bun run qa run -- --root <repo> --config qa-target.yaml` (or pass `--ui-url`, `--api-url`, `--openapi`, `--auth-env`, `--db`, `--db-engine`, `--dsn-env`, `--odcs`).
   - Built-in zero-dep probes cover HTTP/OpenAPI routes, UI HTML/static assets, and read-only SQLite/Postgres/MySQL/DuckDB/MCP assertions; installed external tools (`playwright`, `schemathesis`, `hurl`) run automatically when configured.
3. **Adaptive Exploratory Scenarios (Tool-First):**
   - **UI:** If `@playwright/mcp` or Playwright CLI is available, exercise high-risk user journeys from requirements via accessibility snapshots (navigation, empty/error states, console & failed network requests).
   - **API:** Probe boundary values, missing/invalid parameters, auth denials, and error payload leaks using OpenAPI contracts (`schemathesis` / `hurl` / `fetch`).
   - **Data:** Run read-only SQL checks (`SELECT`/`WITH` only) against SQLite, Postgres/MySQL (`$DSN_ENV`), DuckDB/Parquet/Iceberg, or configured warehouse MCP tools for grain duplicates, nulls, negative metrics, freshness, and raw PII leaks.
4. **Emit & Hand Off the Redacted Findings Ledger:**
   - Persist deduplicated, 2/2 repro-verified findings to `qa-findings.json` and `qa-findings.md`.
   - To let downstream coding agents or Factory fix loops inspect verified bugs safely, expose the ledger via the strictly read-only stdio MCP server:
     `bun run qa mcp -- --report <path/to/qa-findings.json>` (`qa_list_findings`, `qa_get_finding`, `qa_get_repro`).

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "The unit tests pass, so skip hitting the running API/UI/DB." | Unit tests share the implementer's blind spots. Black-box QA catches integration, schema, asset, and contract failures unit tests miss. |
| "Let me quickly patch that bug in `src/` while I'm here." | Mixing QA and patching breaks separation of powers. Record deterministic repro proof in the findings ledger and hand off to a fixer. |
| "0 findings, so it works." | Only for what was checked. Read `checks` and the "Not Tested" list first; `--strict` exits with 2 when something that was asked for did not run. |
| "It failed once, let's file a critical blocker." | Single-run failures create bug slop. Confirm 2/2 consistency or classify as non-blocking `flaky`. |

## Exit Criteria

- [ ] Every configured surface (`ui`, `api`, `data`) was evaluated or explicitly listed in `skippedSurfaces` with reason. The reader is told what was **not** tested (`required: true`), next to the number of checks.
- [ ] What the script lists as not tested, such as pages that scripts fill in and operations that change data, was tried by hand or named as open.
- [ ] Zero repository source or test files were modified during the QA session.
- [ ] All confirmed findings passed 2/2 deterministic reproduction, passed secret/PII redaction, and were written to `qa-findings.json` + `qa-findings.md`.
