import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkerBrief, WorkerDriver } from "../src/factory/types.ts";
import {
  ARCHITECT_GROUP_ID,
  type BaselineProbeOptions,
  buildPinnedGraphSummary,
  clearArchitectDrafts,
  draftPaths,
  PLAN_GATE_ID,
  type PromoteDraftsOptions,
  probeDraftBaselineOnBase,
  promoteArchitectDrafts,
  readArchitectDrafts,
  type RunArchitectOptions,
  runArchitectPlanner,
} from "../src/goal/architect.ts";
import { runGoal } from "../src/goal/coordinator.ts";
import { computeExecutionPlanSha, computeGroupHash, loadExecutionPlan, saveExecutionPlan, topologicalSortGroups, validateExecutionPlan } from "../src/goal/plan.ts";
import { computeGoalSpecSha, computeVerificationPlanSha, initGoalScaffold, loadGoalBundle, saveVerificationPlan, validateGoalSpec } from "../src/goal/spec.ts";
import { GoalStore } from "../src/goal/store.ts";
import type { GoalGroupSpec, GoalOutcomeIntent, VerificationBinding } from "../src/goal/types.ts";
import { loadProject } from "../src/loader.ts";
import { SpendLimitReached } from "../src/spend/limit.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const GOAL = "g";
let dir: string;
let global: string;
let previousStateDir: string | undefined;
let store: GoalStore;
let baseSha: string;

function git(args: string[], cwd = dir): string {
  const proc = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@local", ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}
const write = (rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
};
const goalFile = (name: string) => path.join(dir, ".sdd/goals", GOAL, name);
/** Every file below a folder with its content, without git's own. */
function snapshot(root: string): Record<string, string> {
  const files = fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
  return Object.fromEntries(files.map((f) => [path.relative(root, f), f] as const).filter(([rel]) => !rel.startsWith(".git/")).sort().map(([rel, f]) => [rel, fs.readFileSync(f, "utf8")]));
}

/** A checker that says whether `answer()` returns 42. */
const CHECKER = `import fs from "node:fs";
const { answer } = await import("../src/feature.ts");
const ok = answer() === 42;
fs.writeFileSync("report.json", JSON.stringify({ executed: 1, failed: ok ? 0 : 1, executedIds: ["feature.answer"], failedIds: ok ? [] : ["feature.answer"], metrics: { answer: answer() } }));
process.exit(ok ? 0 : 1);
`;
const NEW_CHECKER = "checkers/new-check.ts";
const outcome = (over: Partial<GoalOutcomeIntent> = {}): GoalOutcomeIntent => ({ id: "OUT-1", description: "answer() returns 42", verification_kind: "test", min_tests_executed: 1, ...over });
const group = (over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({ id: "main", title: "Feature", engine: "direct-fix", objective: "Return 42", output_paths: ["src/feature.ts"], outcome_ids: ["OUT-1"], ...over });
const binding = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  outcome_id: "OUT-1", verification_kind: "test", argv: [process.execPath, NEW_CHECKER], test_ids: ["feature.answer"], reporter: { kind: "json-summary", output_path: "report.json" }, pinned_checkers: [NEW_CHECKER], ...over,
});
interface Answer {
  executionPlan: Record<string, unknown>;
  verificationBindings: unknown[];
  checkers?: unknown[];
}
const answer = (over: Partial<Answer> = {}): Answer => ({ executionPlan: { groups: [group()] }, verificationBindings: [binding()], checkers: [{ path: NEW_CHECKER, content: CHECKER }], ...over });
const asJson = (value: Answer) => `One group is enough.\n\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\`\n`;

/** An Architect that costs $1 per answer. */
function architect(...answers: Array<Answer | string>): { driver: WorkerDriver; seen: WorkerBrief[] } {
  const seen: WorkerBrief[] = [];
  return {
    seen,
    driver: {
      id: "claude-cli",
      dispatch: async (brief) => {
        seen.push(brief);
        const next = answers[seen.length - 1];
        if (next === undefined) throw new Error("The Architect was paid again.");
        const text = typeof next === "string" ? next : asJson(next);
        return { ok: true, summary: text.slice(0, 20), rawOutput: text, durationMs: 5, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 1, source: "cli", basis: "reported" } };
      },
    },
  };
}
const never = () => architect().driver;
const plan = (driver: WorkerDriver, over: Partial<RunArchitectOptions> = {}) => runArchitectPlanner({ rootDir: dir, goalId: GOAL, store, baseSha, baseBranch: "main", driver, ...over });
const promote = (over: Partial<PromoteDraftsOptions> = {}) => promoteArchitectDrafts({ rootDir: dir, goalId: GOAL, store, actor: "lead", ...over });

function initGoal(outcomes: GoalOutcomeIntent[] = [outcome()]): void {
  fs.rmSync(goalFile(""), { recursive: true, force: true });
  initGoalScaffold(dir, { id: GOAL, title: "Return 42", goal: "answer() in src/feature.ts returns 42", outcomes, baseBranch: "main", maxCostUsd: 50 });
}

