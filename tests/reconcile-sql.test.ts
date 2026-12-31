import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checksOf } from "../src/reconcile/checks.ts";
import { runReconcileCli } from "../src/reconcile/command.ts";
import { MappingError, readMapping } from "../src/reconcile/mapping.ts";
import { parseName, quoteName } from "../src/reconcile/names.ts";
import { readDecimal, sameNumber } from "../src/reconcile/numbers.ts";
import type { Report } from "../src/reconcile/report.ts";
import { writeSql } from "../src/reconcile/sql.ts";
import { SqliteFile } from "../src/reconcile/sqlite.ts";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-reconcile-sql-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const MAPPING = `version: "1.0.0"
source: {engine: oracle}
target: {engine: snowflake, database: ANALYTICS}
groups:
  - name: orders
    tables:
      - from: sales.orders
        to: mart.orders
        key: [order_id, {column: line_code, type: char}, {column: day, type: date}]
        columns: {cust: customer_id, day: '"Day"'}
        slices: {by: created, size: month}
        totals: [{by: status, sum: [amount, tax], tolerance: 0.01}]
        only_rows: {source: "created >= DATE '2020-01-01' -- not the archive", because: Archive, approved_by: Ann}
        expected:
          - {id: words, column: status, pairs: [{from: "Y", to: "YES"}, {from: null, to: "NO"}], because: Words, approved_by: Ann}
      - {from: sales.customers, to: mart.customers, key: [id]}
    relations: [{child: sales.orders.cust, parent: sales.customers.id}]
    figures: [{name: revenue, source_sql: a.sql, target_sql: b.sql}]
out_of_scope:
  - {object: sales.orders.note, because: Never used, approved_by: Ann}
`;
const FIGURE = "-- revenue\nSELECT 'all' AS PART,\n\n  SUM(AMOUNT) AS RESULT FROM SALES.ORDERS;\n";

let made = 0;
function folder(mapping = MAPPING): string {
  const dir = path.join(root, `case-${++made}`);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "reconcile.yaml"), mapping);
  for (const file of ["a.sql", "b.sql"]) fs.writeFileSync(path.join(dir, file), FIGURE);
  return dir;
}
function run(dir: string, ...args: string[]) {
  const lines: string[] = [];
  const code = runReconcileCli(args, (line) => lines.push(line), dir);
  return { code, output: lines.join("\n") };
}
const inOut = (dir: string, name: string) => path.join(dir, ".reconcile", name);

describe("reconcile sql", () => {
  const dir = folder();
  const { code, output } = run(dir, "sql");
  const source = fs.readFileSync(inOut(dir, "orders.source.sql"), "utf8");
  const target = fs.readFileSync(inOut(dir, "orders.target.sql"), "utf8");

  test("writes one statement for each side of a group, which only reads", () => {
    expect(code).toBe(0);
    expect(output).toContain("orders.source.sql   run it in oracle, and save the result as orders.source.csv");
    for (const sql of [source, target]) {
      expect(sql.replace(/--[^\n]*/g, "").match(/;(?!keys=|sum\d=)/g)).toHaveLength(1);
      expect(sql).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|ALTER|TRUNCATE)\b/i);
      // SQL*Plus ends a statement at an empty line, and refuses lines of more than 2499 characters.
      expect(sql).not.toMatch(/\n\s*\n/);
      expect(Math.max(...sql.split("\n").map((l) => l.length))).toBeLessThan(2000);
    }
  });

  test("uses the names, the types and the conditions of its side", () => {
    expect(source).toContain('FROM "SALES"."ORDERS" WHERE (\ncreated >= DATE \'2020-01-01\' -- not the archive\n)');
    expect(source).toContain(`RTRIM("LINE_CODE")`);
    expect(source).toContain(`TO_CHAR("DAY", 'YYYY-MM-DD')`);
    expect(source).toContain(`C."CUST" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "SALES"."CUSTOMERS" P`);
    expect(target).toContain('FROM "ANALYTICS"."MART"."ORDERS" GROUP BY');
    expect(target).toContain(`TO_VARCHAR("Day", 'YYYY-MM-DD')`);
    expect(target).toContain(`C."CUSTOMER_ID" IS NOT NULL`);
    expect(target).not.toContain("DUAL");
  });

  test("does not depend on the settings of the session or the character set of Oracle", () => {
    expect(source).toContain(`TO_CHAR(SUM("AMOUNT"), 'TM9', 'NLS_NUMERIC_CHARACTERS=''.,''')`);
    expect(source).toContain("'AL32UTF8'), 'MD5')");
    // Oracle has no empty text.
    expect(target).toContain(`NULLIF(TO_VARCHAR("STATUS"), '')`);
  });
});

