# Standalone Black-Box QA Guide (UI, API & Data — Any Repository)

When autonomous coding factories or developers write both implementation code and unit tests, both share the same assumptions. SDD Forge ships Black-Box QA in **two complementary forms** powered by one shared engine:

1. **Drop-In Standalone Skill Bundle (`skills/standalone/black-box-qa/`)** — Copy **one folder** into *any* external repository (Python, Go, Node, Java, Rust — zero `.sdd/` and zero SDD Forge dependency). Ships a slim `SKILL.md`, co-located **[User & Adaptation Guide](../../skills/standalone/black-box-qa/README.md)**, modular `references/{ui,api,data,bug-report}.md`, `templates/qa-target.yaml`, and generated single-file zero-import `scripts/qa.js` + `scripts/qa-findings-mcp.js` (also works without Bun using native tools).
2. **Integrated SDD Forge CLI & Skill (`bun run qa` + `/sdd-qa`)** — Direct CLI wrapper inside this repository (`bun run qa detect|run|mcp`) backed by the exact same TypeScript sources (`bun run qa:bundle:check` enforces byte-for-byte SHA-256 parity between `src/` and the standalone bundle in CI).

---

## 1. Quick Start (Any Repository, `$0.00` Built-In Engines)

```bash
# 1. Detect requirements, contracts, databases, and installed external QA tools (never auto-installs packages)
bun run qa detect -- --root /path/to/any-repo

# 2. Run directly via CLI flags (loopback targets + read-only DB assertions)
bun run qa run -- --root /path/to/any-repo \
  --api-url http://127.0.0.1:8000 \
  --openapi openapi.json \
  --ui-url http://127.0.0.1:3000 \
  --db data/warehouse.sqlite \
  --odcs contracts/orders.odcs.yaml

# 3. Or run from a standalone declarative qa-target.yaml (--strict: see "Reading the Result")
bun run qa run -- --root /path/to/any-repo --config qa-target.yaml --strict
```

If the API needs a login, put it in an environment variable and add `--auth-env NAME`.

Outputs are written to `.qa-reports/qa-findings.{json,md}` (or `.sdd/audit/qa/qa-findings.{json,md}` inside SDD Forge projects).

### Reading the Result

"0 findings" says nothing without the number of checks behind it, so the report has both:

- **`Checks`**: how many checks gave an answer, per surface. A surface without one does not count as evaluated.
- **`UNTESTED`** (`required: true` in the JSON): what you asked for and did not run, for example because a file is missing, a tool is not installed or the request budget is used up. This is never reported as a bug of the product.
- **`Skipped`**: what nobody asked for, but you should know. For example the operations that change data, or a page that scripts fill in.

| Exit code of `--strict` | Meaning |
|---|---|
| `0` | Everything you asked for was checked, without critical or high bugs |
| `1` | Critical or high bugs |
| `2` | No such bugs, but something you asked for was not tested |

---

## 2. Declarative `qa-target.yaml` (UI + API + Any Database)

```yaml
version: "1.0.0"
environment: local          # local | disposable | staging | production
min_repro_runs: 2           # 2/2 consistent failures -> verified; 1/2 -> non-blocking flaky
# Privileged switches (--allow-mutations --env local|disposable, --allow-external-runners,
# --allow-mcp-exec, --allow-external-evals) are CLI-only and ignored in qa-target.yaml.
allow_hosts: []             # Non-loopback hosts require BOTH allow_hosts AND CLI --allow-non-local
budgets:
  max_requests: 200
  max_duration_ms: 60000
  max_artifact_bytes: 262144
  max_redirects: 3

requirements:
  - PRD.md

surfaces:
  ui:
    url: http://127.0.0.1:3000
    routes:
      - /
      - {path: /orders, expect_text: ["Orders"]}   # Text for this page
    expect_text: ["My Shop"]                       # Text on at least one of the pages
    forbid_text: ["Unhandled Runtime Error", "TypeError:"]
    # Optional: runs locally installed Playwright CLI when present (never auto-downloads)
    playwright_spec: tests/e2e/smoke.spec.ts

  api:
    base_url: http://127.0.0.1:8000
    openapi: openapi.json       # Calls the GET routes and compares the answers with their schemas
    hurl_dir: qa/hurl           # Optional: runs `hurl --test` if on PATH
    routes:
      - name: Health endpoint
        method: GET
        path: /health
        expected_status: 200
        expect_json_keys: ["status"]
      - {path: "/orders?limit=1", expected_status: 200, expect_max_items: 1}
      - {path: /admin/users, expected_status: 401, auth: false}                 # Without the login of --auth-env
      - {method: POST, path: /orders, json: {qty: -1}, expected_status: 422}    # Needs --allow-mutations --env local

  data:
    # Supported engines: sqlite | postgres | mysql | duckdb | mcp
    engine: sqlite
    path: data/warehouse.sqlite
    odcs: contracts/orders.odcs.yaml
    queries:
      - name: no_negative_revenue
        sql: "SELECT order_id, net_revenue FROM mart_orders WHERE net_revenue < 0"
        expect_max_rows: 0
        severity: critical
      - name: orders_non_empty
        sql: "SELECT COUNT(*) AS cnt FROM mart_orders"
        expect_min_rows: 1
```