let template: string;
beforeAll(() => {
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-architect-template-"));
  write("src/feature.ts", "export const answer = () => 0;\n");
  write("checkers/old-check.ts", CHECKER);
  git(["init", "-q", "-b", "main"]);
  git(["add", "-A"]);
  git(["commit", "-qm", "init"]);
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));

/** Every test of the group gets a repository and a goal of its own. */
function inRepository(): void {
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-architect-")));
    global = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-architect-global-"));
    fs.cpSync(template, dir, { recursive: true });
    previousStateDir = process.env.SDD_GLOBAL_STATE_DIR;
    process.env.SDD_GLOBAL_STATE_DIR = global;
    baseSha = git(["rev-parse", "HEAD"]);
    initGoal();
    store = new GoalStore(dir, loadProject(dir).config.project.id, GOAL);
  });
  afterEach(() => {
    store.close();
    if (previousStateDir === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
    else process.env.SDD_GLOBAL_STATE_DIR = previousStateDir;
    const worktrees = git(["worktree", "list"]).split("\n");
    for (const folder of [dir, global]) fs.rmSync(folder, { recursive: true, force: true });
    expect(worktrees).toHaveLength(1); // Whatever happened, no checkout of the base commit is left behind
  });
}

describe("The execution plan", () => {
  const spec = validateGoalSpec({ id: GOAL, title: "T", goal: "G", expected_outcomes: [outcome(), outcome({ id: "OUT-2" })] });
  const specSha = computeGoalSpecSha(spec);
  const raw = (over: Record<string, unknown> = {}) => ({ schema_version: 1, goal_id: GOAL, spec_sha: specSha, verification_plan_sha: "vsha", delivery_mode: "local_handoff", groups: [group({ outcome_ids: ["OUT-1", "OUT-2"] })], ...over });
  const check = (over: Record<string, unknown> = {}) => validateExecutionPlan(raw(over), spec, specSha, "vsha");
  const both = { outcome_ids: ["OUT-1", "OUT-2"] };
  const dep = (from: string, reason = "artifact") => ({ from, reason, ref: "it" });

  const refused: Array<[name: string, plan: Record<string, unknown>, why: RegExp]> = [
    ["another schema", { schema_version: 2 }, /schema_version must be 1/],
    ["another goal", { goal_id: "x" }, /does not match goal/],
    ["an old goal.yaml", { spec_sha: "old" }, /stale: spec_sha/],
    ["an old verification plan", { verification_plan_sha: "old" }, /stale: verification_plan_sha/],
    ["another delivery mode", { delivery_mode: "mode_a" }, /delivery_mode 'mode_a' is not supported/],
    ["no groups", { groups: [] }, /at least one group/],
    ["a group without an id", { groups: [group({ ...both, id: " " })] }, /id of a group must be a non-empty string/],
    ["the same id twice", { groups: [group({ ...both, id: "api" }), group({ id: " api " })] }, /duplicate group id 'api'/],
    ["an id with a dot", { groups: [group({ ...both, id: "api.v2" })] }, /invalid group id 'api\.v2'/],
    ["an id with capitals", { groups: [group({ ...both, id: "API" })] }, /invalid group id 'API'/],
    ["an id that is too long", { groups: [group({ ...both, id: "a".repeat(64) })] }, /invalid group id/],
    ["the reserved id default", { groups: [group({ ...both, id: "Default" })] }, /'Default' is reserved/],
    ["the Architect's id", { groups: [group({ ...both, id: "__architect__" })] }, /is reserved/],
    ["an internal id", { groups: [group({ ...both, id: "__repair_1__" })] }, /is reserved/],
    ["an id that leaves its folder", { groups: [group({ ...both, id: "../x" })] }, /invalid group id/],
    ["the engine code-node with files that it may change", { groups: [{ ...group(both), engine: "code-node" }] }, /engine 'code-node' never commits code and must not specify output_paths/],
    ["the engine poc with files that it may change", { groups: [{ ...group(both), engine: "poc" }] }, /engine 'poc' never commits code and must not specify output_paths/],
    ["an engine that does not exist", { groups: [{ ...group(both), engine: "nope" }] }, /engine of group 'main' 'nope' is not supported\. Use sdd-full or direct-fix or code-node or poc/],
    ["an output path outside", { groups: [group({ ...both, output_paths: ["../x"] })] }, /illegal traversal/],
    ["an absolute hint", { groups: [group({ ...both, file_hints: ["/etc/passwd"] })] }, /must be repository-relative/],
    ["no files allowed", { groups: [group({ ...both, max_files: 0 })] }, /max_files .* positive whole number/],
    ["half a line", { groups: [group({ ...both, max_lines: 1.5 })] }, /max_lines .* positive whole number/],
    ["endless lines", { groups: [group({ ...both, max_lines: Number.POSITIVE_INFINITY })] }, /positive whole number/],
    ["an unknown dependency", { groups: [{ ...group(both), depends_on: [dep("ghost")] }] }, /depends on group 'ghost', which does not exist/],
    ["a group that waits for itself", { groups: [{ ...group(both), depends_on: [dep("main")] }] }, /depends on itself/],
    ["an unknown reason", { groups: [group({ ...both, id: "a" }), { ...group({ id: "b" }), depends_on: [dep("a", "later")] }] }, /depends_on.reason .* 'later' is not supported/],
    ["a dependency on nothing named", { groups: [group({ ...both, id: "a" }), { ...group({ id: "b" }), depends_on: [{ from: "a", reason: "mutex", ref: "" }] }] }, /depends_on.ref .* non-empty/],
    ["a cycle", { groups: [group({ ...both, id: "first" }), { ...group({ id: "a" }), depends_on: [dep("c", "mutex")] }, { ...group({ id: "b" }), depends_on: [dep("a")] }, { ...group({ id: "c" }), depends_on: [dep("b", "approval")] }] }, /cycle: 'a', 'b', 'c'/],
    ["an outcome the goal does not have", { groups: [group({ outcome_ids: ["OUT-1", "OUT-2", "OUT-9"] })] }, /names outcome 'OUT-9'/],
    ["an outcome nobody works on", { groups: [group()] }, /no group covers outcome 'OUT-2'/],
    ["an unknown package source", { oss_proposals: [{ package: "x", ecosystem: "gem", version: "1", license: "MIT", rationale: "r" }] }, /ecosystem 'gem' is not supported/],
    ["a version that YAML read as a number", { oss_proposals: [{ package: "x", ecosystem: "npm", version: 1.1, license: "MIT", rationale: "r" }] }, /version must be a non-empty string \(put 1\.1 in quotes\)/],
    ["a package without a licence", { oss_proposals: [{ package: "x", ecosystem: "npm", version: "1", rationale: "r" }] }, /license must be/],
  ];
  for (const [name, bad, why] of refused) {
    test(`refuses ${name}`, () => {
      expect(() => check(bad)).toThrow(why);
      expect(() => check(bad)).toThrow(expect.objectContaining({ problem: "settings" }));
    });
  }

  test("approvals a model wrote are dropped at every level and do not change the hash", () => {
    const approval = { human_approved: true, approved_by: "the model", approved_at: "2026-12-01" };
    const oss = { package: "zod", ecosystem: "npm", version: "4.0.0", license: "MIT", rationale: "r" };
    const clean = check({ oss_proposals: [oss] });
    const signed = check({ ...approval, oss_proposals: [{ ...oss, ...approval }], groups: [{ ...group(both), ...approval, depends_on: [] }] });
    expect(signed).toEqual(clean);
    expect(computeExecutionPlanSha(signed)).toBe(computeExecutionPlanSha(clean));
    expect(JSON.stringify(signed)).not.toMatch(/approved/);
  });

  test("a plan is the same after it was saved and loaded, and null when there is none", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-plan-"));
    expect(loadExecutionPlan(root, GOAL, spec, specSha, "vsha")).toBeNull();
    const saved = saveExecutionPlan(root, GOAL, check({ groups: [group({ ...both, objective: "1.0\n# not a comment: yes\n" })] }), spec, specSha, "vsha");
    expect(saved.planPath).toBe(path.join(root, ".sdd/goals", GOAL, "plan.yaml"));
    expect(loadExecutionPlan(root, GOAL, spec, specSha, "vsha")).toEqual(saved);
    expect(() => loadExecutionPlan(root, GOAL, spec, specSha, "another")).toThrow(/stale/);
    fs.writeFileSync(saved.planPath, "groups: [");
    expect(() => loadExecutionPlan(root, GOAL, spec, specSha, "vsha")).toThrow(/plan\.yaml: cannot be read/);
    fs.rmSync(root, { recursive: true });
  });

  test("groups run after what they wait for, otherwise in the order of the plan", () => {
    const g = (id: string, ...from: string[]) => group({ id, depends_on: from.map((f) => ({ from: f, reason: "mutex", ref: "r" })) });
    const order = (...groups: GoalGroupSpec[]) => topologicalSortGroups(groups).map((x) => x.id);
    expect(order(g("z"), g("a"), g("m"))).toEqual(["z", "a", "m"]);
    expect(order(g("d", "b", "c"), g("c", "a"), g("b", "a"), g("a"), g("e"))).toEqual(["a", "c", "b", "d", "e"]);
    expect(() => topologicalSortGroups([g("a", "b"), g("b", "a")])).toThrow(/cycle/);
  });

  test("a changed group changes the hash of everything built on it, not of what only waits for it", () => {
    const groups = (objective: string): GoalGroupSpec[] => [
      group({ id: "api", objective }),
      group({ id: "ui", depends_on: [{ from: "api", reason: "artifact", ref: "client" }] }),
      group({ id: "docs", depends_on: [{ from: "ui", reason: "artifact", ref: "screens" }] }),
      group({ id: "waits", depends_on: [{ from: "api", reason: "mutex", ref: "db" }, { from: "ui", reason: "approval", ref: "gate" }] }),
    ];
    const hashes = (list: GoalGroupSpec[]) => {
      const known: Record<string, string> = {};
      for (const g of topologicalSortGroups(list)) known[g.id] = computeGroupHash(g, known);
      return known;
    };
    const before = hashes(groups("one"));
    const after = hashes(groups("two"));
    expect(Object.keys(before).filter((id) => before[id] !== after[id])).toEqual(["api", "ui", "docs"]);
    expect(hashes(groups("one"))).toEqual(before);

    const waits = groups("one")[3];
    expect(computeGroupHash({ ...waits, depends_on: undefined }, {})).toBe(before.waits);
    expect(computeGroupHash({ ...waits, max_files: 3 }, {})).not.toBe(before.waits);
    expect(computeGroupHash(group({ output_paths: ["a", "b"] }), {})).toBe(computeGroupHash(group({ output_paths: ["b", "a"] }), {}));
    expect(() => computeGroupHash(groups("one")[1], {})).toThrow(/hash of group 'api' is needed/);
  });
});

