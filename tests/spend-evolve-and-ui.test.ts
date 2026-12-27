import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { addInboxItem } from "../src/evolve-inbox.ts";
import { git } from "../src/evolve-branches.ts";
import { applyImprovementSpec, runEvolutionScout } from "../src/evolve.ts";
import { type LiveRunSnapshot, LiveRunTracker, readLiveRuns } from "../src/factory/live-state.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { buildFactoryUiSnapshot } from "../src/factory/ui-model.ts";
import { exportFactoryUiSnapshot } from "../src/factory/ui-server.ts";
import { formatSpend } from "../src/spend/cli.ts";
import { type CallKind, readSpend, recordCall, sumUsd } from "../src/spend/ledger.ts";
import { readEvolveOutcomes } from "../src/spend/paid-run.ts";
import { readSessions } from "../src/spend/sessions.ts";
import { summarizeSpend } from "../src/spend/summary.ts";
import type { FactoryDriverId } from "../src/types.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const dirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
const setEnv = (name: string, value: string) => {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  process.env[name] = value;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  for (const [name, value] of Object.entries(savedEnv)) value === undefined ? delete process.env[name] : (process.env[name] = value);
});

function makeRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "spend-evolve-")));
  dirs.push(dir);
  for (const folder of ["src", "improvements/proposals", "improvements/inbox"]) fs.mkdirSync(path.join(dir, folder), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/app.ts"), "export const version = 1;\n");
  fs.writeFileSync(path.join(dir, "improvements/README.md"), "# Improvements\n");
  git(["init", "-q", "-b", "main"], dir);
  git(["config", "user.email", "t@example.com"], dir);
  git(["config", "user.name", "T"], dir);
  git(["add", "-A"], dir);
  git(["commit", "-q", "-m", "init"], dir);
  return dir;
}

const scores = { real_impact: 5, novelty_vs_codebase: 5, simplicity_fit: 5, pillar_alignment: 5, evidence_strength: 5 };
const pitches = { candidates: [{ title: "Better meter", slug: "better-meter", scope: "framework", layer: "Loop", problem: "p", evidence: "e", design: "d", fix_level: 1, scores }] };
const reviews = (veto = false) => ({ reviews: [{ candidate_slug: "better-meter", veto, critique: "because", scores }] });

const costing = (id: FactoryDriverId, usd: number, out: unknown, onBrief?: (brief: WorkerBrief) => unknown): WorkerDriver => ({
  id,
  async dispatch(brief): Promise<WorkerResult> {
    await onBrief?.(brief);
    const text = typeof out === "string" ? out : JSON.stringify(out);
    return { ok: true, summary: text, rawOutput: text, durationMs: 4_000, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10, costUsd: usd, source: "cli", basis: "reported" } };
  },
});
const scout = (dir: string, advocateDriver: WorkerDriver, skepticDriver: WorkerDriver, over: Partial<Parameters<typeof runEvolutionScout>[0]> = {}) =>
  runEvolutionScout({ frameworkRoot: dir, offline: true, sourcesPath: "none.yaml", advocateDriver, skepticDriver, ...over });

