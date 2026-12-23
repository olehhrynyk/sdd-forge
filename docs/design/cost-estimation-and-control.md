# Design Note: Cost Estimation, Monitoring and Control

**Status:** proposed on 2026-12-22, built on 2026-12-23. How to use it: [Costs and Limits](../guides/costs-and-limits.md). Section 1 describes the state *before*; section 4 says what turned out differently. **Data:** [starter-history.jsonl](../../src/spend/starter-history.jsonl), 179 agent calls from past runs (129 of them with measured usage), numbers only.

## Summary

The Factory's estimates are too low for three reasons, and none of them is solved by a better model:

1. **It prices the run where everything passes the first time.** In the Lviv weather run, 11 of 12 review loops needed at least one repair. The estimate had 17 agent calls; the run had 78.
2. **Its meter misses part of the spend,** so nobody could see how wrong the estimate was.
3. **It never compares an estimate with what happened.** The numbers in the formula were made up once and stayed.

The proposal: measure every call completely, keep the measurements, simulate the run from them, show a range instead of one number, and stop before the money is gone instead of after.

## 1. What went wrong

### The weather run, replayed

`lviv-weather-forecast` is the only large initiative with real agents on record: 7 runs on 2026-12-14, 8 tasks, 78 agent calls. The estimators were run again on the project as it was before the first run.

| | Agent calls | Cost |
|---|---:|---:|
| Estimate, formula of 2026-12-14 | 10 | $0.36 |
| Estimate, formula of today | 17 | $2.84 |
| Recorded by the Factory | 78 | $7.48 |
| **Likely real cost** | **78** | **$11.60 to $13.90** |

The likely cost replaces 42 Codex calls that were recorded without real usage. Their price comes from 50 Codex calls measured on 2026-12-22, once per call and once per second of runtime, which gives the two ends of the range.

So the first formula was about 35 times too low, and today's is still 4 to 5 times too low. The price *per call* is now about right for small tasks ($0.17 estimated, $0.15 to $0.18 real). What remains is the number of calls.

### Cause 1: only the happy path is counted

| Calls in the weather run | |
|---|---:|
| First attempts: author, build, answer, verify | 15 |
| First review of each piece of work | 12 |
| **Repairs** | **23** |
| **Repeat reviews after a repair** | **28** |

Two thirds of the calls exist because a review failed. `estimateRemainingRunCost` in [cost-tracker.ts](../../src/cost-tracker.ts) has no repairs and no repeat reviews. It prints "review findings and large tasks cost more" instead of a number.

Knowing the plan does not help enough. After planning, with all 8 tasks known, today's formula says $2.92. The rest of the run cost about $7.70 to $9.20.

The list of steps is also written by hand, next to an orchestrator that keeps changing. `adversarial_critic`, for example, runs in the Factory and is missing in the estimate.

### Cause 2: a call was priced like a chat message

The first formula took the size of the project's files, times 1.4, plus 1,600 tokens of answer: about 5,000 tokens for each call. A real call uses 70,000 to 890,000, 162,000 in the middle. An agent works in steps, and each step sends the whole conversation again.

Since 2026-12-22 a fixed 245,000 tokens per call is added. That number comes from small Sonnet and GPT-6.2 Sol calls and does not grow with the model, the effort or the task. An `evolve` advocate on Opus with effort `xhigh` cost **$3.00**; the same formula would say about $0.27.

### Cause 3: the meter has holes

| Hole | Effect |
|---|---|
| `parseCliUsageFromJson` ignores `cache_creation_input_tokens`, and there is no price for cache writes | Dollars are right, because Claude Code reports them. Tokens are not: **70% of the cost of 79 Claude calls is not explained by the recorded tokens**. Token budgets and the "Token Audit" in `factory retro` work with these numbers |
| An agent that is stopped by a time limit returns no usage, so the length of the prompt is recorded | Tested with a fake agent: an Opus call that ran into its limit is booked as **112 tokens, $0.0004**. The most expensive failure looks free, also to `--max-cost` |
| Codex calls before 2026-12-22 were recorded by prompt length | 42 calls, 52 minutes of work, booked as $0.31. Fixed since, but the old rows are still in `factory-runs.tsv` and do not say so |
| `factory-timeline.json` is overwritten by the next run | Costs per step are lost. For this document they had to be recovered from Git history |
| `evolve apply`, the post-run analysis and your own agent sessions are not recorded | The sessions in this repository's main folder come to about **$50** at list prices, against $17 for all measured Factory calls together |

