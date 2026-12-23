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

> **A plan from a discussion with the repository owner, not from the arena.** Nothing is built yet. Each step is a change of its own that a person merges.

## 1. Goal

A skill that answers two questions about a source and a target:

1. **Do they match?** Every difference has a cause and a decision.
2. **Is that everything?** Every object of the source is compared, left out for a stated reason, or named as open.

It works alone in any repository (`skills/standalone/data-reconcile/`) and in the Factory (`/sdd-reconcile`). The same steps fit a migration, a change to an existing table (before and after), a new table (source and target) and daily operation. The first pair is Oracle to Snowflake.

Checks of a single dataset stay where they are: contract rules, `sdd reconcile` and black-box QA.

## 2. Where we are

| Part | Today | Gap |
|---|---|---|
| Source against target | `reconcileSourceToTarget` in `src/typed-reconciler.ts` | Only its tests call it. Both tables must be in one SQLite file. It compares row counts, keys and sums, so it passes amounts swapped between two rows, a changed text, dates moved by a day, and `NULL` instead of 0 |
| `/sdd-reconcile` | A checklist | No program behind it. The example products each have their own script |
| Lineage from code | `src/context-graph.ts` finds table names in files | Which file names which table, by pattern. No columns, no views on views, no Oracle packages (`.pks`, `.pkb`) |
| Lineage in contracts | ODCS has `transformSourceObjects`, `transformLogic` and `transformDescription` for each column | Our templates use only `transformLogic`, as free text. Nothing reads `transformSourceObjects` |
| Oracle | - | Bun has no Oracle client, and no guide covers it |
| Snowflake | Through an MCP server | Only for single queries |

## 3. What others already do

