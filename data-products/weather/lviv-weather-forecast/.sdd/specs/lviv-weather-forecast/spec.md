# Specification: Lviv Weather History, Forecast & Prediction Data Product

## Assumptions
1. Domain: `weather`. Location is fixed: `latitude=49.8397`, `longitude=24.0297`, `timezone=Europe/Kyiv`.
2. Source is the keyless Open-Meteo forecast API with `past_days=30` and `forecast_days=7` (about 37-38 daily rows). No credentials exist or are stored.
3. The pipeline is manual and on-demand only (DEC-OQ-4). No scheduler is configured.
4. All data is public and non-PII (DEC-OQ-1). `run_id` and `iceberg_snapshot_id` are system-generated, non-personal identifiers.
5. Latest state wins (DEC-OQ-8). Forecast vintages are not retained. One metrics row is kept per `run_id`.
6. Owner and steward are role aliases (`weather-owner@example.org`, `weather-steward@example.org`). Release publication must replace them with real accountable contacts.
7. The existing `odps.yaml` and ODCS contract describe a legacy `mart_lviv_weather_forecast` port. They are replaced as a breaking v2 change (DEC-OQ-2), subject to an owner-approved deprecation window (see Output Ports & Data Access).

## Requirements & Behavioral Scenarios

- REQ-01: [Ingest seam] `ingest` fetches the Open-Meteo Daily Payload through an injectable fetcher. The default fetcher calls the live API. Tests inject fixtures and make no network access.
- REQ-02: [Iceberg schema] `weather.lviv_daily_raw` is created idempotently via a `pyiceberg` SQLite catalog with columns `weather_date`, `temp_max_c`, `temp_min_c`, `temp_mean_c`, `precipitation_mm`, `wind_max_kmh`, `weather_code`, `record_type`, `ingested_at_utc`. It is unpartitioned.
- REQ-03: [Idempotent Iceberg write] Each run atomically replaces the full table contents. Exactly one row per `weather_date` results, and the resulting snapshot ID is captured. Re-running the same window yields identical row counts and zero duplicates. It also yields an identical content checksum (see REQ-19).
- REQ-04: [Record type] `record_type='historical'` for `weather_date <= reference_date`, otherwise `'forecast'`. `reference_date` is a parameter, so historical replay is deterministic.
- REQ-05: [Key guards] A null or duplicate `weather_date` in the payload fails the run before any write. Null metrics are stored as NULL and never imputed.
- REQ-06: [Mean temperature] `temp_mean_c = (temp_max_c + temp_min_c) / 2` when both are non-null. Otherwise it is NULL.
- REQ-07: [Forecaster] A deterministic pure-Python forecaster `fit_predict(history, forecast_dates)` (`model_name="damped_trend_ar1_blend_v1"`) is fit on eligible historical rows sorted ascending by `weather_date`. For temperature (`temp_mean_c`, excluding NULLs, yielding `n` values `y[0..n-1]`): if `n == 0`, return `NULL` for all horizons; if `n == 1`, return `round(y[0], 4)` for all horizons; for `n >= 2`, compute rolling mean `m7 = mean(y[-min(7, n):])`, OLS slope `b` of `y` on `t = 0..n-1`, damped trend `T_trend(h) = y[n-1] + b * sum_{k=1..h} (0.85 ** k)`, AR(1) lag-1 persistence `rho = clamp(sum((y[t]-m7)*(y[t-1]-m7)) / sum((y[t-1]-m7)**2), -0.9, 0.9)` when `n >= 3` and denominator `> 1e-12` else `0.5`, AR(1) forecast `T_ar1(h) = m7 + (rho ** h) * (y[n-1] - m7)`, and blended forecast `predicted_temp_mean_c(h) = round(0.4 * T_trend(h) + 0.4 * T_ar1(h) + 0.2 * m7, 4)` for horizon index `h = 1..len(forecast_dates)` (sorted ascending by `weather_date`). For precipitation (`precipitation_mm`, excluding NULLs, yielding `n_p` values): if `n_p == 0`, return `NULL`; otherwise compute `p7 = mean(last min(7, n_p))`, `p_all = mean(all n_p)`, and `predicted_precip_mm(h) = round(max(0.0, (0.7 ** h) * p7 + (1.0 - 0.7 ** h) * p_all), 4)`. Identical inputs always yield byte-identical outputs.
- REQ-08: [Backtest] Temperature MAE and RMSE are computed via deterministic 1-step-ahead (`h=1`) walk-forward evaluation over the latest up to 7 historical rows that have non-null `temp_mean_c` AND at least 2 prior historical rows with non-null `temp_mean_c` (fitting REQ-07 strictly on strictly earlier rows for each test date). Rows missing `temp_mean_c` or lacking 2 prior non-null rows are excluded. `train_days` equals total non-null historical temperature rows; `backtest_days` equals the evaluated count. `mae_temp_c = round(mean(|pred - actual|), 4)` and `rmse_temp_c = round(sqrt(mean((pred - actual)**2)), 4)`; when `backtest_days == 0`, both metrics are `NULL`.
- REQ-09: [Daily mart] `mart_lviv_weather_daily` has `PRIMARY KEY (weather_date)`. It is built from the latest Iceberg snapshot, one row per date. Predictions are LEFT JOINed 1:1 by date. `predicted_*` and the delta are NULL on historical rows. The delta is `predicted_temp_mean_c - temp_mean_c`.
- REQ-10: [Metrics mart] `mart_lviv_model_metrics` has `PRIMARY KEY (run_id)`. `run_id` is deterministic and derived only from stable logical inputs: a SHA-256 of the reference date, the model name, and a source-content digest (SHA-256 over the canonically sorted, serialized raw rows written to `weather.lviv_daily_raw`, excluding `ingested_at_utc` and any snapshot ID). `iceberg_snapshot_id` is recorded as an attribute and is never a `run_id` input, because REQ-03's full-table replacement yields a new snapshot ID on every run. A rerun over an identical source window and reference date therefore produces the same `run_id`, upserts the row (refreshing `iceberg_snapshot_id` and `evaluated_at_utc`), and never duplicates it.
- REQ-11: [Idempotent serving write] All DDL uses `CREATE TABLE IF NOT EXISTS`. Each run writes in a single SQLite transaction. A failure inside that transaction rolls back and leaves the previous SQLite contents intact. Atomicity is per store, with no cross-store rollback: if serving fails after a successful Iceberg write, Iceberg keeps the new snapshot, SQLite keeps its prior contents, the run exits non-zero, and the next successful run converges both. A test injects a failure in `build_marts` after `write_raw` and asserts the previous SQLite rows are unchanged, the exit is non-zero, and a rerun restores REQ-12 parity.
- REQ-12: [Parity] `mart_lviv_weather_daily` row count equals the Iceberg row count after each run.
- REQ-13: [Read-only app] `app.py` opens `data/serving.sqlite` read-only (`mode=ro`). It generates self-contained `app/index.html`, and never writes to SQLite or Iceberg.
- REQ-14: [Dashboard content] The dashboard shows the historical temperature series, the Open-Meteo forecast, the model prediction, a precipitation chart, MAE/RMSE cards, the snapshot ID, the freshness timestamp, and a 7-day comparison table. It also shows the experimental-prediction disclaimer and Open-Meteo attribution.
- REQ-15: [CLI] `uv run python -m lviv_weather.pipeline` runs ingest, serve, and app end-to-end. `--serve` starts a local read-only HTTP server. A `--reference-date` option enables deterministic replay.
- REQ-16: [Contracts] `odps.yaml` (ODPS 4.0) and `contracts/odcs/lviv-weather-forecast.odcs.yaml` (ODCS v3.1) match the live schemas of both marts. They declare two SQLite output ports at `data/serving.sqlite` with authentication `none`. They also declare the classification, license, SLA, and quality objectives below.
- REQ-17: [Reconciliation] `scripts/reconcile.py` verifies snapshot readability, row parity, zero NULL keys, an idempotent double run, valid HTML, and the quality rules. It appends one sanitized TSV row to `.sdd/audit/lviv-weather-forecast.tsv`.
- REQ-18: [Offline tests] `uv run pytest -q` passes offline. It uses injected fetchers and temporary directories for the real Iceberg and SQLite.
- REQ-19: [Checksum stability] For the same source window and `reference_date`, two consecutive runs must produce identical row counts AND identical content checksums. The checksum is a SHA-256 over the canonically sorted (by primary key), serialized rows of `weather.lviv_daily_raw`, `mart_lviv_weather_daily`, and `mart_lviv_model_metrics`. Volatile audit and lineage columns are excluded from the checksum: `ingested_at_utc`, `updated_at_utc`, `evaluated_at_utc`, and `iceberg_snapshot_id`. All other columns, including predictions, MAE, and RMSE, must be byte-identical across reruns. `scripts/reconcile.py` runs the pipeline twice with a fixed `reference_date` and fixture fetcher, compares per-table row counts and checksums, and fails on any mismatch. The audit row records both checksums.

