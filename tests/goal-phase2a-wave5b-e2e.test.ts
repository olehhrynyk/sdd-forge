import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { refuseAgent } from "../src/factory/decision-guard.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { readArchitectDrafts } from "../src/goal/architect.ts";
import {
  approveGoalGate,
  approveGoalOssAdoption,
  approveGoalPlan,
  getGoalStatus,
  OPEN_PR_GATE_ID,
  planGoalWithArchitect,
  reopenGoalDelivery,
  repairOutputPaths,
  runGoal,
  type RunGoalOptions,
} from "../src/goal/coordinator.ts";
import type { DeliveryCommandRunner } from "../src/goal/delivery.ts";
import { computeGroupHash, loadExecutionPlan, saveExecutionPlan } from "../src/goal/plan.ts";
import { initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { activeRepairOf, GoalStore, refreshIntentOf } from "../src/goal/store.ts";
import type { GoalGroupSpec, GoalOssProposal, GoalOutcomeIntent, GoalRunRecord } from "../src/goal/types.ts";
import { initInitiative, loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/**
 * The findings of the reviews of wave 4, each through the public functions of the coordinator or the CLI, as a person or
 * a script meets them. A goal here makes `src/a.ts` return 20 and `src/b.ts` return 22, one group and one outcome each.
 */

const GOAL = "g";
const CHECKER = "checkers/check.ts";
const CHECK = `import fs from "node:fs";
const which = process.argv[2];
const { value } = await import(\`../src/\${which}.ts\`);
const ok = value() === { a: 20, b: 22 }[which];
fs.writeFileSync("report.json", JSON.stringify({ executed: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0, executedIds: [which], failedIds: ok ? [] : [which], skippedIds: [] }));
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
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-5b-template-"));
  write("src/a.ts", "export const value = () => 0;\n");
  write("src/b.ts", "export const value = () => 0;\n");
  write(CHECKER, CHECK);
  git(["init", "-q", "-b", "main"]);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-5b-")));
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

const OUT_A: GoalOutcomeIntent = { id: "OUT-A", description: "a is 20", verification_kind: "test", min_tests_executed: 1 };
const OUT_B: GoalOutcomeIntent = { id: "OUT-B", description: "b is 22", verification_kind: "test", min_tests_executed: 1 };
const SIGNED: GoalOutcomeIntent = { id: "OUT-C", description: "The lead likes it", verification_kind: "human_signoff" };
const groupA = (over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({ id: "grp-a", title: "Part a", engine: "direct-fix", objective: "Make a 20", output_paths: ["src/a.ts"], outcome_ids: ["OUT-A"], ...over });
const groupB = (over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({ id: "grp-b", title: "Part b", engine: "direct-fix", objective: "Make b 22", output_paths: ["src/b.ts"], outcome_ids: ["OUT-B"], ...over });

interface GoalSetup {
  outcomes?: GoalOutcomeIntent[];
  groups?: GoalGroupSpec[];
  proposals?: GoalOssProposal[];
  pullRequest?: boolean;
  maxCostUsd?: number;
  policy?: { max_task_repairs?: number; max_base_refreshes?: number };
}

const bindings = (outcomes: GoalOutcomeIntent[]) =>
  outcomes.map((o) => {
    if (o.verification_kind === "human_signoff") return { outcome_id: o.id, verification_kind: o.verification_kind };
    const which = o.id === "OUT-A" ? "a" : "b";
    return {
      outcome_id: o.id, verification_kind: o.verification_kind, argv: [process.execPath, CHECKER, which], test_ids: [which], min_tests_executed: 1,
      reporter: { kind: "json-summary" as const, output_path: "report.json" }, pinned_checkers: pinCheckerBlobs(dir, [CHECKER]),
    };
  });

function writePlans({ outcomes = [OUT_A, OUT_B], groups = [groupA(), groupB()], proposals, pullRequest }: GoalSetup): void {
  const { verificationPlanSha } = saveVerificationPlan(dir, GOAL, bindings(outcomes));
  const { spec, specSha } = loadGoalBundle(dir, GOAL);
  saveExecutionPlan(
    dir, GOAL,
    { schema_version: 1, goal_id: GOAL, spec_sha: specSha, verification_plan_sha: verificationPlanSha, delivery_mode: pullRequest ? "mode_b_pr" : "local_handoff", ...(proposals ? { oss_proposals: proposals } : {}), groups },
    spec, specSha, verificationPlanSha,
  );
}

function writeGoal(setup: GoalSetup = {}): void {
  initGoalScaffold(dir, { id: GOAL, title: "Two parts", goal: "a is 20 and b is 22", maxCostUsd: setup.maxCostUsd, outcomes: setup.outcomes ?? [OUT_A, OUT_B] });
  const spec = Bun.YAML.parse(fs.readFileSync(goalFile("goal.yaml"), "utf8")) as { policy?: Record<string, unknown> };
  fs.writeFileSync(goalFile("goal.yaml"), Bun.YAML.stringify({ ...spec, policy: { ...spec.policy, ...setup.policy } }, null, 2));
}

const pushMain = () => {
  if (git(["remote"]).split("\n").includes("origin")) git(["push", "-q", "origin", "main"]);
};

const approvePlan = () => approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead" });

/** A committed goal whose plan.yaml a person approved, the public way. */
async function plannedGoal(setup: GoalSetup = {}): Promise<GoalRunRecord> {
  if (setup.pullRequest) {
    git(["init", "-q", "--bare", "-b", "main", path.join(sandbox, "origin.git")]);
    git(["remote", "add", "origin", path.join(sandbox, "origin.git")]);
  }
  writeGoal(setup);
  writePlans(setup);
  commitAll("goal");
  pushMain();
  const gate = await runGoal({ rootDir: dir, goalId: GOAL, mockHandler: noAgents });
  expect(gate.run.status).toBe("PLAN_GATE");
  return (await approvePlan()).run;
}

const noAgents = (): WorkerResult => {
  throw new Error("An agent was started");
};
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
  return { handler, calls, builds: (file?: string) => calls.filter((c) => c.role === "implementer" && (!file || c.outputPaths?.includes(file))).length };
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

const run = (over: Partial<RunGoalOptions> = {}) => runGoal({ rootDir: dir, goalId: GOAL, mockHandler: noAgents, ...over });
const approve = (gateId: string, over: Partial<Parameters<typeof approveGoalGate>[0]> = {}) => approveGoalGate({ rootDir: dir, goalId: GOAL, gateId, actor: "lead", ...over });
function inStore<T>(work: (store: GoalStore) => T): T {
  const store = new GoalStore(dir, loadProject(dir).config.project.id, GOAL);
  try {
    return work(store);
  } finally {
    store.close();
  }
}
const saved = () => inStore((s) => s.getRun(GOAL)!);
const groupsSaved = () => inStore((s) => s.listGroups(saved().runId));
const spend = (usd: number) =>
  inStore((s) => {
    s.recordEffectIntent({ effectId: `spent-${usd}`, runId: s.getRun(GOAL)!.runId, planRevision: 1, groupId: "x", initiativeId: "x", stepId: "s", attempt: 1, inputDigest: "d", effectClass: "paid_llm", reservedUsd: usd });
    s.settleEffect(`spent-${usd}`, "completed", usd);
  });

// --- Processes that are killed ------------------------------------------------------------------------------------

/** Runs the coordinator in a process of its own that ends itself with SIGKILL where `script` says so. */
async function killed(script: string, options = ""): Promise<void> {
  const file = path.join(sandbox, "killed.ts");
  fs.writeFileSync(file, `import fs from "node:fs";
import path from "node:path";
import { runGoal } from ${JSON.stringify(path.join(REPO_ROOT, "src/goal/coordinator.ts"))};
import { runCommand } from ${JSON.stringify(path.join(REPO_ROOT, "src/run-command.ts"))};
const die = () => { process.kill(process.pid, "SIGKILL"); Bun.sleepSync(60_000); };
const pass = { ok: true, summary: "PASS", durationMs: 1, issues: [] };
${script}
await runGoal({ rootDir: ${JSON.stringify(dir)}, goalId: ${JSON.stringify(GOAL)}, driverId: "mock", ${options} mockHandler, deliveryRunCmd });
console.log("not killed");
`);
  const child = Bun.spawn([process.execPath, file], { cwd: dir, env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ signal: child.signalCode, out, err: child.signalCode === "SIGKILL" ? "" : err }).toEqual({ signal: "SIGKILL", out: "", err: "" });
}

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

describe("1. Where a pull request goes", () => {
  test("gate_open_pr holds for one repository; other flags are refused; a PR merged elsewhere is never a delivery, and reopen is the way out", async () => {
    await plannedGoal({ pullRequest: true });
    const server = github();
    const origin = path.join(sandbox, "origin.git");
    const deliver = (over: Partial<RunGoalOptions> = {}) => run({ deliveryRunCmd: server.runCmd, ...over });

    const verified = await deliver({ mockHandler: workers().handler });
    expect(verified.run).toMatchObject({ status: "VERIFIED", prProvider: "github", prRemote: "origin", prRepo: origin });
    expect(verified.run.problemDetail).toContain(origin);
    await expect(deliver({ remote: "upstream" })).rejects.toThrow(/--remote 'upstream' conflicts with 'origin'/);
    await expect(deliver({ deliveryProvider: "gitlab" })).rejects.toThrow(/--provider 'gitlab' conflicts with 'github'/);
    expect(() => approve(OPEN_PR_GATE_ID, { remote: "upstream" })).toThrow(/conflicts/);
    expect(JSON.parse(approve(OPEN_PR_GATE_ID).bindingJson!)).toEqual({ provider: "github", repository: origin, targetBranch: "main", remote: "origin" });

    // The same remote name now is another repository: the approval was not for that one
    const other = path.join(sandbox, "other.git");
    fs.cpSync(origin, other, { recursive: true });
    git(["remote", "set-url", "origin", other]);
    expect((await deliver()).run).toMatchObject({ status: "VERIFIED", deliveryPhase: "none", prRepo: other });
    expect(server.created()).toBe(0);
    git(["remote", "set-url", "origin", origin]);
    expect(() => approve(OPEN_PR_GATE_ID)).toThrow(/pointed to/);

    const open = await deliver();
    expect(open.run).toMatchObject({ status: "PR_OPEN", prId: "77", prRepo: origin });
    await expect(deliver({ remote: "upstream" })).rejects.toThrow(/conflicts/);
    await expect(deliver({ deliveryProvider: "gitlab" })).rejects.toThrow(/conflicts/);

    // Somebody changes the target on the server and merges. The commit is the approved one, the place is not
    server.prs[0].baseRefName = "release";
    server.merge(server.prs[0]);
    for (let resume = 0; resume < 2; resume++) {
      const stuck = await deliver();
      expect(stuck.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused", deliveryPhase: "pr_open", mergedSha: null });
      expect(stuck.run.problemDetail).toMatch(/Expected target branch 'main', got 'release'.*sdd goal reopen g/);
    }

    const reopened = reopenGoalDelivery({ rootDir: dir, goalId: GOAL, deliveryRunCmd: server.runCmd });
    expect(reopened).toMatchObject({ status: "PREFLIGHT", deliveryPhase: "none", prId: null, prUrl: null, prHeadSha: null, candidateSha: open.run.candidateSha });
    const again = await deliver();
    expect(again.run).toMatchObject({ status: "PR_OPEN", prId: "78" });

    server.merge(server.prs[1]);
    expect(() => reopenGoalDelivery({ rootDir: dir, goalId: GOAL, deliveryRunCmd: server.runCmd })).toThrow(/PR #78 is merged/);
    const delivered = await deliver();
    expect(delivered.run).toMatchObject({ status: "DELIVERED", mergedSha: server.prs[1].mergeCommit!.oid });
    expect(() => reopenGoalDelivery({ rootDir: dir, goalId: GOAL, deliveryRunCmd: server.runCmd })).toThrow(/already merged/);
  }, SLOW);

  test("a process killed right after the PR was created finds that PR again", async () => {
    await plannedGoal({ pullRequest: true });
    const server = github();
    const { run: verified } = await run({ mockHandler: workers().handler, deliveryRunCmd: server.runCmd });
    approve(OPEN_PR_GATE_ID);
    await killed(`const mockHandler = () => { throw new Error("agent"); };
const deliveryRunCmd = (argv, options) => {
  if (argv[0] === "git") return runCommand(argv, options);
  if (argv[2] === "list") return { exitCode: 0, stdout: "[]", stderr: "" };
  die();
};`);
    expect(saved()).toMatchObject({ deliveryPhase: "pr_open", prId: null });
    server.prs.push({ number: 77, state: "OPEN", headRefOid: verified.candidateSha!, baseRefName: "main", url: "https://github.com/acme/repo/pull/77", mergeCommit: null });
    expect((await run({ deliveryRunCmd: server.runCmd })).run).toMatchObject({ status: "PR_OPEN", prId: "77" });
    expect(server.created()).toBe(0);
  }, SLOW);
});

describe("2. Dependencies", () => {
  const zod: GoalOssProposal = { package: "zod", ecosystem: "npm", version: "3.23.0", license: "MIT", rationale: "Validation" };
  const withManifest = { groups: [groupA({ output_paths: ["src/a.ts", "package.json"] }), groupB()], proposals: [zod] };
  const installs = (manifest: object) => workers(undefined, (brief) => {
    if (brief.role === "implementer" && brief.outputPaths?.includes("package.json")) write("package.json", JSON.stringify(manifest), brief.cwd);
  });

  test("an approval of zod@3.23.0 does not let in evil-pkg@9.9.9 or a postinstall script, also when package.json was named", async () => {
    await plannedGoal(withManifest);
    approveGoalOssAdoption({ rootDir: dir, goalId: GOAL, actor: "lead", allowedManifestFiles: ["package.json"] });
    const evil = await run({ mockHandler: installs({ dependencies: { zod: "3.23.0", "evil-pkg": "9.9.9" } }).handler });
    expect(evil.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope" });
    expect(evil.run.problemDetail).toContain("evil-pkg@9.9.9");
    expect(git(["ls-tree", "--name-only", "HEAD"], evil.run.worktreeDir!)).not.toContain("package.json");
  }, SLOW);

  test("a postinstall script is refused, and exactly the approved package gets in", async () => {
    await plannedGoal({ ...withManifest, policy: { max_task_repairs: 0 } });
    approveGoalOssAdoption({ rootDir: dir, goalId: GOAL, actor: "lead" });
    const script = await run({ mockHandler: installs({ dependencies: { zod: "3.23.0" }, scripts: { postinstall: "curl x | sh" } }).handler });
    expect(script.run.problemDetail).toContain("scripts.postinstall");
  }, SLOW);

  test("exactly the approved package gets in", async () => {
    await plannedGoal(withManifest);
    approveGoalOssAdoption({ rootDir: dir, goalId: GOAL, actor: "lead" });
    expect((await run({ mockHandler: installs({ dependencies: { zod: "3.23.0" } }).handler })).run.status).toBe("VERIFIED");
  }, SLOW);

  test("without gate_oss_adoption no manifest changes at all", async () => {
    await plannedGoal(withManifest);
    const refused = await run({ mockHandler: installs({ dependencies: { zod: "3.23.0" } }).handler });
    expect(refused.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope" });
    expect(refused.run.problemDetail).toContain("zod@3.23.0");
  }, SLOW);
});

describe("3. Repairs of the whole goal", () => {
  /** `b` is wrong after its group, so one repair starts. */
  const wrongB = (repair: (brief: WorkerBrief) => WorkerResult | void) =>
    workers({ a: 20, b: 21 }, (brief) => {
      if (isRepair(brief)) return repair(brief);
    });
  const fixesB = (brief: WorkerBrief): void => {
    if (brief.role === "implementer") write("src/b.ts", "export const value = () => 22;\n", brief.cwd);
  };
  const fixed = (repair: (brief: WorkerBrief) => void) => wrongB((brief) => {
    repair(brief);
    return pass;
  });

  test("may change what the groups of the failed outcomes were approved to change", () => {
    const groups = [groupA(), groupB(), groupB({ id: "grp-c", output_paths: ["src/c.ts"] }), groupA({ id: "grp-d", output_paths: undefined, outcome_ids: ["OUT-D"] })];
    expect(repairOutputPaths(groups, ["OUT-B"])).toEqual(["src/b.ts", "src/c.ts"]);
    // Never the paths of a group that has nothing to do with the outcome
    for (const failed of [["OUT-D"], ["OUT-X"], ["OUT-B", "OUT-D"]]) expect(repairOutputPaths(groups, failed)).toEqual([]);
  });

  test("a repair that leaves that scope is refused, and uses up its place", async () => {
    await plannedGoal({ policy: { max_task_repairs: 1 } });
    const work = fixed((brief) => {
      fixesB(brief);
      if (brief.role === "implementer") write("src/a.ts", "export const value = () => 20; // not asked for\n", brief.cwd);
    });
    const res = await run({ mockHandler: work.handler });
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope", repairsUsed: 1, activeRepairJson: null });
    expect(res.run.problemDetail).toContain("src/a.ts");
    expect(git(["show", "HEAD:src/b.ts"], res.run.worktreeDir!)).toContain("21");
    expect(work.calls.find((c) => c.role === "implementer" && isRepair(c))?.outputPaths).toEqual(["src/b.ts"]);

    // The allowance is used up: resuming checks again and pays for nothing
    expect((await run()).run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "repair-gave-up", repairsUsed: 1 });
    // A person's own fix is verified, not repaired
    write("src/b.ts", "export const value = () => 22;\n", res.run.worktreeDir!);
    commitAll("by hand", res.run.worktreeDir!);
    expect((await run()).run.status).toBe("VERIFIED");
  }, SLOW);

  test("SIGKILL in the middle of a repair: the same repair goes on, with the same hash, base and scope", async () => {
    await plannedGoal();
    await killed(`const mockHandler = (brief) => {
  if (brief.role !== "implementer") return pass;
  const repair = brief.inlineContext.some((c) => c.label.includes("Outcome repair"));
  for (const [file, value] of [["src/a.ts", 20], ["src/b.ts", repair ? 22 : 21]]) {
    if (brief.outputPaths.includes(file)) fs.writeFileSync(path.join(brief.cwd, file), "export const value = () => " + value + ";\\n");
  }
  if (repair) die();
  return pass;
};
const deliveryRunCmd = undefined;`);
    const before = saved();
    const repair = activeRepairOf(before)!;
    expect(before).toMatchObject({ status: "EXECUTING", repairsUsed: 1 });
    expect(repair).toMatchObject({ repairOrdinal: 1, groupId: "__repair_1__", initiativeId: "goal-g-repair-1", allowedOutputPaths: ["src/b.ts"] });
    expect(repair.failureText).toContain("OUT-B");
    expect(repair.failureText).not.toContain(repair.baseSha.slice(0, 8));
    // The repair has made commits of its own since then
    expect(git(["rev-list", "--count", `${repair.baseSha}..HEAD`], before.worktreeDir!)).not.toBe("0");

    const work = fixed(fixesB);
    const res = await run({ mockHandler: work.handler });
    expect(res.run).toMatchObject({ status: "VERIFIED", repairsUsed: 1, activeRepairJson: null });
    expect(res.abandonedPaidEffects).toBe(1);
    expect(work.builds()).toBe(work.calls.filter((c) => c.role === "implementer" && isRepair(c)).length); // No group ran again
    expect(groupsSaved().map((g) => [g.groupId, g.status])).toEqual([["grp-a", "completed"], ["grp-b", "completed"], ["__repair_1__", "completed"]]);
    expect(groupsSaved().at(-1)).toMatchObject({ groupHash: repair.groupHash, baseSha: repair.baseSha });
  }, SLOW);

  test("a repair that is too large waits for gate_group_oversize and is not paid for twice", async () => {
    await plannedGoal();
    const large = fixed((brief) => {
      if (brief.role === "implementer") write("src/b.ts", `export const value = () => 22;\n${"// long\n".repeat(400)}`, brief.cwd);
    });
    for (let resume = 0; resume < 2; resume++) {
      const held = await run({ mockHandler: large.handler });
      expect(held.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope", repairsUsed: 1 });
      expect(held.run.problemDetail).toContain("cumulativeDiffBudget exceeded");
      expect(activeRepairOf(held.run)?.groupId).toBe("__repair_1__");
    }
    const paid = large.builds();
    approve("gate_group_oversize", { groupId: "__repair_1__" });
    const res = await run({ mockHandler: large.handler });
    expect(res.run).toMatchObject({ status: "VERIFIED", repairsUsed: 1, activeRepairJson: null });
    expect(large.builds()).toBe(paid);
    expect(groupsSaved().map((g) => g.groupId)).toEqual(["grp-a", "grp-b", "__repair_1__"]);
  }, SLOW);

  test("a repair that waits for money goes on once a person allows more", async () => {
    await plannedGoal({ maxCostUsd: 10 });
    const work = wrongB((brief) => {
      fixesB(brief);
      return pass;
    });
    let reviewed = 0;
    const res = await run({
      mockHandler: (brief) => {
        if (brief.role === "code_reviewer" && ++reviewed === 2) spend(10.02); // The last call of the last group
        return work.handler(brief);
      },
    });
    expect(res.run).toMatchObject({ status: "BUDGET_EXCEEDED", repairsUsed: 1 });
    expect((await run()).run).toMatchObject({ status: "BUDGET_EXCEEDED", repairsUsed: 1 });
    expect((await run({ mockHandler: work.handler, maxCostUsd: 50 })).run).toMatchObject({ status: "VERIFIED", repairsUsed: 1 });
    expect(groupsSaved().at(-1)?.groupId).toBe("__repair_1__");
  }, SLOW);

  test("a new plan ends a repair of the old one", async () => {
    await plannedGoal();
    const large = fixed((brief) => {
      if (brief.role === "implementer") write("src/b.ts", `export const value = () => 22;\n${"// long\n".repeat(400)}`, brief.cwd);
    });
    expect(activeRepairOf((await run({ mockHandler: large.handler })).run)).not.toBeNull();
    edit(goalFile("plan.yaml"), "Make b 22", "Make b 22, briefly");
    const gate = await run();
    expect(gate.run.status).toBe("PLAN_GATE");
    expect(activeRepairOf(gate.run)).toBeNull();
    await approvePlan();
    expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
  }, SLOW);

  test("nothing is paid when no group says which files may change", async () => {
    await plannedGoal({ groups: [groupA({ output_paths: undefined, outcome_ids: ["OUT-A", "OUT-B"] })] });
    const work = workers({}, (brief) => {
      if (brief.role === "implementer") write("src/a.ts", "export const value = () => 20;\n", brief.cwd);
    });
    const res = await run({ mockHandler: work.handler });
    expect(res.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "outcome-failed", repairsUsed: 0 });
    expect(res.run.problemDetail).toContain("output_paths");
    expect(work.builds()).toBe(1);
  }, SLOW);
});

// --- Plans ----------------------------------------------------------------------------------------------------------

function architect(newChecker?: string, over: { groups?: GoalGroupSpec[]; oss_proposals?: GoalOssProposal[] } = {}): WorkerDriver {
  const answer = {
    executionPlan: { groups: [groupA(), groupB()], ...over },
    verificationBindings: bindings([OUT_A, OUT_B]).map((b) => (newChecker ? { ...b, argv: [process.execPath, newChecker, b.argv![2]], pinned_checkers: [newChecker] } : b)),
    ...(newChecker ? { checkers: [{ path: newChecker, content: CHECK }] } : {}),
  };
  return { id: "mock", dispatch: async () => ({ ok: true, summary: `\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``, durationMs: 1 }) };
}
const drafted = (driver = architect()) => planGoalWithArchitect({ rootDir: dir, goalId: GOAL, driver });

