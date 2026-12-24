import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type HostCapacitySnapshot, ResourceGovernor } from "../src/factory/resource-governor.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import { BranchHead } from "../src/goal/branch-head.ts";
import { approveGoalGate, approveGoalPlan, OPEN_PR_GATE_ID, runGoal, type RunGoalOptions } from "../src/goal/coordinator.ts";
import type { DeliveryCommandRunner } from "../src/goal/delivery.ts";
import { editedBytes, leftoversAfterMerge, removeLane } from "../src/goal/lanes.ts";
import { computeGroupHash, loadExecutionPlan, saveExecutionPlan } from "../src/goal/plan.ts";
import { initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { GoalStore, pendingCombinationOf } from "../src/goal/store.ts";
import type { GoalExecutionPlan, GoalGroupSpec, GoalOutcomeIntent } from "../src/goal/types.ts";
import { initInitiative, loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/**
 * What the third sign-off review of groups at the same time found, with the numbers of the findings. As in
 * goal-phase2b-slice2-wave28-e2e.test.ts, a goal makes `src/a.ts` return 20 and `src/b.ts` return 22, one group and one
 * outcome each, and processes are really killed where it is about a crash.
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
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-2b-29-template-"));
  for (const part of PARTS) write(`src/${part}.ts`, "export const value = () => 0;\n");
  write(CHECKER, CHECK);
  tools({});
  git(["init", "-q", "-b", "main"]);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b-29-")));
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
/** The merge commits of groups on the goal's branch, oldest first. */
const merges = () => git(["log", "--first-parent", "--reverse", "--merges", "--format=%s", goalBranch]).split("\n").filter((s) => s.includes("integrate group")).map((s) => s.replace(/.*group grp-/, ""));
const at = (file: string, ref = goalBranch) => git(["show", `${ref}:${file}`]);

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
  return { runCmd, created: () => commands.filter((c) => c[2] === "create").length };
}

// ------------------------------------------------------------------------------------------------------------------

/** Every file of the store of git objects of the project, also what no commit has. */
const gitHas = (content: Buffer): boolean => {
  fs.writeFileSync(path.join(sandbox, "probe"), content);
  const sha = git(["hash-object", "--no-filters", path.join(sandbox, "probe")]);
  return runCommand(["git", "cat-file", "-e", sha], { cwd: dir }).exitCode === 0;
};
const kept = (kind: string) => quarantined().filter((file) => path.basename(file).startsWith(kind));
/** What a patch makes of a commit, without what `.gitattributes` would do to it. */
const bytesOf = (patch: string, commit: string, file: string): Buffer => {
  const index = { ...process.env, GIT_INDEX_FILE: path.join(sandbox, `index-${path.basename(patch)}`) };
  for (const args of [["read-tree", commit], ["apply", "--cached", patch]]) {
    const proc = runCommand(["git", ...args], { cwd: dir, env: index });
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  }
  return runCommand(["git", "cat-file", "blob", `:${file}`], { cwd: dir, env: index }).stdout;
};
const refusedRun = { status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" } as const;

// ------------------------------------------------------------------------------------------------------------------

describe("#1: the test runner is the one that is delivered, and nothing leaves before it has passed", () => {
  /** Both groups pass alone and do not fit together, which an earlier version (commit 5652acb) did not look at. */
  const verifiedByEarlierVersion = async (over: Partial<GoalExecutionPlan>) => {
    unitsProject();
    await plannedGoal(undefined, { max_task_repairs: 0 }, over);
    const server = github();
    fs.writeFileSync(`${log()}.off`, "");
    expect((await run({ mockHandler: withUnits({ a: "cm", b: "inch" }).handler, deliveryRunCmd: server.runCmd })).run.status).toBe("VERIFIED");
    fs.rmSync(`${log()}.off`);
    return { server, deliver: () => run({ deliveryRunCmd: server.runCmd }) };
  };
  const downgrade = () => {
    const { dbPath } = inStore((s) => s);
    const db = new Database(dbPath);
    db.exec("ALTER TABLE goal_runs DROP COLUMN pending_combination_json; ALTER TABLE settled_findings DROP COLUMN integrated_sha; DELETE FROM effects WHERE group_id = '__combined_tests__';");
    db.close();
  };
  /** Git says nothing about it, and the candidate still has the runner. */
  const hideRunner = () => {
    const { worktreeDir } = saved();
    git(["update-index", "--assume-unchanged", ".sdd/tools.yaml"], worktreeDir!);
    write(".sdd/tools.yaml", 'version: "0.1.0"\ncapabilities: {}\n', worktreeDir!);
    expect(git(["status", "--porcelain"], worktreeDir!)).toBe("");
    expect(at(".sdd/tools.yaml")).toContain("combo.ts");
  };

  test("a hidden test runner, an approved pull request and a database from before: no pull request", async () => {
    const { server, deliver } = await verifiedByEarlierVersion({ delivery_mode: "mode_b_pr" });
    approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: OPEN_PR_GATE_ID, actor: "lead", deliveryRunCmd: server.runCmd });
    downgrade();
    hideRunner();
    for (let resume = 1; resume <= 2; resume++) {
      const res = await deliver();
      expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "tests-failed", deliveryPhase: "none", prId: null });
      expect(res.run.problemDetail).toContain("units differ: cm and inch");
      expect(owed()).toMatchObject({ migratedNeedsCheck: true, passedTreeSha: null });
      expect(testRuns()).toHaveLength(resume);
    }
    expect(server.created()).toBe(0);
    expect(git(["ls-remote", "--heads", "origin", goalBranch])).toBe("");

    fs.writeFileSync(`${log()}.off`, ""); // As if the tests were what was wrong
    expect((await deliver()).run).toMatchObject({ status: "PR_OPEN", prId: "77" });
    expect(owed()!.passedTreeSha).toBe(saved().candidateTreeSha);
  }, SLOW);

  test("the same for a goal that is handed over, also when that has happened already", async () => {
    const { deliver } = await verifiedByEarlierVersion({});
    approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: "gate_6_promote", actor: "lead" });
    const untested = () => inStore((s) => s.upsertRun({ ...s.getRun(GOAL)!, status: "HANDED_OFF", pendingCombinationJson: JSON.stringify({ ...owed()!, passedTreeSha: null }) }));
    downgrade();
    untested();
    hideRunner();
    expect((await deliver()).run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "tests-failed" });
    fs.writeFileSync(`${log()}.off`, "");
    expect((await deliver()).run.status).toBe("HANDED_OFF");
    expect(owed()!.passedTreeSha).toBe(saved().candidateTreeSha);
  }, SLOW);

  test("worktree_setup is the one of the candidate too, and a project without tests is handed over as before", async () => {
    const marker = path.join(sandbox, "setup.log");
    unitsProject({ worktree_setup: `touch prepared.log && pwd >> '${marker}'` });
    fs.appendFileSync(path.join(dir, ".git/info/exclude"), "\nprepared.log\n");
    await plannedGoal();
    const work = workers(async (brief, part) => {
      if (part !== "b" || brief.role !== "implementer") return;
      await until("a is executed", isExecuted("a"));
      hideRunner();
    });
    expect((await run({ mockHandler: work.handler })).run.status).toBe("VERIFIED");
    expect(testRuns()).toHaveLength(1);
    expect(fs.readFileSync(marker, "utf8")).toContain("__combined_tests__"); // Outside of that checkout, which is gone by now
  }, SLOW);

  test("without a test runner in the candidate nothing is owed that could be run", async () => {
    await plannedGoal();
    expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
    approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: "gate_6_promote", actor: "lead" });
    for (let i = 0; i < 2; i++) expect((await run()).run.status).toBe("HANDED_OFF");
    expect(events.filter((e) => e.includes("No project test_runner"))).toHaveLength(2); // Once a run that looks
  }, SLOW);
});

