# Concurrency & High-Throughput Multi-PR Architecture

> **Applies to:** SDD Forge Headless Agent Factory (`factory run`, `factory batch`, `factory outcome`, `factory inbox`, Kestra, and OpenAI Symphony)
> **Core Implementation:** [`src/factory/concurrency.ts`](../../src/factory/concurrency.ts), [`src/factory/worktree.ts`](../../src/factory/worktree.ts), [`src/factory/dispatcher.ts`](../../src/factory/dispatcher.ts), [`src/factory/scope-guard.ts`](../../src/factory/scope-guard.ts), [`src/factory/vcs/index.ts`](../../src/factory/vcs/index.ts), [`src/factory/trust-ledger.ts`](../../src/factory/trust-ledger.ts)
> **Zero External Dependencies:** Built exclusively on Bun/Node standard APIs, POSIX `O_CREAT|O_EXCL` locks, and native Git worktrees.

When dozens of PRs or initiatives arrive concurrently against the same repository or across a monorepo of Data Products, naive agent loops fail in four predictable ways:

1. **Working-tree & Git corruption** — two processes running `git checkout`, `git stash`, or `git merge` against the same `rootDir` collide on `HEAD`, `.git/index.lock`, SQLite/DuckDB test files, and PR numbering.
2. **Worker & API rate-limit storms** — 20 PRs × 3 parallel Stage 4 workers = 60 simultaneous CLI subprocesses exhausting CPU/RAM and triggering cascading `HTTP 429` failures.
3. **Unsafe / stale landings** — PRs merging after verification commits drift, or autonomous agents auto-merging irreversible DDL/PII/ODPS changes.
4. **Unbounded autonomy drift** — static `autopilot` / `full-autopilot` settings continuing to merge even after a revert or post-merge defect.

SDD Forge solves all four layers cleanly while delegating distributed fleet scheduling to **Kestra / OpenAI Symphony** and remote merge queues to **GitHub Merge Queue / GitLab Merge Train**.

---

## 1. End-to-End Architecture

```mermaid
flowchart TD
    IN["Dozens of Incoming PRs / Initiatives\n(CLI `factory batch`, Webhooks, Kestra, Symphony)"]
    IN --> S1["Layer 1: Cross-Process Admission & Backpressure\n(`src/factory/concurrency.ts`)\n- `max_concurrent_initiatives` (released immediately on PAUSED_AT_GATE)\n- `max_global_llm_workers` per driver\n- Shared `429`/`529` cooldown + jittered backoff"]
    S1 --> S2["Layer 2: Whole-Run Initiative Git Worktree\n(`src/factory/worktree.ts`)\n- Isolated worktree for ALL Stages 0–6\n- Explicitly seeds untracked `.sdd/` state\n- Primary `rootDir` stays cleanly on `main`"]
    S2 --> S3["Layer 3: Parallel Stage 4 DAG Waves + Mechanical Scope Wall\n(`src/factory/scope-guard.ts`, IMP-011)\n- Stage 3 blocks sibling `output_paths` collisions\n- Task sub-worktrees branch from & merge into initiative worktree\n- Pre-merge diff audit + `readonly`/`verify` mutation guard"]
    S3 --> S4["Layer 4: Head-Bound Attestation & Safe Landing\n(`src/factory/vcs/index.ts`)\n- Stamps `{head_sha, base_sha, verifier, undo_tier, checks}`\n- Rejects stale commits & unapproved `NO_UNDO` auto-merges\n- Prod: GitHub Merge Queue (`--auto`) / GitLab Merge Train\n- Local: Serialized `merge.lock` + unique `PR-N` counter"]
    S4 --> S5["Layer 5: Closed-Loop Trust Ledger & Morning Inbox\n(`src/factory/trust-ledger.ts`, `factory inbox`)\n- Records `merged | reverted | escaped_defect | held`\n- Auto-demotes `autopilot`/`full-autopilot` -> `draft` on revert spike or NO_UNDO revert\n- Batched overnight digest in `bun run factory inbox`"]
```

---

## 2. Layer 1 — Whole-Run Initiative Isolation & Crash-Safe State

### Two Levels of Git Worktree Isolation

