"""Stage 6 reconciliation: run the pipeline twice, verify outputs, append one audit row."""

import argparse
import hashlib
import json
import re
import sqlite3
import sys
import tempfile
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from pyiceberg.catalog.sql import SqlCatalog  # noqa: E402

from lviv_weather import pipeline  # noqa: E402
from lviv_weather.ingest import TABLE, default_fetcher, resolve_reference_date  # noqa: E402
from lviv_weather.redact import PII_PATTERNS, redact as _redact  # noqa: E402

AUDIT_PATH = ROOT / ".sdd/audit/lviv-weather-forecast.tsv"
DAILY, METRICS = "mart_lviv_weather_daily", "mart_lviv_model_metrics"
VOLATILE = {"ingested_at_utc", "updated_at_utc", "evaluated_at_utc", "iceberg_snapshot_id"}
KEYS = {TABLE: "weather_date", DAILY: "weather_date", METRICS: "run_id"}

QUALITY_QUERIES = {
    "record_type not historical/forecast":
        f"SELECT COUNT(*) FROM {DAILY} WHERE record_type NOT IN ('historical', 'forecast')",
    "temperature outside [-50, 50] C":
        f"SELECT COUNT(*) FROM {DAILY} WHERE temp_max_c NOT BETWEEN -50 AND 50 "
        "OR temp_min_c NOT BETWEEN -50 AND 50 OR temp_mean_c NOT BETWEEN -50 AND 50 "
        "OR predicted_temp_mean_c NOT BETWEEN -50 AND 50",
    "negative precipitation or wind":
        f"SELECT COUNT(*) FROM {DAILY} WHERE precipitation_mm < 0 OR predicted_precip_mm < 0 OR wind_max_kmh < 0",
    "predictions on historical rows":
        f"SELECT COUNT(*) FROM {DAILY} WHERE record_type = 'historical' AND "
        "(predicted_temp_mean_c IS NOT NULL OR predicted_precip_mm IS NOT NULL OR delta_temp_c IS NOT NULL)",
}
PII_COLUMN_NAME = re.compile(r"e[-_]?mail|phone|\bssn\b|(^|_)ssn(_|$)|social_security|passport|home_address", re.I)
ODPS_PATH = ROOT / "odps.yaml"
FIXTURE_PATH = ROOT / "tests/fixtures/open_meteo_daily.json"
EXPECTED_ROWS = 37  # past_days=30 + forecast_days=7
VOID_TAGS = {"meta", "link", "br", "hr", "img", "input", "path", "polyline", "rect", "circle", "line"}


@dataclass
class Report:
    verdict: str
    failures: list = field(default_factory=list)
    row_counts: dict = field(default_factory=dict)
    first_checksums: dict = field(default_factory=dict)
    second_checksums: dict = field(default_factory=dict)
    metrics: dict = field(default_factory=dict)


class _TagBalance(HTMLParser):
    def __init__(self):
        super().__init__()
        self.stack, self.errors = [], []

    def handle_starttag(self, tag, attrs):
        if tag not in VOID_TAGS:
            self.stack.append(tag)

    def handle_startendtag(self, tag, attrs):
        pass

    def handle_endtag(self, tag):
        if tag in VOID_TAGS:
            return
        if self.stack and self.stack[-1] == tag:
            self.stack.pop()
        else:
            self.errors.append(f"unexpected </{tag}>")


def _iceberg_rows(warehouse_dir):
    root = Path(warehouse_dir).resolve()
    catalog = SqlCatalog("default", uri=f"sqlite:///{root}/catalog.db", warehouse=f"file://{root / 'warehouse'}")
    table = catalog.load_table(TABLE)
    rows = table.scan(snapshot_id=table.current_snapshot().snapshot_id).to_arrow().to_pylist()
    for row in rows:
        row["weather_date"] = row["weather_date"].isoformat()
    return rows


