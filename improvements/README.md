# SDD Forge — Self-Improvement Specs & Adversarial AI Arena (`bun run evolve`)

This directory is SDD Forge's **curated, individually downloadable improvement spec library** powered by [src/evolve.ts](../src/evolve.ts).

Anyone using SDD Forge can browse `proposals/` or `adopted/` and **cherry-pick/download individual specs** (`IMP-<id>-<slug>.md`) without taking everything—or run the two opt-in self-improvement pipelines below.

---

## Architecture Overview (Two Flows, One Adversarial Arena)

```mermaid
flowchart TD
    subgraph F1["Flow 1: On-Demand Innovation Scout (`bun run evolve scout`)"]
        S1["Curated Sources\n`improvements/sources.yaml`\n(poteto/noodle, Anthropic, OpenAI, etc.)"]
        S2["Manual Drops\n`improvements/inbox/`\n(X threads, links, notes)"]
        S3["Optional Live Web Search\n(`--web` via CLI driver)"]
        S1 & S2 & S3 --> G1["Gather External Evidence\n+ Live Codebase Inventory"]
    end

    subgraph F2["Flow 2: Post-Run Self-Improvement (`factory.self_improve`)"]
        R1["Factory Run Ends\n(timeline, retro, issues, rejected approaches)"]
        R1 --> G0{"$0.00 Friction Gate\nBLOCKED / STALLED / ENV_FAIL\nor fixCycles >= 2?"}
        G0 -- "No (clean run)" --> SKIP["Exit at $0.00\n(zero LLM calls)"]
        G0 -- "Yes (friction detected)" --> G2["Run-Only Telemetry\n(NO internet search)\nSystemic vs Product-Bug Filter"]
    end

    G1 & G2 --> ARENA

    subgraph ARENA["3-Role Adversarial AI Arena"]
        A1["1. Advocate (e.g. Claude)\nProposes max 5 candidates checked\nagainst codebase + adopted/rejected"]
        A2["2. Cross-Vendor Skeptic (e.g. Codex)\nChallenges hype, overlap, complexity,\nzero-dep violations; can VETO"]
        A3["3. Deterministic Rubric Judge (0-25)\n40% Advocate / 60% Skeptic\nPass: >= 19/25, Novelty >= 3, Pillars >= 3, No Veto"]
        A1 --> A2 --> A3
    end

    A3 -- "Below bar / Vetoed" --> LOG["Log kept on branch\n`sdd/evolve-run-<run id>`"]
    A3 -- "Winner (>= 19/25)" --> SPEC["Spec, log and brief on the idea's own branch\n`sdd/evolve-imp-<id>-slug`"]

    SPEC -->|"User runs `evolve apply IMP-<id>`\n(or Flow 2 `mode: draft-pr`)"| EXEC

    subgraph EXEC["Isolated Self-Edit Pipeline (Never Touches main)"]
        W1["Isolated Git Worktree\nof the same branch"]
        W2["Implementer Driver\nCode + Unit Tests + Docs\n(`SDD_SELF_IMPROVE_DEPTH=1`)"]
        W3["Verification Gate\nAnti-Guardrail-Weakening Check\n+ Cross-Vendor Review\n+ `bun run check:all && secrets:check`"]
        W4["Open Draft PR\n(local-git / GitHub / GitLab)\nHUMAN MERGES ONLY"]
        W1 --> W2 --> W3 --> W4
    end
```

---

## Directory Layout

| Path | Purpose |
|---|---|
| [`sources.yaml`](./sources.yaml) | Curated external GitHub repos, engineering blogs, and references scanned during Flow 1. |
| [`evolve.yaml`](./evolve.yaml) | Model, effort and time limit for each driver. Uses the newest Opus, Astra and Neon by default; check with `bun run evolve models`. |
| [`worker.md`](./worker.md) | Rules for every agent that evolve starts. |
| [`inbox/`](./inbox/) | Drop X thread notes, article links, or Markdown excerpts here to include them in the next `evolve scout` run. |
| `inbox/private/` | Notes about teams that use SDD Forge. Git ignores it. `evolve scout` uses only the problem in them and never quotes them; see [Privacy and Problem Summaries](../docs/guides/privacy-and-problem-summaries.md). |
| [`proposals/`](./proposals/) | **Winning specs (`IMP-<id>-<slug>.md`)** ready for review. Each is on its own branch until you merge it; `bun run evolve list` finds them all. |
| [`adopted/`](./adopted/) | Implemented & merged specs (automatically read into the Codebase Inventory so the Arena never re-proposes shipped work). |
| [`rejected/`](./rejected/) | Specs rejected by you with rationale (`rejected_reason`), so future Arena runs skip them. |
| [`arena-runs/`](./arena-runs/) | Full JSON audit logs of every Advocate pitch, Skeptic critique, veto, and 5-axis rubric score. |

