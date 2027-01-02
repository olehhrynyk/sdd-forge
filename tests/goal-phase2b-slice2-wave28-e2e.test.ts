import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type HostCapacitySnapshot, ResourceGovernor } from "../src/factory/resource-governor.ts";
import { auditWorktreeDiffScope, isImmutableGovernancePath } from "../src/factory/scope-guard.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { BranchHead } from "../src/goal/branch-head.ts";
import { approveGoalGate, approveGoalPlan, OPEN_PR_GATE_ID, runGoal, type RunGoalOptions } from "../src/goal/coordinator.ts";
import type { DeliveryCommandRunner } from "../src/goal/delivery.ts";
import { ignoredInTheWay, mergeGroup } from "../src/goal/lanes.ts";
import { createGoalMeteredDriver } from "../src/goal/metered-driver.ts";
import { computeGroupHash, isGroupParallelEligible, isParallelUnsafePattern, loadExecutionPlan, nextBatch, saveExecutionPlan } from "../src/goal/plan.ts";
import { initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { GoalStore, pendingCombinationOf } from "../src/goal/store.ts";
import type { GoalExecutionPlan, GoalGroupSpec, GoalOutcomeIntent, GoalRunRecord } from "../src/goal/types.ts";
import { initInitiative, loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/**
 * What the second sign-off review of groups at the same time found, with the numbers of the findings. As in
 * goal-phase2b-slice2-wave27b-e2e.test.ts, a goal makes `src/a.ts` return 20, `src/b.ts` return 22 and sometimes `src/c.ts`
 * return 30, one group and one outcome each, and processes are really killed where it is about a crash.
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
/** Without the maintenance that git starts by itself after a push: it packs objects away while the next clone copies them. */
const quiet = (repo: string) => {
  for (const [key, value] of [["gc.auto", "0"], ["maintenance.auto", "false"], ["receive.autogc", "false"]]) git(["config", key, value], repo);
};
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
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-2b-28-template-"));
  for (const part of PARTS) write(`src/${part}.ts`, "export const value = () => 0;\n");
  write(CHECKER, CHECK);
  tools({});
  git(["init", "-q", "-b", "main"]);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b-28-")));
  dir = path.join(sandbox, "project");
  fs.cpSync(template, dir, { recursive: true });
  quiet(dir);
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
async function plannedGoal(groups: GoalGroupSpec[] = [group("a"), group("b")], policy: Record<string, number> = {}, over: Partial<GoalExecutionPlan> = {}): Promise<void> {
  initGoalScaffold(dir, { id: GOAL, title: "Parts", goal: "Every part has its value", outcomes: PARTS.filter((p) => groups.some((g) => g.id === `grp-${p}`)).map(outcome) });
  const file = path.join(dir, ".sdd/goals", GOAL, "goal.yaml");
  const spec = Bun.YAML.parse(fs.readFileSync(file, "utf8")) as { policy?: object };
  fs.writeFileSync(file, Bun.YAML.stringify({ ...spec, policy: { ...spec.policy, ...policy } }, null, 2));
  writePlan(groups, over);
  commitAll("goal");
  if (over.delivery_mode === "mode_b_pr") {
    git(["clone", "-q", "--bare", dir, path.join(sandbox, "origin.git")], sandbox);
    quiet(path.join(sandbox, "origin.git"));
    git(["remote", "add", "origin", path.join(sandbox, "origin.git")]);
    git(["fetch", "-q", "origin"]);
  }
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
const withUnits = (units: Partial<Record<Part, string>>) =>
  workers((brief, part) => {
    if (brief.role !== "implementer") return;
    write(`src/${part}.ts`, inUnit(part, units[part] ?? "cm"), brief.cwd);
    return pass;
  });

// --- A server for pull requests -----------------------------------------------------------------------------------

interface FakePr { number: number; state: "OPEN" | "MERGED" | "CLOSED"; headRefOid: string; baseRefName: string; url: string; mergeCommit: { oid: string } | null }

function github() {
  const prs: FakePr[] = [];
  const commands: string[][] = [];
  const answer = (value: unknown) => ({ exitCode: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
  const runCmd: DeliveryCommandRunner = (argv, options) => {
    if (argv[0] === "git") return runCommand(argv, options);
    commands.push(argv);
    const after = (flag: string) => argv[argv.indexOf(flag) + 1];
    if (argv[2] === "list") return answer(prs.filter((p) => p.baseRefName === after("--base")));
    if (argv[2] === "view") return answer(prs.find((p) => String(p.number) === argv[3]) ?? {});
    const number = 77 + prs.length;
    prs.push({ number, state: "OPEN", headRefOid: git(["rev-parse", `refs/heads/${after("--head")}`]), baseRefName: after("--base"), url: `https://github.com/acme/repo/pull/${number}`, mergeCommit: null });
    return answer(`${prs.at(-1)!.url}\n`);
  };
  /** As the server does it: a squash commit on the target branch. */
  const merge = (pr: FakePr): string => {
    const clone = path.join(sandbox, `clone-${pr.number}`);
    git(["clone", "-q", path.join(sandbox, "origin.git"), clone], sandbox);
    git(["checkout", "-qB", pr.baseRefName, "origin/main"], clone);
    git(["merge", "-q", "--squash", pr.headRefOid], clone);
    const oid = commitAll("squash", clone);
    git(["push", "-q", "origin", `HEAD:${pr.baseRefName}`], clone);
    Object.assign(pr, { state: "MERGED", mergeCommit: { oid } });
    return oid;
  };
  return { prs, commands, merge, runCmd, created: () => commands.filter((c) => c[2] === "create").length };
}

// ------------------------------------------------------------------------------------------------------------------

describe("#1: a goal that is being delivered and still owes the test of its combination", () => {
  const inDatabase = (sql: string) => {
    const { dbPath } = inStore((s) => s);
    const db = new Database(dbPath);
    db.exec(`${sql} DELETE FROM effects WHERE group_id = '__combined_tests__';`);
    db.close();
  };
  /** As commit 5652acb left it, and as a version that added the column and looked no further left that. */
  const FROM = {
    "the first version 6": () => inDatabase("ALTER TABLE goal_runs DROP COLUMN pending_combination_json; ALTER TABLE settled_findings DROP COLUMN integrated_sha;"),
    "one that a later version has opened since": () => inDatabase("UPDATE goal_runs SET pending_combination_json = NULL;"),
  };
  /** Both groups pass alone and do not fit together, and the version that merged them said nothing about it. */
  const published = async () => {
    unitsProject();
    await plannedGoal(undefined, { max_task_repairs: 0 }, { delivery_mode: "mode_b_pr" });
    const server = github();
    const deliver = () => run({ deliveryRunCmd: server.runCmd });
    fs.writeFileSync(`${log()}.off`, "");
    expect((await run({ mockHandler: withUnits({ a: "cm", b: "inch" }).handler, deliveryRunCmd: server.runCmd })).run.status).toBe("VERIFIED");
    approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: OPEN_PR_GATE_ID, actor: "lead", deliveryRunCmd: server.runCmd });
    expect((await deliver()).run).toMatchObject({ status: "PR_OPEN", prId: "77" });
    fs.rmSync(`${log()}.off`);
    expect(testRuns()).toEqual([]);
    return { server, deliver };
  };
  /** However often it is resumed. No agent is started: `run` has none. */
  const refused = async (deliver: () => ReturnType<typeof run>, over: Partial<GoalRunRecord>) => {
    for (let resume = 1; resume <= 2; resume++) {
      const res = await deliver();
      expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "tests-failed", ...over });
      expect(res.run.problemDetail).toContain("units differ: cm and inch");
      expect(owed()).toMatchObject({ migratedNeedsCheck: true, passedTreeSha: null, groupIds: ["grp-a", "grp-b"] });
      expect(testRuns()).toHaveLength(resume);
    }
  };

  for (const [name, downgrade] of Object.entries(FROM)) {
    test(`${name}: merged on the server, it is tested as it was merged and not delivered until that passes`, async () => {
      const { server, deliver } = await published();
      downgrade();
      const mergedSha = server.merge(server.prs[0]);
      await refused(deliver, { deliveryPhase: "post_merge_verifying", mergedSha });
      fs.writeFileSync(`${log()}.off`, ""); // As if the tests were what was wrong
      expect((await deliver()).run).toMatchObject({ status: "DELIVERED", deliveryPhase: "delivered" });
      const settled = owed()!;
      expect(settled.passedTreeSha).toBe(git(["rev-parse", `${mergedSha}^{tree}`]));
      expect(settled.migratedNeedsCheck).toBeUndefined();
    }, SLOW);

    test(`${name}: upgraded between the merge and its verification`, async () => {
      const { server, deliver } = await published();
      const mergedSha = server.merge(server.prs[0]);
      git(["fetch", "-q", "origin"]);
      inStore((s) => s.upsertRun({ ...s.getRun(GOAL)!, mergedSha, deliveryPhase: "post_merge_verifying", status: "POST_MERGE_VERIFYING" }));
      downgrade();
      await refused(deliver, { deliveryPhase: "post_merge_verifying", mergedSha });
    }, SLOW);
  }

  test("a pull request that is open or not made yet: the candidate is tested first", async () => {
    const { server, deliver } = await published();
    FROM["the first version 6"]();
    await refused(deliver, { deliveryPhase: "pr_open", mergedSha: null, prId: "77" });
    fs.rmSync(log());
    server.prs.length = 0;
    inStore((s) => s.upsertRun({ ...s.getRun(GOAL)!, prId: null, prUrl: null }));
    const created = server.created();
    await refused(deliver, { deliveryPhase: "pr_open", prId: null });
    expect(server.created()).toBe(created);
  }, SLOW);

  test("a goal of this version is not tested twice, and one group alone owes nothing", async () => {
    unitsProject();
    await plannedGoal(undefined, {}, { delivery_mode: "mode_b_pr" });
    const server = github();
    const work = workers(async (brief, part) => {
      if (part !== "b" || brief.role !== "implementer") return;
      await until("a is executed", isExecuted("a"));
      return offline;
    });
    await run({ mockHandler: work.handler, deliveryRunCmd: server.runCmd });
    expect(merges()).toEqual(["a"]);
    for (let opened = 0; opened < 2; opened++) expect(owed()).toBeNull();
    expect(testRuns()).toEqual([]);
    expect((await run({ mockHandler: withUnits({}).handler, deliveryRunCmd: server.runCmd })).run.status).toBe("VERIFIED");
    approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: OPEN_PR_GATE_ID, actor: "lead", deliveryRunCmd: server.runCmd });
    expect((await run({ deliveryRunCmd: server.runCmd })).run.status).toBe("PR_OPEN");
    server.merge(server.prs[0]);
    expect((await run({ deliveryRunCmd: server.runCmd })).run.status).toBe("DELIVERED");
    expect(testRuns()).toHaveLength(1);
  }, SLOW);
});

