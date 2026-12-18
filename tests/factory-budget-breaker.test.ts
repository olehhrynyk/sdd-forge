import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runFactory } from "../src/factory/orchestrator.ts";
import { evaluateRunBudget, resolveEffectiveTokenBudgetLimit } from "../src/factory/reliability.ts";
import type { FactoryTimelineEntry } from "../src/factory/types.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeTimelineEntry(totalTokens: number, costUsd: number): FactoryTimelineEntry {
  return {
    timestamp: new Date().toISOString(),
    step: 1,
    action: "TEST_STEP",
    role: "implementer",
    model: "claude-sonnet-4-6",
    verdict: "PASS",
    durationMs: 100,
    usage: {
      inputTokens: Math.floor(totalTokens * 0.7),
      outputTokens: Math.ceil(totalTokens * 0.3),
      totalTokens,
      costUsd,
      estimated: false,
    },
    summary: "ok",
  };
}

describe("IMP-012: Cumulative Token & USD Cost Circuit Breaker with Budget Wrap-Up Signals", () => {
  test("1. evaluateRunBudget handles unlimited, soft warning threshold, USD breach, token breach, and wall-time breach", () => {
    const timeline = [makeTimelineEntry(40_000, 0.85)];

    // Under threshold -> no warn, no breach
    const okRes = evaluateRunBudget({
      timeline,
      elapsedMs: 5_000,
      maxWallMs: 3_600_000,
      maxCostUsd: 2.0,
      maxTokens: 200_000,
      warnAtPct: 80,
    });
    expect(okRes.exceeded).toBe(false);
    expect(okRes.warnThresholdReached).toBe(false);
    expect(okRes.wrapUpNote).toBeUndefined();

    // At 85% USD -> soft wrap-up warning fires without halting
    const warnRes = evaluateRunBudget({
      timeline,
      elapsedMs: 5_000,
      maxWallMs: 3_600_000,
      maxCostUsd: 1.0,
      warnAtPct: 80,
    });
    expect(warnRes.exceeded).toBe(false);
    expect(warnRes.warnThresholdReached).toBe(true);
    expect(warnRes.utilizationPct).toBe(85);
    expect(warnRes.wrapUpNote).toContain("[BUDGET-WARN]");
    expect(warnRes.wrapUpNote).toContain("85%");

    // USD cost breach
    const costBreach = evaluateRunBudget({
      timeline: [...timeline, makeTimelineEntry(15_000, 0.25)],
      elapsedMs: 5_000,
      maxWallMs: 3_600_000,
      maxCostUsd: 1.0,
      checkpointLabel: "WAVE_1_FIX",
    });
    expect(costBreach.exceeded).toBe(true);
    expect(costBreach.metric).toBe("cost_usd");
    expect(costBreach.reason).toContain("Exceeded USD cost budget");
    expect(costBreach.reason).toContain("WAVE_1_FIX");

    // Token breach
    const tokenBreach = evaluateRunBudget({
      timeline: [makeTimelineEntry(60_000, 0.2)],
      elapsedMs: 5_000,
      maxWallMs: 3_600_000,
      maxTokens: 50_000,
    });
    expect(tokenBreach.exceeded).toBe(true);
    expect(tokenBreach.metric).toBe("tokens");
    expect(tokenBreach.reason).toContain("Exceeded cumulative token budget");

    // Wall-time breach
    const wallBreach = evaluateRunBudget({
      timeline: [],
      elapsedMs: 70_000,
      maxWallMs: 60_000,
    });
    expect(wallBreach.exceeded).toBe(true);
    expect(wallBreach.metric).toBe("wall_time");
    expect(wallBreach.reason).toContain("Exceeded wall-time budget");
  });

  test("2. resolveEffectiveTokenBudgetLimit enforces CLI > config.max_tokens > governance.token_budget tier fallback", () => {
    const dir = createTempStarterRepo("sdd-budget-tier-");
    tempDirs.push(dir);
    const proj = loadProject(dir);
    proj.config.governance = {
      ...proj.config.governance,
      token_budget: {
        amendment_max: 25_000,
        partial_rerun_max: 75_000,
        full_rerun_max: 200_000,
      },
    };
    proj.context.initiative.change_tier = "amendment";

    // Disabled by default -> undefined
    expect(resolveEffectiveTokenBudgetLimit(proj).maxTokens).toBeUndefined();

    // Tier enforcement enabled -> maps to amendment_max
    const tierRes = resolveEffectiveTokenBudgetLimit(proj, { enforceTierTokenBudget: true });
    expect(tierRes.maxTokens).toBe(25_000);
    expect(tierRes.source).toBe("governance.token_budget.amendment");

    // Config max_tokens overrides tier
    proj.config.factory = { ...proj.config.factory, budgets: { max_tokens: 40_000, enforce_tier_token_budget: true } };
    expect(resolveEffectiveTokenBudgetLimit(proj).maxTokens).toBe(40_000);

    // Explicit CLI override wins over all
    expect(resolveEffectiveTokenBudgetLimit(proj, { maxTokens: 12_000 }).maxTokens).toBe(12_000);
  });

  test("3. Orchestrator emits one-time [BUDGET-WARN] with wrap-up brief note, halts cleanly with BUDGET_EXCEEDED, and resumes cleanly with a higher cap", async () => {
    const dir = createTempStarterRepo("sdd-budget-orch-");
    tempDirs.push(dir);
    const proj = loadProject(dir);
    proj.context.stage.current = "implementation";
    proj.context.stage.status = "in_progress";
    proj.context.gates.gate_1_discovery = { mode: "auto", status: "approved" };
    proj.context.gates.gate_2_requirements = { mode: "auto", status: "approved" };
    proj.context.gates.gate_3_spec = { mode: "auto", status: "approved" };
    proj.context.gates.gate_4_plan = { mode: "auto", status: "approved" };
    proj.context.checks.discovery = { status: "pass", ran_at: new Date().toISOString() };
    proj.context.checks.requirements = { status: "pass", ran_at: new Date().toISOString() };
    proj.context.checks.specification = { status: "pass", ran_at: new Date().toISOString() };
    proj.context.checks.planning = { status: "pass", ran_at: new Date().toISOString() };
    proj.context.tasks = [
      {
        id: "T-01",
        title: "Wave 1 task",
        slice_type: "vertical_slice",
        seam: "step1",
        status: "pending",
        blocked_by: [],
        output_paths: ["src/step1.ts"],
        acceptance_criteria: ["ok"],
        spec_refs: ["REQ-01"],
      },
      {
        id: "T-02",
        title: "Wave 2 task",
        slice_type: "vertical_slice",
        seam: "step2",
        status: "pending",
        blocked_by: ["T-01"],
        output_paths: ["src/step2.ts"],
        acceptance_criteria: ["ok"],
        spec_refs: ["REQ-01"],
      },
    ];
    fs.writeFileSync(path.join(dir, ".sdd/context.yaml"), Bun.YAML.stringify(proj.context, null, 2), "utf8");

    const seenObjectives: string[] = [];
    const events: string[] = [];
    let callCount = 0;

    // Cap = $1.00; Wave 1 spends $0.85 (triggers 80% warn), Wave 2 spends $0.25 -> hits $1.10 before Stage 5 review!
    const halted = await runFactory({
      rootDir: dir,
      driverId: "mock",
      autonomous: true,
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
      maxCostUsd: 1.0,
      budgetWarnAtPct: 80,
      mockHandler: (brief) => {
        callCount++;
        seenObjectives.push(brief.objective);
        const cost = callCount === 1 ? 0.85 : 0.25;
        return {
          ok: true,
          summary: `Completed ${brief.taskId ?? brief.stage}`,
          durationMs: 5,
          usage: {
            inputTokens: 10_000,
            outputTokens: 5_000,
            totalTokens: 15_000,
            costUsd: cost,
            estimated: false,
          },
        };
      },
      onEvent: (m) => events.push(m),
    });

    expect(halted.status).toBe("BUDGET_EXCEEDED");
    expect(halted.blockedReason).toContain("Exceeded USD cost budget");
    expect(events.filter((e) => e.includes("[BUDGET-WARN]")).length).toBe(1);
    // Worker 2 received the budget wrap-up signal in its objective
    expect(seenObjectives.length).toBe(2);
    expect(seenObjectives[1]).toContain("[BUDGET-WARN]");
    // Progress checkpointed: both T-01 and T-02 persisted as done
    const afterHalt = loadProject(dir);
    expect(afterHalt.context.tasks.every((t) => t.status === "done")).toBe(true);
    expect(fs.existsSync(path.join(dir, ".sdd/audit/factory-timeline.json"))).toBe(true);
    expect(fs.readFileSync(path.join(dir, ".sdd/audit/factory-runs.tsv"), "utf8")).toContain("BUDGET_EXCEEDED");

    // Resume cleanly with a higher --max-cost cap -> completes remaining stages without re-running T-01/T-02
    const resumedTasks: string[] = [];
    const resumed = await runFactory({
      rootDir: dir,
      driverId: "mock",
      autonomous: true,
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
      maxCostUsd: 10.0,
      mockHandler: (brief) => {
        if (brief.taskId) resumedTasks.push(brief.taskId);
        return {
          ok: true,
          summary: "PASS",
          durationMs: 5,
          issues: [],
          usage: { inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500, costUsd: 0.05, estimated: false },
        };
      },
    });
    expect(resumed.status).toBe("DONE");
    expect(resumedTasks).toEqual([]);
  });

  test("4. Orchestrator halts inside inner per-wave WAVE_REVIEW/WAVE_FIX loop on maxTokens breach and CLI validates --max-cost/--max-tokens", async () => {
    const dir = createTempStarterRepo("sdd-budget-wave-");
    tempDirs.push(dir);
    const proj = loadProject(dir);
    proj.context.stage.current = "implementation";
    proj.context.stage.status = "in_progress";
    proj.context.gates.gate_1_discovery = { mode: "auto", status: "approved" };
    proj.context.gates.gate_2_requirements = { mode: "auto", status: "approved" };
    proj.context.gates.gate_3_spec = { mode: "auto", status: "approved" };
    proj.context.gates.gate_4_plan = { mode: "auto", status: "approved" };
    proj.context.tasks = [
      {
        id: "T-01",
        title: "Wave 1 task",
        slice_type: "vertical_slice",
        seam: "step1",
        status: "pending",
        blocked_by: [],
        output_paths: ["src/step1.ts"],
        acceptance_criteria: ["ok"],
        spec_refs: ["REQ-01"],
      },
    ];
    fs.writeFileSync(path.join(dir, ".sdd/context.yaml"), Bun.YAML.stringify(proj.context, null, 2), "utf8");

    let fixCalled = false;
    const waveHalted = await runFactory({
      rootDir: dir,
      driverId: "mock",
      reviewEveryPhase: true,
      autonomous: true,
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
      maxTokens: 20_000,
      mockHandler: (brief) => {
        if (brief.stage.startsWith("wave_fix:")) {
          fixCalled = true;
        }
        if (brief.role === "stage_reviewer") {
          return {
            ok: false,
            summary: "FAIL",
            durationMs: 5,
            issues: [
              {
                id: "W-1",
                axis: "standards",
                severity: "blocking",
                description: "Needs fix",
                evidence: "src/step1.ts:1",
                status: "open",
              },
            ],
            usage: { inputTokens: 10_000, outputTokens: 5_000, totalTokens: 15_000, costUsd: 0.1, estimated: false },
          };
        }
        return {
          ok: true,
          summary: "Done",
          durationMs: 5,
          usage: { inputTokens: 6_000, outputTokens: 2_000, totalTokens: 8_000, costUsd: 0.05, estimated: false },
        };
      },
    });

    expect(waveHalted.status).toBe("BUDGET_EXCEEDED");
    expect(waveHalted.blockedReason).toContain("Exceeded cumulative token budget");
    expect(waveHalted.blockedReason).toContain("WAVE_1_FIX");
    expect(fixCalled).toBe(false);

    // CLI flag validation
    const cliPath = path.resolve(import.meta.dir, "../src/cli.ts");
    const badCost = Bun.spawnSync(["bun", cliPath, "factory", "run", "--force", "--max-cost", "-5", "--dry-run", "--root", dir], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(badCost.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(badCost.stderr)).toContain("Invalid --max-cost");

    const okDryRun = Bun.spawnSync(
      ["bun", cliPath, "factory", "run", "--force", "--driver", "mock", "--max-cost", "5.5", "--max-tokens", "50000", "--dry-run", "--root", dir],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(okDryRun.exitCode).toBe(0);
    expect(new TextDecoder().decode(okDryRun.stdout)).toContain("status=DRY_RUN");
  });
});
