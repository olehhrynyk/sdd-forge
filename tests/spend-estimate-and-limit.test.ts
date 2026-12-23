import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { readIncidents } from "../src/factory/incidents.ts";
import { runFactory, type RunFactoryOptions } from "../src/factory/orchestrator.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { loadProject } from "../src/loader.ts";
import { markFinished, readAccuracy } from "../src/spend/accuracy.ts";
import { type CostEstimate, estimateRemainingCost, failureRates, formatEstimate, pricesOfSimilarCalls, rememberEstimate, roundedLimit } from "../src/spend/estimate.ts";
import { readSpend, recordCall, type SpendRow, starterHistory, sumUsd } from "../src/spend/ledger.ts";
import { chooseLimit, readLimit, SpendLimit } from "../src/spend/limit.ts";
import { planRemainingWork } from "../src/spend/plan.ts";
import type { LoadedProject, SddTask } from "../src/types.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

const task = (id: string, ...blocked_by: string[]) =>
  ({ id, title: id, slice_type: "vertical_slice", seam: id, status: "ready", blocked_by, output_paths: [`src/${id}.ts`], acceptance_criteria: ["ok"], spec_refs: ["REQ-01"] }) as unknown as SddTask;

/** The settings of the weather product: another tool reviews every phase and wave. */
function makeProject(stage: string, tasks: SddTask[] = []): LoadedProject {
  const dir = createTempStarterRepo("sdd-spend-run-");
  dirs.push(dir);
  const project = loadProject(dir);
  project.config.governance.profile = "fast";
  project.config.factory = {
    ...project.config.factory,
    driver: "claude-cli",
    preset: "demo",
    worktree_isolation: false,
    max_fix_cycles: undefined,
    review_every_phase: true,
    qa_mode: "agent-then-human",
    role_drivers: { answerer: "codex-cli", stage_reviewer: "codex-cli", reviewer_standards: "codex-cli", reviewer_spec: "codex-cli", verifier: "codex-cli" },
  } as LoadedProject["config"]["factory"];
  const before = ["discovery", "requirements", "specification", "planning", "implementation"].indexOf(stage);
  const passed = { status: "pass", ran_at: new Date().toISOString(), failures: [] };
  Object.assign(project.context, {
    stage: { current: stage, status: "in_progress" },
    tasks,
    issues: [],
    decisions: before > 1 ? project.context.decisions : [],
    checks: Object.fromEntries(["explainer", "interviewer", "spec", "planner"].slice(0, before).map((check) => [check, passed])),
    phase_reviews: Object.fromEntries(["discovery", "requirements", "specification", "planning"].slice(0, before).map((phase) => [phase, { status: "pass" }])),
  });
  save(project);
  return loadProject(dir);
}

function save(project: LoadedProject): void {
  fs.writeFileSync(path.join(project.rootDir, ".sdd/config.yaml"), Bun.YAML.stringify(project.config, null, 2));
  fs.writeFileSync(path.join(project.rootDir, ".sdd/context.yaml"), Bun.YAML.stringify(project.context, null, 2));
}

const cost = (usd: number) => ({ inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: usd, source: "cli" as const, basis: "reported" as const });
const done = (over: Partial<WorkerResult> = {}): WorkerResult => ({ ok: true, summary: "ok", durationMs: 5_000, usage: cost(0.1), ...over });

/** Agents that cost money, without any. */
const agents = (dispatch: (brief: WorkerBrief) => Promise<WorkerResult> | WorkerResult): WorkerDriver => ({ id: "claude-cli", dispatch: async (brief) => dispatch(brief) });
const run = (project: LoadedProject, driver: WorkerDriver, options: Partial<RunFactoryOptions> = {}) =>
  runFactory({ rootDir: project.rootDir, driver, roleDriverInstances: Object.fromEntries(["answerer", "stage_reviewer", "reviewer_standards", "reviewer_spec", "verifier"].map((role) => [role, driver])), autonomous: true, enforceStageGatekeepers: false, verifyOutputFilesOnDisk: false, enforceDiffScope: false, ...options });

