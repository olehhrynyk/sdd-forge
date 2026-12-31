import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderPreToolUseHook } from "../src/adapters/runtimes.ts";
import { evaluateFactoryReconciliation } from "../src/factory/reconcile-gate.ts";
import { createTaskWorktree } from "../src/factory/worktree.ts";
import { commitCheckpoint } from "../src/goal/branch-head.ts";
import { kindsOfCellChange } from "../src/reconcile/changes.ts";
import { runReconcileCli } from "../src/reconcile/command.ts";
import { parseInventory, writeInventorySql } from "../src/reconcile/inventory.ts";
import { type CompareEntry, readLedger } from "../src/reconcile/ledger.ts";
import { type Mapping, MappingError, readMapping } from "../src/reconcile/mapping.ts";
import { type Engine, nameKey, parseName, plainKey, quoteName, SERVER_ENGINES, showName } from "../src/reconcile/names.ts";
import { findTrackedPrivateReconcilePaths, isPrivateReconcileBuffer, isPrivateReconcileFile, isPrivateReconcilePath } from "../src/reconcile/privacy.ts";
import { buildReladiffPlan, RELADIFF_RUNNER, type ReladiffPlan } from "../src/reconcile/reladiff.ts";
import type { Report } from "../src/reconcile/report.ts";
import { readResult } from "../src/reconcile/results.ts";
import { compareResults } from "../src/reconcile/run.ts";
import { writeSql } from "../src/reconcile/sql.ts";
import { stageContainerWorkspace } from "../src/sandbox/workspace-stage.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

/** In rows only. Wherever it shows up outside of `private/` and `details.json`, a value got out. */
const SECRET = "ann-secret-4711";
/** In logins only. */
const PASSWORD = "Pw-geheim-0815";
const CUT = "2026-03-01T00:00:00Z";
const STUB = path.resolve(import.meta.dir, "fixtures/reladiff-stub");

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-reladiff-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

let made = 0;
function folder(files: Record<string, string> = {}): string {
  const dir = path.join(root, `case-${++made}`);
  fs.mkdirSync(dir);
  for (const [name, content] of Object.entries(files)) write(dir, name, content);
  return dir;
}
const write = (dir: string, name: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), content);
};
const read = (dir: string, name: string) => fs.readFileSync(path.join(dir, name), "utf8");
function run(dir: string, ...args: string[]) {
  const lines: string[] = [];
  const code = runReconcileCli(args, (line) => lines.push(line), dir);
  return { code, output: lines.join("\n") };
}
const git = (dir: string, ...args: string[]) => {
  const proc = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return proc.stdout.toString();
};

const mappingText = (source: string, target: string, tables = "{from: s.orders, to: t.orders, key: [id]}", more = "") => `version: "1.0.0"\nsource: {${source}}\ntarget: {${target}}\ngroups:\n  - name: orders\n    tables:\n      - ${tables}\n${more}`;
const mappingOf = (text: string): Mapping => readMapping(path.join(folder({ "reconcile.yaml": text }), "reconcile.yaml"));
const pairOf = (source: Engine, target: Engine, tables?: string, more?: string) => mappingOf(mappingText(`engine: ${source}`, `engine: ${target}`, tables, more));
const problemOf = (text: string): string => {
  try {
    mappingOf(text);
    return "";
  } catch (err) {
    if (err instanceof MappingError) return err.message;
    throw err;
  }
};
const md5Sum = (...texts: string[]) => String(texts.reduce((sum, t) => sum + BigInt(`0x${crypto.createHash("md5").update(t).digest("hex").slice(0, 12)}`), 0n));

describe("names in every database", () => {
  test("are read as the database reads them", () => {
    const cases: Array<[Engine, string, string[]]> = [
      ["oracle", 'Sales.Orders', ["SALES", "ORDERS"]],
      ["snowflake", 'Sales."Orders"', ["SALES", "Orders"]],
      ["postgres", 'Sales."Orders"', ["sales", "Orders"]],
      ["postgres", "ÄRA", ["Ära"]],
      ["mysql", "Shop.Orders", ["Shop", "Orders"]],
      ["mysql", "`my``shop`.`Order Items`", ["my`shop", "Order Items"]],
      ["duckdb", 'Main."Orders"', ["Main", "Orders"]],
    ];
    for (const [engine, text, parts] of cases) expect({ engine, parts: parseName(text, engine) }).toEqual({ engine, parts });
    expect(() => parseName("`a`", "postgres")).toThrow("is not a name");
  });

  test("are quoted as the database wants it, and written with quotes only where they are needed", () => {
    expect(quoteName(["a`b", 'c"d'], "mysql")).toBe('`a``b`.`c"d`');
    for (const engine of ["oracle", "snowflake", "postgres", "duckdb"] as const) expect(quoteName(['c"d'], engine)).toBe('"c""d"');
    expect([showName(["sales", "Orders"], "postgres"), showName(["SALES", "Orders"], "oracle"), showName(["Shop", "my table"], "mysql"), showName(["Main"], "duckdb")]).toEqual(['sales."Orders"', 'SALES."Orders"', "Shop.`my table`", "Main"]);
    // What is shown can be read again
    for (const engine of SERVER_ENGINES) for (const parts of [["Orders"], ["ORDERS"], ["my table"], ['q"q']]) expect(parseName(showName(parts, engine), engine)).toEqual(parts);
  });

  test("MySQL keeps tables apart that differ in upper and lower case, and columns together", () => {
    expect(nameKey(["shop", "Orders"], "mysql")).not.toBe(nameKey(["shop", "orders"], "mysql"));
    expect(plainKey("Order_ID", "mysql")).toBe(plainKey("order_id", "mysql"));
    expect(nameKey(["Main", "Orders"], "duckdb")).toBe(nameKey(["main", "orders"], "duckdb"));
    for (const engine of ["oracle", "snowflake", "postgres"] as const) expect(plainKey("a", engine)).not.toBe(plainKey("A", engine));

    const two = pairOf("mysql", "mysql", "{from: shop.Orders, to: mart.Orders, key: [id]}\n      - {from: shop.orders, to: mart.orders, key: [id]}");
    expect(new Set(two.groups[0]!.tables.map((t) => t.sourceKey)).size).toBe(2);
    expect(problemOf(mappingText("engine: mysql", "engine: mysql", "{from: shop.o, to: mart.o, key: [id, ID]}"))).toContain("is in the key twice");
    // PostgreSQL takes both names for the same one
    expect(problemOf(mappingText("engine: postgres", "engine: postgres", "{from: a.Orders, to: b.Orders, key: [id]}\n      - {from: a.orders, to: b.orders, key: [id]}"))).toContain("Two tables become");
  });

  test("a column without another name is found under the name that the target makes of it", () => {
    const sqlOf = (source: Engine, target: Engine) => {
      const mapping = pairOf(source, target);
      return writeSql(mapping, mapping.groups[0]!, "target");
    };
    expect(sqlOf("oracle", "postgres")).toContain('CAST("id" AS text)');
    expect(sqlOf("postgres", "snowflake")).toContain('TO_VARCHAR("ID")');
    expect(sqlOf("oracle", "mysql")).toContain("CONVERT(`ID` USING utf8mb4)");
  });
});

describe("pairs of databases", () => {
  test("every database on a server goes with every other, and SQLite only with itself", () => {
    for (const source of SERVER_ENGINES) for (const target of SERVER_ENGINES) expect(pairOf(source, target).target.engine).toBe(target);
    for (const engine of SERVER_ENGINES) expect(problemOf(mappingText("engine: sqlite, path: a.db", `engine: ${engine}`))).toContain("SQLite can only be compared with SQLite.");
    for (const engine of SERVER_ENGINES) expect(problemOf(mappingText(`engine: ${engine}, path: a.db`, "engine: oracle"))).toContain("Only sqlite has a path.");
  });

  test("a database in front of the schema is only for those that have one", () => {
    for (const engine of ["snowflake", "postgres", "duckdb"]) {
      const mapping = mappingOf(mappingText(`engine: ${engine}, database: shop, schemas: [s]`, `engine: ${engine}`));
      expect(mapping.groups[0]!.tables[0]!.from).toHaveLength(3);
      expect(problemOf(mappingText(`engine: ${engine}`, "engine: oracle", "{from: a.b.c.d, to: t.o}"))).toContain("too many parts");
    }
    for (const engine of ["oracle", "mysql"]) {
      expect(problemOf(mappingText(`engine: ${engine}, database: shop`, "engine: postgres"))).toContain("has no database in front of its schemas");
      expect(problemOf(mappingText(`engine: ${engine}`, "engine: postgres", "{from: a.b.c, to: t.o}"))).toContain("too many parts");
    }
  });

  test("another database, on either side, is another mapping: older approvals and results do not count", () => {
    const text = (source: string, target: string) => mappingOf(mappingText(source, target, '{from: "\\"S\\".\\"O\\"", to: "\\"T\\".\\"O\\"", key: ["\\"ID\\""]}'));
    const all = [text("engine: oracle", "engine: snowflake"), text("engine: snowflake", "engine: snowflake"), text("engine: oracle", "engine: postgres"), text("engine: oracle", "engine: postgres, database: a"), text("engine: oracle", "engine: postgres, database: b")];
    for (const shaOf of [(m: Mapping) => m.sha, (m: Mapping) => m.groups[0]!.tables[0]!.sha]) expect(new Set(all.map(shaOf)).size).toBe(all.length);
  });

  test("conditions are read as the database reads them", () => {
    const only = (engine: string, condition: string) => problemOf(mappingText(`engine: ${engine}`, "engine: snowflake", `{from: s.o, to: t.o, key: [id], only_rows: {source: ${JSON.stringify(condition)}, because: x}}`));
    expect(only("mysql", "`a;b` = 'it\\'s; ok' # and ) more")).toBe("");
    expect(only("mysql", "`a = 1")).toContain("not closed");
    expect(only("postgres", "a = $$ ) $$")).toContain("dollar signs");
    expect(only("oracle", "a = 1) OR (1 = 1")).toContain("brackets do not fit");
  });
});

