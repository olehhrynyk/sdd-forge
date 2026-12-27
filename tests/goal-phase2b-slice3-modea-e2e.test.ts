import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type HostCapacitySnapshot, ResourceGovernor } from "../src/factory/resource-governor.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import { approveGoalGate, approveGoalPlan, getGoalStatus, OPEN_PR_GATE_ID, reopenGoalDelivery, runGoal, type RunGoalOptions } from "../src/goal/coordinator.ts";
import type { DeliveryCommandRunner } from "../src/goal/delivery.ts";
import { describeGroupDelivery, formatDraftedPlan } from "../src/goal/plan-report.ts";
import { computeGroupHash, saveExecutionPlan } from "../src/goal/plan.ts";
import { initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { deliveryManifestOf, GoalStore, groupMergeEvidenceOf, groupPublicationIntentOf, groupRetargetIntentOf, pendingCombinationOf, postMergeEvidenceOf, supersededPrIdsOf } from "../src/goal/store.ts";
import type { GoalExecutionPlan, GoalGroupDeliveryFields, GoalGroupSpec, GoalOutcomeIntent } from "../src/goal/types.ts";
import { verifyCandidateOutcomes } from "../src/goal/verification.ts";
import { initInitiative, loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/**
 * A pull request for each group (`mode_a_prs`), through the public functions of the coordinator, with a real git remote and a
 * provider that only remembers. A goal here makes `src/<part>.ts` return its value, one group and one outcome for each part.
 */

const GOAL = "g";
const CHECKER = "checkers/check.ts";
const WANTED = { a: 20, b: 22, c: 30, d: 40 };
type Part = keyof typeof WANTED;
const PARTS = Object.keys(WANTED) as Part[];
/** `whole` takes all parts of the goal together. */
const CHECK = `import fs from "node:fs";
const [which, parts = which] = process.argv.slice(2);
const wanted = ${JSON.stringify(WANTED)};
let ok = true;
for (const part of parts.split(",")) ok &&= (await import(\`../src/\${part}.ts\`)).value() === wanted[part];
fs.writeFileSync("report.json", JSON.stringify({ executed: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0, executedIds: [which], failedIds: ok ? [] : [which], skippedIds: [] }));
process.exit(ok ? 0 : 1);
`;
const SLOW = 120_000;
const GIB = 1024 ** 3;
const HOST: HostCapacitySnapshot = {
  platform: "darwin", enforcementTier: "host-unrestricted", cpuCores: 8, loadAvg1m: 1, totalMemoryBytes: 64 * GIB, availableMemoryBytes: 48 * GIB,
  memoryPressure: "normal", freeDiskBytes: 200 * GIB, sampledAt: "2026-12-01T00:00:00.000Z",
};

let root: string;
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

/** Git tidies up in the background after a push or a fetch, and nobody could copy the folder meanwhile. */
const quiet = (repo: string) => {
  for (const [key, value] of [["gc.auto", "0"], ["maintenance.auto", "false"], ["receive.autogc", "false"]]) git(["config", key, value], repo);
};

beforeAll(() => {
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-mode-a-template-"));
  for (const part of PARTS) write(`src/${part}.ts`, "export const value = () => 0;\n");
  write(CHECKER, CHECK);
  write(".sdd/tools.yaml", Bun.YAML.stringify({ version: "0.1.0", capabilities: {} }, null, 2));
  git(["init", "-q", "-b", "main"]);
  quiet(dir);
  commitAll("init");
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-mode-a-")));
});
afterAll(() => {
  for (const folder of [template, root]) fs.rmSync(folder, { recursive: true, force: true });
});
beforeEach(() => {
  sandbox = path.join(root, "sandbox"); // Always the same path, so what one test built can be put back for another one
  dir = path.join(sandbox, "project");
  fs.cpSync(template, dir, { recursive: true });
  git(["config", "user.name", "Person"]);
  git(["config", "user.email", "person@local"]);
  previousStateDir = process.env.SDD_GLOBAL_STATE_DIR;
  process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
  server = provider();
  told = {};
  events.length = 0;
});
afterEach(() => {
  if (previousStateDir === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

// --- A goal and its workers ---------------------------------------------------------------------------------------

const outcomeId = (part: Part) => `OUT-${part.toUpperCase()}`;
const WHOLE = "OUT-WHOLE";
const LOOK = "OUT-LOOK";
const group = (part: Part, over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({
  id: part, title: `Part ${part}`, engine: "direct-fix", objective: `Make ${part} ${WANTED[part]}`, output_paths: [`src/${part}.ts`], outcome_ids: [outcomeId(part)], ...over,
});
const after = (...parts: Part[]): Pick<GoalGroupSpec, "depends_on"> => ({ depends_on: parts.map((p) => ({ from: p, reason: "artifact", ref: `src/${p}.ts` })) });
const origin = () => path.join(sandbox, "origin.git");

interface Setup {
  groups?: GoalGroupSpec[];
  policy?: Record<string, number>;
  plan?: Partial<GoalExecutionPlan>;
  /** The command of `test_runner`. */
  tests?: string;
  /** Runs before the goal is committed. */
  before?: () => void;
}
/** A committed goal whose plan a person approved. Every goal has an outcome that only all groups together bring about. */
async function plannedGoal({ groups = [group("a"), group("b")], policy = {}, plan = {}, tests, before }: Setup = {}): Promise<void> {
  const parts = PARTS.filter((p) => groups.some((g) => g.id === p));
  const outcomes: GoalOutcomeIntent[] = [
    ...parts.map((part) => ({ id: outcomeId(part), description: `${part} is ${WANTED[part]}`, verification_kind: "test" as const, min_tests_executed: 1 })),
    { id: WHOLE, description: "all of them", verification_kind: "test", min_tests_executed: 1 },
    ...(groups.some((g) => g.outcome_ids.includes(LOOK)) ? [{ id: LOOK, description: "it looks good", verification_kind: "human_signoff" as const }] : []),
  ];
  if (tests) write(".sdd/tools.yaml", Bun.YAML.stringify({ version: "0.1.0", capabilities: { test_runner: { kind: "cli", command: tests, stages: ["validation"] } } }, null, 2));
  initGoalScaffold(dir, { id: GOAL, title: "Parts", goal: "Every part has its value", outcomes });
  const file = path.join(dir, ".sdd/goals", GOAL, "goal.yaml");
  const raw = Bun.YAML.parse(fs.readFileSync(file, "utf8")) as { policy?: object };
  fs.writeFileSync(file, Bun.YAML.stringify({ ...raw, policy: { ...raw.policy, ...policy } }, null, 2));
  const pinned = pinCheckerBlobs(dir, [CHECKER]);
  const check = (id: string, which: string, all?: string) => ({
    outcome_id: id, verification_kind: "test" as const, argv: [process.execPath, CHECKER, which, ...(all ? [all] : [])], test_ids: [which], min_tests_executed: 1,
    reporter: { kind: "json-summary" as const, output_path: "report.json" }, pinned_checkers: pinned,
  });
  const { verificationPlanSha } = saveVerificationPlan(dir, GOAL, [
    ...parts.map((part) => check(outcomeId(part), part)),
    check(WHOLE, "whole", parts.join(",")),
    ...(outcomes.some((o) => o.id === LOOK) ? [{ outcome_id: LOOK, verification_kind: "human_signoff" as const }] : []),
  ]);
  const { spec, specSha } = loadGoalBundle(dir, GOAL);
  saveExecutionPlan(
    dir, GOAL,
    { schema_version: 1, goal_id: GOAL, spec_sha: specSha, verification_plan_sha: verificationPlanSha, delivery_mode: "mode_a_prs", whole_goal_outcome_ids: [WHOLE], groups, ...plan },
    spec, specSha, verificationPlanSha,
  );
  before?.();
  commitAll("goal");
  git(["clone", "-q", "--bare", dir, origin()], sandbox);
  quiet(origin());
  git(["remote", "add", "origin", origin()]);
  git(["fetch", "-q", "origin"]);
  expect((await run()).run.status).toBe("PLAN_GATE");
  await approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead" });
}

const noAgents = (): WorkerResult => {
  throw new Error("An agent was started");
};
const events: string[] = [];
let server: ReturnType<typeof provider>;
const run = (over: Partial<RunGoalOptions> = {}) =>
  runGoal({
    rootDir: dir, goalId: GOAL, mockHandler: noAgents, deliveryRunCmd: server.runCmd, onEvent: (msg) => events.push(msg),
    governor: new ResourceGovernor({ pollIntervalMs: 20, probeHost: () => HOST }), ...over,
  });
const approve = (groupId: Part | undefined, over: Partial<Parameters<typeof approveGoalGate>[0]> = {}) =>
  approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: OPEN_PR_GATE_ID, groupId, actor: "lead", deliveryRunCmd: server.runCmd, ...over });
const reopen = (groupId?: Part) => reopenGoalDelivery({ rootDir: dir, goalId: GOAL, groupId, deliveryRunCmd: server.runCmd });

const pass: WorkerResult = { ok: true, summary: "PASS", durationMs: 1, issues: [] };
const blocking = (description = "no", evidence = "src"): WorkerResult => ({ ok: false, summary: "blocked", failureKind: "defect", durationMs: 1, issues: [{ id: "CR-1", axis: "standards", severity: "blocking", status: "open", description, evidence }] });
const costing = (usd: number): WorkerResult => ({ ...pass, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: usd, source: "cli", basis: "reported" } });
const partOf = (brief: WorkerBrief): Part => PARTS.find((p) => (brief.inlineContext ?? []).some((c) => c.label.endsWith(`Part ${p}`)))!;

type Step = (brief: WorkerBrief, part: Part) => WorkerResult | void | Promise<WorkerResult | void>;
/** What the first builder of each group was told about findings that are settled. */
let told: Partial<Record<Part, string>> = {};
/** Builders write what is wanted, reviewers agree. A step runs first, and can take over for one call. */
function workers(step: Step = () => {}) {
  const built: Part[] = [];
  const mockHandler = async (brief: WorkerBrief): Promise<WorkerResult> => {
    const part = partOf(brief);
    if (brief.role === "implementer") {
      built.push(part);
      told[part] ??= (brief.settledFindings ?? []).join();
    }
    const own = await step(brief, part);
    if (own) return own;
    if (brief.role === "implementer") write(`src/${part}.ts`, `export const value = () => ${WANTED[part]};\n`, brief.cwd);
    return pass;
  };
  return { mockHandler, built };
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
const friction = () => inStore((s) => s.listFrictionEvents()).map((e) => [e.eventKind, e.groupId, e.problemCode]);
const groupSaved = (part: Part) => inStore((s) => s.getGroup(s.getRun(GOAL)!.runId, s.getRun(GOAL)!.planRevision, part)!);
const phases = () => Object.fromEntries(inStore((s) => s.listGroups(s.getRun(GOAL)!.runId, s.getRun(GOAL)!.planRevision)).filter((g) => !g.groupId.startsWith("__")).map((g) => [g.groupId, g.deliveryPhase]));
const change = (part: Part, patch: GoalGroupDeliveryFields) => inStore((s) => s.updateGroupDelivery(s.getRun(GOAL)!.runId, s.getRun(GOAL)!.planRevision, part, patch));
/** Files of the product that a pull request shows: what its head has since it left the target. */
const shown = (pr: FakePr) => {
  git(["fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*"]);
  return git(["diff", "--name-only", `origin/${pr.baseRefName}...${pr.headRefOid}`]).split("\n").filter(Boolean);
};
const productOf = (pr: FakePr) => shown(pr).filter((f) => !f.startsWith(".sdd/"));

/** The program ends right after it saved this. What it did not get to say to anybody is lost. */
async function crashAfter(saves: (patch: GoalGroupDeliveryFields) => boolean, work: () => Promise<unknown>): Promise<void> {
  const original = GoalStore.prototype.updateGroupDelivery;
  GoalStore.prototype.updateGroupDelivery = function (this: GoalStore, ...args) {
    const done = original.apply(this, args);
    if (saves(args[3])) throw new Error("killed");
    return done;
  };
  try {
    await expect(work()).rejects.toThrow("killed");
  } finally {
    GoalStore.prototype.updateGroupDelivery = original;
  }
}

// --- A provider ---------------------------------------------------------------------------------------------------

interface FakePr {
  number: number; state: "OPEN" | "MERGED" | "CLOSED"; url: string; headRefName: string; headRefOid: string; baseRefName: string; baseRefOid: string; isDraft: boolean;
  mergeCommit: { oid: string } | null; headRepository: { name: string }; headRepositoryOwner: { login: string };
}

function provider() {
  const prs: FakePr[] = [];
  const commands: string[][] = [];
  const state = { down: false, /** Runs before a command of the provider, and can end the program. */ before: (_argv: string[]): void => {} };
  const bare = (...args: string[]) => git(["--git-dir", origin(), ...args], sandbox);
  const answer = (value: unknown) => ({ exitCode: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
  /** The head of an open PR goes with its branch. */
  const live = (pr: FakePr): FakePr => (pr.state === "OPEN" ? Object.assign(pr, { headRefOid: bare("rev-parse", `refs/heads/${pr.headRefName}`) }) : pr);
  const runCmd: DeliveryCommandRunner = (argv, options) => {
    commands.push(argv);
    if (argv[0] === "git") return runCommand(argv, options);
    if (state.down) return { exitCode: 1, stdout: "", stderr: "HTTP 502" };
    state.before(argv);
    const flag = (name: string) => argv[argv.indexOf(name) + 1];
    const pr = prs.find((p) => String(p.number) === argv[3]);
    switch (argv[2]) {
      case "list": return answer(prs.filter((p) => p.headRefName === flag("--head")).map(live));
      case "view": return pr ? answer(live(pr)) : { exitCode: 1, stdout: "", stderr: "GraphQL: Could not resolve to a PullRequest with the number" };
      case "edit": pr!.baseRefName = flag("--base"); return answer("");
      case "ready": pr!.isDraft = false; return answer("");
    }
    const number = 77 + prs.length;
    prs.push({
      number, state: "OPEN", url: `https://github.com/acme/repo/pull/${number}`, headRefName: flag("--head"), headRefOid: bare("rev-parse", `refs/heads/${flag("--head")}`), baseRefName: flag("--base"),
      baseRefOid: "0".repeat(40), isDraft: argv.includes("--draft"), mergeCommit: null, headRepository: { name: "repo" }, headRepositoryOwner: { login: "acme" },
    });
    return answer(`${prs.at(-1)!.url}\n`);
  };
  const inClone = (work: (clone: string) => void): string => {
    const clone = fs.mkdtempSync(path.join(sandbox, "clone-"));
    git(["clone", "-q", origin(), clone], sandbox);
    work(clone);
    git(["push", "-q", "origin", "HEAD"], clone);
    return git(["rev-parse", "HEAD"], clone);
  };
  const of = (part: Part): FakePr => live(prs.findLast((p) => p.headRefName.startsWith(`goal-pr/${GOAL}/${part}-`))!);
  /** As the button of the provider does it: one new commit on the target. */
  const squash = (part: Part): string => {
    const pr = of(part);
    const oid = inClone((clone) => {
      git(["checkout", "-q", pr.baseRefName], clone);
      git(["merge", "-q", "--squash", pr.headRefOid], clone);
      commitAll(`squash ${part}`, clone);
    });
    Object.assign(pr, { state: "MERGED", mergeCommit: { oid } });
    return oid;
  };
  /** Somebody else's commit on the base branch. */
  const onBase = (file: string, content: string) => inClone((clone) => {
    write(file, content, clone);
    commitAll(`change ${file}`, clone);
  });
  const count = (what: string) => commands.filter((c) => (what === "push" ? c[0] === "git" && c[1] === "push" : c[0] === "gh" && c[2] === what)).length;
  return Object.assign(state, { prs, commands, runCmd, of, squash, onBase, count, bare });
}

// --- Where most tests begin ---------------------------------------------------------------------------------------

const made = new Map<string, Pick<ReturnType<typeof provider>, "prs" | "commands">>();
/** Building a group takes seconds, so each beginning is made once and copied: the project, its remote, its worktrees and the database. */
async function begin(name: string, make: () => Promise<unknown>): Promise<void> {
  const copy = (from: string, to: string) => fs.cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  const kept = path.join(root, name);
  const known = made.get(name);
  if (known) {
    fs.rmSync(sandbox, { recursive: true, force: true });
    copy(kept, sandbox);
    const { prs, commands } = structuredClone(known);
    server.prs.push(...prs);
    server.commands.push(...commands);
    return;
  }
  await make();
  copy(sandbox, kept);
  made.set(name, structuredClone({ prs: server.prs, commands: server.commands }));
}
/** `a` and `b` are independent and verified. */
const built = () => begin("built", async () => {
  await plannedGoal();
  await run({ mockHandler: workers().mockHandler });
});
const STACK = [group("a"), group("b", after("a"))];
/** `b` is built on `a`, and both are verified. */
const builtStack = () => begin("builtStack", async () => {
  await plannedGoal({ groups: STACK });
  await run({ mockHandler: workers().mockHandler });
});
/** And both have a PR. */
const opened = () => begin("opened", async () => {
  await built();
  approve("a");
  approve("b");
  expect((await run()).run.status).toBe("PR_OPEN");
});
/** `a` has a PR, and the one of `b` is stacked on it. */
const stacked = () => begin("stacked", async () => {
  await builtStack();
  approve("a");
  await run();
  approve("b");
  expect((await run()).run.status).toBe("PR_OPEN");
});

// ------------------------------------------------------------------------------------------------------------------

describe("1: independent pull requests", () => {
  for (const maxParallelGroups of [1, 2]) {
    test(`built ${maxParallelGroups} at a time, merged in reverse order, verified together and delivered`, async () => {
      const log = path.join(sandbox, "tests.log");
      write("combo.ts", `import fs from "node:fs";\nfs.appendFileSync(process.argv[2], fs.readFileSync("src/a.ts", "utf8").includes("20") && fs.readFileSync("src/b.ts", "utf8").includes("22") ? "both\\n" : "not both\\n");\n`);
      await plannedGoal({ tests: `${process.execPath} combo.ts ${log}` });
      const start = git(["rev-parse", "origin/main"]);
      let running = 0;
      let together = 0;
      const work = workers(async (brief, part) => {
        if (brief.role !== "implementer") return;
        together = Math.max(together, ++running);
        const { deliveryBranchName, status } = groupSaved(part);
        expect({ status, branch: deliveryBranchName }).toEqual({ status: "executing", branch: expect.stringMatching(new RegExp(`^goal-pr/${GOAL}/${part}-[0-9a-f]{6}$`)) });
        if (maxParallelGroups > 1) for (let i = 0; i < 400 && together < 2; i++) await Bun.sleep(20);
        running--;
      });
      const built = await run({ mockHandler: work.mockHandler, maxParallelGroups });
      expect(built.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: null, deliveryMode: "mode_a_prs", deliveryPhase: "none", deliveryManifestJson: null });
      expect(together).toBe(maxParallelGroups);
      expect(phases()).toEqual({ a: "verified_ready", b: "verified_ready" });
      expect(built.proofs.map((p) => p.outcomeId).sort()).toEqual(["OUT-A", "OUT-B"]);
      expect(built.run.problemDetail).toContain(`sdd goal approve --id ${GOAL} --gate gate_open_pr --group a`);
      for (const part of ["a", "b"] as const) expect(groupSaved(part)).toMatchObject({ status: "completed", verifiedBaseSha: start, baseSha: start, candidateSha: groupSaved(part).headSha });
      expect(server.count("push")).toBe(0);

      approve("a");
      approve("b");
      const open = await run();
      expect(open.run).toMatchObject({ status: "PR_OPEN", deliveryPhase: "groups_active", problemCode: null });
      expect(deliveryManifestOf(open.run)).toMatchObject({ requiredGroupIds: ["a", "b"], wholeGoalOutcomeIds: [WHOLE], baseBranch: "main", repository: origin() });
      for (const part of ["a", "b"] as const) {
        const pr = server.of(part);
        expect(pr).toMatchObject({ baseRefName: "main", isDraft: false, headRefOid: groupSaved(part).candidateSha! });
        expect(productOf(pr)).toEqual([`src/${part}.ts`]);
        const { initiativeId } = groupSaved(part);
        expect(shown(pr).filter((f) => f.startsWith(".sdd/") && !f.includes(initiativeId) && !f.endsWith("resolved-issues.jsonl"))).toEqual([]);
        expect(groupSaved(part)).toMatchObject({ prId: String(pr.number), prUrl: pr.url, prBaseBranch: "main", prBaseSha: start, stackParentGroupId: null, publicationIntentJson: null });
      }

      const mergedB = server.squash("b");
      expect((await run()).run).toMatchObject({ status: "PR_OPEN", deliveryPhase: "groups_active" });
      expect(phases()).toEqual({ a: "pr_open", b: "merged" });
      expect(groupMergeEvidenceOf(groupSaved("b"))).toMatchObject({ verifiedMergeSha: mergedB, targetBranch: "main", mergeCommitSha: mergedB });
      expect(fs.existsSync(log)).toBe(false);

      const mergedA = server.squash("a");
      const done = await run();
      expect(done.run).toMatchObject({ status: "DELIVERED", deliveryPhase: "delivered", mergedSha: mergedA, problemCode: null, pendingCombinationJson: null });
      expect(postMergeEvidenceOf(done.run)).toMatchObject({ mergedSha: mergedA, baseBranch: "main", groupMergeShas: { a: mergedA, b: mergedB } });
      expect(done.proofs.map((p) => p.outcomeId).sort()).toEqual(["OUT-A", "OUT-B", WHOLE]);
      expect(fs.readFileSync(log, "utf8")).toBe("both\n");
      expect(work.built.sort()).toEqual(["a", "b"]);
      expect([server.count("create"), server.count("push")]).toEqual([2, 2]);
      expect(server.commands.flat()).not.toContain("--force");
      expect(git(["worktree", "list", "--porcelain"])).not.toContain("goal-pr");
      expect((await run()).run.status).toBe("DELIVERED");
      const history = inStore((store) => store.listDeliveryHistory(GOAL));
      expect(history).toHaveLength(1); // Looking at it again adds nothing
      expect(history[0]).toMatchObject({ runId: done.run.runId, finalStatus: "DELIVERED", deliveryMode: "mode_a_prs", candidateSha: mergedA, deliveredOutcomes: ["OUT-A", "OUT-B", WHOLE], deliveredOutcomeCount: 3, repairsUsed: 0, totalSpentUsd: done.run.spentUsd });
      expect(friction()).toEqual([]);
    }, SLOW);
  }
});

describe("2: stacked pull requests", () => {
  test("after a squash merge the next one is brought onto the base branch, verified, approved again, and sent there", async () => {
    await builtStack();
    const first = await run();
    // `b` is built on the verified candidate of `a`, and its PR has to wait for that of `a`
    expect(phases()).toEqual({ a: "verified_ready", b: "verified_ready" });
    expect(groupSaved("b")).toMatchObject({ verifiedBaseSha: groupSaved("a").candidateSha, stackParentGroupId: "a" });
    expect(first.run.problemDetail).toContain("Group 'b': it waits for 'a' (parent_unpublished)");
    expect(() => approve("b")).toThrow("parent_unpublished");
    approve("a");
    await run();
    const before = approve("b");
    expect(JSON.parse(before.bindingJson!)).toMatchObject({ targetBranch: groupSaved("a").deliveryBranchName, groupId: "b" });
    expect((await run()).run.status).toBe("PR_OPEN");
    const pr = server.of("b");
    expect(pr).toMatchObject({ baseRefName: groupSaved("a").deliveryBranchName!, isDraft: true });
    expect(productOf(pr)).toEqual(["src/b.ts"]);
    const b1 = groupSaved("b").candidateSha!;

    server.onBase("notes.md", "somebody else\n");
    const m1 = server.squash("a");
    const moved = await run();
    expect(moved.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: null });
    const refreshed = groupSaved("b");
    const b2 = refreshed.candidateSha!;
    expect(refreshed).toMatchObject({ deliveryPhase: "retarget_pending", verifiedBaseSha: m1, baseRefreshesUsed: 1, prHeadSha: b1, refreshIntentJson: null });
    expect(git(["show", "-s", "--format=%P", b2])).toBe(`${b1} ${m1}`);
    expect(git(["rev-parse", refreshed.deliveryBranchName!])).toBe(b2);
    expect(server.of("b")).toMatchObject({ headRefOid: b1, isDraft: true }); // Nothing left yet: that needs another approval
    expect((await run()).run.status).toBe("WAITING_FOR_HUMAN");
    expect(server.count("edit")).toBe(0);

    const binding = JSON.parse(approve("b").bindingJson!) as object;
    expect(Object.keys(binding)).toHaveLength(16);
    expect(binding).toMatchObject({ candidateSha: b2, verifiedBaseSha: m1, targetBranch: "main" });
    expect((await run()).run.status).toBe("PR_OPEN");
    expect(server.of("b")).toMatchObject({ headRefOid: b2, baseRefName: "main", isDraft: false, number: pr.number });
    expect(productOf(server.of("b"))).toEqual(["src/b.ts"]);
    expect(groupSaved("b")).toMatchObject({ deliveryPhase: "pr_open", prHeadSha: b2, prBaseBranch: "main", prBaseSha: m1, stackParentGroupId: null, stackParentHeadSha: null, retargetIntentJson: null });

    server.squash("b");
    expect((await run()).run.status).toBe("DELIVERED");
    expect(server.commands.some((c) => c.includes("--force") || c.includes("rebase"))).toBe(false);
  }, SLOW);

  test("one that was not published yet goes to the base branch right away, and no draft is opened", async () => {
    await builtStack();
    approve("a");
    await run();
    approve("b"); // To the branch of `a`
    const m1 = server.squash("a");
    expect((await run()).run.status).toBe("WAITING_FOR_HUMAN");
    expect(groupSaved("b")).toMatchObject({ deliveryPhase: "verified_ready", verifiedBaseSha: m1, stackParentGroupId: null, prId: null });
    approve("b");
    await run();
    expect(server.of("b")).toMatchObject({ baseRefName: "main", isDraft: false });
    expect(productOf(server.of("b"))).toEqual(["src/b.ts"]);
  }, SLOW);

  test("what does not merge cleanly, or would change more than was reviewed, waits for a person, who can merge it", async () => {
    await stacked();
    server.onBase("src/b.ts", "export const value = () => 99;\n");
    server.squash("a");
    const conflict = await run();
    expect(conflict.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
    const b = groupSaved("b");
    expect(b).toMatchObject({ deliveryPhase: "retarget_pending", deliveryProblemCode: "MERGE_CONFLICT", baseRefreshesUsed: 0, candidateSha: b.prHeadSha });
    expect(() => approve("b")).toThrow("has to be brought onto 'main'");
    const wt = b.deliveryWorktreeDir!;
    expect(runCommand(["git", "merge", "-q", "origin/main"], { cwd: wt }).exitCode).toBe(1);
    write("src/b.ts", "export const value = () => 22;\n", wt);
    write("src/c.ts", "export const value = () => 5;\n", wt);
    commitAll("merge by a person", wt);
    expect((await run()).run.problemDetail).toContain("'src/c.ts' is not in the output_paths");
    expect(groupSaved("b")).toMatchObject({ deliveryProblemCode: "BRANCH_MOVED", candidateSha: b.candidateSha });
    write("src/c.ts", "export const value = () => 0;\n", wt);
    const tip = commitAll("without that", wt);
    await run();
    expect(groupSaved("b")).toMatchObject({ deliveryPhase: "retarget_pending", deliveryProblemCode: null, candidateSha: tip, verifiedBaseSha: git(["rev-parse", "origin/main"]) });
    approve("b");
    expect((await run()).run.status).toBe("PR_OPEN");
    expect(server.of("b")).toMatchObject({ headRefOid: tip, baseRefName: "main", isDraft: false });
  }, SLOW);

  test("the number of refreshes is limited", async () => {
    await stacked();
    server.squash("a");
    expect((await run({ maxBaseRefreshes: 0 })).run.problemDetail).toContain("--max-base-refreshes");
    expect(groupSaved("b")).toMatchObject({ deliveryPhase: "retarget_pending", deliveryProblemCode: "BASE_REFRESH_LIMIT", baseRefreshesUsed: 0 });
    await run(); // One is allowed when nobody says how many
    expect(groupSaved("b")).toMatchObject({ deliveryPhase: "retarget_pending", deliveryProblemCode: null, baseRefreshesUsed: 1 });
  }, SLOW);

  test("a merge into the branch of the group before it does not count as delivered, and is never published again", async () => {
    await stacked();
    server.squash("b");
    const wrong = await run();
    expect(wrong.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
    expect(groupSaved("b")).toMatchObject({ deliveryPhase: "pr_open", deliveryProblemCode: "MERGED_INTO_WRONG_TARGET", mergedSha: null });
    expect(groupSaved("a").deliveryProblemCode).toBe("PR_HEAD_DIVERGED"); // Its branch has the commit of `b` now
    expect(() => reopen("b")).toThrow("is merged into 'goal-pr/");
    expect(server.count("create")).toBe(2);
  }, SLOW);
});

describe("3: a group that needs two others", () => {
  test("waits until both are merged, and is built on the base branch then", async () => {
    await plannedGoal({ groups: [group("a"), group("b"), group("c", after("a", "b"))] });
    let reviews = 0;
    const work = workers((brief, part) => {
      if (part !== "a") return;
      if (brief.role === "code_reviewer" && ++reviews === 1) return blocking("Return a constant", "src/a.ts");
      if (brief.role !== "implementer") return;
      write("src/a.ts", `// ${reviews}\nexport const value = () => 20;\n`, brief.cwd);
      return pass;
    });
    const first = await run({ mockHandler: work.mockHandler });
    expect(first.run.problemDetail).toContain("Group 'c': it waits for 'a', 'b' (diamond_wait)");
    expect(told).toEqual({ a: "", b: "" });
    approve("a");
    approve("b");
    await run();
    server.squash("a");
    await run(); // On `b` alone it would be stacked, but that does not have what `a` brought
    expect(phases()).toEqual({ a: "merged", b: "pr_open" });
    expect(saved().problemDetail).toContain("'c': it waits until 'b' has what 'a' brought into 'main', or is merged too");
    expect(work.built).toEqual(["a", "a", "b"]);
    const m2 = server.squash("b");
    const rest = workers();
    await run({ mockHandler: rest.mockHandler });
    expect(rest.built).toEqual(["c"]);
    expect(told.c).toContain("Return a constant"); // Also after a squash merge, when the base branch does not have the commit of `a`
    expect(groupSaved("c")).toMatchObject({ deliveryPhase: "verified_ready", baseSha: m2, verifiedBaseSha: m2, stackParentGroupId: null });
    approve("c");
    await run();
    expect(server.of("c")).toMatchObject({ baseRefName: "main", isDraft: false });
    expect(productOf(server.of("c"))).toEqual(["src/c.ts"]);
    server.squash("c");
    expect((await run()).run.status).toBe("DELIVERED");
  }, SLOW);
});

describe("4: approvals and verification are about one group", () => {
  test("gate_open_pr counts for one candidate, one attempt and one place, and nothing skips it", async () => {
    await built();
    expect(() => approve(undefined)).toThrow("Name it with --group: 'a', 'b'");
    expect(() => approve("d")).toThrow("has no group 'd'");
    expect(() => approve("a", { gateId: "gate_6_promote" })).toThrow("opens a PR for each group");
    approve("a");
    const open = await run({ requireHumanHandoff: false });
    expect(open.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: null });
    expect(phases()).toEqual({ a: "pr_open", b: "verified_ready" });
    expect(server.prs).toHaveLength(1);

    approve("b");
    for (const other of [{ candidateSha: groupSaved("a").candidateSha }, { deliveryAttempt: 1 }, { deliveryBranchName: "goal-pr/g/elsewhere" }] as GoalGroupDeliveryFields[]) {
      const { candidateSha, deliveryAttempt, deliveryBranchName } = groupSaved("b");
      change("b", other);
      expect((await run()).run.status).toBe("WAITING_FOR_HUMAN");
      expect(groupSaved("b")).toMatchObject({ deliveryPhase: "verified_ready", prId: null });
      change("b", { candidateSha, deliveryAttempt, deliveryBranchName });
    }
    const elsewhere = path.join(sandbox, "other.git");
    git(["init", "-q", "--bare", elsewhere]);
    git(["remote", "set-url", "--push", "origin", elsewhere]);
    expect(() => approve("b")).toThrow("Both must be the same");
    expect((await run()).run).toMatchObject({ status: "ENVIRONMENT_FAILURE" });
    git(["config", "--unset", "remote.origin.pushurl"]);
    expect(git(["for-each-ref"], elsewhere)).toBe("");
    expect(server.prs).toHaveLength(1);
    expect((await run()).run.status).toBe("PR_OPEN"); // What was approved is so again
    await expect(run({ remote: "upstream" })).rejects.toThrow("cannot change any more");
  }, SLOW);

  test("a sign-off counts for one group, and for the whole goal another one is needed", async () => {
    await plannedGoal({ groups: [group("a", { outcome_ids: ["OUT-A", LOOK] }), group("b", { outcome_ids: ["OUT-B", LOOK] })] });
    const first = await run({ mockHandler: workers().mockHandler });
    expect(first.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: null });
    expect(phases()).toEqual({ a: "verifying", b: "verifying" });
    const sign = (groupId?: Part, id = LOOK) => approve(groupId, { gateId: `outcome:${id}` });
    expect(() => sign()).toThrow("once every group is merged");
    expect(() => sign("a", "OUT-B")).toThrow("is none of group 'a'");
    expect(sign("a")).toMatchObject({ groupId: "a", candidateSha: groupSaved("a").candidateSha!, verifiedBaseSha: groupSaved("a").verifiedBaseSha });
    await run();
    expect(phases()).toEqual({ a: "verified_ready", b: "verifying" });
    sign("b");
    await run();
    approve("a");
    approve("b");
    await run();
    server.squash("a");
    const merged = server.squash("b");
    const waiting = await run();
    expect(waiting.run).toMatchObject({ status: "WAITING_FOR_HUMAN", deliveryPhase: "post_merge_verifying", mergedSha: merged });
    expect(waiting.run.problemDetail).toContain("sign-off of its own");
    expect(sign()).toMatchObject({ groupId: null, candidateSha: merged });
    expect((await run()).run.status).toBe("DELIVERED");
  }, SLOW);

  test("after the first publication the plan is frozen, and pull requests are still observed", async () => {
    await opened();
    const file = path.join(dir, ".sdd/goals", GOAL, "plan.yaml");
    const plan = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, plan.replace("Make b 22", "Make b better"));
    server.squash("a");
    server.of("b").state = "CLOSED";
    const frozen = await run();
    expect(frozen.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "settings", deliveryPhase: "groups_active" });
    expect(frozen.run.problemDetail).toContain("The plan is frozen since the first PR was published");
    expect(phases()).toEqual({ a: "merged", b: "pr_open" });
    expect(groupSaved("b").deliveryProblemCode).toBe("PR_CLOSED");
    await expect(approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead" })).rejects.toThrow("is being delivered");
    fs.writeFileSync(file, plan);
    server.of("b").state = "OPEN";
    expect((await run()).run.status).toBe("PR_OPEN");
  }, SLOW);

  test("before the first publication another plan can be approved, and a group that is the same is not built again", async () => {
    await built();
    const a = groupSaved("a");
    const file = path.join(dir, ".sdd/goals", GOAL, "plan.yaml");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("Make b 22", "Make b better"));
    expect((await run()).run).toMatchObject({ status: "PLAN_GATE", planRevision: 2 });
    await approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead" });
    const work = workers();
    await run({ mockHandler: work.mockHandler });
    expect(work.built).toEqual(["b"]);
    expect(groupSaved("a")).toMatchObject({ planRevision: 2, deliveryPhase: "verified_ready", candidateSha: a.candidateSha, deliveryBranchName: a.deliveryBranchName });
    expect(phases()).toEqual({ a: "verified_ready", b: "verified_ready" });
  }, SLOW);

  test("a goal without groups, and --group for a goal that is delivered as a whole, are refused", async () => {
    initGoalScaffold(dir, { id: GOAL, title: "t", goal: "g", outcomes: [{ id: LOOK, description: "d", verification_kind: "human_signoff" }] });
    saveVerificationPlan(dir, GOAL, [{ outcome_id: LOOK, verification_kind: "human_signoff" }]);
    await expect(run({ deliveryMode: "mode_a_prs" })).rejects.toThrow("has no plan.yaml with groups");
    inStore((s) => expect(s.getRun(GOAL)).toBeNull());

    fs.rmSync(path.join(dir, ".sdd/goals", GOAL), { recursive: true });
    await plannedGoal({ plan: { delivery_mode: "local_handoff" } });
    expect(() => approve("a")).toThrow("--group does not go with 'gate_open_pr' here");
    expect(() => reopen("a")).toThrow("--group is for goals with a PR for each group");
  }, SLOW);

  test("only the named outcomes are verified, and naming none or an unknown one is an error", async () => {
    await built();
    const { spec, specSha, verificationPlan, verificationPlanSha } = loadGoalBundle(dir, GOAL);
    const { runId } = saved();
    const verify = (outcomeIds?: string[]) => inStore((store) => {
      const options = { rootDir: dir, store, spec, specSha, plan: verificationPlan!, verificationPlanSha: verificationPlanSha!, planRevision: 1, candidateSha: groupSaved("a").candidateSha!, runId, outcomeIds };
      return verifyCandidateOutcomes(options).then((r) => r.proofs.map((p) => p.outcomeId), (err: Error) => err.message);
    });
    expect(await verify([])).toContain("no outcome was named");
    expect(await verify(["OUT-A", "OUT-X"])).toContain("does not say how to prove OUT-X");
  }, SLOW);
});

test("a group that fails its outcomes is repaired in its scope, and the others are published meanwhile", async () => {
  await plannedGoal({ policy: { max_task_repairs: 1 } });
  const wrong = workers((brief, part) => {
    if (brief.role !== "implementer" || part !== "a") return;
    write("src/a.ts", "export const value = () => 1;\n", brief.cwd);
    return pass;
  });
  const first = await run({ mockHandler: wrong.mockHandler });
  expect(first.run).toMatchObject({ status: "WAITING_FOR_HUMAN" });
  expect(phases()).toEqual({ a: "verifying", b: "verified_ready" });
  // One repair, which left the file as it was, and then a person has to help
  expect(groupSaved("a")).toMatchObject({ repairsUsed: 1, deliveryProblemCode: "OUTCOME_FAILED" });
  const failed = friction();
  expect(new Set(failed.map((f) => f.join()))).toEqual(new Set(["outcome_failure,a,outcome-failed"]));
  approve("b");
  expect((await run()).run.status).toBe("WAITING_FOR_HUMAN");
  expect(phases()).toEqual({ a: "verifying", b: "pr_open" });
  expect(friction()).toEqual(failed); // The same commit again

  write("src/a.ts", "export const value = () => 20;\n", groupSaved("a").deliveryWorktreeDir!);
  const tip = commitAll("by a person", groupSaved("a").deliveryWorktreeDir!);
  await run();
  expect(groupSaved("a")).toMatchObject({ deliveryPhase: "verified_ready", candidateSha: tip, deliveryProblemCode: null });
}, SLOW);

test("a group that is too large waits with its paid edit, and one that was built is not built again after a crash", async () => {
  await plannedGoal();
  const large = workers((brief, part) => {
    if (brief.role !== "implementer" || part !== "a") return;
    write("src/a.ts", `${"// long\n".repeat(400)}export const value = () => 20;\n`, brief.cwd);
    return pass;
  });
  const complete = GoalStore.prototype.completeGroupWithFindings;
  GoalStore.prototype.completeGroupWithFindings = () => {
    throw new Error("killed");
  };
  try {
    await expect(run({ mockHandler: large.mockHandler })).rejects.toThrow("killed"); // When `b` was finished
  } finally {
    GoalStore.prototype.completeGroupWithFindings = complete;
  }
  expect(large.built).toEqual(["a", "b"]);
  expect(friction()).toEqual([["oversize_hit", "a", "out-of-scope"]]);
  approve("a", { gateId: "gate_group_oversize" });
  const rest = workers();
  await run({ mockHandler: rest.mockHandler });
  expect(rest.built).toEqual([]);
  expect(phases()).toEqual({ a: "verified_ready", b: "verified_ready" });
}, SLOW);

test("a repair that works is part of the same pull request", async () => {
  await plannedGoal({ groups: [group("a")] });
  let calls = 0;
  const work = workers((brief) => {
    if (brief.role !== "implementer" || ++calls > 1) return;
    write("src/a.ts", "export const value = () => 1;\n", brief.cwd);
    return pass;
  });
  await run({ mockHandler: async (brief) => {
    if (brief.role === "implementer" && calls > 0) {
      calls++;
      write("src/a.ts", "export const value = () => 20;\n", brief.cwd);
      return pass;
    }
    return work.mockHandler(brief);
  } });
  expect(calls).toBe(2);
  expect(groupSaved("a")).toMatchObject({ deliveryPhase: "verified_ready", repairsUsed: 1, deliveryProblemCode: null });
  approve("a");
  await run();
  expect(productOf(server.of("a"))).toEqual(["src/a.ts"]);
}, SLOW);

describe("5: sdd goal reopen --group", () => {
  test("gives up the PR of one group for another branch, and leaves the others alone", async () => {
    await plannedGoal({ groups: [group("a"), group("b"), group("c")] });
    await run({ mockHandler: workers().mockHandler });
    for (const part of ["a", "b", "c"] as const) approve(part);
    await run();
    server.squash("a");
    await run();
    expect(() => reopen()).toThrow("Name it with --group");
    expect(() => reopen("a")).toThrow("is merged");
    expect(() => reopen("b")).toThrow("is still open. Close it first");
    server.down = true;
    expect(() => reopen("b")).toThrow("so nothing was changed");
    server.down = false;
    const old = server.of("b");
    old.state = "CLOSED";
    expect((await run()).run.problemDetail).toContain(`sdd goal reopen ${GOAL} --group b`);
    expect(groupSaved("b")).toMatchObject({ deliveryPhase: "pr_open", deliveryProblemCode: "PR_CLOSED" });
    const [a, b, c] = [groupSaved("a"), groupSaved("b"), groupSaved("c")];

    reopen("b");
    expect(friction()).toEqual([["goal_reopen", "b", "PR_CLOSED"]]);
    const again = groupSaved("b");
    expect(again).toMatchObject({ deliveryPhase: "verified_ready", deliveryAttempt: 1, deliveryBranchName: `${b.deliveryBranchName}-a1`, candidateSha: b.candidateSha, prId: null, prUrl: null, deliveryProblemCode: null });
    expect(supersededPrIdsOf(again)).toEqual([String(old.number)]);
    expect([groupSaved("a"), groupSaved("c")]).toEqual([a, c]);
    expect((await run()).run.status).toBe("WAITING_FOR_HUMAN"); // The old approval was for the old branch
    expect(server.count("create")).toBe(3);
    approve("b");
    expect((await run()).run.status).toBe("PR_OPEN");
    expect(server.of("b")).toMatchObject({ headRefName: again.deliveryBranchName!, state: "OPEN" });
    server.squash("b");
    server.squash("c");
    expect((await run()).run.status).toBe("DELIVERED");
  }, SLOW);

  test("what is stacked on the old branch waits until the group is merged, and goes on then", async () => {
    await stacked();
    server.of("a").state = "CLOSED";
    await run();
    reopen("a");
    expect(groupSaved("b").deliveryProblemCode).toBe("PARENT_REOPENED");
    approve("a");
    expect((await run()).run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
    expect(phases()).toEqual({ a: "pr_open", b: "pr_open" });
    server.squash("a");
    await run();
    expect(groupSaved("b")).toMatchObject({ deliveryPhase: "retarget_pending", deliveryProblemCode: null });
    approve("b");
    await run();
    expect(server.of("b")).toMatchObject({ baseRefName: "main", isDraft: false });
  }, SLOW);
});

test("6: without money left, everything that needs no agent still happens", async () => {
  await plannedGoal({ groups: [group("a"), group("b", after("a")), group("c", { depends_on: [{ from: "b", reason: "approval", ref: "b is in" }] })] });
  const work = workers((brief) => (brief.role === "code_reviewer" ? costing(0.5) : undefined));
  const { spentUsd } = (await run({ mockHandler: work.mockHandler, maxCostUsd: 50 })).run;
  expect(spentUsd).toBeGreaterThan(0);
  expect((await run({ maxCostUsd: spentUsd })).run).toMatchObject({ status: "WAITING_FOR_HUMAN", spentUsd, limitUsd: spentUsd });
  expect(phases()).toEqual({ a: "verified_ready", b: "verified_ready" });
  approve("a");
  expect((await run()).run.status).toBe("WAITING_FOR_HUMAN"); // Published, and `b` waits for its approval
  expect(phases().a).toBe("pr_open");
  approve("b");
  expect((await run()).run.status).toBe("PR_OPEN");
  server.squash("a");
  await run();
  approve("b");
  expect((await run()).run.status).toBe("PR_OPEN");
  expect(server.of("b")).toMatchObject({ baseRefName: "main", isDraft: false });
  server.squash("b");
  const broke = await run();
  expect(broke.run).toMatchObject({ status: "BUDGET_EXCEEDED", problemCode: "budget", deliveryPhase: "groups_active" });
  expect(phases()).toEqual({ a: "merged", b: "merged" });
  expect(broke.run.problemDetail).toContain("Group 'c': it needs an agent");

  const all = (await run({ mockHandler: work.mockHandler, maxCostUsd: 50 })).run.spentUsd;
  expect(all).toBeGreaterThan(spentUsd);
  approve("c");
  await run({ maxCostUsd: all });
  server.squash("c");
  expect((await run()).run).toMatchObject({ status: "DELIVERED", spentUsd: all, limitUsd: all });
}, SLOW);

describe("7: the check of the whole goal fails", () => {
  const merged = async (setup: Setup) => {
    await plannedGoal(setup);
    await run({ mockHandler: workers().mockHandler });
    approve("a");
    approve("b");
    await run();
    server.squash("a");
    return server.squash("b");
  };

  test("the project's tests: the goal stays where it is, builds nothing again, and goes on when the base branch is put right", async () => {
    write("combo.ts", `import fs from "node:fs";\nif (!fs.existsSync("together.md")) { console.error("they do not fit"); process.exit(1); }\n`);
    const m = await merged({ tests: `${process.execPath} combo.ts` });
    for (let time = 0; time < 2; time++) {
      const failed = await run();
      expect(failed.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "tests-failed", deliveryPhase: "post_merge_verifying", mergedSha: m });
      expect(failed.run.problemDetail).toContain("they do not fit");
      expect(pendingCombinationOf(failed.run)).toMatchObject({ groupIds: ["a", "b"], treeSha: git(["rev-parse", `${m}^{tree}`]) });
    }
    expect(friction()).toEqual([["post_merge_failure", null, "tests-failed"]]);
    const fixed = server.onBase("together.md", "now they do\n");
    expect((await run()).run).toMatchObject({ status: "DELIVERED", mergedSha: fixed });
  }, SLOW);

  test("an outcome of the whole goal: the same", async () => {
    await opened();
    server.squash("a");
    server.squash("b");
    const m = server.onBase("src/a.ts", "export const value = () => 1;\n");
    for (let time = 0; time < 2; time++) expect((await run()).run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "outcome-failed", deliveryPhase: "post_merge_verifying", mergedSha: m });
    expect(phases()).toEqual({ a: "merged", b: "merged" });
    // OUT-A and the whole goal, once each
    expect(friction()).toEqual([["post_merge_failure", null, "outcome-failed"], ["post_merge_failure", null, "outcome-failed"]]);
    expect(inStore((store) => store.listDeliveryHistory())).toEqual([]);
  }, SLOW);

  test("a merge that somebody took back from the base branch blocks the delivery", async () => {
    await opened();
    const start = server.bare("rev-parse", "main");
    server.squash("a");
    await run();
    expect(phases().a).toBe("merged");
    server.bare("update-ref", "refs/heads/main", start);
    server.squash("b");
    git(["fetch", "-q", "origin", "+main:refs/remotes/origin/main"]);
    const lost = await run();
    expect(lost.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused", deliveryPhase: "groups_active", mergedSha: null });
    expect(lost.run.problemDetail).toContain("does not have the merge of 'a'");
  }, SLOW);
});

describe("8: a program that is killed", () => {
  test("after it opened a PR and before it saved that finds the PR again", async () => {
    await plannedGoal({ groups: [group("a")] });
    await run({ mockHandler: workers().mockHandler });
    approve("a");
    const original = GoalStore.prototype.updateGroupDelivery;
    GoalStore.prototype.updateGroupDelivery = function (this: GoalStore, ...args) {
      if (args[3].prId) throw new Error("killed");
      return original.apply(this, args);
    };
    await expect(run()).rejects.toThrow("killed");
    GoalStore.prototype.updateGroupDelivery = original;
    expect(groupSaved("a")).toMatchObject({ deliveryPhase: "publishing", prId: null });
    expect(groupPublicationIntentOf(groupSaved("a"))).toMatchObject({ targetBranch: "main", candidateSha: groupSaved("a").candidateSha! });
    expect(server.prs).toHaveLength(1);

    // A fork can have a branch of the same name
    server.prs.push({ ...server.prs[0], number: 99, url: "https://github.com/acme/repo/pull/99", headRepositoryOwner: { login: "someone" } });
    expect((await run()).run.status).toBe("PR_OPEN");
    expect(groupSaved("a")).toMatchObject({ deliveryPhase: "pr_open", prId: "77", publicationIntentJson: null });
    expect([server.count("create"), server.count("push")]).toEqual([1, 1]);
  }, SLOW);

  test("before it opened the PR opens one; with two on the branch nobody can tell, and nothing is opened", async () => {
    await built();
    approve("a");
    await crashAfter((patch) => Boolean(patch.publicationIntentJson), () => run());
    expect(server.prs).toHaveLength(0);
    expect((await run()).run.status).toBe("WAITING_FOR_HUMAN");
    expect(groupSaved("a")).toMatchObject({ deliveryPhase: "pr_open", prId: "77" });

    approve("b");
    await crashAfter((patch) => Boolean(patch.publicationIntentJson), () => run());
    const { deliveryBranchName } = groupSaved("b");
    for (const number of [90, 91]) server.prs.push({ ...server.prs[0], number, url: `https://github.com/acme/repo/pull/${number}`, headRefName: deliveryBranchName!, state: "CLOSED" });
    expect((await run()).run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
    expect(groupSaved("b")).toMatchObject({ deliveryPhase: "publishing", deliveryProblemCode: "PR_AMBIGUOUS" });
    expect(server.count("create")).toBe(1);
    reopen("b");
    expect(supersededPrIdsOf(groupSaved("b"))).toEqual(["90", "91"]);
  }, SLOW);

  test("in the middle of a retarget finishes it, whatever was done already", async () => {
    await stacked();
    server.squash("a");
    await run();
    approve("b");
    const pushes = server.count("push");
    await crashAfter((patch) => patch.retargetIntentJson?.includes('"stage":"head_pushed"') ?? false, () => run());
    expect(groupRetargetIntentOf(groupSaved("b"))).toMatchObject({ stage: "head_pushed", newTargetBranch: "main" });
    expect(server.count("push")).toBe(pushes + 1);
    expect(server.count("edit")).toBe(0);
    expect((await run()).run.status).toBe("PR_OPEN");
    expect(server.count("push")).toBe(pushes + 1);
    expect(server.of("b")).toMatchObject({ baseRefName: "main", isDraft: false, headRefOid: groupSaved("b").candidateSha! });
    expect(groupSaved("b")).toMatchObject({ deliveryPhase: "pr_open", retargetIntentJson: null, prBaseBranch: "main" });
  }, SLOW);

  test("an approval that has ended opens nothing, and what it had begun waits for another one", async () => {
    const later = (hours: number) => ({ now: () => new Date(Date.now() + hours * 3_600_000) });
    await plannedGoal({ groups: STACK, policy: { approval_ttl_hours: 24 } });
    await run({ mockHandler: workers().mockHandler });
    const { expiresAt } = approve("a");
    const late = await run(later(25));
    expect(late.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: null });
    expect(late.run.problemDetail).toContain(`counted until ${expiresAt}. To go on, run 'sdd goal approve --id g --gate gate_open_pr --group a`);
    await crashAfter((patch) => Boolean(patch.publicationIntentJson), () => run());
    await run(later(25));
    expect(groupSaved("a")).toMatchObject({ deliveryPhase: "verified_ready", publicationIntentJson: null, prId: null });
    expect([server.count("create"), server.count("push")]).toEqual([0, 0]);

    // Opened in time, and only not saved
    await crashAfter((patch) => patch.deliveryPhase === "pr_open", () => run());
    approve("b");
    await run();
    expect(phases()).toEqual({ a: "pr_open", b: "pr_open" });
    server.squash("a");
    await run();
    approve("b", { expiresInHours: 1 });
    await crashAfter((patch) => patch.retargetIntentJson?.includes('"stage":"head_pushed"') ?? false, () => run());
    const pushes = server.count("push");
    const waiting = await run(later(2));
    expect(waiting.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: null });
    expect(waiting.run.problemDetail).toContain("to finish sending PR #78");
    // The head that is there already is still known as its own
    expect(groupSaved("b")).toMatchObject({ deliveryPhase: "retarget_pending", deliveryProblemCode: null, retargetIntentJson: expect.stringContaining("head_pushed") });
    expect([server.of("b").baseRefName === "main", server.count("edit"), server.count("push")]).toEqual([false, 0, pushes]);
    approve("b");
    expect((await run(later(2))).run.status).toBe("PR_OPEN");
    expect(server.of("b")).toMatchObject({ baseRefName: "main", isDraft: false, headRefOid: groupSaved("b").candidateSha! });
    expect(server.count("push")).toBe(pushes);
  }, SLOW);

  test("P0 #2: Mode A revalidates approval right before PR create, edit, and mark-ready when expiry intervenes mid-flight", async () => {
    await plannedGoal({ groups: STACK, policy: { approval_ttl_hours: 24 } });
    await run({ mockHandler: workers().mockHandler });

    // 1. Approval expires during `git push` in finishPublication -> `gh pr create` must NOT run, partial intent stays
    approve("a", { expiresInHours: 1 });
    let offsetMs = 0;
    const clock = () => new Date(Date.now() + offsetMs);
    const expireAfterPush: typeof server.runCmd = (argv, opts) => {
      const res = server.runCmd(argv, opts);
      if (argv[0] === "git" && argv[1] === "push") offsetMs = 2 * 3_600_000;
      return res;
    };
    const pausedPub = await run({ deliveryRunCmd: expireAfterPush, now: clock });
    expect(pausedPub.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: null });
    expect(groupSaved("a")).toMatchObject({ deliveryPhase: "publishing", prId: null, publicationIntentJson: expect.any(String) });
    expect(server.count("create")).toBe(0);

    // Re-approve and finish opening PR #77 for a, plus open stacked PR #78 for b
    offsetMs = 0;
    approve("a");
    await run();
    approve("b");
    await run();
    expect(phases()).toEqual({ a: "pr_open", b: "pr_open" });

    // 2. Merge a, approve b retarget, expire clock right after `gh pr edit` -> `gh pr ready` must NOT run
    server.squash("a");
    await run();
    approve("b", { expiresInHours: 1 });
    const expireAfterEdit: typeof server.runCmd = (argv, opts) => {
      const res = server.runCmd(argv, opts);
      if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "edit") offsetMs = 2 * 3_600_000;
      return res;
    };
    const pausedRetarget = await run({ deliveryRunCmd: expireAfterEdit, now: clock });
    expect(pausedRetarget.run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: null });
    expect(groupSaved("b")).toMatchObject({ deliveryPhase: "retarget_pending", retargetIntentJson: expect.stringContaining("head_pushed") });
    expect(server.of("b")).toMatchObject({ baseRefName: "main", isDraft: true });

    // Fresh approval finishes marking PR #78 ready
    offsetMs = 0;
    approve("b");
    expect((await run()).run.status).toBe("PR_OPEN");
    expect(server.of("b")).toMatchObject({ baseRefName: "main", isDraft: false });
  }, SLOW);

  test("while a group is brought onto the base branch counts that once", async () => {
    await stacked();
    server.squash("a");
    await crashAfter((patch) => patch.baseRefreshesUsed === 1, () => run());
    const crashed = groupSaved("b");
    change("b", { baseRefreshesUsed: 0, candidateSha: crashed.prHeadSha, deliveryPhase: "retarget_pending" }); // As if that was not saved
    change("b", { refreshIntentJson: JSON.stringify({ attempt: 0, oldCandidateSha: crashed.prHeadSha, oldVerifiedBaseSha: crashed.prBaseSha, newBaseSha: crashed.verifiedBaseSha, expectedTreeSha: crashed.candidateTreeSha, parentMergedSha: null, createdAt: "x" }) });
    await run();
    expect(groupSaved("b")).toMatchObject({ deliveryPhase: "retarget_pending", candidateSha: crashed.candidateSha, baseRefreshesUsed: 1, refreshIntentJson: null });
  }, SLOW);

  test("a provider that sends the PR on by itself does not make it approved", async () => {
    await stacked();
    server.squash("a");
    server.of("b").baseRefName = "main"; // The branch of `a` was deleted after the merge
    expect((await run()).run.status).toBe("WAITING_FOR_HUMAN");
    expect(groupSaved("b")).toMatchObject({ deliveryPhase: "retarget_pending", baseRefreshesUsed: 1, deliveryProblemCode: null });
    expect(server.of("b").isDraft).toBe(true);
    approve("b");
    expect((await run()).run.status).toBe("PR_OPEN");
    expect(server.of("b")).toMatchObject({ isDraft: false, headRefOid: groupSaved("b").candidateSha! });
    expect(server.count("edit")).toBe(0); // It is there already
  }, SLOW);

  test("commits and targets that nobody approved, and a provider that does not answer, are told apart", async () => {
    await opened();
    const b = server.of("b");
    git(["push", "-q", "origin", `+main:refs/heads/${b.headRefName}`]);
    server.of("a").baseRefName = "dev";
    expect((await run()).run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" });
    expect([groupSaved("a").deliveryProblemCode, groupSaved("b").deliveryProblemCode]).toEqual(["PR_TARGET_MISMATCH", "PR_HEAD_DIVERGED"]);
    server.down = true;
    expect((await run()).run).toMatchObject({ status: "ENVIRONMENT_FAILURE", deliveryPhase: "groups_active" });
    expect(phases()).toEqual({ a: "pr_open", b: "pr_open" });
    server.down = false;
    server.of("a").baseRefName = "main";
    git(["push", "-q", "origin", `+${groupSaved("b").candidateSha}:refs/heads/${b.headRefName}`]);
    expect((await run()).run.status).toBe("PR_OPEN");
    expect(groupSaved("b").deliveryProblemCode).toBeNull();
  }, SLOW);
});

