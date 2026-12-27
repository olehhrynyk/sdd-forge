import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EVOLVE_CONFIG_PATH, loadEvolveSettings, resolveEvolveModel } from "../src/evolve-models.ts";
import { newestInList, parseModelId, type RunCli } from "../src/latest-models.ts";
import { applyImprovementSpec, runAdversarialArena } from "../src/evolve.ts";
import type { WorkerBrief, WorkerDriver } from "../src/factory/types.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";

const MODEL_ENV = ["SDD_CLAUDE_MODEL", "SDD_CODEX_MODEL", "SDD_ANTIGRAVITY_MODEL", "SDD_OPENHANDS_MODEL", "LLM_MODEL"];
const savedEnv = MODEL_ENV.map((name) => [name, process.env[name]] as const);
const clearEnv = () => {
  for (const name of MODEL_ENV) delete process.env[name];
};
beforeAll(clearEnv);
afterEach(clearEnv);
afterAll(() => {
  for (const [name, value] of savedEnv) if (value !== undefined) process.env[name] = value;
});

function makeRoot(config?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-evolve-models-"));
  fs.mkdirSync(path.join(dir, "improvements"), { recursive: true });
  if (config) fs.writeFileSync(path.join(dir, EVOLVE_CONFIG_PATH), config);
  return dir;
}

/** A Claude CLI that knows exactly these models. */
function fakeClaude(available: string[], broken: string[] = []): { run: RunCli; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    run: async (args) => {
      const model = args[args.indexOf("--model") + 1];
      asked.push(model);
      if (broken.includes(model)) return { stdout: JSON.stringify({ is_error: true, result: "API Error: 529 Overloaded" }), stderr: "" };
      const answer = available.includes(model)
        ? { is_error: false, result: "ok" }
        : { is_error: true, result: `There's an issue with the selected model (${model}). It may not exist or you may not have access to it.` };
      return { stdout: JSON.stringify(answer), stderr: "" };
    },
  };
}

const CODEX_MODELS = JSON.stringify({
  models: [
    { slug: "gpt-6.3-astra", visibility: "list" },
    { slug: "gpt-6.2-astra", visibility: "list" },
    { slug: "gpt-6.2-sol", visibility: "list" },
    { slug: "gpt-7-astra", visibility: "hide" },
    { slug: "codex-auto-review", visibility: "hide" },
  ],
});
const AGY_MODELS = [
  "Fetching available models...",
  "gemini-4-neon-high\tGemini Neon (High)",
  "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
  "gemini-4-neon-low\tGemini Neon (Low)",
  "gemini-helium-high\tGemini Helium (High)",
  "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
  "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
].join("\n");