describe("#2: records that somebody changes while an edit is made or reviewed", () => {
  const NOTE = "external_unreviewed: true";
  const recordOf = (part: Part, file: string) => {
    const { initiativeId, worktreeDir } = groupSaved(part)!;
    const rel = `.sdd/initiatives/${initiativeId}/${file}`;
    return { rel, full: path.join(worktreeDir ?? saved().worktreeDir!, rel) };
  };

  for (const maxParallelGroups of [2, 1]) {
    for (const file of ["context.yaml", "spec.md"]) {
      test(`${file} during the review of a direct fix (--max-parallel ${maxParallelGroups}): refused, and the paid edit is kept`, async () => {
        await plannedGoal();
        let done = false;
        const work = workers(async (brief, part) => {
          if (part !== "b") return;
          if (brief.role === "implementer") {
            if (maxParallelGroups === 2) await until("a is executed", isExecuted("a"));
            write("src/b.ts", "export const value = () => 22;\n", brief.cwd);
            return costing(1);
          }
          if (!brief.stage.startsWith("pre_merge_review") || done) return;
          done = true;
          fs.appendFileSync(recordOf("b", file).full, `\n${NOTE}\n`);
        });
        const go = () => run({ mockHandler: work.handler, maxParallelGroups });
        const res = await go();
        expect(res.run).toMatchObject({ ...refusedRun, spentUsd: 1 });
        expect(res.run.problemDetail).toContain("were changed by somebody else while the group was built");
        const { rel, full } = recordOf("b", file);
        expect(fs.readFileSync(full, "utf8")).toContain(NOTE); // Nobody has written over it
        expect(at(rel, groupSaved("b")!.branchName ?? goalBranch)).not.toContain(NOTE);

        expect((await go()).run).toMatchObject({ status: "VERIFIED", spentUsd: 1 });
        expect(work.builds("b")).toHaveLength(1);
        expect(git(["log", "--format=%H", `-S${NOTE}`, goalBranch])).toBe("");
        expect(quarantined().map((q) => fs.readFileSync(q, "utf8")).join()).toContain(NOTE);
      }, SLOW);
    }
  }

  test("a review that refuses the edit does not take the change along either", async () => {
    await plannedGoal([group("b")]);
    let reviews = 0;
    const work = workers((brief) => {
      if (!brief.stage.startsWith("pre_merge_review") || reviews++ > 0) return;
      fs.appendFileSync(recordOf("b", "context.yaml").full, `\n${NOTE}\n`);
      return { ...pass, ok: false, issues: [{ id: "R-1", axis: "standards", severity: "blocking", description: "no", evidence: "src/b.ts", status: "open" }] };
    });
    expect((await run({ mockHandler: work.handler })).run).toMatchObject(refusedRun);
    expect((await run({ mockHandler: work.handler })).run.status).toBe("VERIFIED");
    expect(git(["log", "--format=%H", `-S${NOTE}`, goalBranch])).toBe("");
  }, SLOW);

  /** Planned already: the stages before are not what this is about. */
  const readyForFullPipeline = async () => {
    initGoalScaffold(dir, { id: GOAL, title: "Parts", goal: "Every part has its value", outcomes: [outcome("b")] });
    writePlan([group("b", { engine: "sdd-full" })]);
    const { spec, specSha, verificationPlan, verificationPlanSha } = loadGoalBundle(dir, GOAL);
    const { plan } = loadExecutionPlan(dir, GOAL, spec, specSha, verificationPlanSha!)!;
    const hash = computeGroupHash(plan.groups[0], {}, { "OUT-B": { intent: spec.expected_outcomes[0], binding: verificationPlan!.bindings[0] } });
    const initiativeId = `goal-${GOAL}-grp-b-${hash.slice(0, 6)}`;
    initInitiative(dir, { id: initiativeId, title: "Part b" });
    write(`.sdd/initiatives/${initiativeId}/spec.md`, "# Part b\n\n- REQ-01: b is 22\n");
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
  };
  /** Which call the change comes with. The last one is in the goal's own folder. */
  const DURING: Record<string, (brief: WorkerBrief) => boolean> = {
    "the implementer": (brief) => brief.role === "implementer",
    "the review before the merge": (brief) => brief.stage.startsWith("pre_merge_review"),
    "the review of the whole change": (brief) => brief.role === "reviewer_spec",
  };
  for (const [name, isIt] of Object.entries(DURING)) {
    for (const file of ["spec.md", "context.yaml"]) {
      test(`${file} of the full pipeline during ${name}: refused, and not committed`, async () => {
        await readyForFullPipeline();
        let done = false;
        const work = workers((brief) => {
          if (brief.role === "implementer") write("src/b.ts", "export const value = () => 22;\n", brief.cwd);
          if (!done && isIt(brief)) {
            done = true;
            fs.appendFileSync(recordOf("b", file).full, `\n${NOTE}\n`);
          }
          return pass;
        });
        const res = await run({ mockHandler: work.handler });
        expect(done).toBe(true);
        expect(res.run).toMatchObject(refusedRun);
        expect(res.run.problemDetail).toContain("changed by somebody else");
        expect((await run({ mockHandler: work.handler })).run.status).toBe("VERIFIED");
        expect(git(["log", "--format=%H", `-S${NOTE}`, goalBranch])).toBe("");
        expect(work.calls.filter((c) => c.brief.role === "implementer")).toHaveLength(1);
      }, SLOW);
    }
  }
});

