import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findFlagProblems, readGoalFlags, readWebhookSecret } from "../src/cli-flags.ts";
import { type HostCapacitySnapshot, ResourceGovernor } from "../src/factory/resource-governor.ts";
import { refuseAgent } from "../src/factory/decision-guard.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { buildFactoryUiSnapshot } from "../src/factory/ui-model.ts";
import { approveGoalGate, approveGoalPlan, OPEN_PR_GATE_ID, planGoalWithArchitect, reopenGoalDelivery, runGoal, type RunGoalOptions } from "../src/goal/coordinator.ts";
import type { DeliveryCommandRunner } from "../src/goal/delivery.ts";
import {
  type GoalWakeOptions, type GoalWakeResult, type GoalWatchOptions, handleGoalWakeEvent, MAX_WAKEUP_BODY_BYTES, parseWakeupEvent, startGoalWatchServer, verifyGithubSignature, verifyGitlabToken, WakeupRefused,
} from "../src/goal/event-wakeup.ts";
import { mineGoalFriction } from "../src/goal/friction-miner.ts";
import { createGoalMeteredDriver, type GoalMeteredDriverOptions } from "../src/goal/metered-driver.ts";
import { saveExecutionPlan } from "../src/goal/plan.ts";
import { buildEscalationDossier } from "../src/goal/root-cause.ts";
import { buildGoalScorecard, buildShiftDigest } from "../src/goal/scorecard.ts";
import { initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { globalStopReason, stopClock } from "../src/goal/stop-clock.ts";
import { GoalStore } from "../src/goal/store.ts";
import type { GoalDeliveryMode, GoalGroupSpec, GoalRunRecord } from "../src/goal/types.ts";
import {
  DEFAULT_UNATTENDED_MAX_COST_24H_USD, DEFAULT_UNATTENDED_MAX_RUNS_24H, resolveUnattendedPolicy, type SpendRequest, UNATTENDED_DB_FILE, UnattendedGuard, UnattendedLedger, WINDOW_MS,
} from "../src/goal/unattended-limits.ts";
import { buildWorkerSubprocessEnv } from "../src/factory/watchdog.ts";
import { GlobalStopReached } from "../src/goal/stop-clock.ts";
import { canonicalWebRepository, isSameRepository, awaitedPullRequest } from "../src/goal/wakeup-match.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { SpendLimitReached } from "../src/spend/limit.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/**
 * Goals that nobody watches: what all of them together may begin and spend in 24 hours, the operator's stop for all of them,
 * and the webhook of a merged pull request that lets one go on.
 */

const SLOW = 120_000;
const REPO_URL = "https://github.com/Acme/repo";
const SECRET = "it's a secret";
const PARTS = ["a", "b"] as const;
type Part = (typeof PARTS)[number];
const WANTED: Record<Part, number> = { a: 20, b: 22 };
const CHECKER = "checkers/check.ts";
const CHECK = `import fs from "node:fs";
const parts = process.argv[2].split(",");
let ok = true;
for (const part of parts) ok &&= (await import(\`../src/\${part}.ts\`)).value() === ${JSON.stringify(WANTED)}[part];
const id = process.argv[2];
fs.writeFileSync("report.json", JSON.stringify({ executed: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0, executedIds: [id], failedIds: ok ? [] : [id], skippedIds: [] }));
process.exit(ok ? 0 : 1);
`;
const GIB = 1024 ** 3;
const HOST: HostCapacitySnapshot = {
  platform: "darwin", enforcementTier: "host-unrestricted", cpuCores: 8, loadAvg1m: 1, totalMemoryBytes: 64 * GIB, availableMemoryBytes: 48 * GIB,
  memoryPressure: "normal", freeDiskBytes: 200 * GIB, sampledAt: "2026-12-01T00:00:00.000Z",
};

let template: string;
let sandbox: string;
let dir: string;
let state: string;
const before = { SDD_STATE_DIR: process.env.SDD_STATE_DIR, SDD_GLOBAL_STATE_DIR: process.env.SDD_GLOBAL_STATE_DIR };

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
const quiet = (repo: string) => {
  for (const [key, value] of [["gc.auto", "0"], ["maintenance.auto", "false"], ["receive.autogc", "false"]]) git(["config", key, value], repo);
};

beforeAll(() => {
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-4-slice3-template-"));
  for (const part of PARTS) write(`src/${part}.ts`, "export const value = () => 0;\n");
  write(CHECKER, CHECK);
  write(".sdd/tools.yaml", Bun.YAML.stringify({ version: "0.1.0", capabilities: {} }, null, 2));
  git(["init", "-q", "-b", "main"]);
  quiet(dir);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-4-slice3-")));
  dir = path.join(sandbox, "project");
  state = path.join(sandbox, "state");
  fs.cpSync(template, dir, { recursive: true });
  git(["config", "user.name", "Person"]);
  git(["config", "user.email", "person@local"]);
  delete process.env.SDD_STATE_DIR;
  process.env.SDD_GLOBAL_STATE_DIR = state;
  server = provider();
});
afterEach(() => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const dbFile = () => path.join(state, UNATTENDED_DB_FILE);
const stopFile = () => path.join(state, "STOP");
const stopAll = () => {
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(stopFile(), "");
};
const hostLimits = (text: string) => {
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "unattended.yaml"), text);
};
const setConfig = (budgets: Record<string, unknown>) => {
  const file = path.join(dir, ".sdd/config.yaml");
  const raw = Bun.YAML.parse(fs.readFileSync(file, "utf8")) as { factory?: { budgets?: object } };
  fs.writeFileSync(file, Bun.YAML.stringify({ ...raw, factory: { ...raw.factory, budgets: { ...raw.factory?.budgets, ...budgets } } }, null, 2));
};
function rows<T = Record<string, unknown>>(sql: string, ...values: Array<string | number>): T[] {
  const db = new Database(dbFile());
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return db.query(sql).all(...values) as T[];
  } finally {
    db.close();
  }
}
const runRows = () => rows<{ goal_id: string; run_id: string | null; status: string; source: string }>("SELECT goal_id, run_id, status, source FROM unattended_runs ORDER BY rowid");
const spendRows = () => rows<{ status: string; reserved_usd: number; settled_usd: number }>("SELECT status, reserved_usd, settled_usd FROM unattended_spend ORDER BY rowid");
const deadPid = (): number => Bun.spawnSync(["true"]).pid;

function guardOf<T>(policy: { maxRuns24h?: number; maxCost24hUsd?: number }, at: () => number, work: (guard: UnattendedGuard) => T): T {
  const guard = new UnattendedGuard({ maxRuns24h: 10, maxCost24hUsd: 25, ...policy }, { now: at });
  try {
    return work(guard);
  } finally {
    guard.close();
  }
}

// --- The window ---------------------------------------------------------------------------------------------------------

/** Late in the evening, so that a counter that begins again at midnight is noticed. */
const EVENING = Date.parse("2026-12-20T23:30:00.000Z");

describe("Runs in 24 hours", () => {
  test("the window moves with the clock, and midnight gives nothing back", () => {
    let clock = EVENING;
    guardOf({ maxRuns24h: 2 }, () => clock, (guard) => {
      const begin = (goalId: string) => guard.reserveRun({ projectId: "p", goalId, runId: null, source: "run" });
      const first = begin("a");
      if (!first.ok) throw new Error(first.reason);
      first.finalize("completed", "run-a");
      first.finalize("failed", "again"); // Changes nothing any more
      clock += 1_000;
      expect(begin("b").ok).toBe(true);
      expect(runRows()).toEqual([{ goal_id: "a", run_id: "run-a", status: "completed", source: "run" }, { goal_id: "b", run_id: null, status: "active", source: "run" }]);

      const nextWindowAt = EVENING + WINDOW_MS;
      clock = EVENING + 3_600_000; // Past midnight
      expect(begin("c")).toMatchObject({ ok: false, kind: "run_limit", nextWindowAt, reason: expect.stringContaining(new Date(nextWindowAt).toISOString()) });
      clock = nextWindowAt - 1;
      expect(begin("c")).toMatchObject({ ok: false });
      clock = nextWindowAt + 1;
      expect(begin("c").ok).toBe(true);
      expect(begin("d")).toMatchObject({ ok: false, nextWindowAt: EVENING + 1_000 + WINDOW_MS });
      expect(runRows()).toHaveLength(3);
    });
  });

  test("programs that begin at the same moment never get the same place", async () => {
    const code = (goalId: string) => `
      const { UnattendedGuard } = await import(${JSON.stringify(path.join(REPO_ROOT, "src/goal/unattended-limits.ts"))});
      const guard = new UnattendedGuard({ maxRuns24h: 7, maxCost24hUsd: 5 });
      let runs = 0, money = 0;
      for (let i = 0; i < 6; i++) {
        const run = guard.reserveRun({ projectId: "p", goalId: "${goalId}", runId: null, source: "run" });
        if (run.ok) runs++;
        const spend = guard.reserveSpend({ reservationId: "r", projectId: "p", goalId: "${goalId}", runId: "r", localEffectId: "e" + i, localDbPath: null, minUsd: 0.5, wantUsd: 0.5 });
        if (spend.kind === "granted") { money++; guard.settleSpend(spend.globalEffectId, "completed", 0.5); }
      }
      console.log(JSON.stringify([runs, money]));
    `;
    const programs = ["a", "b", "c"].map((goalId) => Bun.spawn([process.execPath, "-e", code(goalId)], { stdout: "pipe", stderr: "inherit", env: process.env }));
    const granted = await Promise.all(programs.map(async (p) => JSON.parse(await new Response(p.stdout).text()) as [number, number]));
    expect([0, 1].map((i) => granted.reduce((sum, g) => sum + g[i], 0))).toEqual([7, 10]);
  }, 60_000);

  test("a run of a program that died is abandoned, and still counts", () => {
    guardOf({ maxRuns24h: 1 }, () => EVENING, (guard) => {
      expect(guard.reserveRun({ projectId: "p", goalId: "a", runId: null, source: "run" }).ok).toBe(true);
      const db = new Database(dbFile());
      db.query("UPDATE unattended_runs SET pid = ?, process_start_time = NULL").run(deadPid());
      db.close();
      expect(guard.reserveRun({ projectId: "p", goalId: "b", runId: null, source: "run" })).toMatchObject({ ok: false, kind: "run_limit" });
      expect(runRows()).toEqual([expect.objectContaining({ goal_id: "a", status: "abandoned" })]);
    });
  });

  test("a database of a newer version is refused and left as it is", () => {
    guardOf({}, () => EVENING, () => {});
    const db = new Database(dbFile());
    db.exec("PRAGMA user_version = 2;");
    db.close();
    expect(() => new UnattendedLedger()).toThrow("newer version of sdd (schema 2");
    expect(rows("PRAGMA user_version")).toEqual([{ user_version: 2 }]);
  });
});

