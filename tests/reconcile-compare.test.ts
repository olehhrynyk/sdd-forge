import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canBeApproved, explainChange, kindsOfChange, type Value } from "../src/reconcile/changes.ts";
import { runReconcileCli } from "../src/reconcile/command.ts";
import type { Details, Report } from "../src/reconcile/report.ts";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-reconcile-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const SOURCE = `
  CREATE TABLE customers (id INTEGER, name TEXT);
  INSERT INTO customers VALUES (1, 'Ann'), (2, 'Bo');
  CREATE TABLE orders (id INTEGER, customer_id INTEGER, amount REAL, status TEXT, created_at TEXT);
  INSERT INTO orders VALUES
    (1, 1, 100.25, 'open', '2026-01-10 10:00:00'),
    (2, 1, 250.5, 'paid', '2026-01-31 23:30:00'),
    (3, 2, 0, 'paid', '2026-02-01 00:30:00'),
    (4, 2, 75.125, NULL, '2026-02-15 01:00:00');
`;
const TABLES = `
      - {from: customers, to: customers, key: [id]}
      - from: orders
        to: orders
        key: [id]`;

interface Case {
  /** Runs after SOURCE, only in the target. */
  change?: string;
  /** Runs after SOURCE, only in the source. */
  before?: string;
  /** Replaces the tables of the group. */
  tables?: string;
  /** More lines for the table orders. */
  orders?: string;
  /** More lines for the group, and for the file. */
  group?: string;
  end?: string;
  files?: Record<string, string>;
  args?: string[];
}

let made = 0;
function compare({ change = "", before = "", tables = TABLES, orders = "", group = "", end = "", files = {}, args = [] }: Case) {
  const dir = path.join(root, `case-${++made}`);
  fs.mkdirSync(dir);
  for (const [name, more] of [["old.sqlite", before], ["new.sqlite", change]] as const) {
    const db = new Database(path.join(dir, name));
    db.exec(SOURCE + more);
    db.close();
  }
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  fs.writeFileSync(
    path.join(dir, "reconcile.yaml"),
    `version: "1.0.0"\nsource: {engine: sqlite, path: old.sqlite}\ntarget: {engine: sqlite, path: new.sqlite}\ngroups:\n  - name: shop\n    tables:${tables}${orders}${group}${end}\n`,
  );
  const lines: string[] = [];
  const code = runReconcileCli(["compare", ...args], (line) => lines.push(line), dir);
  const read = <T>(name: string) => JSON.parse(fs.readFileSync(path.join(dir, ".reconcile", name), "utf8")) as T;
  const exists = fs.existsSync(path.join(dir, ".reconcile/report.json"));
  const report = exists ? read<Report>("report.json") : undefined;
  return {
    dir,
    code,
    output: lines.join("\n"),
    report: report!,
    details: exists ? read<Details>("details.json") : undefined!,
    /** Such as `orders.amount number 2`. */
    found: (report?.differences ?? []).map((d) => [`${d.object}${d.column ? `.${d.column}` : ""}`, d.kind, d.rows].filter((x) => x !== undefined).join(" ")),
  };
}

const APPROVED = "because: Agreed, approved_by: Data owner";

