import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { createGoalMeteredDriver } from "../src/goal/metered-driver.ts";
import { type EffectBudget, GOAL_DB_VERSION, GoalStore, pendingCombinationOf, pendingCombinationToJson } from "../src/goal/store.ts";
import type { GoalGroupRecord, GoalRunRecord } from "../src/goal/types.ts";
import { recordCall } from "../src/spend/ledger.ts";

const RUN = "goal-g-run1";
const NOW = "2026-12-24T00:00:00.000Z";
const stateBefore = process.env.SDD_GLOBAL_STATE_DIR;

let sandbox: string;
let dir: string;
let store: GoalStore;

const open = () => (store = new GoalStore(dir, "p", "g", () => new Date(NOW)));

beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b-27a2-")));
  dir = path.join(sandbox, "project");
  fs.mkdirSync(dir);
  process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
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
  runId: RUN, planRevision: 1, groupId: "a", groupHash: "h", engine: "direct-fix", initiativeId: "init1", status: "executing", baseSha: "base", headSha: "head", treeSha: "tree", repairsUsed: 0, ...over,
});
const inDatabase = <T>(work: (db: Database) => T): T => {
  const db = new Database(store.dbPath);
  try {
    return work(db);
  } finally {
    db.close();
  }
};
/** Closes the goal, takes its database back to an earlier state of version 6, and opens it again. */
const upgradeFrom = (sql: string) => {
  store.close();
  inDatabase((db) => db.exec(sql));
  open();
};
/** As commit 5652acb left it. */
const FIRST_VERSION_6 = "ALTER TABLE goal_runs DROP COLUMN pending_combination_json; ALTER TABLE settled_findings DROP COLUMN integrated_sha;";

describe("#1: groups that came together before a combined test could be owed", () => {
  const owed = (goalId = "g") => pendingCombinationOf(store.getRun(goalId)!);

  test("owe it after the upgrade, once for each group, whatever revision merged them", () => {
    store.upsertRun(run({ planRevision: 2, candidateSha: "cand", candidateTreeSha: "cand-tree", status: "VERIFIED" }));
    store.upsertGroup(group({ groupId: "b", status: "completed", integratedSha: "m2" }));
    store.upsertGroup(group({ groupId: "a", status: "completed", integratedSha: "m1" }));
    store.upsertGroup(group({ groupId: "a", planRevision: 2, status: "completed", integratedSha: "m1" }));
    store.upsertGroup(group({ groupId: "serial", status: "completed" }));
    store.upsertGroup(group({ groupId: "open", status: "executed" }));
    upgradeFrom(FIRST_VERSION_6);

    const expected = { treeSha: "cand-tree", outputPaths: [], groupIds: ["a", "b"], passedTreeSha: null, migratedNeedsCheck: true, updatedAt: NOW };
    expect(owed()).toEqual(expected);
    expect(store.getRun("g")).toMatchObject({ status: "VERIFIED", candidateSha: "cand", planRevision: 2 });
    expect(inDatabase((db) => db.query("PRAGMA user_version").get())).toEqual({ user_version: GOAL_DB_VERSION });

    store.upsertRun(run({ status: "PAUSED" })); // By a writer that does not know it
    store.close();
    open();
    expect(owed()).toEqual(expected);
  });

  test("a run without a candidate owes it too, for a tree that no candidate can have", () => {
    store.upsertRun(run());
    store.upsertGroup(group({ status: "completed", integratedSha: "m1" }));
    upgradeFrom(FIRST_VERSION_6);
    expect(owed()).toMatchObject({ treeSha: "migrated", groupIds: ["a"], passedTreeSha: null, migratedNeedsCheck: true });
  });

  test("nothing is owed by goals that are over, by groups built one after the other, or for another run", () => {
    for (const [goalId, status] of [["delivered", "DELIVERED"], ["cancelled", "CANCELLED"], ["serial", "EXECUTING"], ["unmerged", "EXECUTING"]] as const) {
      store.upsertRun(run({ goalId, runId: goalId, status }));
    }
    store.upsertGroup(group({ runId: "delivered", status: "completed", integratedSha: "m" }));
    store.upsertGroup(group({ runId: "cancelled", status: "completed", integratedSha: "m" }));
    store.upsertGroup(group({ runId: "serial", status: "completed" }));
    store.upsertGroup(group({ runId: "unmerged", status: "executing", integratedSha: "m" }));
    store.upsertGroup(group({ runId: "an-older-run", status: "completed", integratedSha: "m" }));
    upgradeFrom(FIRST_VERSION_6);
    expect(["delivered", "cancelled", "serial", "unmerged"].map((goalId) => owed(goalId))).toEqual([null, null, null, null]);
  });

  test("a database that knew combinations already gets no obligation it did not have, unless nobody wrote down that there is none", () => {
    store.upsertRun(run());
    store.completeIntegratedGroup(group(), "m1");
    upgradeFrom("ALTER TABLE settled_findings DROP COLUMN integrated_sha;");
    expect(owed()).toBeNull();
    store.close();
    open();
    expect(owed()).toBeNull();
    upgradeFrom("UPDATE goal_runs SET pending_combination_json = NULL;"); // As a version that added the column and looked no further left it
    expect(owed()).toMatchObject({ groupIds: ["a"], migratedNeedsCheck: true });
    const passed = { treeSha: "t", outputPaths: ["a.ts"], groupIds: ["a", "b"], passedTreeSha: "t", updatedAt: NOW };
    store.upsertRun(run({ pendingCombinationJson: pendingCombinationToJson(passed) }));
    upgradeFrom("ALTER TABLE settled_findings DROP COLUMN integrated_sha;");
    expect(owed()).toEqual(passed);
  });

  test("an unreadable mark is an error", () => {
    const broken = JSON.stringify({ treeSha: "t", outputPaths: [], groupIds: [], migratedNeedsCheck: "yes", updatedAt: NOW });
    expect(() => pendingCombinationOf({ pendingCombinationJson: broken })).toThrow(/cannot be read/);
  });
});

