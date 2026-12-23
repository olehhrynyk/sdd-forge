import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dispatchWithBackpressure } from "../src/factory/concurrency.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import type { TokenUsage, WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { loadProject } from "../src/loader.ts";
import { readSpend, recordCall, type SpendRow, sumUsd } from "../src/spend/ledger.ts";
import { SpendLimit, SpendLimitReached } from "../src/spend/limit.ts";
import { kindOf, meterDriver, type SettledAttempt } from "../src/spend/meter.ts";
import { applyProjectPricing, getModelPricing, lookupModelPricing, normalizeUsage, pricingOf, withProjectPricing } from "../src/spend/usage.ts";
import type { LoadedProject } from "../src/types.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-retry-"));
  dirs.push(dir);
  return dir;
};

const work = (rootDir: string) => ({ rootDir, source: "factory" as const, project: "p", initiative: "i" });
const brief = (over: Partial<WorkerBrief> = {}): WorkerBrief => ({
  runId: "run-1", role: "implementer", stage: "implementation", model: "claude-sonnet-5-5", effort: "medium", cwd: ".", workerPreamblePath: "w.md", pointers: [], objective: "x", timeoutMs: 60_000, ...over,
});
const cost = (usd: number): TokenUsage => ({ inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: usd, source: "cli", basis: "reported" });
const rateLimited = (usd = 1): WorkerResult => ({ ok: false, summary: "", error: "HTTP 429 Too Many Requests", durationMs: 5_000, usage: cost(usd) });
const passed = (usd = 1): WorkerResult => ({ ok: true, summary: "ok", durationMs: 5_000, usage: cost(usd) });

