# Automated Operations, Audit Logs & Troubleshooting Guide

When moving from interactive Pure SDD (`stack.factory: none`) to running automated agents across one or many Data Products, SDD Forge provides **progressive autonomy rungs**, **zero-spend scheduled polling**, **dedicated operations commands** (`inbox`, `doctor`, `board`, `fuzz`, `garden`, `retro`), and a predictable `.sdd/audit/` telemetry hub so humans manage exceptions instead of babysitting agent transcripts.

---

## 1. Progressive Autonomy Rungs (`--rung`)

Climb the automation ladder rung by rung based on the **cost of undo**:

| Rung | Flag / Config | What Agents Do Automatically | Where It Stops for a Human |
|---|---|---|---|
| **Rung 1: Investigate** | `--rung investigate` | Runs read-only Discovery (`explainer`), Requirements Q&A, Spec & Plan | Stops before writing production code (`gate_4_plan`) |
| **Rung 2: Draft *(Recommended)*** | `--rung draft` | Completes **all reversible work** on a branch (discovery -> spec -> plan -> worktree TDD -> 2-axis review -> Stage 6 verify -> ADRs/docs) and generates a **4-box Human Approval Evidence Package** | Parks **once** at `gate_6_promote` before merging the PR |
| **Rung 3: Autopilot** | `--rung autopilot` | Everything in `draft` + auto-merges **low-risk (`ONE_CLICK_UNDO`)** changes | Still pauses for human sign-off on `CLEANUP_UNDO` / `NO_UNDO` diffs (schema/DDL/PII/auth/contract changes) |
| **Rung 4: Full Autopilot** | `--rung full-autopilot` *(or `--autonomous`)* | End-to-end autonomous delivery including PR merge **only after** all mechanical checks, cross-driver reviews, and Stage 6 verification pass | Stops only on `BLOCKED`, `STALLED`, `BUDGET_EXCEEDED`, or `ENVIRONMENT_FAILURE`, and before the merge when [the tests did not run](#6-troubleshooting-playbook) |

> For full driver, budget, watchdog, and `context_board` configuration options, see **[Drivers, Auth & Budgets](drivers-auth-and-budgets.md)**.

---

## 2. Scheduled & Event-Driven Automation (Zero Idle Spend)

> **Critical rule for scheduled runs:** Always pass **`--if-changed`** on cron/scheduled jobs. Before invoking any LLM (or printing a paid estimate), SDD Forge hashes the workspace (`inputs/` + `.sdd/` + source state) and exits immediately with `NO_CHANGE` (`$0.00`) when nothing new requires work.

```bash
# 1. Local cron / CI scheduled run (zero-spend when idle; parks at Gate 6 with Evidence Package when work is done)
bun run factory run -- --driver claude-cli --rung draft --if-changed --preflight --yes

# 2. Scheduled via GitHub Actions (nightly or hourly)
#    Runs `bun run factory run -- --driver claude-cli --vcs github --rung draft --if-changed --yes`
#    and posts the generated 4-box Approval Evidence Package to the PR.

# 3. Scheduled or Webhook-Driven via Kestra (visual Pause forms for Gate 2..6 approvals)
bun run stack -- --factory headless --factory-runner kestra
# Import `.kestra/sdd-factory.yaml` into Kestra (or run `docker compose -f infra/kestra-openhands/docker-compose.yml up -d`)

# 4. Ticket-Driven via OpenAI Symphony (auto-runs when a Linear/Jira ticket moves to Ready)
bun run stack -- --factory headless --factory-runner symphony
```

What `--if-changed` does depends on how the last run ended:

| The last run | The next scheduled run |
|---|---|
| Finished, or waits for an approval | `NO_CHANGE`, exit code 0 |
| Got stuck on the work itself: repairs used up, tests or checks fail, an agent changed nothing | `NO_CHANGE`, but it says "still BLOCKED" with the reason and ends with exit code 1. No agent starts until something changes |
| Reached the [cost limit](costs-and-limits.md) of its initiative | `BUDGET_EXCEEDED` again, exit code 1. No agent starts until the limit is higher |
| Stopped for a reason that can pass by itself: a login, the network, a time limit | Tries again |

- **What counts as a change:** the product's files and settings, committed or not, and the initiative's own branch with the folder it is checked out in. Commits to other products do not count while the initiative has its own branch.
- **To try again without a change,** start the run without `--if-changed`. It gets new repair rounds.
- **An approval always counts:** `factory resume --approve <gate> --if-changed` records it and goes on.
- **The runner must keep its folder.** The comparison is stored in `.sdd/audit/last-run-fingerprint*.txt`, which is not committed. In a fresh clone, as on GitHub-hosted runners, there is nothing to compare with, so every scheduled run starts agents if there is work left. Use a self-hosted runner or Kestra with a permanent folder, or start the run by an event instead of a clock.

---

## 3. Daily Morning Triage with `factory inbox`

When multiple Data Products or parallel sharded initiatives run overnight, tech leads and Data Stewards should never hunt through logs or check ten branches. Run one command:

```bash
bun run factory inbox
```

`factory inbox` scans every product under `data-products/**` (plus every sharded initiative under `.sdd/initiatives/*`) and prints a single actionable digest grouped into three buckets:

1. **Needs Your Approval (`PAUSED_FOR_GATE` / `PAUSED_FOR_ANSWERS`)** — shows the exact gate, undo-cost tier (`ONE_CLICK_UNDO` / `CLEANUP_UNDO` / `NO_UNDO`), the path to the **4-box Human Approval Evidence Package** (`.sdd/audit/approval-package-<gate>.md`), and the ready-to-paste resume command:
   ```bash
   # Inspect the 4-box Evidence Package (What Changed | Verification Proof | Risks & Undo Cost | Exact Approve Command)
   cat data-products/commerce/customer-orders/.sdd/audit/approval-package-gate_6_promote.md

   # Approve and resume default initiative (or pass --initiative <id> for sharded initiatives, --driver <id> to override)
   bun run factory resume -- --approve gate_6_promote --actor "tech_lead" --driver claude-cli --yes
   bun run factory resume -- --initiative add-refund-metrics --approve gate_6_promote --actor "tech_lead" --yes
   ```
   **Sample `factory inbox` output:**
   ```text
   === SDD Forge Morning Inbox ===
   [NEEDS APPROVAL] customer-orders (initiative=add-refund-metrics) -> gate_6_promote [CLEANUP_UNDO]
     Package: .sdd/audit/approval-package-gate_6_promote.md
     Resume : bun run factory resume -- --initiative add-refund-metrics --approve gate_6_promote --actor "<you>" --yes
   [HEALTHY] lviv-weather-forecast (stage=done, trust=OK, revert_rate=0.0%)
   ```
2. **Blocked / Stalled / Environment Failures** — surfaces stuck runs, exhausted fix cycles, or CLI quota/auth failures with the exact blocker reason.
3. **Healthy / Completed** — confirms green products plus trust-calibration status (`merged`, `reverted`, revert rate).

> **Tip:** Schedule `bun run factory inbox -- --quiet` in a morning job and post its output to Slack or Teams. It lists only what waits for a person and prints nothing when nothing does, so a message always means work:
> ```bash
> todo=$(bun run factory inbox -- --quiet)
> if [ -n "$todo" ]; then post-to-slack "$todo"; fi   # post-to-slack: your own command
> ```

---

## 4. Continuous Health, Preflight, Fuzzing & Retros (`$0.00` Offline)

Run these commands regularly (locally or in CI — all execute at **`$0.00`** LLM cost):

| Command | When to Run | What It Does |
|---|---|---|
| **`bun run ui`** *(or `bun run factory ui`)* | During live runs / post-run review | Launches the strictly **read-only loopback (`127.0.0.1`)** Live Factory Dashboard & Deterministic Run Replay (one-time bootstrap token -> `HttpOnly; SameSite=Strict` cookie, SSE live updates, interactive step scrubber + cumulative token/cost sparkline, active in-flight workers, gates, spend, and [what went wrong](#passing-on-what-went-wrong)). The Overview searches (`/`), filters, and sorts all data products; click one to open its summary and scope every tab to it (shareable `#product=<id>/<initiative>` link, browser Back or `Esc` returns to all products). Pass `-- --export <file.html>` for a self-contained offline HTML replay snapshot (zero external CDNs, SHA-256 CSP, secrets/emails redacted). |
| **`bun run factory doctor`** | Before live runs / after CLI upgrades | Probes configured CLI driver binaries, required capability flags (fingerprint-cached), and `.mcp.json` stdio MCP handshakes (`--strict`, `--json`). |
| **`bun run factory board`** | During/after multi-wave runs | Inspects the opt-in file-backed DeLM Shared Context Board (`list [--all]`, `grep <q>`, `clear`). Agents write it for each other. What waits for *you* is on another one, `sdd goal board`. |
| **`sdd goal board`** | Before you start, and when somebody asks how far it is | Shows what waits for a person in all goals, with the question, what is proven and the command for a yes. See [Goals: What Waits for You](goal-driven-development.md). |
| **`bun run factory fuzz`** | Every PR / nightly CI | Runs the 8-probe adversarial fuzz suite + live read-only SQLite mart invariants (duplicate keys, NULL/negative amounts, orphan customers, PII leaks, idempotent double-runs). Triages failures into **`REGRESSION`** (blocks CI) vs **`PRE_EXISTING`** against `.sdd/audit/fuzz-baseline.json`. |
| **`bun run factory garden`** | Weekly / before release | Audits structural repo health (`0–100` score): leftover `TODO`/`FIXME`, `: any` casts, missing seam tests and `adr_ref` links. Also names exports that nothing uses, and checks [rules of your own](#rules-of-your-own-for-the-garden). Pass `-- --emit-plan` to turn findings into reviewable draft cleanup tasks. |
| **`bun run factory problems`** | When something goes wrong often, or before you ask for help | Shows what went wrong in the last 30 days (`-- --days 90` for another time): codes, in how many runs and in which stage, merges that were undone, the version, and the tools, models and settings in use. Made to be passed on although your project is private, see [below](#passing-on-what-went-wrong). |
| **`bun run factory retro`** | After live Factory runs / sprint retro | Analyzes `.sdd/audit/factory-runs.tsv` and timelines: attributes failures to **Harness vs. Loop vs. Graph**, separates `[silence_timeout]` vs `[wall_timeout]`, flags re-read/cache token waste, audits schedule no-op efficiency, and computes cost per accepted artifact. Pass `-- --emit-constraints` (Stage 7) to emit reviewable YAML constraint proposals. |

### Rules of your own for the garden

`bun run factory garden` reads one rule from each file `.sdd/garden-rules/<id>.yaml`. A rule is data, never a program:

```yaml
version: 1
id: no-console                 # the name of the file
status: active
severity: medium               # high | medium | low
message: Console output in the service
fix: Use the logger.
paths: ["src/**/*.ts"]
exclude: ["src/cli/**"]        # may be left out
match: { regex: 'console\.log\(', in: code }   # code: without comments and texts | comments | raw
```

- A regular expression sees one line at a time. One that could take for ever, such as `(a+)+`, is refused.
- A rule with the id of a built-in one replaces it: `todo-marker`, `unchecked-any`, `type-or-lint-suppression`, `no-empty-catch`, `no-debugger`, `no-bare-except`.
- A wrong rule or a draft stops the command. A rule that was skipped is named in the report: that is not the same as clean.
- Unused exports, the last three built-in rules and your own ones are advice. The score counts what it always did.

**Patterns of code.** With `match: { ast_grep: { language: typescript, pattern: 'console.log($A)' } }` a rule needs [ast-grep](https://ast-grep.github.io) on your computer, and runs only with `-- --ast-grep`. The program of that name in `node_modules` is never started, and none at all where the project has to run in containers.

**Rules that reviews suggest.** `-- --propose-rules` looks for kinds of findings that came back in another goal, and puts drafts into `.sdd/audit/garden-rule-proposals/`. They have no text of the findings and do nothing. Fill in `match`, set `status: active`, and move the file to `.sdd/garden-rules/`.

**Unused exports.** An export counts as used when its name is anywhere else in the repository, also in a text, JSON or HTML. So it misses some, but rarely calls a living one dead. Exports of types alone and Python are not looked at. For a second opinion run [knip](https://knip.dev) yourself. SDD Forge never starts it, because it runs the settings of the project.

### Passing on what went wrong

SDD Forge never sends anything. When you want to tell somebody how it works for you, run `sdd factory problems`, read what it prints, and pass it on in the way your company allows: aloud, or as a copied text.

| In it | Never in it |
|---|---|
| Codes such as `tests-failed`, and in how many runs and stages | Messages, code, commands and paths |
| The version, such as `0.1.0 (bc4419e)` | Names of people, products, files, tables and columns |
| Settings that are a number, yes or no, or a choice from a list | Everything that is written freely, such as branch names and addresses |
| Tools and models of the vendors | The name of a model of your own |
| How many tables, columns and quality rules, and the version of the standard | What is in them |

The **Goals tab** of `sdd factory ui` shows where every goal is and, when one has stopped, why and what to do next. Below are the latest runs of tests and tools, also those that were killed or ran out of time, with the path of the log. The logs are in `<git dir>/sdd-state/tool-logs/`.

For all goals together: `sdd goal board` shows what waits for you and how to say yes, `sdd goal digest` says what happened while you were away, `sdd goal scorecard` what a delivered outcome costs and which checks and skills do not earn their keep, and `sdd goal mine` what people had to correct more than once. They only read and ask no agent.

The **Problems tab** of `sdd factory ui` shows the same for the last 30 days, with a button to copy the summary. It also has what is only for you: "Show records" opens the short text of each problem and the run it belongs to.

These records stay on the computer they were made on, in `.sdd/audit/incidents.jsonl`. Git ignores that file, and a page exported with `--export` leaves the texts out. [Privacy and Problem Summaries](privacy-and-problem-summaries.md) has everything that is recorded, for when your company wants to know.

---

## 5. Data Product Directory Anatomy (What Lives Where)

Every Data Product under `data-products/<domain>/<product>/` cleanly separates **user inputs**, **canonical SDD state**, **audit & debugging logs**, **living documentation**, and **generated projections**:

```text
data-products/<domain>/<product>/
├── inputs/                                     # Structured human inputs (onboard.yaml, requirements*.md, docs/, schemas/, samples/, evals/, sources.yaml)
├── .sdd/                                       # Canonical SDD State, Specs, Logs & Governance (Source of Truth)
│   ├── config.yaml                             # Stack, governance profile, packs, factory preset/rung/drivers, VCS, budgets, mcp_policy, context_board
│   ├── context.yaml                            # Live state machine: current stage, gates, tasks, open issues, rejected_approaches, inputs_sha
│   ├── constitution.md                         # Immutable safety, PII, idempotency & runtime rules
│   ├── glossary.md                             # Canonical domain terms & formulas
│   ├── tools.yaml                              # Logical capabilities -> CLI scripts & MCP servers
│   ├── inputs-manifest.md                      # Compiled pointer-first index of inputs/ (SHA-256 + headings; zero raw sample/eval values)
│   ├── tickets/                                # Product briefs & local tickets
│   ├── skills/                                 # Product-scoped skills (manual drop-in or Skill Scout)
│   ├── skills-lock.json                        # SHA-256 lockfile for pinned product-scoped skills (`bun run skills check`)
│   ├── specs/<initiative>/                     # Canonical spec.md, design.md, tasks.md, current-state.md
│   ├── initiatives/<other-id>/                 # Isolated state & artifacts for parallel sharded initiatives
│   ├── adr/                                    # Auto-synced Architecture Decision Records (0001-*.md + README.md)
│   ├── prs/                                    # Local Git PR ledger (PR-1.md + PR-1.yaml: diffs, findings, attestation, approvals, merge SHA)
│   ├── graph/                                  # Auto-refreshed Data Product Context Graph (context-graph.json, summary.md) [gitignored]
│   └── audit/                                  # PRIMARY DEBUGGING, TELEMETRY & EVIDENCE HUB
│       ├── <initiative>.tsv                    # Append-only chronological audit trail (every scan, worker, review, gate, reconcile, VCS op)
│       ├── factory-timeline.json               # Detailed JSON trace of the latest run (steps, models, durations, timeouts, tokens, USD, issues)
│       ├── factory-runs.tsv                    # Cross-run ledger (status, rung, fix cycles, tokens, USD) — powers `factory retro`
│       ├── incidents.jsonl                     # What went wrong in each run: code, stage, version and a short text
│       ├── resolved-issues.jsonl               # Auto-archived `status: fixed` findings pruned from `.sdd/context.yaml#issues` on clean pass; builders of later waves are told the last ten
│       ├── approval-package-<gate>.md          # 4-box Human Approval Evidence Package (artifacts, ADRs, checks, undo tier, approve cmd)
│       ├── slices/<runId>-T-XX.md              # Exact task-scoped REQ-* spec slice handed to each Stage 4 worker
│       ├── execution-dag.{md,html}             # Visual Execution DAG (`bun run report -- --dag`): agents, waves, skills, edges
│       ├── fuzz-baseline.json                  # Baseline of known fuzz probes for REGRESSION vs PRE_EXISTING triage
│       ├── fuzz-backlog.md                     # Pre-existing fuzz findings tracked separately from release-blocking regressions
│       ├── garden-tasks.yaml                   # Reviewable tech-debt micro-tasks emitted by `factory garden --emit-plan`
│       ├── garden-rule-proposals/              # Drafts of rules by `factory garden --propose-rules`, for a person to complete [gitignored]
│       ├── postmortem-constraints.yaml         # Stage 7 guardrail proposals emitted by `factory retro --emit-constraints`
│       └── last-run-fingerprint.txt            # Workspace hash powering `$0.00` `--if-changed` no-op detection
├── odps.yaml                                   # Open Data Product Standard (ODPS)
├── contracts/odcs/<product>.odcs.yaml          # Open Data Contract Standard (ODCS) linked to live tables
├── docs/SOLUTION-ARCHITECTURE.md               # Auto-generated As-Designed / As-Built architecture doc with Mermaid diagrams
├── src/ · scripts/ · tests/ · app/             # Implementation, reconciliation scripts, tests & serving app
├── data/                                       # Local warehouses / Iceberg / SQLite databases [gitignored]
└── .claude/ · .agents/ · .agent/ · openspec/ · CLAUDE.md · AGENTS.md · GEMINI.md · .mcp.json   # GENERATED — text outside the SDD-FORGE markers and your own JSON entries are safe to edit
```

---

## 6. Troubleshooting Playbook

| Symptom / Question | Exact File or Command to Inspect | How to Fix / Recover |
|---|---|---|
| **Factory stopped with `BUDGET_EXCEEDED`** | `bun src/cli.ts cost` *(what it was spent on)* | Nothing is lost. The message has the command to go on with a higher limit: `factory resume --max-cost <usd>`. Many repairs mean that the spec or the task is unclear: fix that first ([Costs and Limits](costs-and-limits.md)). |
| **Factory stopped with `BLOCKED` or exhausted `max_fix_cycles`** | 1. `bun run factory inbox`<br>2. `tail -n 40 .sdd/prs/PR-1.md` *(full blocking findings with file:line evidence)*<br>3. `.sdd/context.yaml` (`issues:` & `rejected_approaches:`) | Fix the root cause (or update a cross-task shared file if a single task hit an `output_paths` boundary), run your tests, and resume `bun run factory run` — completed stages and tasks are preserved automatically. |
| **The tests fail with `Test runner exited 0 with no test summary / 0 executed tests`** | `test_runner` in `.sdd/tools.yaml`, and the log that the message names | The test runner ended without an error, but it ran no test, or its output does not say so. Look for a filter that matches nothing, tests that are all skipped, or output that goes to a file. |
| **A run warns `[TESTS] No tests will run before the reviews`, or autopilot waits for approval because a change is "not covered by an automatic test run"** | `test_runner` in `.sdd/tools.yaml` | Nothing failed, but nothing was checked either, so no autonomy rung merges the change by itself. Set `test_runner.command` (such as `bun test`), and keep `validation` in its `stages`. A change that already waits needs your approval once: its reviews are over. |
| **Worker killed with `[silence_timeout]` vs `[wall_timeout]`** | `bun run factory retro` + `.sdd/audit/factory-timeline.json` (`timeoutKind`, `lastActivityAgoMs`) | For `[silence_timeout]`, run `bun run factory doctor` to check hung MCP servers or CLI auth (or raise/disable `silence_timeout_ms: 0` for quiet reasoning models). For `[wall_timeout]`, split oversized task slices or increase `per_worker_timeout_ms`. |
| **Preflight failed with `ENVIRONMENT_FAILURE` at `$0.00`** | `bun run factory doctor` | Follow the printed `Fix:` remediation (install/upgrade CLI binary, fix broken `.mcp.json` server command, or fix `factory.mcp_policy.allowed_tools`). |
| **Need chronological proof of what ran and when** | `tail -n 30 .sdd/audit/<initiative>.tsv` and `.sdd/audit/factory-timeline.json` | Every worker dispatch, phase review, fix cycle, gate approval, reconciliation checksum, and PR merge is logged with timestamps, actors, verdicts, and redacted details. |
| **An implementer missed a requirement or built the wrong thing** | Inspect `.sdd/audit/slices/<runId>-T-XX.md` and the task's `spec_refs` / `output_paths` in `.sdd/context.yaml` | Confirm the task maps all required `REQ-*` IDs in `spec_refs` and declares every file it needs in `output_paths`; re-run `bun run compile` before resuming. |
| **A previously approved gate or review suddenly went `STALE` / re-prompted** | Check `invalidated_reason` under `.sdd/context.yaml#gates` or `#phase_reviews` | Expected safety behavior: an upstream artifact (or `inputs/` file SHA-256) changed after approval. Review the updated artifact and re-approve or let `--rung draft` re-verify. |
| **"The container ... could not be removed"** in a contained run | `docker ps -a --filter label=sdd.managed=true` | Its copy was kept and nothing of it was used. Remove the container with `docker rm -f <name>` and resume; then delete the folder that the message names |
| **Stage 6 live verifier failed on outbound HTTP or `localhost` socket inside Codex** | Inspect `factory-timeline.json` (`failureKind` / `runtime_verify:sandbox_fallback`) | SDD Forge automatically detects Seatbelt/sandbox network & socket errors and retries once with `factory.verifier_fallback_driver`. Pin `factory.verifier_fallback_driver: "claude-cli"` in `.sdd/config.yaml` or pass `--verifier-driver claude-cli`. |
| **Token spend looks high or scheduled runs keep failing** | `bun run factory retro` + `.sdd/audit/factory-runs.tsv` | Inspect `re-read/cache share %`, top expensive steps (`[SLICE]` / `[SCRIPT]` tags), Harness vs. Graph failure attribution, and ensure scheduled jobs pass `--if-changed`. |
| **`compile:check` failed in CI** | `bun run compile -- --check` | Someone hand-edited a generated projection (`.claude/`, `.agents/`, `openspec/`, etc.) or forgot to recompile after editing `.sdd/`. Run `bun run compile` and commit the synced output. |
| **Factory stops with "You have uncommitted changes in files the next tasks will write"** | `git status` | The Factory never commits, stashes or reverts files you had uncommitted when the run started. Commit or stash the named files so a task can write to them, then run `factory resume`. |
| **An agent cannot edit ("This checkout is shared"), or `git commit` says "only changes by merging"** | `governance.protect_checkout` in `.sdd/config.yaml` | Work in a worktree on a branch of its own. How to take existing changes along, or to do it anyway: [Working in Parallel](working-in-parallel.md#make-agents-follow-it). |
| **A run stops with "(worktree_setup in .sdd/tools.yaml) failed", or tests miss `node_modules`** | The output in the message | Runs work in a new folder that has only what is in git. [Say how to install the rest](working-in-parallel.md#when-a-new-folder-is-missing-something). |
| **Orphaned git worktrees or leftover branches after `Ctrl+C` / crash** | `git worktree list` and `git branch` | Re-run `bun run factory run` — startup recovery-as-reconciliation automatically cleans orphaned `sdd-factory/*` worktrees before dispatching any worker. |

---

## 7. Quick Debugging Command Cheat Sheet

```bash
# 1. Cross-product status & pending human approvals (start here every morning)
bun run factory inbox

# 2. Zero-cost driver binary/flag & MCP handshake preflight
bun run factory doctor

# 3. Live Factory Mission Control (read-only by default; pass --control for interactive Gate approvals & Run controls)
bun run ui
bun run ui -- --control --open
bun run ui -- --export ./reports/factory-replay.html

# 3b. Opt-in: agents, tests and checks in containers, or not at all (zero Docker required by default)
docker build -f assets/sandbox/Dockerfile.worker -t sdd-forge-worker:local --build-arg AGENT_PACKAGES="@anthropic-ai/claude-code" .
bun run factory doctor -- --isolation contained    # is the engine there, the image, and the agent's tool in it?
bun run factory run -- --isolation contained       # or --sandbox docker|podman; add --sandbox-runtime runsc on Linux with gVisor

# 4. Detailed state machine, active in-flight workers & next deterministic action for the active product
bun run factory status
bun run status -- --dag

# 4. Inspect full PR diff summary, review findings, attestation, and approvals
bun run pr list
bun run pr view PR-1

# 5. Inspect opt-in shared context board (when factory.context_board.enabled: true)
bun run factory board list
bun run factory board grep "error"

# 6. Read the chronological audit log & cross-run cost/status ledger
tail -n 30 data-products/<domain>/<product>/.sdd/audit/<product>.tsv
cat data-products/<domain>/<product>/.sdd/audit/factory-runs.tsv

# 7. Deep operational retrospective (failure layers, timeout breakdown, token waste, schedule health)
bun run factory retro
```