| Level | Scope | Lifetime | Branches From / Merges Into |
|---|---|---|---|
| **Initiative Worktree** (`acquireInitiativeWorktree`) | **All Stages 0–6** of a run that opens a branch, with or without `--initiative <id>` — discovery, spec, plan, Stage 4 waves, reviews, Stage 6 verify, and `ensureChangePr` | Persists across `PAUSED_AT_GATE` -> `factory resume`; cleaned up automatically on `DONE` | Branches from `base_branch` (`main`) onto `sdd/<id>`; lands back via PR merge |
| **Task Sub-Worktree** (`createTaskWorktree`) | Individual Stage 4 vertical-slice tasks (`T-01..T-N`) running concurrently within one DAG wave | Ephemeral per wave; torn down immediately after pre-merge `scope-guard` audit + merge | Branches from & merges into the **parent initiative worktree** (never `rootDir`) |

### Solving Untracked `.sdd/` State & Shared Lock Coordination
- **Shared Coordination Root (`<git-common-dir>/sdd-state/`):** Resolved via `git rev-parse --git-common-dir` (overridable via `SDD_STATE_DIR`). Every linked worktree of the same repository shares locks and counters here without dirtying any tracked working tree:
  - `locks/git-worktree.lock` — serializes `git worktree add/remove/prune` to prevent `.git/index.lock` races.
  - `locks/initiative-<slug>/slot-0.lock` — exclusive per-initiative lease preventing two processes from mutating the same initiative concurrently.
  - `locks/prs.lock` + `pr-seq.json` — collision-proof monotonic `PR-1..PR-N` allocator seeded from existing `.sdd/prs/` and `base_branch`.
  - `locks/merge.lock` — serializes `local-git` base-branch landing.
  - `locks/audit-tsv.lock`, `locks/factory-runs.lock`, `locks/trust-ledger.lock` — prevents duplicate TSV headers and interleaved writes.
- **Untracked `.sdd/` Isolation & Sync:** Because `git worktree add` does not clone untracked files, `acquireInitiativeWorktree()` explicitly seeds untracked `.sdd/` files (`config.yaml`, `constitution.md`, `tools.yaml`, `specs/`, `skills/`, `inputs/`, and `.sdd/initiatives/<id>/context.yaml`) into the worktree. On pause or completion, `syncInitiativeStateToRoot()` atomically mirrors updated initiative context, timelines, approval packages, and PR ledgers back to `rootDir` so `factory status`, `factory inbox`, and `pr list` stay live while `rootDir` remains untouched on `main`.
- **Lasting Location (`resolveWorktreesDir`):** Initiative, evolve and pipeline worktrees are in `~/.sdd/worktrees/` (or `$SDD_GLOBAL_STATE_DIR/worktrees`). They can wait days for an approval, and systems clean up their temporary folders. Task sub-worktrees live for minutes and stay in the temporary folder.
- **Crash-Safe Atomic Writes (`atomicWriteFileSync`):** All state files (`context.yaml`, `PR-*.yaml/.md`, `factory-timeline-*.json`, cooldown markers) write to a sibling `.tmp.<pid>.<rand>` file and replace via atomic `fs.renameSync`.
- **Portable Heartbeat Leases (Not PID-Only):** Every lock stores `{ host, pid, run_id, owner, acquired_at, heartbeat_at, ttl_ms }` and renews `heartbeat_at` automatically while active. Stale locks are reclaimed once `now - heartbeat_at > ttl_ms` (or same-host dead PID after grace), avoiding Linux PID wrap issues and cross-host CI false positives.

---

## 3. Layer 2 — Cross-Process Concurrency Control & 429 Backpressure

### Two Orthogonal Concurrency Bounds

`factory.max_parallel_workers` only bounds Stage 4 tasks **within one run**. For dozens of concurrent PRs, SDD Forge enforces two additional cross-process slot pools (`src/factory/concurrency.ts`):

1. **`factory.concurrency.max_concurrent_initiatives`** (per repository, default `2`)
   - Stored in `<git-common-dir>/sdd-state/slots/initiatives/slot-0..N-1.lock`.
   - **Immediate release on human pause:** When an initiative parks at `PAUSED_AT_GATE` or `PAUSED_FOR_ANSWERS`, its slot is released immediately in `finally` — so 50 PRs waiting on human sign-off consume **zero** active execution slots and never starve queued work.
2. **`factory.concurrency.max_global_llm_workers`** (per driver across all repos on the host, default `4`)
   - Stored in `~/.sdd/runtime/slots/driver-<driverId>/` (overridable via `SDD_GLOBAL_STATE_DIR`).
   - Prevents `N_initiatives × max_parallel_workers` from spawning unbounded simultaneous Claude/Codex/Antigravity/OpenHands CLI calls.