const row = (over: Partial<SpendRow>): Omit<SpendRow, "id" | "at"> => ({
  source: "factory", project: "example-sdd-project", initiative: "earlier", run: "r", stage: "implementation", role: "implementer", kind: "first", loop: "implementation", attempt: 1,
  driver: "claude-cli", model: "claude-sonnet-5-5", effort: "low", input: 10, cache_write: 20_000, cache_write_hour: 20_000, cache_read: 200_000, output: 2_000, seconds: 30, usd: 0.12, basis: "reported", outcome: "pass", ...over,
});

describe("What is left to do", () => {
  test("an estimate has every agent role that a run of the same project uses", async () => {
    const project = makeProject("discovery");
    project.config.governance.doubt_driven = { enabled: true, triggers: ["schema_migration"] } as never;
    save(project);
    const planned = planRemainingWork(loadProject(project.rootDir)).flatMap((w) => (w.kind === "once" ? [w.role] : w.kind === "loop" ? w.reviewers : ["implementer"]));

    const used: string[] = [];
    const result = await run(project, agents((brief) => {
      used.push(brief.role);
      const now = loadProject(project.rootDir);
      if (brief.role === "interviewer" && (now.context.discovery?.open_questions ?? []).length === 0) now.context.discovery = { ...now.context.discovery, open_questions: [{ id: "OQ-1", topic: "x", question: "?", status: "open" }] } as never;
      if (brief.role === "answerer") for (const q of now.context.discovery?.open_questions ?? []) q.status = "resolved";
      if (brief.role === "planner") now.context.tasks = [{ ...task("T-01"), output_paths: ["migrations/001_add.sql"] }];
      save(now);
      return done();
    }), { runDoubtCritic: true });
    expect(result.blockedReason).toBeUndefined();
    expect([...new Set(used)].sort()).toEqual([...new Set(planned)].sort());
  });

  test("small fixes and finished work", () => {
    const project = makeProject("implementation", [task("T-01")]);
    project.context.initiative.change_tier = "fix";
    expect(planRemainingWork(project).map((w) => w.label)).toEqual(["Tasks T-01", "Final review", "Runtime check"]);
    project.context.stage = { current: "done", status: "completed" } as never;
    expect(planRemainingWork(project)).toEqual([]);
    expect(formatEstimate(estimateRemainingCost(project, "claude-cli"))).toContain("Nothing left to pay for");
  });

  test("tasks that do not fit side by side are reviewed in batches, as the Factory does it", () => {
    const project = makeProject("implementation", ["T-01", "T-02", "T-03", "T-04"].map((id) => task(id)));
    expect(planRemainingWork(project).slice(0, 4).map((w) => w.label)).toEqual(["Tasks T-01, T-02, T-03", "Review: T-01, T-02, T-03", "Tasks T-04", "Review: T-04"]);
  });
});