def _sqlite_rows(sqlite_path, table):
    with sqlite3.connect(f"file:{sqlite_path}?mode=ro", uri=True) as conn:
        conn.row_factory = sqlite3.Row
        return [dict(r) for r in conn.execute(f"SELECT * FROM {table}")]


def _checksum(rows, key):
    canonical = [
        {c: (None if v is None else str(v)) for c, v in sorted(row.items()) if c not in VOLATILE}
        for row in sorted(rows, key=lambda r: str(r[key]))
    ]
    return hashlib.sha256(json.dumps(canonical, sort_keys=True).encode()).hexdigest()


def _tables(warehouse_dir, sqlite_path):
    return {
        TABLE: _iceberg_rows(warehouse_dir),
        DAILY: _sqlite_rows(sqlite_path, DAILY),
        METRICS: _sqlite_rows(sqlite_path, METRICS),
    }


def table_checksums(warehouse_dir, sqlite_path):
    return {name: _checksum(rows, KEYS[name]) for name, rows in _tables(warehouse_dir, sqlite_path).items()}


def linked_contract(odps_path):
    """The one data contract that every output port of the product links to by its id."""
    odps_path = Path(odps_path)
    ids = set(re.findall(r'^\s+contractId:\s*"([^"]+)"', odps_path.read_text(), re.M))
    if len(ids) != 1:
        raise ValueError(f"contract mismatch: ODPS must reference exactly one ODCS contract, found {sorted(ids)}")
    contract_id = ids.pop()
    for path in sorted((odps_path.parent / "contracts/odcs").glob("*.odcs.yaml")):
        if re.search(rf'^id:\s*"{re.escape(contract_id)}"', path.read_text(), re.M):
            return path
    raise ValueError(f"contract mismatch: ODCS contract '{contract_id}' not found")


def declared_sla(odps_path):
    text = linked_contract(odps_path).read_text()
    freshness = re.search(r'property:\s*"freshness"\s*value:\s*(\d+)\s*unit:\s*"minutes"', text)
    completion = re.search(r"within (\d+) milliseconds", text)
    return (int(freshness.group(1)) if freshness else None,
            int(completion.group(1)) if completion else None)


def verify_sla(sqlite_path, odps_path, elapsed_ms, now, metrics=None):
    """Compare pipeline duration, source freshness and volume against declared objectives.

    When ``metrics`` is a dict it receives duration_ms, freshness_max, freshness_age_min and stale.
    """
    failures = []
    metrics = {} if metrics is None else metrics
    metrics["duration_ms"] = round(elapsed_ms)
    freshness_min, completion_ms = declared_sla(odps_path)
    if freshness_min is None or completion_ms is None:
        return ["SLA objectives (freshness minutes / completion milliseconds) missing from the contract"]
    if elapsed_ms > completion_ms:
        failures.append(f"SLA pipelineCompletion: {elapsed_ms:.0f}ms > {completion_ms}ms")
    with sqlite3.connect(f"file:{sqlite_path}?mode=ro", uri=True) as conn:
        newest_date, newest_ingest, rows = conn.execute(
            "SELECT MAX(weather_date), MAX(updated_at_utc), COUNT(*) FROM mart_lviv_weather_daily").fetchone()
    if rows != EXPECTED_ROWS:
        failures.append(f"volume anomaly: mart_lviv_weather_daily rows={rows} expected={EXPECTED_ROWS}")
    if newest_ingest is None:
        failures.append("freshness: no updated_at_utc in mart_lviv_weather_daily")
    else:
        ingested = datetime.fromisoformat(str(newest_ingest))
        if ingested.tzinfo is None:
            ingested = ingested.replace(tzinfo=timezone.utc)
        age_min = (now - ingested).total_seconds() / 60
        metrics.update(freshness_max=ingested.isoformat(), freshness_age_min=round(age_min),
                       stale=age_min > freshness_min)
        if age_min > freshness_min:
            failures.append(f"SLA freshness: newest ingestion {age_min:.0f}min old > {freshness_min}min "
                            f"(max weather_date={newest_date})")
    return failures


