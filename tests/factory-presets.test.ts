import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runFactory } from "../src/factory/orchestrator.ts";
import { FACTORY_PRESETS, shorterThanPreset, timeLimits } from "../src/factory/presets.ts";
import { loadProject } from "../src/loader.ts";
import { resolveRoleModel } from "../src/models.ts";
import { onboardProject } from "../src/onboard.ts";
import { estimateRemainingCost } from "../src/spend/estimate.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Factory Execution Presets (demo vs prod)", () => {
  test("demo preset uses balanced/low effort + 10m timeout and lowers pre-flight cost vs prod preset", () => {
    const tmp = createTempStarterRepo("sdd-presets-");
    tempDirs.push(tmp);
    const project = loadProject(tmp);

    const demoSpec = resolveRoleModel(project, "spec_author", "claude-cli", { preset: "demo" });
    const prodSpec = resolveRoleModel(project, "spec_author", "claude-cli", { preset: "prod" });
    expect(demoSpec.model).toContain("sonnet");
    expect(demoSpec.effort).toBe("low");
    expect(prodSpec.model).toContain("opus");
    expect(prodSpec.effort).toBe("high");

    expect(FACTORY_PRESETS.demo.perWorkerTimeoutMs).toBe(600_000);
    expect(FACTORY_PRESETS.prod.perWorkerTimeoutMs).toBe(900_000);

    // Reset stage to discovery so all stages are estimated
    project.context.stage.current = "discovery";
    project.context.checks = {};
    const demoEst = estimateRemainingCost(project, "claude-cli", { preset: "demo" });
    const prodEst = estimateRemainingCost(project, "claude-cli", { preset: "prod" });
    expect(demoEst.likelyUsd).toBeLessThan(prodEst.likelyUsd);
  });

  test("runFactory forwards preset effort & timeout (and explicit workerTimeoutMs override) to workers", async () => {
    const tmp = createTempStarterRepo("sdd-preset-run-");
    tempDirs.push(tmp);

    const observed: Array<{ role: string; model: string; effort: string; timeoutMs: number }> = [];
    const proj = loadProject(tmp);
    proj.context.stage.current = "specification";
    proj.context.gates.gate_2_requirements.status = "approved";
    proj.context.checks.spec = { status: "not_run", ran_at: null, failures: [] };
    fs.writeFileSync(path.join(tmp, ".sdd/context.yaml"), Bun.YAML.stringify(proj.context, null, 2), "utf8");

    await runFactory({
      rootDir: tmp,
      driverId: "mock",
      preset: "demo",
      enforceStageGatekeepers: false,
      maxSteps: 1,
      mockHandler: async (brief) => {
        observed.push({ role: brief.role, model: brief.model, effort: brief.effort, timeoutMs: brief.timeoutMs });
        return { ok: true, summary: "ok", durationMs: 1 };
      },
    });

    expect(observed).toHaveLength(1);
    expect(observed[0].role).toBe("spec_author");
    expect(observed[0].effort).toBe("low");
    expect(observed[0].timeoutMs).toBe(600_000);
  });

  test("the time limit of a project counts, and a run says when its preset would give more", async () => {
    const run = async (own: number | undefined, options: { preset?: "demo" | "prod"; workerTimeoutMs?: number } = {}) => {
      const dir = createTempStarterRepo("sdd-preset-own-limit-");
      tempDirs.push(dir);
      const { config, context } = loadProject(dir);
      context.stage.current = "specification";
      context.gates.gate_2_requirements.status = "approved";
      context.checks.spec = { status: "not_run", ran_at: null, failures: [] };
      fs.writeFileSync(path.join(dir, ".sdd/context.yaml"), Bun.YAML.stringify(context, null, 2), "utf8");
      config.factory!.preset = "prod";
      config.factory!.budgets = own === undefined ? {} : { per_worker_timeout_ms: own };
      fs.writeFileSync(path.join(dir, ".sdd/config.yaml"), Bun.YAML.stringify(config, null, 2), "utf8");
      const limits: number[] = [];
      const events: string[] = [];
      await runFactory({
        rootDir: dir,
        driverId: "mock",
        enforceStageGatekeepers: false,
        maxSteps: 1,
        onEvent: (line) => events.push(line),
        mockHandler: async (brief) => {
          limits.push(brief.timeoutMs);
          return { ok: true, summary: "ok", durationMs: 1 };
        },
        ...options,
      });
      expect(limits.length).toBeGreaterThan(0);
      return { limit: limits[0], note: events.find((e) => e.startsWith("[TIME]")) };
    };
    expect(await run(undefined)).toEqual({ limit: 900_000, note: undefined });
    expect(await run(1_200_000)).toEqual({ limit: 1_200_000, note: undefined });
    const shorter = await run(600_000);
    expect(shorter.limit).toBe(600_000);
    expect(shorter.note).toContain("after 10 min");
    expect(shorter.note).toContain("prod gives it 15");
    // What is asked for this run wins, and needs no note
    expect(await run(1_200_000, { preset: "demo" })).toEqual({ limit: 600_000, note: undefined });
    expect(await run(600_000, { preset: "demo", workerTimeoutMs: 45_000 })).toEqual({ limit: 45_000, note: undefined });
  });

  test("the time for a whole run follows the same order", () => {
    const own = { preset: "prod", budgets: { max_wall_minutes: 90 } } as const;
    expect(timeLimits(undefined).runMs).toBe(60 * 60_000);
    expect(timeLimits({ preset: "prod" }).runMs).toBe(120 * 60_000);
    expect(timeLimits(own).runMs).toBe(90 * 60_000);
    expect(timeLimits(own, { preset: "demo" }).runMs).toBe(60 * 60_000);
    expect(timeLimits(own, { preset: "demo", runMs: 5_000 }).runMs).toBe(5_000);
    expect(shorterThanPreset(own)).toEqual(["A run is stopped after 90 min, as factory.budgets.max_wall_minutes says. The preset prod gives it 120: remove that line from .sdd/config.yaml if you did not choose it."]);
    expect(shorterThanPreset({ ...own, preset: "demo" })).toEqual([]);
  });

  test("a new project leaves the time limits to its preset", () => {
    for (const [preset, agentMs, runMs] of [["demo", 600_000, 3_600_000], ["prod", 900_000, 7_200_000]] as const) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-preset-onboard-"));
      tempDirs.push(dir);
      onboardProject(path.resolve(import.meta.dir, ".."), { target: dir, packs: ["data-engineering"], runtimes: ["claude-code"], factory: { driver: "mock", preset } });
      const { factory } = loadProject(dir).config;
      expect(factory!.budgets).toBeUndefined();
      expect(timeLimits(factory)).toEqual({ agentMs, runMs });
    }
  });

  test("bundled config.demo.yaml and config.prod.yaml reference configs parse cleanly", () => {
    const demoDir = path.resolve(import.meta.dir, "../data-products/commerce/customer-orders/.sdd");
    const demoCfg = Bun.YAML.parse(fs.readFileSync(path.join(demoDir, "config.demo.yaml"), "utf8")) as Record<string, any>;
    const prodCfg = Bun.YAML.parse(fs.readFileSync(path.join(demoDir, "config.prod.yaml"), "utf8")) as Record<string, any>;

    expect(demoCfg.factory.preset).toBe("demo");
    expect(demoCfg.factory.budgets.per_worker_timeout_ms).toBe(600_000);
    expect(prodCfg.factory.preset).toBe("prod");
    expect(prodCfg.factory.budgets.per_worker_timeout_ms).toBe(900_000);
    expect(prodCfg.factory.vcs.provider).toBe("github");
    expect(prodCfg.factory.vcs.transport).toBe("mcp");
  });
});
