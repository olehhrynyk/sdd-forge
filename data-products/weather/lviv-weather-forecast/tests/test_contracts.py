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


@needs_bun
def test_manifest_ports_license_and_sla_refs():
    product = load_yaml("odps.yaml")["product"]
    details = product["details"]["en"]
    assert details["visibility"] == "public"
    assert details["productID"] == load_yaml(ODCS)["dataProduct"]
    assert product["license"]["name"] == "CC-BY-4.0"
    ports = product["dataAccess"]
    assert set(ports) == set(MARTS)
    for name, port in ports.items():
        assert port["outputPortType"] == "SQL"
        assert port["authenticationMethod"] == "none"
        assert port["accessURL"] == f"data/serving.sqlite#{name}"
    dims = product["SLA"]["declarative"]["default"]["dimensions"]
    assert [(d["dimension"], d["objective"], d["unit"]) for d in dims] == [
        ("freshness", 1440, "minutes"),
        ("pipelineCompletion", 99, "percent"),
    ]
    description = details["description"].lower()
    for text in ("30-day", "7-day", "gaps", "uncertainty", "safety advice", "life-safety"):
        assert text in description
    sla = {p["property"]: (p["value"], p["unit"]) for p in load_yaml(ODCS)["slaProperties"]}
    assert set(sla) == {"freshness", "pipelineCompletion"}
    plan = product["pricingPlans"]["declarative"]["en"][0]
    assert plan["SLA"] == {"$ref": "#/product/SLA/declarative/default"}
    assert plan["dataQuality"] == {"$ref": "#/product/dataQuality/declarative/default"}
    dq_dims = {d["dimension"] for d in product["dataQuality"]["declarative"]["default"]["dimensions"]}
    assert dq_dims == {"completeness", "uniqueness", "consistency", "validity", "reproducibility"}
    odcs_quality = load_yaml(ODCS)["quality"]
    odcs_dims = {q["dimension"] for q in odcs_quality}
    assert odcs_dims == {"completeness", "uniqueness", "validity", "consistency", "reproducibility"}
    assert len(odcs_quality) == 10
