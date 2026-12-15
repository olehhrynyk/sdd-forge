import copy

import pytest

from lviv_weather.forecast import MODEL_NAME, fit_predict


def hist(temps, precips=None):
    precips = precips if precips is not None else [None] * len(temps)
    return [
        {"weather_date": f"2026-01-{i + 1:02d}", "temp_mean_c": t, "precipitation_mm": p}
        for i, (t, p) in enumerate(zip(temps, precips))
    ]


def temps(preds):
    return [p["predicted_temp_mean_c"] for p in preds]


DATES = ["2026-02-01", "2026-02-02"]


def test_model_name():
    assert MODEL_NAME == "damped_trend_ar1_blend_v1"


def test_n0_returns_null_and_null_metrics():
    preds, metrics = fit_predict(hist([None, None]), DATES)
    assert temps(preds) == [None, None]
    assert [p["weather_date"] for p in preds] == DATES
    assert metrics["train_days"] == 0
    assert metrics["backtest_days"] == 0
    assert metrics["mae_temp_c"] is None and metrics["rmse_temp_c"] is None


def test_n1_returns_last_value():
    preds, metrics = fit_predict(hist([10.12345]), DATES)
    assert temps(preds) == [10.1235, 10.1235]
    assert metrics["train_days"] == 1 and metrics["backtest_days"] == 0


def test_n2_blend_with_default_rho():
    # m7=11, b=2, trend(1)=12+2*.85=13.7, ar1(1)=11+.5*1=11.5 -> 12.28
    preds, _ = fit_predict(hist([10.0, 12.0]), ["2026-02-01"])
    assert temps(preds) == [12.28]


def test_n3_blend_with_estimated_rho():
    # m7=11, b=.5, rho=-1/2; h1: .4*11.425+.4*11+2.2 ; h2: trend=11+.5*1.5725
    preds, _ = fit_predict(hist([10.0, 12.0, 11.0]), DATES)
    assert temps(preds) == [11.17, 11.3145]


def test_rho_denominator_zero_falls_back():
    preds, _ = fit_predict(hist([5.0, 5.0, 5.0]), ["2026-02-01"])
    assert temps(preds) == [5.0]


def test_rho_clamped():
    # y=[1,-1,1,-1]: m7=0, raw rho=-1 -> clamped -0.9; slope=-0.4
    # trend(1)=-1-0.4*.85=-1.34, ar1(1)=0.9 -> .4*-1.34+.4*.9=-0.176
    preds, _ = fit_predict(hist([1.0, -1.0, 1.0, -1.0]), ["2026-02-01"])
    assert temps(preds) == [-0.176]


def test_null_temps_excluded_and_input_unsorted():
    rows = hist([10.0, None, 12.0, 11.0])
    shuffled = [rows[3], rows[0], rows[2], rows[1]]
    a, _ = fit_predict(shuffled, DATES)
    b, _ = fit_predict(hist([10.0, 12.0, 11.0]), DATES)
    assert temps(a) == temps(b)


def test_forecast_dates_sorted_ascending():
    preds, _ = fit_predict(hist([10.0, 12.0, 11.0]), list(reversed(DATES)))
    assert [p["weather_date"] for p in preds] == DATES
    assert temps(preds) == [11.17, 11.3145]


def test_precipitation_formula():
    # p7=0 (last 7 zeros), p_all=1 -> .3 and .51
    preds, _ = fit_predict(hist([1.0] * 8, [8.0, 0, 0, 0, 0, 0, 0, 0]), DATES)
    assert [p["predicted_precip_mm"] for p in preds] == [0.3, 0.51]


def test_precipitation_null_when_no_values():
    preds, _ = fit_predict(hist([1.0, 2.0]), DATES)
    assert [p["predicted_precip_mm"] for p in preds] == [None, None]


def test_precipitation_ignores_nulls():
    preds, _ = fit_predict(hist([1.0, 1.0, 1.0], [None, 2.0, 4.0]), ["2026-02-01"])
    # p7=p_all=3
    assert preds[0]["predicted_precip_mm"] == 3.0


def test_backtest_metrics():
    # idx2: fit [10,12] -> 12.28 vs 11 (err 1.28); idx3: fit [10,12,11] -> 11.17 vs 13 (err 1.83)
    _, m = fit_predict(hist([10.0, 12.0, 11.0, 13.0]), DATES)
    assert m["model_name"] == MODEL_NAME
    assert m["train_days"] == 4
    assert m["backtest_days"] == 2
    assert m["mae_temp_c"] == 1.555
    assert m["rmse_temp_c"] == 1.5791


def test_backtest_skips_null_rows_and_caps_at_7():
    _, m = fit_predict(hist([10.0, 12.0]), DATES)
    assert m["backtest_days"] == 0 and m["mae_temp_c"] is None
    y = [float(i % 5) for i in range(20)]
    _, m = fit_predict(hist(y), DATES)
    assert m["train_days"] == 20 and m["backtest_days"] == 7


def test_deterministic_and_no_input_mutation():
    rows = hist([10.0, 12.0, 11.0, 13.0], [1.0, 2.0, 0.0, 3.0])
    before = copy.deepcopy(rows)
    assert fit_predict(rows, DATES) == fit_predict(rows, DATES)
    assert rows == before


def test_empty_history():
    preds, m = fit_predict([], DATES)
    assert temps(preds) == [None, None]
    assert m["train_days"] == 0
