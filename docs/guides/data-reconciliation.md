# Data Reconciliation: Does the Target Match the Source?

`sdd reconcile compare`, `sql` and `results` compare a source with a target and answer two questions: does everything match, and was everything compared? They never load or change data. The plan behind them is [IMP-a81c3d7](../../improvements/proposals/IMP-a81c3d7-data-reconciliation.md).

(`sdd reconcile` without one of these words is something else: it checks one database against its data contract.)

| Databases | Today |
|---|---|
| SQLite with SQLite | Everything, down to the cell |
| Oracle, Snowflake | Counts, keys, totals, relationships and figures, through queries you run yourself. Structure and rows are reported as not compared, until the result of Snowflake's validator can be read. **The queries have not run on a real Oracle or Snowflake yet**, only through a parser for both languages |

---

## 1. The Mapping

`reconcile.yaml` says what belongs together. Write and approve it **before** you compare, so that nobody explains a difference away afterwards.

```yaml
version: "1.0.0"
source: {engine: sqlite, path: old.sqlite}      # oracle and snowflake have no path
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

## 3. Oracle and Snowflake

```bash
bun run reconcile sql          # writes orders.source.sql and orders.target.sql to .reconcile/
# run each file in its database, and save the result next to it: orders.source.csv, orders.target.csv
bun run reconcile results
```

- **Any client works** that saves the whole result as CSV with its header, such as SQL Developer, SQLcl (`SET SQLFORMAT csv`, and `SET DEFINE OFF` when a condition has a `&`) or Snowsight. We need no password. Use an account that can only read.
- **One file is one statement**, so the database reads all tables of the group as of the same moment. The two databases still read at different times. Run them while nothing is written or loaded.
- **A result that was cut off** by the client, or belongs to an older mapping, is refused.
- **Keys** are compared as text. Numbers with decimals are not suitable. For `CHAR`, `DATE` and `TIMESTAMP`, name the type: `key: [{column: LINE_CODE, type: char}]`.
- **Sums of `FLOAT` columns** depend on the order of the rows in their last digits. Give them a `tolerance`.

---

## 4. The Result

| Exit code | Meaning |
|---|---|
| `0` | Everything matched, or is different or left out with an approval |
| `1` | There are differences without a decision |
| `2` | No such difference, but something was not compared. Also for a mistake in the mapping |

`.reconcile/` has three files. Git ignores the folder.

- **`report.md`** and **`report.json`** have names, counts and kinds of differences, but no values of the data. An agent can read them: "`orders.created_at`: 999 rows: moved by +1 h `[moved+1h]`".
- **`details.json`** has the keys and values, at most 100 for each difference. It is for people. Do not pass it on, and let no agent read it unless the owner of the data agrees.

Names of tables and columns, months and years, and what somebody wrote into `because` are in the report. When these are confidential, so is the report.

For every difference, there are two ways: it is a bug and gets repaired, or it is meant to be there and somebody approves it in the mapping.
