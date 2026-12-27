import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dispatchWithBackpressure } from "../src/factory/concurrency.ts";
import { refuseAgent } from "../src/factory/decision-guard.ts";
import type { TokenUsage, WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { createGoalMeteredDriver, type GoalMeteredDriverOptions } from "../src/goal/metered-driver.ts";
import { GOAL_DB_VERSION, GoalStore, resolveGoalDbPath } from "../src/goal/store.ts";
import type { GoalGroupRecord, GoalRunRecord } from "../src/goal/types.ts";
import { readSpend, recordCall, sumUsd } from "../src/spend/ledger.ts";
import { chooseLimit, SpendLimit, SpendLimitReached } from "../src/spend/limit.ts";

const RUN = "goal-g-run1";
let dir: string;
let previousStateDir: string | undefined;
const stores: GoalStore[] = [];

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-goal-2a-")));
  previousStateDir = process.env.SDD_GLOBAL_STATE_DIR;
  process.env.SDD_GLOBAL_STATE_DIR = path.join(dir, ".state");
  fs.writeFileSync(path.join(dir, ".gitignore"), ".state/\n");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@local", "commit", "-qm", "init"]]) {
    expect(Bun.spawnSync(["git", ...args], { cwd: dir }).exitCode).toBe(0);
  }
});
afterEach(() => {
  while (stores.length > 0) stores.pop()!.close();
  if (previousStateDir === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = previousStateDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

function openStore(): GoalStore {
  const store = new GoalStore(dir, "p", "g");
  stores.push(store);
  return store;
}

const run = (over: Partial<GoalRunRecord> = {}): GoalRunRecord => ({
  goalId: "g", runId: RUN, specSha: "spec", verificationPlanSha: "vplan", planRevision: 1, baseBranch: "main", baseSha: "base", candidateSha: null, candidateTreeSha: null,
  verifiedBaseSha: null, initiativeId: "goal-g", worktreeDir: null, branchName: null, status: "EXECUTING", repairsUsed: 0, baseRefreshesUsed: 0, spentUsd: 0, limitUsd: 10,
  problemCode: null, problemDetail: null, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", ...over,
});

const brief = (over: Partial<WorkerBrief> = {}): WorkerBrief => ({
  runId: RUN, role: "implementer", stage: "implementation", model: "claude-sonnet-5-5", effort: "medium", cwd: dir, workerPreamblePath: "w.md", pointers: [], objective: "x", timeoutMs: 60_000, ...over,
});
const cost = (usd: number): TokenUsage => ({ inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: usd, source: "cli", basis: "reported" });
const passed = (usd: number): WorkerResult => ({ ok: true, summary: "ok", durationMs: 5_000, usage: cost(usd) });
const rateLimited = (usd: number): WorkerResult => ({ ok: false, summary: "", error: "HTTP 429 Too Many Requests", durationMs: 5_000, usage: cost(usd) });

/** A paid tool that gives these answers one after another. */
function tool(...answers: Array<WorkerResult | Error>): { driver: WorkerDriver; seen: WorkerBrief[] } {
  const seen: WorkerBrief[] = [];
  return {
    seen,
    driver: {
      id: "claude-cli",
      dispatch: async (b) => {
        seen.push(b);
        const answer = answers[seen.length - 1];
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
  };
}

/** Enough calls that the expensive case costs exactly `usd`. They belong to other work. */
function knownPrice(usd: number, role = "implementer", stage = "implementation", kind: "first" | "review" = "first"): void {
  for (let i = 0; i < 8; i++) {
    recordCall(dir, {
      source: "factory", project: "p", initiative: "earlier", run: "r", stage, role, kind, loop: stage, attempt: 1, driver: "claude-cli", model: "claude-sonnet-5-5", effort: "medium",
      input: 10, cache_write: 0, cache_write_hour: 0, cache_read: 0, output: 10, seconds: 5, usd, basis: "reported", outcome: "pass",
    });
  }
}

const metered = (store: GoalStore, driver: WorkerDriver, over: Partial<GoalMeteredDriverOptions> = {}): WorkerDriver =>
  createGoalMeteredDriver({ driver, store, runId: RUN, planRevision: 1, groupId: "g1", initiativeId: "init-g1-aaa", limitUsd: 10, ledger: { rootDir: dir, project: "p" }, ...over });

const retrying = (attempt: WorkerDriver): WorkerDriver => ({
  id: attempt.id,
  dispatch: (b) => dispatchWithBackpressure(() => attempt.dispatch(b), b, { stateDir: path.join(dir, ".state/bp"), driverId: attempt.id, maxRetries: 3, baseDelayMs: 1, maxDelayMs: 2, sleep: async () => {} }),
});

function spend(store: GoalStore, effectId: string, initiativeId: string, usd: number, status: "completed" | "failed" | "abandoned" = "completed", groupId = "g1"): void {
  store.recordEffectIntent({ effectId, runId: RUN, planRevision: 1, groupId, initiativeId, stepId: "s", attempt: 1, inputDigest: "d", effectClass: "paid_llm", reservedUsd: usd });
  store.settleEffect(effectId, status, usd);
}

/** The tables exactly as Phase 1 (4e6cbc5) made them. */
const PHASE_1_TABLES = `
  CREATE TABLE goal_runs (
    goal_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, spec_sha TEXT NOT NULL, verification_plan_sha TEXT, plan_revision INTEGER NOT NULL DEFAULT 1,
    base_branch TEXT NOT NULL, base_sha TEXT NOT NULL, candidate_sha TEXT, candidate_tree_sha TEXT, verified_base_sha TEXT, initiative_id TEXT NOT NULL,
    worktree_dir TEXT, branch_name TEXT, status TEXT NOT NULL, repairs_used INTEGER NOT NULL DEFAULT 0, base_refreshes_used INTEGER NOT NULL DEFAULT 0,
    spent_usd REAL NOT NULL DEFAULT 0, limit_usd REAL, problem_code TEXT, problem_detail TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE effects (
    effect_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, plan_revision INTEGER NOT NULL, group_id TEXT NOT NULL, step_id TEXT NOT NULL, attempt INTEGER NOT NULL,
    input_digest TEXT NOT NULL, effect_class TEXT NOT NULL, status TEXT NOT NULL, pid INTEGER, process_start_time TEXT, reserved_usd REAL NOT NULL DEFAULT 0,
    settled_usd REAL NOT NULL DEFAULT 0, metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE proofs (
    proof_key TEXT PRIMARY KEY, outcome_id TEXT NOT NULL, candidate_sha TEXT NOT NULL, tree_sha TEXT NOT NULL, checker_blobs_sha TEXT NOT NULL,
    verification_plan_sha TEXT NOT NULL, allowlisted_env_digest TEXT NOT NULL, verdict TEXT NOT NULL, tests_executed INTEGER NOT NULL, tests_passed INTEGER NOT NULL,
    tests_failed INTEGER NOT NULL, tests_skipped INTEGER NOT NULL, metric_value REAL, reused_from_cache INTEGER NOT NULL DEFAULT 0, summary TEXT NOT NULL,
    details_json TEXT NOT NULL DEFAULT '{}', verified_at TEXT NOT NULL
  );
  CREATE TABLE coordinator_lock (
    lock_name TEXT PRIMARY KEY, owner_id TEXT NOT NULL, host TEXT NOT NULL, pid INTEGER NOT NULL, process_start_time TEXT, acquired_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL
  );
  CREATE TABLE pending_edits (
    run_id TEXT NOT NULL, plan_revision INTEGER NOT NULL, task_id TEXT NOT NULL, stage TEXT NOT NULL, base_sha TEXT NOT NULL, work_dir TEXT NOT NULL,
    branch_name TEXT NOT NULL, reviewed_tree_sha TEXT NOT NULL, result_json TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (run_id, plan_revision, task_id, stage, base_sha)
  );
  CREATE TABLE approvals (
    id INTEGER PRIMARY KEY AUTOINCREMENT, goal_id TEXT NOT NULL, run_id TEXT NOT NULL, gate_id TEXT NOT NULL, actor TEXT NOT NULL, candidate_sha TEXT NOT NULL,
    plan_revision INTEGER NOT NULL, spec_sha TEXT NOT NULL, verification_plan_sha TEXT, notes TEXT, approved_at TEXT NOT NULL
  );
  INSERT INTO goal_runs VALUES ('g', '${RUN}', 'spec', 'vplan', 3, 'main', 'base', 'cand', 'tree', NULL, 'goal-g', '/wt', 'goal/g', 'EXECUTING', 1, 0, 2.5, 10, NULL, NULL, 't0', 't1');
  INSERT INTO effects VALUES ('e1', '${RUN}', 3, 'default', 'planning:planner', 1, 'dig', 'paid_llm', 'completed', 42, 'start', 3, 2.5, '{"role":"planner"}', 't0', 't1');
  INSERT INTO effects VALUES ('e2', 'run-that-is-gone', 1, 'default', 's', 1, 'dig', 'paid_llm', 'failed', NULL, NULL, 0, 1, '{}', 't0', 't1');
  INSERT INTO pending_edits VALUES ('${RUN}', 3, 'T-01', 'implementation', 'base', '/wt/t1', 'b1', 'tree1', '{"ok":true}', 't1');
  INSERT INTO pending_edits VALUES ('${RUN}', 3, 'T-02', 'implementation', 'base', '/wt/t2', 'b2', 'tree2', '{"ok":true}', 't1');
  INSERT INTO approvals VALUES (7, 'g', '${RUN}', 'gate_6_promote', 'lead', 'cand', 3, 'spec', 'vplan', NULL, 't1');
`;

function inDatabase<T>(work: (db: Database) => T): T {
  const db = new Database(resolveGoalDbPath(dir, "p", "g"), { create: true });
  try {
    return work(db);
  } finally {
    db.close();
  }
}
const describeSchema = () =>
  inDatabase((db) => {
    const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((t) => t.name);
    return Object.fromEntries(
      tables.map((t) => [t, (db.query(`PRAGMA table_info(${t})`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number }>).map(({ name, type, notnull, dflt_value, pk }) => [name, type, notnull, dflt_value, pk].join(" ")).sort()]),
    );
  });
const versionOf = () => inDatabase((db) => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version);

describe("The goal database", () => {
  for (const version of [0, 1]) {
    test(`a Phase 1 database with version ${version} is upgraded without losing a row`, () => {
      inDatabase((db) => db.exec(`${PHASE_1_TABLES} PRAGMA user_version = ${version};`));
      const store = openStore();

      expect(versionOf()).toBe(GOAL_DB_VERSION);
      expect(store.getRun("g")).toMatchObject({ runId: RUN, planRevision: 3, candidateSha: "cand", spentUsd: 2.5, limitUsd: 10, status: "EXECUTING", deliveryMode: "local_handoff", deliveryPhase: "none", executionPlanSha: null, prId: null, mergedSha: null });
      expect(store.getEffect("e1")).toMatchObject({ groupId: "default", initiativeId: "goal-g", settledUsd: 2.5, pid: 42, metadata: { role: "planner" } });
      expect(store.getEffect("e2")).toMatchObject({ initiativeId: null, settledUsd: 1 });
      const key = { runId: RUN, planRevision: 3, stage: "implementation", baseSha: "base" };
      expect(store.getPendingEdit({ ...key, taskId: "T-01" })).toMatchObject({ groupId: "default", workDir: "/wt/t1", reviewedTreeSha: "tree1", updatedAt: "t1" });
      expect(store.getPendingEdit({ ...key, taskId: "T-02", groupId: "default" })?.branchName).toBe("b2");
      expect(store.getPendingEdit({ ...key, taskId: "T-02", groupId: "g1" })).toBeNull();
      expect(store.listApprovals("g")).toMatchObject([{ id: 7, executionPlanSha: null, verifiedBaseSha: null }]);

      // Opening it again changes nothing
      expect(openStore().getPendingEdit({ ...key, taskId: "T-01" })?.workDir).toBe("/wt/t1");
    });
  }

  test("new and upgraded databases have the same tables", () => {
    openStore().close();
    stores.pop();
    const fresh = describeSchema();
    fs.rmSync(path.dirname(resolveGoalDbPath(dir, "p", "g")), { recursive: true });
    inDatabase((db) => db.exec(PHASE_1_TABLES));
    openStore();
    expect(describeSchema()).toEqual(fresh);
    expect(Object.keys(fresh)).toEqual(["approvals", "coordinator_lock", "effects", "evidence_recordings", "goal_delivery_history", "goal_friction_events", "goal_groups", "goal_observer_events", "goal_runs", "goal_steering_notes", "pending_edits", "plan_approvals", "proofs", "provisional_findings", "settled_findings"]);
  });

  test("an upgrade that fails leaves the old database as it was", () => {
    // The name that the upgrade needs is taken, so it fails after it has added columns
    inDatabase((db) => db.exec(`${PHASE_1_TABLES} CREATE TABLE pending_edits_v2 (x TEXT);`));
    const before = describeSchema();
    expect(() => new GoalStore(dir, "p", "g")).toThrow(/pending_edits_v2/);
    expect([versionOf(), describeSchema()]).toEqual([0, before]);
  });

  test("a database from a newer version is refused, not changed", () => {
    inDatabase((db) => db.exec("PRAGMA user_version = 99;"));
    expect(() => new GoalStore(dir, "p", "g")).toThrow(/newer version of sdd/);
    expect(versionOf()).toBe(99);
  });

  test("an up-to-date database can be opened and read while another process writes to it", () => {
    openStore().upsertRun(run());
    const writer = new Database(resolveGoalDbPath(dir, "p", "g"));
    try {
      writer.exec("BEGIN IMMEDIATE;");
      const started = performance.now();
      expect(openStore().getRun("g")?.runId).toBe(RUN);
      expect(performance.now() - started).toBeLessThan(4_000); // The lock would take 5 seconds to give up
    } finally {
      writer.close();
    }
  });

  test("callers from Phase 1 do not wipe delivery fields they do not know, a new run starts without them", () => {
    const store = openStore();
    store.upsertRun(run({ executionPlanSha: "eplan", deliveryMode: "mode_b_pr", deliveryPhase: "pr_open", prProvider: "github", prRepo: "o/r", prId: "5", prUrl: "u", prHeadSha: "h" }));
    expect(store.upsertRun(run({ status: "ENVIRONMENT_FAILURE" }))).toMatchObject({ deliveryPhase: "pr_open", prId: "5" });
    expect(store.getRun("g")).toMatchObject({ status: "ENVIRONMENT_FAILURE", executionPlanSha: "eplan", deliveryMode: "mode_b_pr", deliveryPhase: "pr_open", prProvider: "github", prRepo: "o/r", prId: "5", prUrl: "u", prHeadSha: "h", mergedSha: null });
    store.upsertRun(run({ prId: null }));
    expect(store.getRun("g")).toMatchObject({ prId: null, prUrl: "u" });
    store.upsertRun(run({ runId: "another" }));
    expect(store.getRun("g")).toMatchObject({ deliveryMode: "local_handoff", deliveryPhase: "none", executionPlanSha: null, prUrl: null });
  });

  test("groups keep their pending edits and completed calls apart", () => {
    const store = openStore();
    const key = { runId: RUN, planRevision: 1, taskId: "T-01", stage: "implementation", baseSha: "base" };
    const edit = { branchName: "b", reviewedTreeSha: "t", resultJson: "{}" };
    store.savePendingEdit({ ...key, ...edit, workDir: "/default" });
    store.savePendingEdit({ ...key, ...edit, groupId: "g1", workDir: "/g1" });
    store.clearPendingEdit(key);
    expect([store.getPendingEdit(key), store.getPendingEdit({ ...key, groupId: "g1" })?.workDir]).toEqual([null, "/g1"]);

    spend(store, "e1", "init-g1-aaa", 1);
    expect(store.findCompletedEffect(RUN, 1, "s", "d")).toBeNull();
    expect(store.findCompletedEffect(RUN, 1, "s", "d", "g1")?.effectId).toBe("e1");
  });
});

describe("The budget of a goal run counts everything, whatever is planned again", () => {
  test("a group that spent $8 of $10 and is planned again has $2 left, then nothing", async () => {
    const store = openStore();
    for (let i = 0; i < 5; i++) knownPrice(1); // So many that the call of $8 stays the exception
    const first = tool(passed(8));
    await metered(store, first.driver).dispatch(brief());
    expect(first.seen).toHaveLength(1);

    const again = { initiativeId: "init-g1-bbb" };
    expect(store.computeRemainingLimitForInitiative(RUN, "init-g1-bbb", 10)).toBe(2);
    await metered(store, tool(passed(2)).driver, again).dispatch(brief());
    expect(store.totalCommittedSpendUsd(RUN)).toBe(10);

    // Planned once more: nothing is left, and that is not rounded up to a cent
    expect(store.computeRemainingLimitForInitiative(RUN, "init-g1-ccc", 10)).toBe(0);
    // The limit of `bbb` for all its calls is still $2, and its ledger says that they are spent
    expect(store.computeRemainingLimitForInitiative(RUN, "init-g1-bbb", 10)).toBe(2);
    for (const initiativeId of ["init-g1-aaa", "init-g1-bbb", "init-g1-ccc"]) {
      const { driver, seen } = tool(passed(0));
      await expect(metered(store, driver, { initiativeId }).dispatch(brief())).rejects.toBeInstanceOf(SpendLimitReached);
      expect(seen).toHaveLength(0);
    }
    expect(store.listEffects(RUN)).toHaveLength(2);
  });

  test("abandoned and running calls count for every initiative, null means no limit, and less than nothing stays so", () => {
    const store = openStore();
    spend(store, "e1", "init-a", 3);
    spend(store, "e2", "init-a", 2, "abandoned");
    spend(store, "e3", "init-b", 1, "failed", "g2");
    store.recordEffectIntent({ effectId: "e4", runId: RUN, planRevision: 1, groupId: "g1", initiativeId: "init-a", stepId: "s", attempt: 1, inputDigest: "d", effectClass: "paid_llm", reservedUsd: 0.5 });
    expect(store.totalCommittedSpendUsd(RUN)).toBe(6.5);
    expect(store.nonAbandonedSettledSpendForInitiative(RUN, "init-a")).toBe(3);
    expect(store.computeRemainingLimitForInitiative(RUN, "init-a", 10)).toBe(6.5);
    expect(store.computeRemainingLimitForInitiative(RUN, "init-b", 10)).toBe(4.5);
    expect(store.computeRemainingLimitForInitiative(RUN, "init-c", 5)).toBe(-1.5);
    expect(store.computeRemainingLimitForInitiative(RUN, "init-a", null)).toBeNull();
  });

  test("a call without an initiative belongs to the run's own one, but only in a goal without groups", () => {
    const store = openStore();
    store.upsertRun(run());
    const intent = { runId: RUN, planRevision: 1, stepId: "s", attempt: 1, inputDigest: "d", effectClass: "paid_llm" } as const;
    expect(store.recordEffectIntent({ ...intent, effectId: "a", groupId: "default" }).initiativeId).toBe("goal-g");
    expect(store.recordEffectIntent({ ...intent, effectId: "b", groupId: "g1" }).initiativeId).toBeNull();
    expect([store.getEffect("a")?.initiativeId, store.getEffect("b")?.initiativeId]).toEqual(["goal-g", null]);
  });

  test("money that only the database knows about counts as well", async () => {
    const store = openStore();
    knownPrice(1);
    spend(store, "e1", "init-g1-aaa", 9.5); // The ledger could not be written
    const { driver, seen } = tool(passed(1));
    await expect(metered(store, driver).dispatch(brief())).rejects.toBeInstanceOf(SpendLimitReached);
    expect(seen).toHaveLength(0);
  });

  test("calls side by side do not get the same dollar twice, also from two drivers", async () => {
    const store = openStore();
    knownPrice(4);
    const caps: Array<number | undefined> = [];
    const slow: WorkerDriver = { id: "claude-cli", dispatch: async (b) => (caps.push(b.maxCostUsd), await Bun.sleep(5), passed(4)) };
    const results = await Promise.allSettled([
      metered(store, slow).dispatch(brief({ taskId: "T-1", sharesLimitWith: 2 })),
      metered(store, slow, { groupId: "g2", initiativeId: "init-g2" }).dispatch(brief({ taskId: "T-2" })),
      metered(store, slow, { groupId: "g3", initiativeId: "init-g3" }).dispatch(brief({ taskId: "T-3" })),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
    expect(caps.reduce<number>((sum, cap) => sum + cap!, 0)).toBeLessThanOrEqual(10);
    expect(store.totalCommittedSpendUsd(RUN)).toBe(8);
  });

  test("a retry sees what other calls reserved in the meantime", async () => {
    const store = openStore();
    knownPrice(3);
    const { driver, seen } = tool(rateLimited(4), passed(3));
    const between = (attempt: WorkerDriver): WorkerDriver => ({
      id: attempt.id,
      dispatch: async (b) => {
        await attempt.dispatch(b);
        store.recordEffectIntent({ effectId: "other", runId: RUN, planRevision: 1, groupId: "g2", initiativeId: "init-g2", stepId: "s", attempt: 1, inputDigest: "d", effectClass: "paid_llm", reservedUsd: 5 });
        return attempt.dispatch(b);
      },
    });
    await expect(metered(store, driver, { withRetries: between }).dispatch(brief())).rejects.toBeInstanceOf(SpendLimitReached);
    expect(seen).toHaveLength(1); // $4 spent and $5 reserved leave $1 for a call of $3
  });
});

describe("The limit itself", () => {
  const work = () => ({ rootDir: dir, source: "factory" as const, project: "p", initiative: "i" });

  test("nothing left, or less than nothing, never starts a call, paid or not", async () => {
    for (const usd of [0, -3, Number.NaN]) {
      for (const id of ["claude-cli", "mock"] as const) {
        let calls = 0;
        const limit = new SpendLimit({ ...work(), limit: { usd, from: "--max-cost" } });
        await expect(limit.guard({ id, dispatch: async () => (calls++, passed(0)) }).dispatch(brief())).rejects.toBeInstanceOf(SpendLimitReached);
        expect(calls).toBe(0);
      }
    }
  });

  test("less than a cent is not rounded up to one for a paid tool", async () => {
    const dispatch = (usd: number, model: string) => {
      const { driver, seen } = tool(passed(0));
      return { seen, result: new SpendLimit({ ...work(), limit: { usd, from: "--max-cost" } }).guard(driver).dispatch(brief({ model })) };
    };
    knownPrice(0.001);
    const refused = dispatch(0.004, "claude-sonnet-5-5");
    await expect(refused.result).rejects.toBeInstanceOf(SpendLimitReached);
    expect(refused.seen).toHaveLength(0);
    const cent = dispatch(0.01, "claude-sonnet-5-5");
    await cent.result;
    expect(cent.seen[0].maxCostUsd).toBe(0.01);
  });

  test("a call that was let in does not start when another one has used up everything", async () => {
    knownPrice(1);
    const limit = new SpendLimit({ ...work(), limit: { usd: 10, from: "--max-cost" } });
    const gate = Promise.withResolvers<void>();
    let started = false;
    const waiting: WorkerDriver = { id: "claude-cli", dispatch: async (b) => (await gate.promise, (b as { onAttemptStart?: () => void }).onAttemptStart?.(), (started = true), passed(1)) };
    const second = limit.guard(waiting).dispatch(brief({ sharesLimitWith: 2 }));
    await limit.guard(tool(passed(11)).driver).dispatch(brief());
    gate.resolve();
    await expect(second).rejects.toBeInstanceOf(SpendLimitReached);
    expect(started).toBe(false);
  });

  test("a limit of 0 does not fall through to a higher one", () => {
    expect(chooseLimit(dir, { project: "p", initiative: "i", asked: 0, suggestedUsd: 9 })).toEqual({ usd: 0, from: "--max-cost" });
  });
});

describe("createGoalMeteredDriver", () => {
  test("ledger and database say the same: group, initiative, attempt, cost and process", async () => {
    const store = openStore();
    knownPrice(1);
    const spawning: WorkerDriver = { id: "claude-cli", dispatch: async (b) => (b.onSpawn?.(process.pid), expect(store.listPendingEffects(RUN)[0].reservedUsd).toBe(b.maxCostUsd!), passed(1.25)) };
    const pids: number[] = [];
    await metered(store, spawning, { metadata: { graphDigest: "abc" } }).dispatch(brief({ onSpawn: (pid) => pids.push(pid) }));
    const [effect] = store.listEffects(RUN);
    expect(effect).toMatchObject({ groupId: "g1", initiativeId: "init-g1-aaa", stepId: "implementation:implementer", attempt: 1, status: "completed", settledUsd: 1.25, reservedUsd: 9, pid: process.pid, metadata: { graphDigest: "abc", role: "implementer", driver: "claude-cli" } });
    expect(readSpend(dir).filter((r) => r.initiative === "init-g1-aaa")).toMatchObject([{ attemptId: effect.effectId, usd: 1.25 }]);
    expect(pids).toEqual([process.pid]);
  });

  test("a readonly call that was answered is replayed for free, also when nothing is left", async () => {
    const store = openStore();
    knownPrice(1, "code_reviewer", "review", "review");
    const { driver, seen } = tool(passed(10), passed(1), passed(1));
    const review = brief({ role: "code_reviewer", stage: "review", accessMode: "readonly", pointers: ["a.txt"] });
    const guarded = metered(store, driver);
    expect((await guarded.dispatch(review)).usage?.costUsd).toBe(10);
    const rows = readSpend(dir).length;

    const replayed = await guarded.dispatch(review);
    expect(replayed).toMatchObject({ ok: true, summary: "ok" });
    expect("usage" in replayed).toBe(false);
    expect([seen.length, readSpend(dir).length, store.listEffects(RUN).length, store.totalCommittedSpendUsd(RUN)]).toEqual([1, rows, 1, 10]);

    // Another group, another question or other files: not the same call, and there is no money for it
    await expect(metered(store, driver, { groupId: "g2" }).dispatch(review)).rejects.toBeInstanceOf(SpendLimitReached);
    await expect(guarded.dispatch({ ...review, objective: "y" })).rejects.toBeInstanceOf(SpendLimitReached);
    fs.writeFileSync(path.join(dir, "a.txt"), "two\n");
    await expect(guarded.dispatch(review)).rejects.toBeInstanceOf(SpendLimitReached);
    expect(seen).toHaveLength(1);
  });

  test("edits are never replayed, and neither is a call in a folder whose state is unknown", async () => {
    const store = openStore();
    knownPrice(1);
    knownPrice(1, "code_reviewer", "review", "review");
    const { driver, seen } = tool(passed(1), passed(1), passed(1), passed(1));
    const guarded = metered(store, driver);
    await guarded.dispatch(brief());
    await guarded.dispatch(brief());
    expect(store.listEffects(RUN).map((e) => e.attempt)).toEqual([1, 2]);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-no-git-"));
    try {
      const review = brief({ role: "code_reviewer", stage: "review", accessMode: "readonly", cwd: outside });
      await guarded.dispatch(review);
      await guarded.dispatch(review);
    } finally {
      fs.rmSync(outside, { recursive: true });
    }
    expect(seen).toHaveLength(4);
  });

  test("every try is an effect of its own; one that the limit refuses costs $0 and never starts", async () => {
    const store = openStore();
    knownPrice(1);
    const { driver, seen } = tool(rateLimited(1), rateLimited(1), passed(1));
    const call = metered(store, driver, { limitUsd: 2.5, withRetries: retrying }).dispatch(brief());
    await expect(call).rejects.toBeInstanceOf(SpendLimitReached);
    expect(seen).toHaveLength(2);
    const effects = store.listEffects(RUN);
    expect(effects.map((e) => [e.status, e.settledUsd])).toEqual([["failed", 1], ["failed", 1], ["failed", 0]]);
    expect(effects[2].metadata.neverStarted).toBe(true);
    expect(new Set(effects.map((e) => e.effectId)).size).toBe(3);
    expect(store.totalCommittedSpendUsd(RUN)).toBe(2);
    expect(sumUsd(readSpend(dir).filter((r) => r.initiative === "init-g1-aaa"))).toBe(2);
  });

  test("a try that is allowed gets what is left after the ones before it", async () => {
    const store = openStore();
    knownPrice(1);
    const { driver, seen } = tool(rateLimited(1), passed(1));
    await metered(store, driver, { withRetries: retrying }).dispatch(brief({ attemptId: "same" } as Partial<WorkerBrief>));
    expect(seen.map((b) => b.maxCostUsd)).toEqual([9, 8.1]);
    expect(store.listEffects(RUN).map((e) => [e.reservedUsd, e.settledUsd])).toEqual([[9, 1], [8.1, 1]]);
  });

  test("an error costs what the meter says, and nothing when the program is not installed", async () => {
    const store = openStore();
    knownPrice(1);
    const missing = Object.assign(new Error("Executable not found in $PATH: claude"), { code: "ENOENT", path: "claude" });
    await expect(metered(store, tool(missing).driver).dispatch(brief())).rejects.toThrow("not found");
    expect(store.totalCommittedSpendUsd(RUN)).toBe(0);
    const broken: WorkerDriver = { id: "claude-cli", dispatch: async (b) => (b.onUsage?.(cost(0.7)), Promise.reject(new Error("gone"))) };
    await expect(metered(store, broken).dispatch(brief())).rejects.toThrow("gone");
    expect(store.totalCommittedSpendUsd(RUN)).toBe(0.7);
  });

  test("without a limit calls are recorded all the same", async () => {
    const store = openStore();
    await metered(store, tool(passed(50)).driver, { limitUsd: null }).dispatch(brief());
    expect(store.totalCommittedSpendUsd(RUN)).toBe(50);
  });

  test("only calls that change something take the heavy slot, and it is given back", async () => {
    const store = openStore();
    knownPrice(1);
    const log: string[] = [];
    const governor = { acquireHeavySlot: async ({ owner }: { owner: string }) => (log.push(owner), { leaseId: "l", slotPath: "s", acquiredAt: "t", release: () => log.push("released") }) };
    const guarded = metered(store, tool(passed(1), new Error("gone")).driver, { governor });
    await guarded.dispatch(brief({ role: "stage_reviewer", accessMode: "readonly" }));
    expect(log).toEqual([]);
    await expect(guarded.dispatch(brief({ taskId: "T-1" }))).rejects.toThrow("gone");
    expect(log).toEqual(["init-g1-aaa:implementer:T-1", "released"]);

    const spent = store.totalCommittedSpendUsd(RUN);
    const full = { acquireHeavySlot: () => Promise.reject(new Error("no disk")) };
    await expect(metered(store, tool().driver, { governor: full }).dispatch(brief())).rejects.toThrow("no disk");
    expect(store.totalCommittedSpendUsd(RUN)).toBe(spent);
    expect(store.listPendingEffects(RUN)).toEqual([]);
  });
});

describe("Approvals, groups and findings", () => {
  test("a plan is approved without a candidate, and only exactly that plan in that run", () => {
    const store = openStore();
    const plan = { goalId: "g", runId: RUN, gateId: "gate_plan", planRevision: 1, specSha: "spec", verificationPlanSha: "vplan", executionPlanSha: "eplan" };
    const saved = store.recordPlanApproval({ ...plan, actor: "lead", notes: "go" });
    expect(store.hasCurrentPlanApproval(plan)).toEqual(saved);
    for (const other of [{ runId: "x" }, { gateId: "gate_oss_adoption" }, { planRevision: 2 }, { specSha: "x" }, { verificationPlanSha: null }, { executionPlanSha: "x" }]) {
      expect(store.hasCurrentPlanApproval({ ...plan, ...other })).toBeNull();
    }
    expect(store.listPlanApprovals("g")).toEqual([saved]);
    expect(store.listApprovals("g")).toEqual([]);
  });

  test("an approval is bound to its run, and to its execution plan and base when they are asked for", () => {
    const store = openStore();
    const candidate = { goalId: "g", runId: RUN, gateId: "gate_6_promote", candidateSha: "c", planRevision: 1, specSha: "spec", verificationPlanSha: "vplan" };
    const saved = store.recordApproval({ ...candidate, actor: "lead", executionPlanSha: "eplan", verifiedBaseSha: "base" });
    expect(store.hasCurrentApproval(candidate)).toEqual(saved); // As Phase 1 asks
    expect(store.hasCurrentApproval({ ...candidate, executionPlanSha: "eplan", verifiedBaseSha: "base" })).toEqual(saved);
    for (const other of [{ runId: "x" }, { executionPlanSha: "x" }, { executionPlanSha: null }, { verifiedBaseSha: "x" }, { verifiedBaseSha: null }]) {
      expect(store.hasCurrentApproval({ ...candidate, ...other })).toBeNull();
    }
    store.recordApproval({ ...candidate, candidateSha: "old", actor: "lead" });
    expect(store.hasCurrentApproval({ ...candidate, candidateSha: "old", executionPlanSha: "eplan" })).toBeNull();
  });

  test("groups are kept per revision, and a completed one is found by its hash", () => {
    const store = openStore();
    const group: Omit<GoalGroupRecord, "updatedAt"> = { runId: RUN, planRevision: 1, groupId: "g1", groupHash: "h1", engine: "direct-fix", initiativeId: "init-g1-h1", status: "executing", baseSha: "b", headSha: null, treeSha: null, repairsUsed: 0 };
    store.upsertGroup(group);
    store.upsertGroup({ ...group, groupId: "a-later-one", groupHash: "h2", engine: "sdd-full", status: "pending" });
    expect(store.findCompletedGroupByHash(RUN, "h1")).toBeNull();
    const done = store.upsertGroup({ ...group, status: "completed", headSha: "head", treeSha: "tree", repairsUsed: 1 });
    expect(store.getGroup(RUN, 1, "g1")).toEqual(done);
    store.upsertGroup({ ...group, planRevision: 2, status: "failed" });
    expect(store.findCompletedGroupByHash(RUN, "h1")).toEqual(done);
    expect(store.findCompletedGroupByHash("another-run", "h1")).toBeNull();
    expect(store.listGroups(RUN, 1).map((g) => g.groupId)).toEqual(["g1", "a-later-one"]);
    expect(store.listGroups(RUN)).toHaveLength(3);
    expect(store.getGroup(RUN, 3, "g1")).toBeNull();
  });

  test("settled findings are listed in order and recorded once", () => {
    const store = openStore();
    const finding = { runId: RUN, goalId: "g", groupId: "g1", initiativeId: "init-g1-aaa" };
    const findings = [{ ...finding, summary: "Close the file", filePath: "src/a.ts" }, { ...finding, summary: "Check the date" }];
    store.recordSettledFindings(findings);
    store.recordSettledFindings([...findings, { ...finding, groupId: "g2", summary: "Check the date" }]);
    expect(store.listSettledFindingsForRun(RUN).map((f) => [f.groupId, f.summary, f.filePath])).toEqual([["g1", "Close the file", "src/a.ts"], ["g1", "Check the date", null], ["g2", "Check the date", null]]);
    expect(store.listSettledFindingsForRun("another")).toEqual([]);
  });

  test("agents may not start a goal or decide what is learned from it", () => {
    const agent = { SDD_FACTORY_ROLE: "implementer" };
    for (const command of ["init", "learn", "plan", "run", "resume", "approve"]) {
      expect(refuseAgent("goal", command, agent)).toContain("Not available to you");
      expect(refuseAgent("goal", command, {})).toBeNull();
    }
    expect(refuseAgent("goal", "status", agent)).toBeNull();
  });
});