const request = (over: Partial<SpendRequest> = {}): SpendRequest => ({ reservationId: "r", projectId: "p", goalId: "a", runId: "run", localEffectId: crypto.randomUUID(), localDbPath: null, minUsd: 1, wantUsd: 1, ...over });

describe("Money in 24 hours", () => {
  test("all goals share it, and it comes back when the call is out of the window", () => {
    let clock = EVENING;
    guardOf({ maxCost24hUsd: 5 }, () => clock, (guard) => {
      const first = guard.reserveSpend(request({ wantUsd: 3 }));
      if (first.kind !== "granted") throw new Error(first.kind);
      expect(first.capUsd).toBe(3);
      // What is only set aside for a running call can come back
      expect(guard.reserveSpend(request({ goalId: "b", minUsd: 3, wantUsd: 3 }))).toEqual({ kind: "wait", usedUsd: 3, limitUsd: 5 });
      expect(guard.reserveSpend(request({ goalId: "b", minUsd: 6, wantUsd: 6 }))).toEqual({ kind: "exceeded", usedUsd: 3, limitUsd: 5 });
      guard.settleSpend(first.globalEffectId, "completed", 3.5); // It went a little over
      guard.settleSpend(first.globalEffectId, "completed", 3.5);
      clock += 1_000;
      expect(guard.reserveSpend(request({ goalId: "b", minUsd: 1, wantUsd: 9 }))).toMatchObject({ kind: "granted", capUsd: 1.5 });
      clock = EVENING + WINDOW_MS - 1;
      // The first call alone is not enough, so it takes until the second one is out of the window too
      expect(guard.reserveSpend(request({ goalId: "c", minUsd: 3.6, wantUsd: 9 }))).toMatchObject({ kind: "exceeded", nextWindowAt: EVENING + 1_000 + WINDOW_MS });
      clock = EVENING + WINDOW_MS;
      expect(guard.reserveSpend(request({ goalId: "c", minUsd: 3.5, wantUsd: 9 }))).toMatchObject({ kind: "granted", capUsd: 3.5 });
    });
    expect(spendRows()).toEqual([{ status: "completed", reserved_usd: 3, settled_usd: 3.5 }, { status: "pending", reserved_usd: 1.5, settled_usd: 0 }, { status: "pending", reserved_usd: 3.5, settled_usd: 0 }]);
  });

  test("nothing is granted without an amount, without a limit to fit in, or for a price that is not known", () => {
    guardOf({ maxCost24hUsd: 0 }, () => EVENING, (guard) => expect(guard.reserveSpend(request({ minUsd: 0.01 }))).toEqual({ kind: "exceeded", usedUsd: 0, limitUsd: 0 }));
    guardOf({}, () => EVENING, (guard) => {
      for (const minUsd of [0, -1, Number.NaN]) expect(guard.reserveSpend(request({ minUsd, wantUsd: 0 }))).toMatchObject({ kind: "exceeded" });
      const granted = guard.reserveSpend(request({ wantUsd: 2 }));
      if (granted.kind !== "granted") throw new Error(granted.kind);
      guard.settleSpend(granted.globalEffectId, "failed", Number.NaN); // Nobody knows, so all of it
    });
    expect(spendRows()).toEqual([{ status: "failed", reserved_usd: 2, settled_usd: 2 }]);
  });

  test("a call whose program died costs what was set aside, or more when its goal knows of more", () => {
    const store = new GoalStore(dir, "p", "a");
    const effect = (effectId: string, usd: number) => {
      store.recordEffectIntent({ effectId, runId: "run", planRevision: 1, groupId: "g", stepId: "s", attempt: 1, inputDigest: "d", effectClass: "paid_llm" });
      store.settleEffect(effectId, "completed", usd);
    };
    effect("more", 4);
    effect("less", 0.1);
    store.close();
    for (const sidecar of ["-wal", "-shm"]) fs.rmSync(`${store.dbPath}${sidecar}`, { force: true });
    const stateBefore = fs.readdirSync(store.stateDir);
    guardOf({ maxCost24hUsd: 20 }, () => EVENING, (guard) => {
      for (const [localEffectId, localDbPath] of [["more", store.dbPath], ["less", store.dbPath], ["gone", path.join(sandbox, "nowhere.sqlite")]]) {
        expect(guard.reserveSpend(request({ localEffectId, localDbPath, wantUsd: 2 })).kind).toBe("granted");
      }
      const db = new Database(dbFile());
      db.query("UPDATE unattended_spend SET pid = ?, process_start_time = NULL").run(deadPid());
      db.close();
      expect(guard.reserveSpend(request({ minUsd: 13, wantUsd: 13 }))).toMatchObject({ kind: "exceeded", usedUsd: 8, nextWindowAt: EVENING + WINDOW_MS });
    });
    expect(spendRows()).toEqual([4, 2, 2].map((settled_usd) => ({ status: "abandoned", reserved_usd: 2, settled_usd })));
    expect(fs.readdirSync(store.stateDir)).toEqual(stateBefore); // It was only read
  });

  test("a call that nobody settled is settled with its run", () => {
    guardOf({}, () => EVENING, (guard) => {
      const run = guard.reserveRun({ projectId: "p", goalId: "a", runId: null, source: "run" });
      if (!run.ok) throw new Error(run.reason);
      guard.reserveSpend(request({ reservationId: run.reservationId, wantUsd: 2 }));
      guard.reserveSpend(request({ reservationId: "another", wantUsd: 3 }));
      run.finalize("failed");
    });
    expect(spendRows().map((s) => [s.status, s.settled_usd])).toEqual([["abandoned", 2], ["pending", 0]]);
  });
});

// --- Which limits hold --------------------------------------------------------------------------------------------------

describe("The limits", () => {
  test("hold when one of the flags is given, and the lowest of all sources counts", () => {
    expect(resolveUnattendedPolicy({}, { unattended_max_runs_24h: 1 })).toBeNull();
    expect(resolveUnattendedPolicy({ unattended: false })).toBeNull();
    const defaults = { maxRuns24h: DEFAULT_UNATTENDED_MAX_RUNS_24H, maxCost24hUsd: DEFAULT_UNATTENDED_MAX_COST_24H_USD };
    expect(resolveUnattendedPolicy({ unattended: true })).toEqual(defaults);
    expect(resolveUnattendedPolicy({ maxRuns24h: 50 })).toEqual({ ...defaults, maxRuns24h: 50 });
    hostLimits("max_runs_24h: 5\nmax_cost_24h_usd: 40\n");
    expect(resolveUnattendedPolicy({ unattended: true })).toEqual({ maxRuns24h: 5, maxCost24hUsd: 40 });
    expect(resolveUnattendedPolicy({ maxRuns24h: 9_000, maxCost24hUsd: 90_000 }, { unattended_max_cost_24h_usd: 12 })).toEqual({ maxRuns24h: 5, maxCost24hUsd: 12 });
    expect(resolveUnattendedPolicy({ maxRuns24h: 3, maxCost24hUsd: 0 }, { unattended_max_runs_24h: 4, unattended_max_cost_24h_usd: 12 })).toEqual({ maxRuns24h: 3, maxCost24hUsd: 0 });
    expect(fs.existsSync(dbFile())).toBe(false);
  });

  test("what cannot be read exactly is an error and never no limit", () => {
    for (const wrong of ["", "- 5\n", "max_runs_24h: [\n", "max_run_24h: 5\n", "max_runs_24h: 0\n", "max_runs_24h: '5'\n", "max_runs_24h: 10001\n", "max_runs_24h:\n", "max_cost_24h_usd: -1\n", "max_cost_24h_usd: .inf\n", "max_cost_24h_usd: 100001\n"]) {
      hostLimits(wrong);
      expect(() => resolveUnattendedPolicy({ unattended: true })).toThrow();
      expect(resolveUnattendedPolicy({})).toBeNull();
    }
    fs.rmSync(path.join(state, "unattended.yaml"));
    for (const budgets of [{ unattended_max_runs_24h: 1.5 }, { unattended_max_cost_24h_usd: Number.NaN }]) expect(() => resolveUnattendedPolicy({ unattended: true }, budgets)).toThrow("factory.budgets");
    for (const asked of [{ maxRuns24h: 0 }, { maxCost24hUsd: Number.POSITIVE_INFINITY }]) expect(() => resolveUnattendedPolicy(asked)).toThrow("24h");
  });

  test("nothing behind a symlink is read, made or believed", () => {
    const outside = path.join(sandbox, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "limits.yaml"), "max_runs_24h: 10000\n");
    fs.mkdirSync(state);
    fs.symlinkSync(path.join(outside, "limits.yaml"), path.join(state, "unattended.yaml"));
    expect(() => resolveUnattendedPolicy({ unattended: true })).toThrow(/symlink/);
    fs.rmSync(path.join(state, "unattended.yaml"));

    for (const name of [UNATTENDED_DB_FILE, `${UNATTENDED_DB_FILE}-wal`]) {
      fs.symlinkSync(path.join(outside, "stolen.sqlite"), path.join(state, name));
      expect(() => new UnattendedLedger()).toThrow(/symlink/);
      fs.rmSync(path.join(state, name));
    }
    const linked = path.join(sandbox, "linked");
    fs.symlinkSync(outside, linked);
    for (const folder of [linked, path.join(linked, "nested")]) {
      process.env.SDD_GLOBAL_STATE_DIR = folder;
      expect(() => new UnattendedLedger()).toThrow(/symlink/);
      expect(() => resolveUnattendedPolicy({ unattended: true })).toThrow(/symlink/);
      expect(globalStopReason()).toContain("nobody can tell"); // Then it counts as stopped
    }
    expect(fs.readdirSync(outside)).toEqual(["limits.yaml"]);
  });

  test("the operator's STOP holds for every goal that has it, also as a broken symlink", () => {
    fs.mkdirSync(state);
    const clock = (globalStopFile?: string) => stopClock({ stateDir: path.join(sandbox, "goal"), goalId: "g", now: () => new Date(), globalStopFile }).reason();
    expect([globalStopReason(), clock(stopFile())]).toEqual([null, null]);
    fs.symlinkSync("/nowhere", stopFile());
    expect(globalStopReason()).toContain(stopFile());
    expect(clock(stopFile())).toContain("sdd goal resume g");
    expect(clock()).toBeNull(); // A goal that somebody watches
    guardOf({}, () => EVENING, (guard) => {
      expect(guard.reserveRun({ projectId: "p", goalId: "a", runId: null, source: "run" })).toMatchObject({ ok: false, kind: "stop" });
      expect(guard.reserveSpend(request())).toMatchObject({ kind: "stop" });
    });
    expect([runRows(), spendRows()]).toEqual([[], []]);
  });
});