describe("reconcile compare: a correct migration", () => {
  test("matches, and says what it compared", () => {
    const { code, report, output } = compare({});
    expect(code).toBe(0);
    expect(report.state).toBe("matched");
    expect(report.differences).toEqual([]);
    expect(report.notCompared).toEqual([]);
    expect(report.groups[0]!.tables[1]!.checks.map((c) => `${c.check}: ${c.state}. ${c.detail}`)).toEqual([
      "structure: matched. 5 columns compared.",
      "rows: matched. 4 rows in the source, 4 in the target.",
      "rows and keys counted: matched. The same on both sides.",
    ]);
    expect(output).toContain("No cut-off was named.");
    expect(compare({ args: ["--cut-off", "2026-03-01T00:00:00Z"] }).output).toContain("data as of 2026-03-01T00:00:00Z");
  });

  test("order of the rows, 100 or 100.0, upper and lower case of names, and empty tables do not matter", () => {
    const { code } = compare({
      before: "CREATE TABLE Empty (id INTEGER, n INTEGER); CREATE TABLE numbers (id INTEGER, n INTEGER); INSERT INTO numbers VALUES (1, 100), (2, 200);",
      change: "CREATE TABLE empty (id INTEGER, n INTEGER); CREATE TABLE numbers (ID INTEGER, N REAL); INSERT INTO numbers VALUES (2, 200.0), (1, 100.0);",
      tables: `${TABLES}\n      - {from: EMPTY, to: empty, key: [ID]}\n      - {from: numbers, to: NUMBERS, key: [id]}`,
    });
    expect(code).toBe(0);
  });

  test("before and after a change, both tables can be in one file", () => {
    const dir = compare({}).dir;
    const db = new Database(path.join(dir, "old.sqlite"));
    db.exec("CREATE TABLE orders_new AS SELECT * FROM orders");
    db.close();
    fs.writeFileSync(
      path.join(dir, "reconcile.yaml"),
      `version: "1.0.0"\nsource: {engine: sqlite, path: old.sqlite}\ntarget: {engine: sqlite, path: old.sqlite}\ngroups:\n  - {name: orders, tables: [{from: orders, to: orders_new, key: [id]}]}\n`,
    );
    const lines: string[] = [];
    expect(runReconcileCli(["compare", "--json"], (l) => lines.push(l), dir)).toBe(2);
    expect(JSON.parse(lines[0]!).notCompared).toEqual([{ object: "customers", because: "The mapping does not mention it." }]);
  });
});

describe("reconcile compare: every known error is found, and only that one", () => {
  const cases: Array<[name: string, change: string, found: string[]]> = [
    // The four errors that counts, keys and sums do not show.
    ["amounts exchanged between two rows", "UPDATE orders SET amount = CASE id WHEN 1 THEN 250.5 ELSE 100.25 END WHERE id < 3", ["orders.amount number 2"]],
    ["another text", "UPDATE orders SET status = 'sent' WHERE id = 1", ["orders.status text 1"]],
    ["dates moved by a day", "UPDATE orders SET created_at = datetime(created_at, '+1 day')", ["orders.created_at moved+1d 4"]],
    ["NULL instead of 0", "UPDATE orders SET amount = NULL WHERE id = 3", ["orders.amount zero-to-null 1"]],

    ["a missing row", "DELETE FROM orders WHERE id = 2", ["orders rows-missing 1"]],
    ["a row that was deleted in the source", "INSERT INTO orders VALUES (9, 1, 1, 'open', '2026-01-01 00:00:00')", ["orders rows-extra 1"]],
    ["one row lost and another one added", "UPDATE orders SET id = 9 WHERE id = 2", ["orders rows-missing 1", "orders rows-extra 1"]],
    ["a full load that ran twice", "INSERT INTO orders SELECT * FROM orders", ["orders key-twice-in-target 4"]],
    // 01:00 became 00:00, which could also be a lost time. The other rows decide.
    ["another time zone", "UPDATE orders SET created_at = datetime(created_at, '-1 hour')", ["orders.created_at moved-1h 4"]],
    ["the time of day lost", "UPDATE orders SET created_at = date(created_at)", ["orders.created_at time-lost 4"]],
    ["rounded amounts", "UPDATE orders SET amount = round(amount, 1)", ["orders.amount rounded-1 2"]],
    ["cents instead of euros", "UPDATE orders SET amount = amount * 100", ["orders.amount times-100 3"]],
    ["two causes in one column", "UPDATE orders SET status = upper(status); UPDATE orders SET status = 'x' WHERE id = 1", ["orders.status case 2", "orders.status text 1"]],
    ["numbers stored as text", "CREATE TABLE o AS SELECT id, customer_id, amount, status, created_at FROM orders; DROP TABLE orders; CREATE TABLE orders (id INTEGER, customer_id TEXT, amount REAL, status TEXT, created_at TEXT); INSERT INTO orders SELECT * FROM o; DROP TABLE o", ["orders.customer_id column-type", "orders.customer_id type 4"]],
    ["a missing column", "ALTER TABLE orders DROP COLUMN status", ["orders.status column-missing"]],
    ["a missing table", "DROP TABLE orders", ["orders table-missing"]],
  ];
  for (const [name, change, found] of cases) {
    test(name, () => {
      const result = compare({ change });
      expect(result.found).toEqual(found);
      expect(result.code).toBe(1);
      expect(result.report.groups[0]!.tables.map((t) => t.state)).toEqual(["matched", "different"]);
    });
  }

  test("ids that a floating-point number would round", () => {
    const table = "CREATE TABLE big (id INTEGER, ref INTEGER); INSERT INTO big VALUES";
    const result = compare({ before: `${table} (1, 9007199254740993)`, change: `${table} (1, 9007199254740992)`, tables: `${TABLES}\n      - {from: big, to: big, key: [id]}` });
    expect(result.found).toEqual(["big.ref number 1"]);
  });

  test("without a key, only the number of rows is known", () => {
    const result = compare({ change: "UPDATE customers SET name = 'Al' WHERE id = 1", tables: "\n      - {from: customers, to: customers}\n      - {from: orders, to: orders}" });
    expect(result.found).toEqual(["customers rows-missing 1", "customers rows-extra 1"]);
    expect(result.output).toContain("Without a key, nobody can tell");
  });

  test("a key that is not unique in the source is not a key", () => {
    const more = "INSERT INTO orders VALUES (4, 1, 1, 'x', '2026-01-01 00:00:00')";
    expect(compare({ before: more, change: more }).found).toEqual(["orders key-twice-in-source 1", "orders key-twice-in-target 1"]);
  });
});

