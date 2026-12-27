import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findFlagProblems, readGoalFlags } from "../src/cli-flags.ts";
import type { WorkerDriver } from "../src/factory/types.ts";
import { runArchitectPlanner } from "../src/goal/architect.ts";
import {
  type DeliveryRunCmd, discoverGroupPrsByBranch, isCommitReachableFrom, observeGroupPr, openGroupPr, resolveDeliveryBase, retargetGroupPr,
} from "../src/goal/delivery.ts";
import {
  computeExecutionPlanSha, loadExecutionPlan, type ModeAGroupState, resolveModeAGroupExecutionBase, resolveModeAGroupTarget, saveExecutionPlan, validateExecutionPlan,
} from "../src/goal/plan.ts";
import { initGoalScaffold } from "../src/goal/spec.ts";
import {
  buildGroupPrApprovalBinding, deliveryManifestOf, GOAL_DB_VERSION, GoalStore, type GroupPrApprovalBinding, groupMergeEvidenceOf, groupMergeEvidenceToJson,
  groupPublicationIntentOf, groupPublicationIntentToJson, groupRefreshIntentOf, groupRefreshIntentToJson, groupRetargetIntentOf, groupRetargetIntentToJson,
  pendingCombinationToJson, postMergeEvidenceOf, resolveGoalDbPath, supersededPrIdsOf, supersededPrIdsToJson,
} from "../src/goal/store.ts";
import type {
  GoalDeliveryManifest, GoalGroupDependency, GoalGroupDeliveryFields, GoalGroupRecord, GoalGroupSpec, GoalRunRecord, GoalSpec, GroupMergeEvidence,
  GroupPublicationIntent, GroupRefreshIntent, GroupRetargetIntent, PostMergeEvidence,
} from "../src/goal/types.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const RUN = "goal-g-run1";
const NOW = "2026-12-01T00:00:00.000Z";
const DELIVERY_COLUMNS = [
  "delivery_phase", "delivery_attempt", "delivery_branch_name", "delivery_worktree_dir", "candidate_sha", "candidate_tree_sha", "verified_base_sha",
  "stack_parent_group_id", "stack_parent_head_sha", "pr_id", "pr_url", "pr_head_sha", "pr_base_branch", "pr_base_sha", "merged_sha", "merge_evidence_json",
  "superseded_pr_ids_json", "publication_intent_json", "refresh_intent_json", "retarget_intent_json", "base_refreshes_used", "delivery_problem_code",
  "delivery_problem_detail",
];
const NO_DELIVERY: Required<GoalGroupDeliveryFields> = {
  deliveryPhase: "none", deliveryAttempt: 0, deliveryBranchName: null, deliveryWorktreeDir: null, candidateSha: null, candidateTreeSha: null, verifiedBaseSha: null,
  stackParentGroupId: null, stackParentHeadSha: null, prId: null, prUrl: null, prHeadSha: null, prBaseBranch: null, prBaseSha: null, mergedSha: null,
  mergeEvidenceJson: null, supersededPrIdsJson: null, publicationIntentJson: null, refreshIntentJson: null, retargetIntentJson: null, baseRefreshesUsed: 0,
  deliveryProblemCode: null, deliveryProblemDetail: null,
};
const DELIVERED: Required<GoalGroupDeliveryFields> = {
  deliveryPhase: "pr_open", deliveryAttempt: 2, deliveryBranchName: "goal/g/a", deliveryWorktreeDir: "/wt/a", candidateSha: "cand", candidateTreeSha: "cand-tree", verifiedBaseSha: "vbase",
  stackParentGroupId: "z", stackParentHeadSha: "z-head", prId: "5", prUrl: "https://github.com/o/r/pull/5", prHeadSha: "cand", prBaseBranch: "goal/g/z", prBaseSha: "z-head", mergedSha: "m",
  mergeEvidenceJson: "{}", supersededPrIdsJson: '["4"]', publicationIntentJson: "{}", refreshIntentJson: "{}", retargetIntentJson: "{}", baseRefreshesUsed: 1,
  deliveryProblemCode: "environment", deliveryProblemDetail: "offline",
};

let sandbox: string;
let dir: string;
let store: GoalStore;
const stateBefore = process.env.SDD_GLOBAL_STATE_DIR;

