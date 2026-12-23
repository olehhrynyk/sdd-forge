import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { verifyOfficialSchemas } from "../scripts/sync-standards.ts";
import { checkDataProducts, type CheckOptions } from "../src/data-product/check.ts";
import { SchemaValidator } from "../src/data-product/json-schema.ts";
import { isLive, readDataProduct } from "../src/data-product/product.ts";
import { renderContract, renderProduct } from "../src/data-product/scaffold.ts";
import { parseYaml } from "../src/data-product/yaml.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** Writes the files and checks the folder. Findings come back as `level rule file:line message`. */
function check(files: Record<string, string>, options: Partial<CheckOptions> = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-dp-check-"));
  dirs.push(cwd);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), content);
  }
  const result = checkDataProducts({ paths: ["."], cwd, ...options });
  return { ...result, lines: result.findings.map((f) => `${f.level} ${f.rule} ${f.file}:${f.line} ${f.message}`) };
}

const contract = (extra = "", id = "orders-contract") => `apiVersion: v3.1.0
kind: DataContract
id: ${id}
version: 1.0.0
status: active
${extra}`;
const product = (extra: string) => `apiVersion: v1.1.0
kind: DataProduct
id: orders
status: active
${extra}`;
const PORT = "outputPorts:\n  - name: sql\n    version: 1.0.0\n    contractId: orders-contract\n";

describe("the official schemas", () => {
  test("are unchanged copies", () => {
    expect(verifyOfficialSchemas()).toEqual([]);
  });

  test("a schema with a keyword that would be ignored is refused", () => {
    expect(() => new SchemaValidator({ properties: { a: { dependentRequired: {} } } })).toThrow("dependentRequired");
    expect(() => new SchemaValidator({ $ref: "#/$defs/missing" })).toThrow("does not exist");
  });

  test.each<[string, string, string | undefined]>([
    ["a complete rule", "schema:\n  - name: t\n    quality:\n      - {metric: rowCount, mustBeGreaterThan: 0, mustBeLessThan: 9}\n", undefined],
    ["a typo", "descripton:\n  purpose: x\n", "'descripton' is not a field of the standard here. Did you mean 'description'?"],
    ["a missing field", "schema:\n  - logicalType: object\n", "'name' is missing"],
    ["a number that must be text", "name: 1.0\n", 'must be text, but 1.0 without quotes is not. Write "1.0"'],
    ["a rule at the top level", "quality: []\n", "Move each rule to the column it is about"],
    ["a rule without operator", "schema:\n  - name: t\n    quality:\n      - metric: rowCount\n", "needs one of: mustBe, mustNotBe"],
    ["a rule that compares nothing", "schema:\n  - name: t\n    quality:\n      - {name: small, mustBeLessThan: 5}\n", "The rule compares nothing"],
    ["a word that is not in the list", "schema:\n  - name: t\n    quality:\n      - {metric: rowCount, mustBe: 1, dimension: validity}\n", '"validity" is not one of: accuracy'],
    ["a platform that is not in the list", "servers:\n  - {server: a, type: sqlite}\n", "use 'custom'"],
    ["a server field that is missing", "servers:\n  - {server: a, type: postgres, host: h}\n", "'database' is missing"],
    ["a field of ODCS 3.2 in a 3.1 contract", "schema:\n  - name: t\n    synonyms: [{synonym: u}]\n", "'synonyms' is not a field"],
  ])("%s", (_what, extra, message) => {
    const { ok, lines } = check({ "c.odcs.yaml": contract(extra) });
    if (message === undefined) expect(lines).toEqual([]);
    else expect(lines.filter((l) => l.startsWith("error")).join("\n")).toContain(message);
    expect(ok).toBe(message === undefined);
  });

  test("one mistake is one finding, at its line", () => {
    const { lines } = check({ "c.odcs.yaml": contract("schema:\n  - name: t\n    quality:\n      - metric: rowCounts\n        mustBe: 1\n") });
    expect(lines).toEqual(["error schema c.odcs.yaml:9 \"rowCounts\" is not one of: nullValues, missingValues, invalidValues, duplicateValues, rowCount"]);
  });

  test("a format that tools judge differently is a warning, and a variable is fine", () => {
    const server = (location: string) => contract(`servers:\n  - {server: a, type: s3, format: parquet, location: "${location}"}\n`);
    expect(check({ "c.odcs.yaml": server("no uri") }).lines.join()).toContain("warning format");
    expect(check({ "c.odcs.yaml": server("${BUCKET}/x") }).lines).toEqual([]);
  });

  test.each<[string, string, string]>([
    ["an old version", contract().replace("v3.1.0", "v2.2.2"), "Move the file to v3.2.0"],
    ["a version that is newer than this check", contract().replace("v3.1.0", "v3.10.0"), "Update it to check this file"],
    ["no version", contract().replace("apiVersion: v3.1.0\n", ""), "Add the version"],
    ["the Data Contract Specification", "dataContractSpecification: 1.1.0\nid: x\n", "which ODCS replaced"],
    ["the release candidate of ODPI", "version: 4.2\nproduct:\n  details: {}\n# opendataproducts.org\n", "Update it"],
  ])("%s is an error that says what to do", (_what, content, message) => {
    expect(check({ "a.yaml": content }).lines.join("\n")).toContain(message);
  });
});

