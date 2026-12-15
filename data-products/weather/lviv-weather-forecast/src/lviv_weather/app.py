"""App seam: render a self-contained dashboard from the serving SQLite, read-only."""

import sqlite3
from datetime import datetime, timezone
from html import escape
from pathlib import Path

_W, _H, _PAD = 640, 220, 30


def _polyline(points, lo, hi, n, colour):
    span = (hi - lo) or 1.0
    coords = " ".join(
        f"{_PAD + i * (_W - 2 * _PAD) / max(n - 1, 1):.1f},"
        f"{_H - _PAD - (v - lo) / span * (_H - 2 * _PAD):.1f}"
        for i, v in points
    )
    return f'<polyline fill="none" stroke="{colour}" stroke-width="2" points="{coords}"/>'


def _temperature_chart(rows):
    series = {
        "Observed": ("#1f77b4", [(i, r["temp_mean_c"]) for i, r in enumerate(rows)
                                 if r["record_type"] != "forecast" and r["temp_mean_c"] is not None]),
        "Open-Meteo forecast": ("#ff7f0e", [(i, r["temp_mean_c"]) for i, r in enumerate(rows)
                                            if r["record_type"] == "forecast" and r["temp_mean_c"] is not None]),
        "Predicted": ("#d62728", [(i, r["predicted_temp_mean_c"]) for i, r in enumerate(rows)
                                  if r["predicted_temp_mean_c"] is not None]),
    }
    values = [v for _, pts in series.values() for _, v in pts]
    lo, hi = (min(values), max(values)) if values else (0.0, 1.0)
    lines = "".join(_polyline(pts, lo, hi, len(rows), c) for c, pts in series.values() if pts)
    legend = " ".join(f'<span style="color:{c}">&#9632; {n}</span>' for n, (c, _) in series.items())
    return (f'<svg role="img" aria-label="Daily mean temperature, °C" viewBox="0 0 {_W} {_H}">{lines}</svg>'
            f"<p>{legend} (range {lo:.1f}–{hi:.1f} °C)</p>")


def _precip_chart(rows):
    peak = max((r["precipitation_mm"] or 0 for r in rows), default=0) or 1.0
    bar_w = (_W - 2 * _PAD) / max(len(rows), 1)
    bars = "".join(
        f'<rect x="{_PAD + i * bar_w:.1f}" width="{bar_w * 0.8:.1f}" fill="#2ca02c" '
        f'y="{_H - _PAD - h:.1f}" height="{h:.1f}"/>'
        for i, r in enumerate(rows)
        for h in [(r["precipitation_mm"] or 0) / peak * (_H - 2 * _PAD)]
    )
    return (f'<svg role="img" aria-label="Daily precipitation, mm" viewBox="0 0 {_W} {_H}">{bars}</svg>'
            f"<p>Peak {peak:.1f} mm</p>")


def _fmt(value):
    return "–" if value is None else f"{value:.1f}"


def _forecast_table(rows):
    body = "".join(
        f"<tr><td>{escape(r['weather_date'])}</td><td>{_fmt(r['temp_max_c'])}</td>"
        f"<td>{_fmt(r['temp_min_c'])}</td><td>{_fmt(r['precipitation_mm'])}</td>"
        f"<td>{_fmt(r['predicted_temp_mean_c'])}</td><td>{_fmt(r['delta_temp_c'])}</td></tr>"
        for r in rows
    )
    return ("<table><thead><tr><th>Date</th><th>Max °C</th><th>Min °C</th><th>Precip mm</th>"
            f"<th>Predicted mean °C</th><th>Delta °C</th></tr></thead><tbody>{body}</tbody></table>")


def render_dashboard(sqlite_path, output_path, clock=lambda: datetime.now(timezone.utc)):
    conn = sqlite3.connect(f"file:{Path(sqlite_path).resolve()}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        rows = conn.execute("SELECT * FROM mart_lviv_weather_daily ORDER BY weather_date").fetchall()
        metrics = conn.execute(
            "SELECT * FROM mart_lviv_model_metrics ORDER BY evaluated_at_utc DESC LIMIT 1").fetchone()
    finally:
        conn.close()

    recent = rows[-60:]
    forecast = [r for r in rows if r["record_type"] == "forecast"][:7]
    snapshot_id = rows[0]["iceberg_snapshot_id"] if rows else "n/a"
    freshness = max((r["updated_at_utc"] for r in rows), default="n/a")
    mae = f"{metrics['mae_temp_c']:.2f}" if metrics and metrics["mae_temp_c"] is not None else "n/a"
    rmse = f"{metrics['rmse_temp_c']:.2f}" if metrics and metrics["rmse_temp_c"] is not None else "n/a"

    html = f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Lviv Weather Dashboard</title>
<style>body{{font-family:sans-serif;max-width:700px;margin:2em auto}}svg{{width:100%;background:#f7f7f7}}
.card{{display:inline-block;padding:.5em 1em;margin-right:1em;border:1px solid #ccc}}
td,th{{padding:.2em .6em;border-bottom:1px solid #ddd;text-align:right}}</style></head>
<body><h1>Lviv Weather: History, Forecast &amp; Prediction</h1>
<p>Iceberg snapshot <code>{escape(str(snapshot_id))}</code> · rendered {clock().isoformat()} ·
data updated {escape(str(freshness))}</p>
<div><span class="card">MAE <strong>{mae}</strong> °C</span><span class="card">RMSE <strong>{rmse}</strong> °C</span></div>
<h2>Temperature (last 60 days)</h2>{_temperature_chart(recent)}
<h2>Precipitation</h2>{_precip_chart(recent)}
<h2>7-day forecast</h2>{_forecast_table(forecast)}
<footer><p>Predictions are experimental model output and not an official forecast. The model is trained on a
30-day window and predicts a 7-day horizon. Uncertainty applies: MAE/RMSE describe past error only, and source
data may have gaps (missing days or values shown as –). Do not rely on this for safety advice; it must never be
used for life-safety decisions.</p>
<p>Weather data by <a href="https://open-meteo.com/">Open-Meteo</a>.</p></footer>
</body></html>
"""
    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(html, encoding="utf-8")
    return output_path