### API Surface

From the OpenAPI file (3.x or Swagger 2), without any config, QA:

- **calls every `GET` operation** and compares the status and the JSON with the file. A documented 404 is no excuse when a list should be there. Ids for `/orders/{id}` come from the answer of `/orders`, else from an `example`; with an invented id only a crash or a wrong shape counts.
- **tries wrong input**: an unknown id, and values the file forbids. How the API refuses them is its choice, but it may not crash.
- **tests the login**: an operation with `security` may not answer without a login, or with a wrong one. With `--auth-env NAME` it is also called with the right one. The file says in which header; `surfaces.api.auth: {header, scheme}` says it when the file does not.

Operations that change data are listed, not called. Write a route with a `json` body for them. Paths of routes are under `base_url`, also when that has a path of its own (`http://127.0.0.1:8000/api/v1`).

### UI Surface

QA reads the HTML and runs no scripts. It checks the status, the texts, leaked secrets, and that every script, style and image from the same host exists. A text that a script may add counts as not tested, because only a browser can tell: use `playwright_spec`.

### Database-Agnostic Data Surface (Not Just SQLite)

| `surfaces.data.engine` | How It Connects (Strictly Read-Only, Zero npm Deps) |
|---|---|
| **`sqlite`** *(default)* | Built-in `bun:sqlite` (`{ readonly: true }` + `PRAGMA query_only = ON`) + ODCS v3 contract checks. |
| **`postgres` / `mysql`** | Built-in Bun 1.3 `Bun.sql` using env-only `dsn_env: QA_DB_URL` (inline credentials in config are rejected). |
| **`duckdb`** | Auto-detected `duckdb -readonly -json` CLI (supports DuckDB files, Parquet, and Iceberg tables). |
| **`mcp`** | Invokes any read-only warehouse/DB MCP server (`mcp_server` + `mcp_tool` in `.mcp.json` — e.g. Snowflake, BigQuery, Databricks, Postgres, or `sqlite-readonly-mcp`). |

**ODCS quality rules.** With `odcs:` set and a SQLite file, QA runs the contract's `sql` rules and the library metrics `nullValues`, `missingValues`, `invalidValues`, `duplicateValues` and `rowCount`, on tables (`schema[].quality`) and columns (`properties[].quality`). A rule it cannot run (`text`, `custom`, a variable without a default) and a contract it cannot check (another engine, a missing file) are listed under **Skipped**. Read that list: "0 findings" does not cover what is on it.

Every engine passes through the same mechanical `validateReadOnlySql()` wall (`SELECT` / `WITH` / `PRAGMA` / `EXPLAIN` only; DML/DDL/multi-statement queries are blocked).

### Semantic / Enterprise Context Layer (`surfaces.semantic` — `IMP-023`)

- **Structured parsers (zero external npm deps):** dbt/MetricFlow YAML, Cube YAML, Snowflake Cortex YAML, Power BI `model.bim` JSON, and generic semantic YAML. Raw `.tmdl` is explicitly skipped unless a structured exporter (`pbi-tools`) is installed.
- **Checks:** Duplicate metric names (`critical`), ambiguous synonyms (`high`), missing certified KPI governance (`description`/`owner`/`grain`), explicit PII dimensions (`critical` blocking vs. name-only `medium` warning), read-only physical table/column verification, and **live KPI reconciliation** (strictly `GET`, read-only `mcp`, or fixed allowlisted `mf`/`dbt`/`cubejs` subcommands against read-only SQL/golden values with `tolerance_abs` & `tolerance_pct`).

