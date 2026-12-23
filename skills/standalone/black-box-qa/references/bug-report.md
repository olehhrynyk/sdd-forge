# Bug Report Contract, 2/2 Verification & Handoff

Always follow this contract before writing `.qa-reports/qa-findings.json` and `.qa-reports/qa-findings.md`.

## 1. Anti-"Bug Slop" 2/2 Verification Rule

- **Never file a verified bug from a single failure.**
- Re-run every failing probe at least `min_repro_runs` times (default: `2`):
  - **2/2 failed (`reproPassed === 0`)** → `status: "verified"` (eligible to block CI/gates if `critical` or `high`).
  - **1/2 failed (`reproPassed > 0`)** → `status: "flaky"` (recorded transparently for visibility, **never** blocks CI/gates).

## 2. Say What Was Not Tested

"0 findings" means nothing without the number of checks behind it. A check that could not run is never a bug of the product, and never a pass.

- `checks` counts the checks that gave an answer. A surface is in `surfacesEvaluated` only if it has one.
- `skippedSurfaces[]` lists what was left out. `required: true` marks what the config asked for: name these to the reader, and fix the config, the tool or the environment.
- `--strict` exits with `1` for critical or high bugs, and with `2` when something that was asked for did not run.

## 3. Severity Rubric

| Severity | Criteria |
|---|---|
| **`critical`** | HTTP `5xx`, secret/PII leak, broken core requirement, negative/corrupted financial or grain invariant, ODCS contract violation. |
| **`high`** | Wrong HTTP status/JSON schema, broken UI asset or missing required view, SSRF/safety policy violation, read-only SQL/query failure. |
| **`medium`** | Non-blocking warning, minor contract mismatch, degraded secondary behavior. |
| **`low`** | Cosmetic or low-impact edge-case observation. |

## 4. Deduplication & Mandatory Redaction

- **SHA-256 Fingerprint:** Normalize `surface + sanitized_target + failureClass + signature` (normalizing timestamps, UUIDs, and `Nms` timings) and merge duplicate occurrences (`occurrences += 1`, keeping highest severity).
- **Mandatory Redaction:** Before writing any JSON, Markdown, or MCP output, scrub:
  - API keys / PATs / private keys / connection-string passwords
  - `Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key` header values
  - Sensitive URL query params (`token`, `api_key`, `secret`, `password`, `auth`, `jwt`, `session`, `sig`)
  - Raw emails, phone numbers, SSNs, and Luhn-valid credit-card numbers

## 5. Required Fields per Finding

Every finding MUST record:
- `id` (`QA-001`), `fingerprint`, `status` (`verified` | `flaky`), `severity`, `surface`, `adapter`, `failureClass`
- `title`, `target`, `expected`, `actual`, `reproRuns`, `reproPassed`, `occurrences`
- `repro` (`kind`, `summary`, plus safe `method`/`url`/`sql`/`hint`)
- `evidence[]` (redacted snippets only)
- `artifacts[]` *(optional, when `--record-trace` / `--record-video` is enabled in `local|disposable` for `2/2` `verified` findings)*: sanitized relative paths confined under `evidence/...` (`cast`, `html-replay`, `playwright-trace`, `playwright-video`), byte size, SHA-256, and `redaction` (`"text-redacted"` or `"unredactable-pixels"`). Report root also records `evidencePolicy` (`recorded`, `disclaimer`). **Privacy notice:** `.webm` video and Playwright trace screenshots cannot be mechanically redacted — never record against `staging` or `production`.

## 6. File & Read-Only MCP Handoff

- **File interface (works everywhere):** `.qa-reports/qa-findings.json` + `.qa-reports/qa-findings.md`.
- **Read-only MCP interface (with Bun):** `bun <skill-dir>/scripts/qa-findings-mcp.js --report .qa-reports/qa-findings.json` exposes `qa_list_findings`, `qa_get_finding`, and `qa_get_repro` (returning sanitized `artifacts[]` relative-path metadata only, never raw binary bytes) — **never** executes shell commands from the report file and **never** mutates finding status.
- Hand verified findings off to a coding agent or debugger (e.g., `diagnosing-bugs`) for white-box root-cause fixing; re-run black-box QA afterward to confirm the fix.
