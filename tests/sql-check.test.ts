import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateStageGate } from "../src/gatekeeper.ts";
import { loadProject } from "../src/loader.ts";
import { checkSqlAndDataModel } from "../src/sql-check.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Deterministic SQL Creation & Data Model Static Gatekeeper", () => {
  test("passes on clean idempotent CREATE TABLE + MERGE/ON CONFLICT model with hashed PII", () => {
    const cleanSql = `
      CREATE TABLE IF NOT EXISTS mart_customer_orders_daily (
        order_id TEXT PRIMARY KEY,
        order_date_utc DATE NOT NULL,
        customer_email_hash TEXT,
        net_revenue_cents BIGINT NOT NULL
      );

      INSERT INTO mart_customer_orders_daily (order_id, order_date_utc, customer_email_hash, net_revenue_cents)
      SELECT o.order_id, o.order_date_utc, c.customer_email_hash, GREATEST(o.gross_cents - COALESCE(o.discount_cents, 0), 0)
      FROM raw_orders o
      LEFT JOIN stg_customers_dedup c ON o.customer_id = c.customer_id
      WHERE o.order_date_utc = :run_date_utc
      ON CONFLICT(order_id) DO UPDATE SET net_revenue_cents = excluded.net_revenue_cents;
    `;
    const res = checkSqlAndDataModel("models/marts/mart_customer_orders_daily.sql", cleanSql, {
      piiCandidates: ["customer_email", "customer_phone"],
    });
    expect(res.ok).toBe(true);
    expect(res.statementsChecked).toBe(2);
    expect(res.findings).toEqual([]);
  });

  test("rejects SELECT *, blind INSERT, CURRENT_DATE filter, missing IF NOT EXISTS/PK, DROP TABLE, and raw PII columns", () => {
    const badSql = `
      DROP TABLE mart_orders;
      CREATE TABLE mart_orders (
        order_id TEXT,
        customer_email TEXT,
        net_cents INT
      );
      INSERT INTO mart_orders
      SELECT * FROM raw_orders, raw_customers
      WHERE order_date_utc = CURRENT_DATE;
    `;
    const res = checkSqlAndDataModel("models/marts/mart_orders.sql", badSql, {
      piiCandidates: ["customer_email", "customer_phone"],
    });
    expect(res.ok).toBe(false);
    const rules = new Set(res.findings.map((f) => f.rule));
    expect(rules.has("no_destructive_ddl")).toBe(true);
    expect(rules.has("ddl_idempotent_create_table")).toBe(true);
    expect(rules.has("ddl_primary_key_required")).toBe(true);
    expect(rules.has("no_raw_pii_in_target_model")).toBe(true);
    expect(rules.has("idempotent_write_required")).toBe(true);
    expect(rules.has("no_select_star")).toBe(true);
    expect(rules.has("no_nondeterministic_date")).toBe(true);
    expect(rules.has("no_implicit_comma_join")).toBe(true);
  });

  test("local data product src/pipeline.ts passes static SQL/DDL analysis with zero errors", () => {
    const livePath = path.join(REPO_ROOT, "data-products/commerce/customer-orders/src/pipeline.ts");
    const baselinePath = path.join(
      REPO_ROOT,
      "data-products/commerce/customer-orders/.demo-baseline/pipeline.ts.baseline",
    );
    const content = fs.readFileSync(fs.existsSync(livePath) ? livePath : baselinePath, "utf8");
    const res = checkSqlAndDataModel("src/pipeline.ts", content, {
      piiCandidates: ["customer_email", "customer_phone"],
    });
    expect(res.ok).toBe(true);
    expect(res.statementsChecked).toBeGreaterThanOrEqual(4);
  });

  test("Stage 5 review gatekeeper automatically blocks bad SQL creation scripts in declared output_paths", () => {
    const dir = createTempStarterRepo("sdd-sql-gate-");
    tempDirs.push(dir);

    const badModel = path.join(dir, "models/marts/mart_customer_orders_daily.sql");
    fs.mkdirSync(path.dirname(badModel), { recursive: true });
    fs.writeFileSync(
      badModel,
      `CREATE TABLE mart_customer_orders_daily (order_id TEXT, customer_email TEXT);\nINSERT INTO mart_customer_orders_daily SELECT * FROM raw_orders WHERE order_date = CURRENT_DATE;\n`,
      "utf8",
    );

    const project = loadProject(dir);
    const reviewRes = evaluateStageGate(project, "review", { verifyOutputFilesOnDisk: true });
    expect(reviewRes.ok).toBe(false);
    expect(reviewRes.failures.some((f) => f.includes("[no_select_star]"))).toBe(true);
    expect(reviewRes.failures.some((f) => f.includes("[no_raw_pii_in_target_model]"))).toBe(true);
    expect(reviewRes.failures.some((f) => f.includes("[idempotent_write_required]"))).toBe(true);
    expect(reviewRes.failures.some((f) => f.includes("[no_nondeterministic_date]"))).toBe(true);
  });
});

