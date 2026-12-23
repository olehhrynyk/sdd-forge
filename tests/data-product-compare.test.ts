import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkDataProducts } from "../src/data-product/check.ts";
import { compareContracts, compareDocuments, raiseOf } from "../src/data-product/compare.ts";
import { parseYaml } from "../src/data-product/yaml.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const CONTRACT = `apiVersion: v3.2.0
kind: DataContract
id: orders-contract
version: 1.2.0
status: active
price: {priceAmount: 1}
servers:
  - {server: prod, type: snowflake, environment: production, schema: mart}
  - {server: test, type: snowflake, environment: test, schema: mart}
slaProperties:
  - {property: latency, value: 60, unit: minutes}
  - {property: availability, value: 99.5, unit: percent}
schema:
  - name: orders
    dataGranularityDescription: One row for each order
    quality:
      - {type: sql, name: positive, query: "SELECT COUNT(*) FROM orders WHERE amount < 0", mustBe: 0}
    properties:
      - {name: id, logicalType: string, physicalType: VARCHAR(10), required: true, unique: true, primaryKey: true}
      - {name: amount, logicalType: integer, transformLogic: a - b, logicalTypeOptions: {minimum: 0, maximum: 10}}
      - {name: country, logicalType: string, physicalName: ctry, enum: [{value: UA}, {value: PL}], classification: internal}
      - name: address
        logicalType: object
        properties:
          - {name: street, logicalType: string, required: true}
      - {name: tags, logicalType: array, items: {logicalType: string}}
      - {name: code, logicalType: string, quality: [{metric: invalidValues, arguments: {validValues: [a, b]}, mustBe: 0}, {metric: nullValues, mustBeLessThan: 5, unit: percent}]}
`;
const PRODUCT = `apiVersion: v1.1.0
kind: DataProduct
id: orders
version: 1.0.0
status: active
customProperties:
  - {property: visibility, value: internal}
outputPorts:
  - {name: sql, version: 1.0.0, type: table, contractId: orders-contract}
