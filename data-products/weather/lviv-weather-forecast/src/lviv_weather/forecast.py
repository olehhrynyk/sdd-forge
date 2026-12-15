"""Pure damped-trend / AR(1) blend forecaster and walk-forward backtest (REQ-07, REQ-08)."""

from math import sqrt

MODEL_NAME = "damped_trend_ar1_blend_v1"

_PHI = 0.85
_PRECIP_DECAY = 0.7
_RHO_DEFAULT = 0.5
_RHO_LIMIT = 0.9
_RHO_EPS = 1e-12
_BACKTEST_MAX = 7
_BACKTEST_MIN_PRIOR = 2


def _mean(values):
    return sum(values) / len(values)


def _temp_forecast(y, horizons):
    n = len(y)
    if n == 0:
        return [None] * horizons
    if n == 1:
        return [round(y[0], 4)] * horizons

    m7 = _mean(y[-min(7, n):])
    t_mean = (n - 1) / 2
    slope = sum((t - t_mean) * (v - _mean(y)) for t, v in enumerate(y)) / sum(
        (t - t_mean) ** 2 for t in range(n)
    )
    rho = _RHO_DEFAULT
    if n >= 3:
        den = sum((y[t - 1] - m7) ** 2 for t in range(1, n))
        if den > _RHO_EPS:
            num = sum((y[t] - m7) * (y[t - 1] - m7) for t in range(1, n))
            rho = max(-_RHO_LIMIT, min(_RHO_LIMIT, num / den))

    out = []
    for h in range(1, horizons + 1):
        trend = y[-1] + slope * sum(_PHI**k for k in range(1, h + 1))
        ar1 = m7 + (rho**h) * (y[-1] - m7)
        out.append(round(0.4 * trend + 0.4 * ar1 + 0.2 * m7, 4))
    return out


def _precip_forecast(p, horizons):
    if not p:
        return [None] * horizons
    p7 = _mean(p[-min(7, len(p)):])
    p_all = _mean(p)
    return [
        round(max(0.0, _PRECIP_DECAY**h * p7 + (1.0 - _PRECIP_DECAY**h) * p_all), 4)
        for h in range(1, horizons + 1)
    ]


def _backtest(y):
    """1-step-ahead walk-forward over the latest <=7 rows with >=2 prior values."""
    test_idx = list(range(_BACKTEST_MIN_PRIOR, len(y)))[-_BACKTEST_MAX:]
    errors = [_temp_forecast(y[:i], 1)[0] - y[i] for i in test_idx]
    if not errors:
        return 0, None, None
    mae = round(_mean([abs(e) for e in errors]), 4)
    rmse = round(sqrt(_mean([e * e for e in errors])), 4)
    return len(errors), mae, rmse


def fit_predict(history, forecast_dates):
    """Return (predictions, metrics) for rows with keys weather_date, temp_mean_c, precipitation_mm."""
    rows = sorted(history, key=lambda r: r["weather_date"])
    y = [r["temp_mean_c"] for r in rows if r["temp_mean_c"] is not None]
    p = [r["precipitation_mm"] for r in rows if r["precipitation_mm"] is not None]
    dates = sorted(forecast_dates)

    temps = _temp_forecast(y, len(dates))
    precips = _precip_forecast(p, len(dates))
    predictions = [
        {"weather_date": d, "predicted_temp_mean_c": t, "predicted_precip_mm": pr}
        for d, t, pr in zip(dates, temps, precips)
    ]
    backtest_days, mae, rmse = _backtest(y)
    metrics = {
        "model_name": MODEL_NAME,
        "train_days": len(y),
        "backtest_days": backtest_days,
        "mae_temp_c": mae,
        "rmse_temp_c": rmse,
    }
    return predictions, metrics
