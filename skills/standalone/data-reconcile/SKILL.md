---
name: data-reconcile
description: Show whether a source and a target dataset match, whether anything was left out, and whether that is still true after the next load. Use for migrations (first of all Oracle to Snowflake), for a table before and after a change, and for repeated loads. It compares and reports. It never loads or changes data, and never shows values to the agent.
---

# Data Reconcile (Does the Target Match the Source?)

## Overview

"The row counts match" says little: amounts can be swapped between rows, dates can move by an hour, and nobody notices the table that is missing from the list. A script compares both sides as an approved mapping says. It writes a report with names, counts and kinds of differences. You explain that report. You never look at the data.

It answers three questions:

1. **Do they match?** Every difference has a cause and a decision.
2. **Is that everything?** Every object of the source is compared, left out for a stated reason, or open.
3. **Is it still true?** Each answer belongs to a moment and a run. A later load makes it outdated.

## When to Use

- Data moved from one database to another, or is moving in several loads.
- A table, view or pipeline was changed, and the result has to be the same as before.
- Somebody asks whether a migration is complete, or whether it is safe to switch over.

**When NOT to use:** to load, repair or convert data, and to check a single dataset against its own rules.

## What It Can Compare

| Databases | What is compared |
|---|---|
| SQLite with SQLite | Everything, down to the cell |
| Oracle, Snowflake, PostgreSQL, MySQL, DuckDB, each with each | Counts, keys, totals, relationships and business figures, through queries that a person or CI runs. Structure and rows down to the cell, through a script for [reladiff](https://reladiff.readthedocs.io/en/latest/) that they run too. Without it, both stay `not-compared` |

## Process

Check for Bun first: `bun --version`. Without version 1.3 or newer, say so and stop. `<skill-dir>` is the folder of this file. `--help` lists all options.

1. **Inventory: what is there?**
   - A database on a server: `bun <skill-dir>/scripts/reconcile.js inventory-sql --engine postgres --schemas public`. A person runs the query, which reads the dictionary only, and saves the result as `objects.csv`, not in `.reconcile/`.
   - `bun <skill-dir>/scripts/reconcile.js inventory --inventory objects.csv`. SQLite is read directly, without `--inventory`.
   - `bun <skill-dir>/scripts/reconcile.js lineage --deps deps.csv --dbt target/manifest.json` shows who reads what, and the holes.
2. **Plan: write the mapping before anybody compares.**
   - `bun <skill-dir>/scripts/reconcile.js plan --inventory objects.csv` (or `--db old.sqlite --target new.sqlite`) drafts one. [templates/reconcile.yaml](templates/reconcile.yaml) shows the fields, and [schemas/reconcile.schema.json](schemas/reconcile.schema.json) has all of them.
   - Save it as `reconcile.yaml`. Leave `approved_by` out: only a person fills it in.
   - `plan --loader-config loader.yaml` warns about settings that would damage the target.
3. **Load: the team's loader does it, not you.** Then one line goes into the record:
   `bun <skill-dir>/scripts/reconcile.js record-load --run 14 --mode full --group orders --table orders --cut-off 2027-01-31T10:00:00Z --started 2027-01-31T10:05:00Z`
4. **Compare**, with the cut-off of the load:
   - SQLite: `bun <skill-dir>/scripts/reconcile.js compare --run 14 --cut-off 2027-01-31T10:00:00Z`
   - Databases on a server: `sql --run 14 --cut-off <time>` writes two queries for each group, and `reladiff --run 14 --cut-off <time>` a plan and a script that compares the rows. A person or CI runs both, with a login that you never ask for or see. Then `results --reladiff .reconcile/reladiff --run 14 --cut-off <time>`.
5. **Read the result:** the exit code, then `.reconcile/report.md`. After more than one load, `bun <skill-dir>/scripts/reconcile.js status` says what still holds.
6. **Explain each group of differences** from the report: "all in `created_at`, all by one hour" points to a time zone. Propose `bug` or `expected`, with the reason. **A person decides.** An expected difference goes into the mapping with their name.

Repeat steps 3 to 6 for every load. `switchover` says what is missing before the final switch.

### Exit Codes

| Code | Meaning | What you do |
|---|---|---|
| `0` | Everything matched, or is different or left out with an approval | Say what was compared, and as of when |
| `1` | There are differences without a decision | Explain them. Do not call the migration done |
| `2` | No such difference, but something was not compared or is outdated. Also for a mistake in a command, the mapping or a file | Say what is missing. It is not a pass |

### Approvals Open Again

An approval is about one version of a rule. When the rule changes, or more rows differ than `at_most` allows, `status` reports it as open. Only a person renews it, with `approve --group <name> --table <name> --rule <id> --by <their name> --because <reason>`. Never run it in their name, and never raise `at_most` to make the code `0`.

## Private Data

**You see names, counts and kinds of differences. Never values.**

| Read | Never open, search, copy or print |
|---|---|
| `.reconcile/report.md` | `.reconcile/details.json` (keys and values of rows) |
| `.reconcile/report.json` | `.reconcile/*.csv` (results of the queries) |
| `.reconcile/runs.jsonl` | `.reconcile/reladiff/private/` (rows that differ) |
| `.reconcile/reladiff/reladiff.plan.json` | `reports/data-validation/` (results of Snowflake's validator) |
| `.reconcile/lineage.json` | The tables themselves, to "have a quick look" |

- **One exception:** a person who is responsible for the data says in this conversation that you may see the values of **one named group**. Then run `bun <skill-dir>/scripts/reconcile.js details --group <name> --allow-values`. It shows that group only. Do not save the output, and ask again for the next group.
- "Find out what is wrong" is no such permission. Ask for it when the report is not enough.
- Do not commit `.reconcile/`. The script puts a `.gitignore` there.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "The counts are the same, so it matches." | Swapped amounts, moved dates and changed texts keep the count. Run the comparison and quote its result. |
| "I only need one row of `details.json` to find the cause." | The kind of the difference and the column nearly always tell. When they do not, ask a person to allow that group. |
| "Exit code 2 has no differences, so it is fine." | Nobody looked at a part of it, or it was loaded again since. Name that part. |
| "This difference is obviously intended, I add `approved_by`." | Your name there would hide an error from the people who answer for the data. Propose it, and let them sign. |
| "It matched yesterday." | A load has ended since. Until the next comparison, it is `outdated`. |
| "I have the login, so I run the comparison myself." | A person or CI runs it. A login never goes into a command, a file or this conversation. |
| "Without a cut-off it is simpler." | While data is written, both sides show different moments, and differences come from that alone. |

## Exit Criteria

- [ ] The result comes from the script in this session, with its exit code, and not from an estimate.
- [ ] Every open difference has a proposed cause and `bug` or `expected`, and a person has decided about it or been asked to.
- [ ] Everything that is `not-compared` or `outdated` is named in the answer.
- [ ] No value of the data was opened or repeated, except for one group that a person allowed.
- [ ] Every `approved_by` in the mapping was written or confirmed by a person.
