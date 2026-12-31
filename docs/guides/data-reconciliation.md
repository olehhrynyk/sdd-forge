# Data Reconciliation: Does the Target Match the Source?

`sdd reconcile` compares a source with a target and answers three questions: does everything match, was everything compared, and is it still true after the next load? It never loads or changes data. The plan behind it is [IMP-a81c3d7](../../improvements/proposals/IMP-a81c3d7-data-reconciliation.md).

| Question | Commands |
|---|---|
| Does it match? | `compare`, or `sql`, `reladiff` and `results` (sections 1 to 4) |
| Is that everything? | `inventory-sql`, `inventory`, `lineage`, `plan` (sections 5 to 7) |
| Is it still true? | `record-load`, `approve`, `status`, `switchover` (sections 8 to 10) |

It works [in the Factory](#11-in-the-factory), and as [a skill for any other repository](#13-in-a-repository-without-sdd-forge). [Section 12](#12-private-data) says who sees the values of the data.

(`sdd reconcile` without one of these words is something else: it checks one database against its data contract.)

| Databases | Today |
|---|---|
| SQLite with SQLite | Everything, down to the cell |
| Oracle, Snowflake, PostgreSQL, MySQL and DuckDB, each with each | Counts, keys, totals, relationships and figures, through queries you run yourself. Structure and rows down to the cell, through [reladiff](https://reladiff.readthedocs.io/en/latest/), which you run too. The Factory cannot look into these databases itself, so there they always need a person |

**What was tried:** queries, list of objects and reladiff ran on a real PostgreSQL 16 and DuckDB 2.0, also one against the other. For Oracle, Snowflake and MySQL, the queries only went through a parser. Try them on a small table first.

---

## 1. The Mapping

`reconcile.yaml` says what belongs together. Write and approve it **before** you compare, so that nobody explains a difference away afterwards.

```yaml
version: "1.0.0"
source: {engine: sqlite, path: old.sqlite}      # Only sqlite has a path
target: {engine: sqlite, path: new.sqlite}
groups:                                         # Tables that belong together pass or fail together
  - name: orders
    tables:
      - from: orders
        to: mart_orders
        key: [id]                               # Names of the source, here and below
        columns: {id: order_id}                 # Only columns that are called something else now
        slices: {by: order_date, size: month}   # Shows where rows are missing
        totals:
          - {by: status, sum: [amount]}
        only_rows:
          source: order_date >= '2020-01-01'
          because: Older orders stay in the archive
          approved_by: Data owner
        expected:
          - id: status-words
            column: status
            pairs: [{from: "Y", to: "YES"}]
            at_most: 60%
            because: The new system uses whole words
            approved_by: Data owner
          - id: utc
            column: created_at
            change: moved-1h                    # The word in brackets from the report
            because: The new system stores UTC
            approved_by: Data owner
      - {from: customers, to: mart_customers, key: [id]}
    relations:
      - {child: orders.customer_id, parent: customers.id}
out_of_scope:
  - {object: tmp_import, because: Emptied every night, approved_by: Data owner}
  - {object: orders.note, because: Never used, approved_by: Data owner}
```

- **All fields** are in [reconcile.schema.json](../../schemas/reconcile.schema.json). An unknown field stops the run, so a typo cannot leave a table out.
- **Nothing counts without `approved_by`.** Until then, an expected difference is a difference, and what is left out is not compared.
- **`pairs`** are strict: a `Y` that stayed a `Y` is a difference. A kind of `change` can only be approved when it says something. `[number]` or `[text]` would hide every other error in the column.
- **`depth`** is `rows`. `totals` and `structure` are possible with a reason in `because`.
- **Figures** are numbers that people know, such as the revenue of a report: `figures: [{name: revenue, source_sql: a.sql, target_sql: b.sql, tolerance: 0.01}]`. Each file has one query with the columns `PART` (such as the month) and `RESULT`. Whoever wrote the code of the target should not write this query too.
- **A table that was joined or summed up on the way:** put the rule into a view in the source, and compare the view with the table.

---

## 2. SQLite

```bash
bun run reconcile compare --mapping reconcile.yaml --cut-off 2027-01-31T10:00:00Z
```

It compares a hash of each row, and then the cells where the hash differs. It keeps the keys in memory: a million rows on each side took 8 seconds and 2.5 GB, and a minute when every row was different.

## 3. Databases on a Server

`engine` is `oracle`, `snowflake`, `postgres`, `mysql` or `duckdb`, and every pair is possible:

```yaml
source: {engine: oracle, schemas: [SALES]}
target: {engine: postgres, database: shop}      # database: snowflake, postgres and duckdb
```

- **Names are read as the database reads them.** Without quotes, `Orders` is `ORDERS` in Oracle and Snowflake, and `orders` in PostgreSQL. In MySQL, the names of databases and tables stay as you write them, because some servers tell `Orders` and `orders` apart. Its columns do not.
- **A column without an entry in `columns`** is looked for under the same name without quotes: `ORDER_ID` of Oracle is `order_id` in PostgreSQL.
- **Another database on either side is another mapping.** Approvals and results of the old pair do not count for it.
- **Empty texts:** Oracle takes `''` for `NULL`, so with Oracle on one side, the keys and totals take them for the same. Everywhere else, one that became the other is a difference.

### Counts, keys and totals: our queries

```bash
bun run reconcile sql          # writes orders.source.sql and orders.target.sql to .reconcile/
# run each file in its database, and save the result next to it: orders.source.csv, orders.target.csv
bun run reconcile results
```

- **Any client works** that saves the whole result as CSV with its header, such as SQL Developer, SQLcl (`SET SQLFORMAT csv`, and `SET DEFINE OFF` when a condition has a `&`) or Snowsight. We need no password. Use an account that can only read.
- **One file is one statement**, so the database reads all tables of the group as of the same moment. The two databases still read at different times. Run them while nothing is written or loaded.
- **A result that was cut off** by the client, or belongs to an older mapping, is refused.
- **Every check says that it ran.** One that is missing in the file, or has a number that is missing or is none, is `not-compared`, also when both sides look the same.
- **For repeated runs, name the run:** `reconcile sql --run 14 --cut-off 2027-01-31T10:00:00Z`, and the same for `results`. The queries carry both in their last line, so a file that is left over from run 13, or from the other side or another group, is refused.
- **Keys** are compared as text. Numbers with decimals are not suitable. For `CHAR`, `DATE` and `TIMESTAMP`, name the type: `key: [{column: LINE_CODE, type: char}]`.
- **Sums of `FLOAT` columns** depend on the order of the rows in their last digits. Give them a `tolerance`.
- **MySQL** has to be 8.0.17 or newer.

### Structure and rows: reladiff

```bash
bun run reconcile reladiff --run 14 --cut-off 2027-01-31T10:00:00Z     # writes the plan and a script to .reconcile/reladiff/
pip install 'reladiff[postgresql,duckdb]==0.6.0'                       # with the drivers of your databases
export RECONCILE_SOURCE_DSN='postgresql://reader:...@host/shop'        # Only from the environment, never as an argument
export RECONCILE_TARGET_DSN='duckdb://x@/data/shop.duckdb'
python3 .reconcile/reladiff/reladiff_runner.py                         # A person or CI
bun run reconcile results --reladiff .reconcile/reladiff --run 14 --cut-off 2027-01-31T10:00:00Z
```

- **We never see the login.** The script is the same for everybody, takes it from the environment, and leaves it out of every message.
- **It only reads**, one query at a time. In PostgreSQL, MySQL and Oracle that is one transaction that cannot write and shows one moment, and a DuckDB file is opened for reading. Snowflake has nothing like that. Use accounts that can only read everywhere.
- **It checks what reladiff does not say:** rows and keys on both sides, keys that are there twice or are empty, and values that had to become others and did not. When both sides are equally wrong, reladiff finds nothing.
- **A match has to prove something.** reladiff writes values as text before it compares them, and some of them get lost there. Such a column is `not-compared`: `FLOAT`, `JSON`, `BLOB` and types it does not know, a time zone on one side only, more decimals or digits of a second than it compares, and texts with `<null>` or `|` where that could hide a change. The script looks at the values, so a `NUMBER` without a size that has whole numbers only is fine.
- **Not for every table:** it needs a key of whole numbers, UUIDs, or texts of letters, digits, spaces, `-` and `_` (not in MySQL), and the same `only_rows` on both sides. The report names the others.
- **Nothing half-finished counts.** When something fails, there is no result. A result that was changed, or is about another mapping, run or cut-off, is refused as a whole. This finds mistakes. It is no proof against somebody who writes all files anew, so [Gate 6](#11-in-the-factory) still asks a person.
- **With or without the queries:** `results --reladiff` also reads the results of the queries when they are there. Relationships, totals and figures come only from them.

---

## 4. The Result

| Exit code | Meaning |
|---|---|
| `0` | Everything matched, or is different or left out with an approval |
| `1` | There are differences without a decision |
| `2` | No such difference, but something was not compared or is outdated. Also for a mistake in the mapping |

`.reconcile/` has three files. Git ignores the folder.

- **`report.md`** and **`report.json`** have names, counts and kinds of differences, but no values of the data. An agent can read them: "`orders.created_at`: 999 rows: moved by +1 h `[moved+1h]`".
- **`details.json`** has the keys and values, at most 100 for each difference. It is for people, and only your user can read the file. Do not pass it on. `bun run reconcile details --group orders --allow-values` shows the part of one group, for when the owner of the data agrees that an agent sees it.

A folder or file that is a link is refused, for results and for inputs. Otherwise the values could end up in a file that Git has.

Slices are printed only when they are years, months or days of the calendar. Text in a date column shows as `[invalid-slice]`. Names of tables and columns, months and years, and what somebody wrote into `because` are in the report. When these are confidential, so is the report.

For every difference, there are two ways: it is a bug and gets repaired, or it is meant to be there and somebody approves it in the mapping.

---

## 5. Is That Everything?

```bash
bun run reconcile inventory-sql                          # Writes .reconcile/inventory.<engine>.sql. Without a mapping: --engine postgres --schemas public
bun run reconcile inventory --inventory objects.csv      # SQLite: without --inventory, it reads the file itself
```

The query reads the dictionary of the database only, never a table. It says that a procedure builds SQL while it runs, and never shows its code. Name the schemas in the mapping, and run it as a user who may see everything in them. The result says of which database and which schemas it is, and one of others is refused.

What the dictionaries do not know, a person has to add with [`lineage --manual`](#6-lineage): which tables a function reads (PostgreSQL, MySQL), what a view reads (DuckDB), and in Snowflake also the columns of the keys. The first lines of each query say it.

Every object of the source then has one state:

| State | Meaning |
|---|---|
| `matched` | Compared, and still true. Or checked by hand, and then the report says that we did not test it |
| `outdated` | It matched, and was loaded again or its mapping changed since |
| `different` | At least one difference without a decision |
| `not-compared` | Nobody looked, nobody approved it, or nobody mentioned it |
| `out-of-scope` | Left out on purpose, with a reason and a name |

Procedures, jobs, links, sequences, synonyms, rights and reports have no rows to compare. They are listed, and a person checks them:

```yaml
source: {engine: oracle, schemas: [SALES]}
manual_checks:
  - {object: SALES.CLOSE_MONTH, kind: procedure, because: Parallel run in March, approved_by: Ann}
  - {object: '"Monthly revenue"', kind: report, because: Same figures as before, approved_by: Ann}
  - {object: SALES.RATES, kind: dynamic_sql, because: Reads only RATES_2026, approved_by: Ann}
```

- **Tables cannot be checked by hand.** Compare them or leave them out.
- **Dynamic SQL** (`EXECUTE IMMEDIATE`, `DBMS_SQL`) hides what an object reads. It stays open until a person answers, also for a view that uses such a function, and also when its rows matched.

## 6. Lineage

```bash
bun run reconcile lineage --deps deps.csv --dbt target/manifest.json --manual people.yaml --impact SALES.ORDERS
```

No source knows all of it, so several are put together. Every edge says where it comes from:

| Option | Source | Counts as |
|---|---|---|
| `--deps` | `ALL_DEPENDENCIES` of Oracle, or the result of `inventory-sql`, which has it too | `database` |
| `--sf-lineage` | The export of Snowflake's migration agent, CSV or JSON: `source`, `target`, `kind`, `reviewed` | `tool` for objects, `ai` for columns |
| `--get-lineage` | `GET_LINEAGE` of Snowflake. It stops after 5 steps, and the notes say where | `database` |
| `--dbt` | `manifest.json` | `tool` |
| `--odcs` | Data contracts: `transformSourceObjects` | `person` |
| `--manual` | What only people know: `edges: [{from: SALES.ORDERS, to: Sales sheet, to_kind: spreadsheet}]` | `person` |

We do not know the exact form of the migration agent's export yet. If yours has other names for its columns, rename them.

It shows:

- **Holes:** an edge of an AI that nobody reviewed, dynamic SQL, a column whose contract says how it is calculated but not from what. To review an edge, set `reviewed: true` in its source, or write the same edge into the file for `--manual`.
- **Objects that are not in the mapping**, tables that belong together, the order of the migration, and cycles.
- **`--impact`:** which views and reports are wrong when this table is.

It writes `.reconcile/lineage.json`, which `inventory`, `status`, `switchover` and `plan` take with `--lineage`.

## 7. A Draft of the Mapping, and the Loader

```bash
bun run reconcile plan --inventory objects.csv           # or --db old.sqlite --target new.sqlite
bun run reconcile plan --loader-config loader.yaml
```

The first one writes `.reconcile/reconcile.draft.yaml`: groups, keys, relationships, slices, and full or delta for each table. It asks what the dictionary does not say. **Nothing is approved in a draft**, and names in the target are a guess.

The second one warns about settings of [Snowflake's loader](https://docs.snowflake.com/en/migrations/aim-for-datawarehouses/manual-migration/data-migration-configuration-reference), as `mode`, `trackModifications`, `trackDeletions` and `maxParallelReads`, for everything or for each entry of `tables`:

| Setting | What happens |
|---|---|
| `none`, the default | Every row is there again after a second run. This is an error, with exit code `1` |
| `full-replace` | Rows are missing while it loads, or when it fails |
| `watermark` without `trackModifications` | A changed row is there twice |
| `watermark` without `trackDeletions` | Deleted rows stay |
| More reads than `max_parallel_reads` | The source can be overloaded. We cannot enforce this limit on another loader |

---

## 8. Loading More Than Once

Say in the mapping how a table is loaded:

```yaml
max_parallel_reads: 8                                             # For the loader and the comparison together
groups:
  - name: orders
    tables:
      - from: SALES.ORDERS
        to: MART.ORDERS
        key: [ORDER_ID]
        load: {mode: delta, changed_by: UPDATED_AT, full_check: 7d}
```

Then add each load to the record, and compare after it:

```bash
bun run reconcile record-load --run 14 --mode delta --group orders --table SALES.ORDERS --slices 2027-01 \
  --cut-off 2027-01-31T10:00:00Z --started 2027-01-31T10:05:00Z --finished 2027-01-31T10:20:00Z
bun run reconcile compare --run 14 --cut-off 2027-01-31T10:00:00Z
bun run reconcile status
```

The record is `.reconcile/runs.jsonl`. Git ignores it, so keep it where your runs can find it (`--ledger <file>`). A loader can write its lines itself: [reconcile-runs.schema.json](../../schemas/reconcile-runs.schema.json). Lines are only added. One line that cannot be read stops every command, because it could be the load that matters. When there is a record, `compare` and `results` add themselves, also without `--run`.

`status` judges carefully:

- **A comparison counts only when it started after the last load had ended.** One that ran at the same time can have seen half of it. For `results`, the start is when the queries were written, or `--started`.
- **The latest comparison counts**, also when an older one was better. The relationships and figures of a group count for all its tables.
- **Without a line for a load**, a table is `not-compared`.
- **All tables of a group need the same cut-off**, in their last loads and in the comparison.
- **Two loads of one slice at the same time** make the table `outdated`. A new load of that slice, alone, and a comparison after it settle it.
- **`full_check`** says how old the last comparison of all rows may be. A comparison never uses `changed_by` to choose rows: a row that the loader missed because of that column would stay invisible.
- **A new column in the source stops its table**, even when the target has it too. Say in the mapping what happens with it, or accept the mapping as it is with `approve`.

## 9. Approvals That Open Again

An approval is about one version of a rule. It opens again when the rule changes after the table matched, or when more rows differ than `at_most` allows. The old `approved_by` in the mapping does not close it, and neither does a better run. A person does:

```bash
bun run reconcile approve --group orders --table SALES.ORDERS --rule status-codes --by "Data owner" --because "Three of four orders are paid now"
```

Without `--rule`, it is about the whole mapping of the table: all its rules, and the new columns that stopped it. Any later change of the table's mapping needs a new comparison. The Factory does not let its agents run this command.

## 10. The Final Switch

```bash
bun run reconcile record-load --rehearsal --run r1 --started 2027-02-01T20:00:00Z --finished 2027-02-01T23:00:00Z --freeze-ms 5400000
bun run reconcile switchover --freeze-window 4h --rollback-plan rollback.md
```

It goes through seven steps and says what is missing: the full load, the changes, a rehearsal, a check of everything while the source is in use, the freeze, the final check, and the decision. Exit code `0` means that nothing is missing. **The decision is a person's.**

- **How long the source stands still** comes from the rehearsal. Without one, the plan does not guess.
- **When the time is too short** to compare all rows, a table can get less, but only when somebody accepted that before: `final_check: {depth: totals, because: Forty minutes, approved_by: Data owner}`. Every other run still compares its rows.
- **For 15 minutes or less**, it recommends continuous replication.

---

## 11. In the Factory

Nothing changes for a product without a `reconcile.yaml`. With one in the root of the project:

- **Stage 6:** `/sdd-reconcile` of the pack `data-engineering` runs these commands on top of its six checks, and explains the differences from the report. It approves nothing.
- **Gate 6:** the Factory then compares by itself, whatever an agent wrote about it. It does so every time before it finishes, asks for an approval or merges, also for a small fix, a run that goes on, and a goal.

| Result | What happens |
|---|---|
| `0` | The gate is as strict as your profile says |
| `1` or `2` | A person has to approve Gate 6, in every profile and on every autonomy rung. The approval package lists each open point |

- **SQLite:** the databases are compared now, and the record of runs has to agree. When it says that a load came later, had no cut-off, or that an approval is open again, the result is `2`, although the databases match.
- **Every other database:** the record of runs decides, and it is always `1` or `2`. The Factory has no login to look itself. The record and the files of reladiff are in a folder where agents can write, so they can make the result worse and never better: a person confirms it, also when `results` said `matched`.
- **The record** is `.reconcile/runs.jsonl` in the folder of the change. A new worktree has none, and then the one in your checkout counts. The Factory only reads it. Add loads and comparisons yourself.
- **An approval is for exactly this change and these open points.** After another commit, load or comparison, or when the data changes, it does not count any more.
- **`sdd pr merge` and every other merge** by SDD Forge look again. A branch that is checked out nowhere is judged by what is committed, so a database that Git does not have is an open point there.
- **Deleting `reconcile.yaml`** needs a person, like weakening any other check.

```bash
bun src/cli.ts factory resume --approve gate_6_promote --actor "Ann"
```

## 12. Private Data

| File | What is in it | Who reads it |
|---|---|---|
| `report.md`, `report.json`, `runs.jsonl`, `lineage.json` | Names, counts, kinds of differences | People and agents |
| `details.json` | Keys and values of rows | People |
| `*.csv` in `.reconcile/` | Results of the queries, with business figures | People |
| `reladiff.plan.json`, `reladiff_runner.py` and `*.manifest.json` in `.reconcile/reladiff/` | The plan, the script, and names, types and counts. No login | People and agents |
| `.reconcile/reladiff/private/` | The rows that differ, and messages of errors | People |
| `reports/data-validation/` | Results of Snowflake's validator | People |

What keeps agents away from the files that are only for people, besides the instructions in the skills:

- **The guard hook** refuses tools that read, search, or run a command on them, also through a link or a pattern, and also without Bun. In Claude Code it is on for `Read`, `Grep`, `Glob` and `Bash`, in Antigravity for `read_file` and `run_command`. A command that only mentions such a file is refused too.
- **Codex** starts the guard only for edits, because everybody would have to approve another entry again. To have it for shell commands, add an entry with the matcher `Bash` and the same command to `.codex/hooks.json`.
- **Commits, worktrees and containers** of the Factory leave these files out, whatever `.gitignore` says.
- **The comparison of the Factory** writes its values to `~/.sdd/runtime/reconcile-values/`, outside of every folder an agent works in. The state, the audit trail and the approval package have names, counts and states only.
- **`details --allow-values`** is not available to agents that the Factory started.

This is a second wall, not a safe. An agent that writes a program can still read whatever your user can. Data that must never get there belongs on another computer.

## 13. In a Repository Without SDD Forge

[`skills/standalone/data-reconcile`](../../skills/standalone/data-reconcile/README.md) has the same program as one script, with the instructions for the agent. It needs Bun and nothing else:

```bash
cp -R skills/standalone/data-reconcile /path/to/your-repo/.claude/skills/data-reconcile   # Claude Code
cp -R skills/standalone/data-reconcile /path/to/your-repo/.agents/skills/data-reconcile   # Codex
bun .claude/skills/data-reconcile/scripts/reconcile.js compare
```

There is no guard hook there. The skill tells the agent what it must not open, and the settings of the agent can enforce it.
