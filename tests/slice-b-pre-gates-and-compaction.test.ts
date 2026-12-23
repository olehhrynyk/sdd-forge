import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runFactory } from "../src/factory/orchestrator.ts";
import { reconcileFactoryStateOnStartup } from "../src/factory/reliability.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerDriver } from "../src/factory/types.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

describe("Slice B: Pre-Review Deterministic Gates & Startup context.yaml Compaction", () => {
  test("1. Wave test_runner pre-gate skips paid stage_reviewer ($0.00) on failing tests, feeds output tail to WAVE_FIX, then reviews once green", async () => {
    const dir = createTempStarterRepo("sdd-wave-test-pregate-");
    const cfgPath = path.join(dir, ".sdd/config.yaml");
    const cfg = Bun.YAML.parse(fs.readFileSync(cfgPath, "utf8")) as any;
    cfg.governance.profile = "fast";
    cfg.stack = { ...(cfg.stack ?? {}), factory: "headless" };
    cfg.factory = { ...(cfg.factory ?? {}), worktree_isolation: false, review_every_phase: true };
    fs.writeFileSync(cfgPath, Bun.YAML.stringify(cfg, null, 2), "utf8");

    // Configure deterministic test_runner: fails while .sdd/broken.flag exists
    const flagPath = path.join(dir, ".sdd/broken.flag");
    fs.writeFileSync(
      path.join(dir, ".sdd/tools.yaml"),
      `version: "0.1.0"
capabilities:
  test_runner:
    kind: "cli"
    stages: ["implementation", "validation", "runtime_verify"]
    command: "bun -e \\"const fs=require('node:fs'); if (fs.existsSync('.sdd/broken.flag')) { console.error('FAIL: unit assertion boom'); process.exit(1); } console.log('PASS: all green');\\""
    read_only: false
    required: true
`,
      "utf8",
    );

    const ctxPath = path.join(dir, ".sdd/context.yaml");
    const ctx = Bun.YAML.parse(fs.readFileSync(ctxPath, "utf8")) as any;
    ctx.stage.current = "implementation";
    ctx.gates.gate_3_spec.status = "approved";
    ctx.gates.gate_4_plan.status = "approved";
    ctx.gates.gate_6_promote.status = "approved";
    ctx.tasks = [
      {
        ...ctx.tasks[0],
        id: "T-01",
        status: "ready",
        output_paths: ["src/t1.ts"],
        spec_refs: ["REQ-02"],
      },
    ];
    fs.writeFileSync(ctxPath, Bun.YAML.stringify(ctx, null, 2), "utf8");

    let waveReviewerCalls = 0;
    let waveFixCalls = 0;
    let fixBriefSawFailureOutput = false;

    const driver: WorkerDriver = {
      id: "mock",
      async dispatch(brief: WorkerBrief) {
        if (brief.stage === "implementation" && brief.role === "implementer") {
          fs.mkdirSync(path.join(dir, "src"), { recursive: true });
          fs.writeFileSync(path.join(dir, "src/t1.ts"), "export const x = 1;\n", "utf8");
          // Introduce test failure on initial implementation
          fs.writeFileSync(flagPath, "broken\n", "utf8");
          return { ok: true, summary: "implemented T-01 (with failing test)", durationMs: 2 };
        }
        if (brief.stage.startsWith("wave_fix:")) {
          waveFixCalls++;
          if (brief.objective.includes("unit assertion boom")) {
            fixBriefSawFailureOutput = true;
          }
          // Fix the failing test
          if (fs.existsSync(flagPath)) fs.unlinkSync(flagPath);
          return { ok: true, summary: "fixed failing test", durationMs: 2 };
        }
        if (brief.role === "stage_reviewer") {
          waveReviewerCalls++;
          // Reviewer MUST only be invoked once the test_runner flag is gone!
          expect(fs.existsSync(flagPath)).toBe(false);
          return { ok: true, summary: "Wave clean", issues: [], durationMs: 2 };
        }
        return { ok: true, summary: `ok ${brief.stage}`, issues: [], durationMs: 2 };
      },
    };

    const res = await runFactory({
      rootDir: dir,
      driver,
      driverId: "mock",
      reviewEveryPhase: true,
      runTestGate: true,
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: true,
      maxSteps: 10,
    });

    expect(res.status).toBe("DONE");
    expect(waveFixCalls).toBe(1);
    expect(fixBriefSawFailureOutput).toBe(true);
    expect(waveReviewerCalls).toBe(1);
    expect(res.timeline.some((t) => t.action === "WAVE_1_TEST_GATE" && t.verdict === "FAIL")).toBe(true);
    expect(res.timeline.some((t) => t.action === "WAVE_1_TEST_GATE" && t.verdict === "PASS")).toBe(true);
  });

  test("2. Stage 5 static review pre-gate catches anti-slop at $0.00 with 0 LLM reviewer calls, then dispatches both axes once clean", async () => {
    const dir = createTempStarterRepo("sdd-stage5-static-pregate-");
    const cfgPath = path.join(dir, ".sdd/config.yaml");
    const cfg = Bun.YAML.parse(fs.readFileSync(cfgPath, "utf8")) as any;
    cfg.governance.profile = "fast";
    cfg.stack = { ...(cfg.stack ?? {}), factory: "headless" };
    cfg.factory = { ...(cfg.factory ?? {}), worktree_isolation: false };
    fs.writeFileSync(cfgPath, Bun.YAML.stringify(cfg, null, 2), "utf8");

    // Seed a file with anti-slop markers on disk
    const outFile = path.join(dir, "src/feature.ts");
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, "// TODO: clean up later\n// @ts-ignore\nexport const v = 42;\n", "utf8");
    // Seed passing audit trail so audit check passes once slop is removed
    const auditFile = path.join(dir, ".sdd/audit/audit-trail.tsv");
    fs.mkdirSync(path.dirname(auditFile), { recursive: true });
    fs.writeFileSync(auditFile, "timestamp\tstage\tactor\tcommand\tverdict\tdetail\n2026-01-01T00:00:00Z\tcode\tdev\ttest\tPASS\tok\n", "utf8");

    const proj = loadProject(dir);
    proj.context.stage.current = "validation";
    proj.context.stage.status = "in_progress";
    proj.context.gates.gate_3_spec.status = "approved";
    proj.context.gates.gate_4_plan.status = "approved";
    proj.context.gates.gate_6_promote.status = "approved";
    proj.context.artifacts = {
      ...(proj.context.artifacts ?? {}),
      audit_trail_path: ".sdd/audit/audit-trail.tsv",
    };
    proj.context.tasks = [
      {
        ...proj.context.tasks[0],
        id: "T-01",
        status: "done",
        output_paths: ["src/feature.ts"],
        spec_refs: ["REQ-02"],
      },
    ];
    persistContext(dir, proj.context);

    let stdReviewerCalls = 0;
    let specReviewerCalls = 0;
    let fixCalls = 0;

    const driver: WorkerDriver = {
      id: "mock",
      async dispatch(brief: WorkerBrief) {
        if (brief.role === "implementer" && brief.stage === "fix_cycle") {
          fixCalls++;
          // Clean up the anti-slop markers!
          fs.writeFileSync(outFile, "export const v = 42;\n", "utf8");
          return { ok: true, summary: "Removed TODO and @ts-ignore", durationMs: 2 };
        }
        if (brief.role === "reviewer_standards") {
          stdReviewerCalls++;
          // Must NEVER be called while slop markers exist on disk!
          expect(fs.readFileSync(outFile, "utf8")).not.toContain("@ts-ignore");
          return { ok: true, summary: "Standards PASS", issues: [], durationMs: 2 };
        }
        if (brief.role === "reviewer_spec") {
          specReviewerCalls++;
          return { ok: true, summary: "Spec PASS", issues: [], durationMs: 2 };
        }
        return { ok: true, summary: `ok ${brief.stage}`, issues: [], durationMs: 2 };
      },
    };

    const res = await runFactory({
      rootDir: dir,
      driver,
      driverId: "mock",
      enforceStageGatekeepers: true,
      verifyOutputFilesOnDisk: true,
      runTestGate: false,
      autonomous: true,
      maxSteps: 10,
    });

    expect(res.status).toBe("DONE");
    expect(fixCalls).toBe(1);
    expect(stdReviewerCalls).toBe(1);
    expect(specReviewerCalls).toBe(1);
    expect(res.timeline.some((t) => t.action.startsWith("STATIC_REVIEW_GATE") && t.verdict === "FAIL")).toBe(true);
  });

  test("3. reconcileFactoryStateOnStartup archives fixed issues and caps inline rejected_approaches across BLOCKED runs", () => {
    const dir = createTempStarterRepo("sdd-startup-compact-");
    const proj = loadProject(dir);
    proj.context.stage.status = "blocked";
    proj.context.issues = [
      { id: "I-1", axis: "standards", severity: "blocking", description: "Fixed 1", status: "fixed" },
      { id: "I-2", axis: "standards", severity: "blocking", description: "Fixed 2", status: "fixed" },
      { id: "I-3", axis: "spec", severity: "blocking", description: "Fixed 3", status: "fixed" },
      { id: "I-4", axis: "spec", severity: "blocking", description: "Fixed 4", status: "fixed" },
      { id: "I-5", axis: "runtime", severity: "blocking", description: "Fixed 5", status: "fixed" },
      { id: "I-OPEN", axis: "standards", severity: "blocking", description: "Still open", status: "open" },
    ];
    proj.context.rejected_approaches = Array.from({ length: 14 }, (_, idx) => ({
      scope: "wave_0",
      cycle: idx + 1,
      approach: `Attempt ${idx + 1}`,
      rejection_reason: `Failed reason ${idx + 1}`,
      recorded_at: new Date(Date.UTC(2026, 0, idx + 1)).toISOString(),
    }));
    persistContext(dir, proj.context);

    const reloaded = loadProject(dir);
    const report = reconcileFactoryStateOnStartup(dir, reloaded);

    expect(report.mutatedContext).toBe(true);
    expect(report.archivedIssuesCount).toBe(5);
    expect(report.archivedRejectedCount).toBe(4);
    expect(reloaded.context.issues!.length).toBe(1);
    expect(reloaded.context.issues![0].id).toBe("I-OPEN");
    expect(reloaded.context.rejected_approaches?.length).toBe(10);
    expect(reloaded.context.rejected_approaches?.[0].approach).toBe("Attempt 5");

    const resolvedLines = fs
      .readFileSync(path.join(dir, ".sdd/audit/resolved-issues.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/);
    expect(resolvedLines.length).toBe(5);

    const rejectedLines = fs
      .readFileSync(path.join(dir, ".sdd/audit/rejected-approaches.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/);
    expect(rejectedLines.length).toBe(4);
  });
});
