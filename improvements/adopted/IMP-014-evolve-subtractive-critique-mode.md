---
id: IMP-014
slug: evolve-subtractive-critique-mode
title: "Evidence-Gated Subtractive Evolution and Harness-Shedding Mode"
origin: external-scout
layer: Loop
status: adopted
arena_score: 19.4
max_score: 25
advocate_driver: codex-cli
skeptic_driver: claude-cli
created_at: "2026-12-18T18:04:18.835Z"
---

# IMP-014: Evidence-Gated Subtractive Evolution and Harness-Shedding Mode

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with `bun run evolve apply IMP-014` or reject with `bun run evolve reject IMP-014 -- --reason "..."`.

## 1. Problem & Evidence
SDD Forge can discover additions and operational fixes, but cannot systematically propose or safely validate simplification, replacement, or deprecation of obsolete framework code, skills, runtime instructions, pricing tables, or adopted workarounds. Existing upstream integrity checks prove provenance, and `factory garden` audits Data Product hygiene, but neither determines whether framework scaffolding still improves current-agent outcomes. Consequently, legacy instructions can accumulate indefinitely, consume context, conflict with newer harness-native capabilities, and become patterns that future agents replicate.

**Evidence:**
Commands and observations: `nl -ba src/evolve.ts | sed -n '1,130p;340,410p;950,1175p;1490,1770p'` showed `ArenaCandidatePitch` has no change-kind or preservation fields, `buildCodebaseInventory` exposes filenames/names only, and the Advocate prompt asks generically for improvements without a subtractive audit contract. `nl -ba src/evolve.ts | sed -n '1170,1490p'` showed the apply guard mainly blocks deleted tests/evals and net line deletion in a few files; it does not establish before/after behavioral equivalence for simplification. `nl -ba src/upstream.ts | sed -n '1,360p'` and `sed -n '1,260p' skills/upstream/.upstream-lock.json` confirmed upstream syncing, commit pinning, and SHA integrity already exist, so this proposal does not duplicate them. `rg -n "garden|cleanup|entropy|slop|refactor|unused|dead code|quality grade|rationalization" src README.md docs tests skills/core` showed `factory garden` is scoped to product structural debt and hygiene, not framework usefulness or skill obsolescence. `find improvements/proposals improvements/adopted improvements/rejected -maxdepth 1 -type f -print | sort` showed no active or rejected overlapping proposal. `wc -l skills/core/*/SKILL.md skills/upstream/*/*/SKILL.md` observed 1,370 instruction lines across the sampled skills, including a 216-line upstream security skill, making evidence-based context reduction material. External evidence is aligned: OpenAI reports recurring repository garbage collection because agents replicate existing suboptimal patterns, and separately recommends behavior-based skill evals rather than subjective edits; Anthropic recommends composable progressive-disclosure skills and is moving the standard toward versioned releases; Google DeepMind reports that current documentation plus skills reduced tokens per correct answer, demonstrating that freshness and efficiency are measurable. Preflight command `sed -n '1,240p' .claude/worker.md` returned `No such file or directory`; `shasum data-products/*/*/.claude/worker.md data-products/examples/*/.claude/worker.md` showed the canonical customer-orders and retail-starter worker contracts were identical, so the latter was read as the fallback. No files were modified.

**Sources / References:**
- improvements/inbox/002-self-evolve-critique-skill-staleness-harness-shedding-mo.md
- https://openai.com/index/harness-engineering/
- https://developers.openai.com/blog/eval-skills
- https://developers.openai.com/cookbook/examples/codex/iterating-development-workflows-with-codex
- https://www.anthropic.com/research/equipping-agents-for-the-real-world-with-agent-skills
- https://www.anthropic.com/news/donating-agent-skills-to-the-agentic-ai-foundation
- https://blog.google/innovation-and-ai/technology/developers-tools/gemini-api-docsmcp-agent-skills/
- https://github.com/obra/superpowers/releases/tag/v7.0.1
- https://github.com/poteto/noodle/releases

## 2. Adversarial AI Arena Scorecard (**19.4 / 25 — PASSED**)
- **Advocate (codex-cli) vs. Skeptic (claude-cli)**
- **Skeptic Critique:** Structural evidence is solid: `ArenaCandidatePitch` (evolve.ts:20–36) has no `change_kind`, `target_paths`, `preserved_invariants`, or `verification_profile` fields; `buildCodebaseInventory` (lines 349–387) exposes filenames only with no content hashes or upstream-lock provenance; `checkAntiGuardrailWeakening` (lines 1175–1219) catches only file-level deletions and line-count regressions in four specific files — it does not establish before/after behavioral equivalence for subtractive changes; `runCodeGardenSweep` takes a `LoadedProject` root and is scoped entirely to Data Product hygiene (REQ mapping, seam tests, hygiene slop in tests/) — zero overlap with framework `skills/core`/`adapters/runtimes`/`src/` staleness. No adopted spec covers subtractive framework evolution: upstream sync covers SHA-pinned provenance; IMP-007 covers test-integrity in Stage 5; none covers framework-side deprecation or simplification. Genuinely missing seam. Zero-dep constraint is preserved; protected-path invariant map and before/after verification runner extend existing seams in `src/evolve.ts` and `src/cli.ts` only. Surface area is real but bounded.

