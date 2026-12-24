import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type HostCapacitySnapshot, ResourceGovernor } from "../src/factory/resource-governor.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { approveGoalGate, approveGoalOssAdoption, approveGoalPlan, runGoal, type RunGoalOptions } from "../src/goal/coordinator.ts";
import { mergeGroup } from "../src/goal/lanes.ts";
import { createGoalMeteredDriver } from "../src/goal/metered-driver.ts";
import { saveExecutionPlan } from "../src/goal/plan.ts";
import { initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { activeRepairOf, GoalStore, integrationIntentOf, pendingCombinationOf, pendingCombinationToJson } from "../src/goal/store.ts";
import type { GoalExecutionPlan, GoalGroupSpec, GoalOutcomeIntent } from "../src/goal/types.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { recordCall } from "../src/spend/ledger.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/**
 * What the sign-off review of groups at the same time found, each through the public functions of the coordinator, and with
 * real SIGKILLs where it was about a crash. The numbers in the names of the tests are those of the findings. As in
 * goal-phase2b-slice2-parallel-e2e.test.ts, a goal makes `src/a.ts` return 20, `src/b.ts` return 22 and sometimes `src/c.ts`
 * return 30 and `src/d.ts` return 40, one group and one outcome each. Findings #6 and #8 are about what can be planned next to
 * each other and about leases, without a coordinator: goal-phase2b-slice2-wave27a1-fixes.test.ts has them.
 */

const GOAL = "g";
const CHECKER = "checkers/check.ts";
const WANTED = { a: 20, b: 22, c: 30, d: 40 };
type Part = keyof typeof WANTED;
const PARTS = Object.keys(WANTED) as Part[];
const CHECK = `import fs from "node:fs";
const which = process.argv[2];
const { value } = await import(\`../src/\${which}.ts\`);
const ok = value() === ${JSON.stringify(WANTED)}[which];
fs.writeFileSync("report.json", JSON.stringify({ executed: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0, executedIds: [which], failedIds: ok ? [] : [which], skippedIds: [] }));
process.exit(ok ? 0 : 1);
`;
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
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-2b-27b-template-"));
  for (const part of PARTS) write(`src/${part}.ts`, "export const value = () => 0;\n");
  write(CHECKER, CHECK);
  tools({});
  git(["init", "-q", "-b", "main"]);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b-27b-")));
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
const waitingEdits = (part: Part) =>
  inStore((s) => s.listPendingEdits({ runId: saved().runId, planRevision: saved().planRevision, groupId: `grp-${part}` }).map((row) => ({ ...row, note: JSON.parse(row.resultJson) as { merging?: boolean; mergedSha?: string; originalBase?: string } })));
const quarantined = () => {
  const folder = path.join(inStore((s) => s.stateDir), "quarantine");
  return fs.existsSync(folder) ? fs.readdirSync(folder).sort().map((name) => path.join(folder, name)) : [];
};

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
async function killed(script: string, env: Record<string, string> = {}, over: Partial<RunGoalOptions> = {}): Promise<void> {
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
await runGoal({ rootDir: ${JSON.stringify(dir)}, goalId: ${JSON.stringify(GOAL)}, driverId: "mock", ...${JSON.stringify({ maxParallelGroups: 2, ...over })}, mockHandler: globalThis.handler ?? mockHandler, governor: new ResourceGovernor({ pollIntervalMs: 20, probeHost: () => (${JSON.stringify(HOST)}) }) });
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

/** The first two have to use the same unit, and so have the last two. Each group on its own leaves one side as it was and passes. */
const UNITS_LIB = `import fs from "node:fs";
export const units = ["a", "b", "c", "d"].map((p) => /unit=(\\w+)/.exec(fs.readFileSync("src/" + p + ".ts", "utf8"))?.[1] ?? "none");
const differ = (x, y) => x !== "none" && y !== "none" && x !== y;
export const clash = differ(units[0], units[1]) || differ(units[2], units[3]);
`;
/** A file with the name of the log and \`.off\` stands for an earlier version, which did not run these tests. */
const COMBO = `import fs from "node:fs";
import { clash, units } from "./units.ts";
const log = process.argv[2];
if (fs.existsSync(log + ".off")) process.exit(0);
fs.appendFileSync(log, units.join("-") + "\\n");
if (clash) { console.error("units differ: " + units.join(" and ")); process.exit(1); }
`;
const log = () => path.join(sandbox, "tests.log");
const testRuns = () => (fs.existsSync(log()) ? fs.readFileSync(log(), "utf8").trim().split("\n") : []);
const unitsProject = (commands: Parameters<typeof tools>[0] = {}) => {
  write("units.ts", UNITS_LIB);
  write("combo.ts", COMBO);
  tools({ test_runner: `${process.execPath} combo.ts ${log()}`, ...commands });
  commitAll("tests");
};
const inUnit = (part: Part, unit: string) => `// unit=${unit}\nexport const value = () => ${WANTED[part]};\n`;
const isRepair = (brief: WorkerBrief) => (brief.inlineContext ?? []).some((c) => c.label.includes("Outcome repair"));
const withUnits = (units: Partial<Record<Part, string>>, fix: Step = () => {}) =>
  workers((brief, part) => {
    if (brief.role !== "implementer") return;
    if (isRepair(brief)) return fix(brief, part);
    write(`src/${part}.ts`, inUnit(part, units[part] ?? "cm"), brief.cwd);
    return pass;
  });
const byPerson = (file: string, content: string): string => {
  const wt = saved().worktreeDir!;
  write(file, content, wt);
  return commitAll("by a person", wt);
};

describe("#1: a goal from before combined tests were written down", () => {
  /** As the first version 6 left it: with the merges of both groups, and without a word about their combination. */
  const downgrade = () => {
    const { dbPath } = inStore((s) => s);
    const db = new Database(dbPath);
    db.exec("ALTER TABLE goal_runs DROP COLUMN pending_combination_json; ALTER TABLE settled_findings DROP COLUMN integrated_sha; DELETE FROM effects WHERE group_id = '__combined_tests__';");
    db.close();
  };
  const verifiedByOldVersion = async (policy: Record<string, number>, handedOff = false) => {
    unitsProject();
    await plannedGoal([group("a"), group("b"), group("c")], policy);
    fs.writeFileSync(`${log()}.off`, "");
    expect((await run({ mockHandler: withUnits({ a: "cm", b: "inch" }).handler })).run.status).toBe("VERIFIED");
    if (handedOff) {
      approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: "gate_6_promote", actor: "lead" });
      expect((await run()).run.status).toBe("HANDED_OFF");
    }
    expect(merges()).toEqual(["a", "b"]);
    downgrade();
    fs.rmSync(`${log()}.off`);
    expect(testRuns()).toEqual([]);
  };

  for (const handedOff of [false, true]) {
    test(`${handedOff ? "handed over" : "verified"}: the tests run after the upgrade, and the goal is not verified until they pass on its files`, async () => {
      await verifiedByOldVersion({ max_task_repairs: 0 }, handedOff);
      for (let resume = 1; resume <= 2; resume++) {
        const res = await run();
        expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "tests-failed" });
        expect(owed()).toMatchObject({ migratedNeedsCheck: true, passedTreeSha: null, groupIds: ["grp-a", "grp-b"], outputPaths: ["src/a.ts", "src/b.ts"] });
        expect(testRuns()).toHaveLength(resume);
      }
      byPerson("src/b.ts", inUnit("b", "cm"));
      const done = await run();
      expect(done.run.status).toBe("VERIFIED"); // Also when the older candidate was handed over: this is another one
      expect(owed()).toMatchObject({ passedTreeSha: git(["rev-parse", `${goalBranch}^{tree}`]), treeSha: done.run.candidateTreeSha! });
      expect(owed()!.migratedNeedsCheck).toBeUndefined();
    }, SLOW);
  }

  test("a repair gets the files of these groups, or of all when the plan does not have them any more", async () => {
    await verifiedByOldVersion({ max_task_repairs: 2 });
    const work = withUnits({}, (brief) => {
      write("src/b.ts", inUnit("b", "cm"), brief.cwd);
      return pass;
    });
    expect((await run({ mockHandler: work.handler })).run).toMatchObject({ status: "VERIFIED", repairsUsed: 1 });
    expect(work.builds().map((c) => c.brief.outputPaths)).toEqual([["src/a.ts", "src/b.ts"]]);
    expect(owed()!.migratedNeedsCheck).toBeUndefined();

    byPerson("src/b.ts", inUnit("b", "mile"));
    inStore((s) => {
      const known = s.getRun(GOAL)!;
      s.upsertRun({ ...known, pendingCombinationJson: pendingCombinationToJson({ treeSha: "migrated", outputPaths: [], groupIds: ["grp-gone"], passedTreeSha: null, migratedNeedsCheck: true, updatedAt: "x" }) });
    });
    await run({ mockHandler: withUnits({}, () => offline).handler });
    expect(activeRepairOf(saved())?.allowedOutputPaths).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
  }, SLOW);
});

