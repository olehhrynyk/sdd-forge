# Goal & Outcome-Driven Development — Implementation RFC (v4.1)

> **Status:** Step 0 prerequisite fixes, **Phase 1**, and **Phase 2A** implemented & verified (`PRAGMA user_version = 4` SQLite store, draft-only Architect + serial DAG, `direct-fix` engine, frozen-candidate Mode B PR delivery + merge-only base-refresh, pure `baseSha` Context-Graph, and SQLite cross-group settled findings). Slices 1 and 2 of **Phase 2B** are implemented as well (`PRAGMA user_version = 6`): intent restatement and truth map, and independent groups that are built at the same time (`--max-parallel`, default 1). The rest of Phase 2B and Phases 3–4 remain planned below.

---

## 0. Prerequisite `fix/` Changes (Live Factory Bugs)

Before building `src/goal/`, land four standalone regression-tested fixes for live bugs in `sdd factory`:

| Fix | Live Bug | Required Fix |
|---|---|---|
| `worktree-committed-edits` | Workers that commit inside task worktrees return `merged: false` (`src/factory/worktree.ts`), mark the task done (`src/factory/orchestrator.ts`), and lose paid work on cleanup; or commit out-of-scope files alongside dirty allowed files. | Compute candidate tree via temporary `GIT_INDEX_FILE` + `git write-tree` covering committed + uncommitted + untracked edits; audit `base..tree`, merge that exact tree, and treat an empty diff as `no-change` (never `done`). |
| `scope-guard-immutable-approvals` | `.sdd/prs/` is listed as ephemeral (`src/factory/scope-guard.ts`), allowing a worker to forge a human `gate_6_promote` approval and bypass `NO_UNDO` merge gates. | Remove `.sdd/prs/` from ephemeral allowlist; add `.sdd/prs/`, `.sdd/goals/`, `.sdd/tools.yaml`, `.claude/`, and `.mcp.json` to immutable protected paths. |
| `vcs-swallowed-commit-failure` | `commitStage` (`src/factory/vcs/index.ts`) returns `null` when a pre-commit hook refuses, leaving `HEAD` stale while tests pass against uncommitted disk changes. | Fail loudly on any non-zero commit exit; never advance or claim a clean checkpoint when `git commit` failed. |
| `spend-retry-accounting` | `SpendLimit` wraps retries while `meter` runs inside them — 3 billed attempts recorded `$3` in ledger but only `$1` in `spentUsd`. | Map one budget reservation to many `attemptId`s and settle every billed attempt against `SpendLimit`; add `code_reviewer` to `REVIEWERS`; isolate per-project pricing in `src/spend/usage.ts`. |

---

## 1. Fundamental Completion Invariants & State Machine

The **Goal Coordinator** (`src/goal/`) is the sole authority over completion, aggregate budgets, cross-group integration, independent outcome verification, and delivery.

### Explicit Goal State Machine
```text
PREFLIGHT → PLANNING → PLAN_GATE → EXECUTING → INTEGRATING
          → READY_FOR_VERIFICATION → VERIFYING
             ├── (all OUT-* valid)    → VERIFIED
             │     ├── Phase 1 MVP    → HANDED_OFF   (local verified candidate handoff)
             │     └── Phase 2+ Mode B → PR_OPEN → MERGED → DELIVERED
             │     └── Phase 2+ Mode A → PR_OPEN → MERGED → POST_MERGE_VERIFYING → DELIVERED
             ├── (failed, cap left)   → REPAIR_PENDING → EXECUTING
             ├── (flaky / unresolved) → INCONCLUSIVE → WAITING_FOR_HUMAN
             └── (cap exhausted)      → WAITING_FOR_HUMAN (Phase 1) / OBSERVER (Phase 2+)

A closed, diverged or retargeted PR stays in PR_OPEN / WAITING_FOR_HUMAN: `sdd goal reopen` → PREFLIGHT

From any active state: PAUSED | WAITING_FOR_HUMAN | PAUSED_VENDOR_LIMIT |
                       BUDGET_EXCEEDED | ENVIRONMENT_FAILURE | UNKNOWN_EFFECT |
                       FAILED | CANCELLED
```

### Frozen-Candidate & Completion Predicates
1. **Freeze Before Verification — Zero Post-Freeze Commits:**
   - In coordinator-managed mode, reaching Factory **Gate 6** stops and transitions to **`READY_FOR_VERIFICATION`** (never asking a human to promote before `OUT-*` proofs exist).
   - Freezing `candidateSha` **fails** unless every prior commit succeeded and the worktree is completely clean (`git status --porcelain` empty).
   - **Zero commits after freeze:** In managed mode, PR metadata, verification attestations, and human approvals live in **`state.sqlite`** (never committed into the candidate tree or tracked `context.yaml`). Brain updates land in a **separate reviewed PR**.
