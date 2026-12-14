# Domain & Framework Glossary

> Canonical vocabulary enforced across `/sdd-explainer`, `/sdd-interviewer`, `/sdd-spec`, `/sdd-planner`, `/sdd-code`, and `/sdd-review` (inspired by `mattpocock/skills` domain-modeling & `pstack-claude` `CONTEXT.md`).

- **Capability Map**: A compact module table + acyclic build order created in Phase 0 (`/sdd-start`) whenever a request bundles multiple independently testable capabilities.
- **Change Tier**: The entry point for ongoing changes—**Amendment** (`PATCH`, re-enter Stage 4), **Partial Re-run** (`MINOR`, re-enter Stage 2), or **Full Re-run** (`MAJOR`, re-enter Stage 0).
- **Completeness Check (`/sdd-check`)**: A deterministic, automated gate verifying schema compliance, resolved open questions, valid DAG edges, or test results before a human gate is triggered.
- **Design Tree / Frontier**: The dependency graph of unresolved design decisions walked by `/sdd-interviewer`. The *frontier* contains all questions whose prerequisites are already confirmed in `.sdd/context.yaml`.
- **Domain Pack**: A pluggable bundle (`skills/packs/<domain>/`) adding domain-specific prep scanners, interview topics, compliance escalations, code safety rules, review checklists, and runtime verifiers.
- **Doubt Cycle**: A fresh-context adversarial verification loop (`CLAIM → EXTRACT → DOUBT → RECONCILE → STOP`) where an isolated critic tries to disprove a non-trivial claim with executable evidence.
- **Generator-Owned Copy**: A native runtime or spec-engine file emitted by `sdd compile` (e.g., `.claude/commands/*`, `AGENTS.md`, `.specify/*`, `.kiro/*`) whose freshness is enforced by `--check`.
- **Governance Profile**: A policy preset (`strict`, `balanced`, `fast`) in `.sdd/config.yaml` controlling which Gates (0, 2–6) require human sign-off vs automatic progression.
- **Seam**: The narrow public boundary where behavior is specified and tested without coupling to internal implementation structure.
- **Spec IR**: The canonical intermediate representation of requirements, technical decisions, seams, and task DAGs stored under `.sdd/` and projected to/from external spec engines (OpenSpec, GitHub Spec Kit, Kiro).
- **Vertical Slice (Tracer Bullet)**: A minimal task cutting end-to-end across all necessary layers so it can be independently verified against acceptance criteria.
