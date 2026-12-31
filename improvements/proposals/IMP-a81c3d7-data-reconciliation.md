---
id: IMP-a81c3d7
slug: data-reconciliation
title: "Data reconciliation: show that two datasets match and that nothing was left out, starting with Oracle to Snowflake"
origin: person
layer: Skill Distribution
status: proposed
change_kind: add
created_at: "2026-12-23T10:15:00Z"
---

# IMP-a81c3d7: Data reconciliation

> **A plan from a discussion with the repository owner, not from the arena.** Steps 1, 2, 3, 5 and 6 are built: [the guide](../../docs/guides/data-reconciliation.md) says what works today. Steps 0 and 4 wait for test accounts, so nothing here has run on a real Oracle or Snowflake. Step 6 ran on PostgreSQL and DuckDB. Each step is a change of its own that a person merges.

## 1. Goal

A skill that answers three questions about a source and a target:

1. **Do they match?** Every difference has a cause and a decision.
2. **Is that everything?** Every object of the source is compared, left out for a stated reason, or named as open.
3. **Is it still true?** The source keeps changing and is loaded more than once, so every answer belongs to a moment and a run.

**It plans the loads and checks them. It never loads data itself** (decided by the owner). Loading stays with Snowflake's tool or the team's own pipeline. A checker that also loads would check its own work.

It works alone in any repository (`skills/standalone/data-reconcile/`) and in the Factory (`/sdd-reconcile`). The same steps fit a migration, a change to an existing table (before and after), a new table (source and target) and daily operation. The first pair is Oracle to Snowflake.

Checks of a single dataset stay where they are: contract rules, `sdd reconcile` and black-box QA.

## 2. Where we were

Before step 1:

| Part | Today | Gap |
|---|---|---|
| Source against target | `reconcileSourceToTarget` in `src/typed-reconciler.ts` | Only its tests call it. Both tables must be in one SQLite file. It compares row counts, keys and sums, so it passes amounts swapped between two rows, a changed text, dates moved by a day, and `NULL` instead of 0 |
| `/sdd-reconcile` | A checklist | No program behind it. The example products each have their own script |
| Repeated loads | - | No record of what was compared when |
| Lineage from code | `src/context-graph.ts` finds table names in files | Which file names which table, by pattern. No columns, no views on views, no Oracle packages (`.pks`, `.pkb`) |
| Lineage in contracts | ODCS has `transformSourceObjects`, `transformLogic` and `transformDescription` for each column | Our templates use only `transformLogic`, as free text. Nothing reads `transformSourceObjects` |
| Oracle | - | Bun has no Oracle client, and no guide covers it |
| Snowflake | Through an MCP server | Only for single queries |

## 3. What others already do