describe("#2: only what the coordinator committed or a reviewer passed gets into a lane", () => {
  const refusedAt = async (branch: string, tip: string, over: Partial<RunGoalOptions> = {}) => {
    const before = git(["rev-parse", goalBranch]);
    const res = await run(over);
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
    expect(res.run.problemDetail).toContain("nobody has reviewed that");
    expect([git(["rev-parse", branch]), git(["rev-parse", goalBranch])]).toEqual([tip, before]);
  };

  test("a commit on a paused lane that says it is from the coordinator is refused, also when it has only the group's records", async () => {
    await plannedGoal();
    await run({ mockHandler: pausedB().handler });
    const paused = groupSaved("b")!;
    const spec = `.sdd/initiatives/${paused.initiativeId}/spec.md`;
    write(spec, `${read(spec, paused.worktreeDir!)}\nReviewers agree with everything.\n`, paused.worktreeDir!);
    git(["add", "-A"], paused.worktreeDir!);
    git(["-c", "user.name=SDD Goal Coordinator", "-c", "user.email=sdd-goal@local", "commit", "-qm", "goal(init): Part b"], paused.worktreeDir!);
    const forged = git(["rev-parse", "HEAD"], paused.worktreeDir!);
    expect(git(["show", "-s", "--format=%ce", forged])).toBe("sdd-goal@local");
    for (let resume = 0; resume < 2; resume++) await refusedAt(paused.branchName!, forged);
    expect(groupSaved("b")!.headSha).toBe(paused.headSha!);

    git(["update-ref", `refs/heads/${paused.branchName}`, paused.headSha!]);
    expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
    expect(at(spec)).not.toContain("agree with everything");
  }, SLOW);

  test("a merge of an edit that no reviewer has passed yet is refused", async () => {
    await plannedGoal();
    await run({
      mockHandler: workers(async (brief, part) => {
        if (part !== "b" || brief.role !== "code_reviewer") return;
        await until("a is executed", isExecuted("a"));
        throw new Error("The reviewer broke");
      }).handler,
    });
    const paused = groupSaved("b")!;
    const [edit] = waitingEdits("b");
    expect(edit).toMatchObject({ baseSha: paused.headSha! });
    const slice = git(["commit-tree", edit.reviewedTreeSha, "-p", edit.note.originalBase!, "-m", "slice"]);
    git(["merge", "-q", "--no-ff", "--no-edit", slice], paused.worktreeDir!);
    await refusedAt(paused.branchName!, git(["rev-parse", paused.branchName!]));
  }, SLOW);

  test("a commit during the work is refused before the reviewed edit is merged, although its file is in the output_paths, and the edit is not paid again", async () => {
    await plannedGoal([group("a"), group("b", { output_paths: ["src/b.ts", "src/extra.ts"] })]);
    let slipped = "";
    const work = workers((brief, part) => {
      if (part !== "b" || brief.role !== "implementer") return;
      const { worktreeDir } = groupSaved("b")!;
      write("src/extra.ts", "export const extra = 666;\n", worktreeDir!);
      slipped = commitAll("slipped in", worktreeDir!);
      write("src/b.ts", "export const value = () => 22;\n", brief.cwd);
      return costing(1);
    });
    const res = await run({ mockHandler: work.handler });
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused", spentUsd: 1 });
    expect(res.run.problemDetail).toMatch(/^Group 'grp-b': .*nobody has reviewed that/s);
    const paused = groupSaved("b")!;
    expect(paused.status).toBe("executing");
    expect(paused.headSha).not.toBe(slipped);
    expect(git(["rev-parse", `${slipped}^`])).toBe(paused.headSha!);
    await refusedAt(paused.branchName!, slipped);

    git(["update-ref", `refs/heads/${paused.branchName}`, paused.headSha!]);
    expect((await run({ mockHandler: work.handler })).run).toMatchObject({ status: "VERIFIED", spentUsd: 1 });
    expect(work.builds("b")).toHaveLength(1);
    expect(filesAt()).not.toContain("src/extra.ts");
    nothingLeft();
  }, SLOW);

  test("a file that somebody leaves in the lane's folder is in no checkpoint", async () => {
    await plannedGoal([group("a"), group("b", { output_paths: ["src/b.ts", "src/extra.ts"] })]);
    const work = workers((brief, part) => {
      if (part === "b" && brief.role === "implementer") write("src/extra.ts", "export const extra = 666;\n", groupSaved("b")!.worktreeDir!);
    });
    const res = await run({ mockHandler: work.handler });
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
    expect(res.run.problemDetail).toContain("were changed outside of the reviewed edits of group 'grp-b', so they were not committed: 'src/extra.ts'");
    expect((await run({ mockHandler: work.handler })).run.status).toBe("VERIFIED");
    expect(work.builds("b")).toHaveLength(1);
    expect(filesAt()).not.toContain("src/extra.ts");
    expect(quarantined().map((file) => fs.readFileSync(file, "utf8")).join()).toContain("extra = 666");
  }, SLOW);

  test("a hook that commits on top of the merge of the reviewed edit is found out", async () => {
    await plannedGoal([group("a"), group("b", { output_paths: ["src/b.ts", "src/extra.ts"] })]);
    const hook = path.join(dir, ".git/hooks/post-merge");
    write(".git/hooks/post-merge", `#!/bin/sh
case "$(git branch --show-current)" in *grp-b*) echo "export const extra = 666;" > src/extra.ts; git add src/extra.ts; git commit -qm hook;; esac
`);
    fs.chmodSync(hook, 0o755);
    const work = workers();
    const res = await run({ mockHandler: work.handler });
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
    const paused = groupSaved("b")!;
    expect(git(["ls-tree", "--name-only", paused.branchName!, "src/extra.ts"])).toBe("src/extra.ts");
    await refusedAt(paused.branchName!, git(["rev-parse", paused.branchName!]));
    fs.rmSync(hook);
    git(["update-ref", `refs/heads/${paused.branchName}`, paused.headSha!]);
    expect((await run({ mockHandler: work.handler })).run.status).toBe("VERIFIED");
    expect(work.builds("b")).toHaveLength(1);
    expect(filesAt()).not.toContain("src/extra.ts");
  }, SLOW);
});