describe("reconcile compare: is that everything?", () => {
  test("a table nobody listed is named, and the exit code is 2", () => {
    const { code, report } = compare({ before: "CREATE TABLE notes (id INTEGER); CREATE VIEW open_orders AS SELECT * FROM orders" });
    expect(code).toBe(2);
    expect(report.state).toBe("not-compared");
    expect(report.notCompared).toEqual(["notes", "open_orders"].map((object) => ({ object, because: "The mapping does not mention it." })));
  });

  test("leaving something out needs an approval, for a table, a column and rows", () => {
    const extra = { before: "CREATE TABLE notes (id INTEGER)", change: "ALTER TABLE orders DROP COLUMN status; DELETE FROM orders WHERE id < 3" };
    const left = (approval: string) => ({
      ...extra,
      orders: `\n        only_rows: {source: "id >= 3 -- the new ones", because: Old ones stay${approval}}`,
      end: `\nout_of_scope:\n  - {object: notes, because: Never used${approval}}\n  - {object: orders.status, because: Never used${approval}}`,
    });
    const approved = compare(left(", approved_by: Data owner"));
    expect(approved.code).toBe(0);
    expect(approved.report.outOfScope.map((o) => o.object)).toEqual(["notes", "orders.status"]);
    expect(approved.output).toContain("rows left out: matched. 2 rows of 4 in the source: Old ones stay (Data owner)");

    const open = compare(left(""));
    expect(open.code).toBe(2);
    expect(open.report.notCompared.map((n) => n.object)).toEqual(["orders, rows left out", "orders, column status", "notes"]);
  });

  test("a mistake in the mapping never looks like a match", () => {
    for (const orders of ["\n        slices: {by: created, size: month}", "\n        totals: [{by: status, sum: [amuont]}]", "\n        columns: {nothing: id2}"]) {
      const { code, report } = compare({ orders });
      expect(code).toBe(2);
      expect(report.notCompared[0]!.because).toContain("The mapping names columns that orders does not have");
    }
    const lost = compare({ tables: `${TABLES}\n      - {from: gone, to: gone, key: [id]}` });
    expect(lost.code).toBe(2);
    expect(lost.report.notCompared[0]!.because).toContain("The source has no gone");
  });

  test("less depth needs a reason, and the report shows what it could not see", () => {
    const orders = (depth: string) => ({ change: "UPDATE orders SET amount = CASE id WHEN 1 THEN 250.5 ELSE 100.25 END WHERE id < 3", orders: `\n        depth: ${depth}\n        because: Too large` });
    const totals = compare(orders("totals"));
    expect(totals.code).toBe(0);
    expect(totals.output).toContain("Values that were exchanged between rows would not show.");
    expect(compare({ ...orders("totals"), change: "UPDATE orders SET amount = NULL WHERE id = 3" }).details.differences.D1).toContainEqual({ key: ["number of values"], source: "4", target: "3" });
    expect(compare(orders("structure")).output).toContain("orders -> orders: matched (depth: structure)");
  });
});