**Snowflake has its own validator with Oracle as a source** ([data validation](https://docs.snowflake.com/en/migrations/aim-for-datawarehouses/data-migration-validation/data-validation), command `scai data validate`). It compares structure, totals, and rows down to the single cell, and splits large tables. It is one part of a migration agent that also converts code and draws [lineage](https://docs.snowflake.com/en/migrations/aim-for-datawarehouses/lineage).

**So we do not write a comparison of our own for this pair.** It would be weaker for a long time. [reladiff](https://reladiff.readthedocs.io/en/latest/) is the second choice: open source, and it knows both databases.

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
- **What it is for:** finding objects nobody listed, the order of the migration, and which reports are affected when a table differs.

## 5. Coverage: what "everything" means

An SQL file that a person or a DBA runs with their own client lists every object of the chosen schemas. It reads the dictionary only, never table data, and we need no Oracle password. Every object then gets one of four states:

| State | Meaning |
|---|---|
| `matched` | Compared to the depth that was asked for, and equal or only different as approved |
| `different` | At least one difference without a decision |
| `not-compared` | Nobody looked, or the tool could not. With the reason, down to the column |
| `out-of-scope` | Left out on purpose, with a reason and a name |

| Kind of object | How it is checked | In the first version |
|---|---|---|
| Tables, materialized views | Compared | yes |
| Views | Their result is compared | yes |
| Procedures, functions, packages, triggers | By the tables they write, before and after a run with the same input | listed, and marked by hand |
| Jobs, database links, sequences, synonyms | Has a counterpart, or a reason why not | listed, and marked by hand |
| Keys and constraints | A duplicate or missing key counts as a difference, because Snowflake does not enforce them on standard tables | yes |
| Rights, masking and row rules | Not data, but a leak when forgotten | listed, and marked by hand |
| Reports, files, applications | From lineage, or named by a person | listed, and marked by hand |
| Code with `EXECUTE IMMEDIATE` or `DBMS_SQL` | Its lineage is unknown, so a person has to answer | listed as `not-compared` until then |

"Listed, and marked by hand" is a real limit: the skill makes sure that nobody forgets the object. It does not test it.

## 6. The mapping

`reconcile.yaml`, written and approved **before** the comparison, so that nobody explains a difference away afterwards. In the Factory it belongs to the specification.

```yaml
version: "1.0.0"
source: {engine: oracle, schemas: [SALES]}
target: {engine: snowflake, database: ANALYTICS}
cut_off: "2027-01-31T22:00:00Z"      # Both sides are compared as of this moment
tables:
  - from: SALES.ORDERS
    to: MART.ORDERS
    key: [ORDER_ID]
    depth: rows                      # structure | totals | rows
    expected:
      - id: status-codes
        column: STATUS
        pairs: [{from: "Y", to: "YES"}]
        because: "The new system uses whole words"
        approved_by: "data owner"
out_of_scope:
  - object: SALES.TMP_IMPORT
    because: "Emptied every night"
    approved_by: "data owner"
```

- `expected` becomes `acceptedTransformations` of Snowflake's validator. What is not a fixed pair, such as a time zone, becomes one of its rules for normalizing a column.
- An expected difference that never occurs is reported too: the mapping is wrong, or the transformation did not run.
- While Oracle is still written to, a comparison without a cut-off shows differences that are none. Without `cut_off`, the report says so.

## 7. A run

1. **Inventory:** read the list of objects and the lineage. Show what the mapping does not mention.
2. **Mapping:** the agent proposes keys, columns and types. A person approves.
3. **Compare:** a script writes the configuration of the validator, from structure to totals to rows. A person or CI starts it.
4. **Read the result:** a script turns it into states and groups of differences, and adds what the validator left out.
5. **Explain:** the agent finds the cause of each group, for example "all in `CREATED_AT`, all by one hour". It proposes `bug` or `expected`. A person decides.

Exit codes as in black-box QA: `0` everything matched or left out on purpose, `1` open differences, `2` none, but something was not compared.

## 8. Private data

- **The agent sees** names of objects and columns, types, counts, and the kind of a difference. **Never values**, unless a person allows it for one group.
- Snowflake's commands [work without AI](https://docs.snowflake.com/en/migrations/aim-for-datawarehouses/data-migration-validation/ai-and-data-handling). Its result tables and the folder `reports/data-validation/` contain values and keys, also the smallest and largest value of a column. Only our script reads them, and it prints counts. The skill tells the agent not to open them, and in the Factory a guard refuses it.
- The validator sends usage numbers to Snowflake. The guide says so.
- **It is not read-only in Snowflake.** It needs a database of its own (`SNOWCONVERT_AI`) and the right to create objects in it. Oracle is only read, but reading rows can go through `DBMS_CLOUD` and object storage. Where that is not allowed, use reladiff.

## 9. In the Factory

- The pack `data-engineering` already calls `/sdd-reconcile` in stage 6. The skill gets the program. Nothing changes for products without a `reconcile.yaml`.
- Exit code `1` or `2` goes to the approval for production as an open point.
- The hand-written scripts of the example products stay until the program covers them.

## 10. Order

| Change | Needs |
|---|---|
| 0. **Try Snowflake's validator** on a small Oracle database with known errors: the four of section 2, and one for each line of section 3. Note what the result files look like and what it costs | An Oracle test database and a Snowflake test account |
| 1. The core in `src/reconcile/`: mapping, states, groups of differences, report. A small comparison for SQLite, which replaces `reconcileSourceToTarget` and lets the tests run without any account | - |
| 2. Inventory and lineage: the SQL file for Oracle, reading its result, `ALL_DEPENDENCIES`, the lineage export and dbt. `transformSourceObjects` in our contract templates | 1 |
| 3. Oracle to Snowflake: write the configuration, read the result, add what was left out | 0, 1 |
| 4. The standalone skill, with the build and check that `black-box-qa` has, and `/sdd-reconcile` on the same program | 1 to 3 |
| 5. reladiff, then other pairs | 3 |

A test migration like `evals/qa-shop` shows for each known error whether it is found. It also contains a table that nobody listed, a view that uses dynamic SQL through a function, and a correct migration, which may give no findings.

## 11. Not part of this

- Moving data or converting code. Snowflake's agent does that.
- A lineage catalog. OpenMetadata, DataHub and Snowflake have one.
- Repairing data. The skill reports.

## 12. Open questions

1. May a tool create its own database in Snowflake? If not, step 5 comes before step 3.
2. Is it Enterprise Edition? Without it, `GET_LINEAGE` is missing.
3. Which schemas come first, and how large are the largest tables?
4. Which ETL and reports use Oracle today? Snowflake's agent analyses SSIS, Informatica PowerCenter and Power BI templates.
5. Not checked yet: price and license of the validator, the format of its result files, and whether reladiff gets by with read rights on both sides.