describe("the queries", () => {
  const TABLE = "{from: s.orders, to: t.orders, key: [id, {column: code, type: char}, {column: day, type: date}, {column: at, type: timestamp}], slices: {by: day, size: month}, totals: [{by: status, sum: [amount]}]}";
  const sqlOf = (engine: Engine, other: Engine = engine) => {
    const mapping = pairOf(engine, other, TABLE);
    return writeSql(mapping, mapping.groups[0]!, "source");
  };

  test("each database writes the same 48 bits of an MD5 in its own words", () => {
    expect(sqlOf("oracle")).toContain("SUM(TO_NUMBER(SUBSTR(RAWTOHEX(STANDARD_HASH(CONVERT(");
    expect(sqlOf("oracle")).toContain("'AL32UTF8'), 'MD5')), 1, 12), 'XXXXXXXXXXXX'))");
    expect(sqlOf("snowflake")).toMatch(/SUM\(TO_NUMBER\(UPPER\(SUBSTR\(MD5\([\s\S]*\), 1, 12\)\), 'XXXXXXXXXXXX'\)\)/);
    expect(sqlOf("postgres")).toMatch(/SUM\(\('x' \|\| SUBSTR\(MD5\(CONVERT_TO\([\s\S]*, 'UTF8'\)\), 1, 12\)\)::bit\(48\)::bigint\)/);
    expect(sqlOf("mysql")).toMatch(/SUM\(CAST\(CONV\(SUBSTRING\(MD5\(CONVERT\([\s\S]* USING utf8mb4\)\), 1, 12\), 16, 10\) AS DECIMAL\(38, 0\)\)\)/);
    expect(sqlOf("duckdb")).toMatch(/SUM\(CAST\(\('0x' \|\| SUBSTR\(MD5\([\s\S]*\), 1, 12\)\) AS UBIGINT\)\)/);
  });

  test("dates, slices and names are in the words of each database", () => {
    const expected: Record<string, string[]> = {
      oracle: [`TO_CHAR("DAY", 'YYYY-MM-DD')`, `TO_CHAR("AT", 'YYYY-MM-DD HH24:MI:SS.FF6')`, `TO_CHAR("DAY", 'YYYY-MM')`, 'FROM "S"."ORDERS"', "FROM DUAL"],
      snowflake: [`TO_VARCHAR("DAY", 'YYYY-MM-DD')`, `TO_VARCHAR("AT", 'YYYY-MM-DD HH24:MI:SS.FF6')`, `TO_CHAR("DAY", 'YYYY-MM')`, 'FROM "S"."ORDERS"'],
      postgres: [`TO_CHAR("day", 'YYYY-MM-DD')`, `TO_CHAR("at", 'YYYY-MM-DD HH24:MI:SS.US')`, `RTRIM(CAST("code" AS text))`, 'FROM "s"."orders"'],
      mysql: ["DATE_FORMAT(`day`, '%Y-%m-%d')", "DATE_FORMAT(`at`, '%Y-%m-%d %H:%i:%s.%f')", "DATE_FORMAT(`day`, '%Y-%m')", "FROM `s`.`orders`", "CONCAT("],
      duckdb: [`STRFTIME(CAST("day" AS TIMESTAMP), '%Y-%m-%d')`, `STRFTIME(CAST("at" AS TIMESTAMP), '%Y-%m-%d %H:%M:%S.%f')`, 'FROM "s"."orders"'],
    };
    for (const [engine, texts] of Object.entries(expected)) {
      const sql = sqlOf(engine as Engine);
      for (const text of texts) expect(sql).toContain(text);
      expect(sql.includes("DUAL")).toBe(engine === "oracle");
      // One statement that only reads, and no line that a client refuses
      expect(sql).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|ALTER|TRUNCATE)\b/i);
      expect(sql).not.toMatch(/\n\s*\n/);
      expect(Math.max(...sql.split("\n").map((l) => l.length))).toBeLessThan(2000);
    }
    // There, two bars mean OR, and double quotes are a text
    expect(sqlOf("mysql").replace(/^--.*$/gm, "")).not.toMatch(/\|\||"/);
    // MySQL takes `a` and `A` for the same without it
    expect(sqlOf("mysql")).toContain("GROUP BY COALESCE(CONVERT(`status` USING utf8mb4) COLLATE utf8mb4_0900_bin, '(none)')");
  });

  test("the length of each value stands in front of it, so no value can look like two, or like NULL", () => {
    for (const engine of SERVER_ENGINES) {
      const sql = sqlOf(engine);
      expect(sql).not.toContain("CHR(31)");
      expect(sql).toMatch(/THEN 'N' ELSE (?:CONCAT\()?'V'/);
      expect(sql).toContain(engine === "mysql" ? "CHAR_LENGTH(" : "LENGTH(");
    }
    // SQLite calculates the same here, so two rows whose texts were moved over the border show
    const [us, bar] = ["\u001f", "|"];
    const dir = folder({ "reconcile.yaml": `version: "1.0.0"\nsource: {engine: sqlite, path: a.db}\ntarget: {engine: sqlite, path: b.db}\ngroups: [{name: g, tables: [{from: t, to: t, key: [a, b], depth: totals, because: x}]}]\n` });
    for (const [file, a, b] of [["a.db", `x${us}Vy`, "z"], ["b.db", "x", `y${us}Vz`]] as const) {
      const db = new Database(path.join(dir, file));
      db.exec("CREATE TABLE t (a TEXT, b TEXT)");
      db.query("INSERT INTO t VALUES (?, ?)").run(a, b);
      db.query("INSERT INTO t VALUES (?, ?)").run(null, file === "a.db" ? "N" : `N${bar}`);
      db.close();
    }
    expect(run(dir, "compare").output).toContain("the same number of rows, but other keys");
  });

  test("only Oracle makes NULL of an empty text, so only its pairs do", () => {
    for (const engine of ["snowflake", "postgres", "mysql", "duckdb"] as const) {
      expect(sqlOf(engine, "oracle")).toContain("NULLIF(");
      expect(sqlOf(engine, engine === "duckdb" ? "postgres" : "duckdb")).not.toContain("NULLIF(");
    }
    expect(sqlOf("oracle", "postgres")).not.toContain("NULLIF(");
  });
});

describe("results", () => {
  const mapping = pairOf("postgres", "snowflake", "{from: s.orders, to: t.orders, key: [id], totals: [{by: status, sum: [amount]}], only_rows: {source: a > 1, because: x, approved_by: A}}\n      - {from: s.logs, to: t.logs, key: [id], slices: {by: d, size: month}}", "    relations: [{child: s.logs.oid, parent: s.orders.id}]\n");
  const group = mapping.groups[0]!;
  const csv = (...lines: string[]) => `CHECK_ID,PART,RESULT\n${[...lines, `end,,${mapping.sha}`].join("\n")}\n`;
  const DONE = ["c1", "c2", "c3", "c4", "c5"].map((c) => `${c},__done__,ok=1`);
  const GOOD = ["c1,,rows=5;keys=10", "c2,,rows=9", "c3,Y,rows=5;sum1=1.50", "c5,,broken=0"];
  const statesOf = (source: string, target = source) => {
    const results = new Map([[group.name, { source: readResult(source, mapping, group, "a.csv"), target: readResult(target, mapping, group, "b.csv") }]]);
    const { report } = compareResults(mapping, results, { mappingFile: "x" });
    return Object.fromEntries([...report.groups[0]!.tables.flatMap((t) => t.checks.map((c) => [`${t.table}: ${c.check}`, c.state])), ...report.groups[0]!.checks.map((c) => [c.check, c.state])]);
  };
  const [COUNTS, LEFT, TOTALS, SLICED, RELATION] = ["s.orders: rows and keys counted", "s.orders: rows left out", "s.orders: totals by status", "s.logs: rows and keys counted", "relation s.logs.oid in s.orders.id"] as const;

  test("every check says that it ran, also in the queries", () => {
    for (const engine of SERVER_ENGINES) {
      const one = pairOf(engine, "postgres", "{from: s.orders, to: t.orders, key: [id], totals: [{by: status}]}");
      const sql = writeSql(one, one.groups[0]!, "source");
      for (const id of ["c1", "c2"]) expect(sql).toContain(`SELECT '${id}' AS CHECK_ID, '__done__' AS PART, 'ok=1' AS RESULT${engine === "oracle" ? " FROM DUAL" : ""}`);
    }
  });

  test("a figure without a number on both sides is no match, and does not hide what differs in its other parts", () => {
    const dir = folder({ "f.sql": "SELECT x AS PART, y AS RESULT FROM t", "reconcile.yaml": mappingText("engine: postgres", "engine: duckdb", undefined, "    figures: [{name: revenue, source_sql: f.sql, target_sql: f.sql}]\n") });
    const one = readMapping(path.join(dir, "reconcile.yaml"));
    const stateOf = (a: string, b: string) => {
      const [source, target] = [a, b].map((value) => readResult(`CHECK_ID,PART,RESULT\nc1,,rows=1;keys=1\nc2,x,value=\nc2,y,value=${value}\nend,,${one.sha}\n`, one, one.groups[0]!, "a.csv"));
      return compareResults(one, new Map([["orders", { source: source!, target: target! }]]), { mappingFile: "x" }).report.groups[0]!.checks[0]!.state;
    };
    expect([stateOf("1", "1"), stateOf("1", "2"), stateOf("1", "much")]).toEqual(["not-compared", "different", "not-compared"]);
  });

  test("a check that ran and found no rows is a match, and one that did not run is not", () => {
    // No row in the sliced table, on both sides
    expect(statesOf(csv(...GOOD, ...DONE))).toMatchObject({ [COUNTS]: "matched", [LEFT]: "matched", [TOTALS]: "matched", [SLICED]: "matched", [RELATION]: "matched" });
    expect(statesOf(csv(...GOOD, ...DONE.filter((l) => !l.startsWith("c4"))))).toMatchObject({ [COUNTS]: "matched", [SLICED]: "not-compared" });
    // Files of older queries have no such lines
    expect(statesOf(csv(...GOOD))).toMatchObject({ [COUNTS]: "matched", [TOTALS]: "matched", [SLICED]: "not-compared" });
    // A check that began and did not finish, in a file where the others say that they did
    expect(statesOf(csv(...GOOD, ...DONE.filter((l) => !l.startsWith("c3"))))).toMatchObject({ [TOTALS]: "not-compared" });
    expect(() => statesOf(csv(...GOOD, ...DONE, DONE[0]!))).toThrow("has a line twice");
    // A group of the data with that name is a group
    expect(statesOf(csv(...GOOD, "c3,__done__,rows=1;sum1=2", ...DONE), csv(...GOOD, "c3,__done__,rows=1;sum1=3", ...DONE))).toMatchObject({ [TOTALS]: "different" });
  });

  test("a number that is missing, or is none, never matches, even when it is the same on both sides", () => {
    const cases: Array<[from: string, to: string, check: string]> = [
      ["c1,,rows=5;keys=10", "c1,,rows=5", COUNTS],
      ["c1,,rows=5;keys=10", "c1,,rows=5;keys=", COUNTS],
      ["c1,,rows=5;keys=10", "c1,,rows=5;keys=abc", COUNTS],
      ["c1,,rows=5;keys=10", "c1,,rows=;keys=10", COUNTS],
      ["c1,,rows=5;keys=10", "c1,,rows=many;keys=10", COUNTS],
      ["c1,,rows=5;keys=10", "c1,x,rows=5;keys=10", COUNTS],
      ["c2,,rows=9", "c2,,rows=ERR", LEFT],
      ["c3,Y,rows=5;sum1=1.50", "c3,Y,rows=5", TOTALS],
      ["c3,Y,rows=5;sum1=1.50", "c3,Y,rows=5;sum1=NaN", TOTALS],
      ["c3,Y,rows=5;sum1=1.50", "c3,Y,sum1=1.50", TOTALS],
      ["c5,,broken=0", "c5,,broken=", RELATION],
      ["c5,,broken=0", "c5,,broken=-", RELATION],
    ];
    for (const [from, to, check] of cases) {
      const bad = csv(...GOOD.map((l) => (l === from ? to : l)), ...DONE);
      for (const states of [statesOf(bad), statesOf(csv(...GOOD, ...DONE), bad), statesOf(bad, csv(...GOOD, ...DONE))]) expect({ to, state: states[check] }).toEqual({ to, state: "not-compared" });
    }
    // An empty table has no keys to add up, and a sum of nothing is NULL
    const empty = csv("c1,,rows=0;keys=", ...GOOD.slice(1), ...DONE);
    expect(statesOf(empty)).toMatchObject({ [COUNTS]: "matched" });
    expect(statesOf(csv(...GOOD, ...DONE), empty)).toMatchObject({ [COUNTS]: "different" });
    expect(statesOf(csv("c1,,rows=5;keys=10", "c2,,rows=9", "c3,Y,rows=5;sum1=", "c5,,broken=0", ...DONE))).toMatchObject({ [TOTALS]: "matched" });
  });
});