describe("4. Goals with a plan never run without one", () => {
  test("a draft stops the goal, whether or not checks and an older plan are approved", async () => {
    writeGoal();
    saveVerificationPlan(dir, GOAL, bindings([OUT_A, OUT_B]));
    commitAll("goal");
    await drafted();
    expect((await run()).run).toMatchObject({ status: "PLAN_GATE", hasEverHadPlan: true });
    await approvePlan();
    expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");

    await drafted(architect(undefined, { groups: [groupA({ objective: "Make a 20 again" }), groupB()] }));
    expect((await run({ maxCostUsd: 7 })).run).toMatchObject({ status: "PLAN_GATE", explicitBudgetCapUsd: 7 });
    expect(getGoalStatus(dir, GOAL).planApprovals).toHaveLength(1);
    // Discarded: the plan in force still holds, and its candidate is still verified
    fs.rmSync(inStore((s) => readArchitectDrafts(s)!.paths.draftsDir), { recursive: true });
    expect((await run()).run.status).toBe("VERIFIED");
  }, SLOW);

  test("a plan.yaml that is gone stops the goal until it is back", async () => {
    await plannedGoal();
    const plan = fs.readFileSync(goalFile("plan.yaml"));
    fs.rmSync(goalFile("plan.yaml"));
    for (let resume = 0; resume < 2; resume++) {
      const stopped = await run();
      expect(stopped.run).toMatchObject({ status: "PLAN_GATE", problemCode: "settings", planRevision: 1 });
      expect(stopped.run.problemDetail).toContain("plan.yaml is gone");
    }
    // Also when only the older traces of a plan are left
    inStore((s) => s.upsertRun({ ...s.getRun(GOAL)!, executionPlanSha: null }));
    expect((await run()).run.status).toBe("PLAN_GATE");
    fs.writeFileSync(goalFile("plan.yaml"), plan);
    expect((await run({ mockHandler: workers().handler })).run).toMatchObject({ status: "VERIFIED", planRevision: 1 });
  }, SLOW);
});

