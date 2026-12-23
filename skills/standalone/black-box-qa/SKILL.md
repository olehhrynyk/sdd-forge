---
name: black-box-qa
description: Standalone, repo-agnostic, report-only black-box QA skill for testing any UI, API, or Data surface from requirements alone with 2/2 repro proof, secret/PII redaction, and file/MCP bug reporting.
---

# Black-Box QA (Standalone, Report-Only)

## Overview

Independently tests any running UI, API, or Data surface from **requirements and public contracts alone** — never modifying production code and never relying on implementer unit tests. Works in **any repository** (Python, Node, Go, Java, Rust, SQL/Data) with or without Bun installed.

## Strict Safety & Isolation Rules

1. **Report-Only (Zero Source Edits):** Never edit application code, migrations, or unit tests during QA.
2. **Source-Blind First:** Derive scenarios strictly from requirements (`PRD.md`, `requirements.md`, `spec.md`), public contracts (`openapi.*`, `*.odcs.yaml`), and live target behavior. Do **not** inspect implementation code to rationalize bugs away.
3. **Blast-Radius Protection & CLI-Only Privileged Opt-Ins:** Default to loopback (`127.0.0.1` / `localhost` / `[::1]`) and read-only HTTP (`GET`/`HEAD`/`OPTIONS`) + read-only SQL (`SELECT`/`WITH`/`PRAGMA`/`EXPLAIN`). Never mutate production targets. Privileged switches (`--allow-mutations --env local|disposable`, `--record-video --env local|disposable`, `--record-trace --env local|disposable`, `--allow-external-runners`, `--allow-mcp-exec`, `--allow-external-evals`) are accepted **only from operator CLI flags**, never from untrusted repo `qa-target.yaml`.
4. **2/2 Repro Proof (Anti-"Bug Slop"):** Confirm every candidate failure twice consecutively (`2/2` = `verified`; inconsistent `1/2` = non-blocking `flaky`).
5. **Mandatory Redaction:** Scrub secrets, tokens, auth headers, `key: value` / `key=value` credentials, multiline PEM private-key blocks, sensitive URL query params, and raw PII (email/phone/SSN/cards) from every finding and artifact.

## Progressive-Disclosure Process

1. **Detect Surfaces & Available Tools (`$0.00`):**
   - **If Bun (`>= 1.3.0`) is installed:** run `bun <skill-dir>/scripts/qa.js detect --root <repo>` to inventory requirements, OpenAPI/ODCS contracts, databases, and installed tools (`playwright`, `schemathesis`, `hurl`, `duckdb`, `psql`, `soda`, `dbt`). Never auto-install packages.
   - **If Bun is not installed:** inspect the repo root for requirements docs, OpenAPI/GraphQL specs, UI configs, and database connection targets (`which playwright schemathesis hurl duckdb psql`).
2. **Load ONLY Matching Surface Playbooks (Save Context):**
   - UI target present → read [references/ui.md](references/ui.md)
   - API / HTTP target present → read [references/api.md](references/api.md)
   - Database / Warehouse / Data contract present → read [references/data.md](references/data.md)
   - Semantic / BI / Enterprise Context Layer present → read [references/semantic.md](references/semantic.md)
   - AI / RAG / LLM / Agent product present → read [references/ai.md](references/ai.md)
   - Always load [references/bug-report.md](references/bug-report.md) before writing findings.
3. **Run Deterministic Baseline + Adaptive Scenarios:**
   - **With Bun:** copy [templates/qa-target.yaml](templates/qa-target.yaml) (or pass CLI flags) and run:
     `bun <skill-dir>/scripts/qa.js run --root <repo> --config qa-target.yaml`
   - **Without Bun:** execute the native-tool commands from the loaded `references/*.md` playbooks directly, confirming every failure `2/2` before recording it.
4. **Emit & Hand Off Findings (File and/or Read-Only MCP):**
   - Write deduplicated, redacted findings to `.qa-reports/qa-findings.json` and `.qa-reports/qa-findings.md`.
   - Optional local/disposable failure replay & video capture: pass `--record-trace --env local` (or `--record-video --env local`) to write self-gitignored, redacted `.cast` + offline `replay.html` (and Playwright `trace.zip` / `.webm` video when `--allow-external-runners` is also passed) under `.qa-reports/evidence/` strictly for `2/2` `verified` bugs. Never enabled on `staging`/`production`.
   - Optional read-only stdio MCP handoff (when Bun is installed):
     `bun <skill-dir>/scripts/qa-findings-mcp.js --report <path/to/qa-findings.json>`
     Exposes `qa_list_findings`, `qa_get_finding`, and `qa_get_repro` (metadata & sanitized relative artifact paths only — zero raw binary bytes, zero shell execution, zero ledger mutation).

## Exit Criteria

- [ ] Every configured surface (`ui`, `api`, `data`) was tested or explicitly recorded in `skippedSurfaces` with reason. The reader is told what was **not** tested (`required: true`), next to the number of checks.
- [ ] What the script lists as not tested, such as pages that scripts fill in and operations that change data, was tried by hand or named as open.
- [ ] Zero repository source or test files were modified during QA.
- [ ] Every confirmed finding passed `2/2` deterministic reproduction, passed secret/PII redaction, and was persisted to the findings ledger.