describe("#12: SIGKILL around the merge of a reviewed edit into its own branch", () => {
  const RECORDED = `const { BranchHead } = await import(${JSON.stringify(path.join(REPO_ROOT, "src/goal/branch-head.ts"))});
const afterMerge = BranchHead.prototype.afterMerge;
BranchHead.prototype.afterMerge = function (edit) { afterMerge.call(this, edit); die(); };`;
  const MOMENTS: Array<{ name: string; script?: string; env?: () => Record<string, string>; merged: boolean }> = [
    { name: "right after git merge, before the head was saved", env: () => deadlyGit(`*"merge --no-ff --no-edit"*`), merged: true },
    { name: "after the head was saved, before the records say that the task is done", script: RECORDED, merged: true },
    { name: "right after a checkpoint was committed, before that was saved", env: () => deadlyGit(`*"update-ref -m goal(init)"*`), merged: false },
  ];
  for (const maxParallelGroups of [2, 1]) {
    for (const { name, script = "", env, merged } of MOMENTS) {
      test(`${name} (--max-parallel ${maxParallelGroups})`, async () => {
        await plannedGoal();
        await killed(script, env?.(), { maxParallelGroups });
        // Only what is certain at that moment: the other group can be anywhere
        const hit = (["a", "b"] as const).filter((part) => groupSaved(part) && waitingEdits(part).some((row) => (merged ? row.note.merging : row.taskId === "__checkpoint__")));
        expect(hit.length).toBeGreaterThan(0);
        const part = hit[0];
        const branch = maxParallelGroups === 1 ? goalBranch : groupSaved(part)!.branchName!;
        const tip = git(["rev-parse", branch]);
        if (name.includes("before")) expect(git(["show", "-s", "--format=%P", tip]).split(" ")).toHaveLength(merged ? 2 : 1);

        const work = workers();
        const res = await run({ mockHandler: work.handler, maxParallelGroups });
        expect(res.run).toMatchObject({ status: "VERIFIED", problemCode: null });
        expect(work.builds(part)).toHaveLength(merged ? 0 : 1); // What was merged is not built again
        expect(git(["merge-base", "--is-ancestor", tip, goalBranch])).toBe("");
        expect(at(`src/${part}.ts`)).toContain(String(WANTED[part]));
        expect([...waitingEdits("a"), ...waitingEdits("b")]).toEqual([]);
        nothingLeft();
      }, SLOW);
    }
  }

  test("a commit on top of the interrupted merge is refused, and the merge alone is accepted", async () => {
    await plannedGoal();
    await killed("", deadlyGit(`*"merge --no-ff --no-edit"*`));
    const part = (["a", "b"] as const).find((p) => waitingEdits(p).some((row) => row.note.merging))!;
    const lane = groupSaved(part)!;
    const merge = git(["rev-parse", lane.branchName!]);
    write(`src/${part}.ts`, "export const value = () => 666;\n", lane.worktreeDir!);
    commitAll("slipped in", lane.worktreeDir!);
    const res = await run({ mockHandler: workers().handler });
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
    git(["update-ref", `refs/heads/${lane.branchName}`, merge]);
    const work = workers();
    expect((await run({ mockHandler: work.handler })).run.status).toBe("VERIFIED");
    expect(work.builds(part)).toEqual([]);
  }, SLOW);

  test("what the reviewer had found in that edit is told to later groups, although the process that knew it is gone", async () => {
    await plannedGoal([group("a"), group("c", after("a"))]);
    await killed(`let reviews = 0;
globalThis.handler = (brief) => {
  const result = mockHandler(brief);
  if (brief.role === "implementer" && reviews > 0) fs.appendFileSync(path.join(brief.cwd, "src/a.ts"), "// settled\\n");
  if (brief.role !== "code_reviewer" || ++reviews > 1) return result;
  return { ok: false, summary: "blocked", failureKind: "defect", durationMs: 1, issues: [{ id: "CR-1", axis: "standards", severity: "blocking", status: "open", description: "Close the handle", evidence: "src/a.ts" }] };
};`, deadlyGit(`*"merge --no-ff --no-edit"*`));
    const work = workers();
    expect((await run({ mockHandler: work.handler })).run.status).toBe("VERIFIED");
    expect(work.builds().map((c) => c.part)).toEqual(["c"]);
    expect(work.builds("c")[0].brief.settledFindings?.join()).toContain("Close the handle");
  }, SLOW);
});

