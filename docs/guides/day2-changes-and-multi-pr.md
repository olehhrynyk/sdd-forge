# Day-2 Changes & High-Throughput Multi-PR Runbook

This operational runbook shows how to run **dozens of concurrent feature/fix initiatives** safely on a live Data Product, triage overnight Draft PRs each morning, land changes through provider-native merge queues, and feed post-merge outcomes back into SDD Forge's closed-loop trust calibration.

> **Architecture Deep Dive:** See **[docs/framework/05-concurrency-and-high-throughput-prs.md](../framework/05-concurrency-and-high-throughput-prs.md)** for the underlying worktree, file-lock, attestation, and merge-queue design.

---

## 1. Spin Up Sharded Initiatives (Zero Branch/Context Contention)

For one small change, [`sdd fix`](small-fixes.md) is enough and needs none of the steps below.

Never share a single `.sdd/context.yaml` across concurrent PRs. Create an isolated sharded initiative per feature, ticket, or change request:

```bash
bun run initiative new -- --id add-refund-metrics --title "Add net refund metrics to daily orders mart"
bun run initiative new -- --id fix-null-currency --title "Handle NULL currency_code cleanly in bronze loader"
bun run initiative new -- --id add-cohort-view --title "Add 30-day cohort retention view"

# Inspect all active initiatives and their stages
bun run initiative list
```

Ticket keys work as ids: `--id DATA-42` creates `.sdd/initiatives/data-42/` and the branch `sdd/data-42`, and puts `DATA-42:` in front of the title, so your tracker links the pull request. `--initiative` accepts both spellings.

Each initiative gets its own `.sdd/initiatives/<id>/context.yaml`, dedicated spec tree, Git worktree of its own (in `~/.sdd/worktrees/`), and independent branch (`sdd/<id>`).

### What a Full Initiative Costs

More than its size suggests: every phase and every wave of tasks has its own agent call and its own review. Expect a few dollars and about 20 minutes even for a small feature. `sdd estimate --initiative <id>` shows a range, repairs included ([Costs and Limits](costs-and-limits.md)). To spend less:

- For a change that one or two sentences describe, use [`sdd fix`](small-fixes.md): about two minutes and half a dollar.
- Set `factory.review_every_phase: false` to review only the finished code.
- Pass `--max-cost <usd>`, or the estimate sets the limit. A run that stops there, or because its repair rounds are used up (`factory.max_total_fix_cycles`), keeps what is done: run it again to go on.

### Author the Change Brief Before Launching Workers

Before launching `factory batch`, give each initiative concrete requirements (otherwise Discovery runs with only a one-line title):

1. Drop a focused change brief under `inputs/` (e.g., `inputs/requirements-add-refund-metrics.md`) **or** `.sdd/tickets/<id>.md` with the business goal, acceptance criteria, and edge cases.
2. Optionally set `initiative.change_tier` (`amendment` | `partial_rerun` | `full_rerun`) inside `.sdd/initiatives/<id>/context.yaml`.
3. Recompile `.sdd/inputs-manifest.md` and run `$0.00` input hygiene check:
   ```bash
   bun run compile && bun src/cli.ts check --stage inputs
   ```

---

## 2. Run Initiatives Concurrently (`factory batch`)

Configure safe repo-wide and cross-process caps in `.sdd/config.yaml`:

```yaml
factory:
  autonomy_rung: "draft"                 # Park at Gate 6 with 4-box Evidence Package
  concurrency:
    initiative_worktree: true            # Whole-run git worktree isolation per initiative
    max_concurrent_initiatives: 3        # Active initiatives cap (slot released immediately on PAUSED_AT_GATE)
    max_global_llm_workers: 6            # Cross-process per-driver LLM CLI concurrency cap
    rate_limit_max_retries: 3            # Bounded jittered retry + shared 429/529 cooldown
  trust_calibration:
    enabled: true
    window_size: 20
    max_revert_rate: 0.05                # Auto-demote autopilot/full-autopilot -> draft above 5% revert rate
    demote_on_no_undo_revert: true       # Immediate demotion on any NO_UNDO revert
  vcs:
    provider: "github"                   # local-git | github | gitlab
    merge_queue:
      mode: "provider-native"            # Delegates landing to GitHub Merge Queue (--auto) / GitLab Merge Train
```

