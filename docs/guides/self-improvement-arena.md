# Self-Improvement & Adversarial AI Arena Guide (`bun run evolve`)

SDD Forge includes an opt-in, evidence-gated **Self-Improvement & Adversarial AI Arena** ([src/evolve.ts](../../src/evolve.ts), [improvements/README.md](../../improvements/README.md)) that keeps the framework sharp without succumbing to AI hype, duplicate features, or harness bloat.

---

## 1. How the 3-Role Adversarial Arena Works

Every improvement candidate — whether scouted from external sources or mined from a troubled Factory run — passes through three independent roles:

1. **Role 1 — Advocate Panel (1 or more drivers in parallel):** Inspects SDD Forge's live Codebase Inventory (`src/`, `adopted/`, `rejected/`) plus curated sources / `improvements/inbox/`, and pitches concrete, zero-dependency framework proposals.
2. **Role 2 — Cross-Vendor Skeptic (different vendor recommended):** Ruthlessly challenges every pitch against the live codebase. Can **hard-veto** any pitch that duplicates existing features (`already_implemented`), is a one-off product bug (`product_specific_bug`), adds excessive complexity/deps (`excessive_complexity` / `violates_pillars`), or lacks concrete evidence (`low_evidence`).
3. **Role 3 — Deterministic Rubric Judge (`0–25` points):**
   - Weighted **40% Advocate / 60% Skeptic** across 5 axes (`real_impact`, `novelty_vs_codebase`, `simplicity_fit`, `pillar_alignment`, `evidence_strength`).
   - Must clear **>= 19 / 25**, **novelty >= 3**, **pillar alignment >= 3**, and **no Skeptic veto**.
   - Winners become standalone downloadable Markdown specs under `improvements/proposals/IMP-XXX-<slug>.md`. Full transcripts and scores are logged under `improvements/arena-runs/`.

---

### Which models run

By default the arena uses the newest deep-reasoning model of each vendor, looked up on every run:

| Driver | Model | Effort |
|---|---|---|
| `claude-cli` | newest Opus | `xhigh` |
| `codex-cli` | newest Astra | `high` |
| `antigravity-cli` | newest Neon | `high` |

```bash
bun run evolve models    # shows the exact models a run would use now
```

Change them in [improvements/evolve.yaml](../../improvements/evolve.yaml), which applies to `scout`, `from-run`, `apply` and the automatic post-run analysis. `latest:<family>` follows new releases; an exact name such as `claude-opus-5-6` stays fixed. For one run:

```bash
bun run evolve scout -- --driver claude-cli --skeptic-driver codex-cli \
  --model claude-cli=claude-opus-5-6,codex-cli=latest:sol --effort claude-cli=high --timeout 3600
```

What wins, from strongest to weakest: these options; the CLI's environment variable (`SDD_CLAUDE_MODEL`, `SDD_CODEX_MODEL`, `SDD_ANTIGRAVITY_MODEL`); `improvements/evolve.yaml`; the defaults above.

- **How the newest model is found.** Codex and Antigravity list their models. Claude Code does not, and its `opus` shortcut can lag behind a release, so SDD Forge asks the CLI for each version that could come next. This takes about 10 seconds and costs about a cent when a newer one exists.
- **When a lookup fails,** you get a warning and the newest model SDD Forge already knows.
- **Cost.** Each run prints what it cost and saves it, with the models used, in `improvements/arena-runs/`.

---

## 2. Flow 1 — On-Demand External Innovation Scout (`evolve scout`)

### Step A — Feed Specific Repos, X.com Threads, or Research Notes via `evolve inbox`

For X.com threads (which block unauthenticated scraping) or targeted repo evaluations (e.g., evaluating `microsoft/Agensh`), drop a grounded brief into `improvements/inbox/`:

```bash
# Quick inline note
bun run evolve -- inbox add \
  --title "Evaluate structured agent context board" \
  --url "https://github.com/microsoft/Agensh" \
  --tags "multi-agent,coordination" \
  --text "Key patterns observed: length-capped typed gists, evidence= validation, unread cursors..."

# Or pipe a longer brief from stdin / file
cat notes.md | bun run evolve -- inbox add --title "Deep dive brief" --url "https://x.com/..." --stdin

# List or archive inbox items
bun run evolve inbox list
bun run evolve -- inbox archive 003
```

### Step B — Curate Ongoing Sources (`improvements/sources.yaml`)

Add GitHub repos, GitHub Release Atom feeds (e.g., `anthropics/claude-code`, `openai/codex`), or RSS feeds to [improvements/sources.yaml](../../improvements/sources.yaml). SDD Forge caches responses with ETag/TTL under `.sdd/cache/evolve-feeds/` and wraps all external text in untrusted-data boundaries.

### Step C — Run the Cross-Vendor Arena

```bash
# Focused offline analysis of improvements/inbox/ + cached feeds (recommended for targeted repo evaluations)
bun run evolve scout -- --offline --driver antigravity-cli,codex-cli --skeptic-driver claude-cli --max-proposals 3

# Live web research + curated feeds (codex-cli --search is the strongest live --web Advocate)
bun run evolve scout -- --web --driver codex-cli --skeptic-driver claude-cli --max-proposals 2
```

> **Tip on panel sizing:** Running 2 Advocates (`antigravity-cli,codex-cli`) -> 1 Skeptic (`claude-cli`) works great with `--offline` and `--max-proposals 3`. For broad `--web` sweeps, prefer a single `codex-cli` Advocate -> `claude-cli` Skeptic. Each agent call may take 30 minutes (`timeout_minutes` in `improvements/evolve.yaml`).

---

## 3. Subtractive Evolution & Harness-Shedding Mode (`evolve scout --critique`, `IMP-014`)

Frameworks degrade when they only *add* features. Run `--critique` periodically to ask the Arena what can be **simplified, replaced, or deprecated** as underlying models improve:

```bash
bun run evolve scout -- --critique --offline --driver codex-cli --skeptic-driver claude-cli --max-proposals 2
```

Built-in anti-sabotage safeguards:
- Generates a deterministic **Critique Dossier** (line counts, upstream provenance, offline eval count, test counts).
- Mechanically rejects vague age-only claims ("this file is old") — every subtractive pitch must declare `change_kind` (`simplify` | `replace` | `deprecate`), `target_paths`, `expected_reduction`, `preserved_invariants`, `rollback_path`, and a fixed `verification_profile`.
- **Protected Invariant Lock:** `--critique --apply` refuses to auto-edit protected safety paths (secret scanners, PII/inputs hygiene, scope guard, `NO_UNDO` merge guard, trust ledger, anti-guardrail-weakening checks).
- **Before/After Verification & Eval-Shrinkage Lock:** Runs baseline + post-change checks and aborts if test/eval counts drop.

---

## 4. Flow 2 — Post-Run Friction-Gated Self-Improvement (`factory.self_improve`)

Optionally enable automatic post-run analysis of **current-run telemetry only (zero internet search)** in `.sdd/config.yaml`:

```yaml
factory:
  self_improve:
    enabled: true
    mode: "propose-only"             # "propose-only" (default) | "draft-pr" (never auto-merges to main)
    min_fix_cycles: 2                # Clean runs (< 2 fix cycles) exit immediately at $0.00!
    trigger_on_statuses: ["BLOCKED", "STALLED", "ENVIRONMENT_FAILURE"]
    advocate_driver: "claude-cli"
    skeptic_driver: "codex-cli"
    min_arena_score: 19
    max_proposals_per_run: 2
```

You can also invoke Flow 2 manually after any Factory run:

```bash
bun run evolve from-run -- --driver claude-cli --skeptic-driver codex-cli
```

---

## 5. Reviewing, Applying, or Rejecting Winning Specs

