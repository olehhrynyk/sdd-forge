import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertSafeGlobalStateFile, readSafeGlobalStateFile } from "../factory/concurrency.ts";
import { RunError } from "../factory/problems.ts";
import type { SddConfig } from "../types.ts";
import { readSettledEffectUsd } from "./readonly-store.ts";
import { globalStopReason } from "./stop-clock.ts";
import { getProcessStartTime, isProcessAliveWithIdentity } from "./store.ts";

/**
 * How many goal runs that nobody watches may begin, and what they may cost, in any 24 hours, all goals and projects of this
 * computer together. The window moves with the clock, so nothing is given back at midnight. What is counted is in
 * `unattended-limits.sqlite` in the global state folder, and so is which webhooks were dealt with. Only runs that ask for
 * these limits open it: commands that just read never make it.
 */

export const UNATTENDED_DB_FILE = "unattended-limits.sqlite";
export const UNATTENDED_CONFIG_FILE = "unattended.yaml";
export const UNATTENDED_DB_VERSION = 1;
export const WINDOW_MS = 86_400_000;
/** What counts when somebody only says that nobody watches. */
export const DEFAULT_UNATTENDED_MAX_RUNS_24H = 10;
export const DEFAULT_UNATTENDED_MAX_COST_24H_USD = 25;
export const MAX_UNATTENDED_RUNS_24H = 10_000;
export const MAX_UNATTENDED_COST_24H_USD = 100_000;

const BUSY_TIMEOUT_MS = 15_000;
const round = (usd: number): number => Math.round(usd * 1_000_000) / 1_000_000;
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// --- The limits ---------------------------------------------------------------------------------------------------------

export const isUnattendedMaxRuns = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 1 && Number(value) <= MAX_UNATTENDED_RUNS_24H;
export const isUnattendedMaxCost = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_UNATTENDED_COST_24H_USD;

/** What a person asks for with `--unattended`, `--max-runs-24h` and `--max-cost-24h`. One of them is enough to have all limits. */
export interface UnattendedOptions {
  unattended?: boolean;
  maxRuns24h?: number;
  maxCost24hUsd?: number;
}

export interface UnattendedPolicy {
  maxRuns24h: number;
  maxCost24hUsd: number;
}

interface Caps {
  runs?: number;
  usd?: number;
}

function capsFrom(source: string, runs: { name: string; value: unknown }, usd: { name: string; value: unknown }): Caps {
  if (runs.value !== undefined && !isUnattendedMaxRuns(runs.value)) throw new RunError("settings", `${runs.name} ${source} must be a whole number from 1 to ${MAX_UNATTENDED_RUNS_24H}, not '${String(runs.value)}'.`);
  if (usd.value !== undefined && !isUnattendedMaxCost(usd.value)) throw new RunError("settings", `${usd.name} ${source} must be a number of US dollars from 0 to ${MAX_UNATTENDED_COST_24H_USD}, not '${String(usd.value)}'.`);
  return { runs: runs.value, usd: usd.value };
}