describe("reconcile compare: decisions", () => {
  const upper = "UPDATE orders SET status = 'PAID' WHERE status = 'paid'";
  const pairs = (rest: string) => `\n        expected:\n          - {id: words, column: status, pairs: [{from: paid, to: PAID}], ${rest}}`;

  test("an approved pair matches, and a row where it did not happen is a difference", () => {
    const done = compare({ change: upper, orders: pairs(APPROVED) });
    expect(done.code).toBe(0);
    expect(done.report.expected).toEqual([{ table: "orders", id: "words", rows: 2, of: 4, because: "Agreed", approvedBy: "Data owner" }]);
    expect(compare({ change: `${upper} AND id = 2`, orders: pairs(APPROVED) }).found).toEqual(["orders.status case 1"]);
  });

  test("it opens again without an approval, or when more rows changed than approved", () => {
    expect(compare({ change: upper, orders: pairs("because: Agreed") }).found).toEqual(["orders.status not-approved 2"]);
    expect(compare({ change: upper, orders: pairs(`at_most: 1, ${APPROVED}`) }).found).toEqual(["orders.status more-than-approved 2"]);
    expect(compare({ change: upper, orders: pairs(`at_most: "50%", ${APPROVED}`) }).code).toBe(0);
    expect(compare({ change: upper, orders: pairs(`at_most: "49.9%", ${APPROVED}`) }).code).toBe(1);
  });

  test("a kind of change can be approved with the word from the report", () => {
    const change = "UPDATE orders SET created_at = datetime(created_at, '+1 hour')";
    const orders = `\n        expected:\n          - {id: utc, column: created_at, change: moved+1h, ${APPROVED}}`;
    const { code, report } = compare({ change, orders });
    expect([code, report.expected[0]!.rows]).toEqual([0, 4]);
    // An error in the same column stays visible.
    expect(compare({ change: `${change}; UPDATE orders SET created_at = '2031-05-05 05:05:05' WHERE id = 1`, orders }).found).toEqual(["orders.created_at date 1"]);
  });

  test("an expected difference that did not occur is mentioned", () => {
    expect(compare({ orders: pairs(APPROVED).replaceAll("paid", "gone") }).report.notes[0]).toContain("the expected difference 'words' did not occur");
  });
});

describe("reconcile compare: slices, totals, relationships and figures", () => {
  test("slices show where rows are missing", () => {
    const { output } = compare({ change: "DELETE FROM orders WHERE id = 3", orders: "\n        slices: {by: created_at, size: month}" });
    expect(output).toContain("Another number of rows in 1 of 2 slices: 2026-02.");
  });

  test("totals follow the expected pairs, and have a tolerance", () => {
    const orders = (tolerance: number) => `\n        totals: [{by: status, sum: [amount], tolerance: ${tolerance}}]\n        expected:\n          - {id: words, column: status, pairs: [{from: paid, to: PAID}, {from: null, to: PAID}], ${APPROVED}}\n          - {id: cents, column: amount, change: rounded-2, ${APPROVED}}`;
    const change = "UPDATE orders SET status = 'PAID' WHERE status = 'paid' OR status IS NULL; UPDATE orders SET amount = 75.13 WHERE id = 4";
    expect(compare({ change, orders: orders(0) }).found).toEqual(["orders.status group-total"]);
    expect(compare({ change, orders: orders(0.01) }).code).toBe(0);
  });

  test("only what broke on the way counts as a broken relationship", () => {
    const group = "\n    relations: [{child: orders.customer_id, parent: customers.id}]";
    const orphan = "INSERT INTO orders VALUES (9, 7, 1, 'open', '2026-01-01 00:00:00')";
    expect(compare({ before: orphan, change: orphan, group }).code).toBe(0);
    const broken = compare({ change: "DELETE FROM customers WHERE id = 2", group });
    expect(broken.found).toEqual(["customers rows-missing 1", "orders.customer_id in customers.id relation 2"]);
  });

  test("a figure is compared, and one that cannot be calculated is not a match", () => {
    const group = "\n    figures: [{name: revenue, source_sql: a.sql, target_sql: b.sql, tolerance: 0.01}]";
    const sql = "SELECT substr(created_at, 1, 7) AS part, sum(amount) AS result FROM orders GROUP BY 1;\n";
    const run = (a: string, b: string, change = "") => compare({ group, change, files: { "a.sql": a, "b.sql": b } });
    expect(run(sql, `${sql} -- the same`).code).toBe(0);
    expect(run(sql, sql, "UPDATE orders SET amount = amount + 1 WHERE id = 1").found).toEqual(["orders.amount number 1", "revenue figure"]);
    const failed = run(sql, "SELECT nothing FROM orders");
    expect([failed.code, failed.report.notCompared[0]!.object]).toEqual([2, "figure revenue"]);
  });
});

