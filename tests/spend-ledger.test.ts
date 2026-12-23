import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeOutput, calculateCostUsd, parseCliUsageFromJson } from "../src/cost-tracker.ts";
import { ClaudeCliDriver } from "../src/factory/drivers/index.ts";
import type { TokenUsage, WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { isMeasured, readPlan, readSpend, starterHistory } from "../src/spend/ledger.ts";
import { loopOf, meterDriver } from "../src/spend/meter.ts";

const dirs: string[] = [];
const oldBin = process.env.SDD_CLAUDE_BIN;
afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  if (oldBin === undefined) delete process.env.SDD_CLAUDE_BIN;
  else process.env.SDD_CLAUDE_BIN = oldBin;
});
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-spend-"));
  dirs.push(dir);
  return dir;
};

// Numbers of a real Claude Code call from 2026-12-22
const RESULT = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "Done.",
  total_cost_usd: 0.1221062,
  usage: { input_tokens: 14, cache_creation_input_tokens: 21030, cache_read_input_tokens: 187782, output_tokens: 1918, cache_creation: { ephemeral_1h_input_tokens: 21030, ephemeral_5m_input_tokens: 0 } },
  modelUsage: { "claude-sonnet-5-5": { inputTokens: 14, outputTokens: 1918, cacheReadInputTokens: 187782, cacheCreationInputTokens: 21030, cacheCreationEphemeral1hInputTokens: 21030, costUSD: 0.1221062 } },
};
const step = (id: string, read: number, write: number, text = "ok") =>
  JSON.stringify({
    type: "assistant",
    message: { id, model: "claude-sonnet-5-5", content: [{ type: "text", text }], usage: { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: write, cache_creation: { ephemeral_1h_input_tokens: write } } },
  });

const brief = (over: Partial<WorkerBrief> = {}): WorkerBrief => ({
  runId: "run-1",
  role: "implementer",
  stage: "implementation",
  model: "sonnet",
  effort: "medium",
  cwd: ".",
  workerPreamblePath: "w.md",
  pointers: [],
  objective: "x",
  timeoutMs: 60_000,
  ...over,
});

describe("Reading what Claude Code used", () => {
  test("the recorded tokens explain the price Claude Code reports", () => {
    const { usage } = parseCliUsageFromJson(JSON.stringify(RESULT), "sonnet");
    expect(usage).toMatchObject({ model: "claude-sonnet-5-5", inputTokens: 14, cacheWriteTokens: 21030, cacheWriteHourTokens: 21030, cacheReadTokens: 187782, outputTokens: 1918, basis: "reported" });
    const { costUsd, ...tokens } = usage!;
    expect(calculateCostUsd("claude-sonnet-5-5", tokens) / costUsd).toBeCloseTo(1, 2);
  });

  test("subagents count, although `usage` leaves them out", () => {
    const withSubagent = { ...RESULT, modelUsage: { ...RESULT.modelUsage, "claude-haiku-5-5": { inputTokens: 500, outputTokens: 40, cacheReadInputTokens: 1000, cacheCreationInputTokens: 0 } } };
    const { usage } = parseCliUsageFromJson(JSON.stringify(withSubagent), "sonnet");
    expect(usage).toMatchObject({ model: "claude-sonnet-5-5", inputTokens: 514, outputTokens: 1958, cacheReadTokens: 188_782 });
  });

  test("a stream is read line by line, each response once, and the final line wins", () => {
    const output = new ClaudeOutput("sonnet");
    for (const line of [JSON.stringify({ type: "system", subtype: "init" }), step("m1", 1000, 500), step("m1", 1000, 500), step("m2", 1500, 200)]) output.push(line);
    expect(output.usage).toMatchObject({ inputTokens: 4, cacheReadTokens: 2500, cacheWriteTokens: 700, basis: "partial" });
    output.push(JSON.stringify(RESULT));
    expect(output.usage).toMatchObject({ costUsd: 0.122106, basis: "reported" });
    expect(output.text).toBe("Done.");
  });
});