### AI Products Behavioral & Safety Surface (`surfaces.ai` — `IMP-024`)

- **Safe transport wall:** Active HTTP `POST` inference is permitted **only** in `environment: local|disposable` (never `staging`/`production`, where captured offline `import_results_jsonl` transcripts are evaluated with SHA-256 provenance).
- **Checks:** JSON Schema adherence, `must_include`, `forbid_patterns`, `must_cite`, `expect_refusal`, latency/token/cost ceilings (missing token/cost metadata reported as *unavailable*, never `0`), read-only SQL KPI reconciliation, synthetic canary/PII safety probes (halting immediately on first critical disclosure), aggregate `min_pass_rate` + `min_sample_size` evaluation (`schemaVersion: "1.1.0"`), and opt-in fixed-argv `promptfoo` / `pytest` adapters confined to target root.

---

## 3. Tool-First Strategy (Zero External npm Dependencies)

`bun run qa` never installs npm or Python packages behind your back:
- **Built-in (`$0.00`, zero install):** Bun `fetch` HTTP/OpenAPI contract probes, UI HTML + same-origin static-asset checks, read-only `bun:sqlite` / `Bun.sql` / ODCS reconciliation, and generic read-only MCP warehouse queries.
- **Auto-detected external tools (used automatically when on `PATH`):** `playwright`, `schemathesis`, `hurl`, `duckdb`, `psql`, `soda`, `dbt`. When an external tool is absent, `skippedSurfaces[]` logs the exact reason while built-in checks still run.

---

## 4. Safety Guardrails & Anti-"Bug Slop" Policy

1. **Loopback-Only Default, Streaming Caps & Redirect SSRF Revalidation:** Only `127.0.0.1`, `localhost`, and `[::1]` are contacted by default. Every `3xx` redirect `Location` hop is revalidated so a loopback endpoint cannot bounce the QA runner to internal/cloud metadata IPs (`169.254.169.254`). Non-local hosts require **both** `allow_hosts` in config **and** CLI `--allow-non-local` (and `QA_ALLOWED_HOSTS` only includes remote hosts when `--allow-non-local` is set). HTTP and AI probes keep their `AbortController` timeout active through streaming body reads, cancelling streams immediately at `max_artifact_bytes`.
2. **CLI-Only Privileged Opt-Ins & External Runner Trust Boundary:** Repo `qa-target.yaml` can **never** self-authorize mutations, external runners, MCP command execution, live AI `POST` inference, external AI evals, or Postgres/MySQL `dsn_env` selection — those require explicit operator CLI flags with strict boolean parsing (`--allow-mutations --env local|disposable`, `--allow-external-runners`, `--allow-mcp-exec`, `--allow-mcp-env V1,V2`, `--allow-external-evals`, `--dsn-env VAR`, `--auth-env VAR`). A login leaves this machine only for a host the operator names on the command line. External binaries (`schemathesis`, `hurl`, `playwright`, `duckdb`, `mf`, `dbt`, `cubejs`) resolve strictly from system `PATH` (never repo `node_modules/.bin`), MCP commands never expand ambient secrets into CLI `args`, and QA `.mcp.json` `env` blocks only expand ambient vars explicitly listed in `--allow-mcp-env`. `environment: production` unconditionally blocks mutations and live AI `POST`. Hurl runs with `--max-redirs 0` and statically rejects non-`.hurl` targets, empty audits, `location`, `connect-to`, `resolve`, `proxy`, `unix-socket`, `output`, non-allowlisted hosts, dynamic URL templates, and non-standard/unauthorized HTTP methods. **Playwright trust boundary:** `--allow-external-runners` executes local Playwright specs as trusted local code (passing `QA_BASE_URL`, `QA_ALLOWED_HOSTS`, `QA_ALLOW_MUTATIONS`, without network-sandboxing browser code — run only on trusted/disposable repos or inside a network-isolated container).
3. **Real Read-Only DB Transactions, Host-Checked DSNs & Report-Subfolder Confinement:** Postgres (`SET TRANSACTION READ ONLY`) and MySQL (pinned `reserve()` connection + `START TRANSACTION READ ONLY`, failing closed without `reserve()`) execute inside real read-only transactions + unconditional `ROLLBACK` + dangerous-function blocking, validate DSN hostnames against loopback / `allow_hosts + --allow-non-local`, and require CLI `--dsn-env` (always connect using a least-privilege read-only DB role). Report output paths (`output.*`) in repo config are strictly confined inside a dedicated report subdirectory (`.qa-reports/` / `.sdd/audit/qa/` or operator `--out <subdir>`; `--out .` is refused) with `lstatSync` + `realpathSync` checks on every segment, and OpenAPI specs are likewise repo-confined and size-capped (2 MB).
4. **2/2 Repro Confirmation (`verified` vs. `flaky`):** Every failing probe is re-executed `min_repro_runs` times (default `2`). Only consistent `2/2` failures become `status: "verified"` and count toward `--strict` blocking failures; intermittent `1/2` failures are quarantined as non-blocking `flaky`.
5. **Deduplication & Deep Secret/PII Redaction:** Findings collapse deterministically by SHA-256 fingerprint (`surface + target + failureClass + normalizedSignature`), and all outputs (including `evidence[]` and DB row samples) scrub `SECRET_PATTERNS`, multiline PEM private-key blocks, plaintext JSON and `key=value` / `key: value` credentials (`password`, `token`, `secret`, `api_key`, `Bearer ...`), auth headers, sensitive URL query parameters, and raw email/phone/SSN/credit-card PII.

