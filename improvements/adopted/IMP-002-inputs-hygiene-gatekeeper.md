---
id: IMP-002
slug: inputs-hygiene-gatekeeper
title: "Mechanical inputs/ Hygiene Gatekeeper (PII, Env-Only Credentials & Size Caps)"
origin: external-scout
layer: Harness
status: adopted
arena_score: 20.3
max_score: 25
advocate_driver: antigravity-cli
skeptic_driver: codex-cli
created_at: "2026-12-17T12:35:12.955Z"
---

# IMP-002: Mechanical inputs/ Hygiene Gatekeeper (PII, Env-Only Credentials & Size Caps)

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-002` or reject with `bun run evolve reject IMP-002 -- --reason "..."`.

## 1. Problem & Evidence
SDD Forge's existing secret scanner (`src/secret-scanner.ts`) only scans `git diff --cached` for 10 credential regexes and `.env`/`.key` filenames, while `src/gatekeeper.ts` (lines 62-70) and `src/adapters/runtimes.ts` (lines 159-163) only check raw email PII inside `.sdd/scan-results/*`. Nothing mechanically stops users or agents from dropping real customer PII (emails, phone numbers, SSNs, credit cards) into `inputs/samples/` or `inputs/evals/`, pasting inline DSNs/passwords into `inputs/sources.yaml` or `inputs/onboard.yaml`, or committing multi-megabyte CSV/Parquet/XLSX blobs into `inputs/` that poison git history and blow up agent context before Discovery even starts.

**Evidence:**
Verified gaps in codebase: `src/secret-scanner.ts:18-62` has no PII detectors, no YAML credential-key audit, and no file-size/binary cap; `src/gatekeeper.ts:11` (`GatekeeperStage`) has no `inputs` stage and lines 62-70 only scan `.sdd/scan-results/*`; `src/adapters/runtimes.ts:159-163` PreToolUse hook only guards `.sdd/scan-results/`. Directly requested in `improvements/inbox/001-project-inputs-contract.md` (Item 3). Reflects deterministic-before-LLM harness engineering in OpenAI Codex Engineering and `poteto/noodle`.

**Sources / References:**
- improvements/inbox/001-project-inputs-contract.md
- https://openai.com/index/
- github:poteto/noodle

## 2. Adversarial AI Arena Scorecard (**20.3 / 25 — PASSED**)
- **Advocate (antigravity-cli) vs. Skeptic (codex-cli)**
- **Skeptic Critique:** The framework gap is real. Command `rg -n "SECRET_PATTERNS|RAW_EMAIL_PATTERN|GatekeeperStage|scanStagedSecrets|input_file_max_bytes" src schemas` showed credential-only secret patterns, email-only scan-result protection, no `inputs` stage, and no size-cap configuration. Scope must be hardened: scan staged blob contents from Git's index rather than the possibly different worktree; make binary/size policy category-specific; and add the proposed config key to config types/schema, which the file list omits. The promise to distinguish real from synthetic phones, emails, and SSNs with zero false positives is not credible; findings should be high-confidence blocks plus configurable warnings/allowlists. Avoid duplicating regexes in the generated runtime hook.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 4.5/5 | 4/5 | **4.2/5** |
| Novelty vs. Codebase | 4/5 | 3.5/5 | **3.7/5** |
| Simplicity / Zero-Dep Fit | 5/5 | 3/5 | **3.8/5** |
| Alignment with 7 Pillars | 5/5 | 4/5 | **4.4/5** |
| Evidence Strength | 4.5/5 | 4/5 | **4.2/5** |
| **Total** | | | **20.3/25** |

## 3. Architecture & Design
Create a focused, zero-dependency `src/inputs-hygiene.ts` (~160 LOC) that composes `scanContentForSecrets()` from `src/secret-scanner.ts` (avoiding regex duplication) and adds 3 deterministic `$0.00` checks over `inputs/**`: (1) **Raw PII in Samples/Evals Guard**: scans `inputs/samples/**` and `inputs/evals/**` for non-synthetic emails (allowing RFC 2606 `@example.com`, `@example.org`, `@example.net`, `@test.local`), US SSNs (`\b\d{3}-\d{2}-\d{4}\b`), real phone numbers (excluding `555-` synthetic fixtures), and Luhn-validated 13-19 digit payment card numbers—never echoing raw matched values in error output; (2) **Env-Only Credential Guard for YAML Manifests**: parses `inputs/sources.yaml` and `inputs/onboard.yaml` via `Bun.YAML.parse`, failing if any `*_env` field contains a non-identifier value (must match `^[A-Z][A-Z0-9_]*$`) or if forbidden inline keys (`password`, `secret`, `token`, `api_key`, `dsn`, `connection_string`, `private_key`) contain literal values; (3) **Size & Binary Bloat Guard**: fails on any file in `inputs/**` exceeding a configurable cap (default 1 MB, overridable via `.sdd/config.yaml#governance.token_budget.input_file_max_bytes`) or disallowed raw binary data artifacts (`.parquet`, `.xlsx`, `.sqlite`, `.db`, `.zip`, `.gz`), guiding users to declare external pointers in `inputs/sources.yaml` instead. Wire into `src/gatekeeper.ts` as new stage `'inputs'` (and pre-check inside `'explainer'`), fail-fast in `src/factory/orchestrator.ts` before Stage 0 LLM calls, expose via `bun src/cli.ts check --stage inputs`, and invoke on staged `inputs/` files in `src/secret-scanner.ts` (`scanStagedSecrets`).

### Target Files & Seams
- `src/inputs-hygiene.ts`
- `src/gatekeeper.ts`
- `src/secret-scanner.ts`
- `src/factory/orchestrator.ts`
- `src/adapters/runtimes.ts`
- `src/cli.ts`

## 4. Acceptance Criteria
- [ ] `checkInputsHygiene(rootDir)` composes `scanContentForSecrets` and catches hardcoded secrets, raw non-synthetic PII in `inputs/samples/` and `inputs/evals/`, inline credentials/DSNs in `inputs/sources.yaml` & `inputs/onboard.yaml`, and files exceeding the 1 MB default cap—without printing raw secret or PII values in findings.
- [ ] Synthetic placeholder fixtures (`alice@example.com`, `555-0100`, `${DB_URL}`, `connection_env: WAREHOUSE_RO_URL`) pass cleanly with zero false positives.
- [ ] `bun src/cli.ts check --stage inputs` and Factory pre-Discovery fail fast at `$0.00` before invoking any LLM worker when hygiene violations exist.
- [ ] `scanStagedSecrets` blocks committing staged `inputs/` violations via the existing `.git/hooks/pre-commit` hook without adding any external dependencies.

## 5. Verification & Test Plan
- Unit tests in `tests/inputs-hygiene.test.ts` covering real vs. synthetic emails/phones/SSNs/Luhn cards in `inputs/samples/` and `inputs/evals/`, inline DSN/password rejection vs. valid `connection_env` in `inputs/sources.yaml`, oversized (>1 MB) and `.parquet`/`.sqlite` blob blocking, and redaction verification (raw PII/secret strings absent from returned failure messages).
- Integration test verifying `evaluateStageGate(project, 'inputs')` and Factory orchestrator fail closed at `$0.00` before dispatching Discovery.

## 6. Documentation Updates
- docs/07-developer-customization-guide.md
- README.md
