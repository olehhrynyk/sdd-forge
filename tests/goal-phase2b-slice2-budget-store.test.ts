import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeCliDriver } from "../src/factory/drivers/index.ts";
import { type HostCapacitySnapshot, ResourceGovernor } from "../src/factory/resource-governor.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { type DirectFixEngineOptions, restoreTrackedRunLogs, runManagedDirectFixGroup } from "../src/goal/engines/direct-fix.ts";
import { createGoalMeteredDriver, type GoalMeteredDriverOptions } from "../src/goal/metered-driver.ts";
import { type EffectBudget, type EffectIntent, GOAL_DB_VERSION, GoalStore, integrationIntentOf, integrationIntentToJson } from "../src/goal/store.ts";
import type { GoalGroupRecord, GoalIntegrationIntent, GoalRunRecord } from "../src/goal/types.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { recordCall } from "../src/spend/ledger.ts";
import { SpendLimitReached } from "../src/spend/limit.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const RUN = "goal-g-run1";
const SRC = path.resolve(import.meta.dir, "../src");
const GIB = 1024 ** 3;
const HOST: HostCapacitySnapshot = {
  platform: "darwin", enforcementTier: "host-unrestricted", cpuCores: 8, loadAvg1m: 1, totalMemoryBytes: 32 * GIB, availableMemoryBytes: 16 * GIB,
  memoryPressure: "normal", freeDiskBytes: 100 * GIB, sampledAt: "2026-12-01T00:00:00.000Z",
};
const ENV = ["SDD_GLOBAL_STATE_DIR", "SDD_HEAVY_LEASE_ID", "SDD_CLAUDE_BIN", "SDD_TEST_OUT"];
const envBefore = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));

let sandbox: string;
let dir: string;
let store: GoalStore;
const pids: number[] = [];