## Product Details & Ownership
- Name: Lviv Weather History, Forecast & Prediction Data Product. `productID` is `weather-lviv-weather-forecast-v1` until the v2 projection is authored.
- Value proposition: a reproducible local comparison of recent Lviv observations, Open-Meteo forecasts, and transparent statistical predictions.
- Owner is `weather-owner@example.org`. Steward is `weather-steward@example.org`.
- Visibility is `public`. Status is `draft` until Gate 6 promotion, then `active`.

## Output Ports & Data Access
- Two SQL output ports on `data/serving.sqlite`: `mart_lviv_weather_daily` (grain `weather_date`) and `mart_lviv_model_metrics` (grain `run_id`).
- Access is read-only, local file, authentication `none`.
- The legacy `mart_lviv_weather_forecast` warehouse port is removed. This is a breaking change that needs Gate 3 owner approval.
- Deprecation window: the legacy port is marked `deprecated` in the v1 ODPS and ODCS with a sunset date. The window is 30 calendar days from the date the data product owner approves it at Gate 3. The approved window start, sunset date, and approver are recorded in `.sdd/context.yaml` and the audit TSV. The v1 manifest stays published and the legacy port stays documented until the sunset date. The v2 manifest (major-version bump, new `productID`) ships alongside v1 during the window. The legacy port is removed only after the sunset date has passed. Without a recorded owner-approved window, the removal is blocked at Gate 3. As the product is a local file with no known external consumers, the owner may approve a shorter window, but must record it explicitly.

