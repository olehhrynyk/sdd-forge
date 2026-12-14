import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runFactory } from "../src/factory/orchestrator.ts";
import { approveGate, persistContext } from "../src/factory/state-machine.ts";
import { checkStage } from "../src/gatekeeper.ts";
import { initInitiative, listInitiatives, loadProject, resolveContextRelPath } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = createTempStarterRepo("sdd-multi-init-");
  tempDirs.push(dir);
  // Use fast profile with worktree_isolation=false for fast concurrent in-process test
  const cfgPath = path.join(dir, ".sdd/config.yaml");
  const cfg = Bun.YAML.parse(fs.readFileSync(cfgPath, "utf8")) as any;
  cfg.governance.profile = "fast";
  cfg.stack = { ...(cfg.stack ?? {}), factory: "headless" };
  cfg.factory = { ...(cfg.factory ?? {}), worktree_isolation: false, max_parallel_workers: 2 };
  fs.writeFileSync(cfgPath, Bun.YAML.stringify(cfg, null, 2), "utf8");
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Multi-Initiative Parallel State Isolation", () => {
  test("initInitiative scaffolds isolated directories and listInitiatives reports default + sharded initiatives", () => {
    const dir = createTempRepo();
    const a = initInitiative(dir, { id: "billing-v2", title: "Billing Ledger V2" });
    const b = initInitiative(dir, { id: "fraud-alerts", title: "Fraud Alerts Stream" });

    expect(a.contextPath).toBe(".sdd/initiatives/billing-v2/context.yaml");
    expect(b.contextPath).toBe(".sdd/initiatives/fraud-alerts/context.yaml");
    expect(fs.existsSync(path.join(dir, a.specPath))).toBe(true);
    expect(fs.existsSync(path.join(dir, b.specPath))).toBe(true);

    // Reject invalid slugs and duplicates
    expect(() => resolveContextRelPath("../escape")).toThrow();
    expect(() => initInitiative(dir, { id: "billing-v2", title: "Duplicate" })).toThrow();

    const listed = listInitiatives(dir);
    expect(listed.map((i) => i.id)).toEqual(["example-sdd-project", "billing-v2", "fraud-alerts"]);
    expect(listed.filter((i) => i.sharded).length).toBe(2);
  });

  test("two independent Factory initiatives run concurrently via Promise.all with zero state, audit, or timeline collision", async () => {
    const dir = createTempRepo();
    const defaultCtxBefore = fs.readFileSync(path.join(dir, ".sdd/context.yaml"), "utf8");

    initInitiative(dir, { id: "billing-v2", title: "Billing Ledger V2" });
    initInitiative(dir, { id: "fraud-alerts", title: "Fraud Alerts Stream" });

    // Seed each initiative at Stage 4 implementation with disjoint tasks & outputs
    for (const [id, filePrefix] of [
      ["billing-v2", "billing"],
      ["fraud-alerts", "fraud"],
    ] as const) {
      const proj = loadProject(dir, { initiativeId: id });
      proj.context.stage.current = "implementation";
      proj.context.stage.status = "in_progress";
      proj.context.checks = {
        explainer: { status: "pass", ran_at: new Date().toISOString(), failures: [] },
        interviewer: { status: "pass", ran_at: new Date().toISOString(), failures: [] },
        spec: { status: "pass", ran_at: new Date().toISOString(), failures: [] },
        planner: { status: "pass", ran_at: new Date().toISOString(), failures: [] },
        code: { status: "not_run", ran_at: null, failures: [] },
      };
      proj.context.gates.gate_3_spec.status = "approved";
      proj.context.gates.gate_4_plan.status = "approved";
      proj.context.tasks = [
        {
          id: `${filePrefix.toUpperCase()}-01`,
          title: `Implement ${filePrefix} slice A`,
          slice_type: "vertical_slice",
          seam: `${filePrefix}_a`,
          status: "ready",
          blocked_by: [],
          output_paths: [`src/${filePrefix}-a.ts`],
          acceptance_criteria: ["Exports seam cleanly"],
          spec_refs: ["REQ-01"],
        },
        {
          id: `${filePrefix.toUpperCase()}-02`,
          title: `Implement ${filePrefix} slice B`,
          slice_type: "vertical_slice",
          seam: `${filePrefix}_b`,
          status: "ready",
          blocked_by: [],
          output_paths: [`src/${filePrefix}-b.ts`],
          acceptance_criteria: ["Exports seam cleanly"],
          spec_refs: ["REQ-02"],
        },
      ];
      persistContext(dir, proj.context, proj.contextPath);
    }

    const mockHandler = async (brief: any) => {
      if (brief.stage === "implementation" && brief.outputPaths) {
        for (const rel of brief.outputPaths) {
          const full = path.join(brief.cwd, rel);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, `export const task = "${brief.taskId}";\n`, "utf8");
        }
      }
      return { ok: true, durationMs: 2, summary: `Completed ${brief.stage} (${brief.taskId ?? brief.role})` };
    };

    // Launch BOTH initiatives truly in parallel!
    const [resBilling, resFraud] = await Promise.all([
      runFactory({
        rootDir: dir,
        initiativeId: "billing-v2",
        driverId: "mock",
        mockHandler,
        enforceStageGatekeepers: true,
        verifyOutputFilesOnDisk: true,
      }),
      runFactory({
        rootDir: dir,
        initiativeId: "fraud-alerts",
        driverId: "mock",
        mockHandler,
        enforceStageGatekeepers: true,
        verifyOutputFilesOnDisk: true,
      }),
    ]);

    expect(resBilling.status).toBe("DONE");
    expect(resFraud.status).toBe("DONE");
    expect(resBilling.runId).toContain("billing-v2");
    expect(resFraud.runId).toContain("fraud-alerts");

    // Verify both sharded contexts completed independently
    const billingDone = loadProject(dir, { initiativeId: "billing-v2" });
    const fraudDone = loadProject(dir, { initiativeId: "fraud-alerts" });
    expect(billingDone.context.stage.current).toBe("done");
    expect(fraudDone.context.stage.current).toBe("done");
    expect(billingDone.context.tasks.every((t) => t.status === "done")).toBe(true);
    expect(fraudDone.context.tasks.every((t) => t.status === "done")).toBe(true);

    // Verify isolated audit logs & timelines exist for each initiative
    expect(fs.existsSync(path.join(dir, ".sdd/audit/billing-v2.tsv"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".sdd/audit/fraud-alerts.tsv"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".sdd/audit/factory-timeline-billing-v2.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".sdd/audit/factory-timeline-fraud-alerts.json"))).toBe(true);

    // Verify default root .sdd/context.yaml was completely untouched!
    expect(fs.readFileSync(path.join(dir, ".sdd/context.yaml"), "utf8")).toBe(defaultCtxBefore);

    // Verify approveGate & checkStage target only the specified initiative
    approveGate(dir, "gate_6_promote", "billing-owner", "Ship billing", "billing-v2");
    expect(loadProject(dir, { initiativeId: "billing-v2" }).context.gates.gate_6_promote.status).toBe("approved");
    expect(loadProject(dir, { initiativeId: "fraud-alerts" }).context.gates.gate_6_promote.status).toBe("pending");
    expect(checkStage(dir, "code", { initiativeId: "billing-v2" }).ok).toBe(true);
  });
});
