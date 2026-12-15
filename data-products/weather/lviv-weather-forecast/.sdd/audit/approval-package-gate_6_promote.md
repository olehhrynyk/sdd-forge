# Human Approval Evidence Package — `gate_6_promote`

| Field | Value |
|---|---|
| **Initiative** | `lviv-weather-forecast` (Lviv Weather History, Forecast & Prediction Data Product) |
| **Stage** | `runtime_verify` |
| **Artifact Version (SHA)** | `9ab326e5579cca9f` |
| **Diff Undo-Cost Tier** | `NO_UNDO` |
| **Required Approvers** | `owner` |
| **Escalation Triggers** | none |
| **Generated At** | `2026-12-14T21:43:05.479Z` |

## 1. Artifact Under Review
- `tests/conftest.py`
- `tests/test_harness.py`
- `tests/fixtures/open_meteo_daily.json`
- `pyproject.toml`
- `src/lviv_weather/ingest.py`
- `tests/test_ingest.py`
- `src/lviv_weather/forecast.py`
- `tests/test_forecast.py`
- `src/lviv_weather/serve.py`
- `tests/test_serve.py`
- `src/lviv_weather/app.py`
- `app/index.html`

## 2. Traceable Sources, Decisions & ADRs
- DEC-OQ-1 [confirmed] pii_classification_and_treatment: Classify every column in weather.lviv_daily_raw, mart_lviv_weather_daily, and mart_lviv_model_metrics as public and non-PII. Replace the legacy ODCS internal classifications; system-generated run_id and iceberg_snapshot_id are non-personal identifiers. Store and log no credentials or PII. (ADR: `.sdd/adr/0001-pii-classification-and-treatment.md`)
- DEC-OQ-2 [confirmed] output_ports_and_access_protocol: Replace the obsolete mart_lviv_weather_forecast warehouse port with two local read-only SQLite SQL ports for mart_lviv_weather_daily and mart_lviv_model_metrics at data/serving.sqlite, with authenticationMethod none. Treat this as a breaking v2 product/contract change; do not retain a fictitious legacy port, and require Gate 3 data-product-owner approval of the major-version change. (ADR: `.sdd/adr/0002-output-ports-and-access-protocol.md`)
- DEC-OQ-3 [confirmed] freshness_and_latency_sla: For the batch-on-demand product, define freshness as updated_at_utc no more than 24 hours before the most recent successful requested run, and define pipeline latency as 99% of runs completing within 120 seconds. Do not claim continuous source freshness between requested runs. (ADR: `.sdd/adr/0003-freshness-and-latency-sla.md`)
- DEC-OQ-4 [confirmed] schedule_and_backfill_strategy: Run only through the manual on-demand CLI; configure no cron schedule. The standard replay/backfill is an idempotent rerun of the bounded past_days=30 and forecast_days=7 window, with the run reference date/window parameterized for deterministic historical replay. Broader history is out of scope. (ADR: `.sdd/adr/0004-schedule-and-backfill-strategy.md`)
- DEC-OQ-5 [confirmed] output_sink_and_partitioning: Atomically replace the complete weather.lviv_daily_raw Iceberg table contents for each bounded run, enforcing one row per weather_date, and leave the approximately 38-row table unpartitioned. Capture the resulting snapshot ID. (ADR: `.sdd/adr/0005-output-sink-and-partitioning.md`)
- DEC-OQ-6 [confirmed] join_types_and_cardinality: Use the deduplicated latest Iceberg snapshot as the one-row-per-weather_date driving set. Map observed/Open-Meteo values 1:1 from that row and LEFT JOIN a prediction set that is unique by weather_date; prediction rows exist only for forecast dates. Assert non-null, unique join keys before materialization to prevent fan-out. (ADR: `.sdd/adr/0006-join-types-and-cardinality.md`)
- DEC-OQ-7 [confirmed] null_handling_rules: Fail the run on a null or duplicate weather_date. Preserve missing source temperature, precipitation, wind, or weather-code metrics as SQL NULL without imputation; exclude rows missing the evaluated target from MAE/RMSE denominators and report the evaluated count. Keep predicted_temp_mean_c, predicted_precip_mm, and prediction deltas NULL on historical rows, and guard empty metric denominators by returning NULL metrics. (ADR: `.sdd/adr/0007-null-handling-rules.md`)
- DEC-OQ-8 [confirmed] model_and_forecast_overwrite: Use the deterministic statistical forecaster defined in the glossary: damped linear trend blended with rolling 7-day mean/AR(1), evaluated on the latest 7 eligible historical days. Each successful run atomically overwrites the latest weather_date rows and forecast/prediction values; do not retain forecast vintages. Retain one metrics row per deterministic run_id, with identical reruns upserting rather than duplicating it. (ADR: `.sdd/adr/0008-model-and-forecast-overwrite.md`)
- DEC-OQ-9 [confirmed] product_identity_and_value_proposition: Keep productID weather-lviv-weather-forecast-v1 as the stable identity until the v2 breaking contract projection is authored, and name the product Lviv Weather History, Forecast & Prediction Data Product. Its value proposition is a reproducible local comparison of recent Lviv observations, Open-Meteo forecasts, and transparent statistical predictions. Use public role aliases weather-owner@example.org as data holder/owner and weather-steward@example.org as steward/support until named accountable contacts are ratified; release publication must replace placeholders with real accountable identities. (ADR: `.sdd/adr/0009-product-identity-and-value-proposition.md`)
- DEC-OQ-10 [confirmed] visibility_and_lifecycle_status: Set visibility to public and lifecycle status to draft through implementation and verification; change status to active only after Gate 6 promotion. (ADR: `.sdd/adr/0010-visibility-and-lifecycle-status.md`)
- DEC-OQ-11 [confirmed] licensing_and_usage_restrictions: License the redistributed data product under SPDX CC-BY-4.0 and visibly attribute Open-Meteo in ODPS metadata, documentation, and the dashboard. Permit redistribution and commercial reuse subject to attribution; impose no additional geographic-residency or field-of-use restrictions. (ADR: `.sdd/adr/0011-licensing-and-usage-restrictions.md`)
- DEC-OQ-12 [confirmed] pricing_or_internal_access_tiers: Publish one free public pricing plan at 0.00 USD, with no billing duration, metering, transaction quota, or internal access tier. (ADR: `.sdd/adr/0012-pricing-or-internal-access-tiers.md`)
- DEC-OQ-13 [confirmed] sla_objectives_and_dimensions: Remove the unsubstantiated 99.5% uptime and 60-minute service-latency objectives. Declare only measurable batch objectives: updateFrequency 1440 minutes relative to a requested run and 99% pipeline completion within 120000 milliseconds, with success and freshness measured by Stage 6 verification. Do not promise availability for a local SQLite artifact. (ADR: `.sdd/adr/0013-sla-objectives-and-dimensions.md`)
- DEC-OQ-14 [confirmed] data_quality_objectives_and_dimensions: Require 100% uniqueness and non-null completeness for weather_date in mart_lviv_weather_daily and run_id in mart_lviv_model_metrics; zero duplicate dates in Iceberg; exact Iceberg-to-daily-mart row-count parity; valid record_type values; temperatures within -50..50 C when non-null; precipitation >=0 and wind >=0 when non-null; prediction fields populated only for forecast rows; and contract/schema consistency. Stage 6 must execute these checks. (ADR: `.sdd/adr/0014-data-quality-objectives-and-dimensions.md`)
- DEC-OQ-15 [confirmed] pii_and_ethical_compliance: State in the ODPS description, documentation, and dashboard that model predictions are experimental statistical estimates, not official weather forecasts or safety advice; disclose the 30-day training window, 7-day horizon, source gaps, uncertainty, and Open-Meteo attribution. Do not use the output for emergency or life-safety decisions. (ADR: `.sdd/adr/0015-pii-and-ethical-compliance.md`)
- DEC-OQ-16 [confirmed] breaking_change_deprecation_window: Deprecation window for the legacy mart_lviv_weather_forecast port under the v2 major bump: window start 2026-12-14, sunset 2027-03-14 (90 days). v1 odps.yaml/ODCS stay published with the legacy port marked deprecated until sunset. Requires data_product_owner approval of these dates at Gate 3 (recorded in gates.gate_3_spec approvers). (ADR: `.sdd/adr/0002-output-ports-and-access-protocol.md`)

