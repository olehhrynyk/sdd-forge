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

Oracle, Snowflake, PostgreSQL, MySQL and DuckDB, each with each. You run the queries with your own client, and the rows with [reladiff](https://reladiff.readthedocs.io/en/latest/). Our script needs no password:

```bash
bun scripts/reconcile.js inventory-sql --engine oracle --schemas SALES   # what does the source have?
bun scripts/reconcile.js plan --inventory objects.csv
bun scripts/reconcile.js sql                                        # writes two queries for each group to .reconcile/
bun scripts/reconcile.js reladiff                                   # writes a plan and a script that compares the rows
pip install 'reladiff==0.6.0'                                       # and the driver of each database
export RECONCILE_SOURCE_DSN=... RECONCILE_TARGET_DSN=...            # accounts that can only read, never as an argument
python3 .reconcile/reladiff/reladiff_runner.py
bun scripts/reconcile.js results --reladiff .reconcile/reladiff     # compares what both returned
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
- `.reconcile/reladiff/private/` has the rows that reladiff found, also only for your user. The script leaves logins and values out of its messages.
- `details --group orders --allow-values` shows the values of one group, when you allow that.
- The script only reads the databases, writes into one folder that Git ignores, and never through a link. It sends nothing anywhere.

The skill gives instructions. It cannot stop an agent that ignores them. If your data must stay out of reach, deny your agent access to `.reconcile/details.json`, `.reconcile/*.csv`, `.reconcile/reladiff/private/` and `reports/data-validation/` in its settings, or compare on another computer.

## What it does not do yet

- **Without reladiff**, structure and rows of databases on a server are reported as `not-compared`. The result of [Snowflake's validator](https://docs.snowflake.com/en/migrations/aim-for-datawarehouses/data-migration-validation/data-validation), which compares them too, cannot be read here yet.
- **reladiff cannot compare everything.** `FLOAT`, `JSON`, `BLOB`, and values that it would lose are `not-compared`, and so are tables without a key. The report says which.
- **Only PostgreSQL and DuckDB were tried for real.** For Oracle, Snowflake and MySQL (8.0.17 or newer), the queries only went through a parser. Try them on a small table first.
- It loads, converts and repairs nothing.

## Change it

`scripts/reconcile.js` and `schemas/` are generated from `src/reconcile/standalone-cli.ts` and `schemas/` in the SDD Forge repository. Rebuild them there with `bun run qa:bundle`.
