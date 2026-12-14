import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runFactory } from "../src/factory/orchestrator.ts";
import { evaluateStageGate } from "../src/gatekeeper.ts";
import { loadProject } from "../src/loader.ts";
import { sliceSpecForTask } from "../src/spec-slicer.ts";
import { createTempStarterRepo, loadStarterFixtureProject } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = createTempStarterRepo("sdd-slice-budget-");
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Task-Scoped Spec Slicer & Spec Line-Budget Guard", () => {
  test("sliceSpecForTask extracts only mapped REQ-* lines, Assumptions, and seam with >70% size reduction on large specs", () => {
    const project = loadStarterFixtureProject();

    // Synthesize a large 30-REQ (~400-line) spec
    const reqBlocks: string[] = [];
    for (let i = 1; i <= 30; i++) {
      const id = `REQ-${String(i).padStart(2, "0")}`;
      reqBlocks.push(
        `- ${id}: When subsystem ${i} receives batch payload ${i}, the system shall validate schema invariants, enforce idempotent upsert semantics, and emit structured telemetry.`,
        `  - Edge case ${i}a: Reject negative monetary amounts and record error code ERR_${i}.`,
        `  - Edge case ${i}b: Guarantee deterministic replay for historical backfill partition ${i}.`,
        ...Array.from({ length: 10 }, (_, k) => `  - Detailed business rule ${i}.${k + 1} for module ${i} compliance check.`),
      );
    }

    const largeProject = structuredClone(project);
    largeProject.specMd = [
      "# Specification: Large Multi-Rule Platform",
      "",
      "## Assumptions",
      "1. All timestamps are stored in UTC.",
      "",
      "## Requirements & Behavioral Scenarios",
      ...reqBlocks,
    ].join("\n");

    const task = {
      id: "T-07",
      title: "Implement subsystem 7 & 19 vertical slice",
      slice_type: "vertical_slice" as const,
      seam: "mart_customer_orders_daily",
      status: "ready" as const,
      blocked_by: [],
      output_paths: ["src/sub7.ts", "tests/sub7.test.ts"],
      acceptance_criteria: ["Subsystem 7 and 19 pass seam tests"],
      spec_refs: ["REQ-07", "REQ-19"],
    };

    const slice = sliceSpecForTask(largeProject, task);
    expect(slice.matchedReqIds).toEqual(["REQ-07", "REQ-19"]);
    expect(slice.missingReqIds).toEqual([]);
    expect(slice.markdown).toContain("REQ-07");
    expect(slice.markdown).toContain("REQ-19");
    expect(slice.markdown).toContain("All timestamps are stored in UTC.");
    expect(slice.markdown).not.toContain("REQ-01:");
    expect(slice.markdown).not.toContain("REQ-15:");
    expect(slice.markdown).not.toContain("REQ-30:");
    expect(slice.reductionPercent).toBeGreaterThanOrEqual(70);
  });

  test("gatekeeper warns above soft spec line/REQ budgets and fails above hard line budget", () => {
    const base = loadStarterFixtureProject();

    // 1. Default starter spec is well within budget -> 0 warnings
    const normalRes = evaluateStageGate(base, "spec", { verifyOutputFilesOnDisk: false });
    expect(normalRes.ok).toBe(true);
    expect(normalRes.warnings).toEqual([]);

    // 2. Soft line budget (> 350 lines) -> PASS with warning
    const softLinesProj = structuredClone(base);
    softLinesProj.specMd = `${base.specMd}\n${Array.from({ length: 360 }, (_, i) => `- Note line ${i}`).join("\n")}`;
    const softLinesRes = evaluateStageGate(softLinesProj, "spec", { verifyOutputFilesOnDisk: false });
    expect(softLinesRes.ok).toBe(true);
    expect(softLinesRes.warnings.some((w) => w.includes("spec.md is large"))).toBe(true);

    // 3. Soft REQ count budget (> 25 REQs) -> PASS with warning
    const manyReqsProj = structuredClone(base);
    manyReqsProj.specMd = `${base.specMd}\n${Array.from({ length: 28 }, (_, i) => `- REQ-${String(i + 10).padStart(2, "0")}: Rule ${i}`).join("\n")}`;
    const manyReqsRes = evaluateStageGate(manyReqsProj, "spec", { verifyOutputFilesOnDisk: false });
    expect(manyReqsRes.ok).toBe(true);
    expect(manyReqsRes.warnings.some((w) => w.includes("requirements (> 25"))).toBe(true);

    // 4. Hard line budget (> 800 lines) -> FAIL
    const hugeProj = structuredClone(base);
    hugeProj.specMd = `${base.specMd}\n${Array.from({ length: 820 }, (_, i) => `- Bloat line ${i}`).join("\n")}`;
    const hugeRes = evaluateStageGate(hugeProj, "spec", { verifyOutputFilesOnDisk: false });
    expect(hugeRes.ok).toBe(false);
    expect(hugeRes.failures.some((f) => f.includes("exceeds hard line budget"))).toBe(true);
  });

  test("Factory RUN_WAVE_TASKS writes and passes task-scoped spec slice pointers to coding workers", async () => {
    const dir = createTempRepo();
    const cfgPath = path.join(dir, ".sdd/config.yaml");
    const cfg = Bun.YAML.parse(fs.readFileSync(cfgPath, "utf8")) as any;
    cfg.governance.profile = "fast";
    cfg.stack = { ...(cfg.stack ?? {}), factory: "headless" };
    cfg.factory = { ...(cfg.factory ?? {}), worktree_isolation: false };
    fs.writeFileSync(cfgPath, Bun.YAML.stringify(cfg, null, 2), "utf8");

    // Approve Gate 4 and move directly into implementation with T-01 ready
    const ctxPath = path.join(dir, ".sdd/context.yaml");
    const ctx = Bun.YAML.parse(fs.readFileSync(ctxPath, "utf8")) as any;
    ctx.stage.current = "implementation";
    ctx.gates.gate_3_spec.status = "approved";
    ctx.gates.gate_4_plan.status = "approved";
    ctx.gates.gate_6_promote.status = "approved";
    ctx.tasks = [ctx.tasks[0]]; // Just T-01 (spec_refs: ["REQ-02"])
    fs.writeFileSync(ctxPath, Bun.YAML.stringify(ctx, null, 2), "utf8");

    const observedPointers: string[] = [];
    const res = await runFactory({
      rootDir: dir,
      driverId: "mock",
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
      mockHandler: async (brief) => {
        if (brief.stage === "implementation" && brief.taskId === "T-01") {
          observedPointers.push(...brief.pointers);
        }
        return { ok: true, durationMs: 1, summary: `ok ${brief.stage}` };
      },
    });

    expect(res.status).toBe("DONE");
    const slicePtr = observedPointers.find((p) => p.startsWith(".sdd/audit/slices/") && p.endsWith("-T-01.md"));
    expect(slicePtr).toBeDefined();
    const sliceText = fs.readFileSync(path.join(dir, slicePtr!), "utf8");
    expect(sliceText).toContain("REQ-02");
    expect(sliceText).not.toContain("REQ-04:");
  });
});
