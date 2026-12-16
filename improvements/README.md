# SDD Forge — Curated Self-Improvement Specs & AI Arena Library

This directory holds **standalone, individually downloadable improvement specifications** discovered either by:

1. **Flow 1 — On-Demand Innovation Scout (`bun run evolve scout`)**: Inspects curated external sources (`sources.yaml`), user-dropped notes/links in `inbox/`, and optional live web search (`--web`), then runs a **3-Role Adversarial AI Arena** (Advocate vs. cross-vendor Skeptic + deterministic 25-point Rubric Judge) so only genuinely high-impact, non-duplicate features survive.
2. **Flow 2 — Configurable Post-Run Self-Improvement (`factory.self_improve` / `bun run evolve from-run`)**: Runs after Factory runs that hit real friction (`BLOCKED`, `STALLED`, `ENVIRONMENT_FAILURE`, or `fixCycles >= 2`), skipping healthy runs at **`$0.00`**. Separates one-off Data Product bugs from systemic Harness/Loop/Graph framework gaps, writes a spec, and can open an **isolated Draft PR** (never auto-merged to `main`).

## Directory Layout

| Folder | Purpose |
|---|---|
| [`sources.yaml`](./sources.yaml) | Curated external GitHub repos, engineering blogs, and references scanned during `evolve scout`. |
| [`inbox/`](./inbox/) | Drop X thread notes, links, or Markdown excerpts here to feed them into the next Arena run. |
| [`proposals/`](./proposals/) | **Downloadable winning specs (`IMP-XXX-<slug>.md`)** that cleared the Arena bar (`>= 19/25`, zero Skeptic veto). |
| [`adopted/`](./adopted/) | Implemented & merged specs (also prevents the Arena from re-proposing built capabilities). |
| [`rejected/`](./rejected/) | Rejected specs with rationale (prevents repeated hype proposals). |
| [`arena-runs/`](./arena-runs/) | Audit JSON logs of Advocate pitches, Skeptic critiques, and 5-axis rubric scores. |

## Quick Commands

```bash
# Flow 1: On-demand external innovation scout (curated sources + inbox/ + optional --web)
bun run evolve scout -- --driver claude-cli --skeptic-driver codex-cli
bun run evolve scout -- --web --driver claude-cli --skeptic-driver codex-cli

# Browse or inspect individual downloadable specs
bun run evolve list
bun run evolve show IMP-001

# Implement one selected spec in an isolated worktree -> tests + docs -> Draft PR (human merges)
bun run evolve apply IMP-001 -- --driver claude-cli --skeptic-driver codex-cli

# Reject a proposal with rationale (recorded in rejected/ so Arena remembers)
bun run evolve reject IMP-001 -- --reason "Already covered by existing pre-tool hook"

# Flow 2: Analyze the latest Factory run telemetry for systemic framework improvements (no internet)
bun run evolve from-run -- --driver claude-cli --skeptic-driver codex-cli
```
