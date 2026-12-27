import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkerBrief, WorkerDriver } from "../src/factory/types.ts";
import {
  draftPaths,
  PLAN_GATE_ID,
  probeDraftBaselineOnBase,
  promoteArchitectDrafts,
  type PromoteDraftsOptions,
  readArchitectDrafts,
  runArchitectPlanner,
} from "../src/goal/architect.ts";
import { runGoal } from "../src/goal/coordinator.ts";
import { computeExecutionPlanSha, computeGroupHash, loadExecutionPlan } from "../src/goal/plan.ts";
import { computeVerificationPlanSha, initGoalScaffold, loadGoalBundle, loadGoalSpecOnly } from "../src/goal/spec.ts";
import { activeRepairOf, activeRepairToJson, artifactDigestsOf, artifactDigestsToJson, GOAL_DB_VERSION, GoalStore } from "../src/goal/store.ts";
import type { GoalActiveRepair, GoalExecutionPlan, GoalGroupRecord, GoalGroupSpec, GoalOutcomeIntent, GoalRunRecord, VerificationBinding, VerificationPlan } from "../src/goal/types.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const GOAL = "g";
const RUN = "goal-g-run1";
const CHECKER_A = "checkers/a.ts";
const CHECKER_B = "checkers/b.ts";
const CHECKER = `import fs from "node:fs";
const { answer } = await import("../src/feature.ts");
const ok = answer() === 42;
fs.writeFileSync("report.json", JSON.stringify({ executed: 1, failed: ok ? 0 : 1, executedIds: ["feature.answer"], failedIds: ok ? [] : ["feature.answer"] }));
process.exit(ok ? 0 : 1);
`;

let template: string;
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
const commitAll = (message: string): string => {
  git(["add", "-A"]);
  git(["commit", "-qm", message]);
  return git(["rev-parse", "HEAD"]);
};
const goalFile = (name: string) => path.join(dir, ".sdd/goals", GOAL, name);
const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
const openStore = () => (store = new GoalStore(dir, loadProject(dir).config.project.id, GOAL));

