import json
import importlib.util
import sqlite3
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "reconcile.py"
spec = importlib.util.spec_from_file_location("reconcile", SCRIPT)
reconcile = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reconcile)


@pytest.fixture
def audit_path(tmp_path):
    return tmp_path / "audit.tsv"


def go(tmp_path, fetcher, clock, reference_date, audit_path):
    return reconcile.reconcile(reference_date, tmp_path / "work", fetcher, clock, audit_path)


def test_two_runs_pass_with_identical_checksums_and_one_audit_row(
        tmp_path, fixture_fetcher, clock, reference_date, audit_path):
    report = go(tmp_path, fixture_fetcher, clock, reference_date, audit_path)
    assert report.verdict == "PASS", report.failures
    assert set(report.first_checksums) == {
        "weather.lviv_daily_raw", "mart_lviv_weather_daily", "mart_lviv_model_metrics"}
    assert report.first_checksums == report.second_checksums
    assert report.row_counts["mart_lviv_weather_daily"] == report.row_counts["weather.lviv_daily_raw"] == 37

    lines = audit_path.read_text().splitlines()
    assert len(lines) == 1
    fields = lines[0].split("\t")
    assert len(fields) == 6 and fields[4] == "PASS"
    for digest in (*report.first_checksums.values(), *report.second_checksums.values()):
        assert digest in fields[5]


def test_checksum_ignores_volatile_columns_but_detects_content_change(
        tmp_path, fixture_fetcher, clock, reference_date, audit_path):
    from datetime import datetime, timezone
    go(tmp_path, fixture_fetcher, clock, reference_date, audit_path)
    sqlite_path = tmp_path / "work" / "serving.sqlite"
    base = reconcile.table_checksums(tmp_path / "work" / "iceberg", sqlite_path)
    with sqlite3.connect(sqlite_path) as conn:
        conn.execute("UPDATE mart_lviv_weather_daily SET updated_at_utc='2000-01-01', iceberg_snapshot_id=1")
    assert reconcile.table_checksums(tmp_path / "work" / "iceberg", sqlite_path) == base
    with sqlite3.connect(sqlite_path) as conn:
        conn.execute("UPDATE mart_lviv_weather_daily SET temp_max_c = temp_max_c + 1 WHERE rowid = 1")
    changed = reconcile.table_checksums(tmp_path / "work" / "iceberg", sqlite_path)
    assert changed["mart_lviv_weather_daily"] != base["mart_lviv_weather_daily"]


def test_unstable_fetch_between_runs_fails_and_records_fail_row(
        tmp_path, fixture_fetcher, clock, reference_date, audit_path):
    calls = []

    def drifting():
        payload = fixture_fetcher()
        if calls:
            payload["daily"]["temperature_2m_max"][0] += 5
        calls.append(1)
        return payload

    report = go(tmp_path, drifting, clock, reference_date, audit_path)
    assert report.verdict == "FAIL"
    assert report.first_checksums != report.second_checksums
    assert audit_path.read_text().split("\t")[4] == "FAIL"


def test_pii_shaped_string_is_detected(tmp_path, fixture_fetcher, clock, reference_date, audit_path):
    go(tmp_path, fixture_fetcher, clock, reference_date, audit_path)
    sqlite_path = tmp_path / "work" / "serving.sqlite"
    html_path = tmp_path / "work" / "index.html"
    with sqlite3.connect(sqlite_path) as conn:
        conn.execute("UPDATE mart_lviv_model_metrics SET model_name=?", ("someone" + chr(64) + "example" + chr(46) + "com",))
    failures = reconcile.verify_outputs(tmp_path / "work" / "iceberg", sqlite_path, html_path)
    assert any("PII" in f for f in failures)


def test_null_key_and_invalid_html_are_detected(tmp_path, fixture_fetcher, clock, reference_date, audit_path):
    go(tmp_path, fixture_fetcher, clock, reference_date, audit_path)
    sqlite_path = tmp_path / "work" / "serving.sqlite"
    html_path = tmp_path / "work" / "index.html"
    html_path.write_text("<html><body><div></body></html>")
    with sqlite3.connect(sqlite_path) as conn:
        conn.execute("UPDATE mart_lviv_weather_daily SET weather_date=NULL WHERE rowid=1")
        conn.execute("UPDATE mart_lviv_weather_daily SET temp_mean_c=99 WHERE rowid=2")
    failures = reconcile.verify_outputs(tmp_path / "work" / "iceberg", sqlite_path, html_path)
    text = " ".join(failures)
    assert "NULL" in text and "HTML" in text and "quality" in text and "parity" in text


@pytest.fixture
def built(tmp_path, fixture_fetcher, clock, reference_date, audit_path):
    go(tmp_path, fixture_fetcher, clock, reference_date, audit_path)
    work = tmp_path / "work"
    return work / "iceberg", work / "serving.sqlite", work / "index.html"


_UPDATE_MODEL = "UPDATE mart_lviv_model_metrics SET model_name=?"


@pytest.mark.parametrize("sql,params,needle", [
    (_UPDATE_MODEL, ("-".join(["1" * 3, "2" * 2, "3" * 4]),), "string"),
    (_UPDATE_MODEL, ("+" + " ".join(["380", "32", "123", "4567"]),), "string"),
    ("ALTER TABLE mart_lviv_model_metrics ADD COLUMN contact_email TEXT", (), "column name"),
])
def test_pii_ssn_phone_and_column_names_are_detected(built, sql, params, needle):
    iceberg, sqlite_path, html_path = built
    with sqlite3.connect(sqlite_path) as conn:
        conn.execute(sql, params)
    failures = reconcile.verify_outputs(iceberg, sqlite_path, html_path)
    assert any("PII" in f and needle in f for f in failures), failures


