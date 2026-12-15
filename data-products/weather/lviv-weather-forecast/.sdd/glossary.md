# Domain Glossary: weather (`lviv-weather-forecast`)

> **Product Brief:** See `.sdd/tickets/LVIV-001.md` for full scope and layer contracts.

| Term | Canonical Definition |
|---|---|
| **Lviv Reference Coordinates** | `latitude=49.8397`, `longitude=24.0297`, `timezone=Europe/Kyiv`. |
| **Open-Meteo Daily Payload** | Public JSON response from `api.open-meteo.com/v1/forecast` containing daily arrays (`time`, `temperature_2m_max`, `temperature_2m_min`, `precipitation_sum`, `wind_speed_10m_max`, `weather_code`) across `past_days=30` and `forecast_days=7`. |
| **Iceberg Raw Table (`weather.lviv_daily_raw`)** | Local Apache Iceberg table managed via `pyiceberg` SQLite catalog (`data/iceberg/catalog.db`) and warehouse (`data/iceberg/warehouse/`). Grain: one row per `weather_date` (`YYYY-MM-DD`). |
| **Record Type (`record_type`)** | `"historical"` for dates `<= reference_date` (observed past days), `"forecast"` for dates `> reference_date` (future 7-day horizon). |
| **Statistical Forecast Model** | Deterministic `damped_trend_ar1_blend_v1` forecaster fit on historical days (temperature: `0.4 * damped OLS trend (phi=0.85) + 0.4 * AR(1) (rho clamped to [-0.9, 0.9]) + 0.2 * 7-day rolling mean`; precipitation: exponentially damped 7-day-to-full-window mean `0.7**h * p7 + (1 - 0.7**h) * p_all`, clamped `>= 0`), evaluated via 1-step-ahead walk-forward backtest (`mae_temp_c`, `rmse_temp_c`) on up to 7 trailing eligible historical days. |
| **SQLite Serving Mart (`mart_lviv_weather_daily`)** | Serving table in `data/serving.sqlite` with `PRIMARY KEY (weather_date)` combining observed/Open-Meteo forecast values, model predictions, prediction delta, and `iceberg_snapshot_id`. |
| **Model Metrics Table (`mart_lviv_model_metrics`)** | Serving table in `data/serving.sqlite` with `PRIMARY KEY (run_id)` storing backtest MAE/RMSE, training window counts, and `iceberg_snapshot_id`. |
| **Interactive Weather App (`app/index.html`)** | Self-contained HTML dashboard generated from read-only queries against `data/serving.sqlite` (optionally served via lightweight Python HTTP server `--serve`). |