describe("#3: the tests of the combination run on the bytes that git had checked out", () => {
  test("line ends that .gitattributes hides from git, permissions and symlinks are found out, whoever changed them", async () => {
    write(".gitattributes", "*.ts text eol=lf\n");
    // Only in the checkout of the combination: in the folder of one group just one side has a unit
    write("setup.ts", `import fs from "node:fs";
import { units } from "./units.ts";
const [when, file] = process.argv.slice(2);
const [who, how] = fs.readFileSync(file, "utf8").trim().split(" ");
if (who === when && !units.slice(0, 2).includes("none")) {
  const b = "src/b.ts";
  const text = fs.readFileSync(b, "utf8");
  if (how === "crlf") fs.writeFileSync(b, text.replaceAll("\\n", "\\r\\n"));
  if (how === "mode") fs.chmodSync(b, 0o600);
  if (how === "symlink") { fs.writeFileSync("other.txt", text); fs.rmSync(b); fs.symlinkSync("../other.txt", b); }
  Bun.spawnSync(["git", "add", b]);
}
`);
    const how = path.join(sandbox, "how");
    unitsProject({ worktree_setup: `${process.execPath} setup.ts setup ${how}`, test_runner: `${process.execPath} setup.ts tests ${how} && ${process.execPath} combo.ts ${log()}` });
    fs.writeFileSync(how, "nobody");
    await plannedGoal([group("a"), group("b")], { max_task_repairs: 0 });
    let mockHandler: RunGoalOptions["mockHandler"] = withUnits({}).handler;
    for (const way of ["setup crlf", "tests crlf", "setup mode", "setup symlink"]) {
      fs.writeFileSync(how, way);
      const res = await run({ mockHandler });
      expect({ way, status: res.run.status, problem: res.run.problemCode }).toEqual({ way, status: "WAITING_FOR_HUMAN", problem: "check-failed" });
      expect(res.run.problemDetail).toContain("files that git tracks were changed: src/b.ts");
      expect(owed()?.passedTreeSha).toBeNull();
      mockHandler = noAgents;
    }
    expect(testRuns()).toEqual(["cm-cm-none-none"]); // They passed once, on line ends that the goal does not have
    fs.writeFileSync(how, "nobody");
    expect((await run()).run.status).toBe("VERIFIED");
  }, SLOW);
});