---

## Flow 1 Walkthrough: On-Demand Innovation Scout (Step by Step)

Nothing is coded or merged until you review the proposals and choose which one(s) to implement.

### Step 1 — Optionally Capture X Threads / Notes & Run the Arena Scout
Drop any high-signal X threads, articles, or notes into `improvements/inbox/` via the zero-dependency inbox CLI (canonicalizes `x.com` / `twitter.com` URLs, deduplicates, and scans for secrets):

```bash
# Recommended zero-cost workflow for X.com threads (copy the thread, then pipe clipboard):
pbpaste | bun run evolve inbox add --title "Harness engineering note" --url "https://x.com/..." --stdin
bun run evolve inbox list
```

Then run the Adversarial Arena:

```bash
# Curated feeds (GitHub releases Atom, RSS, READMEs in improvements/sources.yaml) + improvements/inbox/
bun run evolve scout -- --driver claude-cli --skeptic-driver codex-cli

# Include live web search (recommended: include codex-cli in the Advocate role for best live-web coverage)
bun run evolve scout -- --web --driver codex-cli,antigravity-cli --skeptic-driver claude-cli

# Subtractive Critique & Harness-Shedding Mode (IMP-014): audit obsolete scaffolding, bloated skills, or legacy flags
bun run evolve scout -- --critique --web --driver codex-cli --skeptic-driver claude-cli

# Offline mode (uses inbox/ + local sources only; skips remote fetches)
bun run evolve scout -- --offline --driver claude-cli --skeptic-driver codex-cli
```

> **When to use `--critique` vs. `upstream sync` vs. `factory garden`:**
> - `bun run upstream:sync -- --upgrade` checks pinned upstream skill provenance & newer upstream commits.
> - `bun run factory garden` audits **Data Product** code hygiene (REQ mapping, seam tests, anti-slop).
> - `bun run evolve scout -- --critique` audits **SDD Forge itself** (`skills/core`, `skills/packs`, `skills/upstream`, `src/`, `adapters/runtimes/`, `src/cost-tracker.ts`) using a deterministic read-only critique dossier (`src/evolve-critique.ts`). It emits only evidence-backed `simplify`, `replace`, or `deprecate` specs (never age-only claims) with explicit `target_paths`, `preserved_invariants`, `rollback_path`, and a fixed built-in `verification_profile` (`full` | `evolve` | `evals` | `compiler`). Subtractive `evolve apply` runs the same verification profile **before and after** editing, blocks eval-case shrinkage, and `scout --critique --apply` mechanically refuses auto-apply if a candidate touches protected safety paths (secret scanning, PII hygiene, scope walls, test integrity, trust/`NO_UNDO`, constitution/evals).

> **Live Web & X.com Coverage Note:** X gates full post/thread reading behind authentication and paid APIs, so free CLI web search (`claude-cli` `WebSearch`, `antigravity-cli` `search_web`, `codex-cli` `--search`) will not reliably scrape full X threads. In live tests, **`codex-cli` (`--search`)** is the strongest `--web` Advocate for deep engineering blogs, docs, and changelogs; for X-only threads, **`evolve inbox add`** gives the Arena 100% of the thread text at `$0` API cost while curated `github_releases` and `rss` feeds in `improvements/sources.yaml` automatically track where AI builders ship their ideas.