describe("#10: findings belong to the build they were settled in", () => {
  const settledIn = (...shas: string[]) => store.listSettledFindingsByBuildShas(RUN, new Set(shas)).map((f) => [f.groupId, f.integratedSha, f.summary]);
  const find = (summary: string, over: { filePath?: string; groupId?: string; initiativeId?: string } = {}) =>
    store.appendProvisionalFindings(RUN, 1, over.groupId ?? "a", over.initiativeId ?? "init1", [{ summary, filePath: over.filePath }]);
  beforeEach(() => void store.upsertRun(run()));

  test("the same group built again in the same initiative does not bring back what the first build settled", () => {
    find("Only in build 1");
    find("In both", { filePath: "src/a.ts" });
    store.completeIntegratedGroup(group({ headSha: "lane1" }), "sha1");
    expect(settledIn("base")).toEqual([]); // The branch was taken back, and build 2 has not ended
    store.upsertGroup(group({ integratedSha: null }));
    find("Only in build 2");
    find("In both", { filePath: "src/a.ts" });
    store.completeIntegratedGroup(group({ headSha: "lane2" }), "sha2");

    expect(settledIn("sha2")).toEqual([["a", "sha2", "Only in build 2"], ["a", "sha2", "In both"]]);
    expect(settledIn("sha1")).toEqual([["a", "sha1", "Only in build 1"], ["a", "sha1", "In both"]]);
    expect([settledIn(), settledIn("base"), settledIn("lane2")]).toEqual([[], [], []]);
    expect(store.listSettledFindingsByBuildShas("another", ["sha2"])).toEqual([]);
    expect(store.listSettledFindingsForRun(RUN).map((f) => f.summary)).toEqual(["Only in build 1", "In both", "Only in build 2"]);
  });

  test("a group built in the goal's own branch and a repair are known by their head", () => {
    find("Serial, build 1");
    store.completeGroupWithFindings(group({ headSha: "head1" }), [{ summary: "Reported at the end" }]);
    find("Serial, build 2");
    store.completeGroupWithFindings(group({ headSha: "head2" }), []);
    store.completeGroupWithFindings(group({ groupId: "__repair_1__", initiativeId: "goal-g-repair-1", headSha: "repaired" }), [{ summary: "Of the repair" }]);
    expect(settledIn("head1")).toEqual([["a", "head1", "Serial, build 1"], ["a", "head1", "Reported at the end"]]);
    expect(settledIn("repaired", "head2")).toEqual([["a", "head2", "Serial, build 2"], ["__repair_1__", "repaired", "Of the repair"]]);
  });

  test("the same words about the same file are told once, also when two groups settled them, and a crash records nothing twice", () => {
    for (let time = 0; time < 2; time++) {
      for (const [groupId, sha] of [["a", "sha-a"], ["b", "sha-b"]]) {
        store.completeGroupWithFindings(group({ groupId, integratedSha: sha }), [{ summary: "Close it", filePath: "x.ts" }, { summary: "Close it", filePath: "y.ts" }, { summary: "Close it" }]);
      }
    }
    expect(store.listSettledFindingsByBuildShas(RUN, ["sha-b", "sha-a"]).map((f) => [f.groupId, f.filePath])).toEqual([["a", "x.ts"], ["a", "y.ts"], ["a", null]]);
    expect(settledIn("sha-b")).toHaveLength(3);
    expect(inDatabase((db) => db.query("SELECT COUNT(*) AS n FROM settled_findings").get())).toEqual({ n: 6 });
  });

  test("findings from before the column are kept, and no build is said to have settled them", () => {
    store.completeGroupWithFindings(group({ integratedSha: "sha1" }), [{ summary: "Old" }]);
    upgradeFrom("ALTER TABLE settled_findings DROP COLUMN integrated_sha;");
    expect(store.listSettledFindingsForRun(RUN)).toMatchObject([{ summary: "Old", integratedSha: null }]);
    expect(settledIn("sha1")).toEqual([]);
    store.completeGroupWithFindings(group({ integratedSha: "sha1" }), [{ summary: "Old" }]);
    expect(settledIn("sha1")).toEqual([["a", "sha1", "Old"]]);
  });
});