`;

/** The changes that an edit of the contract makes, as `kind: message`. */
function changes(from: string, to: string): string[] {
  const after = CONTRACT.replace(from, () => to);
  if (after === CONTRACT) throw new Error(`Nothing to replace: ${from}`);
  const read = (text: string) => parseYaml(text).value as Record<string, unknown>;
  return compareContracts(read(CONTRACT), read(after)).map((c) => `${c.kind}: ${c.message}`);
}

function load(files: Record<string, string>, foreign: Record<string, string> = {}) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-dp-compare-")));
  dirs.push(cwd);
  for (const [folder, group] of [["own", files], ["others", foreign]] as const) {
    fs.mkdirSync(path.join(cwd, folder));
    for (const [name, content] of Object.entries(group)) fs.writeFileSync(path.join(cwd, folder, name), content);
  }
  return checkDataProducts({ paths: ["own"], contracts: ["others"], cwd }).documents;
}
/** Findings as `level rule file: message`, without notes. */
function compare(before: Record<string, string>, after: Record<string, string>, foreign = {}) {
  const result = compareDocuments(load(before), load(after, foreign));
  const lines = result.findings.map((f) => `${f.level} ${f.rule} ${f.file.replace(/^own\//, "")}: ${f.message}`);
  return { ...result, lines: lines.filter((l) => !l.startsWith("note")), all: lines };
}

describe("the change of a contract", () => {
  test.each<[string, string, string, string[]]>([
    ["a column that is gone", "      - {name: tags, logicalType: array, items: {logicalType: string}}\n", "", ["breaking: column 'orders.tags' is gone."]],
    ["a new column", "      - {name: tags,", "      - {name: note}\n      - {name: tags,", ["compatible: column 'orders.note' is new."]],
    ["a column that is gone inside another", "          - {name: street, logicalType: string, required: true}", "          - {name: city}", [
      "breaking: column 'orders.address.street' is gone.",
      "compatible: column 'orders.address.city' is new.",
    ]],
    ["what a list holds", "items: {logicalType: string}", "items: {logicalType: integer}", ["breaking: column 'orders.tags[]': logicalType changed from 'string' to 'integer'."]],
    ["a new name in the data", "physicalName: ctry", "physicalName: country_code", ["breaking: column 'orders.country' has another name in the data: 'country_code' instead of 'ctry'."]],
    ["a new name in the contract only", "name: country, logicalType: string, physicalName: ctry", "name: land, logicalType: string, physicalName: ctry", [
      "unclear: column 'orders.country' is now called 'land' in the contract. In the data, its name is the same.",
    ]],
    ["the same type in another case", "VARCHAR(10)", "varchar( 10 )", []],
    ["a longer text", "VARCHAR(10)", "VARCHAR(20)", ["breaking: column 'orders.id': physicalType changed from 'VARCHAR(10)' to 'VARCHAR(20)'."]],
    ["a value that may be empty", "required: true, unique: true", "unique: true", ["breaking: column 'orders.id' can now be empty."]],
    ["a value that may repeat", "unique: true, ", "", ["breaking: column 'orders.id' no longer has unique values."]],
    ["a wider range", "minimum: 0, maximum: 10", "minimum: 0, maximum: 11", ["breaking: column 'orders.amount': maximum changed from 10 to 11."]],
    ["a narrower range", "minimum: 0, maximum: 10", "minimum: 1, maximum: 10", ["compatible: column 'orders.amount': minimum changed from 0 to 1."]],
    ["the same limit, now exclusive", "minimum: 0, maximum: 10", "exclusiveMinimum: 0, maximum: 10", ["compatible: column 'orders.amount': minimum changed from 0 to exclusive 0."]],
    ["one more allowed value", "{value: PL}", "{value: PL}, {value: DE}", [`breaking: column 'orders.country' can now also be "DE".`]],
    ["one allowed value less", ", {value: PL}", "", [`compatible: column 'orders.country' can no longer be "PL".`]],
    ["another calculation", "transformLogic: a - b", "transformLogic: a", ["unclear: column 'orders.amount' is calculated in another way, so its values can mean something else."]],
    ["another grain", "One row for each order", "One row for each item", ["unclear: table 'orders': what one row stands for changed from 'One row for each order' to 'One row for each item'."]],
    ["another classification", "classification: internal", "classification: restricted", ["unclear: column 'orders.country': classification changed from 'internal' to 'restricted'. That can change who may read it."]],
    ["a quality rule that is gone", `      - {type: sql, name: positive, query: "SELECT COUNT(*) FROM orders WHERE amount < 0", mustBe: 0}`, "", ["breaking: table 'orders' no longer has the quality rule 'positive'."]],
    ["a quality rule that only warns", "< 0\", mustBe: 0", "< 0\", mustBe: 0, severity: warning", ["breaking: table 'orders': the quality rule 'positive' no longer has to hold."]],
    ["a quality rule that measures something else", "amount < 0", "amount < 1", ["unclear: table 'orders': the quality rule 'positive' measures something else."]],
    ["a looser limit", "mustBeLessThan: 5", "mustBeLessThan: 6", ["breaking: column 'orders.code': the limit of the quality rule 'nullValues' changed from < 5 to < 6."]],
    ["the same limit in other words", "validValues: [a, b]}, mustBe: 0", "validValues: [a, b]}, mustBeLessThan: 1", []],
    ["one more valid value", "validValues: [a, b]", "validValues: [a, b, c]", [`breaking: column 'orders.code' can now also be "c".`]],
    ["a slower update", "value: 60, unit: minutes", "value: 2, unit: h", ["breaking: the service level 'latency' changed from 60 minutes to 2 h."]],
    ["the same time in another unit", "value: 60, unit: minutes", "value: 1, unit: hour", []],
    ["a better service level", "value: 99.5", "value: 99.9", ["compatible: the service level 'availability' changed from 99.5 percent to 99.9 percent."]],
    ["data that moved", "environment: production, schema: mart", "environment: production, schema: gold", ["breaking: the data on server 'prod' moved: schema from 'mart' to 'gold'."]],
    ["test data that moved", "environment: test, schema: mart", "environment: test, schema: gold", ["detail: the data on server 'test' moved: schema from 'mart' to 'gold'."]],
    ["the price", "priceAmount: 1", "priceAmount: 2", ["unclear: the price changed."]],
    ["the end", "status: active", "status: retired", ["breaking: the status changed from active to retired."]],
    ["the version alone", "version: 1.2.0", "version: 1.2.1", []],
  ])("%s", (_what, from, to, expected) => {
    expect(changes(from, to)).toEqual(expected);
  });
});

describe("versions", () => {
  test.each<[string | undefined, string | undefined, ReturnType<typeof raiseOf>]>([
    ["1.2.0", "1.2.0", "none"], ["1.2.0", "2.0.0", "major"], ["1.9.0", "1.10.0", "minor"], ["1.2.0", "1.1.9", "lower"], ["v1", "v2", "major"],
    ["0.1.0", "0.2.0", "major"], ["0.1.0", "0.1.1", "minor"], ["2026-01", "2026-02", "minor"], ["blue", "green", "major"], [undefined, "1.0.0", "major"],
  ])("%p to %p is %p", (old, now, raise) => {
    expect(raiseOf(old, now)).toBe(raise);
  });

  const edited = (version: string, status = "active") => CONTRACT.replace("required: true, unique: true", "unique: true").replace("version: 1.2.0", `version: ${version}`).replace("status: active", `status: ${status}`);

  test("a breaking change needs a new major version", () => {
    expect(compare({ "c.odcs.yaml": CONTRACT }, { "c.odcs.yaml": edited("1.3.0") }).lines).toEqual([
      "error version-number c.odcs.yaml: Contract 'orders-contract' has 1 breaking change(s), but its version went from 1.2.0 to 1.3.0. Take them back, keep the old version next to the new one until its consumers have moved, or tell them and raise it to 2.0.0.",
      "error breaking c.odcs.yaml: Column 'orders.id' can now be empty.",
    ]);
    expect(compare({ "c.odcs.yaml": CONTRACT }, { "c.odcs.yaml": edited("2.0.0") }).lines).toEqual(["warning breaking c.odcs.yaml: Column 'orders.id' can now be empty."]);
  });

  test("a change without a new version is a warning, other words are not", () => {
    const [added, described] = [CONTRACT.replace("      - {name: tags,", "      - {name: note}\n      - {name: tags,"), CONTRACT.replace("transformLogic: a - b", "transformLogic: a - b, description: Net")];
    expect(compare({ "c.odcs.yaml": CONTRACT }, { "c.odcs.yaml": added }).lines).toEqual(["warning version-number c.odcs.yaml: Contract 'orders-contract' changed, and its version is still 1.2.0."]);
    expect(compare({ "c.odcs.yaml": CONTRACT }, { "c.odcs.yaml": described }).lines).toEqual([]);
  });

  test("a draft promises nothing yet", () => {
    const draft = CONTRACT.replace("status: active", "status: draft");
    expect(compare({ "c.odcs.yaml": draft }, { "c.odcs.yaml": edited("1.2.0") }).lines).toEqual([]);
    expect(compare({ "c.odcs.yaml": draft }, {}).all).toEqual(["note breaking c.odcs.yaml: Contract 'orders-contract' is gone."]);
  });
});

describe("whole products", () => {
  const files = { "c.odcs.yaml": CONTRACT, "p.odps.yaml": PRODUCT };

  test("nothing changed, also when the files moved", () => {
    expect(compare(files, { "moved.odcs.yaml": CONTRACT, "moved.odps.yaml": PRODUCT })).toMatchObject({ findings: [], consumers: [] });
  });

  test("a port, a contract or a product that is gone", () => {
    const port = PRODUCT.replace("name: sql", "name: files");
    expect(compare(files, { ...files, "p.odps.yaml": port }).lines).toEqual([
      "error version-number p.odps.yaml: Product 'orders' has 1 breaking change(s), but its version is still 1.0.0. Take them back, keep the old version next to the new one until its consumers have moved, or tell them and raise it to 2.0.0.",
      "error breaking p.odps.yaml: Output port 'sql' version 1.0.0 is gone.",
    ]);
    expect(compare(files, {}).lines).toEqual(["error breaking c.odcs.yaml: Contract 'orders-contract' is gone.", "error breaking p.odps.yaml: Product 'orders' is gone."]);
    const deprecated = { "c.odcs.yaml": CONTRACT.replace("status: active", "status: deprecated") };
    expect(compare(deprecated, {}).lines).toEqual(["warning breaking c.odcs.yaml: Contract 'orders-contract' is gone."]);
  });

  test("a breaking change does not hide behind another contract id", () => {
    const next = CONTRACT.replace("id: orders-contract", "id: orders-contract-2").replace("required: true, unique: true", "unique: true");
    const moved = (version: string) => PRODUCT.replace("contractId: orders-contract", "contractId: orders-contract-2").replace("name: sql, version: 1.0.0", `name: sql, version: ${version}`);
    const lines = (version: string) => compare(files, { "c2.odcs.yaml": next, "p.odps.yaml": moved(version) }).lines;
    expect(lines("1.1.0")).toContain("error breaking c2.odcs.yaml: Column 'orders.id' can now be empty.");
    // The new major version of the port announces it.
    expect(lines("2.0.0")).toEqual([
      "warning breaking c2.odcs.yaml: Column 'orders.id' can now be empty.",
      "warning version-number p.odps.yaml: Product 'orders' changed, and its version is still 1.0.0.",
    ]);
  });

  test("an old version that is kept next to the new one is compared with itself", () => {
    const next = CONTRACT.replace("version: 1.2.0", "version: 2.0.0").replace("required: true, unique: true", "unique: true");
    const both = { "v1.odcs.yaml": CONTRACT, "v2.odcs.yaml": next };
    expect(compare({ "c.odcs.yaml": CONTRACT }, both).all).toEqual(["note compatible v2.odcs.yaml: Contract 'orders-contract' version 2.0.0 is new."]);
    expect(compare(both, { "v2.odcs.yaml": next }).lines).toEqual(["error breaking v1.odcs.yaml: Contract 'orders-contract' version 1.2.0 is gone."]);
  });

  test("names the products that depend on what changed, also those of others", () => {
    const user = `apiVersion: v1.1.0\nkind: DataProduct\nid: fraud\nstatus: active\ninputPorts:\n  - {name: o, version: 1.0.0, contractId: orders-contract}\n`;
    const changed = { ...files, "c.odcs.yaml": CONTRACT.replace("status: active", "status: retired") };
    expect(compare(files, changed, { "fraud.odps.yaml": user }).consumers).toEqual([{ contract: "orders-contract", product: "fraud", file: "others/fraud.odps.yaml" }]);
    expect(compare(files, files, { "fraud.odps.yaml": user }).consumers).toEqual([]);
  });

  test("a product in the other ODPS", () => {
    const odpi = (ports: string, visibility: string) => `schema: https://opendataproducts.org/v4.1/schema/odps.yaml
version: "4.1"
product:
  details:
    en: {name: Orders, productID: orders, visibility: ${visibility}, status: production, type: dataset, productVersion: 1.0.0}
  dataAccess:
${ports}`;
    expect(compare({ "odps.yaml": odpi("    sql: {outputPortType: SQL}\n    api: {outputPortType: API}\n", "public") }, { "odps.yaml": odpi("    sql: {outputPortType: file}\n", "private") }).lines).toEqual([
      "error breaking odps.yaml: Output port 'api' is gone.",
      "error version-number odps.yaml: Product 'orders' has 2 breaking change(s), but its version is still 1.0.0. Take them back, keep the old version next to the new one until its consumers have moved, or tell them and raise it to 2.0.0.",
      "error breaking odps.yaml: Output port 'sql': type changed from SQL to file.",
      "warning unclear odps.yaml: The visibility changed from public to private.",
    ]);
  });
});