describe("SQL in source code", () => {
  const rules = (file: string, source: string) => checkSqlAndDataModel(file, source, { piiCandidates: ["customer_email"] }).findings.map((f) => f.rule);
  const checked = (file: string, source: string) => checkSqlAndDataModel(file, source).statementsChecked;
  const TABLE = "CREATE TABLE IF NOT EXISTS mart_x (id TEXT PRIMARY KEY, customer_email TEXT)";

  test("is found in every kind of text", () => {
    for (const [file, source] of [
      ["src/a.ts", `db.run(\`${TABLE}\`);`],
      ["src/a.ts", `db.run("${TABLE}");`],
      ["src/a.js", `db.run('${TABLE}');`],
      ["src/a.ts", `db.run("CREATE TABLE IF NOT EXISTS mart_x (" +\n  "id TEXT PRIMARY KEY, " + // the key\n  "customer_email TEXT)");`],
      ["src/a.py", `conn.execute("""\n    ${TABLE}\n""")`],
      ["src/a.py", `conn.execute('${TABLE}')`],
      ["src/a.py", `conn.execute(\n    "CREATE TABLE IF NOT EXISTS mart_x ("  # the key\n    "id TEXT PRIMARY KEY, "\n    f"customer_email {kind})"\n)`],
      ["src/a.py", `DDL = (\n    """CREATE TABLE IF NOT EXISTS mart_y (id TEXT PRIMARY KEY)""",\n    """${TABLE}""",\n)`],
      ["src/A.java", `char quote = '"';\nst.execute("""\n    ${TABLE}\n    """);`],
      ["src/a.go", `db.Exec("${TABLE}")`],
    ] as const) {
      expect([source, rules(file, source)]).toEqual([source, ["no_raw_pii_in_target_model"]]);
    }
  });

  test("a DELETE in a text of its own makes the INSERT safe to repeat, but only for the same table", () => {
    const insert = `const insert = db.prepare("INSERT INTO mart_x VALUES (?1, ?2)");\n`;
    expect(rules("src/a.ts", insert)).toEqual(["idempotent_write_required"]);
    expect(rules("src/a.ts", `${insert}const clear = db.prepare("DELETE FROM mart_x WHERE day = ?1");`)).toEqual([]);
    expect(rules("src/a.ts", `${insert}const clear = db.prepare("DELETE FROM mart_y WHERE day = ?1");`)).toEqual(["idempotent_write_required"]);
    expect(rules("src/a.py", `c.execute("INSERT INTO mart_x VALUES (?) "\n          "ON CONFLICT(id) DO UPDATE SET n = excluded.n")`)).toEqual([]);
  });

  test("names that are only known when the program runs", () => {
    expect(rules("src/a.ts", 'db.run(`DELETE FROM ${table}`); db.run(`INSERT INTO ${table} VALUES (1)`);')).toEqual([]);
    expect(rules("src/a.ts", 'db.run("INSERT INTO " + names.mart + " VALUES (1)");')).toEqual(["idempotent_write_required"]);
    expect(rules("src/a.py", 'c.execute("INSERT INTO %s VALUES (1)" % table)')).toEqual(["idempotent_write_required"]);
    expect(rules("src/a.py", 'c.execute("INSERT INTO {} VALUES (1)".format(table))')).toEqual(["idempotent_write_required"]);
    // The columns can have the key
    expect(rules("src/a.py", 'c.execute(f"CREATE TABLE IF NOT EXISTS {table} ({columns})")')).toEqual([]);
    expect(checkSqlAndDataModel("src/a.ts", 'db.run(`CREATE TABLE ${table} (id TEXT PRIMARY KEY)`);').findings[0]!.message).toContain("CREATE TABLE '{table}'");
  });

  test("a text about SQL, a comment and generated code are not SQL", () => {
    for (const [file, source] of [
      ["src/a.ts", 'throw new Error("DROP TABLE without IF EXISTS is not allowed");'],
      ["src/a.ts", 'throw new Error(`CREATE TABLE ${name} must have a key`);'],
      ["src/a.ts", 'const label = "Delete from basket";'],
      ["src/a.ts", '// db.run("DROP TABLE mart_x")\n/* db.run("DROP TABLE mart_x") */'],
      ["src/a.py", '"""DROP TABLE mart_x"""\ndef clear():\n    """DROP TABLE mart_x"""\n    # c.execute("DROP TABLE mart_x")'],
      ["scripts/a.ts", 'write("x.test.ts", `import { db } from "./db";\ndb.exec("CREATE TABLE a (b)");\nINSERT INTO a VALUES (1);`);'],
      ["docs/a.md", "Never write `DROP TABLE mart_x`."],
    ] as const) {
      expect([source, checked(file, source)]).toEqual([source, 0]);
    }
  });

  test("a line the reader does not understand does not hide the rest of the file", () => {
    for (const before of ["const page = <p>Don't</p>;", "const quoted = name.replace(/[\"'`]/g, '');", "const s = `${name.replace(/\"/g, '\"\"')}`;", "const broken = 'no end", "const half = width / 2; // a `"]) {
      expect([before, checked("src/a.tsx", `${before}\ndb.run("DROP TABLE mart_x");`)]).toEqual([before, 1]);
    }
    expect(checked("src/a.py", `it = 5 # don't\nx = 'no end\nc.execute("DROP TABLE mart_x")`)).toBe(1);
  });

  test("a real product in Python is read", () => {
    const file = "data-products/weather/lviv-weather-forecast/src/lviv_weather/serve.py";
    expect(checked(file, fs.readFileSync(path.join(REPO_ROOT, file), "utf8"))).toBe(5);
  });
});
