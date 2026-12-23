import json
import shutil
import sqlite3
import subprocess
from pathlib import Path

import pytest

from lviv_weather.serve import DDL

ROOT = Path(__file__).resolve().parent.parent
VALIDATOR = ROOT.parents[2] / "skills/packs/open-data-product/scripts/validate-odps.ts"
BUN = shutil.which("bun")
needs_bun = pytest.mark.skipif(BUN is None, reason="bun not installed")

ODCS = "contracts/odcs/lviv-weather-forecast.odcs.yaml"
MARTS = ("mart_lviv_weather_daily", "mart_lviv_model_metrics")


def load_yaml(rel):
    script = "console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(process.argv[1]).text())))"
    out = subprocess.run([BUN, "-e", script, str(ROOT / rel)], capture_output=True, text=True, check=True)
    return json.loads(out.stdout)


def validate(rel):
    return subprocess.run([BUN, str(VALIDATOR), rel], cwd=ROOT, capture_output=True, text=True)


@pytest.fixture
def live_columns():
    with sqlite3.connect(":memory:") as conn:
        for stmt in DDL:
            conn.execute(stmt)
        return {
            t: [(r[1], r[2], bool(r[3]) or bool(r[5]), bool(r[5]))
                for r in conn.execute(f"PRAGMA table_info({t})")]
            for t in MARTS
        }


@needs_bun
def test_validate_odps_passes():
    result = validate("odps.yaml")
    assert result.returncode == 0, result.stderr
    assert "PASS" in result.stdout


@needs_bun
def test_odcs_columns_match_live_sqlite_schema(live_columns):
    objects = {o["name"]: o for o in load_yaml(ODCS)["schema"]}
    assert set(objects) == set(MARTS)
    for table, expected in live_columns.items():
        props = objects[table]["properties"]
        actual = [(p["name"], p["physicalType"], p.get("required", False), p.get("primaryKey", False))
                  for p in props]
        assert actual == expected
        assert {p["classification"] for p in props} == {"public"}


def custom(holder):
    return {p["property"]: p["value"] for p in holder["customProperties"]}


@needs_bun
def test_product_ports_license_and_limits():
    product, contract = load_yaml("odps.yaml"), load_yaml(ODCS)
    assert custom(product) == {
        "visibility": "public",
        "license": "CC-BY-4.0",
        "licenseUrl": "https://creativecommons.org/licenses/by/4.0/",
    }
    assert {p["name"] for p in product["outputPorts"]} == set(MARTS)
    for port in product["outputPorts"]:
        assert port["contractId"] == contract["id"]
        assert port["version"] == contract["version"]
        assert custom(port) == {"format": "sqlite", "authenticationMethod": "none"}
    assert contract["servers"][0]["path"] == "data/serving.sqlite"
    limitations = product["description"]["limitations"].lower()
    for text in ("30-day", "7-day", "gaps", "uncertainty", "safety advice", "life-safety"):
        assert text in limitations


@needs_bun
def test_contract_service_levels_and_quality_rules():
    contract = load_yaml(ODCS)
    sla = {p["property"]: (p["value"], p["unit"]) for p in contract["slaProperties"]}
    assert sla == {"freshness": (1440, "minutes"), "pipelineCompletion": (99, "percent")}
    daily, metrics = contract["schema"]
    assert [q["type"] for q in daily["quality"]] == ["sql"] * 4 + ["custom"] * 2
    for table, key in ((daily, "weather_date"), (metrics, "run_id")):
        column = next(p for p in table["properties"] if p["name"] == key)
        assert [(q["metric"], q["mustBe"]) for q in column["quality"]] == [("nullValues", 0), ("duplicateValues", 0)]
