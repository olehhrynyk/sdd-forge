# Data & Database Black-Box Testing Playbook

Load this reference when the target repository owns SQL databases, data pipelines, marts, Parquet/Iceberg lakes, or ODCS contracts.

## Database-Agnostic Read-Only Adapters

`scripts/qa.js` supports multiple engines behind one mechanical read-only SQL wall (`SELECT` / `WITH` / `PRAGMA` / `EXPLAIN` only; single statement; zero DML/DDL):

| Engine (`surfaces.data.engine`) | Connection Mechanism | Works Without Bun? |
|---|---|---|
| **`sqlite`** *(default)* | Built-in `bun:sqlite` (`{ readonly: true }` + `PRAGMA query_only = ON`) + ODCS v3 contract checks | Use `sqlite3 -readonly <db> "<sql>"` |
| **`postgres` / `mysql`** | Built-in Bun `Bun.sql` via env-only `dsn_env: QA_DB_URL` | Use `psql "$QA_DB_URL" -v ON_ERROR_STOP=1 -c "SET TRANSACTION READ ONLY; ..."` |
| **`duckdb`** | Auto-detected `duckdb -readonly -json` CLI (DuckDB, Parquet, Iceberg) | Same `duckdb -readonly` CLI directly |
| **`mcp`** | Any configured read-only warehouse MCP (`mcp_server` + `mcp_tool` in `.mcp.json` — Snowflake, BigQuery, Databricks, Postgres) | Call the warehouse MCP tool directly |

**ODCS quality rules.** With `odcs:` set and a SQLite file, QA runs the contract's `sql` rules and the library metrics `nullValues`, `missingValues`, `invalidValues`, `duplicateValues` and `rowCount`, on tables (`schema[].quality`) and columns (`properties[].quality`). A rule it cannot run (`text`, `custom`, a variable without a default) and a contract it cannot check (another engine, a missing file) are listed under **Skipped**. Read that list: "0 findings" does not cover what is on it.

When `soda` or `dbt` are installed in the target repo, run their existing read-only check suites (`soda scan` / `dbt test --select ...`) before inventing custom queries.

## High-Signal Data Invariants to Probe

- **Completeness & Freshness**: non-empty target tables (`expect_min_rows: 1`), expected partition dates present, no stale watermarks.
- **Grain & Uniqueness**: `SELECT pk, COUNT(*) FROM mart GROUP BY pk HAVING COUNT(*) > 1` (`expect_max_rows: 0`).
- **Domain Bounds & Nullability**: negative amounts/revenues, impossible dates, NULL required keys (`expect_max_rows: 0`).
- **Referential Integrity**: orphan foreign keys vs. dimension tables.
- **PII Hygiene**: verify analytics/serving tables expose zero raw emails, phones, SSNs, or unhashed secrets.

## Safety Rules

- **Strictly read-only**: never execute `INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `CREATE`, `COPY`, `ATTACH`, multi-statement SQL, or side-effecting admin functions (`pg_terminate_backend`, `setval`, `pg_advisory_lock`, `lo_unlink`, `dblink`, `pg_read_file`).
- **Database-enforced `READ ONLY` transactions + least-privilege role**: Postgres executes `SET TRANSACTION READ ONLY` inside a transaction and MySQL executes `START TRANSACTION READ ONLY` on a dedicated/reserved connection, both followed by unconditional `ROLLBACK`. Because a privileged DB user can still invoke custom `SECURITY DEFINER` or volatile functions, **always connect using a dedicated read-only database role**.
- **Minimal MCP env + operator CLI opt-in**: `engine: mcp` requires operator CLI `--allow-mcp-exec` (never honored from repo `qa-target.yaml`), never expands secrets into `args`, and only expands ambient `process.env` placeholders inside `.mcp.json` `env` blocks for variable names explicitly granted via `--allow-mcp-env VAR1,VAR2`.
- **CLI-authorized, host-checked env-only DSNs**: Postgres and MySQL require explicit operator CLI `--dsn-env QA_DB_URL` (repo config cannot silently read ambient `DATABASE_URL`) and validate the resolved DSN host against loopback / `allow_hosts + --allow-non-local`. Never put inline `postgres://user:pass@...` strings in configs or reports.
