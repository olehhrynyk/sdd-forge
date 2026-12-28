import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateOdpsFile } from "../skills/packs/open-data-product/scripts/validate-odps.ts";
import { compileProject } from "../src/compiler.ts";
import {
  clearActiveProject,
  discoverProjects,
  resolveActiveProjectRoot,
  scaffoldDataProduct,
  setActiveProject,
} from "../src/loader.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Workspace Active-Project & Domain-Organized Data Products", () => {
  test("discovers the framework itself at the root next to data-products/commerce/customer-orders, and neither changes the active project", () => {
    const found = discoverProjects(REPO_ROOT);
    const match = found.find((p) => p.relPath === "data-products/commerce/customer-orders");
    expect(match).toBeDefined();
    expect(match?.domain).toBe("commerce");
    expect(match?.id).toBe("customer-orders-local");
    expect(found.find((p) => p.relPath === ".")).toMatchObject({ id: "sdd-forge", active: false });

    // Without --root everything goes on as before: .sdd/workspace.yaml wins over the config next to it
    const active = resolveActiveProjectRoot({ cwd: REPO_ROOT, envRoot: "" });
    expect(active.source).toBe("workspace");
    expect(path.relative(REPO_ROOT, active.rootDir)).toStartWith("data-products/");
    expect(resolveActiveProjectRoot({ cwd: REPO_ROOT, envRoot: "", rootFlag: "." })).toMatchObject({ rootDir: REPO_ROOT, source: "flag" });
  });

  test("resolves in strict priority order: --root > SDD_ROOT > .sdd/workspace.yaml > cwd", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-ws-test-"));
    tempDirs.push(ws);

    for (const rel of [".", "data-products/finance/daily-ledger"]) {
      const p = path.join(ws, rel);
      fs.mkdirSync(path.join(p, ".sdd"), { recursive: true });
      fs.writeFileSync(
        path.join(p, ".sdd/config.yaml"),
        `version: "0.1.0"\nproject:\n  id: "${rel === "." ? "root-proj" : "daily-ledger"}"\n  name: "${rel}"\n  type: "data-product"\n`,
        "utf8",
      );
    }

    const r1 = resolveActiveProjectRoot({ cwd: ws, envRoot: "" });
    expect(r1.source).toBe("cwd");
    expect(r1.rootDir).toBe(ws);

    expect(() => setActiveProject(ws, "data-products/finance/missing")).toThrow();

    const switched = setActiveProject(ws, "data-products/finance/daily-ledger");
    expect(switched.activeProject).toBe("data-products/finance/daily-ledger");
    expect(switched.projectId).toBe("daily-ledger");

    const r2 = resolveActiveProjectRoot({ cwd: ws, envRoot: "" });
    expect(r2.source).toBe("workspace");
    expect(r2.rootDir).toBe(path.join(ws, "data-products/finance/daily-ledger"));

    const r3 = resolveActiveProjectRoot({ cwd: ws, envRoot: "." });
    expect(r3.source).toBe("env");
    expect(r3.rootDir).toBe(ws);

    const r4 = resolveActiveProjectRoot({ cwd: ws, envRoot: ".", rootFlag: "data-products/finance/daily-ledger" });
    expect(r4.source).toBe("flag");
    expect(r4.rootDir).toBe(path.join(ws, "data-products/finance/daily-ledger"));

    expect(clearActiveProject(ws)).toBe(true);
    expect(clearActiveProject(ws)).toBe(false);
  });

  test("scaffoldDataProduct creates a domain-organized Data Product with valid ODPS 4.0 + ODCS v3.1 contracts that compiles cleanly", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-domain-scaffold-"));
    tempDirs.push(ws);
    for (const rel of ["skills", "adapters"]) {
      fs.cpSync(path.join(REPO_ROOT, rel), path.join(ws, rel), { recursive: true });
    }
    fs.mkdirSync(path.join(ws, ".sdd"), { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, ".sdd/upstream.yaml"), path.join(ws, ".sdd/upstream.yaml"));

    const created = scaffoldDataProduct(ws, {
      domain: "finance",
      name: "daily-ledger",
      title: "Daily General Ledger",
    });
    expect(created.relPath).toBe("data-products/finance/daily-ledger");
    expect(created.domain).toBe("finance");
    expect(created.productId).toBe("finance-daily-ledger-v1");

    // Verify ODPS 4.0 + linked ODCS v3.1 cross-validation passes out of the box!
    const odpsRes = validateOdpsFile(path.join(ws, created.odpsPath));
    expect(odpsRes.ok).toBe(true);
    expect(odpsRes.contracts).toHaveLength(1);

    // Verify compiler resolves ../../../skills and ../../../adapters + inherits upstream pins!
    const compiled = compileProject({ rootDir: path.join(ws, created.relPath) });
    expect(compiled.ok).toBe(true);
    expect(compiled.totalFiles).toBeGreaterThan(100);

    // Verify discoverProjects picks it up with domain='finance'
    const found = discoverProjects(ws);
    expect(found.some((p) => p.relPath === "data-products/finance/daily-ledger" && p.domain === "finance")).toBe(true);
  });
});
