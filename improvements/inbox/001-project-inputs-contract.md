# Investigation Brief — Expanding SDD Forge `inputs/` Contract (Requirements, Live Tables, Reference Repos, Hygiene & Additional High-Impact Ideas)

## Context
SDD Forge recently introduced declarative `bun run onboard` (`src/onboard.ts`, `templates/onboard.yaml`) and moved human-owned requirements & manifests into a visible `inputs/` directory (`data-products/examples/retail-sales-starter/inputs/`), auto-injected alongside `.sdd/tickets/*.md` in `src/factory/orchestrator.ts` and `src/skill-scout.ts`.

## Proposed Next Increment to Evaluate in the Arena
Evaluate each of the following 3 proposed ideas — AND propose up to 2 additional high-impact, genuinely beneficial ideas (or scope trims/merges) related to project `inputs/` & Discovery grounding:

1. **Formalized `inputs/` Directory Contract & Pointer-First Manifest:**
   - Standardize `inputs/{onboard.yaml, requirements*.md, docs/, schemas/, samples/, evals/, sources.yaml}` with a compact auto-generated/read-only pointer manifest so agents in Discovery, Requirements, Spec, Planning, and Skill Scout know every available human input without blindly dumping megabytes into prompt context.
2. **Declarative Live Sources & Reference Repos (`inputs/sources.yaml` / `sources:` in `onboard.yaml`):**
   - Allow users to declare **read-only live table/warehouse pointers** (`engine`, `location`, `connection_env` — env var name only, `expect_pii`) and **read-only reference repositories** (`path` or pinned git `ref`, `role: legacy-migration | upstream-contract | style-reference`, narrow `include:` globs).
   - Auto-wire read-only tool bindings into `.sdd/tools.yaml` and inject pointers into Stage 0 (`/sdd-scan`) and Factory discovery so specs match live table schemas and legacy migration logic instead of guessing.
3. **Mechanical `inputs/` Hygiene Gatekeeper:**
   - Zero-dependency check scanning `inputs/` for hardcoded secrets, raw PII patterns in `inputs/samples/` (emails/phones/SSNs), raw credentials inside `inputs/sources.yaml` (must use `*_env` references, never inline DSNs/passwords), and oversized binary/data files (e.g. >1MB CSV/Parquet) before commit or Discovery.
4. **Open Exploration (Advocate to pitch 1–2 additional high-value ideas if truly warranted — Skeptic to veto hype/bloat):**
   - Examples worth testing against the rubric: input provenance / content-hash drift detection (invalidating Discovery/Spec when `inputs/*` changes, like `spec_slice_sha` does for `REQ-*`), schema-file ingestion (`.sql` DDL / OpenAPI / dbt `schema.yml` -> auto-seeded discovery entities), or golden eval fixtures (`inputs/evals/`) for AI Data Products.

## Evaluation Goals
- Challenge overlap with existing SDD Forge features (`src/onboard.ts`, `src/secret-scanner.ts`, `src/context-graph.ts`, `src/factory/orchestrator.ts`, `src/typed-validator.ts`, `.sdd/tools.yaml`).
- Identify what should be **built as-is**, what should be **trimmed/merged** to stay zero-dependency & simple, and what should be **vetoed as bloat**.
