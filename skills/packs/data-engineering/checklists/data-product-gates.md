# Data Product Safety & Compliance Checklist

> Loaded by `/sdd-interviewer`, `/sdd-spec`, `/sdd-code`, `/sdd-review` (Standards axis), and `/sdd-reconcile` when the `data-engineering` Domain Pack is enabled.

## 1. PII & Privacy Governance
- [ ] Every column flagged as a PII candidate in discovery has an explicit `confirmed` treatment in `.sdd/context.yaml#decisions` (`mask`, `hash_salted`, `tokenize`, `drop`, or `approved_restricted`).
- [ ] Data Steward sign-off recorded at Gate 2 when `pii_candidates > 0`.
- [ ] No raw PII values (email-shaped or phone-shaped strings) appear in logs, test fixtures (use opaque tokens like `email-token-1` / `phone-token-1`), `.sdd/scan-results/`, or error messages.
- [ ] Output PII leak scan in `/sdd-reconcile` checks BOTH column names AND string values across all flagged PII patterns (emails, phone numbers, SSNs).
- [ ] Downstream tables/views inherit row/column access policies where required.

## 2. Idempotency & Backfill Safety
- [ ] Target writes use `MERGE` on explicit grain keys or atomic partition overwrite—never non-idempotent `INSERT INTO` without cleanup.
- [ ] Re-running the pipeline twice for the same date/window produces identical row counts and checksums.
- [ ] Late-arriving data and backfill windows are explicitly bounded and parameterized (no hardcoded `CURRENT_DATE` breaking historical replays).

## 3. Null Guards & Join Integrity
- [ ] Every join specifies explicit join type (`INNER`, `LEFT`, etc.) and confirmed cardinality (`1:1`, `N:1`, `1:N`) matching `spec.md`.
- [ ] Join keys are guarded against `NULL` / duplicate fan-out (e.g., deduplicated CTEs or explicit grain assertions).
- [ ] Division operations guard against zero denominators (`NULLIF(..., 0)`).
- [ ] Required output columns have explicit `COALESCE` defaults or quarantine/fail-fast rules.

## 4. SLA, Secrets & Observability
- [ ] No hardcoded credentials, fallback salts, API tokens, or connection strings anywhere in code, tests, scripts, or configs.
- [ ] Partitioning/clustering keys align with confirmed query patterns and SLA budget, with per-partition runtime measured against the confirmed ceiling (never overridden above the spec ceiling).
- [ ] Runtime metrics (row counts, per-partition duration, source freshness maxima, staleness warnings) are reported and audited by both pipeline runs and `/sdd-reconcile`.
