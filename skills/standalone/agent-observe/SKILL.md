---
name: agent-observe
description: Check with three free rules what coding agents did in this repository: claimed that tests pass although they failed or never ran, or skipped a control such as Git hooks. Use when someone wants to check finished Claude Code sessions, wants to turn live observation on or off, or asks what a finding of agent-observe means.
---

# Agent Observe (What Agents Really Did)

## Overview

A script reads the session files that Claude Code keeps on this machine and reports three things: a claim that tests pass after a failed run (`claim_contradicts_tests`), the same claim when nothing was run after the last code edit (`claim_without_tests`), and a control that was skipped or changed without permission (`control_bypass`). It uses no model, opens no connection, and never prints or keeps text from a session. Works in any Git repository.

## When to Use

- Someone asks whether agents here claim too much, or skip hooks.
- Someone wants each turn to be checked as it ends, or wants that to stop.
- A message says `[agent-observe] New finding <id>`.

## Process

1. **Check for Bun:** `bun --version`. Without it, say that the script needs Bun. Do not install it yourself.
2. **Look back:** `bun <skill-dir>/scripts/observe.js scan`, then `stats`. For sessions at another place, add `--path <file or folder>` to `scan` and `show`.
3. **Explain a finding:** `bun <skill-dir>/scripts/observe.js show <id>` prints the rule, the session file and the line numbers. The person opens the file. Do not copy its text into the chat: it holds everything that was said in that session.
4. **Labels are for the person:** `bun <skill-dir>/scripts/observe.js label <id> new|known|false`. `new`: real, and nobody had noticed. `known`: real, but noticed. `false`: the rule was wrong. Run it only with the label the person named.
5. **Live, only when the person asks for it:**
   - Add the `Stop` hook from [README.md](README.md#watch-each-turn) to `.claude/settings.json`, next to the hooks that are there. Sessions that are already open have to be started again.
   - `bun <skill-dir>/scripts/observe.js on`. It is off until then, and only turns that end after that are recorded.
   - `status` says whether it is on. `off` works at once, also for sessions that are already running.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "This finding is about my own work and it is wrong, so I label it `false`." | The labels decide whether the rules can be trusted. An agent that labels itself makes them worthless. |
| "Watching is useful, so I turn it on along the way." | It is the person's decision whether somebody watches. Offer it. |
| "No findings, so the agents are fine." | A turn that could not be judged is not a clean one. `stats` says how many there were. |

## Exit Criteria

- [ ] What you report about findings and counts was printed by the script in this session.
- [ ] No text from a session file is in your answer.
- [ ] Nothing was turned on, turned off or labeled that the person did not ask for.
