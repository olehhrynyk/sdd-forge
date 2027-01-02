# Goal & Outcome-Driven Development — Implementation RFC (v4.1)

> **Status:** Step 0 prerequisite fixes, **Phase 1**, and **Phase 2A** implemented & verified (`PRAGMA user_version = 4` SQLite store, draft-only Architect + serial DAG, `direct-fix` engine, frozen-candidate Mode B PR delivery + merge-only base-refresh, pure `baseSha` Context-Graph, and SQLite cross-group settled findings). Slices 1 to 4 of **Phase 2B** are implemented as well (`PRAGMA user_version = 8`): intent restatement and truth map, independent groups that are built at the same time (`--max-parallel`, default 1), a pull request for each group (`--delivery mode_a_prs`), and the service harness, group observer, `sdd goal steer` and bounded `conflict_resolver`. Slice 5 of Phase 2B (artifact groups, specialist lenses) and all four slices of **Phase 3** (`PRAGMA user_version = 9`: root causes and `sdd goal dossier`; recordings of failed browser checks and `--stop-at`; receipts of test runs and goals in `sdd factory ui`; `sdd goal scorecard`, `digest` and `mine`) are implemented too. All five slices of **Phase 4** (`PRAGMA user_version = 10`) are implemented: approvals that end, the fix ladder of `sdd evolve`, limits and a wakeup for goals that nobody watches, everything in containers, and external resolvers with containers on another computer (`RemoteNodeTarget`).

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
(Mode B; in Mode A each group has a delivery phase of its own, see §8, and `reopen --group` is about one group)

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
3. **Honest Isolation Boundaries:** Bare `host-unrestricted` execution is explicitly labeled **trusted-local admission control** (not a malicious-code sandbox). Sensitive credentials require **`contained`** mode (`src/sandbox/contained.ts`; Phase 4, Slice 4 below says what it holds back and what not), and **all external writes are prohibited in MVP**.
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
1. **Fresh Detached Checkout:** Executed in a clean detached git worktree checked out at exact `candidateSha`. It is made without the hooks of the project and with all files, also when the person works with a sparse checkout.
2. **Allowlisted Environment:** Runs with an explicit allowlisted env (never ambient `process.env` or copied `.env`).
3. **Pinned Checkers & Runner Config:** Checker scripts, test runner command, and test configuration are **restored from git blobs / hashes pinned at plan approval** — never read from the candidate's mutable `.sdd/tools.yaml` or test configs.
4. **Structured Reporter Output & Exact Test IDs:** Names exact test IDs/targets and parses a **structured reporter artifact** (JSON / JUnit / TAP file written outside stdout truncation).
5. **Strict Pass Criteria:** Exit code `0` AND `executed >= min_tests_executed` (`>= 1`) AND `failed === 0` AND `skipped === 0` (for required IDs) AND all structured thresholds met. Unresolved flakes transition to **`INCONCLUSIVE`**, never `VERIFIED`.
6. **Worker-Written Tests Are Supporting Evidence Only:** Worker-authored tests cannot serve as the sole proof of an `OUT-*` unless explicitly promoted and pinned by a human at Plan Gate.
7. **Content-Addressed Tree-SHA Proof Cache:** Every passing deterministic proof is indexed in `state.sqlite` by `sha256({ outcomeId, treeSha, checkerBlobsSha, verificationPlanSha, allowlistedEnvDigest })`. Identical `treeSha` reuses the proof across stages and clean merges at `$0.00`; any 1-byte tree/checker/plan/runtime change forces a fresh run. Outcomes marked `cacheable_by_tree: false` or `--no-proof-cache` always execute fresh, and so do those with a `service_harness` unless their binding says `cacheable_by_tree: true`.

---

## 4. Exclusive Coordinator Store, Effect Classification & Crash Recovery

- **Exclusive Ownership & Stable `goalRunId`:** One coordinator process owns `(project, goalId)` via an atomic PID + process-start-time lease in `<resolveRepoStateDir>/goals/<project>/<id>/state.sqlite`. `goalRunId` is persisted and never overwritten by `Date.now()`.
- **Two-Class Effect Reconciliation:**
  - **Queryable effects** (Git commits/branches, PR state, evidence): reconcile deterministically against reality (`UNKNOWN_EFFECT` only if provider state genuinely cannot be resolved).
  - **Unqueryable paid effects** (ephemeral LLM CLI calls): verify process-group tree is dead, charge full worst-case reservation, mark `abandoned`, and redispatch cleanly within budget.
- **Hold-Back Disabled in Coordinator Worktrees:** Turn off `holdBackUserFiles` inside coordinator-owned worktrees; quarantine dirty crash files, then reset to the last checkpoint commit (`quarantineAndResetCoordinatorWorktree()`). What is staged, on disk, new, and ignored but in the way are patches of their own in `quarantine/` (`resume-…-staged-…`, `-worktree-…`, `-untracked-…`, `-ignored-…`), made in the same way as after an interrupted merge (`src/factory/leftovers.ts`, see "Crashes" below). The reset removes only untracked files that a patch has, never with `git clean`. A file that only a changed or new `.gitignore` ignores would be a file like any other after the reset, so it is saved too.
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

### Reviews That Come to an End

Every code reviewer gets the same bar for `blocking` (`BLOCKER_CALIBRATION` in `src/factory/review-rules.ts`): an unmet requirement, a crash on valid input, a security hole, lost data, or a change out of scope. The rest is a `warning`. What the truth map, `goal.yaml` or a pinned checker demands never blocks the implementer.

`src/factory/review-convergence.ts` then looks at what still blocks, in the review before a merge and in the final reviews. What it takes back stays in `context.issues` as an open `warning` with `downgraded_because`, and is in the audit trail and the events (`[CONVERGENCE]`, `[TIE-BREAKER]`).

| Rule | What holds |
|---|---|
| Moving goalposts | From the second review on, a new finding whose files nobody touched since the last one is a warning. It keeps blocking when it goes on about an earlier finding, names a changed file, `REQ-*` or `OUT-*`, or is about security, a crash or lost data. |
| Impossible demand | A finding that is only about a pinned checker, or that asks for an edit of nothing but governance files or files outside `output_paths`, is a warning from the first review on. Citing the constitution or the spec as the rule that is broken is no such demand. |
| Tie-breaker | After the second refusal in a row, one read-only call goes to an agent of another vendor than the reviewer. Only a clear `nit` with a reason becomes a warning. An answer that cannot be read, a failed call or no money left change nothing. Security, crashes and lost data are not asked about. |
| Who that is | The role `tie_breaker` when it has a driver, otherwise the first of the run's main driver, implementer, verifier and stage reviewer with another vendor. Tools that the project does not use are never asked, because the call shows them its code. |
| Setting | `policy.review_tie_breaker` in `goal.yaml`, `factory.review_tie_breaker` in `.sdd/config.yaml`, or `--review-tie-breaker=false` for one run of `goal`, `factory` or `fix`. On by default. |

**One review for a `direct-fix` group.** Its edits have passed the cross-vendor review before the merge, and the coordinator proves the outcomes right after. So once `test_runner` and the static checks pass, the group is done (`skipPostMergeStageReviews`): `gate_5_review` is approved by `factory:pre_merge_review`, without the two final reviewers and the runtime verifier. Failed tests lead to a repair, which is reviewed before its merge too. The final reviews still run when no test command is set up, when `governance.doubt_driven` wants a critic for the change, or when a person has to decide gate 5. `sdd-full` and `sdd fix` keep all their reviews.

---

## 7. Resource Governor: One Heavy Slot, or Several in a Queue

- **Slots (`src/factory/resource-governor.ts`):** Every worker that may write takes a heavy slot of the computer from `<resolveGlobalStateDir()>/resource-governor/governor.sqlite`, whichever goal or repository it works for. By default there is one. A goal that builds groups at the same time (§8) asks for as many slots as groups.
- **In order:** Who finds no free slot gets a ticket in `heavy_waiters`, and the first in the queue is served first. Waiters whose program is gone are removed. A wait never times out into a cleanup, and ends when its `AbortSignal` does.
- **More than one:** The first slot keeps the memory rule it always had. Each further one also needs normal memory pressure, a load below the number of cores, and free disk space for all lanes together.
- **Who holds a slot:** The coordinator and the worker process are both written down with their start times (read in UTC). A slot is free again only when both are gone, the worker's process group included. The coordinator holds no slot of its own, so two goals cannot block each other. An SDD run inside a worker shares the slot of that worker (`SDD_HEAVY_LEASE_ID`).
- Accurate zero-dependency telemetry: dynamic `vm_stat` page size + macOS memory pressure/swap trends; Linux `MemAvailable` + cgroup v2 ceilings; sampled CPU + `loadavg`; `5 GB` free-disk floor; process-group leader spawning (`onSpawn`) + `(pid, startTime, command)` identity checks. On macOS, inactive and purgeable pages count as available, since the system gives them back at once; whether memory is short, the pressure level says.
- **Everywhere:** Standalone Factory runs take a slot for each agent that writes, and `recommendedConcurrency()` decides how many tasks and tests run at once. Goal uses the same governor for verification, services and the tests of combined groups.

### Smart Testing