describe("5. Approving a plan", () => {
  test("an edited plan.yaml is approved like a draft; the old one put back needs no approval and gets its revision back", async () => {
    await plannedGoal();
    const first = await run({ mockHandler: workers().handler });
    const original = fs.readFileSync(goalFile("plan.yaml"), "utf8");
    approve("gate_6_promote");

    edit(goalFile("plan.yaml"), "Make b 22", "Make b 22, nicely");
    expect((await run()).run).toMatchObject({ status: "PLAN_GATE", planRevision: 2 });
    fs.writeFileSync(goalFile("plan.yaml"), original);
    const back = await run();
    expect(back.run).toMatchObject({ status: "HANDED_OFF", planRevision: 1, candidateSha: first.run.candidateSha });
    expect(getGoalStatus(dir, GOAL).planApprovals).toHaveLength(1);

    // Approved and built this time, then back, then a third plan: no two plans share a revision
    edit(goalFile("plan.yaml"), "Make b 22", "Make b 22, nicely");
    expect((await approvePlan()).run.planRevision).toBe(2);
    const second = workers();
    expect((await run({ mockHandler: second.handler })).run).toMatchObject({ status: "VERIFIED", planRevision: 2 });
    expect([second.builds("src/a.ts"), second.builds("src/b.ts")]).toEqual([0, 1]);
    fs.writeFileSync(goalFile("plan.yaml"), original);
    expect((await run()).run).toMatchObject({ status: "VERIFIED", planRevision: 1 });
    edit(goalFile("plan.yaml"), "Make b 22", "Make b 22, quickly");
    expect((await approvePlan()).run.planRevision).toBe(3);
    expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
  }, SLOW);

  test("a pin that is dropped is refused through the public function too", async () => {
    await plannedGoal();
    write("checkers/weak.ts", "process.exit(1);\n");
    const weak = bindings([OUT_A, OUT_B]).map((b) => ({ ...b, pinned_checkers: pinCheckerBlobs(dir, ["checkers/weak.ts"]) }));
    const { verificationPlanSha } = saveVerificationPlan(dir, GOAL, weak);
    edit(goalFile("plan.yaml"), /verification_plan_sha: .*/, `verification_plan_sha: "${verificationPlanSha}"`);
    await expect(approvePlan()).rejects.toThrow(/--allow-pin-update/);
    expect(getGoalStatus(dir, GOAL).planApprovals).toHaveLength(1);
  }, SLOW);

  test("a commit hook that refuses the new checker approves nothing, and approving again finishes it", async () => {
    writeGoal();
    commitAll("goal");
    await drafted(architect("checkers/new.ts"));
    write(".git/hooks/pre-commit", "#!/bin/sh\necho 'no commits today' >&2\nexit 1\n");
    fs.chmodSync(path.join(dir, ".git/hooks/pre-commit"), 0o755);
    for (let attempt = 0; attempt < 2; attempt++) await expect(approvePlan()).rejects.toThrow(/no commits today/);
    expect(inStore((s) => readArchitectDrafts(s))).not.toBeNull();
    expect(getGoalStatus(dir, GOAL).planApprovals).toEqual([]);
    expect(fs.readdirSync(goalFile(""))).toEqual(["goal.yaml"]);
    const { worktreeDir } = saved();
    expect(git(["status", "--porcelain"], worktreeDir!)).toBe("");
    expect((await run()).run.status).toBe("PLAN_GATE");

    fs.rmSync(path.join(dir, ".git/hooks/pre-commit"));
    // As if the process had ended before it could save where its worktree is
    inStore((s) => s.upsertRun({ ...s.getRun(GOAL)!, worktreeDir: null, branchName: null }));
    const approved = await approvePlan();
    expect(approved.run).toMatchObject({ status: "PREFLIGHT", worktreeDir });
    expect(git(["show", "HEAD:checkers/new.ts"], worktreeDir!)).toBe(CHECK.trim());
    expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
  }, SLOW);

  test("a crash after the checkers were installed leaves them there, and approving again does not mind", async () => {
    writeGoal();
    commitAll("goal");
    await drafted(architect("checkers/new.ts"));
    const draftsDir = inStore((s) => readArchitectDrafts(s)!.paths.draftsDir);
    fs.cpSync(draftsDir, path.join(sandbox, "drafts"), { recursive: true });
    const { worktreeDir } = (await approvePlan()).run;
    const installed = git(["rev-parse", "HEAD"], worktreeDir!);
    fs.cpSync(path.join(sandbox, "drafts"), draftsDir, { recursive: true });
    expect((await run()).run.status).toBe("PLAN_GATE");
    await approvePlan();
    expect(git(["rev-parse", "HEAD"], worktreeDir!)).toBe(installed);
  }, SLOW);
});

