import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type HostCapacitySnapshot, ResourceGovernor } from "../src/factory/resource-governor.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import { probeDraftBaselineOnBase } from "../src/goal/architect.ts";
import { approveGoalGate, approveGoalPlan, getGoalStatus, OPEN_PR_GATE_ID, runGoal, type RunGoalOptions, steerGoal } from "../src/goal/coordinator.ts";
import type { DeliveryCommandRunner } from "../src/goal/delivery.ts";
import { takeSteeringNotes } from "../src/goal/oversight.ts";
import { describeOversight } from "../src/goal/plan-report.ts";
import { saveExecutionPlan } from "../src/goal/plan.ts";
import { computeGoalSpecSha, initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan, validateGoalSpec, validateVerificationPlan } from "../src/goal/spec.ts";
import { GoalStore } from "../src/goal/store.ts";
import type { GoalExecutionPlan, GoalGroupSpec } from "../src/goal/types.ts";
import { initInitiative, loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { SpendLimitReached } from "../src/spend/limit.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/**
 * Notes of a person, the observer and the agents that resolve conflicts, through the public functions of the coordinator. A
 * goal here makes `src/a.ts` return 20 and `src/b.ts` return 22, one group and one outcome each.
 */

const GOAL = "g";
const CHECKER = "checkers/check.ts";
const WANTED = { a: 20, b: 22 };
type Part = keyof typeof WANTED;
const PARTS = Object.keys(WANTED) as Part[];
const CHECK = `import fs from "node:fs";
const which = process.argv[2];
const value = (await import(\`../src/\${which}.ts\`)).value();
const ok = value === ${JSON.stringify(WANTED)}[which];
if (!ok) console.error("got " + value);
fs.writeFileSync("report.json", JSON.stringify({ executed: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0, executedIds: [which], failedIds: ok ? [] : [which], skippedIds: [] }));
process.exit(ok ? 0 : 1);
`;
const SLOW = 60_000;

/**
 * Building one group starts hundreds of git processes, one after another, and takes seconds. So every scenario runs in a
 * process of its own, next to the others: with the name of one in this variable the file runs that one here.
 */
const HERE = "SDD_TEST_SCENARIO";
const own = process.env[HERE];
let free = Math.max(2, Math.min(os.availableParallelism(), 16));
const inLine: Array<() => void> = [];
function scenario(name: string, work: () => Promise<void>): void {
  if (own !== undefined) {
    if (own === name) test(name, work, SLOW);
    return;
  }
  test.concurrent(name, async () => {
    if (free > 0) free--;
    else await new Promise<void>((resolve) => inLine.push(resolve));
    try {
      const proc = Bun.spawn([process.execPath, "test", import.meta.path], { cwd: REPO_ROOT, env: { ...process.env, [HERE]: name, NO_COLOR: "1" }, stdout: "ignore", stderr: "pipe" });
      const said = await new Response(proc.stderr).text();
      if ((await proc.exited) !== 0 || !said.includes(" 1 pass")) throw new Error(said);
    } finally {
      const next = inLine.shift();
      if (next) next();
      else free++;
    }
  }, 5 * SLOW);
}
const GIB = 1024 ** 3;
const HOST: HostCapacitySnapshot = {
  platform: "darwin", enforcementTier: "host-unrestricted", cpuCores: 8, loadAvg1m: 1, totalMemoryBytes: 64 * GIB, availableMemoryBytes: 48 * GIB,
  memoryPressure: "normal", freeDiskBytes: 200 * GIB, sampledAt: "2026-12-01T00:00:00.000Z",
};

let template: string;
let sandbox: string;
let dir: string;
const stateBefore = process.env.SDD_GLOBAL_STATE_DIR;

function git(args: string[], cwd = dir): string {
  const proc = runCommand(["git", "-c", "user.name=t", "-c", "user.email=t@local", ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}${proc.stdout.toString()}`);
  return proc.stdout.toString().trim();
}
const write = (rel: string, content: string, root = dir) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};
const commitAll = (message: string, cwd = dir): string => {
  git(["add", "-A"], cwd);
  git(["commit", "-qm", message], cwd);
  return git(["rev-parse", "HEAD"], cwd);
};
const source = (value: number, more = "") => `export const value = () => ${value};${more}\n`;

if (own !== undefined) beforeAll(() => {
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-2b-wiring-template-"));
  for (const part of PARTS) write(`src/${part}.ts`, source(0));
  write(CHECKER, CHECK);
  write(".sdd/tools.yaml", Bun.YAML.stringify({ version: "0.1.0", capabilities: {} }, null, 2));
  git(["init", "-q", "-b", "main"]);
  for (const [key, value] of [["gc.auto", "0"], ["maintenance.auto", "false"]]) git(["config", key, value]);
  commitAll("init");
});
if (own !== undefined) afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
if (own !== undefined) beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b-wiring-")));
  dir = path.join(sandbox, "project");
  fs.cpSync(template, dir, { recursive: true });
  process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
  events.length = 0;
});
if (own !== undefined) afterEach(() => {
  if (stateBefore === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = stateBefore;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

// --- A goal and its agents ----------------------------------------------------------------------------------------

const outcomeId = (part: Part) => `OUT-${part.toUpperCase()}`;
const group = (part: Part, over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({
  id: part, title: `Part ${part}`, engine: "direct-fix", objective: `Make ${part} ${WANTED[part]}`, output_paths: [`src/${part}.ts`], outcome_ids: [outcomeId(part)], ...over,
});
const planFile = () => path.join(dir, ".sdd/goals", GOAL, "plan.yaml");
/** A committed goal whose plan a person approved. */
async function plannedGoal(groups: GoalGroupSpec[], policy: Record<string, unknown> = {}, over: Partial<GoalExecutionPlan> = {}, runOver: Partial<RunGoalOptions> = {}): Promise<void> {
  const parts = groups.map((g) => g.id as Part);
  initGoalScaffold(dir, {
    id: GOAL, title: "Parts", goal: "Every part has its value",
    outcomes: parts.map((part) => ({ id: outcomeId(part), description: `${part} is ${WANTED[part]}`, verification_kind: "test", min_tests_executed: 1 })),
  });
  const file = path.join(dir, ".sdd/goals", GOAL, "goal.yaml");
  const raw = Bun.YAML.parse(fs.readFileSync(file, "utf8")) as { policy?: object };
  fs.writeFileSync(file, Bun.YAML.stringify({ ...raw, policy: { ...raw.policy, max_task_repairs: 3, ...policy } }, null, 2));
  const { verificationPlanSha } = saveVerificationPlan(dir, GOAL, parts.map((part) => ({
    outcome_id: outcomeId(part), verification_kind: "test", argv: [process.execPath, CHECKER, part], test_ids: [part], min_tests_executed: 1,
    reporter: { kind: "json-summary", output_path: "report.json" }, pinned_checkers: pinCheckerBlobs(dir, [CHECKER]),
  })));
  const { spec, specSha } = loadGoalBundle(dir, GOAL);
  saveExecutionPlan(dir, GOAL, { schema_version: 1, goal_id: GOAL, spec_sha: specSha, verification_plan_sha: verificationPlanSha, delivery_mode: "local_handoff", groups, ...over }, spec, specSha, verificationPlanSha);
  commitAll("goal");
  if (over.delivery_mode === "mode_a_prs") {
    git(["clone", "-q", "--bare", dir, origin()], sandbox);
    git(["remote", "add", "origin", origin()]);
    git(["fetch", "-q", "origin"]);
  }
  expect((await run(noAgents, runOver)).run.status).toBe("PLAN_GATE");
  await approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead" });
}

const events: string[] = [];
type Handler = (brief: WorkerBrief) => WorkerResult | Promise<WorkerResult>;
const noAgents: Handler = () => {
  throw new Error("An agent was started");
};
const run = (mockHandler: Handler = noAgents, over: Partial<RunGoalOptions> = {}) =>
  runGoal({ rootDir: dir, goalId: GOAL, mockHandler, onEvent: (msg) => events.push(msg), governor: new ResourceGovernor({ pollIntervalMs: 20, probeHost: () => HOST }), ...over });

const pass: WorkerResult = { ok: true, summary: "PASS", durationMs: 1, issues: [] };
const contextOf = (brief: WorkerBrief) => (brief.inlineContext ?? []).map((c) => c.content).join("\n");
const isRepair = (brief: WorkerBrief) => (brief.inlineContext ?? []).some((c) => c.label.includes("Outcome repair"));
/** Remembers who was asked what. Builders write what `values` says for the file they may change, and then the last one of it. */
function agents(does: { values?: Partial<Record<Part, number[]>>; observer?: () => WorkerResult; resolver?: Handler; reviewer?: Handler; builder?: (brief: WorkerBrief, part: Part) => void } = {}) {
  const builds: Array<{ part: Part; brief: WorkerBrief }> = [];
  const others: WorkerBrief[] = [];
  const handler: Handler = async (brief) => {
    if (brief.role === "observer" || brief.stage.startsWith("conflict_")) {
      others.push(brief);
      const answer = brief.role === "observer" ? does.observer : brief.stage === "conflict_review" ? (does.reviewer ?? (() => pass)) : does.resolver;
      if (!answer) throw new Error(`Nobody expected ${brief.role}/${brief.stage}`);
      return answer(brief);
    }
    if (brief.role !== "implementer") return pass;
    const part = PARTS.find((p) => brief.outputPaths?.includes(`src/${p}.ts`))!;
    const nth = builds.filter((b) => b.part === part).length;
    builds.push({ part, brief });
    does.builder?.(brief, part);
    const values = does.values?.[part] ?? [WANTED[part]];
    // The comment, so that a repair that is wrong again still changes something
    write(`src/${part}.ts`, source(values[Math.min(nth, values.length - 1)], nth > 0 ? ` // ${nth}` : ""), brief.cwd);
    return pass;
  };
  return { handler, builds, others, calls: (stage: string) => others.filter((b) => b.stage === stage).length };
}
const says = (decision: Record<string, string>) => (): WorkerResult => ({ ...pass, rawOutput: `\`\`\`json\n${JSON.stringify(decision)}\n\`\`\`` });

function inStore<T>(work: (store: GoalStore) => T): T {
  const store = new GoalStore(dir, loadProject(dir).config.project.id, GOAL);
  try {
    return work(store);
  } finally {
    store.close();
  }
}
const saved = () => inStore((s) => s.getRun(GOAL)!);
const groupSaved = (part: Part) => inStore((s) => s.getGroup(s.getRun(GOAL)!.runId, s.getRun(GOAL)!.planRevision, part)!);
const steer = (note: string, groupId?: string) => steerGoal({ rootDir: dir, goalId: GOAL, note, groupId, actor: "lead" });
const notes = () => getGoalStatus(dir, GOAL).steeringNotes.map((n) => [n.note, n.groupId, n.consumedByGroup]);
const tip = (branch = `goal/${GOAL}`) => git(["rev-parse", branch]);
const parents = (sha: string) => git(["show", "-s", "--format=%P", sha]);
const waiting = { status: "WAITING_FOR_HUMAN" } as const;

// ------------------------------------------------------------------------------------------------------------------

describe("sdd goal steer", () => {
  const cli = (...args: string[]) => {
    const proc = runCommand([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "goal", ...args, "--root", dir], { cwd: dir, env: { ...process.env, NO_COLOR: "1" } });
    return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
  };

  scenario("groups that are built together all get a note for the whole goal, and only its group gets the other; a clean goal asks no observer", async () => {
    await plannedGoal([group("a"), group("b")]);
    const made = cli("steer", GOAL, "--note", "Keep it small", "--actor", "lead", "--json");
    expect(JSON.parse(made.out)).toMatchObject({ id: 1, groupId: null, note: "Keep it small", actor: "lead", consumedAt: null });
    expect(cli("steer", "--id", GOAL, "--note", "Use an arrow function", "--group", "a").out).toContain("Saved note #2 for group 'a'");
    expect(JSON.parse(cli("status", "--id", GOAL, "--json").out).steeringNotes).toMatchObject([{ note: "Keep it small", consumedAt: null }, { groupId: "a", consumedAt: null }]);
    const bad = cli("steer", GOAL, "--note", "x", "--group", "zzz");
    expect([bad.code === 0, bad.err]).toEqual([false, expect.stringContaining("no group 'zzz'. It has 'a', 'b'")]);
    expect(cli("steer", GOAL).err).toContain("Missing guidance");
    expect(cli("run", "--id", GOAL, "--observer-mode", "always").err).toContain("Invalid --observer-mode 'always'");

    const work = agents();
    const before = fs.readFileSync(planFile(), "utf8");
    expect((await run(work.handler, { maxParallelGroups: 2 })).run).toMatchObject({ status: "VERIFIED", planRevision: 1 });
    expect(events.join("\n")).toContain("Building 2 groups at the same time");
    for (const part of PARTS) {
      const { brief } = work.builds.find((b) => b.part === part)!;
      expect(contextOf(brief)).toContain("Guidance of the operator (read-only)");
      expect(contextOf(brief)).toContain("- Keep it small (lead)");
      expect(contextOf(brief).includes("Use an arrow function")).toBe(part === "a");
      expect(brief.outputPaths).toEqual([`src/${part}.ts`]);
    }
    expect(notes()).toEqual([["Keep it small", null, "a,b"], ["Use an arrow function", "a", "a"]]);
    expect(work.others).toEqual([]);
    expect(getGoalStatus(dir, GOAL).observerEvents).toEqual([]);
    expect(fs.readFileSync(planFile(), "utf8")).toBe(before);
  });

  scenario("a goal that was not run, is not there, or is delivered cannot be steered", async () => {
    expect(() => steer("x")).toThrow(/not found/);
    expect(fs.existsSync(path.join(sandbox, "state"))).toBe(false);
    initGoalScaffold(dir, { id: GOAL, title: "T", goal: "G", outcomes: [{ id: "OUT-A", description: "d", verification_kind: "command" }] });
    expect(() => steer("x")).toThrow(/no active run yet/);
    fs.rmSync(path.join(dir, ".sdd/goals", GOAL), { recursive: true });
    await plannedGoal([group("a")]);
    expect(() => steer("  ")).toThrow(/must not be empty/);
    for (const over of [{ status: "DELIVERED" as const }, { status: "CANCELLED" as const }, { status: "WAITING_FOR_HUMAN" as const, deliveryPhase: "post_merge_verifying" as const }]) {
      inStore((s) => s.upsertRun({ ...s.getRun(GOAL)!, ...over }));
      expect(() => steer("x")).toThrow(/already/);
    }
    expect(notes()).toEqual([]);
  });

  scenario("work that goes on is told again, and nobody else is", async () => {
    await plannedGoal([group("a"), group("b")]);
    steer("one");
    const { runId } = saved();
    const take = (...ids: string[]) => inStore((s) => [...takeSteeringNotes(s, runId, ids.map((id) => ({ id, groupIds: [id] }))).values()]);
    expect(take("a")).toEqual([["one (lead)"]]);
    steer("two", "b");
    expect(take("a", "b")).toEqual([["one (lead)"], ["two (lead)"]]);
    expect(take("b")).toEqual([["two (lead)"]]);
  });
});

describe("The observer of a goal", () => {
  scenario("the same failure after a repair stops the goal without a call; a note of a person lets it go on", async () => {
    await plannedGoal([group("a")]);
    const work = agents({ values: { a: [1, 1, 20] } });
    const stuck = await run(work.handler);
    expect(stuck.run).toMatchObject({ ...waiting, problemCode: "outcome-failed", repairsUsed: 1, activeRepairJson: null });
    expect(stuck.run.problemDetail).toMatch(/Group 'a': Repeated identical failure.*used: 1\/3.*sdd goal steer g/s);
    // Looked at again at no cost, as often as somebody resumes
    expect((await run()).run).toMatchObject({ ...waiting, repairsUsed: 1 });
    expect(work.builds).toHaveLength(2);
    expect(work.others).toEqual([]);
    expect(getGoalStatus(dir, GOAL).observerEvents).toMatchObject([{ groupId: "a", action: "escalate_human", invokedLlm: false }, { action: "escalate_human" }]);

    steer("It has to be 20");
    expect((await run(work.handler)).run).toMatchObject({ status: "VERIFIED", repairsUsed: 2 });
    expect(contextOf(work.builds[2].brief)).toContain("It has to be 20 (lead)");
    expect(notes()).toEqual([["It has to be 20", null, "__repair_2__"]]);
  });

  scenario("adaptive: a hint reaches the next repair, and what it says about the plan changes no plan", async () => {
    await plannedGoal([group("a")], { observer_mode: "adaptive" });
    const hint = { action: "inject_hint", reason: "It guesses", hint: "Read the outcome: 20" };
    const work = agents({ values: { a: [1, 20] }, observer: says(hint) });
    expect((await run(work.handler)).run).toMatchObject({ status: "VERIFIED", repairsUsed: 1 });
    expect(work.others).toHaveLength(1);
    expect(work.others[0]).toMatchObject({ role: "observer", accessMode: "readonly" });
    expect(contextOf(work.others[0])).toContain("got 1");
    expect(work.others[0].cwd).not.toBe(saved().worktreeDir!);
    expect(work.builds.map(({ brief }) => contextOf(brief).includes("Hint of the observer (read-only)"))).toEqual([false, true]);
    expect(contextOf(work.builds[1].brief)).toContain(hint.hint);
    expect(work.builds[1].brief.outputPaths).toEqual(["src/a.ts"]);
    expect(events.some((e) => e.startsWith("[GOAL] The observer has a hint for the next repair of group 'a'"))).toBe(true);
    expect(describeOversight(getGoalStatus(dir, GOAL))).toEqual([`  observer on group a: inject_hint — It guesses Hint: ${hint.hint}`]);
  });

  scenario("adaptive: it can stop the goal and say what should change, and an observer without money ends in BUDGET_EXCEEDED", async () => {
    await plannedGoal([group("a")]);
    const plan = fs.readFileSync(planFile(), "utf8");
    const broke = agents({ values: { a: [1] }, observer: () => { throw new SpendLimitReached("no money left"); } });
    expect((await run(broke.handler, { observerMode: "adaptive" })).run).toMatchObject({ status: "BUDGET_EXCEEDED", problemCode: "budget", repairsUsed: 0, problemDetail: expect.stringContaining("no money left") });
    const work = agents({ observer: says({ action: "escalate_human", reason: "The check is wrong", suggestedPlanAdjustment: "Expect 1 instead" }) });
    const res = await run(work.handler, { observerMode: "adaptive" });
    expect(res.run).toMatchObject({ ...waiting, repairsUsed: 0, planRevision: 1 });
    expect(res.run.problemDetail).toMatch(/The check is wrong\..*nothing was changed\): Expect 1 instead/);
    expect(work.builds).toEqual([]);
    expect(fs.readFileSync(planFile(), "utf8")).toBe(plan);
  });

  scenario("every_step: a finished group is looked at too, and resuming goes on with it as it is", async () => {
    await plannedGoal([group("a")]);
    const work = agents({ observer: says({ action: "escalate_human", reason: "Too clever" }) });
    const res = await run(work.handler, { observerMode: "every_step" });
    expect(res.run).toMatchObject({ ...waiting, problemCode: "stalled", problemDetail: expect.stringContaining("Too clever") });
    expect(groupSaved("a").status).toBe("completed");
    expect((await run(noAgents, { observerMode: "every_step" })).run.status).toBe("VERIFIED");
  });

  scenario("a goal without a plan: notes, the same failure, and nothing is lost on the way", async () => {
    initGoalScaffold(dir, { id: GOAL, title: "Part a", goal: "a is 20", outcomes: [{ id: "OUT-A", description: "a is 20", verification_kind: "test", min_tests_executed: 1 }] });
    saveVerificationPlan(dir, GOAL, [{
      outcome_id: "OUT-A", verification_kind: "test", argv: [process.execPath, CHECKER, "a"], test_ids: ["a"], min_tests_executed: 1,
      reporter: { kind: "json-summary", output_path: "report.json" }, pinned_checkers: pinCheckerBlobs(dir, [CHECKER]),
    }]);
    // Begins with the work itself: the stages before it are not what this is about
    initInitiative(dir, { id: `goal-${GOAL}`, title: "Part a" });
    const { context, contextPath } = loadProject(dir, { initiativeId: `goal-${GOAL}` });
    Object.assign(context.stage, { current: "implementation", status: "in_progress" });
    for (const id of ["gate_1_discovery", "gate_2_requirements", "gate_3_spec", "gate_4_plan"]) context.gates[id] = { mode: "auto", status: "approved" };
    context.gates.gate_5_review = { mode: "auto", status: "pending" };
    for (const id of ["explainer", "interviewer", "spec", "planner"]) context.checks[id] = { status: "pass", ran_at: "2026-12-01T00:00:00.000Z" };
    context.tasks = [{ id: "T-01", title: "a is 20", slice_type: "vertical_slice", seam: "a", status: "ready", blocked_by: [], output_paths: ["src/a.ts"], acceptance_criteria: ["a is 20"], spec_refs: ["REQ-01"] }];
    persistContext(dir, context, contextPath);
    commitAll("goal");
    const builds: WorkerBrief[] = [];
    const handler: Handler = (brief) => {
      if (brief.role === "observer") throw new Error("Nobody expected the observer");
      if (brief.role !== "implementer") return pass;
      builds.push(brief);
      write("src/a.ts", source(contextOf(brief).includes("It has to be 20") ? 20 : 1, ` // ${builds.length}`), brief.cwd);
      return pass;
    };
    expect((await run(handler)).run).toMatchObject({ ...waiting, problemCode: "outcome-failed", problemDetail: expect.stringContaining("Repeated identical failure") });
    const built = builds.length;
    steer("It has to be 20");
    expect((await run(handler)).run.status).toBe("VERIFIED");
    expect(builds.length).toBeGreaterThan(built);
  });
});

