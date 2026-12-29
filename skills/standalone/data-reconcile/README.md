# `data-reconcile`: Does the Target Match the Source?

A skill you can copy into any repository. It compares a source with a target dataset as a mapping says, and keeps a record of what still holds after the next load. No SDD Forge, no packages, no account.

## Install

Copy this folder into the skills folder of your agent:

```bash
cp -R skills/standalone/data-reconcile /path/to/your-repo/.claude/skills/data-reconcile   # Claude Code
cp -R skills/standalone/data-reconcile /path/to/your-repo/.agents/skills/data-reconcile   # Codex
```

It needs [Bun](https://bun.sh) 1.3 or newer.

## Quick start

Two SQLite files, for example before and after a change:

```bash
bun scripts/reconcile.js plan --db old.sqlite --target new.sqlite   # drafts .reconcile/reconcile.draft.yaml
cp .reconcile/reconcile.draft.yaml reconcile.yaml                   # read it, correct it, approve it
bun scripts/reconcile.js compare
```

Oracle and Snowflake, through queries you run with your own client. The script needs no password:

```bash
bun scripts/reconcile.js inventory-sql --schemas SALES              # what does the source have?
bun scripts/reconcile.js plan --inventory objects.csv
bun scripts/reconcile.js sql                                        # writes two queries for each group to .reconcile/
bun scripts/reconcile.js results                                    # compares what they returned
```

After more than one load:

```bash
bun scripts/reconcile.js record-load --run 14 --mode full --group orders --table orders \
  --cut-off 2027-01-31T10:00:00Z --started 2027-01-31T10:05:00Z
bun scripts/reconcile.js compare --run 14 --cut-off 2027-01-31T10:00:00Z
bun scripts/reconcile.js status
```

[templates/reconcile.yaml](templates/reconcile.yaml) is a mapping to start from. All fields are in [schemas/reconcile.schema.json](schemas/reconcile.schema.json), and the lines a loader can add to the record itself are in [schemas/reconcile-runs.schema.json](schemas/reconcile-runs.schema.json).

| Exit code | Meaning |
|---|---|
| `0` | Everything matched, or is different or left out with an approval |
| `1` | There are differences without a decision |
| `2` | Something was not compared or is outdated, or the command, the mapping or a file is wrong |

## Private data

- `.reconcile/report.md` and `report.json` have names, counts and kinds of differences, never a value. The agent reads these.
- `.reconcile/details.json` has the keys and values, at most 100 for each difference. Only your user can read the file. The skill tells the agent not to open it.
- `details --group orders --allow-values` shows the values of one group, when you allow that.
- The script only reads the databases, writes into one folder that Git ignores, and never through a link. It sends nothing anywhere.

The skill gives instructions. It cannot stop an agent that ignores them. If your data must stay out of reach, deny your agent access to `.reconcile/details.json`, `.reconcile/*.csv` and `reports/data-validation/` in its settings, or compare on another computer.

## What it does not do yet

- **Structure and rows of Oracle and Snowflake** are reported as `not-compared`. [Snowflake's validator](https://docs.snowflake.com/en/migrations/aim-for-datawarehouses/data-migration-validation/data-validation) compares them, and its result cannot be read here yet. So these tables are never `matched`.
- **The queries have not run on a real Oracle or Snowflake yet**, only through a parser for both languages. Try them on a small table first.
- It loads, converts and repairs nothing.

## Change it

`scripts/reconcile.js` and `schemas/` are generated from `src/reconcile/standalone-cli.ts` and `schemas/` in the SDD Forge repository. Rebuild them there with `bun run qa:bundle`.
