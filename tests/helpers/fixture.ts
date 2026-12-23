import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadProject } from "../../src/loader.ts";
import type { LoadedProject, SddGate } from "../../src/types.ts";

export const REPO_ROOT = path.resolve(import.meta.dir, "../..");
export const STARTER_FIXTURE_SDD = path.join(REPO_ROOT, "tests/fixtures/starter-project/.sdd");

/** A gate as it looks after an approval. */
export const approvedBy = (actor: string): SddGate => ({ mode: "human", status: "approved", approvers: [{ role: "approver", actor, status: "approved", signed_at: new Date().toISOString() }] });

/**
 * Creates a clean, isolated temporary SDD project combining the starter fixture
 * (tests/fixtures/starter-project/.sdd/) with the framework's skills/, adapters/,
 * and pinned upstream manifest (.sdd/upstream.yaml).
 */
export function createTempStarterRepo(prefix = "sdd-fixture-"): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.cpSync(STARTER_FIXTURE_SDD, path.join(tmp, ".sdd"), { recursive: true });
  const upstreamYaml = path.join(REPO_ROOT, ".sdd/upstream.yaml");
  if (fs.existsSync(upstreamYaml)) {
    fs.cpSync(upstreamYaml, path.join(tmp, ".sdd/upstream.yaml"));
  }
  for (const dir of ["skills", "adapters"]) {
    fs.cpSync(path.join(REPO_ROOT, dir), path.join(tmp, dir), { recursive: true });
  }
  const templates = path.join(REPO_ROOT, "skills/packs/open-data-product/templates");
  fs.mkdirSync(path.join(tmp, "contracts/odcs"), { recursive: true });
  fs.cpSync(path.join(templates, "contract.odcs.yaml"), path.join(tmp, "contracts/odcs/starter.odcs.yaml"));
  fs.cpSync(path.join(templates, "product.odps.yaml"), path.join(tmp, "odps.yaml"));
  return tmp;
}

/**
 * Loads the starter fixture project into memory from a clean temporary workspace
 * and deletes the temporary copy before returning.
 */
export function loadStarterFixtureProject(): LoadedProject {
  const tmp = createTempStarterRepo("sdd-load-");
  try {
    return loadProject(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