describe("the list of objects", () => {
  const FIELDS = "ITEM,OWNER,OBJECT_NAME,KIND,PART,POS,DETAIL,REF_OWNER,REF_NAME,REF_PART,REF_KIND";
  const listOf = (end: string, database = "") => `${FIELDS}\nobject,public,orders,TABLE,,,,,,,\ncolumn,public,orders,integer,id,1,N,,,,\nkey,public,orders,P,id,1,pk,,,,\nend,,,,,,"${end}",${database},,,\n`;

  test("the query reads the dictionary only, and says which database and which schemas it is about", () => {
    const allowed: Record<string, RegExp> = { postgres: /^pg_catalog\.\w+$|^unnest$/, mysql: /^information_schema\.\w+$/, duckdb: /^duckdb_\w+$/, snowflake: /^INFORMATION_SCHEMA\.\w+$/ };
    for (const engine of ["postgres", "mysql", "duckdb", "snowflake"] as const) {
      const sql = writeInventorySql(["shop", "it's: x"], engine);
      const code = sql.replace(/^--.*$/gm, "");
      expect(sql).toContain(`'${engine}:it''s%3A%20x,shop' AS DETAIL`);
      expect(code).toContain("IN ('it''s: x', 'shop')");
      expect(code.match(/;/g)).toHaveLength(1);
      const plain = code.replace(/'(?:[^']|'')*'/g, "''");
      expect(plain).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|ALTER|TRUNCATE|CALL)\b/i);
      for (const [, name] of plain.matchAll(/\b(?:FROM|JOIN(?: LATERAL)?)\s+([\w.]+)/g)) expect({ engine, name, isDictionary: allowed[engine]!.test(name!) }).toEqual({ engine, name, isDictionary: true });
      expect(code.trim()).toStartWith(`SELECT ${FIELDS.replaceAll(",", ", ")} FROM (`);
    }
    // A backslash in a text of MySQL would eat the quote behind it
    expect(writeInventorySql(["a\\"], "mysql")).toContain("IN (CONVERT(X'615c' USING utf8mb4))");
    // Oracle's is as before
    expect(writeInventorySql(["SALES"])).toBe(writeInventorySql(["SALES"], "oracle"));
    expect(writeInventorySql(["SALES"])).toContain("'SALES' AS DETAIL");
  });

  test("a list of another database is refused", () => {
    const list = parseInventory(listOf("postgres:public", "shop"), "l.csv", ["public"], "postgres");
    expect(list).toMatchObject({ engine: "postgres", database: "shop", schemas: ["public"], objects: [{ name: ["public", "orders"], kind: "table", primaryKey: ["id"] }] });
    expect(() => parseInventory(listOf("postgres:public"), "l.csv", ["public"])).toThrow("is a list of PostgreSQL, and the source is Oracle");
    expect(() => parseInventory(listOf("postgres:public"), "l.csv", ["public"], "duckdb")).toThrow("is a list of PostgreSQL, and the source is DuckDB");
    expect(() => parseInventory(listOf("public"), "l.csv", ["public"], "mysql")).toThrow("is a list of Oracle, and the source is MySQL");
    expect(() => parseInventory(listOf("postgres:other"), "l.csv", ["public"], "postgres")).toThrow();
    expect(() => parseInventory(listOf("postgres:public", "shop"), "l.csv", ["public"], "postgres", "archive")).toThrow("is a list of the database shop, not of archive");
    expect(parseInventory(listOf("public"), "l.csv", ["public"]).engine).toBe("oracle");
    expect(parseInventory(listOf("oracle:public"), "l.csv", ["public"]).engine).toBe("oracle");
    expect(parseInventory(listOf("mysql:public"), "l.csv", undefined, "any").engine).toBe("mysql");
  });

  test("the commands work for every source, with and without a database in the names", () => {
    for (const engine of ["postgres", "mysql", "duckdb", "snowflake"] as const) {
      const dir = folder({ "reconcile.yaml": mappingText(`engine: ${engine}, schemas: [public]`, "engine: oracle", "{from: public.orders, to: t.orders, key: [id]}") });
      expect(run(dir, "inventory-sql")).toMatchObject({ code: 0, output: expect.stringContaining(`inventory.${engine}.sql`) });
      expect(read(dir, `.reconcile/inventory.${engine}.sql`)).toBe(writeInventorySql([engine === "snowflake" ? "PUBLIC" : "public"], engine));
    }
    const dir = folder({ "reconcile.yaml": mappingText("engine: postgres, database: shop, schemas: [public]", "engine: duckdb", "{from: public.orders, to: main.orders, key: [id]}"), "l.csv": listOf("postgres:public", "shop") });
    const listed = JSON.parse(run(dir, "inventory", "--inventory", "l.csv", "--json").output) as { objects: Array<{ object: string; because: string }> };
    expect(listed.objects).toHaveLength(1);
    expect(listed.objects[0]!.because).toContain("No comparison of it is recorded");
    expect(run(dir, "lineage", "--deps", "l.csv", "--inventory", "l.csv").output).not.toContain("does not have it");

    const empty = folder({ "l.csv": listOf("postgres:public", "shop") });
    expect(run(empty, "inventory-sql", "--engine", "postgres", "--schemas", "Public").code).toBe(0);
    expect(read(empty, ".reconcile/inventory.postgres.sql")).toContain("'postgres:public'");
    expect(run(empty, "inventory-sql", "--engine", "db2", "--schemas", "x").output).toContain("--engine has to be one of");
    expect(run(empty, "plan", "--inventory", "l.csv").code).toBe(0);
    expect(read(empty, ".reconcile/reconcile.draft.yaml")).toContain("source: {engine: postgres, database: shop, schemas: [public]}");
  });
});

// ---------------------------------------------------------------------------------------------------------------------

const python = Bun.which("python3");
type Cell = string | number | null;
interface StubTable {
  /** Name, type in PostgreSQL, digits of a second, precision, scale. */
  columns: Array<[string, string, (number | null)?, (number | null)?, (number | null)?]>;
  rows: Cell[][];
}

function database(dir: string, file: string, tables: Record<string, StubTable>): void {
  fs.rmSync(path.join(dir, file), { force: true });
  const db = new Database(path.join(dir, file));
  db.exec("CREATE TABLE stub_columns (table_name, column_name, data_type, time_digits, digits, scale, pos)");
  for (const [name, { columns, rows }] of Object.entries(tables)) {
    db.exec(`CREATE TABLE "${name}" (${columns.map(([c]) => `"${c}"`).join(", ")})`);
    for (const [i, [c, type, time, digits, scale]] of columns.entries()) db.query("INSERT INTO stub_columns VALUES (?, ?, ?, ?, ?, ?, ?)").run(name, c, type, time ?? null, digits ?? null, scale ?? null, i);
    for (const row of rows) db.query(`INSERT INTO "${name}" VALUES (${row.map(() => "?").join(", ")})`).run(...row);
  }
  db.close();
}

