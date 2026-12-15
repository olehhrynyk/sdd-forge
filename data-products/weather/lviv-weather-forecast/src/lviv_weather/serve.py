"""Serve seam: build both SQLite marts from the latest Iceberg snapshot in one transaction."""

import hashlib
import json
import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

from pyiceberg.catalog.sql import SqlCatalog

from lviv_weather.forecast import MODEL_NAME, fit_predict
from lviv_weather.ingest import TABLE

DDL = (
    """CREATE TABLE IF NOT EXISTS mart_lviv_weather_daily (
        weather_date TEXT PRIMARY KEY,
        temp_max_c REAL, temp_min_c REAL, temp_mean_c REAL,
        precipitation_mm REAL, wind_max_kmh REAL, weather_code INTEGER,
        record_type TEXT NOT NULL,
        predicted_temp_mean_c REAL, predicted_precip_mm REAL, delta_temp_c REAL,
        iceberg_snapshot_id INTEGER NOT NULL,
        updated_at_utc TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS mart_lviv_model_metrics (
        run_id TEXT PRIMARY KEY,
        model_name TEXT NOT NULL,
        train_days INTEGER NOT NULL, backtest_days INTEGER NOT NULL,
        mae_temp_c REAL, rmse_temp_c REAL,
        iceberg_snapshot_id INTEGER NOT NULL,
        evaluated_at_utc TEXT NOT NULL
    )""",
)

_DAILY_COLUMNS = (
    "weather_date", "temp_max_c", "temp_min_c", "temp_mean_c", "precipitation_mm",
    "wind_max_kmh", "weather_code", "record_type",
)


@dataclass(frozen=True)
class RunSummary:
    run_id: str
    iceberg_snapshot_id: int
    daily_rows: int
    iceberg_rows: int


def _assert_unique_keys(rows, source):
    dates = [r["weather_date"] for r in rows]
    if any(d is None for d in dates):
        raise ValueError(f"{source} rows contain a null weather_date")
    if len(set(dates)) != len(dates):
        raise ValueError(f"{source} rows contain duplicate weather_date keys")


def _run_id(reference_date, rows):
    canonical = json.dumps(
        [[str(r[c]) if r[c] is not None else None for c in _DAILY_COLUMNS]
         for r in sorted(rows, key=lambda r: r["weather_date"])]
    )
    digest = hashlib.sha256(canonical.encode()).hexdigest()
    return hashlib.sha256(f"{reference_date}|{MODEL_NAME}|{digest}".encode()).hexdigest()


def build_marts(warehouse_dir, sqlite_path, reference_date,
                clock=lambda: datetime.now(timezone.utc)):
    root = Path(warehouse_dir).resolve()
    data_warehouse = root / "warehouse"
    catalog = SqlCatalog(
        "default",
        uri=f"sqlite:///{root}/catalog.db",
        warehouse=f"file://{data_warehouse}",
    )
    table = catalog.load_table(TABLE)
    snapshot_id = table.current_snapshot().snapshot_id
    rows = table.scan(snapshot_id=snapshot_id).to_arrow().to_pylist()
    for row in rows:
        row["weather_date"] = row["weather_date"].isoformat()

    _assert_unique_keys(rows, "iceberg")

    history = [r for r in rows if r["record_type"] == "historical"]
    forecast_dates = [r["weather_date"] for r in rows if r["record_type"] == "forecast"]
    predictions, metrics = fit_predict(history, forecast_dates)
    _assert_unique_keys(predictions, "prediction")
    if sorted(p["weather_date"] for p in predictions) != sorted(forecast_dates):
        raise ValueError("prediction weather_date keys do not match forecast dates")
    predicted = {p["weather_date"]: p for p in predictions}
    run_id = _run_id(reference_date, rows)

    conn = sqlite3.connect(sqlite_path, isolation_level=None)
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            for ddl in DDL:
                conn.execute(ddl)
            conn.execute("DELETE FROM mart_lviv_weather_daily")
            for r in rows:
                p = predicted.get(r["weather_date"])
                p_temp = p["predicted_temp_mean_c"] if p else None
                delta = None if p_temp is None or r["temp_mean_c"] is None else p_temp - r["temp_mean_c"]
                conn.execute(
                    "INSERT INTO mart_lviv_weather_daily VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (*(r[c] for c in _DAILY_COLUMNS), p_temp,
                     p["predicted_precip_mm"] if p else None, delta,
                     snapshot_id, clock().isoformat()),
                )
            conn.execute(
                "INSERT INTO mart_lviv_model_metrics VALUES (?,?,?,?,?,?,?,?) "
                "ON CONFLICT(run_id) DO UPDATE SET iceberg_snapshot_id=excluded.iceberg_snapshot_id, "
                "evaluated_at_utc=excluded.evaluated_at_utc",
                (run_id, metrics["model_name"], metrics["train_days"], metrics["backtest_days"],
                 metrics["mae_temp_c"], metrics["rmse_temp_c"], snapshot_id, clock().isoformat()),
            )
            daily_rows = conn.execute("SELECT COUNT(*) FROM mart_lviv_weather_daily").fetchone()[0]
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
    finally:
        conn.close()
    return RunSummary(run_id, snapshot_id, daily_rows, len(rows))
