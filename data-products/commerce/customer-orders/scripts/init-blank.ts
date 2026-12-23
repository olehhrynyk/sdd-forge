#!/usr/bin/env bun
/**
 * Prepares data-products/commerce/customer-orders/ as a TRUE BLANK-SLATE workspace for a live
 * AI agent demo (Claude Code or Codex):
 *   - Keeps: .sdd/config.yaml, skills.yaml, tools.yaml, constitution.md, glossary.md, scripts/
 *   - Seeds: messy local SQLite warehouse (raw_orders + raw_customers with PII & anomalies)
 *   - Wipes: spec.md, design.md, tasks.md, current-state.md, src/pipeline.ts, tests/*.test.ts
 *   - Resets: .sdd/context.yaml to fresh Stage 0 discovery (all gates pending, 0 decisions, 0 tasks)
 *   - Compiles: native Claude Code & Codex skills/hooks/worker.md so your agent is ready immediately!
 *
 * Run `bun run clean` anytime afterwards to restore the full v0.1.0 baseline project.
 */
import fs from "node:fs";
import path from "node:path";

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");
const CLI = path.resolve(PROJECT_ROOT, "../../../src/cli.ts");
const BUN = process.execPath;

function run(args: string[]) {
  const proc = Bun.spawnSync([BUN, ...args], { cwd: PROJECT_ROOT, stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) process.exit(proc.exitCode);
}

// 1. Clean generated artifacts first
run(["scripts/clean-demo.ts", ...process.argv.slice(2)]);

// 2. Wipe ALL pre-written specs, ADRs, ODPS/ODCS contracts, pipeline code, and tests
const TO_WIPE = [
  ".sdd/specs",
  ".sdd/adr",
  ".sdd/initiatives",
  ".sdd/tickets",
  "odps.yaml",
  "contracts",
  "models",
  "src",
  "tests",
];
for (const rel of TO_WIPE) {
  const full = path.join(PROJECT_ROOT, rel);
  if (fs.existsSync(full)) fs.rmSync(full, { recursive: true, force: true });
}
fs.mkdirSync(path.join(PROJECT_ROOT, "src"), { recursive: true });
fs.mkdirSync(path.join(PROJECT_ROOT, "tests"), { recursive: true });

// 3. Reset .sdd/context.yaml to a fresh Stage 0 initiative
const blankContext = `schema_version: "0.1.0"

initiative:
  id: "customer-orders-local"
  title: "Customer Orders Daily Mart (Live Agent From-Scratch Demo)"
  change_tier: "initial"
  active_module: "customer-orders"
  capability_map_path: null

stage:
  current: "discovery"
  status: "in_progress"
  updated_at: "${new Date().toISOString()}"

artifacts:
  scan_results: []
  spec_path: null
  design_path: null
  tasks_path: null
  audit_trail_path: ".sdd/audit/customer-orders-local.tsv"

discovery:
  entities: []
  seams: []
  risks: []
  open_questions: []

decisions: []
spec_versions: []

gates:
  gate_0_capability_map:
    mode: "human"
    status: "pending"
    escalated_by: null
    approvers: []
  gate_2_requirements:
    mode: "human"
    status: "pending"
    escalated_by: null
    approvers: []
  gate_3_spec:
    mode: "human"
    status: "pending"
    escalated_by: null
    approvers: []
  gate_4_plan:
    mode: "human"
    status: "pending"
    escalated_by: null
    approvers: []
  gate_5_review:
    mode: "human"
    status: "pending"
    escalated_by: null
    approvers: []
  gate_6_promote:
    mode: "human"
    status: "pending"
    escalated_by: null
    approvers: []

checks:
  explainer: { status: "not_run", ran_at: null, failures: [] }
  interviewer: { status: "not_run", ran_at: null, failures: [] }
  spec: { status: "not_run", ran_at: null, failures: [] }
  planner: { status: "not_run", ran_at: null, failures: [] }
  code: { status: "not_run", ran_at: null, failures: [] }

tasks: []
issues: []
`;
fs.writeFileSync(path.join(PROJECT_ROOT, ".sdd/context.yaml"), blankContext, "utf8");

// 4. Seed the messy local SQLite warehouse & compile native runtime skills/hooks
run(["scripts/seed-db.ts"]);
run([CLI, "compile", "--root", "."]);

console.log("\n✅ Blank-slate live agent demo workspace is ready in data-products/commerce/customer-orders/!");
console.log("   - Messy SQLite DB seeded at data/warehouse.sqlite (raw_orders + raw_customers with PII)");
console.log("   - Specs, pipeline code, and tests wiped; .sdd/context.yaml reset to Stage 0");
console.log("   - Native Claude Code (.claude/) and Codex (.agents/) skills & hooks compiled");
console.log("   - Follow LIVE-AGENT-WALKTHROUGH.md with Claude Code or Codex!");
console.log("   - Run 'bun run clean' anytime to restore the complete v0.1.0 baseline.");