describe("#3: a lane or a branch that is not what it was", () => {
  const FILE = "src/only-here.txt";
  const BYTES = Buffer.from("not in\r\nany commit\n\0");
  /** While b is built, the finished lane of a is changed. */
  const whileAWaits = (what: (lane: string) => void) => {
    let done = false;
    return workers(async (brief, part) => {
      if (part !== "b" || brief.role !== "implementer" || done) return;
      await until("a is executed", isExecuted("a"));
      done = true;
      what(groupSaved("a")!.worktreeDir!);
    });
  };

  test("a finished lane that was switched to another branch at the same commit is neither merged nor removed", async () => {
    await plannedGoal();
    const work = whileAWaits((lane) => {
      git(["switch", "-qc", "elsewhere"], lane);
      fs.writeFileSync(path.join(lane, FILE), BYTES);
    });
    for (let resume = 0; resume < 2; resume++) {
      const res = await run({ mockHandler: work.handler });
      expect(res.run).toMatchObject(refusedRun);
      expect(res.run.problemDetail).toContain("is on branch 'elsewhere'");
      const lane = groupSaved("a")!;
      expect([lane.status, merges(), fs.readFileSync(path.join(lane.worktreeDir!, FILE))]).toEqual(["executed", [], BYTES]);
      expect(git(["branch", "--show-current"], lane.worktreeDir!)).toBe("elsewhere");
    }
    const { worktreeDir, branchName } = groupSaved("a")!;
    git(["switch", "-q", branchName!], worktreeDir!);
    expect((await run({ mockHandler: work.handler })).run.status).toBe("VERIFIED");
    expect(merges()).toEqual(["a", "b"]);
    expect(bytesOf(kept("lane-untracked-grp-a")[0], branchCommit("elsewhere"), FILE)).toEqual(BYTES);
  }, SLOW);
  const branchCommit = (name: string) => git(["rev-parse", `refs/heads/${name}`]);

  test("a file that is only in the folder of a finished lane is kept byte by byte", async () => {
    await plannedGoal();
    const work = whileAWaits((lane) => fs.writeFileSync(path.join(lane, FILE), BYTES));
    const res = await run({ mockHandler: work.handler });
    expect(res.run.status).toBe("VERIFIED");
    expect(kept("lane-untracked-grp-a")).toEqual([res.quarantinedPatchPath!]);
    expect(bytesOf(res.quarantinedPatchPath!, goalBranch, FILE)).toEqual(BYTES);
    expect(laneBranches()).toEqual([]);
  }, SLOW);

  test("a merged lane that is switched before its folder is removed: the group counts, and the folder stays", async () => {
    await plannedGoal();
    await killed("GoalStore.prototype.completeIntegratedGroup = die;");
    const { worktreeDir, branchName } = groupSaved("a")!;
    git(["switch", "-qc", "elsewhere"], worktreeDir!);
    fs.writeFileSync(path.join(worktreeDir!, FILE), BYTES);
    const work = workers();
    for (let resume = 0; resume < 2; resume++) {
      const res = await run({ mockHandler: work.handler });
      expect(res.run).toMatchObject(refusedRun);
      expect(res.run.problemDetail).toContain("is on branch 'elsewhere'");
      expect(groupSaved("a")!.status).toBe("completed");
      expect(fs.readFileSync(path.join(worktreeDir!, FILE))).toEqual(BYTES);
    }
    git(["switch", "-q", branchName!], worktreeDir!);
    fs.rmSync(path.join(worktreeDir!, FILE));
    expect((await run({ mockHandler: work.handler })).run.status).toBe("VERIFIED");
    expect(laneBranches()).toEqual([]);
  }, SLOW);

  test("removeLane refuses by itself what would be lost", () => {
    const lane = { worktreeDir: path.join(sandbox, "goal-groups", "x"), branchName: "goal-groups/g/x" };
    git(["worktree", "add", "-q", "-b", lane.branchName, lane.worktreeDir]);
    const edited = path.join(lane.worktreeDir, "src/a.ts");
    git(["update-index", "--assume-unchanged", "src/a.ts"], lane.worktreeDir);
    fs.appendFileSync(edited, "// mine\n");
    expect(() => removeLane(dir, lane)).toThrow(/in no commit: src\/a\.ts/);
    git(["init", "-q", path.join(lane.worktreeDir, "other")]);
    expect(() => removeLane(dir, lane, () => {})).toThrow(/another git repository/);
    fs.rmSync(path.join(lane.worktreeDir, "other"), { recursive: true });
    const patches: string[] = [];
    removeLane(dir, lane, ({ patch }) => patches.push(patch.toString()));
    expect(patches.join()).toContain("+// mine");
    expect([fs.existsSync(lane.worktreeDir), laneBranches()]).toEqual([false, []]);
  });

  /** As `git symbolic-ref` does it. Git itself would run the hooks again, without an end. */
  const SWITCH = () => `echo 'ref: refs/heads/unrelated' > '${path.join(dir, ".git/HEAD")}'`;
  /** Whatever git runs, the hook switches the folder to `unrelated`. */
  const switchingHook = (name: string) => {
    write(`.git/hooks/${name}`, `#!/bin/sh\necho ${name} >> '${path.join(sandbox, "hooks.log")}'\n${SWITCH()}\n`);
    fs.chmodSync(path.join(dir, ".git/hooks", name), 0o755);
  };

  test("hooks that switch the folder cannot lead a checkpoint to another branch", () => {
    git(["branch", "unrelated"]);
    const start = branchCommit("main");
    for (const name of ["pre-commit", "post-commit", "commit-msg", "prepare-commit-msg", "reference-transaction", "post-index-change"]) switchingHook(name);
    const store = new GoalStore(dir, "p", GOAL);
    try {
      const branch = new BranchHead({ store, key: { runId: "r", planRevision: 1, groupId: "b" }, workDir: dir, initiativeId: "init-b", expectedBranch: "main", trustedSha: start });
      write(".sdd/initiatives/init-b/context.yaml", "a: 1\n");
      const sha = branch.checkpoint("init", "first");
      expect([branchCommit("main"), branchCommit("unrelated"), branch.current()]).toEqual([sha!, start, sha!]);
      expect(fs.existsSync(path.join(sandbox, "hooks.log"))).toBe(false);
      expect(git(["log", "-1", "--format=%P %s", "main"])).toBe(`${start} goal(init): first`);
      expect(git(["-c", "core.hooksPath=/dev/null", "status", "--porcelain"])).toBe("");

      // Switched by somebody else, at the same commit
      git(["-c", "core.hooksPath=/dev/null", "branch", "-f", "unrelated", "main"]);
      git(["-c", "core.hooksPath=/dev/null", "symbolic-ref", "HEAD", "refs/heads/unrelated"]);
      write(".sdd/initiatives/init-b/context.yaml", "a: 2\n");
      expect(() => branch.checkpoint("paused", "second")).toThrow(/is on branch 'unrelated'/);
      expect([branchCommit("main"), branchCommit("unrelated")]).toEqual([sha!, sha!]);
    } finally {
      store.close();
    }
  });

  test("a filter that switches the folder while the checkpoint is made", () => {
    git(["branch", "unrelated"]);
    const start = branchCommit("main");
    write("switch.sh", `${SWITCH()}\ncat\n`, sandbox);
    git(["config", "filter.switch.clean", `sh '${path.join(sandbox, "switch.sh")}'`]);
    fs.appendFileSync(path.join(dir, ".git/info/attributes"), "*.yaml filter=switch\n");
    const store = new GoalStore(dir, "p", GOAL);
    try {
      const branch = new BranchHead({ store, key: { runId: "r", planRevision: 1, groupId: "b" }, workDir: dir, initiativeId: "init-b", expectedBranch: "main", trustedSha: start });
      write(".sdd/initiatives/init-b/context.yaml", "a: 1\n");
      expect(() => branch.checkpoint("init", "first")).toThrow(/is on branch 'unrelated'/);
      expect([branchCommit("main"), branchCommit("unrelated"), read(".sdd/initiatives/init-b/context.yaml")]).toEqual([start, start, "a: 1\n"]);
    } finally {
      store.close();
    }
  });
});

