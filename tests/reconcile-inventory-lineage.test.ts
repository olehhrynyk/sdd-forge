import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findFlagProblems } from "../src/cli-flags.ts";
import { compareContracts } from "../src/data-product/compare.ts";
import { parseYaml } from "../src/data-product/yaml.ts";
import { refuseAgent } from "../src/factory/decision-guard.ts";
import { runReconcileCli } from "../src/reconcile/command.ts";
import { evaluateInventory, parseInventory, readSqliteInventory, schemaToken, writeInventorySql, type Coverage } from "../src/reconcile/inventory.ts";
import { buildLineage, readContractLineage, readDbtManifest, readDependencies, readGetLineage, readLineage, readManualLineage, readMigrationAgent, writeLineage, type LineageInput } from "../src/reconcile/lineage.ts";
import { MappingError, readMapping, type Mapping } from "../src/reconcile/mapping.ts";
import { buildReconcilePlan, validateLoaderConfig } from "../src/reconcile/plan.ts";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-reconcile-inventory-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

let made = 0;
function folder(files: Record<string, string> = {}): string {
  const dir = path.join(root, `case-${++made}`);
  fs.mkdirSync(dir);
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  return dir;
}
function database(dir: string, name: string, sql: string): void {
  const db = new Database(path.join(dir, name));
  db.exec(sql);
  db.close();
}
function run(dir: string, ...args: string[]) {
  const lines: string[] = [];
  const code = runReconcileCli(args, (line) => lines.push(line), dir);
  return { code, output: lines.join("\n") };
}
const mappingOf = (yaml: string): Mapping => readMapping(path.join(folder({ "reconcile.yaml": yaml }), "reconcile.yaml"));
const problemOf = (yaml: string): string => {
  try {
    mappingOf(yaml);
    return "";
  } catch (err) {
    if (err instanceof MappingError) return err.message;
    throw err;
  }
};

const ORACLE = `version: "1.0.0"
source: {engine: oracle, schemas: [SALES]}
target: {engine: snowflake, database: ANALYTICS}
max_parallel_reads: 8
groups:
  - name: orders
    tables:
      - {from: SALES.ORDERS, to: MART.ORDERS, key: [ORDER_ID], load: {mode: delta, changed_by: UPDATED_AT, full_check: 7d}}
      - {from: SALES.CUSTOMERS, to: MART.CUSTOMERS, key: [CUSTOMER_ID], load: {mode: full}}
out_of_scope:
  - {object: SALES.TMP_IMPORT, because: Emptied every night, approved_by: Ann}
  - {object: SALES.OLD, because: Nobody uses it}
manual_checks:
  - {object: SALES.CLOSE_MONTH, kind: procedure, because: Parallel run in March, approved_by: Ann}
  - {object: SALES.ORDER_SEQ, because: The target has its own}
  - {object: '"Monthly revenue"', kind: report, because: Same figures as before, approved_by: Ann}
`;

describe("the mapping of steps 2 and 3", () => {
  test("reads schemas, loads, the final check, manual checks and the limit of reads", () => {
    const mapping = mappingOf(ORACLE.replace("load: {mode: full}", "load: {mode: full}, final_check: {depth: totals, because: Too large, approved_by: Ann}"));
    expect(mapping.source.schemas).toEqual(["SALES"]);
    expect(mapping.maxParallelReads).toBe(8);
    expect(mapping.groups[0]!.tables.map((t) => t.load)).toEqual([{ mode: "delta", changedBy: "UPDATED_AT", fullCheckMs: 7 * 86_400_000, fullCheckText: "7d" }, { mode: "full" }]);
    // The normal depth stays as it is.
    expect(mapping.groups[0]!.tables[1]).toMatchObject({ depth: "rows", finalCheck: { depth: "totals", because: "Too large", approvedBy: "Ann" } });
    expect(mapping.manualChecks.map((m) => [m.name.join("."), m.kind, m.approvedBy])).toEqual([["SALES.CLOSE_MONTH", "procedure", "Ann"], ["SALES.ORDER_SEQ", undefined, undefined], ["Monthly revenue", "report", "Ann"]]);
  });

  const delta = "load: {mode: delta, changed_by: UPDATED_AT, full_check: 7d}";
  const cases: Array<[from: string, to: string, message: string]> = [
    ["schemas: [SALES]", "schemas: []", "source.schemas"],
    ["schemas: [SALES]", "schemas: [SALES, sales]", "SALES is there twice."],
    ["schemas: [SALES]", "schemas: [SALES.ORDERS]", "has to be the name of one schema"],
    ["database: ANALYTICS", "schemas: [MART]", "Only the source has schemas"],
    ["max_parallel_reads: 8", "max_parallel_reads: 0", "less than 1"],
    ["max_parallel_reads: 8", "max_parallel_reads: 1.5", "must be an integer"],
    ["max_parallel_reads: 8", "max_paralel_reads: 8", "Did you mean 'max_parallel_reads'?"],
    [delta, "load: {mode: delta}", "needs 'changed_by'"],
    [`key: [ORDER_ID], ${delta}`, delta, "A delta load needs a key"],
    [delta, "load: {mode: full, changed_by: UPDATED_AT}", "'changed_by' is only for the mode 'delta'"],
    [delta, "load: {mode: full, full_check: 7d}", "'full_check' is only for the mode 'delta'"],
    [delta, "load: {mode: swarm}", "is not one of: full, delta"],
    ["full_check: 7d", "full_check: 0d", "does not match the pattern"],
    ["full_check: 7d", "full_check: 30m", "does not match the pattern"],
    ["full_check: 7d", "full_check: 99999999999999w", "is too long"],
    [delta, `${delta}, depth: totals, because: Large`, "A full check compares the rows"],
    ["SALES.OLD", "SALES.ORDERS.UPDATED_AT", "UPDATED_AT is out of scope, and used here."],
    ["load: {mode: full}", "load: {mode: full}, final_check: {depth: rows, because: x}", "is not one of: totals, structure"],
    ["load: {mode: full}", "load: {mode: full}, final_check: {depth: totals}", "'because' is missing"],
    ["load: {mode: full}", "depth: totals, because: Large, final_check: {depth: totals, because: x}", "cannot do less"],
    ["SALES.CLOSE_MONTH, kind: procedure", "SALES.ORDERS", "SALES.ORDERS is also in a group."],
    ["SALES.CLOSE_MONTH, kind: procedure", "SALES.OLD", "SALES.OLD is also out of scope."],
    ["SALES.CLOSE_MONTH, kind: procedure", "SALES.ORDERS, kind: trigger", ""],
    ["SALES.CLOSE_MONTH, kind: procedure", "SALES.ORDER_SEQ", "SALES.ORDER_SEQ is there twice."],
    ["kind: procedure", "kind: table", "is not one of"],
  ];
  for (const [from, to, message] of cases) {
    test(`${to}: ${message || "is fine"}`, () => {
      expect(ORACLE).toContain(from);
      const problem = problemOf(ORACLE.replace(from, to));
      if (message) expect(problem).toContain(message);
      else expect(problem).toBe("");
    });
  }

  test("sqlite has no schemas", () => {
    expect(problemOf('version: "1.0.0"\nsource: {engine: sqlite, path: a, schemas: [x]}\ntarget: {engine: sqlite, path: b}\ngroups: [{name: g, tables: [{from: t, to: t}]}]\n')).toContain("sqlite has no schemas");
  });

  test("the fingerprint of a table follows what it means, and not how it is written", () => {
    const shas = (yaml: string) => mappingOf(yaml).groups[0]!.tables.map((t) => t.sha);
    const [orders, customers] = shas(ORACLE);
    expect(orders).not.toBe(customers);
    const same = (from: string, to: string) => {
      expect(ORACLE).toContain(from);
      return shas(ORACLE.replace(from, to))[0] === orders;
    };
    expect(same("from: SALES.ORDERS", "from: sales.orders")).toBe(true);
    expect(same("max_parallel_reads: 8", "max_parallel_reads: 4")).toBe(true);
    expect(same("full_check: 7d", "full_check: 1w")).toBe(true);
    for (const [from, to] of [["to: MART.ORDERS", "to: MART.ORDERS2"], ["key: [ORDER_ID]", "key: [ID]"], ["full_check: 7d", "full_check: 8d"], [delta, `${delta}, slices: {by: D, size: month}`], [delta, `${delta}, columns: {A: B}`], [delta, `${delta}, only_rows: {source: A > 1, because: x}`], [delta, `${delta}, totals: [{by: S}]`]] as const) expect(same(from, to)).toBe(false);
    // The columns that are left out stand somewhere else in the file.
    expect(same("  - {object: SALES.OLD,", "  - {object: SALES.ORDERS.NOTE, because: Never used, approved_by: Ann}\n  - {object: SALES.OLD,")).toBe(false);
  });

  test("the fingerprint of a rule changes with everything in it, and the order of the pairs does not count", () => {
    const sha = (rule: string) => mappingOf(ORACLE.replace(delta, `${delta}, expected: [{id: a, column: S, ${rule}}]`)).groups[0]!.tables[0]!.expected[0]!.sha;
    const pairs = (list: string, rest = "because: x, approved_by: Ann") => sha(`pairs: [${list}], ${rest}`);
    const [a, b] = ["{from: a, to: b}", "{from: c, to: d}"];
    expect(pairs(`${a}, ${b}`)).toBe(pairs(`${b}, ${a}`));
    expect(new Set([pairs(a), pairs(b), pairs(a, "because: y, approved_by: Ann"), pairs(a, "because: x, approved_by: Bo"), pairs(a, "at_most: 5, because: x, approved_by: Ann"), sha("change: case, because: x, approved_by: Ann")]).size).toBe(6);
  });
});