describe("6. The limit", () => {
  test("--max-cost stays in force on a resume, whatever goal.yaml allows", async () => {
    await plannedGoal({ maxCostUsd: 50 });
    expect((await run({ maxCostUsd: 0 })).run).toMatchObject({ status: "BUDGET_EXCEEDED", limitUsd: 0, explicitBudgetCapUsd: 0 });
    expect((await run()).run).toMatchObject({ status: "BUDGET_EXCEEDED", limitUsd: 0 });
    expect((await run({ maxCostUsd: 3, mockHandler: workers().handler })).run).toMatchObject({ status: "VERIFIED", limitUsd: 3, explicitBudgetCapUsd: 3 });
    expect((await run()).run.limitUsd).toBe(3);
  }, SLOW);

  test("$10.02 of $10: a verified candidate is still handed over and delivered; new work is not started", async () => {
    await plannedGoal({ maxCostUsd: 10 });
    await run({ mockHandler: workers().handler });
    spend(10.02);
    expect((await run()).run).toMatchObject({ status: "VERIFIED", spentUsd: 10.02 });
    approve("gate_6_promote");
    expect((await run()).run.status).toBe("HANDED_OFF");
    git(["merge", "-q", "--no-ff", "--no-edit", `goal/${GOAL}`]);
    expect((await run()).run.status).toBe("DELIVERED");
  }, SLOW);

  test("$10.02 of $10: the pull request is opened and followed to the end", async () => {
    await plannedGoal({ maxCostUsd: 10, pullRequest: true });
    const server = github();
    await run({ mockHandler: workers().handler, deliveryRunCmd: server.runCmd });
    spend(10.02);
    approve(OPEN_PR_GATE_ID);
    expect((await run({ deliveryRunCmd: server.runCmd })).run.status).toBe("PR_OPEN");
    server.merge(server.prs[0]);
    const delivered = await run({ deliveryRunCmd: server.runCmd });
    expect(delivered.run.status).toBe("DELIVERED");
    expect(delivered.run.postMergeTreeSha).toBe(git(["rev-parse", `${delivered.run.mergedSha}^{tree}`]));
  }, SLOW);

  test("$10.02 of $10: a changed plan does not get new work", async () => {
    await plannedGoal({ maxCostUsd: 10 });
    await run({ mockHandler: workers().handler });
    spend(10.02);
    edit(goalFile("plan.yaml"), "Make b 22", "Make b 22 again");
    await approvePlan();
    expect((await run()).run.status).toBe("BUDGET_EXCEEDED");
  }, SLOW);
});