describe("reconcile results", () => {
  /** What a client saves for our query. */
  const csv = (sha: string, lines: string[], separator = ",") => `${[["CHECK_ID", "PART", "RESULT"], ...lines.map((l) => l.split("|")), ["end", "", sha]].map((cells) => cells.map((c) => `"${c!.replaceAll('"', '""')}"`).join(separator)).join("\r\n")}\r\n`;
  const SOURCE = ["c1|2026-01|rows=10;keys=555", "c1|(none)|rows=1;keys=7", "c2||rows=100", "c3|Y|rows=6;sum1=10.50;sum2=.5", "c3|(none)|rows=5;sum1=1;sum2=", "c4||rows=3;keys=9", "c5||broken=2", "c6|all|value=100.10"];
  const TARGET = ["c1|2026-01|rows=10;keys=555", "c1|(none)|rows=1;keys=7", "c2||rows=11", "c3|YES|rows=6;sum1=10.505;sum2=0.50", "c3|NO|rows=5;sum1=1.00;sum2=", "c4||rows=3;keys=9", "c5||broken=2", "c6|all|value=100.1"];

  function results(source: string[] | string, target: string[] | string, options: { sha?: string; separator?: string } = {}) {
    const dir = folder();
    const sha = options.sha ?? readMapping(path.join(dir, "reconcile.yaml")).sha;
    fs.mkdirSync(path.join(dir, ".reconcile"));
    for (const [side, lines] of [["source", source], ["target", target]] as const) fs.writeFileSync(inOut(dir, `orders.${side}.csv`), typeof lines === "string" ? lines : csv(sha, lines, options.separator));
    const out = run(dir, "results");
    const file = inOut(dir, "report.json");
    return { ...out, report: fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Report) : undefined };
  }
  const found = (r: ReturnType<typeof results>) => r.report!.differences.map((d) => `${d.object}${d.column ? `.${d.column}` : ""} ${d.kind}: ${d.what}`);

  test("compares numbers, not their notation, and follows the expected pairs", () => {
    for (const separator of [",", ";", "\t"]) {
      const result = results(SOURCE, TARGET, { separator });
      expect(result.report!.differences).toEqual([]);
      // Nobody compared the rows yet, and nobody listed the other objects.
      expect(result.code).toBe(2);
      expect(result.report!.notCompared.map((n) => n.object)).toEqual(["sales.orders, structure", "sales.orders, rows", "sales.customers, structure", "sales.customers, rows", "All other objects of the source"]);
      expect(result.output).toContain("rows left out: matched. 89 rows of 100 in the source: Archive (Ann)");
    }
  });

  test("finds rows, keys, totals, relationships and figures that differ", () => {
    const change = (from: string, to: string) => TARGET.map((l) => (l === from ? to : l));
    const cases: Array<[from: string, to: string, difference: string]> = [
      ["c1|2026-01|rows=10;keys=555", "c1|2026-01|rows=9;keys=500", "sales.orders row-count: another number of rows in 1 of 2 slices: 2026-01"],
      ["c1|2026-01|rows=10;keys=555", "c1|2026-01|rows=10;keys=556", "sales.orders keys: the same number of rows, but other keys in 1 of 2 slices: 2026-01"],
      ["c3|NO|rows=5;sum1=1.00;sum2=", "c3|NO|rows=5;sum1=1.02;sum2=", "sales.orders.STATUS group-total: other totals in 1 of 2 groups"],
      // NULL and 0 are not the same total.
      ["c3|NO|rows=5;sum1=1.00;sum2=", "c3|NO|rows=5;sum1=1.00;sum2=0", "sales.orders.STATUS group-total: other totals in 1 of 2 groups"],
      ["c5||broken=2", "c5||broken=5", "sales.orders.cust in sales.customers.id relation: 3 rows lost the row they belong to"],
      ["c6|all|value=100.1", "c6|all|value=100.11", "revenue figure: the figure differs in 1 of 1 parts"],
    ];
    for (const [from, to, difference] of cases) {
      const result = results(SOURCE, change(from, to));
      expect(found(result)).toEqual([difference]);
      expect(result.code).toBe(1);
    }
    expect(found(results(SOURCE, TARGET.filter((l) => !l.startsWith("c1|(none)"))))).toEqual(["sales.orders row-count: another number of rows in 1 of 2 slices: (none)"]);
  });

  test("refuses a result that is cut off, from another mapping, or not ours", () => {
    const good = csv("x", SOURCE);
    const cases: Array<[content: string, message: string]> = [
      [good.split("\r\n").slice(0, 5).join("\n"), "orders.source.csv is not complete: the last line is missing."],
      [good, "orders.source.csv was made with another version of the mapping."],
      ["a,b\n1,2\n", "orders.source.csv has no header with CHECK_ID, PART, RESULT."],
      [good.replace("rows=100", "Ann Smith"), "orders.source.csv has a line that does not come from our query: number 3 after the header."],
      [good.replace("c2", "c1").replace('"c1",""', '"c1","2026-01"'), "orders.source.csv has a line twice."],
    ];
    for (const [content, message] of cases) {
      const result = results(content, TARGET);
      expect([result.code, result.report]).toEqual([2, undefined]);
      expect(result.output).toContain(message);
      expect(result.output).not.toContain("Ann Smith");
    }
    expect(run(folder(), "results").output).toContain("Run the query in orders.source.sql");
  });
});

