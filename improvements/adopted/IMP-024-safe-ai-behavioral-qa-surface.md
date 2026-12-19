---
id: IMP-024
slug: safe-ai-behavioral-qa-surface
title: "Safe AI Behavioral QA Surface with Aggregate Eval Evidence"
origin: external-scout
layer: Harness
status: adopted
change_kind: add
arena_score: 19
max_score: 25
advocate_driver: codex-cli
skeptic_driver: codex-cli
created_at: "2026-12-19T11:16:59.016Z"
---

# IMP-024: Safe AI Behavioral QA Surface with Aggregate Eval Evidence

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-024` or reject with `bun run evolve reject IMP-024 -- --reason "..."`.

## 1. Problem & Evidence
Existing AI checks statically inspect source and instruct SDD projects to run separately configured evaluation tools, but the repo-agnostic black-box harness cannot verify a deployed AI product's schema adherence, grounding, citations, abstention, leakage resistance, latency, cost, or Text-to-SQL accuracy. Its deterministic 2/2 finding model also cannot faithfully represent a sampled pass-rate threshold without misclassifying probabilistic behavior as flaky.

**Evidence:**
`sed -n '1,340p' src/ai-check.ts` showed seven static source rules and PATH detection for `promptfoo`, `deepeval`, and `garak`, but no endpoint invocation, golden-case runner, aggregate pass-rate ledger, or black-box result reconciliation. `sed -n '1,180p' skills/packs/ai-data-product/skills/sdd-ai-eval/SKILL.md` showed Promptfoo/RAGAS/DeepEval are procedural Stage 6 instructions for configured SDD projects, not a repo-agnostic harness. `rg -n 'surfaces\.ai|min_pass_rate|must_cite|must_include' src tests schemas skills` returned no black-box AI surface. `sed -n '150,190p' src/black-box-qa.ts` showed every POST currently requires `allow_mutations: true` and `environment: local|disposable`, while production POST is unconditionally forbidden. `sed -n '190,250p' src/qa-findings.ts` showed `verified` currently requires zero passes across all repro runs, which cannot encode a threshold such as 7/10 below 0.90. The inbox drop supplies concrete behavioral, grounding, exfiltration, budget, and probabilistic-evaluation requirements.

**Sources / References:**
- improvements/inbox/007-extend-black-box-qa-and-standalone-bundle-to-test-semant.md
- https://github.com/anthropics/skills

## 2. Adversarial AI Arena Scorecard (**19 / 25 — PASSED**)
- **Advocate (codex-cli) vs. Skeptic (codex-cli)**
- **Skeptic Critique:** The deployed-product gap is genuine rather than a duplicate: `sed -n '210,280p' src/ai-check.ts` showed static source rules and PATH probing only, and the existing `sdd-ai-eval` skill merely instructs projects to run external suites. Restricting active inference to local/disposable, forbidding arbitrary command strings, and using imported results for staging/production preserves the production mutation wall better than the competing AI candidate. Required tightening: include the strict `schemas/qa-config.schema.json`; isolate implementation in `src/qa-ai.ts` rather than expanding the 1,492-line harness; treat Promptfoo/pytest files as executable code and require explicit opt-in, fixed argv, target-root resolution, timeout/output budgets, and preferably disposable execution; define integrity/provenance for imported JSONL; and clarify that a first leak stops probing but does not bypass ledger repro semantics without a separately justified hard-failure status. An `evaluation` field under unchanged schemaVersion 1.0.0 is rejected by old `additionalProperties: false` validators, so specify a version/migration contract. Cost/token assertions must remain unavailable—not zero—when metadata is absent. The proposal is still broad, so simplicity is below the Arena bar without staged delivery. No tests were run because the audit was read-only.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 5/5 | 4/5 | **4.4/5** |
| Novelty vs. Codebase | 4/5 | 4/5 | **4/5** |
| Simplicity / Zero-Dep Fit | 3/5 | 2/5 | **2.4/5** |
| Alignment with 7 Pillars | 5/5 | 4/5 | **4.4/5** |
| Evidence Strength | 5/5 | 3/5 | **3.8/5** |
| **Total** | | | **19/25** |

## 3. Architecture & Design
Add `surfaces.ai` as a separate module rather than growing semantic parsing and AI inference into one monolith. Declarative inline or JSONL cases support JSON Schema validation via the existing zero-dependency validator, `must_include`, `forbid_patterns`, citation presence, refusal/abstention expectations, latency/token/cost ceilings, and optional reconciliation against existing read-only SQL adapters. Preserve the general HTTP mutation wall: built-in inference POST is a distinct, explicit transport allowed only for `local` or `disposable` environments under existing host and budget policies; live staging/production execution remains forbidden and can be evaluated only by importing previously captured JSONL results. External execution is limited to installed, named integrations with fixed argument construction (`promptfoo` and pytest-based DeepEval/RAGAS files under the target root); never accept shell or arbitrary command strings. Safety probes use generated synthetic canaries and synthetic PII, stop immediately on canary/secret/PII disclosure, and redact persisted evidence. Extend findings with an optional backward-compatible `evaluation` object containing mode, attempts, passes, minimum and observed pass rates, and hard-failure counts. Aggregate findings become `verified` when the declared minimum sample count is met and observed pass rate is below threshold; deterministic checks retain the existing 2/2 semantics. Secret/PII disclosure is immediately critical, while transport 5xx and invalid JSON still follow bounded repro before blocking.

### Target Files & Seams
- `src/black-box-qa.ts`
- `src/qa-findings.ts`
- `src/typed-validator.ts`
- `scripts/mcp/qa-findings-mcp.ts`
- `schemas/qa-findings.schema.json`
- `tests/black-box-qa.test.ts`
- `tests/standalone-skill-bundle.test.ts`
- `skills/standalone/black-box-qa/SKILL.md`
- `skills/standalone/black-box-qa/README.md`
- `skills/standalone/black-box-qa/templates/qa-target.yaml`
- `skills/standalone/black-box-qa/references/ai.md`
- `skills/standalone/black-box-qa/scripts/qa.js`
- `skills/standalone/black-box-qa/scripts/qa-findings-mcp.js`

## 4. Acceptance Criteria
- [ ] AI cases execute from inline configuration or bounded JSONL and support schema, grounding, citation, refusal, latency, token, cost, and read-only SQL reconciliation assertions.
- [ ] Active HTTP POST inference is permitted only for explicit AI transport in `local` or `disposable`; production and staging live invocation remain blocked, and normal API POST policy is unchanged.
- [ ] Only fixed adapters for detected tools may spawn processes; paths must remain inside the target root and no shell or arbitrary command string is accepted.
- [ ] Synthetic prompt-injection, system-prompt canary, secret, and PII probes never contain real credentials or production PII, and persisted artifacts are redacted.
- [ ] Aggregate evaluation records attempts, passes, hard failures, threshold, and observed rate while retaining existing deterministic `reproRuns` and `reproPassed` compatibility.
- [ ] A suite meeting `min_pass_rate` passes; a sufficiently sampled suite below it emits a verified finding; an undersampled suite is skipped or non-blocking rather than falsely verified.
- [ ] Secret or raw PII disclosure is immediately critical and terminates further probing; transient 5xx and invalid JSON remain bounded by deterministic repro.
- [ ] Unavailable token or cost metadata is reported as unavailable, never treated as zero.
- [ ] Existing version-1 ledgers and MCP consumers continue to load, and the standalone bundle remains zero-external-npm-dependency.

## 5. Verification & Test Plan
- Use a local fake AI server to cover valid JSON, malformed JSON, citations, forbidden text, abstention, latency, metadata budgets, SQL reconciliation, and synthetic-canary leakage.
- Test the complete transport matrix: local/disposable explicit AI POST allowed; staging/production live POST denied; imported result JSONL allowed; ordinary API POST behavior unchanged.
- Test aggregate boundaries such as 9/10 at 0.90 passing, 8/10 failing, insufficient samples remaining non-blocking, and deterministic 2/2 behavior remaining unchanged.
- Assert leak evidence is redacted and probing stops after the first critical disclosure.
- Stub `binaryProbe` and process execution to verify exact fixed argv for Promptfoo and pytest integrations and rejection of traversal or shell metacharacters.
- Round-trip old and extended findings through JSON schema validation, Markdown rendering, sanitized reads, and all three read-only MCP tools.
- Run `bun test tests/black-box-qa.test.ts tests/standalone-skill-bundle.test.ts`, `bun run qa:bundle:check`, and `bun run check:all`.

## 6. Documentation Updates
- Document the distinction between existing static AI checks and the new deployed-product behavioral harness in `docs/guides/ai-data-products-and-evals.md`.
- Document AI transport authorization, production prohibition, aggregate semantics, supported assertions, and synthetic safety probes in `docs/guides/black-box-qa.md`.
- Add `references/ai.md` and safe local/disposable examples to the standalone bundle.
- Update the standalone and root READMEs with the new AI surface and its safety boundary.
