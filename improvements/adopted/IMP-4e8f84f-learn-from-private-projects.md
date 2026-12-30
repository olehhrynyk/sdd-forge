---
id: IMP-4e8f84f
slug: learn-from-private-projects
title: "Learn from private projects: failure codes, a Problems view, and the Factory on its own repository"
origin: person
layer: Harness
status: adopted
change_kind: add
created_at: "2026-12-23T08:00:00Z"
---

# IMP-4e8f84f: Learn from private projects

> **A plan from a discussion with the repository owner, not from the arena.** Each step is a change of its own that a person merges. All steps (1a, 1b, 2, 3, and 4) are built, hardened, and verified with full `bun run check:all` (`2976/2976` tests across 168 files, `115/115` evals).

## 1. Goal

**In the end** the Factory runs and repairs by itself and only reports problems. How much it may do alone is decided per project, from that project's own record.

**This plan** makes that record trustworthy and lets us learn from it. Making the Factory work alone is not part of it: that needs more experience first.

## 2. What we have to respect

Most teams use SDD Forge on projects they cannot show to anyone. So:

- **Nothing is sent, ever.** What a team wants to tell us, a person reads first and passes on in the way their company allows: aloud, or as a copied text.
- **Fine to tell:** codes, counts, the stage, the version, and settings.
- **Never:** secrets, data, code, texts of messages, and names of people, companies, products, files, tables or columns.
- Improvements travel to teams with updates.

## 3. Where we are

| Part | Today | Gap |
|---|---|---|
| Failures in a run | `.sdd/audit/incidents.jsonl`: failed steps, reviews, rejected approvals. Secrets are removed, repeats are counted across runs | Named by step (`FIX_CYCLE:implementer`), not by what went wrong. `classifyFailureLayer` guesses the rest from words in the text |
| Stops of a run | The status is in `factory-runs.tsv` | A run that was killed, or a crash of `sdd`, leaves no record |
| Merges | `trust-outcomes.jsonl` records each merge by itself | An undone merge counts only if a person runs `sdd factory outcome`. The record looks better than it is |
| Proof before working alone | `min_clean_merges_for_autonomy` | The default is 0, so no proof is needed |
| Dashboard | Got the five most frequent failures of each initiative | Never showed them (`topHotspots` was not used in `assets/factory-ui`) |
| Version | `sdd version` prints `0.1.0` | It never changes, so nobody can say which version a problem happened in |
| This repository | Before step 4: work is done in sessions by hand, or with `evolve apply` | The Factory is not set up here, so we do not use what we ask others to use |

Both record files stay on the computer they were made on (Git ignores them). That is right and stays so.

## 4. Step 1: codes for what goes wrong

A fixed list in one new file, `src/factory/problems.ts`. The code is set **where the problem happens**, never guessed from text. Words instead of numbers, because people say them aloud.

| Code | Counted when |
|---|---|
| `tests-failed` | The project's own tests fail |
| `check-failed` | A check of SDD Forge fails: a missing part in a document, a leftover, a possible secret |
| `review-blocked` | A reviewer finds something that has to be fixed |
| `verify-failed` | The last step runs the finished change, and it does not do what it should |
| `repair-gave-up` | The allowed repair rounds are used up |
| `stalled` | A repair changes nothing, and the same problem comes back |
| `agent-timeout` | An agent is silent or works for too long |
| `agent-failed` | An agent's program ends with an error, or its answer cannot be read |
| `no-change` | The agent changes no file |
| `out-of-scope` | An agent changes files it may not change |
| `environment` | A login, a tool, the network or the plan's credit is missing |
| `budget` | The limit for cost, tokens or time is reached |
| `settings` | The settings or the input files have to be corrected before an agent is paid |
| `local-changes` | Uncommitted changes or a branch in a person's own folder are in the way |
| `busy` | Another run holds what this one needs |
| `tasks-collided` | Two tasks of one run change the same lines |
| `merge-refused` | The change is approved, but cannot be merged |
| `rejected-by-person` | A person rejects an approval |
| `other` | Everything else. When this is common, the list needs a new code |
| `merge-undone` | A merge of the Factory is reverted |
| `bug-after-merge` | A person says that a merged change was wrong (`sdd factory outcome`) |
| `decision-restored` | An agent changed an approval, and the Factory put it back |
| `run-interrupted` | The process ends in the middle of a run: Ctrl+C, killed, or the computer is turned off |
| `sdd-crashed` | A mistake in SDD Forge itself |

