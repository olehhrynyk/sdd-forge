---
id: IMP-007
slug: high-confidence-test-integrity-gate
title: "High-Confidence Test-Integrity Guard in Stage 5 Review Gatekeeper (Focused, Tautological & Unwaived-Skip Tests)"
origin: external-scout
layer: Harness
status: adopted
arena_score: 20.3
max_score: 25
advocate_driver: antigravity-cli
skeptic_driver: codex-cli
created_at: "2026-12-17T15:46:21.893Z"
---

# IMP-007: High-Confidence Test-Integrity Guard in Stage 5 Review Gatekeeper (Focused, Tautological & Unwaived-Skip Tests)

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-007` or reject with `bun run evolve reject IMP-007 -- --reason "..."`.

## 1. Problem & Evidence
All three existing static analyzers in SDD Forge explicitly exclude test files: src/etl-check.ts:81, src/ai-check.ts:89, and src/sql-check.ts:60-69. During Stage 5 review, src/gatekeeper.ts (lines 258-315) checks task output_paths only for generic SLOP_PATTERNS (TODO/FIXME, @ts-ignore, eslint-disable, debug console.log) and secrets. Nothing mechanically blocks high-confidence test-rigour footguns that still allow a test suite to exit 0: (1) focused test directives (test.only, it.only, describe.only, fit, fdescribe) that silently skip the rest of the test suite; (2) explicit constant tautology assertions (expect(true).toBe(true), expect(1).toBe(1), assert True); and (3) unwaived skipped tests (test.skip, it.skip, describe.skip, xit, xdescribe, @pytest.mark.skip without a ticket/waiver reason).

**Evidence:**
Verified exclusion of test files in src/etl-check.ts:81, src/ai-check.ts:89, and src/sql-check.ts:60-69, and verified src/gatekeeper.ts:21-26,258-315 lacks any test-integrity rules. Empirically audited all 28 existing test files under tests/ via `grep -rnE '\b(test|it|describe)\.(only|skip)\s*\(|\b(fit|fdescribe|xit|xdescribe)\s*\(|expect\(\s*(true|false|1|0)\s*\)\.to(Be|Equal)\(\s*(true|false|1|0)\s*\)|@pytest\.mark\.skip\b' tests/`: found ZERO occurrences of .only/.skip/fit/xit/@pytest.mark.skip and only 1 match for expect(1).toBe(1) inside a quoted fixture string literal (tests/evolve-arena.test.ts:41), proving that stripping comment lines and string literals yields zero false positives on SDD Forge's own test suite. Directly addresses improvements/inbox/002-specialist-hats-and-roles.md (Direction 3) while strictly omitting AST-dependent heuristics (zero-assertion call-graph tracing, sleep/randomness guessing, or spec_refs coverage inference).

**Sources / References:**
- improvements/inbox/002-specialist-hats-and-roles.md
- obra-superpowers
- anthropic-engineering

## 2. Adversarial AI Arena Scorecard (**20.3 / 25 — PASSED**)
- **Advocate (antigravity-cli) vs. Skeptic (codex-cli)**
- **Skeptic Critique:** This is materially narrower than the rejected multi-language QA analyzer and does not duplicate IMP-004's prompt-only qa-test-rigor lens. `rg` over src/etl-check.ts, src/ai-check.ts, and src/sql-check.ts confirmed tests are excluded, and the supplied pattern audit found only tests/evolve-arena.test.ts:41, a quoted fixture containing expect(1).toBe(1). Focused directives and exact constant tautologies are plausible high-confidence rules. The claimed zero-false-positive string stripping still needs a real stateful lexer for multiline templates, escaped quotes, regex literals, and Python triple strings; the waiver rule must inspect string contents without treating embedded fixture code as executable. Keep skip findings warnings by default and avoid claiming one clean repository proves general precision.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 4.4/5 | 3.8/5 | **4/5** |
| Novelty vs. Codebase | 4.6/5 | 4.3/5 | **4.4/5** |
| Simplicity / Zero-Dep Fit | 4.8/5 | 3.3/5 | **3.9/5** |
| Alignment with 7 Pillars | 4.9/5 | 3.9/5 | **4.3/5** |
| Evidence Strength | 4.7/5 | 3.1/5 | **3.7/5** |
| **Total** | | | **20.3/25** |

## 3. Architecture & Design
Add a small, pure, zero-dep test-integrity checker src/test-integrity-check.ts (~110 LOC, mirroring src/sql-check.ts) invoked automatically inside evaluateStageGate(project, 'review') in src/gatekeeper.ts solely on recognized test files (*.test.[jt]s, *.spec.[jt]s, test_*.py, *_test.py, or paths under tests/ / __tests__/) within task output_paths. Deliberately avoid fragile AST-free heuristics and restrict to exactly 3 unambiguous, line-level rules configurable under quality_checks.test_integrity (reusing existing QualityCheckDomainConfig in src/types.ts and schemas/config.schema.json, enabled by default with per-rule error|warn|off): (1) test-focused-only (default: 'error'): flags statement-level test.only(, it.only(, describe.only(, fit(, fdescribe( outside comments and string literals; (2) test-constant-tautology (default: 'error'): flags identical-constant assertions (expect(true).toBe(true), expect(true).toEqual(true), expect(false).toBe(false), expect(1).toBe(1), expect(0).toBe(0), Python standalone `assert True` / `assert 1 == 1`) outside comments and quoted string literals (so fixture strings like fs.writeFileSync(..., "expect(1).toBe(1)") never false-positive); (3) test-unwaived-skip (default: 'warn', non-blocking unless escalated to 'error'): flags test.skip(, it.skip(, describe.skip(, xit(, xdescribe(, and @pytest.mark.skip lacking an inline waiver/reason token (reason=, #\d+, REQ-\d+, WAIVE). Zero new CLI stages and zero extra LLM calls.

### Target Files & Seams
- `src/test-integrity-check.ts`
- `src/types.ts`
- `src/gatekeeper.ts`
- `schemas/config.schema.json`
- `tests/test-integrity-check.test.ts`

## 4. Acceptance Criteria
- [ ] checkTestIntegrity(relPath, content, cfg) returns empty findings for non-test paths and detects test-focused-only (error), test-constant-tautology (error), and test-unwaived-skip (warn) with accurate file:line reporting and zero external npm dependencies.
- [ ] Comments and quoted fixture string literals (such as tests/evolve-arena.test.ts:41) do not trigger false positives; running checkTestIntegrity() across every file in SDD Forge's own tests/ directory produces zero errors.
- [ ] Inline waivers/reasons (e.g., @pytest.mark.skip(reason='...'), test.skip('... #123 ...'), or '// WAIVE: ...') suppress test-unwaived-skip warnings cleanly.
- [ ] Per-rule severity overrides (error | warn | off) and enabled: false under .sdd/config.yaml#quality_checks.test_integrity are honored by evaluateStageGate(..., 'review') and schema-validated by schemas/config.schema.json.

## 5. Verification & Test Plan
- Unit tests in tests/test-integrity-check.test.ts covering TS/JS and Python positive and negative fixtures for all 3 rules, comment/string-literal immunity, waiver/reason suppression, non-test file bypass, and per-rule severity overrides (error/warn/off).
- Self-dogfooding test scanning all existing tests/*.test.ts files in this repository to assert zero false-positive errors.
- Gatekeeper integration test verifying evaluateStageGate(project, 'review') fails on test.only or expect(true).toBe(true) in a task output_path, warns (without failing) on unwaived test.skip by default, and passes when fixed or disabled via quality_checks.test_integrity.enabled: false.
- Run bun run check:all && bun run secrets:check.

## 6. Documentation Updates
- docs/06-evaluations-and-checks.md (document Stage 5 test-integrity guard rules and quality_checks.test_integrity overrides)
