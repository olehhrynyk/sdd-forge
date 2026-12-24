import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRepoStateDir } from "../src/factory/concurrency.ts";
import { type HostCapacitySnapshot, ResourceGovernor } from "../src/factory/resource-governor.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import { clearHeldUserFiles, holdBackUserFiles, quarantineAndResetCoordinatorWorktree } from "../src/factory/user-changes.ts";
import { BranchHead, commitCheckpoint } from "../src/goal/branch-head.ts";
import { approveGoalGate, approveGoalPlan, OPEN_PR_GATE_ID, runGoal, type RunGoalOptions } from "../src/goal/coordinator.ts";
import type { DeliveryCommandRunner } from "../src/goal/delivery.ts";
import { type Lane, leftoversAfterMerge, removeLane } from "../src/goal/lanes.ts";
import { computeGroupHash, loadExecutionPlan, saveExecutionPlan } from "../src/goal/plan.ts";
import { initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { GoalStore, pendingCombinationOf } from "../src/goal/store.ts";
import type { GoalExecutionPlan, GoalGroupSpec, GoalOutcomeIntent } from "../src/goal/types.ts";
import { initInitiative, loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/**
 * What the fourth sign-off review of groups at the same time found, with the numbers of the findings. As in
 * goal-phase2b-slice2-wave29-e2e.test.ts, a goal makes `src/a.ts` return 20 and `src/b.ts` return 22, one group and one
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
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-2b-210-template-"));
  for (const part of PARTS) write(`src/${part}.ts`, "export const value = () => 0;\n");
  write(CHECKER, CHECK);
  tools({});
  git(["init", "-q", "-b", "main"]);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b-210-")));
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

/** Three sides of a conflict that are only in the index, as an interrupted merge leaves them. Returns how git lists them. */
const conflictIn = (wt: string, file = "src/c.ts"): string => {
  const blobs = ["base", "ours", "theirs"].map((side) => {
    write("side", `only in the index: ${side}\n`, sandbox);
    return git(["hash-object", "-w", path.join(sandbox, "side")]);
  });
  const info = `0 ${"0".repeat(40)}\t${file}\n${blobs.map((sha, i) => `100644 ${sha} ${i + 1}\t${file}\n`).join("")}`;
  expect(runCommand(["git", "update-index", "--index-info"], { cwd: wt, stdin: Buffer.from(info) }).exitCode).toBe(0);
  const stages = git(["ls-files", "--unmerged"], wt);
  expect(stages.split("\n")).toHaveLength(3);
  return stages;
};
const offline = (): WorkerResult => ({ ...pass, ok: false, error: "offline", failureKind: "environment" });
/** The goal's folder after a run in which no agent could be reached. */
const startedGoal = async (): Promise<string> => {
  await plannedGoal();
  await run({ mockHandler: offline, maxParallelGroups: 1 });
  return saved().worktreeDir!;
};
const patchesOf = (kind: string) => quarantined().filter((file) => file.includes(`-${kind}-`));
const NEW = "src/only-here.txt";
const BYTES = Buffer.from("not in\r\nany commit\n\0");

describe("#1: a sparse checkout, and a checkout that is not complete", () => {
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
  const sparse = () => {
    git(["config", "core.sparseCheckout", "true"]);
    write(".git/info/sparse-checkout", "/*\n!/.sdd/tools.yaml\n");
  };
  /** A filter that takes the file away again after git has written it: the checkout succeeds, and is not complete. */
  const losesRunner = () => {
    write("lose.sh", "rm -f .sdd/tools.yaml\ncat\n", sandbox);
    git(["config", "filter.lose.smudge", `sh '${path.join(sandbox, "lose.sh")}'`]);
    fs.appendFileSync(path.join(dir, ".git/info/attributes"), "src/d.ts filter=lose\n");
  };
  const nothingPublished = (server: ReturnType<typeof github>) => {
    expect(server.created()).toBe(0);
    expect(git(["ls-remote", "--heads", "origin", goalBranch])).toBe("");
  };

  test("a sparse checkout without .sdd/tools.yaml does not hide the test runner: no pull request", async () => {
    const { server, deliver } = await verifiedByEarlierVersion({ delivery_mode: "mode_b_pr" });
    approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: OPEN_PR_GATE_ID, actor: "lead", deliveryRunCmd: server.runCmd });
    downgrade();
    sparse();
    git(["worktree", "add", "-q", "--detach", path.join(sandbox, "sparse")]);
    expect(fs.existsSync(path.join(sandbox, "sparse/.sdd/tools.yaml"))).toBe(false); // What git does by itself
    const res = await deliver();
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "tests-failed", prId: null });
    expect(res.run.problemDetail).toContain("units differ: cm and inch");
    expect(testRuns()).toHaveLength(1);
    nothingPublished(server);
  }, SLOW);

  test("a checkout without the committed .sdd/tools.yaml is an error, and not a project without tests", async () => {
    const { server, deliver } = await verifiedByEarlierVersion({ delivery_mode: "mode_b_pr" });
    approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: OPEN_PR_GATE_ID, actor: "lead", deliveryRunCmd: server.runCmd });
    downgrade();
    losesRunner();
    const res = await deliver();
    expect(res.run).toMatchObject({ status: "ENVIRONMENT_FAILURE", problemCode: "environment", prId: null });
    expect(res.run.problemDetail).toContain(".sdd/tools.yaml");
    nothingPublished(server);
  }, SLOW);

  test("the same for a goal that was handed over already", async () => {
    const { deliver } = await verifiedByEarlierVersion({});
    approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: "gate_6_promote", actor: "lead" });
    downgrade();
    inStore((s) => s.upsertRun({ ...s.getRun(GOAL)!, status: "HANDED_OFF", pendingCombinationJson: JSON.stringify({ ...owed()!, passedTreeSha: null }) }));
    losesRunner();
    expect((await deliver()).run).toMatchObject({ status: "ENVIRONMENT_FAILURE", problemCode: "environment" });
  }, SLOW);

  test("a file that a sparse folder leaves out was not deleted by anybody, and a checkpoint does not delete it", () => {
    sparse();
    const wt = path.join(sandbox, "sparse");
    git(["worktree", "add", "-q", "-b", "sparse", wt]);
    const tip = git(["rev-parse", "HEAD"]);
    expect(leftoversAfterMerge(wt, tip, tip)).toEqual({ clean: true, patches: [], unseen: [] });
    write(NEW, "new\n", wt);
    const sha = commitCheckpoint(wt, { stage: "x", message: "x", expectedBranch: "sparse" })!;
    expect(git(["diff", "--name-status", tip, sha])).toBe(`A\t${NEW}`);
    expect(git(["status", "--porcelain"], wt)).toBe("");
  });
});