const git = (cwd: string, ...args: string[]): string => {
  const proc = runCommand(["git", "-c", "user.name=t", "-c", "user.email=t@local", ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
};
const write = (root: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};
const read = (root: string, file: string) => fs.readFileSync(path.join(root, file), "utf8");
const commitAll = (cwd: string): string => {
  git(cwd, "add", "-A", "-f");
  git(cwd, "commit", "-qm", "change");
  return git(cwd, "rev-parse", "HEAD");
};
async function until(what: string, holds: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await Bun.sleep(10);
  }
}

beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b-budget-")));
  dir = path.join(sandbox, "project");
  for (const name of ENV) delete process.env[name];
  process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
  write(dir, "a.txt", "one\n");
  git(dir, "init", "-q", "-b", "main");
  commitAll(dir);
  store = new GoalStore(dir, "p", "g");
});
afterEach(() => {
  store.close();
  for (const pid of pids.splice(0)) {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // Already gone
      }
    }
  }
  for (const name of ENV) {
    if (envBefore[name] === undefined) delete process.env[name];
    else process.env[name] = envBefore[name];
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const run = (over: Partial<GoalRunRecord> = {}): GoalRunRecord => ({
  goalId: "g", runId: RUN, specSha: "spec", verificationPlanSha: "vplan", planRevision: 1, baseBranch: "main", baseSha: "base", candidateSha: null, candidateTreeSha: null,
  verifiedBaseSha: null, initiativeId: "goal-g", worktreeDir: null, branchName: null, status: "EXECUTING", repairsUsed: 0, baseRefreshesUsed: 0, spentUsd: 0, limitUsd: 10,
  problemCode: null, problemDetail: null, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", ...over,
});
const group = (over: Partial<GoalGroupRecord> = {}): Omit<GoalGroupRecord, "updatedAt"> => ({
  runId: RUN, planRevision: 1, groupId: "a", groupHash: "h", engine: "direct-fix", initiativeId: "init-a", status: "executing", baseSha: "b", headSha: null, treeSha: null, repairsUsed: 0, ...over,
});

// --- 1. The database ------------------------------------------------------------------------------------------------

describe("Version 6 of the goal's database", () => {
  /** What each version added, so that a new file can be taken back to an old one. */
  const ADDED: Array<{ version: number; columns: Record<string, string[]>; tables: string[] }> = [
    { version: 6, columns: { goal_groups: ["worktree_dir", "branch_name", "integrated_sha", "integration_intent_json"], goal_runs: ["max_parallel_groups", "pending_combination_json"], settled_findings: ["integrated_sha"] }, tables: [] },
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

  for (const version of [1, 2, 3, 4, 5]) {
    test(`a database of version ${version} is upgraded with its rows, also when it is done twice`, () => {
      store.upsertRun(run({ candidateSha: "cand", spentUsd: 2.5 }));
      store.upsertGroup(group({ status: "completed" }));
      store.close();
      inDatabase((db) => {
        for (const added of ADDED.filter((a) => a.version > version)) {
          for (const [table, names] of Object.entries(added.columns)) for (const name of names) db.exec(`ALTER TABLE ${table} DROP COLUMN ${name};`);
          for (const table of added.tables) db.exec(`DROP TABLE ${table};`);
        }
        db.exec(`PRAGMA user_version = ${version};`);
      });
      expect(columnsOf("goal_runs")).not.toContain("max_parallel_groups");

      for (let time = 0; time < 2; time++) {
        store = new GoalStore(dir, "p", "g");
        expect([GOAL_DB_VERSION, versionOf()]).toEqual([10, 10]);
        expect(columnsOf("goal_groups")).toEqual(expect.arrayContaining(["worktree_dir", "branch_name", "integrated_sha", "integration_intent_json"]));
        expect(columnsOf("goal_runs").filter((c) => c === "max_parallel_groups")).toHaveLength(1);
        expect(store.getRun("g")).toMatchObject({ candidateSha: "cand", spentUsd: 2.5, maxParallelGroups: null });
        // Version 1 had no groups
        expect(store.listGroups(RUN)).toMatchObject(version === 1 ? [] : [{ groupId: "a", status: "completed", worktreeDir: null, branchName: null, integratedSha: null, integrationIntentJson: null }]);
        // Interrupted before the version was written
        store.close();
        inDatabase((db) => db.exec(`PRAGMA user_version = ${version};`));
      }
      store = new GoalStore(dir, "p", "g");
    });
  }

  test("how many groups may run at once is kept for the run; null and a new run clear it", () => {
    store.upsertRun(run({ maxParallelGroups: 3 }));
    expect(store.upsertRun(run({ status: "PAUSED" })).maxParallelGroups).toBe(3);
    expect(store.getRun("g")?.maxParallelGroups).toBe(3);
    expect(store.upsertRun(run({ runId: "another" })).maxParallelGroups).toBeNull();
    store.upsertRun(run({ maxParallelGroups: 2 }));
    expect(store.upsertRun(run({ maxParallelGroups: null })).maxParallelGroups).toBeNull();
  });
});

describe("The life of a group that is built next to others", () => {
  const intent: GoalIntegrationIntent = { oldHeadSha: "old", groupHeadSha: "head", expectedTreeSha: "tree", createdAt: "now" };
  const lane = { worktreeDir: "/wt/a", branchName: "goal-groups/g/a-123456" };

  test("callers that do not know the new fields leave them as they are; null clears them", () => {
    const kept = { ...lane, integratedSha: "merged", integrationIntentJson: integrationIntentToJson(intent) };
    store.upsertGroup(group(kept));
    const saved = store.upsertGroup(group({ repairsUsed: 1, headSha: "h1" })); // As `saveProgress` of an engine does
    expect(saved).toMatchObject({ ...kept, repairsUsed: 1 });
    expect(store.getGroup(RUN, 1, "a")).toEqual(saved);
    expect(store.upsertGroup(group({ worktreeDir: null, integrationIntentJson: null }))).toMatchObject({ ...kept, worktreeDir: null, integrationIntentJson: null });
    // Another revision is another row
    expect(store.upsertGroup(group({ planRevision: 2 }))).toMatchObject({ worktreeDir: null, branchName: null, integratedSha: null });
  });

  test("an intent that cannot be read is an error, not one that was never started", () => {
    expect(integrationIntentOf(store.upsertGroup(group({ integrationIntentJson: integrationIntentToJson(intent) })))).toEqual(intent);
    expect(integrationIntentOf({ integrationIntentJson: null })).toBeNull();
    for (const broken of ["{", "{}", "[]", JSON.stringify({ ...intent, expectedTreeSha: 7 })]) {
      expect(() => integrationIntentOf({ integrationIntentJson: broken })).toThrow(/started integration of a group .* cannot be read/);
    }
  });

  test("an executed group keeps its findings to itself, and an integrated one tells only its own", () => {
    store.upsertRun(run());
    store.upsertGroup(group({ ...lane, integrationIntentJson: integrationIntentToJson(intent) }));
    const add = (planRevision: number, groupId: string, initiativeId: string, summary: string) => store.appendProvisionalFindings(RUN, planRevision, groupId, initiativeId, [{ summary, filePath: "src/a.ts" }]);
    add(1, "a", "init-a", "mine");
    add(1, "a", "init-a-old", "of an earlier try");
    add(2, "a", "init-a", "of another revision");
    add(1, "b", "init-b", "of another group");

    const executed = store.markGroupExecuted({ ...group(), headSha: "head", treeSha: "tree" });
    expect(executed).toMatchObject({ ...lane, status: "executed", headSha: "head", integratedSha: null });
    expect(store.listProvisionalFindings(RUN)).toHaveLength(4);
    expect(store.listSettledFindingsForRun(RUN)).toEqual([]);
    expect(store.findCompletedGroupByHash(RUN, "h")).toBeNull();

    const { status: _status, ...rest } = executed;
    const done = store.completeIntegratedGroup({ ...rest, status: "executed" }, "merged");
    expect(done).toMatchObject({ ...lane, status: "completed", headSha: "head", integratedSha: "merged", integrationIntentJson: null });
    expect(store.getGroup(RUN, 1, "a")).toEqual(done);
    expect(store.listSettledFindingsForRun(RUN).map((f) => [f.groupId, f.initiativeId, f.summary])).toEqual([["a", "init-a", "mine"]]);
    expect(store.listProvisionalFindings(RUN).map((f) => f.summary)).toEqual(["of an earlier try", "of another revision", "of another group"]);
  });

  test("completed, integrated and settled are saved together or not at all", () => {
    // Without a run nobody knows which goal the finding belongs to, so the last of the three steps fails
    store.upsertRun(run());
    store.appendProvisionalFindings(RUN, 1, "a", "init-a", [{ summary: "mine" }]);
    store.upsertRun(run({ runId: "another" }));
    const before = store.markGroupExecuted({ ...group({ integrationIntentJson: integrationIntentToJson(intent) }), headSha: "head" });
    expect(() => store.completeIntegratedGroup(before, "merged")).toThrow(/no run/);
    expect(store.getGroup(RUN, 1, "a")).toEqual(before);
    expect(store.listProvisionalFindings(RUN)).toHaveLength(1);
  });

  test("findings can be asked for by group", () => {
    const finding = { runId: RUN, goalId: "g", initiativeId: "i" };
    store.recordSettledFindings([{ ...finding, groupId: "a", summary: "1" }, { ...finding, groupId: "b", summary: "2" }, { ...finding, groupId: "c'", summary: "3" }, { ...finding, runId: "another", groupId: "a", summary: "4" }]);
    expect(store.listSettledFindingsForGroups(RUN, new Set(["c'", "a"])).map((f) => f.summary)).toEqual(["1", "3"]);
    expect(store.listSettledFindingsForGroups(RUN, [])).toEqual([]);
    expect(store.listSettledFindingsForGroups(RUN, ["unknown"])).toEqual([]);
  });
});

// --- 2. Money -------------------------------------------------------------------------------------------------------

let calls = 0;
const intentOf = (lane: string, over: Partial<EffectIntent> = {}): EffectIntent => ({
  effectId: `e${++calls}`, runId: RUN, planRevision: 1, groupId: lane, initiativeId: `init-${lane}`, stepId: "s", attempt: 1, inputDigest: "d", effectClass: "paid_llm", ...over,
});
const budget = (over: Partial<EffectBudget> = {}): EffectBudget => ({ limitUsd: 10, activeLanes: 2, minUsd: 1.19, wantUsd: 9, ...over });
const reserve = (lane: string, over: Partial<EffectBudget> = {}) => store.reserveEffect(intentOf(lane), budget(over));
function spent(lane: string, usd: number, status: "completed" | "failed" | "abandoned" = "completed"): void {
  const { effectId } = store.recordEffectIntent({ ...intentOf(lane), reservedUsd: usd });
  store.settleEffect(effectId, status, usd);
}

describe("reserveEffect", () => {
  test("two lanes get half of the money each, and nobody goes over the limit", () => {
    expect(reserve("a")).toMatchObject({ kind: "granted", usd: 5 });
    expect(reserve("b")).toMatchObject({ kind: "granted", usd: 5 });
    expect(store.totalCommittedSpendUsd(RUN)).toBe(10);
    // A second call of a lane that has its share, and a third lane
    expect(reserve("a")).toEqual({ kind: "wait", settledUsd: 0, pendingUsd: 10 });
    expect(reserve("c", { activeLanes: 3 })).toEqual({ kind: "wait", settledUsd: 0, pendingUsd: 10 });
    expect(store.listEffects(RUN)).toHaveLength(2);
  });

  test("a call that needs more than its share waits for the others, not for nothing", () => {
    const first = reserve("a", { minUsd: 6, wantUsd: 6 });
    expect(first).toMatchObject({ kind: "granted", usd: 6 });
    expect(reserve("b", { minUsd: 6, wantUsd: 6 })).toEqual({ kind: "wait", settledUsd: 0, pendingUsd: 6 });
    store.settleEffect((first as { effectId: string }).effectId, "completed", 1);
    expect(reserve("b", { minUsd: 6, wantUsd: 6 })).toMatchObject({ kind: "granted", usd: 6 });
  });

  test("the last money is used, also when it is less than two calls need", () => {
    spent("a", 8);
    expect(reserve("a", { minUsd: 1.5 })).toMatchObject({ kind: "granted", usd: 2 });
    expect(reserve("b", { minUsd: 1.5 })).toMatchObject({ kind: "wait" });
  });

  test("only what is spent for good exceeds the limit: finished and abandoned calls, whoever made them", () => {
    spent("a", 4);
    spent("b", 3, "abandoned");
    spent("c", 1, "failed");
    expect(reserve("a", { minUsd: 2.01 })).toEqual({ kind: "exceeded", settledUsd: 8, pendingUsd: 0 });
    expect(reserve("a", { minUsd: 0, wantUsd: 0, limitUsd: 8 })).toMatchObject({ kind: "exceeded" });
    expect(reserve("a", { minUsd: 0, wantUsd: 0 })).toMatchObject({ kind: "granted", usd: 0 }); // A tool that costs nothing
    expect(reserve("a", { minUsd: 0.001, limitUsd: 8.004 })).toMatchObject({ kind: "exceeded" }); // Less than a cent
  });

  test("without a limit everybody gets what they want, and it is written down", () => {
    const res = reserve("a", { limitUsd: null, wantUsd: 50 });
    expect(res).toMatchObject({ kind: "granted", usd: 50 });
    expect(store.getEffect((res as { effectId: string }).effectId)).toMatchObject({ status: "pending", reservedUsd: 50, groupId: "a", initiativeId: "init-a" });
  });

  test("shares are rounded down to cents, and strange numbers of lanes count as one", () => {
    expect(reserve("a", { activeLanes: 3 })).toMatchObject({ usd: 3.33 });
    for (const activeLanes of [0, -1, Number.NaN]) {
      expect(store.reserveEffect(intentOf("a", { runId: `run${activeLanes}` }), budget({ activeLanes, wantUsd: 9 }))).toMatchObject({ usd: 9 });
    }
  });

  test("a call without an initiative counts for the lane of the run's own one", () => {
    store.upsertRun(run());
    const own = { groupId: "default", initiativeId: undefined };
    store.reserveEffect(intentOf("default", own), budget({ wantUsd: 4 }));
    expect(store.reserveEffect(intentOf("default", own), budget())).toMatchObject({ kind: "wait" }); // $1 of its share is left
  });

  test("programs that ask at the same moment never get the same dollar", async () => {
    const code = (lane: string) => `
      const { GoalStore } = await import(${JSON.stringify(`${SRC}/goal/store.ts`)});
      const store = new GoalStore(${JSON.stringify(dir)}, "p", "g");
      let granted = 0;
      for (let i = 0; i < 25; i++) {
        const res = store.reserveEffect({ effectId: "${lane}" + i, runId: "${RUN}", planRevision: 1, groupId: "${lane}", initiativeId: "${lane}", stepId: "s", attempt: 1, inputDigest: "d", effectClass: "paid_llm" }, { limitUsd: 10, activeLanes: 1, minUsd: 0.3, wantUsd: 0.3 });
        if (res.kind === "granted") granted++;
      }
      console.log(granted);
    `;
    const programs = ["a", "b", "c"].map((lane) => Bun.spawn([process.execPath, "-e", code(lane)], { stdout: "pipe", stderr: "inherit" }));
    const granted = await Promise.all(programs.map(async (p) => Number(await new Response(p.stdout).text())));
    expect(granted.reduce((sum, n) => sum + n, 0)).toBe(33);
    expect(store.totalCommittedSpendUsd(RUN)).toBe(9.9);
  }, 30_000);
});

test("the limit for an initiative leaves out what the running calls of others may still cost", () => {
  spent("a", 1);
  spent("b", 2);
  spent("b", 1.5, "abandoned");
  reserve("b", { wantUsd: 3 });
  expect(store.settledSpendUsd(RUN)).toBe(4.5);
  expect(store.computeSettledLimitForInitiative(RUN, "init-a", 10)).toBe(6.5);
  expect(store.computeSettledLimitForInitiative(RUN, "init-b", 10)).toBe(9);
  expect(store.computeSettledLimitForInitiative(RUN, "init-c", 4)).toBe(-0.5);
  expect(store.computeSettledLimitForInitiative(RUN, "init-a", null)).toBeNull();
});

// --- 3. The slot, then the money --------------------------------------------------------------------------------------

const brief = (over: Partial<WorkerBrief> = {}): WorkerBrief => ({
  runId: RUN, role: "implementer", stage: "implementation", model: "claude-sonnet-5-5", effort: "medium", cwd: dir, workerPreamblePath: "w.md", pointers: [], objective: "x", timeoutMs: 60_000, ...over,
});
const passed = (usd: number): WorkerResult => ({ ok: true, summary: "ok", durationMs: 5_000, usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: usd, source: "cli", basis: "reported" } });

/** Enough calls that the expensive case costs exactly `usd`. */
function knownPrice(usd: number): void {
  for (let i = 0; i < 8; i++) {
    recordCall(dir, {
      source: "factory", project: "p", initiative: "earlier", run: "r", stage: "implementation", role: "implementer", kind: "first", loop: "implementation", attempt: 1, driver: "claude-cli", model: "claude-sonnet-5-5", effort: "medium",
      input: 10, cache_write: 0, cache_write_hour: 0, cache_read: 0, output: 10, seconds: 5, usd, basis: "reported", outcome: "pass",
    });
  }
}
const governorDir = () => path.join(sandbox, "governor");
const newGovernor = () => new ResourceGovernor({ stateDir: governorDir(), pollIntervalMs: 20, probeHost: () => HOST });
const governorRows = <T = Record<string, unknown>>(sql: string): T[] => {
  const db = new Database(path.join(governorDir(), "resource-governor", "governor.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return db.query(sql).all() as T[];
  } finally {
    db.close();
  }
};
const metered = (lane: string, driver: WorkerDriver, over: Partial<GoalMeteredDriverOptions> = {}): WorkerDriver =>
  createGoalMeteredDriver({
    driver, store, runId: RUN, planRevision: 1, groupId: lane, initiativeId: `init-${lane}`, limitUsd: 10, ledger: { rootDir: dir, project: "p" },
    governor: newGovernor(), maxParallel: 2, activeLanes: () => 2, ...over,
  });

/** A paid tool whose calls end when the test says so. */
function heldTool() {
  const started: Array<{ lane: string; capUsd?: number; end: (usd: number) => void }> = [];
  const tool = (lane: string): WorkerDriver => ({
    id: "claude-cli",
    dispatch: async (b) => {
      const gate = Promise.withResolvers<number>();
      started.push({ lane, capUsd: b.maxCostUsd, end: gate.resolve });
      return passed(await gate.promise);
    },
  });
  return { started, tool };
}

describe("Two lanes share a budget", () => {
  test("of $10 both get $5 and run at the same time", async () => {
    knownPrice(1.19);
    const { started, tool } = heldTool();
    const both = Promise.all([metered("a", tool("a")).dispatch(brief()), metered("b", tool("b")).dispatch(brief())]);
    await until("both run", () => started.length === 2);
    expect(started.map((s) => s.capUsd)).toEqual([4.5, 4.5]); // A tool notices its limit only after it went over it
    expect(store.listPendingEffects(RUN).map((e) => e.reservedUsd)).toEqual([5, 5]);
    for (const s of started) s.end(2);
    expect((await both).map((r) => r.ok)).toEqual([true, true]);
    expect(store.totalCommittedSpendUsd(RUN)).toBe(4);
    expect(governorRows("SELECT * FROM heavy_leases")).toEqual([]);
  }, 30_000);

  test("a call that finds the money set aside gives its slot back, and starts when the other one has ended", async () => {
    knownPrice(6);
    const { started, tool } = heldTool();
    let settled = 0;
    let waited = 0;
    const next = Promise.withResolvers<void>();
    const first = metered("a", tool("a"), { onSettled: () => (settled++, next.resolve()) }).dispatch(brief());
    await until("the first runs", () => started.length === 1);
    expect(started[0].capUsd).toBe(8.1); // Of the $9 that are set aside for it
    const second = metered("b", tool("b"), { onWaitForBudget: () => (waited++, next.promise) }).dispatch(brief());
    await until("the second waits", () => waited === 1);
    expect(governorRows("SELECT group_id FROM heavy_leases")).toEqual([{ group_id: "a" }]);
    expect(store.listEffects(RUN)).toHaveLength(1);
    started[0].end(1);
    await first;
    await until("the second runs", () => started.length === 2);
    expect(started[1]).toMatchObject({ lane: "b", capUsd: 8.1 }); // Of the $9 that are left
    started[1].end(6);
    expect((await second).ok).toBe(true);
    expect([settled, waited, store.totalCommittedSpendUsd(RUN)]).toEqual([1, 1, 7]);
  }, 30_000);

  test("wakes up by itself too, and stops when the other one has used up too much", async () => {
    knownPrice(6);
    const { started, tool } = heldTool();
    const first = metered("a", tool("a")).dispatch(brief());
    await until("the first runs", () => started.length === 1);
    const second = metered("b", tool("b")).dispatch(brief());
    const outcome = second.then(() => null, (err) => err);
    await Bun.sleep(100);
    started[0].end(5);
    await first;
    expect(await outcome).toBeInstanceOf(SpendLimitReached);
    expect(started).toHaveLength(1);
    expect(store.listEffects(RUN).map((e) => [e.groupId, e.status, e.settledUsd])).toEqual([["a", "completed", 5], ["b", "failed", 0]]);
    expect(governorRows("SELECT * FROM heavy_leases")).toEqual([]);
  }, 30_000);

  test("a lane alone does not wait for money that nobody will give back", async () => {
    knownPrice(6);
    reserve("gone", { wantUsd: 5 }); // Whoever made this call is not here any more
    await expect(metered("a", heldTool().tool("a"), { activeLanes: undefined }).dispatch(brief())).rejects.toBeInstanceOf(SpendLimitReached);
  });

  test("calls side by side in one lane wait for each other as well", async () => {
    knownPrice(6);
    const { started, tool } = heldTool();
    const lane = metered("a", tool("a"), { activeLanes: undefined });
    const both = Promise.all([lane.dispatch(brief({ objective: "x" })), lane.dispatch(brief({ objective: "y" }))]);
    await until("one runs", () => started.length === 1);
    await Bun.sleep(50);
    expect(started).toHaveLength(1);
    started[0].end(1);
    await until("the other runs", () => started.length === 2);
    started[1].end(1);
    await both;
    expect(store.listEffects(RUN).map((e) => e.attempt)).toEqual([1, 2]);
  }, 30_000);
});

describe("Stopping", () => {
  test("a call that waits for its slot costs nothing and leaves nothing behind", async () => {
    knownPrice(1);
    const { started, tool } = heldTool();
    const first = metered("a", tool("a"), { maxParallel: 1 }).dispatch(brief());
    await until("the first runs", () => started.length === 1);
    const stop = new AbortController();
    const queued = metered("b", tool("b"), { maxParallel: 1, signal: stop.signal }).dispatch(brief()).then(() => null, (err) => err);
    await until("the second is in the queue", () => governorRows("SELECT * FROM heavy_waiters").length === 1);
    expect(store.listEffects(RUN).map((e) => e.groupId)).toEqual(["a"]);
    stop.abort();
    expect(await queued).toMatchObject({ problem: "run-interrupted" });
    expect(governorRows("SELECT * FROM heavy_waiters")).toEqual([]);
    started[0].end(1);
    expect((await first).ok).toBe(true); // Goes on to its end
    expect(store.listEffects(RUN)).toHaveLength(1);
  }, 30_000);

  test("a call that waits for money, and one that has not begun, stop as well", async () => {
    knownPrice(6);
    const { started, tool } = heldTool();
    const first = metered("a", tool("a")).dispatch(brief());
    await until("the first runs", () => started.length === 1);
    const stop = new AbortController();
    const lane = metered("b", tool("b"), { signal: stop.signal, onWaitForBudget: () => new Promise(() => {}) });
    const waiting = lane.dispatch(brief()).then(() => null, (err) => err);
    await Bun.sleep(100);
    stop.abort();
    expect(await waiting).toMatchObject({ problem: "run-interrupted" });
    let asked = 0;
    const governor = { acquireHeavySlot: () => (asked++, Promise.reject(new Error("no"))) };
    await expect(metered("b", tool("b"), { signal: stop.signal, governor }).dispatch(brief())).rejects.toMatchObject({ problem: "run-interrupted" });
    expect(asked).toBe(0);
    started[0].end(1);
    await first;
    expect(store.listEffects(RUN).map((e) => e.groupId)).toEqual(["a"]);
    expect(governorRows("SELECT * FROM heavy_leases")).toEqual([]);
  }, 30_000);

  test("killed with two calls running and one in the queue: each running one is charged once, the queued one never", async () => {
    knownPrice(1.19);
    const out = path.join(sandbox, "out");
    fs.mkdirSync(out);
    write(sandbox, "claude", '#!/bin/sh\necho "$SDD_HEAVY_LEASE_ID" > "$SDD_TEST_OUT/$$"\nexec sleep 120\n');
    fs.chmodSync(path.join(sandbox, "claude"), 0o755);
    const program = Bun.spawn([process.execPath, "-e", `
      const { GoalStore } = await import(${JSON.stringify(`${SRC}/goal/store.ts`)});
      const { createGoalMeteredDriver } = await import(${JSON.stringify(`${SRC}/goal/metered-driver.ts`)});
      const { ResourceGovernor } = await import(${JSON.stringify(`${SRC}/factory/resource-governor.ts`)});
      const { ClaudeCliDriver } = await import(${JSON.stringify(`${SRC}/factory/drivers/index.ts`)});
      const store = new GoalStore(${JSON.stringify(dir)}, "p", "g");
      const governor = new ResourceGovernor({ stateDir: ${JSON.stringify(governorDir())}, pollIntervalMs: 20, probeHost: () => (${JSON.stringify(HOST)}) });
      for (const lane of ["a", "b", "c"]) {
        createGoalMeteredDriver({
          driver: new ClaudeCliDriver(), store, runId: "${RUN}", planRevision: 1, groupId: lane, initiativeId: "init-" + lane, limitUsd: 10,
          ledger: { rootDir: ${JSON.stringify(dir)}, project: "p" }, governor, maxParallel: 2, activeLanes: () => 3,
        }).dispatch(${JSON.stringify(brief())});
      }
    `], { env: { ...process.env, SDD_CLAUDE_BIN: path.join(sandbox, "claude"), SDD_TEST_OUT: out }, stdout: "ignore", stderr: "ignore" });
    pids.push(program.pid);
    await until("two run and one waits", () => fs.readdirSync(out).filter((f) => read(out, f)).length === 2 && governorRows("SELECT * FROM heavy_waiters").length === 1);
    await until("both workers are known", () => store.listPendingEffects(RUN).filter((e) => e.pid).length === 2);
    const workers = store.listPendingEffects(RUN).map((e) => e.pid!);
    pids.push(...workers);
    program.kill("SIGKILL");
    await program.exited;

    // The workers were started on their own, so they still work and keep both slots
    const leases = governorRows<{ lease_id: string; worker_pid: number }>("SELECT lease_id, worker_pid FROM heavy_leases");
    expect(leases.map((l) => l.worker_pid).sort()).toEqual([...workers].sort());
    for (const { lease_id, worker_pid } of leases) expect(read(out, String(worker_pid)).trim()).toBe(lease_id);
    await expect(newGovernor().acquireHeavySlot({ targetDir: dir, owner: "next", maxParallel: 2, maxWaitMs: 200 })).rejects.toMatchObject({ problem: "busy" });

    const charged = store.reconcileInterruptedPaidEffects(RUN);
    expect(charged.map((e) => [e.groupId, e.status, e.settledUsd])).toEqual([["a", "abandoned", 3.33], ["b", "abandoned", 3.33]]);
    expect(store.reconcileInterruptedPaidEffects(RUN)).toEqual([]);
    expect(store.listEffects(RUN)).toHaveLength(2);
    expect(store.totalCommittedSpendUsd(RUN)).toBe(6.66);
    const lease = await newGovernor().acquireHeavySlot({ targetDir: dir, owner: "next", maxParallel: 1, maxWaitMs: 5_000 });
    lease.release();
  }, 60_000);
});

describe("The worker of a call", () => {
  test("is named to the slot and to the database, and knows the slot it runs in", async () => {
    knownPrice(1);
    write(sandbox, "claude", '#!/bin/sh\nenv > "$SDD_TEST_OUT"\n');
    fs.chmodSync(path.join(sandbox, "claude"), 0o755);
    process.env.SDD_CLAUDE_BIN = path.join(sandbox, "claude");
    process.env.SDD_TEST_OUT = path.join(sandbox, "env.txt");
    process.env.NOT_FOR_WORKERS = "secret";
    try {
      const log: string[] = [];
      const seen: unknown[] = [];
      const governor: GoalMeteredDriverOptions["governor"] = {
        acquireHeavySlot: async (request) => (seen.push(request), { leaseId: "lease-7", slotPath: "s", acquiredAt: "t", attachWorker: (pid) => log.push(`slot ${pid}`), release: () => log.push("released") }),
      };
      const signal = new AbortController().signal;
      await metered("a", new ClaudeCliDriver(), { governor, signal }).dispatch(brief({ onSpawn: (pid) => log.push(`caller ${pid}`), extraEnv: { MORE: "yes", SDD_FACTORY_ROLE: "forged" } }));
      const { pid } = store.listEffects(RUN)[0];
      expect(pid).toBeGreaterThan(0);
      expect(log).toEqual([`slot ${pid}`, `caller ${pid}`, "released"]);
      expect(seen).toEqual([{ targetDir: dir, owner: "init-a:implementer:implementation", runId: RUN, groupId: "a", maxParallel: 2, signal }]);
      const env = read(sandbox, "env.txt").split("\n");
      expect(env).toContain("SDD_HEAVY_LEASE_ID=lease-7");
      expect(env).toContain("MORE=yes");
      expect(env).toContain("SDD_FACTORY_ROLE=implementer");
      expect(env.some((line) => line.startsWith("NOT_FOR_WORKERS"))).toBe(false);
    } finally {
      delete process.env.NOT_FOR_WORKERS;
    }
  }, 30_000);

  test("money is asked for only once the slot is there, and a readonly call needs no slot", async () => {
    knownPrice(1);
    const slot = Promise.withResolvers<void>();
    const governor: GoalMeteredDriverOptions["governor"] = { acquireHeavySlot: async () => (await slot.promise, { leaseId: "l", slotPath: "s", acquiredAt: "t", release: () => {} }) };
    const { started, tool } = heldTool();
    const lane = metered("a", tool("a"), { governor });
    const edit = lane.dispatch(brief());
    await Bun.sleep(20);
    expect(store.listEffects(RUN)).toEqual([]);
    const review = lane.dispatch(brief({ accessMode: "readonly", role: "code_reviewer" }));
    await until("the review runs", () => started.length === 1);
    started[0].end(0.5);
    await review;
    slot.resolve();
    await until("the edit runs", () => started.length === 2);
    started[1].end(0.5);
    await edit;
    expect(store.totalCommittedSpendUsd(RUN)).toBe(1);
  }, 30_000);
});

// --- 4. The engine -----------------------------------------------------------------------------------------------------

describe("restoreTrackedRunLogs", () => {
  const LOG = ".sdd/audit/factory-runs.tsv";

  test("puts back the logs that the base has, and touches nothing else", () => {
    write(dir, LOG, "header\n");
    write(dir, "sub/.sdd/spend.tsv", "sub\n");
    const base = commitAll(dir);
    write(dir, LOG, "header\nrow\n");
    commitAll(dir); // A worker or a merge committed it
    write(dir, LOG, "header\nrow\nmore\n");
    write(dir, ".sdd/spend.tsv", "not in git\n");
    write(dir, "a.txt", "two\n");
    write(dir, "sub/.sdd/spend.tsv", "changed\n");
    restoreTrackedRunLogs(dir, base);
    expect([read(dir, LOG), read(dir, ".sdd/spend.tsv"), read(dir, "a.txt"), read(dir, "sub/.sdd/spend.tsv")]).toEqual(["header\n", "not in git\n", "two\n", "changed\n"]);
    expect(git(dir, "ls-files", ".sdd/spend.tsv")).toBe("");

    restoreTrackedRunLogs(path.join(dir, "sub"), base); // A project in a folder of its repository
    expect(read(dir, "sub/.sdd/spend.tsv")).toBe("sub\n");
    fs.rmSync(path.join(dir, LOG));
    restoreTrackedRunLogs(dir, base);
    expect(read(dir, LOG)).toBe("header\n");
    expect(() => restoreTrackedRunLogs(dir, "no-such-commit")).toThrow(/ls-tree failed/);
  });

  test("a direct fix leaves a tracked run log as its base has it, although a sibling holds most of the money", async () => {
    const repo = fs.realpathSync(createTempStarterRepo("sdd-2b-engine-"));
    git(repo, "init", "-q", "-b", "main");
    const engineStore = new GoalStore(repo, loadProject(repo).config.project.id, "g");
    try {
      for (const [key, value] of [["user.name", "t"], ["user.email", "t@local"]]) git(repo, "config", key, value);
      write(repo, LOG, "header\n");
      const base = commitAll(repo);
      engineStore.upsertRun(run({ worktreeDir: repo, baseSha: base }));
      // $9.50 of the $10 are set aside by a group that runs next to this one
      engineStore.recordEffectIntent({ ...intentOf("b"), reservedUsd: 9.5 });
      let settled = 0;
      const requests: Array<{ groupId?: string; maxParallel?: number }> = [];
      const governor = newGovernor();
      const acquire = governor.acquireHeavySlot.bind(governor);
      governor.acquireHeavySlot = (request) => (requests.push(request), acquire(request));
      const opts: DirectFixEngineOptions = {
        workDir: repo, goalRunId: RUN, initiativeId: "goal-g-a", planRevision: 1, groupHash: "hash", explicitBaseSha: base,
        group: { id: "a", title: "A", engine: "direct-fix", objective: "Add the feature", output_paths: ["src/feature.ts"], outcome_ids: ["OUT-1"], max_files: 50 },
        spec: { schema_version: 1, id: "g", title: "G", goal: "Add the feature", expected_outcomes: [{ id: "OUT-1", verification_kind: "test", description: "It works" }] },
        plan: { schema_version: 1, goal_id: "g", spec_sha: "spec", bindings: [] },
        store: engineStore, governor, driverId: "mock", cumulativeLimitUsd: 10, maxParallel: 2, activeLanes: () => 2, onSettled: () => settled++,
        mockHandler: (b) => {
          if (b.role === "implementer") write(b.cwd, "src/feature.ts", "export const feature = 1;\n");
          return { ok: true, summary: "pass", durationMs: 1 };
        },
      };
      const done = await runManagedDirectFixGroup(opts);
      expect(done).toMatchObject({ status: "READY_FOR_VERIFICATION" });
      const changed = git(repo, "diff", "--name-only", base, done.candidateSha!).split("\n");
      expect(changed).toContain("src/feature.ts");
      expect(changed).not.toContain(LOG);
      expect(git(repo, "status", "--porcelain")).toBe("");
      expect(requests[0]).toMatchObject({ groupId: "a", maxParallel: 2 });
      expect(settled).toBe(engineStore.listEffects(RUN).filter((e) => e.groupId === "a").length);

      const stop = new AbortController();
      stop.abort();
      const before = engineStore.listEffects(RUN).length;
      const stopped = await runManagedDirectFixGroup({ ...opts, group: { ...opts.group, id: "c" }, initiativeId: "goal-g-c", explicitBaseSha: undefined, signal: stop.signal }).then((r) => r.status, (err) => err.problem);
      expect(stopped).toBe("run-interrupted");
      expect(engineStore.listEffects(RUN)).toHaveLength(before);
    } finally {
      engineStore.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);
});
