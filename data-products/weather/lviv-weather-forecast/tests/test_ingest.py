import pytest
from pyiceberg.catalog.sql import SqlCatalog

from lviv_weather.ingest import fetch_daily, write_raw

COLUMNS = [
    "weather_date", "temp_max_c", "temp_min_c", "temp_mean_c", "precipitation_mm",
    "wind_max_kmh", "weather_code", "record_type", "ingested_at_utc",
]


def load_rows(warehouse_dir):
    catalog = SqlCatalog(
        "default", uri=f"sqlite:///{warehouse_dir}/catalog.db", warehouse=f"file://{warehouse_dir}"
    )
    table = catalog.load_table("weather.lviv_daily_raw")
    return table, table.scan().to_arrow().to_pylist()


def test_fetch_daily_uses_injected_fetcher(fixture_fetcher):
    assert len(fetch_daily(fixture_fetcher)["daily"]["time"]) == 37


def test_write_raw_creates_unpartitioned_table_with_req02_columns(
    fixture_fetcher, reference_date, warehouse_dir, clock
):
    write_raw(fetch_daily(fixture_fetcher), reference_date, warehouse_dir, clock=clock)
    table, rows = load_rows(warehouse_dir)
    assert [f.name for f in table.schema().fields] == COLUMNS
    assert table.spec().is_unpartitioned()
    assert len(rows) == 37


def test_rerun_is_idempotent_and_captures_snapshot(
    fixture_fetcher, reference_date, warehouse_dir, clock
):
    payload = fetch_daily(fixture_fetcher)
    first = write_raw(payload, reference_date, warehouse_dir, clock=clock)
    _, rows1 = load_rows(warehouse_dir)
    second = write_raw(payload, reference_date, warehouse_dir, clock=clock)
    table, rows2 = load_rows(warehouse_dir)
    assert len(rows2) == 37
    assert len({r["weather_date"] for r in rows2}) == 37
    assert sorted(rows1, key=lambda r: r["weather_date"]) == sorted(rows2, key=lambda r: r["weather_date"])
    assert second == table.current_snapshot().snapshot_id
    assert first != second


def test_record_type_split_and_mean_temperature(
    fixture_fetcher, reference_date, warehouse_dir, clock
):
    payload = fetch_daily(fixture_fetcher)
    payload["daily"]["temperature_2m_min"][1] = None
    write_raw(payload, reference_date, warehouse_dir, clock=clock)
    _, rows = load_rows(warehouse_dir)
    by_date = {r["weather_date"].isoformat(): r for r in rows}
    assert by_date["2026-01-30"]["record_type"] == "historical"
    assert by_date["2026-01-31"]["record_type"] == "forecast"
    assert sum(r["record_type"] == "historical" for r in rows) == 30
    first = by_date["2026-01-01"]
    assert first["temp_mean_c"] == pytest.approx((first["temp_max_c"] + first["temp_min_c"]) / 2)
    assert by_date["2026-01-02"]["temp_min_c"] is None
    assert by_date["2026-01-02"]["temp_mean_c"] is None
    assert any(r["precipitation_mm"] is None for r in rows)
    assert first["ingested_at_utc"].isoformat().startswith("2026-01-30T12:00:00")


@pytest.mark.parametrize("bad", [None, "2026-01-05"])
def test_null_or_duplicate_date_fails_before_any_write(
    fixture_fetcher, reference_date, warehouse_dir, clock, bad
):
    payload = fetch_daily(fixture_fetcher)
    payload["daily"]["time"][3] = bad
    with pytest.raises(ValueError):
        write_raw(payload, reference_date, warehouse_dir, clock=clock)
    assert not (warehouse_dir / "catalog.db").exists()
