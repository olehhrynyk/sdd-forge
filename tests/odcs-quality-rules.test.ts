import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runBlackBoxQa } from "../src/black-box-qa.ts";
import { reconcileOdcsContractAgainstSqlite } from "../src/typed-reconciler.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const HEADER = `apiVersion: v3.1.0
kind: DataContract
id: orders
version: 1.0.0
status: active
schema:
  - name: orders
    physicalName: orders
`;

/** Two good rows, one negative amount, one empty and one missing country, one repeated customer. */
function reconcile(contractBody: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-odcs-quality-"));
  dirs.push(dir);
  const db = new Database(path.join(dir, "w.sqlite"));
  db.exec(`
    CREATE TABLE orders (order_id TEXT PRIMARY KEY, customer TEXT, amt INTEGER, country TEXT);
    INSERT INTO orders VALUES ('1', 'a', 10, 'UA'), ('2', 'a', -5, ''), ('3', 'b', 7, NULL), ('4', 'c', 8, 'xx');
  `);
  db.close();
  fs.writeFileSync(path.join(dir, "c.odcs.yaml"), HEADER + contractBody, "utf8");
  const report = reconcileOdcsContractAgainstSqlite(dir, path.join(dir, "c.odcs.yaml"), {
    dbPath: "w.sqlite",
    writeAudit: false,
  });
  return { dir, report };
}

const COLUMNS = `    properties:
      - name: order_id
        logicalType: string
      - name: customer
        logicalType: string
      - name: amount
        physicalName: amt
        logicalType: integer
      - name: country
        logicalType: string
`;

/** One rule on one property, the place the standard gives for column rules. */
const onProperty = (name: string, rule: string) =>
  COLUMNS.replace(
    new RegExp(`(      - name: ${name}\\n(?:        .*\\n)+)`),
    (property) => `${property}        quality:\n          - ${rule.trim().split("\n").join("\n            ")}\n`,
  );
const onTable = (rule: string) => `${COLUMNS}    quality:\n      - ${rule.trim().split("\n").join("\n        ")}\n`;

/** What black-box QA reports as not checked for the contract. */
async function contractSkips(dir: string, odcs: string): Promise<string[]> {
  const qa = await runBlackBoxQa({
    targetRoot: dir,
    writeReports: false,
    configOverride: { environment: "local", surfaces: { data: { engine: "sqlite", path: "w.sqlite", odcs } } },
  });
  return qa.report.skippedSurfaces.filter((s) => s.adapter === "odcs_reconciler").map((s) => s.reason);
}

describe("ODCS quality rules are read where the standard puts them", () => {
  test("a broken SQL rule is found on the table, on the property and at the old top level", () => {
    const rule = 'type: sql\nquery: "SELECT COUNT(*) FROM orders WHERE amt < 0"\nmustBe: 0';
    const topLevel = `${COLUMNS}quality:\n  - ${rule.split("\n").join("\n    ")}\n`;
    for (const body of [onTable(rule), onProperty("amount", rule), topLevel]) {
      const { report } = reconcile(body);
      expect(report.qualityChecks.map((q) => [q.ok, q.observed])).toEqual([[false, 1]]);
      expect(report.ok).toBe(false);
    }
    expect(reconcile(topLevel).report.warnings.join("\n")).toContain("top level");
    expect(reconcile(onTable(rule)).report.warnings.join("\n")).not.toContain("top level");
  });

  test("{object} and {property} become the table and the physical column name", () => {
    const { report } = reconcile(
      onProperty("amount", 'type: sql\nquery: "SELECT COUNT(*) FROM {object} WHERE ${column} < 0"\nmustBe: 1'),
    );
    expect(report.qualityChecks.map((q) => [q.ok, q.observed, q.detail])).toEqual([[true, 1, undefined]]);
  });

  test.each([
    ["mustNotBe: 4", false],
    ["mustBeGreaterOrEqualTo: 5", false],
    ["mustBeGreaterOrEqualTo: 4", true],
    ["mustBeLessOrEqualTo: 3", false],
    ["mustBeBetween: [4, 10]", true],
    ["mustNotBeBetween: [1, 4]", false],
    ["mustBeGreaterThan: 1\nmustBeLessThan: 4", false],
  ])("operator %p on 4 rows -> %p", (operator, ok) => {
    const { report } = reconcile(onTable(`metric: rowCount\n${operator}`));
    expect(report.qualityChecks.map((q) => q.ok)).toEqual([ok]);
  });

  test("library metrics count what the standard says they count", () => {
    const observed = (body: string) => reconcile(body).report.qualityChecks.map((q) => q.observed);
    expect(observed(onProperty("country", "metric: nullValues\nmustBe: 0"))).toEqual([1]);
    expect(observed(onProperty("country", "metric: nullValues\nmustBe: 0\nunit: percent"))).toEqual([25]);
    expect(
      observed(onProperty("country", "metric: missingValues\narguments:\n  missingValues: [null, '']\nmustBe: 0")),
    ).toEqual([2]);
    expect(
      observed(onProperty("country", "metric: invalidValues\narguments:\n  pattern: '^[A-Z]{2}$'\nmustBe: 0")),
    ).toEqual([2]);
    expect(
      observed(onProperty("country", "metric: invalidValues\narguments:\n  validValues: [UA, xx]\nmustBe: 0")),
    ).toEqual([1]);
    expect(observed(onProperty("customer", "metric: duplicateValues\nmustBe: 0"))).toEqual([1]);
    expect(
      observed(onTable("metric: duplicateValues\narguments:\n  properties: [customer, amount]\nmustBe: 0")),
    ).toEqual([0]);
  });

  test("a query without a value fails instead of counting as zero", () => {
    const { report } = reconcile(onTable('type: sql\nquery: "SELECT MAX(amt) FROM orders WHERE 1 = 0"\nmustBe: 0'));
    expect(report.qualityChecks[0]).toMatchObject({ ok: false, observed: null });
    expect(report.ok).toBe(false);
  });

  test("severity words other than error still block, unless they mean a warning", () => {
    const rule = (severity: string) => onTable(`metric: rowCount\nmustBe: 0\nseverity: ${severity}`);
    expect(reconcile(rule("critical")).report.ok).toBe(false);
    expect(reconcile(rule("warning")).report.ok).toBe(true);
    expect(reconcile(rule("warning")).report.qualityChecks[0].ok).toBe(false);
  });

  test("rules that cannot run here are listed, never dropped", async () => {
    const body = `${COLUMNS}    quality:
      - type: text
        description: Verified by the sales team
      - type: custom
        engine: soda
        implementation: "type: duplicate_percent"
      - metric: rowCount
      - type: sql
        query: "SELECT COUNT(*) FROM orders WHERE amt > \${LIMIT}"
        mustBe: 0
      - type: library
        metric: freshnessOfNothing
        mustBe: 0