/** A paid tool that gives these answers one after another. */
function tool(...answers: Array<WorkerResult | Error>): { driver: WorkerDriver; seen: WorkerBrief[] } {
  const seen: WorkerBrief[] = [];
  return {
    seen,
    driver: {
      id: "claude-cli",
      dispatch: async (b) => {
        seen.push(b);
        const answer = answers[seen.length - 1];
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
  };
}

/** The order of the Factory: the limit around the retries, the meter inside them. */
function guarded(limit: SpendLimit, rootDir: string, driver: WorkerDriver): WorkerDriver {
  const metered = meterDriver(driver, work(rootDir));
  const stateDir = tempDir();
  return limit.guard({
    id: driver.id,
    dispatch: (b) => dispatchWithBackpressure(() => metered.dispatch(b), b, { stateDir, driverId: driver.id, maxRetries: 3, baseDelayMs: 1, maxDelayMs: 2, sleep: async () => {} }),
  });
}

/** Enough calls of this project that the expensive case costs exactly `usd`. They belong to other work. */
function knownPrice(rootDir: string, usd: number): void {
  const row: Omit<SpendRow, "id" | "at"> = {
    source: "factory", project: "p", initiative: "earlier", run: "r", stage: "implementation", role: "implementer", kind: "first", loop: "implementation", attempt: 1,
    driver: "claude-cli", model: "claude-sonnet-5-5", effort: "medium", input: 10, cache_write: 0, cache_write_hour: 0, cache_read: 0, output: 10, seconds: 5, usd, basis: "reported", outcome: "pass",
  };
  for (let i = 0; i < 8; i++) recordCall(rootDir, row);
}
const own = (rootDir: string) => readSpend(rootDir).filter((r) => r.initiative === "i");

describe("Every billed attempt counts against the limit", () => {
  test("three attempts of $1 under one guarded call are $3 in the ledger and $3 for the limit", async () => {
    const rootDir = tempDir();
    knownPrice(rootDir, 1);
    const changes: number[] = [];
    const settled: SettledAttempt[] = [];
    const limit = new SpendLimit({ ...work(rootDir), limit: { usd: 10, from: "--max-cost" }, onChange: (usd) => changes.push(usd) });
    const { driver, seen } = tool(rateLimited(), rateLimited(), passed());
    const listening = { ...brief(), onAttemptSettled: (a: SettledAttempt) => settled.push(a) };
    expect((await guarded(limit, rootDir, driver).dispatch(listening)).ok).toBe(true);

    expect(sumUsd(own(rootDir))).toBe(3);
    expect(limit.spentUsd).toBe(3);
    expect(limit.leftUsd).toBe(7); // The reservation is gone
    expect(changes).toEqual([1, 2, 3]);
    // What is left of the one reservation, not all of it again
    expect(seen.map((b) => b.maxCostUsd)).toEqual([9, 8.1, 7.2]);

    const rows = own(rootDir);
    expect(new Set(rows.map((r) => r.effectId)).size).toBe(1);
    expect(rows[0].effectId).toBeString();
    expect(new Set(rows.map((r) => r.attemptId)).size).toBe(3);
    expect(settled.map((a) => a.attemptId)).toEqual(rows.map((r) => r.attemptId!));
    // A later run starts from the same number
    expect(new SpendLimit(work(rootDir)).spentUsd).toBe(3);
  });

  test("without a limit the attempts are counted too", async () => {
    const rootDir = tempDir();
    const limit = new SpendLimit(work(rootDir));
    await guarded(limit, rootDir, tool(rateLimited(), rateLimited(), passed()).driver).dispatch(brief());
    expect([limit.spentUsd, sumUsd(own(rootDir))]).toEqual([3, 3]);
  });

  test("a retry that could go over the limit does not start", async () => {
    const rootDir = tempDir();
    knownPrice(rootDir, 1);
    const limit = new SpendLimit({ ...work(rootDir), limit: { usd: 2.5, from: "--max-cost" } });
    const { driver, seen } = tool(rateLimited(), rateLimited(), passed());
    const call = guarded(limit, rootDir, driver).dispatch(brief());
    await expect(call).rejects.toBeInstanceOf(SpendLimitReached);
    await expect(call).rejects.toThrow("Spent $2.00 of the $2.50 limit (--max-cost), and another try of implementer can cost up to $1.00");
    expect(seen).toHaveLength(2);
    expect([limit.spentUsd, sumUsd(own(rootDir)), limit.leftUsd]).toEqual([2, 2, 0.5]);
  });

  test("a retry does not take the money that is kept for a later call", async () => {
    const rootDir = tempDir();
    knownPrice(rootDir, 1);
    const limit = new SpendLimit({ ...work(rootDir), limit: { usd: 2.5, from: "--max-cost" } });
    const { driver, seen } = tool(rateLimited(), passed());
    const metered = meterDriver(driver, work(rootDir));
    const twice: WorkerDriver = { id: driver.id, dispatch: async (b) => (await metered.dispatch(b), metered.dispatch(b)) };
    const later = { role: "implementer", stage: "implementation", driver: "claude-cli", model: "claude-sonnet-5-5", effort: "medium" };
    await expect(limit.guard(twice, [later]).dispatch(brief())).rejects.toBeInstanceOf(SpendLimitReached);
    expect(seen).toHaveLength(1);
    expect(limit.fits([later])).toBe(true);
  });

  test("while a retry waits, calls side by side see what is spent and what is still reserved, each dollar once", async () => {
    const rootDir = tempDir();
    knownPrice(rootDir, 1);
    const limit = new SpendLimit({ ...work(rootDir), limit: { usd: 10, from: "--max-cost" } });
    const left: number[] = [];
    const metered = meterDriver(tool(rateLimited(), passed()).driver, work(rootDir));
    const twice: WorkerDriver = {
      id: "claude-cli",
      dispatch: async (b) => {
        left.push(limit.leftUsd);
        await metered.dispatch(b);
        left.push(limit.leftUsd);
        return metered.dispatch(b);
      },
    };
    await limit.guard(twice).dispatch(brief({ sharesLimitWith: 2 }));
    expect(left).toEqual([5, 5]); // $5 reserved, then $1 spent and $4 reserved
    expect(limit.leftUsd).toBe(8);
  });

  test("an attempt that costs nothing can always be tried again", async () => {
    const rootDir = tempDir();
    knownPrice(rootDir, 1);
    const limit = new SpendLimit({ ...work(rootDir), limit: { usd: 1.2, from: "--max-cost" } });
    const free: WorkerResult = { ...rateLimited(0), usage: { ...cost(0), inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
    // The share is smaller than the expensive case
    expect((await guarded(limit, rootDir, tool(free, free, passed(0.4)).driver).dispatch(brief({ sharesLimitWith: 2 }))).ok).toBe(true);
    expect([limit.spentUsd, sumUsd(own(rootDir))]).toEqual([0.4, 0.4]);
  });

  test("an attempt that throws costs the limit what the ledger says, also when that is a guess", async () => {
    const rootDir = tempDir();
    const limit = new SpendLimit({ ...work(rootDir), limit: { usd: 50, from: "--max-cost" } });
    const slow: WorkerDriver = { id: "claude-cli", dispatch: async () => (await Bun.sleep(30), Promise.reject(new Error("gone"))) };
    await expect(guarded(limit, rootDir, slow).dispatch(brief())).rejects.toThrow("gone");
    const [row] = own(rootDir);
    expect(row).toMatchObject({ basis: "guessed", outcome: "error" });
    expect(row.usd).toBeGreaterThan(0);
    expect(limit.spentUsd).toBeCloseTo(row.usd, 4);
  });

  test("a driver without a meter is still counted, once", async () => {
    const rootDir = tempDir();
    const limit = new SpendLimit({ ...work(rootDir), limit: { usd: 50, from: "--max-cost" } });
    await limit.guard({ id: "claude-cli", dispatch: async (b) => (b.onUsage?.(cost(0.5)), passed(1)) }).dispatch(brief());
    expect(limit.spentUsd).toBe(1);
  });

  test("the Factory stops for money when a rate limit used it up, and nothing that was paid is missing", async () => {
    const rootDir = createTempStarterRepo("sdd-retry-run-");
    dirs.push(rootDir);
    const project = loadProject(rootDir);
    project.config.governance.profile = "fast";
    project.config.factory = { ...project.config.factory, driver: "claude-cli", worktree_isolation: false } as LoadedProject["config"]["factory"];
    project.context.stage = { current: "implementation", status: "in_progress" } as never;
    project.context.tasks = [{ ...project.context.tasks[0], id: "T-01", status: "ready", blocked_by: [], output_paths: ["src/a.ts"] }];
    fs.writeFileSync(path.join(rootDir, ".sdd/config.yaml"), Bun.YAML.stringify(project.config, null, 2));
    fs.writeFileSync(path.join(rootDir, ".sdd/context.yaml"), Bun.YAML.stringify(project.context, null, 2));
    const { driver, seen } = tool(rateLimited(), rateLimited(), rateLimited(), rateLimited(), passed());
    const result = await runFactory({ rootDir, driver, enableBackpressure: true, rateLimitBaseDelayMs: 1, maxCostUsd: 2.2, enforceStageGatekeepers: false, verifyOutputFilesOnDisk: false, enforceDiffScope: false, runTestGate: false });
    expect(result).toMatchObject({ status: "BUDGET_EXCEEDED", problem: { code: "budget" } });
    expect(result.blockedReason).toContain("Spent $2.00 of the $2.20 limit");
    expect(seen).toHaveLength(2);
    expect(sumUsd(readSpend(rootDir))).toBe(2);
  });
});

test("a code review is a review, and the second one a repeat review", async () => {
  const rootDir = tempDir();
  const metered = meterDriver(tool(passed(), passed()).driver, work(rootDir));
  for (let i = 0; i < 2; i++) await metered.dispatch(brief({ role: "code_reviewer", stage: "phase_review:wave_1" }));
  expect(own(rootDir).map((r) => [r.kind, r.attempt])).toEqual([["review", 1], ["repeat-review", 2]]);
  expect(kindOf("code_reviewer", "implementation")).toBe("review");
});

describe("Prices of several projects in one process", () => {
  const priced = (input: number) => ({ config: { model_policy: { pricing: { "acme-llm": { input, output: input } } } } }) as unknown as LoadedProject;
  const [cheap, dear] = [priced(1), priced(100)];

  test("runs side by side keep their own", async () => {
    const run = (project: LoadedProject, pauses: number[]) =>
      withProjectPricing(project, async () => {
        const seen: number[] = [];
        for (const ms of pauses) {
          await Bun.sleep(ms);
          seen.push(getModelPricing("acme-llm").inputPer1M, normalizeUsage("acme-llm", { inputTokens: 1_000_000 }).costUsd);
        }
        return seen;
      });
    const [a, b] = await Promise.all([run(cheap, [1, 10, 1]), run(dear, [5, 1, 10])]);
    expect(a).toEqual(Array(6).fill(1));
    expect(b).toEqual(Array(6).fill(100));
  });

  test("prices can be named, whatever was applied last", () => {
    applyProjectPricing(dear);
    expect(lookupModelPricing("acme-llm", pricingOf(cheap))).toMatchObject({ known: true, pricing: { inputPer1M: 1 } });
    expect(lookupModelPricing("acme-llm", {}).known).toBe(false);
    expect(getModelPricing("acme-llm").inputPer1M).toBe(100);
    applyProjectPricing({ config: {} } as LoadedProject);
    expect(lookupModelPricing("acme-llm").known).toBe(false);
  });
});