**Snowflake has its own validator with Oracle as a source** ([data validation](https://docs.snowflake.com/en/migrations/aim-for-datawarehouses/data-migration-validation/data-validation), command `scai data validate`). It compares structure, totals, and rows down to the single cell, and splits large tables. It is one part of a migration agent that also loads data, converts code and draws [lineage](https://docs.snowflake.com/en/migrations/aim-for-datawarehouses/lineage).

**So we do not write a row comparison of our own for this pair.** It would be weaker for a long time. [reladiff](https://reladiff.readthedocs.io/en/latest/) is the second choice: open source, and it knows both databases.

What is left for us is what a green result of that validator does not say. From its documentation:

- **Rows are not compared by default.** It has to be switched on.
- **Totals may differ by 0.001 by default.**
- **CLOB and BLOB are left out of the row comparison by default**, and of the totals only the number of `NULL`s is compared. With the option on, a BLOB is compared up to 4000 bytes.
- **`LONG`, `XMLTYPE` and `TIMESTAMP WITH LOCAL TIME ZONE`** are not compared by row at all.
- **A warning about the structure counts as passed.**
- **Accepted differences are fixed pairs of values** (`Y` becomes `YES`). Nobody has to approve them or give a reason.
- It checks the tables somebody listed. It does not say which ones are missing from the list.

## 4. Lineage

No single source has all of it, so we **collect it and mark the holes**. We do not write an SQL parser.

| Source | Gives | Does not give |
|---|---|---|
| Oracle [`ALL_DEPENDENCIES`](https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/ALL_DEPENDENCIES.html) | Which view, package, procedure or trigger uses which object | Columns. Anything in [dynamic SQL](https://docs.oracle.com/en/database/oracle/oracle-database/19/adfns/schema-object-dependency.html). Objects the user may not see |
| Lineage export of Snowflake's migration agent | Objects, ETL (SSIS, Informatica), Power BI templates, and columns | Columns are derived by an AI, with a confidence. Snowflake itself says to review them |
| Snowflake [`GET_LINEAGE`](https://docs.snowflake.com/en/sql-reference/functions/get_lineage-snowflake-core) | Objects and columns on the new side | Needs Enterprise Edition. At most 5 steps for each call. Data movement only since November 2024, kept for one year |
| dbt `manifest.json` | Models and their sources | Everything outside dbt |
| A person | Who reads Oracle directly: applications, scripts, spreadsheets, other databases through links | - |

- **Where it is kept:** columns in the contract of the target table, in the standard's own fields (`transformSourceObjects`, `transformLogic`). Objects in the inventory of section 5. No format of our own.
- **How sure it is:** every edge says where it comes from: `database`, `tool`, `ai` or `person`. An `ai` edge that nobody reviewed is a hole.
- **What it is for:** finding objects nobody listed, the order of the migration, tables that belong together, and which reports are affected when a table differs.

## 5. Coverage: what "everything" means

An SQL file that a person or a DBA runs with their own client lists every object of the chosen schemas. It reads the dictionary only, never table data, and we need no Oracle password. Every object then gets one of five states:

| State | Meaning |
|---|---|
| `matched` | Compared to the depth that was asked for, and equal or only different as approved. Always with the moment and the run |
| `outdated` | It matched before, and was loaded again or its mapping changed since |
| `different` | At least one difference without a decision |
| `not-compared` | Nobody looked, or the tool could not. With the reason, down to the column |
| `out-of-scope` | Left out on purpose, with a reason and a name |

| Kind of object | How it is checked | In the first version |
|---|---|---|
| Tables, materialized views | Compared | yes |
| Views | Their result is compared | yes |
| Procedures, functions, packages, triggers | By a parallel run (section 6) | listed, and marked by hand |
| Jobs, database links, sequences, synonyms | Has a counterpart, or a reason why not | listed, and marked by hand |
| Keys and constraints | A duplicate or missing key counts as a difference, because Snowflake does not enforce them on standard tables | yes |
| Rights, masking and row rules | Not data, but a leak when forgotten | listed, and marked by hand |
| Reports, files, applications | From lineage, or named by a person. Their figures can be compared (section 6) | listed, and marked by hand |
| Code with `EXECUTE IMMEDIATE` or `DBMS_SQL` | Its lineage is unknown, so a person has to answer | listed as `not-compared` until then |

"Listed, and marked by hand" is a real limit: the skill makes sure that nobody forgets the object. It does not test it.

## 6. What is compared

| Comparison | Finds | Misses | Done by |
|---|---|---|---|
| Structure | Missing columns, wrong types | Wrong data | Snowflake's validator |
| Row counts | Missing rows | Everything, if the counts match | validator, and our SQL for each slice |
| Keys | Missing, extra and duplicate rows | Changed values | validator with row hashes, and our SQL for each slice (count and checksum of the keys) |
| Column totals | Many changed values | Values swapped between rows | validator: sum, smallest, largest, `NULL`s |
| Hash of each row | Which row differs | Which column | validator, off by default |
| Cell by cell | The column and both values | - | validator, only where the hash differs |
| Totals for each group, such as month or status | Where a difference is | Differences inside a group that cancel out | our SQL |
| Relationships | Orders that lost their customer | - | our SQL |
| Business figures, such as the revenue of a report | An error that matters to people | Its cause | our SQL |
| Parallel run: old and new process with the same input | Errors in procedures and jobs | Input nobody tried | later: a person runs both, the results are compared like tables |

- **Our SQL:** the script writes one file for each side, with the same formatting for dates, numbers and `NULL`. A person or CI runs them with their own client, and the script compares the two results. So we need neither an Oracle client nor passwords.
- **How deep:** structure, counts, keys and totals for every table. For every table with a unique key also a hash of each row, then cells where the hash differs. That finds the same rows as comparing every cell. Less than that needs a reason in the mapping.
- **Without a unique key**, rows cannot be paired. Then we compare how often each row hash occurs, and the report says that it cannot name the cell.
- **Checksums of whole rows for each block** would make a repeated full check faster. Snowflake's validator does not offer them for Oracle. We add them only when full checks take too long.

**Tables that change on the way** (joined, summed up, recalculated): the rule is written as a query on the source, and its result is compared with the target. The validator accepts an Oracle view against a Snowflake table when the keys are given. Where nobody may create a view in Oracle, only totals for each group and business figures remain, and the report says so. The person who wrote the target's code should not write this query as well, otherwise both have the same mistake.

## 7. The mapping

`reconcile.yaml`, written and approved **before** the comparison, so that nobody explains a difference away afterwards. In the Factory it belongs to the specification.

```yaml
version: "1.0.0"
source: {engine: oracle, schemas: [SALES]}
target: {engine: snowflake, database: ANALYTICS}
max_parallel_reads: 8                # For the loader and the comparison together
groups:                              # Tables that belong together: one cut-off, one result
  - name: orders
    tables:
      - from: SALES.ORDERS
        to: MART.ORDERS
        key: [ORDER_ID]
        depth: rows                  # structure | totals | rows
        load: {mode: delta, changed_by: UPDATED_AT, full_check: 7d}
        slices: {by: ORDER_DATE, size: month}
        totals: [{by: STATUS, sum: [AMOUNT]}]
        only_rows:
          source: ORDER_DATE >= DATE '2020-01-01'
          because: "Older orders stay in the archive"
          approved_by: "data owner"
        expected:
          - id: status-codes
            column: STATUS
            pairs: [{from: "Y", to: "YES"}]
            at_most: 60%             # Of the rows. More than this opens the question again
            because: "The new system uses whole words"
            approved_by: "data owner"
          - id: utc
            column: CREATED_AT
            change: moved-1h         # The word the report uses for this kind of difference
            because: "The new system stores UTC"
            approved_by: "data owner"
      - from: SALES.CUSTOMERS
        to: MART.CUSTOMERS
        key: [CUSTOMER_ID]
        load: {mode: full}
        final_check: {depth: totals, because: "Forty minutes", approved_by: "data owner"}   # Only for the final switch
    relations:
      - {child: SALES.ORDERS.CUSTOMER_ID, parent: SALES.CUSTOMERS.CUSTOMER_ID}
    figures:
      - name: revenue-per-month
        source_sql: qa/revenue.oracle.sql      # A query with the columns PART and RESULT
        target_sql: qa/revenue.snowflake.sql
        tolerance: 0
out_of_scope:
  - object: SALES.TMP_IMPORT
    because: "Emptied every night"
    approved_by: "data owner"
manual_checks:                       # What has no rows to compare
  - object: SALES.CLOSE_MONTH
    kind: procedure
    because: "Parallel run in March"
    approved_by: "data owner"
```

- **What is approved is either fixed `pairs` of values or a kind of `change`**, such as a time zone or rounding. Pairs become `acceptedTransformations` of Snowflake's validator, and kinds of change its rules for normalizing a column. A kind that says nothing, such as "another number", cannot be approved: it would hide every other error in the column.
- `only_rows` is for rows that stay behind on purpose. The report says how many there are.
- Nothing counts without `approved_by`.
- An expected difference that never occurs is reported too: the mapping is wrong, or the transformation did not run.
- A relationship that is already broken in the source is not a difference. Only what broke on the way counts.

## 8. Loading more than once

### Full or delta, for each table

| | Full | Delta |
|---|---|---|
| For | Small tables, or no reliable column that says when a row changed | Large tables with a unique key and such a column |
| Risk | The target is incomplete while it loads | Deleted rows, late rows, and updates that do not touch the column are missed |
| Check after each run | The whole table | The changed rows in depth, and counts and keys of the whole table |
| From time to time | - | The whole table in depth (`full_check`), because a missed update shows neither in the counts nor in the keys |

**The check never uses the change column of the load to decide what to look at.** When both trust `UPDATED_AT`, a row that was missed once stays invisible to both. So the incremental validation of Snowflake's validator does not replace the full check either.

**The plan warns about the loader's settings.** For [Snowflake's loader](https://docs.snowflake.com/en/migrations/aim-for-datawarehouses/manual-migration/data-migration-configuration-reference):

- `none`, the default, adds every row again on a second run.
- `full-replace` empties the target first. Until it is finished, or when it fails, rows are missing.
- `watermark` adds a changed row a second time unless `trackModifications` is on, and keeps deleted rows unless `trackDeletions` is on.

### The cut-off

Both sides are compared as of one moment, which belongs to the run and not to the mapping. While Oracle is written to, a comparison without it shows differences that are none, and the report says so. Three ways, best first: read Oracle [as of that moment](https://docs.oracle.com/en/database/oracle/oracle-database/23/adfns/flashback.html), which works only as long as its undo data lasts; a copy of the database that stands still; or a filter on a column that never changes afterwards. To try in step 0: whether loader and validator can read as of a moment.

### Swarm: many tables or slices at once

A swarm is not a third kind of load. It runs full and delta loads in parallel. Programs move and compare the data. Agents prepare mappings and explain differences, one group for each agent.

| Rule | How we plan it | How we check it |
|---|---|---|
| Tables that belong together have one cut-off | Groups come from foreign keys and lineage | The runs of a group name the same cut-off, otherwise the group is `not-compared` |
| One owner for each slice, and repeating it replaces its data | Slices do not overlap | Two runs of one slice at the same time make it `outdated`. Duplicate keys are a difference |
| A group passes as a whole | - | All its tables, relationships and figures |
| Oracle is not overloaded | `max_parallel_reads` is written into the configurations we generate | We cannot enforce it for another loader. The guide says so |

### The record of runs

The loader, or a person, adds one line for each load. Every comparison adds one as well. Nothing is changed afterwards.

```json
{"run": "14", "kind": "load", "mode": "delta", "group": "orders", "table": "SALES.ORDERS", "slices": ["2027-01"], "cut_off": "2027-01-31T10:00:00Z", "started": "...", "finished": "...", "mapping": "sha256:..."}
```

- From it the script knows what is `matched`, what became `outdated`, and which full check is due.
- **An approval can open again:** when more rows differ than `at_most` allows, or the rule or the mapping of the table has changed.
- **Structure is compared first in every run.** When the source got a new column, the table stops there.
- Without a line for a load, nobody can say what became outdated. Then the state is `not-compared`, not `matched`.
- A comparison counts only when it started after the load had ended, and the latest one counts, also when an older one was better.
- An approval that opened again is closed by a line of its own (`kind: approve`), for exactly one version of the rule and the table. The name in the mapping is not enough.

### The final switch

1. Full load of everything, and a full check.
2. Delta loads, each with its check.
3. A rehearsal of the steps below, measured. The record then says how long Oracle has to stand still. It is not a guess.
4. A full check while Oracle is still in use, with everything explained.
5. Oracle stands still. The last delta.
6. The final full check. If the time is too short for all rows, the plan names beforehand which tables get only counts, keys and totals, and who accepted it.
7. The switch, decided by a person. Until then, going back only means staying on Oracle. How to go back afterwards is part of the plan, too.

When Oracle may only stand still for minutes, full and delta loads are not enough, and it needs continuous replication. Snowflake's [connector](https://docs.snowflake.com/en/user-guide/data-integration/openflow/connectors/oracle/about) needs a paid license for Oracle XStream. The checks stay the same.

## 9. A run

1. **Inventory:** read the list of objects and the lineage. Show what the mapping does not mention.
2. **Plan:** the agent proposes keys, columns, types, groups, slices, and full or delta. The script checks the plan and the loader's settings. A person approves.
3. **Load:** the team's loader does it and adds its line to the record.
4. **Compare:** the script writes the configuration of the validator and our SQL files. A person or CI starts them.
5. **Read the result:** a script turns it into states and groups of differences, and adds what the validator left out.
6. **Explain:** the agent finds the cause of each group, for example "all in `CREATED_AT`, all by one hour". It proposes `bug` or `expected`. A person decides.

Steps 3 to 6 repeat for every load. Exit codes as in black-box QA: `0` everything matched or left out on purpose, `1` open differences, `2` none, but something was not compared or is outdated.

## 10. Private data

- **The agent sees** names of objects and columns, types, counts, and the kind of a difference. **Never values**, unless a person allows it for one group.
- Snowflake's commands [work without AI](https://docs.snowflake.com/en/migrations/aim-for-datawarehouses/data-migration-validation/ai-and-data-handling). Its result tables and the folder `reports/data-validation/` contain values and keys, also the smallest and largest value of a column. The results of our SQL contain business figures. Only our script reads them, and it prints counts. The skill tells the agent not to open them, and in the Factory a guard refuses it.
- Results are ignored by Git. The mapping and the record contain no values, except the pairs somebody wrote into `expected`.
- The validator sends usage numbers to Snowflake. The guide says so.
- **It is not read-only in Snowflake.** It needs a database of its own (`SNOWCONVERT_AI`) and the right to create objects in it. Oracle is only read, but reading rows can go through `DBMS_CLOUD` and object storage. Where that is not allowed, use reladiff.

## 11. In the Factory

- The pack `data-engineering` already calls `/sdd-reconcile` in stage 6. The skill gets the program. Nothing changes for products without a `reconcile.yaml`.
- Exit code `1` or `2` goes to the approval for production as an open point.
- Later loads run outside the Factory, in CI or by hand, with the same script and the same record.
- The hand-written scripts of the example products stay until the program covers them.

## 12. Order

| Change | Needs |
|---|---|
| 0. **Try Snowflake's validator and loader** on a small Oracle database with known errors: the four of section 2, one for each line of section 3, and the repeated loads of section 8. Note what the result files look like and what it costs | An Oracle test database and a Snowflake test account |
| 1. **Built.** The core in `src/reconcile/`: mapping, states, groups of differences, report, writing our SQL and comparing the two results. A small row comparison for SQLite, which replaces `reconcileSourceToTarget` and lets the tests run without any account | - |
| 2. **Built.** Inventory, lineage and plan: the SQL file for Oracle, `ALL_DEPENDENCIES`, the lineage export and dbt. `transformSourceObjects` in our contract templates | 1 |
| 3. **Built.** Repeated loads: the record, `outdated`, groups, approvals that open again, warnings about the loader, the plan for the switch | 1, 2 |
| 4. Oracle to Snowflake: write the configuration, read the result, add what was left out. **Pending:** needs an Oracle and a Snowflake test account | 0, 1 |
| 5. **Built.** The standalone skill, with the build and check that `black-box-qa` has, and `/sdd-reconcile` on the same program. Before step 4, so tables of Oracle and Snowflake always go to a person at Gate 6 | 1 to 3. The rest of Oracle and Snowflake comes with 4 |
| 6. **Built.** reladiff for structure and rows, and PostgreSQL, MySQL and DuckDB next to Oracle and Snowflake, each with each. A plan and a fixed script that a person or CI runs with a login we never see. A column whose match would prove nothing stays `not-compared`. Gate 6 trusts none of these files, so a person always confirms. Before step 4, because it needs no test account | 1 to 3, 5 |

A test migration like `evals/qa-shop` shows for each known error whether it is found. It also contains:

- a table that nobody listed, and a view that uses dynamic SQL through a function
- a second full load that doubled the rows
- a delta load that missed a deleted row, a late row, and an update without a new `UPDATED_AT`
- orders and customers with different cut-offs
- an approved difference that suddenly concerns many more rows
- a correct migration with several runs, which may give no findings

## 13. Not part of this

- Loading data, converting code, or scheduling loads. Other tools do that.
- A lineage catalog. OpenMetadata, DataHub and Snowflake have one.
- Repairing data. The skill reports.

## 14. Open questions

1. May a tool create its own database in Snowflake? If not, step 6 comes before step 4.
2. Does the data model change, or is it one to one? The more it changes, the more depends on section 6 and our SQL, and the less on the validator.
3. How long may Oracle stand still for the final switch?
4. Is it Snowflake's Enterprise Edition? Without it, `GET_LINEAGE` is missing.
5. Which schemas come first, and how large are the largest tables?
6. Which ETL and reports use Oracle today? Snowflake's agent analyses SSIS, Informatica PowerCenter and Power BI templates.
7. Not checked yet: price and license of the validator, and the format of its result files. (reladiff gets by with read rights on both sides: its hash comparison only runs `SELECT`.)