describe("links between products and contracts", () => {
  test("a product with its contract anywhere in the folder is fine", () => {
    const { ok, lines, files } = check({ "p/orders.odps.yaml": product(PORT), "contracts/deep/any-name.yaml": contract() });
    expect({ ok, lines }).toEqual({ ok: true, lines: [] });
    expect(files.map((f) => f.label)).toEqual(["ODCS v3.1.0", "Bitol ODPS v1.1.0"]);
  });

  test("a link that leads nowhere is an error, unless the contract is in a folder of others", () => {
    const files = { "own/p.yaml": product(PORT), "other/c.yaml": contract("unknownField: 1\n") };
    expect(check(files, { paths: ["own"] }).lines.join()).toContain("error missing-contract own/p.yaml:8 No contract has the id 'orders-contract'");
    // What is wrong in the other team's file is not reported here.
    expect(check(files, { paths: ["own"], contracts: ["other"] }).lines).toEqual([]);
  });

  test("two files with the same contract and version make a link unclear; two versions do not", () => {
    const files = { "p.yaml": product(PORT), "a.yaml": contract(), "b.yaml": contract() };
    expect(check(files).lines.join()).toContain("error duplicate-contract b.yaml:3 Contract 'orders-contract' version 1.0.0 is also in a.yaml");
    expect(check({ ...files, "b.yaml": contract().replace("version: 1.0.0", "version: 2.0.0") }).lines).toEqual([]);
    // Without a link it is only a warning: test data often repeats ids.
    expect(check({ "a.yaml": contract(), "b.yaml": contract() })).toMatchObject({ ok: true, findings: [{ level: "warning", rule: "duplicate-contract" }] });
  });

  test("ports without a contract, repeated ports and unknown inputs", () => {
    const { lines } = check({
      "a.yaml": contract(),
      "p.yaml": product(`inputPorts:\n  - {name: raw, contractId: elsewhere}\n${PORT}    inputContracts:\n      - {id: orders-contract, version: 9.0.0}\n  - {name: sql, version: 1.0.0}\n`),
    });
    expect(lines.map((l) => l.split(" ").slice(0, 2).join(" "))).toEqual(["warning missing-input-contract", "warning missing-input-contract", "error duplicate-port", "warning port-without-contract"]);
  });

  test("ODPI products: contract file, contract id and $ref", () => {
    const odpi = (contractPart: string) => `schema: https://opendataproducts.org/v4.1/schema/odps.yaml
version: 4.1
product:
  details:
    en: {name: Orders, productID: orders, visibility: private, status: production, type: dataset}
  contract: ${contractPart}
  pricingPlans:
    declarative:
      en: [{name: Free, SLA: {$ref: "#/product/SLA/default"}}]
`;
    const links = (part: string) => check({ "p.yaml": odpi(part), "c.yaml": contract() }).findings.filter((f) => !["schema", "format"].includes(f.rule)).map((f) => f.rule);
    expect(links("{id: orders-contract, type: ODCS, contractURL: c.yaml}")).toEqual(["broken-ref"]);
    expect(links("{id: other, type: ODCS, contractURL: c.yaml}")).toEqual(["contract-id", "broken-ref"]);
    expect(links("{id: other, type: ODCS, contractURL: gone.yaml}")).toEqual(["missing-contract", "broken-ref"]);
    expect(links("{id: other, type: ODCS, contractURL: 'https://x.test/c'}")).toEqual(["missing-contract", "broken-ref"]);
  });
});

