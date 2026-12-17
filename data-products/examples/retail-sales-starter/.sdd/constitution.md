# Retail Daily Sales & Margin Starter — Engineering Constitution

1. **Zero Hardcoded Secrets & Zero Raw PII Leakage**: Never commit credentials, tokens, or raw PII (email, phone, SSN) in source code, test fixtures, logs, or non-restricted outputs.
2. **Idempotent, Deterministic Execution**: Re-running any window/job must produce identical outputs with zero duplicates. Inject logical run dates instead of wall-clock coupling.
3. **Contract-Driven Quality**: Keep specs, tests, and data contracts (`odps.yaml` / `contracts/odcs/`) synchronized with live behavior.
4. **Evidence Over Confidence**: Every stage completion and review verdict must cite exact commands run and observed output.