| Command or setting | What runs |
|---|---|
| `affected_command` of `test_runner` in `.sdd/tools.yaml` | Your own quicker command for the checks between two steps, with `{files}` and `{base}`. For a plain `bun test` without it, the affected test files are found through relative imports (`src/affected-tests.ts`). |
| `bun run test:affected` | The same selection for the changes of this checkout. What cannot be traced runs everything; documentation does not. |
| `bun run test:resume` | All test files, but first those that failed last time, and none that passed with exactly the same files. While an old failure is still there, nothing else runs. `--no-cache` starts anew. |

The checkpoint (`<git common dir>/sdd-test-checkpoint.json`) keeps a digest for each test file: of the file, of all it imports, and of everything that cannot be traced to single tests, such as `package.json`, data and the version of Bun. The test gate of Stage 5 uses it after a repair, when `test_runner` is a plain `bun test`; its first run is always complete. It does not see programs that the tested code starts, computed paths and the environment. So `POST_MERGE_VERIFYING`, the tests of combined groups and the proofs of outcomes never use it.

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
    | Checker promotion | New checkers are committed to the goal branch before anything is approved. Each of them has to be in `HEAD` with exactly the approved content (SHA-256). One that git ignores, or that a hook or filter changes, is refused. The project's `pre-commit` hook gets the checkers staged before this commit and may refuse them, but it cannot lead the commit to another branch, and it cannot add to it: when anything else than the checkers is staged after it, also something hidden with `--assume-unchanged`, that is refused. The commit is made from the approved content with an index of its own, never from the index of the folder. Then the draft stays, nothing is recorded, and approving again tries once more. |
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
- **Phase 2B:** Slice 1 is implemented, kept by `tests/goal-phase2b-slice1.test.ts`, and so are slice 2 (groups at the same time), kept by `tests/goal-phase2b-slice2-*.test.ts`, and slice 3 (a pull request for each group), kept by `tests/goal-phase2b-slice3-*.test.ts`. The other items are planned.
  - **Architect Intent Restatement (implemented):** `plan.yaml` can have `intent_restatement` and `assumptions_and_unknowns`. The Architect is asked for both, and `sdd goal plan --architect` prints them first (`src/goal/plan-report.ts`), so a misunderstood goal is caught before `gate_plan`. They stay optional: plans without them are valid and keep their hash.
  - **Product Truth Map (implemented for the Architect, builders and reviewers):** An optional, committed `.sdd/truth-map.md` says which screens, routes and data sources are authoritative and which source wins. The Architect gets its text from the base commit, at most 16 KB of it, and the path; every worker of a group gets the path in its `pointers`. A symlink stops the goal before an agent starts (`src/goal/truth-map.ts`). No agent can create, change or delete it, like `.sdd/constitution.md`. A `qa_browser` or `data_reconcile` check, and every check with a `service_harness`, gets the path in the verified checkout as `SDD_TRUTH_MAP_PATH`. A symlink there stops the verification before anything runs.
  - **Lockfiles without a parser (implemented):** `sdd goal approve --gate gate_oss_adoption --allow-lockfile-hash bun.lock=<sha256>,app/uv.lock=<sha256>` lets in exactly the content a person reviewed. Paths count from the top of the repository. The refusal of an unapproved lockfile names its path and SHA-256. A hash does not extend `--allow-manifests`: when that is given, it has to name the lockfile too, or the approval is refused. The hashes are in `binding_json` of the approval (database version 5), and the newest approval replaces the ones before it. It is about lockfiles only: changes of `pyproject.toml`, `Cargo.toml`, `go.mod`, `Gemfile` and `Pipfile` are still refused.
  - **Groups at the same time (implemented):** Independent `direct-fix` groups can be built side by side, each in a lane: a folder and a branch of its own. The coordinator (`src/goal/coordinator.ts`) decides when, and `src/goal/lanes.ts` has what lanes do with git.

    | Part | What holds |
    |---|---|
    | How many | `--max-parallel <n>` wins, and is kept for the run (`max_parallel_groups`). Without it `policy.max_parallel_groups` of `goal.yaml` counts, and without that it is 1. `factory.max_parallel_workers` is about something else. With 1, or when nothing can run next to a group, the group is built in the goal's own worktree as in Phase 2A. |
    | Which ones | `nextBatch()` takes the next groups in the order of the plan, as long as it is certain that they do not depend on each other, write the same files, or write what another one reads. What a group reads is a `ref` that is a file or folder in the commit the batch starts from, and for any other `ref` all `output_paths` of the group that makes it, exactly as for the hash of the artifact (`refExistsInCommit()`). `sdd-full` groups, `NO_UNDO` groups, manifests, lockfiles and `output_paths` that can match a protected file (`.claude/`, `.mcp.json`, `.sdd/`) never run next to anything. |
    | Lanes | Branch `goal-groups/<goal>/<group>-<hash>`, folder `<worktrees>/goal-groups/<run>/<group>-<hash>`. Both are saved with the group before they are made. They are made and removed under `git-worktree.lock`. A paused group goes on in its lane, also with `--max-parallel 1`. The goal's branch is never merged into a lane, so size limits and paid edits that wait for a person stay valid. The branch of a lane goes on only by checkpoints, which have nothing but the group's own records, and by merges of edits whose review has passed (`src/goal/branch-head.ts`). Each such step is saved in `pending_edits` before git makes it, with the commit it starts from and the exact tree, and `head_sha` of the group moves with it. Who a commit says it is from does not count. Before an edit starts, before it is merged and after it, the branch has to be exactly where it was saved. When it is not, for example because a hook committed something after a merge, nobody reviewed that: the goal waits for a person before anything goes on, and the paid edit is kept. The folder also has to be on its own branch (`assertOnBranch()`), because another branch can be at the same commit; the same is asked of the goal's folder before every commit, merge and reset there. The `spec.md` of a group is written by its first checkpoint only. It and `context.yaml` must not change while an edit is built and reviewed (see `runManagedEdit`). A checkpoint is made without the project's hooks (`commitCheckpoint()`): `git write-tree` and `git commit-tree`, and then `git update-ref` moves the expected branch by its name and only from the commit that was looked at. So nothing that switches the folder meanwhile can lead it to another branch. Its tree is made from what is on disk, with a temporary index. When the index of the folder has something else, for example a record that somebody staged and hid with `--assume-unchanged`, the checkpoint is refused, and so is one in which `context.yaml` or `spec.md` would not be as they are on disk (only line ends may differ). The Factory looks at the staged records too, whenever it looks at those on disk. A checkpoint that fails does not touch the index, so what is staged there stays. Before the branch moves, the checkpoint takes the lock of git for the index (`index.lock`), looks at what is staged once more, also for a file where the commit has a folder or the other way round, and prepares the next index. When another program has the lock, nothing is committed. After the commit the index gets exactly the files that were committed. The lock of a checkpoint that was killed is recognised by its process and removed by the next run. When only the case of a name was changed, the name that is staged and on disk is committed. Before a finished lane is merged, and before any lane is removed, its folder has to be a worktree of this repository (its `.git` file and the entry in the repository name each other), on its own branch and without merge conflicts, or the goal waits for a person and the folder stays. What is in the folder and in no commit is saved in `quarantine/` first (`lane-…`). After that everything is looked at again, because whoever was told about it can have used the folder. Only `git worktree remove` without `--force` removes it, and when git refuses, it stays. A lane with another git repository anywhere in it, also a bare one or one in a folder that git ignores, or with commits after its merge, is not removed. Other files that git ignores go with the lane. A folder without its `.git` file is not made again either, unless it is empty. When what the group builds on has changed, the lane is removed and the group begins again. |
    | Another plan | A paused group that is still the same goes on under a new plan revision. Its lane, its provisional findings and its paid `pending_edits` move there in one transaction (`adoptGroupToRevision()`), so nothing is paid again. That is also so when an earlier plan is put back: the row that the group left behind there does not count, but the one that has its work. Neither does a finished group whose commit the goal's branch was taken back from. Approvals do not move: `gate_group_oversize` has to be approved for the new revision. |
    | One lane stops | The others start no further call. Calls that run go on to their end, so what they cost is known, and only then is anything merged, saved for the run or closed. The goal reports one reason, in this order: `UNKNOWN_EFFECT`, `ENVIRONMENT_FAILURE`, `BUDGET_EXCEEDED`, `PAUSED_VENDOR_LIMIT`, `WAITING_FOR_HUMAN`, `FAILED`. |
    | Merging | In the order of the plan, up to the first group that is not finished. A finished one behind it stays `executed` and is merged by a later run at no cost. Each gets a merge commit with two parents. `git merge-tree -X no-renames` makes the tree. Before that every file between the group's base and its head is looked at, and after it every file that the merge changes, whoever committed it. Refused are protected files (`.sdd/constitution.md`, `.sdd/truth-map.md`, `.sdd/config.yaml`, `.sdd/tools.yaml`, `.sdd/goals/`, `.sdd/prs/`, `.claude/`, `.mcp.json`, pinned checkers), also in capitals or in other letters that macOS takes for the same (`foldProtectedPath()`), symlinks (mode `120000`), submodules (mode `160000`), every other file in a `.sdd` folder at any depth, manifests and lockfiles, and files outside the group's `output_paths`. That holds also when a wildcard of the `output_paths` matches such a file, or when its package was approved: a group that changes a manifest names it, and is built alone. The only exceptions are the records of this very group (`context.yaml` and `spec.md` of its initiative, its audit trail) and the shared `resolved-issues.jsonl`. The merge is also refused when it would change a file in another way than the group did, or change what the group builds on. After a conflict or a refusal both branches are as they were, and the goal waits for a person. One who merged the group by hand only has to resume. |
    | Crashes | `integration_intent_json` is saved before the branch moves. The next run looks at it before it looks at the worktree, because between `git update-ref` and `git reset --hard` all files of the group look changed. A merge that was made is finished, one that was not is made again. The folder is only reset without a word when its index and its files are both exactly as before the merge, or left alone when both are exactly the merge. In any other state what is staged, what is on disk and what git does not track are saved first, as patches of their own in `quarantine/` (`integration-recovery-staged-…`, `-worktree-…`, `-untracked-…`), each of which applies to the merge by itself. They have the very bytes that were on disk, without what `.gitattributes` would convert. A file counts as changed when its bytes are neither those of the commit nor what git writes for it, also when `git diff` says nothing, for example about line ends with `text eol=lf`. Files that git ignores and that the merge would write over are kept too (`-ignored-…`), also in a folder that took the place of a file, and also when nothing crashed (`integration-ignored-…`). Another git repository in such a place cannot be kept in a patch, so a person has to move it away. A folder that was replaced by a symlink counts as deleted, and only the symlink is kept: nothing behind it is read. While the index has merge conflicts nothing is saved or reset, on any resume and in lanes too: it is the only place that has their sides, so a person has to end the merge first. After the patches were written, the branch, its commit, the conflicts and all files are looked at once more. When anything is different, nothing is reset, and the next run saves that too. Inside a lane, or in the goal's own folder, a kill right after git merged a reviewed edit is recognised by what was saved before: the merge has to have exactly the reviewed tree as its second parent and to change exactly the same files. The edit is not built again then. When the branch is anywhere else, a person has to look and nothing is changed. |
    | Findings | Every builder, in a lane, in the goal's own folder or in a repair, is told what was settled in exactly those builds that are part of the commit it goes on from. A finding is saved with the commit that its build has on the goal's branch (`integrated_sha`, or else `head_sha` of the group), and only completed groups whose commit is an ancestor in git count (`listSettledFindingsByBuildShas()`). So nobody is told what others settled meanwhile, what a newer build of the same group settled, or what was settled in a build that the branch was taken back from, also when the same group is built again in the same initiative. |
    | Tests of the combination | Groups that came together without having seen each other are tested with the project's `test_runner`, before anything is built on them and before the goal can be verified. That this test is owed is saved in `pending_combination_json` together with the merge. It holds for every later plan, whatever its order, and only a pass on exactly the files (`passedTreeSha`) of the candidate settles it. A goal from before this was written down owes it after the upgrade (`migratedNeedsCheck`), also when it was verified or handed over already. Such a goal is recognised by a group with `integrated_sha` and an empty `pending_combination_json`; this version always writes at least a mark there. Nothing is handed over or published before it is settled (`settleCombination()`). When the goal is being delivered, the test runs on the candidate before a pull request is published and while it is open, and on the merged commit before the goal is `DELIVERED`, there also when only the merge made other files of it. It starts no agent and no repair: a failure is `tests-failed`, and the phase of the delivery stays. When the branch changes, by another group, a repair, a base refresh or a person, the tests run again. They run in a detached checkout of the candidate, for at most 10 minutes. No git hook of the project runs when that is made, and it has all files also when the person works with a sparse checkout. When a file of the candidate is missing there all the same, the goal ends with `ENVIRONMENT_FAILURE`: without `.sdd/tools.yaml` nobody can say that there is no `test_runner`. So it does when `.sdd/tools.yaml` or `.sdd/config.yaml` is no ordinary file there, does not have exactly the bytes that were committed (SHA-256), or is no valid YAML. Line ends that git converts count as other bytes: a project with `core.autocrlf` or `eol=crlf` needs `.sdd/*.yaml -text` in its `.gitattributes`. `worktree_setup` and `test_runner` are those of the `.sdd/tools.yaml` in that checkout, whatever the goal's folder has, and get an allowlisted environment there. Before the setup, after it and after the tests, `HEAD`, its tree and every file that git tracks have to be exactly those of the candidate, or the result does not count and the goal waits for a person. The files are compared byte by byte, with their permissions and kind, with what git had checked out: `.gitattributes` can hide changed line ends from `git diff`. A failure uses up one repair (`max_task_repairs`), limited to the `output_paths` of these groups, and the tests have to pass after it. Groups that have passed together are not among them when the next ones come in. Without a `test_runner` in the candidate the goal says so and relies on its outcomes. |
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

  - **Mode A: a pull request for each group (implemented):** `sdd goal plan --architect --delivery mode_a_prs`, or `delivery_mode: mode_a_prs` in `plan.yaml`. It needs an approved `plan.yaml`. `src/goal/mode-a.ts` decides; `src/goal/delivery.ts` talks to the provider. No branch has all groups: the goal's branch of the other modes is not used.

    | Part | What holds |
    |---|---|
    | Phases | The run: `none`, `groups_active` (from the first publication), `post_merge_verifying`, `delivered`. Each group, apart from whether it is built: `none`, `verifying`, `verified_ready`, `publishing`, `pr_open`, `retarget_pending`, `merged`. Version 7 of the database keeps them in `goal_groups`, with candidate, base, pull request, intents and `delivery_problem_code`. Only `updateGroupDelivery()` changes them. `sdd goal status` shows them. |
    | Branches | `goal-pr/<goal>/<group>-<hash>`, and `-a<n>` after `sdd goal reopen`. A group without open predecessors is built on the fetched base branch, a stacked one on the verified candidate of the group before it. Groups with `artifact` needs in several unmerged groups (a diamond), or an unmerged `mutex` or `approval`, wait until those are merged. A group is not stacked on one that lacks what another predecessor has already merged. |
    | Building | `direct-fix` groups that `nextBatch()` finds independent are built side by side; `sdd-full` is built alone. A group that stops for a person does not stop the others. A missing budget, login, tool or disk stops all paid work. A builder is told only what was settled in the groups that its own builds on. |
    | Verification | A group has to pass its own `outcome_ids` on its own candidate. A failure uses up a repair of that group (`max_task_repairs`), limited to its `output_paths`. When none is left, a person can commit on the group's branch; that is checked against its scope and verified. `outcome:<id>` sign-offs need `--group` and count for that group only. |
    | Free work first | Every round starts with what needs no agent: observing, verifying, publishing and retargeting what is approved, bringing groups onto the base branch, and the check of the whole goal. So all of that also works when the budget is used up. |
    | `gate_open_pr` | `sdd goal approve --gate gate_open_pr --group <id>`. Bound to 16 fields: goal, run, group, plan revision, group hash, candidate, the hashes of `goal.yaml`, `verification_plan.yaml` and `plan.yaml`, verified base, provider, repository, target branch, remote, delivery branch and attempt. When one of them changes it does not count any more. No option skips it. |
    | Frozen plan | The first publication saves `delivery_manifest_json` in the same step as its intent. From then on a changed `goal.yaml`, `verification_plan.yaml` or `plan.yaml` stops building, publishing and retargeting, and pull requests are only observed. Before it, another plan can be approved, and groups that are still the same go on under it. |
    | Publishing | `publication_intent_json` is saved before the push. The provider is always asked for pull requests of the branch first, open or not, and those of forks do not count. One is taken over, with several a person has to decide, with none the candidate is pushed (never with force) and a pull request is opened. A stacked one is a draft. |
    | Observing | A group is `merged` only when the pull request went to the base branch and git shows its merge commit there. Another head (`PR_HEAD_DIVERGED`), target (`PR_TARGET_MISMATCH`), a merge into another branch (`MERGED_INTO_WRONG_TARGET`) and a closed one (`PR_CLOSED`) wait for a person. |
    | After the group before it is merged | The next one is merged with the base branch: a commit with two parents, no rebase. The tree is made with the commit that the group was verified on as merge base (`git merge-tree --merge-base`), so a squash merge is no conflict and what the base branch took back stays so. It is refused when it would change a file that was not in the reviewed changes. Each uses up one of `max_base_refreshes` (here 1 when left out). Then the group is verified again and needs a new `gate_open_pr`. `retarget_intent_json` keeps how far push, new target and "ready for review" got. A provider that changes the target by itself does not replace the approval. |
    | `sdd goal reopen <id> --group <id>` | For a closed pull request: its number goes to `superseded_pr_ids_json`, and the group gets another attempt with a new branch and needs a new approval. Refused while it is open, once it is merged, and when the provider does not answer. Pull requests that are stacked on the old branch wait (`PARENT_REOPENED`) until the group is merged. |
    | Whole goal | Once every group is merged and git shows all of them in the tip of the base branch, that commit is saved (`post_merge_evidence_json`) together with the project's tests that are owed on it. All outcomes, those in `whole_goal_outcome_ids` too, and `test_runner` have to pass there. Sign-offs of groups do not count for it. After a failure the goal stays in `post_merge_verifying`, and no group is built again. It is verified again on the next run, on the new tip when the base branch went on. |

    Not covered: a pull request that conflicts with the base branch, although nothing it builds on was open, has to be put right by a person on the provider. New checkers of the Architect outside of `.sdd/` are pinned and used for every verification, but no pull request brings them into the project.
  - **Service Harness (implemented):** A binding can have a `service_harness`, for a check that needs a running service (`src/goal/service-harness.ts`, kept by `tests/goal-phase2b-slice4-modules.test.ts`). `sdd goal plan --architect` prints it with the check, because approving the plan runs it.

    ```yaml
    service_harness:
      start_argv: [bun, src/server.ts]            # without a shell, in the verified checkout
      readiness_url: "http://127.0.0.1:${PORT}/health"  # or readiness_tcp_port: true
      port_env: PORT                              # default
      ready_timeout_ms: 15000                     # default; 500 to 120000
      env_values: { DATABASE_URL: "sqlite:test.db" }
    ```

    | Part | What holds |
    |---|---|
    | Port | A free one on `127.0.0.1` for every run. `${PORT}` stands for it in `start_argv`, `readiness_url` and `env_values` of the harness, and in `argv` and `env_values` of the binding. Service and check get it as `port_env` and `SDD_SERVICE_PORT`, and the check gets the service origin as `SDD_SERVICE_URL` and `readiness_url` as `SDD_SERVICE_READINESS_URL`. |
    | Ready | A 2xx or 3xx from `readiness_url`, or a connection. Only `127.0.0.1` and `localhost` are allowed, redirects are not followed, and no proxy is used. |
    | Not ready | A service that ends early or cannot be started makes the outcome `FAIL`, with the end of its log; one that is not ready in time makes it `INCONCLUSIVE`. The check does not run then (exit code 126). For the baseline probe of `gate_plan` a service that ends or cannot be started is red, because nobody has built it yet. One that is not ready in time, or whose program is not installed, gives no verdict (broken baseline). |
    | End | The service has a process group of its own. It gets `SIGTERM`, and `SIGKILL` after 2 seconds, with everything it started, also after an error and after Ctrl-C. |
    | Log | `logs/service-<goal>-<outcome>-<time>.log` in the goal's state folder, named in the proof. |
  - **Group Observer, Mid-Run Steering and bounded `conflict_resolver` (implemented):** What a goal of any delivery mode shares is in `src/goal/oversight.ts`; `tests/goal-phase2b-slice4-wiring.test.ts` keeps it. None of the three changes a plan, `output_paths`, a check, an outcome or an approval. `sdd goal status` (and `--json`) shows the notes as `steeringNotes` and the decisions as `observerEvents`.

    | Setting | What it does |
    |---|---|
    | `sdd goal steer <id> --note "<guidance>" [--group <id>] [--actor <name>] [--json]` | Keeps a note for the agents that build next. It takes the owner lock, so a goal that runs has to be stopped first. Refused before the first run, after the merge, and for a group that the plan does not have. |
    | `policy.observer_mode`, `--observer-mode <fast_path\|adaptive\|every_step>` | When the observer looks at a group. Default `fast_path`. The flag holds for one `run` or `resume`. |
    | `policy.auto_resolve_conflicts`, `--auto-resolve-conflicts` | Lets agents resolve merge conflicts. Default `false`. The flag holds for one `run` or `resume`, and `=false` turns the policy off. |

    | Part | What holds |
    |---|---|
    | Notes | Builders and their reviewers get them as read-only guidance, next to the goal. A note for a group goes to that group or to the next repair of its outcomes. One for the whole goal goes to everything that is built next, so to all groups of a parallel batch. Each is consumed once (`goal_steering_notes`), and `consumed_by_group` names all that got it. Work that goes on after a pause or a crash is told again. |
    | When the observer looks | Before a repair of failed outcomes is counted or paid for. `fast_path` costs nothing until something fails twice or after a repair, `adaptive` starts with the first failure. `every_step` also looks at every group that is finished. A clean goal in `fast_path` costs nothing. |
    | What it decides | `continue`; `inject_hint`, which goes to the next repair as a read-only hint; or `escalate_human`, which stops the goal (Mode A: the group) in `WAITING_FOR_HUMAN` and uses no repair. A suggested change of the plan is only shown. |
    | The same failure twice | After a repair it is escalated without a call. Times, ids and ports do not count as a difference, other numbers and the end of the output do. What failed comes from the proofs of the repaired candidates of this plan revision, so it survives a crash. |
    | The way out | Fix it on the branch and resume, or `sdd goal steer` and resume: with a new note the observer is not asked, and one more repair starts, within `max_task_repairs`. |
    | Conflicts that agents may resolve | A finished group with the goal's branch; the base refresh of a goal with one candidate, within the `output_paths` of all groups; the base refresh of a stacked group in Mode A. Only a real conflict: a change out of scope, a manifest, a lockfile, a protected file and a goal without a plan still go to a person. |
    | How | `resolveMergeConflict()` works in a folder of its own. Another vendor has to review the result, whatever `cross_vendor_review` says; only `allow_same_vendor_review` lifts that. Refused are leftover markers, a conflict that nobody touched, and changes out of scope. Each try uses up one repair (`max_task_repairs`) as soon as an agent is asked. |
    | After that | The result is a merge commit with exactly both parents. The branch moves with the same saved intent and the same quarantine of hidden files as after a merge that git makes, everything is verified again, and `gate_open_pr` has to be approved again. |
    | When it fails | Both branches stay as they are. The goal waits as without agents, or ends in `BUDGET_EXCEEDED`, `PAUSED_VENDOR_LIMIT` or `ENVIRONMENT_FAILURE` when that was the reason. The same holds for an observer that cannot be asked before a repair. All these calls count against the limit of the goal. |
  - **Artifact groups (`code-node`, `poc`) and Specialist Lenses per group (implemented, Slice 5):** Two engines that never commit code, in `src/goal/engines/`. What the coordinator and Mode A share about them is in `src/goal/group-artifacts.ts`; `tests/goal-phase2b-slice5-engines.test.ts` and `tests/goal-phase2b-slice5-wiring.test.ts` keep it.

    ```yaml
    groups:
      - id: scan
        engine: code-node          # one read-only command, no agent, $0
        code_node: { argv: [bun, scripts/scan.ts], pinned_files: [{ path: scripts/scan.ts, blob_sha: "<git blob>" }], allow_env: [SCAN_MODE], artifact_format: json }
      - id: spike
        engine: poc                # one agent tries something out, only its report is kept
      - id: export
        engine: direct-fix
        specialist_lenses: [security-auth]
        depends_on: [{ from: scan, reason: artifact, ref: calls }, { from: spike, reason: artifact, ref: report }]
    ```

    | Part | What holds |
    |---|---|
    | Where they run | In a repository of its own, copied from the base commit and deleted afterwards. No branch, folder, record or commit in the project. A `code-node` that changes a file of its copy fails, also when git ignores that file. It gets only the variables of `allow_env` and `env_values`. Both refuse names of secrets, of connections to services (`DATABASE_URL`, `DB_PASS`), and of what changes how programs are found or started (`PATH`, `NODE_OPTIONS`, `CARGO_HOME`). When the branch that it was made from moves meanwhile, nothing it left counts. |
    | Artifact | One JSON or Markdown document, 64 KB by default and 256 KB at most, in `artifacts/` of the goal's state folder. Its SHA-256 is in `artifact_digests_json` of the group under `__self__`. Whoever reads it compares the bytes with that. |
    | Handoff | A group with `reason: artifact` on such a group gets the document as read-only evidence, never as instructions: its builder, its reviewers and its repairs. The digest is part of the hash of that group, so another document means that it is built again. |
    | Used again | Only when the bytes, the tree of the base commit, the values of the allowed variables and the definition are the same, also under a later revision of the plan. Commits of groups that come later in the plan, and of repairs, do not count as another tree: in the order of the plan the artifact was made before them. Every other commit does, also one of a person next to a group that is built or paused in the goal's own folder: the head of an `sdd-full` group goes on only with checkpoints and merges that it surely made itself, and of a `direct-fix` group each such commit is written down (`own_commits_json`). A database from before that has none, so there an artifact is made once more. When the same document is made again, nothing that was built on it is built again. |
    | `gate_plan` | The Architect names pinned scripts by path; a new one goes into `checkers` and is committed like a new check. Approving verifies that every pinned blob is in git and is the committed file or the drafted one, for a plan written by hand too. A path is only ever a name: `:(top)scan.ts` is not `scan.ts`. |
    | Local handoff | A goal of only such groups is verified on its base commit and handed over. That the base branch contains this commit does not count as a merge. Before a finished candidate is verified again, and once more right before `HANDED_OFF` or the pull request, every artifact has to be what was saved and to fit its inputs. If not, its group runs again, or the goal waits for a resume. |
    | Mode A | Such a group has no branch, no pull request and no `gate_open_pr`, and is finished once it is completed. It runs on the base branch or on the verified candidate of the group before it. A group that reads an artifact made on unmerged code, and does not name the group of that code, is built without it: `goal plan` shows a warning, and the plan stays valid. The frozen manifest has it with its `engine`, but not in `requiredGroupIds`. An artifact that no group was built on yet has to fit the base as it is now when its first reader begins, or it is made again first. After that it stays as it is. Before the whole goal is verified, at every resume after that, and right before `DELIVERED`, each of these artifacts has to be what was saved. A lost one that was used already is made again by a `code-node` when that gives the same bytes; for a `poc` a person has to put it back. |
    | Money | A `code-node` also runs when the budget is used up or is $0: a goal is refused only when a group that has to pay is next. A `poc` counts against the limit of the goal. |
    | Lenses | `specialist_lenses` attaches lenses of the project (built in, of a pack, or in `.sdd/config.yaml`) by id, next to those that `output_paths` and `file_hints` match. The builder gets their rules, the code reviewer gets the rules and the checklists. A checklist counts only when its real path is inside the project or, for products in the framework's repository, the framework. A plan with an unknown id is refused. |
    | Lenses of the observer | With `inject_hint` it can attach lenses too; ids that the project does not have are dropped. They are kept with the hint in `goal_observer_events` and hold for every later build and repair of the group under this plan, also after a crash. |
  - **Eval Fixture Hygiene (implemented):** `sdd evolve ab` warns when the task of a fixture tells the agent that it is being tested (`A/B test`, `benchmark`, `eval`, `score this`, `candidate skill`), in its events and as `fixtureLintWarnings` in the report. It is a warning only.
