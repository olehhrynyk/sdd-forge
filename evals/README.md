# SDD Framework Eval Suite

Inspired by `addyosmani/agent-skills/evals/` and `michael-denyer/pstack-claude/tests/`, this suite verifies that the framework's skills, governance rules, and multi-runtime adapters actually route and behave as specified—not just parse as valid files.

## Three Evaluation Tiers

| Tier | What It Tests | Execution Mode |
|---|---|---|
| **Tier 1: Trigger, Routing & Pack Detection** | Given realistic engineering prompts, does the skill catalog's metadata (`name`, `description`, `When to Use`, `applies_to`) route to the right `/sdd-*` stage, change tier, and Domain Pack? | Deterministic (`bun run evals`) |
| **Tier 2: Anti-Rationalization & Governance Guardrails** | Do all stage/pack skills include explicit anti-rationalization guards and exit criteria? Do governance profiles + dynamic Domain Pack escalations fire accurately (e.g., PII → Gate 2 Data Steward; Auth boundary → Gate 5 Security Reviewer)? | Deterministic (`bun run evals`) |
| **Tier 3: Cross-Runtime Behavioral Parity** | Do Claude Code (`CLAUDE.md`, `.claude/`) and Codex (`AGENTS.md`, `.agents/`) receive identical skill catalogs, active domain packs, and complete role-model policies with zero dropped roles? | Deterministic (`bun run evals`) |

## Running Evals

```bash
bun run evals
```

All three tiers run offline in under a second and exit non-zero on any regression, making them CI-ready via `bun run check:all`.