def verify_outputs(warehouse_dir, sqlite_path, html_path, odps_path=ODPS_PATH):
    failures = []
    try:
        tables = _tables(warehouse_dir, sqlite_path)
    except Exception as exc:
        return [f"snapshot unreadable: {type(exc).__name__}: {_redact(exc)}"]

    iceberg_keys = sorted(r["weather_date"] for r in tables[TABLE])
    mart_keys = sorted(str(r["weather_date"]) for r in tables[DAILY])
    if iceberg_keys != mart_keys:
        failures.append(f"row parity: iceberg={len(iceberg_keys)} mart={len(mart_keys)} or key sets differ")
    for name, rows in tables.items():
        if any(r[KEYS[name]] is None for r in rows):
            failures.append(f"NULL key in {name}")
        keys = [r[KEYS[name]] for r in rows]
        if len(set(keys)) != len(keys):
            failures.append(f"duplicate key in {name}")

    with sqlite3.connect(f"file:{sqlite_path}?mode=ro", uri=True) as conn:
        for label, query in QUALITY_QUERIES.items():
            if conn.execute(query).fetchone()[0]:
                failures.append(f"quality rule violated: {label}")

    html = Path(html_path).read_text()
    parser = _TagBalance()
    parser.feed(html)
    if parser.stack or parser.errors or "<h1>" not in html:
        failures.append(f"invalid HTML: unclosed={parser.stack} errors={parser.errors}")

    columns = {c for rows in tables.values() for r in rows for c in r}
    values = [str(v) for rows in tables.values() for r in rows for v in r.values() if v is not None]
    if any(PII_COLUMN_NAME.search(c) or p.search(c) for c in columns for p in PII_PATTERNS):
        failures.append("PII-shaped column name found in outputs")
    if any(p.search(s) for p in PII_PATTERNS for s in (html, *values)):
        failures.append("PII-shaped string found in outputs")
    failures += verify_contracts(sqlite_path, odps_path)
    return failures


def _yaml_scalar(line, key):
    match = re.match(rf'\s*(?:- )?{key}:\s*"?([^"#]*?)"?\s*$', line)
    return match.group(1) if match else None


def _odcs_schema(text):
    tables, table, prop = {}, None, None
    section = None
    for line in text.splitlines():
        if re.match(r"\S", line):
            section = line.split(":")[0]
        if section != "schema":
            continue
        indent = len(line) - len(line.lstrip())
        name = _yaml_scalar(line, "name") if line.lstrip().startswith("- name:") else None
        if name is not None and indent == 2:
            table, prop = name, None
            tables[table] = {}
        elif name is not None and indent == 6 and table:
            prop = tables[table].setdefault(name, {})
        elif prop is not None and indent == 8:
            for key in ("physicalType", "primaryKey", "required"):
                value = _yaml_scalar(line, key)
                if value is not None:
                    prop[key] = value
    return tables


def verify_contracts(sqlite_path, odps_path=ODPS_PATH):
    try:
        contract = _odcs_schema(linked_contract(odps_path).read_text())
    except ValueError as exc:
        return [str(exc)]
    failures = []
    with sqlite3.connect(f"file:{sqlite_path}?mode=ro", uri=True) as conn:
        for table in (DAILY, METRICS):
            live = {r[1]: (r[2], bool(r[5]), bool(r[3] or r[5])) for r in conn.execute(f"PRAGMA table_info({table})")}
            declared = contract.get(table)
            if declared is None:
                failures.append(f"contract mismatch: {table} missing from ODCS")
                continue
            if set(declared) != set(live):
                failures.append(f"contract mismatch: {table} columns differ "
                                f"odcs_only={sorted(set(declared) - set(live))} live_only={sorted(set(live) - set(declared))}")
            for col in set(declared) & set(live):
                ltype, lpk, lrequired = live[col]
                d = declared[col]
                if d.get("physicalType") != ltype:
                    failures.append(f"contract mismatch: {table}.{col} type odcs={d.get('physicalType')} live={ltype}")
                if (d.get("primaryKey") == "true") != lpk:
                    failures.append(f"contract mismatch: {table}.{col} primaryKey differs")
                if (d.get("required") == "true" or d.get("primaryKey") == "true") != lrequired:
                    failures.append(f"contract mismatch: {table}.{col} required differs")
    return failures


