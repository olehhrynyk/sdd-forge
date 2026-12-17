---
id: IMP-001
slug: inputs-provenance-drift-detection
title: "Input Provenance & Content-Hash Drift Detection (inputs_sha)"
origin: external-scout
layer: Graph
status: adopted
arena_score: 22.4
max_score: 25
advocate_driver: antigravity-cli
skeptic_driver: codex-cli
created_at: "2026-12-17T12:35:12.954Z"
---

# IMP-001: Input Provenance & Content-Hash Drift Detection (inputs_sha)

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-001` or reject with `bun run evolve reject IMP-001 -- --reason "..."`.

## 1. Problem & Evidence
SDD Forge's recovery-as-reconciliation and `$0.00` change-detection machinery currently has a blind spot for `inputs/`: (1) `computeWorkspaceChangeFingerprint()` (`src/factory/reliability.ts:1403-1436`) hashes `.sdd/config.yaml`, `context.yaml`, `odps.yaml`, `.sdd/specs`, `contracts`, `src`, `scripts`, `tests`, and `data/`, completely omitting `inputs/`—so `bun run factory run -- --if-changed` falsely returns `NO_CHANGE` ($0.00 skip) when a human updates `inputs/requirements*.md`, `inputs/sources.yaml`, or `inputs/schemas/*`; (2) `computeStageArtifactSha()` (`src/factory/reliability.ts:183-208`) for Discovery and Requirements omits `inputs/`, so `reconcileFactoryStateOnStartup()` never detects when human inputs drift after `gate_1_discovery` / `gate_2_requirements` / `gate_3_spec` were approved; and (3) `buildApprovalPackage()` (`src/factory/reliability.ts:616-628`) does not record `inputs/` provenance hashes in Box 2.

**Evidence:**
Directly verified in `src/factory/reliability.ts`: lines 1403-1436 (`computeWorkspaceChangeFingerprint`) exclude `inputs/`; lines 183-208 (`computeStageArtifactSha`) hash only `.sdd/scan-results/` + `context.discovery` / `context.decisions`; lines 616-628 (`buildApprovalPackage` Box 2) list only `scan_results` and `decisions`. Explicitly highlighted as a high-value candidate in `improvements/inbox/001-project-inputs-contract.md` (Item 4), mirroring SDD Forge's existing `artifact_sha` and `spec_slice_sha` invalidation model.

**Sources / References:**
- improvements/inbox/001-project-inputs-contract.md
- github:poteto/noodle

## 2. Adversarial AI Arena Scorecard (**22.4 / 25 — PASSED**)
- **Advocate (antigravity-cli) vs. Skeptic (codex-cli)**
- **Skeptic Critique:** Strongest candidate, but its hashing and invalidation semantics need correction. Command `rg -n "computeStageArtifactSha|scan-results|buildApprovalPackage|computeWorkspaceChangeFingerprint|\.sdd/specs|contracts|src|scripts|tests|dataDir" src/factory/reliability.ts` confirmed Discovery hashes scan results, the workspace fingerprint hashes specs/contracts/src/scripts/tests plus data metadata, and `inputs/` is absent. However `size:mtime:head4KB` is neither deterministic content provenance nor sufficient to satisfy 'any edit': equal-size changes beyond 4 KB can be missed, and mtimes vary across clones. Stream full SHA-256 instead. Also, input drift after approved requirements/specification must stale the dependent Gate 2/3 approvals and phase reviews, not only Gate 1; completed tasks may remain intact until regenerated spec slices differ. Note that committed input changes already alter the included Git HEAD, so the `--if-changed` benefit mainly covers uncommitted input edits; approval provenance remains the larger impact.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 5/5 | 4.5/5 | **4.7/5** |
| Novelty vs. Codebase | 4.5/5 | 4/5 | **4.2/5** |
| Simplicity / Zero-Dep Fit | 5/5 | 4/5 | **4.4/5** |
| Alignment with 7 Pillars | 5/5 | 3.5/5 | **4.1/5** |
| Evidence Strength | 5/5 | 5/5 | **5/5** |
| **Total** | | | **22.4/25** |

## 3. Architecture & Design
Add a deterministic `computeInputsFingerprint(rootDir)` helper in `src/factory/reliability.ts` (using `Bun.CryptoHasher('sha256')`, hashing text files by content and oversized/binary files by `size:mtime:head4KB` to stay fast) returning `{ inputsSha: string, files: Array<{ path: string, sha256: string, bytes: number }> }`. Persist `artifacts.inputs_sha` and `artifacts.inputs_files` (optional compact map) in `.sdd/context.yaml` (`src/types.ts` + `schemas/context.schema.json`). Wire into four existing seams: (1) include `inputs:${inputsSha}` inside `computeWorkspaceChangeFingerprint()` so `--if-changed` immediately wakes up on any `inputs/` edit; (2) stamp `artifacts.inputs_sha` when Discovery completes (`src/factory/orchestrator.ts`) and verify it inside `reconcileFactoryStateOnStartup()`—when `inputs/` changed after Discovery/Requirements/Spec approval, invalidate `gate_1_discovery` and `phase_reviews.discovery` with an explicit `invalidated_reason` listing the exact modified/added/removed `inputs/` file paths (leaving unaffected downstream `done` tasks intact until spec slices actually change via existing `spec_slice_sha`); (3) include `inputs/` provenance entries (`path` + short SHA) in Box 2 of `buildApprovalPackage()` so human approvers see the exact input snapshot audited.

### Target Files & Seams
- `src/factory/reliability.ts`
- `src/factory/orchestrator.ts`
- `src/types.ts`
- `schemas/context.schema.json`

## 4. Acceptance Criteria
- [ ] Editing, adding, or deleting any file under `inputs/` changes `computeWorkspaceChangeFingerprint()`, causing `checkIfChanged()` (`--if-changed`) to report `changed: true`.
- [ ] When `artifacts.inputs_sha` was stamped and a file in `inputs/` subsequently changes, `reconcileFactoryStateOnStartup()` invalidates `gate_1_discovery` (and `phase_reviews.discovery` if passed) with `invalidated_reason` naming the exact drifted `inputs/` file(s), without wiping unrelated green tasks.
- [ ] When `inputs/` is unchanged (or absent), startup reconciliation produces zero false invalidations.
- [ ] `buildApprovalPackage()` Box 2 cites the exact `inputs/` file paths and 16-char SHA-256 digests bound to the gate.
- [ ] `validateProjectSchemas()` passes with updated `schemas/context.schema.json` and zero external npm dependencies.

## 5. Verification & Test Plan
- Unit tests in `tests/inputs-provenance.test.ts` verifying `computeInputsFingerprint()` determinism, `checkIfChanged()` wake-up on `inputs/requirements.md` edits, targeted `reconcileFactoryStateOnStartup()` invalidation with exact changed-file reporting, zero false invalidation when `inputs/` is unchanged, and Box 2 provenance output in `buildApprovalPackage()`.

## 6. Documentation Updates
- docs/06-factory-and-operations.md
- README.md
