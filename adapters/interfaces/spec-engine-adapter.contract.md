# Spec Engine Adapter Contract

A **Spec Engine Adapter** maps the canonical SDD Intermediate Representation (`.sdd/constitution.md`, `.sdd/context.yaml`, `.sdd/specs/<module>/*`) to and from an external spec-driven methodology or tool (**OpenSpec**, **GitHub Spec Kit**, **Kiro**, or **Native `.sdd/`**).

## Required Adapter Properties

Every spec engine adapter under `adapters/spec-engines/<engine>.yaml` MUST declare:

1. **Identity & Workspace Layout (`layout`)**
   - Root directory and exact file paths for:
     - `constitution`: Global rules/steering target.
     - `capability_map`: Multi-module index (if applicable).
     - `requirements_or_spec`: Behavioral requirements artifact.
     - `design_or_plan`: Technical design, seams, data contracts, architecture.
     - `tasks`: Dependency-ordered executable task breakdown.
     - `archive_or_baseline`: Where merged/shipped specs live after Stage 6 promotion.
2. **Syntax & Formatting Rules (`format_rules`)**
   - Enforces engine-specific conventions during emission:
     - **OpenSpec**: Delta spec headers (`ADDED`, `MODIFIED`, `REMOVED`) inside `openspec/changes/<id>/specs/`.
     - **GitHub Spec Kit**: Strict separation of *what/why* (`spec.md`, tech-agnostic) from *how* (`plan.md`), plus `.specify/constitution.md`.
     - **Kiro**: **EARS** notation (`WHEN <trigger> THE SYSTEM SHALL <response>`) in `requirements.md`, frontmatter `inclusion:` modes in `.kiro/steering/`.
3. **Command Equivalence (`command_map`)**
   - Maps `/sdd-*` lifecycle stages to the engine's native slash commands (so teams familiar with `/opsx:*` or `/speckit-*` know exact equivalents).
4. **Bidirectional Sync Rules (`sync`)**
   - `canonical-primary`: `.sdd/` → target engine files (`emit`).
   - `engine-primary`: target engine files → `.sdd/context.yaml` & `.sdd/specs/` (`ingest`), extracting requirement IDs, task completion checkboxes, and diff hashes for `/sdd-check` and `/sdd-review`.
5. **Change-Tier Projection (`change_tiers`)**
   - How Tier 1 (Amendment), Tier 2 (Partial Re-run), and Tier 3 (Full Re-run) map onto the engine's change/archive lifecycle.