def _audit_row(audit_path, verdict, command, detail):
    fields = (datetime.now(timezone.utc).isoformat(timespec="milliseconds"), "reconciliation",
              "scripts/reconcile.py", _redact(command), verdict, _redact(detail))
    line = "\t".join(re.sub(r"\s+", " ", f) for f in fields)
    with open(audit_path, "a") as fh:
        fh.write(line + "\n")


def fixture_fetcher():
    return json.loads(FIXTURE_PATH.read_text())


def reconcile(reference_date, workdir, fetcher=fixture_fetcher,
              clock=lambda: datetime.now(timezone.utc), audit_path=AUDIT_PATH, timer=time.monotonic):
    work = Path(workdir)
    warehouse, sqlite_path, html_path = work / "iceberg", work / "serving.sqlite", work / "index.html"
    command = f"scripts/reconcile.py --reference-date {reference_date}"
    failures, checksums, counts, metrics = [], [], {}, {}
    try:
        reference_date = resolve_reference_date(reference_date)
        command = f"scripts/reconcile.py --reference-date {reference_date}"
        for run in ("run1", "run2"):
            run_metrics = metrics.setdefault(run, {})
            started = timer()
            pipeline.run(reference_date, warehouse, sqlite_path, html_path, fetcher, clock)
            elapsed_ms = (timer() - started) * 1000
            failures += verify_outputs(warehouse, sqlite_path, html_path)
            failures += verify_sla(sqlite_path, ODPS_PATH, elapsed_ms, clock(), run_metrics)
            checksums.append(table_checksums(warehouse, sqlite_path))
            counts = {n: len(r) for n, r in _tables(warehouse, sqlite_path).items()}
    except Exception as exc:
        failures.append(f"pipeline run {len(checksums) + 1} raised {type(exc).__name__}: {_redact(exc)}")
        _audit_row(audit_path, "FAIL", command, f"reference_date={reference_date} failures={'; '.join(failures)}")
        return Report("FAIL", failures, counts, metrics=metrics)
    first, second = checksums
    if first != second:
        failures.append("checksum mismatch between consecutive runs")
    verdict = "FAIL" if failures else "PASS"
    detail = (f"reference_date={reference_date} rows={json.dumps(counts, sort_keys=True)} "
              f"metrics={json.dumps(metrics, sort_keys=True)} "
              f"run1={json.dumps(first, sort_keys=True)} run2={json.dumps(second, sort_keys=True)}"
              + (f" failures={'; '.join(failures)}" if failures else ""))
    _audit_row(audit_path, verdict, command, detail)
    return Report(verdict, failures, counts, first, second, metrics)


def main(argv=None, fetcher=None):
    parser = argparse.ArgumentParser(prog="reconcile")
    parser.add_argument("--reference-date", required=True)
    parser.add_argument("--live", action="store_true", help="fetch live Open-Meteo data instead of the fixture")
    parser.add_argument("--audit-path", default=str(AUDIT_PATH))
    args = parser.parse_args(argv)
    fetcher = fetcher or (default_fetcher if args.live else fixture_fetcher)
    with tempfile.TemporaryDirectory() as tmp:
        report = reconcile(args.reference_date, tmp, fetcher, audit_path=args.audit_path)
    print(f"{report.verdict} rows={report.row_counts} metrics={report.metrics}")
    for failure in report.failures:
        print(f"  - {_redact(failure)}", file=sys.stderr)
    return 0 if report.verdict == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())