test("9: one PR is open, another group is built and a third waits for its approval, in one run", async () => {
  await plannedGoal({ groups: [group("a"), group("c"), group("b")] });
  const stuck = await run({ mockHandler: workers((brief, part) => (part === "b" && brief.role === "implementer" ? blocking() : undefined)).mockHandler });
  expect(stuck.run.status).toBe("WAITING_FOR_HUMAN");
  expect(phases()).toEqual({ a: "verified_ready", c: "verified_ready", b: "none" });
  approve("a");
  let during: Record<string, unknown> | undefined;
  await run({ mockHandler: workers((brief) => {
    if (brief.role === "implementer") during ??= { ...phases(), building: groupSaved("b").status, prs: server.prs.length };
  }).mockHandler });
  expect(during).toEqual({ a: "pr_open", c: "verified_ready", b: "none", building: "executing", prs: 1 });
  expect(phases()).toEqual({ a: "pr_open", c: "verified_ready", b: "verified_ready" });

  const status = getGoalStatus(dir, GOAL);
  expect(status.proofs.map((p) => p.outcomeId).sort()).toEqual(["OUT-A", "OUT-B", "OUT-C"]);
  const lines = status.groups.filter((g) => g.groupId === "a").flatMap(describeGroupDelivery).join("\n");
  expect(lines).toContain("delivery=pr_open");
  expect(lines).toContain("PR #77 to 'main' https://github.com/acme/repo/pull/77");

  const cli = (...args: string[]) => {
    const proc = Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "goal", ...args, "--root", dir], { cwd: dir, env: { ...process.env, SDD_FACTORY_ROLE: "" }, stdout: "pipe", stderr: "pipe" });
    return { code: proc.exitCode, text: proc.stdout.toString() + proc.stderr.toString() };
  };
  const shownStatus = cli("status", "--id", GOAL);
  expect(shownStatus.code).toBe(0);
  expect(shownStatus.text).toContain(lines);
  expect(shownStatus.text).not.toContain("not merged into the goal yet");
  const json = JSON.parse(cli("status", "--id", GOAL, "--json").text) as { groups: Array<Record<string, unknown>> };
  expect(json.groups.find((g) => g.groupId === "a")).toMatchObject({ deliveryPhase: "pr_open", prId: "77", prBaseBranch: "main", mergedSha: null, deliveryProblemCode: null });
  expect(cli("approve", "--id", GOAL, "--gate", OPEN_PR_GATE_ID, "--group", "c")).toMatchObject({ code: 0, text: expect.stringContaining("gate=gate_open_pr group=c") });
  expect(cli("reopen", GOAL, "--group", "b")).toMatchObject({ code: 1, text: expect.stringContaining("Group 'b' has no PR") });
  expect((await run()).run.status).toBe("WAITING_FOR_HUMAN");
  expect(phases()).toEqual({ a: "pr_open", c: "pr_open", b: "verified_ready" });
}, SLOW);