- **More than first planned.** Reading every place showed that stops such as "your own files are in the way", "another run is busy" or "the server refused the merge" would all have been `other`, or looked like a crash.
- **A run that a person pauses is no problem** and gets no code.
- **Size:** about 60 places in `src/factory/orchestrator.ts` name their code. A test reads the file and fails when a new one does not.
- **One guess is left, and it is old:** whether an agent's program failed because of a login or a limit can only be read from what it prints (`classifyWorkerFailure`).
- **What a record gets in addition:** `code`, `stage` (such as `specification` or `implementation`) and `version`. The short text (`sample`) stays for the team's own use and never appears next to the counts.
- **Counting:** by run. A run can leave several records with the same code, because each keeps its own short text; it still counts once.
- **`merge-undone`:** the Factory writes down which commits a merge brings. At the start of a run (also `sdd fix`) and in `retro`, it reads the reverts in the base branch, here and as last fetched from the server, and looks them up. It follows the story: a change that was brought back counts as `restored`, and the trust is as before. A merge counts as undone as long as any part of it is. Not noticed, and the view says so: undoing without `git revert`, and a single commit of a merge from before this version or one that the server rewrote. The dashboard only reads, so it does not look by itself.
- **`run-interrupted`:** every run keeps a file while it works (`src/factory/live-state.ts`). When the process of such a file is gone, the next run or `retro` in the same folder records it. Ctrl+C counts too: noticing it would take a handler that could swallow it. A cancel in the dashboard is a person's decision and leaves nothing behind.
- **`sdd-crashed`:** only mistakes of our own code (`TypeError` and the like), with the place in our code. That includes a wrong setting that makes it stumble instead of saying what is wrong. An error with a message for a person is wrong use, or during a run the code of what it says (`busy`, `environment`, ...).
- **Version:** `sdd version` also names the commit, as in `0.1.0 (bc4419e)`. `bun add` leaves it in a file named `.bun-tag`; a checkout asks Git.

**A side effect to announce:** undone merges now count, so a project on `autopilot` can drop back to `draft` by itself. That is the purpose of the 5% limit, but the release notes have to say it.

## 5. Step 2: the Problems view

- **A new tab `Problems`** in the dashboard, for the selected project: code, a plain explanation, stage, number of runs, last time, and trend against the 30 days before. Below it: merges that held and merges that were undone.
- **Opening one** shows the short texts and the run it belongs to. Only there, and only on that computer: a page made with `--export` leaves them out, because it is meant to be given to others.
- **A summary to pass on**, in the tab and as a command. 30 days by default, `--days` for another time:

```
$ sdd factory problems
SDD Forge 0.1.0 (d62d33c)
Last 30 days: 14 runs, 9 merges (8 still there, 1 undone)

What went wrong, and in how many runs:
    5  tests-failed  in implementation 4, validation 1  (1 in the 30 days before)
       The project's own tests failed.
    1  merge-undone  (0 in the 30 days before)
       A merged change was undone with git revert.

Agents:
  claude-cli, sonnet, low effort      explainer, interviewer, spec_author, planner, implementer
  codex-cli, gpt-6.2-sol, low effort  answerer, stage_reviewer, reviewer_standards, reviewer_spec, adversarial_critic, verifier

Settings (the others are as usual):
  domain_packs                data-engineering, open-data-product
  factory.autonomy_rung       draft
  factory.max_fix_cycles      5
  ...

Contracts:
  1 product, Bitol ODPS v1.1.0
  3 contracts, ODCS v3.1.0
  8 tables, 41 columns, 12 quality rules (library 8, sql 4)
```

- **Which settings are shown** is decided by `schemas/config.schema.json`, not by a list somebody has to maintain: numbers, yes or no, and values from a fixed choice, plus packs, tools and models that SDD Forge knows by name. Free text is left out, also when it is new in the schema, and so is every setting the schema does not know. The few that always matter are always there, the others only when they are not as `sdd onboard` or SDD Forge itself sets them.
- **Contracts** are only counted, with the version of the standard. No names.
- `topHotspots` is removed from the dashboard's data. It was never shown, and this replaces it.

## 6. Step 3: from a summary to a fix

1. A team passes on a summary, together with what annoyed them most. That is often not in any code.
2. **Notes about a team stay out of this repository, because it is public**, and `improvements/inbox/` is committed. They go into a new folder that Git ignores (`improvements/inbox/private/`), which `evolve` reads as well.
3. Only the problem itself becomes public, in our own words. We rebuild it here with the same settings and made-up data and keep it as a test (`tests/`, or `e2e/scenarios/` when it needs real agents). If we cannot rebuild it, the note says so and waits for the next summary.
4. The fix reaches the teams with an update. The next counts show whether it helped.

A page in `docs/guides/` says what is recorded, where it is and what the summary contains, so that a team can ask its company before it starts.

**As built** ([Privacy and Problem Summaries](../../docs/guides/privacy-and-problem-summaries.md)):

- **Not committed, also when forced:** the secret scan, the commit hook (without Bun as well) and the worktrees of `evolve` refuse a file of the folder. `evolve inbox add --private` writes there, and a public item cannot be made from it.
- **The models do not get the note, only its problem.** `src/private-notes.ts` takes out the header, private sections, names, addresses, links, paths and credentials before anything is sent. A note that it cannot cut up safely is not used.
- **Nothing public repeats it.** An idea with a name from a note, or with six words in a row or 36 characters of it, is rejected as `private_note_leak`, in whatever field it is, and the log is cleaned before it is written. The program knows only the names that the header of the note declares, so the problem has to be written in our own words all the same.