// --- The meter ------------------------------------------------------------------------------------------------------------

const costing = (usd: number, over: Partial<WorkerResult> = {}): WorkerResult => ({ ok: true, summary: "PASS", durationMs: 5_000, issues: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: usd, source: "cli", basis: "reported" }, ...over });
const until = async (what: string, isTrue: () => boolean) => {
  for (let i = 0; i < 500 && !isTrue(); i++) await Bun.sleep(10);
  if (!isTrue()) throw new Error(`Never happened: ${what}`);
};

describe("Every paid call of an unattended goal", () => {
  let store: GoalStore;
  let guard: UnattendedGuard | undefined;
  beforeEach(() => {
    guard = undefined;
    store = new GoalStore(dir, "p", "g");
  });
  afterEach(() => {
    store.close();
    guard?.close();
  });
  const brief = (over: Partial<WorkerBrief> = {}): WorkerBrief => ({ runId: "run", role: "implementer", stage: "implementation", model: "claude-sonnet-5-5", effort: "medium", cwd: dir, workerPreamblePath: "w.md", pointers: [], objective: "x", timeoutMs: 60_000, ...over });
  function metered(maxCost24hUsd: number, driver: WorkerDriver, over: Partial<GoalMeteredDriverOptions> = {}): WorkerDriver {
    guard ??= new UnattendedGuard({ maxRuns24h: 10, maxCost24hUsd });
    return createGoalMeteredDriver({
      driver, store, runId: "run", planRevision: 1, groupId: "a", initiativeId: "i", limitUsd: null, ledger: { rootDir: dir, project: "p" },
      governor: new ResourceGovernor({ stateDir: path.join(sandbox, "governor"), pollIntervalMs: 20, probeHost: () => HOST }),
      unattendedGuard: guard.spendGuardFor({ reservationId: "r", projectId: "p", goalId: "g", localDbPath: store.dbPath }), ...over,
    });
  }
  const leases = () => {
    const db = new Database(path.join(sandbox, "governor/resource-governor/governor.sqlite"));
    const left = db.query("SELECT * FROM heavy_leases").all();
    db.close();
    return left;
  };

  test("is set aside and settled in both databases, also when the goal has no limit of its own", async () => {
    const caps: Array<number | undefined> = [];
    const tool = metered(50, {
      id: "claude-cli",
      dispatch: async (b) => {
        caps.push(b.maxCostUsd);
        expect(store.listPendingEffects("run")[0].reservedUsd).toBeGreaterThan(0);
        expect(spendRows()).toEqual([{ status: "pending", reserved_usd: caps[0]!, settled_usd: 0 }]);
        return costing(0.4);
      },
    });
    expect((await tool.dispatch(brief())).ok).toBe(true);
    expect(caps[0]).toBeGreaterThanOrEqual(5);
    expect(caps[0]).toBeLessThan(50); // The other goals can go on meanwhile
    expect(store.settledSpendUsd("run")).toBe(0.4);
    expect(spendRows()).toEqual([{ status: "completed", reserved_usd: caps[0]!, settled_usd: 0.4 }]);
  });

  test("gets no more than all goals together have left, and none starts when that is not enough", async () => {
    const caps: Array<number | undefined> = [];
    const tool = metered(3, { id: "claude-cli", dispatch: async (b) => (caps.push(b.maxCostUsd), costing(2.995)) }, { limitUsd: 100 });
    await tool.dispatch(brief());
    expect(caps).toEqual([3]);
    const refused = await tool.dispatch(brief({ objective: "y" })).then(() => null, (err: unknown) => err);
    expect(refused).toBeInstanceOf(SpendLimitReached);
    expect(String(refused)).toMatch(/\$3\.00 of the \$3\.00 .* 24 hours.*free from 20/);
    expect(caps).toHaveLength(1);
    expect(store.listEffects("run").map((e) => [e.status, e.settledUsd, e.metadata.neverStarted])).toEqual([["completed", 2.995, undefined], ["failed", 0, true]]);
    expect(leases()).toEqual([]);
    expect(spendRows()).toHaveLength(1);
  });

  test("a tool that costs nothing is not counted, but stops with the others", async () => {
    let calls = 0;
    const tool = metered(0, { id: "mock", dispatch: async () => (calls++, costing(0)) });
    await tool.dispatch(brief());
    expect(spendRows()).toEqual([]);
    stopAll();
    await expect(tool.dispatch(brief({ objective: "y" }))).rejects.toMatchObject({ problem: "run-interrupted" });
    expect(calls).toBe(1);
  });

  test("one that waits for a call of another goal leaves nothing set aside, and starts when that has ended", async () => {
    const tool = metered(6, { id: "claude-cli", dispatch: async () => costing(0.1) }, { limitUsd: 100 });
    const other = guard!.reserveSpend(request({ minUsd: 6, wantUsd: 6 }));
    if (other.kind !== "granted") throw new Error(other.kind);
    let isOver = false;
    // Whoever waits only for its own goal would never hear of it
    const waiting = createGoalMeteredDriver({
      driver: { id: "claude-cli", dispatch: async () => costing(0.1) }, store, runId: "run", planRevision: 1, groupId: "b", initiativeId: "j", limitUsd: 100, ledger: { rootDir: dir, project: "p" },
      governor: new ResourceGovernor({ stateDir: path.join(sandbox, "governor"), pollIntervalMs: 20, probeHost: () => HOST }), onWaitForBudget: () => new Promise(() => {}),
      unattendedGuard: guard!.spendGuardFor({ reservationId: "r", projectId: "p", goalId: "g", localDbPath: store.dbPath }),
    }).dispatch(brief()).then((res) => ((isOver = true), res));
    await Bun.sleep(300);
    expect([isOver, store.listEffects("run"), leases()]).toEqual([false, [], []]);
    guard!.settleSpend(other.globalEffectId, "completed", 1);
    expect((await waiting).ok).toBe(true);
    expect((await tool.dispatch(brief({ objective: "y" }))).ok).toBe(true);
    expect(store.listEffects("run").map((e) => e.status)).toEqual(["completed", "completed"]);
  }, 20_000);

  test("STOP is looked at once the slot is free, right before the money", async () => {
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const tool = metered(50, { id: "claude-cli", dispatch: async () => (calls++, await gate.promise, costing(0.1)) }, { maxParallel: 1 });
    const first = tool.dispatch(brief());
    await until("the first runs", () => calls === 1);
    const second = tool.dispatch(brief({ objective: "y" })).then(() => null, (err: unknown) => err);
    await Bun.sleep(50);
    stopAll();
    gate.resolve();
    expect((await first).ok).toBe(true); // What runs ends as it would
    expect(await second).toMatchObject({ problem: "run-interrupted", message: expect.stringContaining(stopFile()) });
    expect([calls, spendRows().length, store.listPendingEffects("run"), leases()]).toEqual([1, 1, [], []]);
  }, 20_000);

  test("what nobody knows the price of is charged in full, and what never ran is free", async () => {
    const results: Array<() => WorkerResult> = [
      () => costing(0, { usage: undefined }),
      () => costing(0, { ok: false, failureKind: "environment", usage: undefined }),
      () => { throw Object.assign(new Error("Executable not found in $PATH: claude"), { code: "ENOENT" }); },
    ];
    let next = 0;
    const tool = metered(90, { id: "claude-cli", dispatch: async () => results[next++]() });
    for (let i = 0; i < results.length; i++) await tool.dispatch(brief({ objective: `${i}` })).catch(() => {});
    expect(spendRows().map((s) => s.settled_usd === s.reserved_usd)).toEqual([true, false, false]);
    expect(spendRows().slice(1).map((s) => s.settled_usd)).toEqual([0, 0]);
  });
});

// --- Whole goals ----------------------------------------------------------------------------------------------------------

