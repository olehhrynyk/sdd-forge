---
name: agent-cost
description: Say what work with a coding agent will cost or has cost, calculated from the session logs on this machine and never from memory. Use before naming any price, token count or budget for agent work, and when someone asks what this session or the next steps cost.
---

# Agent Cost (Prices From Your Own Logs)

## Overview

Language models guess the cost of agent work far too low, all of them, and they do not notice. This skill never asks you for a number. A script calculates it from what earlier work in this repository really cost. Works in any repository with Claude Code or Codex.

## When to Use

- Someone asks what the next steps, a feature or this session will cost or has cost.
- You are about to write a price, a token count or a budget into an answer or a plan.

## Process

1. **Check for Bun:** `bun --version`. Without it, say that the calculation needs Bun and name no price. Do not install it yourself.
2. **Split the work into steps.** A step is one request of the person with everything you do for it. Compare each step with what this person usually asks for: `small`, `medium` and `large` are the cheapest, middle and most expensive third of their past steps. Building something over several files with tests is `large`.
3. **Run it.** Both commands are free and only read token counts, models and dates:
   - `bun <skill-dir>/scripts/cost.js steps --sizes small=2,large=1` for what is ahead. Add `--model <name>` to compare another model.
   - `bun <skill-dir>/scripts/cost.js now` for the current session.
4. **Report the range:** the likely cost, the "plan for" cost, and what it is based on. When the output says `LOW CONFIDENCE` or `No estimate`, say exactly that.
5. **If the session itself is expensive,** say so. Every request reads the whole conversation again; `now` shows what one costs. A new session starts small.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "I can estimate this one in my head." | Studies let models predict their own use: every one of them guessed too low. Run the script. |
| "There are no logs, so I give my best guess." | Say that there is no basis. People plan with the number you name. |

## Exit Criteria

- [ ] Every price and token count in the answer was printed by the script in this session.
- [ ] The answer has a range, what it is based on, and its confidence.
