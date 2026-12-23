# `agent-cost`: What Work With a Coding Agent Costs

A skill you can copy into any repository. Your agent then answers "what will this cost?" from your own past sessions instead of guessing. No SDD Forge, no packages, no account.

## Install

Copy this folder into the skills folder of your agent:

```bash
cp -R skills/standalone/agent-cost /path/to/your-repo/.claude/skills/agent-cost   # Claude Code
cp -R skills/standalone/agent-cost /path/to/your-repo/.agents/skills/agent-cost   # Codex
```

It needs [Bun](https://bun.sh) 1.3 or newer.

## Use it yourself

```bash
bun scripts/cost.js steps --sizes small=3,large=1   # what the next steps will cost
bun scripts/cost.js now                             # the current session, and each further request
```

```text
Estimate for 2 small, 1 large step(s), at list prices
  Likely         $4.31
  Plan for       $8.55   4 of 5 times it cost less
  Could reach    $14.88   1 in 20 times it cost more
  Based on       86 earlier steps in this repository, last 60 days
```

A **step** is one request of yours with everything the agent does for it. **Small, medium and large** are the cheapest, middle and most expensive third of the steps in your logs, so they mean what they mean in *your* work. With fewer than 20 steps in a repository, all projects on your machine are used, and the answer says `LOW CONFIDENCE`.

## What it reads

The logs that Claude Code (`~/.claude/projects`) and Codex (`~/.codex/sessions`) already keep on your machine: token counts, models and dates. Not the texts. It sends nothing anywhere and keeps a cache of these numbers in `~/.cache/agent-cost`.

Prices are list prices. On a subscription they only show how fast you use up your plan.

## Change it

`scripts/cost.js` is generated from `src/spend/standalone-cli.ts` in the SDD Forge repository. Rebuild it there with `bun run qa:bundle`.
