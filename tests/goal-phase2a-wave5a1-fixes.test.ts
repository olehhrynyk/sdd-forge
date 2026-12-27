import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ResourceGovernor } from "../src/factory/resource-governor.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import {
  approveExecutionPlan,
  approveManualExecutionPlan,
  type ApprovePlanOptions,
  PLAN_GATE_ID,
  promoteArchitectDrafts,
  type PromoteDraftsOptions,
  readArchitectDrafts,
  type RunArchitectOptions,
  runArchitectPlanner,
} from "../src/goal/architect.ts";
import { type FactoryEngineRunOptions, runManagedFactoryEngine } from "../src/goal/engines/factory.ts";
import { createGoalMeteredDriver } from "../src/goal/metered-driver.ts";
import { computeGroupHash, type EffectiveOutcomes, loadExecutionPlan, saveExecutionPlan } from "../src/goal/plan.ts";
import { initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { activeRepairOf, activeRepairToJson, GOAL_DB_VERSION, GoalStore, refreshIntentOf, refreshIntentToJson } from "../src/goal/store.ts";
import type { GoalActiveRepair, GoalGroupRecord, GoalGroupSpec, GoalOutcomeIntent, GoalRefreshIntent, GoalRunRecord, VerificationBinding } from "../src/goal/types.ts";
import { initInitiative, loadProject } from "../src/loader.ts";
import { resolveRoleModel } from "../src/models.ts";
import { pricedName } from "../src/spend/estimate.ts";
import { readSpend, recordCall } from "../src/spend/ledger.ts";
import { SpendLimitReached } from "../src/spend/limit.ts";
import { kindOf, type MeteredBrief } from "../src/spend/meter.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const GOAL = "g";
const RUN = "goal-g-run1";
const NEW_CHECKER = "checkers/new-check.ts";
const OLD_CHECKER = "checkers/old-check.ts";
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
const write = (rel: string, content: string, root = dir) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};
const commitAll = (message: string): string => {
  git(["add", "-A"]);
  git(["commit", "-qm", message]);
  return git(["rev-parse", "HEAD"]);
};
const goalFile = (name: string) => path.join(dir, ".sdd/goals", GOAL, name);