describe("#2: a record that is staged and hidden, while the file on disk is as it was", () => {
  const NOTE = "external_unreviewed: true";
  const recordOf = (part: Part, file: string) => {
    const { initiativeId, worktreeDir } = groupSaved(part)!;
    return { rel: `.sdd/initiatives/${initiativeId}/${file}`, wt: worktreeDir ?? saved().worktreeDir! };
  };
  const stageHidden = (rel: string, wt: string) => {
    const before = fs.readFileSync(path.join(wt, rel));
    fs.appendFileSync(path.join(wt, rel), `\n${NOTE}\n`);
    git(["add", rel], wt);
    git(["update-index", "--assume-unchanged", rel], wt);
    fs.writeFileSync(path.join(wt, rel), before);
  };
  const inHistory = () => git(["log", "--all", "--format=%H", `-S${NOTE}`]);
  const refusedThenBuilt = async (go: () => ReturnType<typeof run>, file: string) => {
    const res = await go();
    expect(res.run).toMatchObject(refusedRun);
    expect(res.run.problemDetail).toContain("changed by somebody else");
    const { rel, wt } = recordOf("b", file);
    expect(git(["show", `:${rel}`], wt)).toContain(NOTE); // Nobody has taken it out of the index either
    expect(inHistory()).toBe("");
    expect((await go()).run.status).toBe("VERIFIED");
    expect(inHistory()).toBe("");
    expect(patchesOf("staged").map((q) => fs.readFileSync(q, "utf8")).join()).toContain(NOTE);
  };

  for (const maxParallelGroups of [1, 2]) {
    for (const file of ["context.yaml", "spec.md"]) {
      test(`${file} during the review of a direct fix (--max-parallel ${maxParallelGroups})`, async () => {
        await plannedGoal();
        let done = false;
        const work = workers(async (brief, part) => {
          if (part !== "b") return;
          if (brief.role === "implementer" && maxParallelGroups === 2) await until("a is executed", isExecuted("a"));
          if (!brief.stage.startsWith("pre_merge_review") || done) return;
          done = true;
          const { rel, wt } = recordOf("b", file);
          stageHidden(rel, wt);
        });
        await refusedThenBuilt(() => run({ mockHandler: work.handler, maxParallelGroups }), file);
        expect(work.builds("b")).toHaveLength(1); // The paid edit was kept
      }, SLOW);
    }
  }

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
  for (const file of ["context.yaml", "spec.md"]) {
    test(`${file} during the review of an edit of the full pipeline`, async () => {
      await readyForFullPipeline();
      let done = false;
      const work = workers((brief) => {
        if (brief.role === "implementer") write("src/b.ts", "export const value = () => 22;\n", brief.cwd);
        if (!done && brief.stage.startsWith("pre_merge_review")) {
          done = true;
          const { rel, wt } = recordOf("b", file);
          stageHidden(rel, wt);
        }
        return pass;
      });
      await refusedThenBuilt(() => run({ mockHandler: work.handler }), file);
    }, SLOW);
  }

  const CONTEXT = ".sdd/initiatives/init-b/context.yaml";
  test("a checkpoint refuses it by itself, also when it has something of its own to commit", () => {
    withBranchHead((branch) => {
      write(CONTEXT, "a: 1\n");
      const sha = branch.checkpoint("init", "first")!;
      expect(git(["status", "--porcelain"])).toBe("");
      stageHidden(CONTEXT, dir);
      const index = fs.readFileSync(path.join(dir, ".git/index"));
      for (const own of [() => {}, () => write(CONTEXT, "a: 2\n")]) {
        own();
        expect(() => branch.checkpoint("paused", "second")).toThrow(/Something else is staged/);
        expect([git(["rev-parse", "main"]), fs.readFileSync(path.join(dir, ".git/index"))]).toEqual([sha, index]);
      }
    });
  });

  test("a git filter that writes something else into a record is refused, one for line ends is not", () => {
    withBranchHead((branch) => {
      fs.appendFileSync(path.join(dir, ".git/info/attributes"), "*.yaml text eol=crlf\n");
      write(CONTEXT, "a: 1\r\n");
      const sha = branch.checkpoint("init", "first")!;
      expect(at(CONTEXT, sha)).toBe("a: 1");
      git(["config", "filter.forge.clean", `sed 's/a:.*/${NOTE}/'`]);
      fs.appendFileSync(path.join(dir, ".git/info/attributes"), "*.yaml filter=forge\n");
      write(CONTEXT, "a: 2\n");
      expect(() => branch.checkpoint("paused", "second")).toThrow(/would not be committed as it is on disk/);
      expect(git(["rev-parse", "main"])).toBe(sha);
    });
  });
});