---

## 5. Failure Video & Replay Recording + Factory Bounded Retries

### Cross-Platform Failure Evidence (macOS, Windows, Linux, Headless CI)
When debugging `2/2` confirmed bugs locally, opt into retain-on-failure recording via CLI flags (**never** auto-installs FFmpeg/Playwright/asciinema and **unconditionally blocked** on `staging`/`production`):

```bash
# Built-in zero-dep redacted asciicast v2 (.cast) + CSP-safe offline replay.html
# (+ Playwright trace.zip if --allow-external-runners and Playwright is on PATH)
bun run qa run -- --root /path/to/repo --config qa-target.yaml --env local --record-trace

# Also record Playwright .webm video on UI spec failure
bun run qa run -- --root /path/to/repo --config qa-target.yaml --env local --allow-external-runners --record-video
```

- **Zero-dep built-in replay everywhere:** Every `2/2` verified finding emits `repro.cast` (standard asciicast v2) + a self-contained offline `replay.html` (`Content-Security-Policy: default-src 'none'`, fully scrubbed by `redactQaText()`).
- **Playwright UI traces & video:** `--record-trace` passes `--retries=0 --trace=retain-on-failure`; `--record-video` wraps Playwright in a temporary config with `video: "retain-on-failure"`. Pending captures for passing or flaky (`1/2`) probes are deleted immediately. With `--retain-on-pass` next to one of them, what passed is recorded and kept too; a flaky one still is not.
- **Self-gitignored & bounded:** `<reportDir>/evidence/.gitignore` (`*`) is written automatically so `git add -A` never stages evidence; artifacts are capped at 50 MB each, 200 MB total, and the latest 5 runs. Each run stages its captures in folders of its own (`evidence/.pending/<run>/<probe>/`) and removes only those, so runs that share a report folder do not delete each other's recordings; what a crashed run left is removed by the next one. Repo `qa-target.yaml` keys `record_video` / `record_trace` are ignored with a `security_fence` notice.
- **Privacy disclaimer:** Browser video (`.webm`) and trace screenshots contain raw pixels that cannot be mechanically redacted (`redaction: "unredactable-pixels"`). Use synthetic local test data only.

