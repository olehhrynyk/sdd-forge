import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  buildProjectCostReport,
  calculateCostUsd,
  estimateRemainingRunCost,
  normalizeUsage,
  parseCliUsageFromJson,
  parseCodexEvents,
} from "../src/cost-tracker.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { createTempStarterRepo, loadStarterFixtureProject, REPO_ROOT } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Execution Token & USD Cost Tracking", () => {
  test("calculates exact USD cost for Claude, Codex/GPT, and zero-cost offline models", () => {
    // Claude Sonnet 4.6: $3/1M in, $15/1M out, $0.30/1M cache read
    const sonnetCost = calculateCostUsd("claude-sonnet-4-6", {
      inputTokens: 100_000,
      outputTokens: 10_000,
      cacheReadTokens: 200_000,
    });
    expect(sonnetCost).toBeCloseTo(0.3 + 0.15 + 0.06, 5);

    // Claude Opus 4.6: $5/1M in, $25/1M out
    const opusCost = calculateCostUsd("claude-opus-4-6", {
      inputTokens: 10_000,
      outputTokens: 2_000,
    });
    expect(opusCost).toBeCloseTo(0.05 + 0.05, 5);

    // Offline / mock models always cost $0
    expect(calculateCostUsd("mock", { inputTokens: 50_000, outputTokens: 10_000 })).toBe(0);
    expect(calculateCostUsd("deterministic", { inputTokens: 50_000, outputTokens: 10_000 })).toBe(0);
  });

  test("parses real usage and total_cost_usd from claude -p --output-format json", () => {
    const sampleJson = JSON.stringify({
      type: "result",
      result: "Implemented T-01 and verified all tests pass.",
      total_cost_usd: 0.0425,
      usage: {
        input_tokens: 8500,
        output_tokens: 1200,
        cache_read_input_tokens: 4000,
      },
    });
    const parsed = parseCliUsageFromJson(sampleJson, "claude-sonnet-4-6");
    expect(parsed.text).toContain("Implemented T-01");
    expect(parsed.usage?.inputTokens).toBe(8500);
    expect(parsed.usage?.outputTokens).toBe(1200);
    expect(parsed.usage?.cacheReadTokens).toBe(4000);
    expect(parsed.usage?.totalTokens).toBe(13700);
    expect(parsed.usage?.costUsd).toBe(0.0425);
    expect(parsed.usage?.source).toBe("cli");
  });

  test("Factory aggregates worker & reviewer token usage into totalUsage and persists it to factory-timeline.json", async () => {
    const dir = createTempStarterRepo("sdd-cost-factory-");
    tempDirs.push(dir);

    const cfgPath = path.join(dir, ".sdd/config.yaml");
    const cfg = Bun.YAML.parse(fs.readFileSync(cfgPath, "utf8")) as any;
    cfg.governance.profile = "fast";
    cfg.stack = { ...(cfg.stack ?? {}), factory: "headless" };
    cfg.factory = { ...(cfg.factory ?? {}), worktree_isolation: false };
    fs.writeFileSync(cfgPath, Bun.YAML.stringify(cfg, null, 2), "utf8");

    const ctxPath = path.join(dir, ".sdd/context.yaml");
    const ctx = Bun.YAML.parse(fs.readFileSync(ctxPath, "utf8")) as any;
    ctx.stage.current = "implementation";
    ctx.gates.gate_3_spec.status = "approved";
    ctx.gates.gate_4_plan.status = "approved";
    ctx.gates.gate_6_promote.status = "approved";
    ctx.tasks = [ctx.tasks[0]];
    fs.writeFileSync(ctxPath, Bun.YAML.stringify(ctx, null, 2), "utf8");

    const res = await runFactory({
      rootDir: dir,
      driverId: "mock",
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
      mockHandler: async (brief) => ({
        ok: true,
        durationMs: 5,
        summary: `done ${brief.stage}`,
        usage: normalizeUsage(brief.model, {
          inputTokens: 4000,
          outputTokens: 1000,
          source: "cli",
        }),
      }),
    });

    expect(res.status).toBe("DONE");
    // 1 task + 2 parallel reviewers + 1 runtime_verify = 4 worker dispatches -> 20,000 total tokens
    expect(res.totalUsage?.totalTokens).toBe(20_000);
    expect(res.totalUsage?.costUsd).toBeGreaterThan(0);

    const timelineFile = JSON.parse(fs.readFileSync(path.join(dir, ".sdd/audit/factory-timeline.json"), "utf8"));
    expect(timelineFile.totalUsage.totalTokens).toBe(20_000);
    expect(timelineFile.totalUsage.costUsd).toBe(res.totalUsage?.costUsd);
  });

  test("buildProjectCostReport reports offline $0.00 mode AND live reference estimates cleanly", () => {
    const project = loadStarterFixtureProject();
    const offline = buildProjectCostReport(project, []);
    expect(offline.mode).toBe("offline-deterministic");
    expect(offline.actual.costUsd).toBe(0);
    expect(offline.actual.totalTokens).toBe(0);
    expect(offline.referenceLiveEstimate.fullRunTokens).toBeGreaterThan(0);
    expect(offline.referenceLiveEstimate.fullRunCostUsd).toBeGreaterThan(0);
    expect(offline.referenceLiveEstimate.amendmentCostUsd).toBeLessThan(
      offline.referenceLiveEstimate.fullRunCostUsd,
    );

    const live = buildProjectCostReport(project, [
      {
        role: "implementer",
        model: "claude-sonnet-4-6",
        durationMs: 1200,
        usage: normalizeUsage("claude-sonnet-4-6", { inputTokens: 10_000, outputTokens: 2_000, source: "cli" }),
      },
    ]);
    expect(live.mode).toBe("live");
    expect(live.actual.totalTokens).toBe(12_000);
    expect(live.actual.costUsd).toBeCloseTo(0.06, 4);
    expect(live.byRole.length).toBe(1);
    expect(live.byRole[0].role).toBe("implementer");
  });

  test("the estimate of a full initiative includes the reviews in between and the answers to open questions", () => {
    const project = loadStarterFixtureProject();
    Object.assign(project.context, { stage: { current: "discovery", status: "in_progress" }, tasks: [], checks: {}, phase_reviews: {} });
    project.config.factory = { ...project.config.factory!, review_every_phase: true, qa_mode: "agent-then-human" };
    const inBetween = () => estimateRemainingRunCost(project, "claude-cli").steps.filter((s) => ["stage_reviewer", "answerer"].includes(s.role)).map((s) => s.stage);
    expect(inBetween()).toEqual(["Stage 1 Answers", "Reviews in between (6)"]);

    const task = (id: string, status: string, ...blocked_by: string[]) => ({ id, title: id, slice_type: "vertical_slice", status, blocked_by });
    project.context.stage.current = "implementation";
    project.context.tasks = [task("T-01", "done"), task("T-02", "ready", "T-01"), task("T-03", "ready", "T-02")];
    expect(inBetween()).toEqual(["Reviews in between (2)"]);
    project.context.stage.current = "validation";
    expect(inBetween()).toEqual([]);

    project.config.factory.review_every_phase = false;
    project.context.stage.current = "discovery";
    expect(inBetween()).toEqual(["Stage 1 Answers"]);
  });

  test("pre-flight cost estimator calculates remaining work and CLI prompts yes/no unless --yes (-y) is passed", () => {
    const dir = createTempStarterRepo("sdd-preflight-");
    tempDirs.push(dir);

    const cfgPath = path.join(dir, ".sdd/config.yaml");
    const cfg = Bun.YAML.parse(fs.readFileSync(cfgPath, "utf8")) as any;
    cfg.stack = { ...(cfg.stack ?? {}), factory: "headless" };
    cfg.factory = { ...(cfg.factory ?? {}), worktree_isolation: false };
    fs.writeFileSync(cfgPath, Bun.YAML.stringify(cfg, null, 2), "utf8");

    // Verify estimateRemainingRunCost distinguishes live claude-cli vs offline mock
    const project = loadStarterFixtureProject();
    const claudeEst = estimateRemainingRunCost(project, "claude-cli");
    expect(claudeEst.isPaidLlm).toBe(true);
    expect(claudeEst.totalTokens).toBeGreaterThan(0);
    expect(claudeEst.estimatedCostUsd).toBeGreaterThan(0);

    const mockEst = estimateRemainingRunCost(project, "mock");
    expect(mockEst.isPaidLlm).toBe(false);
    expect(mockEst.estimatedCostUsd).toBe(0);

    const cliPath = path.join(REPO_ROOT, "src/cli.ts");

    // 1. Standalone estimate command succeeds and prints pre-flight summary
    const estProc = Bun.spawnSync(
      [process.execPath, cliPath, "estimate", "--driver", "claude-cli", "--root", dir],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(estProc.exitCode).toBe(0);
    const estOut = new TextDecoder().decode(estProc.stdout);
    expect(estOut).toContain("Pre-Flight Cost Estimate");
    expect(estOut).toContain("LIVE PAID LLM");

    // 2. Answering 'n' cancels execution safely (exit code 1)
    const cancelProc = Bun.spawnSync(
      [process.execPath, cliPath, "factory", "run", "--driver", "mock", "--root", dir],
      { stdin: new TextEncoder().encode("n\n"), stdout: "pipe", stderr: "pipe" },
    );
    expect(cancelProc.exitCode).toBe(1);
    expect(new TextDecoder().decode(cancelProc.stdout)).toContain("Cancelled by user");

    // 3. Answering 'y' proceeds cleanly
    const yesInputProc = Bun.spawnSync(
      [process.execPath, cliPath, "factory", "run", "--driver", "mock", "--root", dir],
      { stdin: new TextEncoder().encode("y\n"), stdout: "pipe", stderr: "pipe" },
    );
    expect(yesInputProc.exitCode).toBe(0);
    expect(new TextDecoder().decode(yesInputProc.stdout)).toContain("Factory Run");

    // 4. Passing --yes (and -y) skips prompt completely without stdin
    const flagProc = Bun.spawnSync(
      [process.execPath, cliPath, "factory", "run", "--driver", "mock", "-y", "--root", dir],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(flagProc.exitCode).toBe(0);
    const flagOut = new TextDecoder().decode(flagProc.stdout);
    expect(flagOut).toContain("[auto-approved via --yes");
    expect(flagOut).toContain("Factory Run");
  });

  test("reads what Codex really used, without counting cached tokens twice", () => {
    const events = [
      { type: "thread.started" },
      { type: "item.completed", item: { type: "agent_message", text: "first" } },
      { type: "turn.completed", usage: { input_tokens: 1_000_000, cached_input_tokens: 900_000, output_tokens: 10_000 } },
      { type: "item.completed", item: { type: "agent_message", text: "last" } },
    ];
    const parsed = parseCodexEvents(`warning: not json\n${events.map((e) => JSON.stringify(e)).join("\n")}\n{broken`, "gpt-6.2-sol");
    expect(parsed.text).toBe("last");
    expect(parsed.usage).toMatchObject({ inputTokens: 100_000, cacheReadTokens: 900_000, outputTokens: 10_000, source: "cli" });
    expect(parsed.usage!.costUsd).toBeCloseTo(0.1 * 2 + 0.9 * 0.1 + 0.01 * 10, 5);
    expect(parseCodexEvents('{"type":"turn.failed","error":{"message":"429 Too Many Requests"}}', "gpt-6.2-sol")).toEqual({ error: "429 Too Many Requests" });
  });
});