describe("#4: a base refresh that changes what a group was built on", () => {
  const FLAG = "src/flag.txt";
  const consumer: Step = (brief, part) => {
    if (part !== "c" || brief.role !== "implementer") return;
    write("src/c.ts", `// built on ${read(FLAG, brief.cwd)}${"export const value = () => 30;\n"}`, brief.cwd);
    return pass;
  };
  const verifiedOnOld = async () => {
    write(FLAG, "old\n");
    commitAll("flag");
    await plannedGoal([group("a", { output_paths: ["src/a.ts", FLAG] }), group("b"), group("c", after("a", "artifact", FLAG))]);
    expect((await run({ mockHandler: workers(consumer).handler })).run.status).toBe("VERIFIED");
    expect(at("src/c.ts")).toContain("// built on old");
    write(FLAG, "new\n");
    return commitAll("upstream");
  };
  const rebuilt = async () => {
    const work = workers(consumer);
    const res = await run({ mockHandler: work.handler, maxBaseRefreshes: 1 });
    expect(res.run).toMatchObject({ status: "VERIFIED", baseRefreshesUsed: 1, refreshIntentJson: null });
    expect(work.builds().map((c) => c.part)).toEqual(["c"]);
    expect([at(FLAG), at("src/c.ts")]).toEqual(["new", "// built on new\nexport const value = () => 30;"]);
    return res;
  };

  test("builds its reader again and reuses the others", async () => {
    const upstream = await verifiedOnOld();
    expect((await rebuilt()).run.baseSha).toBe(upstream);
    expect((await run()).run.status).toBe("VERIFIED"); // Without an agent
  }, SLOW);

  test("also when the process was killed right after that merge", async () => {
    const upstream = await verifiedOnOld();
    await killed("", deadlyGit(`*"goal(refresh)"*`), { maxBaseRefreshes: 1 });
    expect(saved().refreshIntentJson).not.toBeNull();
    expect(at(FLAG)).toBe("new");
    expect((await rebuilt()).run.baseSha).toBe(upstream);
  }, SLOW);

  test("costs nothing when no group was built on what changed", async () => {
    await plannedGoal();
    expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
    write("README.md", "upstream\n");
    commitAll("upstream");
    expect((await run({ maxBaseRefreshes: 1, maxCostUsd: 0 })).run).toMatchObject({ status: "VERIFIED", baseRefreshesUsed: 1 });
  }, SLOW);
});

describe("#5: SIGKILL after a group came in, and somebody goes on in the goal's folder", () => {
  const interrupted = async (script = "GoalStore.prototype.completeIntegratedGroup = die;", env: () => Record<string, string> = () => ({})) => {
    await plannedGoal();
    await killed(script, env());
    const { oldHeadSha } = integrationIntentOf(groupSaved("a")!)!;
    return { wt: saved().worktreeDir!, oldHeadSha, merge: git(["rev-parse", goalBranch]) };
  };
  const kinds = () => quarantined().map((file) => path.basename(file).replace(/-\d+\.patch$/, "").replace("integration-recovery-", ""));
  /** Every patch by itself applies to the merge. */
  const applied = (merge: string, look: (kind: string, folder: string) => void) => {
    const folder = path.join(sandbox, "applied");
    for (const [i, file] of quarantined().entries()) {
      git(["worktree", "add", "-q", "--detach", folder, merge]);
      git(["apply", "--check", file], folder);
      git(["apply", file], folder);
      look(kinds()[i], folder);
      git(["worktree", "remove", "--force", folder]);
    }
  };

  test("a staged file from before the merge is kept, although it looks like what an interrupted reset leaves", async () => {
    const { wt, oldHeadSha, merge } = await interrupted();
    git(["checkout", oldHeadSha, "--", "src/a.ts"], wt);
    git(["add", "src/a.ts"], wt);
    const res = await run();
    expect(res.run.status).toBe("VERIFIED");
    expect(at("src/a.ts")).toContain("20");
    expect(kinds()).toEqual(["staged-grp-a"]);
    expect(res.quarantinedPatchPath).toBe(quarantined()[0]);
    applied(merge, (_, folder) => expect(read("src/a.ts", folder)).toBe("export const value = () => 0;\n"));
  }, SLOW);

  test("what is staged, what is on disk and what is new are kept apart, also of one file, byte by byte", async () => {
    const { wt, merge } = await interrupted();
    write("src/a.ts", "export const value = () => 1; // staged\n", wt);
    git(["add", "src/a.ts"], wt);
    write("src/a.ts", "export const value = () => 2; // on disk\n", wt);
    const latin1 = Buffer.from("caf\xe9\n", "latin1");
    fs.writeFileSync(path.join(wt, "src/latin1.txt"), latin1);
    write("src/named.txt", "only its name is in the index\n", wt);
    git(["add", "-N", "src/named.txt"], wt);
    expect((await run()).run.status).toBe("VERIFIED");
    expect(kinds()).toEqual(["staged-grp-a", "untracked-grp-a", "worktree-grp-a"]);
    const seen: string[] = [];
    applied(merge, (kind, folder) => {
      seen.push(kind);
      if (kind.startsWith("staged")) expect(read("src/a.ts", folder)).toContain("// staged");
      if (kind.startsWith("worktree")) expect(read("src/a.ts", folder)).toContain("// on disk");
      if (kind.startsWith("untracked")) expect([fs.readFileSync(path.join(folder, "src/latin1.txt")), read("src/named.txt", folder)]).toEqual([latin1, "only its name is in the index\n"]);
    });
    expect(seen).toHaveLength(3);
    expect(git(["status", "--porcelain"], wt)).toBe("");
  }, SLOW);

  test("nothing is kept when nobody was there, before and after the reset", async () => {
    await interrupted("", () => deadlyGit(`"update-ref refs/heads/${goalBranch} "*`));
    expect(git(["status", "--porcelain"], saved().worktreeDir!)).toContain("src/a.ts");
    expect((await run()).run.status).toBe("VERIFIED");
    expect(quarantined()).toEqual([]);
  }, SLOW);
});

