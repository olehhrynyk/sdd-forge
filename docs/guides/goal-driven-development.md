# Goals: What Waits for You

How a goal is planned, built and delivered is in the [design of goal-driven development](../design/goal-driven-development.md). This page is for the person who decides: where to look, how to say yes, and how to get a recording of what was checked.

## The goal board

```bash
sdd goal board                        # what waits for you, and what goes on by itself
sdd goal board --days 30              # merged work of the last 30 days instead of 7
sdd goal board --write docs/board.md  # the same as a file, for others to read
sdd goal board --json
```

| Column | What is in it |
|---|---|
| **Needs you** | Plans and candidates that wait for approval, open pull requests, goals that stopped, and databases that cannot be read |
| **Planned**, **Building**, **Proving** | What goes on by itself. Work that is merged and still being checked on the base branch is under Proving |
| **Merged** | Delivered: merged, and proven after it |

A goal that opens one pull request for each group has a card for each group. Every card under **Needs you** has a question, what is proven, the risks, and the command for a yes. The Goals tab of `sdd factory ui` shows the same cards.

The board only reads. It makes no file without `--write`, and works while a goal runs. Agents of the Factory may read it, but not write it.

`sdd goal board` is not `sdd factory board`: that one is the notebook in which agents share what they found out ([operations](troubleshooting-and-operations.md)).

## Saying yes to exactly what you saw

Copy the command of the card, and put in your name:

```bash
sdd goal approve --id checkout --gate gate_open_pr --actor olena --expect-sha 3f2c…   # the full commit id
```

With `--expect-sha`, nothing is approved when the candidate has changed since you looked at it. Look at the board again then. Afterwards `sdd goal resume checkout` goes on.

An approval counts only for that candidate, that plan and that branch. When `policy.approval_ttl_hours` is over, the card is back under **Needs you** with the risk "its approval is over".

## A recording of every browser check

```bash
sdd goal resume checkout --record-evidence always
```

Every `qa_browser` check that gave a clear verdict runs once more, to record it. The first verdict stands, whatever the second run does.

| On the card | What it means |
|---|---|
| `clip: 2 of 2` | Both browser outcomes have a recording of exactly this candidate, and the files are still what was recorded |
| `no UI clip for 1 of 2 browser outcomes` | There is none, or it was changed or deleted. The next run with `always` checks and records it again |
| `Pass 2 disagreed on 1 outcome` | It passed, and failed while it was recorded. Look at it before you approve |

- The files are in the state folder of the goal (`<git dir>/sdd-state/goals/<project>/<goal>/evidence/`), which git never commits. Videos have raw pixels that nobody can redact, so use test data only.
- Only Playwright and black-box-qa can be recorded, and only against something on this computer.
- A run keeps 5 recordings at most, and 3 of them of checks that passed. The others stay free for failures.
- Only this option turns it on, and only for one run. Nothing in `goal.yaml` or `verification_plan.yaml` can.