describe("Merge conflicts", () => {
  const PERSON = " // by a person";
  const RESOLVED = source(22, PERSON);
  const resolver = (content = RESOLVED): Handler => (brief) => {
    write("src/b.ts", content, brief.cwd);
    return pass;
  };
  const refuses: Handler = () => ({ ok: false, summary: "It lost a side", durationMs: 1, issues: [] });

  scenario("between a finished group and the goal's branch: a person by default, agents when allowed, and nothing moves until both agree", async () => {
    await plannedGoal([group("a"), group("b")]);
    let theirs = "";
    const work = agents({
      builder: (_brief, part) => {
        if (part !== "b") return;
        const folder = saved().worktreeDir!;
        write("src/b.ts", source(0, PERSON), folder);
        theirs = commitAll("by hand", folder);
      },
    });
    const first = await run(work.handler, { maxParallelGroups: 2 });
    expect(first.run).toMatchObject({ ...waiting, problemCode: "merge-refused", problemDetail: expect.stringContaining("merge conflict") });
    expect(work.others).toEqual([]);
    const { headSha, branchName, repairsUsed } = groupSaved("b");
    const goalHead = tip();
    expect(isInHistory(theirs, goalHead)).toBe(true);

    const untouched = () => {
      expect([tip(), tip(branchName!)]).toEqual([goalHead, headSha!]);
      expect(git(["worktree", "list"])).not.toContain("goal-conflicts");
    };
    const auto = { autoResolveConflicts: true };
    const rejected = agents({ resolver: resolver(), reviewer: refuses });
    expect((await run(rejected.handler, auto)).run).toMatchObject({ ...waiting, problemCode: "merge-refused", problemDetail: expect.stringContaining("It lost a side") });
    untouched();
    const broke = agents({ resolver: () => { throw new SpendLimitReached("no money left"); } });
    expect((await run(broke.handler, auto)).run).toMatchObject({ status: "BUDGET_EXCEEDED", problemCode: "budget", problemDetail: expect.stringContaining("no money left") });
    untouched();
    expect(groupSaved("b").repairsUsed).toBe(repairsUsed + 2);

    const agreed = agents({ resolver: resolver() });
    const done = await run(agreed.handler, auto);
    expect(done.run).toMatchObject({ status: "VERIFIED", problemCode: null });
    expect([agreed.calls("conflict_resolution"), agreed.calls("conflict_review")]).toEqual([1, 1]);
    expect(agreed.others[0].outputPaths).toEqual(["src/b.ts"]);
    expect(groupSaved("b")).toMatchObject({ status: "completed", repairsUsed: repairsUsed + 3 });
    expect(parents(groupSaved("b").integratedSha!)).toBe(`${goalHead} ${headSha}`);
    expect(git(["show", `goal/${GOAL}:src/b.ts`])).toBe(RESOLVED.trim());
    expect(done.proofs.map((p) => [p.outcomeId, p.verdict])).toEqual([["OUT-A", "PASS"], ["OUT-B", "PASS"]]);
  });

  scenario("with a base branch that moved: verified again on a commit with both parents, within the repairs of the goal", async () => {
    await plannedGoal([group("b")], { auto_resolve_conflicts: true, max_task_repairs: 1, max_base_refreshes: 1 });
    expect((await run(agents().handler)).run.status).toBe("VERIFIED");
    approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: "gate_6_promote", actor: "lead" });
    const candidate = tip();
    write("src/b.ts", source(0, PERSON));
    const base = commitAll("by hand");
    expect((await run(noAgents, { autoResolveConflicts: false })).run).toMatchObject({ ...waiting, problemCode: "merge-refused", repairsUsed: 0, baseRefreshesUsed: 0 });
    expect(tip()).toBe(candidate);

    const work = agents({ resolver: resolver() });
    const res = await run(work.handler);
    // Nobody has approved this candidate
    expect(res.run).toMatchObject({ status: "VERIFIED", repairsUsed: 1, baseRefreshesUsed: 1, baseSha: base, candidateSha: tip(), refreshIntentJson: null });
    expect(parents(tip())).toBe(`${candidate} ${base}`);
    expect(git(["status", "--porcelain"], res.run.worktreeDir!)).toBe("");

    write("src/b.ts", source(0, " // once more"));
    commitAll("by hand");
    expect((await run(noAgents, { maxBaseRefreshes: 2 })).run).toMatchObject({ ...waiting, problemCode: "merge-refused", repairsUsed: 1 });
  });

  scenario("nobody is asked when the reviewer is of the same vendor, and no repair is used", async () => {
    await plannedGoal([group("b")], { auto_resolve_conflicts: true, max_base_refreshes: 1 });
    expect((await run(agents().handler)).run.status).toBe("VERIFIED");
    write("src/b.ts", source(0, PERSON));
    commitAll("by hand");
    const live = (id: "claude-cli") => ({ id, dispatch: async () => { throw new Error("An agent was started"); } });
    const res = await run(noAgents, { roleDriverInstances: { implementer: live("claude-cli"), code_reviewer: live("claude-cli") }, model: { all: "claude-opus-5-5" } });
    expect(res.run).toMatchObject({ ...waiting, problemCode: "merge-refused", repairsUsed: 0, problemDetail: expect.stringContaining("same vendor") });
  });

  const isInHistory = (sha: string, ref: string) => runCommand(["git", "merge-base", "--is-ancestor", sha, ref], { cwd: dir }).exitCode === 0;
});