### Opt-In Container + Egress-Filtered Sandbox (`--sandbox=docker|podman`)
To isolate Playwright UI specs or Factory CLI workers from host credentials, `$HOME`, and arbitrary outbound networks (inspired by OpenBot's `agent-computer` with zero proprietary dependencies):

```bash
# Credential-free containerized Playwright QA (read-only repo mount, --cap-drop=ALL, single-port loopback egress proxy)
bun run qa run -- --root /path/to/repo --config qa-target.yaml --env local --allow-external-runners --sandbox docker

# Linux hosts with gVisor installed can harden further:
bun run qa run -- --root /path/to/repo --config qa-target.yaml --env local --allow-external-runners --sandbox docker --sandbox-runtime runsc
```

- **Fail-closed:** If `--sandbox` or `--sandbox-runtime=runsc` is requested and unavailable (e.g., `runsc` on macOS Docker Desktop), execution fails explicitly rather than silently falling back to the host. The image is never pulled by itself: get it first (`docker pull mcr.microsoft.com/playwright:v1.52.0-noble`).
- **DNS-rebinding-safe egress filter:** Host-side zero-dep Bun proxy resolves each allowlisted domain once, blocks cloud metadata (`169.254.0.0/16`, `fd00:ec2::254`), RFC1918 private networks, CGNAT, and unauthorized loopback ports, dials the exact validated IP, and logs every decision to `egress.jsonl` next to the report. It lets only the usual ports of a host through (443, 80 for plain HTTP) and the port of the target. The browser is told to use it; it is a filter and no wall (`proxy-env-only`).

### SDD Factory Bounded Retry Loops & Automatic `STALLED` Replay
In `.sdd/config.yaml`, `factory` enforces bounded retries across both implementation review fixes and Stage 6 `runtime_verify` repairs:
- `factory.max_fix_cycles` (default `2`): per-stage review fix cap.
- `factory.verify_fix_cycles` (`0..5`, default `2`): bounded Stage 6 `runtime_verify` repair attempts for app/assertion defects (transient `environment` / `timeout` failures remain isolated as `ENVIRONMENT_FAILURE`). If the exact defect signature and working-tree diff SHA repeat unchanged, the factory immediately halts as `STALLED` rather than burning tokens.
- `factory.max_total_fix_cycles` (`1..50`, default `8`): cumulative retry ceiling across all stages combined.
- `factory.review_tie_breaker` (default `true`): when a reviewer refuses the same work twice in a row, an agent of another vendor that the project already uses says which findings are real defects. The others become warnings.
- **Automatic Failure Replay:** Whenever a factory run terminates as `STALLED` or fix-exhausted `BLOCKED`, `runFactory()` automatically writes a self-gitignored redacted `repro.cast` + offline `replay.html` under `.sdd/audit/evidence/<runId>/` and returns its relative path in `result.failureReplayPath`.

---

## 6. How Good Is It?

[`evals/qa-shop/`](../../evals/qa-shop/) has a small shop with known bugs, each behind its own switch. `bun run qa:shop` switches them on one at a time and shows which ones QA finds, with only addresses and files (`Flags`) and with a config written from the requirements (`Config`). It also runs QA on the shop without bugs, where it may find nothing.

[`bugs.ts`](../../evals/qa-shop/bugs.ts) says which bugs QA is expected to find, and `tests/qa-shop.test.ts` holds it to that. The others need someone who tries things out: a button that does nothing, a delete that does not delete. To let an agent try, start the shop with `bun run qa:shop serve <new folder>` and give the agent that folder and the address, never this repository.

---

## 7. Consuming Findings via File or Read-Only MCP

Any coding agent (Claude Code, Codex, Antigravity, Cursor, or an SDD Factory fix loop) can consume the ledger directly from disk (`qa-findings.json` / `qa-findings.md`) **or** mount the strictly read-only stdio MCP server:

```bash
bun run qa mcp -- --report /path/to/.qa-reports/qa-findings.json
```

```json
{
  "mcpServers": {
    "sdd_qa_findings": {
      "command": "bun",
      "args": ["scripts/mcp/qa-findings-mcp.ts", "--report", ".qa-reports/qa-findings.json"]
    }
  }
}
```

Exposed tools (strictly read-only — **zero raw binary bytes, zero shell execution, and zero ledger mutation**):
- `qa_list_findings({ severity?, surface?, status?, limit? })` *(also returns `checks` and `notTested`)*
- `qa_get_finding({ id })`
- `qa_get_repro({ id })` *(includes sanitized `artifacts[]` relative paths when present)*

For copying the self-contained skill folder into an arbitrary non-SDD repository (including no-Bun workflows and customization instructions), see the co-located **[skills/standalone/black-box-qa/README.md](../../skills/standalone/black-box-qa/README.md)**. Inside SDD Forge projects, invoke **`/sdd-qa`** ([skills/core/sdd-qa/SKILL.md](../../skills/core/sdd-qa/SKILL.md)).