describe("Estimates", () => {
  // Lviv weather, 2026-12-14: 8 tasks in 6 waves, 78 agent calls, about $13.84. The old formula said $0.36
  const REAL = { usd: sumUsd(starterHistory().filter((r) => r.project === "lviv-weather-forecast")), calls: 78 };
  const withoutWeather = { ignoreHistory: (r: SpendRow) => r.project === "lviv-weather-forecast" };

  test("the range for the weather run contains what it really cost, with nothing known from that run", () => {
    const estimate = estimateRemainingCost(makeProject("discovery"), "claude-cli", withoutWeather);
    expect(REAL.usd).toBeCloseTo(13.84, 1);
    expect(estimate.likelyUsd).toBeGreaterThan(REAL.usd / 3);
    expect(estimate.likelyUsd).toBeLessThan(REAL.usd);
    expect(estimate.suggestedLimitUsd).toBeGreaterThan(REAL.usd);
    expect(estimate.calls.high).toBeGreaterThanOrEqual(REAL.calls);
    expect(estimate.basis).toMatchObject({ confidence: "low", ownCalls: 0 });
    expect(estimate.goesTo.repairs + estimate.goesTo.repeatReviews).toBeGreaterThan(40);
  });

  test("the same state gives the same numbers, and a plan makes the range narrower", () => {
    const [start, planned] = [makeProject("discovery"), makeProject("implementation", [task("T-01"), task("T-02", "T-01"), task("T-03", "T-02")])];
    const once = estimateRemainingCost(start, "claude-cli");
    expect(estimateRemainingCost(start, "claude-cli").likelyUsd).toBe(once.likelyUsd);
    const later = estimateRemainingCost(planned, "claude-cli");
    expect(later.highUsd - later.likelyUsd).toBeLessThan(once.highUsd - once.likelyUsd);
  });

  test("calls of this project count more than others, as soon as there are enough of them", () => {
    const call = { source: "factory" as const, project: "ours", role: "implementer", kind: "first" as const, driver: "claude-cli", model: "claude-sonnet-5-5", effort: "low" };
    expect(pricesOfSimilarCalls(starterHistory(), call)).toMatchObject({ own: false });
    const ours = Array.from({ length: 8 }, (_, i) => ({ id: `${i}`, at: "", ...row({ project: "ours", usd: 2 }) }));
    expect(pricesOfSimilarCalls([...starterHistory(), ...ours], call)).toEqual({ usd: Array(8).fill(2), own: true, thin: false });
  });

  test("a stronger model costs more for the same work, and guesses are never used as measurements", () => {
    const call = { source: "factory" as const, project: "x", role: "implementer", kind: "first" as const, driver: "claude-cli", effort: "low" };
    const average = (model: string) => pricesOfSimilarCalls(starterHistory(), { ...call, model }).usd.reduce((sum, usd, _, all) => sum + usd / all.length, 0);
    expect(average("claude-opus-5-5")).toBeGreaterThan(1.8 * average("claude-sonnet-5-5"));
    const guesses = Array.from({ length: 20 }, (_, i) => ({ id: `${i}`, at: "", ...row({ project: "x", usd: 99, basis: "guessed" as const }) }));
    expect(Math.max(...pricesOfSimilarCalls([...starterHistory(), ...guesses], { ...call, model: "claude-sonnet-5-5" }).usd)).toBeLessThan(1);
  });

  test("failure rates follow the project once it has reviews of its own", () => {
    const reviews = (failed: number, passed: number) =>
      Array.from({ length: failed + passed }, (_, i) => ({ id: `${i}`, at: "", ...row({ project: "ours", initiative: `i${i}`, role: "stage_reviewer", kind: "review", loop: "planning", outcome: i < failed ? "fail" : "pass" }) }));
    const usual = failureRates(starterHistory(), "ours").first;
    expect(usual).toBeGreaterThan(0.5);
    expect(failureRates([...starterHistory(), ...reviews(0, 20)], "ours").first).toBeLessThan(0.2);
    expect(failureRates(starterHistory(), "ours", true).first).toBeLessThan(usual);
  });

  test("estimates that were too low make the next ones higher", () => {
    const project = makeProject("discovery");
    const { rootDir } = project;
    const before = estimateRemainingCost(project, "claude-cli");
    for (const initiative of ["a", "b", "c"]) {
      rememberEstimate(rootDir, { ...before, initiative, likelyUsd: 2, suggestedLimitUsd: 4, spentUsd: 0 } as CostEstimate);
      recordCall(rootDir, row({ initiative, usd: initiative === "a" ? 5 : 3.6, basis: "guessed" }));
      markFinished(rootDir, "example-sdd-project", initiative);
    }
    expect(readAccuracy(rootDir)).toMatchObject({ finished: 3, inside: 2, correction: 1.8 });
    const after = estimateRemainingCost(project, "claude-cli");
    expect(after.basis.correction).toBe(1.8);
    expect(after.likelyUsd / before.likelyUsd).toBeCloseTo(1.8, 1);
  });
});