describe("What the Architect is told about the code", () => {
  inRepository();

  test("comes from the base commit, is the same every time, and leaves the project folder alone", () => {
    const summary = () => buildPinnedGraphSummary(dir, baseSha, "answer feature");
    const before = snapshot(dir);
    const first = summary();
    expect(snapshot(dir)).toEqual(before);
    expect(first.markdown).toContain("src/feature.ts");
    expect(first.markdown).not.toContain(dir);
    expect(first.includedNodes).toBeLessThanOrEqual(first.totalNodes);

    write("src/feature.ts", "export const answerLater = () => 1;\n");
    write("src/answer-feature.ts", "export const uncommitted = 1;\n");
    git(["add", "-A"]);
    git(["commit", "-qm", "later"]);
    expect(summary()).toEqual(first);
    expect(Buffer.byteLength(buildPinnedGraphSummary(dir, baseSha, "answer", 100).markdown)).toBeLessThanOrEqual(100);
    expect(() => buildPinnedGraphSummary(dir, "f".repeat(40), "x")).toThrow(/git worktree failed/);
  });
});

describe("The Architect", () => {
  inRepository();

  test("drafts outside the repository, runs nothing it proposes, and pins real blobs", async () => {
    const marker = path.join(global, "it-ran");
    const signed = { human_approved: true, approved_by: "the model", approved_at: "now" };
    const { driver, seen } = architect(answer({
      executionPlan: { goal_id: "wrong", delivery_mode: "mode_b_pr", ...signed, groups: [{ ...group(), ...signed }] },
      verificationBindings: [binding({ ...signed, argv: ["sh", "-c", `touch ${marker}`], pinned_checkers: [{ path: NEW_CHECKER, blob_sha: "made up" }, "checkers/old-check.ts"] })],
    }));
    const before = snapshot(dir);
    const { run, drafts } = await plan(driver);

    expect(snapshot(dir)).toEqual(before);
    expect(git(["status", "--porcelain"])).toBe("?? .sdd/goals/");
    expect(fs.existsSync(marker)).toBe(false);
    expect(drafts.paths.draftsDir).toBe(path.join(store.stateDir, "drafts"));
    expect(readArchitectDrafts(store)).toEqual(drafts);
    expect(fs.readFileSync(path.join(drafts.paths.checkersDir, NEW_CHECKER), "utf8")).toBe(CHECKER);
    const [created, existing] = drafts.verificationPlan.bindings[0].pinned_checkers!;
    expect(git(["cat-file", "blob", created.blob_sha])).toBe(CHECKER.trim());
    expect(existing).toEqual({ path: "checkers/old-check.ts", blob_sha: git(["rev-parse", `${baseSha}:checkers/old-check.ts`]) });
    expect(JSON.stringify([drafts.executionPlan, drafts.verificationPlan])).not.toMatch(/approved/);
    expect(drafts.executionPlan).toMatchObject({ goal_id: GOAL, delivery_mode: "local_handoff", verification_plan_sha: computeVerificationPlanSha(drafts.verificationPlan) });
    expect(run).toMatchObject({ status: "PLAN_GATE", planRevision: 1, baseSha, spentUsd: 1, limitUsd: 50, verificationPlanSha: null, executionPlanSha: null });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ role: "architect", accessMode: "readonly" });
    expect(seen[0].cwd.startsWith(fs.realpathSync(global))).toBe(true);
    const told = seen[0].inlineContext!.map((c) => c.content).join("\n");
    for (const part of ["answer() returns 42", fs.readFileSync(path.join(dir, ".sdd/constitution.md"), "utf8").trim().slice(0, 60), "src/feature.ts"]) expect(told).toContain(part);
    expect(seen[0].objective).toContain("Use ONE group");

    clearArchitectDrafts(store);
    expect(readArchitectDrafts(store)).toBeNull();
  });

  test("is paid once: its money counts for the run, and planning again on the same input is free", async () => {
    const first = await plan(architect(answer()).driver);
    expect(store.listEffects(first.run.runId)).toMatchObject([
      { groupId: ARCHITECT_GROUP_ID, initiativeId: `goal-${GOAL}-architect`, stepId: "planning:architect", settledUsd: 1, status: "completed", metadata: { contextGraphDigest: first.drafts.meta.contextGraphDigest } },
    ]);
    clearArchitectDrafts(store);
    // What the person does in their own folder is not what the plan is made for
    write("src/scratch.ts", "export const x = 1;\n");
    const again = await plan(never());
    expect(again.drafts).toEqual(first.drafts);
    expect(store.totalCommittedSpendUsd(first.run.runId)).toBe(1);

    // Another goal is another question, and the limit of the run is the limit of the Architect
    initGoal([outcome({ description: "answer() returns 42, always" })]);
    await expect(plan(never(), { maxCostUsd: 1 })).rejects.toBeInstanceOf(SpendLimitReached);
  });

  test("reads YAML as well, and takes over what the outcome demands", async () => {
    initGoal([outcome({ min_tests_executed: 3, assertions: ["exact"], metric: { metric: "answer", operator: "==", threshold: 42 } })]);
    const { drafts } = await plan(architect(`Here it is.\n\`\`\`yaml\n${Bun.YAML.stringify(answer(), null, 2)}\n\`\`\``).driver);
    expect(drafts.verificationPlan.bindings[0]).toMatchObject({ min_tests_executed: 3, assertions: ["exact"], metric: { threshold: 42 } });
    expect(drafts.checkers[0].content).toBe(CHECKER);
  });

  const unusable: Array<[name: string, answer: Answer | string, why: RegExp]> = [
    ["no plan", "I need more information.", /no JSON or YAML object/],
    ["a checker outside the drafts", answer({ checkers: [{ path: "../../evil.ts", content: "x" }] }), /illegal traversal/],
    ["a checker in .git", answer({ checkers: [{ path: "x/.GIT/hooks/pre-commit", content: "x" }] }), /cannot be at/],
    ["a checker among the approved files", answer({ checkers: [{ path: ".sdd/goals/g/goal.yaml", content: "x" }] }), /cannot be at/],
    ["a checker in place of a file", answer({ checkers: [{ path: "src/feature.ts", content: "x" }] }), /would replace a file that exists/],
    ["a checker inside another", answer({ checkers: [{ path: "a", content: "x" }, { path: "A/b", content: "x" }] }), /cannot both exist/],
    ["a checker nobody pins", answer({ checkers: [{ path: NEW_CHECKER, content: CHECKER }, { path: "loose.ts", content: "x" }] }), /No binding pins the new checker 'loose\.ts'/],
    ["a pin of a file that is nowhere", answer({ checkers: [] }), /neither a file of the base commit nor in 'checkers'/],
    ["a pin of a folder", answer({ checkers: [], verificationBindings: [binding({ pinned_checkers: ["checkers"] })] }), /neither a file/],
    ["a weaker check", answer({ verificationBindings: [binding({ min_tests_executed: 0 })] }), /weakens min_tests_executed/],
    ["an unsupported engine", answer({ executionPlan: { groups: [{ ...group(), engine: "nope" }] } }), /'nope' is not supported/],
  ];
  for (const [name, bad, why] of unusable) {
    test(`does not get through with ${name}`, async () => {
      await expect(plan(architect(bad).driver, { maxAttempts: 1 })).rejects.toThrow(why);
      expect(readArchitectDrafts(store)).toBeNull();
      expect(fs.readdirSync(goalFile(""))).toEqual(["goal.yaml"]);
      expect(fs.existsSync(path.join(store.stateDir, "evil.ts"))).toBe(false);
    });
  }

  test("is told what was wrong and asked again, a limited number of times; a later run goes on from there", async () => {
    const bad = answer({ executionPlan: { groups: [group({ outcome_ids: [] })] } });
    const { driver, seen } = architect(bad, bad);
    await expect(plan(driver)).rejects.toThrow(/no usable plan.*no group covers outcome 'OUT-1'/);
    expect(seen).toHaveLength(2);
    expect(seen[1].inlineContext!.at(-1)).toMatchObject({ label: expect.stringContaining("answer 1 was refused"), content: expect.stringContaining("no group covers outcome 'OUT-1'") });

    const later = architect(answer());
    const { run } = await plan(later.driver);
    expect(later.seen).toHaveLength(1);
    expect(later.seen[0].inlineContext!.at(-1)!.label).toContain("answer 2 was refused");
    expect(run.spentUsd).toBe(3);
  });

  test("says why when its tool fails, and leaves a goal in delivery alone", async () => {
    const down: WorkerDriver = { id: "claude-cli", dispatch: async () => ({ ok: false, summary: "", error: "not logged in", failureKind: "environment", durationMs: 1 }) };
    await expect(plan(down)).rejects.toThrow(expect.objectContaining({ problem: "environment", message: expect.stringContaining("not logged in") }));
    store.upsertRun({ ...store.getRun(GOAL)!, deliveryPhase: "pr_open" });
    await expect(plan(never())).rejects.toThrow(/being delivered \(pr_open\)/);
  });
});