const COLUMNS: StubTable["columns"] = [["id", "integer"], ["status", "character varying"], ["amount", "numeric", null, 10, 2], ["note", "text"]];
const ROWS: Cell[][] = [[1, "N", 1.5, SECRET], [2, "Y", 2.5, "b"], [3, "Y", 3.5, null], [4, "N", 4.5, "d"], [5, "N", 5, "e"]];
const TARGET: Cell[][] = ROWS.map((r) => (r[1] === "Y" ? [r[0]!, "YES", ...r.slice(2)] : r));
const EXPECTED = '{id: words, column: status, pairs: [{from: "Y", to: "YES"}], at_most: 40%, because: Words, approved_by: Ann}';
const ORDERS = `{from: public.orders, to: public.orders, key: [id], expected: [${EXPECTED}]}`;
const POSTGRES = (tables = ORDERS, more = "") => mappingText("engine: postgres", "engine: postgres", tables, more);
const T = ["--run", "14", "--cut-off", CUT];
const RESULT = ".reconcile/reladiff";

function project(options: { mapping?: string; source?: Record<string, StubTable>; target?: Record<string, StubTable> } = {}): string {
  const dir = folder({ "reconcile.yaml": options.mapping ?? POSTGRES() });
  database(dir, "a.db", options.source ?? { orders: { columns: COLUMNS, rows: ROWS } });
  database(dir, "b.db", options.target ?? { orders: { columns: COLUMNS, rows: TARGET } });
  return dir;
}
function runner(dir: string, env: Record<string, string> = {}, ...args: string[]) {
  const dsn = (file: string) => `postgresql://ann:${PASSWORD}@db.example.com/${path.join(dir, file)}`;
  const proc = Bun.spawnSync([python!, path.join(dir, RESULT, "reladiff_runner.py"), ...args], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH, PYTHONPATH: STUB, PYTHONDONTWRITEBYTECODE: "1", RECONCILE_SOURCE_DSN: dsn("a.db"), RECONCILE_TARGET_DSN: dsn("b.db"), ...env },
  });
  return { code: proc.exitCode, out: `${proc.stdout.toString()}${proc.stderr.toString()}` };
}
/** Plan, comparison and result, as a person runs them. */
function compare(dir: string, env: Record<string, string> = {}) {
  expect(run(dir, "reladiff", ...T)).toMatchObject({ code: 0 });
  const ran = runner(dir, env);
  expect(ran).toMatchObject({ code: 0 });
  return results(dir);
}
function results(dir: string, ...args: string[]) {
  const done = run(dir, "results", "--reladiff", RESULT, ...(args.length > 0 ? args : T));
  const file = path.join(dir, ".reconcile/report.json");
  return { ...done, report: fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Report) : undefined };
}
const found = ({ report }: { report?: Report }) => report!.differences.map((d) => `${d.object}${d.column ? `.${d.column}` : ""} ${d.kind} ${d.rows ?? ""}`.trim());
const open = ({ report }: { report?: Report }) => report!.notCompared.map((n) => `${n.object}: ${n.because}`);
const manifestFile = (dir: string, name = "t1-orders") => path.join(dir, RESULT, `${name}.manifest.json`);
const diffFile = (dir: string, name = "t1-orders") => path.join(dir, RESULT, "private", `${name}.diff.jsonl`);
const jsonOf = <V = Record<string, unknown>>(file: string) => JSON.parse(fs.readFileSync(file, "utf8")) as V;

describe("reconcile reladiff: the plan and the script", () => {
  test("says what is compared, without a login, and names what cannot be", () => {
    const dir = folder({
      "reconcile.yaml": mappingText("engine: oracle, schemas: [SALES]", "engine: snowflake, database: MART", `{from: SALES.ORDERS, to: S.ORDERS, key: [ID, {column: D, type: date}], columns: {CUST: CUSTOMER_ID}, expected: [${EXPECTED.replace("40%", "7")}]}
      - {from: SALES.NOKEY, to: S.NOKEY}
      - {from: SALES.SHAPE, to: S.SHAPE, key: [ID], depth: structure, because: Large}
      - {from: SALES.ONE, to: S.ONE, key: [ID], only_rows: {source: a > 1, because: Archive, approved_by: Ann}}
      - {from: SALES.BOTH, to: S.BOTH, key: [ID], only_rows: {source: a > 1, target: a > 1, because: Archive, approved_by: Ann}}`, "out_of_scope:\n  - {object: SALES.ORDERS.NOTE, because: x, approved_by: Ann}\nmax_parallel_reads: 3\n"),
    });
    const { code, output } = run(dir, "reladiff", ...T);
    expect(code).toBe(0);
    expect(output).toContain("python3 .reconcile/reladiff/reladiff_runner.py");
    const plan = jsonOf<ReladiffPlan>(path.join(dir, RESULT, "reladiff.plan.json"));
    expect(plan).toEqual(JSON.parse(JSON.stringify(buildReladiffPlan(readMapping(path.join(dir, "reconcile.yaml")), { run: "14", cutOff: CUT }))));
    expect(plan).toMatchObject({ version: "1.0.0", run: "14", cutOff: CUT, sourceEngine: "oracle", targetEngine: "snowflake", maxParallelReads: 3 });
    expect(plan.tables[0]).toMatchObject({
      slug: "t1-orders", group: "orders", from: "SALES.ORDERS", to: "S.ORDERS", depth: "rows", eligible: true, ineligibleReason: null, skippedColumns: ["NOTE"], columnRenames: [{ from: "CUST", to: "CUSTOMER_ID" }],
      keys: [{ column: "ID", type: "text" }, { column: "D", type: "date" }], expected: [{ id: "words", column: "STATUS", pairs: [{ from: "Y", to: "YES" }], change: null, atMost: { rows: 7 } }],
    });
    expect(plan.tables.map((t) => [t.slug, t.eligible, t.onlyRows])).toEqual([["t1-orders", true, null], ["t2-nokey", false, null], ["t3-shape", false, null], ["t4-one", false, null], ["t5-both", true, "a > 1"]]);
    expect(plan.tables.map((t) => t.ineligibleReason?.slice(0, 13))).toEqual([undefined, "It has no key", "The mapping c", "'only_rows' d", undefined]);
    // The script is the same for everybody: nothing of a mapping is in it
    expect(read(dir, `${RESULT}/reladiff_runner.py`)).toBe(RELADIFF_RUNNER);
    expect(RELADIFF_RUNNER).not.toContain("SALES");
    expect(RELADIFF_RUNNER).not.toMatch(/\b(?:subprocess|os\.system|eval|exec)\b/);
    expect(read(dir, `${RESULT}/.gitignore`)).toBe("*\n");
    expect(JSON.parse(run(dir, "reladiff", "--json").output)).toMatchObject({ run: null, cutOff: null });
  });

  test("is refused for SQLite, for a .gitignore that would let the values through, and for links", () => {
    expect(run(folder({ "reconcile.yaml": mappingText("engine: sqlite, path: a.db", "engine: sqlite, path: b.db") }), "reladiff").output).toContain("'reladiff' is for databases on a server");
    for (const place of [".reconcile/.gitignore", `${RESULT}/.gitignore`]) {
      const dir = folder({ "reconcile.yaml": POSTGRES(), [place]: "*.log\n" });
      expect(run(dir, "reladiff")).toMatchObject({ code: 2, output: expect.stringContaining("does not ignore") });
      expect(fs.existsSync(path.join(dir, RESULT, "reladiff_runner.py"))).toBe(false);
    }
    const dir = folder({ "reconcile.yaml": POSTGRES(), "tracked.txt": "as before\n", ".reconcile/.gitignore": "*\n" });
    fs.mkdirSync(path.join(dir, RESULT));
    fs.symlinkSync("../../tracked.txt", path.join(dir, RESULT, "reladiff_runner.py"));
    expect(run(dir, "reladiff")).toMatchObject({ code: 2, output: expect.stringContaining("is a link") });
    expect(read(dir, "tracked.txt")).toBe("as before\n");
  });
});