describe("Limits", () => {
  const work = { project: "example-sdd-project", initiative: "example-sdd-project" };

  test("what a person said wins, also in later runs; without any limit the suggested one applies", () => {
    const { rootDir } = makeProject("discovery");
    const configured = { usd: 20, from: "factory.budgets.max_cost_usd" as const };
    expect(chooseLimit(rootDir, { ...work, suggestedUsd: 9 })).toEqual({ usd: 9, from: "suggested by the estimate" });
    expect(chooseLimit(rootDir, { ...work, suggestedUsd: 14 })?.usd).toBe(9);
    expect(chooseLimit(rootDir, { ...work, configured, suggestedUsd: 14 })).toEqual(configured);
    expect(chooseLimit(rootDir, { ...work, asked: 5, configured })).toEqual({ usd: 5, from: "--max-cost" });
    expect(chooseLimit(rootDir, { ...work, configured, suggestedUsd: 14 })?.usd).toBe(5);
    expect(readLimit(rootDir, "example-sdd-project", "another")).toBeUndefined();
    expect([13.27, 0.61, 47.2, 131].map(roundedLimit)).toEqual([13.5, 0.7, 48, 140]);
  });

  test("parallel tasks share what is left, and the limit is never exceeded by more than one answer", async () => {
    const project = makeProject("implementation", ["T-01", "T-02", "T-03", "T-04", "T-05"].map((id) => task(id)));
    const ONE_ANSWER = 0.02;
    const shares: number[] = [];
    let running = 0;
    let most = 0;
    // The worst agent there is: uses everything it gets, and one answer more
    const greedy = agents(async (brief) => {
      most = Math.max(most, ++running);
      await Bun.sleep(5);
      running--;
      shares.push(brief.maxCostUsd!);
      const over = brief.maxCostUsd! + ONE_ANSWER;
      return over > 0.45 ? done({ usage: cost(0.45) }) : done({ ok: false, stoppedAtLimit: true, failureKind: "environment", error: "Stopped at its limit", usage: cost(over) });
    });
    const result = await run(project, greedy, { maxCostUsd: 2 });
    expect(result.status).toBe("BUDGET_EXCEEDED");
    expect(most).toBe(3);
    expect(shares.slice(0, 3)).toEqual([0.6, 0.6, 0.6]);
    expect(sumUsd(readSpend(project.rootDir))).toBeLessThanOrEqual(2 + ONE_ANSWER);
  });

  test("with little money left, fewer tasks run at the same time instead of being stopped halfway", async () => {
    const project = makeProject("implementation", ["T-01", "T-02", "T-03"].map((id) => task(id)));
    const events: string[] = [];
    const batches: number[] = [];
    let running = 0;
    await run(project, agents(async (brief) => {
      if (brief.role === "implementer") batches.push(++running);
      await Bun.sleep(5);
      if (brief.role === "implementer") running--;
      return done({ usage: cost(0.05) });
    }), { maxCostUsd: 0.75, reviewEveryPhase: false, onEvent: (e) => events.push(e) });
    expect(Math.max(...batches)).toBeLessThan(3);
    expect(events.join("\n")).toContain("task(s) at a time: more could go over the limit");
  });

  test("a call that could go over the limit does not start; the work before it is kept, and the limit counts all runs", async () => {
    const project = makeProject("implementation", [task("T-01"), task("T-02", "T-01")]);
    const calls: string[] = [];
    const worker = agents((brief) => (calls.push(brief.taskId ?? brief.role), done({ usage: cost(0.4) })));
    const stopped = await run(project, worker, { maxCostUsd: 0.7, reviewEveryPhase: false });
    expect(stopped).toMatchObject({ status: "BUDGET_EXCEEDED", problem: { code: "budget", stage: "implementation" } });
    expect(readIncidents(project.rootDir).map((i) => `${i.kind} ${i.code}@${i.stage}`)).toEqual(["run_stopped budget@implementation"]);
    expect(stopped.blockedReason).toContain("Spent $0.40 of the $0.70 limit (--max-cost), and task T-02 can cost up to");
    expect(calls).toEqual(["T-01"]);
    expect(loadProject(project.rootDir).context.tasks.map((t) => t.status)).toEqual(["done", "ready"]);

    // Again without a word about money: still the same limit, and what the first run spent still counts
    expect(await run(project, worker, { reviewEveryPhase: false })).toMatchObject({ status: "BUDGET_EXCEEDED", stepsExecuted: expect.any(Number) });
    expect(calls).toEqual(["T-01"]);
    expect((await run(project, worker, { maxCostUsd: 10, reviewEveryPhase: false })).status).toBe("DONE");
    expect(calls.slice(0, 2)).toEqual(["T-01", "T-02"]);
    expect(sumUsd(readSpend(project.rootDir))).toBeCloseTo(0.4 * calls.length, 5);
  });

  test("what costs nothing still happens when the last call went over the limit", async () => {
    const project = makeProject("implementation", [task("T-01")]);
    const result = await run(project, agents((brief) => done({ usage: cost(brief.role === "verifier" ? 0.9 : 0.1) })), { maxCostUsd: 1, reviewEveryPhase: false });
    expect(sumUsd(readSpend(project.rootDir))).toBeGreaterThan(1);
    expect(result.status).toBe("DONE");
  });

  test("an agent that is stopped by its share of the limit is a question of money, not of quality", async () => {
    const project = makeProject("implementation", [task("T-01")]);
    const result = await run(project, agents(() => done({ ok: false, stoppedAtLimit: true, failureKind: "environment", error: "Stopped at its limit of $4.50", usage: cost(4.6) })), { maxCostUsd: 5 });
    expect(result).toMatchObject({ status: "BUDGET_EXCEEDED", problem: { code: "budget", stage: "implementation" } });
    expect(result.blockedReason).toContain("Spent $4.60 of the $5.00 limit");
    // Not `environment`: nothing is missing but money
    expect(result.timeline.filter((t) => t.verdict === "FAIL").map((t) => t.problem?.code)).toEqual(["budget"]);
    expect(readIncidents(project.rootDir).map((i) => i.code)).toEqual(["budget"]);
  });

  test("a scheduled run at its limit pays for nothing, and goes on by itself once the limit is higher", async () => {
    const project = makeProject("implementation", [task("T-01"), task("T-02", "T-01")]);
    const calls: string[] = [];
    const worker = agents((brief) => (calls.push(brief.taskId ?? brief.role), done({ usage: cost(0.4) })));
    const scheduled = (options: Partial<RunFactoryOptions> = {}) => run(project, worker, { ifChanged: true, reviewEveryPhase: false, ...options });
    expect((await scheduled({ maxCostUsd: 0.7 })).status).toBe("BUDGET_EXCEEDED");
    for (let night = 0; night < 2; night++) expect((await scheduled()).status).toBe("BUDGET_EXCEEDED");
    expect(calls).toEqual(["T-01"]);
    expect((await scheduled({ maxCostUsd: 10 })).status).toBe("DONE");
  });

  test("after two repairs that did not settle it, the person decides, and knows the price of another round", async () => {
    const project = makeProject("implementation", [task("T-01")]);
    const used: string[] = [];
    const result = await run(project, agents((brief) => {
      used.push(brief.role === "stage_reviewer" ? "review" : brief.stage.startsWith("wave_fix") ? "repair" : "build");
      if (brief.role !== "stage_reviewer") return done();
      return done({ ok: false, failureKind: "defect", issues: [{ id: `REV-${used.length}`, axis: "spec", severity: "blocking", description: `Totals are off by ${used.length}`, evidence: "src/T-01.ts:1", status: "open" }] });
    }), { maxCostUsd: 20, detectStalls: false });
    expect(used).toEqual(["build", "review", "repair", "review", "repair", "review"]);
    expect(result).toMatchObject({ status: "BLOCKED", problem: { code: "repair-gave-up", stage: "implementation" } });
    expect(result.blockedReason).toMatch(/Totals are off by 6\. Another round of repair and review usually costs \$0\.\d\d\./);
    expect(readSpend(project.rootDir).map((r) => [r.kind, r.outcome]).slice(1)).toEqual([["review", "fail"], ["repair", "pass"], ["repeat-review", "fail"], ["repair", "pass"], ["repeat-review", "fail"]]);
  });

  test("the expensive case is what is reserved, more so when little is known", () => {
    const { rootDir } = makeProject("discovery");
    const limit = new SpendLimit({ rootDir, source: "evolve", project: "sdd-forge", initiative: "IMP-1", limit: { usd: 10, from: "--max-cost" } });
    const advocate = { role: "evolve_advocate", stage: "evolve:x", driver: "claude-cli", model: "claude-opus-5-6", effort: "xhigh" };
    expect(limit.expensive(advocate)).toBeCloseTo(4.5, 0); // The only one on record cost $3.00
    expect([limit.howManyFit(advocate, 5), limit.fits([advocate, advocate, advocate])]).toEqual([2, false]);
    expect(limit.expensive({ ...advocate, driver: "mock" })).toBe(0);
  });
});