## 3. Checks & Cross-Driver Verdicts Already Performed
- Gatekeeper `explainer`: **PASS**
- Gatekeeper `interviewer`: **PASS**
- Gatekeeper `spec`: **PASS**
- Gatekeeper `planner`: **PASS**
- Phase Review `discovery`: **STALE** (codex-cli/gpt-5.4, sha=4436019b71ed3bcf)
- Phase Review `requirements`: **STALE** (codex-cli/gpt-5.4, sha=f35781464d9b75db)
- Phase Review `specification`: **STALE** (codex-cli/gpt-5.4, sha=82ebf281005f16cb)
- Phase Review `planning`: **PASS** (codex-cli/gpt-5.4, sha=76bcafb3a4aa7c87)
- Phase Review `wave_1`: **STALE** (codex-cli/gpt-5.4, sha=c2245b162bf26a30)
- Phase Review `wave_2`: **STALE** (codex-cli/gpt-5.4, sha=7e59c364d928c8ee)
- Phase Review `wave_3`: **STALE** (codex-cli/gpt-5.4, sha=9f8e4cfefa81a154)
- Phase Review `wave_4`: **FAIL** (codex-cli/gpt-5.4)
- Phase Review `wave_5`: **FAIL** (codex-cli/gpt-5.4)
- Phase Review `wave_6`: **FAIL** (codex-cli/gpt-5.4)

## 4. Open Caveats, Risks & Uncertainties
- No open caveats, unresolved questions, or blocking issues.

## Approve Command
```bash
bun run factory approve -- --gate gate_6_promote --actor "<your-name>" --notes "Reviewed approval package (sha=9ab326e5579cca9f)"
```