Launch a bounded parallel batch across all pending initiatives (or an explicit list):

```bash
# Run all non-done sharded initiatives with bounded concurrency
bun run factory batch -- --all-pending --max-concurrent 3 --max-workers 6 --driver claude-cli --rung draft --vcs github

# Or target specific initiatives
bun run factory batch -- --initiatives add-refund-metrics,fix-null-currency --driver claude-cli --rung draft
```

> **Why slots don't deadlock on human approvals:** As soon as an initiative reaches `PAUSED_AT_GATE` (e.g., Gate 6 waiting for human review), it immediately releases its concurrency slot so queued initiatives proceed automatically.

---

## 3. Morning Triage Workflow (`factory inbox` -> Evidence Package -> Merge)

Start every morning with one command across all products and initiatives:

```bash
bun run factory inbox
```

For each PR parked at `gate_6_promote`:

1. **Read the 4-box Human Approval Evidence Package** (what changed + `inputs/` SHAs, verification proof, risks & undo tier `ONE_CLICK_UNDO` / `CLEANUP_UNDO` / `NO_UNDO`, exact approve command):
   ```bash
   cat .sdd/audit/approval-package-gate_6_promote.md
   ```
2. **Inspect the PR & head-bound `VerificationAttestation`:**
   ```bash
   bun run pr list
   bun run pr view PR-1
   ```
3. **Approve and resume (lands via `local-git` lock-serialized merge OR delegates to GitHub Merge Queue / GitLab Merge Train):**
   ```bash
   bun run factory resume -- --initiative add-refund-metrics --approve gate_6_promote --actor "tech_lead" --yes
   ```

> **Stale-head & `NO_UNDO` protection:** If new commits land on the branch after Stage 6 verification, the head-bound `VerificationAttestation` rejects the merge until re-verified. Under `--rung autopilot`, `NO_UNDO` changes (DDL migrations, PII/contract/auth changes) are mechanically blocked from auto-merge and require explicit human approval.

---

## 4. Closed-Loop Trust Calibration (`factory outcome`)

SDD Forge calibrates autonomy by how its merges turn out. It finds a merge that was undone with `git revert` by itself, at the start of the next run. Record what Git cannot tell: a change that was undone by hand, or an escaped production defect:

```bash
# Undone by hand, or an escaped defect
bun run factory outcome -- --pr PR-4 --status reverted --note "Downstream Power BI measure mismatch on NULL currency"
bun run factory outcome -- --pr PR-5 --status escaped_defect --note "Late-arriving partition missed lookback window"
```

What happens automatically:
- Appends the outcome to `.sdd/audit/trust-outcomes.jsonl` (locked across processes).
- If the rolling revert rate exceeds `max_revert_rate` (default `5%`) **or** any `NO_UNDO` PR is reverted, SDD Forge **automatically steps down `autopilot` / `full-autopilot` runs to `draft`** until reliability recovers over the rolling window.
- `bun run factory inbox` surfaces active auto-demotion status clearly at the top of the morning digest.

---

## 5. Post-Merge Day-2 Verification (`reconcile`, `fuzz`, `garden`)

After landing changes, verify live contracts and structural hygiene at `$0.00`:

```bash
# Strongly typed ODCS reconciliation against live read-only SQLite / JSON outputs
bun run reconcile

# Target a specific ODCS contract or non-default SQLite path (with machine-readable JSON output for CI)
bun run reconcile -- --contract contracts/odcs/customer-orders.odcs.yaml --db data/warehouse.sqlite --json

# 8-probe adversarial fuzzing (distinguishes REGRESSION vs PRE_EXISTING)
bun run factory fuzz

# Structural garden score & reviewable cleanup plan
bun run factory garden
```

---

### Related Docs

- **[Concurrency & High-Throughput PR Architecture](../framework/05-concurrency-and-high-throughput-prs.md)** — Full technical spec of worktrees, slot leases, `429` backpressure, attestation, and merge queues.
- **[Automated Operations & Troubleshooting](troubleshooting-and-operations.md)** — Daily `factory inbox`, `retro`, and `.sdd/audit/` troubleshooting.
- **[Production Factory Deployment](production-factory-deployment.md)** — Kestra, OpenAI Symphony, and GitHub Actions CI wiring.
