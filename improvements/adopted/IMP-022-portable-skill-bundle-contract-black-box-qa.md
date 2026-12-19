---
id: IMP-022
slug: portable-skill-bundle-contract-black-box-qa
title: "Portable Skill-Bundle Contract and Self-Contained Black-Box QA Distribution"
origin: external-scout
layer: Skill Distribution
status: adopted
change_kind: add
arena_score: 20
max_score: 25
advocate_driver: codex-cli
skeptic_driver: codex-cli
created_at: "2026-12-19T10:55:26.375Z"
---

# IMP-022: Portable Skill-Bundle Contract and Self-Contained Black-Box QA Distribution

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-022` or reject with `bun run evolve reject IMP-022 -- --reason "..."`.

## 1. Problem & Evidence
IMP-021 delivered a repository-agnostic QA engine, but not a portable distribution: copying skills/core/sdd-qa alone leaves users without its CLI and implementation. The skill invokes SDD Forge-local `bun run qa` commands, while its only shipped file is SKILL.md. This proposal does not recreate the adopted QA capability; it adds the missing framework-level packaging and conformance contract that makes such capabilities genuinely transferable.

**Evidence:**
Read-only audit commands and observed outputs: `sed -n '1,240p' .claude/worker.md` returned `No such file or directory`; `find .. -path '*/.claude/worker.md' -print` found only three Data Product fixture copies, so none was substituted. `find skills/core/sdd-qa -maxdepth 3 -type f -print` returned only `skills/core/sdd-qa/SKILL.md`. `rg -n 'bun run qa' skills/core/sdd-qa/SKILL.md` found Forge-local commands at lines 30, 32, and 41. `wc -l skills/core/sdd-qa/SKILL.md src/black-box-qa.ts src/qa-findings.ts scripts/mcp/qa-findings-mcp.ts` reported 55, 1492, 483, and 253 lines. `rg -n '^import ' src/black-box-qa.ts src/qa-findings.ts scripts/mcp/qa-findings-mcp.ts` showed the engine importing Forge modules and the MCP entrypoint importing `../../src/qa-findings.ts`, proving a copied skill cannot execute independently. Inspection of `src/loader.ts` and `src/adapters/runtimes.ts` confirmed companion files are already recursively collected and emitted, so no new compiler discovery mechanism is required. `evals/run-evals.ts` currently discovers only core and pack skills, allowing `skills/standalone/` to remain an explicit distribution surface. No tests were executed because they create temporary files and this audit was required to perform no writes.

**Sources / References:**
- https://github.com/anthropics/skills
- https://agentskills.io
- https://github.com/mattpocock/skills

## 2. Adversarial AI Arena Scorecard (**20 / 25 — PASSED**)
- **Advocate (codex-cli) vs. Skeptic (codex-cli)**
- **Skeptic Critique:** This is the narrowest defensible response to the verified packaging gap. `find skills/core/sdd-qa -maxdepth 3 -type f -print` returned only `SKILL.md`; `rg -n 'bun run qa'` found Forge-local commands at lines 30, 32, and 41; and the import audit confirmed the executable implementation cannot accompany a copied skill today. Unlike the competing redesign, this preserves adopted IMP-021 entrypoints and safety logic, introduces no external dependency, and uses a reproducible Bun bundle plus hash check rather than maintaining parallel implementations. Two issues must be resolved in the spec: the advertised reusable “bundle contract” is currently mostly a QA-specific build script, and a compiled `sdd-qa` skill must not link to `skills/standalone/...` unless that target is emitted—`loadProject()` currently loads only the configured core root and enabled packs. Keep the core skill's existing integrated commands self-contained, or mechanically emit a valid companion pointer. Require the build check to reject absolute source paths, source-map leakage, external imports, and stale artifacts. No tests were run because the audit was explicitly read-only and existing QA tests create temporary files.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 5/5 | 3/5 | **3.8/5** |
| Novelty vs. Codebase | 4/5 | 3/5 | **3.4/5** |
| Simplicity / Zero-Dep Fit | 4/5 | 3/5 | **3.4/5** |
| Alignment with 7 Pillars | 5/5 | 5/5 | **5/5** |
| Evidence Strength | 5/5 | 4/5 | **4.4/5** |
| **Total** | | | **20/25** |

## 3. Architecture & Design
Keep IMP-021's engine and `sdd-qa` integration stable. Add `skills/standalone/black-box-qa/` as the canonical copyable distribution, named without SDD coupling. It contains a compact SKILL.md, co-located adaptation README, target template, surface-specific progressive-disclosure references, and generated self-contained Bun entrypoints. Preserve a single source of truth by using Bun's built-in bundler to produce the portable QA and read-only MCP scripts from existing TypeScript sources; a `--check` mode rebuilds into a temporary directory and compares hashes, failing on stale generated artifacts or external imports. Extract the QA CLI argument handling into a reusable internal module so both `src/cli.ts` and the standalone entrypoint expose identical behavior. Keep `skills/core/sdd-qa` as a backward-compatible SDD integration skill that links to the portable bundle instead of renaming an adopted core skill. Users without Bun follow the surface-specific native-tool playbooks; no package installation is implied. Do not modify loader/compiler discovery because existing companion-file support is sufficient and standalone bundles should not be auto-compiled into every project.

### Target Files & Seams
- `skills/standalone/black-box-qa/SKILL.md`
- `skills/standalone/black-box-qa/README.md`
- `skills/standalone/black-box-qa/templates/qa-target.yaml`
- `skills/standalone/black-box-qa/references/ui.md`
- `skills/standalone/black-box-qa/references/api.md`
- `skills/standalone/black-box-qa/references/data.md`
- `skills/standalone/black-box-qa/references/bug-report.md`
- `skills/standalone/black-box-qa/scripts/qa.js`
- `skills/standalone/black-box-qa/scripts/qa-findings-mcp.js`
- `skills/core/sdd-qa/SKILL.md`
- `src/qa-cli.ts`
- `src/cli.ts`
- `scripts/mcp/qa-findings-mcp.ts`
- `scripts/build-standalone-qa.ts`
- `scripts/validate-sdd.mjs`
- `tests/standalone-skill-bundle.test.ts`
- `tests/black-box-qa.test.ts`
- `docs/guides/black-box-qa.md`

## 4. Acceptance Criteria
- [ ] Copying only `skills/standalone/black-box-qa/` into an isolated directory containing no `.sdd`, `package.json`, `src`, or SDD Forge files permits QA detection and bounded execution with Bun.
- [ ] The copied MCP entrypoint completes JSON-RPC initialize, tools/list, and a sanitized read-only findings query without importing anything outside the copied bundle.
- [ ] A mechanical build check proves generated scripts match their TypeScript sources byte-for-byte and contain no external npm imports or bundle-root escape imports.
- [ ] Existing `bun run qa detect`, `qa run`, and `qa mcp` behavior remains compatible, including IMP-021 safety walls and report schemas.
- [ ] The standalone SKILL.md loads only references matching detected UI, API, or Data surfaces; adaptation and installation guidance is co-located in README.md.
- [ ] The existing `sdd-qa` core skill remains available as the backward-compatible SDD integration surface.
- [ ] Framework core retains zero external npm dependencies.

## 5. Verification & Test Plan
- Copy the standalone directory to a fresh temporary directory and assert no path references SDD Forge or escapes the bundle root.
- Run the copied `scripts/qa.js detect` against a non-SDD fixture and execute bounded loopback HTTP plus SQLite checks.
- Start the copied findings MCP script, exercise initialize, tools/list, and each read-only tool, and verify redaction and absence of command execution.
- Run the standalone build script in `--check` mode and deliberately alter a generated artifact to prove drift is rejected.
- Run existing black-box QA tests to demonstrate CLI, SSRF, SQL, DSN, repro, redaction, and report behavior remains unchanged.
- Compile a normal SDD fixture and verify `sdd-qa` plus its companion resources still emit correctly for supported runtimes.

## 6. Documentation Updates
- Add the standalone bundle's README with copy, Bun, no-Bun, adaptation, and upgrade instructions.
- Update `docs/guides/black-box-qa.md` to distinguish SDD-integrated execution from the portable distribution.
- Document that generated portable scripts are release artifacts governed by the hash-based build check.
