import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { createGoalMeteredDriver, type GoalMeteredDriverOptions } from "../src/goal/metered-driver.ts";
import { type EffectBudget, GOAL_DB_VERSION, GoalStore, pendingCombinationOf, pendingCombinationToJson } from "../src/goal/store.ts";
import type { GoalGroupRecord, GoalPendingCombination, GoalRunRecord } from "../src/goal/types.ts";
import { recordCall } from "../src/spend/ledger.ts";
import { SpendLimitReached } from "../src/spend/limit.ts";

const RUN = "goal-g-run1";
const pathBefore = process.env.PATH;
const stateBefore = process.env.SDD_GLOBAL_STATE_DIR;

let sandbox: string;
let dir: string;
let store: GoalStore;

beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b-26a2-")));
  dir = path.join(sandbox, "project");
  fs.mkdirSync(dir);
  process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
  store = new GoalStore(dir, "p", "g");
});
afterEach(() => {
  store.close();
  process.env.PATH = pathBefore;
  if (stateBefore === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = stateBefore;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const run = (over: Partial<GoalRunRecord> = {}): GoalRunRecord => ({
  goalId: "g", runId: RUN, specSha: "spec", verificationPlanSha: "vplan", planRevision: 1, baseBranch: "main", baseSha: "base", candidateSha: null, candidateTreeSha: null,
  verifiedBaseSha: null, initiativeId: "goal-g", worktreeDir: null, branchName: null, status: "EXECUTING", repairsUsed: 0, baseRefreshesUsed: 0, spentUsd: 0, limitUsd: 10,
  problemCode: null, problemDetail: null, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", ...over,
});
const group = (over: Partial<GoalGroupRecord> = {}): Omit<GoalGroupRecord, "updatedAt"> => ({
  runId: RUN, planRevision: 1, groupId: "a", groupHash: "h", engine: "direct-fix", initiativeId: "init-a", status: "executing", baseSha: "b", headSha: "head", treeSha: "tree", repairsUsed: 1, ...over,
});
const inDatabase = <T>(work: (db: Database) => T): T => {
  const db = new Database(store.dbPath);
  try {
    return work(db);
  } finally {
    db.close();
  }
};

describe("#1: the combined test that is still owed", () => {
  const owed: GoalPendingCombination = { treeSha: "tree-ab", outputPaths: ["src/a.ts", "src/b.ts"], groupIds: ["a", "b"], passedTreeSha: null, updatedAt: "2026-12-01T00:00:00.000Z" };
  const saved = () => pendingCombinationOf(store.getRun("g")!);

  test("survives writers that do not know it, a new plan revision and a restart", () => {
    store.upsertRun(run({ pendingCombinationJson: pendingCombinationToJson(owed) }));
    store.upsertRun(run({ status: "PAUSED" }));
    store.upsertRun(run({ planRevision: 2, executionPlanSha: "plan-2" }));
    store.close();
    store = new GoalStore(dir, "p", "g");
    expect(saved()).toEqual(owed);
    store.upsertRun(run({ planRevision: 2, pendingCombinationJson: pendingCombinationToJson({ ...owed, passedTreeSha: owed.treeSha }) }));
    expect(saved()?.passedTreeSha).toBe("tree-ab");
    expect(store.upsertRun(run({ pendingCombinationJson: null })).pendingCombinationJson).toBeNull();
    store.upsertRun(run({ pendingCombinationJson: pendingCombinationToJson(owed) }));
    store.upsertRun(run({ runId: "another" }));
    expect(saved()).toBeNull();
  });

  test("something unreadable is an error, not a combination that was tested", () => {
    for (const broken of ["{", "{}", "[]", "null", JSON.stringify({ ...owed, groupIds: "a" }), JSON.stringify({ ...owed, passedTreeSha: 1 })]) {
      expect(() => pendingCombinationOf({ pendingCombinationJson: broken })).toThrow(/untested combination of groups .* cannot be read/);
    }
    expect([pendingCombinationOf({}), pendingCombinationOf({ pendingCombinationJson: null })]).toEqual([null, null]);
  });

  for (const from of [5, 6]) {
    test(`a database of version ${from} without the column gets it and keeps its rows`, () => {
      store.upsertRun(run({ candidateSha: "cand" }));
      store.close();
      inDatabase((db) => {
        db.exec("ALTER TABLE goal_runs DROP COLUMN pending_combination_json;");
        if (from === 5) {
          db.exec("ALTER TABLE goal_runs DROP COLUMN max_parallel_groups;");
          for (const name of ["worktree_dir", "branch_name", "integrated_sha", "integration_intent_json"]) db.exec(`ALTER TABLE goal_groups DROP COLUMN ${name};`);
        }
        db.exec(`PRAGMA user_version = ${from};`);
      });
      for (let time = 0; time < 2; time++) {
        store = new GoalStore(dir, "p", "g");
        expect(store.getRun("g")).toMatchObject({ candidateSha: "cand", pendingCombinationJson: null, maxParallelGroups: null });
        if (time === 0) store.close();
      }
      store.upsertRun(run({ pendingCombinationJson: pendingCombinationToJson(owed) }));
      expect(saved()).toEqual(owed);
      expect(inDatabase((db) => db.query("PRAGMA user_version").get())).toEqual({ user_version: GOAL_DB_VERSION });
    });
  }

  test("a goal that is up to date opens while another process writes, and a newer database is still refused", () => {
    const writer = new Database(store.dbPath);
    try {
      writer.exec("BEGIN IMMEDIATE;");
      const started = performance.now();
      new GoalStore(dir, "p", "g").close();
      expect(performance.now() - started).toBeLessThan(2_000);
      writer.exec("ROLLBACK;");
      writer.exec(`PRAGMA user_version = ${GOAL_DB_VERSION + 1};`);
    } finally {
      writer.close();
    }
    expect(() => new GoalStore(dir, "p", "g")).toThrow(/newer version of sdd/);
  });
});

describe("#9: a group that goes on under another plan revision", () => {
  const lane = { worktreeDir: "/wt/a", branchName: "goal-groups/g/a" };
  const edit = { runId: RUN, planRevision: 1, groupId: "a", taskId: "T-1", stage: "implementation", baseSha: "paused", workDir: "/wt/edit", branchName: "edit", reviewedTreeSha: "reviewed", resultJson: '{"paid":true}' };
  const key = { runId: RUN, groupId: "a", taskId: "T-1", stage: "implementation", baseSha: "paused" };
  const findings = () => store.listProvisionalFindings(RUN).map((f) => [f.planRevision, f.groupId, f.initiativeId, f.summary]);
  const find = (planRevision: number, groupId: string, initiativeId: string, summary: string) => store.appendProvisionalFindings(RUN, planRevision, groupId, initiativeId, [{ summary }]);

  beforeEach(() => {
    store.upsertRun(run());
    store.upsertGroup(group(lane));
    store.savePendingEdit(edit);
    find(1, "a", "init-a", "first");
    find(1, "a", "init-a", "second");
  });

  test("takes its paid edit and its findings along, and nobody else's", () => {
    store.savePendingEdit({ ...edit, groupId: "b" });
    store.savePendingEdit({ ...edit, runId: "another" });
    find(1, "a", "init-old", "of an earlier try");
    find(1, "b", "init-b", "of another group");
    const adopted = store.adoptGroupToRevision({ runId: RUN, fromRevision: 1, toRevision: 2, group: group() });
    expect(adopted).toMatchObject({ ...group(), ...lane, planRevision: 2 });
    expect(store.getGroup(RUN, 2, "a")).toEqual(adopted);

    expect(store.getPendingEdit({ ...key, planRevision: 1 })).toBeNull();
    expect(store.getPendingEdit({ ...key, planRevision: 2 })).toMatchObject({ ...edit, planRevision: 2 });
    expect(store.getPendingEdit({ ...key, groupId: "b", planRevision: 1 })).not.toBeNull();
    expect(store.getPendingEdit({ ...key, runId: "another", planRevision: 1 })).not.toBeNull();
    expect(findings()).toEqual([[2, "a", "init-a", "first"], [2, "a", "init-a", "second"], [1, "a", "init-old", "of an earlier try"], [1, "b", "init-b", "of another group"]]);
  });

  test("replaces what an earlier try left at the new revision", () => {
    store.upsertGroup(group({ planRevision: 2, worktreeDir: "/wt/stale", integratedSha: "stale", status: "failed" }));
    store.savePendingEdit({ ...edit, planRevision: 2, reviewedTreeSha: "stale" });
    find(2, "a", "init-a", "first");
    const adopted = store.adoptGroupToRevision({ runId: RUN, fromRevision: 1, toRevision: 2, group: group() });
    expect(adopted).toMatchObject({ ...lane, integratedSha: null, status: "executing" });
    expect(store.getPendingEdit({ ...key, planRevision: 2 })?.reviewedTreeSha).toBe("reviewed");
    expect(findings()).toEqual([[2, "a", "init-a", "first"], [2, "a", "init-a", "second"]]);
  });

  test("moves everything or nothing", () => {
    inDatabase((db) => db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON pending_edits BEGIN SELECT RAISE(ABORT, 'disk full'); END;"));
    expect(() => store.adoptGroupToRevision({ runId: RUN, fromRevision: 1, toRevision: 2, group: group() })).toThrow(/disk full/);
    expect(() => store.migratePendingEditsForGroup(RUN, 1, 2, "a", "init-a")).toThrow(/disk full/);
    expect(store.getGroup(RUN, 2, "a")).toBeNull();
    expect(findings()).toEqual([[1, "a", "init-a", "first"], [1, "a", "init-a", "second"]]);
    expect(store.getPendingEdit({ ...key, planRevision: 1 })).not.toBeNull();
  });

  test("the edits can stay behind, or be moved later without the group", () => {
    store.adoptGroupToRevision({ runId: RUN, fromRevision: 1, toRevision: 2, group: group(), migratePendingEdits: false });
    expect([store.getPendingEdit({ ...key, planRevision: 1 }) === null, findings()[0][0]]).toEqual([false, 2]);
    store.migratePendingEditsForGroup(RUN, 1, 2, "a", "init-a");
    expect(store.getPendingEdit({ ...key, planRevision: 2 })).toMatchObject({ baseSha: "paused", reviewedTreeSha: "reviewed" });
  });
});

describe("#10: settled findings of exact builds", () => {
  const settle = (groupId: string, initiativeId: string, summary: string, runId = RUN) => store.recordSettledFindings([{ runId, goalId: "g", groupId, initiativeId, summary }]);
  const ask = (...sources: Array<[string, string]>) =>
    store.listSettledFindingsForInitiatives(RUN, new Set(sources.map(([groupId, initiativeId]) => ({ groupId, initiativeId })))).map((f) => [f.initiativeId, f.summary]);

  test("a group on the first build of A never hears what the second one settled", () => {
    settle("a", "goal-g-a-rev1", "old");
    settle("a", "goal-g-a-rev2", "new");
    settle("c", "goal-g-a-rev1", "of another group");
    settle("a", "goal-g-a-rev1", "of another run", "another");
    expect(store.listSettledFindingsForGroups(RUN, ["a"])).toHaveLength(2);
    expect(ask(["a", "goal-g-a-rev1"])).toEqual([["goal-g-a-rev1", "old"]]);
    expect(ask(["a", "goal-g-a-rev2"])).toEqual([["goal-g-a-rev2", "new"]]);
    expect(ask(["a", "goal-g-a-rev2"], ["a", "goal-g-a-rev1"])).toEqual([["goal-g-a-rev1", "old"], ["goal-g-a-rev2", "new"]]);
    expect([ask(), ask(["b", "goal-g-a-rev1"])]).toEqual([[], []]);
  });

  test("what both builds settled is known for each of them, and told once", () => {
    for (let time = 0; time < 2; time++) for (const build of ["rev1", "rev2"]) settle("a", build, "Close the file");
    expect([ask(["a", "rev1"]), ask(["a", "rev2"])]).toEqual([[["rev1", "Close the file"]], [["rev2", "Close the file"]]]);
    expect([store.listSettledFindingsForRun(RUN), store.listSettledFindingsForGroups(RUN, ["a"])].map((f) => f.length)).toEqual([1, 1]);
  });
});

describe("#11: shares, cents and headroom", () => {
  let calls = 0;
  const reserve = (lane: string, over: Partial<EffectBudget>) =>
    store.reserveEffect(
      { effectId: `e${++calls}`, runId: RUN, planRevision: 1, groupId: lane, initiativeId: `init-${lane}`, stepId: "s", attempt: 1, inputDigest: "d", effectClass: "paid_llm" },
      { limitUsd: 10, activeLanes: 2, minUsd: 1, wantUsd: 9, ...over },
    );
  const spent = (usd: number) => {
    const { effectId } = store.recordEffectIntent({ effectId: `spent${++calls}`, runId: RUN, planRevision: 1, groupId: "x", initiativeId: "x", stepId: "s", attempt: 1, inputDigest: "d", effectClass: "paid_llm", reservedUsd: usd });
    store.settleEffect(effectId, "completed", usd);
  };
  const brief = (over: Partial<WorkerBrief> = {}): WorkerBrief => ({
    runId: RUN, role: "implementer", stage: "implementation", model: "claude-sonnet-5-5", effort: "medium", cwd: dir, workerPreamblePath: "w.md", pointers: [], objective: "x", timeoutMs: 60_000, ...over,
  });
  const passed = (usd: number): WorkerResult => ({ ok: true, summary: "ok", durationMs: 5_000, usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: usd, source: "cli", basis: "reported" } });
  /** Enough calls that the expensive case costs exactly `usd`. */
  const knownPrice = (usd: number, driver = "claude-cli") => {
    for (let i = 0; i < 8; i++) {
      recordCall(dir, {
        source: "factory", project: "p", initiative: "earlier", run: "r", stage: "implementation", role: "implementer", kind: "first", loop: "implementation", attempt: 1, driver, model: "claude-sonnet-5-5", effort: "medium",
        input: 10, cache_write: 0, cache_write_hour: 0, cache_read: 0, output: 10, seconds: 5, usd, basis: "reported", outcome: "pass",
      });
    }
  };
  const metered = (lane: string, driver: WorkerDriver, over: Partial<GoalMeteredDriverOptions> = {}): WorkerDriver =>
    createGoalMeteredDriver({ driver, store, runId: RUN, planRevision: 1, groupId: lane, initiativeId: `init-${lane}`, limitUsd: 10, ledger: { rootDir: dir, project: "p" }, activeLanes: () => 2, ...over });

  test("the last cent goes to a call that needs less, also when half a cent is its share", async () => {
    spent(9.99);
    for (const capShare of [undefined, 0.9]) {
      const res = reserve("a", { minUsd: 0.004, wantUsd: 0.01, capShare });
      expect(res).toMatchObject({ kind: "granted", usd: 0.01, capUsd: 0.01 });
      store.settleEffect((res as { effectId: string }).effectId, "failed", 0);
    }
    knownPrice(0.004);
    const caps: Array<number | undefined> = [];
    const res = await metered("a", { id: "claude-cli", dispatch: async (b) => (caps.push(b.maxCostUsd), passed(0.004)) }).dispatch(brief());
    expect([res.ok, caps]).toEqual([true, [0.01]]); // $0.00 would be no limit to the tool
    expect(store.settledSpendUsd(RUN)).toBe(9.994);
  });

  test("less than a cent is still refused, and next to a running call it is worth waiting", () => {
    spent(9.98);
    expect(reserve("a", { minUsd: 0.004, wantUsd: 0.01, limitUsd: 9.988 })).toMatchObject({ kind: "exceeded" });
    expect(reserve("a", { minUsd: 0.004, wantUsd: 0.01, activeLanes: 1 })).toMatchObject({ kind: "granted", usd: 0.01 });
    expect(reserve("b", { minUsd: 0.004, wantUsd: 0.01, activeLanes: 3 })).toMatchObject({ kind: "wait" });
  });

  test("a share that is too small only after its headroom gives way to all that is left", () => {
    expect(reserve("a", { minUsd: 4.8, capShare: 0.9 })).toMatchObject({ kind: "granted", usd: 9, capUsd: 8.1 });
    expect(reserve("b", { minUsd: 0.5, capShare: 0.9 })).toMatchObject({ kind: "granted", usd: 1, capUsd: 0.9 });
  });

  test("two lanes that both go a little over their cap stay within $10", async () => {
    knownPrice(1.19);
    const caps: number[] = [];
    const bothRun = Promise.withResolvers<void>();
    const over: WorkerDriver = {
      id: "claude-cli",
      dispatch: async (b) => {
        caps.push(b.maxCostUsd!);
        if (caps.length === 2) bothRun.resolve();
        await bothRun.promise;
        return passed(b.maxCostUsd! * 1.1);
      },
    };
    await Promise.all(["a", "b"].map((lane) => metered(lane, over).dispatch(brief())));
    expect(caps).toEqual([4.5, 4.5]);
    expect(store.listEffects(RUN).map((e) => e.reservedUsd)).toEqual([5, 5]);
    expect(store.settledSpendUsd(RUN)).toBeLessThanOrEqual(10);
  });

  test("a tool without a cap has its expensive case set aside, and is never told more than that", async () => {
    knownPrice(3, "codex-cli");
    const seen: Array<[number | undefined, number]> = [];
    const codex: WorkerDriver = { id: "codex-cli", dispatch: async (b) => (seen.push([b.maxCostUsd, store.listPendingEffects(RUN)[0].reservedUsd]), passed(1)) };
    await metered("a", codex).dispatch(brief({ maxCostUsd: 2 })); // It would go on after $2
    await metered("a", codex).dispatch(brief());
    expect(seen).toEqual([[2, 3], [4.5, 4.5]]);
    spent(6);
    await expect(metered("a", codex).dispatch(brief())).rejects.toBeInstanceOf(SpendLimitReached); // $2 are left
  });
});

describe("The owner lock", () => {
  const START = "Tue Dec  1 00:00:00 2026";
  const own = (owner: string, pid: number, start: string | null) =>
    inDatabase((db) => db.query("INSERT OR REPLACE INTO coordinator_lock VALUES ('coordinator', ?, ?, ?, ?, 't', 't')").run(owner, os.hostname(), pid, start));
  const owner = () => inDatabase((db) => (db.query("SELECT owner_id FROM coordinator_lock").get() as { owner_id: string } | null)?.owner_id);
  /** Runs `code` with the goal's database each time somebody asks when a process was started. */
  function whenAsked(code: string): string {
    const log = path.join(sandbox, "asked");
    fs.writeFileSync(path.join(sandbox, "probe.ts"), `
      import { Database } from "bun:sqlite";
      import fs from "node:fs";
      const db = new Database(${JSON.stringify(store.dbPath)});
      db.exec("PRAGMA busy_timeout = 0;");
      try {
        ${code}
        fs.appendFileSync(${JSON.stringify(log)}, "written\\n");
      } catch (err) {
        fs.appendFileSync(${JSON.stringify(log)}, err.message + "\\n");
      }
      console.log(${JSON.stringify(START)});
    `);
    fs.mkdirSync(path.join(sandbox, "bin"));
    fs.writeFileSync(path.join(sandbox, "bin", "ps"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(sandbox, "probe.ts")}"\n`, { mode: 0o755 });
    process.env.PATH = `${path.join(sandbox, "bin")}:${pathBefore}`;
    return log;
  }

  test("others can write while it is found out whether the owner lives, and a dead one is replaced", () => {
    own("dead", process.pid, "Mon Nov 30 00:00:00 2026"); // The number belongs to another process now
    const log = whenAsked(`db.exec("BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS other (x); COMMIT;");`);
    const lock = store.acquireOwnerLock();
    expect(fs.readFileSync(log, "utf8")).toBe("written\nwritten\n"); // For this process, and for the owner
    expect(owner()).toBe(lock.ownerId);
    lock.release();
    expect(owner()).toBeUndefined();
  });

  test("who takes the lock over in the meantime keeps it", () => {
    own("dead", process.pid, "Mon Nov 30 00:00:00 2026");
    whenAsked(`db.query("UPDATE coordinator_lock SET owner_id = 'quicker', process_start_time = ?").run(${JSON.stringify(START)});`);
    // The first question is about this process itself, so the row has to change after the second one only
    const probe = path.join(sandbox, "probe.ts");
    fs.writeFileSync(probe, fs.readFileSync(probe, "utf8").replace("db.query(", `if (fs.existsSync(${JSON.stringify(path.join(sandbox, "asked"))})) db.query(`));
    expect(() => store.acquireOwnerLock()).toThrow(/already running .*owner=quicker/);
    expect(owner()).toBe("quicker");
  });

  test("a process that is gone does not keep the lock, a living one does", () => {
    const gone = Bun.spawnSync(["true"]).pid;
    own("gone", gone, null);
    const lock = store.acquireOwnerLock();
    expect(() => store.acquireOwnerLock()).toThrow(/already running/);
    expect(owner()).toBe(lock.ownerId);
    lock.release();
  });
});