`;
    const { dir, report } = reconcile(body);
    expect(report.qualityChecks).toEqual([]);
    expect(report.notEvaluated).toHaveLength(5);
    expect(report.notEvaluated.join("\n")).toMatch(/text[\s\S]*soda[\s\S]*no operator[\s\S]*LIMIT[\s\S]*freshnessOfNothing/);

    expect(await contractSkips(dir, "c.odcs.yaml")).toHaveLength(5);
  });

  test("QA says so when it could not check the contract at all", async () => {
    const { dir } = reconcile(COLUMNS);
    expect(await contractSkips(dir, "c.odcs.yaml")).toEqual([]);
    expect((await contractSkips(dir, "moved.odcs.yaml")).join()).toContain("does not exist");
    expect((await contractSkips(dir, "../c.odcs.yaml")).join()).toContain("outside target repository");
  });
});

describe("ODCS schema details the reconciler must respect", () => {
  test("a property is matched by its physicalName", () => {
    expect(reconcile(COLUMNS).report.errors).toEqual([]);
  });

  test("a property without a logicalType is not treated as a string", () => {
    const { report } = reconcile("    properties:\n      - name: order_id\n      - name: amt\n");
    expect(report.errors).toEqual([]);
  });

  test("ODCS 3.2 enum values on a property are enforced", () => {
    const { report } = reconcile(
      onProperty("country", "metric: rowCount\nmustBe: 4").replace(
        /        quality:\n(?: {10,}.*\n)+/,
        "        enum:\n          - value: UA\n          - value: ''\n",
      ),
    );
    expect(report.errors.join("\n")).toContain('"xx" not in enum');
  });
});
