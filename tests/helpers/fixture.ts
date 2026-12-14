import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadProject } from "../../src/loader.ts";
import type { LoadedProject } from "../../src/types.ts";

export const REPO_ROOT = path.resolve(import.meta.dir, "../..");
export const STARTER_FIXTURE_SDD = path.join(REPO_ROOT, "tests/fixtures/starter-project/.sdd");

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
  const odpsTpl = path.join(REPO_ROOT, "skills/packs/open-data-product/templates/odps-4.0.template.yaml");
  const odcsTpl = path.join(REPO_ROOT, "skills/packs/open-data-product/templates/odcs-3.1.template.yaml");
  if (fs.existsSync(odpsTpl) && fs.existsSync(odcsTpl)) {
    fs.mkdirSync(path.join(tmp, "contracts/odcs"), { recursive: true });
    fs.cpSync(odcsTpl, path.join(tmp, "contracts/odcs/starter.odcs.yaml"));
    const odpsContent = fs
      .readFileSync(odpsTpl, "utf8")
      .replaceAll("./odcs-3.1.template.yaml", "./contracts/odcs/starter.odcs.yaml");
    fs.writeFileSync(path.join(tmp, "odps.yaml"), odpsContent, "utf8");
  }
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