describe.skipIf(!python)("reladiff_runner.py, with a stand-in for reladiff", () => {
  test("from the plan to the report: names and counts in public, values only in private files", () => {
    // Row 1: another text. Row 3 is gone, row 9 is new, and row 5 costs more
    const target = [[1, "N", 1.5, `${SECRET}x`], [2, "YES", 2.5, "b"], [4, "N", 4.5, "d"], [5, "N", 6.25, "e"], [9, "N", 9, "new"]];
    const dir = project({ target: { orders: { columns: COLUMNS, rows: target } } });
    const result = compare(dir);
    expect(result.code).toBe(1);
    expect(found(result)).toEqual(["public.orders rows-missing 1", "public.orders rows-extra 1", "public.orders.amount number 1", "public.orders.note text 1"]);
    expect(result.report!.expected).toMatchObject([{ id: "words", rows: 2, of: 5, atMost: "40%" }]);
    expect(result.report!.groups[0]!.tables[0]!.checks.map((c) => [c.check, c.state])).toEqual([["structure", "matched"], ["rows", "different"]]);

    const files = fs.readdirSync(path.join(dir, RESULT)).sort();
    expect(files).toEqual([".gitignore", "private", "reladiff.complete.json", "reladiff.plan.json", "reladiff_runner.py", "t1-orders.manifest.json"]);
    const shown = [result.output, read(dir, ".reconcile/report.md"), read(dir, ".reconcile/report.json"), read(dir, ".reconcile/runs.jsonl"), ...files.filter((f) => f !== "private").map((f) => read(dir, `${RESULT}/${f}`))];
    for (const text of shown) for (const secret of [SECRET, PASSWORD, "db.example.com", "6.25"]) expect(text).not.toContain(secret);
    expect(read(dir, ".reconcile/details.json")).toContain(SECRET);
    expect(fs.readFileSync(diffFile(dir), "utf8")).toContain(SECRET);
    const modeOf = (file: string) => fs.statSync(file).mode & 0o777;
    expect([modeOf(path.join(dir, RESULT, "private")), modeOf(diffFile(dir)), modeOf(path.join(dir, ".reconcile/details.json"))]).toEqual([0o700, 0o600, 0o600]);
    expect(fs.readdirSync(path.join(dir, RESULT, "private"))).toEqual(["t1-orders.diff.jsonl"]);

    const [entry] = readLedger(path.join(dir, ".reconcile/runs.jsonl")) as [CompareEntry];
    expect(entry).toMatchObject({ run: "14", cut_off: CUT, state: "different", differences: 4, tables: [{ state: "different", source_columns: ["id", "status", "amount", "note"], expected_hits: [{ id: "words", rows: 2, of: 5 }] }] });
    expect(entry.started).toBe(jsonOf<{ started: string }>(path.join(dir, RESULT, "reladiff.complete.json")).started);
  });

  test("a table that matches is matched, and the other objects of the source stay open", () => {
    const result = compare(project());
    expect(result.report!.differences).toEqual([]);
    expect(result.report!.groups[0]!.state).toBe("matched");
    expect(open(result)).toEqual([expect.stringContaining("All other objects of the source")]);
    expect(result.code).toBe(2);
  });

  test("reads only, with one transaction, and takes logins only from the environment", () => {
    const dir = project();
    run(dir, "reladiff", ...T);
    const log = path.join(dir, "log.txt");
    expect(runner(dir, { STUB_LOG: log }).code).toBe(0);
    const queries = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string);
    expect(queries.filter((q) => !q.startsWith("SELECT "))).toEqual(Array(2).fill("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"));
    const cases: Array<[Record<string, string>, string[], string]> = [
      [{}, [`postgresql://ann:${PASSWORD}@x/y`], "It takes no arguments"],
      [{ RECONCILE_TARGET_DSN: "" }, [], "Set RECONCILE_TARGET_DSN"],
      [{ RECONCILE_SOURCE_DSN: `mysql://ann:${PASSWORD}@x/y` }, [], "has to start with postgresql://"],
      [{ STUB_VERSION: "0.7.0" }, [], "needs reladiff 0.6.0"],
      [{ PYTHONPATH: root, PYTHONNOUSERSITE: "1" }, [], "reladiff"],
    ];
    for (const [env, args, message] of cases) {
      const refused = runner(dir, env, ...args);
      expect(refused.code).toBe(1);
      expect(refused.out).toContain(message);
      expect(refused.out).not.toContain(PASSWORD);
    }
  });

  test("whatever fails ends without a result, and says neither a login nor a value", () => {
    for (const fail of ["connect", "query", "diff"]) {
      const dir = project({ target: { orders: { columns: COLUMNS, rows: TARGET.slice(1) } } });
      // An older result must not be taken for this one
      compare(dir);
      const failed = runner(dir, { STUB_FAIL: fail });
      expect(failed.code).toBe(1);
      for (const secret of [PASSWORD, "db.example.com", SECRET, "ann:"]) expect(failed.out).not.toContain(secret);
      expect(fs.existsSync(path.join(dir, RESULT, "reladiff.complete.json"))).toBe(false);
      expect(fs.existsSync(manifestFile(dir))).toBe(false);
      expect(fs.readdirSync(path.join(dir, RESULT, "private"))).toEqual(["last-error.txt"]);
      const error = fs.readFileSync(path.join(dir, RESULT, "private/last-error.txt"), "utf8");
      expect(error).toContain("Traceback");
      for (const secret of [PASSWORD, "db.example.com"]) expect(error).not.toContain(secret);
      expect(fs.statSync(path.join(dir, RESULT, "private/last-error.txt")).mode & 0o777).toBe(0o600);
      fs.rmSync(path.join(dir, ".reconcile/report.json"));
      expect(results(dir)).toMatchObject({ code: 2, report: undefined, output: expect.stringContaining("has not finished without an error") });
    }
  });

  test("a row that reladiff did not look at is no match", () => {
    const result = compare(project(), { STUB_LOSE: "1" });
    expect(open(result)).toContainEqual(expect.stringContaining("reladiff did not look at every row"));
    expect(result.report!.groups[0]!.tables[0]!.state).toBe("not-compared");
  });

  test("columns are paired by the mapping, and what is missing or has another type is named", () => {
    const mapping = POSTGRES("{from: public.orders, to: public.orders, key: [id], columns: {status: state, id: order_id}}");
    const source = { orders: { columns: [["gone", "text"], ["status", "text"], ["day", "date", 0], ["id", "integer"]] as StubTable["columns"], rows: [["g", "N", "2026-01-01", 1], ["g", "Y", "2026-01-01", 2]] } };
    const target = { orders: { columns: [["extra", "text"], ["order_id", "bigint"], ["day", "text"], ["state", "text"]] as StubTable["columns"], rows: [["x", 1, "a", "N"], ["x", 2, "a", "y"]] } };
    const dir = project({ mapping, source, target });
    const result = compare(dir);
    // The order of the cells is ours: the key first, and then as in the source
    expect(jsonOf(manifestFile(dir)).columnsOrder).toEqual([{ source: "id", target: "order_id", family: "number" }, { source: "status", target: "state", family: "text" }]);
    expect(found(result)).toEqual(["public.orders.gone column-missing", "public.orders.day column-type", "public.orders.status case 1"]);
    expect(open(result)).toContainEqual(expect.stringContaining("public.orders, column day: "));
    expect(result.report!.notes).toContainEqual(expect.stringContaining("columns that do not come from the source: extra"));

    // Two columns that would become the same one, and a name that is not there
    for (const [columns, message] of [["{status: gone}", "Two columns of the source would become the same column"], ["{nothing: gone}", "names columns that public.orders does not have: nothing"], ["{id: nothing}", "columns that the target does not have: id"]] as const) {
      const wrong = compare(project({ mapping: POSTGRES(`{from: public.orders, to: public.orders, key: [id], columns: ${columns}}`), source: { orders: { ...source.orders } }, target: { orders: { ...source.orders } } }));
      expect(open(wrong)).toContainEqual(expect.stringContaining(message));
    }
    // No such table
    expect(found(compare(project({ mapping: POSTGRES("{from: public.orders, to: public.nowhere, key: [id]}") })))).toEqual(["public.orders table-missing"]);
    expect(open(compare(project({ mapping: POSTGRES("{from: public.nowhere, to: public.orders, key: [id]}") })))).toContainEqual(expect.stringContaining("The source has no public.nowhere"));
  });

  test("a column whose match would prove nothing is not compared, unless its values show that nothing was lost", () => {
    const table = (columns: StubTable["columns"], ...rows: Cell[][]): Record<string, StubTable> => ({ orders: { columns: [["id", "integer"], ...columns], rows: rows.map((r, i) => [i + 1, ...r]) } });
    const openColumns = (a: Record<string, StubTable>, b = a) => open(compare(project({ mapping: POSTGRES("{from: public.orders, to: public.orders, key: [id]}"), source: a, target: b }))).filter((n) => n.includes("column")).map((n) => n.replace("public.orders, column ", "").split(":")[0]);
    // Always
    expect(openColumns(table([["a", "double precision"], ["b", "real"], ["c", "jsonb"], ["d", "bytea"], ["e", "interval"]], [1, 1, "{}", "x", "x"]))).toEqual(["a", "b", "c", "d", "e"]);
    expect(openColumns(table([["a", "timestamp without time zone", 6]], ["2026-01-01 00:00:00.000000"]), table([["a", "timestamp with time zone", 6]], ["2026-01-01 00:00:00.000000"]))).toEqual(["a"]);
    // A number without a size, or with other decimals: only when a value has more of them than reladiff compares
    expect(openColumns(table([["a", "numeric"], ["b", "numeric"]], [1.25, 7]))).toEqual(["a"]);
    expect(openColumns(table([["a", "numeric", null, 10, 4], ["b", "numeric", null, 10, 4]], [1.2345, 1.25]), table([["a", "numeric", null, 10, 2], ["b", "numeric", null, 10, 2]], [1.23, 1.25]))).toEqual(["a"]);
    expect(openColumns(table([["a", "numeric", null, 38, 10]], [1.5]))).toEqual([]);
    // Texts that look like NULL, or like the border between two columns
    expect(openColumns(table([["a", "text"], ["b", "text"]], ["<null>", "x"]), table([["a", "text"], ["b", "text"]], [null, "x"]))).toEqual(["a"]);
    expect(openColumns(table([["a", "text"], ["b", "text"]], ["x|y", "z"]), table([["a", "text"], ["b", "text"]], ["x", "y|z"]))).toEqual(["a", "b"]);
    expect(openColumns(table([["a", "text"], ["b", "text"]], ["x|y", "z"]))).toEqual([]);
  });

  test("keys that are there twice or not complete are differences, also when both sides are the same", () => {
    const rows = [...ROWS, [5, "N", 5, "e"], [null, "N", 6, "f"], [null, "Y", 7, "g"]];
    const orders = { orders: { columns: COLUMNS, rows } };
    const dir = project({ source: orders, target: { orders: { columns: COLUMNS, rows: rows.map((r) => (r[1] === "Y" ? [r[0]!, "YES", ...r.slice(2)] : r)) } } });
    const result = compare(dir);
    expect(result.code).toBe(1);
    expect(found(result)).toEqual(["public.orders null-key 2", "public.orders null-key 2", "public.orders key-twice-in-source 1", "public.orders key-twice-in-target 1"]);
    expect(jsonOf(manifestFile(dir)).stats).toEqual({ sourceRows: 8, targetRows: 8, sourceDuplicateKeys: 1, targetDuplicateKeys: 1, sourceNullKeys: 2, targetNullKeys: 2, onlyInSource: 2, onlyInTarget: 2 });
    // Of all rows, also those without a key
    expect(result.report!.expected).toMatchObject([{ rows: 3, of: 8 }]);
    // A second load of everything
    expect(found(compare(project({ target: { orders: { columns: COLUMNS, rows: [...TARGET, ...TARGET] } } })))).toEqual(["public.orders key-twice-in-target 5"]);
  });

  test("a value that had to change and did not is found, although reladiff says nothing about it", () => {
    // Nobody ran the transformation: both sides are the same
    const same = project({ target: { orders: { columns: COLUMNS, rows: ROWS } } });
    const result = compare(same);
    expect(fs.readFileSync(diffFile(same), "utf8")).toBe("");
    expect(jsonOf(manifestFile(same)).pairChecks).toEqual([{ id: "words", pair: 0, sourceRows: 2, comparableRows: 2, unchangedRows: 2 }]);
    expect(found(result)).toEqual(["public.orders.status cut-1 2"]);
    expect(result.code).toBe(1);
    // One of both rows
    expect(found(compare(project({ target: { orders: { columns: COLUMNS, rows: TARGET.map((r) => (r[0] === 2 ? ROWS[1]! : r)) } } })))).toEqual(["public.orders.status cut-1 1"]);
    // NULL and numbers can be pairs too
    const mapping = POSTGRES('{from: public.orders, to: public.orders, key: [id], expected: [{id: notes, column: note, pairs: [{from: null, to: "-"}], because: x, approved_by: Ann}, {id: price, column: amount, pairs: [{from: 5, to: 0}], because: x, approved_by: Ann}]}');
    expect(found(compare(project({ mapping, target: { orders: { columns: COLUMNS, rows: ROWS.map((r) => [r[0]!, r[1]!, r[2] === 5 ? 0 : r[2]!, r[3] ?? "-"]) } } })))).toEqual([]);
    expect(found(compare(project({ mapping, target: { orders: { columns: COLUMNS, rows: ROWS } } })))).toEqual(["public.orders.amount number 1", "public.orders.note value-to-null 1"]);
  });

  test("at_most counts of all rows that were compared, and a kind of change can be approved", () => {
    const limited = (atMost: string) => compare(project({ mapping: POSTGRES(ORDERS.replace("40%", atMost)) }));
    // 2 of 5 rows are 40%
    expect(found(limited("40%"))).toEqual([]);
    expect(found(limited("39%"))).toEqual(["public.orders.status more-than-approved 2"]);
    expect(found(limited("1"))).toEqual(["public.orders.status more-than-approved 2"]);

    const rounded = '{from: public.orders, to: public.orders, key: [id], expected: [{id: cents, column: amount, change: rounded-0, at_most: 60%, because: x, approved_by: Ann}, {id: upper, column: note, change: case, because: x}]}';
    const rows = ROWS.map((r) => [r[0]!, r[1]!, Math.round(r[2] as number), r[3] === null ? null : String(r[3]).toUpperCase()]);
    const result = compare(project({ mapping: POSTGRES(rounded), target: { orders: { columns: COLUMNS, rows } } }));
    expect(found(result)).toEqual(["public.orders.amount more-than-approved 4", "public.orders.note not-approved 4"]);
    expect(result.report!.expected.map((e) => [e.id, e.rows, e.of])).toEqual([["cents", 4, 5], ["upper", 4, 5]]);
  });

  test("a new column of the source stops the table, until a person has decided", () => {
    const dir = project();
    expect(compare(dir).report!.groups[0]!.state).toBe("matched");
    const wider: StubTable["columns"] = [...COLUMNS, ["email", "text"]];
    for (const [file, rows] of [["a.db", ROWS], ["b.db", TARGET]] as const) database(dir, file, { orders: { columns: wider, rows: rows.map((r) => [...r, "x"]) } });
    const result = compare(dir);
    expect(found(result)).toEqual(["public.orders.email column-added"]);
    expect((readLedger(path.join(dir, ".reconcile/runs.jsonl")).at(-1) as CompareEntry).tables[0]).toMatchObject({ state: "different", new_columns: ["email"] });
    expect(run(dir, "approve", "--group", "orders", "--table", "public.orders", "--by", "Ann", "--because", "Known").code).toBe(0);
    expect(results(dir).report!.groups[0]!.state).toBe("matched");
  });

  test("conditions, keys of several columns, and texts as keys", () => {
    const key: StubTable["columns"] = [["a", "integer"], ["b", "integer"], ["v", "text"]];
    const mapping = POSTGRES('{from: public.orders, to: public.orders, key: [a, b], only_rows: {source: "b < 10 -- not the archive", target: "b < 10 -- not the archive", because: Archive, approved_by: Ann}}');
    const rows: Cell[][] = [[1, 1, "x"], [1, 2, "y"], [1, 11, "old"]];
    const result = compare(project({ mapping, source: { orders: { columns: key, rows } }, target: { orders: { columns: key, rows: [[1, 1, "x"], [1, 2, "z"]] } } }));
    expect(found(result)).toEqual(["public.orders.v text 1"]);
    expect(result.report!.groups[0]!.tables[0]!.checks.find((c) => c.check === "rows")!.detail).toBe("2 rows in the source, 2 in the target, compared with reladiff.");
    // What reladiff cannot sort as a key
    for (const type of ["double precision", "timestamp without time zone", "boolean"]) {
      const odd: StubTable["columns"] = [["a", type, 0], ["v", "text"]];
      const orders = { orders: { columns: odd, rows: [["1", "x"]] } };
      expect(open(compare(project({ mapping: POSTGRES("{from: public.orders, to: public.orders, key: [a]}"), source: orders, target: orders })))).toContainEqual(expect.stringContaining("reladiff cannot use the type of the key"));
    }
  });

  test("tables that reladiff cannot compare stay open, with the reason", () => {
    const mapping = POSTGRES(`${ORDERS}\n      - {from: public.plain, to: public.plain}\n      - {from: public.half, to: public.half, key: [id], only_rows: {source: id > 1, because: x, approved_by: Ann}}`, "    relations: [{child: public.orders.id, parent: public.half.id}]\n");
    const result = compare(project({ mapping }));
    expect(result.code).toBe(2);
    expect(open(result)).toEqual([
      expect.stringMatching(/^public.plain, structure: It has no key/),
      expect.stringMatching(/^public.plain, rows: It has no key/),
      expect.stringMatching(/^public.plain, rows counted: Nobody ran the queries/),
      expect.stringMatching(/^public.half, structure: 'only_rows' does not have the same condition/),
      expect.stringMatching(/^public.half, rows: 'only_rows'/),
      expect.stringMatching(/^public.half, rows and keys counted: Nobody ran/),
      expect.stringMatching(/^public.half, rows left out: Nobody ran/),
      expect.stringMatching(/^relation public.orders.id in public.half.id: Nobody ran/),
      expect.stringContaining("All other objects of the source"),
    ]);
  });

  test("goes together with the results of the queries, and needs both sides of them", () => {
    const dir = project();
    compare(dir);
    run(dir, "sql", ...T);
    const { sha } = readMapping(path.join(dir, "reconcile.yaml"));
    const save = (side: string, keys: string) => write(dir, `.reconcile/orders.${side}.csv`, `CHECK_ID,PART,RESULT\nc1,,rows=5;keys=${keys}\nc1,__done__,ok=1\nend,,${sha}/orders/${side}/14/${CUT}\n`);
    save("source", md5Sum("V1:1"));
    expect(results(dir).output).toContain("orders.target.csv' does not exist");
    save("target", md5Sum("V1:1"));
    expect(results(dir).report!.groups[0]!.tables[0]!.checks.map((c) => [c.check, c.state])).toEqual([["structure", "matched"], ["rows", "matched"], ["rows and keys counted", "matched"]]);
    // Without the option, everything is as before
    expect(run(dir, "results", ...T).output).toContain("public.orders, structure: Snowflake's validator compares this.");
  });

  test("a result that was changed, or belongs to something else, is refused as a whole", () => {
    const good = project({ target: { orders: { columns: COLUMNS, rows: TARGET.slice(1) } } });
    expect(compare(good).code).toBe(1);
    fs.rmSync(path.join(good, ".reconcile/report.json"));
    const copy = () => {
      const dir = path.join(root, `case-${++made}`);
      fs.cpSync(good, dir, { recursive: true });
      return dir;
    };
    const complete = (dir: string) => path.join(dir, RESULT, "reladiff.complete.json");
    const change = (file: string, edit: (value: Record<string, unknown>) => void) => {
      const value = jsonOf(file);
      edit(value);
      fs.writeFileSync(file, JSON.stringify(value));
    };
    /** With the SHA-256 made right again, as somebody would who knows how it works. */
    const forge = (dir: string, edit: (value: Record<string, unknown>) => void) => {
      change(manifestFile(dir), edit);
      const manifestSha256 = crypto.createHash("sha256").update(fs.readFileSync(manifestFile(dir))).digest("hex");
      change(complete(dir), (v) => (v.tables = [{ slug: "t1-orders", manifestSha256 }]));
    };
    const forgeLines = (dir: string, lines: string) => {
      fs.writeFileSync(diffFile(dir), lines);
      forge(dir, (v) => {
        v.diffSha256 = crypto.createHash("sha256").update(lines).digest("hex");
        v.diffLines = lines.split("\n").length - 1;
      });
    };
    const cases: Array<[what: string, edit: (dir: string) => void, message: string, args?: string[]]> = [
      ["the lines were changed", (d) => fs.appendFileSync(diffFile(d), '["-", ["1", "N", "1.50", "x"]]\n'), "Somebody changed it"],
      ["a line is gone", (d) => fs.writeFileSync(diffFile(d), fs.readFileSync(diffFile(d), "utf8").split("\n").slice(1).join("\n")), "Somebody changed it"],
      ["no lines at all", (d) => fs.rmSync(diffFile(d)), "is missing"],
      ["the manifest was changed", (d) => change(manifestFile(d), (v) => (v.diffLines = 0)), "Somebody changed it, or it is from another run"],
      ["the manifest is gone", (d) => fs.rmSync(manifestFile(d)), "is missing"],
      ["not finished", (d) => change(complete(d), (v) => (v.completed = false)), "is not a finished result"],
      ["not complete", (d) => fs.rmSync(complete(d)), "has not finished without an error"],
      ["no JSON", (d) => fs.writeFileSync(complete(d), "{"), "is not JSON"],
      ["another number of lines", (d) => forge(d, (v) => (v.diffLines = 99)), "does not have as many lines"],
      ["fewer rows than lines", (d) => forgeLines(d, ""), "does not fit to the numbers of rows"],
      ["a line of another form", (d) => forgeLines(d, `["-", ["1", "${SECRET}"]]\n`), "has a line that does not come from reladiff_runner.py: number 1"],
      ["a pair that nobody checked", (d) => forge(d, (v) => (v.pairChecks = [])), "does not have a check for each of the 'pairs'"],
      ["pairs that do not fit", (d) => forge(d, (v) => (v.pairChecks = [{ id: "words", pair: 0, sourceRows: 2, comparableRows: 2, unchangedRows: 1 }])), "does not fit to the checks of the 'pairs'"],
      ["a column that nobody mentions", (d) => forge(d, (v) => (v.columnsOrder = (v.columnsOrder as unknown[]).slice(0, 3))), "does not say what happened to 1 columns"],
      ["columns in another order", (d) => forge(d, (v) => (v.columnsOrder as unknown[]).reverse()), "does not have the key of the mapping"],
      ["columns that do not belong together", (d) => forge(d, (v) => (v.columnsOrder = (v.columnsOrder as Array<{ source: string; target: string }>).map((c) => (c.source === "note" ? { ...c, target: "status" } : c)))), "has a column twice"],
      ["another table", (d) => forge(d, (v) => (v.tableSha = "0123456789abcdef")), "is about another table"],
      ["another group", (d) => forge(d, (v) => (v.group = "other")), "is about another table"],
      ["another database", (d) => forge(d, (v) => (v.sourceEngine = "mysql")), "is about other databases"],
      ["a path that leads elsewhere", (d) => forge(d, (v) => (v.diffFile = "../../../secret")), "does not say where its lines are"],
      ["one field more", (d) => forge(d, (v) => (v.note = SECRET)), "is not a finished result"],
      ["another mapping", (d) => fs.appendFileSync(path.join(d, "reconcile.yaml"), "# more\n"), "another version of the mapping"],
      ["another run", () => {}, "belongs to another run than 15", ["--run", "15", "--cut-off", CUT]],
      ["no run", () => {}, "belongs to another run", ["--cut-off", CUT]],
      ["another cut-off", () => {}, "as of another moment", ["--run", "14", "--cut-off", "2026-03-02T00:00:00Z"]],
      ["no cut-off", () => {}, "as of another moment", ["--run", "14"]],
      ["the lines are a link", (d) => { fs.renameSync(diffFile(d), path.join(d, "elsewhere")); fs.symlinkSync(path.join(d, "elsewhere"), diffFile(d)); }, "is a link"],
      ["the manifest is a link", (d) => { fs.renameSync(manifestFile(d), path.join(d, "elsewhere")); fs.symlinkSync(path.join(d, "elsewhere"), manifestFile(d)); }, "is a link"],
      ["the folder is a link", (d) => { fs.renameSync(path.join(d, RESULT), path.join(d, "elsewhere")); fs.symlinkSync(path.join(d, "elsewhere"), path.join(d, RESULT)); }, "a link"],
    ];
    for (const [what, edit, message, args] of cases) {
      const dir = copy();
      const before = read(dir, ".reconcile/runs.jsonl");
      edit(dir);
      const refused = results(dir, ...(args ?? []));
      expect({ what, code: refused.code, report: refused.report }).toEqual({ what, code: 2, report: undefined });
      expect(refused.output).toContain(message);
      expect(refused.output).not.toContain(SECRET);
      // Nothing of it is recorded
      expect(read(dir, ".reconcile/runs.jsonl")).toBe(before);
    }
    // The same moment, written in another way
    expect(results(copy(), "--run", "14", "--cut-off", "2026-03-01T01:00:00+01:00").code).toBe(1);
  });

  test("never writes through a link, and leaves nothing half-written", () => {
    const elsewhere = folder({ "tracked.txt": "as before\n" });
    for (const [place, isFolder] of [["private", true], ["private/t1-orders.diff.jsonl", false], ["t1-orders.manifest.json", false], ["reladiff.complete.json", false]] as const) {
      const dir = project();
      run(dir, "reladiff", ...T);
      if (place.startsWith("private/")) fs.mkdirSync(path.join(dir, RESULT, "private"));
      fs.symlinkSync(isFolder ? elsewhere : path.join(elsewhere, "tracked.txt"), path.join(dir, RESULT, place));
      expect({ place, ...runner(dir) }).toMatchObject({ place, code: 1, out: expect.stringContaining("is a link") });
      expect(fs.readdirSync(elsewhere)).toEqual(["tracked.txt"]);
      expect(read(elsewhere, "tracked.txt")).toBe("as before\n");
      expect(fs.readdirSync(path.join(dir, RESULT)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    }
    // The plan too
    const dir = project();
    run(dir, "reladiff", ...T);
    fs.renameSync(path.join(dir, RESULT, "reladiff.plan.json"), path.join(dir, "plan.json"));
    fs.symlinkSync(path.join(dir, "plan.json"), path.join(dir, RESULT, "reladiff.plan.json"));
    expect(runner(dir)).toMatchObject({ code: 1, out: expect.stringContaining("is missing, or is a link") });
    // A folder that others could read is closed first
    const wide = project();
    run(wide, "reladiff", ...T);
    fs.mkdirSync(path.join(wide, RESULT, "private"), { mode: 0o755 });
    expect(runner(wide).code).toBe(0);
    expect(fs.statSync(path.join(wide, RESULT, "private")).mode & 0o777).toBe(0o700);
  });
});

/** RECONCILE_TEST_PYTHON: a Python with reladiff 0.6.0 and duckdb. Nothing of that is installed for the tests, so without it this is skipped. */
const realPython = process.env.RECONCILE_TEST_PYTHON;
test.skipIf(!realPython)("the real reladiff, with two DuckDB files", () => {
  const dir = folder({ "reconcile.yaml": mappingText("engine: duckdb", "engine: duckdb", `{from: main.orders, to: main.orders, key: [id], expected: [${EXPECTED}]}\n      - {from: main.codes, to: main.codes, key: [code]}`) });
  const make = (file: string, sql: string) => {
    const proc = Bun.spawnSync([realPython!, "-c", "import duckdb, sys; duckdb.connect(sys.argv[1]).execute(sys.argv[2])", path.join(dir, file), sql], { stderr: "pipe" });
    expect(proc.stderr.toString()).toBe("");
  };
  const tables = "CREATE TABLE orders (id INTEGER, status VARCHAR, amount DECIMAL(10,2), created TIMESTAMP); CREATE TABLE codes (code VARCHAR, n BIGINT); INSERT INTO codes SELECT 'c' || i, i FROM range(200) t(i);";
  const rows = (status: string, from: number) => `INSERT INTO orders SELECT i, CASE WHEN i % 10 = 0 THEN '${status}' ELSE 'N' END, i / 4, TIMESTAMP '2026-01-01 00:00:00.123456' + INTERVAL (i) MINUTE FROM range(${from}, 1000) t(i);`;
  make("a.duckdb", `${tables} ${rows("Y", 0)}`);
  make("b.duckdb", `${tables} ${rows("YES", 0)} INSERT INTO orders VALUES (5000, 'N', 1, NULL); DELETE FROM orders WHERE id = 3; UPDATE orders SET status = 'Y' WHERE id = 20; UPDATE orders SET amount = NULL WHERE id = 7; UPDATE codes SET n = 0 WHERE code = 'c9';`);
  expect(run(dir, "reladiff", ...T).code).toBe(0);
  const proc = Bun.spawnSync([realPython!, path.join(dir, RESULT, "reladiff_runner.py")], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH, RECONCILE_SOURCE_DSN: `duckdb://x@${dir}/a.duckdb`, RECONCILE_TARGET_DSN: `duckdb://x@${dir}/b.duckdb` } });
  expect({ code: proc.exitCode, err: proc.stderr.toString() }).toEqual({ code: 0, err: "" });
  const result = results(dir);
  expect(found(result)).toEqual(["main.orders rows-missing 1", "main.orders rows-extra 1", "main.orders.status cut-1 1", "main.orders.amount value-to-null 1", "main.codes.n number 1"]);
  expect(result.report!.expected).toMatchObject([{ rows: 100, of: 1000 }]);
});