## Entities & Grain
| Entity | Store | Grain / Key |
|---|---|---|
| `weather.lviv_daily_raw` | Iceberg | one row per `weather_date` |
| `mart_lviv_weather_daily` | SQLite | PK `weather_date` |
| `mart_lviv_model_metrics` | SQLite | PK `run_id` |

`mart_lviv_weather_daily` columns: `weather_date`, `temp_max_c`, `temp_min_c`, `temp_mean_c`, `precipitation_mm`, `wind_max_kmh`, `weather_code`, `record_type`, `predicted_temp_mean_c`, `predicted_precip_mm`, `delta_temp_c`, `iceberg_snapshot_id`, `updated_at_utc`.

`mart_lviv_model_metrics` columns: `run_id`, `model_name`, `train_days`, `backtest_days`, `mae_temp_c`, `rmse_temp_c`, `iceberg_snapshot_id`, `evaluated_at_utc`.

## Transformations & Join Semantics
- Driving set: the deduplicated latest Iceberg snapshot, one row per `weather_date` (DEC-OQ-6).
- Observed and Open-Meteo values map 1:1 from that row.
- Predictions are LEFT JOINed on `weather_date`. The prediction set must be unique by date and exist only for forecast dates.
- Join keys must be non-null and unique before materialization, which prevents fan-out.
- A successful run overwrites the latest rows and keeps no forecast vintages.