beforeAll(() => {
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-5a1-template-"));
  write("src/feature.ts", "export const answer = () => 0;\n");
  write(OLD_CHECKER, CHECKER);
  git(["init", "-q", "-b", "main"]);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-5a1-")));
  global = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-5a1-global-")));
  fs.cpSync(template, dir, { recursive: true });
  previousStateDir = process.env.SDD_GLOBAL_STATE_DIR;
  process.env.SDD_GLOBAL_STATE_DIR = global;
  baseSha = git(["rev-parse", "HEAD"]);
  store = new GoalStore(dir, loadProject(dir).config.project.id, GOAL);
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
const outcome = (over: Partial<GoalOutcomeIntent> = {}): GoalOutcomeIntent => ({ id: "OUT-1", description: "answer() returns 42", verification_kind: "test", min_tests_executed: 1, ...over });
const group = (over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({ id: "main", title: "Feature", engine: "direct-fix", objective: "Return 42", output_paths: ["src/feature.ts"], outcome_ids: ["OUT-1"], ...over });
const usage = (costUsd: number): WorkerResult["usage"] => ({ inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd, source: "cli", basis: "reported" });

/** Money the goal's database knows about and the spend ledger does not. */
function spentInDatabaseOnly(initiativeId: string, usd: number, groupId = "default"): void {
  store.recordEffectIntent({ effectId: `spent-${initiativeId}`, runId: RUN, planRevision: 1, groupId, initiativeId, stepId: "s", attempt: 1, inputDigest: "d", effectClass: "paid_llm", reservedUsd: usd });
  store.settleEffect(`spent-${initiativeId}`, "completed", usd);
}

describe("Version 3 of the goal's database", () => {
  const V3_COLUMNS: Record<string, string[]> = {
    goal_runs: ["explicit_budget_cap_usd", "pr_remote", "refresh_intent_json", "active_repair_json", "has_ever_had_plan", "post_merge_tree_sha"],
    approvals: ["binding_json"],
    plan_approvals: ["base_sha", "verification_plan_json"],
  };
  const V2_COLUMNS: Record<string, string[]> = {
    goal_runs: ["execution_plan_sha", "delivery_mode", "delivery_phase", "pr_provider", "pr_repo", "pr_id", "pr_url", "pr_head_sha", "merged_sha"],
    effects: ["initiative_id"],
    approvals: ["execution_plan_sha", "verified_base_sha"],
  };
  const inDatabase = <T>(work: (db: Database) => T): T => {
    const db = new Database(store.dbPath);
    try {
      return work(db);
    } finally {
      db.close();
    }
  };
  /** Takes away what later versions added, so the file is as that version left it. */
  const downgradeTo = (version: 1 | 2) => {
    store.close();
    inDatabase((db) => {
      const drop = (columns: Record<string, string[]>) => {
        for (const [table, names] of Object.entries(columns)) for (const name of names) db.exec(`ALTER TABLE ${table} DROP COLUMN ${name};`);
      };
      drop(V3_COLUMNS);
      if (version === 1) {
        drop(V2_COLUMNS);
        for (const table of ["goal_groups", "plan_approvals", "settled_findings"]) db.exec(`DROP TABLE ${table};`);
      }
      db.exec(`PRAGMA user_version = ${version};`);
    });
  };
  const reopen = () => (store = new GoalStore(dir, loadProject(dir).config.project.id, GOAL));

  for (const version of [1, 2] as const) {
    test(`a database of version ${version} is upgraded with its rows, once`, () => {
      store.upsertRun(runRecord({ candidateSha: "cand", spentUsd: 2.5, repairsUsed: 1 }));
      store.recordApproval({ goalId: GOAL, runId: RUN, gateId: "gate_6_promote", actor: "lead", candidateSha: "cand", planRevision: 1, specSha: "spec", verificationPlanSha: "vplan" });
      downgradeTo(version);
      reopen();
      expect(GOAL_DB_VERSION).toBe(10);
      expect(inDatabase((db) => db.query("PRAGMA user_version").get())).toEqual({ user_version: 10 });
      expect(store.getRun(GOAL)).toMatchObject({
        candidateSha: "cand", spentUsd: 2.5, repairsUsed: 1, explicitBudgetCapUsd: null, prRemote: null, refreshIntentJson: null, activeRepairJson: null, hasEverHadPlan: false, postMergeTreeSha: null,
      });
      expect(store.listApprovals(GOAL)).toMatchObject([{ candidateSha: "cand", bindingJson: null }]);

      // Interrupted after the columns were added: the same upgrade again does no harm
      store.close();
      inDatabase((db) => db.exec("PRAGMA user_version = 2;"));
      expect(reopen().getRun(GOAL)?.candidateSha).toBe("cand");
    });
  }

  test("a goal of version 2 that has a plan is known to have had one", () => {
    store.upsertRun(runRecord({ executionPlanSha: "eplan" }));
    downgradeTo(2);
    expect(reopen().getRun(GOAL)?.hasEverHadPlan).toBe(true);
  });

  test("the new fields survive a restart and callers that do not know them; null clears them", () => {
    const refresh: GoalRefreshIntent = { oldHeadSha: "h", targetBaseSha: "b", expectedMergeTreeSha: "t", createdAt: "now" };
    const repair: GoalActiveRepair = { repairOrdinal: 1, groupId: "__repair_1__", initiativeId: "i", groupHash: "x", baseSha: "b", failureText: "OUT-1 failed", allowedOutputPaths: ["src/a.ts"], createdAt: "now" };
    store.upsertRun(runRecord({ explicitBudgetCapUsd: 0, prRemote: "upstream", refreshIntentJson: refreshIntentToJson(refresh), activeRepairJson: activeRepairToJson(repair), postMergeTreeSha: "merged-tree" }));
    store.upsertRun(runRecord({ status: "ENVIRONMENT_FAILURE" }));
    store.close();
    const run = reopen().getRun(GOAL)!;
    expect(run).toMatchObject({ status: "ENVIRONMENT_FAILURE", explicitBudgetCapUsd: 0, prRemote: "upstream", postMergeTreeSha: "merged-tree" });
    expect(refreshIntentOf(run)).toEqual(refresh);
    expect(activeRepairOf(run)).toEqual(repair);

    const cleared = store.upsertRun({ ...run, refreshIntentJson: null, activeRepairJson: null });
    expect([refreshIntentOf(cleared), activeRepairOf(cleared), store.getRun(GOAL)?.activeRepairJson]).toEqual([null, null, null]);
    // Taken for "nothing was started", the refresh or repair would be counted again
    for (const broken of ["{", "{}", "[]", JSON.stringify({ ...repair, repairOrdinal: 0 })]) {
      expect(() => activeRepairOf({ activeRepairJson: broken })).toThrow(/started repair .* cannot be read/);
    }
    expect(() => refreshIntentOf({ refreshIntentJson: '{"oldHeadSha":"h"}' })).toThrow(/started base refresh/);
  });

  test("a goal that had a plan can never look like one that had none", () => {
    store.upsertRun(runRecord({ executionPlanSha: "eplan" }));
    store.upsertRun({ ...store.getRun(GOAL)!, executionPlanSha: null, hasEverHadPlan: false });
    expect(store.getRun(GOAL)).toMatchObject({ executionPlanSha: null, hasEverHadPlan: true });
    expect(store.upsertRun(runRecord({ runId: "another" })).hasEverHadPlan).toBe(true);
  });
});

describe("What an approval is bound to", () => {
  const candidate = { goalId: GOAL, runId: RUN, gateId: "gate_open_pr", candidateSha: "c", planRevision: 1, specSha: "spec", verificationPlanSha: "vplan" };
  const target = { provider: "github", repository: "org/product", targetBranch: "main", remote: "origin" };

  test("a pull request is approved to one place only", () => {
    const saved = store.recordApproval({ ...candidate, actor: "lead", bindingJson: JSON.stringify(target) });
    const { provider, repository, targetBranch, remote } = target;
    expect(store.hasCurrentApproval({ ...candidate, bindingJson: JSON.stringify({ remote, targetBranch, repository, provider }) })).toEqual(saved);
    for (const other of [{ repository: "evil/fork" }, { targetBranch: "release" }, { remote: "upstream" }, { provider: "gitlab" }]) {
      expect(store.hasCurrentApproval({ ...candidate, bindingJson: JSON.stringify({ ...target, ...other }) })).toBeNull();
    }
    expect(store.hasCurrentApproval(candidate)).toBeNull(); // Who does not say where does not get it either
    expect(store.hasCurrentApproval({ ...candidate, bindingJson: null })).toBeNull();
    expect(() => store.recordApproval({ ...candidate, actor: "lead", bindingJson: "origin" })).toThrow(/must be JSON/);
  });

  test("an approval that names no place does not count for one", () => {
    store.recordApproval({ ...candidate, actor: "lead" });
    expect(store.hasCurrentApproval(candidate)).not.toBeNull();
    expect(store.hasCurrentApproval({ ...candidate, bindingJson: JSON.stringify(target) })).toBeNull();
  });

  test("never counts in another run, or when the run is left out", () => {
    store.recordApproval({ ...candidate, actor: "lead" });
    expect(store.hasCurrentApproval({ ...candidate, runId: "another" })).toBeNull();
    const { runId: _left, ...without } = candidate;
    // @ts-expect-error The run is mandatory
    expect(store.hasCurrentApproval(without)).toBeNull();
  });

  test("a plan that was approved before is found by its hashes, whatever the revision", () => {
    store.upsertRun(runRecord());
    const plan = { goalId: GOAL, runId: RUN, planRevision: 1, specSha: "spec", verificationPlanSha: "vplan", executionPlanSha: "first", actor: "lead" };
    const first = store.recordPlanApproval({ ...plan, gateId: PLAN_GATE_ID });
    store.recordPlanApproval({ ...plan, gateId: PLAN_GATE_ID, planRevision: 2, executionPlanSha: "second" });
    store.recordPlanApproval({ ...plan, gateId: "gate_oss_adoption", planRevision: 3, executionPlanSha: "only-its-packages" });
    const query = { goalSpecSha: "spec", verificationPlanSha: "vplan", executionPlanSha: "first", baseSha };
    expect(store.findPlanApprovalByHashes(RUN, query)).toEqual(first);
    for (const other of [{ goalSpecSha: "x" }, { verificationPlanSha: "x" }, { executionPlanSha: "x" }, { baseSha: "x" }, { executionPlanSha: "only-its-packages" }]) {
      expect(store.findPlanApprovalByHashes(RUN, { ...query, ...other })).toBeNull();
    }
    expect(store.findPlanApprovalByHashes("another", query)).toBeNull();
  });
});

describe("Groups and what was settled in them", () => {
  const record: Omit<GoalGroupRecord, "updatedAt"> = { runId: RUN, planRevision: 1, groupId: "api", groupHash: "h", engine: "sdd-full", initiativeId: "init-api", status: "executing", baseSha: "b", headSha: "h", treeSha: "t", repairsUsed: 1 };
  const finding = { runId: RUN, goalId: GOAL, groupId: "api", initiativeId: "init-api", summary: "Close the file", filePath: "src/a.ts" };

  test("a group is completed with its findings or not at all", () => {
    store.upsertGroup(record);
    const broken = { ...finding, summary: null as unknown as string };
    expect(() => store.completeGroupWithFindings({ ...record, headSha: "new" }, [finding, broken])).toThrow(/NOT NULL/);
    expect([store.getGroup(RUN, 1, "api"), store.listSettledFindingsForRun(RUN)]).toMatchObject([{ status: "executing", headSha: "h" }, []]);
    expect(store.completeGroupWithFindings({ ...record, headSha: "new" }, [finding])).toMatchObject({ status: "completed", headSha: "new" });
    expect(store.getGroup(RUN, 1, "api")?.status).toBe("completed");
    expect(store.listSettledFindingsForRun(RUN)).toMatchObject([finding]);
  });

  test("findings recorded before a pause are not doubled when the group goes on, also under a new initiative", () => {
    store.upsertRun(runRecord());
    store.upsertGroup(record);
    const items = [{ summary: "Close the file", filePath: "src/a.ts" }, { summary: "Check the date" }];
    store.appendSettledFindings(RUN, "api", items);
    store.appendSettledFindings(RUN, "api", items);
    store.completeGroupWithFindings({ ...record, initiativeId: "init-api-2" }, [{ ...finding, initiativeId: "init-api-2" }]);
    store.appendSettledFindings(RUN, "ui", [items[0]]);
    expect(store.listSettledFindingsForRun(RUN).map((f) => [f.goalId, f.groupId, f.initiativeId, f.summary, f.filePath])).toEqual([
      [GOAL, "api", "init-api", "Close the file", "src/a.ts"],
      [GOAL, "api", "init-api", "Check the date", null],
      [GOAL, "ui", "goal-g", "Close the file", "src/a.ts"],
    ]);
    expect(() => store.appendSettledFindings("nobody", "api", items)).toThrow(/no run 'nobody'/);
  });
});

describe("The hash of a group", () => {
  const consumer = (...refs: string[]) => group({ id: "ui", depends_on: refs.map((ref) => ({ from: "api", reason: "artifact" as const, ref })) });

  test("changes with the artifact it uses, not with the order of a list", () => {
    const deps = { api: "hash-of-api" };
    const hash = computeGroupHash(consumer("src/client.ts"), deps);
    expect(computeGroupHash(consumer("src/server.ts"), deps)).not.toBe(hash);
    expect(computeGroupHash(consumer("src/client.ts", "src/server.ts"), deps)).not.toBe(hash);
    expect(computeGroupHash(consumer("a", "b"), deps)).toBe(computeGroupHash(consumer("b", "a", "b"), deps));
    expect(computeGroupHash(consumer("src/client.ts"), { api: "another" })).not.toBe(hash);
  });

  test("changes with what its own outcomes mean, not with who approved them or with other outcomes", () => {
    const binding: VerificationBinding = { outcome_id: "OUT-1", verification_kind: "test", argv: ["bun", "test"], pinned_checkers: [{ path: "a", blob_sha: "1" }] };
    const outcomes = (over: { intent?: Partial<GoalOutcomeIntent>; binding?: Partial<VerificationBinding>; other?: string } = {}): EffectiveOutcomes => ({
      "OUT-2": { intent: outcome({ id: "OUT-2", description: over.other ?? "Something else" }) },
      "OUT-1": { intent: outcome(over.intent), binding: { ...binding, ...over.binding } },
    });
    const hash = computeGroupHash(group(), {}, outcomes());
    for (const changed of [{ intent: { description: "answer() returns 43" } }, { intent: { min_tests_executed: 2 } }, { binding: { argv: ["true"] } }, { binding: { pinned_checkers: [{ path: "a", blob_sha: "2" }] } }]) {
      expect(computeGroupHash(group(), {}, outcomes(changed))).not.toBe(hash);
    }
    expect(computeGroupHash(group(), {}, outcomes({ other: "Something new", binding: { human_approved: true, approved_by: "lead", approved_at: "now" } }))).toBe(hash);
    expect(computeGroupHash(group(), {})).not.toBe(hash);
    expect(() => computeGroupHash(group({ outcome_ids: ["OUT-9"] }), {}, outcomes())).toThrow(/definition of outcome 'OUT-9'/);
  });
});

/** An Architect that proposes one group and one new checker. */
function architect(over: { checkers?: unknown[]; pins?: string[] } = {}): { driver: WorkerDriver; seen: WorkerBrief[] } {
  const seen: WorkerBrief[] = [];
  const answer = {
    executionPlan: { groups: [group()] },
    verificationBindings: [{ outcome_id: "OUT-1", verification_kind: "test", argv: [process.execPath, NEW_CHECKER], test_ids: ["feature.answer"], reporter: { kind: "json-summary", output_path: "report.json" }, pinned_checkers: over.pins ?? [NEW_CHECKER] }],
    checkers: over.checkers ?? [{ path: NEW_CHECKER, content: CHECKER }],
  };
  return {
    seen,
    driver: { id: "claude-cli", dispatch: async (brief) => (seen.push(brief), { ok: true, summary: "planned", rawOutput: `\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``, durationMs: 5, usage: usage(1) }) },
  };
}
const plan = (driver: WorkerDriver, over: Partial<RunArchitectOptions> = {}) => runArchitectPlanner({ rootDir: dir, goalId: GOAL, store, baseSha, baseBranch: "main", driver, ...over });
const promote = (over: Partial<PromoteDraftsOptions> = {}) => promoteArchitectDrafts({ rootDir: dir, goalId: GOAL, store, actor: "lead", ...over });
const initGoal = (maxCostUsd = 50) => initGoalScaffold(dir, { id: GOAL, title: "Return 42", goal: "answer() returns 42", outcomes: [outcome()], baseBranch: "main", maxCostUsd });

describe("Nothing outside the project gets to the Architect", () => {
  let secret: string;
  beforeEach(() => {
    initGoal();
    secret = path.join(global, "secret.md");
    fs.writeFileSync(secret, "TOP SECRET\n");
  });
  const linkTo = (rel: string, to: string) => {
    fs.rmSync(path.join(dir, rel), { recursive: true, force: true });
    fs.symlinkSync(to, path.join(dir, rel));
  };
  const refusedBeforeDispatch = async () => {
    const { driver, seen } = architect();
    await expect(plan(driver)).rejects.toThrow(/Refused symlink/);
    expect(seen).toHaveLength(0);
    expect(readArchitectDrafts(store)).toBeNull();
    expect(git(["worktree", "list"]).split("\n")).toHaveLength(1);
  };

  test("a constitution that is a symlink in the commit is refused, also when the folder has a real one", async () => {
    const real = fs.readFileSync(path.join(dir, ".sdd/constitution.md"), "utf8");
    linkTo(".sdd/constitution.md", secret);
    baseSha = commitAll("a link");
    fs.rmSync(path.join(dir, ".sdd/constitution.md"));
    write(".sdd/constitution.md", real);
    await refusedBeforeDispatch();
  });

  for (const file of [".sdd/constitution.md", `.sdd/goals/${GOAL}/goal.yaml`, `.sdd/goals/${GOAL}/verification_plan.yaml`, `.sdd/goals/${GOAL}/plan.yaml`]) {
    test(`${file} as a symlink in the person's folder is refused`, async () => {
      linkTo(file, secret);
      await refusedBeforeDispatch();
      expect(store.getRun(GOAL)).toBeNull(); // Refused before anything was started
    });
  }

  test("a goal folder behind a symlink is refused", async () => {
    fs.renameSync(goalFile(""), path.join(global, "goal"));
    linkTo(`.sdd/goals/${GOAL}`, path.join(global, "goal"));
    await refusedBeforeDispatch();
  });

  test("a reference input that is a symlink is refused, a link or a sentence is not", async () => {
    linkTo("notes.md", secret);
    baseSha = commitAll("notes");
    const specText = fs.readFileSync(goalFile("goal.yaml"), "utf8");
    const withInputs = (...inputs: string[]) => fs.writeFileSync(goalFile("goal.yaml"), `${specText}\ninputs: ${JSON.stringify(inputs)}\n`);
    withInputs("https://example.com/a", "../what the team said", "src/feature.ts", "notes.md");
    await refusedBeforeDispatch();
    withInputs("https://example.com/a", "../what the team said", "src/feature.ts");
    expect((await plan(architect().driver)).run.status).toBe("PLAN_GATE");
  });

  test("plan.yaml is not read through a symlink by a run either", () => {
    const { spec, specSha } = saveVerificationAndLoad();
    linkTo(`.sdd/goals/${GOAL}/plan.yaml`, secret);
    expect(() => loadExecutionPlan(dir, GOAL, spec, specSha, "v")).toThrow(/Refused symlink/);
    expect(() => saveExecutionPlan(dir, GOAL, {} as never, spec, specSha, "v")).toThrow(/Refused symlink/);
    expect(fs.readFileSync(secret, "utf8")).toBe("TOP SECRET\n");
  });

  test("an approval does not write through a symlink", async () => {
    await plan(architect().driver);
    linkTo(`.sdd/goals/${GOAL}/verification_plan.yaml`, secret);
    await expect(promote()).rejects.toThrow(/Refused symlink/);
    expect(fs.readFileSync(secret, "utf8")).toBe("TOP SECRET\n");
    expect(store.listPlanApprovals(GOAL)).toEqual([]);
  });
});

const oldCheckBinding = (over: Partial<VerificationBinding> = {}): VerificationBinding => ({
  outcome_id: "OUT-1", verification_kind: "test", argv: [process.execPath, OLD_CHECKER], test_ids: ["feature.answer"], reporter: { kind: "json-summary", output_path: "report.json" }, pinned_checkers: pinCheckerBlobs(dir, [OLD_CHECKER]), min_tests_executed: 1, ...over,
});
function saveVerificationAndLoad(over: Partial<VerificationBinding> = {}) {
  saveVerificationPlan(dir, GOAL, [oldCheckBinding(over)]);
  const { spec, specSha, verificationPlanSha } = loadGoalBundle(dir, GOAL);
  return { spec, specSha, verificationPlanSha: verificationPlanSha! };
}

describe("Installing the checkers of a draft", () => {
  beforeEach(() => void initGoal());

  test("a refusing commit hook leaves the drafts and approves nothing; approving again works", async () => {
    const { drafts } = await plan(architect().driver);
    const branch = path.join(global, "goal-branch");
    git(["worktree", "add", "-q", "-b", "goal/g", branch, baseSha]);
    const hook = path.join(dir, ".git/hooks/pre-commit");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\necho 'lint failed' >&2\nexit 1\n", { mode: 0o755 });
    const seenByInstaller: unknown[] = [];
    const installCheckers: PromoteDraftsOptions["installCheckers"] = (checkers) => {
      seenByInstaller.push([store.listPlanApprovals(GOAL).length, store.getRun(GOAL)?.status, fs.existsSync(goalFile("plan.yaml")), readArchitectDrafts(store) !== null]);
      for (const { relPath, content } of checkers) write(relPath, content, branch);
      git(["add", "-A"], branch);
      git(["commit", "-qm", "checkers"], branch);
    };

    const before = store.getRun(GOAL);
    await expect(promote({ installCheckers })).rejects.toThrow(/lint failed/);
    expect(readArchitectDrafts(store)).toEqual(drafts);
    expect([store.getRun(GOAL), store.listPlanApprovals(GOAL), fs.readdirSync(goalFile(""))]).toEqual([before, [], ["goal.yaml"]]);
    expect(before?.status).toBe("PLAN_GATE");

    fs.rmSync(hook);
    const promoted = await promote({ installCheckers });
    expect(seenByInstaller).toEqual([[0, "PLAN_GATE", false, true], [0, "PLAN_GATE", false, true]]);
    expect(git(["show", `goal/g:${NEW_CHECKER}`])).toBe(CHECKER.trim());
    expect(promoted.run).toMatchObject({ status: "PREFLIGHT", hasEverHadPlan: true });
    expect(store.listPlanApprovals(GOAL)).toMatchObject([{ id: promoted.approval.id, baseSha }]);
    expect(readArchitectDrafts(store)).toBeNull();
  });

  test("an installer that fails later, and a database that fails after it, leave the drafts as well", async () => {
    await plan(architect().driver);
    await expect(promote({ installCheckers: () => Promise.reject(new Error("no space")) })).rejects.toThrow("no space");
    let installed = 0;
    const real = store.recordPlanApproval;
    store.recordPlanApproval = () => {
      throw new Error("disk full");
    };
    await expect(promote({ installCheckers: () => void installed++ })).rejects.toThrow("disk full");
    store.recordPlanApproval = real;
    expect([installed, readArchitectDrafts(store) !== null, store.getRun(GOAL)?.status, fs.readdirSync(goalFile(""))]).toEqual([1, true, "PLAN_GATE", ["goal.yaml"]]);
    await promote({ installCheckers: () => void installed++ });
    expect(installed).toBe(2);
  });

  test("is not asked for when the plan is refused or has no new checker", async () => {
    await plan(architect({ checkers: [], pins: [OLD_CHECKER] }).driver);
    const installCheckers = () => {
      throw new Error("called");
    };
    await expect(promote({ installCheckers })).rejects.toThrow(/broken baseline/); // Its command runs a file that is not there
    expect(store.listPlanApprovals(GOAL)).toEqual([]);
  });
});

describe("The limit a person set", () => {
  test("is kept when the goal is planned again, whatever goal.yaml says", async () => {
    initGoal(50);
    expect((await plan(architect().driver, { maxCostUsd: 5 })).run).toMatchObject({ limitUsd: 5, explicitBudgetCapUsd: 5 });
    expect((await plan(architect().driver)).run).toMatchObject({ limitUsd: 5, explicitBudgetCapUsd: 5 });
    expect((await plan(architect().driver, { maxCostUsd: 80 })).run).toMatchObject({ limitUsd: 80, explicitBudgetCapUsd: 80 });
    expect(store.getRun(GOAL)).toMatchObject({ limitUsd: 80, explicitBudgetCapUsd: 80, hasEverHadPlan: true });
  });

  test("goal.yaml can lower the limit of a run that has started, not raise it", async () => {
    initGoal(20);
    expect((await plan(architect().driver)).run).toMatchObject({ limitUsd: 20, explicitBudgetCapUsd: null });
    store.upsertRun({ ...store.getRun(GOAL)!, limitUsd: 5 });
    expect((await plan(architect().driver)).run.limitUsd).toBe(5);
    store.upsertRun({ ...store.getRun(GOAL)!, limitUsd: 30 });
    expect((await plan(architect().driver)).run.limitUsd).toBe(20);
  });
});

describe("Approving a plan.yaml that a person wrote", () => {
  const approve = (over: Partial<ApprovePlanOptions> = {}) => approveManualExecutionPlan({ rootDir: dir, goalId: GOAL, store, actor: "lead", ...over });
  const writePlan = (objective = "Return 42", over: Partial<VerificationBinding> = {}) => {
    const { spec, specSha, verificationPlanSha } = saveVerificationAndLoad(over);
    saveExecutionPlan(dir, GOAL, { schema_version: 1, goal_id: GOAL, spec_sha: specSha, verification_plan_sha: verificationPlanSha, delivery_mode: "local_handoff", groups: [group({ objective })] }, spec, specSha, verificationPlanSha);
  };
  /** What `goal run` leaves behind when it stops at the gate. */
  const stoppedAtGate = () => store.upsertRun(runRecord({ specSha: "s", verificationPlanSha: null, status: "PLAN_GATE" }));
  beforeEach(() => void initGoal());

  test("checks it like a draft, records it, and leaves the files as they are", async () => {
    writePlan();
    await expect(approve()).rejects.toThrow(/no run yet/);
    stoppedAtGate();
    const files = () => ["plan.yaml", "verification_plan.yaml"].map((name) => fs.readFileSync(goalFile(name), "utf8"));
    const before = files();
    const approved = await approveExecutionPlan({ rootDir: dir, goalId: GOAL, store, actor: "lead" });
    expect(approved.baseline?.results).toMatchObject([{ outcomeId: "OUT-1", classification: "red_as_expected" }]);
    expect(files()).toEqual(before);
    const { verificationPlanSha, specSha } = loadGoalBundle(dir, GOAL);
    expect(store.getRun(GOAL)).toMatchObject({ status: "PREFLIGHT", planRevision: 1, specSha, verificationPlanSha, executionPlanSha: approved.approval.executionPlanSha, hasEverHadPlan: true });
    expect(store.findPlanApprovalByHashes(RUN, { goalSpecSha: specSha, verificationPlanSha: verificationPlanSha!, executionPlanSha: approved.approval.executionPlanSha, baseSha })).toEqual(approved.approval);
  });

  test("a check that is green already needs an acknowledgement, a broken one is refused", async () => {
    write("src/feature.ts", "export const answer = () => 42;\n");
    baseSha = commitAll("done already");
    writePlan();
    stoppedAtGate();
    await expect(approve()).rejects.toThrow(/already pass before the work.*--ack-baseline-pass/);
    expect(store.listPlanApprovals(GOAL)).toEqual([]);
    expect(store.getRun(GOAL)?.status).toBe("PLAN_GATE");
    expect((await approve({ ackBaselinePass: true })).approval.notes).toContain("OUT-1");
    writePlan("Return 42", { argv: ["sdd-no-such-program"] });
    await expect(approve({ ackBaselinePass: true })).rejects.toThrow(/broken baseline/);
  });

  test("a check that was approved cannot be dropped or replaced unnoticed", async () => {
    writePlan();
    stoppedAtGate();
    await approve();
    write("checkers/weaker.ts", `${CHECKER}// weaker\n`);
    const weaker = { argv: [process.execPath, "checkers/weaker.ts"], pinned_checkers: pinCheckerBlobs(dir, ["checkers/weaker.ts"]) };
    writePlan("Return 42", weaker);
    // As `goal run` does when it finds changed files: the run already has the new hash, which nobody approved
    store.upsertRun({ ...store.getRun(GOAL)!, verificationPlanSha: loadGoalBundle(dir, GOAL).verificationPlanSha, planRevision: 2, status: "PLAN_GATE" });
    await expect(approve()).rejects.toThrow(/OUT-1: checker 'checkers\/old-check\.ts'.*--allow-pin-update/);
    expect(store.listPlanApprovals(GOAL)).toHaveLength(1);
    const { run, verificationPlan } = await approve({ allowPinUpdate: true });
    expect(verificationPlan.bindings[0].pinned_checkers?.[0].path).toBe("checkers/weaker.ts");
    expect(run.status).toBe("PREFLIGHT");

    // Only the plan changes now: nothing to allow
    writePlan("Return 42, faster", weaker);
    expect((await approve()).run.executionPlanSha).not.toBe(run.executionPlanSha);
  });

  test("without an earlier approval the committed plan says what was pinned", async () => {
    writePlan();
    baseSha = commitAll("goal");
    stoppedAtGate();
    writePlan("Return 42", { test_ids: [] });
    await expect(approve()).rejects.toThrow(/OUT-1: test 'feature\.answer'/);
    await approve({ allowPinUpdate: true });
  });

  test("does not pass over a draft, and says what is missing", async () => {
    stoppedAtGate();
    await expect(approve()).rejects.toThrow(/no verification_plan\.yaml/);
    saveVerificationAndLoad();
    await expect(approve()).rejects.toThrow(/neither a drafted plan nor a plan\.yaml/);
    writePlan();
    await plan(architect().driver);
    await expect(approve()).rejects.toThrow(/has a drafted plan/);
    expect((await approveExecutionPlan({ rootDir: dir, goalId: GOAL, store, actor: "lead" })).checkers).toHaveLength(1);
    await expect(approve({ actor: " " })).rejects.toThrow(/needs the name/);
    store.upsertRun({ ...store.getRun(GOAL)!, deliveryPhase: "pr_open" });
    await expect(approve()).rejects.toThrow(/being delivered/);
  });
});

/** Enough calls that the expensive case costs exactly `usd`. */
function knownPrice(usd: number, driver: string, model: string, effort: string, role = "implementer", stage = "implementation"): void {
  for (let i = 0; i < 8; i++) {
    recordCall(dir, {
      source: "factory", project: loadProject(dir).config.project.id, initiative: "earlier", run: "r", stage, role, kind: kindOf(role, stage), loop: stage, attempt: 1, driver, model: pricedName(model), effort,
      input: 10, cache_write: 0, cache_write_hour: 0, cache_read: 0, output: 10, seconds: 5, usd, basis: "reported", outcome: "pass",
    });
  }
}

describe("createGoalMeteredDriver when the ledger and the database disagree", () => {
  const brief = (over: Partial<MeteredBrief> = {}): MeteredBrief => ({
    runId: RUN, role: "implementer", stage: "implementation", model: "claude-sonnet-5-5", effort: "medium", cwd: dir, workerPreamblePath: "w.md", pointers: [], objective: "x", timeoutMs: 60_000, ...over,
  });
  const caps: Array<number | undefined> = [];
  const paid: WorkerDriver = { id: "claude-cli", dispatch: async (b) => (caps.push(b.maxCostUsd), { ok: true, summary: "ok", durationMs: 5, usage: usage(b.maxCostUsd ?? 0) }) };
  const metered = (over: Partial<Parameters<typeof createGoalMeteredDriver>[0]> = {}) =>
    createGoalMeteredDriver({ driver: paid, store, runId: RUN, planRevision: 1, initiativeId: "init", limitUsd: 10, ledger: { rootDir: dir, project: loadProject(dir).config.project.id }, ...over });
  beforeEach(() => {
    caps.length = 0;
    knownPrice(0.5, "claude-cli", "claude-sonnet-5-5", "medium");
  });

  test("a try that had to wait gets only what others left in the meantime, or does not start", async () => {
    const others = (usd: number) => (attempt: WorkerDriver): WorkerDriver => ({
      id: attempt.id,
      dispatch: async (b) => {
        await Promise.resolve(); // The limit has answered by now; the try is not in the database yet
        spentInDatabaseOnly(`other-${usd}`, usd, "other");
        return attempt.dispatch(b);
      },
    });
    await metered({ withRetries: others(9.4) }).dispatch(brief());
    expect(caps).toEqual([0.6]);
    expect(store.totalCommittedSpendUsd(RUN)).toBe(10);

    await expect(metered({ limitUsd: 20, withRetries: others(10) }).dispatch(brief())).rejects.toBeInstanceOf(SpendLimitReached);
    expect(caps).toHaveLength(1);
    expect(store.totalCommittedSpendUsd(RUN)).toBe(20);
    expect(store.listEffects(RUN).at(-1)).toMatchObject({ status: "failed", settledUsd: 0, reservedUsd: 0, metadata: { neverStarted: true } });
  });

  test("a lower limit of the caller stays in force, also when it says no", async () => {
    await metered().dispatch(brief({ maxCostUsd: 2 }));
    await metered({ limitUsd: null }).dispatch(brief({ onAttemptStart: () => 1 }));
    expect(caps).toEqual([2, 1]);
    const refuse = () => {
      throw new SpendLimitReached("the caller has no more");
    };
    await expect(metered({ limitUsd: 50 }).dispatch(brief({ onAttemptStart: refuse }))).rejects.toThrow("the caller has no more");
    expect(caps).toHaveLength(2);
  });
});

describe("sdd-full", () => {
  const INITIATIVE = "goal-g-main-abc123";
  let calls: WorkerBrief[];

  /** An initiative that is ready to be implemented, in the goal's worktree. */
  function readyToBuild(maxTaskRepairs = 2): FactoryEngineRunOptions {
    initInitiative(dir, { id: INITIATIVE, title: "Return 42" });
    const { context, contextPath } = loadProject(dir, { initiativeId: INITIATIVE });
    Object.assign(context.stage, { current: "implementation", status: "in_progress" });
    for (const gate of ["gate_1_discovery", "gate_2_requirements", "gate_3_spec", "gate_4_plan"] as const) context.gates[gate] = { mode: "auto", status: "approved" };
    context.gates.gate_5_review = { mode: "auto", status: "pending" };
    context.gates.gate_6_promote = { mode: "human", status: "pending" };
    for (const check of ["explainer", "interviewer", "spec", "planner"]) context.checks[check] = { status: "pass", ran_at: new Date().toISOString() };
    context.tasks = [{ id: "T-01", title: "Return 42", slice_type: "vertical_slice", seam: "feature", status: "ready", blocked_by: [], output_paths: ["src/feature.ts"], acceptance_criteria: ["42"], spec_refs: ["REQ-01"] }];
    persistContext(dir, context, contextPath);
    baseSha = commitAll("ready");
    store.upsertRun(runRecord({ worktreeDir: dir, branchName: "main" }));
    calls = [];
    return {
      workDir: dir, goalRunId: RUN, initiativeId: INITIATIVE, groupId: "main", planRevision: 1, store, driverId: "mock", cumulativeLimitUsd: 10,
      spec: { schema_version: 1, id: GOAL, title: "Return 42", goal: "answer() returns 42", expected_outcomes: [outcome()], policy: { max_task_repairs: maxTaskRepairs } },
      plan: { schema_version: 1, goal_id: GOAL, spec_sha: "spec", bindings: [] },
      governor: new ResourceGovernor({ stateDir: path.join(global, "governor"), minAvailableMemoryBytes: 0, minFreeDiskBytes: 0 }),
      mockHandler: (brief) => (calls.push(brief), work(brief)),
    };
  }
  let round = 0;
  const work = (brief: WorkerBrief): WorkerResult => {
    if (brief.role === "implementer") write("src/feature.ts", `export const answer = () => ${++round};\n`, brief.cwd);
    return { ok: true, summary: "PASS", durationMs: 1, issues: [] };
  };
  const blocks = (brief: WorkerBrief): WorkerResult => ({
    ok: false, summary: "blocked", durationMs: 1, failureKind: "defect",
    issues: [{ id: "CR-1", axis: "standards", severity: "blocking", status: "open", description: `Return a constant, not ${brief.taskId}`, evidence: "src/feature.ts" }],
  });

  const priceOf = (usd: number, role: string, driver: "claude-cli" | "codex-cli", stage: string) => {
    const { model, effort } = resolveRoleModel(loadProject(dir), role, driver, {});
    knownPrice(usd, driver, model, effort, role, stage);
  };

  test("stops at $10 when the ledger misses the $8 that the database has", async () => {
    const opts = readyToBuild();
    priceOf(0.5, "implementer", "claude-cli", "implementation");
    priceOf(0.5, "code_reviewer", "codex-cli", "pre_merge_review:implementation");
    spentInDatabaseOnly(INITIATIVE, 8, "main");
    expect(readSpend(dir).some((r) => r.initiative === INITIATIVE)).toBe(false);

    const caps: Array<number | undefined> = [];
    const implementer: WorkerDriver = {
      id: "claude-cli",
      dispatch: async (brief) => {
        caps.push(brief.maxCostUsd);
        return { ...work(brief), usage: usage(brief.maxCostUsd ?? 3) }; // Uses all it may, or $3 when nobody tells it
      },
    };
    const reviewer: WorkerDriver = { id: "codex-cli", dispatch: async (brief) => (caps.push(brief.maxCostUsd), { ...work(brief), usage: usage(brief.maxCostUsd ?? 3) }) };
    const result = await runManagedFactoryEngine({ ...opts, roleDriverInstances: { implementer, code_reviewer: reviewer } });

    expect(caps).toEqual([1.8]); // Not $9; and the reviewer cannot be paid from the 20 cents that are left
    expect(result).toMatchObject({ status: "BUDGET_EXCEEDED", problemCode: "budget" });
    expect(store.totalCommittedSpendUsd(RUN)).toBeLessThanOrEqual(10);
    expect(result.spentUsd).toBe(store.totalCommittedSpendUsd(RUN));
    // One row in the ledger for each call, not one from each meter
    const effects = store.listEffects(RUN).filter((e) => e.settledUsd > 0 && !e.effectId.startsWith("spent-"));
    expect(readSpend(dir).filter((r) => r.initiative === INITIATIVE).map((r) => r.attemptId)).toEqual(effects.map((e) => e.effectId));
    expect(effects[0]).toMatchObject({ groupId: "main", initiativeId: INITIATIVE, stepId: "implementation:T-01", metadata: { driver: "claude-cli" } });
  }, 60_000);

  test("does not start a paid call that what is left cannot cover", async () => {
    const opts = readyToBuild();
    priceOf(3, "implementer", "claude-cli", "implementation");
    spentInDatabaseOnly(INITIATIVE, 8, "main");
    let started = 0;
    const implementer: WorkerDriver = { id: "claude-cli", dispatch: async (brief) => (started++, work(brief)) };
    const reviewer: WorkerDriver = { id: "codex-cli", dispatch: async (brief) => work(brief) };
    expect(await runManagedFactoryEngine({ ...opts, roleDriverInstances: { implementer, code_reviewer: reviewer } })).toMatchObject({ status: "BUDGET_EXCEEDED", spentUsd: 8 });
    expect(started).toBe(0);
  }, 60_000);

  test("a group's repairs are counted with the group and go on where they stopped", async () => {
    const opts = readyToBuild(2);
    const record: Omit<GoalGroupRecord, "updatedAt"> = { runId: RUN, planRevision: 1, groupId: "main", groupHash: "h", engine: "sdd-full", initiativeId: INITIATIVE, status: "executing", baseSha, headSha: baseSha, treeSha: null, repairsUsed: 1 };
    store.upsertGroup(record);
    store.upsertRun({ ...store.getRun(GOAL)!, repairsUsed: 7 }); // Of other groups; it must neither count here nor change
    const consumed: number[] = [];
    const resume = () =>
      runManagedFactoryEngine({
        ...opts,
        mockHandler: (brief) => (calls.push(brief), brief.role === "code_reviewer" ? blocks(brief) : work(brief)),
        initialRepairsUsed: store.getGroup(RUN, 1, "main")!.repairsUsed,
        onRepairConsumed: (repairsUsed) => {
          // Written down before the repair starts
          consumed.push(repairsUsed, calls.filter((c) => c.role === "implementer").length);
          store.upsertGroup({ ...record, repairsUsed });
        },
      });
    expect(await resume()).toMatchObject({ status: "BLOCKED", repairsUsed: 2 });
    expect(consumed).toEqual([2, 1]);
    expect(calls.filter((c) => c.role === "implementer")).toHaveLength(2);

    git(["add", "-A"]);
    git(["commit", "-q", "--allow-empty", "-m", "paused"]);
    expect(await resume()).toMatchObject({ repairsUsed: 2 });
    expect(consumed).toHaveLength(2); // No repair is left, in this run or a later one
    expect(store.getGroup(RUN, 1, "main")?.repairsUsed).toBe(2);
    expect(store.getRun(GOAL)?.repairsUsed).toBe(7);
  }, 90_000);

  test("hands over a settled finding when it is merged, before the group is finished", async () => {
    const opts = readyToBuild(2);
    let reviews = 0;
    const seen: Array<{ findings: unknown; later: number }> = [];
    const result = await runManagedFactoryEngine({
      ...opts,
      mockHandler: (brief) => (calls.push(brief), brief.role === "code_reviewer" && ++reviews === 1 ? blocks(brief) : work(brief)),
      onSettledBlockingFindings: (findings) => {
        store.appendSettledFindings(RUN, "main", findings);
        seen.push({ findings, later: calls.length });
      },
    });
    expect(result).toMatchObject({ status: "READY_FOR_VERIFICATION", repairsUsed: 1 });
    expect(store.getRun(GOAL)?.repairsUsed).toBe(1); // Without a callback it is kept with the run, as before
    expect(seen[0].findings).toEqual([{ summary: "Return a constant, not T-01", filePath: "src/feature.ts", preventableAt: "skill", rootCauseCategory: "runtime", rootCauseFingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) }]);
    expect(calls.length).toBeGreaterThan(seen[0].later); // Stage 5 still had work to do
    expect(store.listSettledFindingsForRun(RUN)).toMatchObject([{ groupId: "main", summary: "Return a constant, not T-01" }]);
  }, 60_000);
});