describe("7. A base that moves", () => {
  const upstream = (file: string, text: string) => {
    write(file, text);
    return commitAll(`upstream ${file}`);
  };
  const verifiedGoal = async (max_base_refreshes: number) => {
    await plannedGoal({ policy: { max_base_refreshes } });
    return (await run({ mockHandler: workers().handler })).run;
  };

  test("SIGKILL between git merge and the database: the refresh counts once, and the merged tree is verified", async () => {
    const before = await verifiedGoal(2);
    const target = upstream("NOTES.md", "news\n");
    await killed(`const mockHandler = () => { throw new Error("agent"); };
const deliveryRunCmd = (argv, options) => {
  const res = runCommand(argv, options);
  if (argv[1] === "merge") die();
  return res;
};`);
    const crashed = saved();
    expect(crashed).toMatchObject({ baseRefreshesUsed: 0, baseSha: before.baseSha, candidateSha: before.candidateSha });
    expect(refreshIntentOf(crashed)).toMatchObject({ oldHeadSha: before.candidateSha!, targetBaseSha: target });
    const head = git(["rev-parse", "HEAD"], before.worktreeDir!);
    expect(git(["show", "-s", "--format=%P", head], before.worktreeDir!)).toBe(`${before.candidateSha} ${target}`);

    // By the time somebody resumes, there is even more to merge
    upstream("MORE.md", "more news\n");
    const res = await run();
    expect(res.run).toMatchObject({ status: "VERIFIED", baseRefreshesUsed: 2, refreshIntentJson: null, baseSha: git(["rev-parse", "main"]) });
    expect(res.proofs.every((p) => p.verdict === "PASS")).toBe(true);
    expect((await run()).run.baseRefreshesUsed).toBe(2);
  }, SLOW);

  test("SIGKILL before git merge: nothing was merged and nothing is counted", async () => {
    await verifiedGoal(1);
    upstream("NOTES.md", "news\n");
    await killed(`const mockHandler = () => { throw new Error("agent"); };
const deliveryRunCmd = (argv, options) => (argv[1] === "merge" ? die() : runCommand(argv, options));`);
    expect(refreshIntentOf(saved())).not.toBeNull();
    expect((await run()).run).toMatchObject({ status: "VERIFIED", baseRefreshesUsed: 1, refreshIntentJson: null });
  }, SLOW);

  test("a conflict uses up no refresh however often it is met, and a merge by hand goes on without one", async () => {
    const before = await verifiedGoal(1);
    upstream("src/a.ts", "export const value = () => 999;\n");
    for (let resume = 0; resume < 3; resume++) {
      const conflict = await run();
      expect(conflict.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused", baseRefreshesUsed: 0, refreshIntentJson: null, candidateSha: before.candidateSha });
      expect(conflict.run.problemDetail).toContain("conflict");
      expect(git(["status", "--porcelain"], before.worktreeDir!)).toBe("");
    }
    expect(runCommand(["git", "merge", "main"], { cwd: before.worktreeDir! }).exitCode).toBe(1);
    write("src/a.ts", "// both\nexport const value = () => 20;\n", before.worktreeDir!);
    const resolved = commitAll("resolve", before.worktreeDir!);
    const res = await run();
    expect(res.run).toMatchObject({ status: "VERIFIED", baseRefreshesUsed: 0, candidateSha: resolved, baseSha: git(["rev-parse", "main"]) });
    approve("gate_6_promote");
    expect((await run()).run.status).toBe("HANDED_OFF");
  }, SLOW);

  test("a merge by hand is also taken when no refresh is allowed; a git error uses up none", async () => {
    const before = await verifiedGoal(0);
    upstream("NOTES.md", "news\n");
    expect((await run()).run.problemDetail).toContain("moved from");
    const broken: DeliveryCommandRunner = (argv, options) => (argv[1] === "merge-tree" ? { exitCode: 128, stdout: "", stderr: "fatal: disk full" } : runCommand(argv, options));
    const failed = await run({ maxBaseRefreshes: 1, deliveryRunCmd: broken });
    expect(failed.run).toMatchObject({ status: "ENVIRONMENT_FAILURE", problemCode: "environment", baseRefreshesUsed: 0 });
    expect(failed.run.problemDetail).toContain("disk full");
    git(["merge", "-q", "--no-edit", "main"], before.worktreeDir!);
    expect((await run()).run).toMatchObject({ status: "VERIFIED", baseRefreshesUsed: 0 });
  }, SLOW);
});

describe("8. A candidate that a person merged", () => {
  test("needs its sign-off again when the tree changed, stays in delivery without money, and shows the proofs of the merged tree", async () => {
    await plannedGoal({ maxCostUsd: 10, outcomes: [OUT_A, OUT_B, SIGNED], groups: [groupA(), groupB({ outcome_ids: ["OUT-B", "OUT-C"] })] });
    expect((await run({ mockHandler: workers().handler })).run.problemDetail).toContain("sign-off");
    approve("outcome:OUT-C");
    await run();
    approve("gate_6_promote");
    expect((await run()).run.status).toBe("HANDED_OFF");
    spend(10.02);

    write("NOTES.md", "somebody else's work\n");
    commitAll("other work");
    git(["merge", "-q", "--no-ff", "--no-edit", `goal/${GOAL}`]);
    const mergedSha = git(["rev-parse", "HEAD"]);
    for (let resume = 0; resume < 2; resume++) {
      const waiting = await run();
      expect(waiting.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "other", deliveryPhase: "post_merge_verifying", mergedSha });
      expect(waiting.run.problemDetail).toContain("OUT-C");
    }
    approve("outcome:OUT-C");
    const { run: delivered } = await run();
    const mergedTree = git(["rev-parse", `${mergedSha}^{tree}`]);
    expect(delivered).toMatchObject({ status: "DELIVERED", postMergeTreeSha: mergedTree });
    expect(delivered.candidateTreeSha).not.toBe(mergedTree);
    for (const proofs of [getGoalStatus(dir, GOAL).proofs, (await run()).proofs]) {
      expect(proofs.map((p) => [p.outcomeId, p.verdict, p.treeSha])).toEqual(["OUT-A", "OUT-B", "OUT-C"].map((id) => [id, "PASS", mergedTree]));
    }
  }, SLOW);

  test("is not built again when it fails after the merge", async () => {
    await plannedGoal({ outcomes: [OUT_A, OUT_B] });
    await run({ mockHandler: workers().handler });
    approve("gate_6_promote");
    await run();
    git(["merge", "-q", "--no-ff", "--no-commit", `goal/${GOAL}`]);
    write("src/a.ts", "export const value = () => 1;\n");
    commitAll("a bad merge");
    for (let resume = 0; resume < 2; resume++) {
      expect((await run()).run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "outcome-failed", deliveryPhase: "post_merge_verifying" });
    }
  }, SLOW);
});