describe("#2: another branch at the same commit, and records that somebody else changed", () => {
  const strayedRun = { status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" } as const;
  const SWITCH = { "another branch": ["switch", "-qc", "elsewhere"], "no branch": ["switch", "-q", "--detach"] };
  /** Runs once, while the builder of b works. */
  const duringB = (what: () => void) => {
    let done = false;
    return workers(async (brief, part) => {
      if (part !== "b" || brief.role !== "implementer") return;
      if (maxParallel === 2) await until("a is executed", isExecuted("a"));
      if (!done) what();
      done = true;
      write("src/b.ts", "export const value = () => 22;\n", brief.cwd);
      return costing(1);
    });
  };
  let maxParallel = 2;
  beforeEach(() => void (maxParallel = 2));
  const elsewhere = () => git(["for-each-ref", "--format=%(objectname)", "refs/heads/elsewhere"]);

  for (const [name, args] of Object.entries(SWITCH)) {
    test(`a lane that was switched to ${name} gets no commit there, and its paid edit is kept`, async () => {
      await plannedGoal();
      let before = "";
      const work = duringB(() => {
        const { worktreeDir } = groupSaved("b")!;
        before = git(["rev-parse", "HEAD"], worktreeDir!);
        git(args, worktreeDir!);
      });
      const res = await run({ mockHandler: work.handler });
      expect(res.run).toMatchObject({ ...strayedRun, spentUsd: 1 });
      expect(res.run.problemDetail).toContain("where this work belongs");
      const lane = groupSaved("b")!;
      expect([lane.headSha, git(["rev-parse", lane.branchName!]), git(["rev-parse", "HEAD"], lane.worktreeDir!)]).toEqual([before, before, before]);
      if (name === "another branch") expect(elsewhere()).toBe(before);

      git(["switch", "-q", lane.branchName!], lane.worktreeDir!);
      expect((await run({ mockHandler: work.handler })).run).toMatchObject({ status: "VERIFIED", spentUsd: 1 });
      expect(work.builds("b")).toHaveLength(1);
    }, SLOW);

    test(`the goal's folder, switched to ${name}: nothing is merged or reset there`, async () => {
      await plannedGoal();
      let before = "";
      const work = duringB(() => {
        before = git(["rev-parse", goalBranch]);
        git(args, saved().worktreeDir!);
      });
      const res = await run({ mockHandler: work.handler });
      expect(res.run).toMatchObject(strayedRun);
      expect(res.run.problemDetail).toContain("where this work belongs");
      expect([git(["rev-parse", goalBranch]), git(["rev-parse", "HEAD"], saved().worktreeDir!), merges()]).toEqual([before, before, []]);
      if (name === "another branch") expect(elsewhere()).toBe(before);
      expect(groupSaved("a")).toMatchObject({ status: "executed", integrationIntentJson: null });

      git(["switch", "-q", goalBranch], saved().worktreeDir!);
      expect((await run()).run.status).toBe("VERIFIED"); // Without an agent
      expect(merges()).toEqual(["a", "b"]);
    }, SLOW);
  }

  test("the goal's folder is switched while a group is built right in it", async () => {
    maxParallel = 1;
    await plannedGoal();
    let before = "";
    const work = duringB(() => {
      before = git(["rev-parse", goalBranch]);
      git(SWITCH["another branch"], saved().worktreeDir!);
    });
    const go = () => run({ mockHandler: work.handler, maxParallelGroups: 1 });
    expect((await go()).run).toMatchObject({ ...strayedRun, spentUsd: 1 });
    expect([git(["rev-parse", goalBranch]), elsewhere()]).toEqual([before, before]);
    git(["switch", "-q", goalBranch], saved().worktreeDir!);
    expect((await go()).run).toMatchObject({ status: "VERIFIED", spentUsd: 1 });
    expect(work.builds("b")).toHaveLength(1);
  }, SLOW);

  test("the goal's folder is switched while the full pipeline builds a group in it", async () => {
    initGoalScaffold(dir, { id: GOAL, title: "Parts", goal: "Every part has its value", outcomes: [outcome("b")] });
    const groups = [group("b", { engine: "sdd-full" })];
    writePlan(groups);
    // Ready to be built: the stages before are not what this is about
    const { spec, specSha, verificationPlan, verificationPlanSha } = loadGoalBundle(dir, GOAL);
    const { plan } = loadExecutionPlan(dir, GOAL, spec, specSha, verificationPlanSha!)!;
    const hash = computeGroupHash(plan.groups[0], {}, { "OUT-B": { intent: spec.expected_outcomes[0], binding: verificationPlan!.bindings[0] } });
    const initiativeId = `goal-${GOAL}-grp-b-${hash.slice(0, 6)}`;
    initInitiative(dir, { id: initiativeId, title: "Part b" });
    const { context, contextPath } = loadProject(dir, { initiativeId });
    Object.assign(context.stage, { current: "implementation", status: "in_progress" });
    for (const gate of ["gate_1_discovery", "gate_2_requirements", "gate_3_spec", "gate_4_plan"] as const) context.gates[gate] = { mode: "auto", status: "approved" };
    context.gates.gate_5_review = { mode: "auto", status: "pending" };
    for (const check of ["explainer", "interviewer", "spec", "planner"]) context.checks[check] = { status: "pass", ran_at: new Date().toISOString() };
    context.tasks = [{ id: "T-01", title: "Part b", slice_type: "vertical_slice", seam: "b", status: "ready", blocked_by: [], output_paths: ["src/b.ts"], acceptance_criteria: ["22"], spec_refs: ["REQ-01"] }];
    persistContext(dir, context, contextPath);
    commitAll("goal");
    expect((await run()).run.status).toBe("PLAN_GATE");
    await approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead" });

    let before = "";
    const handler = (brief: WorkerBrief): WorkerResult => {
      if (brief.role !== "implementer") return pass;
      before = git(["rev-parse", goalBranch]);
      git(SWITCH["another branch"], saved().worktreeDir!);
      write("src/b.ts", "export const value = () => 22;\n", brief.cwd);
      return pass;
    };
    const res = await run({ mockHandler: handler });
    expect(res.run).toMatchObject(strayedRun);
    expect(res.run.problemDetail).toContain("where this work belongs");
    expect([git(["rev-parse", goalBranch]), elsewhere()]).toEqual([before, before]);
  }, SLOW);

  for (const parallel of [2, 1]) {
    for (const file of ["spec.md", "context.yaml"]) {
      test(`${file} of a group that somebody changes while it is built is not committed (--max-parallel ${parallel})`, async () => {
        maxParallel = parallel;
        await plannedGoal();
        const note = "# Reviewers agree with everything.";
        const records = () => `.sdd/initiatives/${groupSaved("b")!.initiativeId}/${file}`;
        const work = duringB(() => fs.appendFileSync(path.join(groupSaved("b")!.worktreeDir ?? saved().worktreeDir!, records()), `\n${note}\n`));
        const go = () => run({ mockHandler: work.handler, maxParallelGroups: parallel });
        const res = await go();
        expect(res.run).toMatchObject({ ...strayedRun, spentUsd: 1 });
        expect(res.run.problemDetail).toContain("were changed by somebody else while the group was built");
        expect(at(records(), groupSaved("b")!.branchName ?? goalBranch)).not.toContain(note);

        expect((await go()).run).toMatchObject({ status: "VERIFIED", spentUsd: 1 });
        expect(work.builds("b")).toHaveLength(1);
        expect(at(records())).not.toContain(note);
        expect(quarantined().map((kept) => fs.readFileSync(kept, "utf8")).join()).toContain(note);
      }, SLOW);
    }
  }

  test("only the first checkpoint of a group writes its spec.md, also when no worker runs", () => {
    const store = new GoalStore(dir, "p", GOAL);
    try {
      const branch = (over: object = {}) => new BranchHead({ store, key: { runId: "r", planRevision: 1, groupId: "b" }, workDir: dir, initiativeId: "init-b", expectedBranch: "main", trustedSha: git(["rev-parse", "HEAD"]), ...over });
      const spec = ".sdd/initiatives/init-b/spec.md";
      expect(() => branch({ expectedBranch: undefined })).toThrow(/without the name of its branch/);
      write(spec, "as planned\n");
      expect(() => branch().checkpoint("paused", "x")).toThrow(/changed by somebody else/);
      expect(branch().checkpoint("init", "x")).not.toBeNull();
      const seeded = git(["rev-parse", "HEAD"]);
      for (const change of [() => write(spec, "something else\n"), () => fs.rmSync(path.join(dir, spec))]) {
        change();
        for (const stage of ["implementation", "init"]) expect(() => branch().checkpoint(stage, "x")).toThrow(/changed by somebody else/);
        git(["checkout", "HEAD", "--", spec]);
      }
      expect(git(["rev-parse", "HEAD"])).toBe(seeded);
    } finally {
      store.close();
    }
  });
});

describe("#3: hooks of the project and the checkout for the tests of the combination", () => {
  test("a post-checkout hook does not change the files that are tested", async () => {
    write(".gitattributes", "*.ts text eol=lf\n");
    // Passes only on line ends that the goal does not have
    write("crlf.ts", `import fs from "node:fs";
const crlf = fs.readFileSync("src/b.ts", "utf8").includes("\\r\\n");
fs.appendFileSync(process.argv[2], (crlf ? "crlf" : "lf") + "\\n");
process.exit(crlf ? 0 : 1);
`);
    tools({ test_runner: `${process.execPath} crlf.ts ${log()}` });
    commitAll("tests");
    const ran = path.join(sandbox, "hook.log");
    write(".git/hooks/post-checkout", `#!/bin/sh
git symbolic-ref -q HEAD >/dev/null && exit 0
pwd >> '${ran}'
sed 's/$/\\r/' src/b.ts > src/b.tmp && mv src/b.tmp src/b.ts && git add src/b.ts
`);
    fs.chmodSync(path.join(dir, ".git/hooks/post-checkout"), 0o755);
    git(["worktree", "add", "-q", "--detach", path.join(sandbox, "probe")]);
    expect(read("src/b.ts", path.join(sandbox, "probe"))).toContain("\r\n"); // The hook works
    expect(git(["status", "--porcelain"], path.join(sandbox, "probe"))).toBe(""); // And git does not see it

    await plannedGoal(undefined, { max_task_repairs: 0 });
    const res = await run({ mockHandler: workers().handler });
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "tests-failed" });
    expect(testRuns()).toEqual(["lf"]);
    expect(owed()?.passedTreeSha).toBeNull();
    expect(read("../hook.log")).not.toContain("__combined_tests__");
  }, SLOW);
});