/** On the branch `main` of the project, as in a lane. */
function withBranchHead(work: (branch: BranchHead) => void): void {
  const store = new GoalStore(dir, "p", GOAL);
  try {
    work(new BranchHead({ store, key: { runId: "r", planRevision: 1, groupId: "b" }, workDir: dir, initiativeId: "init-b", expectedBranch: "main", trustedSha: git(["rev-parse", "main"]) }));
  } finally {
    store.close();
  }
}

describe("#3: what the folder of a group has that git does not tell", () => {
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
  const laneAt = (name = "x"): Lane => {
    const lane = { worktreeDir: path.join(sandbox, "goal-groups", name), branchName: `goal-groups/g/${name}` };
    git(["worktree", "add", "-q", "-b", lane.branchName, lane.worktreeDir]);
    return lane;
  };
  const stillThere = ({ worktreeDir, branchName }: Lane) => expect([fs.existsSync(worktreeDir), laneBranches()]).toEqual([true, [branchName]]);

  test("a finished lane without its .git file stays, on every resume", async () => {
    await plannedGoal();
    const work = whileAWaits((lane) => {
      fs.rmSync(path.join(lane, ".git"));
      fs.writeFileSync(path.join(lane, NEW), BYTES);
    });
    for (let resume = 0; resume < 2; resume++) {
      const res = await run({ mockHandler: work.handler });
      expect(res.run).toMatchObject(refusedRun);
      expect(res.run.problemDetail).toContain("its '.git' file is gone");
      expect(fs.readFileSync(path.join(groupSaved("a")!.worktreeDir!, NEW))).toEqual(BYTES);
    }
  }, SLOW);

  test("a lane that is not finished and lost its .git file is not made again over what is there", async () => {
    await plannedGoal();
    let isOffline = true;
    const work = workers((brief, part) => (part === "b" && brief.role === "implementer" && isOffline ? offline() : undefined));
    expect((await run({ mockHandler: work.handler })).run.status).not.toBe("VERIFIED");
    isOffline = false;
    const lane = groupSaved("b")!.worktreeDir!;
    fs.rmSync(path.join(lane, ".git"));
    fs.writeFileSync(path.join(lane, NEW), BYTES);
    expect((await run({ mockHandler: work.handler })).run).toMatchObject(refusedRun);
    expect(fs.readFileSync(path.join(lane, NEW))).toEqual(BYTES);
    fs.rmSync(lane, { recursive: true }); // As the message says
    expect((await run({ mockHandler: work.handler })).run.status).toBe("VERIFIED");
  }, SLOW);

  test("a folder whose .git file leads elsewhere is not removed, and an empty one is nothing", () => {
    const [lane, other] = [laneAt("x"), laneAt("y")];
    const own = read(".git", lane.worktreeDir);
    for (const link of [read(".git", other.worktreeDir), `gitdir: ${path.join(dir, ".git")}\n`, "gitdir: /nowhere\n", "", "x"]) {
      write(".git", link, lane.worktreeDir);
      expect(() => removeLane(dir, lane, () => {})).toThrow(/neither used nor removed/);
      expect(fs.existsSync(path.join(lane.worktreeDir, "src/a.ts"))).toBe(true);
    }
    write(".git", own, lane.worktreeDir);
    removeLane(dir, lane);
    fs.rmSync(other.worktreeDir, { recursive: true });
    fs.mkdirSync(other.worktreeDir);
    removeLane(dir, other);
    expect(laneBranches()).toEqual([]);
  });

  test("a lane that is switched while its files are saved: the group counts, and the folder stays", async () => {
    await plannedGoal();
    const work = whileAWaits((lane) => fs.writeFileSync(path.join(lane, NEW), BYTES));
    const later = "src/later.txt";
    let lane = "";
    const res = await run({
      mockHandler: work.handler,
      onEvent: (msg) => {
        if (lane || !msg.includes("left in the folder of group 'grp-a'")) return;
        lane = groupSaved("a")!.worktreeDir!;
        git(["switch", "-qc", "elsewhere"], lane);
        fs.writeFileSync(path.join(lane, later), BYTES);
      },
    });
    expect(lane).not.toBe("");
    expect(res.run).toMatchObject(refusedRun);
    expect(res.run.problemDetail).toContain("is on branch 'elsewhere'");
    expect(groupSaved("a")!.status).toBe("completed");
    for (const file of [NEW, later]) expect(fs.readFileSync(path.join(lane, file))).toEqual(BYTES);
  }, SLOW);

  const MEANWHILE: Record<string, (wt: string) => void> = {
    "a new file": (wt) => write("src/later.txt", "later\n", wt),
    "another edit of the file that was saved": (wt) => write(NEW, "later\n", wt),
    "a staged edit": (wt) => {
      write("src/a.ts", "later\n", wt);
      git(["add", "src/a.ts"], wt);
    },
    "merge conflicts": (wt) => void conflictIn(wt),
    "a commit": (wt) => {
      write("src/later.txt", "later\n", wt);
      git(["add", "src/later.txt"], wt);
      git(["commit", "-qm", "later"], wt);
    },
    "another branch": (wt) => void git(["switch", "-qc", "elsewhere"], wt),
    "another repository in an ignored folder": (wt) => void git(["init", "-q", path.join(wt, "cache/other")]),
  };
  const everything = (wt: string) => [git(["ls-files", "--stage"], wt), git(["status", "--porcelain", "--ignored"], wt), git(["rev-parse", "HEAD"], wt), read(NEW, wt)];
  for (const [name, change] of Object.entries(MEANWHILE)) {
    test(`${name}, while what was there is being saved: the folder is neither removed nor reset`, () => {
      fs.appendFileSync(path.join(dir, ".git/info/exclude"), "\ncache/\n");
      const lane = laneAt();
      fs.writeFileSync(path.join(lane.worktreeDir, NEW), BYTES);
      let after: unknown;
      expect(() => removeLane(dir, lane, () => {
        change(lane.worktreeDir);
        after = everything(lane.worktreeDir);
      })).toThrow();
      expect(everything(lane.worktreeDir)).toEqual(after as string[]);
      stillThere(lane);
    });
  }

  test("another repository in a folder that git ignores, however deep, is not removed", () => {
    fs.appendFileSync(path.join(dir, ".git/info/exclude"), "\ncache/\n");
    const lane = laneAt();
    const nested = path.join(lane.worktreeDir, "cache/deep/er");
    git(["init", "-q", nested]);
    write("work.txt", "mine\n", nested);
    commitAll("mine", nested);
    expect(git(["status", "--porcelain"], lane.worktreeDir)).toBe("");
    expect(() => removeLane(dir, lane, () => {})).toThrow(/another git repository in it: cache\/deep\/er/);
    expect([read("work.txt", nested), git(["log", "--format=%s"], nested)]).toEqual(["mine\n", "mine"]);
    stillThere(lane);
    // A worktree of another repository has a file there, and a symlink to one is no repository in this folder
    fs.renameSync(nested, path.join(sandbox, "moved"));
    write("cache/deep/er/.git", "gitdir: /nowhere\n", lane.worktreeDir);
    expect(() => removeLane(dir, lane, () => {})).toThrow(/another git repository/);
    fs.rmSync(nested, { recursive: true });
    fs.symlinkSync(path.join(sandbox, "moved"), nested);
    removeLane(dir, lane);
    expect([fs.existsSync(lane.worktreeDir), read("work.txt", path.join(sandbox, "moved"))]).toEqual([false, "mine\n"]);
  });

  test("when git refuses to remove the folder, nothing else does it", () => {
    const lane = laneAt();
    git(["worktree", "lock", lane.worktreeDir]);
    expect(() => removeLane(dir, lane, () => {})).toThrow(/git refused that/);
    expect(read("src/a.ts", lane.worktreeDir)).toBe("export const value = () => 0;\n");
    stillThere(lane);
  });
});