describe("The checks of a draft on the code before the work", () => {
  inRepository();

  const probe = (bindings: VerificationBinding[], over: Partial<BaselineProbeOptions> = {}) => {
    const { spec, specSha } = loadGoalBundle(dir, GOAL);
    return probeDraftBaselineOnBase({ rootDir: dir, spec, specSha, baseSha, verificationPlan: { schema_version: 1, goal_id: GOAL, spec_sha: specSha, bindings }, ...over });
  };
  const command = (...argv: string[]): VerificationBinding => ({ outcome_id: "OUT-1", verification_kind: "command", argv });
  const reporting = (report: string, exitCode = 1, over: Partial<VerificationBinding> = {}): VerificationBinding => ({
    ...command("sh", "-c", `printf '%s' '${report}' > r.json; exit ${exitCode}`), reporter: { kind: "json-summary", output_path: "r.json" }, ...over,
  });

  const cases: Array<[name: string, check: VerificationBinding, classification: string, detail: RegExp]> = [
    ["a failed assertion", reporting('{"executed":2,"failed":1}'), "red_as_expected", /1 test\(s\) failed/],
    ["a command that says no", command("sh", "-c", "exit 1"), "red_as_expected", /exited with code 1/],
    ["a metric that is not good enough yet", reporting('{"executed":1,"failed":0,"metrics":{"ms":900}}', 0, { metric: { metric: "ms", operator: "<", threshold: 500 } }), "red_as_expected", /failed constraint/],
    ["a check that passes already", command("sh", "-c", "exit 0"), "vacuous_already_green", /PASS/],
    ["a program that is not installed", command("sdd-no-such-program"), "broken_baseline", /not found/],
    ["a program that a script does not find", command("sh", "-c", "sdd-no-such-program"), "broken_baseline", /127/],
    ["a check that was killed", command("sh", "-c", "kill -9 $$"), "broken_baseline", /exited with code 137/],
    ["a check that never ends", command("sleep", "30"), "broken_baseline", /timed out/],
    ["a check that ran no test", reporting('{"executed":0,"failed":0}'), "broken_baseline", /Executed 0 test/],
    ["a report that cannot be read", reporting("oops"), "broken_baseline", /Failed to parse/],
    ["no report", command("sh", "-c", "exit 1"), "broken_baseline", /artifact missing/],
    ["only skipped tests", reporting('{"executed":1,"failed":0,"skipped":1}', 0), "broken_baseline", /skipped/],
    ["a flaky check", reporting('{"executed":1,"failed":1,"flaky":1}'), "broken_baseline", /flaky/],
    ["a checker whose blob is gone", { ...command("true"), pinned_checkers: [{ path: "x.ts", blob_sha: "a".repeat(40) }] }, "broken_baseline", /Cannot restore pinned checker/],
  ];
  for (const [name, check, classification, detail] of cases) {
    test(`${name}: ${classification}`, async () => {
      const withReporter = name === "no report" ? { ...check, reporter: { kind: "json-summary", output_path: "r.json" } as const } : check;
      const report = await probe([withReporter], { timeoutMs: name.includes("never ends") ? 500 : 20_000 });
      expect(report.results).toMatchObject([{ outcomeId: "OUT-1", classification, detail: expect.stringMatching(detail) }]);
      expect(report.ok).toBe(classification === "red_as_expected");
      expect(report.vacuousOutcomes).toEqual(classification === "vacuous_already_green" ? ["OUT-1"] : []);
      expect(report.brokenOutcomes).toEqual(classification === "broken_baseline" ? ["OUT-1"] : []);
    });
  }

  test("an acknowledgement helps with green checks only, people's outcomes are not probed, and no proof is kept", async () => {
    const outcomes = ["OUT-1", "OUT-2", "OUT-3"].map((id) => outcome({ id, verification_kind: id === "OUT-3" ? "human_signoff" : "command", min_tests_executed: undefined }));
    initGoal(outcomes);
    const green = command("true");
    const person: VerificationBinding = { outcome_id: "OUT-3", verification_kind: "human_signoff" };
    const red = { ...command("false"), outcome_id: "OUT-2" };
    expect(await probe([green, red, person], { ackBaselinePass: true })).toMatchObject({ ok: true, vacuousOutcomes: ["OUT-1"], results: [{}, {}] });
    expect(await probe([green, { ...command("sdd-no-such-program"), outcome_id: "OUT-2" }], { ackBaselinePass: true })).toMatchObject({ ok: false, brokenOutcomes: ["OUT-2"] });

    const { verificationPlanSha } = saveVerificationPlan(dir, GOAL, [green, red, person]);
    expect(store.listProofsForTree(git(["rev-parse", `${baseSha}^{tree}`]), verificationPlanSha)).toEqual([]);
    expect(fs.readdirSync(path.dirname(path.dirname(store.stateDir)))).toHaveLength(1);
    await expect(probe([green], { baseSha: "f".repeat(40) })).rejects.toThrow(/git rev-parse failed/);
  });
});

