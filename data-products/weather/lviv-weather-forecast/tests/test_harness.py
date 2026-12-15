import sqlite3


def test_fixture_fetcher_covers_30_historical_and_7_forecast_days_with_null(
    fixture_fetcher, reference_date
):
    daily = fixture_fetcher()["daily"]
    dates = daily["time"]
    assert len(dates) == len(set(dates)) == 37
    assert sum(d <= reference_date for d in dates) == 30
    assert sum(d > reference_date for d in dates) == 7
    assert any(v is None for v in daily["precipitation_sum"])


def test_fixture_fetcher_returns_independent_copies(fixture_fetcher):
    fixture_fetcher()["daily"]["time"].clear()
    assert len(fixture_fetcher()["daily"]["time"]) == 37


def test_clock_is_fixed_utc_instant_on_reference_date(clock, reference_date):
    now = clock()
    assert now.isoformat() == "2026-01-30T12:00:00+00:00"
    assert now.date().isoformat() == reference_date


def test_tmp_paths_are_isolated_and_writable(warehouse_dir, serving_db_path):
    assert warehouse_dir.is_dir()
    with sqlite3.connect(serving_db_path) as conn:
        conn.execute("CREATE TABLE t (k INTEGER PRIMARY KEY)")
    assert serving_db_path.exists()
