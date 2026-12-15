import sqlite3
import threading
import urllib.error
import urllib.request

import pytest

from lviv_weather import pipeline


@pytest.fixture
def paths(tmp_path, warehouse_dir, serving_db_path):
    return {"warehouse_dir": warehouse_dir, "sqlite_path": serving_db_path,
            "html_path": tmp_path / "app" / "index.html"}


def run(paths, fetcher, clock, reference_date):
    return pipeline.run(reference_date=reference_date, fetcher=fetcher, clock=clock, **paths)


def query(path, sql):
    with sqlite3.connect(path) as conn:
        return conn.execute(sql).fetchall()


def test_end_to_end_is_idempotent(paths, fixture_fetcher, clock, reference_date):
    first = run(paths, fixture_fetcher, clock, reference_date)
    second = run(paths, fixture_fetcher, clock, reference_date)
    assert first.daily_rows == first.iceberg_rows == second.daily_rows == 37
    assert query(paths["sqlite_path"], "SELECT COUNT(*), COUNT(DISTINCT weather_date) "
                 "FROM mart_lviv_weather_daily") == [(37, 37)]
    assert query(paths["sqlite_path"], "SELECT COUNT(*) FROM mart_lviv_model_metrics") == [(1,)]
    assert "<h1>" in paths["html_path"].read_text()


def test_main_runs_with_reference_date(paths, fixture_fetcher, clock, reference_date):
    code = pipeline.main(
        ["--reference-date", reference_date, "--warehouse-dir", str(paths["warehouse_dir"]),
         "--sqlite-path", str(paths["sqlite_path"]), "--html-path", str(paths["html_path"])],
        fetcher=fixture_fetcher, clock=clock)
    assert code == 0
    assert query(paths["sqlite_path"], "SELECT COUNT(*) FROM mart_lviv_weather_daily") == [(37,)]


def iceberg_state(warehouse_dir):
    from pyiceberg.catalog.sql import SqlCatalog
    catalog = SqlCatalog("default", uri=f"sqlite:///{warehouse_dir}/catalog.db",
                         warehouse=f"file://{warehouse_dir}")
    table = catalog.load_table("weather.lviv_daily_raw")
    return table.current_snapshot().snapshot_id, table.scan().to_arrow().num_rows


def test_serving_failure_exits_nonzero_then_rerun_converges(
        paths, fixture_fetcher, clock, reference_date, monkeypatch):
    run(paths, fixture_fetcher, clock, reference_date)
    before = query(paths["sqlite_path"], "SELECT * FROM mart_lviv_weather_daily ORDER BY weather_date")
    snapshot_before, _ = iceberg_state(paths["warehouse_dir"])

    def shifted():
        payload = fixture_fetcher()
        payload["daily"]["precipitation_sum"] = [9.9] * len(payload["daily"]["time"])
        return payload

    real = pipeline.build_marts

    def boom(*_a, **_k):
        raise RuntimeError("injected")

    monkeypatch.setattr(pipeline, "build_marts", boom)
    args = ["--reference-date", reference_date, "--warehouse-dir", str(paths["warehouse_dir"]),
            "--sqlite-path", str(paths["sqlite_path"]), "--html-path", str(paths["html_path"])]
    assert pipeline.main(args, fetcher=shifted, clock=clock) != 0
    assert query(paths["sqlite_path"], "SELECT * FROM mart_lviv_weather_daily ORDER BY weather_date") == before
    snapshot_failed, _ = iceberg_state(paths["warehouse_dir"])
    assert snapshot_failed != snapshot_before

    monkeypatch.setattr(pipeline, "build_marts", real)
    assert pipeline.main(args, fetcher=shifted, clock=clock) == 0
    _, iceberg_rows = iceberg_state(paths["warehouse_dir"])
    assert query(paths["sqlite_path"], "SELECT COUNT(*) FROM mart_lviv_weather_daily") == [(iceberg_rows,)]
    assert query(paths["sqlite_path"], "SELECT COUNT(*) FROM mart_lviv_weather_daily") == [(37,)]
    assert query(paths["sqlite_path"], "SELECT DISTINCT precipitation_mm FROM mart_lviv_weather_daily") == [(9.9,)]


def test_serve_is_read_only(paths, fixture_fetcher, clock, reference_date):
    run(paths, fixture_fetcher, clock, reference_date)
    server = pipeline.make_server(paths["html_path"].parent, port=0)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        assert b"Lviv Weather" in urllib.request.urlopen(f"{base}/index.html").read()
        with pytest.raises(urllib.error.HTTPError) as err:
            urllib.request.urlopen(urllib.request.Request(base, data=b"x", method="POST"))
        assert err.value.code == 501
    finally:
        server.shutdown()
        server.server_close()


def test_default_warehouse_layout(tmp_path, fixture_fetcher, clock, reference_date, monkeypatch):
    monkeypatch.chdir(tmp_path)
    code = pipeline.main(["--reference-date", reference_date], fetcher=fixture_fetcher, clock=clock)
    assert code == 0
    assert (tmp_path / "data/iceberg/catalog.db").is_file()
    assert any((tmp_path / "data/iceberg/warehouse").rglob("*.parquet"))


def test_invalid_reference_date_exits_nonzero(tmp_path, fixture_fetcher, clock, capsys):
    from lviv_weather import pipeline
    code = pipeline.main(["--reference-date", "not-a-date", "--warehouse-dir", str(tmp_path / "w"),
                          "--sqlite-path", str(tmp_path / "s.sqlite"), "--html-path", str(tmp_path / "i.html")],
                         fixture_fetcher, clock)
    assert code == 1 and "ISO date" in capsys.readouterr().err


def test_default_reference_date_uses_kyiv_timezone():
    from datetime import datetime, timezone
    from lviv_weather.ingest import resolve_reference_date
    assert resolve_reference_date(None, datetime(2026, 6, 30, 22, 30, tzinfo=timezone.utc)) == "2026-07-01"


def test_pipeline_failure_stderr_is_redacted(tmp_path, clock, capsys):
    from lviv_weather import pipeline
    probe = "u" + chr(64) + "example" + chr(46) + "org tok" + "en=abc123456"

    def broken():
        raise RuntimeError(probe)

    code = pipeline.main(["--reference-date", "2026-01-30", "--warehouse-dir", str(tmp_path / "w"),
                          "--sqlite-path", str(tmp_path / "s.sqlite"), "--html-path", str(tmp_path / "i.html")],
                         broken, clock)
    err = capsys.readouterr().err
    assert code == 1 and "abc123456" not in err and "example" not in err and "[REDACTED]" in err