describe("the mapping", () => {
  const problem = (from: string, to: string): string => {
    if (!MAPPING.includes(from)) throw new Error(`The mapping has no '${from}'.`);
    try {
      readMapping(path.join(folder(MAPPING.replace(from, to)), "reconcile.yaml"));
    } catch (err) {
      if (err instanceof MappingError) return err.message;
      throw err;
    }
    return "";
  };

  test("has another fingerprint when it, or a query it names, changes", () => {
    const shaOf = (dir: string) => readMapping(path.join(dir, "reconcile.yaml")).sha;
    const dir = folder();
    const sha = shaOf(dir);
    expect(shaOf(folder())).toBe(sha);
    fs.appendFileSync(path.join(dir, "b.sql"), "-- more\n");
    expect(shaOf(dir)).not.toBe(sha);
  });

  test("the example in the guide is valid", () => {
    const guide = fs.readFileSync(path.resolve(import.meta.dir, "../docs/guides/data-reconciliation.md"), "utf8");
    const mapping = readMapping(path.join(folder(/```yaml\n([\s\S]*?)\n```/.exec(guide)![1]!), "reconcile.yaml"));
    expect(mapping.groups[0]!.tables.map((t) => [t.label, t.expected.length, t.skipped.length])).toEqual([["orders", 2, 1], ["customers", 0, 0]]);
  });

  const cases: Array<[from: string, to: string, message: string]> = [
    ["key: [order_id,", "keys: [order_id,", "reconcile.yaml:9: groups[0].tables[0].keys"],
    ["to: mart.customers", "to: MART.ORDERS", "Two tables become MART.ORDERS."],
    ["key: [id]", "key: [id, ID]", "ID is in the key twice."],
    ["key: [id]", "key: [customers.id]", "has to be a column, without its table"],
    ["key: [id]", "depth: totals", "needs a reason in 'because'"],
    ["{from: null, to:", "{from: Y, to:", 'There are two pairs for "Y" in this column.'],
    ["totals: [{by: status, sum: [amount, tax]", "totals: [{by: status, sum: [status]", "STATUS has pairs, so its sums cannot be compared."],
    ["slices: {by: created,", "slices: {by: status,", "STATUS is expected to change, so it cannot be in 'key', in 'slices'"],
    ['pairs: [{from: "Y", to: "YES"}, {from: null, to: "NO"}]', "change: number", "'number' is not a kind of change that can be approved."],
    ['pairs: [{from: "Y", to: "YES"}, {from: null, to: "NO"}]', "change: case, at_most: 120%", "More than 100%"],
    ["because: Words", "at_most: some, because: Words", "expected[0].at_most"],
    ["parent: sales.customers.id", "parent: sales.people.id", "has to be a column of a table in this group"],
    ["object: sales.orders.note", "object: SALES.CUSTOMERS", "SALES.CUSTOMERS is also in a group."],
    ["object: sales.orders.note", "object: sales.invoices", ""],
    ["object: sales.orders.note", "object: sales.orders.amount", "AMOUNT is out of scope, and used here."],
    ["object: sales.orders.note", "object: sales.orders.order_id", "ORDER_ID is out of scope, and used here."],
    ["engine: oracle", "engine: sqlite, path: a.sqlite", "SQLite can only be compared with SQLite."],
    ["engine: oracle", "engine: oracle, path: a.sqlite", "Only sqlite has a path."],
    ["source_sql: a.sql", "source_sql: c.sql", "The file 'c.sql' cannot be read."],
    ["source_sql: a.sql", "source_sql: reconcile.yaml", "has to be one query that starts with SELECT or WITH"],
    ["from: sales.orders", "from: sales.my orders", "Put a name with spaces or other signs in double quotes."],
  ];
  for (const [from, to, message] of cases) test(`${to}: ${message || "is fine"}`, () => (message ? expect(problem(from, to)).toContain(message) : expect(problem(from, to)).toBe("")));
});