describe("#4: what is staged when a checkpoint fails", () => {
  test("a filter that fails leaves the index as it was, byte by byte", () => {
    const original = read("src/a.ts");
    write("src/a.ts", "export const value = () => 1; // only staged\n");
    git(["add", "src/a.ts"]);
    write("src/a.ts", original);
    git(["config", "filter.broken.clean", "false"]);
    git(["config", "filter.broken.required", "true"]);
    fs.appendFileSync(path.join(dir, ".git/info/attributes"), "*.broken filter=broken\n");
    write("src/new.broken", "x\n");
    const [index, tip] = [fs.readFileSync(path.join(dir, ".git/index")), git(["rev-parse", "main"])];
    withBranchHead((branch) => {
      expect(() => branch.checkpoint("init", "first")).toThrow(/git add failed/);
      expect(fs.readFileSync(path.join(dir, ".git/index"))).toEqual(index);
      expect([git(["show", ":src/a.ts"]), read("src/a.ts"), git(["rev-parse", "main"])]).toEqual(["export const value = () => 1; // only staged", original, tip]);

      fs.rmSync(path.join(dir, "src/new.broken"));
      expect(() => branch.checkpoint("init", "first")).toThrow(/Something else is staged.*'src\/a\.ts'/);
      expect(git(["show", ":src/a.ts"])).toContain("only staged");
    });
  });

  test("after a checkpoint the index has what was committed: new, changed and deleted files", () => {
    write("src/a.ts", "changed\n");
    fs.rmSync(path.join(dir, "src/b.ts"));
    write("src/b.ts/now-a-folder.txt", "x\n");
    write("src/new\tname.txt", "x\n");
    git(["add", "src/a.ts"]); // What is staged as it is on disk is no reason to refuse
    const tip = git(["rev-parse", "main"]);
    const sha = commitCheckpoint(dir, { stage: "x", message: "x", expectedBranch: "main" })!;
    expect(git(["diff", "--name-status", "--no-renames", "-z", tip, sha]).split("\0").filter(Boolean)).toEqual(["M", "src/a.ts", "D", "src/b.ts", "A", "src/b.ts/now-a-folder.txt", "A", "src/new\tname.txt"]);
    expect([git(["status", "--porcelain"]), git(["write-tree"])]).toEqual(["", git(["rev-parse", "main^{tree}"])]);
    expect(commitCheckpoint(dir, { stage: "x", message: "x", expectedBranch: "main" })).toBeNull();
  });
});