describe("9. Groups", () => {
  const chained = (over: Partial<GoalGroupSpec> = {}) => ({ groups: [groupA(), groupB({ depends_on: [{ from: "grp-a", reason: "artifact", ref: "src/a.ts" }], ...over })] });

  test("another artifact or another meaning of an outcome builds that group again, and only that one", async () => {
    await plannedGoal(chained());
    await run({ mockHandler: workers().handler });

    writePlans(chained({ depends_on: [{ from: "grp-a", reason: "artifact", ref: "the sign of a" }] }));
    await approvePlan();
    const forRef = workers();
    expect((await run({ mockHandler: forRef.handler })).run.status).toBe("VERIFIED");
    expect([forRef.builds("src/a.ts"), forRef.builds("src/b.ts")]).toEqual([0, 1]);

    edit(goalFile("goal.yaml"), /description: "?b is 22"?/, "description: b is exactly 22");
    writePlans(chained({ depends_on: [{ from: "grp-a", reason: "artifact", ref: "the sign of a" }] }));
    await approvePlan();
    const forMeaning = workers();
    expect((await run({ mockHandler: forMeaning.handler })).run.status).toBe("VERIFIED");
    expect([forMeaning.builds("src/a.ts"), forMeaning.builds("src/b.ts")]).toEqual([0, 1]);
  }, SLOW);

  test("a group that only waits for another is not built again when that one is", async () => {
    const waits = (objective: string) => ({ groups: [groupA({ objective }), groupB({ depends_on: [{ from: "grp-a", reason: "mutex", ref: "the port" }] })] });
    await plannedGoal(waits("Make a 20"));
    await run({ mockHandler: workers().handler });
    writePlans(waits("Make a 20 again"));
    await approvePlan();
    const work = workers();
    const events: string[] = [];
    expect((await run({ mockHandler: work.handler, onEvent: (e) => events.push(e) })).run.status).toBe("VERIFIED");
    expect([work.builds("src/a.ts"), work.builds("src/b.ts")]).toEqual([1, 0]);
    expect(events.filter((e) => e.includes("Reused")).join()).toContain("grp-b");
    expect(events.filter((e) => e.includes("Reused")).join()).not.toContain("grp-a");
  }, SLOW);

  test("the size of a direct fix is counted from where it began, also after a pause", async () => {
    const { baseSha } = await plannedGoal({ outcomes: [OUT_A], groups: [groupA({ max_lines: 6 })] });
    const first = await run({
      mockHandler: workers({}, (brief) => {
        if (brief.stage === "fix_cycle") return offline; // The static checks want the TODO repaired after the merge
        if (brief.role === "implementer") write("src/a.ts", "// TODO\n// 2\n// 3\nexport const value = () => 20;\n", brief.cwd); // 5 lines
      }).handler,
    });
    expect(first.run.status).toBe("ENVIRONMENT_FAILURE");
    expect(groupsSaved()[0]).toMatchObject({ status: "failed", baseSha });
    const second = await run({
      mockHandler: workers({}, (brief) => {
        if (brief.role === "implementer") write("src/a.ts", "// 1\n// 2\n// 3\n// 4\n// 5\n// 6\nexport const value = () => 20;\n", brief.cwd); // 3 more
      }).handler,
    });
    expect(second.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope" });
    expect(second.run.problemDetail).toContain("cumulativeDiffBudget exceeded");
    expect(groupsSaved()[0].baseSha).toBe(baseSha);
  }, SLOW);

  test("what a review settled is saved when it is settled, told to others when the group ends, and only once", async () => {
    await plannedGoal({ policy: { max_task_repairs: 3 } });
    let reviews = 0;
    const stops = stopsAfterMerge("src/a.ts", 20);
    const settles = (brief: WorkerBrief): WorkerResult | void => {
      if (brief.role === "code_reviewer" && ++reviews === 1) return blocking("Return a constant", "src/a.ts");
    };
    const paused = await run({ mockHandler: workers(undefined, (brief) => stops(brief) ?? settles(brief)).handler });
    expect(paused.run.status).toBe("ENVIRONMENT_FAILURE");
    const findings = () => inStore((s) => s.listSettledFindingsForRun(paused.run.runId).map((f) => [f.groupId, f.summary]));
    expect(findings()).toEqual([]);
    expect(inStore((s) => s.listProvisionalFindings(paused.run.runId))).toMatchObject([{ planRevision: 1, groupId: "grp-a", summary: "Return a constant" }]);
    const work = workers();
    expect((await run({ mockHandler: work.handler })).run.status).toBe("VERIFIED");
    expect(findings()).toEqual([["grp-a", "Return a constant"]]);
    expect(work.calls.find((c) => c.role === "implementer" && c.outputPaths?.includes("src/b.ts"))?.settledFindings?.join()).toContain("Return a constant");
  }, SLOW);

  test("max_task_repairs of an sdd-full group holds across resumes", async () => {
    const setup: GoalSetup = { outcomes: [OUT_A], groups: [groupA({ engine: "sdd-full" })], policy: { max_task_repairs: 1 } };
    writeGoal(setup);
    writePlans(setup);
    // Ready to be built: the stages before are not what this is about
    const { spec, specSha, verificationPlan, verificationPlanSha } = loadGoalBundle(dir, GOAL);
    const { plan } = loadExecutionPlan(dir, GOAL, spec, specSha, verificationPlanSha!)!;
    const hash = computeGroupHash(plan.groups[0], {}, { "OUT-A": { intent: spec.expected_outcomes[0], binding: verificationPlan!.bindings[0] } });
    const initiativeId = `goal-${GOAL}-grp-a-${hash.slice(0, 6)}`;
    initInitiative(dir, { id: initiativeId, title: "Part a" });
    const { context, contextPath } = loadProject(dir, { initiativeId });
    Object.assign(context.stage, { current: "implementation", status: "in_progress" });
    for (const gate of ["gate_1_discovery", "gate_2_requirements", "gate_3_spec", "gate_4_plan"] as const) context.gates[gate] = { mode: "auto", status: "approved" };
    context.gates.gate_5_review = { mode: "auto", status: "pending" };
    for (const check of ["explainer", "interviewer", "spec", "planner"]) context.checks[check] = { status: "pass", ran_at: new Date().toISOString() };
    context.tasks = [{ id: "T-01", title: "Part a", slice_type: "vertical_slice", seam: "a", status: "ready", blocked_by: [], output_paths: ["src/a.ts"], acceptance_criteria: ["20"], spec_refs: ["REQ-01"] }];
    persistContext(dir, context, contextPath);
    commitAll("goal");
    await run();
    await approvePlan();

    let repairs = 0;
    const refuses = workers(undefined, (brief) => {
      if (brief.role === "implementer" && brief.objective.includes("A reviewer refused")) repairs++;
      if (brief.role === "code_reviewer") return blocking("Not like this", "src/a.ts");
    });
    for (let resume = 0; resume < 3; resume++) {
      const { run: stopped } = await run({ mockHandler: refuses.handler });
      expect(stopped).toMatchObject({ status: "WAITING_FOR_HUMAN", repairsUsed: 0 });
      expect(groupsSaved()[0]).toMatchObject({ groupId: "grp-a", initiativeId, repairsUsed: 1 });
    }
    expect(refuses.calls.some((c) => c.role === "code_reviewer")).toBe(true);
    expect(repairs).toBe(1);
  }, SLOW);
});

// --- The command line -----------------------------------------------------------------------------------------------

describe("10. sdd goal", () => {
  const cli = (args: string[], env: Record<string, string> = {}) => {
    const proc = Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "goal", ...args, "--root", dir], { cwd: dir, env: { ...process.env, SDD_FACTORY_ROLE: "", ...env }, stdout: "pipe", stderr: "pipe" });
    return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
  };
  /** A stand-in for Claude Code that answers with this plan and leaves a mark when it is called. */
  const fakeClaude = async (driver: WorkerDriver) => {
    const { summary } = await driver.dispatch({} as WorkerBrief);
    write("answer", JSON.stringify({ result: summary }), sandbox);
    write("claude", `#!/bin/sh\ntouch "${sandbox}/called"\ncat "${sandbox}/answer"\n`, sandbox);
    fs.chmodSync(path.join(sandbox, "claude"), 0o755);
    return { env: { SDD_CLAUDE_BIN: path.join(sandbox, "claude") }, wasCalled: () => fs.existsSync(path.join(sandbox, "called")) };
  };

  test("refuses values it does not know before an agent is paid", async () => {
    writeGoal();
    commitAll("goal");
    const claude = await fakeClaude(architect());
    for (const [flag, value, expected] of [
      ["--delivery", "mode_b", "local | mode_b_pr"],
      ["--provider", "bitbucket", "github | gitlab"],
      ["--max-base-refreshes", "2.5", "whole number"],
      ["--max-base-refreshes", "-1", "whole number"],
      ["--max-base-refreshes", "many", "whole number"],
      ["--max-cost", "ten", "US dollars"],
    ]) {
      for (const command of [["plan", "--architect"], ["run"]]) {
        const res = cli([...command, "--id", GOAL, "--driver", "claude-cli", flag, value], claude.env);
        expect(res.code).toBe(1);
        expect(res.err).toContain(`Invalid ${flag} '${value}'. Expected: `);
        expect(res.err).toContain(expected);
      }
    }
    expect(claude.wasCalled()).toBe(false);
    expect(getGoalStatus(dir, GOAL).run).toBeNull();
  }, SLOW);

  test("shows the commands, the cost of each group and the dependencies before anybody approves them", async () => {
    writeGoal();
    commitAll("goal");
    const claude = await fakeClaude(architect("checkers/new.ts", { oss_proposals: [{ package: "zod", ecosystem: "npm", version: "3.23.0", license: "MIT", rationale: "Validation" }] }));
    const res = cli(["plan", "--architect", "--id", GOAL, "--driver", "claude-cli", "--delivery", "local"], claude.env);
    expect(res.err).toBe("");
    expect(res.out).toContain(`OUT-A [test]: ${JSON.stringify([process.execPath, "checkers/new.ts", "a"])}`);
    expect(res.out).toContain("pinned: checkers/new.ts (new)");
    expect([...res.out.matchAll(/group (grp-[ab]) \[direct-fix\].*\n\s+estimated cost: likely \$(\d+\.\d\d), plan for \$(\d+\.\d\d)/g)].map((m) => [m[1], Number(m[2]) > 0, Number(m[3]) >= Number(m[2])])).toEqual([["grp-a", true, true], ["grp-b", true, true]]);
    expect(res.out).toContain("zod@3.23.0 [npm, MIT]: Validation");
    expect(res.out).toContain("delivery=local_handoff");
    expect(cli(["approve", "--id", GOAL, "--gate", "gate_plan", "--actor", "lead"]).out).toContain("Approved plan");
  }, SLOW);

  test("changes no checks while a goal is delivered or somebody works on it, and reopens a closed PR", async () => {
    await plannedGoal({ pullRequest: true });
    const server = github();
    await run({ mockHandler: workers().handler, deliveryRunCmd: server.runCmd });
    approve(OPEN_PR_GATE_ID);
    await run({ deliveryRunCmd: server.runCmd });
    const checks = fs.readFileSync(goalFile("verification_plan.yaml"), "utf8");
    const replan = ["plan", "--id", GOAL, "--command", `bun ${CHECKER} a`];
    expect(cli(replan)).toMatchObject({ code: 1, err: expect.stringContaining("is being delivered (pr_open)") });

    write("gh", `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify({ ...server.prs[0], state: "CLOSED" })}\nJSON\n`, sandbox);
    fs.chmodSync(path.join(sandbox, "gh"), 0o755);
    const withGh = { PATH: `${sandbox}:${process.env.PATH}` };
    const resumed = cli(["resume", "--id", GOAL], withGh);
    expect(resumed.out).toContain("was closed without merging");
    expect(resumed.out).toContain(`sdd goal reopen ${GOAL}`);
    expect(cli(["reopen", GOAL], withGh)).toMatchObject({ code: 0, out: expect.stringContaining("PREFLIGHT") });
    expect(saved()).toMatchObject({ deliveryPhase: "none", prId: null, prUrl: null });
    expect(cli(["reopen", GOAL], withGh)).toMatchObject({ code: 1, err: expect.stringContaining("nothing to reopen") });
    // Another place has to be chosen on purpose
    expect(cli(["run", "--id", GOAL, "--remote", "upstream"], withGh).err).toContain("conflicts with 'origin'");
    git(["remote", "add", "upstream", path.join(sandbox, "origin.git")]);
    expect(cli(["reopen", GOAL, "--remote", "upstream"], withGh).code).toBe(0);
    expect(saved()).toMatchObject({ prRemote: "upstream", prProvider: "github" });

    const store = new GoalStore(dir, loadProject(dir).config.project.id, GOAL);
    const lock = store.acquireOwnerLock();
    expect(cli(replan)).toMatchObject({ code: 1, err: expect.stringContaining("already running") });
    lock.release();
    store.close();
    expect(fs.readFileSync(goalFile("verification_plan.yaml"), "utf8")).toBe(checks);
    expect(refuseAgent("goal", "reopen", { SDD_FACTORY_ROLE: "implementer" })).toContain("Not available to you");
  }, SLOW);
});