// ---------------------------------------------------------------------------------------------------

const HEADER = "ITEM,OWNER,OBJECT_NAME,KIND,PART,POS,DETAIL,REF_OWNER,REF_NAME,REF_PART,REF_KIND";
const row = (item: string, name: string, kind: string, rest: Partial<Record<"owner" | "part" | "pos" | "detail" | "refOwner" | "refName" | "refPart" | "refKind", string>> = {}) =>
  [item, rest.owner ?? "SALES", name, kind, rest.part ?? "", rest.pos ?? "", rest.detail ?? "", rest.refOwner ?? "", rest.refName ?? "", rest.refPart ?? "", rest.refKind ?? ""].map((c) => `"${c}"`).join(",");
const uses = (name: string, kind: string, ref: string, refKind: string, rest = {}) => row("dependency", name, kind, { refOwner: "SALES", refName: ref, refKind, ...rest });
const END_ROW = '"end","","","","","","SALES","","","",""';
const ROWS = [
  row("object", "ORDERS", "TABLE"), row("object", "CUSTOMERS", "TABLE"), row("object", "INVOICES", "TABLE"), row("object", "TMP_IMPORT", "TABLE"), row("object", "OLD", "TABLE"),
  row("object", "ORDERS_MV", "TABLE"), row("object", "ORDERS_MV", "MATERIALIZED VIEW"), row("object", "OPEN_ORDERS", "VIEW"), row("object", "RATES", "VIEW"),
  row("object", "RATE_OF", "FUNCTION"), row("object", "CLOSE_MONTH", "PROCEDURE"), row("object", "BILLING", "PACKAGE"), row("object", "BILLING", "PACKAGE BODY"),
  row("object", "ORDERS_AUDIT", "TRIGGER"), row("object", "ORDER_SEQ", "SEQUENCE"), row("object", "CLIENTS", "SYNONYM"),
  row("column", "ORDERS", "NUMBER", { part: "ORDER_ID", pos: "1", detail: "N" }), row("column", "ORDERS", "NUMBER", { part: "CUSTOMER_ID", pos: "2", detail: "Y" }),
  row("column", "ORDERS", "DATE", { part: "ORDER_DATE", pos: "3", detail: "Y" }), row("column", "ORDERS", "TIMESTAMP(6)", { part: "UPDATED_AT", pos: "4", detail: "Y" }),
  row("column", "CUSTOMERS", "CHAR", { part: "CUSTOMER_ID", pos: "1", detail: "N" }), row("column", "INVOICES", "NUMBER", { part: "INVOICE_NO", pos: "1", detail: "N" }),
  row("key", "ORDERS", "P", { part: "ORDER_ID", pos: "1", detail: "ORDERS_PK" }), row("key", "CUSTOMERS", "P", { part: "CUSTOMER_ID", pos: "1", detail: "CUST_PK" }), row("key", "INVOICES", "U", { part: "INVOICE_NO", pos: "1", detail: "INV_UK" }),
  row("key", "ORDERS", "R", { part: "CUSTOMER_ID", pos: "1", detail: "ORDERS_FK", refOwner: "SALES", refName: "CUSTOMERS", refPart: "CUSTOMER_ID" }),
  uses("OPEN_ORDERS", "VIEW", "ORDERS", "TABLE"), uses("RATES", "VIEW", "RATE_OF", "FUNCTION"), uses("BILLING", "PACKAGE BODY", "BILLING", "PACKAGE"), uses("BILLING", "PACKAGE BODY", "INVOICES", "TABLE"),
  row("dynamic", "RATE_OF", "FUNCTION"), row("link", "HR.EXAMPLE.COM", "DATABASE LINK"), row("job", "NIGHTLY", "JOB"), row("right", "ORDERS", "GRANT"), row("right", "ORDERS", "POLICY"),
];
const CSV = [HEADER, ...ROWS, END_ROW].join("\r\n");
const stateOf = (coverage: Coverage) => Object.fromEntries(coverage.objects.map((o) => [`${o.object} ${o.kind}`, o.state]));

