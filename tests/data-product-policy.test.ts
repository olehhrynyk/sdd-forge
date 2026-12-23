import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateOdpsFile } from "../skills/packs/open-data-product/scripts/validate-odps.ts";
import { checkDataProducts } from "../src/data-product/check.ts";
import { applyPolicies, findPolicyFile, POLICY_FILE, readPolicy } from "../src/data-product/policy.ts";

const TEMPLATES = path.resolve(import.meta.dir, "../skills/packs/open-data-product/templates");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function folder(files: Record<string, string>): string {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-dp-policy-")));
  dirs.push(cwd);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), content);
  }
  return cwd;
}

const CONTRACT = `apiVersion: v3.1.0
kind: DataContract
id: orders-contract
version: 1.0.0
status: active
tags: [gdpr]
customProperties:
  - {property: costCenter, value: CC-12}
  - {property: retention, value: {days: 30}}
servers:
  - {server: prod, type: snowflake}
slaProperties:
  - {property: latency, value: 60, unit: minutes}
schema:
  - name: orders
    properties:
      - name: id
        classification: internal
        primaryKey: true
      - name: address
        logicalType: object
        properties:
          - name: street
            classification: restricted
team:
  members:
    - {username: ann@shop.test, role: Data Product Owner}
`;
const PRODUCT = `apiVersion: v1.1.0
kind: DataProduct
id: orders
version: 2.0.0
status: active
customProperties:
  - {property: visibility, value: public}
outputPorts:
  - {name: sql, version: 1.0.0, contractId: orders-contract}
`;
const ODPI = `schema: https://opendataproducts.org/v4.1/schema/odps.yaml
version: "4.1"
product:
  details:
    en: {name: Orders, productID: orders, visibility: public, status: production, type: dataset, productVersion: 7.0.0}
  contract: {id: orders-contract, contractURL: c.odcs.yaml}
  dataAccess:
    sql: {name: {en: x}}
`;
const policy = (rules: string, more = "") => `apiVersion: v1\nkind: DataProductPolicy\nrules:\n${rules.trim().split("\n").map((l) => `  ${l}`).join("\n")}\n${more}`;

/** Findings as `rule path message`, for one policy on a product and its contract. */
function apply(rules: string, { more = "", files = { "c.odcs.yaml": CONTRACT, "p.odps.yaml": PRODUCT }, today = "2026-06-01" }: { more?: string; files?: Record<string, string>; today?: string } = {}) {
  const cwd = folder(files);
  const result = applyPolicies([readPolicy(policy(rules, more), "policy.yaml")], checkDataProducts({ paths: ["."], cwd }).documents, today);
  return { ...result, lines: result.findings.map((f) => `${f.place}: ${f.message}${f.advice ? ` ${f.advice}` : ""}`) };
}