describe("#4: what a reset must not lose", () => {
  const GEN = "src/gen.txt";
  const MINE = Buffer.from([0, 13, 10, 255, 13, 10]);
  /** Group a also brings `src/gen.txt`. Killed before the folder was reset to the merge, or right after that. */
  const interrupted = async (reset: boolean) => {
    await plannedGoal([group("a", { output_paths: ["src/a.ts", GEN] }), group("b")]);
    await killed(`globalThis.handler = (brief) => {
  if (brief.role === "implementer" && brief.outputPaths?.includes("${GEN}")) fs.writeFileSync(path.join(brief.cwd, "${GEN}"), "made by the group\\n");
  return mockHandler(brief);
};
${reset ? "GoalStore.prototype.completeIntegratedGroup = die;" : ""}`, reset ? {} : deadlyGit(`"update-ref refs/heads/${goalBranch} "*`));
    return { wt: saved().worktreeDir!, merge: git(["rev-parse", goalBranch]) };
  };
  const ignoreBinaries = () => fs.appendFileSync(path.join(dir, ".git/info/exclude"), "\n*.bin\n");

  for (const reset of [true, false]) {
    test(`an ignored file in a folder that took the place of a file of the merge (${reset ? "after" : "before"} the reset)`, async () => {
      const { wt, merge } = await interrupted(reset);
      ignoreBinaries();
      fs.rmSync(path.join(wt, GEN), { force: true });
      fs.mkdirSync(path.join(wt, GEN));
      fs.writeFileSync(path.join(wt, GEN, "mine.bin"), MINE);
      expect(git(["status", "--porcelain"], wt)).not.toContain("mine.bin");
      expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
      expect(bytesOf(kept("integration-recovery-ignored-grp-a")[0], merge, `${GEN}/mine.bin`)).toEqual(MINE);
      expect(read(GEN, wt)).toBe("made by the group\n");
    }, SLOW);
  }

  test("the same when nothing was being merged", async () => {
    write(GEN, "of the project\n");
    commitAll("gen");
    await plannedGoal();
    const { worktreeDir } = saved().worktreeDir ? saved() : await run({ mockHandler: () => ({ ...pass, ok: false, error: "offline", failureKind: "environment" }) }).then((res) => res.run);
    ignoreBinaries();
    fs.rmSync(path.join(worktreeDir!, GEN));
    write(`${GEN}/mine.bin`, "", worktreeDir!);
    fs.writeFileSync(path.join(worktreeDir!, GEN, "mine.bin"), MINE);
    expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
    const [patch] = quarantined().filter((file) => file.includes("-ignored-"));
    expect(bytesOf(patch, saved().baseSha, `${GEN}/mine.bin`)).toEqual(MINE);
  }, SLOW);

  test("another repository where the merge has a file is not touched", async () => {
    const { wt, merge } = await interrupted(true);
    fs.rmSync(path.join(wt, GEN));
    git(["init", "-q", path.join(wt, GEN)]);
    write(`${GEN}/work.txt`, "mine\n", wt);
    const res = await run();
    expect(res.run).toMatchObject(refusedRun);
    expect(res.run.problemDetail).toContain("another git repository");
    expect([read(`${GEN}/work.txt`, wt), git(["rev-parse", goalBranch])]).toEqual(["mine\n", merge]);
  }, SLOW);

  for (const reset of [true, false]) {
    test(`line ends that git takes for the same are an edit, and kept (${reset ? "after" : "before"} the reset)`, async () => {
      write(".gitattributes", "*.ts text eol=lf\n");
      commitAll("attributes");
      const { wt, merge } = await interrupted(reset);
      const crlf: Record<string, Buffer> = {};
      for (const file of ["src/a.ts", "src/c.ts"]) {
        crlf[file] = Buffer.from(read(file, wt).replaceAll("\n", "\r\n"));
        fs.writeFileSync(path.join(wt, file), crlf[file]);
      }
      git(["add", "--renormalize", "src/c.ts"], wt); // Git has looked at it, and thinks that nothing changed
      expect(git(["diff", "--name-only"], wt)).toBe("");
      expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
      const [patch] = kept("integration-recovery-worktree-grp-a");
      for (const [file, bytes] of Object.entries(crlf)) expect(bytesOf(patch, merge, file)).toEqual(bytes);
      expect(read("src/c.ts", wt)).toBe(at("src/c.ts") + "\n");
    }, SLOW);
  }

  test("what git itself writes otherwise than it is in the commit is no edit", () => {
    write(".gitattributes", "*.ts text eol=crlf\n");
    const tip = commitAll("attributes");
    fs.rmSync(path.join(dir, "src"), { recursive: true });
    git(["checkout", "-q", "HEAD", "--", "src"]);
    expect(read("src/a.ts")).toContain("\r\n");
    expect(leftoversAfterMerge(dir, tip, tip)).toEqual({ clean: true, patches: [], unseen: [] });

    // And changed attributes do not make a change look right
    write(".gitattributes", "*.ts text eol=lf\n");
    const lf = commitAll("other attributes");
    write(".gitattributes", "*.ts text eol=crlf\n");
    fs.writeFileSync(path.join(dir, "src/a.ts"), "export const value = () => 0;\r\n");
    fs.writeFileSync(path.join(dir, "src/b.ts"), "export const value = () => 0;\n");
    expect(editedBytes(dir, lf, new Set([".gitattributes", "src/a.ts", "src/b.ts"]))).toEqual([".gitattributes", "src/a.ts"]);
  });

  test("line ends in a file that a group brings, without a crash", async () => {
    write(".gitattributes", "*.ts text eol=lf\n");
    commitAll("attributes");
    await plannedGoal();
    let crlf = Buffer.alloc(0);
    const work = workers(async (brief, part) => {
      if (part !== "b" || brief.role !== "implementer") return;
      await until("a is executed", isExecuted("a"));
      const file = path.join(saved().worktreeDir!, "src/a.ts");
      crlf = Buffer.from(fs.readFileSync(file, "utf8").replaceAll("\n", "\r\n"));
      fs.writeFileSync(file, crlf);
      git(["add", "--renormalize", "src/a.ts"], saved().worktreeDir!); // Until then git sees that the size is another one
      expect(git(["status", "--porcelain"], saved().worktreeDir!)).toBe("");
    });
    const res = await run({ mockHandler: work.handler });
    expect(res.run.status).toBe("VERIFIED");
    expect(bytesOf(kept("integration-worktree-grp-a")[0], saved().baseSha, "src/a.ts")).toEqual(crlf);
  }, SLOW);

  test("merge conflicts stop a resume also when nothing was being merged, in the goal's folder and in a lane", async () => {
    await plannedGoal([group("b"), group("a")]);
    let offline = true;
    const work = workers(async (brief, part) => {
      if (part !== "b" || brief.role !== "implementer" || !offline) return;
      await until("a is executed", isExecuted("a"));
      return { ...pass, ok: false, error: "offline", failureKind: "environment" };
    });
    const go = () => run({ mockHandler: work.handler });
    expect((await go()).run.status).not.toBe("VERIFIED");
    offline = false;
    for (const wt of [groupSaved("b")!.worktreeDir!, saved().worktreeDir!]) {
      const blobs = ["base", "ours", "theirs"].map((side) => {
        write("side", `only in the index: ${side}\n`, sandbox);
        return git(["hash-object", "-w", path.join(sandbox, "side")]);
      });
      const info = `0 ${"0".repeat(40)}\tsrc/c.ts\n${blobs.map((sha, i) => `100644 ${sha} ${i + 1}\tsrc/c.ts\n`).join("")}`;
      expect(runCommand(["git", "update-index", "--index-info"], { cwd: wt, stdin: Buffer.from(info) }).exitCode).toBe(0);
      write("src/c.ts", "<<<<<<< half done\n", wt);
      const stages = git(["ls-files", "--unmerged"], wt);
      expect(stages.split("\n")).toHaveLength(3);
      for (let resume = 0; resume < 2; resume++) {
        const res = await go();
        expect(res.run).toMatchObject(refusedRun);
        expect(res.run.problemDetail).toContain(`merge conflicts in ${wt}`);
        expect([git(["ls-files", "--unmerged"], wt), read("src/c.ts", wt), quarantined()]).toEqual([stages, "<<<<<<< half done\n", []]);
      }
      git(["reset", "-q", "--hard"], wt);
    }
    expect((await go()).run.status).toBe("VERIFIED");
  }, SLOW);
});