describe("reconcile inventory-sql", () => {
  const sql = writeInventorySql(["SALES", "HR's"]);

  test("is one statement that reads the dictionary only, never a table and never the code", () => {
    const code = sql.replace(/--[^\n]*/g, "");
    expect(code.match(/;/g)).toHaveLength(1);
    expect(code).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|ALTER|TRUNCATE|GRANT\s+\w+\s+ON|BEGIN|CALL)\b/i);
    const read = [...code.matchAll(/\b(?:FROM|JOIN)\s+(\w+)/g)].map((m) => m[1]!);
    expect(new Set(read)).toEqual(new Set(["ALL_OBJECTS", "ALL_TAB_COLUMNS", "ALL_CONSTRAINTS", "ALL_CONS_COLUMNS", "ALL_DEPENDENCIES", "ALL_SOURCE", "ALL_DB_LINKS", "ALL_SCHEDULER_JOBS", "ALL_TAB_PRIVS", "ALL_POLICIES", "DUAL"]));
    // The code of a procedure is searched, and is in no column of the result.
    expect(code.match(/\bTEXT\b/g)).toHaveLength(1);
    expect(code).toContain("REGEXP_LIKE(TEXT, ");
    expect(sql).not.toMatch(/\n\s*\n/);
    expect(Math.max(...sql.split("\n").map((l) => l.length))).toBeLessThan(2000);
  });

  test("puts schemas in as text, so that none can become SQL, and says them in the last line", () => {
    expect(sql).toContain("OWNER IN ('HR''s', 'SALES')");
    expect(sql.replace(/--[^\n]*/g, "").replace(/'(?:[^']|'')*'/g, "")).not.toContain("HR");
    expect(sql).toContain(`'HR''s,SALES' AS DETAIL`);
    const evil = writeInventorySql(["X') OR 1=1 --"]);
    expect(evil.replace(/^--[^\n]*/gm, "").replace(/'(?:[^']|'')*'/g, "")).not.toContain("1=1");
    expect(() => writeInventorySql([])).toThrow("at least one schema");
  });

  test("needs to know the schemas, from the mapping or from the command", () => {
    const dir = folder({ "reconcile.yaml": ORACLE });
    expect(run(dir, "inventory-sql").code).toBe(0);
    expect(fs.readFileSync(path.join(dir, ".reconcile/inventory.oracle.sql"), "utf8")).toBe(writeInventorySql(["SALES"]));
    expect(run(folder({ "reconcile.yaml": ORACLE.replace(", schemas: [SALES]", "") }), "inventory-sql").output).toContain("Which schemas?");
    // Before there is a mapping.
    const empty = folder();
    expect(run(empty, "inventory-sql", "--schemas", 'sales,"Hr"').code).toBe(0);
    expect(fs.readFileSync(path.join(empty, ".reconcile/inventory.oracle.sql"), "utf8")).toBe(writeInventorySql(["SALES", "Hr"]));
    expect(run(empty, "inventory-sql", "--schemas", "SALES; DROP").output).toContain("--schemas needs names of schemas");
  });
});

describe("the list of objects", () => {
  test("is read from CSV and from JSON", () => {
    const list = parseInventory(CSV, "list.csv", ["SALES"]);
    const orders = list.objects.find((o) => o.name[1] === "ORDERS" && o.kind === "table")!;
    expect(orders).toMatchObject({ primaryKey: ["ORDER_ID"], foreignKeys: [{ columns: ["CUSTOMER_ID"], parent: ["SALES", "CUSTOMERS"], parentColumns: ["CUSTOMER_ID"] }], dynamicSql: false });
    // A materialized view is one object, and so is a package with its body.
    expect(list.objects.filter((o) => ["ORDERS_MV", "BILLING"].includes(o.name[1]!)).map((o) => o.kind).sort()).toEqual(["materialized_view", "package"]);
    expect(list.objects.find((o) => o.kind === "right")!.detail).toBe("grants, row policy");
    const records = CSV.split("\r\n").slice(1).map((line) => Object.fromEntries(HEADER.toLowerCase().split(",").map((h, i) => [h, line.slice(1, -1).split('","')[i] || null])));
    for (const json of [records, { rows: records }, { results: [{ items: records }] }]) expect(parseInventory(JSON.stringify(json), "list.json")).toEqual(list);
    // Clients print how many rows there were.
    expect(parseInventory(`${CSV}\r\n40 rows selected.\r\n`, "list.csv")).toEqual(list);
  });

  test("is refused when a part of it is missing, or it is something else", () => {
    const cases: Array<[content: string, message: string]> = [
      [[HEADER, ...ROWS].join("\n"), "the last line is missing"],
      [CSV.slice(0, 900), "is not complete"],
      [CSV.replace('"NUMBER"', "NUMBER,x"), "a line that does not come from our query: number 17"],
      [CSV.replace('"object","SALES","ORDERS"', '"thing","SALES","ORDERS"'), "a line that does not come from our query: number 1 "],
      [CSV.replace('"object","SALES","ORDERS"', '"object","HR","ORDERS"'), "a line that does not come from our query: number 1 "],
      [`${CSV}\n${ROWS[0]}`, "has lines after its last line"],
      ["a,b\n1,2", "has no header with ITEM"],
      ["[1]", "row 1 is not an object"],
      ["{}", "has no list of rows"],
    ];
    for (const [content, message] of cases) expect(() => parseInventory(content, "list.csv")).toThrow(message);
    expect(() => parseInventory(CSV, "list.csv", ["SALES", "HR"])).toThrow("is the list of other schemas (SALES)");
    expect(schemaToken(["B", "A,1"])).toBe("A%2C1,B");
  });

  test("a link instead of a file is refused, for the file and for its folder", () => {
    const dir = folder({ "reconcile.yaml": ORACLE, "list.csv": CSV });
    fs.symlinkSync("list.csv", path.join(dir, "link.csv"));
    fs.symlinkSync(dir, path.join(dir, "here"));
    expect(run(dir, "inventory", "--inventory", "list.csv").code).toBe(2);
    expect(run(dir, "inventory", "--inventory", "link.csv").output).toContain("Input: ");
    expect(run(dir, "inventory", "--inventory", "link.csv").output).toContain("is a link");
    expect(run(dir, "inventory", "--inventory", "here/list.csv").output).toContain("in a folder that is a link");
    expect(run(dir, "inventory", "--inventory", "gone.csv").output).toContain("does not exist");
    expect(run(dir, "inventory").output).toContain("give its result with --inventory");
  });
});

