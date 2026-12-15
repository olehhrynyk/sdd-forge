import sqlite3

import pytest

from lviv_weather.ingest import fetch_daily, write_raw
from lviv_weather.serve import build_marts


@pytest.fixture
def ingested(fixture_fetcher, reference_date, warehouse_dir, clock):
    write_raw(fetch_daily(fixture_fetcher), reference_date, warehouse_dir, clock=clock)
    return warehouse_dir


def query(path, sql):
    with sqlite3.connect(path) as conn:
        return conn.execute(sql).fetchall()


def test_parity_and_prediction_only_on_forecast_rows(ingested, serving_db_path, reference_date, clock):
    summary = build_marts(ingested, serving_db_path, reference_date, clock=clock)
    assert summary.daily_rows == summary.iceberg_rows == 37
    assert query(serving_db_path, "SELECT COUNT(*) FROM mart_lviv_weather_daily") == [(37,)]
    assert query(serving_db_path, "SELECT COUNT(*) FROM mart_lviv_weather_daily "
                 "WHERE record_type='historical' AND (predicted_temp_mean_c IS NOT NULL "
                 "OR predicted_precip_mm IS NOT NULL OR delta_temp_c IS NOT NULL)") == [(0,)]
    forecast = query(serving_db_path, "SELECT COUNT(*) FROM mart_lviv_weather_daily "
                     "WHERE record_type='forecast' AND predicted_temp_mean_c IS NOT NULL")
    assert forecast[0][0] > 0
    assert query(serving_db_path, "SELECT COUNT(*) FROM mart_lviv_weather_daily "
                 "WHERE record_type='forecast' AND temp_mean_c IS NOT NULL AND "
                 "abs(delta_temp_c - (predicted_temp_mean_c - temp_mean_c)) > 1e-9") == [(0,)]


def test_rerun_upserts_single_metrics_row(ingested, serving_db_path, reference_date, clock):
    first = build_marts(ingested, serving_db_path, reference_date, clock=clock)
    second = build_marts(ingested, serving_db_path, reference_date, clock=clock)
    assert first.run_id == second.run_id
    assert query(serving_db_path, "SELECT COUNT(*) FROM mart_lviv_model_metrics") == [(1,)]
    assert query(serving_db_path, "SELECT COUNT(*) FROM mart_lviv_weather_daily") == [(37,)]


def test_run_id_independent_of_snapshot_id(
    fixture_fetcher, ingested, serving_db_path, reference_date, clock
):
    first = build_marts(ingested, serving_db_path, reference_date, clock=clock)
    write_raw(fetch_daily(fixture_fetcher), reference_date, ingested, clock=clock)
    second = build_marts(ingested, serving_db_path, reference_date, clock=clock)
    assert first.iceberg_snapshot_id != second.iceberg_snapshot_id
    assert first.run_id == second.run_id
    assert query(serving_db_path, "SELECT COUNT(*) FROM mart_lviv_model_metrics") == [(1,)]


def test_failure_rolls_back_and_rerun_restores_parity(
    fixture_fetcher, ingested, serving_db_path, reference_date, clock
):
    build_marts(ingested, serving_db_path, reference_date, clock=clock)
    before = query(serving_db_path, "SELECT * FROM mart_lviv_weather_daily ORDER BY weather_date")
    metrics_before = query(serving_db_path, "SELECT * FROM mart_lviv_model_metrics")

    payload = fetch_daily(fixture_fetcher)
    payload["daily"]["temperature_2m_max"][0] += 5
    write_raw(payload, reference_date, ingested, clock=clock)

    calls = iter(range(5))

    def failing_clock():
        if next(calls) >= 3:
            raise RuntimeError("injected")
        return clock()

    with pytest.raises(RuntimeError, match="injected"):
        build_marts(ingested, serving_db_path, reference_date, clock=failing_clock)
    assert query(serving_db_path, "SELECT * FROM mart_lviv_weather_daily ORDER BY weather_date") == before
    assert query(serving_db_path, "SELECT * FROM mart_lviv_model_metrics") == metrics_before

    summary = build_marts(ingested, serving_db_path, reference_date, clock=clock)
    assert summary.daily_rows == summary.iceberg_rows
    assert query(serving_db_path, "SELECT * FROM mart_lviv_weather_daily ORDER BY weather_date") != before


def test_primary_keys_declared(ingested, serving_db_path, reference_date, clock):
    build_marts(ingested, serving_db_path, reference_date, clock=clock)
    pks = {
        t: [c[1] for c in query(serving_db_path, f"PRAGMA table_info({t})") if c[5]]
        for t in ("mart_lviv_weather_daily", "mart_lviv_model_metrics")
    }
    assert pks == {"mart_lviv_weather_daily": ["weather_date"], "mart_lviv_model_metrics": ["run_id"]}


def test_duplicate_or_null_prediction_dates_rejected(
    ingested, serving_db_path, reference_date, clock, monkeypatch
):
    import lviv_weather.serve as serve

    real = serve.fit_predict

    def dup(history, dates):
        preds, metrics = real(history, dates)
        return preds + preds[:1], metrics

    monkeypatch.setattr(serve, "fit_predict", dup)
    with pytest.raises(ValueError, match="duplicate weather_date"):
        build_marts(ingested, serving_db_path, reference_date, clock=clock)

    def null(history, dates):
        preds, metrics = real(history, dates)
        return [{**preds[0], "weather_date": None}] + preds[1:], metrics

    monkeypatch.setattr(serve, "fit_predict", null)
    with pytest.raises(ValueError, match="null weather_date"):
        build_marts(ingested, serving_db_path, reference_date, clock=clock)


def test_prediction_dates_must_match_forecast_dates(
    ingested, serving_db_path, reference_date, clock, monkeypatch
):
    import lviv_weather.serve as serve

    real = serve.fit_predict

    def historical_row(history, dates):
        preds, metrics = real(history, dates)
        return preds + [{**preds[0], "weather_date": history[0]["weather_date"]}], metrics

    monkeypatch.setattr(serve, "fit_predict", historical_row)
    with pytest.raises(ValueError, match="do not match forecast dates"):
        build_marts(ingested, serving_db_path, reference_date, clock=clock)

    def missing(history, dates):
        preds, metrics = real(history, dates)
        return preds[1:], metrics

    monkeypatch.setattr(serve, "fit_predict", missing)
    with pytest.raises(ValueError, match="do not match forecast dates"):
        build_marts(ingested, serving_db_path, reference_date, clock=clock)
