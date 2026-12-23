import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readSessions, type SessionStep } from "../src/spend/sessions.ts";
import { currentSession, estimateSteps, formatStepsEstimate, parseSizes, pricesWithoutSource } from "../src/spend/steps.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";

const dirs: string[] = [];
const oldConfig = process.env.CLAUDE_CONFIG_DIR;
const oldCodex = process.env.CODEX_HOME;
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  oldConfig === undefined ? delete process.env.CLAUDE_CONFIG_DIR : (process.env.CLAUDE_CONFIG_DIR = oldConfig);
  oldCodex === undefined ? delete process.env.CODEX_HOME : (process.env.CODEX_HOME = oldCodex);
});
const tempDir = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "spend-steps-")));
  dirs.push(dir);
  return dir;
};

const NOW = Date.now();
const time = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
let id = 0;
const said = (cwd: string, minutesAgo: number, over = {}) => ({ type: "user", cwd, sessionId: "s1", timestamp: time(minutesAgo), message: { role: "user", content: "Please add an export" }, ...over });
/** 1M tokens read from the cache of Opus 5.5: $0.20. */
const answered = (cwd: string, minutesAgo: number, millions = 1, over = {}) => ({
  type: "assistant", cwd, sessionId: "s1", timestamp: time(minutesAgo),
  message: { id: `m${++id}`, model: "claude-opus-5-5", content: [], usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: millions * 1_000_000, cache_creation_input_tokens: 0 } }, ...over,
});

function writeLogs(config: string, repo: string, files: Record<string, object[]>): void {
  const folder = path.join(config, "projects", repo.replace(/[^a-zA-Z0-9]/g, "-"));
  for (const [file, lines] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    fs.writeFileSync(path.join(folder, file), lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  }
}

describe("Steps of a session", () => {
  test("a step is one request of the person, with its tools and subagents", () => {
    const [repo, config] = [tempDir(), tempDir()];
    process.env.CLAUDE_CONFIG_DIR = config;
    process.env.CODEX_HOME = path.join(config, "none");
    writeLogs(config, repo, {
      "s1.jsonl": [
        said(repo, 60),
        answered(repo, 59),
        { ...said(repo, 58), message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } },
        answered(repo, 57),
        said(repo, 56, { isMeta: true }),
        said(repo, 30),
        answered(repo, 29, 3),
      ],
      "s1/subagents/agent-1.jsonl": [said(repo, 59, { isSidechain: true }), answered(repo, 58, 5, { isSidechain: true })],
    });
    const sessions = readSessions(repo, new Date(NOW - 86_400_000), { cacheFile: path.join(config, "cache.json") });
    expect(sessions.steps.map((s) => [s.usd.toFixed(2), s.requests])).toEqual([["1.40", 3], ["0.60", 1]]);
    expect(currentSession(sessions)).toEqual({ tool: "claude-code", model: "claude-opus-5-5", usd: 2, requests: 4, steps: 2, conversationTokens: 3_000_000, perRequestUsd: 0.5 });
  });
});

describe("What the next steps cost", () => {
  const step = (usd: number): SessionStep => ({ at: "", session: "s", tool: "claude-code", model: "claude-opus-5-5", usd, requests: 1 });
  const past = Array.from({ length: 30 }, (_, i) => step(i < 10 ? 0.1 : i < 20 ? 1 : 10));

  test("small, medium and large mean what they mean in this person's work", () => {
    const estimate = estimateSteps(parseSizes("small=2,large=1"), past, () => []);
    expect(estimate).toMatchObject({ likelyUsd: 10.2, planForUsd: 10.2, basis: { steps: 30, where: "this repository", confidence: "normal" } });
    expect(estimateSteps(parseSizes("medium"), past, () => []).likelyUsd).toBe(1);
    expect(estimateSteps(parseSizes("large"), past, () => [], { model: "claude-sonnet-5-5" }).likelyUsd).toBe(5);
  });

  test("with too little history it says so, and with none it names no price", () => {
    const estimate = estimateSteps(parseSizes("medium"), past.slice(0, 3), () => past);
    expect(estimate.basis).toMatchObject({ where: "all projects on this machine", confidence: "low" });
    expect(formatStepsEstimate(estimate)).toContain("LOW CONFIDENCE");
    const nothing = formatStepsEstimate(estimateSteps(parseSizes("medium"), [], () => []));
    expect(nothing).toContain("No estimate");
    expect(nothing).not.toContain("$");
  });

  test("mistakes in the sizes are explained", () => {
    for (const wrong of ["huge=1", "small=x", "small=-1"]) expect(() => parseSizes(wrong)).toThrow("Expected sizes like small=3");
    expect(() => parseSizes("small=0")).toThrow("at least one step");
  });

  test("a price that no command printed is found", () => {
    const printed = "Likely $5.81, spent $13.84";
    expect(pricesWithoutSource("About $6, after $13.8 so far", printed)).toEqual([]);
    expect(pricesWithoutSource("About $6, but plan $20", printed)).toEqual(["$20"]);
  });
});

test("the copied skill works in a repository without SDD Forge, and writes nothing into it", () => {
  const [repo, config, cache] = [tempDir(), tempDir(), tempDir()];
  const skill = path.join(repo, ".claude/skills/agent-cost");
  fs.cpSync(path.join(REPO_ROOT, "skills/standalone/agent-cost"), skill, { recursive: true });
  const env = { PATH: process.env.PATH!, HOME: config, CLAUDE_CONFIG_DIR: config, CODEX_HOME: path.join(config, "none"), XDG_CACHE_HOME: cache };
  const cost = (...args: string[]) => {
    const proc = Bun.spawnSync([process.execPath, path.join(skill, "scripts/cost.js"), ...args], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
    return { exitCode: proc.exitCode, text: `${proc.stdout}${proc.stderr}` };
  };
  const before = fs.readdirSync(repo);
  expect(cost("steps", "--sizes", "large=1").text).toContain("No estimate");
  writeLogs(config, repo, { "s1.jsonl": Array.from({ length: 25 }, (_, i) => [said(repo, 100 - i * 2), answered(repo, 99 - i * 2, i + 1)]).flat() });
  expect(cost("steps", "--sizes", "small=1,large=1").text).toMatch(/Likely +\$\d+\.\d\d\n.*\n.*\n +Based on +25 earlier steps in this repository/);
  expect(cost("now", "--json").text).toContain('"steps": 25');
  expect(cost("steps", "--sizes", "huge")).toMatchObject({ exitCode: 1, text: expect.stringContaining("Expected sizes") });
  expect(cost().text).toContain("sends nothing anywhere");
  expect(fs.readdirSync(repo)).toEqual(before);
});