describe("names and numbers", () => {
  test("names are read as the database reads them", () => {
    expect(parseName("sales.orders", "oracle")).toEqual(["SALES", "ORDERS"]);
    expect(parseName('sales."My ""Orders"""', "snowflake")).toEqual(["SALES", 'My "Orders"']);
    expect(parseName("orders", "sqlite")).toEqual(["orders"]);
    expect(quoteName(["SALES", 'My "Orders"'])).toBe('"SALES"."My ""Orders"""');
    for (const bad of ["", "a.", ".a", "a b", "a;b", '"a', "a--b", '"a\nb"']) expect(() => parseName(bad, "oracle")).toThrow("is not a name");
  });

  test("numbers are exact, whatever their notation", () => {
    const same = (a: string, b: string, tolerance?: number) => sameNumber(readDecimal(a)!, readDecimal(b)!, tolerance);
    for (const [a, b] of [[".5", "0.50"], ["1E+3", "1000"], ["-0", "0"], ["12e-1", "1.2"]] as const) expect(same(a, b)).toBe(true);
    expect(same("12345678901234567890123456.01", "12345678901234567890123456.02")).toBe(false);
    expect([same("1.00", "1.01", 0.01), same("1.00", "1.011", 0.01), same("1", "1.0000001", 1e-7)]).toEqual([true, false, true]);
    expect(["", "abc", ".", "1,5"].map(readDecimal)).toEqual([undefined, undefined, undefined, undefined]);
  });

  test("SQLite calculates the checksum of keys as the queries for the servers do", () => {
    const dir = folder(`version: "1.0.0"\nsource: {engine: sqlite, path: a.db}\ntarget: {engine: sqlite, path: a.db}\ngroups: [{name: g, tables: [{from: t, to: u, key: [id, {column: code, type: char}]}]}]\n`);
    const db = new Database(path.join(dir, "a.db"));
    db.exec("CREATE TABLE t (id INTEGER, code TEXT); INSERT INTO t VALUES (1, NULL), (2, 'x  ')");
    db.close();
    const mapping = readMapping(path.join(dir, "reconcile.yaml"));
    const file = new SqliteFile(mapping.source.path!, "source", mapping);
    const measured = file.measure(checksOf(mapping.groups[0]!)[0]!);
    file.close();
    // The first 12 digits of the MD5. The number in front of each value is its length.
    const keys = ["V1:1|N", "V1:2|V1:x"].map((t) => BigInt(`0x${crypto.createHash("md5").update(t).digest("hex").slice(0, 12)}`));
    expect(measured).toEqual(new Map([["", { rows: "2", keys: String(keys[0]! + keys[1]!) }]]));

    const sql = writeSql(readMapping(path.join(folder(), "reconcile.yaml")), readMapping(path.join(folder(), "reconcile.yaml")).groups[0]!, "source");
    expect(sql).toContain(`CASE WHEN TO_CHAR("ID") IS NULL THEN 'N' ELSE 'V' || TO_CHAR(LENGTH(TO_CHAR("ID"))) || ':' || TO_CHAR("ID") END`);
    expect(sql).not.toContain("CHR(31)");
    expect(sql).toContain("1, 12), 'XXXXXXXXXXXX')");
  });
});

describe("the command", () => {
  test("explains a wrong use, and exits with 2", () => {
    const dir = folder();
    const cases: Array<[args: string[], message: string]> = [
      [["compare"], "Usage: 'compare' reads SQLite files."],
      [["merge"], "Usage: Unknown command 'merge'."],
      [["sql", "--mappin", "x"], "Usage: Unknown option '--mappin'."],
      [["sql", "--mapping"], "Usage: --mapping needs a value."],
      [["sql", "--mapping", "x.yaml"], "Mapping: The mapping"],
      [["results", "--cut-off", "yesterday"], "Usage: --cut-off needs a date and a time"],
    ];
    for (const [args, message] of cases) {
      const { code, output } = run(dir, ...args);
      expect(code).toBe(2);
      expect(output).toContain(message);
    }
    expect(run(dir, "--help").code).toBe(0);
  });

  test("works through `sdd reconcile`, from any folder, with another output folder", () => {
    const dir = folder();
    const cli = (...args: string[]) => Bun.spawnSync([process.execPath, path.resolve(import.meta.dir, "../src/cli.ts"), "reconcile", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
    const mapping = path.join(path.basename(dir), "reconcile.yaml");
    const done = cli("sql", "--mapping", mapping, "--out=queries");
    expect([done.exitCode, done.stderr.toString()]).toEqual([0, ""]);
    expect(fs.readdirSync(path.join(root, "queries")).sort()).toEqual([".gitignore", "orders.source.sql", "orders.target.sql"]);
    expect(cli("compare", "--mapping", mapping).exitCode).toBe(2);
    expect(cli("sql", "--maping", mapping).stderr.toString()).toContain("Did you mean '--mapping'?");
  });
});
