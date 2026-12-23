import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateOdpsFile } from "../skills/packs/open-data-product/scripts/validate-odps.ts";
import { compileProject } from "../src/compiler.ts";
import { loadOnboardManifest, onboardProject, writeOnboardTemplate } from "../src/onboard.ts";

const WORKSPACE_ROOT = path.resolve(import.meta.dir, "..");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Declarative Project Onboarding (bun run onboard)", () => {
  test("writeOnboardTemplate writes valid YAML and loadOnboardManifest merges CLI overrides without clobbering unset keys", () => {
    const tmp = makeTempDir("sdd-onboard-tpl-");
    try {
      const dest = writeOnboardTemplate(WORKSPACE_ROOT, path.join(tmp, "my-onboard.yaml"));
      expect(fs.existsSync(dest)).toBe(true);

      const loaded = loadOnboardManifest(dest, {
        name: "override-name",
        title: undefined,
        factory: {
          driver: "codex-cli",
          autonomy_rung: undefined,
        },
      });

      expect(loaded.name).toBe("override-name");
      expect(loaded.domain).toBe("analytics");
      expect(loaded.title).toBe("My Data Product");
      expect(loaded.factory?.driver).toBe("codex-cli");
      expect(loaded.factory?.autonomy_rung).toBe("draft");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("onboards a monorepo Data Product from manifest + requirements file with valid ODPS/ODCS, schemas, and zero drift", () => {
    const tmp = makeTempDir("sdd-onboard-mono-");
    const productSlug = `test-onboard-${Date.now()}`;
    const createdDir = path.join(WORKSPACE_ROOT, "data-products", "examples", productSlug);
    try {
      const reqSrc = path.join(tmp, "brief.md");
      fs.writeFileSync(reqSrc, "# Custom Brief\n\nBuild daily inventory turnover mart with SHA-256 email hashing.\n", "utf8");

      const manifestPath = path.join(tmp, "onboard.yaml");
      fs.writeFileSync(
        manifestPath,
        `domain: "examples"
name: "${productSlug}"
title: "Inventory Turnover Test Product"
packs: ["data-engineering", "open-data-product"]
runtimes: "all"
spec_engine: "openspec"
requirements_file: "./brief.md"
set_active_project: false
`,
        "utf8",
      );

      const manifest = loadOnboardManifest(manifestPath);
      const res = onboardProject(WORKSPACE_ROOT, manifest);

      expect(res.ok).toBe(true);
      expect(res.mode).toBe("monorepo");
      expect(res.targetDir).toBe(createdDir);
      expect(res.schemaValidation.ok).toBe(true);
      expect(res.compiled.ok).toBe(true);
      expect(res.compiled.selectedRuntimes).toEqual(["claude-code", "codex", "antigravity"]);

      // Requirements file was copied verbatim into inputs/requirements.md
      const reqDest = path.join(createdDir, "inputs/requirements.md");
      expect(fs.readFileSync(reqDest, "utf8")).toContain("daily inventory turnover mart");

      // Product skills drop-in README & personalized ONBOARDING.md exist
      expect(fs.existsSync(path.join(createdDir, ".sdd/skills/README.md"))).toBe(true);
      expect(fs.existsSync(path.join(createdDir, "ONBOARDING.md"))).toBe(true);

      // ODPS 4.0 + ODCS v3.1 contracts pass deterministic validation
      const odpsCheck = validateOdpsFile(path.join(createdDir, "odps.yaml"));
      expect(odpsCheck.ok).toBe(true);
      expect(odpsCheck.contracts).toHaveLength(1);

      // Zero drift check passes immediately
      const driftCheck = compileProject({ rootDir: createdDir, checkOnly: true });
      expect(driftCheck.ok).toBe(true);
      expect(driftCheck.drifted.length).toBe(0);

      // Re-onboarding without --force refuses to overwrite
      expect(() => onboardProject(WORKSPACE_ROOT, manifest)).toThrow(/already onboarded/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(createdDir, { recursive: true, force: true });
    }
  });

  test("onboards an existing external repository via --target without overwriting existing src/ or package.json", () => {
    const extRepo = makeTempDir("sdd-onboard-ext-");
    try {
      // Seed pre-existing repo files that MUST be preserved
      fs.mkdirSync(path.join(extRepo, "src"), { recursive: true });
      fs.writeFileSync(path.join(extRepo, "src/server.ts"), "export const existingApp = true;\n", "utf8");
      const existingPkg = JSON.stringify({ name: "my-existing-service", version: "2.3.4" }, null, 2);
      fs.writeFileSync(path.join(extRepo, "package.json"), existingPkg, "utf8");

      const res = onboardProject(WORKSPACE_ROOT, {
        target: extRepo,
        title: "Existing Checkout API",
        packs: ["backend-api"],
        runtimes: ["claude-code", "codex"],
        spec_engine: "openspec",
        goal: "Add idempotency keys to checkout endpoint.",
      });

      expect(res.ok).toBe(true);
      expect(res.mode).toBe("external-repo");
      expect(res.schemaValidation.ok).toBe(true);
      expect(res.compiled.ok).toBe(true);
      expect(res.odpsPath).toBeUndefined();

      // Existing code and package.json were untouched
      expect(fs.readFileSync(path.join(extRepo, "src/server.ts"), "utf8")).toBe("export const existingApp = true;\n");
      expect(fs.readFileSync(path.join(extRepo, "package.json"), "utf8")).toBe(existingPkg);

      // Starter requirements template contains goal in inputs/requirements.md and external repo compiles with zero drift
      expect(fs.readFileSync(path.join(extRepo, "inputs/requirements.md"), "utf8")).toContain(
        "Add idempotency keys to checkout endpoint.",
      );
      const driftCheck = compileProject({ rootDir: extRepo, checkOnly: true });
      expect(driftCheck.ok).toBe(true);
      expect(driftCheck.drifted.length).toBe(0);
    } finally {
      fs.rmSync(extRepo, { recursive: true, force: true });
    }
  });

  test("onboards an AI Data Product pack with ai quality checks enabled and sdd-ai-scan/sdd-ai-eval compiled across all 3 runtimes", () => {
    const extRepo = makeTempDir("sdd-onboard-ai-");
    try {
      const res = onboardProject(WORKSPACE_ROOT, {
        target: extRepo,
        name: "support-rag-assistant",
        title: "Support RAG Assistant",
        packs: ["data-engineering", "open-data-product", "ai-data-product"],
        runtimes: "all",
      });

      expect(res.ok).toBe(true);
      expect(res.schemaValidation.ok).toBe(true);

      const cfgRaw = fs.readFileSync(path.join(extRepo, ".sdd/config.yaml"), "utf8");
      expect(cfgRaw).toContain('type: "ai-data-product"');
      expect(cfgRaw).toContain("ai:\n    enabled: true");

      expect(fs.existsSync(path.join(extRepo, ".claude/skills/sdd-ai-scan/SKILL.md"))).toBe(true);
      expect(fs.existsSync(path.join(extRepo, ".agents/skills/sdd-ai-eval/SKILL.md"))).toBe(true);
      expect(fs.existsSync(path.join(extRepo, ".agent/skills/sdd-ai-eval/SKILL.md"))).toBe(true);
    } finally {
      fs.rmSync(extRepo, { recursive: true, force: true });
    }
  });

  test("committed full onboard example (data-products/examples/retail-sales-starter) passes compile --check and ODPS/ODCS validation", () => {
    const exampleDir = path.join(WORKSPACE_ROOT, "data-products/examples/retail-sales-starter");
    expect(fs.existsSync(path.join(exampleDir, "inputs/onboard.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(exampleDir, "inputs/requirements-brief.md"))).toBe(true);
    expect(fs.existsSync(path.join(exampleDir, "ONBOARDING.md"))).toBe(true);
    expect(fs.existsSync(path.join(exampleDir, "onboard.yaml"))).toBe(false);
    expect(fs.existsSync(path.join(exampleDir, "requirements-brief.md"))).toBe(false);

    const drift = compileProject({ rootDir: exampleDir, checkOnly: true });
    expect(drift.ok).toBe(true);
    expect(drift.drifted.length).toBe(0);

    const odps = validateOdpsFile(path.join(exampleDir, "odps.yaml"));
    expect(odps.ok).toBe(true);
    expect(odps.contracts).toHaveLength(1);
  });
});
