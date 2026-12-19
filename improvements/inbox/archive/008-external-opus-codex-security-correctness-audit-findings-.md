---
id: "008"
title: "External Opus + Codex security & correctness audit findings on standalone black-box-qa skill"
content_sha256: "7e5aa46e8fa269a8e05ee111"
tags: []
captured_at: "2026-12-19T11:32:35.605Z"
status: "pending"
---

# External Opus + Codex security & correctness audit findings on standalone black-box-qa skill

# External Review Audit of `skills/standalone/black-box-qa` (Opus 19/25 vs. Codex FAIL)

External submission reviewers (Claude Opus + OpenAI Codex) audited our standalone `black-box-qa` skill (`src/black-box-qa.ts`, `src/qa-findings.ts`, `src/mcp-client.ts`, `src/qa-semantic.ts`, `src/qa-ai.ts`, `skills/standalone/black-box-qa/`). Verify each finding directly against the current codebase and design the cleanest, airtight, zero-dependency remediation spec(s):

## Both Reviewers Independently Flagged (Top Priority)
1. **Postgres/MySQL "Read-Only" SQL Bypass**:
   - Currently `src/black-box-qa.ts` relies only on `validateReadOnlySql()` regex keyword filtering when executing against Postgres/MySQL (`Bun.sql`), so a side-effecting `SELECT` (e.g., `SELECT pg_terminate_backend(...)`, `SELECT setval(...)`, `SELECT pg_advisory_lock(...)`, `SELECT lo_unlink(...)`) passes the keyword filter!
   - Fix needed: Wrap Postgres/MySQL queries in a real database-enforced read-only transaction (`BEGIN TRANSACTION READ ONLY` / `START TRANSACTION READ ONLY` -> execute -> `ROLLBACK`), reject known side-effecting admin functions if needed, and document/recommend connecting with a read-only database role.
2. **MCP Subprocess Environment Leakage**:
   - In `src/mcp-client.ts` (and `src/black-box-qa.ts` / `src/qa-semantic.ts`), spawning an MCP server from `.mcp.json` passes the agent's full `process.env` (`{ ...process.env, ...env }`) to whatever command `.mcp.json` declares, risking secret exfiltration of unrelated agent/host tokens!
   - Fix needed: Spawn QA/MCP subprocesses with a **minimal allowlisted environment** (e.g., `PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `TZ`, plus ONLY explicitly declared `serverDef.env` keys after `${VAR}` placeholder expansion — never blindly forwarding the full `process.env`!). Also verify whether `.mcp.json` command execution in untrusted repos needs explicit opt-in or confinement.

## Codex Flagged (Security)
3. **Report Output Path Traversal / Overwrite Outside Repo**:
   - In `src/black-box-qa.ts`, `fileCfg.output?.dir`, `fileCfg.output?.json_path`, and `fileCfg.output?.md_path` are resolved with `path.resolve(absRoot, ...)` WITHOUT checking containment inside `absRoot` — a malicious `qa-target.yaml` could redirect report writes to overwrite arbitrary files outside the target repo (e.g., `~/.bashrc`, `../...`)!
   - Fix needed: Mechanically confine `output.dir`, `output.json_path`, and `output.md_path` inside `absRoot` (checking symlink / `realpath` escapes too!) and reject escaping paths.
4. **Hurl & Playwright Runners Bypass Host & Mutation Limits**:
   - In `src/black-box-qa.ts`, `hurl --test <hurlAbs>` and `playwright test <specAbs>` spawn external binaries directly without enforcing the harness's loopback/host allowlist, `allow_mutations` / `environment`, target-root path containment, or minimal env!
   - Fix needed: Confine `hurl_dir` and `playwright_spec` inside `absRoot`, enforce explicit opt-in / environment / static URL & HTTP-method pre-scan for `.hurl` files (rejecting non-allowlisted hosts or mutating HTTP verbs when `allow_mutations: false`), require disposable/local or explicit opt-in for executable Playwright specs (just like `allow_external_evals` in `IMP-024`), and pass a minimal allowlisted env!
5. **Plaintext Passwords & Tokens Surviving in JSON / DB Evidence**:
   - Check `src/qa-findings.ts` (`redactQaText`) and `src/secret-scanner.ts`: when JSON responses or DB rows contain generic keys like `"password": "my-plain-pass"`, `"secret": "..."`, `"api_key": "..."`, `"token": "..."`, `"access_token": "..."`, `"client_secret": "..."`, `"private_key": "..."`, or `"session_id": "..."`, `SECRET_PATTERNS` only catches known vendor prefixes (`ghp_`, `sk-`, `AKIA`, etc.) — generic plaintext JSON/key-value secrets in `evidence[]`, `actual`, and DB row dumps survive unredacted!
   - Fix needed: Extend `redactQaText()` to scrub generic JSON and key=value secret fields (`password`, `passwd`, `secret`, `token`, `api_key`, `apikey`, `access_token`, `refresh_token`, `client_secret`, `auth_token`, `private_key`, `bearer ...`) before persisting ANY finding/evidence/MCP output!

## Opus Flagged (Correctness & Distribution Polish)
6. **ODCS Quality Check Property Bug (`qc.passed` vs `qc.ok`)**:
   - Verify `src/black-box-qa.ts` vs `src/typed-reconciler.ts`: `QualityCheckResult` uses `ok` (or `passed`?) — Opus reports `src/black-box-qa.ts` checks `if (!qc.passed)` while `reconcileOdcsContractAgainstSqlite` returns `qc.ok`, causing EVERY ODCS quality check (even passing ones!) to emit a false `high` finding!
7. **`--allow-mutations` + Implicit `local` Environment Footgun**:
   - Passing `--allow-mutations` silently inherits default `environment: "local"` even if the user didn't explicitly affirm `--env local` or `--env disposable`. Make mutation authorization require explicit `environment` confirmation or clear guard semantics.
8. **Standalone Skill Hints Mentioning `bun run qa` / `bun run reconcile`**:
   - In `src/qa-findings.ts` (`readSanitizedQaFindingsReport`: `"Run 'bun run qa run' first."`) and `src/black-box-qa.ts` (`repro.summary`: `"bun run reconcile -- ..."`), hints reference SDD Forge repo scripts that don't exist in a copied standalone `skills/standalone/black-box-qa/` folder!
9. **Minimum Bun Version & License**:
   - Note: MIT `LICENSE` was just added in `c58e384` (already fixed!). Still need explicit minimum Bun version documented (`Bun >= 1.3`, required for `Bun.YAML`, `Bun.sql`, `bun:sqlite`) in `skills/standalone/black-box-qa/README.md`, `SKILL.md`, and `package.json#engines`.

# Arena Objective
Verify every single item directly in the codebase (avoiding false fixes for anything already fixed like `LICENSE`), check for any subtle interactions (e.g. `src/mcp-client.ts` impact on existing SDD MCP servers), and produce a clean, airtight hardening spec covering all verified security & correctness fixes + standalone bundle rebuild (`bun run qa:bundle:check`).