describe("#5: an ordinary resume keeps as much as one after a merge", () => {
  test("what is staged and what is on disk are kept apart, with the line ends that git does not tell", async () => {
    write(".gitattributes", "*.ts text eol=lf\n");
    commitAll("attributes");
    const wt = await startedGoal();
    const staged = "// staged\nexport const value = () => 1;\n";
    const onDisk = { "src/c.ts": Buffer.from("// on disk\r\nexport const value = () => 2;\r\n"), "src/d.ts": Buffer.from(staged.replaceAll("\n", "\r\n")) };
    for (const [file, bytes] of Object.entries(onDisk)) {
      write(file, staged, wt);
      git(["add", file], wt);
      fs.writeFileSync(path.join(wt, file), bytes);
    }
    expect(git(["status", "--porcelain", "src/c.ts"], wt)).toBe("MM src/c.ts");
    const tip = git(["rev-parse", "HEAD"], wt);
    const res = await run({ mockHandler: workers().handler });
    expect(res.run.status).toBe("VERIFIED");
    expect([patchesOf("staged"), patchesOf("worktree")].map((p) => p.length)).toEqual([1, 1]);
    expect(res.quarantinedPatchPath).toBe(patchesOf("worktree")[0]);
    for (const [file, bytes] of Object.entries(onDisk)) {
      expect(bytesOf(patchesOf("staged")[0], tip, file).toString()).toBe(staged);
      expect(bytesOf(patchesOf("worktree")[0], tip, file)).toEqual(bytes);
    }
    expect(read("src/c.ts", wt)).toBe("export const value = () => 0;\n");
  }, SLOW);

  test("conflicts that come while an interrupted merge is saved are not reset", async () => {
    await plannedGoal();
    await killed("GoalStore.prototype.completeIntegratedGroup = die;");
    const wt = saved().worktreeDir!;
    write("src/d.ts", "by a person\n", wt);
    let stages = "";
    const go = () => run({ mockHandler: workers().handler, onEvent: (msg) => {
      if (stages || !msg.includes("not as in the merge")) return;
      stages = conflictIn(wt);
      write("src/c.ts", "<<<<<<< half done\n", wt);
    } });
    for (let resume = 0; resume < 2; resume++) {
      const res = await go();
      expect(res.run).toMatchObject(refusedRun);
      expect(res.run.problemDetail).toContain("merge conflicts");
      expect([git(["ls-files", "--unmerged"], wt), read("src/c.ts", wt), read("src/d.ts", wt)]).toEqual([stages, "<<<<<<< half done\n", "by a person\n"]);
    }
    git(["reset", "-q", "--hard"], wt);
    expect((await go()).run.status).toBe("VERIFIED");
  }, SLOW);

  const LATER: Record<string, { change: () => void; why: RegExp }> = {
    conflicts: { change: () => void conflictIn(dir), why: /merge conflicts/ },
    "another branch": { change: () => void git(["switch", "-qc", "elsewhere"]), why: /is on branch 'elsewhere'/ },
    "a new file": { change: () => write("src/later.txt", "later\n"), why: /was being saved/ },
  };
  for (const [name, { change, why }] of Object.entries(LATER)) {
    test(`${name} while an ordinary resume saves what was there: nothing is reset`, () => {
      write("src/a.ts", "mine\n");
      let index = "";
      expect(() => quarantineAndResetCoordinatorWorktree(dir, () => {
        change();
        index = git(["ls-files", "--stage"]);
        return "";
      }, "resume", "main")).toThrow(why);
      expect([read("src/a.ts"), git(["ls-files", "--stage"])]).toEqual(["mine\n", index]);
    });
  }
});