test("sdd-full groups are built alone, on a branch of their own", async () => {
  const groups = [group("a", { engine: "sdd-full" }), group("b")];
  let initiativeId = "";
  /** Ready to be built: the stages before are not what this is about. */
  const before = () => {
    const { spec, verificationPlan } = loadGoalBundle(dir, GOAL);
    initiativeId = `goal-${GOAL}-a-${computeGroupHash(groups[0], {}, { "OUT-A": { intent: spec.expected_outcomes[0], binding: verificationPlan!.bindings[0] } }).slice(0, 6)}`;
    initInitiative(dir, { id: initiativeId, title: "Part a" });
    const { context, contextPath } = loadProject(dir, { initiativeId });
    Object.assign(context.stage, { current: "implementation", status: "in_progress" });
    for (const gate of ["gate_1_discovery", "gate_2_requirements", "gate_3_spec", "gate_4_plan"] as const) context.gates[gate] = { mode: "auto", status: "approved" };
    context.gates.gate_5_review = { mode: "auto", status: "pending" };
    for (const check of ["explainer", "interviewer", "spec", "planner"]) context.checks[check] = { status: "pass", ran_at: new Date().toISOString() };
    context.tasks = [{ id: "T-01", title: "Part a", slice_type: "vertical_slice", seam: "a", status: "ready", blocked_by: [], output_paths: ["src/a.ts"], acceptance_criteria: ["20"], spec_refs: ["REQ-01"] }];
    persistContext(dir, context, contextPath);
  };
  await plannedGoal({ groups, before });
  const builders: string[] = [];
  const res = await run({
    maxParallelGroups: 2,
    mockHandler: (brief) => {
      const part = brief.outputPaths?.includes("src/a.ts") ? "a" : "b";
      if (brief.role !== "implementer") return pass;
      builders.push(`${part} while ${groupSaved("b")?.status ?? "nothing"}`);
      write(`src/${part}.ts`, `export const value = () => ${WANTED[part]};\n`, brief.cwd);
      return pass;
    },
  });
  expect({ status: res.run.status, detail: res.run.problemDetail, builders }).toMatchObject({ status: "WAITING_FOR_HUMAN", builders: ["a while nothing", "b while executing"] });
  expect(phases()).toEqual({ a: "verified_ready", b: "verified_ready" });
  const a = groupSaved("a");
  expect([a.engine, a.initiativeId, git(["branch", "--show-current"], a.deliveryWorktreeDir!)]).toEqual(["sdd-full", initiativeId, a.deliveryBranchName!]);
  approve("a");
  await run();
  expect(productOf(server.of("a")).filter((f) => f.startsWith("src/"))).toEqual(["src/a.ts"]); // It also compiles the project's agent files
}, SLOW);