### Provider-Aware `429` / `529` Backpressure (`dispatchWithBackpressure`)
- Detects transient `HTTP 429`, `HTTP 529`, `rate limit`, `too many requests`, `overloaded`, and `Retry-After` headers.
- Writes an atomic shared cooldown marker (`~/.sdd/runtime/cooldowns/cooldown-<driverId>.json`) so sibling concurrent workers pause instead of thundering-herding a rate-limited provider.
- Retries with deterministic SHA-256-seeded jittered exponential backoff (`rate_limit_max_retries`, `rate_limit_base_delay_ms`, `rate_limit_max_delay_ms`), strictly bounded by remaining `max_wall_minutes` and `IMP-012` USD/token budgets.
- **Never retries** authentication errors (`401`/`403`), hard timeouts, or code defects.

### Running Multi-PR Batches Locally vs. Distributed Orchestrators

- **Local Batch Dispatcher (`bun src/cli.ts factory batch`):**
  ```bash
  # Drain specific initiatives with bounded concurrency
  bun src/cli.ts factory batch --initiatives feat-a,feat-b,feat-c,feat-d \
    --max-concurrent 2 --max-workers 4 --driver claude-cli --rung draft --vcs local-git

  # Drain all pending sharded initiatives in the active Data Product
  bun src/cli.ts factory batch --max-concurrent 3 --rung draft
  ```
- **Distributed Multi-Host Fleets (Kestra & OpenAI Symphony):**
  - SDD Forge intentionally does **not** build a distributed queue database. For cross-host fleets, compile runner specs with `bun run compile -- --factory-runner kestra,symphony`:
    - **Symphony (`WORKFLOW.md`)** emits `agent.max_concurrent_agents` from `factory.concurrency.max_concurrent_initiatives` and `max_retry_backoff_ms` from `rate_limit_max_delay_ms`.
    - **Kestra (`.kestra/sdd-factory.yaml`)** emits `concurrency: { limit, behavior: QUEUE }` when `factory.concurrency.kestra_max_concurrent` is set.
    - > **Kestra Caveat:** Kestra holds flow-level concurrency slots while an execution is `PAUSED` at a human gate. Leave `kestra_max_concurrent` high enough for waiting PRs (or omit it) and let SDD's local slot leases throttle active LLM workers.

---

## 4. Layer 3 — Safe High-Throughput Landing (Attestation, `NO_UNDO` Guard & Merge Queues)

### Head/Base-Bound Verification Attestation
Before any PR lands, SDD Forge stamps a `VerificationAttestation` onto `PullRequestRecord` (`.sdd/prs/PR-N.yaml`):

```yaml
verification_attestation:
  head_sha: "3eefdaae..."
  base_sha: "6ad97a8c..."
  verified_at: "2026-12-18T16:20:00.000Z"
  verifier_driver: "codex-cli"
  verdict: "PASS"
  undo_tier: "CLEANUP_UNDO" # NO_UNDO | CLEANUP_UNDO | ONE_CLICK_UNDO
  checks: ["explainer", "interviewer", "spec", "planner", "code", "review"]
```

At merge time (`validateVerificationAttestationForMerge()`), SDD Forge **fails closed** if:
1. `verdict !== "PASS"`,
2. `git rev-parse <branch>` no longer matches `head_sha` (unverified commits pushed after Stage 5/6), or
3. **`NO_UNDO` Data Product Irreversibility Guard:** `undo_tier === "NO_UNDO"` (DDL migrations, PII schema changes, `odps.yaml` / ODCS contract mutations) and the merge actor is autonomous (`autonomous:factory`) without an explicit human `gate_6_promote` approval. Unlike web hotfixes where a ~0.5% revert rate is cheap, bad DDL/PII changes cannot be cheaply reverted.

### Provider-Native Merge Queue Delegation vs. Serialized Local Merge
- **Production (`github` / `gitlab`):** Set `factory.vcs.merge_queue.mode: "provider-native"` to delegate merge serialization, speculative CI batching, and branch-protection enforcement directly to **GitHub Merge Queue** (`gh pr merge <branch> <strategy> --auto`) or **GitLab Merge Train** (`glab mr merge <branch> --auto-merge --yes`).
- **Offline / Local (`local-git`):** Serializes landing under `<git-common-dir>/sdd-state/locks/merge.lock`, stages only `.sdd/prs/PR-N.{yaml,md}` when committing the merged PR ledger (never leaking sibling untracked initiatives), auto-resolves only deterministic generated projections (`.tsv`, `docs/SOLUTION-ARCHITECTURE.md`, `.sdd/.compile-manifest.json`, compiled runtime/spec folders), and aborts immediately on any real code/spec/contract conflict.