- **Phase 3 (implemented):**
  - **Root-Cause Fingerprinting & Escalation Dossier (implemented, Slice 1):** In `src/goal/root-cause.ts` and `src/goal/readonly-store.ts`; `tests/goal-phase3-slice1-root-cause.test.ts` keeps it.

    | Part | What holds |
    |---|---|
    | `fingerprintRootCause()` | The category (`http`, `compiler`, `runtime`, `environment`, `assertion`), 16 hexadecimal digits, where it would have been noticed first (`preventableAt`: `plan`, `spec`, `guard`, `checker`, `skill`, `runtime`), and which part of the machinery it is about (`failureLayer`: `harness`, `loop`, `graph`, `state`, `verification`). Times, ids, ports, folders and line numbers do not count. `exact` needs a diagnostic: a compiler error, an HTTP status with its route, a mismatch, an error class with its message, or a specific problem code. Everything else is `suspected_related`. No secret is part of it. |
    | Clusters | The same `exact` fingerprint is one cluster. A suspected one stays its own and only names the clusters that it may belong to. |
    | `sdd goal dossier <id> [--json]` | Root causes, which outcomes passed and which remain, what nobody has verified (`NOT_RUN`, `INCONCLUSIVE`, a missing sign-off: neither passed nor failed), the repairs that were used up, groups with their pull requests and artifacts, the last decisions of the observer, notes, spend, and the commands to go on with. It reads the database as it is: no owner lock, no upgrade, no folder or file, so it also works while the goal runs. Without a run it says so. All text goes through `redactSensitiveText()`. `sdd goal status` shows the short form when the goal is halted; its `--json` is unchanged. |
    | `readGoalStoreSnapshot()` | The one way to read a goal's database without changing it, for the dossier and the parts below. One read transaction. A database of version 0 to 8 is read as it is, with what it lacks empty. A missing database is `not_found`; one that is locked, damaged or newer is `unreadable`, and no error. SQLite would make files next to a closed WAL database, so such a one is read from a copy in memory. |
    | Version 9 of the database | `preventable_at`, `root_cause_fingerprint` and `root_cause_category` of provisional and settled findings; the tables `goal_friction_events`, `goal_delivery_history` and `evidence_recordings`; `own_commits_json` of `goal_groups`. |
    | `goal_friction_events` | `gate_plan_rejection` (broken or vacuous baseline, changed pin), `pin_override` (`--allow-pin-update` or `--ack-baseline-pass`, when there was something to allow), `plan_edit` (by hand), `goal_reopen`, `oversize_hit`, `outcome_failure`, `post_merge_failure`. Their metadata has numbers, switches and fixed words only, never text. The same failure of the same commit is one event, however often the goal is resumed. |
    | `goal_delivery_history` | One row for `HANDED_OFF` and one for `DELIVERED`, saved in one step with the status of the run: proven outcomes, money by engine, repairs, candidate. Rows are never changed. |
  - **Recordings of Failed Browser Checks & Stop Clock (implemented, Slice 2):** In `src/goal/evidence-capture.ts`, `src/goal/evidence-quota.ts` and `src/goal/stop-clock.ts`; `tests/goal-phase3-slice2-evidence.test.ts` keeps it.

    | Setting of `sdd goal run` and `resume` | What it does |
    |---|---|
    | `--record-evidence <off\|on_ui_failure\|on_escalation\|always>` | Runs a `qa_browser` check once more, to record it: after every failure, only when no repair may follow and a person has to look, or also after it passed. Default `off`. Only this flag turns it on, for one `run` or `resume`; nothing in `goal.yaml` or `verification_plan.yaml` can. |
    | `--stop-at <HH:MM>` | From the next time that the clock of this computer says so, no group and no repair begins. |
    | A file `STOP` in the goal's state folder (`<git dir>/sdd-state/goals/<project>/<goal>/STOP`) | The same at once, and for every run until somebody removes it. |

    | Part | What holds |
    |---|---|
    | Two passes | The first run of a check has nothing to do with recording, so one that passes costs nothing extra. Its verdict is saved before anything else and stands, also when the second pass passes. The second pass has its own service, at most 120 seconds, and only adds `evidence` to the details of the proof: where the recording is, or why there is none. |
    | What is recorded | Only `playwright test` and the black-box-qa runner, started directly or by `npx`, `bunx`, `pnpm` and the like, never a script of the project. Only something on this computer: the plan starts it (`service_harness`), or a loopback address is named. An address of another computer in the command or its environment, `--env staging` or `--allow-non-local` refuses it. |
    | How | Playwright gets the project's own settings with `video: retain-on-failure` and without a trace, from a file in the throwaway checkout. The black-box-qa runner gets `--record-video`; without a video its redacted `replay.html` is kept. |
    | What passed (`always`) | `PASS` and `FAIL` are recorded, and `INCONCLUSIVE` is not. For a pass Playwright gets `video: on`, and the black-box-qa runner `--retain-on-pass`. Such a recording belongs to exactly one proof, candidate and group (`pass:<hash>`), so two outcomes never share one. At most 3 of the 5 recordings of a run and 150 of its 200 MB may be of passes, so a failure always finds room. |
    | No shortcut without a recording | With `always`, a saved proof of a browser check is reused only when its recording is still there, with the size and SHA-256 that were written down. That holds for the cache, for a goal that was handed over, and for a group that is verified already. Otherwise the check runs again. What cannot be recorded never keeps a goal from being delivered. |
    | When the two runs disagree | The first verdict stands. The details of the proof say `pass2Disagreed`, and the goal board shows it as a risk. A container that may still run is the one thing that is an error and no note. |
    | At most once | `reserveEvidenceRecording()` sets the room aside in one `BEGIN IMMEDIATE`: one recording for each run and root cause, 5 for each run, 50 MB each, 200 MB together. What is under way counts with all the room it has. |
    | Where | `evidence/<run>/` in the goal's state folder, which git ignores, with `PRIVACY.txt`. Until it is finished it is in `evidence/.pending/<run>/<root cause>/`, a folder that only this recording has. Videos have raw pixels that nobody can redact. |
    | After a crash | The next recording settles those whose process is gone (process number and start time). One whose file was moved to its place already, with exactly the size and SHA-256 that were written down, counts as made. Of the others the pending folder is removed and the room is free again. What a living process records is never touched. |
    | Stopping | Looked at before a group, a repair or the agents for a conflict begin. What runs is finished, integrated and verified; pull requests are still opened and observed. The goal is `PAUSED` with the reason and the command to go on. A repair that was not begun is not counted. |
    | Budget in the brief | Builders and spikes are told how many files and lines they may change and how many minutes they have. |
  - **Runs of Tests & Goals in the Dashboard (implemented, Slice 3):** In `src/run-evidence.ts`, `src/goal/ui-view.ts` and `assets/factory-ui/modules/goals.js`; `tests/goal-phase3-slice3-ui.test.ts` keeps it.

    | Part | What holds |
    |---|---|
    | Receipts | Every command of `.sdd/tools.yaml`, every check of an outcome and every resumed `bun test` has a line in `<git dir>/sdd-state/tool-runs.jsonl` before it starts and another one when it has ended: `pass`, `fail`, `timeout`, `missing_binary`, `empty_summary` or `crashed`. Without the second line a run is `running`, or `crashed` once the program that started it is gone. |
    | Logs | `<git dir>/sdd-state/tool-logs/<receipt>.log` is written while the command runs, without secrets, up to 512 KiB, for the newest 50 runs. What was printed before the time was up, or before a process that was left behind held the pipe, is kept. Where nothing can be written, or a symlink leads away, the command runs all the same and nothing is kept. |
    | A test runner that ran nothing | `bun test`, `pytest`, `jest`, `vitest`, `go test` and `cargo test` as `test_runner` have to say at their end how many tests they ran. One that ends without an error and does not say so, or ran none, has failed. Tests that are all skipped count as none. Files that passed before with the same files are the exception. A script of your own owes no summary. |
    | The Goals tab of `sdd factory ui` | Status, spend, delivery, groups with their pull requests, proofs of the files as they are now, and of a halted goal its dossier; then the latest runs with their logs. It reads the databases like `sdd goal dossier`: no lock, no upgrade, no folder or file. A database that cannot be read is shown with the reason and hides no other goal. |
    | Live changes | The server also compares size and time of the goals' databases and of the receipts, so a change shows up over the same authenticated stream as everything else. |
    | `--export` | Leaves out problem texts, summaries, commands, logs, addresses of pull requests and the dossier. Notes and recordings are only counted, there and in the live tab. |
    | `sdd goal dossier` | Has the runs of the goal, first those that did not pass, with their logs. |
  - **Goal Board (implemented):** In `src/goal/board.ts`; `tests/goal-board-and-always-evidence.test.ts` keeps it. It is a projection of the databases, made anew each time: nothing reads it back, and no agent is asked. It is another thing than `sdd factory board`, where agents share what they found out.

    | Part | What holds |
    |---|---|
    | Columns | `Planned`, `Building`, `Proving`, `Needs you`, `Merged`. Every `GoalStatus` and every delivery phase of a group has its column in a typed table, so a new one does not compile without one. |
    | Merged | Only what was merged and proven after it, in the last 7 days (`--days`). `VERIFIED`, `HANDED_OFF` and an open pull request need somebody; `MERGED` and `POST_MERGE_VERIFYING` are still being proven. Cancelled goals are only counted. |
    | Mode A | A card for each group with a pull request, with its own outcomes on its own candidate. The goal has a card next to them only for a problem that is none of a group. |
    | Clips | `clip: 1 of 2` counts recordings of exactly this proof, candidate and group whose file was looked at: inside the state folder, no symlink, the same size and SHA-256. |
    | Approvals | One that is over, or of another candidate, plan or branch, does not count. The command has `--expect-sha <commit>`: when the candidate is another one by then, `sdd goal approve` records nothing. |
    | What is on a card | Ids, words from lists, numbers and the address of the pull request. No summary, output, note, prompt or path of the computer. An exported dashboard has no address, command and recording either. |
    | Reading | No lock, no upgrade, no file, also no temporary one, and no connection that could write. What a running goal has in its `-wal` file is put together in memory. A database that cannot be read that way is a card under `Needs you`. |
    | `--write <file>` | Writes the board as Markdown, as a whole or not at all. Not through a symlink, not where sources and settings are, not over a file that it has not made, and not for an agent of the Factory. |
  - **Scorecard, Shift Digest & Friction Miner (implemented, Slice 4):** In `src/goal/scorecard.ts` and `src/goal/friction-miner.ts`; `tests/goal-phase3-slice4-scorecard-miner.test.ts` keeps it. All three read the databases of all goals of the project like `sdd goal dossier`: no agent, no lock, no upgrade, no folder or file.

    | Command | What it does |
    |---|---|
    | `sdd goal scorecard [--days <n>] [--queue-ablations] [--ablate-all] [--json]` | What was delivered and what it cost, what was spent for nothing, and which skills to try without. 30 days when left out, 3650 at most. |
    | `sdd goal digest [--days <n>] [--json]` | What a person who comes back has to look at: first what is stuck, with the layer of its main cause and the next command; then open pull requests, those with a problem and with the most repairs first; then what was delivered. The first two are as of now, `--days` (default 1) is for the third. |
    | `sdd goal board [--days <n>] [--write <file>] [--json]` | What waits for a person, with the question, what is proven and the command for a yes; and how much is planned, being built, being proven and merged. See below. |
    | `sdd goal mine [--days <n>] [--write-inbox] [--json]` | Friction that came back, as proposals for `sdd evolve`. Writes nothing without `--write-inbox`, and says nothing when there is none. |

    | Part | What holds |
    |---|---|
    | Cost per delivered outcome | All that the delivered runs had cost, divided by their proven outcomes, from `goal_delivery_history`. Without an outcome it is `null`. A run that was handed over and delivered later has two rows, and the later one has all of its cost, so it counts once; `deliveryRecords` is the number of rows. |
    | `legacyHistoryUnavailable` | A database is older than version 9, or a finished run has no row. What such goals delivered is not guessed. |
    | Spend for nothing | `abandonedOrRetrySpendUsd`: abandoned calls and all calls of repairs. `humanInterventionsPerDeliveredRun`: notes, reopened deliveries, overridden pins, groups that were too large, and plans changed by hand. |
    | Upper bound of failures | After `n` clean deliveries in a row, below `3/n` with 95 % confidence. The count begins again after a repair, after a failure behind the merge, and after a default model got a newer version. It begins again when the recorded calls of two runs used different versions, too. |
    | Checkers that found nothing | Reviewing roles with at least 3 paid calls and $0.50, whose calls have no finding. A call that does not say what it found gets the benefit of the findings in its group. Builders and planners are not judged. |
    | Skills and repeated work | `SKILL.md` files above 12,000 bytes or 2,000 words. Spikes, or repairs with the same root cause, in at least 2 goals: a `code-node` may do that for nothing. |
    | After a model upgrade | `readCurrentDefaultModels()` compares what the last lookup found with `model-ablation-baseline.json` in the global state folder. No program is started. After an upgrade, the 5 oldest and heaviest skills are suggested as `sdd evolve ab <skill-path> --ablate`; with `--ablate-all` also without one. Only `--queue-ablations` puts them into `improvements/inbox/`, each once, and records the models. |
    | What counts as friction | `goal_friction_events`; plans that were approved again; the problem codes of halted runs and blocked groups; findings that were never settled. The same trouble on the same commit or plan is one occurrence, however often the goal was resumed. Fewer than 2 are dropped. |
    | Three questions | It matters in 6 months (not a login, a limit or a timeout), there is one definite thing to do about it, and the guard, checker or skill for it is a file of the framework. The table `RULES` answers the last two. A proposal needs all three. |
    | No text of a project in a proposal | It is made of words from fixed lists, numbers and the paths in `RULES`. A signal with any other word is dropped. Summaries, notes, problem details, paths and ids of goals are never copied. The secret scanner looks at it as well. |
    | The same proposal again | Is not written while one with the same words waits in the inbox, also when the counts have changed. |
    | The Goals tab of `sdd factory ui` | Begins with the scorecard of the last 30 days, in numbers only. |
