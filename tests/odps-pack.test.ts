import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateOdcsFile } from "../skills/packs/open-data-product/scripts/validate-odcs.ts";
import { validateOdpsFile } from "../skills/packs/open-data-product/scripts/validate-odps.ts";
import { buildAllEmittedFiles } from "../src/compiler.ts";
import { loadProject, readYamlFile, resolveEffectiveGates } from "../src/loader.ts";
import type { DomainPackManifest } from "../src/types.ts";
import { createTempStarterRepo, loadStarterFixtureProject } from "./helpers/fixture.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const TEMPLATE_PATH = path.join(ROOT, "skills/packs/open-data-product/templates/odps-4.0.template.yaml");
const ODCS_TEMPLATE_PATH = path.join(ROOT, "skills/packs/open-data-product/templates/odcs-3.1.template.yaml");

function withTempPair(
  odpsYaml: string,
  odcsYaml: string | null,
  fn: (odpsPath: string, odcsPath: string) => void,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-odps-test-"));
  const odpsPath = path.join(dir, "odps.yaml");
  const odcsPath = path.join(dir, "odcs-3.1.template.yaml");
  fs.writeFileSync(odpsPath, odpsYaml, "utf8");
  if (odcsYaml !== null) {
    fs.writeFileSync(odcsPath, odcsYaml, "utf8");
  }
  try {
    fn(odpsPath, odcsPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("Open Data Product (ODPS 4.0) & Open Data Contract (ODCS v3.1) Domain Pack", () => {
  const baseOdps = fs.readFileSync(TEMPLATE_PATH, "utf8");
  const baseOdcs = fs.readFileSync(ODCS_TEMPLATE_PATH, "utf8");

  test("validates the bundled ODPS 4.0 + ODCS v3.1 template pair cleanly", () => {
    const odcsRes = validateOdcsFile(ODCS_TEMPLATE_PATH);
    expect(odcsRes.ok).toBe(true);
    expect(odcsRes.tables).toEqual(["customer_orders_daily"]);
    expect(odcsRes.columns.length).toBeGreaterThanOrEqual(5);

    const res = validateOdpsFile(TEMPLATE_PATH);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.refsChecked).toBeGreaterThanOrEqual(2);
    expect(res.outputPorts.length).toBeGreaterThanOrEqual(1);
    expect(res.odcsResult?.ok).toBe(true);
    expect(res.odcsResult?.id).toBe("odcs-customer-orders-daily-001");
  });

  test("ODCS validator rejects invalid kind, invalid logicalType, missing PK required flag, and non-numeric SLA", () => {
    const brokenOdcs = baseOdcs
      .replace('kind: "DataContract"', 'kind: "TableSpec"')
      .replace('logicalType: "integer"', 'logicalType: "bigint_custom"')
      .replace(/primaryKey: true\n\s+primaryKeyPosition: 1\n\s+required: true/, "primaryKey: true\n        primaryKeyPosition: 1\n        required: false")
      .replace("value: 99.5", 'value: "high"');

    withTempPair(baseOdps, brokenOdcs, (_odpsPath, odcsPath) => {
      const res = validateOdcsFile(odcsPath);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => e.includes("'kind' must be 'DataContract'"))).toBe(true);
      expect(res.errors.some((e) => e.includes("invalid logicalType"))).toBe(true);
      expect(res.errors.some((e) => e.includes("primary key column") && e.includes("required: true"))).toBe(true);
      expect(res.errors.some((e) => e.includes("numeric 'value'"))).toBe(true);
    });
  });

  test("rejects missing linked ODCS file and mismatched contract ID across ODPS <-> ODCS", () => {
    withTempPair(baseOdps, null, (odpsPath) => {
      const res = validateOdpsFile(odpsPath);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => e.includes("ODCS file not found"))).toBe(true);
    });

    const mismatchedOdcs = baseOdcs.replace('id: "odcs-customer-orders-daily-001"', 'id: "odcs-other-999"');
    withTempPair(baseOdps, mismatchedOdcs, (odpsPath) => {
      const res = validateOdpsFile(odpsPath);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => e.includes("ODPS/ODCS contract id mismatch"))).toBe(true);
    });
  });

  test("rejects public ODPS product linked to an ODCS contract exposing restricted or raw PII columns", () => {
    const publicOdps = baseOdps.replace(/visibility:\s*"internal"/, 'visibility: "public"');
    const leakyOdcs = baseOdcs.replace(
      '      - name: "customer_email_hash"\n        logicalType: "string"\n        physicalType: "CHAR(64)"\n        required: false\n        classification: "internal"',
      '      - name: "customer_email"\n        logicalType: "string"\n        physicalType: "VARCHAR(255)"\n        required: false\n        classification: "restricted"',
    );
    withTempPair(publicOdps, leakyOdcs, (odpsPath) => {
      const res = validateOdpsFile(odpsPath);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => e.includes("cannot expose restricted ODCS column"))).toBe(true);
      expect(res.errors.some((e) => e.includes("unmasked PII column"))).toBe(true);
    });
  });

  test("rejects broken internal JSON Pointer $ref", () => {
    const raw = baseOdps.replace(
      "#/product/SLA/declarative/default",
      "#/product/SLA/declarative/nonexistent",
    );
    withTempPair(raw, baseOdcs, (p) => {
      const res = validateOdpsFile(p);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => e.includes("Broken internal JSON Pointer $ref"))).toBe(true);
    });
  });

  test("rejects public data product without product.license.url", () => {
    const raw = baseOdps
      .replace(/visibility:\s*"internal"/, 'visibility: "public"')
      .replace(/^\s*url:.*$/m, "");
    withTempPair(raw, baseOdcs, (p) => {
      const res = validateOdpsFile(p);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => e.includes("product.license.url"))).toBe(true);
    });
  });

  test("rejects invalid ISO 639-1 language key under product.details", () => {
    const raw = baseOdps.replace(/\n    en:\n/, "\n    english:\n");
    withTempPair(raw, baseOdcs, (p) => {
      const res = validateOdpsFile(p);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => e.includes("Invalid language key"))).toBe(true);
    });
  });

  test("rejects non-numeric SLA objective", () => {
    const raw = baseOdps.replace(/objective:\s*99\.5/, 'objective: "high"');
    withTempPair(raw, baseOdcs, (p) => {
      const res = validateOdpsFile(p);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => e.includes("numeric 'objective'"))).toBe(true);
    });
  });

  test("rejects TODO/FIXME markers and hardcoded secrets", () => {
    const fakeKey = "sk-" + "1234567890abcdefghij12345";
    const raw = `${baseOdps}\n# TODO: fill in real token ${fakeKey}\n`;
    withTempPair(raw, baseOdcs, (p) => {
      const res = validateOdpsFile(p);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => e.includes("TODO/FIXME"))).toBe(true);
      expect(res.errors.some((e) => e.includes("Hardcoded credential/secret"))).toBe(true);
    });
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
      expect(agentsMd).toContain("Open Data Product Specification (ODPS 4.0) Pack");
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
