import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { estimateRemainingRunCost } from "../src/cost-tracker.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { FACTORY_PRESETS } from "../src/factory/presets.ts";
import { loadProject } from "../src/loader.ts";
import { resolveRoleModel } from "../src/models.ts";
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
    const demoEst = estimateRemainingRunCost(project, "claude-cli", { preset: "demo" });
    const prodEst = estimateRemainingRunCost(project, "claude-cli", { preset: "prod" });
    expect(demoEst.estimatedCostUsd).toBeLessThan(prodEst.estimatedCostUsd);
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
