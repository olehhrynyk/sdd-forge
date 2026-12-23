#!/usr/bin/env bun
/**
 * Local Offline SDD Agent Factory Demo (`bun run demo:factory`)
 *
 * Runs the optional Agent Factory orchestrator (`src/factory/orchestrator.ts`) end-to-end
 * starting from a blank slate (`demo:blank`) inside `data-products/commerce/customer-orders/`:
 *   - Enables `stack.factory: all` (compiling sdd-factory, upstream implement-spec, and swarm)
 *   - Dispatches fresh-context specialist workers per stage (mock offline driver executing real scripts)
 *   - Pauses cleanly at every Human Gate (including PII-escalated Gate 2 & Gate 6!) and resumes
 *   - Demonstrates a Stage 5 blocking review defect -> bounded Fix Cycle 1 -> Cycle 2 PASS
 *   - Runs Stage 6 live reconciliation (6/6 PASS) and renders Factory Execution Timeline in HTML/MD reports!
 *
 * Run `bun run clean` anytime afterwards to reset to v0.1.0 baseline.
 */
import fs from "node:fs";
import path from "node:path";
import { compileProject, setProjectStack } from "../../../../src/compiler.ts";
import { runFactory } from "../../../../src/factory/orchestrator.ts";
import { approveGate, persistContext } from "../../../../src/factory/state-machine.ts";
import { loadProject } from "../../../../src/loader.ts";
import type { FactoryTimelineEntry, WorkerBrief, WorkerResult } from "../../../../src/factory/types.ts";
import type { SddContext, SddTask } from "../../../../src/types.ts";
import { demoSalt, inThisFolder, replaceFiles } from "./demo-common.ts";

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");
const BASELINE_DIR = path.join(PROJECT_ROOT, ".demo-baseline");
const BUN = process.execPath;
demoSalt();

function banner(title: string) {
  console.log(`\n======================================================================`);
  console.log(`  ${title}`);
  console.log(`======================================================================`);
}