describe("What evolve costs", () => {
  test("a run is visible while it works, with phase, cost and limit, and its result is kept", async () => {
    const dir = makeRepo();
    addInboxItem(dir, { title: "Token estimates that are right", text: "They are too low." });
    const seen: LiveRunSnapshot[] = [];
    const events: string[] = [];
    const look = (brief: WorkerBrief) => {
      brief.onUsage?.({ inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 1.25, source: "estimated", basis: "partial" });
      seen.push(...readLiveRuns(dir));
    };
    const result = await scout(dir, costing("claude-cli", 3, pitches, look), costing("codex-cli", 0.25, reviews(), look), { onEvent: (e) => events.push(e) });
    expect(result.winners).toHaveLength(1);

    expect(seen.map((r) => [r.kind, r.title, r.currentStage])).toEqual([
      ["evolve", "Token estimates that are right", "advocates"],
      ["evolve", "Token estimates that are right", "skeptic"],
    ]);
    expect(Object.values(seen[0].activeWorkers)[0]).toMatchObject({ role: "evolve_advocate", costUsd: 1.25 });
    expect(seen[1].spend).toMatchObject({ spentUsd: 3, limitUsd: expect.any(Number) });
    expect(readLiveRuns(dir)).toEqual([]);

    expect(events.join("\n")).toMatch(/\[SPEND\] Likely \$\d+\.\d\d, plan for \$\d+\.\d\d \(LOW CONFIDENCE.*\. Limit: \$\d+\.\d\d \(suggested by the estimate\)\./);
    expect(readSpend(dir).map((r) => [r.source, r.role, r.usd])).toEqual([["evolve", "evolve_advocate", 3], ["evolve", "evolve_skeptic", 0.25]]);
    expect(readEvolveOutcomes(dir)).toMatchObject([{ kind: "scout", title: "Token estimates that are right", result: `Proposed ${result.winners[0].id}`, usd: 3.25 }]);
  });

  test("the advocate leaves enough for the skeptic, and a limit that is too low starts nobody", async () => {
    const dir = makeRepo();
    const allowed: number[] = [];
    const note = (brief: WorkerBrief) => allowed.push(brief.maxCostUsd!);
    await scout(dir, costing("claude-cli", 3, pitches, note), costing("codex-cli", 0.25, reviews(true), note), { maxCostUsd: 8 });
    expect(allowed[0]).toBeLessThan(0.9 * (8 - 0.25));
    expect(allowed[0]).toBeGreaterThan(5);

    let started = 0;
    await expect(scout(dir, costing("claude-cli", 3, pitches, () => started++), costing("codex-cli", 0.25, reviews(), () => started++), { maxCostUsd: 1 })).rejects.toThrow(/\$1\.00 limit \(--max-cost\), and the next call \(evolve_advocate, then evolve_skeptic\) can cost up to/);
    expect(started).toBe(0);
  });

  test("when the money is used up before the skeptic, the pitches are kept in the log", async () => {
    const dir = makeRepo();
    // Codex cannot be told to stop, so an advocate can go over its share
    const result = await scout(dir, costing("codex-cli", 7.9, pitches), costing("codex-cli", 0.25, reviews()), { maxCostUsd: 8 });
    expect(result).toMatchObject({ winners: [], candidatesEvaluated: 1 });
    expect(git(["show", `${result.runBranch}:${result.arenaLogPath}`], dir).stdout).toContain("Better meter");
  });

  test("building an idea is recorded too, attempts on the same idea count together", async () => {
    const dir = makeRepo();
    const { winners } = await scout(dir, costing("claude-cli", 3, pitches), costing("codex-cli", 0.25, reviews()));
    const writer = costing("claude-cli", 2, "done", (brief) => fs.writeFileSync(path.join(brief.cwd, "src/meter.ts"), "export {};\n"));
    const build = (over = {}) => applyImprovementSpec({ frameworkRoot: dir, specId: winners[0].id, driver: writer, skepticDriver: costing("codex-cli", 0.5, "fine"), verificationCommand: ["false"], ...over });
    expect(await build({ maxCostUsd: 9 })).toMatchObject({ ok: false });
    expect(sumUsd(readSpend(dir).filter((r) => r.initiative === winners[0].id))).toBe(2.5);
    const again = await build({ continueLast: true, maxCostUsd: 3 });
    expect(again.error).toContain("Spent $2.50 of the $3.00 limit");
    expect(readEvolveOutcomes(dir).map((o) => [o.kind, o.usd, o.result.split(":")[0]])).toEqual([["scout", 3.25, `Proposed ${winners[0].id}`], ["build", 2.5, "Stopped"]]);
  });
});

describe("Your own sessions", () => {
  const usage = { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 0 };
  const line = (id: string, cwd: string) => `${JSON.stringify({ type: "assistant", cwd, timestamp: new Date().toISOString(), message: { id, model: "claude-opus-5-5", usage, content: [{ type: "text", text: "secret words" }] } })}\n`;

  test("are counted once, only for this repository, and without any of their text", () => {
    const repo = makeRepo();
    const logs = fs.mkdtempSync(path.join(os.tmpdir(), "spend-logs-"));
    dirs.push(logs);
    setEnv("CLAUDE_CONFIG_DIR", path.join(logs, "claude"));
    setEnv("CODEX_HOME", path.join(logs, "codex"));
    const folder = (dir: string) => path.join(logs, "claude/projects", dir.replace(/[^a-zA-Z0-9]/g, "-"));
    for (const dir of [folder(repo), folder(`${repo}-other`)]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(folder(repo), "one.jsonl"), line("m1", repo) + line("m1", repo) + line("m2", path.join(repo, "src")));
    fs.writeFileSync(path.join(folder(repo), "forked.jsonl"), line("m1", repo) + line("m3", repo));
    fs.writeFileSync(path.join(folder(`${repo}-other`), "two.jsonl"), line("m9", `${repo}-other`));

    const codex = path.join(logs, "codex/sessions/2026/12/22");
    fs.mkdirSync(codex, { recursive: true });
    const now = new Date().toISOString();
    const count = (input: number, cached: number, output: number) => ({ timestamp: now, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output } }, rate_limits: { primary: { used_percent: 24, window_minutes: 300, resets_at: Date.now() / 1000 + 600 }, secondary: { used_percent: 13, window_minutes: 10_080, resets_at: Date.now() / 1000 - 5 } } } });
    const events = [{ type: "session_meta", payload: { cwd: repo } }, { type: "turn_context", payload: { model: "gpt-6.2-sol" } }, count(1_000, 0, 10), count(1_000, 0, 10), count(3_000, 1_500, 30)];
    fs.writeFileSync(path.join(codex, "rollout.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"));

    const since = new Date(Date.now() - 86_400_000);
    const { requests } = readSessions(repo, since);
    expect(requests.map((r) => r.tool).sort()).toEqual(["claude-code", "claude-code", "claude-code", "codex", "codex"]);
    expect(requests.filter((r) => r.tool === "codex").reduce((sum, r) => sum + r.tokens, 0)).toBe(3_030);
    expect(requests.find((r) => r.id === "m1")!.usd).toBeCloseTo(0.2 + 0.002, 3);
    const kept = fs.readFileSync(path.join(repo, ".git/sdd-state/spend/sessions-cache.json"), "utf8");
    expect(kept).not.toContain("secret words");

    const summary = summarizeSpend(repo);
    expect(summary.plans).toMatchObject([{ tool: "codex", windows: [{ minutes: 300, usedPercent: 24 }] }]);
    expect(formatSpend(summary)).toContain("codex        24% of the 5-hour limit used");
  });
});