```bash
# List all specs across proposals/, adopted/, and rejected/
bun run evolve list

# Read a specific proposal in full
bun run evolve show IMP-015

# Inspect the full Advocate vs. Skeptic transcript, scores, and veto reasons from the latest Arena run
ls -t improvements/arena-runs/*.json | head -n 1 | xargs cat

# Implement a winning spec in an isolated git worktree, verify guardrails/tests, and open a Draft PR (NEVER merges to main)
bun run evolve -- apply IMP-015 --driver claude-cli --skeptic-driver codex-cli

# Reject a proposal with an audit reason (prevents future Arena runs from re-pitching it)
bun run evolve -- reject IMP-018 --reason "Duplicates existing workflow; revisit after Q3"
```

**After `evolve apply` succeeds:**
1. Inspect the opened Draft PR / worktree branch (`sdd/evolve-IMP-XXX-<slug>`) and verify `bun run check:all && bun run secrets:check`.
2. Merge the PR manually once satisfied, move the spec from `improvements/proposals/` to `improvements/adopted/` (`status: adopted`, plus optional `adopted_at` and `merge_sha`), and archive any source inbox item (`bun run evolve -- inbox archive <id>`).

---

## 6. Closed-Loop Learning: Recurrence Gate, Outcome Checks & Paired Skill Eval

To avoid overfitting on one-off accidents or bloating skills without measurable gain, SDD Forge adds three zero-dependency controls:

1. **Cross-Run Recurrence Gate (`.sdd/audit/incidents.jsonl`, $0.00):**
   - Factory runs and human gate rejections append bounded, redacted incident fingerprints with `run_id`.
   - Single-run retries collapse to `distinctRuns = 1` and stay in `backlog:`; only fingerprints appearing in **`>= 2` distinct runs** promote into `compiled_upgrades` or `source_fingerprints` on post-run specs.
   ```bash
   bun run factory retro -- --incidents
   bun run factory retro -- --emit-constraints --min-runs 2
   ```

2. **Adopted-Improvement Outcome Verification (`evolve outcomes`, $0.00):**
   - Grades adopted specs (`helped` / `no-effect` / `regressed` / `unclear`) against active post-adoption runs (`NO_CHANGE` runs are excluded) and incident/trust ledgers. Defaults to `unclear` when comparable exposed runs are insufficient and **never** auto-reverts Git or mutates trust calibration.
   ```bash
   bun run evolve -- outcomes
   bun run evolve -- outcomes IMP-015 --min-runs 3 --propose-deprecate
   ```

3. **Paired Skill Regression & Ablation Runner (`evolve ab`, $0.00 offline / opt-in `--live`):**
   - Offline default verifies skill parsing, guardrail preservation, deterministic routing cases, and token-rent delta against `--base HEAD` (or absent skill via `--ablate`).
   - Opt-in `--live` runs up to 3 frozen fixtures (`evals/ab-fixtures/<skill>.json`) with metadata blinding (preserving task text verbatim), deterministic assertions, and cross-family `AB`/`BA` order-swapped judging (position flips = `INCONCLUSIVE`, budget-capped via `--max-usd`, cached under `.sdd/cache/ab/`). Advisory only — never auto-adopts or deletes skills.
   ```bash
   # Free offline regression check ($0.00)
   bun run evolve -- ab skills/core/sdd-review/SKILL.md

   # Free offline ablation check ($0.00)
   bun run evolve -- ab skills/core/sdd-review/SKILL.md --ablate

   # Opt-in live cross-family paired check (capped at $2.00)
   bun run evolve -- ab skills/core/sdd-review/SKILL.md --live --max-usd 2 --driver claude-cli --judge-driver codex-cli
   ```

---

### Related Docs

- **[improvements/README.md](../../improvements/README.md)** — Browse curated `adopted/` specs (`IMP-000`..`IMP-017`) and `proposals/`.
- **[Drivers, Auth & Budgets](drivers-auth-and-budgets.md)** — Setting up cross-vendor CLI drivers (`claude-cli`, `codex-cli`, `antigravity-cli`).
- **[Evaluations & Checks Architecture](../framework/04-evaluations-and-checks.md)** — Guardrails enforced before any self-improvement Draft PR can open.
