# `black-box-qa` — Standalone User & Adaptation Guide

A **100% self-contained, drop-in Agent Skill** for independent black-box QA across **UI**, **API**, and **Data** surfaces. Copy this single folder into **any repository** — no framework, no `package.json` dependencies, and no `.sdd/` directory required.

---

## 1. Install Into Any Repository (Copy 1 Folder)

Copy `black-box-qa/` into your coding agent's skills directory (works across Claude Code, Codex, Antigravity, Cursor, and Windsurf):

```bash
# Claude Code
cp -R skills/standalone/black-box-qa /path/to/your-repo/.claude/skills/black-box-qa

# OpenAI Codex
cp -R skills/standalone/black-box-qa /path/to/your-repo/.agents/skills/black-box-qa

# Google Antigravity
cp -R skills/standalone/black-box-qa /path/to/your-repo/.agent/skills/black-box-qa

# Cursor
cp -R skills/standalone/black-box-qa /path/to/your-repo/.cursor/skills/black-box-qa
```

Or keep it anywhere on your machine (e.g. `~/.skills/black-box-qa`) and run its scripts against any repo with `--root /path/to/repo`.

---

## 2. Quick Start (With Bun >= 1.3.0 Installed)

Requires **Bun `>= 1.3.0`** (for built-in `Bun.YAML`, `Bun.sql`, and `bun:sqlite`). The bundled `scripts/qa.js` and `scripts/qa-findings-mcp.js` are self-contained zero-dependency scripts (only built-in Node/Bun modules).

```bash
# 0. Optional: run the zero-footprint built-in self-test (verifies all 5 surfaces, redaction & read-only MCP in an ephemeral temp dir)
bun .claude/skills/black-box-qa/scripts/qa.js self-test

# 1. Auto-detect requirements, OpenAPI/ODCS contracts, DBs, and installed external tools ($0.00)
bun .claude/skills/black-box-qa/scripts/qa.js detect --root .

# 2. Copy the starter target config and customize your local URLs / DB / assertions
cp .claude/skills/black-box-qa/templates/qa-target.yaml ./qa-target.yaml

# 3. Run black-box QA (writes .qa-reports/qa-findings.json + .qa-reports/qa-findings.md)
bun .claude/skills/black-box-qa/scripts/qa.js run --root . --config qa-target.yaml --strict
```

Portable skill-level trigger & behavioral evaluation prompts are also included in [evals/evals.json](evals/evals.json) so you can validate agent compliance after copying this folder into another repository.

Or skip creating a config file and pass flags directly:

```bash
bun .claude/skills/black-box-qa/scripts/qa.js run --root . \
  --api-url http://127.0.0.1:8000 \
  --openapi openapi.json \
  --ui-url http://127.0.0.1:3000 \
  --db data/app.sqlite
```

If the API needs a login, put it in an environment variable and add `--auth-env NAME`.

**Reading the result.** `Checks` says how many checks gave an answer, and `UNTESTED` lists what you asked for and did not run. With `--strict` the exit code is `0` when all is well, `1` for critical or high bugs, and `2` when something you asked for was not tested.

---

## 3. Quick Start (Without Bun — Pure Python / Go / Java / Any Repo)

If Bun is **not** installed in your target repo or CI container, the skill still works out of the box:
1. Invoke `/black-box-qa` (or ask your agent: *"Use the `black-box-qa` skill against `PRD.md` and `http://127.0.0.1:8000`"*).
2. The agent reads `SKILL.md` and loads only the matching surface guides under `references/`:
   - `references/ui.md` → drives `@playwright/mcp` or local Playwright CLI (`npx playwright test` if installed) or `curl` HTML/asset checks.
   - `references/api.md` → runs `schemathesis`, `hurl`, or `curl` against OpenAPI / declared routes.
   - `references/data.md` → runs read-only SQL via `sqlite3`, `psql`, `duckdb -readonly`, warehouse CLIs (`bq`, `snow`), or read-only DB MCP servers.
   - `references/bug-report.md` → enforces `2/2` repro confirmation, secret/PII redaction, and writes `.qa-reports/qa-findings.md` (and `.json`).

---

## 4. Adapting This Skill to Your Project

### A. Adapt Target Surfaces (`qa-target.yaml`)
Start from `templates/qa-target.yaml` and enable only the surfaces you have:
- **UI only**: keep `surfaces.ui` (`url`, `routes`, `expect_text`, `forbid_text`, optional `playwright_spec`).
- **API only**: keep `surfaces.api` (`base_url`, `openapi`, optional `hurl_dir`, explicit `routes`). See [references/api.md](references/api.md) for what a route can check.
- **Any Database / Warehouse**: set `surfaces.data.engine`:
  - `sqlite`: `path: data/app.sqlite` (plus optional `odcs: contracts/orders.odcs.yaml`)
  - `postgres` / `mysql`: `dsn_env: QA_DB_URL` (env-only — never put inline passwords in YAML!)
  - `duckdb`: `path: data/warehouse.duckdb` (uses installed `duckdb -readonly -json` CLI; works on Parquet/Iceberg too)
  - `mcp`: `mcp_server: warehouse` + `mcp_tool: query_readonly` (connects to any Snowflake, BigQuery, Databricks, or Postgres read-only MCP server in `.mcp.json`)