Weaknesses worth penalising:
1. **Real impact is prospective, not acute.** The framework carries 13 adopted specs and is relatively young. No observable agent-performance degradation from accumulated scaffolding is cited — the inbox item is a user-authored request, not an external engineering signal. The 1,370 instruction-line count is noted but no line is proven to be stale or harmful today.
2. **External evidence is thin.** The cited URLs (OpenAI harness engineering, Anthropic skills blog, DeepMind docs MCP) are generic industry posts about skill management, not production-at-scale evidence for harness-shedding ROI in systems like SDD Forge. Evidence strength should be docked.
3. **Complexity is non-trivial.** New dossier builder (hashing all skills/src/runtimes), new Advocate/Skeptic contract fields, new protected-path invariant map, new before/after apply guard, new CLI flag. Each seam is well-specified but the aggregate blast radius in `src/evolve.ts` is large — a file already ~1,500+ lines.
4. **Behavioral equivalence claim is weaker than stated.** Running `bun run check:all` before and after a simplification proves tests still pass, not that observable behavior is preserved. The `preserved_invariants` field is model-authored, not mechanically enforced. This is a known gap the design acknowledges but does not close.
5. The design conflates the critique dossier (a build-time structural scan) with the Arena evidence contract (an LLM-authored pitch). The boundary between deterministic dossier and model-synthesised evidence is underspecified — a future agent could cite the dossier as evidence for an age-based claim (which the design explicitly prohibits), and there is no mechanical filter to prevent it beyond the Skeptic's prompt instructions.
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | 5/5 | 3/5 | **3.8/5** |
| Novelty vs. Codebase | 4/5 | 4/5 | **4/5** |
| Simplicity / Zero-Dep Fit | 4/5 | 3/5 | **3.4/5** |
| Alignment with 7 Pillars | 5/5 | 4/5 | **4.4/5** |
| Evidence Strength | 5/5 | 3/5 | **3.8/5** |
| **Total** | | | **19.4/25** |

## 3. Architecture & Design
Add an opt-in `evolve scout --critique` mode implemented primarily in `src/evolve.ts`. First, build a deterministic, read-only critique dossier for `skills/core`, `skills/packs`, `skills/upstream`, `src`, `adapters/runtimes`, and `src/cost-tracker.ts`, recording content hashes, sizes, upstream lock provenance, compiled consumers, and related tests/evals; never classify something as stale from age alone. Extend Arena candidates with `change_kind: simplify|replace|deprecate`, exact `target_paths`, expected net reduction, replacement or rollback path, preserved invariants, and a fixed verification profile. The Advocate must connect current-code evidence to a concrete external capability change; the Skeptic must veto age-only claims, vague cleanup, duplicated `upstream sync`/`factory garden` behavior, missing rollback, or absent invariant coverage. Serialize these fields into improvement specs. For subtractive apply, run the selected built-in verification profile on the untouched base and again after implementation, require both to pass, prohibit reductions in existing test/eval cases, and retain cross-driver review. Maintain an internal protected-path/invariant map for secret scanning, PII hygiene, scope walls, test integrity, trust/NO_UNDO controls, and verification attestations. `scout --apply` must refuse automatic implementation when a subtractive candidate touches protected paths; such candidates remain reviewable specs and require an explicit `evolve apply`. Do not accept arbitrary model-authored shell commands and add no npm dependency.

### Target Files & Seams
- `src/evolve.ts`
- `src/cli.ts`
- `tests/evolve-arena.test.ts`
- `improvements/README.md`
- `docs/06-evaluations-and-checks.md`
- `README.md`

## 4. Acceptance Criteria
- [ ] `evolve scout --critique` emits only evidence-backed `simplify`, `replace`, or `deprecate` candidates while ordinary scout behavior remains unchanged.
- [ ] The critique dossier covers framework source, core/pack/upstream skills, runtime adapters, and cost-model data with stable hashes and provenance; file age alone never creates a candidate.
- [ ] Every subtractive candidate names exact target paths, expected reduction, preserved invariants, rollback or replacement behavior, and a built-in verification profile.
- [ ] The Skeptic deterministically vetoes candidates that merely duplicate `upstream sync`, `factory garden`, or adopted capabilities.
- [ ] Subtractive apply runs the same fixed verification profile before and after the change and opens no draft PR if the baseline is unhealthy or the candidate regresses it.
- [ ] Existing test files, eval files, and eval-case counts cannot shrink during automated subtractive apply.
- [ ] `scout --apply` cannot automatically implement a proposal touching protected safety paths; explicit application and cross-driver review remain required.
- [ ] The implementation adds zero external npm dependencies and never auto-merges a subtractive change.

## 5. Verification & Test Plan
- Add fixture tests proving the critique dossier is deterministic, includes upstream lock provenance, and gracefully handles missing Git metadata.
- Use mock Advocate/Skeptic drivers to assert the critique prompt, structured change fields, veto rules, and spec serialization.
- Verify an age-only deprecation pitch and a pitch duplicating upstream synchronization are rejected.
- Apply a safe redundant-helper deletion in a temporary Git repository and assert baseline and post-change verification both run before a draft PR is recorded.
- Simulate post-change verification failure and assert no PR record is created and the caller checkout remains untouched.
- Attempt automatic subtraction from each protected invariant category and assert fail-closed refusal.
- Attempt deletion or reduction of tests and eval cases and assert the anti-weakening guard blocks it.
- Run `bun test tests/evolve-arena.test.ts`, `bun run evals`, and `bun run check:all`.

## 6. Documentation Updates
- Document when to use `evolve scout --critique` versus `factory garden` and `upstream sync`.
- Document the subtractive evidence contract, protected invariants, fixed verification profiles, and explicit-apply boundary.
- Add a concise harness-shedding example showing a skill simplification with baseline evidence, preserved evals, and rollback.