### Cause 4: the limits do not limit

- `--max-cost` has no default, so a run without it has no limit.
- It counts one run, not one initiative. The weather initiative took 7 runs, and each would have started at zero.
- It is checked between steps. A running call can go over it by any amount, and parallel tasks are all started against the same remaining money.
- `governance.token_budget` allows 10,000 to 270,000 tokens. The middle of a *single* call is 162,000. With `enforce_tier_token_budget: true` every real run would stop after a call or two.
- `evolve` has no limit at all.

### Is it the model that wrote it?

Partly. Models are bad at this, all of them:

- [Bai et al.](https://arxiv.org/html/2604.22750v3) let eight models predict their own token use on 500 coding tasks. **All of them guessed too low**, most of all for input tokens, and the best correlation with the real numbers was 0.39.
- [BAGEN](https://arxiv.org/html/2606.00198) found the same in all 20 combinations of model and task type it tried.
- The first study also shows that the difficulty people see in a task is a weak predictor. In general the most expensive attempt at a task cost twice as much as the cheapest, and up to 30 times as much in tokens.

This explains how invented numbers got into the formula. Git does not say which model wrote it, and it matters little: another model would have guessed low too. When you run the Factory, no model estimates anything. It is arithmetic on constants, so the cure is measured constants and the right structure.

## 2. Design

**Rules**

1. Code calculates, history supplies the numbers. A model never writes a price.
2. Dollars at list price are the main unit. Tokens are always split into four kinds: input, cache write, cache read, output. One total is misleading, because on most current models a cache read costs 1/20 of an input token.
3. Every number says where it comes from: `reported`, `calculated`, `partial` or `guessed`.
4. An estimate is a range with a stated basis, and it is checked against reality afterwards.

```mermaid
flowchart LR
    CALL["Agent call\n(Factory, fix, evolve, QA)"] -->|usage while it runs| METER["Meter"]
    METER --> LEDGER[("Spend ledger\none row per call")]
    LEDGER --> EST["Estimator\nsimulates the run"]
    EST -->|range| GATE["Limit\nper initiative"]
    GATE -->|start, wait or ask| CALL
    LEDGER --> UI["UI, retro, sdd cost"]
    EST --> UI
    LEDGER -->|estimate against real cost| EST
```

### A. Meter and ledger

**Claude Code.** Switch the driver to `--output-format stream-json --verbose`. Each response then reports its usage while the call runs, and the last message has the total. Take the total from `total_cost_usd` and `modelUsage`, because `usage` [leaves out subagents](https://code.claude.com/docs/en/agent-sdk/cost-tracking). Count each message id once.

When a call is stopped, add up what arrived and mark it `partial`. Input and cache tokens are then real. Output tokens in these messages are only a placeholder, so they are filled in from history.

**Codex.** Usage arrives once, in `turn.completed`. A stopped call has none, so book its runtime times the usual cost per second for that role and model, marked `guessed`. That is still far closer than the length of the prompt.

**Ledger.** One line per call in `spend/calls.jsonl` in the repository's state folder (`resolveRepoStateDir`). All worktrees share it and it survives their removal. No prompts and no answers:

```json
{"id":"…","at":"2026-12-22T19:39:41Z","source":"factory","initiative":"lviv-weather-forecast","run":"…",
 "stage":"implementation","role":"implementer","kind":"repair","attempt":2,"task":"T-05",
 "driver":"claude-cli","model":"claude-sonnet-5-5","effort":"medium",
 "input":14,"cache_write":21030,"cache_read":187782,"output":1918,"turns":11,"seconds":18,
 "usd":0.1221,"basis":"reported","outcome":"pass","estimate":"est-…"}
```

`source` is `factory`, `fix`, `evolve`, `self-improve`, `qa` or `session`. `kind` is `first`, `review`, `repair` or `repeat-review`. `factory-runs.tsv` and the timeline become views of this ledger.

### B. Estimator

1. **Walk the real state machine.** The steps come from `planNextFactoryAction`, the function that also drives the run. The estimate can then not miss a role that the Factory has.
2. **Give each call a cost from similar calls:** same role, tool, model and effort. With fewer than 8, widen step by step (role on any model, repriced; then any role).
3. **Let reviews fail as often as they did,** and add the repairs and repeat reviews, up to `max_fix_cycles`.
4. **Repeat this 10,000 times** and read the range from the results. This is plain TypeScript, takes well under a second and costs nothing.
5. **Correct it with past misses.** Save every estimate and compare it when the initiative ends. If real costs were usually 1.8 times the estimate, multiply by 1.8.
6. **Estimate again after every gate and wave.** The plan sets the number of tasks, and the first finished tasks show what a task costs in *this* product. Such a probe works: [one cheap run predicted other configurations within 36%](https://arxiv.org/abs/2608.25399) in a study of 2,700 runs.

What a person would see (example numbers):

```text
Cost estimate: lviv-weather-forecast, from planning to done (8 tasks in 6 waves)
  Likely        $9
  Plan for      $14    4 of 5 runs like this cost less
  Where it goes first attempts 35%, repairs 30%, repeat reviews 35%
  Based on      129 measured calls. LOW CONFIDENCE: no finished initiative with more than 3 tasks
  Limit         $14 for the whole initiative, $4.30 already spent. Asks before going over
```

**A first test of this idea.** A throwaway simulation of the weather run, fed only with calls from *other* runs:

| | At the start | After planning |
|---|---:|---:|
| Today's formula | $2.84 | $2.92 |
| Simulation: likely | $5.30 | $4.20 |
| Simulation: 95 of 100 runs cost less | $8.10 | $5.80 |
| Likely real cost | $11.60 to $13.90 | $7.70 to $9.20 |

Better, and still too low. The other runs were tiny tasks, and someone stepped in several times, after which the repair counter started again. This is why steps 5 and 6 are part of the design, and why an estimate says "low confidence" until about 5 finished initiatives back it up. Until then the suggested limit is twice the "plan for" number.

### C. Control

| Measure | What changes |
|---|---|
| **Limit per initiative** | `max_cost_usd` counts all runs of an initiative, also after `resume`. Without one, the limit that the estimate suggests applies, and the run stops to ask, also with `--yes` |
| **Reserve before starting** | A call starts only when its expensive case (95 of 100) fits into what is left, minus what running calls have reserved. Parallel tasks can no longer spend the same dollar twice |
| **Stop inside a call** | Claude Code gets `--max-budget-usd` with its share. It [can be exceeded a little](https://code.claude.com/docs/en/cli-reference), so leave 10%. Codex 0.179 has no such option (`rollout_budget` and `token_budget` are listed as under development), so there it is the time limit and the reservation |
| **Stop loops that do not converge** | After the second failed repair of the same work, pause and show the open findings with the price of another round. Continuing is one click or `--continue-repairs`. This is where most of the money went |
| **Remove token budgets as a limit** | `governance.token_budget` becomes information only. Dollar limits replace it |
| **Plan limits** | On a subscription the limit that hurts is the 5-hour or weekly window. Claude Code can report it in the stream (`rate_limit_event`). Show it, and pause before the next step when it says `allowed_warning` |

Telling agents to be economical is not a control. The existing note at 80% stays, but nothing relies on it.

### D. Evolve

`evolve` uses the same ledger, estimator and limit, plus the live file that Factory runs already have (`LiveRunTracker`). Its phases: gather, advocates, skeptic, judge; for `apply`: implement, review, verify. `--max-cost` works as in the Factory. A loop of briefs also needs a limit for the whole batch.

The observer in inbox brief 010 needs the same reservation ("do not start a call that could cross the cap"). Build it once, here.

### E. User interface

One **Spend** tab in `factory ui`, read-only:

```text
RUNNING NOW
  factory  lviv-weather-forecast   wave 4 of 6, repair 2   $6.10 of $14   likely end $11   [======----]
  evolve   IMP-91c3e34 observer    skeptic, 4 min          $3.00 of $6    likely end $3.40 [=====-----]

LAST 30 DAYS     by source: factory $…  evolve $…  fixes $…  sessions $…
WHERE IT GOES    first attempts / repairs / repeat reviews, per product
WERE WE RIGHT?   last 10 estimates: range against real cost, "7 of 10 inside the range"
EVOLVE           date, brief, models, status, cost, result (won, vetoed, applied), cost per adopted idea
```

"Were we right?" matters most. It shows whether to believe the other numbers.

Today the UI lists arena runs without cost, although new logs contain it, and does not show a running `evolve` at all.

### F. A skill, but as the last step

A skill that asks a model "what will this cost?" repeats the original mistake in a new place. So the skill is thin: it runs a command and explains the result.

- **`/sdd-cost`** runs `sdd cost estimate --json`, says where the money goes, and compares alternatives ("what if the reviewers use Sonnet?") by running it again.
- **Rule for every agent:** quote no cost that did not come from the command. If there is no comparable history, say so.
- **Standalone version** for repositories without SDD Forge, bundled like `black-box-qa`. It builds its history from the session logs that Claude Code and Codex keep on your machine. This is the case where an agent in a chat guesses a price.

### Tools considered

| Tool | Decision |
|---|---|
| `stream-json`, `modelUsage`, `--max-budget-usd` of Claude Code | **Use.** They are in the installed version and need no dependency |
| [ccusage](https://github.com/ryoppippi/ccusage) | **Use by hand as a second opinion** on session costs. It reads the logs of Claude Code and Codex. It cannot see Factory runs, because these run with `--no-session-persistence` and `--ephemeral` |
| [OpenTelemetry in Claude Code](https://code.claude.com/docs/en/monitoring-usage) (`claude_code.cost.usage`) | **Later, optional,** for teams with a central dashboard. Too much for one machine |
| Letting the agent predict its own cost | **No.** Low by a wide margin, and for two models in the study above the prediction cost more than twice the task |

## 3. Decisions

Made by the person on 2026-12-23:

1. **Without `--max-cost`** a run stops and asks at the limit the estimate suggests.
2. **Repairs** stop after the second failed one, and the person decides about another round.
3. **Own sessions** are part of the Spend tab and of `sdd cost`. Exported files leave them out.

## 4. What turned out differently

- **The estimate for the weather run,** with nothing known from that run: likely $5.81, plan for $7.75, suggested limit $15.50. The run cost about $13.84. So the range holds it, but the likely value is still less than half. 95 of 100 simulated runs need at most 81 calls; the real one took 78.
- **Repairs are simulated until the work passes,** not until the run stops. People resume a stopped run, and then it costs what it costs.
- **Failure rates move gradually** from all reviews to those of small fixes or initiatives, then to those of the project. A hard switch made small fixes look twice as expensive as they are.
- **Two test runs had shared a run id** in the data of section 1, because they had started in the same millisecond. The history that ships with SDD Forge keeps them apart. The totals did not change.
- **Pausing after the second repair needed no new setting.** It is `factory.max_fix_cycles`, now 2 instead of 3.
- **`enforce_tier_token_budget` still works.** Someone may rely on it, and a limit that silently stops working is worse than a bad one. The documentation advises against it.
- **A nearly used-up Claude plan is announced, not a reason to pause.** Pausing would leave the rest of the plan unused, and a run that hits the end can be resumed.
- **Factory runs of `mock` agents are not recorded.** They would make every average too low.

## 5. Limits

- **The basis is thin:** one large initiative and several very small ones. The first ranges are wide on purpose.
- **Evolve has one comparable run on record.** Its first limits have a lot of room.
- **Checked against the real Claude Code 2.1.327** on 2026-12-23, with four calls on Haiku for about 1.5 cents: the recorded tokens explain 100% of the reported price, a call that was cut off after 6.5 seconds was booked with what it had used, and a call over its limit ended with `error_max_budget_usd`. That one had a limit of $0.001 and used $0.008, because Claude Code only stops after the answer that takes it over. No complete run with paid agents was done.
- **A list price is not a bill.** On a subscription it shows how fast the plan is used up.
