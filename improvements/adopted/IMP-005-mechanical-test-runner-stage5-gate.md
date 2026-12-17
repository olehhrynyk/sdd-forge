---
id: IMP-005
slug: mechanical-test-runner-stage5-gate
title: "Mechanical .sdd/tools.yaml test_runner Pre-Review Gate in Factory Loop"
origin: external-scout
layer: Loop
status: adopted
arena_score: 23
max_score: 25
advocate_driver: antigravity-cli
skeptic_driver: codex-cli
created_at: "2026-12-17T15:46:21.892Z"
---

# IMP-005: Mechanical .sdd/tools.yaml test_runner Pre-Review Gate in Factory Loop

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-005` or reject with `bun run evolve reject IMP-005 -- --reason "..."`.

## 1. Problem & Evidence
Both onboardProject() (src/onboard.ts:607-637) and scaffoldDataProduct() (src/loader.ts:519-536) scaffold .sdd/tools.yaml with capabilities.test_runner (kind: 'cli', command: 'bun test', stages: ['implementation', 'validation', 'runtime_verify'], required: true), three of four Domain Packs declare required_capabilities: ['test_runner', ...], and src/typed-validator.ts:344 validates .sdd/tools.yaml against schemas/tools.schema.json. Yet across all of src/, only src/compiler.ts:136 reads .sdd/tools.yaml (solely for kind: 'mcp' entries). Neither src/factory/orchestrator.ts nor src/gatekeeper.ts ever executes capabilities.test_runner. As a result, after parallel RUN_WAVE_TASKS worktrees merge (src/factory/orchestrator.ts:1743), evaluateStageGate(..., 'code') verifies only fs.existsSync() on declared output_paths (src/gatekeeper.ts:223-233), RUN_TWO_AXIS_REVIEW dispatches reviewer_standards and reviewer_spec in accessMode: 'readonly' (src/factory/orchestrator.ts:2163,2180), and RUN_FIX_CYCLE trusts implementer res.ok without verifying the merged test suite passes—wasting two Stage 5 LLM review calls on broken merges/fixes or letting regressions leak into Stage 6.

**Evidence:**
Verified via `grep -rn 'tools\.yaml\|test_runner\|capabilities' src/factory/ src/gatekeeper.ts src/cli.ts` (zero matches in src/factory/ and src/gatekeeper.ts) and `grep -rn 'tools\.yaml' src/ tests/` (only src/compiler.ts:136 reads it for MCP config). Verified schemas/context.schema.json:140-151 already supports arbitrary check keys under context.checks with {status, ran_at, failures}, and src/factory/reliability.ts:678 (buildApprovalPackage) already renders every entry in context.checks into Box 3. Directly fulfills the Quality Engineering verification gap in improvements/inbox/002-specialist-hats-and-roles.md (Direction 3) and OpenAI Codex / obra/superpowers deterministic-first verification principles.

**Sources / References:**
- improvements/inbox/002-specialist-hats-and-roles.md
- openai-codex-engineering
- obra-superpowers
- poteto-noodle

## 2. Adversarial AI Arena Scorecard (**23 / 25 — PASSED**)
- **Advocate (antigravity-cli) vs. Skeptic (codex-cli)**
- **Skeptic Critique:** The gap is concrete: `rg -n "test_runner|tools\\.yaml" src schemas skills tests` found test_runner scaffolding in src/onboard.ts and src/loader.ts, schema validation, and required declarations in three packs, but only src/compiler.ts reads the manifest and only for MCP capabilities. This is a high-value deterministic gate. The design nevertheless omits a necessary state transition: after a pre-review failure, context.stage must become validation/in_progress; otherwise planNextFactoryAction() remains in implementation and schedules RUN_TWO_AXIS_REVIEW again instead of RUN_FIX_CYCLE. Command parsing, quoted arguments, timeout termination, and ENOENT classification also require explicit cross-platform semantics; exit 127 alone is insufficient. Audit preflight `sed -n '1,240p' .claude/worker.md` returned `No such file or directory`; `rg --files -uu -g 'worker.md' -g '.claude/**' ..` found only nested Data Product contracts, of which data-products/weather/lviv-weather-forecast/.claude/worker.md was read.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 4.9/5 | 4.6/5 | **4.7/5** |
| Novelty vs. Codebase | 4.7/5 | 4.7/5 | **4.7/5** |
| Simplicity / Zero-Dep Fit | 4.8/5 | 3.5/5 | **4/5** |
| Alignment with 7 Pillars | 5/5 | 4.5/5 | **4.7/5** |
| Evidence Strength | 5/5 | 4.8/5 | **4.9/5** |
| **Total** | | | **23/25** |

## 3. Architecture & Design
Complete the already-scaffolded .sdd/tools.yaml#capabilities.test_runner contract with zero new config keys, zero schema changes, and zero new state-machine states: (1) add a tiny zero-dep helper src/tools-runner.ts (~100 LOC) exporting loadToolsManifest(rootDir) and runToolCapability(rootDir, capabilityId, { stage, timeoutMs }) that reads .sdd/tools.yaml via Bun.YAML.parse, validates kind is 'cli' or 'script' with a non-empty command and matching stage, and executes it via Bun.spawnSync with a bounded timeout (default min(workerTimeoutMs, 180_000)), returning { ran, ok, exitCode, command, durationMs, outputTail, missingBinary, skippedReason }; (2) wire a single mechanical gate at the top of RUN_TWO_AXIS_REVIEW in src/factory/orchestrator.ts (catching both post-wave merge regressions on cycle 1 and failed RUN_FIX_CYCLE edits on cycle 2+): skip cleanly when .sdd/tools.yaml lacks test_runner.command, when dryRun or !verifyDisk, or when driverId === 'mock' unless explicitly enabled via FactoryRunOptions.runTestGate === true (preserving 100% compatibility with existing mock-driver tests); (3) on exitCode === 127 / missing binary, return ENVIRONMENT_FAILURE immediately so the loop does not burn fix cycles patching code for an uninstalled test runner; (4) on non-zero test failure, persist reloaded.context.checks.test_runner = { status: 'fail', ran_at, failures: [command + exitCode + truncated outputTail] }, push a blocking axis:'standards' issue (GATE-TEST-<cycle>) without falsely constraining targetFiles to a single file so RUN_FIX_CYCLE can update both source and test files, append FAIL to timeline and .sdd/audit/, run the existing Stage 5 stall-detection check, and SHORT-CIRCUIT RUN_TWO_AXIS_REVIEW (skipping both reviewer_standards and reviewer_spec LLM calls at $0.00) so the existing state machine routes directly into RUN_FIX_CYCLE; (5) on pass, persist context.checks.test_runner = { status: 'pass', ran_at, failures: [] } (automatically surfaced in buildApprovalPackage() Box 3 via src/factory/reliability.ts:678), log PASS to timeline and .sdd/audit/, and proceed to two-axis review.

### Target Files & Seams
- `src/tools-runner.ts`
- `src/factory/types.ts`
- `src/factory/orchestrator.ts`
- `tests/factory-test-gate.test.ts`

## 4. Acceptance Criteria
- [ ] loadToolsManifest() and runToolCapability() in src/tools-runner.ts parse .sdd/tools.yaml and execute capabilities.test_runner with bounded timeout and zero external npm dependencies.
- [ ] When .sdd/tools.yaml is absent, lacks capabilities.test_runner.command, or driver is 'mock' without runTestGate: true, RUN_TWO_AXIS_REVIEW skips cleanly with zero behavioral change to existing tests.
- [ ] When test_runner exits non-zero (non-127), RUN_TWO_AXIS_REVIEW records context.checks.test_runner.status = 'fail', logs a blocking GATE-TEST-<cycle> issue with command/exit-code/output tail, skips both LLM reviewer dispatches ($0.00 LLM cost), and routes into RUN_FIX_CYCLE with existing max_fix_cycles and stall detection enforced.
- [ ] When test_runner fails with missing binary (exit 127 / ENOENT), the orchestrator returns ENVIRONMENT_FAILURE rather than entering a futile LLM fix cycle.
- [ ] When test_runner exits 0, context.checks.test_runner.status = 'pass' is persisted (automatically rendered by buildApprovalPackage() Box 3), logged to timeline and .sdd/audit/, and two-axis LLM review proceeds normally.

## 5. Verification & Test Plan
- Unit tests in tests/factory-test-gate.test.ts covering runToolCapability() for passing command, failing command with bounded stdout/stderr tail, stage filtering, missing .sdd/tools.yaml, missing binary (exit 127), and timeout enforcement.
- Mock-driver orchestrator integration tests (runTestGate: true) verifying: (a) failing test_runner short-circuits RUN_TWO_AXIS_REVIEW with zero reviewer_standards/reviewer_spec calls and routes to RUN_FIX_CYCLE; (b) after fix makes test_runner pass, context.checks.test_runner is 'pass' and reviewers execute; (c) repeated identical test failures with zero diff trigger STALLED; (d) missing binary returns ENVIRONMENT_FAILURE.
- Run bun run check:all && bun run secrets:check to verify zero regressions across all existing tests.

## 6. Documentation Updates
- docs/02-architecture.md (document mechanical .sdd/tools.yaml test_runner pre-review gate in Stage 5 loop)
- docs/05-production-factory-deployment.md (document customizing capabilities.test_runner for pytest/bun/go test and ENVIRONMENT_FAILURE behavior)