describe("coverage: every object has a state", () => {
  const list = parseInventory(CSV, "list.csv");

  test("nothing is left without an answer", () => {
    const coverage = evaluateInventory(mappingOf(ORACLE), list);
    expect(coverage.state).toBe("not-compared");
    expect(stateOf(coverage)).toEqual({
      "SALES.BILLING package": "not-compared", "SALES.CLIENTS synonym": "not-compared", "SALES.CLOSE_MONTH procedure": "matched", "SALES.CUSTOMERS table": "not-compared",
      'SALES."HR.EXAMPLE.COM" db_link': "not-compared", "SALES.INVOICES table": "not-compared", "SALES.NIGHTLY job": "not-compared", "SALES.OLD table": "not-compared", "SALES.OPEN_ORDERS view": "not-compared",
      "SALES.ORDERS table": "not-compared", "SALES.ORDERS right": "not-compared", "SALES.ORDERS_AUDIT trigger": "not-compared", "SALES.ORDERS_MV materialized_view": "not-compared", "SALES.ORDER_SEQ sequence": "not-compared",
      "SALES.RATES view": "not-compared", "SALES.RATE_OF function": "not-compared", "SALES.TMP_IMPORT table": "out-of-scope", '"Monthly revenue" report': "matched",
    });
    const because = (name: string, kind: string) => coverage.objects.find((o) => o.object === name && o.kind === kind)!.because;
    expect(because("SALES.INVOICES", "table")).toBe("The mapping does not mention it.");
    expect(because("SALES.OLD", "table")).toContain("nobody approved that");
    expect(because("SALES.ORDER_SEQ", "sequence")).toContain("nobody approved that");
    expect(because("SALES.RATE_OF", "function")).toContain("uses dynamic SQL");
    // The dictionary knows that the view uses the function, and not what the function reads.
    expect(because("SALES.RATES", "view")).toContain("It uses SALES.RATE_OF, which has dynamic SQL");
    expect(because("SALES.ORDERS", "right")).toContain("(grants, row policy)");
    expect(because("SALES.ORDERS", "table")).toContain("No comparison of it is recorded.");
  });

  test("a check by hand is a match that says so, and it counts only with a name", () => {
    const coverage = evaluateInventory(mappingOf(ORACLE), list);
    expect(coverage.objects.filter((o) => o.handChecked).map((o) => o.because)).toEqual(["Checked by hand, and not tested here: Parallel run in March", "Checked by hand, and not tested here: Same figures as before"]);
    const without = evaluateInventory(mappingOf(ORACLE.replaceAll(", approved_by: Ann}", "}")), list);
    expect(without.objects.filter((o) => o.state === "matched" || o.state === "out-of-scope")).toEqual([]);
  });

  test("a table cannot be checked by hand, and dynamic SQL needs an answer even when the result was compared", () => {
    const by = (check: string, tables = "") => stateOf(evaluateInventory(mappingOf(ORACLE.replace("manual_checks:", `manual_checks:\n  - {${check}, because: Seen, approved_by: Ann}`).replace("out_of_scope:", `${tables}out_of_scope:`)), list));
    expect(by("object: SALES.INVOICES")["SALES.INVOICES table"]).toBe("not-compared");
    expect(by("object: SALES.RATE_OF, kind: dynamic_sql")).toMatchObject({ "SALES.RATE_OF function": "matched", "SALES.RATES view": "not-compared" });
    const mapped = mappingOf(ORACLE.replace("out_of_scope:", "  - {name: rates, tables: [{from: SALES.RATES, to: MART.RATES, key: [ID]}]}\nout_of_scope:"));
    const matched = { state: "matched" as const, because: [] };
    const runs = { state: "matched" as const, notes: [], groups: mapped.groups.map((g) => ({ name: g.name, own: "matched" as const, ...matched, tables: g.tables.map((t) => ({ group: g.name, table: t.label, to: t.toLabel, ...matched, run: "1", comparedAt: "2026-01-01T00:00:00Z" })) })) };
    const rates = (m: Mapping) => evaluateInventory(m, list, { runs }).objects.find((o) => o.object === "SALES.RATES")!;
    expect(rates(mapped)).toMatchObject({ state: "not-compared", because: expect.stringContaining("SALES.RATE_OF") });
    expect(rates({ ...mapped, manualChecks: [{ label: "x", name: ["SALES", "RATES"], kind: "dynamic_sql", because: "Reads RATES_2026", approvedBy: "Ann" }] })).toMatchObject({ state: "matched", run: "1" });
    // The state of a table comes from the record of runs, for all five states.
    for (const state of ["matched", "outdated", "different", "not-compared"] as const) {
      const changed = { ...runs, groups: runs.groups.map((g) => ({ ...g, tables: g.tables.map((t) => ({ ...t, state })) })) };
      expect(stateOf(evaluateInventory(mapped, list, { runs: changed }))["SALES.ORDERS table"]).toBe(state);
    }
  });

  test("a group passes as a whole: its broken relationship is in the state of its tables", () => {
    const mapping = mappingOf(ORACLE);
    const tables = mapping.groups[0]!.tables.map((t) => ({ group: "orders", table: t.label, to: t.toLabel, state: "matched" as const, because: [] }));
    const coverage = evaluateInventory(mapping, list, { runs: { state: "different", notes: [], groups: [{ name: "orders", state: "different", own: "different", because: ["Orders lost their customer."], tables }] } });
    expect(coverage.state).toBe("different");
    expect(coverage.objects.find((o) => o.object === "SALES.ORDERS" && o.kind === "table")).toMatchObject({ state: "different", because: "Orders lost their customer." });
  });

  test("names in the mapping that the source does not have are mentioned", () => {
    const coverage = evaluateInventory(mappingOf(ORACLE.replace("SALES.TMP_IMPORT", "SALES.TMP_IMPROT").replace("SALES.CLOSE_MONTH", "SALES.CLOSE_MONHT").replace("SALES.CUSTOMERS", "SALES.CUSTOMER")), list);
    expect(coverage.notes).toEqual(["SALES.TMP_IMPROT is out of scope, but the source does not have it.", "SALES.CLOSE_MONHT (procedure) is in 'manual_checks', but the source does not have it."]);
    expect(coverage.objects.find((o) => o.object === "SALES.CUSTOMER")!.because).toContain("the list of the source does not have it");
    expect(stateOf(coverage)).toMatchObject({ "SALES.CLOSE_MONTH procedure": "not-compared", "SALES.TMP_IMPORT table": "not-compared" });
  });

  test("SQLite is read directly, with keys, foreign keys, triggers and dynamic SQL", () => {
    const dir = folder();
    database(dir, "old.sqlite", `
      CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE);
      CREATE TABLE orders (id INTEGER, line INTEGER, customer_id INTEGER REFERENCES customers, note TEXT, PRIMARY KEY (line, id));
      CREATE UNIQUE INDEX part ON orders (note) WHERE note IS NOT NULL;
      CREATE VIEW rates AS SELECT id /* DBMS_SQL in the function behind it */ FROM orders;
      CREATE VIEW broken AS SELECT * FROM gone;
      CREATE TRIGGER audit AFTER INSERT ON orders BEGIN SELECT 1; END;`);
    const inventory = readSqliteInventory(path.join(dir, "old.sqlite"));
    expect(inventory.objects.map((o) => `${o.name} ${o.kind}${o.dynamicSql ? " dynamic" : ""}`)).toEqual(["audit trigger", "broken view", "customers table", "orders table", "rates view dynamic"]);
    expect(inventory.objects.find((o) => o.name[0] === "orders")).toMatchObject({ primaryKey: ["line", "id"], uniqueKeys: [], foreignKeys: [{ columns: ["customer_id"], parent: ["customers"], parentColumns: ["id"] }] });
    expect(inventory.objects.find((o) => o.name[0] === "customers")!.uniqueKeys).toEqual([["email"]]);
    fs.symlinkSync("old.sqlite", path.join(dir, "link.sqlite"));
    expect(() => readSqliteInventory(path.join(dir, "link.sqlite"))).toThrow("is a link");
    expect(() => readSqliteInventory(path.join(dir, "gone.sqlite"))).toThrow("does not exist");

    fs.writeFileSync(path.join(dir, "reconcile.yaml"), `version: "1.0.0"\nsource: {engine: sqlite, path: old.sqlite}\ntarget: {engine: sqlite, path: old.sqlite}\ngroups: [{name: g, tables: [{from: orders, to: orders_new, key: [id, line]}]}]\nmanual_checks: [{object: audit, kind: trigger, because: Same in the target, approved_by: Ann}]\n`);
    const { code, output } = run(dir, "inventory", "--json");
    expect(code).toBe(2);
    expect(stateOf(JSON.parse(output))).toEqual({ "audit trigger": "matched", "broken view": "not-compared", "customers table": "not-compared", "orders table": "not-compared", "rates view": "not-compared" });
  });
});

