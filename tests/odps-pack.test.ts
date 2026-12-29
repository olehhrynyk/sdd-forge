import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateOdcsFile } from "../skills/packs/open-data-product/scripts/validate-odcs.ts";
import { validateOdpsFile } from "../skills/packs/open-data-product/scripts/validate-odps.ts";
import { findFlagProblems } from "../src/cli-flags.ts";
import { buildAllEmittedFiles } from "../src/compiler.ts";
import { loadProject, readYamlFile, resolveEffectiveGates } from "../src/loader.ts";
import { resolveEffectiveAutonomyRung } from "../src/factory/reliability.ts";
import type { DomainPackManifest } from "../src/types.ts";
import { createTempStarterRepo, loadStarterFixtureProject } from "./helpers/fixture.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const TEMPLATES = path.join(ROOT, "skills/packs/open-data-product/templates");
const PRODUCT = fs.readFileSync(path.join(TEMPLATES, "product.odps.yaml"), "utf8");
const CONTRACT = fs.readFileSync(path.join(TEMPLATES, "contract.odcs.yaml"), "utf8");

/** Validates a product with its contract next to it. Fails when a replacement did not change the text. */
function validate(edits: { product?: [from: string | RegExp, to: string][]; contract?: [from: string | RegExp, to: string][] | null }) {
  const apply = (text: string, pairs: [string | RegExp, string][] = []) =>
    pairs.reduce((before, [from, to]) => {
      const after = before.replace(from, () => to);
      if (after === before) throw new Error(`Nothing to replace: ${from}`);
      return after;
    }, text);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-odps-test-"));
  try {
    fs.mkdirSync(path.join(dir, "contracts/odcs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "odps.yaml"), apply(PRODUCT, edits.product));
    if (edits.contract !== null) fs.writeFileSync(path.join(dir, "contracts/odcs/c.odcs.yaml"), apply(CONTRACT, edits.contract));
    return validateOdpsFile(path.join(dir, "odps.yaml"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const PUBLIC: [string, string] = ["value: internal #", "value: public #"];

describe("Open Data Product pack: validation", () => {
  test("the templates are valid", () => {
    const res = validate({});
    expect(res).toMatchObject({ ok: true, errors: [], warnings: [], standard: "Bitol ODPS v1.1.0", visibility: "internal" });
    expect(res.outputPorts).toEqual(["warehouse", "files"]);
    expect(res.contracts.map((c) => [c.id, c.tables, c.columns.length])).toEqual([["odcs-customer-orders-daily-001", ["customer_orders_daily"], 7]]);
    expect(validateOdcsFile(path.join(TEMPLATES, "contract.odcs.yaml")).ok).toBe(true);
  });

  test("the contract says what its columns are calculated from, in every version of the standard that we check", () => {
    expect(CONTRACT.match(/transformSourceObjects:/g)).toHaveLength(CONTRACT.match(/transformLogic:/g)!.length);
    expect(validate({ contract: [["apiVersion: v3.1.0", "apiVersion: v3.2.0"]] })).toMatchObject({ ok: true, errors: [] });
    expect(validate({ contract: [["apiVersion: v3.1.0", "apiVersion: v3.2.0"], ["transformSourceObjects: [raw.customers]", "transformSourceObjects: raw.customers"]] }).ok).toBe(false);
  });

  test.each<[string, Parameters<typeof validate>[0], string]>([
    ["a contract that is not there", { contract: null }, "No contract has the id 'odcs-customer-orders-daily-001'"],
    ["a contract with another id", { contract: [["id: odcs-customer-orders-daily-001", "id: odcs-other"]] }, "No contract has the id"],
    ["an error in the linked contract", { contract: [["logicalType: integer", "logicalType: bigint"]] }, "contracts/odcs/c.odcs.yaml:87 schema[0].properties[4].logicalType"],
    ["an unknown field", { product: [["tags:", "labels:"]] }, "'labels' is not a field of the standard here"],
    ["a port without a contract", { product: [["    contractId: odcs-customer-orders-daily-001\n", ""]] }, "Port 'warehouse' has no contractId."],
    ["no owner", { product: [["      role: owner\n", ""], ["  name: Commerce Data Platform\n", ""]] }, "has no owner. Name a person with the role owner"],
    ["no visibility", { product: [["property: visibility", "property: audience"]] }, "has no visibility. Write it in customProperties"],
    ["a public product without license terms", { product: [PUBLIC, ["property: licenseUrl", "property: terms"]] }, "a real license URL"],
    ["a primary key that may be empty", { contract: [["primaryKeyPosition: 1\n        required: true", "primaryKeyPosition: 1\n        required: false"]] }, "required must be true. A primary key cannot be empty"],
    ["a column without a type", { contract: [["        logicalType: date\n", ""]] }, "has no logicalType."],
    ["a service level in words", { contract: [["value: 99.5", "value: high"]] }, "needs a value that can be measured"],
    ["an unknown classification", { contract: [["classification: internal", "classification: secret"]] }, 'classification "secret" is not one of'],
  ])("rejects %s", (_what, edits, message) => {
    const res = validate(edits);
    expect(res.ok).toBe(false);
    expect(res.errors.join("\n")).toContain(message);
  });

  test("a public product may not show restricted or unmasked personal data, wherever its contract is", () => {
    const res = validate({
      product: [PUBLIC],
      contract: [[/name: customer_email_hash([\s\S]*?)classification: internal/, "name: customer_email\n        logicalType: string\n        classification: restricted"]],
    });
    expect(res.errors.join("\n")).toContain(`Column 'customer_orders_daily.customer_email': classification "restricted" is not allowed.`);
    expect(res.errors.join("\n")).toContain("cannot expose unmasked personal data");
  });

  test("unfinished files and credentials are rejected", () => {
    const res = validate({ product: [["tags:", `# TODO: token sk-${"1234567890abcdefghij12345"}\ntags:`]] });
    expect(res.errors.join("\n")).toContain("SDD rule: odps.yaml:21: Still open.");
    expect(res.errors.join("\n")).toContain("holds a secret");
    expect(res.errors.join("\n")).not.toContain("1234567890abcdef");
  });

  test("a product in the other ODPS is validated by its own schema, and not converted", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-odpi-test-"));
    try {
      const file = path.join(dir, "odps.yaml");
      const odpi = (visibility: string, license: string) => `schema: https://opendataproducts.org/v4.1/schema/odps.yaml
version: "4.1"
product:
  details:
    en: {name: Orders, productID: orders, visibility: ${visibility}, status: production, type: dataset}
  dataHolder:
    en: {legalName: Shop, businessID: "1", email: a@shop.test}
${license}`;
      fs.writeFileSync(file, odpi("internal", ""));
      const res = validateOdpsFile(file);
      expect([res.standard, res.errors.filter((e) => e.includes("SDD rule"))]).toEqual(["ODPI ODPS 4.1", []]);
      fs.writeFileSync(file, odpi("public", ""));
      expect(validateOdpsFile(file).errors.join("\n")).toContain("a real license URL");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Open Data Product pack: compilation and gates", () => {
  test("odps compare says what a change breaks", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-odps-compare-"));
    try {
      const [old, now] = [path.join(dir, "old.odcs.yaml"), path.join(dir, "new.odcs.yaml")];
      fs.writeFileSync(old, CONTRACT);
      fs.writeFileSync(now, CONTRACT.replace("logicalType: integer", "logicalType: number"));
      const run = (...args: string[]) => Bun.spawnSync([process.execPath, path.join(ROOT, "src/cli.ts"), "odps", "compare", ...args], { cwd: dir });
      const changed = run("old.odcs.yaml", "new.odcs.yaml");
      expect([changed.exitCode, changed.stdout.toString()]).toEqual([1, expect.stringContaining("logicalType changed from 'integer' to 'number'")]);
      expect(run("old.odcs.yaml", old).exitCode).toBe(2);
      // The options get through to the command, and a typo does not.
      expect(run("--since", "main", "--strict").stdout.toString()).toContain("--since needs a Git repository");
      expect(findFlagProblems("odps", { sinse: "main" })).toEqual(["Unknown option '--sinse' for 'odps'. Did you mean '--since'?"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("autopilot steps down for a live, public or unreadable product, in either ODPS", () => {
    const dir = createTempStarterRepo("sdd-odps-rung-");
    try {
      const reasonFor = (productFile: string) => {
        fs.writeFileSync(path.join(dir, "odps.yaml"), productFile);
        return resolveEffectiveAutonomyRung(dir, loadProject(dir), "autopilot").steppedDownReason ?? "";
      };
      const draft = PRODUCT.replace("status: active", "status: draft");
      expect(reasonFor(draft)).not.toContain("odps");
      expect(reasonFor(PRODUCT)).toContain("odps.status=active");
      expect(reasonFor(draft.replace("value: internal #", "value: public #"))).toContain("odps.visibility=public");
      expect(reasonFor("product:\n  details:\n    en: {status: production, visibility: public}\n")).toMatch(/status=production.*visibility=public/);
      expect(reasonFor("a: [")).toContain("cannot be read");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("compiles sdd-odps-scan, sdd-odps-author, and sdd-odps-verify for both Claude Code and Codex when enabled", () => {
    const project = loadStarterFixtureProject();
    const odpsPackPath = path.join(ROOT, "skills/packs/open-data-product/pack.yaml");
    const odpsManifest = readYamlFile<Omit<DomainPackManifest, "packDir">>(odpsPackPath);
    const odpsPack: DomainPackManifest = { ...odpsManifest, packDir: "skills/packs/open-data-product" };

    const tempDir = createTempStarterRepo("sdd-odps-compile-");
    try {
      const cfgPath = path.join(tempDir, ".sdd/config.yaml");
      const cfgRaw = fs.readFileSync(cfgPath, "utf8").replace(
        /(- id: "open-data-product"\n\s+path: "skills\/packs\/open-data-product\/pack\.yaml"\n\s+enabled:) (?:false|true)/,
        "$1 true",
      );
      fs.writeFileSync(cfgPath, cfgRaw, "utf8");

      const loaded = loadProject(tempDir);
      expect(loaded.activePacks.some((p) => p.id === odpsPack.id)).toBe(true);

      const emitted = buildAllEmittedFiles(loaded);
      const paths = new Set(emitted.map((f) => f.relativePath));

      for (const skillName of ["sdd-odps-scan", "sdd-odps-author", "sdd-odps-verify"]) {
        expect(paths.has(`.claude/skills/${skillName}/SKILL.md`)).toBe(true);
        expect(paths.has(`.claude/commands/${skillName}.md`)).toBe(true);
        expect(paths.has(`.agents/skills/${skillName}/SKILL.md`)).toBe(true);
      }
      const agentsMd = emitted.find((f) => f.relativePath === "AGENTS.md")?.content ?? "";
      expect(agentsMd).toContain("Open Data Product Pack (ODPS + ODCS)");
      expect(agentsMd).toContain("$sdd-odps-author");
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    expect(project.config.domain_packs.some((p) => p.id === "open-data-product")).toBe(true);
  });

  test("escalates Gate 2 (data_product_owner + legal_counsel) and Gate 6 (data_product_owner) on public visibility under fast profile", () => {
    const project = loadStarterFixtureProject();
    const cfg = structuredClone(project.config);
    cfg.governance.profile = "fast";

    const ctx = structuredClone(project.context);
    ctx.discovery = {
      entities: [{ name: "public_catalog_orders", visibility: "public" }],
      seams: [],
      risks: [],
      open_questions: [],
    };

    const odpsPackPath = path.join(ROOT, "skills/packs/open-data-product/pack.yaml");
    const odpsPack: DomainPackManifest = {
      ...readYamlFile<Omit<DomainPackManifest, "packDir">>(odpsPackPath),
      packDir: "skills/packs/open-data-product",
    };

    const effective = resolveEffectiveGates(cfg, ctx, [odpsPack]);
    expect(effective.gate_2_requirements.mode).toBe("human");
    expect(effective.gate_2_requirements.requiredApprovers).toContain("data_product_owner");
    expect(effective.gate_2_requirements.requiredApprovers).toContain("legal_counsel");
    expect(effective.gate_6_promote.mode).toBe("human");
    expect(effective.gate_6_promote.requiredApprovers).toContain("data_product_owner");
    expect(effective.gate_3_spec.mode).toBe("auto");
  });
});
