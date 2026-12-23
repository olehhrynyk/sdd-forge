import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileProject } from "../src/compiler.ts";
import { calculateCostUsd, estimateRemainingRunCost, formatCostEstimateSummary, lookupModelPricing, parseCliUsageFromJson } from "../src/cost-tracker.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { loadProject } from "../src/loader.ts";
import { newestInList, parseModelId } from "../src/latest-models.ts";
import { describeModels, formatModels } from "../src/models-report.ts";
import { findModelProblems, lookUpLatest, parseRoleFlag, resolveRoleDriver, resolveRoleModel } from "../src/models.ts";
import { onboardProject } from "../src/onboard.ts";
import { validateProjectSchemas } from "../src/typed-validator.ts";
import type { LoadedProject } from "../src/types.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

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
    expect(claude("implementer")).toMatchObject({ model: "my-gateway/claude-x", effort: "xhigh", chosen: true });
    expect(claude("planner")).toMatchObject({ model: "claude-fable-5-2", effort: "high", chosen: true });
    expect(claude("verifier")).toMatchObject({ model: "claude-fable-5-2", effort: "low", chosen: true });
    expect(claude("implementer", { model: parseRoleFlag("--model", "haiku,implementer=opus") }).model).toBe("opus");
    expect(claude("planner", { model: parseRoleFlag("--model", "haiku,implementer=opus") }).model).toBe("haiku");

    // Tiers: the role's own beats the project's preset, `--preset` for one run beats the role's
    delete project.config.model_policy!.model;
    expect(claude("planner")).toMatchObject({ model: "opus", effort: "high", chosen: false });
    expect(claude("planner", { preset: "demo" })).toMatchObject({ model: "sonnet", effort: "low", chosen: false });
    expect(claude("spec_author")).toMatchObject({ model: "sonnet", effort: "low", chosen: false });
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
    expect(() => parseRoleFlag("--model", "coder=opus")).toThrow(/unknown role 'coder'. Roles: explainer, .*implementer.*Tools: claude-cli/);
    expect(() => parseRoleFlag("--model", "opus,sonnet")).toThrow("two models for every role");
    expect(() => parseRoleFlag("--model", "implementer=")).toThrow("no model given for 'implementer'");
  });
});