describe("Approving the drafted plan", () => {
  inRepository();

  const approvalOf = () => {
    const run = store.getRun(GOAL)!;
    return store.hasCurrentPlanApproval({ goalId: GOAL, runId: run.runId, gateId: PLAN_GATE_ID, planRevision: run.planRevision, specSha: run.specSha, verificationPlanSha: run.verificationPlanSha, executionPlanSha: run.executionPlanSha! });
  };
  const alreadyGreen = () => {
    write("src/feature.ts", "export const answer = () => 42;\n");
    git(["commit", "-qam", "done already"]);
    baseSha = git(["rev-parse", "HEAD"]);
  };

  test("puts the plan in force and records it with the approval, so the next run finds nothing changed", async () => {
    const { drafts } = await plan(architect(answer()).driver, { deliveryMode: "mode_b_pr" });
    const promoted = await promote({ notes: "looks right" });

    expect(promoted.baseline?.results).toMatchObject([{ classification: "red_as_expected" }]);
    expect(promoted.checkers).toEqual(drafts.checkers);
    expect(readArchitectDrafts(store)).toBeNull();
    const bundle = loadGoalBundle(dir, GOAL);
    const loaded = loadExecutionPlan(dir, GOAL, bundle.spec, bundle.specSha, bundle.verificationPlanSha!)!;
    expect(loaded.plan).toEqual(drafts.executionPlan);
    expect(store.getRun(GOAL)).toMatchObject({ specSha: bundle.specSha, verificationPlanSha: bundle.verificationPlanSha, executionPlanSha: loaded.executionPlanSha, planRevision: 1, status: "PREFLIGHT", deliveryMode: "mode_b_pr" });
    expect(approvalOf()).toMatchObject({ id: promoted.approval.id, actor: "lead", notes: "looks right" });

    // The real coordinator, stopped by its budget before it does any work
    const { run } = await runGoal({ rootDir: dir, goalId: GOAL, maxCostUsd: 0 });
    expect(run).toMatchObject({ status: "BUDGET_EXCEEDED", planRevision: 1, executionPlanSha: loaded.executionPlanSha });
    expect(approvalOf()?.id).toBe(promoted.approval.id);
    await expect(promote()).rejects.toThrow(/no drafted plan to approve/);
  });

  test("another plan gets a revision of its own, and neither the old candidate nor the old approval count for it", async () => {
    await plan(architect(answer()).driver);
    await promote();
    store.upsertRun({ ...store.getRun(GOAL)!, candidateSha: "c", candidateTreeSha: "t", verifiedBaseSha: baseSha, status: "VERIFIED" });
    const second = architect(answer({ executionPlan: { groups: [group({ objective: "Return 42, faster" })] } }));
    expect((await plan(second.driver)).run.status).toBe("VERIFIED"); // A draft changes nothing yet
    expect(second.seen[0].inlineContext!.map((c) => c.label).join()).toContain("approved now");
    expect(approvalOf()).not.toBeNull();

    const { run } = await promote();
    expect(run).toMatchObject({ planRevision: 2, candidateSha: null, candidateTreeSha: null, verifiedBaseSha: null, status: "PREFLIGHT" });
    expect(approvalOf()?.planRevision).toBe(2);
    expect(store.listPlanApprovals(GOAL)).toHaveLength(2);
  });

  test("a product in a folder of a larger repository is planned, pinned and probed there", async () => {
    const top = path.join(global, "monorepo");
    const product = path.join(top, "products/p");
    fs.cpSync(dir, product, { recursive: true });
    fs.rmSync(path.join(product, ".git"), { recursive: true });
    fs.mkdirSync(path.join(top, "src"));
    fs.writeFileSync(path.join(top, "src/feature.ts"), "// Of another product\n");
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-qm", "init"]]) git(args, top);
    const own = new GoalStore(product, "p", GOAL);
    try {
      const where = { rootDir: product, store: own };
      const { driver, seen } = architect(answer({ checkers: [], verificationBindings: [binding({ argv: [process.execPath, "checkers/old-check.ts"], pinned_checkers: ["checkers/old-check.ts"] })] }));
      const { drafts } = await plan(driver, { ...where, baseSha: git(["rev-parse", "HEAD"], top) });
      expect(seen[0].cwd.endsWith("/products/p")).toBe(true);
      expect(drafts.verificationPlan.bindings[0].pinned_checkers![0].blob_sha).toBe(git(["rev-parse", "HEAD:products/p/checkers/old-check.ts"], top));
      expect((await promote(where)).baseline?.results).toMatchObject([{ classification: "red_as_expected", detail: expect.stringContaining("1 test(s) failed") }]);
      expect(fs.existsSync(path.join(product, ".sdd/goals", GOAL, "plan.yaml"))).toBe(true);
    } finally {
      own.close();
    }
  });

  test("a check that is green already needs an acknowledgement, which is recorded", async () => {
    alreadyGreen();
    await plan(architect(answer()).driver);
    await expect(promote()).rejects.toThrow(/already pass before the work.*OUT-1.*--ack-baseline-pass/);
    expect([approvalOfNothing(), fs.readdirSync(goalFile("")), readArchitectDrafts(store) !== null]).toEqual([0, ["goal.yaml"], true]);
    const { approval } = await promote({ ackBaselinePass: true });
    expect(approval.notes).toBe("Already green before the work, acknowledged: OUT-1.");
  });
  const approvalOfNothing = () => store.listPlanApprovals(GOAL).length;

  test("a broken check is never approved, whatever is acknowledged", async () => {
    await plan(architect(answer({ verificationBindings: [binding({ argv: ["sdd-no-such-program"] })] })).driver);
    await expect(promote({ ackBaselinePass: true })).rejects.toThrow(expect.objectContaining({ problem: "outcome-inconclusive", message: expect.stringContaining("not found") }));
    await expect(promote({ skipBaselineProbe: true })).rejects.toThrow(/can be skipped only when people judge every outcome/);
    expect([approvalOfNothing(), fs.readdirSync(goalFile(""))]).toEqual([0, ["goal.yaml"]]);
  });

  test("the probe may be skipped when people judge everything", async () => {
    initGoal([outcome({ verification_kind: "human_signoff", min_tests_executed: undefined })]);
    await plan(architect(answer({ checkers: [], verificationBindings: [{ outcome_id: "OUT-1", verification_kind: "human_signoff" }] })).driver);
    expect((await promote({ skipBaselineProbe: true })).baseline).toBeNull();
    expect(approvalOf()).not.toBeNull();
  });

  test("checkers and test ids in force are kept unless the person allows the update", async () => {
    const pinned = { path: "checkers/old-check.ts", blob_sha: git(["rev-parse", "HEAD:checkers/old-check.ts"]) };
    saveVerificationPlan(dir, GOAL, [{ outcome_id: "OUT-1", verification_kind: "test", argv: ["true"], test_ids: ["feature.answer", "feature.other"], reporter: { kind: "json-summary", output_path: "r.json" }, pinned_checkers: [pinned] }]);
    const before = snapshot(goalFile(""));
    await plan(architect(answer()).driver);
    await expect(promote({ requirePreserveExistingPins: true })).rejects.toThrow(/OUT-1: checker 'checkers\/old-check\.ts'; OUT-1: test 'feature\.other'/);
    expect(snapshot(goalFile(""))).toEqual(before);
    await promote({ requirePreserveExistingPins: true, allowPinUpdate: true });
    expect(approvalOf()).not.toBeNull();
  });

  test("when the approval cannot be recorded, neither files nor run change", async () => {
    await plan(architect(answer()).driver);
    const [files, run] = [snapshot(goalFile("")), store.getRun(GOAL)];
    const real = store.recordPlanApproval;
    store.recordPlanApproval = () => {
      throw new Error("disk full");
    };
    await expect(promote()).rejects.toThrow("disk full");
    store.recordPlanApproval = real;
    expect([snapshot(goalFile("")), store.getRun(GOAL), approvalOfNothing()]).toEqual([files, run, 0]);
    await promote();
    expect(approvalOf()).not.toBeNull();
  });

  test("only what was drafted can be approved: not a changed draft, goal or base, and not by nobody", async () => {
    await plan(architect(answer()).driver);
    const { verificationPlanPath, checkersDir } = draftPaths(store);
    for (const file of [verificationPlanPath, path.join(checkersDir, NEW_CHECKER)]) {
      const content = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, content.replaceAll("feature", "feature2"));
      await expect(promote()).rejects.toThrow(/was changed\. Plan the goal again/);
      fs.writeFileSync(file, content);
    }
    await expect(promote({ actor: " " })).rejects.toThrow(/needs the name/);
    const run = store.getRun(GOAL)!;
    store.upsertRun({ ...run, baseSha: "0".repeat(40) });
    await expect(promote()).rejects.toThrow(/drafted plan is for run .* Plan again/);
    store.upsertRun(run);
    initGoal([outcome({ description: "something else" })]);
    await expect(promote()).rejects.toThrow(/stale/);
    expect(approvalOfNothing()).toBe(0);
  });
});