describe("evolve: which model runs", () => {
  test("defaults: newest Opus at xhigh, newest Astra at high, newest Neon at high", async () => {
    const settings = loadEvolveSettings(makeRoot());
    const claude = await resolveEvolveModel(settings, "claude-cli", { run: fakeClaude(["claude-opus-5-5", "claude-opus-5-6"]).run });
    const codex = await resolveEvolveModel(settings, "codex-cli", { run: async () => ({ stdout: CODEX_MODELS, stderr: "" }) });
    const agy = await resolveEvolveModel(settings, "antigravity-cli", { run: async () => ({ stdout: AGY_MODELS, stderr: "" }) });
    expect([claude.model, claude.effort]).toEqual(["claude-opus-5-6", "xhigh"]);
    expect([codex.model, codex.effort]).toEqual(["gpt-6.3-astra", "high"]);
    expect([agy.model, agy.effort]).toEqual(["gemini-4-neon-high", "high"]);
    expect(claude.warning ?? codex.warning ?? agy.warning).toBeUndefined();
  });

  test("the shipped config file is valid and says the same as the built-in defaults", () => {
    expect(loadEvolveSettings(REPO_ROOT)).toEqual(loadEvolveSettings(makeRoot()));
  });

  test("a future release is picked up, also when it skips version numbers or whole majors", async () => {
    const settings = loadEvolveSettings(makeRoot());
    const newest = async (...models: string[]) =>
      (await resolveEvolveModel(settings, "claude-cli", { run: fakeClaude(["claude-opus-5-5", ...models]).run })).model;
    expect(await newest()).toBe("claude-opus-5-5");
    expect(await newest("claude-opus-5-9")).toBe("claude-opus-5-9");
    expect(await newest("claude-opus-5-6", "claude-opus-6")).toBe("claude-opus-6");
    expect(await newest("claude-opus-6-5")).toBe("claude-opus-6-5");
    expect(await newest("claude-opus-6", "claude-opus-7-2")).toBe("claude-opus-7-2");

    expect(newestInList(["gpt-6.3-astra", "gpt-6.10-astra", "gpt-6.9-astra"], "astra", "high")).toBe("gpt-6.10-astra");
    expect(newestInList(["gemini-4-neon-high", "gemini-4.5-neon-medium", "gemini-4.5-neon-xhigh"], "neon", "high")).toBe("gemini-4.5-neon-medium");
    expect(newestInList(["gemini-5-neon-xhigh"], "neon", "high")).toBe("gemini-5-neon-xhigh");
  });

  test("a failed check is reported, not mistaken for 'does not exist'", async () => {
    const settings = loadEvolveSettings(makeRoot());
    const claude = await resolveEvolveModel(settings, "claude-cli", { run: fakeClaude(["claude-opus-5-5"], ["claude-opus-5-6"]).run });
    expect(claude.model).toBe("claude-opus-5-5");
    expect(claude.warning).toContain("claude-opus-5-6");

    const offline: RunCli = async () => ({ stdout: "", stderr: "command not found" });
    const codex = await resolveEvolveModel(settings, "codex-cli", { run: offline });
    expect(codex.model).toBe("gpt-6.3-astra");
    expect(codex.warning).toContain("Could not list");
  });

  test("variants, dated names and other families do not count as the family's main model", () => {
    expect(parseModelId("gemini-pro-orchestrator-neon")).toBeNull();
    expect(parseModelId("gpt-6")).toBeNull();
    expect(parseModelId("claude-opus-5-5-fast")).toBeNull();
    expect(parseModelId("claude-haiku-4-5-20251001")).toMatchObject({ family: "haiku", version: [4, 5] });
    expect(newestInList(["gpt-6.2-sol"], "astra", "high")).toBeNull();
  });

  test("flag beats environment beats config file; an exact model starts no lookup", async () => {
    const root = makeRoot(`models:\n  claude-cli: { model: "claude-opus-5", effort: "high" }\n  codex-cli: { effort: "xhigh" }\ntimeout_minutes: 45\n`);
    const never: RunCli = async () => {
      throw new Error("must not look anything up");
    };
    expect(loadEvolveSettings(root).timeoutMs).toBe(45 * 60_000);
    expect(loadEvolveSettings(root).drivers["codex-cli"]).toEqual({ model: "latest:astra", effort: "xhigh" });
    expect(await resolveEvolveModel(loadEvolveSettings(root), "claude-cli", { run: never })).toMatchObject({ model: "claude-opus-5", effort: "high" });

    process.env.SDD_CLAUDE_MODEL = "claude-sonnet-5-5";
    expect(loadEvolveSettings(root).drivers["claude-cli"]?.model).toBe("claude-sonnet-5-5");
    const flagged = loadEvolveSettings(root, { model: "claude-cli=claude-opus-5-6", effort: "medium", timeoutSeconds: 60 });
    expect(flagged.drivers["claude-cli"]).toEqual({ model: "claude-opus-5-6", effort: "medium" });
    expect(flagged.drivers["codex-cli"]?.effort).toBe("medium");
    expect(flagged.timeoutMs).toBe(60_000);
    expect(loadEvolveSettings(root, { effort: "codex-cli=low" }).drivers["claude-cli"]?.effort).toBe("high");
  });

  test("mistakes are named instead of ignored", async () => {
    expect(() => loadEvolveSettings(makeRoot("models:\n  claude: { model: opus }\n"))).toThrow("unknown driver 'claude'");
    expect(() => loadEvolveSettings(makeRoot("models:\n  claude-cli: { effort: huge }\n"))).toThrow("unknown effort 'huge'");
    expect(() => loadEvolveSettings(makeRoot(), { model: "opus" })).toThrow("<driver>=<value>");
    const settings = loadEvolveSettings(makeRoot(), { model: "claude-cli=latest:astra,codex-cli=latest:nova" });
    await expect(resolveEvolveModel(settings, "claude-cli")).rejects.toThrow("not a Claude family");
    await expect(resolveEvolveModel(settings, "codex-cli", { run: async () => ({ stdout: CODEX_MODELS, stderr: "" }) })).rejects.toThrow("no 'nova' model");
  });
});