2. **Whole-Goal Delivery Predicates:**
   - **Phase 1 (`HANDED_OFF`) & Mode B (Consolidated Integration PR):**
     ```ts
     const verified =
       requiredGroups.every(isIntegrated) &&
       expectedOutcomes.length > 0 &&
       expectedOutcomes.every((o) =>
         hasValidIndependentProof(o, candidateSha, specSha, verificationPlanSha),
       ) &&
       currentBaseSha === verifiedBaseSha;

     const deliverable =
       verified &&
       requiredApprovals.every((a) => isCurrentInSqlite(a, candidateSha, planRevision));
     ```
   - **Mode A (Per-Group / Stacked PRs):** Separates *per-PR merge eligibility* (group's `candidateSha` passes its bound outcomes + Code Reviewer + SQLite approvals + `currentBaseSha === groupVerifiedBaseSha`) from *whole-goal `DELIVERED`* (all required PRs `MERGED` and `POST_MERGE_VERIFYING` proves every cross-group/whole-goal `OUT-*` on the post-merge base commit).
3. **Candidate Mutation & Content-Addressed Tree-SHA Reuse Rule:** Any rebase, base-refresh, or edit that **changes the git tree SHA** (`git rev-parse <candidateSha>^{tree}`) invalidates prior proofs and **re-runs every required outcome**. Conversely, if nothing changed or a clean fast-forward/merge produces an **identical `treeSha`** (with identical pinned checker blobs, verification plan, and runtime/env digest), passing deterministic proofs are **reused from `state.sqlite` at `$0.00` compute** instead of redundantly re-running tests across stages or post-merge.

---

## 2. Core Architectural Principles

1. **Single Coordinator Authority; Execution Engines Underneath:** Existing `sdd-full` (`src/factory/state-machine.ts`) and `direct-fix` (`src/fix.ts`) act as Execution Engines; parallelism and spikes are DAG composition patterns.
2. **Independent Outcome Fidelity, Not Mere Coverage:** Structured user assertions, thresholds, units, populations, and fixture constraints are inherited mechanically into `verification_plan.yaml`. Every proof runs in a **fresh detached worktree at `candidateSha`** using pinned checker blobs and structured reporter outputs. Worker-written tests are supporting evidence only.
3. **Honest Isolation Boundaries:** Bare `host-unrestricted` execution is explicitly labeled **trusted-local admission control** (not a malicious-code sandbox). Sensitive credentials require **`contained`** mode (`src/sandbox/runner.ts`), and **all external writes are prohibited in MVP**.
4. **Managed Pre-Merge Cross-Vendor Code Review:** Every code-editing dispatch — including **all** code repairs (`wave`, `Stage 5`, `runtime_verify`) — runs through **`runManagedEdit()`** in an isolated task worktree → mechanical guards → cross-vendor `readonly` Code Reviewer → exact-tree merge.
5. **Blast-Radius Gating (`UndoCostTier`):** `NO_UNDO` (migrations, deletions, external writes) is a **permanently closed lane** requiring human sign-off regardless of model confidence; open lanes weigh deterministic results → run trajectory → historical revert rate → model self-assessment last.
6. **Adopt-Open-Source-Before-Build (Phase 2):** Architect evaluates mature OSS tools before proposing custom code, verified for registry identity, publisher, tarball hash, license, transitive lockfile diff, and install scripts, batched into one required human sign-off gate.
7. **Human-Approved Continuous Learning & Cost-Per-Delivered-Outcome:** Post-run learnings (`PostRunProposalBundle`) — including `.sdd/brain/` hints (separate reviewed PR), script/skill promotions, subtractive cleanups, and redacted `sdd evolve` briefs — **always** require per-item human **Approve / Edit / Reject**, with repo-scoped `rejected_proposals` suppression and `$0.00` skip on clean runs.

---

## 3. Structured Outcome Fidelity & Independent Proof Contract

### 3.1 Two-Layer Outcome Contract
- **Layer 1 — Immutable Outcome Intents (`.sdd/goals/<id>/goal.yaml`):**
  - Rejects empty `expected_outcomes[]`. Each `OUT-*` specifies `description`, `verification_kind` (`command | test | qa_browser | data_reconcile | metric | human_signoff`), and structured mechanical constraints (`assertions[]`, `metric`, `threshold`, `unit`, `population`, `fixture_constraints`, `min_tests_executed >= 1`).
- **Layer 2 — Pinned Verification Plan (`.sdd/goals/<id>/verification_plan.yaml`):**
  - **Phase 1:** Human-authored or human-approved executable verification bindings directly.
  - **Phase 2+:** Architect proposes bindings inheriting every structured constraint mechanically; any non-mechanical semantic translation **always requires human approval**.
  - **Immutable After Approval:** No agent may remove an `OUT-*`, lower a threshold, skip assertions, or convert an automated check to `human_signoff`.

### 3.2 Definition of a Valid Independent Proof (`src/goal/verification.ts`)
A proof for `OUT-*` on `candidateSha` is valid **if and only if ALL hold**:
1. **Fresh Detached Checkout:** Executed in a clean detached git worktree checked out at exact `candidateSha`.
2. **Allowlisted Environment:** Runs with an explicit allowlisted env (never ambient `process.env` or copied `.env`).
3. **Pinned Checkers & Runner Config:** Checker scripts, test runner command, and test configuration are **restored from git blobs / hashes pinned at plan approval** — never read from the candidate's mutable `.sdd/tools.yaml` or test configs.
4. **Structured Reporter Output & Exact Test IDs:** Names exact test IDs/targets and parses a **structured reporter artifact** (JSON / JUnit / TAP file written outside stdout truncation).
5. **Strict Pass Criteria:** Exit code `0` AND `executed >= min_tests_executed` (`>= 1`) AND `failed === 0` AND `skipped === 0` (for required IDs) AND all structured thresholds met. Unresolved flakes transition to **`INCONCLUSIVE`**, never `VERIFIED`.
6. **Worker-Written Tests Are Supporting Evidence Only:** Worker-authored tests cannot serve as the sole proof of an `OUT-*` unless explicitly promoted and pinned by a human at Plan Gate.
7. **Content-Addressed Tree-SHA Proof Cache:** Every passing deterministic proof is indexed in `state.sqlite` by `sha256({ outcomeId, treeSha, checkerBlobsSha, verificationPlanSha, allowlistedEnvDigest })`. Identical `treeSha` reuses the proof across stages and clean merges at `$0.00`; any 1-byte tree/checker/plan/runtime change forces a fresh run. Outcomes marked `cacheable_by_tree: false` or `--no-proof-cache` always execute fresh.

---

## 4. Exclusive Coordinator Store, Effect Classification & Crash Recovery

- **Exclusive Ownership & Stable `goalRunId`:** One coordinator process owns `(project, goalId)` via an atomic PID + process-start-time lease in `<resolveRepoStateDir>/goals/<project>/<id>/state.sqlite`. `goalRunId` is persisted and never overwritten by `Date.now()`.
- **Two-Class Effect Reconciliation:**
  - **Queryable effects** (Git commits/branches, PR state, evidence): reconcile deterministically against reality (`UNKNOWN_EFFECT` only if provider state genuinely cannot be resolved).
  - **Unqueryable paid effects** (ephemeral LLM CLI calls): verify process-group tree is dead, charge full worst-case reservation, mark `abandoned`, and redispatch cleanly within budget.
- **Hold-Back Disabled in Coordinator Worktrees:** Turn off `holdBackUserFiles` inside coordinator-owned worktrees; quarantine dirty crash files, then reset to the last checkpoint commit (`quarantineAndResetCoordinatorWorktree()`). What is staged, on disk, new, and ignored but in the way are patches of their own in `quarantine/` (`resume-…-staged-…`, `-worktree-…`, `-untracked-…`, `-ignored-…`), made in the same way as after an interrupted merge (`src/factory/leftovers.ts`, see "Crashes" below).
- **Durable Task Worktrees:** Store managed task worktrees under `resolveWorktreesDir()` so startup recovery finds finished unmerged work. Preserve completed sibling worktrees when one task fails.
- **Persistent Allowances:** `repairsUsed` and `baseRefreshesUsed` persist in `state.sqlite` across plan revisions.

---

## 5. Managed Edit Seam (`runManagedEdit`) & `orchestrator.ts` Integration

1. **`runManagedEdit()` for Every Code-Editing Dispatch:** Every task implementation and every code repair (`wave`, `Stage 5`, `runtime_verify`) executes in a durable task worktree:
   - Compute `reviewedTreeSha` via temporary `GIT_INDEX_FILE` + `git write-tree` (committed + dirty + untracked). Empty diff → `no-change`.
   - Audit `base..reviewedTreeSha` against `output_paths`, secret scanner, diff budget, and immutable protected paths (`.sdd/{config.yaml,constitution.md,goals,prs,tools.yaml}`, `.claude/`, `.mcp.json`, pinned checkers). Never read approvals from the git tree.
   - Run mandatory pre-merge cross-vendor `readonly` Code Reviewer using `src/factory/review-rules.ts`. Findings charge the single persistent SQLite `repairsUsed` cap (escalating to human in Phase 1, Observer/Architect in Phase 2+).
   - Merge exact `reviewedTreeSha` into the group branch.
   - From before the builder starts until the merge, nobody but the Factory may change `context.yaml` and `spec.md` in the coordinator's folder (`assertRecords()` compares their SHA-256). They are looked at after every builder, reviewer and test run and before the Factory writes or commits anything itself. When they were changed, the goal waits for a person (`merge-refused`), nothing is committed, and the paid edit is kept. The same holds for every other agent that only reads or verifies. Once an initiative is planned, no checkpoint of `sdd-full` takes a changed `spec.md` along.
2. **`decorateDriver` Hook:** Applied to the raw driver inside `limitDriver` to attach `attemptId`s, resource leases, and process-group PID tracking without bypassing `SpendLimit`, backpressure, test gate, model checks, or doubt critic.

---

## 6. Per-Role Models & Strict Cross-Vendor Enforcement

- Separate `GOAL_ROLES` registry in `src/models.ts` (never mutating `FACTORY_ROLES` or compiled product role tables).
- Resolve exact executed model identity *after* aliases, `latest:`, presets, and env overrides; map to canonical model vendor (`anthropic | openai | google | meta | deepseek | qwen | mistral | ... | unknown`).
- Default `policy.cross_vendor_review = "enforce"` with one explicit audited opt-out (`--allow-same-vendor-review`).

---

## 7. Resource Governor: One Heavy Slot, or Several in a Queue

- **Slots (`src/factory/resource-governor.ts`):** Every worker that may write takes a heavy slot of the computer from `<resolveGlobalStateDir()>/resource-governor/governor.sqlite`, whichever goal or repository it works for. By default there is one. A goal that builds groups at the same time (§8) asks for as many slots as groups.
- **In order:** Who finds no free slot gets a ticket in `heavy_waiters`, and the first in the queue is served first. Waiters whose program is gone are removed. A wait never times out into a cleanup, and ends when its `AbortSignal` does.
- **More than one:** The first slot keeps the memory rule it always had. Each further one also needs normal memory pressure, a load below the number of cores, and free disk space for all lanes together.
- **Who holds a slot:** The coordinator and the worker process are both written down with their start times (read in UTC). A slot is free again only when both are gone, the worker's process group included. The coordinator holds no slot of its own, so two goals cannot block each other. An SDD run inside a worker shares the slot of that worker (`SDD_HEAVY_LEASE_ID`).
- Accurate zero-dependency telemetry: dynamic `vm_stat` page size + macOS memory pressure/swap trends; Linux `MemAvailable` + cgroup v2 ceilings; sampled CPU + `loadavg`; `5 GB` free-disk floor; process-group leader spawning (`onSpawn`) + `(pid, startTime, command)` identity checks.

---

## 8. Implementation Roadmap & Phase 1 File Map

### Phase 1 — Resumable Single-Group Core & Independent Verification
- **New Files (6):** `src/goal/{spec,store,coordinator,verification,engines/factory}.ts`, `src/factory/resource-governor.ts`
- **Targeted In-Place Edits:** `src/factory/{orchestrator,worktree,user-changes,scope-guard,watchdog,drivers/index,vcs/index,problems,decision-guard}.ts`, `src/tools-runner.ts`, `src/spend/{limit,meter,ledger,usage}.ts`, `src/models.ts`, `src/cli.ts` (`sdd goal init | plan | run | resume | status | approve`)
- **Phase 1 Exit Criterion:** Crash at every external-effect boundary and resume without repeating any completed paid call, without under-counting any interrupted paid call, and without losing repair limits; prove Factory `DONE` / Gate 6 cannot reach `VERIFIED → HANDED_OFF` when any required outcome is missing, skipped, 0-test, flaky (`INCONCLUSIVE`), weakened, tampered with, or stale against `candidateSha` / `baseSha`, while identical `treeSha` reuses proofs cleanly.

### Phase 2A — Implemented (Draft-Only Architect, Serial Multi-Group DAG, `direct-fix`, Mode B Delivery & Pure Context-Graph)
- **New Files (6):** `src/goal/{metered-driver,plan,plan-report,architect,delivery,engines/direct-fix}.ts`
- **Key Shipped Contracts:**
  - `PRAGMA user_version = 4` SQLite migrations. Version 2: `goal_groups`, `plan_approvals`, `settled_findings`, `group_id`-namespaced `pending_edits`, `initiative_id`-tracked `effects`, persisted `delivery_phase` independent of error status. Version 3: `explicit_budget_cap_usd`, `pr_remote`, `refresh_intent_json`, `active_repair_json`, `has_ever_had_plan`, `post_merge_tree_sha`; `binding_json` of approvals; `base_sha` and `verification_plan_json` of plan approvals. Version 4: the table `provisional_findings`, `superseded_pr_ids_json` of runs and `artifact_digests_json` of groups.
  - Replan-safe aggregate goal budget via `createGoalMeteredDriver()` (zero cent-floor bypass). Since version 6 of the database, `reserveEffect()` and `computeSettledLimitForInitiative()` decide what a call may use.
  - Draft-only Architect (`<stateDir>/drafts/`) with pure zero-write `collectBuiltinContextGraph()` on detached `baseSha`, `$0` baseline probe inside `sdd goal approve --gate gate_plan` (catching vacuous already-green checks & broken baselines), atomic promotion, and exact `gate_oss_adoption` dependency guardrails. See the contracts below.
  - Managed `direct-fix` engine (`runManagedDirectFixGroup`) with immutable `approvedOutputPaths` across edits & repairs, worktree-private local excludes, pre-merge `cumulativeDiffBudget` + `gate_group_oversize`, fresh `direct-fix` whole-goal outcome repairs within the approved `output_paths` (never reopening completed groups), and SQLite `settled_findings` injected only to builders.
  - Dedicated zero-commit Mode B PR publish-and-observe (`src/goal/delivery.ts`, verifying exact `headRefOid === candidateSha`, host and repository, target branch and provider), merge-only base-refresh (`git merge-tree --write-tree`), post-merge `human_signoff` carryover on identical `treeSha`, and early delivery-phase dispatch.
  - Contracts of the coordinator (`src/goal/coordinator.ts`), each kept by `tests/goal-phase2a-wave5b-e2e.test.ts` and `tests/goal-phase2a-wave7b-e2e.test.ts`:

    | Contract | What holds |
    |---|---|
    | Plan gate | A pending draft stops the goal first, whatever is approved already. A goal that ever had a plan stops at `PLAN_GATE` when its `plan.yaml` is gone; it never runs as a single group. |
    | Manual plans | `sdd goal approve --gate gate_plan` approves the Architect's draft or an edited `plan.yaml`, with the same baseline probe and pin check. The pins are compared with the plan that was approved last, so deleting `verification_plan.yaml` changes nothing. Every required test ID has to run on the base. An approved plan that is put back gets its old revision and approvals back. |
    | Checker promotion | New checkers are committed to the goal branch before anything is approved. Each of them has to be in `HEAD` with exactly the approved content (SHA-256). One that git ignores, or that a hook or filter changes, is refused. The project's `pre-commit` hook runs before this commit and may refuse it, but it cannot lead it to another branch. Then the draft stays, nothing is recorded, and approving again tries once more. |
    | Dependencies | Every edit gets the approved proposals (package, version, ecosystem), and without `gate_oss_adoption` an empty list. `--allow-manifests` can only narrow this down to named files. `package-lock.json` is read entry by entry: only what an approved package needs, from the npm registry or one the lockfile used before. Other lockfiles have no parser and are refused, unless a person approved their exact content (see `--allow-lockfile-hash` in Phase 2B). A manifest or lockfile is never a new checker. |
    | Repairs | A repair is saved (`active_repair_json`) before it starts and uses up one of `max_task_repairs` once. A crash, an oversize, budget, vendor or environment pause takes the same one up again. It is saved with its plan revision and `execution_plan_sha`, and ends when it succeeds, when its result is refused, or when the plan changes, also back to an older one. Its scope is the `output_paths` of the groups that cover the failed outcomes. When one of the outcomes has none, the goal waits for a person. |
    | Groups | The hash covers the artifact `ref`s, what is in those artifacts, and the definitions of the outcomes. The base of the size limit and the used repairs survive a pause. Only `artifact` dependencies make a later group run again. |
    | Artifacts | A `ref` that is a file or folder is identified by its git object, any other `ref` by the files in the `output_paths` of the group that makes it. When a later commit changes one, the groups that build on it run again. What a group itself changes in an artifact is not such a change. A name for a group without `output_paths` cannot be compared. |
    | Findings | What a review settled is saved at once in `provisional_findings`. It moves to `settled_findings`, which later builders are told about, in the transaction that completes its group. Findings of a group that failed or was planned again stay provisional. |
    | Budget | `--max-cost` stays in force on every resume until another one is given; `goal.yaml` can only lower a limit. It is checked right before an agent is paid, so verifying, handing over and delivering a finished candidate work at any spend. |
    | Base refresh | A clean `git merge-tree` probe and `refresh_intent_json` come before `git merge`, so a crash in between counts once. Conflicts and git errors use up no refresh. A base that a person merged into the goal branch is taken as it is. |
    | `gate_open_pr` | Bound to provider, repository, target branch and remote besides the candidate. A repository is `host/path`, and every push URL of the remote (`pushurl`, `pushInsteadOf`) has to be the one it reads from. No option skips this gate; `requireHumanHandoff: false` is about `gate_6_promote` only. A delivery that was interrupted before it published checks both again. The destination is saved with the run; other `--provider` or `--remote` values are refused. |
    | After the merge | `merged_sha` and `post_merge_verifying` are saved before the check, for pull requests and for local merges. Whatever its verdict, the goal is not built again, and `post_merge_tree_sha` makes `sdd goal status` show the proofs of the merged tree. A candidate that is in the target branch counts as merged, also when its PR was closed, retargeted or got other commits. |
    | `sdd goal reopen <id>` | The way out of a closed, diverged or retargeted PR: back to `PREFLIGHT` with the verified candidate. `--provider` and `--remote` choose another destination, which needs a new `gate_open_pr`. The old PR is kept in `superseded_pr_ids_json` and never used again. Refused once the candidate is merged, and when the provider does not answer: a squash merge shows nowhere else. |
    | Switches of `sdd goal` | `--allow-pin-update`, `--ack-baseline-pass` and the others take no value, `=true` or `=false`. Anything else is an error, also an empty value. |
    | Owner lock | `run`, `plan`, `approve` and `reopen` take it before they read the goal's files. |

  - `sdd goal plan --architect` prints the check commands, the estimated cost of each group and the proposed dependencies (`src/goal/plan-report.ts`), because approving the plan runs those commands.
  - Separate `.sdd/brain/` store intentionally deferred in favor of pure `baseSha` Context-Graph + `.sdd/constitution.md` + durable SQLite `settled_findings`.

### Phases 2B → 4
- **Phase 2B:** Slice 1 is implemented, kept by `tests/goal-phase2b-slice1.test.ts`, and so is slice 2 (groups at the same time), kept by `tests/goal-phase2b-slice2-*.test.ts`. The other items are planned.
  - **Architect Intent Restatement (implemented):** `plan.yaml` can have `intent_restatement` and `assumptions_and_unknowns`. The Architect is asked for both, and `sdd goal plan --architect` prints them first (`src/goal/plan-report.ts`), so a misunderstood goal is caught before `gate_plan`. They stay optional: plans without them are valid and keep their hash.
  - **Product Truth Map (implemented for the Architect, builders and reviewers):** An optional, committed `.sdd/truth-map.md` says which screens, routes and data sources are authoritative and which source wins. The Architect gets its text from the base commit, at most 16 KB of it, and the path; every worker of a group gets the path in its `pointers`. A symlink stops the goal before an agent starts (`src/goal/truth-map.ts`). No agent can create, change or delete it, like `.sdd/constitution.md`. Still planned: Service Harness and QA/reconcile bindings.
  - **Lockfiles without a parser (implemented):** `sdd goal approve --gate gate_oss_adoption --allow-lockfile-hash bun.lock=<sha256>,app/uv.lock=<sha256>` lets in exactly the content a person reviewed. Paths count from the top of the repository. The refusal of an unapproved lockfile names its path and SHA-256. A hash does not extend `--allow-manifests`: when that is given, it has to name the lockfile too, or the approval is refused. The hashes are in `binding_json` of the approval (database version 5), and the newest approval replaces the ones before it. It is about lockfiles only: changes of `pyproject.toml`, `Cargo.toml`, `go.mod`, `Gemfile` and `Pipfile` are still refused.
  - **Groups at the same time (implemented):** Independent `direct-fix` groups can be built side by side, each in a lane: a folder and a branch of its own. The coordinator (`src/goal/coordinator.ts`) decides when, and `src/goal/lanes.ts` has what lanes do with git.

    | Part | What holds |
    |---|---|
    | How many | `--max-parallel <n>` wins, and is kept for the run (`max_parallel_groups`). Without it `policy.max_parallel_groups` of `goal.yaml` counts, and without that it is 1. `factory.max_parallel_workers` is about something else. With 1, or when nothing can run next to a group, the group is built in the goal's own worktree as in Phase 2A. |
    | Which ones | `nextBatch()` takes the next groups in the order of the plan, as long as it is certain that they do not depend on each other, write the same files, or write what another one reads. What a group reads is a `ref` that is a file or folder in the commit the batch starts from, and for any other `ref` all `output_paths` of the group that makes it, exactly as for the hash of the artifact (`refExistsInCommit()`). `sdd-full` groups, `NO_UNDO` groups, manifests, lockfiles and `output_paths` that can match a protected file (`.claude/`, `.mcp.json`, `.sdd/`) never run next to anything. |
    | Lanes | Branch `goal-groups/<goal>/<group>-<hash>`, folder `<worktrees>/goal-groups/<run>/<group>-<hash>`. Both are saved with the group before they are made. They are made and removed under `git-worktree.lock`. A paused group goes on in its lane, also with `--max-parallel 1`. The goal's branch is never merged into a lane, so size limits and paid edits that wait for a person stay valid. The branch of a lane goes on only by checkpoints, which have nothing but the group's own records, and by merges of edits whose review has passed (`src/goal/branch-head.ts`). Each such step is saved in `pending_edits` before git makes it, with the commit it starts from and the exact tree, and `head_sha` of the group moves with it. Who a commit says it is from does not count. Before an edit starts, before it is merged and after it, the branch has to be exactly where it was saved. When it is not, for example because a hook committed something after a merge, nobody reviewed that: the goal waits for a person before anything goes on, and the paid edit is kept. The folder also has to be on its own branch (`assertOnBranch()`), because another branch can be at the same commit; the same is asked of the goal's folder before every commit, merge and reset there. The `spec.md` of a group is written by its first checkpoint only. It and `context.yaml` must not change while an edit is built and reviewed (see `runManagedEdit`). A checkpoint is made without the project's hooks (`commitCheckpoint()`): `git write-tree` and `git commit-tree`, and then `git update-ref` moves the expected branch by its name and only from the commit that was looked at. So nothing that switches the folder meanwhile can lead it to another branch. Its tree is made from what is on disk, with a temporary index. When the index of the folder has something else, for example a record that somebody staged and hid with `--assume-unchanged`, the checkpoint is refused, and so is one in which `context.yaml` or `spec.md` would not be as they are on disk (only line ends may differ). The Factory looks at the staged records too, whenever it looks at those on disk. A checkpoint that fails does not touch the index, so what is staged there stays. After one that was made, the index gets exactly the files that were committed. Before a finished lane is merged, and before any lane is removed, its folder has to be a worktree of this repository (its `.git` file and the entry in the repository name each other), on its own branch and without merge conflicts, or the goal waits for a person and the folder stays. What is in the folder and in no commit is saved in `quarantine/` first (`lane-…`). After that everything is looked at again, because whoever was told about it can have used the folder. Only `git worktree remove` without `--force` removes it, and when git refuses, it stays. A lane with another git repository anywhere in it, also in a folder that git ignores, or with commits after its merge, is not removed. Other files that git ignores go with the lane. A folder without its `.git` file is not made again either, unless it is empty. When what the group builds on has changed, the lane is removed and the group begins again. |
    | Another plan | A paused group that is still the same goes on under a new plan revision. Its lane, its provisional findings and its paid `pending_edits` move there in one transaction (`adoptGroupToRevision()`), so nothing is paid again. That is also so when an earlier plan is put back: the row that the group left behind there does not count, but the one that has its work. Neither does a finished group whose commit the goal's branch was taken back from. Approvals do not move: `gate_group_oversize` has to be approved for the new revision. |
    | One lane stops | The others start no further call. Calls that run go on to their end, so what they cost is known, and only then is anything merged, saved for the run or closed. The goal reports one reason, in this order: `UNKNOWN_EFFECT`, `ENVIRONMENT_FAILURE`, `BUDGET_EXCEEDED`, `PAUSED_VENDOR_LIMIT`, `WAITING_FOR_HUMAN`, `FAILED`. |
    | Merging | In the order of the plan, up to the first group that is not finished. A finished one behind it stays `executed` and is merged by a later run at no cost. Each gets a merge commit with two parents. `git merge-tree -X no-renames` makes the tree. Before that every file between the group's base and its head is looked at, and after it every file that the merge changes, whoever committed it. Refused are protected files (`.sdd/constitution.md`, `.sdd/truth-map.md`, `.sdd/config.yaml`, `.sdd/tools.yaml`, `.sdd/goals/`, `.sdd/prs/`, `.claude/`, `.mcp.json`, pinned checkers), also in capitals or in other letters that macOS takes for the same (`foldProtectedPath()`), symlinks (mode `120000`), submodules (mode `160000`), every other file in a `.sdd` folder at any depth, manifests and lockfiles, and files outside the group's `output_paths`. That holds also when a wildcard of the `output_paths` matches such a file, or when its package was approved: a group that changes a manifest names it, and is built alone. The only exceptions are the records of this very group (`context.yaml` and `spec.md` of its initiative, its audit trail) and the shared `resolved-issues.jsonl`. The merge is also refused when it would change a file in another way than the group did, or change what the group builds on. After a conflict or a refusal both branches are as they were, and the goal waits for a person. One who merged the group by hand only has to resume. |
    | Crashes | `integration_intent_json` is saved before the branch moves. The next run looks at it before it looks at the worktree, because between `git update-ref` and `git reset --hard` all files of the group look changed. A merge that was made is finished, one that was not is made again. The folder is only reset without a word when its index and its files are both exactly as before the merge, or left alone when both are exactly the merge. In any other state what is staged, what is on disk and what git does not track are saved first, as patches of their own in `quarantine/` (`integration-recovery-staged-…`, `-worktree-…`, `-untracked-…`), each of which applies to the merge by itself. They have the very bytes that were on disk, without what `.gitattributes` would convert. A file counts as changed when its bytes are neither those of the commit nor what git writes for it, also when `git diff` says nothing, for example about line ends with `text eol=lf`. Files that git ignores and that the merge would write over are kept too (`-ignored-…`), also in a folder that took the place of a file, and also when nothing crashed (`integration-ignored-…`). Another git repository in such a place cannot be kept in a patch, so a person has to move it away. A folder that was replaced by a symlink counts as deleted, and only the symlink is kept: nothing behind it is read. While the index has merge conflicts nothing is saved or reset, on any resume and in lanes too: it is the only place that has their sides, so a person has to end the merge first. After the patches were written, the branch, its commit, the conflicts and all files are looked at once more. When anything is different, nothing is reset, and the next run saves that too. Inside a lane, or in the goal's own folder, a kill right after git merged a reviewed edit is recognised by what was saved before: the merge has to have exactly the reviewed tree as its second parent and to change exactly the same files. The edit is not built again then. When the branch is anywhere else, a person has to look and nothing is changed. |
    | Findings | Every builder, in a lane, in the goal's own folder or in a repair, is told what was settled in exactly those builds that are part of the commit it goes on from. A finding is saved with the commit that its build has on the goal's branch (`integrated_sha`, or else `head_sha` of the group), and only completed groups whose commit is an ancestor in git count (`listSettledFindingsByBuildShas()`). So nobody is told what others settled meanwhile, what a newer build of the same group settled, or what was settled in a build that the branch was taken back from, also when the same group is built again in the same initiative. |
    | Tests of the combination | Groups that came together without having seen each other are tested with the project's `test_runner`, before anything is built on them and before the goal can be verified. That this test is owed is saved in `pending_combination_json` together with the merge. It holds for every later plan, whatever its order, and only a pass on exactly the files (`passedTreeSha`) of the candidate settles it. A goal from before this was written down owes it after the upgrade (`migratedNeedsCheck`), also when it was verified or handed over already. Such a goal is recognised by a group with `integrated_sha` and an empty `pending_combination_json`; this version always writes at least a mark there. Nothing is handed over or published before it is settled (`settleCombination()`). When the goal is being delivered, the test runs on the candidate before a pull request is published and while it is open, and on the merged commit before the goal is `DELIVERED`, there also when only the merge made other files of it. It starts no agent and no repair: a failure is `tests-failed`, and the phase of the delivery stays. When the branch changes, by another group, a repair, a base refresh or a person, the tests run again. They run in a detached checkout of the candidate, for at most 10 minutes. No git hook of the project runs when that is made, and it has all files also when the person works with a sparse checkout. When a file of the candidate is missing there all the same, the goal ends with `ENVIRONMENT_FAILURE`: without `.sdd/tools.yaml` nobody can say that there is no `test_runner`. `worktree_setup` and `test_runner` are those of the `.sdd/tools.yaml` in that checkout, whatever the goal's folder has, and get an allowlisted environment there. Before the setup, after it and after the tests, `HEAD`, its tree and every file that git tracks have to be exactly those of the candidate, or the result does not count and the goal waits for a person. The files are compared byte by byte, with their permissions and kind, with what git had checked out: `.gitattributes` can hide changed line ends from `git diff`. A failure uses up one repair (`max_task_repairs`), limited to the `output_paths` of these groups, and the tests have to pass after it. Groups that have passed together are not among them when the next ones come in. Without a `test_runner` in the candidate the goal says so and relies on its outcomes. |
    | A branch that moved | When the goal's branch is not at the finished candidate any more, by a person or by a base refresh, the groups are looked at again before anything is verified. A group whose artifacts changed is built again; the others are reused at no cost. |

    What this is built on:

    | Part | What holds |
    |---|---|
    | Slot, then money | A call takes its heavy slot first and sets money aside after that. A goal that is killed or stopped while a call waits for its slot pays nothing for it. |
    | `reserveEffect` | Reads what is left and writes the reservation in one transaction. Each group that is being built gets an equal share of what is left. `exceeded` counts only calls that are over, abandoned ones included. When only running calls are in the way it is `wait`: the call gives its slot back and asks again when one of them ends. A call that needs more than its share gets it when no other call has money set aside. A tool that stops at a cost limit (`claude-cli`) can go a little over it. So while several groups are being built, or another call still has money set aside (`activeLanes > 1 \|\| pendingUsd > 0`), it is told 90% of what is reserved for this very call, however much that is. The second condition is for a call that starts next to a running one after the other groups have ended. A call that is alone is told all that is reserved (`provider_cap_usd` of the effect), so until it is over every other call gets `wait`. Calls that say that they share the money (`sharesLimitWith`) get the 90% from the first one on, and run side by side. For tools without such a limit their expensive case is set aside. |
    | Limit of a group | `computeSettledLimitForInitiative()` leaves out what the running calls of other groups have set aside, because Factory gets this limit once and keeps it. |
    | Workers | The slot and the effect both know the worker process, so the slot stays taken while it lives. Not in a container, which does not see the slots of the computer. |
    | Stopping | After its `AbortSignal` a group starts no further call. Calls that run go on to their end. |
    | Group states | `executed` is a group that is finished on its own branch; its findings stay provisional. `completeIntegratedGroup()` saves `completed`, `integrated_sha`, the end of `integration_intent_json` and the settled findings together. `worktree_dir` and `branch_name` stay until they are cleared. |
    | Run logs | Before each checkpoint of a `direct-fix` group, `.sdd/audit/factory-runs.tsv`, `.sdd/spend.tsv` and `factory-runs.tsv` go back to how git has them in the group's base, so groups do not conflict over them. Logs that git does not track stay. |

  - **Mode A Stacked / Per-Group PRs:** Per-group PR publish/observe, per-PR merge eligibility separate from whole-goal `DELIVERED`, and post-merge whole-goal verification on the merged base commit.
  - **Group Observer, Specialists, Service Harness & Steering:** Group Observer (`fast_path | adaptive | every_step`), Specialist spawning, Service Harness for runtime/UI checks, Mid-Run Steering, automated `conflict_resolver`, closed read-only Code Nodes, and isolated `poc` engine.
  - **Eval Fixture Hygiene (implemented):** `sdd evolve ab` warns when the task of a fixture tells the agent that it is being tested (`A/B test`, `benchmark`, `eval`, `score this`, `candidate skill`), in its events and as `fixtureLintWarnings` in the report. It is a warning only.
- **Phase 3:**
  - **Root-Cause Fingerprinting & Escalation Dossier:** Typed `fingerprintRootCause()`, combined Escalation Dossier, and optional fix-level attribution (`preventableAt`) on settled findings & failures.
  - **Evidence & Live UI:** Two-pass at-most-once video capture + `qa-evidence.ts` isolation/quota/crash fixes, durable SQLite Factory UI + live SSE overlay.
  - **Scorecard & ROI / Ablation Audits (`scorecard.ts`):** **Cost Per Delivered Outcome**, low-ROI checker/role/skill spend audit (flagging checks burning tokens without catching defects), and model-upgrade ablation suggestions (auto-queueing `sdd evolve ab --ablate` on oldest/heaviest skills whenever `src/latest-models.ts` / `sdd models` bumps a default model).
  - **Goal-State Friction Miner (`state.sqlite` → `sdd evolve`):** Mine recurring human corrections across goals (manual `plan.yaml` edits, `gate_plan` rejections/pin overrides, `sdd goal reopen`, `gate_group_oversize`, post-merge failures, failed `provisional_findings`) gated by a **2-occurrence threshold**, a **3-part acceptance filter** (*matters in 6 months + changes next run + maps to an existing guard/skill*), strict **untrusted-data prompt-injection isolation**, and a **silent `$0` no-op** when empty.
- **Phase 4:**
  - **Containment & External Resolvers:** `contained` (Docker/Podman isolation) & `RemoteNodeTarget`, operator-approved extensible Environment Resolvers (DBs, social networks, APIs, cloud/K8s), and optional event-driven webhook/event wakeup calling `sdd goal resume <id>` on PR merge/close (`$0` idle polling).
  - **Optional Approval TTL:** Configurable `expires_at` TTL on `gate_open_pr` and `NO_UNDO` approvals in `state.sqlite` so stale unexecuted approvals expire fail-closed.
  - **Hard-Over-Soft Continuous Learning (`PostRunProposalBundle` & `sdd evolve`):** Enforce a **5-level fix ladder** — *(1) remove step / schema constraint → (2) hard deterministic guard/gate → (3) automated checker/eval → (4) single skill line → (5) `.sdd/constitution.md`* — requiring justification for why the level above cannot work plus an explicit **zero-sum deletion target** whenever adding skill lines; ROI-gated Brain FTS/PoC cache and redacted `sdd evolve` feedback loop.