describe("#11: lanes with different prices", () => {
  let calls = 0;
  const reserve = (lane: string, over: Partial<EffectBudget>) =>
    store.reserveEffect(
      { effectId: `e${++calls}`, runId: RUN, planRevision: 1, groupId: lane, initiativeId: `init-${lane}`, stepId: "s", attempt: 1, inputDigest: "d", effectClass: "paid_llm" },
      { limitUsd: 10, activeLanes: 2, minUsd: 1, wantUsd: 9, capShare: 0.9, ...over },
    );
  const spent = (usd: number) => {
    const { effectId } = store.recordEffectIntent({ effectId: `spent${++calls}`, runId: RUN, planRevision: 1, groupId: "x", initiativeId: "x", stepId: "s", attempt: 1, inputDigest: "d", effectClass: "paid_llm", reservedUsd: usd });
    store.settleEffect(effectId, "completed", usd);
  };
  /** Enough calls that the expensive case of this role costs exactly `usd`. */
  const knownPrice = (role: string, usd: number) => {
    for (let i = 0; i < 8; i++) {
      recordCall(dir, {
        source: "factory", project: "p", initiative: "earlier", run: "r", stage: "implementation", role, kind: "first", loop: "implementation", attempt: 1, driver: "claude-cli", model: "claude-sonnet-5-5", effort: "medium",
        input: 10, cache_write: 0, cache_write_hour: 0, cache_read: 0, output: 10, seconds: 5, usd, basis: "reported", outcome: "pass",
      });
    }
  };
  const brief = (role: WorkerBrief["role"]): WorkerBrief => ({
    runId: RUN, role, stage: "implementation", model: "claude-sonnet-5-5", effort: "medium", cwd: dir, workerPreamblePath: "w.md", pointers: [], objective: "x", timeoutMs: 60_000,
  });
  const result = (usd: number): WorkerResult => ({ ok: true, summary: "ok", durationMs: 5_000, usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: usd, source: "cli", basis: "reported" } });
  const lane = (groupId: string, driver: WorkerDriver) =>
    createGoalMeteredDriver({ driver, store, runId: RUN, planRevision: 1, groupId, initiativeId: `init-${groupId}`, limitUsd: 10, ledger: { rootDir: dir, project: "p" }, activeLanes: () => 2 });

  test("$4.80 next to $0.50: both go 10% over their cap, and the run stays within $10", async () => {
    knownPrice("implementer", 4.8);
    knownPrice("code_reviewer", 0.5);
    const caps: Record<string, number> = {};
    const bothRun = Promise.withResolvers<void>();
    const over = (groupId: string): WorkerDriver => ({
      id: "claude-cli",
      dispatch: async (b) => {
        caps[groupId] = b.maxCostUsd!;
        if (Object.keys(caps).length === 2) bothRun.resolve();
        await bothRun.promise;
        return result(b.maxCostUsd! * 1.1);
      },
    });
    await Promise.all([lane("a", over("a")).dispatch(brief("implementer")), lane("b", over("b")).dispatch(brief("code_reviewer"))]);
    expect(caps).toEqual({ a: 8.1, b: 0.9 });
    expect(store.listEffects(RUN).map((e) => [e.groupId, e.reservedUsd])).toEqual([["a", 9], ["b", 1]]);
    expect(store.settledSpendUsd(RUN)).toBe(9.9);
  });

  test("whatever two lanes ask for, 10% over both caps never goes over the limit", () => {
    const amounts = [0.01, 0.02, 0.05, 0.5, 1.19, 1.8, 4.5, 4.8, 6, 9];
    let together = 0;
    for (const limitUsd of [0.02, 0.03, 0.11, 1, 10]) {
      for (const wantA of amounts) for (const minA of amounts.filter((usd) => usd <= wantA)) for (const wantB of amounts) {
        const granted = [reserve("a", { limitUsd, minUsd: minA, wantUsd: wantA }), reserve("b", { limitUsd, minUsd: 0.004, wantUsd: wantB })].flatMap((r) => (r.kind === "granted" ? [r] : []));
        for (const { effectId, usd, capUsd } of granted) {
          expect(capUsd).toBeGreaterThan(0);
          expect(capUsd).toBeLessThanOrEqual(usd * 0.9 + 1e-9);
          store.settleEffect(effectId, "failed", 0);
        }
        expect(granted.reduce((sum, r) => sum + r.usd, 0)).toBeLessThanOrEqual(limitUsd + 1e-9);
        expect(granted.reduce((sum, r) => sum + r.capUsd * 1.1, 0)).toBeLessThanOrEqual(limitUsd + 1e-9);
        if (granted.length === 2) together++;
      }
    }
    expect(together).toBeGreaterThan(100);
  });

  test("when the price is close to what is asked for, the headroom is set aside on top", () => {
    expect(reserve("a", { minUsd: 2, wantUsd: 2 })).toMatchObject({ kind: "granted", usd: 2.23, capUsd: 2 });
  });

  test("the last cent goes to one call, and nobody else gets anything next to it", () => {
    spent(9.99);
    expect(reserve("a", { minUsd: 0.004, wantUsd: 0.01 })).toMatchObject({ kind: "granted", usd: 0.01, capUsd: 0.01 });
    expect(reserve("b", { minUsd: 0.004, wantUsd: 0.01 })).toMatchObject({ kind: "wait" });
  });

  test("two cents are one call with headroom and not two without", () => {
    spent(9.98);
    expect(reserve("a", { minUsd: 0.004, wantUsd: 0.01 })).toMatchObject({ kind: "granted", usd: 0.02, capUsd: 0.01 });
    expect(reserve("b", { minUsd: 0.004, wantUsd: 0.01 })).toMatchObject({ kind: "wait" });
  });

  test("a lane alone is told all that is set aside for it, as before", () => {
    expect(reserve("a", { activeLanes: 1, capShare: 1 })).toMatchObject({ kind: "granted", usd: 9, capUsd: 9 });
  });
});
