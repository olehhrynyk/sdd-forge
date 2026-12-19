---
id: IMP-023
slug: semantic-contract-qa-surface
title: "Semantic Contract QA Surface with KPI Namespace Hygiene and Metric Reconciliation"
origin: external-scout
layer: Harness
status: adopted
change_kind: add
arena_score: 21
max_score: 25
advocate_driver: codex-cli
skeptic_driver: codex-cli
created_at: "2026-12-19T11:16:59.014Z"
---

# IMP-023: Semantic Contract QA Surface with KPI Namespace Hygiene and Metric Reconciliation

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-023` or reject with `bun run evolve reject IMP-023 -- --reason "..."`.

## 1. Problem & Evidence
Black-box QA cannot independently verify the semantic layer that AI BI, dashboards, and enterprise agents rely on. Duplicate metric names or synonyms, undocumented certified KPIs, exposed PII dimensions, broken physical references, and KPI drift can therefore pass UI/API/Data checks while producing confidently incorrect business answers.

**Evidence:**
The mandatory first command `sed -n '1,240p' .claude/worker.md` returned `sed: .claude/worker.md: No such file or directory`; `find .. -path '*/.claude/worker.md' -print` found worker files only under three data-product subdirectories. Code audit command `sed -n '1,220p' src/black-box-qa.ts` showed `QaTargetConfig.surfaces` contains only `ui`, `api`, and `data`. `sed -n '1,260p' schemas/qa-findings.schema.json` showed the findings schema likewise permits only `ui`, `api`, `data`, and `cross-surface`. `rg -n 'semantic_models|MetricFlow|Cortex|surfaces\.semantic|TMDL|model\.bim' src tests schemas skills` found no semantic QA implementation; only Power BI discovery text in `skill-scout` tests. The pending inbox drop explicitly documents semantic namespace, governance, physical-reference, and live-reconciliation failure modes. `find improvements/adopted improvements/proposals improvements/rejected -maxdepth 1 -type f -print | sort` confirmed adopted IMP-000 through IMP-022 and no active or rejected proposal covering this capability.

**Sources / References:**
- improvements/inbox/007-extend-black-box-qa-and-standalone-bundle-to-test-semant.md
- https://github.com/anthropics/skills

## 2. Adversarial AI Arena Scorecard (**21 / 25 — PASSED**)
- **Advocate (codex-cli) vs. Skeptic (codex-cli)**
- **Skeptic Critique:** This is novel and materially safer. `rg` found no semantic surface, while `find improvements/adopted improvements/proposals improvements/rejected -maxdepth 1 -type f -print` showed only IMP-000..022 plus empty proposal/rejected placeholders. Blocking POST, requiring explicit PII classification for blockers, and skipping raw TMDL without a structured exporter preserve the adopted read-only and anti-false-positive invariants. Before promotion, add `schemas/qa-config.schema.json` to scope because its strict surfaces object currently permits only ui/api/data; define a dedicated `src/qa-semantic.ts` instead of enlarging the already 1,492-line `black-box-qa.ts`; bound tool subprocess time/output and confine fixed argv/path resolution; and specify canonical schemas for 'generic YAML'. Do not silently retain schemaVersion 1.0.0: old strict findings schemas reject `semantic`, and the current sanitizer maps unknown surfaces to `api`; use an explicit compatible migration/version policy. Evidence proves the codebase gap and user requirement but provides no observed production failure telemetry, so impact evidence is moderate rather than 5/5. The mandatory `sed -n '1,260p' .claude/worker.md` failed with `No such file or directory`; `find .. -path '*/.claude/worker.md'` found only three Data Product copies, so none was substituted. No tests were run.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 5/5 | 4/5 | **4.4/5** |
| Novelty vs. Codebase | 5/5 | 5/5 | **5/5** |
| Simplicity / Zero-Dep Fit | 4/5 | 3/5 | **3.4/5** |
| Alignment with 7 Pillars | 5/5 | 4/5 | **4.4/5** |
| Evidence Strength | 5/5 | 3/5 | **3.8/5** |
| **Total** | | | **21/25** |

## 3. Architecture & Design
Add a modular `surfaces.semantic` adapter that normalizes structured dbt/MetricFlow YAML, Cube YAML, Snowflake Cortex YAML, generic semantic YAML, and Power BI `model.bim` JSON into a small internal metric/dimension/source model using Bun's existing YAML/JSON facilities. Do not implement a full TMDL grammar: raw `.tmdl` is evaluated only through an installed exporter such as `pbi-tools`, otherwise recorded as explicitly skipped. Deterministic static checks detect case-normalized metric collisions, ambiguous synonyms, missing descriptions/owners/grains on certified KPIs, and dimensions explicitly tagged as raw PII; name-only PII heuristics remain warnings to avoid false blocking. Reconcile physical table/column references through existing read-only database/ODCS adapters. Declarative metric cases compare a semantic scalar obtained through HTTP GET, the existing read-only MCP seam, or fixed allowlisted `mf`/`dbt`/`cubejs` subcommands against a validated read-only SQL baseline or golden value using absolute and percentage tolerances. POST semantic queries and arbitrary command strings remain blocked, preserving the mutation wall. Keep format adapters isolated so unsupported constructs produce deterministic skip evidence rather than guessed parsing.

### Target Files & Seams
- `src/black-box-qa.ts`
- `src/qa-findings.ts`
- `schemas/qa-findings.schema.json`
- `tests/black-box-qa.test.ts`
- `tests/standalone-skill-bundle.test.ts`
- `skills/standalone/black-box-qa/SKILL.md`
- `skills/standalone/black-box-qa/README.md`
- `skills/standalone/black-box-qa/templates/qa-target.yaml`
- `skills/standalone/black-box-qa/references/semantic.md`
- `skills/standalone/black-box-qa/scripts/qa.js`

## 4. Acceptance Criteria
- [ ] `qa detect` recognizes configured or discovered supported semantic files and reports installed `mf`, `dbt`, `cubejs`, and optional TMDL-export tools without installing anything.
- [ ] Supported structured formats normalize into one deterministic internal model and detect duplicate metric names, ambiguous synonyms, and missing governance fields on certified KPIs.
- [ ] Explicit PII classifications exposed as dimensions are blocking; identifier-only suspicions are non-blocking to control false positives.
- [ ] Physical table and column references are checked only through existing read-only SQL or ODCS seams, with unresolved dynamic references reported as skipped rather than fabricated failures.
- [ ] Metric reconciliation enforces validated read-only SQL and explicit tolerance boundaries across golden, HTTP GET, MCP-readonly, and fixed tool adapters.
- [ ] Raw TMDL without an installed structured exporter is explicitly skipped; core gains no external npm dependency or brittle full-language parser.
- [ ] `semantic` is represented in JSON, Markdown, sanitized ledger reads, and findings MCP responses without breaking existing version-1 ledgers.
- [ ] The regenerated standalone bundle remains self-contained and passes `bun run qa:bundle:check`.

## 5. Verification & Test Plan
- Add fixtures for dbt/MetricFlow, Cube, Cortex, generic YAML, and `model.bim`, covering valid models, normalized collisions, synonym ambiguity, missing certified-KPI metadata, and explicit PII dimensions.
- Use temporary SQLite fixtures to prove matching references pass and missing tables/columns fail through read-only queries.
- Test metric values exactly below, at, and above absolute and percentage tolerances, including zero-baseline handling.
- Assert POST endpoints, arbitrary CLI strings, shell metacharacters, and mutating SQL remain rejected.
- Assert absent optional tools and unsupported/raw TMDL produce stable `skippedSurfaces` entries.
- Run `bun test tests/black-box-qa.test.ts tests/standalone-skill-bundle.test.ts`, `bun run qa:bundle:check`, and `bun run check:all`.

## 6. Documentation Updates
- Document semantic configuration, supported formats, deliberate TMDL boundary, reconciliation tolerances, and safety constraints in `docs/guides/black-box-qa.md`.
- Add `references/semantic.md` and a minimal semantic example to the standalone template.
- Update the root and standalone READMEs to list the new surface and its zero-dependency/tool-first behavior.