describe("which files are checked", () => {
  test("other YAML files, Kubernetes resources and installed packages are left alone", () => {
    const { files, lines } = check({
      "ci.yml": "on: push\njobs: {}\n",
      "broken.yaml": "a: [",
      "k8s.yaml": "apiVersion: mesh.example/v1\nkind: DataProduct\nspec: {}\n",
      "helm.yaml": "{{ template }}",
      "node_modules/x/c.odcs.yaml": contract("nope: 1\n"),
      ".cache/c.odcs.yaml": contract("nope: 1\n"),
    });
    expect({ files, lines }).toEqual({ files: [], lines: [] });
  });

  test("a file that is named, or has the name of a contract, must be one", () => {
    expect(check({ "x.odcs.yaml": "a: 1\n" }).lines.join()).toContain("error unknown-standard");
    expect(check({ "x.yaml": "a: 1\n" }, { paths: ["x.yaml"] }).lines.join()).toContain("error unknown-standard");
    expect(check({ "x.odcs.yaml": "a: [\n" }).lines.join()).toContain("error yaml x.odcs.yaml");
    expect(() => check({}, { paths: ["gone"] })).toThrow("'gone' does not exist");
  });

  test("excluded folders are skipped", () => {
    expect(check({ "old/x.odcs.yaml": "a: 1\n" }, { exclude: ["old"] }).lines).toEqual([]);
  });

  test("a missing status comes with the values it can have", () => {
    // Products do not need one since Bitol ODPS 1.1.
    const { lines } = check({ "c.odcs.yaml": contract().replace("status: active\n", ""), "p.odps.yaml": product(PORT).replace("status: active\n", "") });
    expect(lines).toEqual(["error schema c.odcs.yaml:1 'status' is missing. It is proposed, draft, active, deprecated or retired"]);
  });

  test("a quality rule that is valid, but that no tool can run", () => {
    const onTable = (rule: string) => `schema:\n  - name: t\n    quality:\n      - ${rule}\n`;
    const onColumn = (rule: string) => `schema:\n  - name: t\n    properties:\n      - name: a\n        quality:\n          - ${rule}\n`;
    const warnings = (extra: string) => check({ "c.odcs.yaml": contract(extra) }).lines.map((l) => l.replace(/^warning rule-cannot-run c\.odcs\.yaml:\d+ No tool can run this rule: /, ""));
    expect(warnings(onTable("{metric: nullValues, arguments: {property: email}, mustBe: 0}"))).toEqual(["nullValues counts values of one column. Move it to the column 'email' (properties[].quality)."]);
    expect(warnings(onTable("{metric: duplicateValues, mustBe: 0}"))[0]).toContain("needs the columns in arguments.properties");
    expect(warnings(onColumn("{metric: rowCount, mustBe: 1}"))[0]).toContain("Move it to the table");
    expect(warnings(onColumn("{metric: invalidValues, mustBe: 0}"))[0]).toContain("needs validValues or a pattern");
    expect(warnings(onTable("{type: sql, query: 'SELECT COUNT({property}) FROM {object}', mustBe: 0}"))[0]).toContain("{property} is the column");
    for (const fine of [
      onTable("{metric: duplicateValues, arguments: {properties: [a, b]}, mustBe: 0}"),
      onTable("{metric: rowCount, mustBeGreaterThan: 0}"),
      onColumn("{metric: nullValues, mustBe: 0}"),
      onColumn("{type: sql, query: 'SELECT COUNT({property}) FROM {object}', mustBe: 0}"),
      onTable("{type: text, description: Checked by hand}"),
    ]) expect(warnings(fine)).toEqual([]);
  });

  test("a table or column that is there twice", () => {
    const names = `schema:\n  - name: t\n    properties:\n      - {name: a}\n      - {name: b, logicalType: object, properties: [{name: a}, {name: a}]}\n      - {name: a}\n`;
    expect(check({ "c.odcs.yaml": contract(names) }).lines).toEqual([
      "error duplicate-name c.odcs.yaml:10 Column 't.b.a' is there twice, so it is not clear which one counts.",
      "error duplicate-name c.odcs.yaml:11 Column 't.a' is there twice, so it is not clear which one counts.",
    ]);
  });

  test("open questions are listed, without the secrets next to them", () => {
    const { lines } = check({ "c.odcs.yaml": contract(`name: "TODO: which name?"\n# FIXME AKIA${"ABCDEFGHIJKLMNOP"}\n`) });
    expect(lines).toEqual(["warning todo c.odcs.yaml:6 Still open: which name?", expect.stringContaining("error secret c.odcs.yaml:7"), "warning todo c.odcs.yaml:7 Still open."]);
  });

  test("a catalog may have a copy of our contract", () => {
    expect(check({ "own/c.odcs.yaml": contract(), "own/p.odps.yaml": product(PORT), "catalog/c.odcs.yaml": contract() }, { paths: ["own"], contracts: ["catalog"] }).lines).toEqual([]);
  });

  test("secrets are found and never repeated", () => {
    const { lines } = check({ "c.odcs.yaml": contract(`description:\n  usage: "AKIA${"ABCDEFGHIJKLMNOP"}"\n`) });
    expect(lines.join()).toContain("error secret c.odcs.yaml:7");
    expect(lines.join()).not.toContain("ABCDEFGHIJKLMNOP");
  });
});

describe("the common view of a product", () => {
  test("a new product and its contract are valid, whatever the title says", () => {
    const options = { domain: "sales", name: "orders", title: 'Orders: "daily" #1 \\ é', purpose: "All orders: one row each", table: "mart_orders", owner: "a@b.test", steward: "c@d.test" };
    for (const sqlitePath of [undefined, "data/w.sqlite"]) {
      expect(check({ "odps.yaml": renderProduct(options), "contracts/c.odcs.yaml": renderContract({ ...options, sqlitePath }) }).lines).toEqual([]);
    }
    const view = readDataProduct(parseYaml(renderProduct(options)).value)!;
    expect(view).toMatchObject({ standard: "odps-bitol", id: "sales-orders-v1", name: options.title, status: "draft", visibility: "internal", owner: "a@b.test" });
    expect(isLive(view)).toBe(false);
  });

  test("both standards say whether a product is live", () => {
    expect(isLive(readDataProduct({ kind: "DataProduct", status: "active" })!)).toBe(true);
    expect(isLive(readDataProduct({ product: { details: { fi: { status: "production" } } } })!)).toBe(true);
    expect(readDataProduct({ kind: "Deployment" })).toBeUndefined();
  });
});