// --- A pull request for each group --------------------------------------------------------------------------------

const origin = () => path.join(sandbox, "origin.git");
interface FakePr {
  number: number; state: "OPEN" | "MERGED"; url: string; headRefName: string; headRefOid: string; baseRefName: string; baseRefOid: string; isDraft: boolean;
  mergeCommit: { oid: string } | null; headRepository: { name: string }; headRepositoryOwner: { login: string };
}
function provider() {
  const prs: FakePr[] = [];
  const bare = (branch: string) => git(["--git-dir", origin(), "rev-parse", `refs/heads/${branch}`], sandbox);
  const live = (pr: FakePr) => (pr.state === "OPEN" ? Object.assign(pr, { headRefOid: bare(pr.headRefName) }) : pr);
  const answer = (value: unknown) => ({ exitCode: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
  const runCmd: DeliveryCommandRunner = (argv, options) => {
    if (argv[0] === "git") return runCommand(argv, options);
    const flag = (name: string) => argv[argv.indexOf(name) + 1];
    if (argv[2] === "list") return answer(prs.filter((p) => p.headRefName === flag("--head")).map(live));
    if (argv[2] === "view") return answer(live(prs.find((p) => String(p.number) === argv[3])!));
    const number = 77 + prs.length;
    prs.push({
      number, state: "OPEN", url: `https://github.com/acme/repo/pull/${number}`, headRefName: flag("--head"), headRefOid: bare(flag("--head")), baseRefName: flag("--base"), baseRefOid: "0".repeat(40),
      isDraft: argv.includes("--draft"), mergeCommit: null, headRepository: { name: "repo" }, headRepositoryOwner: { login: "acme" },
    });
    return answer(`${prs.at(-1)!.url}\n`);
  };
  /** As the button of the provider does it, after somebody else has changed `src/b.ts` on the base branch. */
  const squash = (pr: FakePr, content: string) => {
    const clone = path.join(sandbox, "clone");
    git(["clone", "-q", origin(), clone], sandbox);
    write("src/b.ts", content, clone);
    commitAll("by hand", clone);
    git(["merge", "-q", "--squash", live(pr).headRefOid], clone);
    const oid = commitAll("squash", clone);
    git(["push", "-q", "origin", "HEAD"], clone);
    Object.assign(pr, { state: "MERGED", mergeCommit: { oid } });
  };
  return { prs, runCmd, squash };
}

describe("A pull request for each group", () => {
  const modeA = { delivery_mode: "mode_a_prs" } as const;

  scenario("a stacked group whose lines were changed on the base branch is resolved, verified and approved again", async () => {
    const server = provider();
    const deliver = { deliveryRunCmd: server.runCmd };
    await plannedGoal([group("a"), group("b", { depends_on: [{ from: "a", reason: "artifact", ref: "src/a.ts" }] })], {}, modeA, deliver);
    steer("Only one line");
    const work = agents();
    await run(work.handler, deliver);
    // The first group that is built gets it, and is alone here
    expect(work.builds.map(({ part, brief }) => [part, contextOf(brief).includes("Only one line")])).toEqual([["a", true], ["b", false]]);
    approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: OPEN_PR_GATE_ID, groupId: "a", actor: "lead", ...deliver });
    await run(noAgents, deliver);
    server.squash(server.prs[0], source(0, " // by a person"));

    const candidate = groupSaved("b").candidateSha!;
    const conflict = await run(noAgents, deliver);
    expect(conflict.run).toMatchObject({ ...waiting, problemCode: "merge-refused", problemDetail: expect.stringContaining("cannot be merged into it") });
    const auto = { ...deliver, autoResolveConflicts: true };
    const broke = await run(agents({ resolver: () => { throw new SpendLimitReached("no money left"); } }).handler, auto);
    expect(broke.run).toMatchObject({ status: "BUDGET_EXCEEDED", problemCode: "budget" });
    expect(groupSaved("b")).toMatchObject({ candidateSha: candidate, headSha: candidate, baseRefreshesUsed: 0 });
    expect(tip(groupSaved("b").deliveryBranchName!)).toBe(candidate);

    const resolving = agents({
      resolver: (brief) => {
        write("src/b.ts", source(22, " // by a person"), brief.cwd);
        return pass;
      },
    });
    const res = await run(resolving.handler, auto);
    const b = groupSaved("b");
    expect([resolving.calls("conflict_resolution"), resolving.calls("conflict_review")]).toEqual([1, 1]);
    expect(parents(b.candidateSha!)).toBe(`${candidate} ${git(["rev-parse", "origin/main"])}`);
    expect(b).toMatchObject({ deliveryPhase: "verified_ready", baseRefreshesUsed: 1, repairsUsed: 2, refreshIntentJson: null });
    expect(res.run.problemDetail).toContain("--gate gate_open_pr --group b");
    expect(server.prs).toHaveLength(1);
  });

  scenario("the same failure stops the group and counts no repair for that; a note lets it go on", async () => {
    const deliver = { deliveryRunCmd: provider().runCmd };
    await plannedGoal([group("a")], {}, modeA, deliver);
    const work = agents({ values: { a: [1, 1, 20] } });
    const stuck = await run(work.handler, deliver);
    expect(stuck.run).toMatchObject({ ...waiting, problemCode: "outcome-failed", problemDetail: expect.stringContaining("Repeated identical failure") });
    expect(groupSaved("a")).toMatchObject({ repairsUsed: 1, deliveryProblemCode: "OUTCOME_FAILED" });
    expect((await run(noAgents, deliver)).run.problemCode).toBe("outcome-failed");
    expect(groupSaved("a").repairsUsed).toBe(1);

    steer("It has to be 20", "a");
    await run(work.handler, deliver);
    expect(groupSaved("a")).toMatchObject({ deliveryPhase: "verified_ready", repairsUsed: 2 });
    const repairs = work.builds.filter(({ brief }) => isRepair(brief));
    expect(repairs.map(({ brief }) => contextOf(brief).includes("It has to be 20 (lead)"))).toEqual([false, true]);
    expect(work.others).toEqual([]);
  });

  scenario("adaptive: a hint reaches the repair of the group, and an observer without money is no crash", async () => {
    const deliver = { deliveryRunCmd: provider().runCmd, observerMode: "adaptive" as const };
    await plannedGoal([group("a")], {}, modeA, deliver);
    const broke = agents({ values: { a: [1] }, observer: () => { throw new SpendLimitReached("no money left"); } });
    expect((await run(broke.handler, deliver)).run).toMatchObject({ status: "BUDGET_EXCEEDED", problemCode: "budget" });
    const work = agents({ observer: says({ action: "inject_hint", reason: "It guesses", hint: "Read the outcome" }) });
    await run(work.handler, deliver);
    expect(groupSaved("a")).toMatchObject({ deliveryPhase: "verified_ready", repairsUsed: 1 });
    expect(contextOf(work.builds[0].brief)).toContain("Read the outcome");
  });
});

