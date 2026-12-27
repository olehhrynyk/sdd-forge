# Costs and Limits

What a run will cost, what it has cost, and how to stop it in time. All commands here are free.

```bash
sdd estimate                               # what is left of the current initiative
sdd factory run --max-cost 10              # stop and ask at $10
sdd cost                                   # where the money went
sdd factory ui                                  # the same, live: the Spend tab
```

Why it works this way, with the numbers behind it: [design note](../design/cost-estimation-and-control.md).

## The estimate

`sdd estimate` shows it, and every `factory run`, `factory resume` and `fix` shows it before it starts:

```text
Cost estimate: lviv-weather-forecast, from discovery to done
  On average                    Models                        Calls  Repairs   Cost
  Discovery                     sonnet (low)                    1.0      0.0  $0.12
  Review: discovery             gpt-5.4 (low) + sonnet (low)    2.1      1.1  $0.39
  ...
  Likely         $5.81   about 49 agent calls
  Plan for       $7.75   4 of 5 runs like this cost less
  Where it goes  first attempts 38%, repairs 36%, repeat reviews 26%
  Based on       95 measured calls, 0 from this project
  LOW CONFIDENCE no finished initiative to compare estimates with yet; ...
  Limit          $15.50 for the whole initiative (suggested by the estimate). Stops there and asks
```

- **No model guesses here.** The steps come from the code that also drives the run. The price of a call comes from calls that were measured, and how often a review fails from reviews that took place. The run is then played through 10,000 times.
- **It gets better with use.** Your own calls replace the ones SDD Forge ships with, project by project. When an initiative is done, its first estimate is compared with the real cost, and later estimates are corrected.
- **`LOW CONFIDENCE`** stays until 5 finished initiatives could be compared. Until then the suggested limit is twice the "plan for" number.
- **It is made again after every step.** When the run is heading above its limit, it says so early.

To compare: `sdd estimate --model reviewer_spec=sonnet`, `--effort implementer=low`, `--preset demo`.

## The limit

**Every paid run has one.** The first of these that is set applies:

1. `--max-cost <usd>`. It is remembered for the initiative.
2. `factory.budgets.max_cost_usd` in `.sdd/config.yaml`.
3. What the first estimate suggested.

- **It counts all runs of an initiative or fix together,** also after `resume`.
- **A call starts only when its expensive case still fits,** that is, what 95 of 100 calls like it stay below. Tasks that run side by side share what is left. When it is not enough for all of them, fewer run at a time.
- **At the limit the run stops** with `BUDGET_EXCEEDED`. Everything done so far is kept. In a terminal it asks whether to go on with a higher limit; otherwise it prints the command for it.
- **Claude Code also stops inside a call** at its share of the limit. It can go over by one answer. Codex has no such option yet, so there a single call can go over.

A person is also asked after **two repairs that did not settle it** (`factory.max_fix_cycles`). The message has the open findings and what another round usually costs. Resume the run to pay for it, or fix it yourself first.

`factory.budgets.max_tokens` is a limit in tokens. Dollars are the better unit: a token read from the cache costs a small part of one that is written. `governance.token_budget` is for information. Its usual values are below what a single agent call uses, so do not switch on `enforce_tier_token_budget` with them.

### Goals that nobody watches

`--max-cost` is about one goal. When goals run by themselves, for example from a cron job or a webhook, add `--unattended`. Then all of them together may begin 10 runs and spend $25 in any 24 hours:

```bash
sdd goal resume my-goal --unattended                      # 10 runs and $25 in 24 hours, all goals together
sdd goal resume my-goal --unattended --max-cost-24h 8     # less for this run
touch ~/.sdd/runtime/STOP                                 # stops all of them before their next call
```

Other limits for this computer are in `~/.sdd/runtime/unattended.yaml` (`max_runs_24h`, `max_cost_24h_usd`), and for a project in `factory.budgets` of `.sdd/config.yaml` (`unattended_max_runs_24h`, `unattended_max_cost_24h_usd`). The lowest one counts, so a flag cannot raise them. `sdd goal watch` and `sdd goal wake` resume a goal when its pull request is merged, always with these limits. All of it: [design note](../design/goal-driven-development.md).

## What it has cost

`sdd cost` shows the last 30 days (`--days <n>`, `--json`): by source, first attempts against repairs, the most expensive work, and whether past estimates were right.

**To see how well a change went,** look at its row under "Most expensive work". It has the calls and the share of the cost for first attempts, first reviews, repairs and repeat reviews. The last two are work that did not pass the first time. In the Spend tab, select a product or a change on the Overview, and "Where it goes" shows only that.

- **Every agent call is recorded:** Factory, `fix`, `evolve`, and the analysis after a run. Also calls that fail or run into a time limit, with what they had used until then.
- **Your own sessions** with Claude Code and Codex are added from the logs these tools keep on your machine. Only token counts, models and dates are read. `--no-sessions` leaves them out, and files made with `sdd factory ui --export` never have them.
- **Prices are list prices.** On a subscription they show how fast you use up your plan. How much of your plan's 5-hour and 7-day limits is used is shown too, as Claude Code (during runs) and Codex last reported it.

The records are in `.git/sdd-state/spend/` of your repository, shared by all its worktrees, and never committed. They have no prompts and no answers.

## Work in a normal session

```bash
sdd cost steps --sizes small=2,large=1     # what the next steps will cost
sdd cost now                               # this session so far, and what each further request costs
```

A step is one request of yours with everything the agent does for it. Small, medium and large are the cheapest, middle and most expensive third of your own past steps.

Agents use the skill `/sdd-cost` for this, so that they calculate a price instead of making one up. For repositories without SDD Forge, copy [`skills/standalone/agent-cost`](../../skills/standalone/agent-cost/README.md).

## Evolve

`evolve scout`, `from-run`, `apply` and `ab --live` have the same estimate, records and limit: `--max-cost <usd>`, or `max_cost_usd` in `improvements/evolve.yaml`. The advocate always leaves enough money for the skeptic. Attempts to build the same idea count together. While one runs, the Spend tab shows its phase and cost; afterwards, what came of it.

## In CI and scripts

Pass `--yes` and `--max-cost`. At the limit the command ends with exit code 1 and `BUDGET_EXCEEDED`. In a fresh clone there is no history, so the limit that is remembered for an initiative is gone too: name it every time.
