"""Ingest seam: fetch the Open-Meteo daily payload and overwrite weather.lviv_daily_raw."""

from datetime import date, datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import httpx
import pyarrow as pa
from pyiceberg.catalog.sql import SqlCatalog
from pyiceberg.schema import Schema
from pyiceberg.types import DateType, DoubleType, IntegerType, NestedField, StringType, TimestampType

LATITUDE = 49.8397
LONGITUDE = 24.0297
TIMEZONE = "Europe/Kyiv"
TABLE = "weather.lviv_daily_raw"
API_URL = "https://api.open-meteo.com/v1/forecast"
DAILY_VARS = [
    "temperature_2m_max", "temperature_2m_min", "precipitation_sum",
    "wind_speed_10m_max", "weather_code",
]

SCHEMA = Schema(
    NestedField(1, "weather_date", DateType(), required=False),
    NestedField(2, "temp_max_c", DoubleType(), required=False),
    NestedField(3, "temp_min_c", DoubleType(), required=False),
    NestedField(4, "temp_mean_c", DoubleType(), required=False),
    NestedField(5, "precipitation_mm", DoubleType(), required=False),
    NestedField(6, "wind_max_kmh", DoubleType(), required=False),
    NestedField(7, "weather_code", IntegerType(), required=False),
    NestedField(8, "record_type", StringType(), required=False),
    NestedField(9, "ingested_at_utc", TimestampType(), required=False),
)
ARROW_SCHEMA = pa.schema([
    ("weather_date", pa.date32()),
    ("temp_max_c", pa.float64()),
    ("temp_min_c", pa.float64()),
    ("temp_mean_c", pa.float64()),
    ("precipitation_mm", pa.float64()),
    ("wind_max_kmh", pa.float64()),
    ("weather_code", pa.int32()),
    ("record_type", pa.string()),
    ("ingested_at_utc", pa.timestamp("us")),
])


def resolve_reference_date(value=None, now=None):
    """Return a validated ISO reference date; default is today's date in Europe/Kyiv."""
    if value is None:
        now = now or datetime.now(timezone.utc)
        return now.astimezone(ZoneInfo(TIMEZONE)).date().isoformat()
    try:
        return date.fromisoformat(value).isoformat()
    except (TypeError, ValueError):
        raise ValueError(f"reference_date must be an ISO date (YYYY-MM-DD), got {value!r}") from None


def default_fetcher():
    response = httpx.get(
        API_URL,
        params={
            "latitude": LATITUDE,
            "longitude": LONGITUDE,
            "timezone": TIMEZONE,
            "daily": ",".join(DAILY_VARS),
            "past_days": 30,
            "forecast_days": 7,
        },
        timeout=30,
    )
    response.raise_for_status()
    return response.json()


def fetch_daily(fetcher=default_fetcher):
    return fetcher()


def _build_rows(payload, reference_date, now):
    daily = payload["daily"]
    dates = daily["time"]
    if any(d is None for d in dates):
        raise ValueError("null weather_date in payload")
    if len(set(dates)) != len(dates):
        raise ValueError("duplicate weather_date in payload")
    ingested = now.astimezone(timezone.utc).replace(tzinfo=None)
    rows = []
    for i, d in enumerate(dates):
        tmax, tmin = daily["temperature_2m_max"][i], daily["temperature_2m_min"][i]
        rows.append({
            "weather_date": date.fromisoformat(d),
            "temp_max_c": tmax,
            "temp_min_c": tmin,
            "temp_mean_c": None if tmax is None or tmin is None else (tmax + tmin) / 2,
            "precipitation_mm": daily["precipitation_sum"][i],
            "wind_max_kmh": daily["wind_speed_10m_max"][i],
            "weather_code": daily["weather_code"][i],
            "record_type": "historical" if d <= reference_date else "forecast",
            "ingested_at_utc": ingested,
        })
    return rows


def write_raw(payload, reference_date, warehouse_dir, clock=lambda: datetime.now(timezone.utc)):
    """Atomically replace the table contents; return the resulting snapshot id."""
    reference_date = resolve_reference_date(reference_date)
    rows = _build_rows(payload, reference_date, clock())
    root = Path(warehouse_dir).resolve()
    data_warehouse = root / "warehouse"
    data_warehouse.mkdir(parents=True, exist_ok=True)
    catalog = SqlCatalog(
        "default",
        uri=f"sqlite:///{root}/catalog.db",
        warehouse=f"file://{data_warehouse}",
    )
    catalog.create_namespace_if_not_exists("weather")
    table = catalog.create_table_if_not_exists(TABLE, schema=SCHEMA)
    table.overwrite(pa.Table.from_pylist(rows, schema=ARROW_SCHEMA))
    return table.current_snapshot().snapshot_id