describe("The baseline of a check with a service", () => {
  scenario("a service that nobody has built yet is red; one that is too slow, or needs a tool that is not there, gives no verdict", async () => {
    const spec = validateGoalSpec({ id: GOAL, title: "T", goal: "G", expected_outcomes: [{ id: "OUT-1", description: "It answers", verification_kind: "command" }] });
    const specSha = computeGoalSpecSha(spec);
    const probe = async (start_argv: string[]) => {
      const verificationPlan = validateVerificationPlan({
        goal_id: GOAL, bindings: [{ outcome_id: "OUT-1", verification_kind: "command", argv: ["true"], service_harness: { start_argv, readiness_tcp_port: true, ready_timeout_ms: 500 } }],
      }, spec, specSha);
      return (await probeDraftBaselineOnBase({ rootDir: dir, spec, specSha, verificationPlan, baseSha: git(["rev-parse", "HEAD"]) })).results[0];
    };
    expect(await probe(["bun", "src/server.ts"])).toMatchObject({ classification: "red_as_expected", detail: expect.stringContaining("before it was ready") });
    expect(await probe(["./bin/server"])).toMatchObject({ classification: "red_as_expected" });
    expect(await probe(["sleep", "30"])).toMatchObject({ classification: "broken_baseline", detail: expect.stringContaining("not ready after 500 ms") });
    expect(await probe(["no-such-program-xyz"])).toMatchObject({ classification: "broken_baseline" });
  });
});
