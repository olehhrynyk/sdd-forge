---
id: IMP-006
slug: pluggable-devops-platform-domain-pack
title: "Opt-In devops-platform Domain Pack (Checklists, Infra Scan/Verify Skills & OSS Linter Discovery)"
origin: external-scout
layer: Harness
status: adopted
arena_score: 21.2
max_score: 25
advocate_driver: antigravity-cli
skeptic_driver: codex-cli
created_at: "2026-12-17T15:46:21.892Z"
---

# IMP-006: Opt-In devops-platform Domain Pack (Checklists, Infra Scan/Verify Skills & OSS Linter Discovery)

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-006` or reject with `bun run evolve reject IMP-006 -- --reason "..."`.

## 1. Problem & Evidence
SDD Forge ships Domain Packs for Data Engineering (skills/packs/data-engineering/), Open Data Products (skills/packs/open-data-product/), AI Data Products (skills/packs/ai-data-product/), and Backend APIs (skills/packs/backend-api/), and src/factory/reliability.ts already treats infra/** as NO_UNDO, yet there is no opt-in Domain Pack for DevOps / Infrastructure / CI-CD projects. Teams building containerized services, GitHub/GitLab CI pipelines, or Terraform/Kubernetes stacks cannot select a DevOps pack in bun run onboard or get structured mandatory requirements topics, specification sections, safety rules, review checklists, or OSS tool discovery (hadolint, actionlint, tflint). Crucially, avoiding fragile zero-dep regex parsers over multi-language YAML/HCL/Dockerfiles keeps the pack zero-false-positive and strictly opt-in, matching the proven lightweight blueprint of skills/packs/backend-api/.

**Evidence:**
Verified via `ls skills/packs` (only ai-data-product, backend-api, data-engineering, open-data-product) and `grep -rn 'backend-api' src/ tests/` showing src/onboard.ts:82 ALL_KNOWN_PACKS lists only those 4 packs. Direct inspection of skills/packs/backend-api/pack.yaml confirms Domain Packs plug cleanly into src/loader.ts, src/compiler.ts, src/spec-slicer.ts, src/dag-graph.ts, and src/gatekeeper.ts (mandatory_topics + required_sections + gate_escalations) without adding bespoke lexical analyzers or modifying gatekeeper/orchestrator core. Addresses improvements/inbox/002-specialist-hats-and-roles.md (Direction 2) while explicitly respecting the Skeptic's anti-complexity constraint (split checklist/tool-discovery pack first; no fragile lexical IaC parsers; strict opt-in).

**Sources / References:**
- improvements/inbox/002-specialist-hats-and-roles.md
- anthropics-skills
- vercel-agent-skills

## 2. Adversarial AI Arena Scorecard (**21.2 / 25 — PASSED**)
- **Advocate (antigravity-cli) vs. Skeptic (codex-cli)**
- **Skeptic Critique:** This is the appropriately trimmed form of the previously overbroad DevOps proposal: an opt-in pack, checklists, and tool-delegating skills without a new lexical analyzer. `sed -n '390,455p' src/types.ts` confirmed the existing DomainPackManifest supports every proposed lifecycle hook and gate escalation, while `rg -n "devops-platform|hadolint|actionlint|tflint" src schemas skills tests` found no existing pack. Tighten onboarding: checkOnboardingPrereqs() currently has no selected-pack parameter, so adding three entries there would advertise irrelevant tools for every project. Also, `rg -n "required_capabilities" src tests skills` showed declarations but no enforcement; the pack must not claim those capabilities are mechanically required. Evidence establishes absence and architectural fit, but not recurring production failures.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 4.4/5 | 3.5/5 | **3.9/5** |
| Novelty vs. Codebase | 4.8/5 | 4.4/5 | **4.6/5** |
| Simplicity / Zero-Dep Fit | 4.8/5 | 4.1/5 | **4.4/5** |
| Alignment with 7 Pillars | 4.9/5 | 4.3/5 | **4.5/5** |
| Evidence Strength | 4.6/5 | 3.2/5 | **3.8/5** |
| **Total** | | | **21.2/25** |

## 3. Architecture & Design
Add a lightweight, strictly opt-in Domain Pack under skills/packs/devops-platform/ mirroring skills/packs/backend-api/ with zero changes to src/gatekeeper.ts, src/loader.ts, src/types.ts, schemas/config.schema.json, or src/factory/orchestrator.ts: (1) skills/packs/devops-platform/pack.yaml declaring id: 'devops-platform', applies_to (project_types: ['devops-platform', 'infrastructure', 'ci-cd'], file_markers: ['Dockerfile', 'docker-compose.yml', '.github/workflows/', 'terraform/', 'k8s/']), required_capabilities: ['test_runner', 'secret_scanner'], stage_hooks (prep: sdd-infra-scan -> .sdd/scan-results/infra-surface.yaml; discovery extracts; requirements.mandatory_topics covering image_pinning_and_supply_chain, least_privilege_iam_and_secrets, deployment_rollback_and_blast_radius, ci_permissions_and_runner_isolation, observability_and_health_probes; specification.required_sections; concise implementation.safety_rules; validation.checklists -> skills/packs/devops-platform/checklists/devops-platform-gates.md; runtime_verify: sdd-deploy-verify), and gate_escalations reusing existing resolveEffectiveGates() signals (auth_boundary_changed == true -> gate_5_review security_reviewer; breaking_contract_change == true -> gate_3_spec platform_engineer); (2) skills/packs/devops-platform/checklists/devops-platform-gates.md covering pinned image digests & non-root containers, SHA-pinned CI actions & explicit least-privilege permissions, IaC plan/rollback & scoped IAM, secret hygiene, and readiness/liveness probes; (3) skills/packs/devops-platform/skills/sdd-infra-scan/SKILL.md cataloging infra/CI artifacts and probing installed optional OSS linters (hadolint, actionlint, tflint) without capturing secrets; (4) skills/packs/devops-platform/skills/sdd-deploy-verify/SKILL.md delegating Stage 6 verification to installed OSS linters and dry-run commands (hadolint, actionlint, tflint, docker compose config, terraform validate/plan, kubectl --dry-run=client) with evidence logged to .sdd/audit/; (5) register 'devops-platform' in src/onboard.ts (ALL_KNOWN_PACKS, default pack mapping for project_type === 'devops-platform', activeChecklists entry, and optional prereq entries in checkOnboardingPrereqs() for hadolint, actionlint, tflint).

### Target Files & Seams
- `skills/packs/devops-platform/pack.yaml`
- `skills/packs/devops-platform/checklists/devops-platform-gates.md`
- `skills/packs/devops-platform/skills/sdd-infra-scan/SKILL.md`
- `skills/packs/devops-platform/skills/sdd-deploy-verify/SKILL.md`
- `src/onboard.ts`
- `tests/devops-pack.test.ts`

## 4. Acceptance Criteria
- [ ] skills/packs/devops-platform/pack.yaml loads cleanly via loadProject(), compiles sdd-infra-scan and sdd-deploy-verify across all configured runtimes via compileProject(), and passes bun run check / bun run compile:check.
- [ ] Enabling devops-platform enforces its mandatory_topics in evaluateStageGate(..., 'interviewer'), required_sections in evaluateStageGate(..., 'spec'), safety_rules in sliceSpecForTask(), and gate_escalations via existing resolveEffectiveGates() signals with zero changes to src/loader.ts or src/gatekeeper.ts.
- [ ] Projects that do NOT opt into devops-platform experience zero behavioral change (no auto-activation or unrequested blocking on unrelated repos).
- [ ] bun run onboard supports --packs devops-platform and checkOnboardingPrereqs() reports optional hadolint/actionlint/tflint availability without failing when absent.

## 5. Verification & Test Plan
- Unit & integration tests in tests/devops-pack.test.ts verifying: pack manifest loading, multi-runtime skill compilation when toggled on/off, interviewer/spec gatekeeper enforcement of devops-platform mandatory_topics and required_sections, gate_escalations activation on auth_boundary_changed / breaking_contract_change, and onboardProject({ packs: ['devops-platform'] }) end-to-end scaffolding + schema validation.
- Run bun run check:all && bun run secrets:check.

## 6. Documentation Updates
- docs/03-pluggability-and-adapters.md (add devops-platform to built-in Domain Packs table)
- docs/07-developer-customization-guide.md (note onboarding with --packs devops-platform and optional hadolint/actionlint/tflint OSS linters)