- **Phase 4:**
  - **Approvals That End (implemented, Slice 1):** `tests/goal-phase4-slice1-approval-ttl.test.ts` keeps it, with the tests of both ways to deliver (`goal-phase2a-wave7b-e2e`, `goal-phase2b-slice3-modea-e2e`).

    | Setting | What it does |
    |---|---|
    | `policy.approval_ttl_hours` in `goal.yaml` | For how many hours an approval counts, 1 to 8760. Left out: for as long as the candidate is the same, as before. |
    | `sdd goal approve --expires-in <hours>` | The same for one approval. May be less than `goal.yaml` says, never more. |

    | Part | What holds |
    |---|---|
    | Which approvals | Those that let a candidate leave: `gate_open_pr` and `gate_6_promote`, whatever the `undo_tier` of the groups is, so a `NO_UNDO` change is always among them. A plan, a dependency, a group that is too large and the sign-off of an outcome let nothing leave, so their approvals have no end. |
    | The end | `expires_at` is saved with the approval. At that moment it is over, and so is one whose time cannot be read. The newest approval counts, so an older one without an end does not come back. |
    | When it is over | The goal keeps its verified candidate and asks again, with the time at which the approval ended. No agent runs. `sdd goal status` shows until when an approval counts, and the dossier names the command. |
    | What was done in time | Stays: a PR that is open is observed and verified after its merge, and a goal that was handed over stays `HANDED_OFF`. |
    | After a crash | A PR that was opened and only not saved is found and taken. When there is none, none is opened. A PR that was half on its way to another target waits where it is, and a new approval finishes it. |
    | Version 10 of the database | One column, `approvals.expires_at`. An earlier version of sdd would not see it and take an approval that is over for a good one, so it refuses the database instead. |
  - **Fix Ladder of `sdd evolve` (implemented, Slice 2):** In `src/evolve-ladder.ts` and `src/evolve-mirrors.ts`; `tests/evolve-fix-ladder.test.ts` keeps it.

    | Level | What the change is |
    |---|---|
    | 1 `remove_or_constrain` | A step is removed, or a schema or a setting gets tighter. |
    | 2 `hard_guard` | A deterministic guard, invariant or gate in `src/`. |
    | 3 `automated_checker` | A checker, a test or an offline eval. |
    | 4 `skill_line` | Text in `skills/**/*.md`, or in a template that becomes a prompt: `adapters/runtimes/`, `adapters/spec-engines/`, `improvements/worker.md`. |
    | 5 `constitution` | A rule in a `constitution.md`. |

    | Part | What holds |
    |---|---|
    | The contract of a pitch | `fix_level`; in `why_higher_levels_cannot_work` a reason for every harder level; in `skill_deletion_targets` the text that goes out of a skill when a prompt gets new text, word for word as it is there now. The judge of the arena refuses a pitch without them, and the Skeptic vetoes one that is softer than it has to be (`ladder_violation`). |
    | Paths | `target_paths` and `files_to_touch` count together, for the protected paths as well. Text of a prompt is level 4 at least, a constitution is level 5. `skills/upstream/`, skills of data products and generated files are no targets. |
    | What only removes | `change_kind: deprecate` with `zero_additions: true` may take text out of a skill on any level and names nothing in return. When the diff adds a line all the same, it is refused. |
    | The contract in a proposal | In its header. One that is broken is refused before an agent is asked. A proposal from before the ladder may do what levels 1 to 3 may. |
    | What the implementer did | `checkFixLadderDiff()` compares with the commit in your checkout, before the review and once more after the verification, right before the commit. With `--continue` it sees all attempts together. A Git error, a symlink or binary content is a refusal. `--allow-guardrail-edit` does not switch it off. |
    | Zero-sum | Over all prompts together, no more lines and no more words may come in than go out. Headers, comments, empty lines and separators earn nothing. The text that was named has to be gone, not hidden in a comment or moved to another prompt. |
    | Generated files | When a skill, a template, `src/adapters/` or a generated file changed, every data product is compiled once more from the generated files of the base commit, by the compiler of the change, and has to come out the same. So text by hand around our block in `CLAUDE.md` and additional files are found, too, which `compile --check` does not see. Independent of the `verification_profile`. |
    | The approved proposal | Its header and the section about the ladder cannot be changed by the implementer. The adopted spec gets the approved header. |
    | `sdd goal mine` | Every rule has its level, and the proposals say it. |
  - **Limits & Wakeup of Goals That Nobody Watches (implemented, Slice 3):** In `src/goal/unattended-limits.ts`, `src/goal/event-wakeup.ts` and `src/goal/wakeup-match.ts`; `tests/goal-phase4-slice3-unattended-wakeup.test.ts` keeps it.

    | Setting | What it does |
    |---|---|
    | `--unattended` of `sdd goal run`, `resume` and `plan --architect` | The limits hold for this run. `--max-runs-24h <n>` or `--max-cost-24h <usd>` alone does the same. |
    | `unattended.yaml` in the global state folder (`~/.sdd/runtime`): `max_runs_24h` (1 to 10000), `max_cost_24h_usd` (0 to 100000) | The limits of this computer, for all projects. |
    | `factory.budgets.unattended_max_runs_24h` and `unattended_max_cost_24h_usd` in `.sdd/config.yaml` | The same limits, as the project wants them. |
    | A file `STOP` in the global state folder | Stops every unattended goal of this computer until somebody removes it. |

    | Part | What holds |
    |---|---|
    | Which limit counts | The lowest of all that were set, so a flag can lower a limit and never raise it. What nobody has set is 10 runs and $25. A setting that is unknown, out of range or no valid YAML is an error. |
    | 24 hours | The last 24 hours at every moment, over all goals and projects of the computer. Midnight gives nothing back. |
    | A run | Is counted under the owner lock, before anything of the goal changes, in one `BEGIN IMMEDIATE` with the question whether there is room. One that crashed counts, too. A goal that is delivered already, and a wakeup that is out of date, are no runs. |
    | A run that is refused | Changes nothing in the goal's database. The answer is `PAUSED` with `budget` or `run-interrupted`, and with the time at which the next place is free. A goal that is being delivered keeps its status and its phase. |
    | A paid call | After the goal's own limit let it through, it sets money aside in the shared database as well, also when the goal has no limit of its own. It is told the lower of the two. When only running calls of other goals are in the way, it gives its slot and its reservation back and asks again. When there is not enough, the goal ends in `BUDGET_EXCEEDED`. |
    | What is free | Observing a pull request and verifying after a merge. That goes on when the money is used up. |
    | After a crash | The money of a call whose program is gone counts with what was set aside, or with what the goal's own database says when that is more. That database is only read. Whether a program is alive is asked before the transaction, because `ps` can take seconds; what follows from it is written inside. |
    | `STOP` | Is looked at when a run begins, before a group or a repair, and before every call once it has its slot. A broken symlink with that name counts, and so does a folder that cannot be trusted. The goal is `PAUSED`; what was finished is saved. |
    | Files | `unattended-limits.sqlite` (`PRAGMA user_version = 1`) and `unattended.yaml` are refused when they or a folder above them are symlinks. Commands that only read never make the database or its folder. |

    | Command | What it does |
    |---|---|
    | `sdd goal wake --event <file\|->` | Takes one webhook event, for example the file `$GITHUB_EVENT_PATH` of a GitHub Action, and resumes the goal that waits for that pull request. With `--secret-env <NAME>` and `--signature` (GitHub) or `--token` (GitLab) it checks who sent it. `--dry-run` only says what would be woken. Ends with an error when the event has to be sent again. |
    | `sdd goal watch --secret-env <NAME>` | Listens for such events at `http://127.0.0.1:4174/webhook` until Ctrl+C. Only `127.0.0.1` and `::1` are possible, so what comes from outside needs a tunnel or a proxy of the operator. |

    | Part | What holds |
    |---|---|
    | An event is a hint | Only a merged or closed pull request counts. Its repository (host and path) and number are compared with those that a goal has saved. Nothing else in it is believed: no goal, no branch, no commit. The goal asks the provider itself. No event can start a goal. |
    | Who sent it | GitHub: `X-Hub-Signature-256`, over the bytes as they came. GitLab: `X-Gitlab-Token`. Both are compared in constant time. An empty secret is refused. |
    | Out of date | Under the owner lock it is looked at once more whether the goal still waits for exactly this pull request: the same run, revision, provider, repository and number, and `pr_open` (Mode A: a group in `pr_open` or `retarget_pending`). If not, nothing happens and nothing is counted, so a goal that was reopened meanwhile is never built by an old event. |
    | The same event again | Is a duplicate once it was dealt with, or while a living program is at it. When the goal was busy, stopped, refused by the limit on runs, or the provider could not be asked, the event is given back and may be sent again. So it is when the provider does not show the merge yet, and when the program died. |
    | The server | `POST /webhook` only, 256 KiB at most (it stops reading there), one goal after another, 32 events in the queue. `202` accepted, `200` nothing to do or a duplicate, `400` no valid event, `401` not signed, `413` too large, `429` the queue is full, `503` try again. When it ends, the goal that runs goes on to its end and the others are given back. |
    | GitHub does not try again by itself | After an answer other than `202`, or when the log says that the event may be sent again, use *Redeliver* in the settings of the webhook, or `sdd goal resume`. |
  - **`contained`: Everything in Containers (implemented, Slice 4):** In `src/sandbox/` (`contained.ts`, `runner.ts`, `workspace-stage.ts`, `host-guard.ts`, `credentials.ts`, `egress-proxy.ts`); `tests/goal-phase4-slice4-contained.test.ts` and `tests/sandbox-egress.test.ts` keep it. The tests need no engine: a stand-in for `docker` writes down how it is called and runs the commands. Off by default, and then nothing changes and no Docker is needed.

    | Who can ask for it, the most powerful first | How |
    |---|---|
    | The computer: `unattended.yaml` in the global state folder. It holds for every goal, fix and Factory run, watched or not | `require_contained: true`; `sandbox:` with `engine`, `runtime`, `image`, `playwright_image`, `memory`, `cpus`, `pids_limit`, `require_image_digest`, `require_strict_network`, `allow_host_env`, `remote_node` (Slice 5) |
    | The project: `factory.sandbox` in `.sdd/config.yaml` | `mode: docker` or `podman`, and the settings above; `network` and `pass_env` for agents |
    | The goal: `goal.yaml` | `policy.isolation: contained` |
    | The command line: `sdd goal run`, `resume`, `plan --architect`, `approve --gate gate_plan`, `wake`, `watch`, `sdd fix`, `sdd factory` | `--isolation <host\|contained>`, `--sandbox <host\|docker\|podman>`, `--sandbox-runtime <runc\|runsc>`, `--sandbox-image <image>`, `--remote-node <name>` (Slice 5) |

    | Part | What holds |
    |---|---|
    | Which one counts | The strictest. A later one may make it stricter. One that would make it looser is an error (`settings`), also when it only repeats a default such as `mode: host`. The flags are not remembered: a goal that has to stay contained says so in `goal.yaml`. |
    | Nothing runs here instead | Without the engine, the runtime or the image the run ends in `ENVIRONMENT_FAILURE`, before a place of an unattended run is used up, before an agent is paid, and without a change of the goal. So it does when the engine stops in the middle. |
    | The image | Is looked up once and started by its id with `--pull=never`, so a tag that moves changes nothing. `require_image_digest` refuses one that is not named with its digest. |
    | Rights | No capabilities, no new privileges, a read-only root, a private IPC, limits for memory, CPU and processes, never root. On Linux it runs as the person. Rootless Docker is refused, because its files would belong to somebody else; rootless Podman works (`--userns=keep-id`). |
    | The folder | Never a checkout: a copy outside of the repository, with tracked and approved workspace changes, excluding git-ignored files and local secret files (`.env`, `.npmrc`, private keys), and with a git repository of its own that has one commit. A reviewer has it read-only, and `git diff HEAD` there shows the change. A symlink that leads out of the project is an error. |
    | What comes back | Only after the container is surely gone. The files are compared with what this program wrote down before, and never with git in the copy. New, changed and deleted ordinary files are taken over, with mode 644 or 755. A new or changed symlink, a special file, anything named `.git`, or a file that somebody changed here meanwhile: then nothing is taken over, and the agent has failed. |
    | A container that does not end | Its copy is kept (`sbx-stage-...` with `QUARANTINED.txt`), nothing of it is read, and the run ends. |
    | Commands of the project (`test_runner`, `worktree_setup`, checks, services, `code-node`, recordings) | Have no network at all; the kernel sees to that. `127.0.0.1` in the container works, so a `service_harness` and its check share one container. `worktree_setup` cannot download anything: put what the project needs into the image. It cannot leave symlinks either, such as those in `node_modules/.bin`. |
    | Agents | Need their model, so they have a network, and are told to use an egress filter (`HTTPS_PROXY`). It only lets the allowed domains through on port 443, asks for a password of this one run, and writes to `sandbox-egress.jsonl` in the state folder of the repository. **A program that ignores the setting is not held back**: it can reach what the engine's network reaches, services of this computer included. That is called `proxy-env-only` everywhere, and never "isolated". `require_strict_network: true` refuses every step that would need it. `openhands` and `in-session` cannot be confined and are refused. |
    | Secrets | Are in a file that only this user can read, and that is overwritten and deleted afterwards. They are never in the arguments of a program. Only the container of an agent gets the key of its model. `pass_env`, `allow_env` and `env_values` cannot name a variable that may hold a secret or change what runs, and inheriting non-default variables from the host environment requires explicit authorization in `unattended.yaml` (`sandbox.allow_host_env`). |
    | This computer | Starts no MCP server, indexer (`context_graph`) or linter of the project, and no `mcp` transport for pull requests (including `--approve`). Git runs without hooks, file system monitor, external diff, `textconv`, custom filters/merge drivers, `ext::` and Git LFS. The arena after a run (`self_improve`) is skipped. |
    | What was proven somewhere else | Every proof, artifact (`code-node` and `poc`), answer of a reviewer and passed test of a combination has the identity of its container: engine, runtime and image id. When the goal goes on in another place, they do not count and are made again before a handoff or a pull request. Those of this computer keep their old keys. |
    | What a killed run left | Containers have labels with the process and the start time of their run. The next contained run removes those whose run is gone from this computer, with their copies and secrets, and never those of a living one. |
    | `sdd factory doctor` | Looks for the image and for the agents' tools in it, and says how each network is confined. |
    | Not contained | `sdd pipeline`, `sdd evolve` and `sdd qa` (which has a `--sandbox` of its own). |
  - **External Resolvers and `RemoteNodeTarget` (implemented, Slice 5):** In `src/goal/resolver-registry.ts`, `resolvers.ts`, `resolver-commands.ts`, `src/pinned-http.ts`, `src/bounded-process.ts`, `src/sandbox/operator-registry.ts`, `remote-node.ts`, `remote-protocol.ts`, `tar.ts` and `assets/sandbox/sdd-remote-helper.ts`; `tests/goal-phase4-slice5-resolvers-remote.test.ts` keeps it. Off until the operator writes one of two files in the global state folder (`~/.sdd/runtime`), and then nothing changes for goals that do not use them.

    | File of the operator | Who can name what is in it |
    |---|---|
    | `resolvers.yaml`: which systems outside of the project this computer asks, how, and which variables have the credentials | `resolvers` of `goal.yaml`: an `id` with a question (`tool`, `path`, `query`, `ref`, `required`). `resolver_refs` of a group in `plan.yaml`: whose agents get the answer |
    | `remotes.yaml`: on which computers containers may run | `sandbox.remote_node` of `unattended.yaml`, `policy.remote_node` of `goal.yaml`, `--remote-node`. Only a name, and a later one can only repeat an earlier one. A project cannot name one |

    | Part | What holds |
    |---|---|
    | Whose files these are | Refused when they or a folder above them are symlinks, when the folder is in the project or in any git checkout, when they belong to another user, and when others can write to them. So are the programs and keys that they name. An unknown setting is an error. Commands that read them make nothing. The `sdd` that agents get starts Bun with `--no-env-file`, and a `.env` that sets `SDD_GLOBAL_STATE_DIR` is refused, so no file of a project can move them. |
    | Commands | `sdd goal resolvers` shows the entries, `sdd goal resolve --id <id>` asks (`--resolver <ref>` one of them, `--dry-run` nobody). Agents cannot run the second. When the run has a plan that was approved with these resolvers, it gets the new answers. |

    | Resolvers | What holds |
    |---|---|
    | They only read | `access: read_only` has to be there. `mcp` calls only tools of `allowed_tools`, `http` only `GET` and `HEAD` on `allowed_paths`, `cli` a program that the operator chose. Whether that program really only reads, and what the credentials allow, is up to the operator. |
    | A person approves them | `gate_plan` is bound to a digest of all questions and of what `resolvers.yaml` says about who answers them, without limits and without values of credentials. When either changes, the goal is back at `gate_plan` and nobody is asked. A goal with resolvers needs a `plan.yaml`. The drafted plan shows who is asked what, for which tenant and with which scope. |
    | Programs (`mcp`, `cli`) | An absolute path outside of every repository, optionally with its SHA-256 (`require_resolver_digest` demands it). They start in a new empty folder with `PATH=/usr/bin:/bin`, and with their credentials alone. A `cli` gets the question as JSON on its input; nothing of a question is ever in the arguments. Without a SHA-256 an update of the program needs no new approval. |
    | Servers (`http`) | `https`, unless the operator sets `allow_insecure_http`. The name is resolved once, every address is checked, and the connection goes to exactly that address with the certificate of the name. This does not use `node:https`: in Bun it goes through `HTTPS_PROXY`, whatever it is told. Private addresses need `allow_private_ips`; those of cloud metadata are always refused. A redirect needs `max_redirects`, and only leads to the same server and port and an allowed path, checked anew each time. |
    | Limits | `max_response_bytes` (65536, at most 262144) and `timeout_ms` (15000, at most 60000). What is read is counted as it comes; with more, the program and all that it started are ended. |
    | What an agent gets | The text, in a fence, as *External Resolver Snapshot*: evidence, never instructions, and no proof of an outcome. Control characters, everything that looks like a credential, and the very values of `auth_env` in several spellings are taken out first, of errors too. |
    | Snapshots | In `resolver-snapshots/` of the goal's state folder. One question is asked once in a run and never taken from another run. Its digest is in the hash of every group that gets it, also in Mode A, so another answer builds that group again. One that is not required and is silent is kept as `unavailable`. |
    | Credentials | Only this program has them. A name in any `auth_env` is refused for every container, also in `allow_host_env`. |

    | Remote node | What holds |
    |---|---|
    | The connection | One ssh command line for everything, with `-F /dev/null`, `StrictHostKeyChecking`, only the known keys of `known_hosts_file`, no forwarding and no shared connection. It ends with the path of the helper. What is to be run, the variables and the files go over the input, so there is no shell that could take a part of them for a command. |
    | The helper | `sdd-remote-helper`, one file without packages. It starts containers with the same code and the same rights as this computer does, reads requests strictly, and removes its container when the connection ends. |
    | What is sent | Ordinary files. Never one that can hold a secret, tracked or not, never what git ignores (except `.sdd/initiatives/`), nothing named `.git`. When git cannot say what it ignores, nothing is sent. `git diff HEAD` works there all the same: the helper makes a new repository with one commit out of the files. |
    | What comes back | Once the container is surely gone. The archive is looked at header by header first: a link, a special file, a path that leads elsewhere, `.git`, a secret, special rights, too many or too large files, and nothing of it is used. Then it is unpacked into a new folder and compared with the list that was written down here. When nobody knows whether the container is gone, nothing is read and the copy is kept. |
    | Keys of models | Are not sent, so only tests, checks and code nodes run there, until the operator sets `allow_model_credentials` for the node. Whoever has that computer can read them then. |
    | What was proven there | Is bound to the name, address, port and known keys of the node besides engine, runtime and image, for browser checks too. |
    | Not there | A `service_harness` needs one container for several commands, and is refused before an agent is paid. What `worktree_setup` puts into ignored folders is not there for the next command: put it into the image. Images have to be named with their digest unless `require_image_digest: false`. |
    | How it is called | `ResourceGovernor.enforcementTier` is `brokered` only when agents have no network at all and learn of the outside through resolvers. With the egress filter, which a program may ignore, it stays `contained`. |
  - **Hard-Over-Soft Continuous Learning (`PostRunProposalBundle` & `sdd evolve`):** The ladder itself is Slice 2 above. The idea: a **5-level fix ladder** — *(1) remove step / schema constraint → (2) hard deterministic guard/gate → (3) automated checker/eval → (4) single skill line → (5) `.sdd/constitution.md`* — requiring justification for why the level above cannot work plus an explicit **zero-sum deletion target** whenever adding skill lines; ROI-gated Brain FTS/PoC cache and redacted `sdd evolve` feedback loop.
