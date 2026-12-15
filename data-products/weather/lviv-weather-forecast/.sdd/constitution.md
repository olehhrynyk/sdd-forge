# Constitution: Lviv Weather History, Forecast & Prediction Data Product (weather)

> **Primary Ticket / Product Brief:** Read `.sdd/tickets/LVIV-001.md` and `pyproject.toml` before making architectural or schema assumptions.

1. **Zero PII & Public Data Only:** This data product ingests strictly public meteorological observations and forecasts for Lviv, Ukraine (`49.8397, 24.0297`, `Europe/Kyiv`) from Open-Meteo. Never store or log credentials, API keys, or PII.
2. **Idempotent Lakehouse & Serving Writes:** Every Apache Iceberg write (`weather.lviv_daily_raw` via `pyiceberg[sql-sqlite]`) and every SQLite serving write (`data/serving.sqlite`) must be deterministic and idempotent (explicit `CREATE TABLE IF NOT EXISTS`, `PRIMARY KEY`, and atomic replace/upsert — re-running produces identical row counts with zero duplicates).
3. **Offline-Deterministic Tests, Live Pipeline:** All Python `pytest` unit/integration tests (`uv run pytest -q`) MUST run deterministically offline via injected fixture fetchers and temporary directories — never requiring live internet access inside `pytest`. Live pipeline runs (`uv run python -m lviv_weather.pipeline`) fetch live Open-Meteo data.
4. **Read-Only Serving App & Verification:** The HTML/Python dashboard (`src/lviv_weather/app.py` -> `app/index.html`) reads strictly from `data/serving.sqlite` using read-only SQLite access and never mutates Iceberg or serving tables.
5. **Contract Synchronization:** Keep `odps.yaml` (ODPS 4.0) and `contracts/odcs/lviv-weather-forecast.odcs.yaml` (ODCS v3.1) synchronized with the live SQLite serving schema (`mart_lviv_weather_daily`).
6. **Clean Python 3.11 + `uv` Runtime:** Run all Python commands via `uv run` (using the `pyproject.toml` + `uv.lock` Python 3.11 environment). Never hardcode absolute filesystem paths.
7. **Append-Only Sanitized Audit Trail:** Every scan, test, and reconciliation entry appended to `.sdd/audit/lviv-weather-forecast.tsv` must be a single tab-separated line (`timestamp\tstage\tactor\tcommand\tverdict\tdetail`).