test("numbers that came as text are compared as numbers", () => {
  expect(kindsOfCellChange("1.50", "1.5", false)).not.toContain("type");
  expect(kindsOfCellChange("1.25", "1.30", true)).toContain("rounded-1");
  expect(kindsOfCellChange("0.00", null, true)).toEqual(["zero-to-null"]);
  expect(kindsOfCellChange("5", null, true)).toEqual(["value-to-null"]);
  expect(kindsOfCellChange(null, "0.0", true)).toEqual(["null-to-zero"]);
});

// ---------------------------------------------------------------------------------------------------------------------

describe("who sees what reladiff found", () => {
  const LINE = `["-", ["1", "${SECRET}"]]\n`;
  const PRIVATE = [".reconcile/reladiff/private/t1-orders.diff.jsonl", ".reconcile/reladiff/private/last-error.txt", ".reconcile/reladiff/t1.jsonl", ".reconcile/reladiff/deep/private/x.txt", ".reconcile/reladiff/mydiff.txt", ".reconcile/.report.md.a1b2.tmp", ".reconcile/reladiff/private/.t1.diff.jsonl.a1.tmp", "out/reladiff/private/t1-orders.diff.jsonl"];
  /** In a folder of another name, and with another name: only the content says it. */
  const CUSTOM = "somewhere/lines.jsonl";
  const SAFE = [".reconcile/reladiff/reladiff.plan.json", ".reconcile/reladiff/reladiff_runner.py", ...SERVER_ENGINES.map((e) => `.reconcile/inventory.${e}.sql`), ".reconcile/report.md", ".reconcile/runs.jsonl"];

  function fill(dir: string): void {
    for (const file of [...PRIVATE, CUSTOM]) write(dir, file, LINE);
    for (const file of SAFE) write(dir, file, "names and counts\n");
    write(dir, "src/a.ts", "export const a = 1;\n");
    write(dir, "logs/events.jsonl", '{"event": "x"}\n');
  }

  test("by its path, and by what is in it", () => {
    for (const file of [...PRIVATE, ".reconcile/reladiff/private", ".RECONCILE/Reladiff/Private/X", "a/b/.reconcile/reladiff/private/x"]) expect({ file, is: isPrivateReconcilePath(file) }).toEqual({ file, is: true });
    for (const file of [...SAFE, ".reconcile/reladiff", ".reconcile/reladiff/reladiff.complete.json", ".reconcile/reladiff/t1-orders.manifest.json", "src/reconcile/reladiff.ts", "docs/changes.diff", "logs/events.jsonl"]) expect({ file, is: isPrivateReconcilePath(file) }).toEqual({ file, is: false });
    for (const head of [LINE, '["+", ["1"]]\n', '["-",["1"]]', '["2-", ["1"], 2]\n', '{"side":"-","row":[1]}', '{"side": "+"}']) expect({ head, is: isPrivateReconcileBuffer(head) }).toEqual({ head, is: true });
    for (const head of ['["a", 1]', '{"side": "left"}', "- [x] done", '{"event": "-"}']) expect({ head, is: isPrivateReconcileBuffer(head) }).toEqual({ head, is: false });
    const dir = folder();
    fill(dir);
    expect(isPrivateReconcileFile(CUSTOM, path.join(dir, CUSTOM))).toBe(true);
    expect(isPrivateReconcileFile("logs/events.jsonl", path.join(dir, "logs/events.jsonl"))).toBe(false);
  });

  const withoutBun = "/usr/bin:/bin";
  const isBunThere = Bun.spawnSync(["bash", "-c", "command -v bun"], { env: { PATH: withoutBun } }).exitCode === 0;
  for (const how of ["with Bun", "without Bun"]) {
    test.skipIf(how === "without Bun" && isBunThere)(`the guard hook refuses these files and lets the plan through, ${how}`, () => {
      const dir = folder();
      fill(dir);
      write(dir, ".claude/hooks/hook.sh", renderPreToolUseHook({ id: "claude-code" }, false));
      fs.symlinkSync(PRIVATE[0]!, path.join(dir, "notes.txt"));
      const call = (tool: string, input: Record<string, unknown>) => {
        const env = { ...process.env, SDD_FACTORY_ROLE: "", ...(how === "without Bun" ? { PATH: withoutBun } : {}) };
        return Bun.spawnSync(["bash", path.join(dir, ".claude/hooks/hook.sh")], { cwd: dir, stdin: Buffer.from(JSON.stringify({ cwd: dir, tool_name: tool, tool_input: input })), stderr: "pipe", env }).exitCode;
      };
      for (const file of [...PRIVATE, CUSTOM, "notes.txt"]) {
        expect({ file, code: call("Read", { file_path: path.join(dir, file) }) }).toEqual({ file, code: 2 });
        expect({ file, code: call("Bash", { command: `cat ${file}` }) }).toEqual({ file, code: 2 });
      }
      for (const command of ["cat .reconcile/reladiff/private/*", "grep -rn ann .reconcile/reladiff"]) expect({ command, code: call("Bash", { command }) }).toEqual({ command, code: 2 });
      for (const file of [...SAFE, "logs/events.jsonl"]) expect({ file, code: call("Read", { file_path: path.join(dir, file) }) }).toEqual({ file, code: 0 });
      for (const command of ["python3 .reconcile/reladiff/reladiff_runner.py", "cat .reconcile/reladiff/reladiff.plan.json", "bun reconcile.js results --reladiff .reconcile/reladiff --run 14"]) expect({ command, code: call("Bash", { command }) }).toEqual({ command, code: 0 });
    });
  }

  test("containers, checkpoints and worktrees leave them out", () => {
    const dir = createTempStarterRepo();
    try {
      write(dir, "src/base.ts", "export const base = 1;\n");
      git(dir, "init", "-q", "-b", "main");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "init");
      fill(dir);
      const stage = stageContainerWorkspace({ workDir: dir });
      try {
        for (const file of [...PRIVATE, CUSTOM]) expect({ file, is: fs.existsSync(path.join(stage.workDir, file)) }).toEqual({ file, is: false });
        expect(fs.existsSync(path.join(stage.workDir, ".reconcile/reladiff/reladiff.plan.json"))).toBe(true);
        expect(Bun.spawnSync(["grep", "-rl", SECRET, stage.root]).stdout.toString()).toBe("");
      } finally {
        stage.cleanup();
      }

      git(dir, "checkout", "-qb", "goal/g1");
      const sha = commitCheckpoint(dir, { stage: "implementation", message: "checkpoint", expectedBranch: "goal/g1" })!;
      const committed = git(dir, "ls-tree", "-r", "--name-only", sha).split("\n");
      expect(committed).toContain("src/a.ts");
      for (const file of [...PRIVATE, CUSTOM]) expect(committed).not.toContain(file);
      expect(findTrackedPrivateReconcilePaths(dir, sha)).toEqual([]);

      // Somebody commits them all the same
      git(dir, "add", "-f", PRIVATE[0]!, CUSTOM);
      git(dir, "commit", "-qm", "by mistake");
      expect(findTrackedPrivateReconcilePaths(dir).sort()).toEqual([PRIVATE[0]!, CUSTOM].sort());
      expect(() => createTaskWorktree(dir, "run1", "T1", true)).toThrow(/tracked private reconciliation file/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Gate 6 of the Factory", () => {
  test("no pair of databases on a server passes without a person, whatever is in the files", () => {
    for (const [source, target] of [["postgres", "snowflake"], ["mysql", "postgres"], ["oracle", "postgres"], ["postgres", "duckdb"], ["duckdb", "postgres"], ["snowflake", "mysql"]] as const) {
      const dir = folder({ "reconcile.yaml": mappingText(`engine: ${source}`, `engine: ${target}`) });
      expect(evaluateFactoryReconciliation(dir)).toMatchObject({ exitCode: 2, state: "not-compared", openPoints: [expect.stringContaining(`${source} to ${target}: structure and rows are not-compared`), expect.stringContaining("no record of runs")] });
      // Written by hand, as if everything had matched
      const mapping = readMapping(path.join(dir, "reconcile.yaml"));
      const table = mapping.groups[0]!.tables[0]!;
      const entry = (state: string) =>
        [
          { run: "1", kind: "load", mode: "full", group: "orders", table: "s.orders", target: "t.orders", cut_off: CUT, started: "2026-03-01T10:00:00Z", finished: "2026-03-01T10:05:00Z", mapping: mapping.sha },
          { run: "1", kind: "compare", group: "orders", cut_off: CUT, started: "2026-03-01T11:00:00Z", finished: "2026-03-01T11:01:00Z", mapping: mapping.sha, state, group_checks_state: "matched", tables: [{ from: "s.orders", to: "t.orders", table_sha: table.sha, depth: "rows", state }], differences: state === "different" ? 1 : 0 },
        ].map((e) => `${JSON.stringify(e)}\n`).join("");
      write(dir, ".reconcile/runs.jsonl", entry("matched"));
      write(dir, `${RESULT}/reladiff.complete.json`, JSON.stringify({ completed: true, mappingSha: mapping.sha }));
      write(dir, `${RESULT}/private/t1-orders.diff.jsonl`, `["-", ["${SECRET}"]]\n`);
      const matched = evaluateFactoryReconciliation(dir)!;
      expect(matched).toMatchObject({ exitCode: 2, state: "not-compared", openPoints: [expect.stringContaining("a person has to confirm")] });
      write(dir, ".reconcile/runs.jsonl", entry("different"));
      const different = evaluateFactoryReconciliation(dir)!;
      expect(different).toMatchObject({ exitCode: 1, state: "different", openPoints: expect.arrayContaining([expect.stringContaining("s.orders -> t.orders: different")]) });
      expect(different.evidenceSha).not.toBe(matched.evidenceSha);
      expect(JSON.stringify([matched, different])).not.toContain(SECRET);
    }
  });

  test.skipIf(!python)("also when reladiff really found that everything matches", () => {
    const dir = project();
    run(dir, "record-load", "--run", "14", "--mode", "full", "--group", "orders", "--table", "public.orders", "--cut-off", CUT, "--started", "2026-03-01T10:00:00Z", "--finished", "2026-03-01T10:05:00Z");
    expect(compare(dir).report!.groups[0]!.state).toBe("matched");
    expect(run(dir, "status").output).toContain("Group orders: matched");
    expect(evaluateFactoryReconciliation(dir)).toMatchObject({ exitCode: 2, state: "not-compared" });
  });
});

describe("the script of the skill, in a repository without anything else of ours", () => {
  test("writes the plan, the script for reladiff and the list of objects, and reads the result", () => {
    const dir = project();
    fs.mkdirSync(path.join(dir, "skill"));
    fs.copyFileSync(path.resolve(import.meta.dir, "../skills/standalone/data-reconcile/scripts/reconcile.js"), path.join(dir, "skill/reconcile.js"));
    const cli = (...args: string[]) => {
      const proc = Bun.spawnSync([process.execPath, "--no-env-file", "skill/reconcile.js", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH, HOME: root } });
      return { code: proc.exitCode, out: `${proc.stdout.toString()}${proc.stderr.toString()}` };
    };
    expect(cli("reladiff", ...T)).toMatchObject({ code: 0, out: expect.stringContaining("reladiff_runner.py") });
    expect(read(dir, `${RESULT}/reladiff_runner.py`)).toBe(RELADIFF_RUNNER);
    for (const engine of SERVER_ENGINES) {
      expect(cli("inventory-sql", "--mapping", "none.yaml", "--engine", engine, "--schemas", "public")).toMatchObject({ code: 0, out: expect.stringContaining(`inventory.${engine}.sql`) });
      expect(read(dir, `.reconcile/inventory.${engine}.sql`)).toStartWith("-- All objects of ");
    }
    if (!python) return;
    expect(runner(dir).code).toBe(0);
    expect(cli("results", "--reladiff", RESULT, ...T)).toMatchObject({ code: 2, out: expect.stringContaining("public.orders -> public.orders: matched") });
  });
});
