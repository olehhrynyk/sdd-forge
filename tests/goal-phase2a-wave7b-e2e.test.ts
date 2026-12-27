import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findFlagProblems, readGoalSwitches } from "../src/cli-flags.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { draftPaths, readArchitectDrafts } from "../src/goal/architect.ts";
import {
  approveGoalGate,
  approveGoalOssAdoption,
  approveGoalPlan,
  computeArtifactDigestAtCommit,
  getGoalStatus,
  OPEN_PR_GATE_ID,
  planGoalWithArchitect,
  reopenGoalDelivery,
  runGoal,
  type RunGoalOptions,
} from "../src/goal/coordinator.ts";
import type { DeliveryCommandRunner } from "../src/goal/delivery.ts";
import { computeExecutionPlanSha, saveExecutionPlan } from "../src/goal/plan.ts";
import { computeVerificationPlanSha, initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { activeRepairOf, artifactDigestsOf, GoalStore } from "../src/goal/store.ts";
import type { GoalExecutionPlan, GoalGroupSpec, GoalOssProposal, GoalOutcomeIntent, GoalRunRecord, VerificationPlan } from "../src/goal/types.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/**
 * The findings of the review of wave 6, each through the public functions of the coordinator or the CLI. A goal here makes
 * `src/a.ts` return 20 and `src/b.ts` return 22, one group and one outcome each.
 */

const GOAL = "g";
const CHECKER = "checkers/check.ts";
/** Says which test ran. With `silent` it leaves out its id, as a reporter that names another test does. */
const check = (silent = false) => `import fs from "node:fs";
const which = process.argv[2];
const { value } = await import(\`../src/\${which}.ts\`);
const ok = value() === { a: 20, b: 22 }[which];
const id = ${silent ? '"something else"' : "which"};
fs.writeFileSync("report.json", JSON.stringify({ executed: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0, executedIds: [id], failedIds: ok ? [] : [id], skippedIds: [] }));
process.exit(ok ? 0 : 1);
`;
const SLOW = 120_000;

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
const goalFile = (name: string) => path.join(dir, ".sdd/goals", GOAL, name);
const edit = (file: string, from: string | RegExp, to: string) => {
  const before = fs.readFileSync(file, "utf8");
  const after = before.replace(from, to);
  expect(after).not.toBe(before);
  fs.writeFileSync(file, after);
};

beforeAll(() => {
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-7b-template-"));
  write("src/a.ts", "export const value = () => 0;\n");
  write("src/b.ts", "export const value = () => 0;\n");
  write(CHECKER, check());
  git(["init", "-q", "-b", "main"]);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-7b-")));
  dir = path.join(sandbox, "project");
  fs.cpSync(template, dir, { recursive: true });
  git(["config", "user.name", "Person"]);
  git(["config", "user.email", "person@local"]);
  previousStateDir = process.env.SDD_GLOBAL_STATE_DIR;
  process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
});
afterEach(() => {
  if (previousStateDir === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

// --- A goal and its workers ---------------------------------------------------------------------------------------

const OUTCOMES: GoalOutcomeIntent[] = [
  { id: "OUT-A", description: "a is 20", verification_kind: "test", min_tests_executed: 1 },
  { id: "OUT-B", description: "b is 22", verification_kind: "test", min_tests_executed: 1 },
];
const groupA = (over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({ id: "grp-a", title: "Part a", engine: "direct-fix", objective: "Make a 20", output_paths: ["src/a.ts"], outcome_ids: ["OUT-A"], ...over });
const groupB = (over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({ id: "grp-b", title: "Part b", engine: "direct-fix", objective: "Make b 22", output_paths: ["src/b.ts"], outcome_ids: ["OUT-B"], ...over });

interface GoalSetup {
  groups?: GoalGroupSpec[];
  proposals?: GoalOssProposal[];
  pullRequest?: boolean;
  baseBranch?: string;
}

const bindings = () =>
  OUTCOMES.map((o) => {
    const which = o.id === "OUT-A" ? "a" : "b";
    return {
      outcome_id: o.id, verification_kind: o.verification_kind, argv: [process.execPath, CHECKER, which], test_ids: [which], min_tests_executed: 1,
      reporter: { kind: "json-summary" as const, output_path: "report.json" }, pinned_checkers: pinCheckerBlobs(dir, [CHECKER]),
    };
  });

function writePlans({ groups = [groupA(), groupB()], proposals, pullRequest }: GoalSetup = {}): void {
  const { verificationPlanSha } = saveVerificationPlan(dir, GOAL, bindings());
  const { spec, specSha } = loadGoalBundle(dir, GOAL);
  saveExecutionPlan(
    dir, GOAL,
    { schema_version: 1, goal_id: GOAL, spec_sha: specSha, verification_plan_sha: verificationPlanSha, delivery_mode: pullRequest ? "mode_b_pr" : "local_handoff", ...(proposals ? { oss_proposals: proposals } : {}), groups },
    spec, specSha, verificationPlanSha,
  );
}
const writeGoal = ({ baseBranch }: GoalSetup = {}) => initGoalScaffold(dir, { id: GOAL, title: "Two parts", goal: "a is 20 and b is 22", outcomes: OUTCOMES, baseBranch });
const approvePlan = (over: Partial<Parameters<typeof approveGoalPlan>[0]> = {}) => approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead", ...over });

const noAgents = (): WorkerResult => {
  throw new Error("An agent was started");
};
const run = (over: Partial<RunGoalOptions> = {}) => runGoal({ rootDir: dir, goalId: GOAL, mockHandler: noAgents, ...over });
const approve = (gateId: string, over: Partial<Parameters<typeof approveGoalGate>[0]> = {}) => approveGoalGate({ rootDir: dir, goalId: GOAL, gateId, actor: "lead", ...over });
const origin = () => path.join(sandbox, "origin.git");

/** A committed goal whose plan.yaml a person approved, the public way. */
async function plannedGoal(setup: GoalSetup = {}): Promise<GoalRunRecord> {
  writeGoal(setup);
  writePlans(setup);
  commitAll("goal");
  if (setup.pullRequest) {
    git(["init", "-q", "--bare", "-b", "main", origin()]);
    git(["remote", "add", "origin", origin()]);
    git(["push", "-q", "origin", "main"]);
  }
  expect((await run()).run.status).toBe("PLAN_GATE");
  return (await approvePlan()).run;
}

const pass: WorkerResult = { ok: true, summary: "PASS", durationMs: 1, issues: [] };
const offline: WorkerResult = { ok: false, summary: "offline", error: "offline", failureKind: "environment", durationMs: 1 };
const blocking = (description: string, evidence: string): WorkerResult => ({
  ok: false, summary: "blocked", failureKind: "defect", durationMs: 1, issues: [{ id: "CR-1", axis: "standards", severity: "blocking", status: "open", description, evidence }],
});
const isRepair = (brief: WorkerBrief) => (brief.inlineContext ?? []).some((c) => c.label.includes("Outcome repair"));

let written = 0;
/** Writes the values into the files a builder may change, and says who was called. A step can take over for one call. */
function workers(values: { a?: number; b?: number } = { a: 20, b: 22 }, step: (brief: WorkerBrief) => WorkerResult | void = () => {}) {
  const calls: WorkerBrief[] = [];
  const handler = (brief: WorkerBrief): WorkerResult => {
    calls.push(brief);
    const own = step(brief);
    if (own) return own;
    if (brief.role === "implementer") {
      for (const which of ["a", "b"] as const) {
        // Never the same text twice: a builder that changes nothing is an error
        if (values[which] !== undefined && brief.outputPaths?.includes(`src/${which}.ts`)) write(`src/${which}.ts`, `// ${++written}\nexport const value = () => ${values[which]};\n`, brief.cwd);
      }
    }
    return pass;
  };
  const builders = () => calls.filter((c) => c.role === "implementer");
  return { handler, calls, builders, builds: (file: string) => builders().filter((c) => c.outputPaths?.includes(file)).length };
}

/**
 * Stops a direct-fix group right after its edit was merged: the static checks want a repair of the TODO, and who would make it
 * is offline. For its reviews that is too late, because after the merge there are none.
 */
const stopsAfterMerge = (file: string, value: number) => (brief: WorkerBrief): WorkerResult | void => {
  if (brief.role !== "implementer" || !brief.outputPaths?.includes(file)) return;
  if (brief.stage === "fix_cycle") return offline;
  write(file, `// TODO ${++written}\nexport const value = () => ${value};\n`, brief.cwd);
  return pass;
};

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
const planApprovals = () => inStore((s) => s.listPlanApprovals(GOAL));
const filesIn = (cwd: string) => git(["ls-tree", "-r", "--name-only", "HEAD"], cwd).split("\n");

/** An Architect that proves both outcomes with one new checker. */
function architect(checker: string, content = check()): WorkerDriver {
  const answer = {
    executionPlan: { groups: [groupA(), groupB()] },
    verificationBindings: bindings().map((b) => ({ ...b, argv: [process.execPath, checker, b.argv[2]], pinned_checkers: [checker] })),
    checkers: [{ path: checker, content }],
  };
  return { id: "mock", dispatch: async () => ({ ok: true, summary: `\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``, durationMs: 1 }) };
}
let asked = 0;
/** Another model every time: the same question would get the answer of the time before. */
const drafted = (driver: WorkerDriver) => planGoalWithArchitect({ rootDir: dir, goalId: GOAL, driver, model: { all: `model-${++asked}` } });
const draftsLeft = () => inStore((s) => readArchitectDrafts(s)) !== null;

const cli = (args: string[]) => {
  const proc = Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "goal", ...args, "--root", dir], { cwd: dir, env: { ...process.env, SDD_FACTORY_ROLE: "" }, stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
};

// --- A server for pull requests -----------------------------------------------------------------------------------

interface FakePr { number: number; state: "OPEN" | "MERGED" | "CLOSED"; headRefOid: string; baseRefName: string; url: string; mergeCommit: { oid: string } | null }

function github() {
  const prs: FakePr[] = [];
  const commands: string[][] = [];
  const server = { prs, down: false, url: undefined as string | undefined };
  const answer = (value: unknown) => ({ exitCode: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
  const runCmd: DeliveryCommandRunner = (argv, options) => {
    commands.push(argv);
    // The remote as somewhere on the web, although git talks to the local one
    if (server.url && argv[1] === "remote") return answer(`${server.url}\n`);
    if (argv[0] === "git") return runCommand(argv, options);
    if (server.down) return { exitCode: 1, stdout: "", stderr: "HTTP 502" };
    const after = (flag: string) => argv[argv.indexOf(flag) + 1];
    if (argv[2] === "list") return answer(prs.filter((p) => p.baseRefName === after("--base")));
    if (argv[2] === "view") return answer(prs.find((p) => String(p.number) === argv[3]) ?? {});
    const number = 77 + prs.length;
    prs.push({ number, state: "OPEN", headRefOid: git(["rev-parse", `refs/heads/${after("--head")}`]), baseRefName: after("--base"), url: `https://github.com/acme/repo/pull/${number}`, mergeCommit: null });
    return answer(`${prs.at(-1)!.url}\n`);
  };
  /** As the server does it: a squash commit on the target branch. */
  const squash = (pr: FakePr): string => {
    const clone = path.join(sandbox, `clone-${pr.number}`);
    git(["clone", "-q", origin(), clone], sandbox);
    git(["merge", "-q", "--squash", pr.headRefOid], clone);
    const oid = commitAll("squash", clone);
    git(["push", "-q", "origin", "HEAD:main"], clone);
    Object.assign(pr, { state: "MERGED", mergeCommit: { oid } });
    return oid;
  };
  const left = () => commands.filter((c) => c[1] === "push" || c[2] === "create");
  return Object.assign(server, { squash, runCmd, left });
}

/** Verified, with a server. `gate_open_pr` is still to be approved. */
async function toDeliver(url?: string) {
  await plannedGoal({ pullRequest: true });
  const server = github();
  server.url = url;
  const deliver = (over: Partial<RunGoalOptions> = {}) => run({ deliveryRunCmd: server.runCmd, ...over });
  expect((await deliver({ mockHandler: workers().handler })).run).toMatchObject({ status: "VERIFIED", deliveryPhase: "none" });
  const reopen = () => reopenGoalDelivery({ rootDir: dir, goalId: GOAL, deliveryRunCmd: server.runCmd });
  return { server, deliver, reopen, approvePr: () => approve(OPEN_PR_GATE_ID, { deliveryRunCmd: server.runCmd }) };
}

// ------------------------------------------------------------------------------------------------------------------

describe("Finding 1: a pull request goes where it was approved to go", () => {
  test("a push URL to another repository stops the goal before the push, also when the PR was about to be published", async () => {
    const { server, deliver, approvePr } = await toDeliver();
    approvePr();
    const other = path.join(sandbox, "other.git");
    git(["init", "-q", "--bare", other]);
    git(["remote", "set-url", "--push", "origin", other]);
    expect(() => approvePr()).toThrow(`pushes to '${other}'`);
    await expect(deliver()).rejects.toThrow(`pushes to '${other}'`);

    // As a process leaves it that ends right before it pushes
    change({ deliveryPhase: "pr_open", prHeadSha: saved().candidateSha });
    const stuck = await deliver();
    expect(stuck.run).toMatchObject({ status: "WAITING_FOR_HUMAN", deliveryPhase: "pr_open", prId: null });
    expect(stuck.run.problemDetail).toContain(`pushes to '${other}'`);
    expect(server.left()).toEqual([]);
    for (const repo of [other, origin()]) expect(git(["for-each-ref", "--format=%(refname)"], repo)).not.toContain("goal/");

    git(["config", "--unset", "remote.origin.pushurl"]);
    expect((await deliver()).run).toMatchObject({ status: "PR_OPEN", prId: "77", prRepo: origin() });
  }, SLOW);

  test("the host counts: the same owner and name elsewhere, and a repository saved without a host, are not the approved one", async () => {
    const { server, deliver, reopen, approvePr } = await toDeliver("https://github.com/acme/repo.git");
    expect(saved().prRepo).toBe("github.com/acme/repo");
    expect(JSON.parse(approvePr().bindingJson!)).toMatchObject({ repository: "github.com/acme/repo" });
    server.url = "https://evil.example/acme/repo.git";
    const elsewhere = await deliver();
    expect(elsewhere.run).toMatchObject({ status: "VERIFIED", deliveryPhase: "none", prRepo: "evil.example/acme/repo" });
    expect(elsewhere.run.problemDetail).toContain("evil.example/acme/repo");

    // An earlier version saved and approved it like this
    server.url = "https://github.com/acme/repo.git";
    change({ deliveryPhase: "pr_open", prRepo: "acme/repo", prHeadSha: saved().candidateSha });
    const legacy = await deliver();
    expect(legacy.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused", deliveryPhase: "pr_open", prId: null });
    expect(legacy.run.problemDetail).toContain("is 'github.com/acme/repo' now, but the PR was to go to 'acme/repo'");
    expect(server.left()).toEqual([]);

    expect(reopen()).toMatchObject({ status: "PREFLIGHT", deliveryPhase: "none" });
    expect((await deliver()).run).toMatchObject({ status: "PR_OPEN", prRepo: "github.com/acme/repo" }); // Its approval still holds
  }, SLOW);
});

describe("Finding 2: no option skips gate_open_pr", () => {
  test("requireHumanHandoff: false publishes nothing, also when the delivery was already begun", async () => {
    const { server, deliver, approvePr, reopen } = await toDeliver();
    const waiting = await deliver({ requireHumanHandoff: false });
    expect(waiting.run).toMatchObject({ status: "VERIFIED", deliveryPhase: "none", prId: null });
    expect(waiting.run.problemDetail).toContain(`--gate ${OPEN_PR_GATE_ID}`);

    change({ deliveryPhase: "pr_open", prHeadSha: saved().candidateSha });
    const begun = await deliver({ requireHumanHandoff: false });
    expect(begun.run).toMatchObject({ status: "WAITING_FOR_HUMAN", prId: null });
    expect(begun.run.problemDetail).toContain("Nobody approved");
    expect(server.left()).toEqual([]);
    expect(git(["for-each-ref", "--format=%(refname)"], origin())).toBe("refs/heads/main");

    reopen();
    await deliver();
    approvePr();
    expect((await deliver({ requireHumanHandoff: false })).run).toMatchObject({ status: "PR_OPEN", prId: "77" });
  }, SLOW);

  test("it still skips the sign-off of a local handoff", async () => {
    await plannedGoal();
    expect((await run({ mockHandler: workers().handler, requireHumanHandoff: false })).run.status).toBe("HANDED_OFF");
  }, SLOW);
});

describe("Phase 4: an approval that has ended", () => {
  const HOUR = 3_600_000;
  const later = (hours: number) => ({ now: () => new Date(Date.now() + hours * HOUR) });

  test("publishes nothing, says so, and a new one does; what is published stays so", async () => {
    const { server, deliver } = await toDeliver();
    const forADay = (over = {}) => approve(OPEN_PR_GATE_ID, { deliveryRunCmd: server.runCmd, expiresInHours: 24, ...over });
    const approval = forADay();
    expect(Date.parse(approval.expiresAt!) - Date.parse(approval.approvedAt)).toBe(24 * HOUR);
    const late = await deliver(later(25));
    expect(late.run).toMatchObject({ status: "VERIFIED", deliveryPhase: "none", prId: null });
    expect(late.run.problemDetail).toContain(`The approval by lead of ${approval.approvedAt} counted until ${approval.expiresAt}. Run 'sdd goal approve --id g --gate gate_open_pr`);
    expect(server.left()).toEqual([]);
    expect(cli(["status", "--id", GOAL]).out).toContain(`counts until ${approval.expiresAt}`);

    forADay({ expiresInHours: 48 });
    expect((await deliver(later(25))).run).toMatchObject({ status: "PR_OPEN", prId: "77" });
    expect((await deliver(later(500))).run).toMatchObject({ status: "PR_OPEN", prId: "77" });
    server.squash(server.prs[0]);
    expect((await deliver(later(500))).run.status).toBe("DELIVERED");
  }, SLOW);

  test("after a crash a PR that was opened in time is taken, one that was not is not opened, and without an answer nothing is claimed", async () => {
    const { server, deliver, reopen } = await toDeliver();
    approve(OPEN_PR_GATE_ID, { deliveryRunCmd: server.runCmd, expiresInHours: 1 });
    // As a process leaves it that ends right before it pushes
    change({ deliveryPhase: "pr_open", prHeadSha: saved().candidateSha });
    server.down = true;
    const silent = await deliver(later(2));
    expect(silent.run).toMatchObject({ status: "ENVIRONMENT_FAILURE", deliveryPhase: "pr_open", prId: null });
    expect(silent.run.problemDetail).toContain("Cannot tell whether a PR was opened before that");
    server.down = false;
    const refused = await deliver(later(2));
    expect(refused.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused", deliveryPhase: "pr_open", prId: null });
    expect(refused.run.problemDetail).toContain("No PR was published. The approval by lead");
    expect(server.left()).toEqual([]);

    // It was opened, and only the number was not saved
    expect((await deliver()).run).toMatchObject({ status: "PR_OPEN", prId: "77" });
    const left = server.left().length;
    change({ prId: null, prUrl: null });
    expect((await deliver(later(2))).run).toMatchObject({ status: "PR_OPEN", prId: "77" });
    expect(server.left()).toHaveLength(left);

    // The same candidate again after a reopen: the old approval had its time
    server.prs[0].state = "CLOSED";
    expect((await deliver(later(2))).run.status).toBe("WAITING_FOR_HUMAN");
    reopen();
    expect((await deliver(later(2))).run).toMatchObject({ status: "VERIFIED", prId: null });
  }, SLOW);

  test("goal.yaml sets the time for a local handoff too; a person may ask for less, not for more, and only at these gates", async () => {
    writeGoal();
    const raw = Bun.YAML.parse(fs.readFileSync(goalFile("goal.yaml"), "utf8")) as { policy?: object };
    fs.writeFileSync(goalFile("goal.yaml"), Bun.YAML.stringify({ ...raw, policy: { ...raw.policy, approval_ttl_hours: 12 } }, null, 2));
    writePlans();
    commitAll("goal");
    expect((await run()).run.status).toBe("PLAN_GATE");
    await approvePlan();
    // Longer ago than the approval of the plan counts for anything: it has no end
    expect((await run({ mockHandler: workers().handler, ...later(100) })).run.status).toBe("VERIFIED");
    expect(() => approve("gate_6_promote", { expiresInHours: 13 })).toThrow("longer than the 12 hours that policy.approval_ttl_hours");
    expect(() => approve("outcome:OUT-A", { expiresInHours: 1 })).toThrow("--expires-in is for approvals that let a candidate leave");
    expect(cli(["approve", "--id", GOAL, "--gate", "gate_plan", "--expires-in", "2"])).toMatchObject({ code: 1, err: expect.stringContaining("--expires-in is part of an approval that lets a candidate leave") });
    expect(cli(["approve", "--id", GOAL, "--actor", "lead", "--expires-in", "2"])).toMatchObject({ code: 0, out: expect.stringContaining("counts until 2") });
    expect((await run(later(3))).run.status).toBe("VERIFIED");
    const { approvedAt, expiresAt } = approve("gate_6_promote");
    expect(Date.parse(expiresAt!) - Date.parse(approvedAt)).toBe(12 * HOUR);
    expect((await run(later(11))).run.status).toBe("HANDED_OFF");
    expect((await run(later(500))).run.status).toBe("HANDED_OFF");
  }, SLOW);

  test("P0 #1 & #4: expired Mode B recovery persists discovered PR directly (never creates #78) and reconciles merged unsaved PR without deadlocking", async () => {
    const { server, deliver } = await toDeliver();
    approve(OPEN_PR_GATE_ID, { deliveryRunCmd: server.runCmd, expiresInHours: 1 });
    // Publish PR #77 cleanly, then simulate crash before prId was saved
    expect((await deliver()).run).toMatchObject({ status: "PR_OPEN", prId: "77" });
    change({ prId: null, prUrl: null });

    // P0 #1: First `pr list` returns PR #77, second `pr list` would return `[]`; must persist #77 and NEVER call `pr create`
    let listCalls = 0;
    const createsBefore = server.left().filter((c) => c[2] === "create").length;
    const flakyRunCmd: typeof server.runCmd = (argv, opts) => {
      if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "list") {
        listCalls++;
        if (listCalls > 1) return { exitCode: 0, stdout: Buffer.from("[]"), stderr: Buffer.alloc(0) };
      }
      return server.runCmd(argv, opts);
    };
    const recovered = await deliver({ deliveryRunCmd: flakyRunCmd, ...later(2) });
    expect(recovered.run).toMatchObject({ status: "PR_OPEN", prId: "77" });
    expect(server.left().filter((c) => c[2] === "create").length).toBe(createsBefore);

    // P0 #4: Simulate crash before saving prId, merge PR preserving candidate ancestry, then resume AFTER expiry
    const pr = server.prs[0];
    const clone = path.join(sandbox, "clone-merge-ancestry");
    git(["clone", "-q", origin(), clone], sandbox);
    git(["merge", "-q", "--no-ff", "-m", "merge candidate", pr.headRefOid], clone);
    git(["push", "-q", "origin", "HEAD:main"], clone);
    pr.state = "MERGED";
    change({ prId: null, prUrl: null, deliveryPhase: "pr_open", status: "PR_OPEN" });
    const delivered = await deliver(later(2));
    expect(delivered.run.status).toBe("DELIVERED");
  }, SLOW);

  test("P0 #2: Mode B revalidates approval right before push and PR creation when expiry intervenes mid-flight", async () => {
    const { server, deliver } = await toDeliver();
    let offsetMs = 0;
    const now = () => new Date(Date.now() + offsetMs);
    approve(OPEN_PR_GATE_ID, { deliveryRunCmd: server.runCmd, expiresInHours: 1 });
    // Advance clock past expiry right after `git push` succeeds, immediately before `gh pr create`
    const expiringRunCmd: typeof server.runCmd = (argv, opts) => {
      const res = server.runCmd(argv, opts);
      if (argv[0] === "git" && argv[1] === "push") offsetMs = 2 * HOUR;
      return res;
    };
    const blocked = await deliver({ deliveryRunCmd: expiringRunCmd, now });
    expect(blocked.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused", deliveryPhase: "pr_open", prId: null });
    expect(server.left().filter((c) => c[2] === "create")).toHaveLength(0);
  }, SLOW);
});

describe("Finding 3: dependency files", () => {
  const zod: GoalOssProposal = { package: "zod", ecosystem: "npm", version: "3.23.0", license: "MIT", rationale: "Validation" };
  const locked = (name: string, version: string, host = "registry.npmjs.org") => ({ version, resolved: `https://${host}/${name}/-/${name}-${version}.tgz`, integrity: `sha512-${name}` });
  const lockfile = (packages: object) =>
    JSON.stringify({ name: "app", lockfileVersion: 3, requires: true, packages: { "": { name: "app", dependencies: { zod: "3.23.0" } }, "node_modules/zod": locked("zod", "3.23.0"), ...packages } });
  const build = async (lock: string) => {
    await plannedGoal({ groups: [groupA({ output_paths: ["src/a.ts", "package.json", "package-lock.json"] }), groupB()], proposals: [zod] });
    approveGoalOssAdoption({ rootDir: dir, goalId: GOAL, actor: "lead", allowedManifestFiles: ["package.json", "package-lock.json"] });
    return run({
      mockHandler: workers(undefined, (brief) => {
        if (brief.role !== "implementer" || !brief.outputPaths?.includes("package.json")) return;
        write("package.json", JSON.stringify({ dependencies: { zod: "3.23.0" } }), brief.cwd);
        write("package-lock.json", lock, brief.cwd);
      }).handler,
    });
  };

  for (const [name, packages, reason] of [
    ["an unrelated package", { "node_modules/evil-pkg": locked("evil-pkg", "9.9.9") }, "evil-pkg@9.9.9"],
    ["a download from elsewhere", { "node_modules/zod": locked("zod", "3.23.0", "evil.example") }, "Unapproved download location"],
  ] as const) {
    test(`an approval of zod@3.23.0 does not let ${name} into package-lock.json`, async () => {
      const { run: refused } = await build(lockfile(packages));
      expect(refused).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope" });
      expect(refused.problemDetail).toContain("'package-lock.json'");
      expect(refused.problemDetail).toContain(reason);
      expect(filesIn(refused.worktreeDir!)).not.toContain("package-lock.json");
    }, SLOW);
  }

  test("the lockfile of exactly the approved package gets in", async () => {
    const { run: built } = await build(lockfile({}));
    expect(built.status).toBe("VERIFIED");
    expect(filesIn(built.worktreeDir!)).toContain("package-lock.json");
  }, SLOW);

  test("package.json is no new checker: not in a plan of the Architect, and not in a draft at the approval", async () => {
    writeGoal();
    commitAll("goal");
    await expect(drafted(architect("package.json", '{"scripts":{"postinstall":"x"}}'))).rejects.toThrow(/dependency file 'package\.json' cannot be a new checker/);
    expect(draftsLeft()).toBe(false);

    // A draft that got it in some other way
    await drafted(architect("checkers/new.ts"));
    const paths = inStore(draftPaths);
    write("package.json", '{"dependencies":{"evil-pkg":"9.9.9"}}');
    const [pin] = pinCheckerBlobs(dir, ["package.json"]);
    fs.renameSync(path.join(dir, "package.json"), path.join(paths.checkersDir, "package.json"));
    const verificationPlan = Bun.YAML.parse(fs.readFileSync(paths.verificationPlanPath, "utf8")) as VerificationPlan;
    verificationPlan.bindings[0].pinned_checkers!.push(pin);
    const verificationPlanSha = computeVerificationPlanSha(verificationPlan);
    const executionPlan = { ...(Bun.YAML.parse(fs.readFileSync(paths.planPath, "utf8")) as GoalExecutionPlan), verification_plan_sha: verificationPlanSha };
    const meta = JSON.parse(fs.readFileSync(paths.metaPath, "utf8"));
    fs.writeFileSync(paths.verificationPlanPath, Bun.YAML.stringify(verificationPlan));
    fs.writeFileSync(paths.planPath, Bun.YAML.stringify(executionPlan));
    fs.writeFileSync(paths.metaPath, JSON.stringify({ ...meta, verificationPlanSha, executionPlanSha: computeExecutionPlanSha(executionPlan), checkers: [...meta.checkers, pin] }));
    await expect(approvePlan({ allowPinUpdate: true, ackBaselinePass: true })).rejects.toThrow(/dependency file 'package\.json' is not the one of the base commit/);
    expect([planApprovals(), saved().worktreeDir]).toEqual([[], null]);
  }, SLOW);
});

describe("Finding 4: a repair has the scope of its own plan", () => {
  test("an older plan that is put back does not go on with the repair of the newer one", async () => {
    await plannedGoal();
    const v1 = fs.readFileSync(goalFile("plan.yaml"));
    writePlans({ groups: [groupA(), groupB({ output_paths: ["src/b.ts", "src/extra.ts"] })] });
    await approvePlan();
    const paused = await run({ mockHandler: workers({ a: 20, b: 21 }, (brief) => (isRepair(brief) ? offline : undefined)).handler });
    expect(paused.run).toMatchObject({ problemCode: "environment", planRevision: 2, repairsUsed: 1 });
    expect(activeRepairOf(paused.run)).toMatchObject({ planRevision: 2, executionPlanSha: paused.run.executionPlanSha, allowedOutputPaths: ["src/b.ts", "src/extra.ts"] });

    fs.writeFileSync(goalFile("plan.yaml"), v1);
    const work = workers({ a: 20, b: 21 }, (brief) => {
      if (!isRepair(brief) || brief.role !== "implementer") return;
      write("src/b.ts", "export const value = () => 22;\n", brief.cwd);
      write("src/extra.ts", "export {};\n", brief.cwd);
      return pass;
    });
    const back = await run({ mockHandler: work.handler });
    expect(back.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope", planRevision: 1, activeRepairJson: null });
    expect(back.run.problemDetail).toContain("src/extra.ts");
    const repairs = work.builders().filter(isRepair);
    expect(repairs.length).toBeGreaterThan(0);
    for (const brief of repairs) expect(brief.outputPaths).toEqual(["src/b.ts"]);
    expect(filesIn(back.run.worktreeDir!)).not.toContain("src/extra.ts");
  }, SLOW);

  test("a saved repair that names another plan, or none, is dropped and not taken up", async () => {
    await plannedGoal();
    const paused = await run({ mockHandler: workers({ a: 20, b: 21 }, (brief) => (isRepair(brief) ? offline : undefined)).handler });
    const repair = activeRepairOf(paused.run)!;
    for (const other of [{ ...repair, planRevision: 2 }, { ...repair, executionPlanSha: "other" }, { ...repair, planRevision: undefined, executionPlanSha: undefined }]) {
      change({ activeRepairJson: JSON.stringify(other), repairsUsed: 2 });
      expect((await run()).run).toMatchObject({ problemCode: "repair-gave-up", activeRepairJson: null }); // No agent ran
    }
  }, SLOW);

  test("an outcome without approved paths gets no repair, and never the paths of another group", async () => {
    await plannedGoal({ groups: [groupA(), groupB({ output_paths: undefined })] });
    const work = workers({ a: 20 }, (brief) => {
      if (brief.role === "implementer" && !brief.outputPaths?.includes("src/a.ts")) write("src/b.ts", "export const value = () => 21;\n", brief.cwd);
    });
    const { run: stopped } = await run({ mockHandler: work.handler });
    expect(stopped).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "outcome-failed", repairsUsed: 0, activeRepairJson: null });
    expect(stopped.problemDetail).toContain("Outcome 'OUT-B' has no approved repair output_paths scope; edit plan.yaml to expand scope");
    expect(work.calls.some(isRepair)).toBe(false);
  }, SLOW);
});

describe("Finding 5: an approved checker is in the commit", () => {
  const refusedWith = async (reason: RegExp) => {
    const before = saved().worktreeDir ? git(["rev-parse", "HEAD"], saved().worktreeDir!) : git(["rev-parse", "HEAD"]);
    await expect(approvePlan()).rejects.toThrow(reason);
    expect([planApprovals(), draftsLeft()]).toEqual([[], true]);
    expect(fs.readdirSync(goalFile(""))).toEqual(["goal.yaml"]);
    const { worktreeDir } = saved();
    expect([git(["rev-parse", "HEAD"], worktreeDir!), git(["status", "--porcelain"], worktreeDir!)]).toEqual([before, ""]);
    expect((await run()).run.status).toBe("PLAN_GATE");
  };

  test("one that .gitignore leaves out is refused, and nothing is approved", async () => {
    writeGoal();
    write(".gitignore", "checkers/local-*\n");
    commitAll("goal");
    await drafted(architect("checkers/local-new.ts"));
    await refusedWith(/git ignores the new checker 'checkers\/local-new\.ts'/);
  }, SLOW);

  test("one that a hook changes or takes out is refused, and approving again works once the hook is gone", async () => {
    writeGoal();
    commitAll("goal");
    await drafted(architect("checkers/new.ts"));
    const hook = path.join(dir, ".git/hooks/pre-commit");
    for (const [script, reason] of [
      ["echo '// formatted' >> checkers/new.ts && git add checkers/new.ts", /'checkers\/new\.ts' was committed with other content/],
      ["git rm -q --cached checkers/new.ts && echo x > other && git add other", /'checkers\/new\.ts' is missing from the commit/],
    ] as const) {
      fs.writeFileSync(hook, `#!/bin/sh\n${script}\n`);
      fs.chmodSync(hook, 0o755);
      await refusedWith(reason);
    }
    fs.rmSync(hook);
    const { run: approved } = await approvePlan();
    expect(git(["show", "HEAD:checkers/new.ts"], approved.worktreeDir!)).toBe(check().trim());
  }, SLOW);
});

describe("Finding 6: switches that lift a protection", () => {
  test("only true, false or no value is read, and an empty value turns nothing on", () => {
    expect(readGoalSwitches({ "allow-pin-update": true, "ack-baseline-pass": "true", architect: "false" })).toEqual({ "allow-pin-update": true, "ack-baseline-pass": true, architect: false, json: false, "no-proof-cache": false, "allow-same-vendor-review": false, "auto-resolve-conflicts": false, "queue-ablations": false, "ablate-all": false, "write-inbox": false, unattended: false, "dry-run": false });
    for (const flag of ["allow-pin-update", "ack-baseline-pass", "architect", "no-proof-cache", "allow-same-vendor-review", "json"]) {
      for (const value of ["", "no", "0", "False", "TRUE", " true"]) {
        expect(findFlagProblems("goal", { [flag]: value })).toEqual([expect.stringContaining(`Invalid --${flag} '${value}'`)]);
        expect(() => readGoalSwitches({ [flag]: value })).toThrow(`Invalid --${flag}`);
      }
      expect(findFlagProblems("goal", { [flag]: "false" })).toEqual([]);
    }
    expect(findFlagProblems("goal", { "allow-manifests": "false" })).toEqual([expect.stringContaining("Expected: file names")]);
    expect(findFlagProblems("goal", { "allow-manifests": "package.json" })).toEqual([]);
  });

  test("a deleted verification_plan.yaml does not let a draft replace a checker, and --allow-pin-update=false allows nothing", async () => {
    writeGoal();
    commitAll("goal");
    await drafted(architect("checkers/one.ts"));
    await approvePlan();
    fs.rmSync(goalFile("verification_plan.yaml"));
    await drafted(architect("checkers/two.ts"));
    await expect(approvePlan()).rejects.toThrow(/checker 'checkers\/one\.ts'.*--allow-pin-update/);

    const gate = ["approve", "--id", GOAL, "--gate", "gate_plan", "--actor", "lead"];
    for (const off of [[], ["--allow-pin-update=false"], ["--allow-pin-update", "false"]]) {
      expect(cli([...gate, ...off])).toMatchObject({ code: 1, err: expect.stringContaining("The plan drops or changes what is pinned now") });
    }
    for (const wrong of [["--allow-pin-update="], ["--allow-pin-update=no"]]) expect(cli([...gate, ...wrong])).toMatchObject({ code: 1, err: expect.stringContaining("Invalid --allow-pin-update") });
    expect(cli([...gate, "--allow-pin-update", ""])).toMatchObject({ code: 1, err: expect.stringContaining("is empty") });
    expect([planApprovals().length, draftsLeft()]).toEqual([1, true]);
    expect(cli([...gate, "--allow-pin-update=true"])).toMatchObject({ code: 0, out: expect.stringContaining("Approved plan") });
  }, SLOW);

  test("--ack-baseline-pass=false acknowledges nothing", async () => {
    write("src/a.ts", "export const value = () => 20;\n");
    write("src/b.ts", "export const value = () => 22;\n");
    writeGoal();
    writePlans();
    commitAll("goal");
    await run();
    const gate = ["approve", "--id", GOAL, "--gate", "gate_plan", "--actor", "lead"];
    for (const off of [[], ["--ack-baseline-pass=false"]]) expect(cli([...gate, ...off])).toMatchObject({ code: 1, err: expect.stringContaining("already pass before the work") });
    expect(planApprovals()).toEqual([]);
    expect(cli([...gate, "--ack-baseline-pass"])).toMatchObject({ code: 0, out: expect.stringContaining("Approved plan") });
  }, SLOW);
});

describe("Finding 7: reopening a delivery", () => {
  test("after a closed PR the next run opens a new one, as often as it takes", async () => {
    const { server, deliver, approvePr, reopen } = await toDeliver();
    approvePr();
    for (const [prId, before] of [["77", null], ["78", '["77"]'], ["79", '["77","78"]']] as const) {
      expect((await deliver()).run).toMatchObject({ status: "PR_OPEN", prId, supersededPrIdsJson: before });
      if (prId === "79") break;
      server.prs.at(-1)!.state = "CLOSED";
      expect((await deliver()).run).toMatchObject({ status: "WAITING_FOR_HUMAN", deliveryPhase: "pr_open", prId });
      expect(reopen()).toMatchObject({ status: "PREFLIGHT", deliveryPhase: "none", prId: null, prUrl: null });
    }
    server.squash(server.prs[2]);
    expect((await deliver()).run).toMatchObject({ status: "DELIVERED", prId: "79" });
  }, SLOW);

  test("an open PR that was given up is not taken for the new one", async () => {
    const { server, deliver, approvePr, reopen } = await toDeliver();
    approvePr();
    await deliver();
    expect(reopen().problemDetail).toContain("PR #77 is still open: close it");
    expect((await deliver()).run).toMatchObject({ status: "PR_OPEN", prId: "78" });
    expect(server.prs.map((p) => p.number)).toEqual([77, 78]);
  }, SLOW);

  test("without an answer of the provider nothing changes: the PR may be merged by squash, and is", async () => {
    const { server, deliver, approvePr, reopen } = await toDeliver();
    approvePr();
    await deliver();
    const mergedSha = server.squash(server.prs[0]);
    const before = saved();
    server.down = true;
    expect(() => reopen()).toThrow(/Cannot tell whether PR #77 is merged, so nothing was changed.*HTTP 502/);
    expect(saved()).toEqual(before);
    expect((await deliver()).run).toMatchObject({ status: "ENVIRONMENT_FAILURE", deliveryPhase: "pr_open", prId: "77" }); // No agent ran
    server.down = false;
    expect(() => reopen()).toThrow(/PR #77 is merged\. Resume/);
    expect((await deliver()).run).toMatchObject({ status: "DELIVERED", mergedSha });
  }, SLOW);

  test("a candidate that somebody merged by hand is delivered, although its PR was closed", async () => {
    const { server, deliver, approvePr, reopen } = await toDeliver();
    approvePr();
    const { run: open } = await deliver();
    git(["merge", "-q", "--no-ff", "--no-edit", open.candidateSha!]);
    git(["push", "-q", "origin", "main"]);
    server.prs[0].state = "CLOSED";
    expect(() => reopen()).toThrow(/is already merged into 'main'\. Resume/);
    expect(saved()).toMatchObject({ deliveryPhase: "pr_open", prId: "77" });
    expect((await deliver()).run).toMatchObject({ status: "DELIVERED", mergedSha: git(["rev-parse", "main"]) });
  }, SLOW);

  test("the owner lock comes before goal.yaml, in `goal plan` too, and a mistyped goal leaves nothing behind", async () => {
    const { reopen } = await toDeliver();
    const plan = ["plan", "--id", GOAL, "--command", `bun ${CHECKER} a`];
    const spec = fs.readFileSync(goalFile("goal.yaml"));
    inStore((store) => {
      const lock = store.acquireOwnerLock();
      fs.writeFileSync(goalFile("goal.yaml"), "[half a file"); // Somebody writes it at this moment
      expect(() => reopen()).toThrow(/already running/);
      expect(cli(plan)).toMatchObject({ code: 1, err: expect.stringContaining("already running") });
      fs.writeFileSync(goalFile("goal.yaml"), spec);
      lock.release();
    });
    const states = path.dirname(inStore((s) => s.stateDir));
    for (const args of [["plan", "--id", "typo", "--command", "bun x"], ["reopen", "typo"]]) expect(cli(args)).toMatchObject({ code: 1, err: expect.stringContaining("Goal 'typo' not found") });
    expect(fs.readdirSync(states)).toEqual([GOAL]);
  }, SLOW);
});

describe("Finding 8: what an unfinished group settled", () => {
  /** The first review of `src/a.ts` blocks with this text; the edit after it settles the finding. */
  const settles = (text: string, then: (brief: WorkerBrief) => WorkerResult | void = () => {}) => {
    let reviews = 0;
    return workers(undefined, (brief) => {
      const own = then(brief);
      if (own) return own;
      if (brief.role === "code_reviewer" && ++reviews === 1) return blocking(text, "src/a.ts");
    });
  };
  const settled = () => inStore((s) => s.listSettledFindingsForRun(s.getRun(GOAL)!.runId).map((f) => [f.groupId, f.summary]));
  const provisional = () => inStore((s) => s.listProvisionalFindings(s.getRun(GOAL)!.runId).map((f) => [f.planRevision, f.groupId, f.summary]));

  test("is told to nobody after the group was planned again; what the finished group settled is", async () => {
    await plannedGoal();
    const failed = await run({ mockHandler: settles("Finding of the first try", stopsAfterMerge("src/a.ts", 20)).handler });
    expect(failed.run.status).toBe("ENVIRONMENT_FAILURE");
    expect([settled(), provisional()]).toEqual([[], [[1, "grp-a", "Finding of the first try"]]]);

    writePlans({ groups: [groupA({ objective: "Make a 20 in another way" }), groupB()] });
    await approvePlan();
    const work = settles("Finding of the second try");
    expect((await run({ mockHandler: work.handler })).run.status).toBe("VERIFIED");
    const told = (file: string) => work.builders().filter((c) => c.outputPaths?.includes(file)).flatMap((c) => c.settledFindings ?? []).join();
    expect(told("src/b.ts")).toContain("Finding of the second try");
    expect(told("src/a.ts") + told("src/b.ts")).not.toContain("Finding of the first try");
    expect(settled()).toEqual([["grp-a", "Finding of the second try"]]);
    expect(provisional()).toEqual([[1, "grp-a", "Finding of the first try"]]);
  }, SLOW);
});

describe("Finding 9: what is in an artifact", () => {
  const schema = (version: number) => `{"version":${version}}\n`;
  const artifact = (ref: string) => [{ from: "grp-a", reason: "artifact" as const, ref }];
  const chain = (over: Partial<GoalGroupSpec> = {}) => ({ groups: [groupA({ output_paths: ["src/a.ts", "schema.json"] }), groupB({ depends_on: artifact("schema.json"), ...over })] });
  /** Part a also makes schema.json. `extend`: part b changes it as well. */
  const build = (extend = false, step: (brief: WorkerBrief) => WorkerResult | void = () => {}) =>
    workers(undefined, (brief) => {
      if (brief.role === "implementer" && brief.outputPaths?.includes("src/a.ts")) write("schema.json", schema(1), brief.cwd);
      if (extend && brief.role === "implementer" && brief.outputPaths?.includes("src/b.ts")) write("schema.json", schema(10 + ++written), brief.cwd);
      return step(brief);
    });
  let limit = 2;
  /** A new plan with the same two groups, so only what is in the files can make one of them run again. */
  const replan = async (setup: GoalSetup) => {
    edit(goalFile("goal.yaml"), /max_task_repairs: \d+/, `max_task_repairs: ${++limit}`);
    writePlans(setup);
    await approvePlan();
  };
  const rebuilt = async (extend = false) => {
    const work = build(extend);
    const events: string[] = [];
    expect((await run({ mockHandler: work.handler, onEvent: (e) => events.push(e) })).run.status).toBe("VERIFIED");
    return { builds: [work.builds("src/a.ts"), work.builds("src/b.ts")], events: events.join("\n") };
  };

  for (const [name, ref] of [["a file", "schema.json"], ["a name for what the group made", "the schema (JSON)"]]) {
    test(`a later commit to ${name} builds the group on top of it again, and only once`, async () => {
      const setup = chain({ depends_on: artifact(ref) });
      await plannedGoal(setup);
      const { run: first } = await run({ mockHandler: build().handler });
      const digests = artifactDigestsOf(inStore((s) => s.getGroup(first.runId, 1, "grp-a")!));
      expect(digests).toEqual({ [`grp-a:${ref}`]: computeArtifactDigestAtCommit(first.worktreeDir!, "HEAD", ref, ["src/a.ts", "schema.json"]) });

      write("schema.json", schema(2), first.worktreeDir!);
      commitAll("schema v2", first.worktreeDir!);
      await replan(setup);
      const second = await rebuilt();
      expect(second.builds).toEqual([0, 1]);
      expect(second.events).toContain(`Changed since 'grp-a' was completed: grp-a:${ref}`);
      await replan(setup);
      expect((await rebuilt()).builds).toEqual([0, 0]);
    }, SLOW);
  }

  test("a group that changes the artifact itself is not out of date because of that, finished or paused", async () => {
    const setup = chain({ output_paths: ["src/b.ts", "schema.json"] });
    await plannedGoal(setup);
    const paused = await run({
      mockHandler: build(true, (brief) => {
        return stopsAfterMerge("src/b.ts", 22)(brief);
      }).handler,
    });
    expect(paused.run.status).toBe("ENVIRONMENT_FAILURE");
    const groupOf = (id: string) => inStore((s) => s.getGroup(paused.run.runId, s.getRun(GOAL)!.planRevision, id)!);
    const begun = groupOf("grp-b");
    expect(git(["show", "HEAD:schema.json"], paused.run.worktreeDir!)).not.toBe(schema(1).trim());
    expect((await rebuilt(true)).builds[0]).toBe(0);
    expect(groupOf("grp-b")).toMatchObject({ status: "completed", initiativeId: begun.initiativeId, baseSha: begun.baseSha });
    await replan(setup);
    expect((await rebuilt(true)).builds).toEqual([0, 0]);
  }, SLOW);

  test("the digest is of files, folders, names and nothing, also when the project is a folder of the repository", () => {
    write("app/schemas/one.json", schema(1));
    write("app/.sdd/log", "1");
    const first = commitAll("one");
    write("app/schemas/two.json", schema(2));
    write("app/.sdd/log", "2");
    write("schemas/one.json", "not this one");
    const second = commitAll("two");
    const app = path.join(dir, "app");
    const digest = (sha: string, ref: string, outputs?: string[]) => computeArtifactDigestAtCommit(app, sha, ref, outputs);
    expect(digest(first, "schemas/one.json")).toBe(digest(second, "./schemas/one.json"));
    expect(digest(first, "schemas")).not.toBe(digest(second, "schemas/"));
    for (const outputs of [["schemas"], ["schemas/*.json"]]) expect(digest(first, "../the schemas", outputs)).not.toBe(digest(second, "../the schemas", outputs));
    expect(digest(first, "the schemas", ["**"])).not.toBe(digest(second, "the schemas", ["**"]));
    expect(digest(first, "the log", [".sdd/log"])).toBe(digest(second, "the log", [".sdd/log"])); // Records of the runs
    expect(digest(first, "nothing")).toBe(digest(second, "nothing", ["src/none.ts"]));
    expect(digest(first, "schemas/two.json")).not.toBe(digest(second, "schemas/two.json"));
    for (const ref of ["schemas", "nothing"]) expect(digest(first, ref)).toMatch(/^[0-9a-f]{64}$/);
    expect(() => digest("0".repeat(40), "schemas")).toThrow(/does not exist/);
  });
});

describe("Finding 10: a goal.yaml behind a symlink", () => {
  test("is refused as a symlink before its base branch is looked for", async () => {
    await plannedGoal();
    const outside = path.join(sandbox, "goal.yaml");
    fs.renameSync(goalFile("goal.yaml"), outside);
    fs.appendFileSync(outside, "\nbase_branch: does-not-exist\n");
    fs.symlinkSync(outside, goalFile("goal.yaml"));
    await expect(planGoalWithArchitect({ rootDir: dir, goalId: GOAL, driver: { id: "mock", dispatch: async () => noAgents() } })).rejects.toThrow(/Refused symlink at '\.sdd\/goals\/g\/goal\.yaml'/);
    await expect(run()).rejects.toThrow(/Refused symlink/);
    expect(() => reopenGoalDelivery({ rootDir: dir, goalId: GOAL })).toThrow(/Refused symlink/);
    expect(cli(["plan", "--id", GOAL, "--command", `bun ${CHECKER} a`])).toMatchObject({ code: 1, err: expect.stringContaining("Refused symlink") });
  }, SLOW);
});

describe("Finding 11: a required test that does not run on the base", () => {
  test("is a broken baseline, although another test fails there", async () => {
    writeGoal();
    commitAll("goal");
    await drafted(architect("checkers/new.ts", check(true)));
    for (const over of [{}, { ackBaselinePass: true, allowPinUpdate: true }]) {
      await expect(approvePlan(over)).rejects.toThrow(/broken baseline.*Required test ID 'a' did not execute/);
    }
    expect([planApprovals(), draftsLeft()]).toEqual([[], true]);
  }, SLOW);
});

describe("After the merge", () => {
  test("the status shows the proofs of the merged tree also when they fail", async () => {
    await plannedGoal();
    const { run: verified } = await run({ mockHandler: workers().handler });
    approve("gate_6_promote");
    await run();
    const verdicts = () => getGoalStatus(dir, GOAL).proofs.map((p) => [p.outcomeId, p.verdict]);
    expect(verdicts()).toEqual([["OUT-A", "PASS"], ["OUT-B", "PASS"]]);
    git(["merge", "-q", "--no-ff", "--no-commit", `goal/${GOAL}`]);
    write("src/a.ts", "export const value = () => 1;\n");
    commitAll("a bad merge");
    const failed = await run();
    const postMergeTreeSha = git(["rev-parse", "HEAD^{tree}"]);
    expect(failed.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "outcome-failed", deliveryPhase: "post_merge_verifying", postMergeTreeSha });
    expect(postMergeTreeSha).not.toBe(verified.candidateTreeSha!);
    expect(verdicts()).toEqual([["OUT-A", "FAIL"], ["OUT-B", "PASS"]]);
    expect(cli(["status", "--id", GOAL]).out).toContain("outcome OUT-A: FAIL");
  }, SLOW);
});
