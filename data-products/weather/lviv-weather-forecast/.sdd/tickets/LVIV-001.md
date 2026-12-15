# Ticket LVIV-001: Lviv Weather History, Forecast & Prediction End-to-End Data Product

## Goal
Build a real, locally runnable end-to-end Python Data Product for **Lviv, Ukraine** (`latitude=49.8397`, `longitude=24.0297`, `timezone=Europe/Kyiv`) that ingests live public weather data, persists an analytical lakehouse table in **Apache Iceberg**, builds a statistical temperature/precipitation prediction & serving layer in **SQLite**, and powers a clean interactive **HTML/Python dashboard application** reading from SQLite.

## End-to-End Architecture & Layers

1. **Public Data Source (No API Key Required)**
   - **Open-Meteo Forecast API**:
     `https://api.open-meteo.com/v1/forecast?latitude=49.8397&longitude=24.0297&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max,weather_code&timezone=Europe/Kyiv&past_days=30&forecast_days=7`
   - Zero PII (purely public meteorological observations & forecasts).
   - Provide an injectable HTTP client/fetcher seam so unit tests run 100% deterministically offline using fixtures, while live pipeline runs fetch real Open-Meteo data.

2. **Layer 1 — Python ETL & Apache Iceberg Lakehouse (`src/lviv_weather/ingest.py`)**
   - Uses `pyiceberg` (local SQLite catalog at `data/iceberg/catalog.db` + local warehouse at `data/iceberg/warehouse/`) and `pyarrow`.
   - Stores canonical daily weather observations & API forecasts in Iceberg table `weather.lviv_daily_raw` with explicit PyArrow/Iceberg schema (date, temp_max_c, temp_min_c, temp_mean_c, precipitation_mm, wind_max_kmh, weather_code, record_type [`historical`|`forecast`], ingested_at_utc).
   - Idempotent writes: re-running for the same window overwrites/replaces cleanly without creating duplicate dates, and records the Iceberg snapshot ID.

3. **Layer 2 — Statistical Prediction & SQLite Serving Layer (`src/lviv_weather/serve.py`)**
   - Reads the latest snapshot from the Apache Iceberg table (`weather.lviv_daily_raw`).
   - Fits a transparent, deterministic statistical forecast model (e.g., damped linear trend + rolling 7-day mean / AR(1) blend) on historical days (`record_type='historical'`):
     - Evaluates walk-forward / holdout backtest accuracy (MAE & RMSE on the most recent 7 historical days).
     - Produces 7-day predicted `predicted_temp_mean_c` and `predicted_precip_mm` alongside Open-Meteo's official forecast so the user can compare both side by side.
   - Materializes idempotent serving tables into local SQLite (`data/serving.sqlite`) with explicit `CREATE TABLE IF NOT EXISTS`, `PRIMARY KEY`, and transactional upsert/replace:
     - `mart_lviv_weather_daily` (`weather_date TEXT PRIMARY KEY`, observed/forecast temps, predicted temp/precip, record_type, delta vs Open-Meteo, iceberg_snapshot_id, updated_at_utc)
     - `mart_lviv_model_metrics` (`run_id TEXT PRIMARY KEY`, model_name, train_days, backtest_days, mae_temp_c, rmse_temp_c, iceberg_snapshot_id, evaluated_at_utc)

4. **Layer 3 — Interactive HTML / Python Dashboard (`src/lviv_weather/app.py` + `app/index.html`)**
   - Reads strictly from `data/serving.sqlite` (read-only query layer).
   - Generates a self-contained, polished interactive HTML dashboard (`app/index.html`) with inline SVG/Canvas charts showing:
     - 30-day Lviv historical mean/min/max temperatures + 7-day Open-Meteo forecast + 7-day statistical model prediction
     - Daily precipitation bar chart
     - Backtest MAE/RMSE KPI cards, latest Iceberg snapshot ID, and data freshness timestamp
     - Interactive table of upcoming 7-day predictions vs Open-Meteo forecast
   - Also provides a clean CLI (`uv run python -m lviv_weather.pipeline`) that runs all layers end-to-end and supports `--serve` to launch a local read-only Python HTTP server if desired.

5. **Layer 4 — Contracts, Tests & Stage 6 Reconciliation**
   - Update `odps.yaml` (ODPS 4.0) and `contracts/odcs/lviv-weather-forecast.odcs.yaml` (ODCS v3.1) to match the exact serving schema (`mart_lviv_weather_daily`), grain (`weather_date`), freshness SLA, and `public` non-PII classification.
   - Seam-based `pytest` unit & integration tests (all run via `uv run pytest -q` offline using injected fixtures + real local Iceberg & SQLite temp dirs).
   - Live reconciliation script (`scripts/reconcile.py`) that verifies Iceberg snapshot readability, Iceberg-to-SQLite row-count parity, zero NULL keys, idempotent double-run, valid HTML output, and appends a structured audit row to `.sdd/audit/lviv-weather-forecast.tsv`.
