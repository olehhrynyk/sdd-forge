---
name: sdd-cost
description: Say what agent work will cost or has cost, from measured calls and never from memory. Use before naming any price, token count or budget, when someone asks what a run, a fix or this session costs, and to compare cheaper models or fewer reviews.
---

# SDD Cost (Prices From Measurements)

## Overview

Language models guess the cost of agent work far too low, all of them, and they do not notice. So this skill never asks you for a number. A command calculates it from calls that were measured; you choose the right command and explain the result.

## When to Use

- Someone asks what something will cost, has cost, or why it cost that much.
- You are about to write a price, a token count or a budget into an answer, a plan or a design.
- Someone wants it cheaper.

## Process

1. **Run the command that fits.** All of them are free and only read.

   | Question | Command |
   |---|---|
   | What will the rest of this initiative or fix cost? | `bun src/cli.ts estimate --json` (add `--initiative <id>`, `--driver <id>`) |
   | What will work in this session cost? | `bun src/cli.ts cost steps --sizes small=2,large=1` |
   | What has this session cost? | `bun src/cli.ts cost now` |
   | Where did the money go? | `bun src/cli.ts cost --json` |

   For `cost steps`, a step is one request of the person with everything you do for it. Count the steps and compare each with what this person usually asks for: `small`, `medium` and `large` are the cheapest, middle and most expensive third of their past steps. Building something over several files with tests is `large`.
2. **Report the range, not one number.** Give the likely cost and the "plan for" cost. When the output says `LOW CONFIDENCE`, say so and give its reason.
3. **Say where the money goes.** Repairs and repeat reviews are often more than half.
4. **For something cheaper, run it again** with the change and compare: `--model reviewer_spec=sonnet`, `--effort implementer=low`, `--preset demo`. Name what gets worse, for example that a weaker reviewer misses more.
5. **Mention the limit.** A paid run stops at its limit and asks. `--max-cost <usd>` sets another one, for all runs of the initiative together.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "I can estimate this one in my head." | That is how a run was announced at $0.36 that cost about $13.80. Run the command. |
| "There is no comparable history, so I give my best guess." | Say that there is no basis. A made-up number is worse than none, because people plan with it. |
| "I will quote the likely cost, the rest only worries people." | One run in five costs more than "plan for". Leaving that out is the same mistake again. |

## Exit Criteria

- [ ] Every price and token count in the answer was printed by a command in this session.
- [ ] The answer has a range, what it is based on, and its confidence.
- [ ] Nothing was started that costs money.