## Data Quality Rules
1. `weather_date` is 100% unique and non-null in both the Iceberg table and the daily mart. `run_id` is 100% unique and non-null in the metrics mart.
2. Iceberg and daily mart row counts match exactly.
3. `record_type` is in {`historical`, `forecast`}.
4. Non-null temperatures are within -50..50 C. Non-null `precipitation_mm` and `wind_max_kmh` are >= 0.
5. `predicted_*` and `delta_temp_c` are populated only on forecast rows.
6. The ODPS, ODCS, and live SQLite schemas agree.
7. Rerun stability: row counts and content checksums (REQ-19, volatile timestamp and snapshot columns excluded) are identical across two runs of the same window and `reference_date`.
8. Stage 6 executes all of these checks.

## PII Treatments
- There are zero PII columns. Every column in the Iceberg table and both marts is classified `public`.
- `run_id` and `iceberg_snapshot_id` are system-generated and non-personal.
- No credentials or PII are stored or logged. Test fixtures contain only meteorological values.
- No masking or hashing is required. Reconciliation scans outputs and the audit row for credential-shaped and email/phone-shaped strings.

## SLA & Schedule
- The schedule is manual on-demand CLI only. There is no cron.
- Backfill is an idempotent rerun of the bounded window (`past_days=30`, `forecast_days=7`) with a parameterized `reference_date`. Broader history is out of scope.
- Freshness: `updated_at_utc` is no more than 24 hours before the most recent successful requested run (`updateFrequency` 1440 minutes).
- Latency: 99% of pipeline runs complete within 120000 ms.

## SLA Objectives
- The ODPS declares exactly two objectives: freshness (1440 minutes) and pipeline completion (99 percent within 120000 milliseconds).
- The legacy 99.5% uptime and 60-minute latency objectives are removed. No availability is promised for a local file.
- Both objectives are defined once and reused through `$ref`.

## Licensing & Pricing Plans
- License is SPDX `CC-BY-4.0`. Open-Meteo is attributed in ODPS metadata, docs, and the dashboard.
- Redistribution and commercial reuse are allowed with attribution. There are no additional restrictions.
- One free public plan at 0.00 USD, with no metering or quota.
- Gate 2 approvals (data_product_owner, legal_counsel) are recorded. Gate 3 re-confirms the v2 breaking change.

## Legal, Ethical & PII Governance
- Predictions are experimental statistical estimates, not official forecasts or safety advice. They must not be used for emergency or life-safety decisions.
- The disclaimer appears in the ODPS description, docs, and dashboard. It states the 30-day training window, the 7-day horizon, source gaps, and uncertainty.
- The product processes no personal data. The lat/lon is a city centroid.

## Warnings & Known Caveats
- The model is simple, so accuracy is limited. MAE and RMSE are reported on only 7 days.
- Open-Meteo may return null metrics. They are stored as NULL and reduce backtest coverage.
- The API may include today in the window, so the live row count can be 37 or 38.
- The product has no live uptime guarantee. Freshness is relative to the last manual run.
- `Europe/Kyiv` date boundaries apply to `reference_date`.
- The owner and steward placeholders must be replaced before publication.

## Public Testing Seams
See `design.md` for what each seam catches and misses. The seams are:
1. `ingest.fetch_daily` (injectable fetcher) and `ingest.write_raw`.
2. `serve.build_marts` (Iceberg snapshot to SQLite upsert).
3. The read-only query layer `app.render_dashboard`.
4. The `pipeline` CLI.
5. The contract validators (`validate-odps.ts`, ODCS conformance).

## Out of Scope
- Scheduling, cron, or orchestration.
- History beyond the 30-day window, and forecast vintages.
- Other locations, authentication, or multi-user serving.
- Official forecast claims, ML models beyond the statistical blend, and any write path from the app.