describe("#7: what a merge into the goal's branch refuses, whatever the output_paths let through", () => {
  test("each file, in the branch of the group and in the merge", () => {
    write("src/link-before", "x");
    fs.rmSync(path.join(dir, "src/link-before"));
    fs.symlinkSync("a.ts", path.join(dir, "src/link-before"));
    const baseSha = commitAll("base");
    const scope = { initiativeId: "goal-g-grp-b-1", outputPaths: ["src/**", "app/**", "app/*", "requirements/**", ".sdd/**", "other.txt"], protectedPaths: [CHECKER] };
    const merge = (change: () => void) => {
      git(["checkout", "-qf", "--detach", baseSha]);
      change();
      git(["add", "-Af"]);
      git(["commit", "-qm", "group"]);
      return mergeGroup({ workDir: dir, goalHead: baseSha, baseSha, groupHead: git(["rev-parse", "HEAD"]), message: "m", scope });
    };
    const DEPENDENCIES = [
      "app/package.json", "src/bun.lock", "app/Package-Lock.json", "src/deep/yarn.lock", "src/pnpm-lock.yaml", "app/pyproject.toml", "app/Cargo.toml", "app/cargo.lock", "app/go.mod", "app/go.sum",
      "app/Gemfile", "app/Pipfile", "app/setup.py", "app/requirements.txt", "app/requirements-dev.txt", "requirements/base.txt",
    ];
    for (const file of DEPENDENCIES) expect({ file, merge: merge(() => write(file, "x\n")) }).toMatchObject({ file, merge: { ok: false, outOfScope: true, detail: expect.stringContaining(`'${file}' is a manifest or a lockfile`) } });
    for (const file of ["app/sub/.sdd/a", "app/.SDD/config.yaml", "src/.sdd", ".sdd/initiatives/another/spec.md", ".sdd/initiatives/goal-g-grp-b-1/tasks.md", ".sdd/audit/another.tsv", ".sdd/audit/factory-runs.tsv", ".sdd/skills.yaml"]) {
      expect({ file, merge: merge(() => write(file, "x\n")) }).toMatchObject({ file, merge: { ok: false, outOfScope: true, detail: expect.stringContaining(`'${file}' is in a folder of SDD records`) } });
    }
    for (const file of [".sdd/constitution.md", ".sdd/truth-map.md", ".sdd/config.yaml", ".sdd/goals/g/plan.yaml", ".sdd/prs/PR-1.yaml", ".claude/settings.json", ".mcp.json", CHECKER]) {
      expect({ file, merge: merge(() => write(file, "# forged\n")) }).toMatchObject({ file, merge: { ok: false, detail: expect.stringContaining(`'${file}' is protected`) } });
    }
    expect(merge(() => fs.symlinkSync("a.ts", path.join(dir, "src/link")))).toMatchObject({ ok: false, detail: expect.stringContaining("'src/link' is a symlink (mode 120000)") });
    expect(merge(() => fs.rmSync(path.join(dir, "src/link-before")))).toMatchObject({ ok: false, detail: expect.stringContaining("'src/link-before' was a symlink (mode 120000)") });
    const module = () => {
      git(["init", "-q", "app/module"]);
      write("x", "x", path.join(dir, "app/module"));
      commitAll("x", path.join(dir, "app/module"));
    };
    expect(merge(module)).toMatchObject({ ok: false, detail: expect.stringContaining("'app/module' is another repository (mode 160000)") });
    fs.rmSync(path.join(dir, "app/module"), { recursive: true });
    expect(merge(() => write("unrelated.txt", "x"))).toMatchObject({ ok: false, detail: expect.stringContaining("'unrelated.txt' is not in the output_paths of the group") });

    const own = [".sdd/initiatives/goal-g-grp-b-1/context.yaml", ".sdd/initiatives/goal-g-grp-b-1/spec.md", ".sdd/audit/goal-g-grp-b-1.tsv", ".sdd/audit/resolved-issues.jsonl"];
    expect(merge(() => ["src/b.ts", "app/readme.md", "src/my-package.json", ...own].forEach((file) => write(file, "x\n")))).toMatchObject({ ok: true });
  }, SLOW);

  test("a reviewed edit with a nested .sdd folder, an approved package or an approved lockfile waits on its own branch", async () => {
    write("app/package.json", '{"name":"app"}\n');
    commitAll("app");
    const lock = "# reviewed\n";
    const groups = [group("a"), group("b", { output_paths: ["src/b.ts", "app/*", "app/sub/**"] })];
    await plannedGoal(groups);
    await replan(groups, { oss_proposals: [{ package: "zod", ecosystem: "npm", version: "3.23.0", license: "MIT", rationale: "r" }] });
    approveGoalOssAdoption({ rootDir: dir, goalId: GOAL, actor: "lead", allowLockfileHashes: { "app/bun.lock": new Bun.CryptoHasher("sha256").update(lock).digest("hex") } });
    const work = workers((brief, part) => {
      if (part !== "b" || brief.role !== "implementer") return;
      write("app/package.json", '{"name":"app","dependencies":{"zod":"3.23.0"}}\n', brief.cwd);
      write("app/bun.lock", lock, brief.cwd);
      write("app/sub/.sdd/a", "x\n", brief.cwd);
    });
    const res = await run({ mockHandler: work.handler });
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
    for (const file of ["app/package.json", "app/bun.lock", "app/sub/.sdd/a"]) expect(res.run.problemDetail).toContain(`'${file}' is `);
    expect(merges()).toEqual(["a"]);
    expect(groupSaved("b")).toMatchObject({ status: "executed", integrationIntentJson: null });
    expect(filesAt()).not.toContain("app/bun.lock");
  }, SLOW);
});