describe("Calls that are stopped", () => {
  function fakeClaude(script: string): string {
    const dir = tempDir();
    process.env.SDD_CLAUDE_BIN = path.join(dir, "claude");
    fs.writeFileSync(process.env.SDD_CLAUDE_BIN, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return dir;
  }

  test("an agent that runs into its time limit is booked with what it had used", async () => {
    const dir = fakeClaude(`echo '${step("m1", 100_000, 20_000)}'\necho '${step("m2", 120_000, 5_000)}'\nexec sleep 30`);
    const live: TokenUsage[] = [];
    const driver = meterDriver(new ClaudeCliDriver(), { rootDir: dir, source: "factory", project: "p", initiative: "i" });
    const result = await driver.dispatch(brief({ cwd: dir, timeoutMs: 1_500, killGraceMs: 50, onUsage: (u) => live.push(u) }));
    expect(result).toMatchObject({ ok: false, failureKind: "timeout", usage: { cacheReadTokens: 220_000, cacheWriteTokens: 25_000, basis: "partial" } });
    expect(result.usage!.costUsd).toBeGreaterThan(0.1);
    expect(live.length).toBe(2);
    expect(readSpend(dir)).toMatchObject([{ kind: "first", outcome: "error", basis: "partial", cache_read: 220_000, usd: result.usage!.costUsd }]);
  });

  test("an agent that says nothing is booked with what such calls usually cost, not with the length of its prompt", async () => {
    const dir = fakeClaude("exec sleep 30");
    const silent: WorkerDriver = {
      id: "codex-cli",
      dispatch: async () => ({ ok: false, summary: "", durationMs: 600_000, failureKind: "timeout", usage: { inputTokens: 120, outputTokens: 0, totalTokens: 120, costUsd: 0.0002, source: "estimated", basis: "guessed" } }),
    };
    const result = await meterDriver(silent, { rootDir: dir, source: "factory", project: "p", initiative: "i" }).dispatch(brief({ model: "gpt-6.2-sol" }));
    expect(result.usage).toMatchObject({ basis: "guessed", source: "estimated" });
    expect(result.usage!.costUsd).toBeGreaterThan(0.5);
    expect(result.usage!.costUsd).toBeLessThan(3);
  });

  test("reaching --max-budget-usd is told apart from a failure", async () => {
    const dir = fakeClaude(`echo '${JSON.stringify({ type: "result", subtype: "error_max_budget_usd", is_error: true, total_cost_usd: 0.51, usage: { input_tokens: 5, output_tokens: 5 } })}'\nexit 1`);
    const result = await new ClaudeCliDriver().dispatch(brief({ cwd: dir, maxCostUsd: 0.5 }));
    expect(result).toMatchObject({ ok: false, stoppedAtLimit: true, usage: { costUsd: 0.51, basis: "reported" } });
    expect(result.error).toContain("limit of $0.50");
  });
});

describe("The person's plan", () => {
  // As Claude Code 2.1.327 sends it
  const event = (status: string) => JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status, resetsAt: 1797992400, rateLimitType: "five_hour", unifiedWindows: { five_hour: { utilization: 0.85, resetsAt: 1797992400, status }, seven_day: { utilization: 0.07, resetsAt: 1798369200, status: "allowed" } } } });

  test("how much of it is used is kept, and a warning is passed on in words", async () => {
    const output = new ClaudeOutput("sonnet");
    output.push(event("allowed"));
    expect(output.planWarning).toBeUndefined();
    expect(output.plan).toMatchObject({ tool: "claude-code", windows: [{ minutes: 300, usedPercent: 85 }, { minutes: 10_080, usedPercent: 7 }] });
    output.push(event("allowed_warning"));
    expect(output.planWarning).toBe("Your Claude plan is close to its limit (85% used, resets 2026-12-23 02:20 UTC). When it is used up, the run stops and can be resumed.");

    const rootDir = tempDir();
    const driver: WorkerDriver = { id: "claude-cli", dispatch: async () => ({ ok: true, summary: "", durationMs: 1, plan: output.plan }) };
    await meterDriver(driver, { rootDir, source: "factory", project: "p", initiative: "i" }).dispatch(brief());
    expect(readPlan(rootDir)).toEqual(output.plan!);
  });
});

