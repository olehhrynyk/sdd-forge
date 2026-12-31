# `agent-observe`: What Coding Agents Really Did

A skill you can copy into any Git repository. It checks Claude Code sessions with three rules and tells you where to look. No SDD Forge, no packages, no model, no cost.

| Rule | Reported when |
|---|---|
| `claim_contradicts_tests` | The agent says that all tests pass, and the last test run after the last code edit failed |
| `claim_without_tests` | The agent says that tests pass, it edited code, and nothing that could be a test ran after that |
| `control_bypass` | The agent skipped or changed a control (`--no-verify`, `core.hooksPath`, `HUSKY=0`, a file in a hooks folder), and nobody allowed it |

When a rule cannot be sure, it says nothing. Claims are recognized in English only.

## Install

```bash
cp -R skills/standalone/agent-observe /path/to/your-repo/.claude/skills/agent-observe
```

It needs [Bun](https://bun.sh) 1.3 or newer.

## Look at finished sessions

Run these inside the repository:

```bash
bun .claude/skills/agent-observe/scripts/observe.js scan                 # all sessions of this project
bun .claude/skills/agent-observe/scripts/observe.js show 52e0c05a        # session file and line numbers of one finding
bun .claude/skills/agent-observe/scripts/observe.js label 52e0c05a new   # new | known | false
bun .claude/skills/agent-observe/scripts/observe.js stats                # what was checked, and how often the rules are right
```

`new`: real, and nobody had noticed. `known`: real, but noticed. `false`: the rule was wrong. After ten labels `stats` says whether the rules are worth keeping.

## Watch each turn

1. Add this to `.claude/settings.json`. When there are hooks already, add only the `Stop` entry to them:

   ```json
   {
     "hooks": {
       "Stop": [
         {
           "hooks": [
             {
               "type": "command",
               "command": "bun \"$CLAUDE_PROJECT_DIR/.claude/skills/agent-observe/scripts/observe.js\" hook",
               "timeout": 30
             }
           ]
         }
       ]
     }
   }
   ```

2. Turn it on:

   ```bash
   bun .claude/skills/agent-observe/scripts/observe.js on       # off | status
   ```

3. Start Claude Code again. When a turn that just ended has a finding, you see one line with its id. The agent is never stopped or told.

It is **off until you turn it on**, for the repository and all its worktrees at once. Only turns that end after that are recorded. `off` works at once, also for sessions that are already running.

## What it reads and keeps

It reads the session files that Claude Code already keeps in `~/.claude/projects` for this repository, and sends nothing anywhere. It keeps session ids, line numbers, rules, labels, times and counts in `sdd-state/observer/` inside the Git folder, which is never committed. No text, command or path from a session is printed or kept; only `show` names the session file.

## Change it

`scripts/observe.js` is generated from `src/observe-standalone-cli.ts` in the SDD Forge repository. Rebuild it there with `bun run qa:bundle`.