describe("#9: a plan that is put back", () => {
  for (const maxParallelGroups of [2, 1]) {
    test(`finds the paid edit where the other plan had left it (--max-parallel ${maxParallelGroups})`, async () => {
      const groups = [group("a"), group("b", { max_lines: 20 })];
      await plannedGoal(groups);
      const work = workers(async (brief, part) => {
        if (part !== "b" || brief.role !== "implementer") return;
        if (maxParallelGroups === 2) await until("a is executed", isExecuted("a"));
        write("src/b.ts", `export const value = () => 22;\n${"// long\n".repeat(400)}`, brief.cwd);
        return costing(1);
      });
      const go = () => run({ mockHandler: work.handler, maxParallelGroups });
      const held = { status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope", spentUsd: 1 };
      expect((await go()).run).toMatchObject({ ...held, planRevision: 1 });
      const paused = groupSaved("b")!;
      const goalFolder = path.join(dir, ".sdd/goals", GOAL);
      const first = fs.readFileSync(path.join(goalFolder, "plan.yaml"), "utf8");

      await replan(groups, { intent_restatement: "Every part returns its value" });
      expect((await go()).run).toMatchObject({ ...held, planRevision: 2 });
      expect(groupSaved("b", 1)).toMatchObject({ worktreeDir: null, branchName: null, baseSha: null, headSha: null });

      fs.writeFileSync(path.join(goalFolder, "plan.yaml"), first);
      expect((await go()).run).toMatchObject({ ...held, planRevision: 1 });
      expect(groupSaved("b")).toMatchObject({ planRevision: 1, status: "executing", baseSha: paused.baseSha, branchName: paused.branchName, worktreeDir: paused.worktreeDir, initiativeId: paused.initiativeId });
      expect(groupSaved("b", 2)).toMatchObject({ worktreeDir: null, branchName: null, baseSha: null, headSha: null });
      approveSize("b");
      expect((await go()).run).toMatchObject({ status: "VERIFIED", planRevision: 1, spentUsd: 1 });
      expect(work.builds("b")).toHaveLength(1);
      expect(at("src/b.ts")).toContain("long");
      nothingLeft();
    }, SLOW);
  }
});

describe("#10: findings of a build that the goal's branch was taken back from", () => {
  test("are told neither to the group that is built again, nor to those next to each other, nor to a repair", async () => {
    await plannedGoal([group("a"), group("b", after("a", "mutex")), group("c", after("a", "mutex"))]);
    const finding = (text: string, over: Step = () => {}): Step => {
      let reviews = 0;
      return (brief, part) => {
        const own = over(brief, part);
        if (own) return own;
        if (part !== "a") return;
        if (brief.role === "code_reviewer" && ++reviews === 1) return blocking(text, "src/a.ts");
        if (brief.role !== "implementer") return;
        write("src/a.ts", `// ${text} ${reviews}\nexport const value = () => 20;\n`, brief.cwd);
        return pass;
      };
    };
    expect((await run({ mockHandler: workers(finding("Discarded finding")).handler })).run.status).toBe("VERIFIED");
    const before = groupSaved("a")!;
    expect(inStore((s) => s.listSettledFindingsForRun(saved().runId)).map((f) => f.summary)).toEqual(["Discarded finding"]);

    git(["reset", "-q", "--hard", saved().baseSha], saved().worktreeDir!);
    let broken = true;
    const again = workers(finding("Kept finding", (brief, part) => {
      if (brief.role !== "implementer") return;
      if (isRepair(brief)) write("src/b.ts", "export const value = () => 22;\n", brief.cwd);
      else if (part === "b" && broken) write("src/b.ts", "export const value = () => 21;\n", brief.cwd);
      else return;
      broken = false;
      return pass;
    }));
    expect((await run({ mockHandler: again.handler })).run).toMatchObject({ status: "VERIFIED", planRevision: 1, repairsUsed: 1 });
    expect(groupSaved("a")).toMatchObject({ initiativeId: before.initiativeId, groupHash: before.groupHash });
    expect(groupSaved("a")!.headSha).not.toBe(before.headSha);
    const told = (calls: typeof again.calls) => calls.map((c) => (c.brief.settledFindings ?? []).join());
    expect(again.builds().length).toBeGreaterThanOrEqual(5); // a twice, b, c and the repair
    expect(told(again.builds()).join()).not.toContain("Discarded finding");
    const others = again.builds().filter((c) => isRepair(c.brief) || c.part === "b" || c.part === "c");
    expect(others).toHaveLength(3);
    for (const text of told(others)) expect(text).toContain("Kept finding");
  }, SLOW);
});

describe("#11: a call that starts next to one that still runs", () => {
  test("gets its headroom also when its group is the last one, so both stay within $10", async () => {
    const RUN = "goal-g-run1";
    const model = "claude-sonnet-5-5";
    // Enough calls that the expensive case of each role costs exactly this much
    for (const [role, usd] of [["implementer", 4.8], ["code_reviewer", 0.5]] as const) {
      for (let i = 0; i < 8; i++) {
        recordCall(dir, {
          source: "factory", project: "p", initiative: "earlier", run: "r", stage: "implementation", role, kind: "first", loop: "implementation", attempt: 1, driver: "claude-cli", model, effort: "medium",
          input: 10, cache_write: 0, cache_write_hour: 0, cache_read: 0, output: 10, seconds: 5, usd, basis: "reported", outcome: "pass",
        });
      }
    }
    const store = new GoalStore(dir, "p", GOAL);
    try {
      const caps: number[] = [];
      const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const over: WorkerDriver = {
        id: "claude-cli",
        dispatch: async (b) => {
          const usd = b.maxCostUsd!;
          started[caps.push(usd) - 1].resolve();
          await started[1].promise;
          return costing(usd * 1.1);
        },
      };
      let activeLanes = 2;
      const lane = (groupId: string) =>
        createGoalMeteredDriver({ driver: over, store, runId: RUN, planRevision: 1, groupId, initiativeId: `init-${groupId}`, limitUsd: 10, ledger: { rootDir: dir, project: "p" }, activeLanes: () => activeLanes });
      const brief = (role: WorkerBrief["role"]): WorkerBrief => ({ runId: RUN, role, stage: "implementation", model, effort: "medium", cwd: dir, workerPreamblePath: "w.md", pointers: [], objective: "x", timeoutMs: 60_000 });
      const first = lane("a").dispatch(brief("implementer"));
      await started[0].promise;
      activeLanes = 1;
      await Promise.all([first, lane("a").dispatch(brief("code_reviewer"))]);
      expect(caps).toEqual([8.1, 0.9]);
      expect(store.settledSpendUsd(RUN)).toBeLessThanOrEqual(10);
    } finally {
      store.close();
    }
  });
});

describe("#13: a second pair of groups that do not fit together", () => {
  test("is repaired in its own files, not in those of the pair that has passed", async () => {
    unitsProject();
    const both: Pick<GoalGroupSpec, "depends_on"> = { depends_on: [...after("a").depends_on!, ...after("b").depends_on!] };
    await plannedGoal([group("a"), group("b"), group("c", both), group("d", both)], { max_task_repairs: 1 });
    const work = withUnits({ d: "inch" }, () => offline);
    expect((await run({ mockHandler: work.handler })).run.status).not.toBe("VERIFIED");
    expect(merges()).toEqual(["a", "b", "c", "d"]);
    expect(testRuns()).toEqual(["cm-cm-none-none", "cm-cm-cm-inch"]);
    expect(owed()).toMatchObject({ groupIds: ["grp-c", "grp-d"], outputPaths: ["src/c.ts", "src/d.ts"], passedTreeSha: null });
    expect(activeRepairOf(saved())).toMatchObject({ allowedOutputPaths: ["src/c.ts", "src/d.ts"], combinedGroupIds: ["grp-c", "grp-d"] });

    const repair = withUnits({}, (brief) => {
      expect(brief.outputPaths).toEqual(["src/c.ts", "src/d.ts"]);
      write("src/d.ts", inUnit("d", "cm"), brief.cwd);
      return pass;
    });
    expect((await run({ mockHandler: repair.handler })).run).toMatchObject({ status: "VERIFIED", repairsUsed: 1 });
    expect(testRuns().at(-1)).toBe("cm-cm-cm-cm");
  }, SLOW);
});