// ---------------------------------------------------------------------------------------------------

const DEPS = "OWNER,NAME,TYPE,REFERENCED_OWNER,REFERENCED_NAME,REFERENCED_TYPE,REFERENCED_LINK_NAME";
const oracle = (inputs: LineageInput[], mapping?: Mapping) => buildLineage(inputs, { engine: "oracle", mapping });
const edgesOf = (input: LineageInput) => oracle([input]).edges.map((e) => `${e.from} -> ${e.to} ${e.kind} ${e.provenance}`);

describe("lineage: what each source knows", () => {
  test("1. ALL_DEPENDENCIES", () => {
    const content = `${DEPS}\nSALES,OPEN_ORDERS,VIEW,SALES,ORDERS,TABLE,\nSALES,OPEN_ORDERS,VIEW,SYS,STANDARD,PACKAGE,\nSALES,LOADER,PACKAGE BODY,SYS,DBMS_SQL,PACKAGE,\nSALES,LOADER,PACKAGE BODY,SALES,LOADER,PACKAGE,\nSALES,LOADER,PACKAGE BODY,HR,PEOPLE,TABLE,HRDB\n`;
    const input = readDependencies(content, "deps.csv");
    expect(edgesOf(input)).toEqual(["SALES.ORDERS -> SALES.OPEN_ORDERS object database", '"HR.PEOPLE@HRDB" -> SALES.LOADER object database']);
    expect(oracle([input]).holes).toEqual([{ object: "SALES.LOADER", because: expect.stringContaining("dynamic SQL") }]);
    expect(input.notes[0]).toContain("nobody can tell whether it is complete");
    expect(readDependencies(`${content}end,SALES,,,,,\n`, "deps.csv", ["SALES"]).notes).toEqual([]);
    expect(() => readDependencies(`${content}end,HR,,,,,\n`, "deps.csv", ["SALES"])).toThrow("other schemas");
    expect(() => readDependencies(`${DEPS}\nend,,,,,,\nSALES,A,VIEW,SALES,B,TABLE,\n`, "deps.csv")).toThrow("lines after its last line");
    expect(() => readDependencies(`${content}SALES,A`, "deps.csv")).toThrow("another number of values");
    // Our own list of objects has the dependencies too, and always says where it ends.
    expect(edgesOf(readDependencies(CSV, "list.csv"))).toEqual(["SALES.INVOICES -> SALES.BILLING object database", "SALES.ORDERS -> SALES.OPEN_ORDERS object database", "SALES.RATE_OF -> SALES.RATES object database"]);
    expect(() => readDependencies([HEADER, ...ROWS].join("\n"), "list.csv")).toThrow("the last line is missing");
  });

  test("2. the export of the migration agent: columns come from an AI, and are holes until somebody reviews them", () => {
    const json = JSON.stringify({ edges: [
      { source: "SALES.ORDERS", target: "MART.ORDERS", kind: "object" },
      { source: "SALES.ORDERS.AMOUNT", target: "MART.ORDERS.AMOUNT", kind: "column", confidence: 0.8 },
      { source: "SALES.ORDERS.TAX", target: "MART.ORDERS.TAX", kind: "column", reviewed: true },
      { source: "SALES.ORDERS", target: "Revenue per month", kind: "object", target_kind: "Power BI" },
    ] });
    const lineage = oracle([readMigrationAgent(json, "agent.json")]);
    expect(lineage.edges.map((e) => [e.to, e.provenance, e.reviewed])).toEqual([["MART.ORDERS.AMOUNT", "ai", false], ["MART.ORDERS.TAX", "ai", true], ["MART.ORDERS", "tool", undefined], ['"Revenue per month"', "tool", undefined]]);
    expect(lineage.holes).toEqual([{ object: "MART.ORDERS.AMOUNT", because: "An AI says that it comes from SALES.ORDERS.AMOUNT, and nobody has reviewed that (confidence 0.8)." }]);
    // Only the word true counts as a review.
    const csv = (reviewed: string) => oracle([readMigrationAgent(`SOURCE,SOURCE_COLUMN,TARGET,TARGET_COLUMN,REVIEWED\nSALES.ORDERS,AMOUNT,MART.ORDERS,AMOUNT,${reviewed}\n`, "agent.csv")]).holes.length;
    expect(["true", "TRUE", "false", "", "maybe"].map(csv)).toEqual([0, 0, 1, 1, 1]);
    // A person who writes the same edge has reviewed it.
    const person = readManualLineage("edges: [{from: SALES.ORDERS.AMOUNT, to: MART.ORDERS.AMOUNT, kind: column}]", "manual.yaml");
    expect(oracle([readMigrationAgent(json, "agent.json"), person]).holes).toEqual([]);
    expect(() => readMigrationAgent('{"things": []}', "agent.json")).toThrow("has no list called edges");
    expect(() => readMigrationAgent('[{"source": "A"}]', "agent.json")).toThrow("no source or no target");
  });

  test("3. GET_LINEAGE", () => {
    const header = "SOURCE_OBJECT_DOMAIN,SOURCE_OBJECT_DATABASE,SOURCE_OBJECT_SCHEMA,SOURCE_OBJECT_NAME,SOURCE_COLUMN_NAME,SOURCE_STATUS,TARGET_OBJECT_DOMAIN,TARGET_OBJECT_DATABASE,TARGET_OBJECT_SCHEMA,TARGET_OBJECT_NAME,TARGET_COLUMN_NAME,TARGET_STATUS,DISTANCE";
    const input = readGetLineage(`${header}\nTABLE,ANALYTICS,MART,ORDERS,,ACTIVE,VIEW,ANALYTICS,MART,Daily,,ACTIVE,1\nTABLE,ANALYTICS,MART,ORDERS,AMOUNT,ACTIVE,VIEW,ANALYTICS,MART,LAST,SUM,ACTIVE,5\nTABLE,ANALYTICS,MART,ORDERS,,ACTIVE,VIEW,,,,,MASKED,2\n`, "get.csv");
    expect(edgesOf(input)).toEqual(["ANALYTICS.MART.ORDERS.AMOUNT -> ANALYTICS.MART.LAST.SUM column database", 'ANALYTICS.MART.ORDERS -> ANALYTICS.MART."Daily" object database']);
    expect(input.notes).toEqual(["get.csv: GET_LINEAGE stops after 5 steps. Ask it again for what comes after ANALYTICS.MART.LAST."]);
    expect(input.holes).toEqual([{ object: "ANALYTICS.MART.ORDERS", because: "Snowflake hides what reads it from this role." }]);
    expect(edgesOf(readGetLineage('[{"SOURCE_OBJECT_NAME": "A", "TARGET_OBJECT_NAME": "B", "DISTANCE": 1}]', "get.json"))).toEqual(["A -> B object database"]);
    expect(() => readGetLineage('[{"a": 1}]', "get.json")).toThrow("does not come from GET_LINEAGE");
  });

  const manifest = JSON.stringify({
    nodes: {
      "model.shop.daily": { resource_type: "model", database: "analytics", schema: "mart", alias: "daily", name: "daily", relation_name: "analytics.mart.daily", depends_on: { nodes: ["source.shop.raw.orders", "seed.shop.gone", "macro.dbt.x"] } },
      "test.shop.unique": { resource_type: "test", name: "unique", depends_on: { nodes: ["model.shop.daily"] } },
    },
    sources: { "source.shop.raw.orders": { resource_type: "source", database: "analytics", schema: "mart", identifier: "orders", name: "orders" } },
    exposures: { "exposure.shop.board": { name: "Revenue board", type: "dashboard", depends_on: { nodes: ["model.shop.daily"] } } },
  });

  test("4. dbt", () => {
    const input = readDbtManifest(manifest, "manifest.json");
    expect(edgesOf(input)).toEqual(['ANALYTICS.MART.DAILY -> "Revenue board" object tool', "ANALYTICS.MART.ORDERS -> ANALYTICS.MART.DAILY object tool"]);
    expect(input.holes).toEqual([{ object: "analytics.mart.daily", because: "It reads seed.shop.gone, which the manifest does not have." }]);
    expect(() => readDbtManifest("{}", "manifest.json")).toThrow("is not the manifest.json of dbt");
    // From Oracle through the target to a report outside of both.
    expect(oracle([input], mappingOf(ORACLE)).downstreamImpact("SALES.ORDERS")).toEqual([{ name: "ANALYTICS.MART.DAILY", kind: "dbt model" }, { name: "ANALYTICS.MART.ORDERS", kind: "table" }, { name: '"Revenue board"', kind: "dashboard" }]);
  });

  test("5. data contracts", () => {
    const template = fs.readFileSync(path.resolve(import.meta.dir, "../skills/packs/open-data-product/templates/contract.odcs.yaml"), "utf8");
    const input = readContractLineage(template, "contract.odcs.yaml");
    expect(input.edges.map((e) => [e.from, e.to, e.provenance, e.detail])).toEqual([["raw.customers", "customer_orders_daily", "person", "for customer_email_hash"], ["raw.orders", "customer_orders_daily", "person", "for discount_cents, net_revenue_cents"]]);
    expect(input.holes).toEqual([]);
    expect(readContractLineage(template.replace("        transformSourceObjects: [raw.customers]", "        #"), "c.yaml").holes).toEqual([{ object: "customer_orders_daily, column customer_email_hash", because: expect.stringContaining("transformSourceObjects") }]);
    expect(() => readContractLineage("kind: DataProduct", "c.yaml")).toThrow("is not a data contract");
    expect(() => readContractLineage(template.replace("[raw.customers]", "raw.customers"), "c.yaml")).toThrow("has to be a list of names");
  });

  test("6. a person", () => {
    const input = readManualLineage('edges:\n  - {from: SALES.ORDERS, to: Sales sheet of Bo, to_kind: spreadsheet, detail: Every Monday}\n', "manual.yaml");
    expect(oracle([input]).edges).toEqual([{ from: "SALES.ORDERS", to: '"Sales sheet of Bo"', kind: "object", provenance: "person", detail: "Every Monday" }]);
    for (const [content, message] of [["edges: [{from: A}]", "needs 'from' and 'to'"], ["edges: [{from: A, to: B, provenance: ai}]", "unknown field 'provenance'"], ["edge: []", "unknown field 'edge'"], ["edges: [{from: A, to: B, kind: x}]", "object or column"], ["a: [", "manual.yaml:1"]] as const) expect(() => readManualLineage(content, "manual.yaml")).toThrow(message);
  });

  test("the merged file can be read again, and nothing else can", () => {
    const input = readDbtManifest(manifest, "manifest.json");
    expect(readLineage(writeLineage(input), "lineage.json")).toEqual(input);
    for (const bad of ["x", "[]", '{"edges": [{"from": "A", "to": "B", "kind": "object"}]}', '{"edges": [], "more": 1}', '{"edges": [{"from": "A", "to": "B", "kind": "object", "provenance": "ai", "reviewed": "true"}]}']) expect(() => readLineage(bad, "lineage.json")).toThrow("lineage.json");
  });
});

