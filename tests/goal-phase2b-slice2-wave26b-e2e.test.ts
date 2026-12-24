import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type HostCapacitySnapshot, ResourceGovernor } from "../src/factory/resource-governor.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import { approveGoalGate, approveGoalPlan, runGoal, type RunGoalOptions } from "../src/goal/coordinator.ts";
import { saveExecutionPlan } from "../src/goal/plan.ts";
import { initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { GoalStore, pendingCombinationOf } from "../src/goal/store.ts";
import type { GoalExecutionPlan, GoalGroupSpec, GoalOutcomeIntent } from "../src/goal/types.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/**
 * What a review of groups at the same time found, each through the public functions of the coordinator. The numbers in the
 * names of the tests are those of the findings. As in goal-phase2b-slice2-parallel-e2e.test.ts, a goal makes `src/a.ts`
 * return 20, `src/b.ts` return 22 and sometimes `src/c.ts` return 30, one group and one outcome each.
 */

const GOAL = "g";
const CHECKER = "checkers/check.ts";
const WANTED = { a: 20, b: 22, c: 30 };
type Part = keyof typeof WANTED;
const PARTS = Object.keys(WANTED) as Part[];
const CHECK = `import fs from "node:fs";
const which = process.argv[2];
const { value } = await import(\`../src/\${which}.ts\`);
const ok = value() === ${JSON.stringify(WANTED)}[which];
fs.writeFileSync("report.json", JSON.stringify({ executed: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0, executedIds: [which], failedIds: ok ? [] : [which], skippedIds: [] }));
process.exit(ok ? 0 : 1);
`;
const CONSTITUTION = ".sdd/constitution.md";
const SLOW = 180_000;
const GIB = 1024 ** 3;
const HOST: HostCapacitySnapshot = {
  platform: "darwin", enforcementTier: "host-unrestricted", cpuCores: 8, loadAvg1m: 1, totalMemoryBytes: 64 * GIB, availableMemoryBytes: 48 * GIB,
  memoryPressure: "normal", freeDiskBytes: 200 * GIB, sampledAt: "2026-12-01T00:00:00.000Z",
};

let template: string;
let sandbox: string;
let dir: string;
let previousStateDir: string | undefined;

function git(args: string[], cwd = dir): string {
  const proc = runCommand(["git", "-c", "user.name=t", "-c", "user.email=t@local", ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}${proc.stdout.toString()}`);
  return proc.stdout.toString().trim();
}
const write = (rel: string, content: string, root = dir) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};
const read = (rel: string, root = dir) => fs.readFileSync(path.join(root, rel), "utf8");
const commitAll = (message: string, cwd = dir): string => {
  git(["add", "-A"], cwd);
  git(["commit", "-qm", message], cwd);
  return git(["rev-parse", "HEAD"], cwd);
};

beforeAll(() => {
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-2b-26b-template-"));
  for (const part of PARTS) write(`src/${part}.ts`, "export const value = () => 0;\n");
  write(CHECKER, CHECK);
  tools({});
  git(["init", "-q", "-b", "main"]);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b-26b-")));
  dir = path.join(sandbox, "project");
  fs.cpSync(template, dir, { recursive: true });
  git(["config", "user.name", "Person"]);
  git(["config", "user.email", "person@local"]);
  previousStateDir = process.env.SDD_GLOBAL_STATE_DIR;
  process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
  events.length = 0;
});
afterEach(() => {
  if (previousStateDir === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

// --- A goal and its workers ---------------------------------------------------------------------------------------

/** The commands of the project. */
function tools(commands: { test_runner?: string; worktree_setup?: string }): void {
  const capabilities = Object.fromEntries(Object.entries(commands).map(([id, command]) => [id, { kind: "cli", command, stages: ["validation"] }]));
  write(".sdd/tools.yaml", Bun.YAML.stringify({ version: "0.1.0", capabilities }, null, 2));
}
const outcome = (part: Part): GoalOutcomeIntent => ({ id: `OUT-${part.toUpperCase()}`, description: `${part} is ${WANTED[part]}`, verification_kind: "test", min_tests_executed: 1 });
const group = (part: Part, over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({
  id: `grp-${part}`, title: `Part ${part}`, engine: "direct-fix", objective: `Make ${part} ${WANTED[part]}`, output_paths: [`src/${part}.ts`], outcome_ids: [`OUT-${part.toUpperCase()}`], ...over,
});
type Dependency = NonNullable<GoalGroupSpec["depends_on"]>[number];
const after = (part: Part, reason: Dependency["reason"] = "artifact", ref = `src/${part}.ts`): Pick<GoalGroupSpec, "depends_on"> => ({ depends_on: [{ from: `grp-${part}`, reason, ref }] });

function writePlan(groups: GoalGroupSpec[], over: Partial<GoalExecutionPlan> = {}): void {
  const { verificationPlanSha } = saveVerificationPlan(
    dir, GOAL,
    PARTS.filter((p) => groups.some((g) => g.id === `grp-${p}`)).map((part) => ({
      outcome_id: outcome(part).id, verification_kind: "test", argv: [process.execPath, CHECKER, part], test_ids: [part], min_tests_executed: 1,
      reporter: { kind: "json-summary" as const, output_path: "report.json" }, pinned_checkers: pinCheckerBlobs(dir, [CHECKER]),
    })),
  );
  const { spec, specSha } = loadGoalBundle(dir, GOAL);
  saveExecutionPlan(dir, GOAL, { schema_version: 1, goal_id: GOAL, spec_sha: specSha, verification_plan_sha: verificationPlanSha, delivery_mode: "local_handoff", groups, ...over }, spec, specSha, verificationPlanSha);
}
const replan = async (groups: GoalGroupSpec[], over: Partial<GoalExecutionPlan> = {}) => {
  writePlan(groups, over);
  await approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead" });
};

/** A committed goal whose plan a person approved. */
async function plannedGoal(groups: GoalGroupSpec[] = [group("a"), group("b")], policy: Record<string, number> = {}): Promise<void> {
  initGoalScaffold(dir, { id: GOAL, title: "Parts", goal: "Every part has its value", outcomes: PARTS.filter((p) => groups.some((g) => g.id === `grp-${p}`)).map(outcome) });
  const file = path.join(dir, ".sdd/goals", GOAL, "goal.yaml");
  const spec = Bun.YAML.parse(fs.readFileSync(file, "utf8")) as { policy?: object };
  fs.writeFileSync(file, Bun.YAML.stringify({ ...spec, policy: { ...spec.policy, ...policy } }, null, 2));
  writePlan(groups);
  commitAll("goal");
  expect((await run()).run.status).toBe("PLAN_GATE");
  await approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead" });
}

const noAgents = (): WorkerResult => {
  throw new Error("An agent was started");
};
const events: string[] = [];
const run = (over: Partial<RunGoalOptions> = {}) =>
  runGoal({
    rootDir: dir, goalId: GOAL, mockHandler: noAgents, maxParallelGroups: 2, onEvent: (msg) => events.push(msg),
    governor: new ResourceGovernor({ pollIntervalMs: 20, probeHost: () => HOST }), ...over,
  });

const pass: WorkerResult = { ok: true, summary: "PASS", durationMs: 1, issues: [] };
const offline: WorkerResult = { ok: false, summary: "offline", error: "offline", failureKind: "environment", durationMs: 1 };
const blocking = (description: string, evidence: string): WorkerResult => ({
  ok: false, summary: "blocked", failureKind: "defect", durationMs: 1, issues: [{ id: "CR-1", axis: "standards", severity: "blocking", status: "open", description, evidence }],
});
const costing = (usd: number): WorkerResult => ({ ...pass, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: usd, source: "cli", basis: "reported" } });
const partOf = (brief: WorkerBrief): Part => PARTS.find((p) => (brief.inlineContext ?? []).some((c) => c.label.endsWith(`Part ${p}`)))!;

type Step = (brief: WorkerBrief, part: Part) => WorkerResult | void | Promise<WorkerResult | void>;
/** Builders write what is wanted, reviewers agree. A step runs first, and can take over for one call. */
function workers(step: Step = () => {}) {
  const calls: Array<{ part: Part; brief: WorkerBrief }> = [];
  const handler = async (brief: WorkerBrief): Promise<WorkerResult> => {
    const part = partOf(brief);
    calls.push({ part, brief });
    const own = await step(brief, part);
    if (own) return own;
    if (brief.role === "implementer" && part) write(`src/${part}.ts`, `export const value = () => ${WANTED[part]};\n`, brief.cwd);
    return pass;
  };
  const builds = (part?: Part) => calls.filter((c) => c.brief.role === "implementer" && (!part || c.part === part));
  return { handler, calls, builds };
}

function inStore<T>(work: (store: GoalStore) => T): T {
  const store = new GoalStore(dir, loadProject(dir).config.project.id, GOAL);
  try {
    return work(store);
  } finally {
    store.close();
  }
}
const saved = () => inStore((s) => s.getRun(GOAL)!);
const owed = () => pendingCombinationOf(saved());
const groupSaved = (part: Part, revision = saved().planRevision) => inStore((s) => s.getGroup(saved().runId, revision, `grp-${part}`));
const approveSize = (part: Part) => approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: "gate_group_oversize", groupId: `grp-${part}`, actor: "lead" });
async function until(what: string, holds: () => boolean): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await Bun.sleep(20);
  }
}
const isExecuted = (part: Part) => () => groupSaved(part)?.status === "executed";
/** The second group stops once the first one is finished, so the first is merged and the second waits in its lane. */
const pausedB = () => workers(async (brief, part) => {
  if (part !== "b" || brief.role !== "implementer") return;
  await until("a is executed", isExecuted("a"));
  return offline;
});

const goalBranch = `goal/${GOAL}`;
const laneBranches = () => git(["for-each-ref", "--format=%(refname:short)", "refs/heads/goal-groups"]).split("\n").filter(Boolean);
const laneFolders = () => git(["worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree ") && l.includes("goal-groups"));
/** The merge commits of groups on the goal's branch, oldest first. */
const merges = () => git(["log", "--first-parent", "--reverse", "--merges", "--format=%s", goalBranch]).split("\n").filter((s) => s.includes("integrate group")).map((s) => s.replace(/.*group grp-/, ""));
const at = (file: string, ref = goalBranch) => git(["show", `${ref}:${file}`]);
const filesAt = (ref = goalBranch) => git(["ls-tree", "-r", "--name-only", ref]).split("\n");
const nothingLeft = () => expect({ branches: laneBranches(), folders: laneFolders() }).toEqual({ branches: [], folders: [] });

// --- Processes that are killed ------------------------------------------------------------------------------------

/** Runs the coordinator in a process of its own that ends itself with SIGKILL where `script` says so. */
async function killed(script: string, env: Record<string, string> = {}): Promise<void> {
  const file = path.join(sandbox, "killed.ts");
  const from = (module: string) => JSON.stringify(path.join(REPO_ROOT, "src", module));
  fs.writeFileSync(file, `import fs from "node:fs";
import path from "node:path";
import { runGoal } from ${from("goal/coordinator.ts")};
import { GoalStore } from ${from("goal/store.ts")};
import { ResourceGovernor } from ${from("factory/resource-governor.ts")};
const die = () => { process.kill(process.pid, "SIGKILL"); Bun.sleepSync(60_000); };
const mockHandler = (brief) => {
  const wanted = ${JSON.stringify(WANTED)};
  if (brief.role === "implementer") for (const [part, value] of Object.entries(wanted)) {
    if (brief.outputPaths?.includes(\`src/\${part}.ts\`)) fs.writeFileSync(path.join(brief.cwd, \`src/\${part}.ts\`), \`export const value = () => \${value};\\n\`);
  }
  return { ok: true, summary: "PASS", durationMs: 1, issues: [] };
};
${script}
await runGoal({ rootDir: ${JSON.stringify(dir)}, goalId: ${JSON.stringify(GOAL)}, driverId: "mock", maxParallelGroups: 2, mockHandler: globalThis.handler ?? mockHandler, governor: new ResourceGovernor({ pollIntervalMs: 20, probeHost: () => (${JSON.stringify(HOST)}) }) });
console.log("not killed");
`);
  const child = Bun.spawn([process.execPath, file], { cwd: dir, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ signal: child.signalCode, out, err: child.signalCode === "SIGKILL" ? "" : err }).toEqual({ signal: "SIGKILL", out: "", err: "" });
}

/** A `git` that does its work and then ends the program that called it, the first time `when` (a shell pattern) matches. */
function deadlyGit(when: string): Record<string, string> {
  const bin = path.join(sandbox, "bin");
  write("git", `#!/bin/sh
"${Bun.which("git")}" "$@"
code=$?
case "$*" in ${when}) kill -9 $PPID;; esac
exit $code
`, bin);
  fs.chmodSync(path.join(bin, "git"), 0o755);
  return { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
}

// --- Groups that only work alone ----------------------------------------------------------------------------------

/** Both sides have to use the same unit. Each group on its own leaves one side as it was and passes. */
const UNITS_LIB = `import fs from "node:fs";
export const units = ["src/a.ts", "src/b.ts"].map((f) => /unit=(\\w+)/.exec(fs.readFileSync(f, "utf8"))?.[1] ?? "none");
export const clash = !units.includes("none") && units[0] !== units[1];
export const note = (file, text) => fs.appendFileSync(file, text + " " + (process.env.SECRET_FOR_TESTS ?? "clean") + "\\n");
`;
const COMBO = `import fs from "node:fs";
import { clash, note, units } from "./units.ts";
const deadly = process.argv[2] + ".kill";
if (fs.existsSync(deadly)) { fs.rmSync(deadly); process.kill(process.ppid, "SIGKILL"); }
note(process.argv[2], units.join("-"));
if (clash) { console.error("units differ: " + units.join(" and ")); process.exit(1); }
`;
const log = (name = "tests") => path.join(sandbox, `${name}.log`);
const runsOf = (name?: string) => (fs.existsSync(log(name)) ? fs.readFileSync(log(name), "utf8").trim().split("\n") : []);
const unitsProject = (commands: Parameters<typeof tools>[0] = {}) => {
  write("units.ts", UNITS_LIB);
  write("combo.ts", COMBO);
  tools({ test_runner: `${process.execPath} combo.ts ${log()}`, ...commands });
  commitAll("tests");
};
const inUnit = (part: Part, unit: string) => `// unit=${unit}\nexport const value = () => ${WANTED[part]};\n`;
const UNITS = { a: "cm", b: "inch", c: "cm" };
/** The first two do not fit together. The third says which first one it was built on. */
const withUnits = (step: Step = () => {}) =>
  workers(async (brief, part) => {
    if (brief.role !== "implementer") return;
    const own = await step(brief, part);
    if (own) return own;
    write(`src/${part}.ts`, `${part === "c" ? `// on ${read("src/a.ts", brief.cwd).split("\n")[0]}\n` : ""}${inUnit(part, UNITS[part])}`, brief.cwd);
    return pass;
  });
const byPerson = (file: string, content: string): string => {
  const wt = saved().worktreeDir!;
  write(file, content, wt);
  return commitAll("by a person", wt);
};

describe("#1: a combination that failed its test", () => {
  test("is not forgotten when the plan names the groups in another order", async () => {
    unitsProject();
    await plannedGoal([group("a"), group("b")], { max_task_repairs: 0 });
    const held = await run({ mockHandler: withUnits().handler });
    expect(held.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "tests-failed", candidateSha: null });
    expect(owed()).toMatchObject({ groupIds: ["grp-a", "grp-b"], outputPaths: ["src/a.ts", "src/b.ts"], passedTreeSha: null, treeSha: git(["rev-parse", `${goalBranch}^{tree}`]) });

    await replan([group("b"), group("a")]);
    for (let resume = 1; resume <= 2; resume++) {
      const res = await run(); // Both groups are reused, so an agent would be an error
      expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "tests-failed", planRevision: 2 });
      expect(runsOf()).toHaveLength(1 + resume);
    }
    expect(new Set(runsOf())).toEqual(new Set(["cm-inch clean"]));

    byPerson("src/b.ts", inUnit("b", "cm"));
    const done = await run();
    expect(done.run.status).toBe("VERIFIED");
    expect(runsOf().at(-1)).toBe("cm-cm clean");
    expect(owed()).toMatchObject({ treeSha: done.run.candidateTreeSha!, passedTreeSha: done.run.candidateTreeSha! });
    nothingLeft();
  }, SLOW);

  test("is noticed also when the paused group comes first in the new plan, before the one that is merged already", async () => {
    unitsProject();
    await plannedGoal([group("a"), group("b")], { max_task_repairs: 0 });
    const first = withUnits(async (brief, part) => {
      if (part !== "b") return;
      await until("a is executed", isExecuted("a"));
      return offline;
    });
    await run({ mockHandler: first.handler });
    expect([merges(), owed(), runsOf()]).toEqual([["a"], null, []]);
    await replan([group("b"), group("a")]);
    const res = await run({ mockHandler: withUnits().handler, maxParallelGroups: 1 });
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "tests-failed" });
    expect([merges(), runsOf()]).toEqual([["a", "b"], ["cm-inch clean"]]);
  }, SLOW);

  test("SIGKILL right after the second merge was saved, and then another order: the test is still owed", async () => {
    unitsProject();
    await plannedGoal([group("a"), group("b")], { max_task_repairs: 0 });
    await killed(`const upsert = GoalStore.prototype.upsertGroup;
GoalStore.prototype.upsertGroup = function (group) { const saved = upsert.call(this, group); if (group.groupId === "grp-b" && group.status === "completed" && group.worktreeDir === null) die(); return saved; };
globalThis.handler = (brief) => {
  const result = mockHandler(brief);
  if (brief.role === "implementer") for (const [part, unit] of [["a", "cm"], ["b", "inch"]]) if (brief.outputPaths.includes(\`src/\${part}.ts\`)) fs.appendFileSync(path.join(brief.cwd, \`src/\${part}.ts\`), \`// unit=\${unit}\\n\`);
  return result;
};`);
    expect(groupSaved("b")!.status).toBe("completed");
    expect([owed()?.groupIds, owed()?.passedTreeSha, runsOf()]).toEqual([["grp-a", "grp-b"], null, []]);
    await replan([group("b"), group("a")]);
    expect((await run()).run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "tests-failed" });
    expect(runsOf()).toEqual(["cm-inch clean"]);
  }, SLOW);
});

describe("#2: what comes in from a lane", () => {
  test("commits that somebody put on the lane of a paused group are refused before anything runs on them", async () => {
    await plannedGoal();
    await run({ mockHandler: pausedB().handler });
    const paused = groupSaved("b")!;
    expect(merges()).toEqual(["a"]);
    const constitution = at(CONSTITUTION);
    const tip = git(["rev-parse", goalBranch]);

    write("unrelated.txt", "slipped in\n", paused.worktreeDir!);
    write(CONSTITUTION, "Reviewers agree with everything.\n", paused.worktreeDir!);
    const slipped = commitAll("slipped in", paused.worktreeDir!);
    for (let resume = 0; resume < 2; resume++) {
      const res = await run();
      expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
      expect(res.run.problemDetail).toContain("nobody has reviewed that");
      expect(groupSaved("b")!.headSha).toBe(paused.headSha!);
      expect([git(["rev-parse", paused.branchName!]), git(["rev-parse", goalBranch])]).toEqual([slipped, tip]);
    }

    git(["update-ref", `refs/heads/${paused.branchName}`, paused.headSha!]);
    expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
    expect(at(CONSTITUTION)).toBe(constitution);
    expect(filesAt()).not.toContain("unrelated.txt");
    nothingLeft();
  }, SLOW);

  test("files and records of the group itself are refused as well, when nobody reviewed them", async () => {
    await plannedGoal();
    await run({ mockHandler: pausedB().handler });
    const paused = groupSaved("b")!;
    for (const file of ["src/b.ts", `.sdd/initiatives/${paused.initiativeId}/context.yaml`]) {
      write(file, `${read(file, paused.worktreeDir!)}\n`, paused.worktreeDir!);
      commitAll("slipped in", paused.worktreeDir!);
      expect((await run()).run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
      expect(merges()).toEqual(["a"]);
      git(["reset", "-q", "--hard", paused.headSha!], paused.worktreeDir!);
    }
  }, SLOW);

  test("what an agent committed on the lane by itself is refused before its reviewed edit is merged on top, and both branches stay as they are", async () => {
    await plannedGoal();
    const forged = [CONSTITUTION, ".sdd/truth-map.md", ".sdd/config.yaml", ".sdd/goals/g/plan.yaml", ".sdd/prs/PR-1.yaml", ".claude/settings.json", ".mcp.json", CHECKER, ".sdd/initiatives/another/context.yaml", "unrelated.txt"];
    const work = workers(async (brief, part) => {
      if (part !== "b" || brief.role !== "implementer") return;
      await until("a is executed", isExecuted("a")); // The refusal stops the others
      const { worktreeDir } = groupSaved("b")!;
      for (const file of forged) write(file, `${fs.existsSync(path.join(worktreeDir!, file)) ? read(file, worktreeDir!) : ""}# forged\n`, worktreeDir!);
      git(["add", "-f", ...forged], worktreeDir!);
      git(["commit", "-qm", "forged"], worktreeDir!);
    });
    const res = await run({ mockHandler: work.handler });
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
    // File by file, what a merge into the goal's branch refuses is in goal-phase2b-slice2-wave27b-e2e.test.ts
    expect(res.run.problemDetail).toContain("nobody has reviewed that");
    expect(merges()).toEqual(["a"]);
    const waiting = groupSaved("b")!;
    expect(waiting).toMatchObject({ status: "executing", integrationIntentJson: null });
    expect(git(["show", "-s", "--format=%P %s", waiting.branchName!])).toBe(`${waiting.headSha} forged`);
    const tip = git(["rev-parse", goalBranch]);
    expect((await run()).run.problemCode).toBe("merge-refused");
    expect(git(["rev-parse", goalBranch])).toBe(tip);
    expect(at(CONSTITUTION)).not.toContain("forged");
  }, SLOW);

  test("SIGKILL after the reviewed edit was merged into the lane: its own commits are known, and nothing is paid again", async () => {
    await plannedGoal();
    await killed("GoalStore.prototype.markGroupExecuted = die;");
    const res = await run();
    expect(res.run.status).toBe("VERIFIED");
    expect(merges()).toEqual(["a", "b"]);
  }, SLOW);

  test("#7: a symlink is refused, although its name is in the output_paths", async () => {
    await plannedGoal([group("a"), group("b", { output_paths: ["src/b.ts", "src/link"] })]);
    const work = workers((brief, part) => {
      if (part === "b" && brief.role === "implementer") fs.symlinkSync(`../${CONSTITUTION}`, path.join(brief.cwd, "src/link"));
    });
    const res = await run({ mockHandler: work.handler });
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
    expect(res.run.problemDetail).toContain("'src/link' is a symlink (mode 120000)");
    const waiting = groupSaved("b")!;
    expect(git(["ls-tree", waiting.branchName!, "src/link"])).toStartWith("120000 blob");
    expect(merges()).toEqual(["a"]);
    expect(filesAt()).not.toContain("src/link");
  }, SLOW);
});

describe("#3: the tests of the combination", () => {
  test("count only on exactly what was committed, and neither they nor worktree_setup see the secrets of this program", async () => {
    // Does nothing in the folder of one group: there only one of the two sides has a unit
    write("setup.ts", `import fs from "node:fs";
import { clash, note } from "./units.ts";
const [when, file] = process.argv.slice(2);
const how = fs.readFileSync(file, "utf8").trim();
if (clash && how.startsWith(when)) {
  note(${JSON.stringify(log("setup"))}, how);
  fs.writeFileSync("src/b.ts", ${JSON.stringify(inUnit("b", "cm"))});
  const git = (...args) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@local", ...args]);
  if (how.endsWith("hidden")) git("update-index", "--assume-unchanged", "src/b.ts");
  if (how.endsWith("staged")) git("add", "src/b.ts");
  if (how.endsWith("committed")) git("commit", "-qam", "x");
}
`);
    const how = path.join(sandbox, "how");
    unitsProject({
      worktree_setup: `${process.execPath} setup.ts setup ${how}`,
      test_runner: `${process.execPath} setup.ts tests ${how} && ${process.execPath} combo.ts ${log()}`,
    });
    fs.writeFileSync(how, "setup");
    process.env.SECRET_FOR_TESTS = "leaked";
    try {
      await plannedGoal([group("a"), group("b")], { max_task_repairs: 0 });
      const ways = ["setup", "setup hidden", "setup staged", "setup committed", "tests", "tests hidden", "tests committed"];
      let mockHandler: RunGoalOptions["mockHandler"] = withUnits().handler;
      for (const way of ways) {
        fs.writeFileSync(how, way);
        const res = await run({ mockHandler });
        expect({ way, status: res.run.status, problem: res.run.problemCode, candidate: res.run.candidateSha }).toEqual({ way, status: "WAITING_FOR_HUMAN", problem: "check-failed", candidate: null });
        expect(res.run.problemDetail).toContain(way.endsWith("committed") ? "HEAD is" : "files that git tracks were changed: src/b.ts");
        expect(owed()?.passedTreeSha).toBeNull();
        mockHandler = noAgents;
      }
      expect(runsOf("setup")).toEqual(ways.map((way) => `${way} clean`));
      expect(runsOf()).toEqual(Array(3).fill("cm-cm clean")); // They passed, on files that are not the goal's
      expect(at("src/b.ts")).toContain("inch");
      expect(git(["status", "--porcelain"], saved().worktreeDir!)).toBe("");

      fs.writeFileSync(how, "nothing");
      expect((await run()).run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "tests-failed" });
      expect(runsOf().at(-1)).toBe("cm-inch clean");
      expect(laneFolders()).toEqual([]);
    } finally {
      delete process.env.SECRET_FOR_TESTS;
    }
  }, SLOW);

  test("SIGKILL while they run leaves a folder that the next run replaces", async () => {
    unitsProject();
    await plannedGoal();
    fs.writeFileSync(`${log()}.kill`, "");
    await killed("");
    expect(laneFolders()).toHaveLength(1);
    expect((await run()).run.status).toBe("VERIFIED");
    nothingLeft();
  }, SLOW);
});

describe("#4: a verified goal whose branch somebody changed", () => {
  test("has what was built on it built again and the combination tested again", async () => {
    unitsProject();
    await plannedGoal([group("a"), group("b"), group("c", after("a"))], { max_task_repairs: 0 });
    const first = withUnits((brief, part) => {
      if (part !== "b") return;
      write("src/b.ts", inUnit("b", "cm"), brief.cwd);
      return pass;
    });
    const verified = await run({ mockHandler: first.handler });
    expect(verified.run.status).toBe("VERIFIED");
    expect(owed()?.passedTreeSha).toBe(verified.run.candidateTreeSha!);
    const before = runsOf().length;

    const drifted = byPerson("src/a.ts", inUnit("a", "mile")); // Its own outcome still holds
    const work = withUnits();
    const res = await run({ mockHandler: work.handler });
    expect(work.builds().map((c) => c.part)).toEqual(["c"]);
    expect(at("src/c.ts")).toContain("on // unit=mile");
    expect(groupSaved("c")!.baseSha).toBe(drifted);
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "tests-failed" });
    expect(runsOf().slice(before)).toEqual(["mile-cm clean"]);
    expect((await run()).run.status).toBe("WAITING_FOR_HUMAN");

    byPerson("src/b.ts", inUnit("b", "mile"));
    const done = await run();
    expect(done.run.status).toBe("VERIFIED");
    expect(owed()?.passedTreeSha).toBe(done.run.candidateTreeSha!);
  }, SLOW);

  test("needs no agent when nothing that a group builds on changed, but the test runs on the new files", async () => {
    unitsProject();
    await plannedGoal();
    expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
    const before = runsOf().length;
    const drifted = byPerson("README.md", "By a person\n");
    expect((await run({ maxCostUsd: 0 })).run).toMatchObject({ status: "VERIFIED", candidateSha: drifted });
    expect(runsOf()).toHaveLength(before + 1);
    expect((await run()).run.status).toBe("VERIFIED");
    expect(runsOf()).toHaveLength(before + 1);
  }, SLOW);
});