describe("reconcile compare: private data and safety", () => {
  test("no value of the data is in the report or the output, only in details.json, which Git ignores", () => {
    const secret = "Zebra-4711";
    const change = `UPDATE customers SET name = '${secret}-new' WHERE id = 1; UPDATE orders SET status = '${secret}-s', amount = 987654.5 WHERE id = 2; INSERT INTO customers VALUES (87654321, 'x')`;
    const { dir, output, details } = compare({ before: `UPDATE customers SET name = '${secret}'`, change, orders: "\n        totals: [{by: status, sum: [amount]}]" });
    const report = fs.readFileSync(path.join(dir, ".reconcile/report.json"), "utf8") + fs.readFileSync(path.join(dir, ".reconcile/report.md"), "utf8") + output;
    for (const value of [secret, "987654", "87654321", "250.5"]) {
      expect(report).not.toContain(value);
      expect(JSON.stringify(details.differences)).toContain(value);
    }
    expect(fs.readFileSync(path.join(dir, ".reconcile/.gitignore"), "utf8")).toBe("*\n");
  });

  test("SQL in the mapping cannot leave its brackets, so it can neither write nor cut a condition short", () => {
    const only = (condition: string) => compare({ orders: `\n        only_rows: {source: ${JSON.stringify(condition)}, ${APPROVED}}` });
    for (const condition of ["1 = 1); DELETE FROM orders; --", "1 = 1) OR (1 = 1", "id > 1 /* open", "status = 'open", "id > 1; id < 5"]) {
      const { code, output, report } = only(condition);
      expect([code, report]).toEqual([2, undefined as never]);
      expect(output).toContain("reconcile.yaml:11: groups[0].tables[1].only_rows.source: This condition cannot be used");
    }
    expect(only("status <> ';)' AND (id > 0) -- it's fine; (really").report.groups[0]!.tables[1]!.checks.map((c) => c.state)).toEqual(["matched", "different", "different", "matched"]);
  });
});

describe("kinds of change", () => {
  const cases: Array<[Value, Value, string]> = [
    [null, 0n, "null-to-zero"],
    [null, "", "null-to-empty"],
    ["", null, "empty-to-null"],
    ["x", null, "value-to-null"],
    [5n, "5", "type"],
    ["0.50", 0.5, "type"],
    [5n, -5n, "sign"],
    [1234n, 12.34, "divided-by-100"],
    [1.239, 1.23, "truncated-2"],
    ["2026-01-01T10:00:00Z", "2026-01-01 10:00:00", "date-format"],
    ["2026-01-01T12:00:00+02:00", "2026-01-01 10:00:00", "date-format"],
    ["2026-01-01 10:00:00.123456", "2026-01-01 10:00:00.123", "fraction-lost"],
    ["2026-01-01 10:00:00", "2026-01-01 04:15:00", "moved-5h45m"],
    ["2026-01-01", "2024-01-01", "date"],
    ["Ann ", "Ann", "spaces"],
    ["Ann Smith", "Ann S", "cut-5"],
    ["Zoë", "Zo?", "characters-lost"],
    ["Zoë", "ZoÃ«", "encoding"],
    ["Ann", "Bo", "text"],
    [new Uint8Array([1]), new Uint8Array([2]), "bytes"],
    [new Uint8Array([1]), "1", "value"],
  ];
  for (const [a, b, kind] of cases) test(`${kind}: ${String(a)} -> ${String(b)}`, () => expect(kindsOfChange(a, b)[0]).toBe(kind));

  test("have a text, and those that say nothing cannot be approved", () => {
    expect(["moved-5h45m", "moved+1d", "rounded-2", "times-100"].map(explainChange)).toEqual(["moved by -5 h 45 m", "moved by +1 d", "rounded to 2 decimals", "multiplied by 100"]);
    expect(["number", "text", "date", "value-to-null", "null-to-value", "toString", "nonsense"].filter(canBeApproved)).toEqual([]);
    expect(["moved+1h", "rounded-2", "spaces", "zero-to-null"].every(canBeApproved)).toBe(true);
  });
});
