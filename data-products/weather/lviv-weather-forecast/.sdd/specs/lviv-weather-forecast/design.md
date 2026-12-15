# Design: Lviv Weather History, Forecast & Prediction Data Product

## Architecture
Open-Meteo API -> `ingest.py` (Iceberg `weather.lviv_daily_raw`, snapshot ID) -> `serve.py` (forecaster + SQLite marts in `data/serving.sqlite`) -> `app.py` (read-only, `app/index.html`). `pipeline.py` orchestrates all three. Paths are relative to the project root, with no hardcoded absolute paths. Everything runs through `uv run` on Python 3.11.

## Modules (deep, narrow interfaces)
- `ingest`: `fetch_daily(fetcher=default_fetcher) -> payload`, `write_raw(payload, reference_date, warehouse_dir) -> snapshot_id`. It owns schema validation, the key guards, `record_type`, and the atomic table overwrite.
- `forecast` (internal to `serve`): a pure function `fit_predict(history, forecast_dates) -> (predictions, metrics)` implementing `damped_trend_ar1_blend_v1` per REQ-07 & REQ-08 (temperature: `0.4 * T_trend(phi=0.85) + 0.4 * T_ar1(rho in [-0.9,0.9]) + 0.2 * m7`; precipitation: `max(0, 0.7**h * p7 + (1 - 0.7**h) * p_all)`; 1-step-ahead walk-forward backtest on up to 7 eligible trailing days). Zero I/O, deterministic to 4 decimal places.
- `serve`: `build_marts(warehouse_dir, sqlite_path) -> RunSummary`. It reads the latest snapshot, calls the forecaster, and upserts both marts in one transaction.
- `app`: `render_dashboard(sqlite_path, out_path)`, using a read-only connection (`file:...?mode=ro`).
- `pipeline`: a CLI (`--reference-date`, `--serve`).

## Public Testing Seams
| Seam | Catches | Misses |
|---|---|---|
| `ingest.fetch_daily` + `write_raw` with a fixture fetcher and temp warehouse | Schema, null/duplicate key guards, record_type split, overwrite idempotency, snapshot capture | Live API drift and real network failures |
| `serve.build_marts` against a real temp Iceberg and SQLite | Join fan-out, 1:1 parity, NULL handling, PK upsert, transaction rollback, metrics `run_id` idempotency | Forecast quality on real weather |
| `forecast.fit_predict` (pure) | Determinism, backtest denominators, empty-denominator NULLs | Integration with storage |
| `app.render_dashboard` on a seeded SQLite | Read-only access, disclaimer and attribution presence, valid HTML | Visual and browser rendering |
| `pipeline` CLI, run twice | Whole-flow idempotency (identical counts, zero duplicates) | Live-network behaviour (covered by `scripts/reconcile.py`) |
| `validate-odps.ts` and an ODCS-to-SQLite schema comparison | Contract and schema drift | Semantic correctness of the SLA values |

## Invariants
1. One row per `weather_date` at every layer.
2. The same inputs, `reference_date`, and fixture give identical mart contents and the same metrics `run_id` (derived from reference date, model name, and a source-content digest, never the snapshot ID). The columns that legitimately differ between reruns are `iceberg_snapshot_id` and the `ingested_at_utc`/`updated_at_utc`/`evaluated_at_utc` timestamps. The timestamps come from an injectable clock, so tests with a fixed clock and fixture compare equal on every column except the snapshot ID, which is excluded from the equality check.
3. Atomicity is scoped per store, with no cross-store rollback. A failure inside the Iceberg write leaves the previous Iceberg snapshot current. A failure inside the SQLite serving transaction rolls back and leaves the previous SQLite contents intact. Iceberg is written before the marts are built, so if `build_marts` fails after a successful Iceberg write, Iceberg holds the new snapshot while SQLite keeps its prior contents. The run exits non-zero, and the parity check (REQ-12) reports the mismatch. The next successful run re-reads the latest snapshot and converges both stores, so no compensation step is built. A failure before any write (key guards, fetch) changes neither store.
4. The app opens SQLite only through a read-only URI.
5. No secret or PII is ever present in logs, fixtures, or the audit rows.
6. The audit TSV is append-only, one sanitized line per entry.

## Breaking Change & Migration
The legacy `mart_lviv_weather_forecast` contract is replaced. The product moves to v2 and needs Gate 3 owner approval. There are no known consumers beyond the local dashboard, so no compatibility shim is built.

## Contract Projection
`odps.yaml` and the ODCS contract are authored in `/sdd-odps-author`, and are not hand-written in this stage. They reference the SLA and dataQuality profiles through `$ref`.
