import json
from datetime import datetime, timezone
from pathlib import Path

import pytest

FIXTURE = Path(__file__).parent / "fixtures" / "open_meteo_daily.json"
REFERENCE_DATE = "2026-01-30"
FIXED_NOW = datetime(2026, 1, 30, 12, 0, tzinfo=timezone.utc)


@pytest.fixture
def fixture_fetcher():
    """Offline stand-in for the Open-Meteo fetcher: returns the fixture payload."""
    payload = json.loads(FIXTURE.read_text())

    def fetch(*_args, **_kwargs):
        return json.loads(json.dumps(payload))

    return fetch


@pytest.fixture
def reference_date():
    return REFERENCE_DATE


@pytest.fixture
def clock():
    """Injectable clock returning a fixed UTC instant."""
    return lambda: FIXED_NOW


@pytest.fixture
def warehouse_dir(tmp_path):
    path = tmp_path / "warehouse"
    path.mkdir()
    return path


@pytest.fixture
def serving_db_path(tmp_path):
    return tmp_path / "serving.sqlite"