def test_clean_outputs_have_no_contract_failures(built):
    assert reconcile.verify_outputs(*built) == []


def test_live_schema_drift_from_contract_is_detected(built):
    iceberg, sqlite_path, html_path = built
    with sqlite3.connect(sqlite_path) as conn:
        conn.execute("ALTER TABLE mart_lviv_weather_daily ADD COLUMN extra_c REAL")
        conn.execute("ALTER TABLE mart_lviv_weather_daily RENAME COLUMN wind_max_kmh TO wind_kmh")
    failures = reconcile.verify_contracts(sqlite_path)
    assert any("columns differ" in f and "extra_c" in f and "wind_max_kmh" in f for f in failures), failures


def test_canonical_manifest_matches_live_schema(built):
    _, sqlite_path, _ = built
    assert reconcile.ODPS_PATH.name == "odps.yaml"
    assert reconcile.verify_contracts(sqlite_path) == []


def test_over_budget_pipeline_run_fails_sla(tmp_path, fixture_fetcher, clock, reference_date, audit_path):
    ticks = iter(range(0, 10_000, 200))
    report = reconcile.reconcile(reference_date, tmp_path / "w", fixture_fetcher, clock, audit_path,
                                 timer=lambda: next(ticks))
    assert report.verdict == "FAIL"
    assert any("pipelineCompletion" in f for f in report.failures), report.failures


def test_stale_ingestion_fails_freshness(built):
    from datetime import datetime, timedelta, timezone
    _, sqlite_path, _ = built
    later = datetime(2026, 1, 30, 12, 0, tzinfo=timezone.utc) + timedelta(hours=25)
    failures = reconcile.verify_sla(sqlite_path, reconcile.ODPS_PATH, 10, later)
    assert any("freshness" in f for f in failures), failures


def test_volume_anomaly_detected(built):
    from datetime import datetime, timezone
    _, sqlite_path, _ = built
    with sqlite3.connect(sqlite_path) as conn:
        conn.execute("DELETE FROM mart_lviv_weather_daily WHERE rowid <= 5")
    failures = reconcile.verify_sla(sqlite_path, reconcile.ODPS_PATH, 10,
                                    datetime(2026, 1, 30, 12, 0, tzinfo=timezone.utc))
    assert any("volume anomaly" in f for f in failures), failures


def test_default_fetcher_is_offline_fixture_and_live_is_opt_in():
    assert reconcile.fixture_fetcher()["daily"]["time"]
    import inspect
    assert inspect.signature(reconcile.reconcile).parameters["fetcher"].default is reconcile.fixture_fetcher


def test_invalid_reference_date_is_rejected(tmp_path, fixture_fetcher, clock, audit_path):
    report = go(tmp_path, fixture_fetcher, clock, "not-a-date", audit_path)
    assert report.verdict == "FAIL" and any("ISO date" in f for f in report.failures)


def test_pipeline_exception_records_single_fail_row(tmp_path, clock, reference_date, audit_path):
    def broken(*args, **kwargs):
        raise RuntimeError("upstream down")

    report = go(tmp_path, broken, clock, reference_date, audit_path)
    assert report.verdict == "FAIL"
    assert any("RuntimeError" in f for f in report.failures)
    lines = audit_path.read_text().splitlines()
    assert len(lines) == 1
    fields = lines[0].split("\t")
    assert len(fields) == 6 and fields[4] == "FAIL" and "upstream down" in fields[5]


def test_pipeline_exception_redacts_sensitive_values_in_audit(tmp_path, clock, reference_date, audit_path):
    probe_email = "user" + chr(64) + "example" + chr(46) + "org"
    probe_secret = "tok" + "en=" + "abc" + "123456"

    def broken(*args, **kwargs):
        raise RuntimeError(f"auth failed for {probe_email} with {probe_secret}")

    report = go(tmp_path, broken, clock, reference_date, audit_path)
    assert report.verdict == "FAIL"
    audit_text = audit_path.read_text()
    assert probe_email not in audit_text
    assert "abc123456" not in audit_text
    assert "[REDACTED]" in audit_text


def test_metrics_reported_and_audited_on_success(tmp_path, fixture_fetcher, clock, reference_date, audit_path):
    report = go(tmp_path, fixture_fetcher, clock, reference_date, audit_path)
    assert report.verdict == "PASS", report.failures
    keys = {"duration_ms", "freshness_max", "freshness_age_min", "stale"}
    assert set(report.metrics) == {"run1", "run2"}
    for run in ("run1", "run2"):
        assert keys <= set(report.metrics[run])
        assert report.metrics[run]["stale"] is False
    detail = audit_path.read_text().split("\t")[5]
    audited = json.loads(detail.split("metrics=")[1].split(" run1=")[0])
    assert audited == report.metrics


def test_snapshot_failure_message_is_redacted(tmp_path):
    secret = "api_key=" + "abc123secret"
    failures = reconcile.verify_outputs(tmp_path / "missing", tmp_path / f"{secret}.sqlite", tmp_path / "x.html")
    assert failures and "abc123secret" not in " ".join(failures)