## 7. Step 4: the Factory on this repository

This is where we see every detail, and it is our first serious project that is no data product.

- **Set up** `.sdd/config.yaml` at the root: no domain packs, `autonomy_rung: draft`. Always with `--root .`, because `.sdd/workspace.yaml` names a data product as active and wins. Commands without `--root` keep working as today.
- **Three fixed rules**
  1. The Factory is started from the shared checkout on `main`. The changed version never builds or judges itself.
  2. Changes to approvals, guards, secret scanning, tests that get deleted, and evals always need a person. New setting `factory.needs_person_paths`, on top of `needs_person`, which already keeps large fixes from merging by themselves. `checkAntiGuardrailWeakening` moves from `evolve` to where both can use it.
  3. Nothing merges by itself.
- **First jobs, each with `sdd fix`:**
  - `evolve apply --continue` loses the reviewer's reason when the agent changed nothing in that round. *(Fixed in Steps 3–4.)*
  - `evolve ab --live` starts agents without an objective and pointers, so it cannot work. *(Fixed in `c260a66`.)*
- **After five to ten fixes** we look at our own Problems view: which codes, where a person had to step in, cost and time compared with doing it in a session.
- **As built** ([how to use it](../../docs/guides/developer-customization.md#72-working-on-sdd-forge-with-sdd-forge)):
  - **Rule 1** is checked before anything is spent (`src/self-run.ts`): the program that runs is the shared checkout, on `main`, without uncommitted changes to the framework, and `--base` cannot name another branch. The commands that check a change are read from there, not from the change.
  - **Rule 2** holds at every way into the base branch: the plan of a run, the merge, `sdd fix`, groups of a goal, `sdd pr merge` and the MCP server. An approval names a person and counts only for exactly the change that was approved. The list is read from the commit that a change starts from, so a change cannot switch it off.
  - **Rule 3** is the setup itself: `autonomy_rung: draft` and `auto_merge_on_approve: false`.
- **Settled:** after a repair the affected tests run first, and before a person is asked everything runs once, without anything remembered. The full test suite takes one and a half to two minutes and gets slow when several sessions test at once.

## 8. Order

| Change | Depends on |
|---|---|
| 1a. Codes, version, and the code in every existing record | - |
| 1b. `merge-undone`, `run-interrupted`, `sdd-crashed` | 1a |
| 2. `sdd factory problems` and the tab | 1a |
| 3. The private folder for notes and the page for teams, then the first summary | 2 |
| 4. The Factory on this repository | 1a, so that its problems are recorded from the first fix |

1a and 1b touch `src/factory/orchestrator.ts`. Other sessions work there too, so they stay small and are merged quickly.

## 9. Acceptance criteria

- [x] Every value of `FactoryRunResult.status` that is no success, and every failed step in the timeline, leads to exactly one code. A new status without a code fails a test.
- [ ] The Factory derives no code from a message text. *One guess is left, see section 4: whether an agent's program failed because of a login or a limit.*
- [x] A planted password, e-mail address, file name, table name, project name, path, command and environment variable appear nowhere in the summary, wherever in the configuration, the contracts or the records they are.
- [x] A setting that is new in the schema as free text is not shown without any change to the code.
- [x] `git revert` of a recorded merge is counted once, also when several commands look for it, and the trust record has it as `reverted`.
- [x] An interrupted run and a crash are recorded once. Wrong use of a command is not, and neither is a run that a person cancelled in the dashboard.
- [x] Recording never changes the result of a run and never makes one fail.
- [x] Old records without a code are still read and count as `other`.
- [x] Notes about a team cannot be committed: `git add improvements/inbox` leaves the private folder out, and a proposal made from such a note does not quote it.
- [x] Nothing in this plan opens a connection.
- [x] On this repository a fix that touches `src/factory/decision-guard.ts` waits for a person on every rung.
- [x] `bun run check:all` passes (`2976/2976` tests across 168 files, `115/115` evals, all static/bundle/guard/compile checks green).

## 10. Not part of this plan

- **Sending anything automatically:** no `sdd feedback`, no Sentry, no OpenTelemetry.
- **More freedom for the Factory.** Later, per project, once its record shows enough clean merges. A first step would be a default above 0 for `min_clean_merges_for_autonomy`.
- **`evolve` hands its ideas to the Factory** instead of building them itself, after step 4 has shown that the Factory is good at it here.
- **Checks move from the core into their packs,** and packs bring commands that pass or fail. Needed before other kinds of projects, not for this.
- **Live observation** (step 2 of IMP-91c3e34).

## 11. Decided

| Question | Decision |
|---|---|
| May a summary name the stage? | Yes |
| May it contain settings? | Yes, without secrets, data and free text |
| Which period? | 30 days, `--days` for another |
| Does anything get sent? | No. A person passes it on |
| Does the Factory merge on this repository? | No, a person approves every merge |