describe("#5: a folder that was replaced by a symlink to somewhere else", () => {
  const SECRET = Buffer.from("belongs to somebody else\r\n");
  const replaceBySymlink = (wt: string): string => {
    const outside = path.join(sandbox, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "x.ts"), SECRET);
    fs.rmSync(path.join(wt, "src/dir"), { recursive: true });
    fs.symlinkSync(outside, path.join(wt, "src/dir"));
    return outside;
  };
  const untouched = (outside: string) => {
    expect(gitHas(SECRET)).toBe(false);
    expect(fs.readdirSync(outside)).toEqual(["x.ts"]);
    expect(fs.readFileSync(path.join(outside, "x.ts"))).toEqual(SECRET);
    for (const patch of quarantined()) expect(fs.readFileSync(patch, "utf8")).not.toContain("somebody else");
  };
  beforeEach(() => {
    write("src/dir/x.ts", "export const x = 1;\n");
    commitAll("dir");
  });

  for (const [name, script, env] of [
    ["after", "GoalStore.prototype.completeIntegratedGroup = die;", () => ({})],
    ["before", "", () => deadlyGit(`"update-ref refs/heads/${goalBranch} "*`)],
  ] as const) {
    test(`${name} the reset to a merge: only the symlink is recorded, and nothing behind it is read`, async () => {
      await plannedGoal();
      await killed(script, env());
      const wt = saved().worktreeDir!;
      const merge = git(["rev-parse", goalBranch]);
      const outside = replaceBySymlink(wt);
      expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
      untouched(outside);
      expect(fs.readFileSync(kept("integration-recovery-worktree")[0], "utf8")).toContain("deleted file mode 100644");
      expect(bytesOf(kept("integration-recovery-untracked")[0], merge, "src/dir").toString()).toBe(outside);
      expect(fs.lstatSync(path.join(wt, "src/dir")).isDirectory()).toBe(true);
      expect(read("src/dir/x.ts", wt)).toBe("export const x = 1;\n");
    }, SLOW);
  }

  test("a resume without a merge, and a symlink to a file", async () => {
    await plannedGoal();
    await run({ mockHandler: () => ({ ...pass, ok: false, error: "offline", failureKind: "environment" }) });
    const wt = saved().worktreeDir!;
    const outside = replaceBySymlink(wt);
    fs.symlinkSync(path.join(outside, "x.ts"), path.join(wt, "src/link.ts"));
    expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
    untouched(outside);
    const [untracked] = quarantined().filter((file) => file.includes("-untracked-"));
    expect(bytesOf(untracked, saved().baseSha, "src/link.ts").toString()).toBe(path.join(outside, "x.ts"));
    expect(read("src/dir/x.ts", wt)).toBe("export const x = 1;\n");
  }, SLOW);
});
