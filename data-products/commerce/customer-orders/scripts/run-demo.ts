#!/usr/bin/env bun
/**
 * 1-command local SDD demo runner (zero MCPs, zero cloud services).
 */
import fs from "node:fs";
import path from "node:path";
import { demoSalt, replaceFiles } from "./demo-common.ts";

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");
const BUN = process.execPath;
const SALT = demoSalt();

if (process.argv.includes("--fresh")) replaceFiles("scripts/clean-demo.ts");

// Only the version that the demo brings has this file
if (!fs.existsSync(path.join(PROJECT_ROOT, "src/pipeline.ts"))) {
  const ctxPath = path.join(PROJECT_ROOT, ".sdd/context.yaml");
  const stageMatch = fs.existsSync(ctxPath)
    ? fs.readFileSync(ctxPath, "utf8").match(/current:\s*"?([^"\n]+)"?/)
    : null;
  const currentStage = stageMatch ? stageMatch[1] : "unknown";
  console.error(
    `[sdd-demo] Cannot run full end-to-end demo: 'src/pipeline.ts' does not exist yet (current stage: '${currentStage}').`,
  );
  console.error("This is the product as it is committed, or a live-agent session. The offline demo brings its own version (v0.1.0):");
  console.error("  bun run demo:fresh");
  process.exit(1);
}

function step(title: string, args: string[]) {
  console.log(`\n=== ${title} ===`);
  const proc = Bun.spawnSync([BUN, ...args], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, CUSTOMER_EMAIL_SALT: SALT },
    stdout: "inherit",
    stderr: "inherit",
  });
  if (proc.exitCode !== 0) {
    console.error(`Step failed (${title}) with exit code ${proc.exitCode}`);
    process.exit(proc.exitCode);
  }
}

step("1. Seed Local SQLite Warehouse (messy raw_orders + raw_customers with PII)", ["scripts/seed-db.ts"]);
step("2. Prep Stage (/sdd-scan) — Read-only metadata & PII candidate scan", ["scripts/scan-local.ts"]);
step("2b. Stage 0b (/sdd-explainer) — Generate Current-State Discovery Spec (As-Is -> To-Be)", ["scripts/explain-local.ts"]);
step("3. Compile Pluggable Adapters (Claude Code, Codex, OpenSpec, GitHub Spec Kit, Kiro)", ["../../../src/cli.ts", "compile", "--root", "."]);
step("4. Verify Zero Drift, Acyclic DAG & Deterministic Stage Gatekeepers", ["../../../src/cli.ts", "check", "--root", "."]);
for (const stage of ["explainer", "interviewer", "spec", "planner", "code"]) {
  step(`4b. Mechanical Gatekeeper (--stage ${stage})`, ["../../../src/cli.ts", "check", "--stage", stage, "--root", "."]);
}
step("5. Stage 4 Seam-Based Vertical-Slice TDD + Property-Based Invariant Tests", ["scripts/test-audited.ts"]);
step("6a. Stage 6 Pipeline Run #1 (build mart_customer_orders_daily)", ["scripts/demo-pipeline.ts"]);
step("6b. Stage 6 Pipeline Run #2 (prove idempotent MERGE produces identical rows)", ["scripts/demo-pipeline.ts"]);
step("7. Stage 6 Runtime Data Reconciliation (/sdd-reconcile — 6 live checks)", ["scripts/reconcile-local.ts"]);
step("7b. Mechanical Review & Anti-Slop Gatekeeper (--stage review)", ["../../../src/cli.ts", "check", "--stage", "review", "--root", "."]);
step("7c. ODPS + ODCS Validation (/sdd-odps-verify)", ["../../../skills/packs/open-data-product/scripts/validate-odps.ts", "odps.yaml"]);
const WITH_DAG = process.argv.includes("--dag");

step("8. Anytime Observability (/sdd-status)", ["../../../src/cli.ts", "status", "--root", "."]);
step(
  "9. Generate Presentation Reports (Markdown + Self-Contained HTML)",
  WITH_DAG ? ["scripts/generate-report.ts", "--dag"] : ["scripts/generate-report.ts"],
);

console.log("\n✅ Local SDD Data Product Demo completed cleanly (zero MCPs required).");
console.log("   Open reports/sdd-delivery-report.html in your browser or share reports/sdd-delivery-report.md.");