describe("evolve: the chosen model reaches the agents", () => {
  const recording = (id: WorkerDriver["id"], seen: WorkerBrief[], rawOutput: string): WorkerDriver => ({
    id,
    async dispatch(brief) {
      seen.push(brief);
      if (brief.accessMode === "edit") fs.writeFileSync(path.join(brief.cwd, "work.ts"), "export {};\n");
      return {
        ok: true,
        summary: rawOutput,
        rawOutput,
        durationMs: 1,
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.25, source: "cli" },
      };
    },
  });

  test("arena: model, effort and time limit are passed on, and the log records them with the cost", async () => {
    const root = makeRoot(`models:\n  codex-cli: { model: "gpt-6.2-sol", effort: "medium" }\ntimeout_minutes: 20\n`);
    const seen: WorkerBrief[] = [];
    const scores = { real_impact: 5, novelty_vs_codebase: 5, simplicity_fit: 5, pillar_alignment: 5, evidence_strength: 5 };
    const pitch = { title: "T", slug: "t", scope: "framework", layer: "Loop", problem: "p", evidence: "e", design: "d", fix_level: 1, scores };
    const res = await runAdversarialArena({
      frameworkRoot: root,
      flow: "external-scout",
      evidenceContext: "",
      advocateDriverId: "claude-cli",
      skepticDriverId: "codex-cli",
      advocateDriver: recording("claude-cli", seen, JSON.stringify({ candidates: [pitch] })),
      skepticDriver: recording("codex-cli", seen, JSON.stringify({ reviews: [{ candidate_slug: "t", veto: false, critique: "fine", scores }] })),
    });
    expect(res.winners).toHaveLength(1);
    expect(seen.map((b) => [b.model, b.effort, b.modelChosen, b.timeoutMs])).toEqual([
      ["claude-opus-5-5", "xhigh", true, 20 * 60_000],
      ["gpt-6.2-sol", "medium", true, 20 * 60_000],
    ]);
    expect(res.usage.costUsd).toBe(0.5);
    const log = JSON.parse(fs.readFileSync(path.join(root, res.arenaLogPath), "utf8"));
    expect(log.costUsd).toBe(0.5);
    expect(log.agents.map((a: { role: string; model: string }) => [a.role, a.model])).toEqual([
      ["advocate", "claude-opus-5-5"],
      ["skeptic", "gpt-6.2-sol"],
    ]);
  });

  test("apply: agents get a real model, not the placeholder 'reasoning' that the Claude CLI rejects", async () => {
    const root = makeRoot();
    fs.mkdirSync(path.join(root, "improvements/proposals"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "improvements/proposals/IMP-001-x.md"),
      `---\nid: IMP-001\nslug: x\ntitle: "X"\norigin: external-scout\nlayer: Loop\nstatus: proposed\narena_score: 20\n---\n\n# IMP-001: X\n`,
    );
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root });
    git("init", "-b", "main");
    git("add", "-A");
    git("commit", "-m", "init");
    const seen: WorkerBrief[] = [];
    await applyImprovementSpec({
      frameworkRoot: root,
      specId: "IMP-001",
      driver: recording("claude-cli", seen, "done"),
      skepticDriver: recording("codex-cli", seen, "done"),
      verificationCommand: ["true"],
    });
    expect(seen.map((b) => [b.role, b.model, b.effort])).toEqual([
      ["implementer", "claude-opus-5-5", "xhigh"],
      ["stage_reviewer", "gpt-6.3-astra", "high"],
    ]);
  });
});