describe("Tool, model and effort for each role", () => {
  test("everything about a role in one place, defaults for the rest", () => {
    const project = makeProject({
      model: { "claude-cli": "sonnet", "codex-cli": "gpt-6.2-sol" },
      effort: "medium",
      roles: {
        spec_author: { model: "claude-opus-5-5", effort: "high" },
        implementer: { effort: "low" },
        reviewer_standards: { driver: "codex-cli", effort: "high" },
        reviewer_spec: { driver: "claude-cli" }, // beats factory.role_drivers
      },
    });
    const { roles, problems } = describeModels(project, "claude-cli");
    const of = (role: string) => { const { tool, model, effort } = roles.find((r) => r.role === role)!; return [tool, model, effort]; };
    expect(problems).toEqual([]);
    expect(of("spec_author")).toEqual(["claude-cli", "claude-opus-5-5", "high"]);
    expect(of("implementer")).toEqual(["claude-cli", "sonnet", "low"]);
    expect(of("planner")).toEqual(["claude-cli", "sonnet", "medium"]);
    expect(of("reviewer_standards")).toEqual(["codex-cli", "gpt-6.2-sol", "high"]);
    expect(of("reviewer_spec")).toEqual(["claude-cli", "sonnet", "medium"]);
    const schema = (policy: Policy) => validateProjectSchemas(makeProject(policy).rootDir).results.flatMap((r) => r.issues).filter((i) => i.path.includes("model_policy")).map((i) => i.path);
    expect(schema(project.config.model_policy)).toEqual([]);
    expect(schema({ roles: { planner: { driver: "codex" as never, effort: "hihg" } } })).toEqual(["$.model_policy.roles.planner.driver", "$.model_policy.roles.planner.effort"]);

    const once = describeModels(project, "claude-cli", { model: parseRoleFlag("--model", "codex-cli=gpt-6.3-astra,planner=opus"), effort: parseRoleFlag("--effort", "xhigh,implementer=max") });
    expect(once.roles.filter((r) => ["planner", "implementer", "reviewer_standards"].includes(r.role)).map((r) => [r.model, r.effort])).toEqual([["opus", "xhigh"], ["sonnet", "max"], ["gpt-6.3-astra", "xhigh"]]);
  });

  test("the critic runs where the reviewers do, unless it has a tool of its own", () => {
    const project = makeProject({ roles: { stage_reviewer: { driver: "codex-cli" } } });
    expect(resolveRoleDriver(project, "adversarial_critic", "claude-cli")).toBe("codex-cli");
    project.config.model_policy!.roles!.adversarial_critic = { driver: "claude-cli" };
    expect(resolveRoleDriver(project, "adversarial_critic", "claude-cli")).toBe("claude-cli");
    expect(resolveRoleDriver(project, "adversarial_critic", "mock")).toBe("mock");
  });

  test("the table says where each value comes from", () => {
    const text = formatModels(describeModels(makeProject({ effort: "medium", roles: { planner: { model: "opus" } } }), "claude-cli"));
    expect(text).toMatch(/planner +claude-cli +opus +medium +roles\.planner\.model; effort: model_policy\.effort/);
    expect(text).toMatch(/reviewer_spec +codex-cli +gpt-6\.2-sol +medium +preset demo \(balanced\); effort: model_policy\.effort/);
  });

  test("mistakes are found before an agent is paid, with the likely right name", async () => {
    const project = makeProject({
      effort: "hihg",
      roles: { implementor: { model: "opus" }, planner: { model: "claude-sonet-5-5", effort: "low" }, reviewer_spec: { model: "opus" }, verifier: { driver: "codex" as never } },
    });
    const problems = findModelProblems(project, "claude-cli").join("\n");
    for (const expected of ["unknown role 'implementor'. Did you mean 'implementer'?", "claude-cli does not know the effort 'hihg'. Did you mean 'high'?", "Did you mean 'claude-sonnet-5-5'?", "'reviewer_spec' runs on codex-cli, which cannot run 'opus'", "unknown tool 'codex'. Did you mean 'codex-cli'?"]) {
      expect(problems).toContain(expected);
    }
    const run = await runFactory({ rootDir: project.rootDir, driverId: "claude-cli", vcsProvider: "disabled" });
    expect([run.status, run.stepsExecuted]).toEqual(["BLOCKED", 0]);
    expect(run.blockedReason).toStartWith("The model settings need fixing before an agent is paid:");
  });

  test("new names, gateways and models for only some tools are no mistakes", () => {
    for (const model of ["claude-vega-6", "gpt-7-nova", "our-gateway/fast", "o9", "claude-opus-5-5-20261001", "tool-default"]) {
      expect(findModelProblems(makeProject({ model }), "claude-cli")).toEqual([]);
    }
  });

  test("new projects keep the tool of a role next to its model", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-models-new-"));
    tempDirs.push(dir);
    onboardProject(REPO_ROOT, { target: dir, packs: [], factory: { driver: "claude-cli", reviewer_driver: "codex-cli" } });
    const { config } = loadProject(dir);
    expect(config.factory?.role_drivers).toBeUndefined();
    expect(config.model_policy?.roles?.reviewer_spec).toEqual({ driver: "codex-cli" });
    expect(resolveRoleDriver(loadProject(dir), "reviewer_spec", "claude-cli")).toBe("codex-cli");
  });
});