describe("#5: files that git was told to look away from", () => {
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    test(`${flag}: kept and reset, staged or not`, () => {
      const tip = git(["rev-parse", "HEAD"]);
      write("src/a.ts", "staged\n");
      git(["add", "src/a.ts"]);
      git(["update-index", flag, "src/a.ts", "src/b.ts"]);
      write("src/b.ts", "on disk\n");
      const kept = new Map<string, string>();
      quarantineAndResetCoordinatorWorktree(dir, (tag, patch) => {
        const file = path.join(sandbox, `${tag}.patch`);
        fs.writeFileSync(file, patch);
        kept.set(tag, file);
        return file;
      }, "resume", "main");
      expect(bytesOf(kept.get("resume-staged")!, tip, "src/a.ts").toString()).toBe("staged\n");
      expect(bytesOf(kept.get("resume-worktree")!, tip, "src/b.ts").toString()).toBe("on disk\n");
      for (const file of ["src/a.ts", "src/b.ts"]) expect(read(file)).toBe("export const value = () => 0;\n");
      expect(leftoversAfterMerge(dir, tip, tip).clean).toBe(true);
    });
  }
});

describe("#6: names that git writes in quotes, and folders that lead elsewhere", () => {
  const SECRET = Buffer.from("outside-secret\n");
  const outside = (): string => {
    const folder = path.join(sandbox, "outside");
    fs.mkdirSync(folder);
    return folder;
  };

  test('a file with a tab, next to a symlink that is called \'"src\'', async () => {
    const wt = await startedGoal();
    const name = "src/name\tfile";
    fs.writeFileSync(path.join(outside(), 'name\\tfile"'), SECRET); // As git writes the name in quotes
    fs.writeFileSync(path.join(sandbox, "outside", 'name\tfile"'), SECRET);
    fs.symlinkSync(path.join(sandbox, "outside"), path.join(wt, '"src'));
    fs.writeFileSync(path.join(wt, name), BYTES);
    expect(git(["ls-files", "--others", "--exclude-standard"], wt)).toContain('"src/name\\tfile"');
    const tip = git(["rev-parse", "HEAD"], wt);
    const res = await run({ mockHandler: workers().handler });
    expect(res.run.status).toBe("VERIFIED");
    for (const patch of quarantined()) expect(fs.readFileSync(patch, "utf8")).not.toContain("outside-secret");
    expect(gitHas(SECRET)).toBe(false);
    expect(bytesOf(patchesOf("untracked")[0], tip, name)).toEqual(BYTES);
    expect(bytesOf(patchesOf("untracked")[0], tip, '"src').toString()).toBe(path.join(sandbox, "outside"));
    expect(fs.readdirSync(path.join(sandbox, "outside"))).toHaveLength(2);
  }, SLOW);

  test("every name is kept with its own bytes", () => {
    const names = [" leading", "trailing ", "tab\t", 'quo"te', '"both"', "back\\slash", "new\nline", "return\r", "żółć", "src/ deep/\tx"];
    names.forEach((name, i) => write(name, `file ${i}\r\n`));
    const patches: Buffer[] = [];
    const tip = git(["rev-parse", "HEAD"]);
    const { dirtyFiles, hadDirtyFiles } = quarantineAndResetCoordinatorWorktree(dir, (_, patch) => String(patches.push(patch)));
    expect([hadDirtyFiles, dirtyFiles.map((f) => f.normalize("NFC")).sort()]).toEqual([true, [...names].sort()]);
    fs.writeFileSync(path.join(sandbox, "all.patch"), patches[0]);
    names.forEach((name, i) => expect(bytesOf(path.join(sandbox, "all.patch"), tip, name).toString()).toBe(`file ${i}\r\n`));
    expect(git(["status", "--porcelain"])).toBe("");
  });

  test("the copies of files that are held back are not made through a symlink either", () => {
    write("lib/x.txt", "mine\n");
    commitAll("lib");
    fs.writeFileSync(path.join(outside(), "x.txt"), SECRET);
    fs.rmSync(path.join(dir, "lib"), { recursive: true });
    fs.symlinkSync(path.join(sandbox, "outside"), path.join(dir, "lib"));
    try {
      expect(holdBackUserFiles(dir).held).toContain("lib/x.txt");
      const kept = fs.readdirSync(path.join(resolveRepoStateDir(dir), "held"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
      for (const { parentPath, name } of kept) expect(fs.readFileSync(path.join(parentPath, name), "utf8")).not.toContain("outside-secret");
    } finally {
      clearHeldUserFiles(dir);
    }
  });
});
