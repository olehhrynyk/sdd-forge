import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileProject } from "../src/compiler.ts";
import { calculateCostUsd, estimateRemainingRunCost, formatCostEstimateSummary, lookupModelPricing } from "../src/cost-tracker.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { loadProject } from "../src/loader.ts";
import { parseModelFlag, resolveRoleModel } from "../src/models.ts";
import type { LoadedProject } from "../src/types.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
const setEnv = (name: string, value: string) => {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  process.env[name] = value;
};
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete savedEnv[name];
  }
});

type Policy = LoadedProject["config"]["model_policy"];
function makeProject(policy: Policy = {}, preset: "demo" | "prod" = "demo"): LoadedProject {
  const dir = createTempStarterRepo("sdd-models-");
  tempDirs.push(dir);
  const { config } = loadProject(dir);
  config.model_policy = policy;
  config.factory = { ...config.factory, driver: "claude-cli", preset, role_drivers: { reviewer_spec: "codex-cli" } };
  fs.writeFileSync(path.join(dir, ".sdd/config.yaml"), Bun.YAML.stringify(config, null, 2));
  return loadProject(dir);
}

describe("Which model a role runs on", () => {
  test("a project's own choice beats the preset it also names, and a flag beats both", () => {
    const project = makeProject({
      model: { "claude-cli": "claude-fable-5-2" },
      roles: { planner: { tier: "reasoning", effort: "high" }, implementer: { model: "my-gateway/claude-x", effort: "xhigh" } },
    });
    const claude = (role: string, run = {}) => resolveRoleModel(project, role, "claude-cli", run);
    expect(claude("implementer")).toEqual({ model: "my-gateway/claude-x", effort: "xhigh", chosen: true });
    expect(claude("planner")).toEqual({ model: "claude-fable-5-2", effort: "high", chosen: true });
    expect(claude("verifier")).toEqual({ model: "claude-fable-5-2", effort: "low", chosen: true });
    expect(claude("implementer", { model: parseModelFlag("haiku,implementer=opus") }).model).toBe("opus");
    expect(claude("planner", { model: parseModelFlag("haiku,implementer=opus") }).model).toBe("haiku");

    // Tiers: the role's own beats the project's preset, `--preset` for one run beats the role's
    delete project.config.model_policy!.model;
    expect(claude("planner")).toEqual({ model: "opus", effort: "high", chosen: false });
    expect(claude("planner", { preset: "demo" })).toEqual({ model: "sonnet", effort: "low", chosen: false });
    expect(claude("spec_author")).toEqual({ model: "sonnet", effort: "low", chosen: false });
  });

  test("one model for every role is not sent to another vendor's CLI", () => {
    const project = makeProject({ model: "opus" });
    expect(resolveRoleModel(project, "implementer", "claude-cli")).toMatchObject({ model: "opus", chosen: true });
    expect(resolveRoleModel(project, "reviewer_spec", "codex-cli")).toMatchObject({ model: "gpt-6.2-sol", chosen: false });
    expect(resolveRoleModel(project, "reviewer_spec", "codex-cli", { model: { all: "our-private-model" } }).model).toBe("our-private-model");
  });

  test("generated files do not depend on the environment of whoever compiles", () => {
    const { rootDir } = makeProject();
    compileProject({ rootDir });
    setEnv("SDD_CODEX_MODEL", "gpt-only-on-my-machine");
    expect(compileProject({ rootDir, checkOnly: true }).ok).toBe(true);
    expect(resolveRoleModel(loadProject(rootDir), "planner", "codex-cli").model).toBe("gpt-only-on-my-machine");
  });

  test("a wrong --model is refused with the names that work", () => {
    expect(() => parseModelFlag("coder=opus")).toThrow(/unknown role 'coder'. Roles: explainer, .*implementer/);
    expect(() => parseModelFlag("opus,sonnet")).toThrow("two models for every role");
    expect(() => parseModelFlag("implementer=")).toThrow("no model given for role 'implementer'");
  });
});

describe("The chosen model reaches the CLI", () => {
  /** Runs one step with a stand-in for the CLI that records its arguments. */
  async function argsOf(project: LoadedProject, driver: "codex-cli" | "antigravity-cli", binEnv: string): Promise<string[]> {
    const { rootDir, context } = project;
    context.stage = { current: "discovery", status: "in_progress" };
    context.checks = {};
    fs.writeFileSync(path.join(rootDir, ".sdd/context.yaml"), Bun.YAML.stringify(context, null, 2));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-fake-cli-"));
    tempDirs.push(outside);
    const log = path.join(outside, "args.json");
    const bin = path.join(outside, "fake-cli");
    fs.writeFileSync(bin, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));\n`, { mode: 0o755 });
    setEnv(binEnv, bin);
    await runFactory({ rootDir, driverId: driver, maxSteps: 1, vcsProvider: "disabled", enforceStageGatekeepers: false });
    return JSON.parse(fs.readFileSync(log, "utf8"));
  }

  test("Codex and Antigravity get --model only when somebody chose one", async () => {
    for (const [driver, binEnv, chosen] of [
      ["codex-cli", "SDD_CODEX_BIN", "gpt-6.3-astra"],
      ["antigravity-cli", "SDD_ANTIGRAVITY_BIN", "gemini-4-carbon-high"],
    ] as const) {
      expect(await argsOf(makeProject(), driver, binEnv)).not.toContain("--model");
      const args = await argsOf(makeProject({ roles: { explainer: { model: { [driver]: chosen } } } }), driver, binEnv);
      expect(args[args.indexOf("--model") + 1]).toBe(chosen);
    }
  }, 30_000);
});

describe("Prices", () => {
  test("names from other platforms and CLI short names find their price; unknown models are marked as a guess", () => {
    const opus = { inputPer1M: 4, outputPer1M: 20 };
    for (const name of ["opus", "claude-opus-5-5", "us.anthropic.claude-opus-5-5-v1:0", "anthropic/claude-opus-5-5", "claude-opus-5-5-20261001[1m]"]) {
      expect({ name, ...lookupModelPricing(name) }).toMatchObject({ name, known: true, pricing: opus });
    }
    expect(lookupModelPricing("claude-opus-9")).toMatchObject({ known: false, pricing: opus });
    expect(lookupModelPricing("our-private-model").known).toBe(false);
  });

  test("estimates price each role on the CLI it runs on, say when a price is unknown, and use the project's own", () => {
    const project = makeProject({ model: { "claude-cli": "our-private-model" } });
    project.context.stage = { current: "validation", status: "in_progress" };
    const estimate = () => estimateRemainingRunCost(project, "claude-cli");
    const reviewers = estimate().steps.filter((s) => s.role.startsWith("reviewer"));
    expect(reviewers.map((s) => s.model)).toEqual(["our-private-model", "gpt-6.2-sol"]);
    expect(formatCostEstimateSummary(estimate(), "x")).toContain("Price unknown : our-private-model");

    project.config.model_policy!.pricing = { "our-private-model": { input: 100, output: 0 } };
    expect(formatCostEstimateSummary(estimate(), "x")).not.toContain("Price unknown");
    expect(calculateCostUsd("our-private-model", { inputTokens: 1_000_000, outputTokens: 5 })).toBe(100);
    estimateRemainingRunCost(makeProject(), "claude-cli"); // prices belong to a project, not to the process
    expect(lookupModelPricing("our-private-model").known).toBe(false);
  });
});
