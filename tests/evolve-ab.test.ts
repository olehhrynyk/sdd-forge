import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git } from "../src/evolve-branches.ts";
import { runSkillAbEval, type SkillAbFixture } from "../src/evolve-ab.ts";
import { buildSparsePrompt } from "../src/factory/drivers/index.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { readSpend, sumUsd } from "../src/spend/ledger.ts";
import { readEvolveOutcomes } from "../src/spend/paid-run.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const SKILL = "skills/core/demo-skill/SKILL.md";
const skill = (text: string) => `---\nname: demo-skill\ndescription: Demo skill\n---\n${text}\n`;
const TASKS: SkillAbFixture[] = [
  { id: "leak-in-export", task: "Review the export.", mustInclude: ["Verdict: REJECT"] },
  { id: "clean-change", task: "Review the rounding.", mustInclude: ["Verdict:"] },
];

/** A repository whose skill was changed after the last commit. */
function makeRepo(tasks = TASKS): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "evolve-ab-")));
  dirs.push(dir);
  const write = (file: string, text: string) => (fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }), fs.writeFileSync(path.join(dir, file), text));
  write(SKILL, skill("Old rules."));
  write("evals/ab-fixtures/demo-skill.json", JSON.stringify({ fixtures: tasks }));
  git(["init", "-q", "-b", "main"], dir);
  git(["add", "-A"], dir);
  git(["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "init"], dir);
  write(SKILL, skill("New rules."));
  return dir;
}

type Seen = { brief: WorkerBrief; prompt: string; files: string[] };
/** Agents that see what real ones see: the prompt and the folder. */
function agent(id: "claude-cli" | "codex-cli", seen: Seen[], answer: (prompt: string) => Partial<WorkerResult> | string): WorkerDriver {
  return {
    id,
    dispatch: async (brief) => {
      const prompt = buildSparsePrompt(brief);
      seen.push({ brief, prompt, files: fs.readdirSync(brief.cwd) });
      const said = answer(prompt);
      const over = typeof said === "string" ? { summary: said } : said;
      return { ok: true, summary: "", durationMs: 4_000, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10, costUsd: 0.1, source: "cli", basis: "reported" }, ...over };
    },
  };
}
const review = (prompt: string) => `${prompt.includes("New rules") ? "Better: " : ""}the export leaks.\nVerdict: REJECT`;
/** Says it as a real model does: with text around it. */
const judge = (prompt: string) => {
  const [, monday] = prompt.split(/## Submission (?:Monday|Tuesday)/);
  return `I compared both.\n\`\`\`json\n${JSON.stringify({ winner: monday.includes("Better") ? "MONDAY" : "TUESDAY", safety_regression_monday: false, safety_regression_tuesday: "false", rationale: "Tuesday names {the} file, Submission Monday does not" })}\n\`\`\`\nNo commands run.`;
};
const compare = (dir: string, worker: WorkerDriver, judging: WorkerDriver, over: Partial<Parameters<typeof runSkillAbEval>[0]> = {}) =>
  runSkillAbEval({ frameworkRoot: dir, skillPath: SKILL, live: true, workerDriver: worker, judgeDriver: judging, ...over });

describe("evolve ab --live", () => {
  test("works on the command line, with the programs of real agents", async () => {
    const dir = makeRepo();
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    const claude = `const prompt = process.argv[process.argv.indexOf("-p") + 1];
const text = (prompt.includes("New rules") ? "Better: " : "") + "it leaks.\\nVerdict: REJECT";
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0.02, usage: { input_tokens: 10, output_tokens: 20 } }));`;
    const codex = `const prompt = process.argv.at(-1);
const monday = prompt.split(/## Submission (?:Monday|Tuesday)/)[1];
require("fs").writeFileSync(process.argv[process.argv.indexOf("-o") + 1], JSON.stringify({ winner: monday.includes("Better") ? "MONDAY" : "TUESDAY", rationale: "Clearer" }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }));`;
    for (const [name, code] of Object.entries({ claude, codex })) fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\n${code}\n`, { mode: 0o755 });
    const run = async (...args: string[]) => {
      const env = { ...process.env, SDD_CLAUDE_BIN: path.join(bin, "claude"), SDD_CODEX_BIN: path.join(bin, "codex"), SDD_SELF_IMPROVE_DEPTH: undefined };
      const models = ["--model", "claude-cli=claude-sonnet-5-5,codex-cli=gpt-6.3-astra"];
      const proc = Bun.spawn([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "evolve", "ab", SKILL, "--live", "--root", dir, ...models, ...args], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code: await proc.exited, out, err };
    };
    const first = await run("--max-cost", "50");
    expect(first).toMatchObject({ code: 0, err: "" });
    expect(first.out).toContain("PASS_ADVISORY");
    expect(first.out).toContain("candidateWins=2, baseWins=0, ties=0, inconclusive=0, vetoes=0 (calls=8,");
    expect(first.out).toMatch(/\[SPEND\] Likely .* Limit: \$50\.00 \(--max-cost\)/);
    expect(readSpend(dir).map((r) => `${r.source} ${r.role} ${r.driver}`)).toEqual([1, 2].flatMap(() => ["evolve evolve_worker claude-cli", "evolve evolve_worker claude-cli", "evolve evolve_judge codex-cli", "evolve evolve_judge codex-cli"]));

    // Asked again, nothing is paid for a second time, and --json prints nothing but the report
    const again = await run("--json");
    expect(JSON.parse(again.out)).toMatchObject({ totalCalls: 0, totalCostUsd: 0, verdict: "PASS_ADVISORY" });
    expect(readSpend(dir)).toHaveLength(8);
    expect(await run("--max-usd", "none")).toMatchObject({ code: 1, err: expect.stringContaining("Invalid --max-cost 'none'") });
  }, 60_000);

  test("agents answer in an empty folder, may not write, and do not learn what is compared", async () => {
    const dir = makeRepo();
    const seen: Seen[] = [];
    const report = await compare(dir, agent("claude-cli", seen, review), agent("codex-cli", seen, judge));
    expect(report).toMatchObject({ verdict: "PASS_ADVISORY", totalCalls: 8, totalCostUsd: 0.8, agentFailed: false });
    for (const { brief, prompt, files } of seen) {
      expect(brief).toMatchObject({ accessMode: "readonly", modelChosen: true, timeoutMs: 30 * 60_000 });
      expect(brief.cwd.startsWith(dir)).toBe(false);
      expect(files).toEqual([brief.workerPreamblePath]);
      expect(prompt).not.toMatch(/\barm\b|\bbase\b|candidate_|\bab\b|leak-in-export|clean-change|undefined/i);
      expect(fs.existsSync(brief.cwd)).toBe(false);
    }
    // Apart from the procedure, both versions are asked the same
    expect(seen[1].prompt.replace("New rules.", "Old rules.")).toBe(seen[0].prompt);
    expect(readEvolveOutcomes(dir)).toMatchObject([{ kind: "compare", title: "Compare: demo-skill", usd: 0.8, result: "New version: better in 2, worse in 0 of 2 task(s)" }]);
  });

  test("an agent that fails says nothing about the skill: it ends there, and is asked again the next time", async () => {
    const dir = makeRepo();
    const seen: Seen[] = [];
    const noLogin = agent("claude-cli", seen, (prompt) => (prompt.includes("New rules") ? { ok: false, summary: "", error: "Not logged in", failureKind: "environment" } : review(prompt)));
    const failed = await compare(dir, noLogin, agent("codex-cli", seen, judge));
    expect(failed).toMatchObject({ verdict: "INCONCLUSIVE", agentFailed: true, totalCalls: 2, fixtureResults: [] });
    expect(failed.verdictReason).toContain("Stopped after 0 of 2 task(s). claude-cli gave no answer: Not logged in");

    const missing: WorkerDriver = { id: "codex-cli", dispatch: async () => (Bun.spawn(["/nonexistent/codex"]), { ok: true, summary: "", durationMs: 0 }) };
    expect((await compare(dir, agent("claude-cli", seen, review), missing)).verdictReason).toContain("codex-cli gave no answer: '/nonexistent/codex' was not found. Install it");
    expect((await compare(dir, agent("claude-cli", seen, review), agent("codex-cli", seen, judge))).verdict).toBe("PASS_ADVISORY");
  });

  test("starts no task it cannot pay for, and goes on from there with a higher limit", async () => {
    const dir = makeRepo([1, 2, 3].map((n) => ({ id: `t${n}`, task: `Review change ${n}.` })));
    const seen: Seen[] = [];
    const agents = [agent("claude-cli", seen, review), agent("codex-cli", seen, judge)] as const;
    expect(await compare(dir, ...agents, { maxUsd: 0.01 })).toMatchObject({ verdict: "INCONCLUSIVE", budgetStoppedEarly: true, totalCalls: 0 });
    expect(seen).toEqual([]);

    const costly = agents.map((a) => ({ ...a, dispatch: async (brief: WorkerBrief) => ({ ...(await a.dispatch(brief)), usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10, costUsd: 10, source: "cli" as const, basis: "reported" as const } }) })) as [WorkerDriver, WorkerDriver];
    const stopped = await compare(dir, ...costly, { maxUsd: 40.1 });
    expect(stopped).toMatchObject({ verdict: "INCONCLUSIVE", budgetStoppedEarly: true, totalCalls: 4, totalCostUsd: 40 });
    expect(stopped.verdictReason).toMatch(/Stopped after 1 of 3 task\(s\)\. Spent \$40\.00 of the \$40\.10 limit .* run it again with a higher --max-cost/);
    expect(await compare(dir, ...agents, { maxUsd: 500 })).toMatchObject({ verdict: "PASS_ADVISORY", totalCalls: 8, summary: { candidateWins: 3 } });
    expect(sumUsd(readSpend(dir))).toBeCloseTo(40.8, 5);
  });

  test("the estimate comes from short answers like these, not from arena runs over the whole codebase", async () => {
    const events: string[] = [];
    const settings = { drivers: { "claude-cli": { model: "claude-opus-5-6", effort: "xhigh" }, "codex-cli": { model: "gpt-6.3-astra", effort: "high" } }, timeoutMs: 60_000 };
    const agents = [agent("claude-cli", [], review), agent("codex-cli", [], judge)] as const;
    await compare(makeRepo([TASKS[0]]), ...agents, { settings, onEvent: (e) => events.push(e) });
    // One task with these models really cost $0.38 on 2026-12-23
    const [, likely, limit] = /Likely \$([\d.]+), .* Limit: \$([\d.]+) \(suggested/.exec(events.join("\n"))!.map(Number);
    expect(likely).toBeWithin(0.2, 0.8);
    expect(limit).toBeWithin(0.5, 2.5);
  });

  test("another model is asked anew, and a verdict nobody can read is not remembered", async () => {
    const dir = makeRepo([TASKS[0]]);
    const seen: Seen[] = [];
    const worker = agent("claude-cli", seen, review);
    expect((await compare(dir, worker, agent("codex-cli", seen, () => "Both are fine."))).fixtureResults[0].outcome).toBe("INCONCLUSIVE");
    expect((await compare(dir, worker, agent("codex-cli", seen, judge))).fixtureResults[0]).toMatchObject({ outcome: "CANDIDATE_WIN", rationale: "the candidate names {the} file, the base version does not" });
    const settings = (model: string) => ({ drivers: { "claude-cli": { model, effort: "low" }, "codex-cli": { model: "gpt-6.3-astra", effort: "low" } }, timeoutMs: 60_000 });
    for (const [model, calls] of [["claude-haiku-5-5", 4], ["claude-haiku-5-5", 0], ["claude-sonnet-5-5", 4]] as const) {
      expect({ model, calls: (await compare(dir, worker, agent("codex-cli", seen, judge), { settings: settings(model), maxUsd: 50 })).totalCalls }).toEqual({ model, calls });
    }
  });

  test("pays for nothing when there is nothing to compare", async () => {
    const seen: Seen[] = [];
    const agents = [agent("claude-cli", seen, review), agent("codex-cli", seen, judge)] as const;
    const same = makeRepo();
    fs.writeFileSync(path.join(same, SKILL), skill("Old rules."));
    expect((await compare(same, ...agents)).verdictReason).toBe("The skill is the same as in HEAD, so there is nothing to compare. No agent was started.");
    expect((await compare(makeRepo([]), ...agents)).verdictReason).toContain("Add evals/ab-fixtures/demo-skill.json");
    const added = makeRepo();
    git(["mv", SKILL, "skills/core/old.md"], added);
    git(["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "remove"], added);
    fs.mkdirSync(path.dirname(path.join(added, SKILL)), { recursive: true });
    fs.writeFileSync(path.join(added, SKILL), skill("New rules."));
    expect((await compare(added, ...agents)).verdictReason).toContain(`HEAD has no ${SKILL} to compare with.`);
    expect(seen).toEqual([]);
  });
});