describe("lineage: what follows from it", () => {
  const list = parseInventory(CSV, "list.csv");
  const mapping = mappingOf(ORACLE);

  test("objects that nobody listed", () => {
    const person = readManualLineage("edges: [{from: SALES.ORDERS, to: Sales sheet, to_kind: spreadsheet}, {from: SALES.ORDERS, to: Monthly revenue, to_kind: report}]", "m.yaml");
    const lineage = buildLineage([person], { engine: "oracle", mapping, inventory: list });
    const unlisted = lineage.unlistedObjects.map((o) => o.name);
    expect(unlisted).toEqual(expect.arrayContaining(['"Sales sheet"', "SALES.INVOICES", "SALES.OPEN_ORDERS", "SALES.BILLING"]));
    for (const known of ["SALES.ORDERS", '"Monthly revenue"', "ANALYTICS.MART.ORDERS"]) expect(unlisted).not.toContain(known);
    // The database does not know the sheet, so only the lineage brings it into the coverage.
    expect(stateOf(evaluateInventory(mapping, list, { lineage }))['"Sales sheet" spreadsheet']).toBe("not-compared");
  });

  test("a short name is completed, when only one object can be meant", () => {
    const short = [readManualLineage("edges: [{from: ORDERS, to: Sheet}]", "m.yaml")];
    expect(oracle(short, mapping).edges[0]!.from).toBe("SALES.ORDERS");
    const open = oracle(short, mappingOf(ORACLE.replace(", schemas: [SALES]", "")));
    expect(open.holes).toEqual([{ object: "ORDERS", because: "It can mean ANALYTICS.MART.ORDERS or SALES.ORDERS. Write its full name." }]);
  });

  test("tables that belong together, the order, and what a table concerns", () => {
    const lineage = buildLineage([], { engine: "oracle", mapping, inventory: list });
    expect(lineage.suggestedGroups).toEqual([["SALES.CUSTOMERS", "SALES.ORDERS", "SALES.OPEN_ORDERS"], ["SALES.INVOICES"], ["SALES.OLD"], ["SALES.ORDERS_MV"], ["SALES.RATES"], ["SALES.TMP_IMPORT"]]);
    const order = lineage.migrationOrder;
    expect(order.indexOf("SALES.CUSTOMERS")).toBeLessThan(order.indexOf("SALES.ORDERS"));
    expect(order.indexOf("SALES.ORDERS")).toBeLessThan(order.indexOf("SALES.OPEN_ORDERS"));
    expect(lineage.cycles).toEqual([]);
    // A foreign key is no flow of data.
    expect(lineage.downstreamImpact("SALES.CUSTOMERS")!.map((o) => o.name)).toEqual(["ANALYTICS.MART.CUSTOMERS"]);
    expect(lineage.downstreamImpact("SALES.ORDERS")!.map((o) => o.name)).toEqual(["ANALYTICS.MART.ORDERS", "SALES.OPEN_ORDERS"]);
    expect(lineage.downstreamImpact("SALES.NOTHING")).toBeUndefined();
  });

  test("cycles are named, and the order stays the same whatever comes first", () => {
    const edges = ["{from: A, to: B}", "{from: B, to: C}", "{from: C, to: B}", "{from: C, to: D}", "{from: X, to: A}", "{from: D, to: D}"];
    const read = (list: string[]) => oracle([readManualLineage(`edges: [${list.join(", ")}]`, "m.yaml")]);
    const lineage = read(edges);
    expect(lineage.cycles).toEqual([["B", "C"]]);
    expect(lineage.migrationOrder).toEqual(["X", "A", "B", "C", "D"]);
    expect(read([...edges].reverse())).toMatchObject({ migrationOrder: lineage.migrationOrder, suggestedGroups: lineage.suggestedGroups, edges: lineage.edges });
    const long = Array.from({ length: 20_000 }, (_, i) => `N${i},N${i + 1}`).join("\n");
    expect(oracle([readMigrationAgent(`SOURCE,TARGET\n${long}`, "long.csv")]).migrationOrder.at(-1)).toBe("N20000");
  });

  test("the command merges all sources, and says what a table concerns", () => {
    const dir = folder({
      "reconcile.yaml": ORACLE, "list.csv": CSV,
      "a.yaml": "edges: [{from: SALES.ORDERS, to: Sheet A, to_kind: spreadsheet}]", "b.yaml": "edges: [{from: SALES.ORDERS, to: Sheet B, to_kind: spreadsheet}]",
      "agent.csv": "SOURCE,TARGET,KIND\nSALES.ORDERS.A,MART.ORDERS.A,column\n",
    });
    const { code, output } = run(dir, "lineage", "--manual", "a.yaml", "--manual=b.yaml", "--sf-lineage", "agent.csv", "--deps", "list.csv", "--impact", "SALES.ORDERS");
    expect(code).toBe(2);
    expect(output).toContain('When SALES.ORDERS is wrong, so are: ANALYTICS.MART.ORDERS, SALES.OPEN_ORDERS (view), "Sheet A" (spreadsheet), "Sheet B" (spreadsheet).');
    expect(output).toContain("by where they come from: 3 database, 0 tool, 1 ai, 2 person.");
    expect(run(dir, "status", "--lineage", ".reconcile/lineage.json", "--inventory", "list.csv").output).toContain('This also concerns: ANALYTICS.MART.ORDERS, SALES.OPEN_ORDERS, "Sheet A", "Sheet B".');
    expect(run(dir, "lineage", "--manual", "a.yaml", "--impact", "SALES.NOTHING").output).toContain("The lineage does not know 'SALES.NOTHING'.");
    expect(run(dir, "lineage").output).toContain("needs at least one source");
  });
});