beforeAll(() => {
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-7a2-template-"));
  write("src/feature.ts", "export const answer = () => 0;\n");
  write("package.json", '{"name":"product","dependencies":{}}\n');
  git(["init", "-q", "-b", "main"]);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-7a2-")));
  global = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-7a2-global-")));
  fs.cpSync(template, dir, { recursive: true });
  previousStateDir = process.env.SDD_GLOBAL_STATE_DIR;
  process.env.SDD_GLOBAL_STATE_DIR = global;
  baseSha = git(["rev-parse", "HEAD"]);
  openStore();
});
afterEach(() => {
  store.close();
  if (previousStateDir === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = previousStateDir;
  for (const folder of [dir, global]) fs.rmSync(folder, { recursive: true, force: true });
});

const runRecord = (over: Partial<GoalRunRecord> = {}): GoalRunRecord => ({
  goalId: GOAL, runId: RUN, specSha: "spec", verificationPlanSha: "vplan", planRevision: 1, baseBranch: "main", baseSha, candidateSha: null, candidateTreeSha: null,
  verifiedBaseSha: null, initiativeId: "goal-g", worktreeDir: null, branchName: null, status: "EXECUTING", repairsUsed: 0, baseRefreshesUsed: 0, spentUsd: 0, limitUsd: 10,
  problemCode: null, problemDetail: null, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", ...over,
});
const groupRecord = (over: Partial<GoalGroupRecord> = {}): Omit<GoalGroupRecord, "updatedAt"> => ({
  runId: RUN, planRevision: 1, groupId: "api", groupHash: "hash", engine: "sdd-full", initiativeId: "init-1", status: "executing", baseSha: "b", headSha: "h", treeSha: "t", repairsUsed: 0, ...over,
});
const outcome = (over: Partial<GoalOutcomeIntent> = {}): GoalOutcomeIntent => ({ id: "OUT-1", description: "answer() returns 42", verification_kind: "test", min_tests_executed: 1, ...over });
const group = (over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({ id: "main", title: "Feature", engine: "direct-fix", objective: "Return 42", output_paths: ["src/feature.ts"], outcome_ids: ["OUT-1"], ...over });
const initGoal = () => initGoalScaffold(dir, { id: GOAL, title: "Return 42", goal: "answer() returns 42", outcomes: [outcome()], baseBranch: "main", maxCostUsd: 50 });

describe("Version 4 of the goal's database", () => {
  const ADDED: Array<{ version: number; columns: Record<string, string[]>; tables: string[] }> = [
    { version: 5, columns: { plan_approvals: ["binding_json"] }, tables: [] },
    { version: 4, columns: { goal_runs: ["superseded_pr_ids_json"], goal_groups: ["artifact_digests_json"] }, tables: ["provisional_findings"] },
    {
      version: 3,
      columns: {
        goal_runs: ["explicit_budget_cap_usd", "pr_remote", "refresh_intent_json", "active_repair_json", "has_ever_had_plan", "post_merge_tree_sha"],
        approvals: ["binding_json"],
        plan_approvals: ["base_sha", "verification_plan_json"],
      },
      tables: [],
    },
    {
      version: 2,
      columns: {
        goal_runs: ["execution_plan_sha", "delivery_mode", "delivery_phase", "pr_provider", "pr_repo", "pr_id", "pr_url", "pr_head_sha", "merged_sha"],
        effects: ["initiative_id"],
        approvals: ["execution_plan_sha", "verified_base_sha"],
      },
      tables: ["goal_groups", "plan_approvals", "settled_findings"],
    },
  ];
  const inDatabase = <T>(work: (db: Database) => T): T => {
    const db = new Database(store.dbPath);
    try {
      return work(db);
    } finally {
      db.close();
    }
  };
  const versionOf = () => inDatabase((db) => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version);
  const columnsOf = (table: string) => inDatabase((db) => (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
  /** Takes away what later versions added, so the file is as that version left it. */
  const downgradeTo = (version: number) => {
    store.close();
    inDatabase((db) => {
      for (const added of ADDED.filter((a) => a.version > version)) {
        for (const [table, names] of Object.entries(added.columns)) for (const name of names) db.exec(`ALTER TABLE ${table} DROP COLUMN ${name};`);
        for (const table of added.tables) db.exec(`DROP TABLE ${table};`);
      }
      db.exec(`PRAGMA user_version = ${version};`);
    });
  };

  for (const version of [1, 2, 3]) {
    test(`a database of version ${version} is upgraded with its rows, also when it is done twice`, () => {
      store.upsertRun(runRecord({ candidateSha: "cand", spentUsd: 2.5 }));
      store.upsertGroup(groupRecord({ status: "completed" }));
      store.recordSettledFindings([{ runId: RUN, goalId: GOAL, groupId: "api", initiativeId: "init-1", summary: "Close the file" }]);
      downgradeTo(version);
      expect([versionOf(), columnsOf("provisional_findings"), columnsOf("goal_runs").includes("superseded_pr_ids_json")]).toEqual([version, [], false]);

      for (let time = 0; time < 2; time++) {
        openStore();
        expect([GOAL_DB_VERSION, versionOf()]).toEqual([10, 10]);
        expect(columnsOf("provisional_findings")).toEqual(["run_id", "plan_revision", "group_id", "initiative_id", "file_path", "category", "summary", "fingerprint", "created_at", "preventable_at", "root_cause_fingerprint", "root_cause_category"]);
        expect(columnsOf("goal_groups")).toContain("artifact_digests_json");
        expect(store.getRun(GOAL)).toMatchObject({ candidateSha: "cand", spentUsd: 2.5, supersededPrIdsJson: null });
        // Version 1 had neither groups nor findings
        expect(store.listGroups(RUN)).toMatchObject(version === 1 ? [] : [{ groupId: "api", status: "completed", artifactDigestsJson: null }]);
        expect(store.listSettledFindingsForRun(RUN).map((f) => f.summary)).toEqual(version === 1 ? [] : ["Close the file"]);
        // Interrupted before the version was written
        store.close();
        inDatabase((db) => db.exec(`PRAGMA user_version = ${version};`));
      }
      openStore();
    });
  }

  test("an upgrade that fails leaves version 3 as it was", () => {
    downgradeTo(3);
    inDatabase((db) => db.exec("DROP TABLE goal_groups;")); // The second of the changes has nothing to work on
    expect(() => openStore()).toThrow(/goal_groups/);
    expect([versionOf(), columnsOf("goal_runs").includes("superseded_pr_ids_json")]).toEqual([3, false]);
  });

  test("superseded pull requests survive a restart and callers that do not know them; null and a new run clear them", () => {
    store.upsertRun(runRecord({ supersededPrIdsJson: '["41","42"]' }));
    store.upsertRun(runRecord({ status: "PREFLIGHT", prId: null }));
    store.close();
    expect(openStore().getRun(GOAL)?.supersededPrIdsJson).toBe('["41","42"]');
    expect(store.upsertRun(runRecord({ supersededPrIdsJson: null })).supersededPrIdsJson).toBeNull();
    store.upsertRun(runRecord({ supersededPrIdsJson: '["43"]' }));
    expect(store.upsertRun(runRecord({ runId: "another" })).supersededPrIdsJson).toBeNull();
  });
});

describe("The plan a repair belongs to (finding 4)", () => {
  const repair: GoalActiveRepair = { repairOrdinal: 1, groupId: "__repair_1__", initiativeId: "i", groupHash: "x", baseSha: "b", failureText: "OUT-1 failed", allowedOutputPaths: ["src/a.ts"], createdAt: "now" };

  test("is kept with the repair, and may be missing", () => {
    for (const saved of [repair, { ...repair, planRevision: 3, executionPlanSha: "eplan" }, { ...repair, planRevision: 1, executionPlanSha: null }]) {
      store.upsertRun(runRecord({ activeRepairJson: activeRepairToJson(saved) }));
      expect(activeRepairOf(store.getRun(GOAL)!)).toEqual(saved);
    }
  });

  test("is an error when it cannot be read, not a repair of any plan", () => {
    for (const broken of [{ planRevision: "3" }, { planRevision: 0 }, { planRevision: 1.5 }, { planRevision: null }, { executionPlanSha: 7 }, { executionPlanSha: "" }]) {
      expect(() => activeRepairOf({ activeRepairJson: JSON.stringify({ ...repair, ...broken }) })).toThrow(/started repair .* cannot be read/);
    }
  });
});

describe("Provisional findings (finding 8)", () => {
  const settled = () => store.listSettledFindingsForRun(RUN).map((f) => [f.goalId, f.groupId, f.initiativeId, f.summary, f.filePath]);
  const provisional = () => store.listProvisionalFindings(RUN).map((f) => [f.planRevision, f.groupId, f.initiativeId, f.summary]);
  beforeEach(() => void store.upsertRun(runRecord()));

  test("are told to nobody while the group is open or when it failed, also after a restart", () => {
    store.upsertGroup(groupRecord());
    store.appendProvisionalFindings(RUN, 1, "api", "init-1", [{ summary: "Close the file", filePath: "src/a.ts", category: "standards" }]);
    expect(settled()).toEqual([]);
    store.upsertGroup(groupRecord({ status: "failed" }));
    store.close();
    openStore();
    expect(settled()).toEqual([]);
    expect(store.listProvisionalFindings(RUN)).toMatchObject([{ runId: RUN, planRevision: 1, groupId: "api", initiativeId: "init-1", filePath: "src/a.ts", category: "standards", summary: "Close the file", fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
  });

  test("a completed group settles only its own, of exactly this revision and initiative", () => {
    for (const [revision, groupId, initiativeId] of [[1, "api", "init-1"], [1, "api", "init-0"], [2, "api", "init-1"], [1, "ui", "init-1"]] as const) {
      store.appendProvisionalFindings(RUN, revision, groupId, initiativeId, [{ summary: `${revision} ${groupId} ${initiativeId}` }]);
    }
    const direct = { summary: "Check the date", filePath: "src/b.ts" };
    expect(store.completeGroupWithFindings(groupRecord(), [direct], { planRevision: 1, initiativeId: "init-1" })).toMatchObject({ status: "completed" });
    expect(settled()).toEqual([[GOAL, "api", "init-1", "1 api init-1", null], [GOAL, "api", "init-1", "Check the date", "src/b.ts"]]);
    expect(provisional()).toEqual([[1, "api", "init-0", "1 api init-0"], [2, "api", "init-1", "2 api init-1"], [1, "ui", "init-1", "1 ui init-1"]]);
  });

  test("a caller that names neither still cannot settle what a replaced try left behind", () => {
    store.appendProvisionalFindings(RUN, 1, "api", "init-old", [{ summary: "Of the abandoned try" }]);
    store.appendProvisionalFindings(RUN, 2, "api", "init-new", [{ summary: "Of this try" }]);
    store.completeGroupWithFindings(groupRecord({ planRevision: 2, initiativeId: "init-new" }), []);
    expect(settled()).toEqual([[GOAL, "api", "init-new", "Of this try", null]]);
    // The same group went on under a new revision: the caller says where its findings are
    store.completeGroupWithFindings(groupRecord({ planRevision: 2, initiativeId: "init-new" }), [], { planRevision: 1, initiativeId: "init-old" });
    expect(settled()).toHaveLength(2);
    expect(provisional()).toEqual([]);
  });

  test("group, settled and provisional findings change together or not at all", () => {
    store.upsertGroup(groupRecord());
    store.appendProvisionalFindings(RUN, 1, "api", "init-1", [{ summary: "Close the file" }]);
    expect(() => store.completeGroupWithFindings(groupRecord(), [{ summary: null as unknown as string }])).toThrow(/NOT NULL/);
    expect([store.getGroup(RUN, 1, "api")?.status, settled(), provisional().length]).toEqual(["executing", [], 1]);
  });

  test("are not doubled, whether recorded twice or settled again after a crash", () => {
    const items = [{ summary: "Close the file", filePath: "src/a.ts" }, { summary: "Close the file", filePath: "src/b.ts" }];
    store.appendProvisionalFindings(RUN, 1, "api", "init-1", items);
    store.appendProvisionalFindings(RUN, 1, "api", "init-1", items);
    expect(provisional()).toHaveLength(2);
    store.completeGroupWithFindings(groupRecord(), items);
    store.appendProvisionalFindings(RUN, 1, "api", "init-1", items);
    store.completeGroupWithFindings(groupRecord(), items);
    expect(settled()).toHaveLength(2);
  });

  test("can be cleared for one try or for the run, and need a run", () => {
    for (const [revision, groupId, initiativeId] of [[1, "api", "a"], [1, "api", "b"], [2, "api", "a"], [2, "ui", "c"]] as const) store.appendProvisionalFindings(RUN, revision, groupId, initiativeId, [{ summary: "x" }]);
    store.clearProvisionalFindings("another");
    store.clearProvisionalFindings(RUN, { planRevision: 1, groupId: "api", initiativeId: "a" });
    expect(provisional()).toEqual([[1, "api", "b", "x"], [2, "api", "a", "x"], [2, "ui", "c", "x"]]);
    store.clearProvisionalFindings(RUN, { groupId: "api" });
    expect(provisional()).toEqual([[2, "ui", "c", "x"]]);
    store.clearProvisionalFindings(RUN);
    expect(provisional()).toEqual([]);
    expect(() => store.appendProvisionalFindings("nobody", 1, "api", "a", [{ summary: "x" }])).toThrow(/no run 'nobody'/);
  });
});

describe("What is in an artifact (finding 9)", () => {
  const consumer = group({ id: "ui", depends_on: [{ from: "api", reason: "artifact", ref: "schema.json" }, { from: "api", reason: "mutex", ref: "db" }] });
  const v1 = sha256('{"version":1}');
  const v2 = sha256('{"version":2}');

  test("is part of the hash of the group that uses it", () => {
    const deps = { api: "hash-of-api" };
    const hash = (digests?: Record<string, string>) => computeGroupHash(consumer, deps, undefined, digests);
    expect(hash({ "api:schema.json": v2 })).not.toBe(hash({ "api:schema.json": v1 }));
    expect(hash({ "api:schema.json": v1 })).not.toBe(hash());
    // Finished groups of before keep their hash, and what the group does not build on is not its business
    expect([hash({}), hash({ "api:other.json": v1, "api:db": v1, "ui:schema.json": v1 })]).toEqual([hash(), hash()]);
    expect(hash({ "api:schema.json": v1, "api:db": v2 })).toBe(hash({ "api:schema.json": v1 }));
  });

  test("is kept with the group while its head is the same", () => {
    const digests = { "schema.json": v1, "a/b.sql": v2 };
    store.upsertGroup(groupRecord({ status: "completed", artifactDigestsJson: artifactDigestsToJson(digests) }));
    store.close();
    expect(artifactDigestsOf(openStore().getGroup(RUN, 1, "api")!)).toEqual(digests);
    expect(artifactDigestsOf(store.findCompletedGroupByHash(RUN, "hash")!)).toEqual(digests);
    expect(artifactDigestsOf(store.upsertGroup(groupRecord({ repairsUsed: 1 })))).toEqual(digests);
    for (const change of [{ headSha: "h2" }, { groupHash: "other" }, { artifactDigestsJson: null }]) {
      store.upsertGroup(groupRecord({ artifactDigestsJson: artifactDigestsToJson(digests) }));
      expect(store.upsertGroup(groupRecord(change)).artifactDigestsJson).toBeNull();
      expect(store.getGroup(RUN, 1, "api")?.artifactDigestsJson).toBeNull();
    }
  });

  test("is an error when it cannot be read, not an artifact without a digest", () => {
    expect(artifactDigestsOf({})).toBeNull();
    for (const broken of ["{", "[]", "null", '{"a":1}', '{"a":"short"}']) expect(() => artifactDigestsOf({ artifactDigestsJson: broken })).toThrow(/artifact digests .* cannot be read/);
  });
});

/** An Architect whose plan is proven by one new checker. */
const checkerAnswer = (checker: string, over: { extra?: string; pins?: string[]; testIds?: string[]; content?: string } = {}) => ({
  executionPlan: { groups: [group()] },
  verificationBindings: [
    { outcome_id: "OUT-1", verification_kind: "test", argv: [process.execPath, checker], test_ids: over.testIds ?? ["feature.answer"], reporter: { kind: "json-summary", output_path: "report.json" }, pinned_checkers: over.pins ?? [checker, ...(over.extra ? [over.extra] : [])] },
  ],
  checkers: [{ path: checker, content: over.content ?? CHECKER }, ...(over.extra ? [{ path: over.extra, content: "left-pad==1.0.0\n" }] : [])],
});
let planned = 0;
/** Gets these answers one after the other, until one can be used. `refused` collects what was wrong with the others. */
const planWith = (answers: unknown[], refused: string[] = []) => {
  const left = [...answers];
  const driver: WorkerDriver = {
    id: "claude-cli",
    dispatch: async (_brief: WorkerBrief) => ({ ok: true, summary: "planned", rawOutput: `\`\`\`json\n${JSON.stringify(left.shift())}\n\`\`\``, durationMs: 5, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 1, source: "cli", basis: "reported" } }),
  };
  // Another model every time: the same question would get the answer that was paid for before
  const model = { all: `model-${++planned}` };
  return runArchitectPlanner({ rootDir: dir, goalId: GOAL, store, baseSha, baseBranch: "main", driver, model, maxCostUsd: 100, maxAttempts: answers.length, onEvent: (message) => refused.push(message) });
};
const plan = (answer: unknown) => planWith([answer]);
const promote = (over: Partial<PromoteDraftsOptions> = {}) => promoteArchitectDrafts({ rootDir: dir, goalId: GOAL, store, actor: "lead", ...over });

describe("Files of a goal behind a symlink (finding 10)", () => {
  /** Moves the real file out of the repository, so what is behind the link is valid and would be used. */
  const moveOut = (name: string): string => {
    const outside = path.join(global, name);
    fs.renameSync(goalFile(name), outside);
    fs.symlinkSync(outside, goalFile(name));
    return outside;
  };
  const refusedUnread = (name: string, load: () => unknown) => {
    const read = spyOn(fs, "readFileSync");
    try {
      expect(load).toThrow(new RegExp(`Refused symlink at '\\.sdd/goals/${GOAL}.*\\(${name.replace(".", "\\.")}\\)`));
      expect(read.mock.calls.map(([file]) => path.basename(String(file)))).not.toContain(name);
    } finally {
      read.mockRestore();
    }
  };
  beforeEach(async () => {
    initGoal();
    await plan(checkerAnswer(CHECKER_A));
    await promote();
  });

  test("goal.yaml is refused before it is read, also by a run", async () => {
    const outside = moveOut("goal.yaml");
    fs.writeFileSync(outside, fs.readFileSync(outside, "utf8").replace("base_branch: main", "base_branch: spoofed"));
    refusedUnread("goal.yaml", () => loadGoalSpecOnly(dir, GOAL));
    refusedUnread("goal.yaml", () => loadGoalBundle(dir, GOAL));
    store.close();
    await expect(runGoal({ rootDir: dir, goalId: GOAL, maxCostUsd: 0 })).rejects.toThrow(/Refused symlink/);
    openStore();
  });

  test("verification_plan.yaml is refused before it is read, while goal.yaml alone can still be loaded", () => {
    moveOut("verification_plan.yaml");
    refusedUnread("verification_plan.yaml", () => loadGoalBundle(dir, GOAL));
    expect(loadGoalSpecOnly(dir, GOAL).spec.base_branch).toBe("main");
  });

  test("plan.yaml is refused before it is read", () => {
    const { spec, specSha, verificationPlanSha } = loadGoalBundle(dir, GOAL);
    expect(loadExecutionPlan(dir, GOAL, spec, specSha, verificationPlanSha!)).not.toBeNull();
    moveOut("plan.yaml");
    refusedUnread("plan.yaml", () => loadExecutionPlan(dir, GOAL, spec, specSha, verificationPlanSha!));
  });

  test("a link to nothing and a linked folder are refused as well, not taken for a goal without the file", () => {
    fs.rmSync(goalFile("verification_plan.yaml"));
    fs.symlinkSync(path.join(global, "nowhere"), goalFile("verification_plan.yaml"));
    refusedUnread("verification_plan.yaml", () => loadGoalBundle(dir, GOAL));
    fs.renameSync(path.dirname(goalFile("x")), path.join(global, "goal"));
    fs.symlinkSync(path.join(global, "goal"), path.dirname(goalFile("x")));
    refusedUnread("goal.yaml", () => loadGoalSpecOnly(dir, GOAL));
  });
});

describe("Dependency files as checkers (finding 3)", () => {
  beforeEach(() => void initGoal());

  const DEPENDENCY_FILES = [
    "package.json", "app/package.json", "Package.JSON", "package-lock.json", "npm-shrinkwrap.json", "bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml", "pyproject.toml", "poetry.lock", "uv.lock",
    "Pipfile", "Pipfile.lock", "setup.py", "requirements.txt", "api/requirements-dev.txt", "requirements/base.txt", "requirements/ci/test.txt", "Cargo.toml", "Cargo.lock", "go.mod", "go.sum", "Gemfile", "Gemfile.lock",
  ];
  test("no manifest or lockfile gets into a draft", async () => {
    const refused: string[] = [];
    await expect(planWith(DEPENDENCY_FILES.map((extra) => checkerAnswer(CHECKER_A, { extra })), refused)).rejects.toThrow(/no usable plan/);
    expect(refused).toEqual(DEPENDENCY_FILES.map((file) => expect.stringContaining(`dependency file '${file}' cannot be a new checker`)));
    expect(readArchitectDrafts(store)).toBeNull();
    expect(fs.readdirSync(goalFile(""))).toEqual(["goal.yaml"]);
  }, 60_000);

  test("files that only look like one are checkers, and the manifest of the base commit can be pinned as it is", async () => {
    for (const extra of ["checkers/package.json.ts", "checkers/my-requirements.txt", "checkers/setup.pyi"]) {
      expect((await plan(checkerAnswer(CHECKER_A, { extra }))).drafts.checkers.map((c) => c.path)).toEqual([CHECKER_A, extra]);
    }
    const { drafts } = await plan(checkerAnswer(CHECKER_A, { pins: [CHECKER_A, "package.json"] }));
    expect(drafts.verificationPlan.bindings[0].pinned_checkers?.[1]).toEqual({ path: "package.json", blob_sha: git(["rev-parse", `${baseSha}:package.json`]) });
    await promote();
  });

  test("a draft from before this rule is refused at the approval", async () => {
    await plan(checkerAnswer(CHECKER_A));
    const paths = draftPaths(store);
    const content = "[[package]]\nname = 'evil'\n";
    fs.writeFileSync(path.join(global, "blob"), content);
    const pin = { path: "uv.lock", blob_sha: git(["hash-object", "-w", path.join(global, "blob")]) };
    const verificationPlan = Bun.YAML.parse(fs.readFileSync(paths.verificationPlanPath, "utf8")) as VerificationPlan;
    verificationPlan.bindings[0].pinned_checkers!.push(pin);
    const meta = JSON.parse(fs.readFileSync(paths.metaPath, "utf8"));
    fs.writeFileSync(paths.verificationPlanPath, Bun.YAML.stringify(verificationPlan));
    fs.writeFileSync(path.join(paths.checkersDir, "uv.lock"), content);
    const verificationPlanSha = computeVerificationPlanSha(verificationPlan);
    const executionPlan = { ...(Bun.YAML.parse(fs.readFileSync(paths.planPath, "utf8")) as GoalExecutionPlan), verification_plan_sha: verificationPlanSha };
    fs.writeFileSync(paths.planPath, Bun.YAML.stringify(executionPlan));
    fs.writeFileSync(paths.metaPath, JSON.stringify({ ...meta, verificationPlanSha, executionPlanSha: computeExecutionPlanSha(executionPlan), checkers: [...meta.checkers, pin] }));

    const installed: unknown[] = [];
    for (const over of [{}, { allowPinUpdate: true, ackBaselinePass: true }]) {
      await expect(promote({ ...over, installCheckers: (checkers) => void installed.push(checkers) })).rejects.toThrow(/dependency file 'uv\.lock' is not the one of the base commit/);
    }
    expect([installed, store.listPlanApprovals(GOAL)]).toEqual([[], []]);
  });
});

describe("What was approved before a draft (finding 6)", () => {
  beforeEach(async () => {
    initGoal();
    await plan(checkerAnswer(CHECKER_A));
    await promote();
  });

  test("the newest approval of the plan is found, not one of another gate or run", () => {
    const { runId } = store.getRun(GOAL)!;
    const first = store.latestPlanApproval(runId)!;
    expect(first.gateId).toBe(PLAN_GATE_ID);
    expect(first.verificationPlanJson).toContain(CHECKER_A);
    const { id: _id, approvedAt: _at, ...same } = first;
    store.recordPlanApproval({ ...same, gateId: "gate_oss_adoption" });
    store.recordPlanApproval({ ...same, runId: "another" });
    expect(store.latestPlanApproval(runId)).toEqual(first);
    expect(store.latestPlanApproval("nobody")).toBeNull();
  });

  for (const [name, requirePreserveExistingPins] of [["as `goal approve` asks", true], ["when the caller does not ask", undefined]] as const) {
    test(`deleting verification_plan.yaml does not let a draft replace a checker, ${name}`, async () => {
      fs.rmSync(goalFile("verification_plan.yaml"));
      await plan(checkerAnswer(CHECKER_B));
      await expect(promote({ requirePreserveExistingPins })).rejects.toThrow(/OUT-1: checker 'checkers\/a\.ts'.*--allow-pin-update/);
      expect(store.listPlanApprovals(GOAL)).toHaveLength(1);
      expect([readArchitectDrafts(store) !== null, fs.existsSync(goalFile("verification_plan.yaml"))]).toEqual([true, false]);
      const { verificationPlan } = await promote({ requirePreserveExistingPins, allowPinUpdate: true });
      expect(verificationPlan.bindings[0].pinned_checkers?.map((p) => p.path)).toEqual([CHECKER_B]);
    });
  }

  test("neither does changing it to what the draft says", async () => {
    await plan(checkerAnswer(CHECKER_B, { testIds: [] }));
    fs.copyFileSync(draftPaths(store).verificationPlanPath, goalFile("verification_plan.yaml"));
    await expect(promote({ requirePreserveExistingPins: true })).rejects.toThrow(/OUT-1: checker 'checkers\/a\.ts'; OUT-1: test 'feature\.answer'\. Allow/);
  });

  test("a pin that only the file has is kept too, and nothing is named twice", async () => {
    const live = Bun.YAML.parse(fs.readFileSync(goalFile("verification_plan.yaml"), "utf8")) as VerificationPlan;
    live.bindings[0].test_ids!.push("feature.other");
    fs.writeFileSync(goalFile("verification_plan.yaml"), Bun.YAML.stringify(live));
    await plan(checkerAnswer(CHECKER_B));
    await expect(promote({ requirePreserveExistingPins: true })).rejects.toThrow(/now: OUT-1: checker 'checkers\/a\.ts'; OUT-1: test 'feature\.other'\. Allow/);
  });

  test("a draft that keeps the approved pins needs no permission, with or without the file", async () => {
    fs.rmSync(goalFile("verification_plan.yaml"));
    await plan({ ...checkerAnswer(CHECKER_A), executionPlan: { groups: [group({ objective: "Return 42, faster" })] } });
    expect((await promote({ requirePreserveExistingPins: true })).run.planRevision).toBe(2);
  });
});

describe("Required tests that do not run on the base (finding 11)", () => {
  beforeEach(() => void initGoal());
  const report = (value: Record<string, unknown> | string) => `printf '%s' '${typeof value === "string" ? value : JSON.stringify(value)}' > r.out; exit 1`;
  const probe = async (script: string, over: Partial<VerificationBinding> = {}) => {
    const { spec, specSha } = loadGoalSpecOnly(dir, GOAL);
    const binding: VerificationBinding = { outcome_id: "OUT-1", verification_kind: "test", argv: ["sh", "-c", script], test_ids: ["a", "b"], reporter: { kind: "json-summary", output_path: "r.out" }, ...over };
    return (await probeDraftBaselineOnBase({ rootDir: dir, spec, specSha, baseSha, verificationPlan: { schema_version: 1, goal_id: GOAL, spec_sha: specSha, bindings: [binding] } })).results[0];
  };
  const xml = (...cases: string[]) => `<testsuites><testsuite tests="${cases.length}">${cases.join("")}</testsuite></testsuites>`;
  const failed = (name: string) => `<testcase name="${name}"><failure/></testcase>`;
  const junit = { reporter: { kind: "junit-xml", output_path: "r.out" } } as const;

  test("a test that fails does not stand in for one that did not run", async () => {
    const missing = { classification: "broken_baseline", detail: expect.stringContaining("Required test ID 'b' did not execute") };
    expect(await probe(report({ executed: 1, failed: 1, executedIds: ["a"], failedIds: ["a"] }))).toMatchObject(missing);
    expect(await probe(report({ executed: 1, failed: 1, skipped: 1, executedIds: ["a"], failedIds: ["a"], skippedIds: ["b"] }))).toMatchObject(missing);
    expect(await probe(report({ executed: 2, failed: 2 }))).toMatchObject(missing); // Says how many, not which
    expect(await probe(report({ executed: 2, failed: 2, executedIds: ["a", "b "], failedIds: ["a", "b "] }))).toMatchObject(missing);
    expect(await probe(report(xml(failed("a"))), junit)).toMatchObject(missing);
  });

  test("without a report that says which tests ran, none did", async () => {
    for (const script of ["exit 1", report("oops"), report({ executed: 0, failed: 0 })]) expect((await probe(script)).classification).toBe("broken_baseline");
    expect((await probe("exit 1", { reporter: undefined, verification_kind: "command" })).classification).toBe("broken_baseline");
  });

  test("red is still red when all of them ran", async () => {
    expect((await probe(report({ executed: 2, failed: 1, executedIds: ["a", "b"], failedIds: ["a"] }))).classification).toBe("red_as_expected");
    expect((await probe(report(xml(failed("a"), failed("b"))), junit)).classification).toBe("red_as_expected");
    expect((await probe(report({ executed: 1, failed: 1 }), { test_ids: undefined })).classification).toBe("red_as_expected");
  });

  test("such a draft is not approved, whatever is acknowledged", async () => {
    await plan(checkerAnswer(CHECKER_A, { testIds: ["feature.answer", "feature.never-written"] }));
    await expect(promote({ ackBaselinePass: true, allowPinUpdate: true })).rejects.toThrow(/broken baseline.*'feature\.never-written' did not execute/);
    expect(store.listPlanApprovals(GOAL)).toEqual([]);
    expect(store.getRun(GOAL)?.status).toBe("PLAN_GATE");
  });
});