describe("Spend ledger", () => {
  const paid = (over: Partial<WorkerResult> = {}): WorkerDriver => ({
    id: "claude-cli",
    dispatch: async () => ({ ok: true, summary: "ok", durationMs: 9_000, usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, costUsd: 0.1, source: "cli", basis: "reported" }, ...over }),
  });

  test("tells first attempts, reviews, repairs and repeat reviews apart", async () => {
    const rootDir = tempDir();
    const context = { rootDir, source: "factory" as const, project: "p", initiative: "i" };
    await meterDriver(paid(), context).dispatch(brief({ taskId: "T-01" }));
    await meterDriver(paid({ ok: false, failureKind: "defect" }), context).dispatch(brief({ role: "stage_reviewer", stage: "phase_review:wave_1" }));
    await meterDriver(paid(), context).dispatch(brief({ stage: "wave_fix:wave_1" }));
    await meterDriver(paid(), context).dispatch(brief({ role: "stage_reviewer", stage: "phase_review:wave_1" }));
    expect(readSpend(rootDir).map((r) => [r.kind, r.loop, r.attempt, r.outcome])).toEqual([
      ["first", "implementation", 1, "pass"],
      ["review", "wave_1", 1, "fail"],
      ["repair", "wave_1", 1, "pass"],
      ["repeat-review", "wave_1", 2, "pass"],
    ]);
    expect([loopOf("fix_cycle"), loopOf("validation"), loopOf("validation:doubt_driven"), loopOf("phase_fix:planning")]).toEqual(["final", "final", "final", "planning"]);
  });

  test("a driver that throws is booked, a mock and a program that is not installed are not", async () => {
    const rootDir = tempDir();
    const context = { rootDir, source: "evolve" as const, project: "sdd-forge", initiative: "IMP-1" };
    const broken: WorkerDriver = { id: "claude-cli", dispatch: async ({ onUsage }) => (onUsage?.({ inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0.4, source: "estimated", basis: "partial" }), Promise.reject(new Error("gone"))) };
    await expect(meterDriver(broken, context).dispatch(brief())).rejects.toThrow("gone");
    await meterDriver({ ...paid(), id: "mock" }, context).dispatch(brief());
    const missing: WorkerDriver = { id: "claude-cli", dispatch: async () => (await Bun.sleep(20), Bun.spawn(["no-such-agent-program"]), { ok: true, summary: "", durationMs: 1 }) };
    await expect(meterDriver(missing, context).dispatch(brief({ cwd: rootDir }))).rejects.toThrow("not found");
    expect(readSpend(rootDir)).toMatchObject([{ usd: 0.4, outcome: "error", source: "evolve" }]);
  });

  test("the starting history has real measurements, whose tokens explain their price", () => {
    const rows = starterHistory();
    const measured = rows.filter(isMeasured);
    expect([rows.length, measured.length]).toEqual([197, 147]);
    for (const r of measured) {
      const explained = calculateCostUsd(r.model, { inputTokens: r.input, outputTokens: r.output, cacheReadTokens: r.cache_read, cacheWriteTokens: r.cache_write, cacheWriteHourTokens: r.cache_write_hour });
      // Claude Code does small things with Haiku on the side: those tokens are counted, but were cheaper
      expect(explained - r.usd).toBeWithin(-0.001, Math.max(0.001, r.usd * 0.1));
    }
  });
});