describe("a policy", () => {
  test.each<[string, string, string[]]>([
    ["a field that is missing", "- {id: a, for: column, field: classification, why: Needed.}", ["schema[orders].properties[address]: Column 'orders.address' has no classification. Needed."]],
    ["a value, also inside other columns", "- {id: a, for: column, field: classification, optional: true, must: {enum: [internal]}}", [
      `schema[orders].properties[address].properties[street].classification: Column 'orders.address.street': classification "restricted" is not one of: internal.`,
    ]],
    ["a custom property as if it were a field", "- {id: a, for: contract, field: costCenter, must: {pattern: '^CC-9'}}", [
      `customProperties[costCenter].value: Contract 'orders-contract': costCenter "CC-12" does not match the pattern ^CC-9.`,
    ]],
    ["a field inside a custom property", "- {id: a, for: contract, field: retention.days, must: {minimum: 90}}", ["customProperties[retention].value.days: Contract 'orders-contract': retention.days 30 is less than 90."]],
    ["a service level by its name", "- {id: a, for: contract, field: slaProperties.latency, must: {maximum: 30}}", ["slaProperties[latency].value: Contract 'orders-contract': slaProperties.latency 60 is more than 30."]],
    ["the unit of a service level", "- {id: a, for: contract, field: slaProperties.latency.unit, must: {const: hours}}", [`slaProperties[latency].unit: Contract 'orders-contract': slaProperties.latency.unit must be "hours".`]],
    ["a list", "- {id: a, for: contract, field: tags, must: {contains: {const: reviewed}}}", [`tags: Contract 'orders-contract': tags has no item that fits {"const":"reviewed"}.`]],
    ["the whole thing", "- {id: a, for: server, must: {required: [environment]}}", ["servers[prod]: Server 'prod': 'environment' is missing."]],
    ["the product a column belongs to", "- {id: a, for: column, when: {product.visibility: public}, field: classification, optional: true, must: {not: {const: restricted}}}", [
      `schema[orders].properties[address].properties[street].classification: Column 'orders.address.street': classification "restricted" is not allowed.`,
    ]],
    ["the contract of a port", "- {id: a, for: port, field: contract.status, must: {const: draft}}", [`outputPorts[sql]: Port 'sql': contract.status must be "draft".`]],
    ["the owner, by role", "- {id: a, for: contract, field: owner, must: {pattern: '^bob'}}", [`: Contract 'orders-contract': owner "ann@shop.test" does not match the pattern ^bob.`]],
  ])("can judge %s", (_what, rule, expected) => {
    expect(apply(rule).lines).toEqual(expected);
  });

  test("a rule applies only when its conditions hold, and rules without anything to look at are named", () => {
    const rules = `
- {id: a, for: contract, when: {status: [draft, active], costCenter: {pattern: '^CC'}}, field: nothing}
- {id: b, for: contract, when: {status: draft}, field: nothing}
- {id: c, for: column, when: {product.visibility: internal}, field: nothing}`;
    const { findings, idle } = apply(rules);
    expect(findings.map((f) => f.rule)).toEqual(["policy/a"]);
    expect(idle).toEqual(["b", "c"]);
  });

  test("a field that says TODO is not filled in", () => {
    const files = { "c.odcs.yaml": CONTRACT.replace("CC-12", "'TODO: ask finance'") };
    expect(apply("- {id: a, for: contract, field: costCenter}", { files }).lines).toEqual(["customProperties[costCenter].value: Contract 'orders-contract' has no costCenter."]);
  });

  test("means the same in both ODPS, although the fields have other names and places", () => {
    const rules = `
- {id: a, for: product, field: visibility, must: {const: internal}}
- {id: b, for: product, field: version, must: {const: 1.0.0}}
- {id: c, for: column, when: {product.visibility: public}, field: classification}`;
    const files = { "c.odcs.yaml": CONTRACT, "odps.yaml": ODPI };
    expect(apply(rules, { files }).findings.map((f) => [f.rule, f.message])).toEqual([
      ["policy/a", `Product 'orders': visibility must be "internal".`],
      ["policy/b", `Product 'orders': version must be "1.0.0".`],
      ["policy/c", "Column 'orders.address' has no classification."],
    ]);
  });

  test("an exception holds for one thing until its last day", () => {
    const rule = "- {id: a, for: column, field: classification}\n- {id: b, for: contract, field: nothing}";
    const exception = (name: string) => `exceptions:\n  - {rule: a, in: orders-contract, ${name}reason: Legacy, until: "2026-06-30"}\n`;
    const on = (today: string, name = "name: orders.address, ") => apply(rule, { more: exception(name), today });
    expect(on("2026-06-30")).toMatchObject({ excepted: 1, findings: [{ rule: "policy/b" }] });
    expect(on("2026-07-01").lines[0]).toContain("The exception for it ended on 2026-06-30.");
    expect(on("2026-06-01", "").excepted).toBe(1);
    expect(on("2026-06-01", "name: orders.id, ").excepted).toBe(0);
  });

  test.each<[string, string, string]>([
    ["an unknown key", "- {id: a, for: contract, field: owner, levl: warning}", "policy.yaml:4: rules[0].levl: 'levl' is not a field of a policy here. Did you mean 'level'?"],
    ["a rule that says nothing", "- {id: a, for: contract}", "needs one of: field, must"],
    ["an unknown JSON Schema keyword", "- {id: a, for: contract, field: owner, must: {enun: [x]}}", "JSON Schema keyword 'enun'"],
    ["a pattern that cannot be read", "- {id: a, for: contract, field: owner, must: {pattern: '('}}", "rules[0].must"],
    ["something a rule cannot reach", "- {id: a, for: product, when: {column.name: x}, field: owner}", "a rule for a product cannot look at the column"],
    ["two rules with one id", "- {id: a, for: contract, field: owner}\n- {id: a, for: product, field: owner}", "two rules with the id 'a'"],
  ])("is refused with %s, so a typo cannot switch a rule off", (_what, rules, message) => {
    expect(() => readPolicy(policy(rules), "policy.yaml")).toThrow(message);
  });

  test("an exception needs a reason, an end and a rule that exists", () => {
    const read = (exception: string) => () => readPolicy(policy("- {id: a, for: contract, field: owner}", `exceptions:\n  - ${exception}\n`), "p");
    expect(read("{rule: a, in: x, reason: y}")).toThrow("'until' is missing");
    expect(read("{rule: a, in: x, until: '2026-01-01'}")).toThrow("'reason' is missing");
    expect(read("{rule: b, in: x, reason: y, until: '2026-01-01'}")).toThrow("there is no rule 'b'");
  });

  test("is found at the root of the repository, and not above it", () => {
    const cwd = folder({ [POLICY_FILE]: "x", "repo/.git": "gitdir: x", "repo/data/a.txt": "" });
    expect(findPolicyFile(path.join(cwd, "repo/data"))).toBeUndefined();
    fs.writeFileSync(path.join(cwd, "repo", POLICY_FILE), "x");
    expect(findPolicyFile(path.join(cwd, "repo/data"))).toBe(path.join(cwd, "repo", POLICY_FILE));
    expect(findPolicyFile(path.join(cwd, "other"))).toBeUndefined();
  });
});

describe("the policy of a company in a product of SDD Forge", () => {
  const validate = (companyPolicy: string) => {
    const read = (name: string) => fs.readFileSync(path.join(TEMPLATES, name), "utf8");
    const cwd = folder({ [POLICY_FILE]: companyPolicy, "odps.yaml": read("product.odps.yaml"), "contracts/odcs/c.odcs.yaml": read("contract.odcs.yaml") });
    return validateOdpsFile(path.join(cwd, "odps.yaml"));
  };

  test("applies on top of the SDD rules, also with the same rule names as the example", () => {
    expect(validate(fs.readFileSync(path.join(TEMPLATES, POLICY_FILE), "utf8"))).toMatchObject({ ok: true, errors: [], warnings: [] });
    expect(validate(policy("- {id: cost-center, for: product, field: costCenter}")).errors).toEqual([
      "Company rule cost-center: odps.yaml:6: Product 'customer-orders-daily-v1' has no costCenter.",
    ]);
  });

  test("blocks when it cannot be read, and does not switch the SDD rules off", () => {
    expect(validate("rules: [").errors.join("\n")).toContain("The policy cannot be used: data-product-policy.yaml:1");
  });
});