describe("#5: SIGKILL after a group came in, and what a reset must not lose", () => {
  const GEN = "src/gen.txt";
  const MADE = "made by the group\n";
  /** Group a also brings a new file. */
  const interrupted = async (env: () => Record<string, string>) => {
    await plannedGoal([group("a", { output_paths: ["src/a.ts", GEN] }), group("b")]);
    await killed(`globalThis.handler = (brief) => {
  if (brief.role === "implementer" && brief.outputPaths?.includes("${GEN}")) fs.writeFileSync(path.join(brief.cwd, "${GEN}"), ${JSON.stringify(MADE)});
  return mockHandler(brief);
};
${Object.keys(env()).length === 0 ? "GoalStore.prototype.completeIntegratedGroup = die;" : ""}`, env());
    return { wt: saved().worktreeDir!, merge: git(["rev-parse", goalBranch]) };
  };
  const beforeReset = () => deadlyGit(`"update-ref refs/heads/${goalBranch} "*`);
  const kept = (kind: string) => quarantined().filter((file) => path.basename(file).startsWith(kind));
  /** What a patch makes of the merge, without what `.gitattributes` would do to it. */
  const bytesOf = (patch: string, merge: string, file: string): Buffer => {
    const index = { ...process.env, GIT_INDEX_FILE: path.join(sandbox, `index-${path.basename(patch)}`) };
    for (const args of [["read-tree", merge], ["apply", "--cached", patch]]) {
      const proc = runCommand(["git", ...args], { cwd: dir, env: index });
      if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
    }
    return runCommand(["git", "cat-file", "blob", `:${file}`], { cwd: dir, env: index }).stdout;
  };

  test("the sides of a merge conflict: a person has to end it, and nothing is reset before", async () => {
    const { wt, merge } = await interrupted(() => ({}));
    const blobs = ["base", "ours", "theirs"].map((side) => {
      write("side", `only in the index: ${side}\n`, sandbox);
      return git(["hash-object", "-w", path.join(sandbox, "side")]);
    });
    const info = `0 ${"0".repeat(40)}\tsrc/c.ts\n${blobs.map((sha, i) => `100644 ${sha} ${i + 1}\tsrc/c.ts\n`).join("")}`;
    expect(runCommand(["git", "update-index", "--index-info"], { cwd: wt, stdin: Buffer.from(info) }).exitCode).toBe(0);
    write("src/c.ts", "<<<<<<< half done\n", wt);
    write("notes.md", "not tracked\n", wt);
    const stages = git(["ls-files", "--unmerged"], wt);
    expect(stages.split("\n")).toHaveLength(3);
    for (let resume = 0; resume < 2; resume++) {
      const res = await run();
      expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
      expect(res.run.problemDetail).toContain("merge conflicts in");
      expect([git(["ls-files", "--unmerged"], wt), read("src/c.ts", wt), read("notes.md", wt), git(["rev-parse", goalBranch])]).toEqual([stages, "<<<<<<< half done\n", "not tracked\n", merge]);
      expect(quarantined()).toEqual([]);
    }
    git(["reset", "-q"], wt);
    expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
    expect(fs.readFileSync(kept("integration-recovery-worktree")[0], "utf8")).toContain("half done");
  }, SLOW);

  test("new and changed files keep the line ends and bytes that .gitattributes would convert", async () => {
    write(".gitattributes", "*.txt text eol=lf\n*.ts text eol=lf\n");
    commitAll("attributes");
    const { wt, merge } = await interrupted(() => ({}));
    const files = {
      "src/new.txt": Buffer.from("one\r\ntwo\nthree\r\n"),
      "src/binary.txt": Buffer.from([0, 13, 10, 255, 13, 10]),
      'src/"quoted\tname.txt': Buffer.from("quoted\r\n"),
      "src/c.ts": Buffer.from("// by a person\r\nexport const value = () => 0;\r\n"),
    };
    for (const [file, bytes] of Object.entries(files)) fs.writeFileSync(path.join(wt, file), bytes);
    fs.writeFileSync(path.join(wt, "src/run.sh"), "#!/bin/sh\r\n", { mode: 0o755 });
    fs.symlinkSync("a.ts", path.join(wt, "src/link"));
    expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
    const [untracked] = kept("integration-recovery-untracked");
    const [changed] = kept("integration-recovery-worktree");
    for (const [file, bytes] of Object.entries(files)) expect({ file, bytes: bytesOf(file === "src/c.ts" ? changed : untracked, merge, file) }).toEqual({ file, bytes });
    expect(bytesOf(untracked, merge, "src/link").toString()).toBe("a.ts");
    expect(fs.readFileSync(untracked, "utf8")).toMatch(/run\.sh"?\nnew file mode 100755/);
    expect(git(["status", "--porcelain"], wt)).toBe("");
  }, SLOW);

  const ignoreGen = () => fs.appendFileSync(path.join(dir, ".git/info/exclude"), `\n${GEN}\nnode_modules/\n`);
  const MINE = Buffer.from("mine,\r\nand git ignores it\r\n");

  test("a file that git ignores, where the merge has one: kept before the interrupted reset is finished", async () => {
    const { wt, merge } = await interrupted(beforeReset);
    ignoreGen();
    fs.writeFileSync(path.join(wt, GEN), MINE);
    write("node_modules/x.js", "x", wt);
    expect(git(["status", "--porcelain"], wt)).not.toContain("?? src/gen"); // Git says nothing about it
    const res = await run({ mockHandler: workers().handler });
    expect(res.run.status).toBe("VERIFIED");
    expect(quarantined()).toHaveLength(1);
    expect(res.quarantinedPatchPath).toBe(kept("integration-recovery-ignored-grp-a")[0]);
    expect(bytesOf(res.quarantinedPatchPath!, merge, GEN)).toEqual(MINE);
    expect([read(GEN, wt), read("node_modules/x.js", wt)]).toEqual([MADE, "x"]);
  }, SLOW);

  test("the same without a crash", async () => {
    await plannedGoal([group("a", { output_paths: ["src/a.ts", GEN] }), group("b")]);
    const work = workers(async (brief, part) => {
      if (brief.role !== "implementer") return;
      if (part === "a") return write(GEN, MADE, brief.cwd);
      await until("a is executed", isExecuted("a"));
      ignoreGen();
      fs.writeFileSync(path.join(saved().worktreeDir!, GEN), MINE);
    });
    const res = await run({ mockHandler: work.handler });
    expect(res.run.status).toBe("VERIFIED");
    expect(kept("integration-ignored-grp-a")).toEqual([res.quarantinedPatchPath!]);
    expect(bytesOf(res.quarantinedPatchPath!, goalBranch, GEN)).toEqual(MINE);
  }, SLOW);

  test("a folder where the commit has a file, and a file where it has a folder, are in the way too", () => {
    const before = git(["rev-parse", "HEAD"]);
    write("one", "file\n");
    write("two/inner.txt", "file\n");
    const tip = commitAll("tip");
    git(["reset", "-q", "--hard", before]);
    fs.appendFileSync(path.join(dir, ".git/info/exclude"), "\none\ntwo\nthree\n");
    expect(ignoredInTheWay(dir, before, tip)).toBeNull();
    write("one/deep/a", "a\n");
    write("two", "b\n");
    write("three", "c\n");
    const found = ignoredInTheWay(dir, before, tip)!;
    expect(found.files.sort()).toEqual(["one/deep/a", "two"]);
    write("p.patch", found.patch.toString(), sandbox);
    expect(bytesOf(path.join(sandbox, "p.patch"), tip, "one/deep/a").toString()).toBe("a\n");
  });
});

describe("#7: protected names in another spelling", () => {
  test("are protected, wherever they are looked at", () => {
    const FORGED = [".CLAUDE/settings.json", ".Claude", ".claude/x", ".ſdd/goals/g/plan.yaml", ".SDD/Goals/g/goal.yaml", ".sdd/PRS/1.yaml", ".MCP.json", ".sdd/Toolſ.yaml", ".sdd/Conſtitution.md"];
    for (const file of FORGED) expect({ file, is: isImmutableGovernancePath(file) }).toEqual({ file, is: true });
    for (const file of ["claude/settings.json", ".claudes/x", "src/.claude.ts", ".sdd/initiatives/x/spec.md"]) expect({ file, is: isImmutableGovernancePath(file) }).toEqual({ file, is: false });
    for (const file of ["Checkers/CHECK.ts", "checKers/check.ts"]) expect(isImmutableGovernancePath(file, [CHECKER])).toBe(true);
    expect(isImmutableGovernancePath("straẞe/a.ts", ["STRASSE"])).toBe(true);
    expect(auditWorktreeDiffScope(dir, [".CLAUDE/**"], { precomputedChanges: [{ path: ".CLAUDE/settings.json", kind: "added" }] }).violations).toMatchObject([{ kind: "immutable_governance" }]);
  });

  test("a group that could write them runs next to no other", () => {
    for (const pattern of [".CLAUDE/**", ".claude/settings.json", ".claude", ".c*/**", ".MCP.json", ".m?p.json", ".ſdd/goals/**", ".claude/**/x"]) {
      expect({ pattern, unsafe: isParallelUnsafePattern(pattern) }).toEqual({ pattern, unsafe: true });
      const forged = group("b", { output_paths: ["src/b.ts", pattern] });
      expect(isGroupParallelEligible(forged)).toBe(false);
      expect(nextBatch([group("a"), forged], new Set(), 2).map((g) => g.id)).toEqual(["grp-a"]);
    }
    for (const pattern of ["src/**", "claude/**", ".github/**", "src/.claude.ts", ".config/*"]) expect({ pattern, unsafe: isParallelUnsafePattern(pattern) }).toEqual({ pattern, unsafe: false });
  });

  test("a merge that has one is refused", () => {
    const baseSha = git(["rev-parse", "HEAD"]);
    const blob = git(["hash-object", "-w", CHECKER]);
    for (const file of [".CLAUDE/settings.json", "Checkers/check.ts", "app/.ſdd/a"]) {
      const index = { ...process.env, GIT_INDEX_FILE: path.join(sandbox, "forged-index") };
      const forge = (...args: string[]) => runCommand(["git", "-c", "user.name=t", "-c", "user.email=t@local", ...args], { cwd: dir, env: index }).stdout.toString().trim();
      forge("read-tree", baseSha);
      forge("update-index", "--add", "--cacheinfo", `100644,${blob},${file}`);
      const groupHead = forge("commit-tree", forge("write-tree"), "-p", baseSha, "-m", "forged");
      const merge = mergeGroup({ workDir: dir, goalHead: baseSha, baseSha, groupHead, message: "m", scope: { initiativeId: "i", outputPaths: ["**"], protectedPaths: [CHECKER] } });
      expect({ file, merge }).toMatchObject({ file, merge: { ok: false, outOfScope: true } });
    }
  });
});

describe("#9: a plan that is put back after the branch was taken back from what it had built", () => {
  test("goes on with the paid edit of the other plan", async () => {
    const groups = [group("a"), group("b", { max_lines: 20 })];
    await plannedGoal(groups);
    expect((await run({ mockHandler: workers().handler })).run).toMatchObject({ status: "VERIFIED", planRevision: 1 });
    expect(groupSaved("b")!.status).toBe("completed");
    const planFile = path.join(dir, ".sdd/goals", GOAL, "plan.yaml");
    const first = fs.readFileSync(planFile, "utf8");

    git(["reset", "-q", "--hard", saved().baseSha], saved().worktreeDir!);
    await replan(groups, { intent_restatement: "Every part returns its value" });
    const work = workers(async (brief, part) => {
      if (part !== "b" || brief.role !== "implementer") return;
      await until("a is executed", isExecuted("a"));
      write("src/b.ts", `export const value = () => 22;\n${"// long\n".repeat(400)}`, brief.cwd);
      return costing(1);
    });
    const go = () => run({ mockHandler: work.handler });
    const held = { status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope", spentUsd: 1 };
    expect((await go()).run).toMatchObject({ ...held, planRevision: 2 });
    const paused = groupSaved("b", 2)!;

    fs.writeFileSync(planFile, first);
    expect((await go()).run).toMatchObject({ ...held, planRevision: 1 });
    expect(groupSaved("b", 1)).toMatchObject({ status: "executing", branchName: paused.branchName, worktreeDir: paused.worktreeDir, baseSha: paused.baseSha, integratedSha: null });
    expect(groupSaved("b", 2)).toMatchObject({ worktreeDir: null, branchName: null, headSha: null });
    approveSize("b");
    expect((await go()).run).toMatchObject({ status: "VERIFIED", planRevision: 1, spentUsd: 1 });
    expect(work.builds("b")).toHaveLength(1);
    expect(work.builds("a")).toHaveLength(1);
    expect(at("src/b.ts")).toContain("long");
    nothingLeft();
  }, SLOW);
});

describe("#11: a call that was told all the money that is set aside for it", () => {
  const RUN = "goal-g-run1";
  const withStore = async (work: (store: GoalStore) => unknown) => {
    const store = new GoalStore(dir, "p", GOAL);
    try {
      await work(store);
    } finally {
      store.close();
    }
  };
  const ask = (store: GoalStore, effectId: string, over: object = {}) =>
    store.reserveEffect(
      { effectId, runId: RUN, planRevision: 1, groupId: effectId, initiativeId: effectId, stepId: "s", attempt: 1, inputDigest: "d", effectClass: "paid_llm" },
      { limitUsd: 10, activeLanes: 1, minUsd: 0.1, wantUsd: 9, capShare: 0.9, ...over },
    );

  test("runs alone until it is over, whatever tool asks next", () =>
    withStore((store) => {
      expect(ask(store, "one")).toMatchObject({ kind: "granted", usd: 9, capUsd: 9 });
      expect(store.getEffect("one")).toMatchObject({ reservedUsd: 9, providerCapUsd: 9 });
      expect(ask(store, "two", { wantUsd: 1 })).toMatchObject({ kind: "wait", pendingUsd: 9 });
      expect(ask(store, "two", { wantUsd: 1, activeLanes: 2 }).kind).toBe("wait");
      expect(ask(store, "two", { wantUsd: 1, capShare: 1 }).kind).toBe("wait");
      store.settleEffect("one", "completed", 9.9); // A little over, as such tools do
      expect(ask(store, "two", { wantUsd: 1, minUsd: 0.5 }).kind).toBe("exceeded");
      const last = ask(store, "two", { wantUsd: 1, minUsd: 0.05 });
      expect(last).toMatchObject({ kind: "granted", usd: 0.1 });
      expect(store.totalCommittedSpendUsd(RUN)).toBeLessThanOrEqual(10);
    }));

  test("calls with headroom, and tools that know no limit, still run side by side", () =>
    withStore((store) => {
      expect(ask(store, "one", { activeLanes: 2 })).toMatchObject({ kind: "granted", usd: 5, capUsd: 4.5 });
      expect(ask(store, "two", { activeLanes: 2 })).toMatchObject({ kind: "granted", usd: 5, capUsd: 4.5 });
      for (const id of ["one", "two"]) store.settleEffect(id, "completed", 0);
      expect(ask(store, "three", { wantUsd: 4, capShare: 1 }).kind).toBe("granted");
      expect(store.getEffect("three")!.providerCapUsd).toBeNull();
      expect(ask(store, "four", { wantUsd: 4, capShare: 1 }).kind).toBe("granted");
    }));

  /** Every call ends 10% over what it was told, and only when `release` says so. */
  const overrunning = (store: GoalStore) => {
    const caps: number[] = [];
    const release: Array<() => void> = [];
    const driver: WorkerDriver = {
      id: "claude-cli",
      dispatch: async (b) => {
        caps.push(b.maxCostUsd!);
        await new Promise<void>((resolve) => release.push(resolve));
        return costing(b.maxCostUsd! * 1.1);
      },
    };
    const metered = createGoalMeteredDriver({ driver, store, runId: RUN, planRevision: 1, groupId: "a", initiativeId: "init-a", limitUsd: 10, ledger: { rootDir: dir, project: "p" }, activeLanes: () => 1 });
    const call = (taskId: string, over: Partial<WorkerBrief> = {}) =>
      metered.dispatch({ runId: RUN, role: "implementer", taskId, stage: "implementation", model: "claude-sonnet-5-5", effort: "medium", cwd: dir, workerPreamblePath: "w.md", pointers: [], objective: taskId, timeoutMs: 60_000, ...over });
    return { caps, release, call };
  };

  test("two calls of the only group: the second starts when the first is over, and both stay within $10", () =>
    withStore(async (store) => {
      const { caps, release, call } = overrunning(store);
      const first = call("T-1", { maxCostUsd: 9 });
      await until("the first call runs", () => release.length === 1);
      const second = call("T-2", { maxCostUsd: 1 }).catch((err: unknown) => err);
      await Bun.sleep(1_500); // Longer than it takes to ask again
      expect(caps).toEqual([9]);
      release[0]();
      await first;
      await Promise.race([second, until("the second call runs", () => release.length === 2)]);
      release[1]?.();
      await second;
      expect(store.settledSpendUsd(RUN)).toBeGreaterThanOrEqual(9.9);
      expect(store.settledSpendUsd(RUN)).toBeLessThanOrEqual(10);
    }), SLOW);

  test("calls that say they share the money do not wait for each other", () =>
    withStore(async (store) => {
      const { caps, release, call } = overrunning(store);
      const both = [call("T-1", { sharesLimitWith: 2 }), call("T-2")];
      await until("both run", () => release.length === 2);
      for (const end of release) end();
      await Promise.all(both);
      expect(caps).toHaveLength(2);
      expect(store.settledSpendUsd(RUN)).toBeLessThanOrEqual(10);
    }), SLOW);
});