// ---------------------------------------------------------------------------------------------------

describe("reconcile plan", () => {
  const list = parseInventory(CSV, "list.csv");
  const plan = buildReconcilePlan(list, buildLineage([], { engine: "oracle", inventory: list }), { target: { engine: "snowflake", database: "ANALYTICS" } });

  test("drafts a mapping that can be read, and approves nothing in it", () => {
    const mapping = mappingOf(plan.yaml);
    expect(plan.yaml.replace(/^#.*$/gm, "").replace("Without 'approved_by'", "")).not.toContain("approved_by");
    const [group] = mapping.groups;
    expect(group!.tables.map((t) => t.label)).toEqual(["SALES.CUSTOMERS", "SALES.ORDERS", "SALES.OPEN_ORDERS"]);
    expect(group!.tables[1]).toMatchObject({ key: [{ column: "ORDER_ID", type: "text" }], load: { mode: "delta", changedBy: "UPDATED_AT", fullCheckText: "7d" }, slices: { by: "ORDER_DATE", size: "month" } });
    expect(group!.tables[0]).toMatchObject({ key: [{ column: "CUSTOMER_ID", type: "char" }], load: { mode: "full" } });
    expect(group!.relations.map((r) => r.label)).toEqual(["SALES.ORDERS.CUSTOMER_ID in SALES.CUSTOMERS.CUSTOMER_ID"]);
    expect(mapping.groups.find((g) => g.name === "invoices")!.tables[0]!.key).toEqual([{ column: "INVOICE_NO", type: "text" }]);
    expect(mapping.maxParallelReads).toBe(4);
    expect(mapping.manualChecks.every((m) => m.approvedBy === undefined)).toBe(true);
    // Everything of the source is in the draft, so nothing is forgotten, and nothing counts yet.
    expect(evaluateInventory(mapping, list).objects.filter((o) => o.because === "The mapping does not mention it." || o.state === "matched")).toEqual([]);
  });

  test("asks what the dictionary does not say", () => {
    expect(plan.questions).toEqual(expect.arrayContaining([expect.stringContaining("SALES.OPEN_ORDERS has no key"), expect.stringContaining("does every update and every deletion change UPDATED_AT?"), expect.stringContaining("SALES.RATE_OF (function) uses dynamic SQL")]));
  });

  test("works for SQLite before there is a mapping, also with unusual names", () => {
    const dir = folder();
    database(dir, "old.sqlite", `CREATE TABLE "Order lines, all" ("Line #" INTEGER PRIMARY KEY, order_id INTEGER REFERENCES orders(id), modified_at TEXT); CREATE TABLE orders (id INTEGER PRIMARY KEY, created_at TEXT); CREATE TABLE yes (note TEXT);`);
    expect(run(dir, "plan").output).toContain("needs the objects of the source");
    const { code, output } = run(dir, "plan", "--db", "old.sqlite", "--target", "new.sqlite");
    expect(code).toBe(0);
    expect(output).toContain("yes has no key");
    fs.copyFileSync(path.join(dir, ".reconcile/reconcile.draft.yaml"), path.join(dir, "reconcile.yaml"));
    const mapping = readMapping(path.join(dir, "reconcile.yaml"));
    expect(mapping.source.path).toBe(path.join(dir, "old.sqlite"));
    expect(mapping.groups.map((g) => [g.name, g.tables.map((t) => t.from[0])])).toEqual([["orders", ["orders", "Order lines, all"]], ["yes", ["yes"]]]);
    // The draft is good enough to compare with.
    fs.copyFileSync(path.join(dir, "old.sqlite"), path.join(dir, "new.sqlite"));
    expect(run(dir, "compare").code).toBe(0);
  });

  test("warns about settings of the loader that would damage the target", () => {
    const mapping = mappingOf(ORACLE);
    const rules = (config: unknown) => validateLoaderConfig(config, mapping).map((f) => `${f.level} ${f.rule}${f.table ? ` ${f.table}` : ""}`);
    expect(rules({ mode: "none" })).toEqual(["error adds-rows-again"]);
    expect(rules({ concurrency: 2 })).toEqual(["error adds-rows-again"]);
    expect(rules({ mode: "full-replace" })).toEqual(["warning empties-target"]);
    expect(rules({ mode: "watermark" })).toEqual(["warning duplicates-changes", "warning keeps-deleted-rows"]);
    expect(rules({ mode: "watermark", trackModifications: true })).toEqual(["warning keeps-deleted-rows"]);
    expect(rules({ mode: "watermark", trackDeletions: true, trackModifications: "true" })).toEqual(["warning duplicates-changes"]);
    expect(rules({ mode: "watermark", trackModifications: true, trackDeletions: true, maxParallelReads: 8 })).toEqual([]);
    expect(rules({ mode: "watermark", trackModifications: true, trackDeletions: true, maxParallelReads: 9 })).toEqual(["warning too-many-reads"]);
    expect(validateLoaderConfig({ mode: "full-replace", concurrency: 99 }, mapping)[1]!.message).toContain("We cannot enforce the limit on another loader.");
    expect(rules({ mode: "swarm" })).toEqual(["error unknown-mode"]);
    const good = { mode: "watermark", trackModifications: true, trackDeletions: true };
    expect(rules({ ...good, tables: [{ table: "sales.orders" }, { table: "SALES.NOTES", mode: "none" }] })).toEqual(["warning not-in-mapping SALES.NOTES", "error adds-rows-again SALES.NOTES", "warning not-loaded SALES.CUSTOMERS"]);
    expect(() => rules({ tables: [{}] })).toThrow("does not name its 'table'");
  });

  test("the command fails for an error in these settings, and shows a warning", () => {
    const dir = folder({ "reconcile.yaml": ORACLE, "bad.yaml": "mode: none\n", "warn.json": '{"mode": "full-replace"}', "empty.yaml": "tables: []\n", "x.yaml": "a: [" });
    expect(run(dir, "plan", "--loader-config", "bad.yaml")).toMatchObject({ code: 1, output: expect.stringContaining("adds every row again on a second run") });
    expect(run(dir, "plan", "--loader-config", "warn.json")).toMatchObject({ code: 0, output: expect.stringContaining("empties the target first") });
    expect(run(dir, "plan", "--loader-config", "x.yaml")).toMatchObject({ code: 2, output: expect.stringContaining("x.yaml:1") });
    expect(fs.existsSync(path.join(dir, ".reconcile"))).toBe(false);
  });
});

describe("transformSourceObjects in contracts", () => {
  const contract = (objects: string) => parseYaml(`kind: DataContract\nid: c\nversion: 1.0.0\nschema:\n  - name: orders\n    properties:\n      - {name: net, transformLogic: a - b${objects}}\n`).value as Record<string, unknown>;
  const changes = (from: string, to: string) => compareContracts(contract(from), contract(to)).map((c) => `${c.kind}: ${c.message}`);
  const list = (names: string) => `, transformSourceObjects: [${names}]`;

  test("a change of the sources is reported", () => {
    expect(changes(list("raw.a"), list("raw.a, raw.b"))).toEqual(["unclear: column 'orders.net' is calculated from other objects: raw.a, raw.b, before raw.a. Its values can mean something else."]);
    expect(changes(list("raw.a, raw.b"), list("raw.b, raw.a"))).toEqual([]);
    expect(changes("", list("raw.a"))).toEqual(["detail: column 'orders.net' now says what it is calculated from: raw.a."]);
    expect(changes(list("raw.a"), "")).toEqual(["unclear: column 'orders.net' no longer says what it is calculated from. Before: raw.a."]);
  });
});

describe("the options", () => {
  test("every option in the help is known to `sdd`, and each command refuses those of others", () => {
    const help = run(root, "--help").output;
    const flags = [...new Set([...help.matchAll(/--([a-z][a-z-]*)/g)].map((m) => m[1]!))];
    expect(flags.length).toBeGreaterThan(30);
    expect(findFlagProblems("reconcile", Object.fromEntries(flags.map((f) => [f, "x"])))).toEqual([]);
    expect(findFlagProblems("reconcile", { ledger: true })).toEqual(["Option '--ledger' needs a value."]);
    const dir = folder({ "reconcile.yaml": ORACLE });
    expect(run(dir, "status", "--rule", "x").output).toContain("--rule is not for 'reconcile status'.");
    expect(run(dir, "record-load", "--rehearsal=yes").output).toContain("--rehearsal takes no value.");
  });

  test("an agent of the Factory cannot approve", () => {
    expect(refuseAgent("reconcile", "approve", { SDD_FACTORY_ROLE: "implementer" })).toContain("Not available to you");
    expect(refuseAgent("reconcile", "status", { SDD_FACTORY_ROLE: "implementer" })).toBeNull();
  });
});