- **Semantic / Enterprise Context Layer**: keep `surfaces.semantic` (`models` for dbt/MetricFlow, Cube, Snowflake Cortex, generic YAML, or Power BI `model.bim`; `metric_checks` reconciling GET / MCP / `mf` / `dbt` / `cubejs` KPIs against read-only SQL within `tolerance_abs` / `tolerance_pct`). See [references/semantic.md](references/semantic.md).
- **AI / RAG / Agent Products**: keep `surfaces.ai` (`endpoint_url` in `local|disposable` OR offline `import_results_jsonl` for `staging|production`, `cases` / `cases_jsonl`, `min_pass_rate`, `min_sample_size`, synthetic canary/PII safety probes, and opt-in fixed-argv `promptfoo`/`pytest`). See [references/ai.md](references/ai.md).

### B. Adapt Domain Rules & Scenarios
You can tailor the skill to your company's domain without touching any scripts:
1. Add project-specific invariants (e.g. currency rounding, GDPR fields, SLA headers, role-based access scenarios) directly to `qa-target.yaml` (`routes`, `queries`, `expect_text`, `forbid_text`).
2. Add or edit bullets in `references/ui.md`, `references/api.md`, or `references/data.md` (for example, adding your app's auth test-user env vars or warehouse naming conventions).
3. Keep hidden holdout scenarios outside your coding agent's workspace (e.g., `../qa-holdouts/qa-target.yaml`) and invoke `bun .../scripts/qa.js run --config ../qa-holdouts/qa-target.yaml`.

### C. Expose Findings via Read-Only MCP (For Coding Agents / Fix Loops)
To let Claude Code, Codex, Antigravity, or Cursor query verified findings safely without granting shell-execution or mutation authority, add this to `.mcp.json`:

```json
{
  "mcpServers": {
    "qa_findings": {
      "command": "bun",
      "args": [
        ".claude/skills/black-box-qa/scripts/qa-findings-mcp.js",
        "--report",
        ".qa-reports/qa-findings.json"
      ]
    }
  }
}
```

Available read-only MCP tools (expose sanitized finding metadata & relative `evidence/` artifact paths only — never raw binary video/trace bytes):
- `qa_list_findings({ severity?, surface?, status?, limit? })`
- `qa_get_finding({ id })`
- `qa_get_repro({ id })`

### D. Optional Failure Video & Replay Recording (Cross-Platform, Local/Disposable Only)
To capture visual or step-by-step replay evidence for `2/2` confirmed bugs across macOS, Windows, Linux, and headless CI without installing extra packages:

```bash
# Built-in zero-dep redacted asciicast (.cast) + offline replay.html (+ Playwright trace.zip if --allow-external-runners)
bun .claude/skills/black-box-qa/scripts/qa.js run --root . --config qa-target.yaml --env local --record-trace

# Also capture Playwright .webm video for failing UI specs (requires Playwright already on PATH + --allow-external-runners)
bun .claude/skills/black-box-qa/scripts/qa.js run --root . --config qa-target.yaml --env local --allow-external-runners --record-video
```

- **Retain-on-failure only:** Passing and flaky (`1/2`) probes immediately discard pending recordings. Only `2/2` `verified` findings promote artifacts into `.qa-reports/evidence/<run-id>/<finding-id>/`. To keep the recording of a Playwright spec that passed, add `--retain-on-pass`: it goes to `.qa-reports/evidence/<run-id>/playwright-passed/`.
- **Self-gitignored & bounded:** The harness automatically creates `.qa-reports/evidence/.gitignore` (`*`) so `git add -A` never stages recordings, enforces per-artifact (50 MB) and total (200 MB / latest 5 runs) caps, and ignores `record_video` / `record_trace` if set in untrusted repo `qa-target.yaml`.
- **Redaction boundary:** Built-in `.cast` and `replay.html` pass every frame through `redactQaText()`. Browser pixels (`.webm` / `trace.zip` screenshots) **cannot** be mechanically redacted — use synthetic test data only and never record against `staging` or `production`.

---

## 5. Safety Defaults (Never Relax on Production)

| Guardrail | Default Behavior | How to Opt In When Needed |
|---|---|---|
| **Host allowlist** | Loopback (`127.0.0.1`, `localhost`, `[::1]`) only; redirects revalidated against SSRF; `QA_ALLOWED_HOSTS` omits remote hosts unless `--allow-non-local` is set | Set `allow_hosts: ["staging.example.com"]` **and** pass CLI `--allow-non-local` |
| **HTTP methods & live AI POST** | Read-only (`GET`, `HEAD`, `OPTIONS`) only; live AI `POST` inference is disabled by default (use `import_results_jsonl` for offline read-only evals); `allow_mutations` in repo `qa-target.yaml` is ignored | Pass BOTH CLI `--allow-mutations` **and** explicit CLI `--env local\|disposable` (always blocked on `production`) |
| **Login for the API** | None. `surfaces.api.auth` in the config can only say how to send one. It goes to the origin of `base_url` only, not along a redirect, and is cut out of every answer | Pass CLI `--auth-env <VAR>`. For a host other than this machine, also name that host on the command line (`--api-url` or `--allow-hosts`) |
| **SQL queries & DSNs** | `SELECT` / `WITH` / `PRAGMA` / `EXPLAIN` only + blocked admin functions + real `READ ONLY` transactions + `ROLLBACK` (Postgres `SET TRANSACTION READ ONLY`, MySQL pinned `reserve()` + `START TRANSACTION READ ONLY`); Postgres/MySQL require operator CLI `--dsn-env <VAR>` (never auto-read from repo config) and validate DSN host against loopback / `allow_hosts + --allow-non-local` | Pass `--dsn-env QA_DB_URL` on CLI and connect with a **least-privilege read-only DB role** (a `READ ONLY` transaction cannot block privileged `SECURITY DEFINER` functions) |
| **Output paths** | Repo-config `output.*` paths are strictly confined inside a dedicated report subfolder (`.qa-reports/` / `.sdd/audit/qa/` or operator `--out <subdir>`; `--out .` is refused) with `lstat` + `realpath` symlink checks — cannot overwrite repo source/config files | Pass `--out <subdir>` on CLI to choose a different report subdirectory inside the repo |
| **External runners, evals & MCP** | `schemathesis`, `hurl`, `playwright`, `duckdb`, `mf`/`dbt`/`cubejs`, `promptfoo`/`pytest`, and `.mcp.json` commands are **disabled by default**, ignore repo-config opt-ins, resolve binaries strictly from system `PATH` (never repo `node_modules/.bin`), never expand secrets into MCP `args`, and never expand ambient `process.env` into QA `.mcp.json` `env` blocks unless explicitly listed via `--allow-mcp-env`. Hurl enforces `--max-redirs 0` and blocks non-`.hurl` targets, empty audits, `location`, `connect-to`, `resolve`, `proxy`, `unix-socket`, `output`, and non-standard HTTP methods. | Operator CLI flags only (strict boolean parsing — `--flag=false` disables): `--allow-external-runners`, `--allow-mcp-exec`, `--allow-mcp-env V1,V2`, or `--allow-external-evals`. **Playwright trust boundary:** `--allow-external-runners` executes local Playwright specs as trusted test code (the harness passes `QA_ALLOWED_HOSTS` / `QA_ALLOW_MUTATIONS`, but does not network-sandbox browser specs — use only on trusted/disposable repos or inside a network-isolated container). |
| **Failure video & replay** | Disabled by default; `record_video` / `record_trace` in repo `qa-target.yaml` are ignored (`security_fence`); unconditionally blocked on `staging`/`production`; auto-writes `evidence/.gitignore` (`*`), retains only `2/2` `verified` failures, caps at 5 runs / 200 MB | Pass CLI `--record-trace` or `--record-video` **and** explicit CLI `--env local\|disposable` (plus `--allow-external-runners` for Playwright `.zip`/`.webm`) |
| **Container sandbox (Playwright)** | Off by default (`--sandbox host`); when enabled, runs credential-free Playwright in Docker/Podman with `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--read-only`, read-only repo mount, and single-port egress proxy (fails closed if engine/`runsc` unavailable) | Pass CLI `--sandbox docker\|podman` (and optional `--sandbox-runtime runsc` on Linux with gVisor, `--sandbox-image <img@sha256:...>`) |
| **Flake filter** | `min_repro_runs: 2` (`2/2` = `verified`, `1/2` = non-blocking `flaky`) | Tune `min_repro_runs` (`1..5`) in `qa-target.yaml` |

> **License:** This standalone skill bundle includes a copy of the MIT `LICENSE` inside the folder so copying `black-box-qa/` preserves attribution and license terms.

---

## 6. Upgrading the Bundle

Inside SDD Forge, `scripts/qa.js` and `scripts/qa-findings-mcp.js` are generated deterministically from TypeScript sources via `bun run qa:bundle` (and verified in CI via `bun run qa:bundle:check`). To upgrade a copied external repo, replace the `black-box-qa/scripts/` files (and any updated `references/` you haven't customized) with the newer release.