const git = (cwd: string, ...args: string[]): string => {
  const proc = runCommand(["git", "-c", "user.name=t", "-c", "user.email=t@local", ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
};
const commit = (cwd: string): string => {
  git(cwd, "commit", "-q", "--allow-empty", "-m", "change");
  return git(cwd, "rev-parse", "HEAD");
};
const open = () => (store = new GoalStore(dir, "p", "g", () => new Date(NOW)));
const inDatabase = <T>(work: (db: Database) => T): T => {
  const db = new Database(resolveGoalDbPath(dir, "p", "g"));
  try {
    return work(db);
  } finally {
    db.close();
  }
};
const columnsOf = (table: string) => inDatabase((db) => (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
const versionOf = () => inDatabase((db) => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version);
const indexes = () => inDatabase((db) => (db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name").all() as Array<{ name: string }>).map((i) => i.name));

beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b-slice3-")));
  dir = path.join(sandbox, "project");
  process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  commit(dir);
  open();
});
afterEach(() => {
  store.close();
  if (stateBefore === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = stateBefore;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const run = (over: Partial<GoalRunRecord> = {}): GoalRunRecord => ({
  goalId: "g", runId: RUN, specSha: "spec", verificationPlanSha: "vplan", planRevision: 1, baseBranch: "main", baseSha: "base", candidateSha: null, candidateTreeSha: null,
  verifiedBaseSha: null, initiativeId: "goal-g", worktreeDir: null, branchName: null, status: "EXECUTING", repairsUsed: 0, baseRefreshesUsed: 0, spentUsd: 0, limitUsd: 10,
  problemCode: null, problemDetail: null, createdAt: NOW, updatedAt: NOW, ...over,
});
const group = (over: Partial<GoalGroupRecord> = {}): Omit<GoalGroupRecord, "updatedAt"> => ({
  runId: RUN, planRevision: 1, groupId: "a", groupHash: "h", engine: "direct-fix", initiativeId: "init-a", status: "executing", baseSha: "b", headSha: null, treeSha: null, repairsUsed: 0, ...over,
});
const manifest = (over: Partial<GoalDeliveryManifest> = {}): GoalDeliveryManifest => ({
  planRevision: 1, specSha: "spec", verificationPlanSha: "vplan", executionPlanSha: "eplan", deliveryMode: "mode_a_prs", provider: "github", repository: "github.com/o/r", remote: "origin",
  baseBranch: "main", requiredGroupIds: ["a", "b"], wholeGoalOutcomeIds: ["OUT-3"], frozenAt: NOW,
  groups: [{ id: "a", groupHash: "ha", outcomeIds: ["OUT-1"], dependsOn: [] }, { id: "b", groupHash: "hb", outcomeIds: ["OUT-2"], dependsOn: [{ from: "a", reason: "artifact", ref: "src/a.ts" }] }],
  ...over,
});

// --- The database ---------------------------------------------------------------------------------------------------

describe("Version 7 of the goal's database", () => {
  /** Takes the file back to version 6, as that version left it. */
  const downgrade = () => {
    store.close();
    inDatabase((db) => {
      db.exec("DROP INDEX idx_group_delivery; DROP INDEX idx_group_approvals;");
      for (const name of DELIVERY_COLUMNS) db.exec(`ALTER TABLE goal_groups DROP COLUMN ${name};`);
      db.exec("ALTER TABLE goal_runs DROP COLUMN delivery_manifest_json; ALTER TABLE goal_runs DROP COLUMN post_merge_evidence_json; ALTER TABLE approvals DROP COLUMN group_id; PRAGMA user_version = 6;");
    });
  };
  const expectAllColumns = () => {
    expect([GOAL_DB_VERSION, versionOf()]).toEqual([10, 10]);
    for (const name of DELIVERY_COLUMNS) expect(columnsOf("goal_groups").filter((c) => c === name)).toHaveLength(1);
    expect(columnsOf("goal_runs")).toEqual(expect.arrayContaining(["delivery_manifest_json", "post_merge_evidence_json"]));
    expect(columnsOf("approvals")).toContain("group_id");
    expect(indexes()).toEqual(["idx_delivery_history_run_status", "idx_evidence_active_cluster", "idx_friction_goal_kind", "idx_group_approvals", "idx_group_delivery", "idx_observer_run", "idx_steering_run"]);
  };

  test("a new database has all of it", expectAllColumns);

  test("version 6 is upgraded with its rows, also when it is done twice, and approvals from before are about the whole goal", () => {
    store.upsertRun(run({ candidateSha: "cand" }));
    store.upsertGroup(group({ status: "completed", repairsUsed: 1 }));
    const approval = { goalId: "g", runId: RUN, gateId: "gate", candidateSha: "cand", planRevision: 1, specSha: "spec", verificationPlanSha: "vplan" };
    store.recordApproval({ ...approval, actor: "lead" });
    downgrade();
    for (let time = 0; time < 2; time++) {
      open();
      expectAllColumns();
      expect(store.getRun("g")).toMatchObject({ candidateSha: "cand", deliveryManifestJson: null, postMergeEvidenceJson: null });
      expect(store.listGroups(RUN)).toMatchObject([{ groupId: "a", status: "completed", repairsUsed: 1, ...NO_DELIVERY }]);
      expect(store.hasCurrentApproval(approval)).toMatchObject({ actor: "lead", groupId: null });
      expect(store.hasCurrentApproval({ ...approval, groupId: "a" })).toBeNull();
      store.close();
      inDatabase((db) => db.exec("PRAGMA user_version = 6;")); // Interrupted before the version was written
    }
    open();
  });

  test("version 0, the tables of Phase 1, is upgraded with its rows", () => {
    store.close();
    fs.rmSync(path.dirname(store.dbPath), { recursive: true });
    resolveGoalDbPath(dir, "p", "g");
    inDatabase((db) => db.exec(`
      CREATE TABLE goal_runs (
        goal_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, spec_sha TEXT NOT NULL, verification_plan_sha TEXT, plan_revision INTEGER NOT NULL DEFAULT 1, base_branch TEXT NOT NULL, base_sha TEXT NOT NULL,
        candidate_sha TEXT, candidate_tree_sha TEXT, verified_base_sha TEXT, initiative_id TEXT NOT NULL, worktree_dir TEXT, branch_name TEXT, status TEXT NOT NULL, repairs_used INTEGER NOT NULL DEFAULT 0,
        base_refreshes_used INTEGER NOT NULL DEFAULT 0, spent_usd REAL NOT NULL DEFAULT 0, limit_usd REAL, problem_code TEXT, problem_detail TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO goal_runs (goal_id, run_id, spec_sha, base_branch, base_sha, initiative_id, status, spent_usd, created_at, updated_at) VALUES ('g', '${RUN}', 'spec', 'main', 'base', 'i', 'EXECUTING', 2.5, '${NOW}', '${NOW}');
    `));
    expect(versionOf()).toBe(0);
    open();
    expectAllColumns();
    expect(store.getRun("g")).toMatchObject({ spentUsd: 2.5, deliveryMode: "local_handoff", deliveryPhase: "none", deliveryManifestJson: null });
  });

  test("the number alone is not believed: a missing column is added, and an owed combined test is still noticed", () => {
    store.upsertRun(run());
    store.upsertGroup(group({ status: "completed", integratedSha: "m1" }));
    store.close();
    inDatabase((db) => db.exec("ALTER TABLE goal_groups DROP COLUMN delivery_problem_detail; ALTER TABLE goal_runs DROP COLUMN post_merge_evidence_json; ALTER TABLE settled_findings DROP COLUMN integrated_sha;"));
    expect(versionOf()).toBe(10);
    open();
    expectAllColumns();
    expect(columnsOf("settled_findings")).toContain("integrated_sha");
    expect(JSON.parse(store.getRun("g")!.pendingCombinationJson!)).toMatchObject({ groupIds: ["a"], migratedNeedsCheck: true });
  });

  test("a database that is up to date opens while another process writes", () => {
    const writer = new Database(store.dbPath);
    try {
      writer.exec("BEGIN IMMEDIATE;");
      const started = performance.now();
      new GoalStore(dir, "p", "g").close();
      expect(performance.now() - started).toBeLessThan(2_000);
      writer.exec("ROLLBACK;");
    } finally {
      writer.close();
    }
  });
});

describe("The delivery of a group", () => {
  test("callers that do not know it leave every field as it is; named fields are written and null clears them", () => {
    expect(store.upsertGroup(group())).toMatchObject(NO_DELIVERY);
    expect(store.upsertGroup(group(DELIVERED))).toMatchObject(DELIVERED);
    const saved = store.upsertGroup(group({ status: "completed", headSha: "h1", repairsUsed: 1 })); // As `saveProgress` of an engine does
    expect(saved).toMatchObject({ ...DELIVERED, status: "completed", headSha: "h1", repairsUsed: 1 });
    expect(store.getGroup(RUN, 1, "a")).toEqual(saved);
    store.completeIntegratedGroup(group({ headSha: "h1" }), "merged-in");
    store.advanceGroupHead({ runId: RUN, planRevision: 1, groupId: "a" }, "h1", "h2");
    expect(store.getGroup(RUN, 1, "a")).toMatchObject({ ...DELIVERED, headSha: "h2" });
    expect(store.upsertGroup(group({ prId: null, deliveryPhase: "verified_ready" }))).toMatchObject({ ...DELIVERED, prId: null, deliveryPhase: "verified_ready" });
  });

  test("a group that goes on under another revision keeps its pull request, and nothing an earlier try left there", () => {
    store.upsertRun(run());
    store.upsertGroup(group({ prId: "5", deliveryPhase: "pr_open" }));
    store.upsertGroup(group({ planRevision: 2, prId: "9", mergedSha: "stale" }));
    expect(store.adoptGroupToRevision({ runId: RUN, fromRevision: 1, toRevision: 2, group: group() })).toMatchObject({ ...NO_DELIVERY, planRevision: 2, prId: "5", deliveryPhase: "pr_open" });
    store.upsertGroup(group({ groupId: "b", planRevision: 2, ...DELIVERED }));
    expect(store.adoptGroupToRevision({ runId: RUN, fromRevision: 1, toRevision: 2, group: group({ groupId: "b" }) })).toMatchObject(NO_DELIVERY);
  });

  test("updateGroupDelivery writes only what is named, and nothing when the group is not as expected", () => {
    store.upsertGroup(group({ status: "completed", headSha: "h1" }));
    const update = (...args: [GoalGroupDeliveryFields, Parameters<GoalStore["updateGroupDelivery"]>[4]?]) => store.updateGroupDelivery(RUN, 1, "a", ...args);
    expect(update({ deliveryPhase: "verifying", deliveryAttempt: 1 }, { deliveryPhase: "none", deliveryAttempt: 0, candidateSha: null })).toBe(true);
    expect(update({ deliveryPhase: "verified_ready", candidateSha: "cand" }, { deliveryPhase: "verifying" })).toBe(true);
    const before = store.getGroup(RUN, 1, "a")!;
    expect(before).toMatchObject({ ...NO_DELIVERY, status: "completed", headSha: "h1", deliveryPhase: "verified_ready", deliveryAttempt: 1, candidateSha: "cand" });

    for (const expected of [{ deliveryPhase: "verifying" }, { deliveryAttempt: 2 }, { candidateSha: "other" }, { candidateSha: null }, { deliveryPhase: "verified_ready", candidateSha: "other" }] as const) {
      expect(update({ deliveryPhase: "publishing", prId: "5" }, expected)).toBe(false);
    }
    expect(store.getGroup(RUN, 1, "a")).toEqual(before);
    expect(store.updateGroupDelivery(RUN, 1, "nobody", { prId: "5" })).toBe(false);
    expect(store.updateGroupDelivery(RUN, 2, "a", { prId: "5" })).toBe(false);
    expect(update(DELIVERED)).toBe(true);
    expect(store.getGroup(RUN, 1, "a")).toMatchObject({ ...DELIVERED, status: "completed", headSha: "h1" });
    expect(update({ prId: null })).toBe(true);
    expect(store.getGroup(RUN, 1, "a")).toMatchObject({ ...DELIVERED, prId: null });
  });

  test("intents and evidence are read back as they were written, and something unreadable is an error", () => {
    const publication: GroupPublicationIntent = {
      attempt: 1, deliveryBranchName: "goal/g/a", candidateSha: "c", candidateTreeSha: "t", verifiedBaseSha: "b", targetBranch: "main", stackParentGroupId: null, stackParentHeadSha: null,
      draft: false, provider: "github", repository: "github.com/o/r", remote: "origin", approvalId: "7", createdAt: NOW,
    };
    const refresh: GroupRefreshIntent = { attempt: 1, oldCandidateSha: "c", oldVerifiedBaseSha: "b", newBaseSha: "n", expectedTreeSha: "t", parentMergedSha: "m", createdAt: NOW };
    const retarget: GroupRetargetIntent = {
      attempt: 1, prId: "5", provider: "gitlab", repository: "gitlab.com/o/r", remote: "origin", oldTargetBranch: "goal/g/z", newTargetBranch: "main", oldHeadSha: "c", newHeadSha: "d", newBaseSha: "n",
      parentMergedSha: null, approvalId: "8", stage: "head_pushed", updatedAt: NOW,
    };
    const merge: GroupMergeEvidence = {
      prId: "5", prUrl: "u", provider: "github", repository: "github.com/o/r", targetBranch: "main", sourceBranch: "goal/g/a", headSha: "c", mergeCommitSha: null, squashCommitSha: "s", verifiedMergeSha: "s", observedAt: NOW,
    };
    const saved = store.upsertGroup(group({
      publicationIntentJson: groupPublicationIntentToJson(publication), refreshIntentJson: groupRefreshIntentToJson(refresh), retargetIntentJson: groupRetargetIntentToJson(retarget),
      mergeEvidenceJson: groupMergeEvidenceToJson(merge), supersededPrIdsJson: supersededPrIdsToJson(["3", "4"]),
    }));
    expect([groupPublicationIntentOf(saved), groupRefreshIntentOf(saved), groupRetargetIntentOf(saved), groupMergeEvidenceOf(saved), supersededPrIdsOf(saved)]).toEqual([publication, refresh, retarget, merge, ["3", "4"]]);
    const none = store.upsertGroup(group({ groupId: "b" }));
    expect([groupPublicationIntentOf(none), groupRefreshIntentOf(none), groupRetargetIntentOf(none), groupMergeEvidenceOf(none), supersededPrIdsOf(none)]).toEqual([null, null, null, null, []]);
    for (const broken of ["{", "{}", "[1]"]) {
      expect(() => groupPublicationIntentOf({ publicationIntentJson: broken })).toThrow(/started publication of a group .* cannot be read/);
      expect(() => groupRefreshIntentOf({ refreshIntentJson: broken })).toThrow(/cannot be read/);
      expect(() => groupRetargetIntentOf({ retargetIntentJson: broken })).toThrow(/cannot be read/);
      expect(() => groupMergeEvidenceOf({ mergeEvidenceJson: broken })).toThrow(/cannot be read/);
      expect(() => supersededPrIdsOf({ supersededPrIdsJson: broken })).toThrow(/cannot be read/);
      expect(() => deliveryManifestOf({ deliveryManifestJson: broken })).toThrow(/cannot be read/);
      expect(() => postMergeEvidenceOf({ postMergeEvidenceJson: broken })).toThrow(/cannot be read/);
    }
    expect(() => groupRetargetIntentOf({ retargetIntentJson: JSON.stringify({ ...retarget, stage: "done" }) })).toThrow(/cannot be read/);
  });
});

describe("The delivery of the whole goal", () => {
  test("a manifest is frozen once: the same again returns it, another one is refused, and an older copy of the run does not clear it", () => {
    const stale = store.upsertRun(run());
    expect(store.freezeDeliveryManifest(RUN, manifest())).toEqual(manifest());
    expect(store.freezeDeliveryManifest(RUN, manifest({ frozenAt: "2026-12-02T00:00:00.000Z" }))).toEqual(manifest());
    for (const other of [{ baseBranch: "dev" }, { repository: "github.com/o/other" }, { requiredGroupIds: ["a"] }, { groups: [] }, { planRevision: 2 }]) {
      expect(() => store.freezeDeliveryManifest(RUN, manifest(other))).toThrow(/frozen at .* cannot change/);
    }
    expect(stale.deliveryManifestJson).toBeNull();
    store.upsertRun({ ...stale, deliveryPhase: "groups_active" });
    expect(store.getRun("g")!.deliveryPhase).toBe("groups_active");
    expect(deliveryManifestOf(store.getRun("g")!)).toEqual(manifest());
    expect(() => store.freezeDeliveryManifest("no-run", manifest())).toThrow(/no run 'no-run'/);
    expect(store.upsertRun(run({ runId: "another" })).deliveryManifestJson).toBeNull();
  });

  test("the checkpoint after the last merge is saved in one step, and survives callers that do not know it", () => {
    const evidence: PostMergeEvidence = { mergedSha: "m", baseBranch: "main", remote: "origin", groupMergeShas: { a: "ma", b: "mb" }, verifiedAt: NOW };
    const owed = pendingCombinationToJson({ treeSha: "m", outputPaths: ["src"], groupIds: ["a", "b"], passedTreeSha: null, updatedAt: NOW });
    store.upsertRun(run({ spentUsd: 3, deliveryMode: "mode_a_prs", deliveryPhase: "groups_active" }));
    store.recordPostMergeCheckpoint(RUN, { mergedSha: "m", evidence, pendingCombinationJson: owed });
    const saved = store.getRun("g")!;
    expect(saved).toMatchObject({ mergedSha: "m", deliveryPhase: "post_merge_verifying", status: "POST_MERGE_VERIFYING", pendingCombinationJson: owed, spentUsd: 3, deliveryMode: "mode_a_prs" });
    expect(postMergeEvidenceOf(saved)).toEqual(evidence);
    expect(postMergeEvidenceOf(store.upsertRun(run({ status: "DELIVERED" })))).toEqual(evidence);
    expect(() => store.recordPostMergeCheckpoint("no-run", { mergedSha: "m", evidence, pendingCombinationJson: null })).toThrow(/no run 'no-run'/);
  });
});

describe("Approvals of one group", () => {
  const about = { goalId: "g", runId: RUN, gateId: "gate_open_pr", candidateSha: "cand", planRevision: 1, specSha: "spec", verificationPlanSha: "vplan", executionPlanSha: "eplan", verifiedBaseSha: "vbase" };
  const binding: GroupPrApprovalBinding = {
    goalId: "g", runId: RUN, groupId: "a", planRevision: 1, groupHash: "ha", candidateSha: "cand", specSha: "spec", verificationPlanSha: "vplan", executionPlanSha: "eplan", verifiedBaseSha: "vbase",
    provider: "github", repository: "github.com/o/r", targetBranch: "main", remote: "origin", deliveryBranchName: "goal/g/a", deliveryAttempt: 1,
  };

  test("count for that group only, and those of the whole goal for no group", () => {
    const scopes = [undefined, null, "a", "b"];
    const approved = () => scopes.map((groupId) => store.hasCurrentApproval({ ...about, groupId })?.actor ?? null);
    store.recordApproval({ ...about, groupId: "a", actor: "for-a" });
    expect(approved()).toEqual([null, null, "for-a", null]);
    store.recordApproval({ ...about, actor: "for-all" });
    expect(approved()).toEqual(["for-all", "for-all", "for-a", null]);
    store.recordApproval({ ...about, groupId: "b", actor: "for-b" });
    expect(approved()).toEqual(["for-all", "for-all", "for-a", "for-b"]);
    expect(store.listApprovals("g").map((a) => a.groupId)).toEqual(["a", null, "b"]);
    expect([null, "a", "c"].map((groupId) => store.listApprovals("g", { groupId }).map((a) => a.actor))).toEqual([["for-all"], ["for-a"], []]);
  });

  test("an empty group is refused instead of being read as the whole goal", () => {
    for (const groupId of ["", "  "]) {
      expect(() => store.recordApproval({ ...about, groupId, actor: "x" })).toThrow(/must not be empty/);
      expect(() => store.hasCurrentApproval({ ...about, groupId })).toThrow(/must not be empty/);
    }
  });

  test("the binding is the same text in any order, and any other field makes it another approval", () => {
    const reversed = Object.fromEntries(Object.entries(binding).reverse()) as unknown as GroupPrApprovalBinding;
    expect(buildGroupPrApprovalBinding(reversed)).toBe(buildGroupPrApprovalBinding(binding));
    expect(buildGroupPrApprovalBinding({ ...group(), ...binding })).toBe(buildGroupPrApprovalBinding(binding));
    const keys = Object.keys(JSON.parse(buildGroupPrApprovalBinding(binding)) as object);
    expect(keys).toHaveLength(16);
    expect(keys).toEqual([...keys].sort());

    store.recordApproval({ ...about, groupId: "a", actor: "lead", bindingJson: buildGroupPrApprovalBinding(binding) });
    const check = (over: Partial<GroupPrApprovalBinding>) => store.hasCurrentApproval({ ...about, groupId: "a", bindingJson: buildGroupPrApprovalBinding({ ...binding, ...over }) });
    expect(check({})?.actor).toBe("lead");
    expect(store.hasCurrentApproval({ ...about, groupId: "a" })).toBeNull();
    for (const field of Object.keys(binding) as Array<keyof GroupPrApprovalBinding>) {
      const other = field === "provider" ? "gitlab" : typeof binding[field] === "number" ? 99 : "other";
      expect([field, check({ [field]: other })]).toEqual([field, null]);
      expect(() => buildGroupPrApprovalBinding({ ...binding, [field]: undefined })).toThrow(`needs ${field}`);
    }
  });
});

// --- The plan -------------------------------------------------------------------------------------------------------

const spec: GoalSpec = {
  schema_version: 1, id: "g", title: "G", goal: "Do it", expected_outcomes: ["OUT-1", "OUT-2", "OUT-3"].map((id) => ({ id, description: id, verification_kind: "human_signoff" as const })),
};
const groupSpec = (id: string, outcome_ids: string[], depends_on: GoalGroupDependency[] = []): GoalGroupSpec => ({ id, title: id, engine: "direct-fix", objective: `Do ${id}`, output_paths: [`src/${id}.ts`], outcome_ids, depends_on });
const on = (from: string, reason: GoalGroupDependency["reason"] = "artifact"): GoalGroupDependency => ({ from, reason, ref: `src/${from}.ts` });

describe("A plan with a pull request for each group", () => {
  const rawPlan = (over: object = {}) => ({
    schema_version: 1 as const, goal_id: "g", spec_sha: "s", verification_plan_sha: "v", delivery_mode: "mode_a_prs" as const, groups: [groupSpec("a", ["OUT-1"]), groupSpec("b", ["OUT-2"])], whole_goal_outcome_ids: ["OUT-3"], ...over,
  });
  const validate = (over: object = {}) => validateExecutionPlan(rawPlan(over), spec, "s", "v");

  test("may leave outcomes to the whole goal, which count as covered and are part of the plan's hash", () => {
    const plan = validate();
    expect(plan).toMatchObject({ delivery_mode: "mode_a_prs", whole_goal_outcome_ids: ["OUT-3"] });
    expect(computeExecutionPlanSha(validate({ whole_goal_outcome_ids: ["OUT-3", "OUT-1"] }))).not.toBe(computeExecutionPlanSha(plan));
    const everything = [groupSpec("a", ["OUT-1", "OUT-2", "OUT-3"])];
    // A plan without them keeps the hash it had
    expect(Object.keys(validate({ groups: everything, whole_goal_outcome_ids: [] }))).not.toContain("whole_goal_outcome_ids");
    expect(validate({ delivery_mode: "local_handoff" }).whole_goal_outcome_ids).toEqual(["OUT-3"]);
  });

  test("is saved and loaded with them", () => {
    fs.mkdirSync(path.join(dir, ".sdd/goals/g"), { recursive: true });
    const saved = saveExecutionPlan(dir, "g", rawPlan(), spec, "s", "v");
    expect(loadExecutionPlan(dir, "g", spec, "s", "v")).toEqual(saved);
    expect(saved.plan.whole_goal_outcome_ids).toEqual(["OUT-3"]);
  });

  const wrong: Array<[string, object, RegExp]> = [
    ["an outcome nobody covers", { whole_goal_outcome_ids: undefined }, /no group covers outcome 'OUT-3'/],
    ["an unknown outcome", { whole_goal_outcome_ids: ["OUT-3", "OUT-9"] }, /whole_goal_outcome_ids names outcome 'OUT-9', which goal\.yaml does not have/],
    ["an outcome that is there twice", { whole_goal_outcome_ids: ["OUT-3", " OUT-3"] }, /names outcome 'OUT-3' twice/],
    ["something that is no list", { whole_goal_outcome_ids: "OUT-3" }, /must be a list/],
    ["a group without outcomes", { groups: [groupSpec("a", ["OUT-1", "OUT-2"]), groupSpec("b", [])] }, /group 'b' has no outcome_ids/],
  ];
  for (const [what, over, message] of wrong) test(`is refused with ${what}`, () => expect(() => validate(over)).toThrow(message));

  test("only this mode needs an outcome in every group", () => {
    expect(validate({ delivery_mode: "mode_b_pr", groups: [groupSpec("a", ["OUT-1", "OUT-2"]), groupSpec("b", [])] }).groups[1].outcome_ids).toEqual([]);
  });
});

describe("Where a group stands", () => {
  const planOf = (...groups: GoalGroupSpec[]) => ({ groups });
  const state = (groupId: string, deliveryPhase: ModeAGroupState["deliveryPhase"], over: Partial<ModeAGroupState> = {}): ModeAGroupState => ({ groupId, deliveryPhase, deliveryBranchName: `goal/g/${groupId}`, candidateSha: `${groupId}-cand`, prHeadSha: null, ...over });
  const target = (plan: { groups: GoalGroupSpec[] }, id: string, ...states: ModeAGroupState[]) => resolveModeAGroupTarget(plan, id, states, "main");
  const base = (plan: { groups: GoalGroupSpec[] }, id: string, ...states: ModeAGroupState[]) => resolveModeAGroupExecutionBase(plan, id, states, "remote-base");
  const ON_MAIN = { status: "ready", targetBranch: "main", stackParentGroupId: null, stackParentHeadSha: null, draft: false } as const;
  const FROM_MAIN = { status: "ready", baseSha: "remote-base", stackParentGroupId: null, stackParentHeadSha: null } as const;
  const waiting = <R extends string>(reason: R, ...waitingOnGroupIds: string[]) => ({ status: "waiting" as const, reason, waitingOnGroupIds });

  const chain = planOf(groupSpec("a", []), groupSpec("b", [], [on("a")]), groupSpec("c", [], [on("a"), on("b")]));
  const diamond = planOf(groupSpec("root", []), groupSpec("b", [], [on("root")]), groupSpec("a", [], [on("root")]), groupSpec("join", [], [on("root"), on("b"), on("a")]));

  test("independent groups go to the base branch, whatever the others do", () => {
    const plan = planOf(groupSpec("a", []), groupSpec("b", []));
    for (const id of ["a", "b"]) expect([target(plan, id, state("a", "pr_open")), base(plan, id, state("a", "pr_open"))]).toEqual([ON_MAIN, FROM_MAIN]);
    expect(() => target(plan, "x")).toThrow(/no group 'x'/);
  });

  test("a group is stacked on the published one before it, at the head that its pull request has", () => {
    for (const phase of ["pr_open", "retarget_pending"] as const) {
      expect(target(chain, "b", state("a", phase))).toEqual({ status: "ready", targetBranch: "goal/g/a", stackParentGroupId: "a", stackParentHeadSha: "a-cand", draft: true });
      expect(target(chain, "b", state("a", phase, { prHeadSha: "a-pr" }))).toMatchObject({ stackParentHeadSha: "a-pr" });
    }
    for (const missing of [[], [state("a", "publishing")], [state("a", "verified_ready")], [state("a", "pr_open", { deliveryBranchName: null })], [state("a", "pr_open", { candidateSha: null })]]) {
      expect(target(chain, "b", ...missing)).toEqual(waiting("parent_unpublished", "a"));
    }
  });

  test("of a chain the deepest group is the one to stand on, also when it is only indirectly the last", () => {
    const states = [state("a", "pr_open"), state("b", "pr_open")];
    expect(target(chain, "c", ...states)).toMatchObject({ targetBranch: "goal/g/b", stackParentGroupId: "b", draft: true });
    expect(base(chain, "c", ...states)).toEqual({ status: "ready", baseSha: "b-cand", stackParentGroupId: "b", stackParentHeadSha: "b-cand" });
    expect(target(chain, "c", state("a", "pr_open"))).toEqual(waiting("parent_unpublished", "b"));
    // `d` names a and c, and only the groups in between connect them
    const longer = planOf(...chain.groups, groupSpec("d", [], [on("c"), on("a")]));
    expect(target(longer, "d", ...states, state("c", "pr_open"))).toMatchObject({ stackParentGroupId: "c" });
  });

  test("what needs several independent groups waits until one branch has them", () => {
    const published = [state("root", "pr_open"), state("a", "pr_open"), state("b", "pr_open")];
    for (const resolve of [target, base]) {
      expect(resolve(diamond, "join", ...published)).toEqual(waiting("diamond_wait", "a", "b"));
      expect(resolve(diamond, "join")).toEqual(waiting("diamond_wait", "a", "b"));
    }
    expect(target(diamond, "join", state("root", "merged"), state("a", "merged"), state("b", "pr_open"))).toMatchObject({ stackParentGroupId: "b" });
    expect(target(diamond, "join", state("root", "merged"), state("a", "merged"), state("b", "merged"))).toEqual(ON_MAIN);
  });

  test("a mutex or an approval is waited for and never stacked on, also next to an artifact", () => {
    for (const reason of ["mutex", "approval"] as const) {
      const plan = planOf(groupSpec("z", []), groupSpec("a", []), groupSpec("b", [], [on("z", reason), on("a")]));
      for (const resolve of [target, base]) {
        expect(resolve(plan, "b", state("z", "pr_open"), state("a", "pr_open"))).toEqual(waiting("predecessor_unmerged", "z"));
      }
      expect(target(plan, "b", state("z", "merged"), state("a", "pr_open"))).toMatchObject({ stackParentGroupId: "a" });
      expect(target(plan, "b", state("z", "merged"), state("a", "merged"))).toEqual(ON_MAIN);
    }
    const both = planOf(groupSpec("a", []), groupSpec("b", [], [on("a"), on("a", "mutex")]));
    expect(target(both, "b", state("a", "pr_open"))).toEqual(waiting("predecessor_unmerged", "a"));
  });

  test("a group is built on the candidate before it as soon as that is verified, and on the base once it is merged", () => {
    for (const phase of ["verified_ready", "publishing", "pr_open", "retarget_pending"] as const) {
      expect(base(chain, "b", state("a", phase, { prHeadSha: "older" }))).toEqual({ status: "ready", baseSha: "a-cand", stackParentGroupId: "a", stackParentHeadSha: "a-cand" });
    }
    for (const missing of [[], [state("a", "none")], [state("a", "verifying")], [state("a", "pr_open", { candidateSha: null })]]) {
      expect(base(chain, "b", ...missing)).toEqual(waiting("parent_not_verified", "a"));
    }
    expect([target(chain, "b", state("a", "merged")), base(chain, "b", state("a", "merged"))]).toEqual([ON_MAIN, FROM_MAIN]);
  });

  test("rows of the store can be given as they are", () => {
    store.upsertGroup(group({ ...DELIVERED }));
    expect(resolveModeAGroupTarget(chain, "b", store.listGroups(RUN, 1), "main")).toMatchObject({ targetBranch: "goal/g/a", stackParentHeadSha: "cand" });
  });
});

test("the Architect is told the rules of the delivery it plans for", async () => {
  const project = fs.realpathSync(createTempStarterRepo("sdd-2b-slice3-architect-"));
  try {
    git(project, "init", "-q", "-b", "main");
    git(project, "add", "-A");
    const baseSha = commit(project);
    initGoalScaffold(project, { id: "g", title: "G", goal: "Do it", outcomes: spec.expected_outcomes.slice(0, 2), baseBranch: "main", maxCostUsd: 50 });
    const answer = {
      executionPlan: { groups: [groupSpec("a", ["OUT-1"])], whole_goal_outcome_ids: ["OUT-2"] },
      verificationBindings: ["OUT-1", "OUT-2"].map((outcome_id) => ({ outcome_id, verification_kind: "human_signoff" })),
    };
    const objectives: string[] = [];
    const driver: WorkerDriver = {
      id: "claude-cli",
      dispatch: async (brief) => {
        objectives.push(brief.objective);
        return {
          ok: true, summary: "planned", rawOutput: `\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``, durationMs: 5,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 1, source: "cli", basis: "reported" },
        };
      },
    };
    for (const deliveryMode of ["mode_a_prs", "mode_b_pr"] as const) {
      const own = new GoalStore(project, "p", `g-${deliveryMode}`);
      try {
        const { drafts } = await runArchitectPlanner({ rootDir: project, goalId: "g", store: own, baseSha, baseBranch: "main", driver, deliveryMode });
        expect(drafts.executionPlan).toMatchObject({ delivery_mode: deliveryMode, whole_goal_outcome_ids: ["OUT-2"] });
      } finally {
        own.close();
      }
    }
    const [modeA, modeB] = objectives;
    for (const text of ["whole_goal_outcome_ids", 'at least one entry in "outcome_ids"', ".sdd/checkers/", "prerequisite group"]) expect(modeA).toContain(text);
    expect(modeB).toContain("whole_goal_outcome_ids");
    expect(modeB).not.toContain(".sdd/checkers/");
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

// --- The provider ---------------------------------------------------------------------------------------------------

describe("Pull requests of groups", () => {
  type Answer = { exitCode?: number; stdout?: unknown; stderr?: string };
  /** Answers each call in turn, the last answer for all that follow, and remembers what was asked. */
  const provider = (...answers: Answer[]) => {
    const calls: string[][] = [];
    const runCmd: DeliveryRunCmd = (argv) => {
      const { exitCode = 0, stdout = "", stderr = "" } = answers[Math.min(calls.length, answers.length - 1)];
      calls.push(argv);
      return { exitCode, stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout), stderr };
    };
    return { calls, runCmd };
  };
  const GH = { provider: "github", repository: "github.com/o/r" } as const;
  const GL = { provider: "gitlab", repository: "gitlab.com/o/sub/r" } as const;
  const ghPr = (over: object = {}) => ({
    number: 5, url: "https://github.com/o/r/pull/5", state: "OPEN", headRefName: "goal/g/b", headRefOid: "head", baseRefName: "goal/g/a", baseRefOid: "base", mergeCommit: null, isDraft: true,
    headRepository: { id: "R", name: "r" }, headRepositoryOwner: { id: "O", login: "o" }, ...over,
  });
  const glMr = (over: object = {}) => ({
    iid: 5, web_url: "https://gitlab.com/o/sub/r/-/merge_requests/5", state: "opened", source_branch: "goal/g/b", sha: "head", target_branch: "goal/g/a", diff_refs: { base_sha: "base", head_sha: "head" },
    merge_commit_sha: null, squash_commit_sha: null, draft: true, source_project_id: 1, target_project_id: 1, ...over,
  });
  const OPEN = { id: "5", state: "open", sourceBranch: "goal/g/b", headSha: "head", targetBranch: "goal/g/a", targetSha: "base", mergeCommitSha: null, squashCommitSha: null, draft: true } as const;
  const PR_FIELDS = "number,url,state,headRefName,headRefOid,baseRefName,baseRefOid,mergeCommit,isDraft,headRepository,headRepositoryOwner";
  const observe = (stdout: unknown, repo: typeof GH | typeof GL = GH) => observeGroupPr(dir, { ...repo, prId: "5", runCmd: provider({ stdout }).runCmd });

  test("GitHub: an open one is reported with all its facts", () => {
    const { calls, runCmd } = provider({ stdout: ghPr() });
    expect(observeGroupPr(dir, { ...GH, prId: "5", runCmd })).toEqual({ ...OPEN, url: "https://github.com/o/r/pull/5", repository: GH.repository, sourceRepository: GH.repository });
    expect(calls).toEqual([["gh", "pr", "view", "5", "--repo", "github.com/o/r", "--json", PR_FIELDS]]);
  });

  test("GitHub: a merged, retargeted or closed one keeps its evidence, whatever its target is", () => {
    expect(observe(ghPr({ state: "MERGED", mergeCommit: { oid: "merge" }, isDraft: false }))).toMatchObject({ state: "merged", mergeCommitSha: "merge", squashCommitSha: null, targetBranch: "goal/g/a", draft: false });
    expect(observe(ghPr({ state: "MERGED", baseRefName: "main", headRefOid: "moved", mergeCommit: { oid: "merge" } }))).toMatchObject({ state: "merged", targetBranch: "main", headSha: "moved", mergeCommitSha: "merge" });
    expect(observe(ghPr({ baseRefName: "main" }))).toMatchObject({ state: "open", targetBranch: "main" });
    expect(observe(ghPr({ state: "CLOSED", baseRefOid: null }))).toMatchObject({ state: "closed", mergeCommitSha: null, targetSha: null });
  });

  test("GitHub: a fork is told apart, and so is one that is gone", () => {
    expect(observe(ghPr({ headRepositoryOwner: { login: "someone" } }))?.sourceRepository).toBe("github.com/someone/r");
    expect(observe(ghPr({ headRepository: null, headRepositoryOwner: null }))?.sourceRepository).toBe("unknown");
    const local = provider({ stdout: ghPr() });
    expect(observeGroupPr(dir, { provider: "github", repository: "/srv/r.git", prId: "5", runCmd: local.runCmd })).toMatchObject({ repository: "/srv/r.git", sourceRepository: "/srv/r.git" });
    expect(local.calls[0]).not.toContain("--repo");
  });

  test("GitLab: open, merged, squashed, retargeted and closed", () => {
    const { calls, runCmd } = provider({ stdout: glMr() });
    expect(observeGroupPr(dir, { ...GL, prId: "5", runCmd })).toEqual({ ...OPEN, url: "https://gitlab.com/o/sub/r/-/merge_requests/5", repository: GL.repository, sourceRepository: GL.repository });
    expect(calls).toEqual([["glab", "mr", "view", "5", "--repo", "https://gitlab.com/o/sub/r", "--output", "json"]]);
    expect(observe(glMr({ state: "merged", merge_commit_sha: "merge", draft: false }), GL)).toMatchObject({ state: "merged", mergeCommitSha: "merge", squashCommitSha: null });
    expect(observe(glMr({ state: "merged", squash_commit_sha: "squash", target_branch: "main" }), GL)).toMatchObject({ state: "merged", mergeCommitSha: null, squashCommitSha: "squash", targetBranch: "main" });
    // A fast-forward has neither
    expect(observe(glMr({ state: "merged" }), GL)).toMatchObject({ state: "merged", mergeCommitSha: null, squashCommitSha: null, headSha: "head" });
    expect(observe(glMr({ state: "closed", draft: undefined, work_in_progress: true, diff_refs: null }), GL)).toMatchObject({ state: "closed", draft: true, targetSha: null });
    expect(observe(glMr({ source_project_id: 2 }), GL)?.sourceRepository).toBe("gitlab-project:2");
  });

  test("null means that there is none; every other failure throws", () => {
    const failing = (repo: typeof GH | typeof GL, stderr: string) => () => observeGroupPr(dir, { ...repo, prId: "5", runCmd: provider({ exitCode: 1, stderr }).runCmd });
    expect(failing(GH, "GraphQL: Could not resolve to a PullRequest with the number of 5. (repository.pullRequest)")()).toBeNull();
    expect(failing(GL, "GET https://gitlab.com/api/v4/projects/o%2Fr/merge_requests/5: 404 {message: 404 Not found}")()).toBeNull();
    for (const stderr of ["GraphQL: Could not resolve to a Repository with the name 'o/r'.", "HTTP 502", "error connecting to api.github.com", "HTTP 401: Bad credentials", "API rate limit exceeded", ""]) {
      expect(failing(GH, stderr)).toThrow(/gh pr view failed \(1\)/);
    }
    for (const stderr of ["404 {message: 404 Project Not Found}", "500 Internal Server Error", "merge request 404: dial tcp: host not found"]) expect(failing(GL, stderr)).toThrow(/glab mr view failed/);
    for (const stdout of ["", "[]", "{", {}, ghPr({ headRefOid: "" }), ghPr({ baseRefName: null }), ghPr({ state: "DRAFTING" }), ghPr({ number: 6 })]) expect(() => observe(stdout)).toThrow();
    expect(() => observe(glMr({ state: "locked" }), GL)).toThrow(/Unknown state/);
    expect(() => observe(ghPr({ url: "https://github.com/o/other/pull/5" }))).toThrow(/Expected repository 'github.com\/o\/r', got 'github.com\/o\/other'/);
    for (const prId of ["", "goal/g/b", "--web"]) expect(() => observeGroupPr(dir, { ...GH, prId, runCmd: () => { throw new Error("was asked"); } })).toThrow(/Invalid PR number/);
  });

  test("all pull requests of a branch are found, whatever their state", () => {
    const gh = provider({ stdout: [ghPr(), ghPr({ number: 4, state: "CLOSED" }), ghPr({ number: 3, state: "MERGED", mergeCommit: { oid: "m" } })] });
    expect(discoverGroupPrsByBranch(dir, { ...GH, sourceBranch: "goal/g/b", runCmd: gh.runCmd }).map((pr) => [pr.id, pr.state])).toEqual([["5", "open"], ["4", "closed"], ["3", "merged"]]);
    expect(gh.calls).toEqual([["gh", "pr", "list", "--head", "goal/g/b", "--state", "all", "--limit", "100", "--repo", "github.com/o/r", "--json", PR_FIELDS]]);
    const gl = provider({ stdout: [glMr({ state: "merged" }), glMr({ iid: 6 })] });
    expect(discoverGroupPrsByBranch(dir, { ...GL, sourceBranch: "goal/g/b", runCmd: gl.runCmd }).map((pr) => [pr.id, pr.state])).toEqual([["5", "merged"], ["6", "open"]]);
    expect(gl.calls).toEqual([["glab", "mr", "list", "--source-branch", "goal/g/b", "--all", "--per-page", "100", "--repo", "https://gitlab.com/o/sub/r", "--output", "json"]]);
    expect(discoverGroupPrsByBranch(dir, { ...GH, sourceBranch: "new", runCmd: provider({ stdout: [] }).runCmd })).toEqual([]);
  });

  test("a list that may be cut off, or that nobody can read, is an error and not an empty one", () => {
    const discover = (repo: typeof GH | typeof GL, answer: Answer) => () => discoverGroupPrsByBranch(dir, { ...repo, sourceBranch: "b", runCmd: provider(answer).runCmd });
    expect(discover(GH, { stdout: Array.from({ length: 99 }, (_, i) => ghPr({ number: i + 1 })) })()).toHaveLength(99);
    expect(discover(GH, { stdout: Array.from({ length: 100 }, (_, i) => ghPr({ number: i + 1 })) })).toThrow(/may be incomplete/);
    expect(discover(GL, { stdout: Array.from({ length: 100 }, (_, i) => glMr({ iid: i + 1 })) })).toThrow(/may be incomplete/);
    for (const answer of [{ exitCode: 1, stderr: "404 Not Found" }, { stdout: "" }, { stdout: {} }, { stdout: [{}] }]) expect(discover(GL, answer)).toThrow();
  });

  test("a stacked one is opened as a draft, and one that was opened is never lost", () => {
    const pr = { sourceBranch: "goal/g/b", targetBranch: "goal/g/a", title: "T", body: "B" };
    const gh = provider({ stdout: "Creating...\nhttps://github.com/o/r/pull/5\n" }, { stdout: ghPr() });
    expect(openGroupPr(dir, { ...GH, ...pr, draft: true, runCmd: gh.runCmd })).toEqual({ id: "5", url: "https://github.com/o/r/pull/5", headSha: "head" });
    expect(gh.calls[0]).toEqual(["gh", "pr", "create", "--draft", "--base", "goal/g/a", "--head", "goal/g/b", "--title", "T", "--body", "B", "--repo", "github.com/o/r"]);
    const gl = provider({ stdout: "https://gitlab.com/o/sub/r/-/merge_requests/5" }, { exitCode: 1, stderr: "502" });
    expect(openGroupPr(dir, { ...GL, ...pr, draft: true, runCmd: gl.runCmd })).toEqual({ id: "5", url: "https://gitlab.com/o/sub/r/-/merge_requests/5", headSha: null });
    expect(gl.calls[0]).toEqual(["glab", "mr", "create", "--draft", "--source-branch", "goal/g/b", "--target-branch", "goal/g/a", "--title", "T", "--description", "B", "--yes", "--repo", "https://gitlab.com/o/sub/r"]);
    for (const repo of [GH, GL]) {
      const ready = provider({ stdout: `https://${repo.repository}/pull/5` });
      openGroupPr(dir, { ...repo, ...pr, draft: false, runCmd: ready.runCmd });
      expect(ready.calls[0]).not.toContain("--draft");
    }
    expect(() => openGroupPr(dir, { ...GH, ...pr, draft: false, runCmd: provider({ stdout: "done" }).runCmd })).toThrow(/did not return a PR URL/);
    expect(() => openGroupPr(dir, { ...GH, ...pr, draft: false, runCmd: provider({ exitCode: 1, stderr: "no commits" }).runCmd })).toThrow(/no commits/);
  });

  test("one is sent to another branch, and marked as ready when asked", () => {
    const retarget = (repo: typeof GH | typeof GL, markReady?: boolean) => {
      const { calls, runCmd } = provider({});
      retargetGroupPr(dir, { ...repo, prId: "5", newTargetBranch: "main", markReady, runCmd });
      return calls;
    };
    const edit = ["gh", "pr", "edit", "5", "--base", "main", "--repo", "github.com/o/r"];
    expect(retarget(GH)).toEqual([edit]);
    expect(retarget(GH, true)).toEqual([edit, ["gh", "pr", "ready", "5", "--repo", "github.com/o/r"]]);
    expect(retarget(GL)).toEqual([["glab", "mr", "update", "5", "--target-branch", "main", "--repo", "https://gitlab.com/o/sub/r", "--yes"]]);
    expect(retarget(GL, true)).toEqual([["glab", "mr", "update", "5", "--target-branch", "main", "--ready", "--repo", "https://gitlab.com/o/sub/r", "--yes"]]);
    expect(() => retargetGroupPr(dir, { ...GH, prId: "5", newTargetBranch: "main", runCmd: provider({ exitCode: 1, stderr: "denied" }).runCmd })).toThrow(/denied/);
  });

  test("nothing is asked or changed when the remote reads from or pushes to another repository", () => {
    git(dir, "remote", "add", "origin", "https://github.com/o/r.git");
    const calls: string[][] = [];
    const runCmd: DeliveryRunCmd = (argv, options) => {
      if (argv[0] === "git") return runCommand(argv, options);
      calls.push(argv);
      return { exitCode: 0, stdout: argv.includes("list") ? "[]" : JSON.stringify(ghPr()), stderr: "" };
    };
    const opts = { ...GH, remote: "origin", runCmd };
    expect(observeGroupPr(dir, { ...opts, prId: "5" })?.id).toBe("5");
    git(dir, "remote", "set-url", "--push", "origin", "https://github.com/o/elsewhere.git");
    calls.length = 0;
    const pr = { sourceBranch: "b", targetBranch: "main", title: "T", body: "B", draft: false };
    for (const attempt of [
      () => observeGroupPr(dir, { ...opts, prId: "5" }), () => discoverGroupPrsByBranch(dir, { ...opts, sourceBranch: "b" }), () => openGroupPr(dir, { ...opts, ...pr }),
      () => retargetGroupPr(dir, { ...opts, prId: "5", newTargetBranch: "main" }),
    ]) expect(attempt).toThrow(/pushes to 'github.com\/o\/elsewhere'/);
    git(dir, "remote", "set-url", "--push", "origin", "https://github.com/o/r.git");
    expect(() => retargetGroupPr(dir, { ...opts, repository: "github.com/o/approved", prId: "5", newTargetBranch: "main" })).toThrow(/PR remote repository changed/);
    expect(calls).toEqual([]);
  });

  test("the base is the one of the remote, and ancestry is asked of git", () => {
    const local = git(dir, "rev-parse", "HEAD");
    const remote = path.join(sandbox, "remote.git");
    git(sandbox, "init", "-q", "--bare", "-b", "main", remote);
    git(dir, "remote", "add", "origin", remote);
    const newer = commit(dir);
    git(dir, "push", "-q", "origin", "main");
    git(dir, "reset", "-q", "--hard", local);
    expect(resolveDeliveryBase(dir, "main", "mode_a_prs")).toEqual({ baseBranch: "main", baseRef: "origin/main", baseSha: newer });
    expect([isCommitReachableFrom(dir, local, newer), isCommitReachableFrom(dir, newer, local)]).toEqual([true, false]);
    expect(() => isCommitReachableFrom(dir, "0".repeat(40), newer)).toThrow(/Cannot check candidate ancestry/);
  });
});

// --- The command line -----------------------------------------------------------------------------------------------

describe("sdd goal", () => {
  test("--delivery takes mode_a_prs and names all modes when it is wrong", () => {
    expect(readGoalFlags({ delivery: "mode_a_prs" }).deliveryMode).toBe("mode_a_prs");
    expect(readGoalFlags({ delivery: "local" }).deliveryMode).toBe("local_handoff");
    expect(() => readGoalFlags({ delivery: "mode_a" })).toThrow("Expected: local | mode_b_pr | mode_a_prs.");
  });

  test("--group names one group, and an empty one is refused", () => {
    expect(readGoalFlags({ group: " grp-a " }).groupId).toBe("grp-a");
    expect(readGoalFlags({}).groupId).toBeUndefined();
    for (const subcommand of ["approve", "reopen"]) {
      expect(findFlagProblems("goal", { id: "g", group: "grp-a" }, [subcommand])).toEqual([]);
      expect(findFlagProblems("goal", { id: "g", group: "  " }, [subcommand])).toEqual(["Invalid --group '  '. Expected: the id of a group in plan.yaml."]);
      expect(findFlagProblems("goal", { id: "g", group: true }, [subcommand])).toEqual(["Option '--group' needs a value."]);
      expect(findFlagProblems("goal", { id: "g", grup: "grp-a" }, [subcommand])).toEqual(["Unknown option '--grup' for 'goal'. Did you mean '--group'?"]);
    }
  });
});