interface FakePr {
  number: number; state: "OPEN" | "MERGED" | "CLOSED"; url: string; headRefName: string; headRefOid: string; baseRefName: string; baseRefOid: string; isDraft: boolean;
  mergeCommit: { oid: string } | null; headRepository: { name: string }; headRepositoryOwner: { login: string };
}
const origin = () => path.join(sandbox, "origin.git");
/** GitHub, as far as a goal sees it. Git talks to a local remote that has its address. */
function provider() {
  const prs: FakePr[] = [];
  const state = { prs, down: false };
  const answer = (value: unknown) => ({ exitCode: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
  const runCmd: DeliveryCommandRunner = (argv, options) => {
    if (argv[0] === "git" && argv[1] === "remote") return answer(`${REPO_URL}.git\n`);
    if (argv[0] === "git") return runCommand(argv, options);
    if (state.down) return { exitCode: 1, stdout: "", stderr: "HTTP 502" };
    const flag = (name: string) => argv[argv.indexOf(name) + 1];
    if (argv[2] === "list") return answer(prs.filter((p) => p.headRefName === flag("--head")));
    if (argv[2] === "view") return answer(prs.find((p) => String(p.number) === argv[3]) ?? {});
    const number = 77 + prs.length;
    prs.push({
      number, state: "OPEN", url: `${REPO_URL}/pull/${number}`, headRefName: flag("--head"), headRefOid: git(["--git-dir", origin(), "rev-parse", `refs/heads/${flag("--head")}`], sandbox), baseRefName: flag("--base"),
      baseRefOid: "0".repeat(40), isDraft: argv.includes("--draft"), mergeCommit: null, headRepository: { name: "repo" }, headRepositoryOwner: { login: "Acme" },
    });
    return answer(`${prs.at(-1)!.url}\n`);
  };
  const squash = (pr: FakePr): void => {
    const clone = fs.mkdtempSync(path.join(sandbox, "clone-"));
    git(["clone", "-q", origin(), clone], sandbox);
    git(["merge", "-q", "--squash", pr.headRefOid], clone);
    const oid = commitAll("squash", clone);
    git(["push", "-q", "origin", "HEAD:main"], clone);
    Object.assign(pr, { state: "MERGED", mergeCommit: { oid } });
  };
  return Object.assign(state, { runCmd, squash });
}
let server: ReturnType<typeof provider>;

const GOAL = "g";
const groupOf = (part: Part): GoalGroupSpec => ({ id: part, title: `Part ${part}`, engine: "direct-fix", objective: `Make ${part} ${WANTED[part]}`, output_paths: [`src/${part}.ts`], outcome_ids: [`OUT-${part.toUpperCase()}`] });

/** A goal whose plan a person approved, with a remote. */
async function plannedGoal(deliveryMode: GoalDeliveryMode, parts: Part[]): Promise<void> {
  const whole = deliveryMode === "mode_a_prs" ? [{ id: "OUT-WHOLE", which: parts.join(",") }] : [];
  const checks = [...parts.map((part) => ({ id: `OUT-${part.toUpperCase()}`, which: part as string })), ...whole];
  initGoalScaffold(dir, { id: GOAL, title: "Parts", goal: "Every part has its value", outcomes: checks.map(({ id }) => ({ id, description: id, verification_kind: "test", min_tests_executed: 1 })) });
  const pinned = pinCheckerBlobs(dir, [CHECKER]);
  const { verificationPlanSha } = saveVerificationPlan(dir, GOAL, checks.map(({ id, which }) => ({
    outcome_id: id, verification_kind: "test", argv: [process.execPath, CHECKER, which], test_ids: [which], min_tests_executed: 1, reporter: { kind: "json-summary", output_path: "report.json" }, pinned_checkers: pinned,
  })));
  const { spec, specSha } = loadGoalBundle(dir, GOAL);
  saveExecutionPlan(dir, GOAL, {
    schema_version: 1, goal_id: GOAL, spec_sha: specSha, verification_plan_sha: verificationPlanSha, delivery_mode: deliveryMode, groups: parts.map(groupOf), ...(whole.length > 0 ? { whole_goal_outcome_ids: ["OUT-WHOLE"] } : {}),
  }, spec, specSha, verificationPlanSha);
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
const governor = () => new ResourceGovernor({ pollIntervalMs: 20, probeHost: () => HOST });
const run = (over: Partial<RunGoalOptions> = {}) => runGoal({ rootDir: dir, goalId: GOAL, mockHandler: noAgents, deliveryRunCmd: server.runCmd, governor: governor(), ...over });
const approve = (groupId?: Part) => approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: OPEN_PR_GATE_ID, groupId, actor: "lead", deliveryRunCmd: server.runCmd });

/** Builders and reviewers of two vendors, for a price. `step` runs before each call. */
function agents(usd = 0.25, step: (brief: WorkerBrief) => void = () => {}) {
  const calls: string[] = [];
  const work = (id: "claude-cli" | "codex-cli"): WorkerDriver => ({
    id,
    dispatch: async (brief) => {
      calls.push(brief.role);
      step(brief);
      for (const part of brief.role === "implementer" ? PARTS : []) if (brief.outputPaths?.includes(`src/${part}.ts`)) write(`src/${part}.ts`, `export const value = () => ${WANTED[part]};\n`, brief.cwd);
      return costing(usd);
    },
  });
  return { calls, roleDriverInstances: { implementer: work("claude-cli"), code_reviewer: work("codex-cli"), verifier: work("claude-cli") }, mockHandler: (brief: WorkerBrief) => (step(brief), costing(0)) };
}
function inStore<T>(work: (store: GoalStore) => T): T {
  const store = new GoalStore(dir, loadProject(dir).config.project.id, GOAL);
  try {
    return work(store);
  } finally {
    store.close();
  }
}
const saved = (): GoalRunRecord => inStore((s) => s.getRun(GOAL)!);
const phases = () => Object.fromEntries(inStore((s) => s.listGroups(saved().runId, saved().planRevision)).map((g) => [g.groupId, g.deliveryPhase]));
/** One group, and its pull request is open. */
async function openedModeB(): Promise<FakePr> {
  await plannedGoal("mode_b_pr", ["a"]);
  expect((await run(agents())).run.status).toBe("VERIFIED");
  approve();
  expect((await run()).run).toMatchObject({ status: "PR_OPEN", deliveryPhase: "pr_open", prId: "77", prRepo: "github.com/Acme/repo" });
  return server.prs[0];
}
const withoutTimes = ({ updatedAt: _at, ...record }: GoalRunRecord) => record;

describe("A goal that nobody watches", () => {
  test("is counted, pays from what all goals share, and stops when that is used up", async () => {
    await plannedGoal("local_handoff", ["a"]);
    const paid = agents(0.9);
    const res = await run({ ...paid, unattended: true, maxCost24hUsd: 0.91 });
    // The builder used it up, so its reviewer is not asked. The goal itself has no limit
    expect(res.run).toMatchObject({ status: "BUDGET_EXCEEDED", problemCode: "budget", limitUsd: null, problemDetail: expect.stringContaining("All unattended goals together") });
    expect(paid.calls).toEqual(["implementer"]);
    expect(spendRows()).toEqual([{ status: "completed", reserved_usd: 0.91, settled_usd: 0.9 }]);
    expect(runRows()).toEqual([{ goal_id: GOAL, run_id: saved().runId, status: "completed", source: "run" }]);

    // Somebody who watches is not held back by it, and is not counted
    const watched = agents();
    expect((await run({ ...watched })).run.status).toBe("VERIFIED");
    expect(watched.calls).toContain("code_reviewer");
    expect([runRows().length, spendRows().length]).toEqual([1, 1]);
  }, SLOW);

  test("does not begin when the runs are used up, and is saved as it was", async () => {
    await plannedGoal("local_handoff", ["a"]);
    setConfig({ unattended_max_runs_24h: 1 });
    guardOf({ maxRuns24h: 1 }, Date.now, (guard) => expect(guard.reserveRun({ projectId: "other", goalId: "other", runId: null, source: "run" }).ok).toBe(true));
    const was = saved();
    const res = await run({ unattended: true, maxRuns24h: 500 }); // More than the project allows
    expect(res.unattendedRefusal).toMatchObject({ kind: "run_limit", nextWindowAt: expect.any(Number) });
    expect(res.run).toMatchObject({ status: "PAUSED", problemCode: "budget", problemDetail: expect.stringMatching(/limit of all goals together is 1\..*free from .*sdd goal resume g/) });
    expect(saved()).toEqual(was);
    expect(runRows()).toHaveLength(1);
    // The same program on another day
    const later = agents();
    const tomorrow = () => new Date(Date.now() + WINDOW_MS + 60_000);
    expect((await run({ unattended: true, now: tomorrow, ...later })).run.status).toBe("VERIFIED");
  }, SLOW);

  test("STOP at the start changes nothing, and in the middle ends the goal before the next paid call", async () => {
    await plannedGoal("local_handoff", ["a", "b"]);
    const was = saved();
    stopAll();
    const refused = await run({ unattended: true });
    expect(refused.run).toMatchObject({ status: "PAUSED", problemCode: "run-interrupted", problemDetail: expect.stringContaining(stopFile()) });
    expect(refused.unattendedRefusal?.kind).toBe("stop");
    expect([withoutTimes(saved()), fs.existsSync(dbFile())]).toEqual([withoutTimes(was), false]);
    fs.rmSync(stopFile());

    const stopping = agents(0.2, (brief) => void (brief.role === "implementer" && stopAll()));
    const paused = await run({ unattended: true, ...stopping });
    expect(paused.run).toMatchObject({ status: "PAUSED", problemCode: null, problemDetail: expect.stringContaining("Stopped before the next call (code_reviewer)"), deliveryPhase: "none" });
    expect(stopping.calls).toEqual(["implementer"]);
    expect(saved().status).toBe("PAUSED");
    expect(inStore((s) => s.listPendingEffects())).toEqual([]);
    fs.rmSync(stopFile());

    // Between two groups
    const between = agents(0.2, (brief) => void (brief.role === "verifier" && stopAll())); // The last one of a group
    const atBoundary = await run({ unattended: true, ...between });
    expect(atBoundary.run).toMatchObject({ status: "PAUSED", problemDetail: expect.stringContaining("Next: group 'b'") });
    expect(between.calls).toEqual(["code_reviewer", "verifier"]); // The edit was paid for already
    // It is for goals that nobody watches
    expect((await run({ ...agents() })).run.status).toBe("VERIFIED");
  }, SLOW);

  test("STOP in groups that are built side by side pauses the goal, whichever of them noticed it", async () => {
    await plannedGoal("local_handoff", ["a", "b"]);
    const stopping = agents(0.2, (brief) => void (brief.role === "implementer" && stopAll()));
    expect((await run({ unattended: true, maxParallelGroups: 2, ...stopping })).run).toMatchObject({ status: "PAUSED", problemCode: null });
    fs.rmSync(stopFile());
    expect((await run({ unattended: true, ...agents() })).run.status).toBe("VERIFIED");
  }, SLOW);

  test("planning has the same limits, and nothing of a refused one is saved", async () => {
    initGoalScaffold(dir, { id: GOAL, title: "t", goal: "g", outcomes: [{ id: "OUT-A", description: "d", verification_kind: "command" }] });
    let calls = 0;
    const architect: WorkerDriver = { id: "claude-cli", dispatch: async () => (calls++, costing(1, { summary: "no plan" })) };
    const plan = (over: object) => planGoalWithArchitect({ rootDir: dir, goalId: GOAL, driver: architect, ...over });
    stopAll();
    await expect(plan({ unattended: true })).rejects.toMatchObject({ problem: "run-interrupted" });
    fs.rmSync(stopFile());
    await expect(plan({ maxCost24hUsd: 0 })).rejects.toBeInstanceOf(SpendLimitReached);
    expect([calls, runRows()[0]]).toEqual([0, { goal_id: GOAL, run_id: saved().runId, status: "failed", source: "plan" }]);
    await expect(plan({ maxRuns24h: 1 })).rejects.toMatchObject({ problem: "budget" });
    await expect(plan({ unattended: true })).rejects.toThrow("no usable plan");
    expect([calls, spendRows().map((s) => s.settled_usd)]).toEqual([2, [1, 1]]);
  }, SLOW);

  test("a merged pull request is still observed and verified when the money is used up, and a limit on runs leaves the delivery alone", async () => {
    const pr = await openedModeB();
    guardOf({ maxRuns24h: 1, maxCost24hUsd: 1 }, Date.now, (guard) => {
      expect(guard.reserveRun({ projectId: "other", goalId: "other", runId: null, source: "run" }).ok).toBe(true);
      expect(guard.reserveSpend(request()).kind).toBe("granted");
    });
    const was = saved();
    for (const refused of [await run({ maxRuns24h: 1 }), (stopAll(), await run({ unattended: true }))]) {
      expect(refused.run).toMatchObject({ status: "PR_OPEN", deliveryPhase: "pr_open", prId: "77" });
      expect(refused.unattendedRefusal).toBeDefined();
    }
    fs.rmSync(stopFile());
    expect(saved()).toEqual(was);
    server.squash(pr);
    expect((await run({ maxCost24hUsd: 0 })).run).toMatchObject({ status: "DELIVERED", deliveryPhase: "delivered" });
    const counted = runRows().length;
    expect((await run({ unattended: true })).run.status).toBe("DELIVERED"); // Nothing is left to do, so it is no run
    expect(runRows()).toHaveLength(counted);
  }, SLOW);
});

test("commands that only read never make the database, nor the folder it would be in", async () => {
  initGoalScaffold(dir, { id: GOAL, title: "t", goal: "g", outcomes: [{ id: "OUT-A", description: "d", verification_kind: "command" }] });
  inStore(() => {});
  const projectId = loadProject(dir).config.project.id;
  const scope = { rootDir: dir, projectId, days: 30 };
  buildGoalScorecard({ ...scope, frameworkRoot: null });
  buildShiftDigest(scope);
  mineGoalFriction(scope);
  buildEscalationDossier({ rootDir: dir, projectId, goalId: GOAL });
  buildFactoryUiSnapshot(dir);
  expect(fs.existsSync(state)).toBe(false);
  for (const args of [["goal", "status", "--id", GOAL], ["goal", "digest"], ["factory", "ui", "--export", path.join(sandbox, "ui.html")]]) {
    const proc = runCommand([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), ...args, "--root", dir], { cwd: dir, env: { ...process.env, SDD_FACTORY_ROLE: "" } });
    expect([args[1], proc.exitCode, proc.stderr.toString()]).toEqual([args[1], 0, ""]);
  }
  expect(fs.existsSync(state)).toBe(false);
}, SLOW);

