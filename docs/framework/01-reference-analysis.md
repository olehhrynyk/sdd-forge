# Reference Repository Analysis & Synthesis

This document analyzes the three target repositories alongside the baseline workflow in `sdd-flow-diagram.md`, extracting concrete architectural primitives for the pluggable **SDD Framework**.

| Repository | Primary Philosophy | Core Unit of Reuse | Multi-Runtime Strategy | Governance & Quality Mechanism |
|---|---|---|---|---|
| **[mattpocock/skills](https://github.com/mattpocock/skills)** | Anti-bloat, composable primitives; engineer keeps control | Small `SKILL.md` primitives split by user- vs model-invoked | Portable `SKILL.md` distributed via plugins (`claude`, `codex`, `copilot`) or `npx skills` | Design-tree `grilling`, seam-based TDD, parallel two-axis `code-review` (Standards vs Spec), `GLOSSARY.md` + ADRs |
| **[michael-denyer/pstack-claude](https://github.com/michael-denyer/pstack-claude)** | Build-time compiled multi-harness stack with strict invariants | Shared `skills/` + playbooks + role-based model/effort policy | **Build-time compiler** (`tools/generate.mjs`) + per-harness adapter modules + tool-mapping sheets | CI `--check` drift detection, obligation tests, adversarial `interrogate`, `show-me-your-work` trail, formal verification (TLA+/Lean) |
| **[addyosmani/agent-skills](https://github.com/addyosmani/agent-skills)** | Full-lifecycle production SDLC with deterministic guardrails | 26 lifecycle `SKILL.md` + 5 specialist `agents/` + 7 `references/` checklists | Shared `skills/` core + native host adapters (`.claude/commands/`, `.gemini/commands/`, `.codex-plugin/`, `hooks/`) | Anti-rationalization tables, Phase 0 Capability Map, `doubt-driven-development`, lifecycle hooks (ETag cache), 3-tier CI evals |
| **Baseline (`sdd-flow-diagram.md`)** | State-driven, gate-enforced SDD pipeline (currently Data Products) | Stage slash commands (`/sdd-*`) backed by `.sdd/context.yaml` | Conceptual `.sdd/skills.yaml` + `.sdd/tools.yaml` (not yet runtime-adapted) | Mandatory `/sdd-check` loops + Human Gates 2–6 + 3-tier change propagation (Amendment / Partial / Full) |

---

## 1. Deep Dive: `mattpocock/skills`

### What Works Exceptionally Well
1. **Explicit critique of monolithic SDD frameworks**: The README warns that heavy frameworks (*"GSD, BMAD, Spec-Kit"*) often *own* the process so rigidly that debugging process bugs becomes harder than debugging code. **Takeaway**: Every stage in our SDD framework must remain inspectable, editable, and independently invocable via plain files.
2. **Design-Tree Frontier Grilling (`skills/productivity/grilling/SKILL.md`)**: Instead of asking vague open-ended questions or guessing answers, the interviewer maps requirements as a *design tree* and resolves the current **frontier** (decisions whose prerequisites are already settled) before descending into dependent branches.
3. **Seam-Based Spec & TDD (`to-spec`, `to-tickets`, `tdd`, `codebase-design`)**:
   - Specs explicitly avoid brittle file paths/code snippets (except decision-dense snippets from prototypes) and instead agree on **public seams** up front.
   - Planning decomposes specs into **vertical tracer-bullet slices** with explicit blocking edges (`Blocked by`), never horizontal layer-by-layer tasks.
   - TDD enforces vertical red → green cycles at pre-agreed seams and warns against implementation-coupled and tautological tests.
4. **Two-Axis Parallel Code Review (`skills/engineering/code-review/SKILL.md`)**:
   - Spawns **two independent subagents in parallel** so neither axis contaminates the other:
     - **Standards axis**: Repo coding standards + Fowler code-smell baseline (distinguishing hard violations from judgment calls).
     - **Spec axis**: Missing requirements, scope creep (unrequested behavior), and misimplemented requirements—quoting spec lines verbatim.
   - Deliberately refuses to merge or rerank findings across axes.
5. **Task-Graph Frontier Execution & Sparse Context Pointers (`implement-spec`)**:
   - Treats tickets as a DAG and fans out fresh-context subagents across the ready frontier.
   - Communicates via **sparse context pointers** (spec path, ticket ID, research notes, commit SHAs) instead of copy-pasting prose into prompts.
6. **Domain Ubiquity (`domain-modeling`, `GLOSSARY.md`, `.agents/adr/`)**:
   - Maintains a project `GLOSSARY.md` and ADRs so specs, tickets, tests, and code share exact domain vocabulary.
7. **Invocation Hygiene (`disable-model-invocation: true`)**:
   - Separates **user-invoked** orchestration commands (`/to-spec`, `/to-tickets`, `/implement-spec`) from **model-invoked** discipline skills (`grilling`, `tdd`, `codebase-design`, `writing-for-agents`).

### Gaps for Our SDD Framework
- No structured machine-readable state store (relies on issue tracker comments or conversation history).
- No configurable governance/approval gates or compliance audit trail.
- No in-repo eval suite or multi-spec-engine compilation layer.

---

## 2. Deep Dive: `michael-denyer/pstack-claude`

### What Works Exceptionally Well
1. **Build-Time Compilation Over Runtime Translation (`tools/generate.mjs`, `tools/runtimes.mjs`)**:
   - Rather than forcing LLMs to translate foreign tool names or policies on the fly (wasting tokens and causing drift), `pstack-claude` maintains a **single canonical source** (`plugins/pstack/`, `models.json`, `VERSION`) and compiles/stamps target artifacts for 10+ harnesses (`tools/harnesses/<id>.mjs`).
   - CI enforces `generate --check`: hand-editing generated copies fails the build.
2. **Per-Harness Obligation Contracts & Runtime Schemas (`tools/harnesses/obligations.mjs`, `tests/runtime-obligations.test.mjs`)**:
   - Every runtime adapter explicitly declares its capabilities: discovery path, hook mechanism, subagent dispatch schema, task-tracking tool, and fallback when a feature is absent (e.g., `todo.md` fallback when native task tools are unavailable).
   - Runtime tool differences are isolated in explicit per-runtime reference sheets (`codex-tools.md`, `copilot-tools.md`, `agy-tools.md`, etc.) instead of forking every skill.
3. **Role-Based Model & Reasoning-Effort Policy (`models.json`, `lib/model-sheet.mjs`)**:
   - Decouples **workflow roles** (e.g., `architect`, `interrogate reviewers`, `implementer`) from hardcoded model slugs, allowing teams/users to override model + reasoning effort (`@high`, `@xhigh`, `@max`) per runtime via an override sheet.
4. **Adversarial Verification & Decision Trails (`interrogate`, `show-me-your-work`, `create-formal-verification-skill`)**:
   - `interrogate` challenges contested designs/claims with adversarial reviewers that must back every surviving finding with a command + observed output; unverified claims are dropped.
   - `show-me-your-work` produces a deterministic, auditable decision trail (`.audit/<slug>.tsv`).
   - `create-formal-verification-skill` escalates high-risk invariants (concurrency, idempotency, state transitions) to executable verifiers (TLA+, Lean, Kani, property tests).
5. **Glossary-Backed Architecture (`CONTEXT.md`)**:
   - Defines canonical framework terms (`Build`, `Role`, `Generator-owned copy`, `Invariants`) so every script and reviewer shares one mental model.

### Gaps for Our SDD Framework
- Primarily an execution/orchestration stack (`poteto-mode` playbooks) rather than an artifact-first SDD lifecycle with versioned specs and change tiers.
- No spec-engine adapters (OpenSpec / GitHub Spec Kit / Kiro) or domain-pack abstraction.

---

## 3. Deep Dive: `addyosmani/agent-skills`

### What Works Exceptionally Well
1. **End-to-End Gated SDLC + Phase 0 Scope Check (`skills/spec-driven-development/SKILL.md`)**:
   - Models the lifecycle (`DEFINE → PLAN → BUILD → VERIFY → REVIEW → SHIP`) with explicit human checkpoints.
   - **Phase 0 Scope Check** solves multi-capability sprawl: when a request bundles multiple independent capabilities, it first outputs a small, gated **Capability Map** (`spec/capability-map.md`) with stable kebab-case module IDs, acyclic dependencies, and build order—then recurses `Specify → Plan → Tasks → Implement` per module.
   - Requires agents to **surface explicit assumptions** before writing a spec.
2. **Disciplined Skill Anatomy & Anti-Rationalization Guards (`docs/skill-anatomy.md`)**:
   - Every `SKILL.md` includes:
     - Positive *and* negative triggers (`When to Use` / `When NOT to Use`).
     - Concrete, verifiable steps (never vague advice).
     - **Common Rationalizations** table (excuses LLMs invent to skip specs/tests/gates paired with factual rebuttals).
     - Explicit exit criteria + evidence checklist.
3. **Doubt-Driven Development (`skills/doubt-driven-development/SKILL.md`)**:
   - Introduces an in-flight adversarial check (`CLAIM → EXTRACT → DOUBT → RECONCILE → STOP`) that strips the author's reasoning and hands only the isolated artifact + contract to a fresh-context reviewer biased to **disprove**.
   - Explicitly guards against nested subagent recursion (`Loading Constraints`).
4. **Clean Host-Adapter Separation + Deterministic Hooks (`hooks/`, `.claude/`, `.gemini/`, `.codex-plugin/`)**:
   - Keeps `skills/`, `agents/` (specialist reviewer personas), and `references/` (checklists) completely host-agnostic, while placing thin native wrappers in host-specific discovery directories.
   - Uses deterministic shell hooks (`hooks/sdd-cache-pre.sh`, `hooks/sdd-cache-post.sh`, `hooks/session-start.sh`) for side-effects like ETag-validated doc caching and session context injection—zero LLM token overhead.
5. **Three-Tier Verification & Eval Culture (`evals/`, `scripts/validate-*.js`)**:
   - Validates artifact paths, frontmatter, reference links, command wrappers, and skill routing/behavioral evals in CI.

### Gaps for Our SDD Framework
- Specs live primarily as prose Markdown without a unified machine-readable state/governance ledger (`.sdd/context.yaml`) tracking gate sign-offs, confirmed decisions, and minimal change-reentry tiers.
- No bidirectional/pluggable compilation into external spec engines (OpenSpec, GitHub Spec Kit, Kiro).

---

## 4. Synthesis Matrix: What Our SDD Framework Adopts

| Framework Capability | Borrowed From | How It Integrates Into Our SDD Framework |
|---|---|---|
| **Canonical State & 3-Tier Change Propagation** | `sdd-flow-diagram.md` | `.sdd/context.yaml` tracks decisions, spec versions, task DAG, gate sign-offs, and check verdicts. Changes re-enter at **Amendment** (Stage 4), **Partial Re-run** (Stage 2), or **Full Re-run** (Stage 0). |
| **Phase 0 Capability Map & Surface Assumptions** | `addyosmani/agent-skills` | `/sdd-start` detects multi-module initiatives and creates a gated Capability Map before diving into per-module specs; `/sdd-spec` lists explicit assumptions up front. |
| **Design-Tree Frontier Grilling** | `mattpocock/skills` | `/sdd-interviewer` reads confirmed decisions from `.sdd/context.yaml` (skipping answered nodes) and grills only unresolved frontier branches. |
| **Seam-Based Vertical Slicing & TDD** | `mattpocock/skills` | `/sdd-spec` locks public seams; `/sdd-planner` builds a tracer-bullet DAG (never horizontal layers); `/sdd-code` executes vertical red→green slices via sparse context pointers. |
| **Two-Axis Review + Doubt-Driven Verification** | `mattpocock/skills` + `addyosmani/agent-skills` + `pstack-claude` | `/sdd-review` runs parallel **Standards** vs **Spec** reviewers (no cross-axis reranking) plus fresh-context **Doubt** / evidence-backed adversarial checks on high-risk decisions. |
| **Skill Anatomy & Anti-Rationalization** | `addyosmani/agent-skills` + `mattpocock/skills` | Every canonical `SKILL.md` declares invocation mode (`user` vs `model`), triggers/exclusions, anti-rationalization table, and deterministic exit checklist. |
| **Build-Time Adapter Compilation & Drift Checks** | `pstack-claude` + `addyosmani/agent-skills` | One canonical `.sdd/` + `skills/` source compiles into native Agent Runtime configs (Claude Code, Codex, etc.) and Spec Engine layouts (OpenSpec, GitHub Spec Kit, Kiro) with `--check` validation. |
| **Configurable Governance Profiles & Domain Packs** | User requirements + `sdd-flow-diagram.md` | `strict` / `balanced` / `fast` profiles toggle human gates (Gates 2–6) without rewriting workflows; Domain Packs inject stage hooks, compliance skills, and runtime verifiers (Data Engineering is Reference Pack #1). |