function runScript(args: string[]) {
  const proc = Bun.spawnSync([BUN, ...args], { cwd: PROJECT_ROOT, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`Script failed: ${args.join(" ")}\n${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

function restoreBaselineFile(baselineName: string, targetRel: string) {
  const content = fs.readFileSync(path.join(BASELINE_DIR, baselineName), "utf8");
  const full = path.join(PROJECT_ROOT, targetRel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

banner("1. Initialize Blank Slate & Enable Optional Factory Layer (stack.factory=all)");
replaceFiles("scripts/init-blank.ts");
// `clean-demo.ts` knows by this title that the files are from a demo and can go
const blank = loadProject(PROJECT_ROOT);
blank.context.initiative.title = "Customer Orders Daily Mart (Factory Demo)";
persistContext(PROJECT_ROOT, blank.context);
const stackRes = setProjectStack({ rootDir: PROJECT_ROOT, factory: "all" });
console.log(
  `Enabled Factory Layer -> compiled ${stackRes.totalFiles} files (includes sdd-factory, upstream implement-spec & swarm).`,
);

const allTimeline: FactoryTimelineEntry[] = [];
let reviewCycle = 0;

// Offline scripted worker driver that runs real local scripts & baseline artifacts cleanly per stage
const demoDriverHandler = async (brief: WorkerBrief): Promise<WorkerResult> => {
  const start = performance.now();
  const ms = () => Math.max(1, Math.round(performance.now() - start));

  if (brief.stage === "discovery") {
    runScript(["scripts/scan-local.ts"]);
    runScript(["scripts/explain-local.ts"]);
    const proj = loadProject(PROJECT_ROOT);
    proj.context.artifacts = {
      ...proj.context.artifacts,
      scan_results: [".sdd/scan-results/local-warehouse.yaml"],
    };
    proj.context.discovery = {
      entities: [
        { name: "raw_orders", grain: "order_id", pii_candidates: [] },
        { name: "raw_customers", grain: "customer_id", pii_candidates: ["customer_email", "customer_phone"] },
      ],
      seams: [
        { name: "deduplicateCustomers", catches: "Duplicate customer snapshots & PII hashing" },
        { name: "buildCustomerOrdersDaily", catches: "NULL guards, orphan LEFT JOIN, MERGE idempotency" },
      ],
      risks: [{ id: "R-01", description: "Raw customer_email & customer_phone PII exposure" }],
      open_questions: [],
    };
    persistContext(PROJECT_ROOT, proj.context);
    return { ok: true, durationMs: ms(), summary: "Scanned SQLite & generated current-state.md (2 PII cols flagged)" };
  }

  if (brief.stage === "requirements") {
    const baselineCtx = Bun.YAML.parse(
      fs.readFileSync(path.join(BASELINE_DIR, "context.yaml.baseline"), "utf8"),
    ) as SddContext;
    const proj = loadProject(PROJECT_ROOT);
    proj.context.decisions = baselineCtx.decisions;
    persistContext(PROJECT_ROOT, proj.context);
    return { ok: true, durationMs: ms(), summary: `Resolved ${baselineCtx.decisions.length} confirmed decisions via grilling` };
  }

  if (brief.stage === "specification") {
    restoreBaselineFile("spec.md.baseline", ".sdd/specs/customer-orders-local/spec.md");
    restoreBaselineFile("design.md.baseline", ".sdd/specs/customer-orders-local/design.md");
    restoreBaselineFile("odps.yaml.baseline", "odps.yaml");
    restoreBaselineFile("customer-orders-daily.odcs.yaml.baseline", "contracts/odcs/customer-orders-daily.odcs.yaml");
    const proj = loadProject(PROJECT_ROOT);
    proj.context.artifacts = {
      ...proj.context.artifacts,
      spec_path: ".sdd/specs/customer-orders-local/spec.md",
      design_path: ".sdd/specs/customer-orders-local/design.md",
    };
    persistContext(PROJECT_ROOT, proj.context);
    setProjectStack({ rootDir: PROJECT_ROOT, factory: "all" });
    return { ok: true, durationMs: ms(), summary: "Authored spec.md + design.md + ODPS/ODCS & projected to OpenSpec, Spec Kit, Kiro" };
  }

  if (brief.stage === "planning") {
    restoreBaselineFile("tasks.md.baseline", ".sdd/specs/customer-orders-local/tasks.md");
    const baselineCtx = Bun.YAML.parse(
      fs.readFileSync(path.join(BASELINE_DIR, "context.yaml.baseline"), "utf8"),
    ) as SddContext;
    const proj = loadProject(PROJECT_ROOT);
    proj.context.artifacts = {
      ...proj.context.artifacts,
      tasks_path: ".sdd/specs/customer-orders-local/tasks.md",
    };
    proj.context.tasks = baselineCtx.tasks.map((t: SddTask, i: number) => ({
      ...t,
      status: i === 0 ? "ready" : "pending",
    }));
    persistContext(PROJECT_ROOT, proj.context);
    setProjectStack({ rootDir: PROJECT_ROOT, factory: "all" });
    return { ok: true, durationMs: ms(), summary: "Built 3-wave vertical-slice task DAG (T-01 -> T-02 -> T-03)" };
  }

  if (brief.stage === "implementation") {
    if (brief.taskId === "T-01" || brief.taskId === "T-02") {
      restoreBaselineFile("pipeline.ts.baseline", "src/pipeline.ts");
      restoreBaselineFile("pipeline.test.ts.baseline", "tests/pipeline.test.ts");
      restoreBaselineFile("invariants.property.test.ts.baseline", "tests/invariants.property.test.ts");
    }
    if (brief.taskId === "T-03") {
      runScript(["scripts/test-audited.ts"]);
    }
    return {
      ok: true,
      durationMs: ms(),
      summary: `Implemented ${brief.taskId} via seam TDD + deslop`,
    };
  }

  if (brief.stage === "validation") {
    if (brief.role === "reviewer_standards") {
      reviewCycle++;
      if (reviewCycle === 1) {
        return {
          ok: false,
          durationMs: ms(),
          summary: "Cycle 1 caught 1 blocking anti-slop finding (simulated leftover debug log)",
          issues: [
            {
              id: "STD-01",
              axis: "standards",
              severity: "blocking",
              description: "Simulated leftover debug comment caught by deslop/standards axis",
              evidence: "src/pipeline.ts (review cycle 1)",
              status: "open",
            },
          ],
        };
      }
      return { ok: true, durationMs: ms(), summary: "Standards & anti-slop review PASS (0 blocking)" };
    }
    return { ok: true, durationMs: ms(), summary: "Spec Fidelity review PASS (100% REQ-01..04 matched)" };
  }

  if (brief.stage === "fix_cycle") {
    runScript(["scripts/test-audited.ts"]);
    return { ok: true, durationMs: ms(), summary: "Applied deslop fix & verified 3 seam tests + 200 property fuzz batches PASS" };
  }

  if (brief.stage === "runtime_verify") {
    runScript(["scripts/demo-pipeline.ts"]);
    runScript(["scripts/demo-pipeline.ts"]);
    runScript(["scripts/reconcile-local.ts"]);
    return { ok: true, durationMs: ms(), summary: "Executed idempotent MERGE x2 + 6/6 live Stage 6 reconciliation PASS" };
  }

  return { ok: true, durationMs: ms(), summary: `Completed ${brief.stage}` };
};

banner("2. Run Autonomous Factory Loop (Pausing & Resuming at Human Gates 2-6)");
let guard = 0;
while (guard < 10) {
  guard++;
  const res = await inThisFolder(() =>
    runFactory({
      rootDir: PROJECT_ROOT,
      mockHandler: demoDriverHandler,
      vcsProvider: "disabled",
      enforceStageGatekeepers: true,
      verifyOutputFilesOnDisk: true,
    }),
  );

  for (const e of res.timeline) {
    allTimeline.push({ ...e, step: allTimeline.length + 1 });
    const taskTag = e.taskId ? ` [${e.taskId}]` : "";
    console.log(`  [${e.verdict}] ${e.action}${taskTag} (${e.role}/${e.model}, ${e.durationMs}ms): ${e.summary}`);
  }

  if (res.status === "PAUSED_AT_GATE" && res.pausedGate) {
    const g = res.pausedGate;
    const esc = g.escalatedBy.length > 0 ? ` [ESCALATED: ${g.escalatedBy.join(", ")}]` : "";
    console.log(`\n  >>> HUMAN GATE STOP: ${g.gateId}${esc}`);
    const actor = g.gateId === "gate_2_requirements" ? "data_steward+engineer" : "tech_lead";
    approveGate(PROJECT_ROOT, g.gateId, actor, "Approved during demo:factory");
    console.log(`  >>> Resuming via: sdd factory resume --approve ${g.gateId} --actor "${actor}"\n`);
    continue;
  }

  if (res.status === "DONE") {
    console.log(`\n✅ Factory reached DONE cleanly! (fixCyclesUsed=${res.fixCyclesUsed}, totalEvents=${allTimeline.length})`);
    break;
  }

  throw new Error(`Factory halted unexpectedly: ${res.status} — ${res.blockedReason}`);
}

// Save consolidated full-lifecycle timeline for report rendering
fs.writeFileSync(
  path.join(PROJECT_ROOT, ".sdd/audit/factory-timeline.json"),
  JSON.stringify({ runId: "demo-factory-run", updated_at: new Date().toISOString(), timeline: allTimeline }, null, 2) + "\n",
  "utf8",
);

banner("3. Sync Compiled Artifacts & Generate Delivery Report (with Factory Timeline)");
compileProject({ rootDir: PROJECT_ROOT });
runScript(["scripts/generate-report.ts"]);
console.log("Generated reports/sdd-delivery-report.md and reports/sdd-delivery-report.html (with Factory Timeline!).");
console.log("Run 'bun run clean' anytime to reset to pure-SDD v0.1.0 baseline.");