Each surviving winner (`>= 19/25` with zero Skeptic veto) is saved as a standalone spec, `improvements/proposals/IMP-<id>-<slug>.md`, on its own branch. [How the branches work](../docs/guides/self-improvement-arena.md#every-run-has-its-own-branch).

### Step 2 — Browse, Inspect, or Download Individual Specs
```bash
bun run evolve list          # Lists [PROPOSALS], [ADOPTED], [REJECTED] with Arena scores
bun run evolve show IMP-7f3a9c2  # Prints full spec: problem, Arena scorecard, design, tests, doc plan
```

Every `IMP-<id>-<slug>.md` file is self-contained (metadata, evidence, Advocate vs. Skeptic scorecard, target files/seams, acceptance criteria, test plan, doc updates), so you or external users can download individual specs cleanly.

### Step 3 — Selectively Apply or Reject

- **Implement a chosen spec on its branch -> pull request:**
  ```bash
  bun run evolve apply IMP-7f3a9c2 -- --driver claude-cli --skeptic-driver codex-cli
  # A request on GitHub/GitLab instead of only locally:
  bun run evolve apply IMP-7f3a9c2 -- --driver claude-cli --skeptic-driver codex-cli --vcs github
  ```
  SDD Forge implements the spec with tests and docs in a separate worktree, runs the Anti-Guardrail-Weakening check, a review by another vendor's model and `bun run check:all && bun run secrets:check`, and opens a request from the idea's branch for you to review and merge. Work that does not pass is kept on `...-attempt-<n>`; continue it with `--continue`.

- **Reject a proposal (so the Arena remembers):**
  ```bash
  bun run evolve reject IMP-7f3a9c2 -- --reason "Already solved by existing PreToolUse hook"
  ```
  Moves the spec to `improvements/rejected/` with your rationale.

- **Defer for later:** Leave the branch until needed.

---

## Flow 2 Walkthrough: Configurable Post-Run Self-Improvement

Flow 2 analyzes **only the telemetry of your latest Factory run** (never searches the internet) to catch systemic Harness/Loop/Graph friction—just like the 6 live learnings captured in [IMP-000](./adopted/IMP-000-live-run-factory-hardening.md).

### Enable in `.sdd/config.yaml` (Off by Default)
```yaml
factory:
  self_improve:
    enabled: true                        # Opt-in; default is false
    mode: "draft-pr"                     # "propose-only" | "draft-pr" (never auto-merges to main)
    min_fix_cycles: 2                    # Clean runs below threshold skip at $0.00
    trigger_on_statuses: ["BLOCKED", "STALLED", "ENVIRONMENT_FAILURE"]
    advocate_driver: "claude-cli"
    skeptic_driver: "codex-cli"          # Cross-vendor critic (auto-falls back if only 1 CLI configured)
    min_arena_score: 19                  # Out of 25
    max_proposals_per_run: 2
```

Or run Flow 2 manually against the active Data Product's latest run telemetry anytime:
```bash
bun run evolve from-run -- --driver claude-cli --skeptic-driver codex-cli
bun run evolve from-run -- --driver claude-cli --skeptic-driver codex-cli --apply
```

---

## Adversarial Arena Scoring Rubric (`src/evolve.ts`)

Every candidate is scored `0–5` across 5 axes by both Advocate and Skeptic, then deterministically blended (**40% Advocate / 60% Skeptic**) to stay anti-hype:

| Axis | Weight | What It Measures |
|---|---|---|
| **Real Impact** | `0–5` | Fixes a recurring failure mode or unlocks major capability |
| **Novelty vs. Codebase** | `0–5` (min `3`) | Genuinely missing from current `src/`, `skills/`, and `adopted/` |
| **Simplicity / Zero-Dep Fit** | `0–5` | Small blast radius, composable seam, zero external npm deps in core |
| **Alignment with 7 Pillars** | `0–5` (min `3`) | Deterministic-first, PII/governance-safe, cross-runtime portable |
| **Evidence Strength** | `0–5` | Backed by observed run telemetry or proven production systems, not hype |

**Hard Pass Criteria:** Total `>= 19/25`, `novelty >= 3`, `pillar_alignment >= 3`, `scope === "framework"` (one-off Data Product bugs are filtered out), `skeptic.veto === false`, and a valid fix ladder contract (`evaluateFixLadderContract` in `src/evolve-ladder.ts`).

---

## Hard Safety Invariants
1. **Human Merge Only:** Self-improvements always run in an isolated worktree on their own branch (`sdd/evolve-imp-*`) and stop at a **pull request**—never auto-merged to `main`.
2. **Hard Anti-Recursion Guard (`SDD_SELF_IMPROVE_DEPTH=1`):** Flow 2 can never recursively trigger another self-improvement run on itself.
3. **Anti-Guardrail-Weakening Guard (`checkAntiGuardrailWeakening`):** Mechanically blocks any self-edit that deletes existing `tests/*.test.ts` files, removes `evals/` cases, or weakens `src/secret-scanner.ts` / `.sdd/constitution.md`.
4. **Fix Ladder & Zero-Sum Skill Budget (`checkFixLadderDiff`):** Blocks a self-edit that is softer than its approved `fix_level`, adds more text to skills and prompt templates than it takes out, or changes generated files by hand. Runs before the review and again right before the commit. See [the fix ladder](../docs/guides/self-improvement-arena.md#the-fix-ladder).
5. **`$0.00` Healthy-Run Exit:** Clean Factory runs skip Flow 2 with zero LLM calls.