---

## 5. Layer 4 — Closed-Loop Outcome-Calibrated Trust & Morning Operations

High-throughput autonomy is only safe when **trust is measured, not assumed**.

1. **Append-Only Trust Ledger (`.sdd/audit/trust-outcomes.jsonl`):**
   - SDD Forge automatically logs `merged` (on PR landing) and `held` (when pausing at `gate_6_promote`).
   - A merge that somebody undoes with `git revert`, locally or on the server, is found at the start of the next run and by `factory retro`, and logged as `reverted`. When the change is brought back, that is logged as `restored` and the revert no longer counts. Fetch first if it was undone on the server.
   - Record what Git cannot tell via CLI (or from a CI rollback hook): a change that was undone by hand, or an escaped production defect.
     ```bash
     bun src/cli.ts factory outcome --pr PR-14 --status reverted --note "Downstream dbt test failed after column rename"
     bun src/cli.ts factory outcome --pr PR-15 --status escaped_defect --undo-tier NO_UNDO --note "Null leak in mart"
     ```
2. **Automatic Autonomy-Rung Demotion (`resolveEffectiveAutonomyRung`):**
   - Evaluates the rolling window (`factory.trust_calibration.window_size`, default `20` outcomes).
   - Automatically demotes **`autopilot` and `full-autopilot` -> `draft`** (forcing human Gate 6 review on every PR) whenever:
     - Rolling `(reverted + escaped_defect) / (merged + reverted + escaped_defect) > max_revert_rate` (default `0.05` = 5%), **OR**
     - Any single **`NO_UNDO`** (DDL/PII/ODPS) revert/escaped defect occurs in the window (`demote_on_no_undo_revert: true`).
3. **Morning Digest (`bun run factory inbox`):**
   - Renders both pending human approvals/blockers **and** the **Overnight Outcomes & Trust Calibration** section (`merged`, `held`, `reverted`, `escaped`, rolling `revert_rate`, recent PRs, and active `AUTO-DEMOTED -> draft` alerts).

---

## 6. Configuration Reference & Tuning Presets

Add under `factory:` in `.sdd/config.yaml` (validated by [`schemas/config.schema.json`](../../schemas/config.schema.json)):

```yaml
factory:
  worktree_isolation: true
  enforce_diff_scope: true          # Cross-driver pre-merge scope & readonly/verify guard (IMP-011)
  max_parallel_workers: 3           # Stage 4 tasks per wave inside one initiative
  budgets:
    max_wall_minutes: 45
    per_worker_timeout_ms: 900000
    max_cost_usd: 15.0              # Cumulative USD circuit breaker (IMP-012)
    max_tokens: 500000
    warn_at_pct: 80
  concurrency:
    initiative_worktree: true       # Isolate all Stages 0-6 of every run that opens a branch
    max_concurrent_initiatives: 2   # Per-repo active initiatives (released on PAUSED_AT_GATE)
    max_global_llm_workers: 4       # Host-wide simultaneous CLI workers per driver
    kestra_max_concurrent: 8        # Optional Kestra flow queue limit (account for PAUSED gates)
    slot_timeout_ms: 120000
    rate_limit_max_retries: 3
    rate_limit_base_delay_ms: 1500
    rate_limit_max_delay_ms: 30000
  trust_calibration:
    enabled: true
    window_size: 20
    max_revert_rate: 0.05
    demote_on_no_undo_revert: true
  vcs:
    provider: "github"              # local-git | github | gitlab | disabled
    merge_strategy: "squash"
    merge_queue:
      mode: "provider-native"       # direct | provider-native (GitHub Merge Queue / GitLab Merge Train)
      require_attestation: true
```

### Recommended Sizing

| Environment | `max_concurrent_initiatives` | `max_parallel_workers` | `max_global_llm_workers` | `vcs.merge_queue.mode` | `autonomy_rung` |
|---|---:|---:|---:|---|---|
| **Developer Laptop (2–5 PRs)** | `2` | `2` | `3` | `direct` (`local-git` or `github`) | `draft` |
| **Team CI / Single Runner (10–30 PRs)** | `3–4` | `3` | `6–8` | `provider-native` (GitHub/GitLab) | `draft` or `autopilot` |
| **Fleet via Kestra / Symphony (50+ PRs)** | `4–8` per repo | `3` | Per-runner cap (`4–8` / host) | `provider-native` (mandatory) | `autopilot` *(auto-demotes on revert; `NO_UNDO` always requires human Gate 6)* |