describe("First attempts against repairs", () => {
  const record = (dir: string, initiative: string, kind: CallKind, usd: number, calls = 1) => {
    for (let i = 0; i < calls; i++) {
      recordCall(dir, {
        source: "factory", project: "shop", initiative, run: "r", stage: "implementation", role: "implementer", kind, loop: "w", attempt: 1,
        driver: "claude-cli", model: "claude-sonnet-5-5", effort: "low", input: 1, cache_write: 1, cache_write_hour: 1, cache_read: 1, output: 1, seconds: 9, usd, basis: "reported", outcome: "pass",
      });
    }
  };
  function twoChanges() {
    const dir = makeRepo();
    record(dir, "smooth", "first", 1, 3);
    record(dir, "bumpy", "first", 1, 4);
    record(dir, "bumpy", "repair", 2, 2);
    record(dir, "bumpy", "repeat-review", 1, 2);
    return dir;
  }

  test("are counted for each change of its own, as calls and as shares of its cost", () => {
    const summary = summarizeSpend(twoChanges(), { sessions: false });
    expect(summary.work.map((w) => [w.initiative, w.calls, ...w.byKind.map((k) => `${k.kind} ${k.calls} ${k.percent}%`)])).toEqual([
      ["bumpy", 8, "first 4 40%", "review 0 0%", "repair 2 40%", "repeat-review 2 20%"],
      ["smooth", 3, "first 3 100%", "review 0 0%", "repair 0 0%", "repeat-review 0 0%"],
    ]);
    const lines = formatSpend(summary).split("\n").map((l) => l.trim().replace(/ {2,}/g, " | "));
    expect(lines).toContain("Work | Cost | Limit | Calls | first attempts | first reviews | repairs | repeat reviews");
    expect(lines).toContain("factory | bumpy | $10.00 | - | 8 | 4 (40%) | - | 2 (40%) | 2 (20%)");
    expect(lines).toContain("factory | smooth | $3.00 | - | 3 | 3 (100%) | - | - | -");
  });

  test("are shown in the Spend tab for everything, and for a selected change alone", () => {
    const dir = twoChanges();
    const scope: Record<string, any> = {};
    new Function("window", fs.readFileSync(path.resolve(import.meta.dir, "../assets/factory-ui/modules/spend.js"), "utf8"))(scope);
    // Enough of a page to read what is on it
    type Node = { props: Record<string, any>; children: Array<Node | string | null> };
    const el = (_: string, props: Record<string, any> = {}, children: Node["children"] = []): Node & { appendChild(c: Node): void } => ({ props, children, appendChild: (c) => void children.push(c) });
    const textOf = (n: Node | string | null): string => (typeof n === "string" ? n : n ? [n.props.text ?? "", n.props["aria-label"] ?? "", ...n.children.map(textOf)].filter(Boolean).join(" ") : "");
    const show = (only?: string) => {
      const summary = summarizeSpend(dir, { sessions: false });
      const work = only ? summary.work.filter((w) => w.initiative === only) : summary.work;
      const panel = el("section");
      scope.SddUiModules.renderSpendPanel(panel, { spend: { running: [], evolve: [], scoped: Boolean(only), summary: { ...summary, work } } }, { el, clear: () => {} });
      return textOf(panel);
    };
    expect(show()).toContain("4 of 11 calls were repairs or repeat reviews");
    expect(show("bumpy")).toContain("4 of 8 calls were repairs or repeat reviews");
    expect(show("bumpy")).toContain("Repairs: $4.00 (40%), 2 calls; Repeat reviews: $2.00 (20%), 2 calls");
    expect(show("smooth")).toContain("0 of 3 calls were repairs or repeat reviews");
    expect(show("smooth")).not.toContain("bumpy");
    expect(show("nothing")).toContain("Where it goes");
  });
});