describe("latest:<family>", () => {
  const codexModels = JSON.stringify({ models: [{ slug: "gpt-6.2-sol", visibility: "list" }, { slug: "gpt-6.4-sol", visibility: "list" }, { slug: "gpt-7-sol", visibility: "hide" }, { slug: "gpt-6.3-astra", visibility: "list" }] });

  test("is the newest version the tool offers, looked up once a day, and says so in the table", async () => {
    setEnv("SDD_GLOBAL_STATE_DIR", fs.mkdtempSync(path.join(os.tmpdir(), "sdd-models-state-")));
    tempDirs.push(process.env.SDD_GLOBAL_STATE_DIR!);
    const project = makeProject({ model: { "codex-cli": "latest:sol" } });
    // Without a lookup: the newest one this version knows. In generated files: as written, on every machine
    expect(resolveRoleModel(project, "reviewer_spec", "codex-cli").model).toBe("gpt-6.2-sol");
    expect(resolveRoleModel(project, "reviewer_spec", "codex-cli", { ignoreEnv: true }).model).toBe("latest:sol");

    let asked = 0;
    const cli = async () => (asked++, { stdout: codexModels, stderr: "" });
    expect(await lookUpLatest(project, "claude-cli", {}, { run: cli })).toEqual([]);
    await lookUpLatest(project, "claude-cli", {}, { run: cli });
    expect(asked).toBe(1);
    expect(formatModels(describeModels(project, "claude-cli"))).toMatch(/reviewer_spec +codex-cli +gpt-6\.4-sol \(latest:sol\)/);
    await lookUpLatest(project, "claude-cli", {}, { run: cli, refresh: true });
    expect(asked).toBe(2);
  });

  test("a failed lookup is reported and not remembered; a family the tool does not have stops the run", async () => {
    setEnv("SDD_GLOBAL_STATE_DIR", fs.mkdtempSync(path.join(os.tmpdir(), "sdd-models-state-")));
    tempDirs.push(process.env.SDD_GLOBAL_STATE_DIR!);
    const project = makeProject({ model: { "codex-cli": "latest:astra" } });
    const broken = async () => ({ stdout: "", stderr: "offline" });
    expect(await lookUpLatest(project, "claude-cli", {}, { run: broken })).toEqual(["Could not list the models of codex-cli. Using gpt-6.3-astra."]);
    expect(fs.existsSync(path.join(process.env.SDD_GLOBAL_STATE_DIR!, "latest-models.json"))).toBe(false);
    const other = makeProject({ model: { "codex-cli": "latest:vega" } });
    await expect(lookUpLatest(other, "claude-cli", {}, { run: async () => ({ stdout: codexModels, stderr: "" }) })).rejects.toThrow("codex-cli offers no 'vega' model. It lists: gpt-6.2-sol, gpt-6.4-sol, gpt-6.3-astra.");
  });

  test("versions are compared as numbers, and variants of a family are left out", () => {
    expect(newestInList(["gpt-6.9-sol", "gpt-6.10-sol", "gpt-6.2-astra"], "sol", "high")).toBe("gpt-6.10-sol");
    expect(newestInList(["gemini-4-neon-low", "gemini-4-neon-high", "gemini-pro-orchestrator-neon"], "neon", "medium")).toBe("gemini-4-neon-low");
    expect(parseModelId("gemini-pro-orchestrator-neon")).toBeNull();
  });
});

describe("The chosen model reaches the CLI", () => {
  /** Runs one step with a stand-in for the CLI that records its arguments. */
  async function argsOf(project: LoadedProject, driver: "claude-cli" | "codex-cli" | "antigravity-cli", binEnv: string): Promise<string[]> {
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

  const given = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

  test("every tool gets the model and the effort that are shown, also when nobody chose them", async () => {
    expect(given(await argsOf(makeProject(), "codex-cli", "SDD_CODEX_BIN"), "--model")).toBe("gpt-6.2-sol");
    // Antigravity has one model name per effort
    expect(given(await argsOf(makeProject(), "antigravity-cli", "SDD_ANTIGRAVITY_BIN"), "--model")).toBe("gemini-helium-low");
    const agy = (model: string) => argsOf(makeProject({ effort: "high", roles: { explainer: { model } } }), "antigravity-cli", "SDD_ANTIGRAVITY_BIN");
    expect(given(await agy("gemini-4-neon"), "--model")).toBe("gemini-4-neon-high");
    expect(given(await agy("gemini-4-carbon-medium"), "--model")).toBe("gemini-4-carbon-medium");

    const codex = await argsOf(makeProject({ roles: { explainer: { model: "gpt-6.3-astra", effort: "max" } } }), "codex-cli", "SDD_CODEX_BIN");
    expect(given(codex, "--model")).toBe("gpt-6.3-astra");
    expect(codex).toContain('model_reasoning_effort="max"');
    const claude = await argsOf(makeProject({ roles: { explainer: { model: "claude-opus-5-5", effort: "max" } } }), "claude-cli", "SDD_CLAUDE_BIN");
    expect([given(claude, "--model"), given(claude, "--effort")]).toEqual(["claude-opus-5-5", "max"]);
  }, 30_000);

  test("a tool can be left to its own settings", async () => {
    for (const [driver, binEnv] of [["claude-cli", "SDD_CLAUDE_BIN"], ["codex-cli", "SDD_CODEX_BIN"], ["antigravity-cli", "SDD_ANTIGRAVITY_BIN"]] as const) {
      const args = await argsOf(makeProject({ model: "tool-default", effort: "session" }), driver, binEnv);
      expect(args).not.toContain("--model");
      expect(args.join(" ")).not.toMatch(/effort/);
    }
  }, 30_000);

  test("the record names the version that ran, not only the short name", () => {
    const output = JSON.stringify({ result: "ok", usage: { input_tokens: 1, output_tokens: 9 }, modelUsage: { "claude-haiku-5-5": { outputTokens: 2 }, "claude-sonnet-5-5": { outputTokens: 7 } } });
    expect(parseCliUsageFromJson(output, "sonnet").usage?.model).toBe("claude-sonnet-5-5");
  });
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
