import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RunError } from "../src/factory/problems.ts";
import { type HostCapacitySnapshot, ResourceGovernor } from "../src/factory/resource-governor.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { approveGoalGate, approveGoalPlan, getGoalStatus, planGoalWithArchitect, runGoal, type RunGoalOptions } from "../src/goal/coordinator.ts";
import { decisiveHalt, haltOfError, type LaneHalt, newLane, removeLane } from "../src/goal/lanes.ts";
import { saveExecutionPlan } from "../src/goal/plan.ts";
import { initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { activeRepairOf, GoalStore, integrationIntentOf } from "../src/goal/store.ts";
import type { GoalGroupSpec, GoalOutcomeIntent, GoalRunRecord } from "../src/goal/types.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/**
 * Groups that are built at the same time, through the public functions of the coordinator. A goal here makes `src/a.ts`
 * return 20, `src/b.ts` return 22 and sometimes `src/c.ts` return 30, one group and one outcome each. The numbers in the
 * names of the tests are those of the review that asked for them.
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
const RUN_LOG = ".sdd/audit/factory-runs.tsv";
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
const commitAll = (message: string, cwd = dir): string => {
  git(["add", "-A"], cwd);
  git(["commit", "-qm", message], cwd);
  return git(["rev-parse", "HEAD"], cwd);
};

beforeAll(() => {
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-2b-lanes-template-"));
  for (const part of PARTS) write(`src/${part}.ts`, "export const value = () => 0;\n");
  write(CHECKER, CHECK);
  testRunner(null);
  git(["init", "-q", "-b", "main"]);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
const copyProject = (name: string) => {
  dir = path.join(sandbox, name);
  fs.cpSync(template, dir, { recursive: true });
  git(["config", "user.name", "Person"]);
  git(["config", "user.email", "person@local"]);
};
beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b-lanes-")));
  copyProject("project");
  previousStateDir = process.env.SDD_GLOBAL_STATE_DIR;
  process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
});
afterEach(() => {
  if (previousStateDir === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

// --- A goal and its workers ---------------------------------------------------------------------------------------

/** Null: the project says nothing about its tests. */
function testRunner(command: string | null): void {
  write(".sdd/tools.yaml", Bun.YAML.stringify({ version: "0.1.0", capabilities: command === null ? {} : { test_runner: { kind: "cli", command, stages: ["validation"] } } }, null, 2));
}
const outcome = (part: Part): GoalOutcomeIntent => ({ id: `OUT-${part.toUpperCase()}`, description: `${part} is ${WANTED[part]}`, verification_kind: "test", min_tests_executed: 1 });
const group = (part: Part, over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({
  id: `grp-${part}`, title: `Part ${part}`, engine: "direct-fix", objective: `Make ${part} ${WANTED[part]}`, output_paths: [`src/${part}.ts`], outcome_ids: [`OUT-${part.toUpperCase()}`], ...over,
});
const after = (...parts: Part[]): Pick<GoalGroupSpec, "depends_on"> => ({ depends_on: parts.map((p) => ({ from: `grp-${p}`, reason: "artifact", ref: `src/${p}.ts` })) });

function writePlan(groups: GoalGroupSpec[]): void {
  const parts = PARTS.filter((p) => groups.some((g) => g.id === `grp-${p}`));
  const { verificationPlanSha } = saveVerificationPlan(
    dir, GOAL,
    parts.map((part) => ({
      outcome_id: outcome(part).id, verification_kind: "test", argv: [process.execPath, CHECKER, part], test_ids: [part], min_tests_executed: 1,
      reporter: { kind: "json-summary" as const, output_path: "report.json" }, pinned_checkers: pinCheckerBlobs(dir, [CHECKER]),
    })),
  );
  const { spec, specSha } = loadGoalBundle(dir, GOAL);
  saveExecutionPlan(dir, GOAL, { schema_version: 1, goal_id: GOAL, spec_sha: specSha, verification_plan_sha: verificationPlanSha, delivery_mode: "local_handoff", groups }, spec, specSha, verificationPlanSha);
}
const approvePlan = (over: Partial<Parameters<typeof approveGoalPlan>[0]> = {}) => approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead", ...over });

/** A committed goal whose plan a person approved. */
async function plannedGoal(groups: GoalGroupSpec[] = [group("a"), group("b")], policy: Record<string, number> = {}): Promise<void> {
  initGoalScaffold(dir, { id: GOAL, title: "Parts", goal: "Every part has its value", outcomes: PARTS.filter((p) => groups.some((g) => g.id === `grp-${p}`)).map(outcome) });
  const file = path.join(dir, ".sdd/goals", GOAL, "goal.yaml");
  const spec = Bun.YAML.parse(fs.readFileSync(file, "utf8")) as { policy?: object };
  fs.writeFileSync(file, Bun.YAML.stringify({ ...spec, policy: { ...spec.policy, ...policy } }, null, 2));
  writePlan(groups);
  commitAll("goal");
  expect((await run({ maxParallelGroups: undefined })).run.status).toBe("PLAN_GATE");
  await approvePlan();
}

const noAgents = (): WorkerResult => {
  throw new Error("An agent was started");
};
const events: string[] = [];
beforeEach(() => void (events.length = 0));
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
const isRepair = (brief: WorkerBrief) => (brief.inlineContext ?? []).some((c) => c.label.includes("Outcome repair"));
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
const change = (over: Partial<GoalRunRecord>) => inStore((s) => s.upsertRun({ ...s.getRun(GOAL)!, ...over }));
const groupSaved = (part: Part) => inStore((s) => s.getGroup(s.getRun(GOAL)!.runId, s.getRun(GOAL)!.planRevision, `grp-${part}`));
const approveSize = (part: Part) => approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: "gate_group_oversize", groupId: `grp-${part}`, actor: "lead" });
/** Checked while the coordinator works, so it reads the database on its own. */
async function until(what: string, holds: () => boolean): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await Bun.sleep(20);
  }
}
const isExecuted = (part: Part) => () => groupSaved(part)?.status === "executed";
const TOO_LONG = "// long\n".repeat(400);

const goalBranch = `goal/${GOAL}`;
const laneBranches = () => git(["for-each-ref", "--format=%(refname:short)", "refs/heads/goal-groups"]).split("\n").filter(Boolean);
const worktrees = () => git(["worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));
const laneFolders = () => worktrees().filter((w) => w.includes("goal-groups"));
/** The merge commits of groups on the goal's branch, oldest first. */
const merges = () => git(["log", "--first-parent", "--reverse", "--merges", "--format=%s", goalBranch]).split("\n").filter((s) => s.includes("integrate group")).map((s) => s.replace(/.*group grp-/, ""));
const at = (file: string, ref = goalBranch) => git(["show", `${ref}:${file}`]);
/** Project files with their content. Records of the runs are no part of the product. */
const productFiles = (ref = goalBranch) => git(["ls-tree", "-r", ref]).split("\n").filter((l) => !l.split("\t")[1].startsWith(".sdd/"));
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

// ------------------------------------------------------------------------------------------------------------------

describe("Two groups at the same time", () => {
  test("run side by side, each in a folder and on a branch of its own, and come in one after the other", async () => {
    await plannedGoal([group("a"), group("b"), group("c", after("a", "b"))]);
    const working = new Set<Part>();
    let together = 0;
    const lanes: Array<{ part: Part; branch: string; folder: string }> = [];
    const work = workers(async (brief, part) => {
      if (brief.role !== "implementer") return;
      working.add(part);
      if (part !== "c") {
        await until("the other builder has started", () => work.builds("a").length + work.builds("b").length === 2);
        const { branchName, worktreeDir, status, baseSha } = groupSaved(part)!;
        expect({ status, baseSha }).toEqual({ status: "executing", baseSha: git(["rev-parse", goalBranch]) });
        lanes.push({ part, branch: branchName!, folder: worktreeDir! });
        expect(git(["branch", "--show-current"], worktreeDir!)).toBe(branchName!);
      }
      together = Math.max(together, working.size);
      await Bun.sleep(30);
      working.delete(part);
    });
    const res = await run({ mockHandler: work.handler });
    expect(res.run).toMatchObject({ status: "VERIFIED", maxParallelGroups: 2 });
    expect(together).toBe(2);
    expect(work.builds()).toHaveLength(3);
    for (const { part, branch, folder } of lanes) {
      expect(branch).toMatch(new RegExp(`^goal-groups/${GOAL}/grp-${part}-[0-9a-f]{6}$`));
      expect(path.relative(path.join(sandbox, "state/worktrees/goal-groups"), folder)).toMatch(new RegExp(`^goal-g-[0-9a-f]+/grp-${part}-[0-9a-f]{6}$`));
    }
    // Whichever was faster, the history has the order of the plan. The third had nobody to run next to, so it needed no lane
    expect(merges()).toEqual(["a", "b"]);
    nothingLeft();
    for (const part of ["a", "b"] as const) {
      const done = groupSaved(part)!;
      expect(done).toMatchObject({ status: "completed", worktreeDir: null, branchName: null, integrationIntentJson: null });
      expect(git(["show", "-s", "--format=%P", done.integratedSha!]).split(" ")[1]).toBe(done.headSha!);
    }
    expect(groupSaved("c")).toMatchObject({ status: "completed", integratedSha: null });
    expect(getGoalStatus(dir, GOAL).maxParallelGroups).toBe(2);
    expect(events).toContain("[GOAL] No project test_runner configured; relying on declared outcomes after parallel batch integration.");
  }, SLOW);

  test("work in a project that is a folder of its repository", async () => {
    const top = path.join(sandbox, "mono");
    copyProject("mono/products/p");
    fs.rmSync(path.join(dir, ".git"), { recursive: true });
    write("other/readme.md", "another project\n", top);
    git(["init", "-q", "-b", "main"], top);
    commitAll("init", top);
    await plannedGoal();
    expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
    expect(merges()).toEqual(["a", "b"]);
    expect(at("products/p/src/b.ts")).toContain("22");
    nothingLeft();
  }, SLOW);

  test("#18: one at a time unless somebody asks for more, and what was asked for stays in force", async () => {
    await plannedGoal();
    const seen: Array<{ lanes: string[]; cwd: string }> = [];
    const work = workers((brief, part) => {
      if (brief.role === "implementer") seen.push({ lanes: laneBranches(), cwd: brief.cwd });
      if (part === "b") return offline;
    });
    const res = await run({ mockHandler: work.handler, maxParallelGroups: undefined });
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", maxParallelGroups: null });
    expect(groupSaved("a")).toMatchObject({ status: "completed", integratedSha: null, branchName: null });
    expect(seen.flatMap((s) => s.lanes)).toEqual([]);
    expect(merges()).toEqual([]);
    for (const bad of [0, 1.5, 33, Number.NaN]) await expect(run({ maxParallelGroups: bad })).rejects.toThrow(/whole number from 1 to 32/);

    // The commits of the second are in the goal's own worktree, so it goes on there
    const rest = workers();
    expect((await run({ mockHandler: rest.handler, maxParallelGroups: 3 })).run).toMatchObject({ status: "VERIFIED", maxParallelGroups: 3 });
    expect(rest.builds()).toHaveLength(1);
    expect(merges()).toEqual([]);
    expect((await run({ maxParallelGroups: undefined })).run.maxParallelGroups).toBe(3);
  }, SLOW);

  test("#18: goal.yaml can ask for it, and --max-parallel 1 wins over that", async () => {
    await plannedGoal([group("a"), group("b")], { max_parallel_groups: 2 });
    expect(getGoalStatus(dir, GOAL).maxParallelGroups).toBe(2);
    expect((await run({ mockHandler: workers().handler, maxParallelGroups: 1 })).run).toMatchObject({ status: "VERIFIED", maxParallelGroups: 1 });
    expect(merges()).toEqual([]);
    expect(getGoalStatus(dir, GOAL).maxParallelGroups).toBe(1);
  }, SLOW);
});

describe("#9: a process that is killed", () => {
  const BOUNDARIES: Array<{ name: string; script: string; env?: () => Record<string, string>; left: () => void }> = [
    {
      name: "right after both groups were executed",
      script: `const mark = GoalStore.prototype.markGroupExecuted;
let done = 0;
GoalStore.prototype.markGroupExecuted = function (group) { const saved = mark.call(this, group); if (++done === 2) die(); return saved; };`,
      left: () => {
        expect(integrationIntentOf(groupSaved("a")!)).toBeNull();
        expect(merges()).toEqual([]);
      },
    },
    {
      name: "after the intent was saved and before the branch moved",
      script: `const upsert = GoalStore.prototype.upsertGroup;
GoalStore.prototype.upsertGroup = function (group) { const saved = upsert.call(this, group); if (group.integrationIntentJson) die(); return saved; };`,
      left: () => {
        expect(integrationIntentOf(groupSaved("a")!)).toMatchObject({ groupHeadSha: groupSaved("a")!.headSha!, oldHeadSha: git(["rev-parse", goalBranch]) });
        expect(merges()).toEqual([]);
      },
    },
    {
      name: "after the branch moved and before the folder did",
      script: "",
      env: () => deadlyGit(`"update-ref refs/heads/${goalBranch} "*`),
      left: () => {
        expect(merges()).toEqual(["a"]);
        expect(git(["status", "--porcelain"], saved().worktreeDir!)).toContain("src/a.ts"); // Looks as if somebody undid the group
        expect(integrationIntentOf(groupSaved("a")!)).not.toBeNull();
      },
    },
    {
      name: "after the folder moved and before the group counted as completed",
      script: "GoalStore.prototype.completeIntegratedGroup = die;",
      left: () => {
        expect(merges()).toEqual(["a"]);
        expect(git(["status", "--porcelain"], saved().worktreeDir!)).toBe("");
        expect(integrationIntentOf(groupSaved("a")!)).not.toBeNull();
      },
    },
  ];
  for (const { name, script, env, left } of BOUNDARIES) {
    test(`${name} goes on without paying again, and every group comes in once`, async () => {
      await plannedGoal();
      await killed(script, env?.());
      expect([groupSaved("a")!.status, groupSaved("b")!.status]).toEqual(["executed", "executed"]);
      left();
      const paid = inStore((s) => s.listEffects(saved().runId).length);

      const res = await run({ maxCostUsd: 0 }); // An agent would be an error, and there is no money for one
      expect(res.run).toMatchObject({ status: "VERIFIED" });
      expect(res).toMatchObject({ abandonedPaidEffects: 0 });
      expect(res.quarantinedPatchPath).toBeUndefined();
      expect(merges()).toEqual(["a", "b"]);
      expect(inStore((s) => s.listEffects(saved().runId).length)).toBe(paid);
      expect([groupSaved("a"), groupSaved("b")]).toMatchObject([{ status: "completed", integrationIntentJson: null }, { status: "completed", integrationIntentJson: null }]);
      nothingLeft();
    }, SLOW);
  }

  test("while both build: each paid call is charged once, and both go on in their own folders", async () => {
    await plannedGoal();
    await killed(`let building = 0;
globalThis.handler = async (brief) => {
  const result = mockHandler(brief);
  if (brief.role !== "implementer") return result;
  if (++building === 2) die();
  await Bun.sleep(60_000);
};`);
    const lanes = laneBranches();
    expect(lanes).toHaveLength(2);
    const work = workers(() => void expect(laneBranches()).toEqual(lanes));
    const res = await run({ mockHandler: work.handler });
    expect(res).toMatchObject({ run: { status: "VERIFIED" }, abandonedPaidEffects: 2 });
    expect(work.builds()).toHaveLength(2);
    expect(merges()).toEqual(["a", "b"]);
    nothingLeft();
  }, SLOW);

  test("between the merge and its record, and somebody moved the branch since: a person has to look, and nothing is changed", async () => {
    await plannedGoal();
    await killed("GoalStore.prototype.completeIntegratedGroup = die;");
    const wt = saved().worktreeDir!;
    write("src/c.ts", "export const value = () => 1;\n", wt);
    const moved = commitAll("by a person", wt);
    write("src/c.ts", "// not committed\n", wt);
    for (let resume = 0; resume < 2; resume++) {
      const res = await run();
      expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
      expect(res.run.problemDetail).toContain("Bringing group 'grp-a' into 'goal/g' was interrupted");
      expect(git(["rev-parse", goalBranch])).toBe(moved);
      expect(fs.readFileSync(path.join(wt, "src/c.ts"), "utf8")).toBe("// not committed\n");
    }
    git(["reset", "-q", "--hard", integrationIntentOf(groupSaved("a")!)!.oldHeadSha], wt);
    expect((await run()).run.status).toBe("VERIFIED");
    expect(merges()).toEqual(["a", "b"]);
  }, SLOW);
});

describe("A plan that changes after a crash", () => {
  test("the half-made merge is finished before new checkers are committed", async () => {
    await plannedGoal();
    await killed("", deadlyGit(`"update-ref refs/heads/${goalBranch} "*`));
    const architect: WorkerDriver = {
      id: "mock",
      dispatch: async () => {
        const verificationBindings = (["a", "b"] as const).map((part) => ({
          outcome_id: outcome(part).id, verification_kind: "test", argv: [process.execPath, "checkers/new.ts", part], test_ids: [part], min_tests_executed: 1,
          reporter: { kind: "json-summary", output_path: "report.json" }, pinned_checkers: ["checkers/new.ts"],
        }));
        const answer = { executionPlan: { groups: [group("a"), group("b")] }, verificationBindings, checkers: [{ path: "checkers/new.ts", content: CHECK }] };
        return { ok: true, summary: `\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``, durationMs: 1 };
      },
    };
    await planGoalWithArchitect({ rootDir: dir, goalId: GOAL, driver: architect });
    await approvePlan({ allowPinUpdate: true });
    expect(merges()).toEqual(["a"]);
    expect(at("src/a.ts")).toContain("20");
    expect(at("checkers/new.ts")).toContain("report.json");
    expect(fs.existsSync(path.join(inStore((s) => s.stateDir), "quarantine"))).toBe(false);
    // Another checker is another task, so both are built once more
    const work = workers((brief, part) => {
      if (brief.role === "implementer") write(`src/${part}.ts`, `// again\nexport const value = () => ${WANTED[part]};\n`, brief.cwd);
      return pass;
    });
    expect((await run({ mockHandler: work.handler })).run).toMatchObject({ status: "VERIFIED", planRevision: 2 });
    expect(merges()).toEqual(["a", "a", "b"]);
    nothingLeft();
  }, SLOW);
});

describe("A group that has to stop", () => {
  test("#10: the first is merged, the second waits in its folder, and its paid edit is taken once a person allows its size", async () => {
    await plannedGoal([group("a"), group("b", { max_lines: 20 })]);
    const work = workers(async (brief, part) => {
      if (part !== "b" || brief.role !== "implementer") return;
      await until("a is executed", isExecuted("a"));
      write("src/b.ts", `export const value = () => 22;\n${TOO_LONG}`, brief.cwd);
      return pass;
    });
    const held = await run({ mockHandler: work.handler });
    expect(held.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope" });
    expect(held.run.problemDetail).toMatch(/^Group 'grp-b': cumulativeDiffBudget exceeded/);
    expect(merges()).toEqual(["a"]);
    const paused = groupSaved("b")!;
    expect(paused).toMatchObject({ status: "executing" });
    expect(git(["rev-parse", paused.branchName!])).toBe(paused.headSha!);
    expect(fs.existsSync(paused.worktreeDir!)).toBe(true);
    expect(laneBranches()).toEqual([paused.branchName!]);

    // Not without the approval, and the limit still counts from where the group began. It stays in its lane, also one at a time
    expect((await run({ mockHandler: work.handler, maxParallelGroups: 1 })).run.status).toBe("WAITING_FOR_HUMAN");
    expect(groupSaved("b")).toMatchObject({ baseSha: paused.baseSha, branchName: paused.branchName });
    expect(git(["merge-base", "--is-ancestor", paused.baseSha!, goalBranch])).toBe("");
    approveSize("b");
    const done = await run({ mockHandler: work.handler, maxParallelGroups: 1 });
    expect(done.run.status).toBe("VERIFIED");
    expect([work.builds("a").length, work.builds("b").length]).toEqual([1, 1]);
    expect(merges()).toEqual(["a", "b"]);
    nothingLeft();
  }, SLOW);

  test("#11: the second is finished and keeps its branch until the first is, and then costs nothing", async () => {
    await plannedGoal([group("a", { max_lines: 20 }), group("b")]);
    const work = workers(async (brief, part) => {
      if (part !== "a" || brief.role !== "implementer") return;
      await until("b is executed", isExecuted("b"));
      write("src/a.ts", `export const value = () => 20;\n${TOO_LONG}`, brief.cwd);
      return pass;
    });
    const held = await run({ mockHandler: work.handler });
    expect(held.run.status).toBe("WAITING_FOR_HUMAN");
    expect(merges()).toEqual([]);
    const waiting = groupSaved("b")!;
    expect(waiting).toMatchObject({ status: "executed", integratedSha: null });
    expect(git(["rev-parse", waiting.branchName!])).toBe(waiting.headSha!);
    expect(at("src/b.ts", waiting.branchName!)).toContain("22");

    // Its folder is not needed any more, and a deleted branch can be made again from the commit
    git(["worktree", "remove", "--force", waiting.worktreeDir!]);
    git(["branch", "-D", waiting.branchName!]);
    approveSize("a");
    const callsForB = work.calls.filter((c) => c.part === "b").length;
    expect((await run({ mockHandler: work.handler })).run.status).toBe("VERIFIED");
    expect(work.calls.filter((c) => c.part === "b")).toHaveLength(callsForB);
    expect(work.builds("a")).toHaveLength(1);
    expect(merges()).toEqual(["a", "b"]);
    nothingLeft();
  }, SLOW);

  test("#12: when one lane throws, the running call of the other ends and is paid before anything is closed", async () => {
    await plannedGoal();
    let heldDuring = "";
    const work = workers(async (brief, part) => {
      if (brief.role !== "implementer") return;
      if (part === "b") {
        await until("a works", () => work.builds("a").length === 1);
        throw new Error("The tool of b broke");
      }
      await until("b has ended", () => groupSaved("b")?.status === "failed");
      await Bun.sleep(100);
      heldDuring = inStore((s) => {
        try {
          s.acquireOwnerLock().release();
          return "free";
        } catch (err) {
          return (err as RunError).problem;
        }
      });
      write("src/a.ts", "export const value = () => 20;\n", brief.cwd);
      return costing(1.25);
    });
    const res = await run({ mockHandler: work.handler });
    expect(res.run).toMatchObject({ status: "FAILED", problemCode: "sdd-crashed", spentUsd: 1.25 });
    expect(res.run.problemDetail).toBe("Group 'grp-b': The tool of b broke");
    expect(heldDuring).toBe("busy");
    expect(work.calls.filter((c) => c.part === "a").map((c) => c.brief.role)).toEqual(["implementer"]); // No call after the stop
    expect(groupSaved("a")).toMatchObject({ status: "executing" });
    const effects = inStore((s) => s.listEffects(saved().runId));
    expect(effects.filter((e) => e.status === "pending")).toEqual([]);
    inStore((s) => s.acquireOwnerLock().release());

    // What was paid for is still there
    const rest = workers();
    expect((await run({ mockHandler: rest.handler })).run.status).toBe("VERIFIED");
    expect([rest.builds("a").length, rest.builds("b").length]).toEqual([0, 1]);
    expect(saved().spentUsd).toBe(1.25);
    expect(merges()).toEqual(["a", "b"]);
  }, SLOW);

  test("a group with another task begins again in a new lane, and one that is the same goes on", async () => {
    await plannedGoal([group("a"), group("b")]);
    let stopped = false;
    const first = workers(async (brief, part) => {
      if (brief.role !== "implementer") return;
      if (part === "b") {
        await until("a stopped", () => stopped);
        return void (await Bun.sleep(300));
      }
      await until("b works", () => first.builds("b").length === 1);
      stopped = true;
      return offline;
    });
    expect((await run({ mockHandler: first.handler })).run.status).toBe("WAITING_FOR_HUMAN");
    const [a, b] = [groupSaved("a")!, groupSaved("b")!];
    expect(laneBranches()).toEqual([a.branchName!, b.branchName!]);

    writePlan([group("a", { objective: "Make a 20 in another way" }), group("b")]);
    await approvePlan();
    const lanes = new Set<string>();
    const rest = workers((brief) => void (brief.role === "implementer" && laneBranches().forEach((l) => lanes.add(l))));
    expect((await run({ mockHandler: rest.handler })).run).toMatchObject({ status: "VERIFIED", planRevision: 2 });
    // The old one of a stays until the goal is built: the person may put the old plan back
    expect([...lanes]).toEqual(expect.arrayContaining([a.branchName!, b.branchName!]));
    expect(lanes.size).toBe(3);
    expect(events.some((e) => e.startsWith("[GOAL] Removed the unfinished work on group 'grp-a'"))).toBe(true);
    expect(merges()).toEqual(["a", "b"]);
    nothingLeft();
  }, SLOW);

  test("what a finished or paused group builds on has changed: it is built again on the new content, and its old lane is gone", async () => {
    await plannedGoal([group("a"), group("b", after("a")), group("c", after("a"))]);
    const first = workers(async (brief, part) => {
      if (part !== "b" || brief.role !== "implementer") return;
      await until("c is executed", isExecuted("c"));
      return offline;
    });
    expect((await run({ mockHandler: first.handler })).run.status).toBe("WAITING_FOR_HUMAN");
    const old = [groupSaved("b")!, groupSaved("c")!].map((g) => g.branchName!);
    expect(laneBranches()).toEqual(old);

    const wt = saved().worktreeDir!;
    write("src/a.ts", "// by a person\nexport const value = () => 20;\n", wt);
    const live = commitAll("by a person", wt);
    const second = workers((brief, part) => {
      if (brief.role !== "implementer") return;
      expect(groupSaved(part)!.baseSha).toBe(live);
      expect(laneBranches().filter((l) => old.includes(l))).toEqual([]);
      expect(fs.readFileSync(path.join(brief.cwd, "src/a.ts"), "utf8")).toContain("by a person");
    });
    expect((await run({ mockHandler: second.handler })).run.status).toBe("VERIFIED");
    expect(second.builds().map((c) => c.part).sort()).toEqual(["b", "c"]);
    expect(merges()).toEqual(["b", "c"]);
    nothingLeft();
  }, SLOW);

  test("the goal reports the most serious reason, whichever lane was first, and never one that only followed", () => {
    const halt = (groupId: string, status: LaneHalt["status"], problemCode: LaneHalt["problemCode"] = "other"): LaneHalt => ({ groupId, status, problemCode, reason: "x" });
    const order = ["UNKNOWN_EFFECT", "ENVIRONMENT_FAILURE", "BUDGET_EXCEEDED", "PAUSED_VENDOR_LIMIT", "WAITING_FOR_HUMAN", "FAILED"] as const;
    for (let i = 0; i < order.length - 1; i++) {
      for (const pair of [[order[i], order[i + 1]], [order[i + 1], order[i]]] as const) expect(decisiveHalt(pair.map((s, n) => halt(String(n), s)))?.status).toBe(order[i]);
    }
    const aborted = haltOfError("a", new RunError("run-interrupted", "stopped"));
    expect(decisiveHalt([aborted, halt("b", "FAILED")])?.groupId).toBe("b");
    expect(decisiveHalt([aborted])?.groupId).toBe("a");
    expect(decisiveHalt([])).toBeNull();
    expect([new RunError("unknown-effect", "x"), new RunError("environment", "x"), new RunError("budget", "x"), new RunError("vendor-limit", "x"), new RunError("input-drift", "x"), new Error("x")].map((e) => haltOfError("a", e).status))
      .toEqual([...order]);
  });
});

describe("Into the goal's branch", () => {
  test("#13: a renamed folder beside a new file in the old one, and a run log that git tracks", async () => {
    for (const n of [1, 2, 3]) write(`lib/x/${n}.ts`, `// ${n}\n${"export {};\n".repeat(20)}`);
    write(RUN_LOG, "header\n");
    commitAll("lib");
    await plannedGoal([
      group("a", { output_paths: ["src/a.ts", "lib/x/1.ts", "lib/x/2.ts", "lib/x/3.ts", "lib/y/**"], max_files: 20 }),
      group("b", { output_paths: ["src/b.ts", "lib/x/new.ts"] }),
    ]);
    const work = workers((brief, part) => {
      if (brief.role !== "implementer") return;
      if (part === "b") write("lib/x/new.ts", "export const added = 1;\n", brief.cwd);
      else {
        fs.mkdirSync(path.join(brief.cwd, "lib/y"), { recursive: true });
        for (const n of [1, 2, 3]) fs.renameSync(path.join(brief.cwd, `lib/x/${n}.ts`), path.join(brief.cwd, `lib/y/${n}.ts`));
      }
    });
    expect((await run({ mockHandler: work.handler })).run.status).toBe("VERIFIED");
    expect(merges()).toEqual(["a", "b"]);
    expect(git(["ls-tree", "-r", "--name-only", goalBranch, "lib/"]).split("\n")).toEqual(["lib/x/new.ts", "lib/y/1.ts", "lib/y/2.ts", "lib/y/3.ts"]);
    expect(at(RUN_LOG)).toBe("header");
    nothingLeft();
  }, SLOW);

  test("#14: a conflict loses neither branch, and once a person has merged it the goal goes on for nothing", async () => {
    await plannedGoal();
    const work = workers(async (brief, part) => {
      if (part !== "a" || brief.role !== "implementer") return;
      // Somebody works on the goal's branch meanwhile
      const wt = saved().worktreeDir!;
      write("src/b.ts", "export const value = () => 7;\n", wt);
      commitAll("by a person", wt);
    });
    const held = await run({ mockHandler: work.handler });
    expect(held.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
    expect(held.run.problemDetail).toMatch(/^Group 'grp-b': .*merge conflict/s);
    expect(merges()).toEqual(["a"]);
    const waiting = groupSaved("b")!;
    const tip = git(["rev-parse", goalBranch]);
    expect(waiting).toMatchObject({ status: "executed", integrationIntentJson: null });
    expect((await run()).run.status).toBe("WAITING_FOR_HUMAN"); // Nobody is paid to find it again
    expect([git(["rev-parse", waiting.branchName!]), git(["rev-parse", goalBranch])]).toEqual([waiting.headSha!, tip]);
    expect(git(["status", "--porcelain"], saved().worktreeDir!)).toBe("");

    const wt = saved().worktreeDir!;
    git(["merge", "-q", "--no-edit", "-X", "theirs", waiting.branchName!], wt);
    const res = await run();
    expect(res.run).toMatchObject({ status: "VERIFIED", candidateSha: git(["rev-parse", goalBranch]) });
    expect(groupSaved("b")).toMatchObject({ status: "completed", integratedSha: res.run.candidateSha });
    nothingLeft();
  }, SLOW);

  test("commits that nobody reviewed are not merged, and only lanes are ever removed", async () => {
    await plannedGoal();
    await killed(`const mark = GoalStore.prototype.markGroupExecuted;
let done = 0;
GoalStore.prototype.markGroupExecuted = function (group) { const saved = mark.call(this, group); if (++done === 2) die(); return saved; };`);
    const { worktreeDir, branchName, headSha } = groupSaved("a")!;
    write("src/a.ts", "export const value = () => 666;\n", worktreeDir!);
    commitAll("slipped in", worktreeDir!);
    const res = await run();
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
    expect(res.run.problemDetail).toContain("nobody has reviewed that");
    expect(merges()).toEqual([]);
    git(["update-ref", `refs/heads/${branchName}`, headSha!]);
    expect((await run()).run.status).toBe("VERIFIED");
    expect(at("src/a.ts")).toContain("20");

    expect(() => removeLane(dir, { worktreeDir: saved().worktreeDir!, branchName: goalBranch })).toThrow(/Refused to remove/);
    expect(newLane("G x", "run", "a", "0123456789").branchName).toBe("goal-groups/G-x/a-012345");
  }, SLOW);

  test("#16: one at a time and side by side give the same files, and nothing is built twice", async () => {
    const results: string[][] = [];
    for (const maxParallelGroups of [1, 2]) {
      copyProject(`project-${maxParallelGroups}`);
      await plannedGoal([group("a"), group("b"), group("c", after("a"))]);
      const first = await run({ mockHandler: workers().handler, maxParallelGroups });
      expect(first.run.status).toBe("VERIFIED");
      results.push(productFiles());
      expect(merges()).toEqual(maxParallelGroups === 1 ? [] : ["a", "b"]);

      // As a run that ended before it could save its candidate
      change({ candidateSha: null, candidateTreeSha: null, verifiedBaseSha: null, status: "EXECUTING" });
      events.length = 0;
      const second = await run({ maxParallelGroups });
      expect(second.run).toMatchObject({ status: "VERIFIED", candidateSha: first.run.candidateSha });
      expect(events.filter((e) => e.includes("Reused completed group"))).toHaveLength(3);
    }
    expect(results[1]).toEqual(results[0]);
  }, SLOW);
});

describe("#15: what a review settled", () => {
  test("is told only to a group whose code has it", async () => {
    await plannedGoal([group("a"), group("b"), group("c", after("a", "b"))]);
    const reviewed = { a: 0, b: 0, c: 0 };
    const findings: Step = (brief, part) => {
      if (brief.role === "code_reviewer" && part !== "c" && ++reviewed[part] === 1) return blocking(`Finding about ${part}`, `src/${part}.ts`);
      if (brief.role === "implementer" && part !== "c" && reviewed[part] > 0) write(`src/${part}.ts`, `// settled\nexport const value = () => ${WANTED[part]};\n`, brief.cwd);
      if (brief.role === "implementer" && part !== "c" && reviewed[part] > 0) return pass;
    };
    const first = workers(async (brief, part) => {
      if (part === "b" && brief.role === "implementer") {
        await until("a is executed", isExecuted("a"));
        return offline;
      }
      return findings(brief, part);
    });
    expect((await run({ mockHandler: first.handler })).run.status).not.toBe("VERIFIED");
    expect(merges()).toEqual(["a"]);
    expect(inStore((s) => s.listSettledFindingsForRun(saved().runId).map((f) => f.groupId))).toEqual(["grp-a"]);

    const second = workers(findings);
    expect((await run({ mockHandler: second.handler })).run.status).toBe("VERIFIED");
    const told = (part: Part) => second.builds(part).flatMap((c) => c.brief.settledFindings ?? []).join();
    expect(second.builds("b").length).toBeGreaterThan(0);
    expect(told("b")).not.toContain("Finding about a"); // Its folder does not have the code of a
    expect(told("c")).toContain("Finding about a");
    expect(told("c")).toContain("Finding about b");
  }, SLOW);
});

describe("#17: groups that only work alone", () => {
  /** Both sides have to use the same unit. Each group on its own leaves one side as it was and passes. */
  const COMBO = `import fs from "node:fs";
const unit = (f) => /unit=(\\w+)/.exec(fs.readFileSync(f, "utf8"))?.[1] ?? "none";
const units = ["src/a.ts", "src/b.ts"].map(unit);
fs.writeFileSync("left-by-the-tests.txt", "x");
fs.appendFileSync(process.argv[2], units.join("-") + " " + (process.env.SECRET_FOR_TESTS ?? "clean") + "\\n");
if (!units.includes("none") && units[0] !== units[1]) { console.error("units differ: " + units.join(" and ")); process.exit(1); }
`;
  const log = () => path.join(sandbox, "tests.log");
  const testRuns = () => (fs.existsSync(log()) ? fs.readFileSync(log(), "utf8").trim().split("\n") : []);
  const clash = async (groups: GoalGroupSpec[], policy: Record<string, number> = {}) => {
    write("combo.ts", COMBO);
    testRunner(`${process.execPath} combo.ts ${log()}`);
    commitAll("tests");
    await plannedGoal(groups, policy);
  };
  const UNITS = { a: "cm", b: "inch", c: "cm" };
  const withUnits = (fix: Step = () => {}) =>
    workers((brief, part) => {
      if (brief.role !== "implementer") return;
      if (isRepair(brief)) return fix(brief, part);
      write(`src/${part}.ts`, `// unit=${UNITS[part]}\nexport const value = () => ${WANTED[part]};\n`, brief.cwd);
      return pass;
    });
  const sameUnit: Step = (brief) => {
    write("src/b.ts", "// unit=cm\nexport const value = () => 22;\n", brief.cwd);
    return pass;
  };

  test("are repaired within their own files before anything is built on them", async () => {
    process.env.SECRET_FOR_TESTS = "leaked";
    try {
      await clash([group("a"), group("b"), group("c", after("a", "b"))]);
      const work = withUnits(sameUnit);
      const res = await run({ mockHandler: work.handler });
      expect(res.run).toMatchObject({ status: "VERIFIED", repairsUsed: 1, activeRepairJson: null });
      // The last one because the third group changed the files that were tested
      expect(testRuns()).toEqual(["cm-inch clean", "cm-cm clean", "cm-cm clean"]);
      const repair = work.builds().find((c) => isRepair(c.brief))!.brief;
      expect(repair.outputPaths).toEqual(["src/a.ts", "src/b.ts"]);
      expect(JSON.stringify(repair)).toContain("units differ: cm and inch");
      expect(work.builds().map((c) => (isRepair(c.brief) ? "repair" : c.part)).slice(2)).toEqual(["repair", "c"]);
      expect(groupSaved("c")?.status).toBe("completed");
      expect(git(["ls-tree", "-r", "--name-only", goalBranch])).not.toContain("left-by-the-tests");

      // The same files are not tested twice
      change({ candidateSha: null, candidateTreeSha: null, verifiedBaseSha: null, status: "EXECUTING" });
      expect((await run()).run.status).toBe("VERIFIED");
    } finally {
      delete process.env.SECRET_FOR_TESTS;
    }
  }, SLOW);

  test("never count as verified, although every outcome is proven, and a repair that was interrupted goes on", async () => {
    await clash([group("a"), group("b"), group("c", after("a"))], { max_task_repairs: 1 });
    const stuck = await run({ mockHandler: withUnits(() => offline).handler });
    expect(stuck.run.status).not.toBe("VERIFIED");
    expect(activeRepairOf(stuck.run)).toMatchObject({ groupId: "__repair_1__", combinedGroupIds: ["grp-a", "grp-b"], allowedOutputPaths: ["src/a.ts", "src/b.ts"] });
    expect(groupSaved("c")).toBeNull();

    // It changes something, but not what matters. There is no repair left after that
    const useless = withUnits((brief) => {
      write("src/b.ts", "// unit=mile\nexport const value = () => 22;\n", brief.cwd);
      return pass;
    });
    const held = await run({ mockHandler: useless.handler });
    expect(held.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "repair-gave-up", repairsUsed: 1, candidateSha: null });
    expect(held.run.problemDetail).toContain("units differ: cm and mile");
    expect(useless.builds()).toHaveLength(1);
    expect((await run()).run.status).toBe("WAITING_FOR_HUMAN");

    const wt = saved().worktreeDir!;
    write("src/b.ts", "// unit=cm\nexport const value = () => 22;\n", wt);
    commitAll("by a person", wt);
    const rest = withUnits();
    expect((await run({ mockHandler: rest.handler })).run).toMatchObject({ status: "VERIFIED", repairsUsed: 1 });
    expect(rest.builds().map((c) => c.part)).toEqual(["c"]);
  }, SLOW);

  test("are found out also when the process ended before the tests, and a missing test program is no defect", async () => {
    await clash([group("a"), group("b")]);
    await killed(`const complete = GoalStore.prototype.completeIntegratedGroup;
GoalStore.prototype.completeIntegratedGroup = function (...args) { const saved = complete.apply(this, args); if (saved.groupId === "grp-b") die(); return saved; };
globalThis.handler = (brief) => {
  const result = mockHandler(brief);
  if (brief.role === "implementer") for (const [part, unit] of [["a", "cm"], ["b", "inch"]]) if (brief.outputPaths.includes(\`src/\${part}.ts\`)) fs.appendFileSync(path.join(brief.cwd, \`src/\${part}.ts\`), \`// unit=\${unit}\\n\`);
  return result;
};`);
    expect(testRuns()).toEqual([]);
    expect(merges()).toEqual(["a", "b"]);
    const work = withUnits(sameUnit);
    expect((await run({ mockHandler: work.handler })).run).toMatchObject({ status: "VERIFIED", repairsUsed: 1 });
    expect(work.builds().every((c) => isRepair(c.brief))).toBe(true);
    expect(testRuns()).toEqual(["cm-inch clean", "cm-cm clean"]);
    nothingLeft();

    copyProject("no-program");
    testRunner("no-such-program-anywhere");
    commitAll("tests");
    await plannedGoal();
    const res = await run({ mockHandler: workers().handler });
    expect(res.run).toMatchObject({ status: "ENVIRONMENT_FAILURE", problemCode: "environment", repairsUsed: 0 });
    expect(merges()).toEqual(["a", "b"]);
  }, SLOW);
});