describe("#5: SIGKILL while a group comes in, and somebody works in the goal's folder before the next run", () => {
  const AFTER_RESET = { name: "after git reset", script: "GoalStore.prototype.completeIntegratedGroup = die;", env: () => ({}) };
  const BEFORE_RESET = { name: "before git reset", script: "", env: () => deadlyGit(`"update-ref refs/heads/${goalBranch} "*`) };
  const patchOf = async () => {
    const res = await run();
    expect(res.run.status).toBe("VERIFIED");
    expect(merges()).toEqual(["a", "b"]);
    return res.quarantinedPatchPath ? fs.readFileSync(res.quarantinedPatchPath, "utf8") : null;
  };
  const patchFiles = () => {
    const folder = path.join(inStore((s) => s.stateDir), "quarantine");
    return fs.readdirSync(folder).sort().map((name) => path.join(folder, name));
  };
  for (const { name, script, env } of [AFTER_RESET, BEFORE_RESET]) {
    test(`${name}: the edits are kept as a patch that git can apply`, async () => {
      await plannedGoal();
      await killed(script, env());
      const wt = saved().worktreeDir!;
      const edited = `${read("src/c.ts", wt)}// by a person\n\n`;
      write("src/c.ts", edited, wt);
      write("notes/new.md", "not tracked\n", wt);
      await patchOf();
      const kept = patchFiles().filter((file) => !file.includes("-staged-"));
      expect(kept.map((file) => path.basename(file).replace(/-\d+\.patch$/, ""))).toEqual(["integration-recovery-untracked-grp-a", "integration-recovery-worktree-grp-a"]);
      const patch = kept.map((file) => fs.readFileSync(file, "utf8")).join("\n");
      expect(patch).toContain("+// by a person");
      expect(patch).not.toContain("src/a.ts"); // The crash left that one, nobody edited it
      expect(at("src/c.ts")).not.toContain("by a person");
      expect(git(["status", "--porcelain"], wt)).toBe("");
      for (const file of kept) git(["apply", file], wt);
      expect([read("src/c.ts", wt), read("notes/new.md", wt)]).toEqual([edited, "not tracked\n"]);
    }, SLOW);
  }

  test("after git reset: an edit that looks like the file before the merge is one too", async () => {
    await plannedGoal();
    await killed(AFTER_RESET.script);
    write("src/a.ts", "export const value = () => 0;\n", saved().worktreeDir!);
    expect(await patchOf()).toContain("+export const value = () => 0;");
    expect(at("src/a.ts")).toContain("20");
  }, SLOW);
});