// --- Events ---------------------------------------------------------------------------------------------------------------

const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const github = (prId: number, over: { action?: string; merged?: boolean; url?: string } = {}) =>
  ({ action: over.action ?? "closed", repository: { full_name: "acme/repo", html_url: over.url ?? REPO_URL }, pull_request: { number: prId, merged: over.merged ?? true, merge_commit_sha: "f".repeat(40), head: { ref: "goal/other" } } });
const gitlab = (iid: number, attributes: object, url = "https://git.example:8443/Group/sub/repo") => ({ object_kind: "merge_request", project: { web_url: url }, object_attributes: { iid, ...attributes } });
const sign = (body: Uint8Array, secret = SECRET) => `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;

describe("An event", () => {
  test("of GitHub is signed as the bytes that came, and nothing else is valid", () => {
    const body = bytes('{ "a":1 }');
    const good = sign(body);
    expect(verifyGithubSignature(body, good, SECRET)).toBe(true);
    expect(verifyGithubSignature(bytes({ a: 1 }), good, SECRET)).toBe(false); // The same JSON, other bytes
    for (const wrong of [sign(body, "other"), good.slice(0, -1), `${good}0`, good.replace("sha256=", "sha1="), good.replace(/.$/, "g"), "", null, undefined]) expect(verifyGithubSignature(body, wrong, SECRET)).toBe(false);
    for (const empty of ["", " "]) expect(verifyGithubSignature(body, sign(body, empty), empty)).toBe(false);
  });

  test("of GitLab brings the token itself", () => {
    expect(verifyGitlabToken(SECRET, SECRET)).toBe(true);
    for (const wrong of [`${SECRET} `, SECRET.slice(1), "", null, undefined]) expect(verifyGitlabToken(wrong, SECRET)).toBe(false);
    expect(verifyGitlabToken("", "")).toBe(false);
  });

  test("wakes only for a pull request that was merged or closed", () => {
    const parse = (value: unknown, eventType?: string, deliveryId = "d-1") => parseWakeupEvent(bytes(value), { provider: "github", eventType, deliveryId });
    const event = { provider: "github" as const, repository: "github.com/acme/repo", prId: "77", deliveryId: "d-1" };
    expect(parse(github(77), "pull_request")).toEqual({ kind: "pull_request", event: { ...event, state: "merged" } });
    expect(parse(github(77, { merged: false }))).toEqual({ kind: "pull_request", event: { ...event, state: "closed" } });
    expect(parse("not even JSON", "ping")).toEqual({ kind: "ignored", reason: "ping" });
    for (const [value, type] of [[github(77, { action: "opened" }), "pull_request"], [github(77), "issues"], [{ action: "closed" }, undefined]] as const) expect(parse(value, type).kind).toBe("ignored");

    const mr = (value: unknown) => parseWakeupEvent(bytes(value), { provider: "gitlab" });
    const first = mr(gitlab(5, { state: "merged" }));
    expect(first).toMatchObject({ event: { provider: "gitlab", repository: "git.example:8443/group/sub/repo", prId: "5", state: "merged", deliveryId: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) } });
    expect(mr(gitlab(5, { state: "merged" }))).toEqual(first); // The same bytes are the same event
    expect(mr(gitlab(5, { state: "opened", action: "close" }))).toMatchObject({ event: { state: "closed" } });
    for (const other of [gitlab(5, { state: "opened", action: "update" }), { object_kind: "push" }]) expect(mr(other).kind).toBe("ignored");
  });

  test("that is malformed is refused", () => {
    const refused = (value: unknown, deliveryId?: string) => {
      try {
        parseWakeupEvent(typeof value === "object" && value instanceof Uint8Array ? value : bytes(value), { provider: "github", deliveryId });
      } catch (err) {
        return err instanceof WakeupRefused ? err.status : err;
      }
      return null;
    };
    const { repository, ...withoutRepository } = github(77);
    expect(repository).toBeDefined();
    for (const wrong of ["{", "[]", "null", "payload=%7B%7D", new Uint8Array([0x7b, 0xff, 0x7d]), withoutRepository, github(1.5), github(-1), { ...github(1), pull_request: { number: "77" } }]) expect(refused(wrong)).toBe(400);
    for (const url of ["file:///srv/repo.git", "/srv/repo", "acme/repo", "ssh://git@github.com/acme/repo", "https:///acme/repo", "https://github.com/acme", "https://u:p@github.com/acme/repo", "https://github.com/acme/%2e%2e", "https://github.com/acme/repo?x=1"]) {
      expect([url, refused(github(77, { url }))]).toEqual([url, 400]);
    }
    expect(refused(github(77), "a b")).toBe(400);
  });

  test("names its repository as a goal has saved it", () => {
    expect(canonicalWebRepository("https://GitHub.com/Acme/Repo.git/")).toBe("github.com/acme/repo");
    const observed = "git.example:8443/group/repo";
    // Without a persisted PR URL proving port 8443, a portless saved repo does NOT match a different-port server (P0 #6)
    expect(["git.example:8443/Group/repo", "git.example/group/repo", "git.example:22/group/repo", "group/repo", "/srv/git.example:8443/group/repo", "other.example/group/repo", null].map((one) => isSameRepository(one, observed))).toEqual([true, false, false, false, false, false, false]);
    // With a persisted PR URL: exact authority+port is enforced!
    expect(isSameRepository("git.example/group/repo", observed, "https://git.example:8443/group/repo/-/merge_requests/5", "gitlab")).toBe(true);
    expect(isSameRepository("git.example/group/repo", observed, "https://git.example/group/repo/pull/77", "github")).toBe(false);
  });
});

/** The CLI and the server without the network: the goal asks the provider of the test. */
const wakeOptions = (over: Partial<GoalWakeOptions> = {}): GoalWakeOptions => ({
  rootDir: dir, rawBody: bytes(github(77)), provider: "github", eventType: "pull_request", deliveryId: "d-1",
  runOptions: { mockHandler: noAgents, deliveryRunCmd: server.runCmd, governor: governor() }, ...over,
});
const outcomes = (result: GoalWakeResult) => result.goals.map((g) => g.outcome);
const deliveries = () => rows<{ delivery_key: string; status: string }>("SELECT delivery_key, status FROM wakeup_deliveries ORDER BY rowid");

describe("sdd goal wake", () => {
  test("a merged pull request is delivered without an agent, once", async () => {
    const pr = await openedModeB();
    server.squash(pr);
    const dry = await handleGoalWakeEvent(wakeOptions({ dryRun: true }));
    expect([outcomes(dry), fs.existsSync(dbFile()), saved().status]).toEqual([["would_wake"], false, "PR_OPEN"]);
    for (const [other, status] of [[{ rawBody: bytes(github(78)) }, "no_match"], [{ rawBody: bytes(github(77, { url: "https://evil.example/acme/repo" })) }, "no_match"], [{ eventType: "ping" }, "ignored"]] as const) {
      expect((await handleGoalWakeEvent(wakeOptions(other))).status).toBe(status);
    }
    expect(fs.existsSync(dbFile())).toBe(false);

    const woken = await handleGoalWakeEvent(wakeOptions({ maxCost24hUsd: 0 })); // It is free
    expect(woken).toMatchObject({ status: "handled", goals: [{ goalId: GOAL, groupId: null, outcome: "completed", status: "DELIVERED" }] });
    expect(runRows()).toEqual([{ goal_id: GOAL, run_id: saved().runId, status: "completed", source: "wake" }]);
    const keyOf = (payload: unknown) => `github:sha256:${crypto.createHash("sha256").update(bytes(payload)).digest("hex")}`;
    expect(deliveries()).toEqual([{ delivery_key: keyOf(github(77)), status: "completed" }]);
    expect((await handleGoalWakeEvent(wakeOptions())).status).toBe("no_match"); // Nobody waits for it any more
    expect(runRows()).toHaveLength(1);
  }, SLOW);

  test("the same event again does nothing when it was dealt with, and goes on when it could not be", async () => {
    const pr = await openedModeB();
    pr.state = "CLOSED";
    const closedPayload = github(77, { merged: false });
    const closed = (deliveryId = "closed") => handleGoalWakeEvent(wakeOptions({ rawBody: bytes(closedPayload), deliveryId }));
    expect((await closed("closed-1")).goals).toMatchObject([{ outcome: "completed", status: "WAITING_FOR_HUMAN" }]);
    // P0 #3: Replaying the identical signed bytes with a DIFFERENT unsigned deliveryId header is still a duplicate!
    expect(outcomes(await closed("closed-1"))).toEqual(["duplicate"]);
    expect(outcomes(await closed("closed-2"))).toEqual(["duplicate"]);
    expect(runRows()).toHaveLength(1);

    server.squash(pr);
    const store = new GoalStore(dir, loadProject(dir).config.project.id, GOAL);
    const lock = store.acquireOwnerLock();
    expect((await handleGoalWakeEvent(wakeOptions())).goals).toMatchObject([{ outcome: "released", detail: expect.stringContaining("already running") }]);
    lock.release();
    store.close();
    stopAll();
    expect(outcomes(await handleGoalWakeEvent(wakeOptions()))).toEqual(["released"]);
    fs.rmSync(stopFile());
    expect((await handleGoalWakeEvent(wakeOptions({ maxRuns24h: 1 }))).goals).toMatchObject([{ outcome: "released", detail: expect.stringContaining("free from") }]);
    server.down = true;
    expect((await handleGoalWakeEvent(wakeOptions())).goals).toMatchObject([{ outcome: "released", status: "ENVIRONMENT_FAILURE" }]);
    server.down = false;
    pr.state = "OPEN"; // The provider sends the event before it says so itself
    expect((await handleGoalWakeEvent(wakeOptions())).goals).toMatchObject([{ outcome: "released", detail: expect.stringContaining("does not show yet") }]);
    pr.state = "MERGED";
    const closedKey = `github:sha256:${crypto.createHash("sha256").update(bytes(closedPayload)).digest("hex")}`;
    expect(deliveries()).toEqual([{ delivery_key: closedKey, status: "completed" }]);
    expect((await handleGoalWakeEvent(wakeOptions())).goals).toMatchObject([{ outcome: "completed", status: "DELIVERED" }]);
  }, SLOW);

  test("a claim of a program that died is free again, and one of a living program is not", () => {
    const delivery = { deliveryKey: "k", projectId: "p", goalId: "g", provider: "github", repository: "r", prId: "1" };
    const ledger = new UnattendedLedger();
    try {
      expect([ledger.claimDelivery(delivery), ledger.claimDelivery(delivery), ledger.claimDelivery({ ...delivery, goalId: "h" })]).toEqual(["claimed", "duplicate", "claimed"]);
      const db = new Database(dbFile());
      db.query("UPDATE wakeup_deliveries SET pid = ?, process_start_time = NULL WHERE goal_id = 'g'").run(deadPid());
      db.close();
      expect([ledger.claimDelivery(delivery), ledger.claimDelivery({ ...delivery, goalId: "h" })]).toEqual(["claimed", "duplicate"]);
      ledger.completeDelivery(delivery);
      ledger.releaseDelivery(delivery); // Too late
      expect(ledger.claimDelivery(delivery)).toBe("duplicate");
    } finally {
      ledger.close();
    }
  });

  test("a goal that moved on while the event waited is left alone, and nothing is counted", async () => {
    await openedModeB();
    const { runId, planRevision } = saved();
    const expected = { runId, planRevision, groupId: null, provider: "github" as const, repository: "github.com/acme/repo", prId: "77" };
    for (const other of [{ prId: "78" }, { runId: "goal-g-other" }, { planRevision: planRevision + 1 }, { repository: "evil.example/acme/repo" }, { provider: "gitlab" as const }, { groupId: "a" }]) {
      expect((await run({ unattended: true, expectedWakeup: { ...expected, ...other } })).staleWakeup).toBeDefined();
    }
    // Reopened between the look at the database and the lock. Without the second look the goal would be built or published again
    const reopened = await handleGoalWakeEvent(wakeOptions({
      resume: async (opts) => {
        reopenGoalDelivery({ rootDir: dir, goalId: GOAL, deliveryRunCmd: server.runCmd });
        return runGoal(opts);
      },
    }));
    expect(reopened.goals).toMatchObject([{ outcome: "stale", status: "PREFLIGHT" }]);
    expect(saved()).toMatchObject({ status: "PREFLIGHT", deliveryPhase: "none", prId: null });
    expect(server.prs).toHaveLength(1);
    expect([runRows(), deliveries().map((d) => d.status)]).toEqual([[], ["completed"]]);
  }, SLOW);

  test("with a pull request for each group, the event of one is about that group", async () => {
    await plannedGoal("mode_a_prs", ["a", "b"]);
    await run({ ...agents() });
    approve("a");
    approve("b");
    expect((await run()).run).toMatchObject({ status: "PR_OPEN", deliveryPhase: "groups_active" });
    const prOf = (part: Part) => server.prs.find((pr) => pr.headRefName.startsWith(`goal-pr/${GOAL}/${part}-`))!;
    const wake = (part: Part, over: Partial<GoalWakeOptions> = {}) => handleGoalWakeEvent(wakeOptions({ rawBody: bytes(github(prOf(part).number)), deliveryId: part, ...over }));

    server.squash(prOf("b"));
    stopAll();
    expect(outcomes(await wake("b"))).toEqual(["released"]);
    expect([phases(), saved().deliveryPhase]).toEqual([{ a: "pr_open", b: "pr_open" }, "groups_active"]);
    fs.rmSync(stopFile());
    expect((await wake("b", { maxCost24hUsd: 0 })).goals).toMatchObject([{ groupId: "b", outcome: "completed", status: "PR_OPEN" }]);
    expect(phases()).toEqual({ a: "pr_open", b: "merged" });
    expect((await wake("b")).status).toBe("no_match");
    server.squash(prOf("a"));
    expect((await wake("a")).goals).toMatchObject([{ groupId: "a", outcome: "completed", status: "DELIVERED" }]);
    expect(runRows().map((r) => r.source)).toEqual(["wake", "wake"]);
  }, SLOW);
});

// --- The server -------------------------------------------------------------------------------------------------------------

/** Goals that wait for pull requests 1 to `count`, without any work behind them. */
function waitingGoals(count: number): void {
  const projectId = loadProject(dir).config.project.id;
  for (let i = 1; i <= count; i++) {
    const goalId = `goal-${i}`;
    initGoalScaffold(dir, { id: goalId, title: goalId, goal: "G", outcomes: [{ id: "OUT-A", description: "d", verification_kind: "command" }] });
    const store = new GoalStore(dir, projectId, goalId);
    const at = new Date().toISOString();
    store.upsertRun({
      goalId, runId: `run-${i}`, specSha: "s", verificationPlanSha: "v", planRevision: 1, baseBranch: "main", baseSha: "0", candidateSha: "c", candidateTreeSha: "t", verifiedBaseSha: null, initiativeId: "i", worktreeDir: null, branchName: null,
      status: "PR_OPEN", repairsUsed: 0, baseRefreshesUsed: 0, spentUsd: 0, limitUsd: null, problemCode: null, problemDetail: null, deliveryMode: "mode_b_pr", deliveryPhase: "pr_open", prProvider: "github", prRemote: "origin", prRepo: "github.com/acme/repo", prId: String(i), createdAt: at, updatedAt: at,
    });
    store.close();
  }
}

describe("sdd goal watch", () => {
  let watch: ReturnType<typeof startGoalWatchServer> | null = null;
  afterEach(async () => {
    await watch?.stop();
    watch = null;
  });
  const start = (over: Partial<GoalWatchOptions> = {}) => (watch = startGoalWatchServer({ rootDir: dir, secret: SECRET, port: 0, runOptions: wakeOptions().runOptions, ...over }));
  const post = (body: BodyInit, headers: Record<string, string> = {}, url = watch!.url) => fetch(url, { method: "POST", body, headers: { "Content-Type": "application/json", "X-GitHub-Event": "pull_request", ...headers } });
  const send = (value: unknown, deliveryId: string, headers: Record<string, string> = {}) => {
    const body = bytes(value);
    return post(new Blob([body as Uint8Array<ArrayBuffer>]), { "X-Hub-Signature-256": sign(body), "X-GitHub-Delivery": deliveryId, ...headers });
  };

  test("listens on this computer only, with a secret", () => {
    for (const host of ["0.0.0.0", "localhost", "192.168.0.2", "::"]) expect(() => start({ host: host as "::1" })).toThrow("this computer only");
    for (const secret of ["", "  "]) expect(() => start({ secret })).toThrow("needs the secret");
    hostLimits("max_runs_24h: lots\n");
    expect(() => start()).toThrow("max_runs_24h");
  });

  test("answers for what it does not take, before it looks at any goal", async () => {
    waitingGoals(1);
    const { url } = start({ resume: async () => { throw new Error("Nobody may be woken"); } });
    const statusOf = async (res: Promise<Response>) => (await res).status;
    expect(await statusOf(fetch(url))).toBe(405);
    expect(await statusOf(fetch(url, { method: "PUT", body: "{}" }))).toBe(405);
    expect(await statusOf(post("{}", {}, url.replace("/webhook", "/")))).toBe(404);
    for (const signature of [sign(bytes(github(1)), "other"), "", "sha256=00"]) expect(await statusOf(send(github(1), "d", { "X-Hub-Signature-256": signature }))).toBe(401);
    expect(await statusOf(fetch(url, { method: "POST", body: "{}" }))).toBe(401);
    expect(await statusOf(send("{", "d"))).toBe(400);
    expect(await statusOf(send("x".repeat(MAX_WAKEUP_BODY_BYTES + 1), "d"))).toBe(413);
    expect(await statusOf(send("", "d", { "X-GitHub-Event": "ping" }))).toBe(200);
    expect(await (await send(github(9), "d")).json()).toMatchObject({ status: "ignored", reason: expect.stringContaining("No goal waits") });
    expect(fs.existsSync(dbFile())).toBe(false);
    // Without a length nobody knows before it is read. It is not read to its end
    let sent = 0;
    const endless = new ReadableStream({ pull: (c) => { c.enqueue(new Uint8Array(65_536)); if (++sent > 1_000) c.close(); } });
    expect(await post(endless, { "X-Hub-Signature-256": "sha256=00" }).then((res) => res.status, () => 413)).toBe(413);
    expect(sent).toBeLessThan(1_000);
  }, 30_000);

  test("wakes one goal after another, and sends back what has no place in the queue", async () => {
    waitingGoals(5);
    const seen: string[] = [];
    const gates = new Map<string, () => void>();
    start({
      maxPending: 2,
      resume: async ({ goalId, unattended, expectedWakeup }) => {
        seen.push(goalId);
        expect([unattended, expectedWakeup?.prId]).toEqual([true, goalId.slice(5)]);
        await new Promise<void>((resolve) => gates.set(goalId, resolve));
        const store = new GoalStore(dir, loadProject(dir).config.project.id, goalId);
        const record = { ...store.getRun(goalId)!, status: "DELIVERED" as const };
        store.close();
        return { run: record, proofs: [], approvals: [], abandonedPaidEffects: 0 };
      },
    });
    const statuses: number[] = [];
    for (let i = 1; i <= 4; i++) statuses.push((await send(github(i), `d-${i}`)).status);
    expect(statuses).toEqual([202, 202, 202, 429]); // One runs and two wait
    expect([seen, watch!.pending()]).toEqual([["goal-1"], 2]);
    expect(await (await send(github(2), "d-2")).json()).toMatchObject({ status: "duplicate" });
    gates.get("goal-1")!();
    await until("the second runs", () => gates.has("goal-2"));
    expect((await send(github(4), "d-4")).status).toBe(202); // It was not lost
    for (const goalId of ["goal-2", "goal-3"]) {
      await until(`${goalId} runs`, () => gates.has(goalId));
      gates.get(goalId)!();
    }
    await until("the fourth runs", () => gates.has("goal-4"));
    expect((await send(github(5), "d-5")).status).toBe(202);
    const stopped = watch!.stop(); // The one that runs ends, the one that waits can come again
    gates.get("goal-4")!();
    await stopped;
    expect(seen).toEqual(["goal-1", "goal-2", "goal-3", "goal-4"]);
    expect(deliveries().map((d) => [d.delivery_key, d.status])).toEqual(
      [1, 2, 3, 4].map((i) => [`github:sha256:${crypto.createHash("sha256").update(bytes(github(i))).digest("hex")}`, "completed"]),
    );
    await expect(send(github(5), "d-5")).rejects.toThrow();
  }, 30_000);

  test("delivers a goal whose pull request was merged, also with the token of GitLab for its own", async () => {
    const pr = await openedModeB();
    server.squash(pr);
    start();
    const body = bytes(gitlab(77, { state: "merged" }, REPO_URL));
    const asGitlab = { "X-Gitlab-Event": "Merge Request Hook", "X-Gitlab-Token": SECRET };
    const sendGitlab = (headers: Record<string, string>) => fetch(watch!.url, { method: "POST", body: new Blob([body as Uint8Array<ArrayBuffer>]), headers });
    expect((await sendGitlab({ ...asGitlab, "X-Gitlab-Token": "no" })).status).toBe(401);
    expect(await (await sendGitlab(asGitlab)).json()).toMatchObject({ status: "ignored" }); // The goal is on GitHub
    expect(await (await send(github(77), "d-1")).json()).toEqual({ status: "accepted", goals: [GOAL], unreadableGoals: 0 });
    await watch!.idle();
    expect(saved()).toMatchObject({ status: "DELIVERED", deliveryPhase: "delivered" });
    expect((await send(github(77), "d-1")).status).toBe(200);
  }, SLOW);
});

// --- The command line -----------------------------------------------------------------------------------------------------

describe("The flags", () => {
  const problems = (line: string, over: Record<string, string | boolean> = {}) => findFlagProblems("goal", { ...Object.fromEntries((line.match(/--[^\s=]+(?:=\S+)?/g) ?? []).map((f) => f.slice(2).split("=")).map(([k, v]) => [k, v ?? true])), ...over }, ["goal", ...line.split(" ").filter((word) => !word.startsWith("--"))]);

  test("are read exactly and belong to their commands", () => {
    expect(readGoalFlags({ "max-runs-24h": "5", "max-cost-24h": "0", host: "::1", port: "0" })).toMatchObject({ maxRuns24h: 5, maxCost24hUsd: 0, watchHost: "::1", watchPort: 0 });
    for (const good of ["run --unattended --id=g", "resume --max-runs-24h=5 --max-cost-24h=1.5", "plan --architect --unattended", "wake --event=e.json", "wake --event=- --secret-env=S --signature=sha256=0 --dry-run", "wake --event=e --provider=gitlab --secret-env=S --token=t", "watch --secret-env=S --port=0 --host=127.0.0.1 --driver=claude-cli"]) {
      expect([good, problems(good)]).toEqual([good, []]);
    }
    for (const [wrong, why] of [
      ["run --max-runs-24h=0", "Invalid --max-runs-24h"], ["run --max-runs-24h=1.5", "Invalid --max-runs-24h"], ["run --max-cost-24h=-1", "Invalid --max-cost-24h"], ["run --max-cost-24h=100001", "Invalid --max-cost-24h"], ["run --unattended=no", "Invalid --unattended"],
      ["status --unattended", "--unattended is not for 'sdd goal status'"], ["plan --unattended", "plan --architect"], ["run --dry-run", "--dry-run is not for"], ["run --port=1", "--port is not for"],
      ["wake", "needs --event"], ["wake --event", "needs a value"], ["wake --event=e --secret-env=S", "needs what came with the event"], ["wake --event=e --signature=s", "need --secret-env"], ["wake --event=e --secret-env=S --signature=s --token=t", "only one of them"],
      ["wake --event=e --secret-env=S --token=t --provider=github", "not the --provider"], ["wake some-goal --event=e", "takes no goal id"], ["wake --event=e --gate=gate_plan", "--gate is not for"], ["wake --event=e --unattended=false", "always unattended"],
      ["watch", "needs --secret-env"], ["watch --secret-env", "needs a value"], ["watch --secret-env=S --host=0.0.0.0", "Invalid --host"], ["watch --secret-env=S --port=70000", "Invalid --port"], ["watch --secret-env=S --event=e", "--event is not for"],
    ]) expect([wrong, problems(wrong).join("\n")]).toEqual([wrong, expect.stringContaining(why)]);
    const leaked = problems("watch", { "secret-env": "my-real-secret!" }).join();
    expect(leaked).toContain("Invalid --secret-env");
    expect(leaked).not.toContain("my-real-secret");
  });

  test("the secret has to be there, and agents may not wake goals", () => {
    expect(readWebhookSecret("S", { S: SECRET })).toBe(SECRET);
    for (const env of [{}, { S: "" }, { S: " " }]) expect(() => readWebhookSecret("S", env)).toThrow("'S'");
    for (const subcommand of ["wake", "watch"]) expect(refuseAgent("goal", subcommand, { SDD_FACTORY_ROLE: "implementer" })).toContain("Not available to you");
  });

  test("sdd goal wake reads a file or the standard input, and sdd goal watch ends with a signal", async () => {
    waitingGoals(1);
    const event = path.join(sandbox, "event.json");
    fs.writeFileSync(event, bytes(github(1)));
    const cli = [process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "goal"];
    const env = { ...process.env, SDD_FACTORY_ROLE: "", WEBHOOK_SECRET: SECRET };
    const sdd = async (args: string[], stdin?: Uint8Array) => {
      const proc = Bun.spawn([...cli, ...args, "--root", dir], { cwd: dir, env, stdin: stdin ? new Blob([stdin as Uint8Array<ArrayBuffer>]) : "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code: await proc.exited, out, err };
    };
    const dry = await sdd(["wake", "--event", event, "--dry-run", "--json"]);
    expect([dry.code, JSON.parse(dry.out)]).toEqual([0, expect.objectContaining({ status: "handled", goals: [{ goalId: "goal-1", groupId: null, outcome: "would_wake" }] })]);
    const signed = ["wake", "--event", "-", "--secret-env", "WEBHOOK_SECRET", "--dry-run", "--signature"];
    expect(await sdd([...signed, sign(bytes(github(1)))], bytes(github(1)))).toMatchObject({ code: 0, out: "Goal 'goal-1' -> would_wake\n" });
    expect(await sdd([...signed, sign(bytes(github(2)))], bytes(github(1)))).toMatchObject({ code: 1, err: expect.stringContaining("not signed") });
    expect(await sdd(["wake", "--event", "-"], new Uint8Array(MAX_WAKEUP_BODY_BYTES + 1))).toMatchObject({ code: 1, err: expect.stringContaining("larger than") });

    const proc = Bun.spawn([...cli, "watch", "--secret-env", "WEBHOOK_SECRET", "--port", "0", "--root", dir], { cwd: dir, env, stdout: "pipe", stderr: "inherit" });
    const { value } = await proc.stdout.getReader().read();
    const [url] = /http:\S+/.exec(new TextDecoder().decode(value))!;
    expect((await fetch(url)).status).toBe(405);
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
  }, 60_000);
});

describe("Astra High Slice 4.3 P0 closures", () => {
  test("P0 #1: local settlement exceeding reservation blocks over-ceiling admission, and unreadable dead local DB fails closed", () => {
    const projectId = loadProject(dir).config.project.id;
    const goalStore = new GoalStore(dir, projectId, GOAL);
    try {
      const localId = "eff-overrun";
      goalStore.recordEffectIntent({
        effectId: localId, runId: "r-1", planRevision: 1, groupId: "default", initiativeId: "i", stepId: "s", attempt: 1, inputDigest: "d", effectClass: "paid_llm", reservedUsd: 2, metadata: {},
      });
      // Local DB settled $4 while global reservation was $2 (total ceiling = $5)
      goalStore.settleEffect(localId, "completed", 4);
      let livenessCalls = 0;
      const guard = new UnattendedGuard({ maxRuns24h: 10, maxCost24hUsd: 5 }, {
        isAlive: () => {
          livenessCalls++;
          return livenessCalls === 1; // Alive during run scan, dead by spend scan!
        },
      });
      try {
        const db = new Database(dbFile());
        const nowMs = Date.now();
        db.query("INSERT INTO unattended_runs VALUES ('res-1', ?, ?, 'r-1', ?, NULL, 'active', 999991, ?, 't0', 'run')").run(projectId, GOAL, nowMs, os.hostname());
        db.query("INSERT INTO unattended_spend VALUES ('g-1', 'res-1', ?, ?, 'r-1', ?, ?, ?, 2, 0, 'pending', 999991, ?, 't0')").run(projectId, GOAL, localId, goalStore.dbPath, nowMs, os.hostname());
        db.close();

        // Must see $4 (not $2) and REFUSE $3 on a $5 ceiling!
        const next = guard.reserveSpend({ reservationId: "res-2", projectId, goalId: GOAL, runId: "r-2", localEffectId: "eff-2", localDbPath: goalStore.dbPath, minUsd: 3, wantUsd: 3 });
        expect(next.kind).toBe("exceeded");
      } finally {
        guard.close();
      }

      // Unreadable dead local DB must fail closed instead of underestimating at reserved_usd
      const brokenDb = path.join(sandbox, "broken.sqlite");
      fs.writeFileSync(brokenDb, "not a sqlite file");
      const guard2 = new UnattendedGuard({ maxRuns24h: 10, maxCost24hUsd: 50 }, { isAlive: () => false });
      try {
        const db = new Database(dbFile());
        db.query("INSERT INTO unattended_spend VALUES ('g-bad', 'res-bad', ?, ?, 'r-bad', 'e-bad', ?, ?, 1, 0, 'pending', 999992, ?, 't0')").run(projectId, GOAL, brokenDb, Date.now(), os.hostname());
        db.close();
        expect(() => guard2.reserveSpend({ reservationId: "res-3", projectId, goalId: GOAL, runId: "r-3", localEffectId: "e-3", localDbPath: goalStore.dbPath, minUsd: 1, wantUsd: 1 })).toThrow("Cannot reconcile dead process spend");
      } finally {
        guard2.close();
      }
    } finally {
      goalStore.close();
    }
  });

  test("P0 #2 & #8: STOP right after admission aborts before dispatch with $0 charge, and settlement failure poisons further admissions without stalling", async () => {
    const projectId = loadProject(dir).config.project.id;
    const goalStore = new GoalStore(dir, projectId, GOAL);
    try {
      let dispatched = 0;
      let stopped = false;
      const settledGlobal: Array<{ id: string; status: string; usd: number }> = [];
      const driver = createGoalMeteredDriver({
        driver: {
          id: "claude-cli",
          async dispatch() {
            dispatched++;
            return { ok: true, summary: "done", durationMs: 1, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 1, source: "cli" } };
          },
        },
        store: goalStore,
        runId: "r-stop",
        planRevision: 1,
        initiativeId: "init-stop",
        limitUsd: 10,
        ledger: { rootDir: dir, project: projectId },
        unattendedGuard: {
          stopReason: () => (stopped ? "Global STOP active" : null),
          reserveSpend: () => {
            // Simulate STOP becoming active right as reservation completes
            stopped = true;
            return { kind: "granted", globalEffectId: "ge-1", capUsd: 5 };
          },
          settleSpend: (id, status, usd) => settledGlobal.push({ id, status, usd }),
        },
      });
      await expect(
        driver.dispatch({ runId: "r-stop", role: "implementer", stage: "implementation", model: "claude-opus-5-6", effort: "low", cwd: dir, workerPreamblePath: ".sdd/constitution.md", pointers: [], accessMode: "edit", objective: "x", timeoutMs: 5_000 }),
      ).rejects.toThrow(GlobalStopReached);
      expect(dispatched).toBe(0);
      expect(settledGlobal).toEqual([{ id: "ge-1", status: "failed", usd: 0 }]);

      // P0 #8: Settlement failure fails closed and poisons subsequent admissions
      let call = 0;
      const failingDriver = createGoalMeteredDriver({
        driver: {
          id: "claude-cli",
          async dispatch() {
            call++;
            return { ok: true, summary: "paid", durationMs: 1, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 1, source: "cli" } };
          },
        },
        store: goalStore,
        runId: "r-settle",
        planRevision: 1,
        initiativeId: "init-settle",
        limitUsd: 10,
        ledger: { rootDir: dir, project: projectId },
        unattendedGuard: {
          stopReason: () => null,
          reserveSpend: () => ({ kind: "granted", globalEffectId: "ge-fail", capUsd: 5 }),
          settleSpend: () => {
            throw new Error("SQLITE_IOERR");
          },
        },
      });
      const brief = { runId: "r-settle", role: "implementer" as const, stage: "implementation", model: "claude-opus-5-6", effort: "low" as const, cwd: dir, workerPreamblePath: ".sdd/constitution.md", pointers: [], accessMode: "edit" as const, objective: "y", timeoutMs: 5_000 };
      await expect(failingDriver.dispatch(brief)).rejects.toThrow("unattended spend settlement failed");
      expect(call).toBe(1);
      await expect(failingDriver.dispatch({ ...brief, objective: "z" })).rejects.toThrow("refusing further paid calls");
      expect(call).toBe(1);
    } finally {
      goalStore.close();
    }
  });

  test("P0 #4 & #5: webhook secret never reaches worker env, and wake --dry-run creates zero global shims or files", async () => {
    const workerEnv = buildWorkerSubprocessEnv(undefined, [], { SDD_WEBHOOK_SECRET: SECRET, SDD_CUSTOM_TOKEN: "tok", SDD_MODE: "ok", ANTHROPIC_API_KEY: "keep" });
    expect(workerEnv.SDD_WEBHOOK_SECRET).toBeUndefined();
    expect(workerEnv.SDD_CUSTOM_TOKEN).toBeUndefined();
    expect(workerEnv.SDD_MODE).toBe("ok");
    expect(workerEnv.ANTHROPIC_API_KEY).toBe("keep");

    // wake --dry-run with a brand-new SDD_GLOBAL_STATE_DIR creates nothing inside it
    const freshState = path.join(sandbox, "fresh-dry-run-state");
    waitingGoals(1);
    const event = path.join(sandbox, "dry.json");
    fs.writeFileSync(event, bytes(github(1)));
    const proc = Bun.spawn([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "goal", "wake", "--event", event, "--dry-run", "--json", "--root", dir], {
      cwd: dir,
      env: { ...process.env, SDD_FACTORY_ROLE: "", SDD_GLOBAL_STATE_DIR: freshState },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(0);
    expect(fs.existsSync(freshState)).toBe(false);
  }, 30_000);

  test("P0 #7: released merge delivery resumes unfinished post_merge_verifying on redelivery instead of returning no_match", async () => {
    const pr = await openedModeB();
    server.squash(pr);
    // Simulate a run that confirmed merge -> persisted `post_merge_verifying` -> then hit a transient fetch error
    const store = new GoalStore(dir, loadProject(dir).config.project.id, GOAL);
    const cur = store.getRun(GOAL)!;
    store.upsertRun({ ...cur, deliveryPhase: "post_merge_verifying", status: "ENVIRONMENT_FAILURE", mergedSha: pr.mergeCommit!.oid, problemCode: "environment", problemDetail: "transient fetch failed" });
    store.close();

    // Closed event must NOT match post_merge_verifying, whereas merged event MUST match and finish DELIVERED!
    expect((await handleGoalWakeEvent(wakeOptions({ rawBody: bytes(github(77, { merged: false })) }))).status).toBe("no_match");
    const redelivered = await handleGoalWakeEvent(wakeOptions());
    expect(redelivered).toMatchObject({ status: "handled", goals: [{ goalId: GOAL, groupId: null, outcome: "completed", status: "DELIVERED" }] });
    expect(awaitedPullRequest(saved(), [], { provider: "github", repository: "github.com/acme/repo", prId: "77", state: "merged" })).toBeNull();
  }, SLOW);
});