describe("Spend in the UI", () => {
  test("the snapshot has it, stays the same while nothing happens, and an exported file leaves sessions out", () => {
    const dir = createTempStarterRepo("spend-ui-");
    dirs.push(dir);
    git(["init", "-q"], dir);
    recordCall(dir, {
      source: "factory", project: "example-sdd-project", initiative: "example-sdd-project", run: "r", stage: "wave_fix:wave_1", role: "implementer", kind: "repair", loop: "wave_1", attempt: 1,
      driver: "claude-cli", model: "claude-sonnet-5-5", effort: "low", input: 1, cache_write: 1, cache_write_hour: 1, cache_read: 1, output: 1, seconds: 9, usd: 1.5, basis: "reported", outcome: "pass",
    });
    const snapshot = buildFactoryUiSnapshot(dir);
    expect(snapshot.spend.summary).toMatchObject({ totalUsd: 1.5, calls: 1, measuredPercent: 100, work: [{ initiative: "example-sdd-project" }], sessions: { usd: expect.any(Number) } });
    expect(buildFactoryUiSnapshot(dir).hash).toBe(snapshot.hash);
    expect(buildFactoryUiSnapshot(dir, { projectFilter: "another" }).spend.summary.work).toEqual([]);

    const { snapshot: exported } = exportFactoryUiSnapshot(dir, "snapshot.html");
    expect(exported.spend.summary).not.toHaveProperty("sessions");
    expect(exported.spend.summary).not.toHaveProperty("plans");
    const html = fs.readFileSync(path.join(dir, "snapshot.html"), "utf8");
    expect(html).toContain("renderSpendPanel");
    expect(html).not.toContain('src="/modules/');
  });

  test("with one product shown, its runs and those of evolve are there, and other products' are not", () => {
    const dir = createTempStarterRepo("spend-ui-");
    dirs.push(dir);
    const runs = [["example-sdd-project", "factory"], ["another", "factory"], ["sdd-forge", "evolve"]] as const;
    const live = runs.map(([projectId, kind]) => new LiveRunTracker(dir, { runId: `${kind}-${projectId}`, projectId, driver: "claude-cli", kind }));
    const running = (projectFilter?: string) => buildFactoryUiSnapshot(dir, { projectFilter, forOthers: true }).spend.running.map((r) => r.runId).sort();
    expect(running("example-sdd-project")).toEqual(["evolve-sdd-forge", "factory-example-sdd-project"]);
    expect(running()).toHaveLength(3);
    for (const run of live) run.finalize();
    expect(running()).toEqual([]);
  });
});
