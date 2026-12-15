import sqlite3
from html.parser import HTMLParser

import pytest

from lviv_weather.app import render_dashboard
from lviv_weather.ingest import fetch_daily, write_raw
from lviv_weather.serve import build_marts


@pytest.fixture
def served(fixture_fetcher, reference_date, warehouse_dir, serving_db_path, clock):
    write_raw(fetch_daily(fixture_fetcher), reference_date, warehouse_dir, clock=clock)
    summary = build_marts(warehouse_dir, serving_db_path, reference_date, clock=clock)
    return serving_db_path, summary


class Collector(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tags = []

    def handle_starttag(self, tag, attrs):
        self.tags.append((tag, dict(attrs)))


def test_dashboard_contents(served, tmp_path, clock):
    db, summary = served
    out = tmp_path / "app" / "index.html"
    render_dashboard(db, out, clock=clock)
    html = out.read_text()
    parser = Collector()
    parser.feed(html)
    tags = [t for t, _ in parser.tags]
    assert tags.count("svg") >= 2 and tags.count("table") == 1
    assert not any(a.get("src", "").startswith("http") or a.get("href", "").startswith("http")
                   for t, a in parser.tags if t in ("script", "link", "img"))
    with sqlite3.connect(db) as conn:
        mae, rmse = conn.execute("SELECT mae_temp_c, rmse_temp_c FROM mart_lviv_model_metrics").fetchone()
    assert f"{mae:.2f}" in html and f"{rmse:.2f}" in html
    assert str(summary.iceberg_snapshot_id) in html
    assert "2026-01-30T12:00:00+00:00" in html
    for text in ("30-day", "7-day horizon", "gaps", "uncertainty", "safety advice", "life-safety",
                 "Observed", "Open-Meteo forecast"):
        assert text.lower() in html.lower()
    assert "Open-Meteo" in html and "not an official forecast" in html.lower()


def test_serving_db_untouched(served, tmp_path, clock):
    db, _ = served
    before = db.read_bytes()
    render_dashboard(db, tmp_path / "index.html", clock=clock)
    assert db.read_bytes() == before


def test_read_only_connection_rejects_writes(served, tmp_path, monkeypatch, clock):
    db, _ = served
    seen = []
    real = sqlite3.connect

    def spy(target, *a, **kw):
        seen.append(target)
        return real(target, *a, **kw)

    monkeypatch.setattr(sqlite3, "connect", spy)
    render_dashboard(db, tmp_path / "index.html", clock=clock)
    assert seen and all("mode=ro" in s for s in seen)


def test_missing_db_does_not_create_it(tmp_path, clock):
    missing = tmp_path / "nope.sqlite"
    with pytest.raises(sqlite3.OperationalError):
        render_dashboard(missing, tmp_path / "index.html", clock=clock)
    assert not missing.exists()


def test_delivered_dashboard_artifact_is_valid():
    from pathlib import Path
    artifact = Path(__file__).parent.parent / "app" / "index.html"
    assert artifact.is_file()
    html = artifact.read_text()
    parser = Collector()
    parser.feed(html)
    tags = [t for t, _ in parser.tags]
    assert tags.count("svg") >= 2 and tags.count("table") == 1
    assert "not an official forecast" in html.lower() and "Open-Meteo" in html