/** The limits of this computer. A file that cannot be read exactly is an error: guessing what it meant could lift a limit. */
function hostCaps(): Caps {
  const raw = readSafeGlobalStateFile(UNATTENDED_CONFIG_FILE, "limits of unattended goals");
  if (raw === null) return {};
  let settings: unknown;
  try {
    settings = Bun.YAML.parse(raw);
  } catch (err) {
    throw new RunError("settings", `${UNATTENDED_CONFIG_FILE} in the global state folder is no valid YAML: ${messageOf(err)}`);
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new RunError("settings", `${UNATTENDED_CONFIG_FILE} in the global state folder must be a YAML mapping with max_runs_24h or max_cost_24h_usd.`);
  const { max_runs_24h: runs, max_cost_24h_usd: usd, ...others } = settings as Record<string, unknown>;
  const [unknown] = Object.keys(others);
  if (unknown !== undefined) throw new RunError("settings", `${UNATTENDED_CONFIG_FILE} in the global state folder has an unknown setting '${unknown}'. There are max_runs_24h and max_cost_24h_usd.`);
  return capsFrom(`in ${UNATTENDED_CONFIG_FILE} of the global state folder`, { name: "max_runs_24h", value: runs }, { name: "max_cost_24h_usd", value: usd });
}

/**
 * The limits of a run that nobody watches, or null for one that somebody does. The lowest of all that was set counts, so a
 * flag can lower what this computer or the project allows, and never raise it. What nobody has set gets a careful default.
 */
export function resolveUnattendedPolicy(asked: UnattendedOptions, budgets?: NonNullable<SddConfig["factory"]>["budgets"]): UnattendedPolicy | null {
  if (asked.unattended !== true && asked.maxRuns24h === undefined && asked.maxCost24hUsd === undefined) return null;
  const sources: Caps[] = [
    capsFrom("of this run", { name: "--max-runs-24h", value: asked.maxRuns24h }, { name: "--max-cost-24h", value: asked.maxCost24hUsd }),
    capsFrom("in factory.budgets of .sdd/config.yaml", { name: "unattended_max_runs_24h", value: budgets?.unattended_max_runs_24h }, { name: "unattended_max_cost_24h_usd", value: budgets?.unattended_max_cost_24h_usd }),
    hostCaps(),
  ];
  const lowest = (values: Array<number | undefined>, otherwise: number): number => {
    const known = values.filter((value) => value !== undefined);
    return known.length > 0 ? Math.min(...known) : otherwise;
  };
  return {
    maxRuns24h: lowest(sources.map((s) => s.runs), DEFAULT_UNATTENDED_MAX_RUNS_24H),
    maxCost24hUsd: lowest(sources.map((s) => s.usd), DEFAULT_UNATTENDED_MAX_COST_24H_USD),
  };
}

// --- What is asked, and what is answered --------------------------------------------------------------------------------

export type RunSource = "run" | "plan" | "wake";
export type RunEnd = "completed" | "failed";
export type SpendEnd = "completed" | "failed" | "abandoned";

export type UnattendedRefusal = { kind: "stop" | "run_limit"; reason: string; /** When the oldest run is out of the window. */ nextWindowAt?: number };
export type RunAdmission =
  | { ok: true; reservationId: string; /** To be called however the run ends. A second call changes nothing. */ finalize: (status: RunEnd, runId?: string | null) => void }
  | ({ ok: false } & UnattendedRefusal);

export interface SpendRequest {
  reservationId: string;
  projectId: string;
  goalId: string;
  runId: string;
  localEffectId: string;
  /** Where the goal itself writes down what the call cost, in case this program does not live to say it. */
  localDbPath: string | null;
  /** With less the call does not start. More than 0. */
  minUsd: number;
  wantUsd: number;
}
/** `wait`: what is in the way is only set aside for calls that run now. `exceeded`: not even without them there is enough. */
export type SpendAdmission =
  | { kind: "granted"; globalEffectId: string; capUsd: number }
  | { kind: "wait"; usedUsd: number; limitUsd: number }
  | { kind: "exceeded"; usedUsd: number; limitUsd: number; nextWindowAt?: number }
  | { kind: "stop"; reason: string };

/** What the meter of a goal (`createGoalMeteredDriver`) needs of all this. */
export interface GoalUnattendedSpendGuard {
  stopReason: () => string | null;
  reserveSpend: (request: Pick<SpendRequest, "runId" | "localEffectId" | "minUsd" | "wantUsd">) => SpendAdmission;
  settleSpend: (globalEffectId: string, status: SpendEnd, settledUsd: number) => void;
}

export interface WakeupDelivery {
  deliveryKey: string;
  projectId: string;
  goalId: string;
  provider: string;
  repository: string;
  prId: string;
}

export const describeWindowEnd = (nextWindowAt: number | undefined): string => (nextWindowAt === undefined ? "" : ` The next place in the window is free from ${new Date(nextWindowAt).toISOString()} on.`);

// --- The database ---------------------------------------------------------------------------------------------------------

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS unattended_runs (
    reservation_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    run_id TEXT,
    started_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER,
    status TEXT NOT NULL,
    pid INTEGER NOT NULL,
    host TEXT NOT NULL,
    process_start_time TEXT,
    source TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_unattended_runs_started ON unattended_runs(started_at_ms);
  CREATE TABLE IF NOT EXISTS unattended_spend (
    global_effect_id TEXT PRIMARY KEY,
    reservation_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    local_effect_id TEXT NOT NULL,
    local_db_path TEXT,
    recorded_at_ms INTEGER NOT NULL,
    reserved_usd REAL NOT NULL,
    settled_usd REAL NOT NULL,
    status TEXT NOT NULL,
    pid INTEGER NOT NULL,
    host TEXT NOT NULL,
    process_start_time TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_unattended_spend_recorded ON unattended_spend(recorded_at_ms);
  CREATE TABLE IF NOT EXISTS wakeup_deliveries (
    delivery_key TEXT NOT NULL,
    project_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    received_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    provider TEXT NOT NULL,
    repository TEXT NOT NULL,
    pr_id TEXT NOT NULL,
    status TEXT NOT NULL,
    pid INTEGER NOT NULL,
    host TEXT NOT NULL,
    process_start_time TEXT,
    PRIMARY KEY (delivery_key, project_id, goal_id)
  );
`;

interface Owner {
  pid: number;
  host: string;
  process_start_time: string | null;
}
type SpendRow = Owner & { global_effect_id: string; local_effect_id: string; local_db_path: string | null; reserved_usd: number };
type DeliveryRow = Owner & { delivery_key: string; project_id: string; goal_id: string; received_at_ms: number };

/** What dead programs left behind. Found out before the transaction, because `ps` can take seconds, and applied in it. */
interface Leftovers {
  runs: Array<Owner & { reservation_id: string }>;
  /** With the most that is known about what each call cost. */
  spend: Array<{ global_effect_id: string; usd: number }>;
  deliveries: DeliveryRow[];
}

export interface LedgerOptions {
  now?: () => number;
  isAlive?: (pid: number, processStartTime: string | null) => boolean;
}

let ownStartTime: string | null | undefined;
const thisProcess = (): Owner => ({ pid: process.pid, host: os.hostname(), process_start_time: (ownStartTime ??= getProcessStartTime(process.pid)) });

/** The most that a call can have cost whose program is gone: never less than was set aside, and more when the goal knows of more. */
const worstCostOf = (row: Pick<SpendRow, "local_db_path" | "local_effect_id" | "reserved_usd">): number =>
  Math.max(row.reserved_usd, (row.local_db_path ? readSettledEffectUsd(row.local_db_path, row.local_effect_id) : null) ?? 0);

/**
 * Opens the database, and makes its tables when they are not there. Several programs can begin at the same moment, and
 * while one of them switches a new file to WAL the others get an error at once, whatever their timeout: they try again.
 */
function openDatabase(file: string): Database {
  const refuseNewer = (db: Database): number => {
    const { user_version: version } = db.query("PRAGMA user_version").get() as { user_version: number };
    if (version > UNATTENDED_DB_VERSION) throw new RunError("settings", `${file} was written by a newer version of sdd (schema ${version}, this one knows ${UNATTENDED_DB_VERSION}). Update sdd first.`);
    return version;
  };
  const deadline = performance.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    const db = new Database(file, { create: true });
    try {
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
      refuseNewer(db);
      const { journal_mode: mode } = db.query("PRAGMA journal_mode").get() as { journal_mode: string };
      if (mode !== "wal") db.exec("PRAGMA journal_mode = WAL;");
      db.transaction(() => {
        if (refuseNewer(db) === UNATTENDED_DB_VERSION) return;
        db.exec(SCHEMA);
        db.exec(`PRAGMA user_version = ${UNATTENDED_DB_VERSION};`);
      }).immediate();
      return db;
    } catch (err) {
      db.close();
      const { code } = (err ?? {}) as { code?: unknown };
      if (!/^SQLITE_(?:BUSY|IOERR|CANTOPEN)/.test(String(code)) || performance.now() > deadline) throw err;
      Bun.sleepSync(10 + Math.random() * 40);
    }
  }
}

/** The shared database: who holds what, and which webhooks were dealt with. Makes it when it is not there yet. */
export class UnattendedLedger {
  protected readonly db: Database;
  protected readonly now: () => number;
  private readonly isAlive: (pid: number, processStartTime: string | null) => boolean;

  constructor(opts: LedgerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.isAlive = opts.isAlive ?? isProcessAliveWithIdentity;
    const safeFile = (): string => {
      for (const sidecar of ["-wal", "-shm", "-journal"]) assertSafeGlobalStateFile(`${UNATTENDED_DB_FILE}${sidecar}`, "limits of unattended goals");
      return assertSafeGlobalStateFile(UNATTENDED_DB_FILE, "limits of unattended goals");
    };
    fs.mkdirSync(path.dirname(safeFile()), { recursive: true });
    const file = safeFile(); // Again, now that all of its folders are there
    try {
      this.db = openDatabase(file);
    } catch (err) {
      if (err instanceof RunError) throw err;
      throw new RunError("environment", `The limits of unattended goals in ${file} cannot be read, so none of them may run: ${messageOf(err)}`);
    }
  }

  close(): void {
    this.db.close();
  }

  /** One writer at a time, and the clock is read only once it is this one's turn. Both or neither: what dead programs left is settled, and `work` is done. */
  protected admit<T>(work: (nowMs: number) => T): T {
    const left = this.findLeftovers();
    const settled = this.db.transaction(() => {
      const nowMs = this.now();
      this.settleLeftovers(left, nowMs);
      return work(nowMs);
    });
    try {
      return settled.immediate();
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== "SQLITE_BUSY") throw err;
      throw new RunError("busy", `The limits of unattended goals are in use by other runs: ${messageOf(err)}`);
    }
  }

  private findLeftovers(): Leftovers {
    const host = os.hostname(); // Nothing can be found out about a program on another computer
    const answers = new Map<string, boolean>();
    const isGone = ({ pid, process_start_time: startTime }: Owner): boolean => {
      const own = thisProcess();
      if (pid === own.pid && startTime === own.process_start_time) return false;
      const key = `${pid} ${startTime}`;
      const alive = answers.get(key) ?? this.isAlive(pid, startTime);
      answers.set(key, alive);
      return !alive;
    };
    const runs = (this.db.query("SELECT reservation_id, pid, host, process_start_time FROM unattended_runs WHERE status = 'active' AND host = ?").all(host) as Leftovers["runs"]).filter(isGone);
    const spend = (this.db.query("SELECT * FROM unattended_spend WHERE status = 'pending' AND host = ?").all(host) as SpendRow[]).filter(isGone);
    // One from another computer cannot be asked about, so it only holds for as long as anything here does
    const deliveries = (this.db.query("SELECT * FROM wakeup_deliveries WHERE status = 'pending'").all() as DeliveryRow[]).filter((row) => (row.host === host ? isGone(row) : row.received_at_ms <= this.now() - WINDOW_MS));
    return { runs, spend: spend.map((row) => ({ global_effect_id: row.global_effect_id, usd: worstCostOf(row) })), deliveries };
  }

  private settleLeftovers({ runs, spend, deliveries }: Leftovers, nowMs: number): void {
    // An abandoned run still counts in its window: it was begun
    for (const { reservation_id: id } of runs) this.db.query("UPDATE unattended_runs SET status = 'abandoned', ended_at_ms = ? WHERE reservation_id = ? AND status = 'active'").run(nowMs, id);
    for (const { global_effect_id: id, usd } of spend) this.db.query("UPDATE unattended_spend SET status = 'abandoned', settled_usd = ? WHERE global_effect_id = ? AND status = 'pending'").run(usd, id);
    for (const row of deliveries) {
      this.db
        .query("DELETE FROM wakeup_deliveries WHERE delivery_key = ? AND project_id = ? AND goal_id = ? AND status = 'pending' AND pid = ? AND host = ? AND process_start_time IS ?")
        .run(row.delivery_key, row.project_id, row.goal_id, row.pid, row.host, row.process_start_time);
    }
  }

  // --- Webhooks -------------------------------------------------------------------------------------------------------------

  /** `duplicate`: it was dealt with, or a program that is alive is at it. What a dead one had begun is free again. */
  claimDelivery({ deliveryKey, projectId, goalId, provider, repository, prId }: WakeupDelivery): "claimed" | "duplicate" {
    return this.admit((nowMs) => {
      const { pid, host, process_start_time: startTime } = thisProcess();
      const { changes } = this.db
        .query(`
          INSERT INTO wakeup_deliveries (delivery_key, project_id, goal_id, received_at_ms, updated_at_ms, provider, repository, pr_id, status, pid, host, process_start_time)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
          ON CONFLICT(delivery_key, project_id, goal_id) DO NOTHING
        `)
        .run(deliveryKey, projectId, goalId, nowMs, nowMs, provider, repository, prId, pid, host, startTime);
      return changes > 0 ? "claimed" : "duplicate";
    });
  }

  /** Nothing is left to do for it, so it counts as a duplicate from now on. */
  completeDelivery({ deliveryKey, projectId, goalId }: Pick<WakeupDelivery, "deliveryKey" | "projectId" | "goalId">): void {
    this.db
      .query("UPDATE wakeup_deliveries SET status = 'completed', updated_at_ms = ? WHERE delivery_key = ? AND project_id = ? AND goal_id = ? AND status = 'pending' AND pid = ? AND host = ?")
      .run(this.now(), deliveryKey, projectId, goalId, process.pid, os.hostname());
  }

  /** It could not be dealt with now. Sent again, it is a new one. */
  releaseDelivery({ deliveryKey, projectId, goalId }: Pick<WakeupDelivery, "deliveryKey" | "projectId" | "goalId">): void {
    this.db.query("DELETE FROM wakeup_deliveries WHERE delivery_key = ? AND project_id = ? AND goal_id = ? AND status = 'pending' AND pid = ? AND host = ?").run(deliveryKey, projectId, goalId, process.pid, os.hostname());
  }
}

/** Lets runs and paid calls begin while the limits of the last 24 hours allow it. */
export class UnattendedGuard extends UnattendedLedger {
  constructor(
    readonly policy: UnattendedPolicy,
    opts: LedgerOptions = {},
  ) {
    super(opts);
  }

  /** Counts a run, or says why it may not begin. What it may cost is asked call by call: observing a pull request is free. */
  reserveRun({ projectId, goalId, runId, source }: { projectId: string; goalId: string; runId: string | null; source: RunSource }): RunAdmission {
    const { maxRuns24h } = this.policy;
    const reservationId = crypto.randomUUID();
    const refused = this.admit((nowMs): UnattendedRefusal | null => {
      const stopped = globalStopReason();
      if (stopped) return { kind: "stop", reason: stopped };
      const starts = (this.db.query("SELECT started_at_ms FROM unattended_runs WHERE started_at_ms > ? ORDER BY started_at_ms ASC").all(nowMs - WINDOW_MS) as Array<{ started_at_ms: number }>).map((row) => row.started_at_ms);
      if (starts.length >= maxRuns24h) {
        const nextWindowAt = starts[starts.length - maxRuns24h] + WINDOW_MS;
        return { kind: "run_limit", nextWindowAt, reason: `${starts.length} unattended goal run(s) began in the last 24 hours, and the limit of all goals together is ${maxRuns24h}.${describeWindowEnd(nextWindowAt)}` };
      }
      const { pid, host, process_start_time: startTime } = thisProcess();
      this.db
        .query("INSERT INTO unattended_runs (reservation_id, project_id, goal_id, run_id, started_at_ms, ended_at_ms, status, pid, host, process_start_time, source) VALUES (?, ?, ?, ?, ?, NULL, 'active', ?, ?, ?, ?)")
        .run(reservationId, projectId, goalId, runId, nowMs, pid, host, startTime, source);
      return null;
    });
    if (refused) return { ok: false, ...refused };
    return { ok: true, reservationId, finalize: (status, endedRunId) => this.finalizeRun(reservationId, status, endedRunId ?? null) };
  }

  private finalizeRun(reservationId: string, status: RunEnd, runId: string | null): void {
    // No call of a run outlives it. One that nobody could settle is charged like that of a dead program
    const open = this.db.query("SELECT * FROM unattended_spend WHERE reservation_id = ? AND status = 'pending'").all(reservationId) as SpendRow[];
    for (const row of open) this.settleSpend(row.global_effect_id, "abandoned", worstCostOf(row));
    this.db
      .query("UPDATE unattended_runs SET status = ?, ended_at_ms = ?, run_id = COALESCE(?, run_id) WHERE reservation_id = ? AND status = 'active'")
      .run(status, this.now(), runId, reservationId);
  }

  /**
   * Sets money aside for a call, durably and before it starts. Running calls count with what is set aside for them, finished
   * ones with what they cost, and those of dead programs with the worst of both.
   */
  reserveSpend(request: SpendRequest): SpendAdmission {
    const { reservationId, projectId, goalId, runId, localEffectId, localDbPath, minUsd, wantUsd } = request;
    const limitUsd = this.policy.maxCost24hUsd;
    return this.admit((nowMs): SpendAdmission => {
      const stopped = globalStopReason();
      if (stopped) return { kind: "stop", reason: stopped };
      const rows = this.db
        .query("SELECT recorded_at_ms, status, host, CASE WHEN status = 'pending' THEN reserved_usd ELSE settled_usd END AS usd FROM unattended_spend WHERE recorded_at_ms > ? ORDER BY recorded_at_ms ASC")
        .all(nowMs - WINDOW_MS) as Array<{ recorded_at_ms: number; status: string; host: string; usd: number }>;
      const usedUsd = round(rows.reduce((sum, row) => sum + row.usd, 0));
      const leftUsd = round(limitUsd - usedUsd);
      if (minUsd > 0 && limitUsd > 0 && leftUsd >= minUsd) {
        const globalEffectId = crypto.randomUUID();
        const capUsd = Math.min(Math.max(wantUsd, minUsd), leftUsd);
        const { pid, host, process_start_time: startTime } = thisProcess();
        this.db
          .query(`
            INSERT INTO unattended_spend (global_effect_id, reservation_id, project_id, goal_id, run_id, local_effect_id, local_db_path, recorded_at_ms, reserved_usd, settled_usd, status, pid, host, process_start_time)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?, ?)
          `)
          .run(globalEffectId, reservationId, projectId, goalId, runId, localEffectId, localDbPath, nowMs, capUsd, pid, host, startTime);
        return { kind: "granted", globalEffectId, capUsd };
      }
      const heldUsd = rows.reduce((sum, row) => sum + (row.status === "pending" && row.host === os.hostname() ? row.usd : 0), 0);
      if (minUsd > 0 && limitUsd > 0 && round(leftUsd + heldUsd) >= minUsd) return { kind: "wait", usedUsd, limitUsd };
      let freeUsd = leftUsd;
      const enoughAfter = rows.find((row) => round((freeUsd += row.usd)) >= minUsd);
      return { kind: "exceeded", usedUsd, limitUsd, ...(enoughAfter ? { nextWindowAt: enoughAfter.recorded_at_ms + WINDOW_MS } : {}) };
    });
  }

  /** What a call cost. Said again, it can only become more: a program that was taken for dead may have been charged already. */
  settleSpend(globalEffectId: string, status: SpendEnd, settledUsd: number): void {
    const known = Number.isFinite(settledUsd) && settledUsd >= 0;
    this.db
      .query(`
        UPDATE unattended_spend
        SET settled_usd = CASE WHEN ?1 = 0 THEN MAX(settled_usd, reserved_usd) WHEN status = 'pending' THEN ?2 ELSE MAX(settled_usd, ?2) END,
            status = CASE WHEN status = 'pending' THEN ?3 ELSE status END
        WHERE global_effect_id = ?4
      `)
      .run(known ? 1 : 0, known ? settledUsd : 0, status, globalEffectId);
  }

  /** For the meter of one run. */
  spendGuardFor(run: Pick<SpendRequest, "reservationId" | "projectId" | "goalId" | "localDbPath">): GoalUnattendedSpendGuard {
    return {
      stopReason: () => globalStopReason(),
      reserveSpend: (request) => this.reserveSpend({ ...run, ...request }),
      settleSpend: (globalEffectId, status, settledUsd) => this.settleSpend(globalEffectId, status, settledUsd),
    };
  }
}