test("the drafted plan names the outcomes of the whole goal", () => {
  const executionPlan: GoalExecutionPlan = { schema_version: 1, goal_id: GOAL, spec_sha: "s", verification_plan_sha: "v", delivery_mode: "mode_a_prs", whole_goal_outcome_ids: [WHOLE], groups: [group("a")] };
  const text = (plan: GoalExecutionPlan) => formatDraftedPlan(GOAL, { executionPlan: plan, verificationPlan: { schema_version: 1, goal_id: GOAL, spec_sha: "s", bindings: [] }, checkers: [], paths: { draftsDir: "d" } as never }, []);
  expect(text(executionPlan)).toContain(`whole goal: ${WHOLE}`);
  expect(text({ ...executionPlan, whole_goal_outcome_ids: [] })).not.toContain("whole goal:");
});

test("P0 regression #1: final-merge barrier refuses when origin is redirected to a fork", async () => {
  await opened();
  server.squash("a");
  server.squash("b");
  const fork = path.join(sandbox, "fork.git");
  git(["clone", "-q", "--bare", origin(), fork], sandbox);
  git(["remote", "set-url", "origin", fork], dir);
  const res = await run({
    deliveryRunCmd: (argv, opts) => {
      if (argv[0] === "git" && argv[1] === "remote" && argv[2] === "get-url") {
        return { exitCode: 0, stdout: Buffer.from("https://github.com/other/fork.git\n"), stderr: Buffer.from("") };
      }
      return server.runCmd(argv, opts);
    },
  });
  expect(res.run.status).toBe("WAITING_FOR_HUMAN");
  expect(res.run.deliveryPhase).not.toBe("delivered");
  expect(res.run.problemDetail).toContain("github.com/other/fork");
  expect(res.run.problemDetail).toContain(origin());
}, SLOW);

test("P0 regression #2: stacked refresh quarantines ignored local files that incoming base starts tracking", async () => {
  await stacked();
  const bLane = groupSaved("b").deliveryWorktreeDir!;
  // Ignore local-secret.txt in b's lane worktree via local git exclude, then write an ignored local file there
  const bGitDir = git(["rev-parse", "--git-dir"], bLane);
  const excludePath = path.join(path.isAbsolute(bGitDir) ? bGitDir : path.join(bLane, bGitDir), "info/exclude");
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  fs.appendFileSync(excludePath, "\nlocal-secret.txt\n");
  write("local-secret.txt", "do-not-lose-this-value\n", bLane);

  // Squash-merge a onto main AND track local-secret.txt on main so incoming base overwrites that ignored path
  server.squash("a");
  server.onBase("local-secret.txt", "tracked-on-main\n");

  const res = await run();
  expect(res.quarantinedPatchPath).toBeTruthy();
  expect(fs.readFileSync(res.quarantinedPatchPath!, "utf8")).toContain("do-not-lose-this-value");
  expect(groupSaved("b").deliveryPhase).toBe("retarget_pending");
}, SLOW);