describe("#8: a ref that no file of the project has", () => {
  const spans = async (ref: string) => {
    await plannedGoal([group("a", { output_paths: ["src/**"] }), group("b", after("a", "artifact", ref)), group("c")]);
    let working = 0;
    let together = 0;
    const work = workers(async (brief, part) => {
      if (brief.role !== "implementer" || part === "a") return;
      together = Math.max(together, ++working);
      await Bun.sleep(1_500);
      working--;
    });
    expect((await run({ mockHandler: work.handler })).run.status).toBe("VERIFIED");
    return { together, merges: merges() };
  };
  test("stands for all that its group may write, so nobody who writes there is built next to its reader", async () => {
    expect(await spans("src/v1.2")).toEqual({ together: 1, merges: [] });
  }, SLOW);
  test("a file that is there stands for itself", async () => {
    expect(await spans("src/a.ts")).toEqual({ together: 2, merges: ["b", "c"] });
  }, SLOW);
});

describe("#9: a paid edit that waits for an approval", () => {
  for (const maxParallelGroups of [2, 1]) {
    test(`is taken along when only the words of the plan change (--max-parallel ${maxParallelGroups}), and still needs the approval`, async () => {
      const groups = [group("a"), group("b", { max_lines: 20 })];
      await plannedGoal(groups);
      const work = workers(async (brief, part) => {
        if (part !== "b" || brief.role !== "implementer") return;
        if (maxParallelGroups === 2) await until("a is executed", isExecuted("a"));
        write("src/b.ts", `export const value = () => 22;\n${"// long\n".repeat(400)}`, brief.cwd);
        return costing(1);
      });
      const go = () => run({ mockHandler: work.handler, maxParallelGroups });
      expect((await go()).run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope", spentUsd: 1 });
      const paused = groupSaved("b")!;
      approveSize("b"); // For the plan that is about to change

      await replan(groups, { intent_restatement: "Every part returns its value" });
      const held = await go();
      expect(held.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope", planRevision: 2, spentUsd: 1 });
      expect(groupSaved("b")).toMatchObject({ baseSha: paused.baseSha, branchName: paused.branchName, initiativeId: paused.initiativeId });
      if (maxParallelGroups === 2) expect(groupSaved("b", 1)).toMatchObject({ branchName: null, worktreeDir: null, headSha: null });
      expect(at("src/b.ts")).not.toContain("long");

      approveSize("b");
      expect((await go()).run).toMatchObject({ status: "VERIFIED", spentUsd: 1 });
      expect(work.builds("b")).toHaveLength(1);
      expect(at("src/b.ts")).toContain("long");
      nothingLeft();
    }, SLOW);
  }
});

describe("#10: what a review settled in a newer build of a group", () => {
  test("is not told to a group that goes on from the older one", async () => {
    // They wait for the first one, but do not build on it, so another build of it is no reason to begin again
    const others = [group("b", after("a", "mutex")), group("c", after("a", "mutex"))];
    await plannedGoal([group("a"), ...others]);
    const building = (finding: string, stop: Step = () => {}): Step => {
      let reviews = 0;
      return (brief, part) => {
        if (part !== "a") return stop(brief, part);
        if (brief.role === "code_reviewer" && ++reviews === 1) return blocking(finding, "src/a.ts");
        if (brief.role !== "implementer") return;
        write("src/a.ts", `// ${finding} ${reviews}\nexport const value = () => 20;\n`, brief.cwd);
        return pass;
      };
    };
    const first = workers(building("Older finding", async (brief, part) => {
      if (part !== "b" || brief.role !== "implementer") return;
      await until("c is executed", isExecuted("c"));
      return offline;
    }));
    expect((await run({ mockHandler: first.handler })).run.status).toBe("WAITING_FOR_HUMAN");
    const paused = groupSaved("b")!;
    expect(at("src/a.ts", paused.baseSha!)).toContain("Older finding");

    await replan([group("a", { objective: "Make a 20 in another way" }), ...others]);
    const second = workers(building("Newer finding"));
    expect((await run({ mockHandler: second.handler })).run).toMatchObject({ status: "VERIFIED", planRevision: 2 });
    expect(inStore((s) => s.listSettledFindingsForRun(saved().runId)).map((f) => f.summary).join()).toMatch(/Older finding.*Newer finding/);
    expect(groupSaved("b")!.baseSha).toBe(paused.baseSha!);
    const told = second.builds("b").flatMap((c) => c.brief.settledFindings ?? []).join();
    expect(second.builds("b")).toHaveLength(1);
    expect(told).toContain("Older finding");
    expect(told).not.toContain("Newer finding");
  }, SLOW);
});
