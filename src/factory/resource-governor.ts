import { Database, SQLiteError } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveGlobalStateDir } from "./concurrency.ts";
import { RunError } from "./problems.ts";
import { runCommand } from "../run-command.ts";
import { getProcessStartTime, isProcessAliveWithIdentity, isProcessGroupAlive } from "../goal/store.ts";

export type EnforcementTier = "host-unrestricted" | "contained" | "brokered";

export interface HostCapacitySnapshot {
  platform: NodeJS.Platform;
  enforcementTier: EnforcementTier;
  cpuCores: number;
  loadAvg1m: number;
  totalMemoryBytes: number;
  availableMemoryBytes: number | null;
  memoryPressure: "normal" | "warn" | "critical" | "unknown";
  freeDiskBytes: number | null;
  sampledAt: string;
}

export interface ResourceLeaseHandle {
  leaseId: string;
  slotPath: string;
  acquiredAt: string;
  /** For example `heavy-slot-0`. */
  slotName?: string;
  /** The slot belongs to the SDD run that started this one, and `release` leaves it alone. */
  inherited?: boolean;
  /**
   * Names the process, and its group, that does the work: the slot stays taken while it lives, also when this program is
   * killed. `ResourceGovernor` always gives it; it is optional for a stand-in that has no processes.
   */
  attachWorker?: (workerPid: number) => void;
  /** Can be called more than once. */
  release: () => void;
}

export interface HeavySlotRequest {
  targetDir: string;
  owner: string;
  runId?: string;
  groupId?: string;
  /** How many slots may be taken on this computer, this one included, when it has the room (default: 1). */
  maxParallel?: number;
  signal?: AbortSignal;
  /** Optional max wait for tests; omitted waits cooperatively until the slot clears or signal aborts. */
  maxWaitMs?: number;
}

export interface ResourceGovernorOptions {
  stateDir?: string;
  /** Minimum free disk bytes required before creating worktrees or running heavy jobs (default: 5 GiB). */
  minFreeDiskBytes?: number;
  /** Minimum free/available RAM floor when availableMemoryBytes is known (default: 1 GiB). */
  minAvailableMemoryBytes?: number;
  /** Where the work of this run happens. `host-unrestricted` when left out. */
  enforcementTier?: EnforcementTier;
  /** Poll interval in ms while queued waiting for the host heavy slot. */
  pollIntervalMs?: number;
  /** Injectable host probe for deterministic tests. */
  probeHost?: (targetDir: string) => HostCapacitySnapshot;
  /** Injectable process liveness verifier for deterministic tests. */
  isAlive?: (pid: number, startTime: string | null) => boolean;
  /** The same for the process group of a worker. */
  isGroupAlive?: (pid: number, startTime: string | null) => boolean;
  /** Injectable sleep for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  onWaiting?: (reason: string) => void;
}

const DEFAULT_MIN_FREE_DISK_BYTES = 5 * 1024 * 1024 * 1024;
const DEFAULT_MIN_AVAILABLE_MEM_BYTES = 1 * 1024 * 1024 * 1024;

/** Set by an SDD run for the SDD runs that its worker starts, which then share its slot. */
export const HEAVY_LEASE_ENV = "SDD_HEAVY_LEASE_ID";

/** Added to `heavy_leases` later. Versions without them keep working with the table, and with slot 0. */
const ADDED_LEASE_COLUMNS = {
  parent_lease_id: "TEXT", run_id: "TEXT", group_id: "TEXT", worker_pid: "INTEGER", worker_start_time: "TEXT", relinquished_at: "TEXT",
};

/** A row with a `parent_lease_id` takes no slot. Its owner or worker keeps the parent's slot taken. */
interface LeaseRow {
  slot_name: string;
  lease_id: string;
  host: string;
  pid: number;
  process_start_time: string | null;
  acquired_at: string;
  parent_lease_id: string | null;
  worker_pid: number | null;
  worker_start_time: string | null;
  relinquished_at: string | null;
}

interface WaiterRow {
  ticket: number;
  waiter_id: string;
  pid: number;
  process_start_time: string | null;
}

const slotNameAt = (index: number): string => `heavy-slot-${index}`;

/** Takes the write lock before it reads, so that nobody changes what the decision is based on. */
const inTransaction = <T>(db: Database, work: () => T): T => db.transaction(work).immediate();

/** What a tool of macOS prints, or null. By its full path: `/usr/sbin` is often missing in the `PATH` of cron, CI or a wrapper. */
function askMacOs(command: string[]): string | null {
  try {
    const { exitCode, stdout } = runCommand(command, { timeout: 1_500 });
    return exitCode === 0 ? stdout.toString() : null;
  } catch {
    return null;
  }
}

function parseMacOsMemory(): { availableMemoryBytes: number | null; pressure: HostCapacitySnapshot["memoryPressure"] } {
  let pressure: HostCapacitySnapshot["memoryPressure"] = "unknown";
  const level = askMacOs(["/usr/sbin/sysctl", "-n", "kern.memorystatus_vm_pressure_level"]);
  if (level !== null) {
    const code = Number(level.trim());
    if (code === 1) pressure = "normal";
    else if (code === 2) pressure = "warn";
    else if (code >= 4) pressure = "critical";
  }

  const text = askMacOs(["/usr/bin/vm_stat"]);
  if (text === null) return { availableMemoryBytes: null, pressure };
  const pageMatch = text.match(/page size of (\d+) bytes/i);
  const pageSize = pageMatch ? Number(pageMatch[1]) : 16_384;
  const readPages = (label: string): number => {
    const m = text.match(new RegExp(`${label}:\\s+(\\d+)`, "i"));
    return m ? Number(m[1]) : 0;
  };
  // macOS keeps little memory free: it fills the rest with copies of files and takes that back at once when a program needs it.
  // Whether it really is short of memory, the pressure level says
  const freePages = ["Pages free", "Pages speculative", "Pages inactive", "Pages purgeable"].reduce((sum, label) => sum + readPages(label), 0);
  return {
    availableMemoryBytes: Number.isFinite(freePages * pageSize) ? freePages * pageSize : null,
    pressure,
  };
}

function parseLinuxMemory(): { availableMemoryBytes: number | null; pressure: HostCapacitySnapshot["memoryPressure"] } {
  let memAvailable: number | null = null;
  try {
    const meminfo = fs.readFileSync("/proc/meminfo", "utf8");
    const m = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (m) memAvailable = Number(m[1]) * 1024;
  } catch {
    memAvailable = os.freemem();
  }

  // Respect Linux cgroup v2 memory ceiling when running inside a container
  let effectiveTotal = os.totalmem();
  try {
    const maxRaw = fs.readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
    const curRaw = fs.readFileSync("/sys/fs/cgroup/memory.current", "utf8").trim();
    if (maxRaw !== "max") {
      const limit = Number(maxRaw);
      const current = Number(curRaw);
      if (Number.isFinite(limit) && Number.isFinite(current) && limit > 0) {
        effectiveTotal = Math.min(effectiveTotal, limit);
        const cgroupAvail = Math.max(0, limit - current);
        memAvailable = memAvailable === null ? cgroupAvail : Math.min(memAvailable, cgroupAvail);
      }
    }
  } catch {
    // Not in cgroup v2 or unreadable
  }

  const ratio = memAvailable !== null && effectiveTotal > 0 ? memAvailable / effectiveTotal : 1;
  const pressure: HostCapacitySnapshot["memoryPressure"] =
    memAvailable === null ? "unknown" : ratio < 0.08 ? "critical" : ratio < 0.18 ? "warn" : "normal";
  return { availableMemoryBytes: memAvailable, pressure };
}

export function probeFreeDiskBytes(targetDir: string): number | null {
  try {
    const stat = fs.statfsSync(targetDir);
    const bytes = Number(stat.bavail) * Number(stat.bsize);
    return Number.isFinite(bytes) ? bytes : null;
  } catch {
    return null;
  }
}

export function probeHostCapacity(targetDir: string, enforcementTier: EnforcementTier = "host-unrestricted"): HostCapacitySnapshot {
  const cpuCores = Math.max(1, os.cpus().length);
  const loadAvg1m = os.loadavg()[0] ?? 0;
  const totalMemoryBytes = os.totalmem();
  const mem =
    process.platform === "darwin"
      ? parseMacOsMemory()
      : process.platform === "linux"
        ? parseLinuxMemory()
        : { availableMemoryBytes: os.freemem(), pressure: "unknown" as const };
  const freeDiskBytes = probeFreeDiskBytes(targetDir);
  return {
    platform: process.platform,
    enforcementTier,
    cpuCores,
    loadAvg1m,
    totalMemoryBytes,
    availableMemoryBytes: mem.availableMemoryBytes,
    memoryPressure: mem.pressure,
    freeDiskBytes,
    sampledAt: new Date().toISOString(),
  };
}

/**
 * Host-wide resource governor (E9).
 * In `host-unrestricted` mode, shell-capable sessions take a heavy slot of this computer: one, or more when the caller
 * allows it and memory, load and disk have room. Who waits is served in order. Enforces a free-disk floor before creating
 * worktrees, and verifies process identity before reclaiming stale leases.
 */
export class ResourceGovernor {
  readonly enforcementTier: EnforcementTier;
  private readonly dbPath: string;
  private readonly minFreeDiskBytes: number;
  private readonly minAvailableMemoryBytes: number;
  private readonly pollIntervalMs: number;
  private readonly probeHostFn: (targetDir: string) => HostCapacitySnapshot;
  private readonly isAliveFn: (pid: number, startTime: string | null) => boolean;
  private readonly isGroupAliveFn: (pid: number, startTime: string | null) => boolean;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => Date;
  private readonly onWaiting?: (reason: string) => void;

  constructor(opts: ResourceGovernorOptions = {}) {
    const leaseDir = path.join(opts.stateDir ?? resolveGlobalStateDir(), "resource-governor");
    fs.mkdirSync(leaseDir, { recursive: true });
    this.dbPath = path.join(leaseDir, "governor.sqlite");
    this.minFreeDiskBytes = opts.minFreeDiskBytes ?? DEFAULT_MIN_FREE_DISK_BYTES;
    this.minAvailableMemoryBytes = opts.minAvailableMemoryBytes ?? DEFAULT_MIN_AVAILABLE_MEM_BYTES;
    this.pollIntervalMs = Math.max(20, opts.pollIntervalMs ?? 250);
    this.enforcementTier = opts.enforcementTier ?? "host-unrestricted";
    this.probeHostFn = opts.probeHost ?? ((dir) => probeHostCapacity(dir, this.enforcementTier));
    this.isAliveFn = opts.isAlive ?? isProcessAliveWithIdentity;
    this.isGroupAliveFn = opts.isGroupAlive ?? isProcessGroupAlive;
    this.sleepFn = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.nowFn = opts.now ?? (() => new Date());
    this.onWaiting = opts.onWaiting;
  }

  probe(targetDir: string): HostCapacitySnapshot {
    return this.probeHostFn(targetDir);
  }

  /**
   * Fails fast before creating a new worktree if free disk space is below the safety floor.
   */
  assertDiskHeadroom(targetDir: string): HostCapacitySnapshot {
    const snap = this.probeHostFn(targetDir);
    this.requireDiskFloor(snap);
    return snap;
  }

  /**
   * How many of `requestedMax` things may run side by side in one program, such as workers or tests. Never throws and never
   * waits: when the computer is busy, or cannot be looked at, the answer is 1.
   */
  recommendedConcurrency(targetDir: string, requestedMax: number): number {
    if (!(requestedMax > 1)) return 1;
    let snap: HostCapacitySnapshot;
    try {
      snap = this.probeHostFn(targetDir);
    } catch {
      return 1;
    }
    if (snap.memoryPressure !== "normal" || snap.loadAvg1m >= snap.cpuCores * 0.85) return 1;
    const fits = (available: number | null, each: number): number => (available === null || each <= 0 ? requestedMax : available / each);
    const room = Math.min(requestedMax, snap.cpuCores - snap.loadAvg1m, fits(snap.availableMemoryBytes, this.minAvailableMemoryBytes), fits(snap.freeDiskBytes, this.minFreeDiskBytes));
    return Math.max(1, Math.floor(room) || 1);
  }

  /** Runs `fn` in a heavy slot, or in that of the SDD run around this one, and gives it back however `fn` ends. */
  async withHeavySlot<T>(opts: HeavySlotRequest, fn: (lease: ResourceLeaseHandle) => Promise<T>): Promise<T> {
    const lease = await this.acquireHeavySlot(opts);
    try {
      return await fn(lease);
    } finally {
      lease.release();
    }
  }

  private requireDiskFloor(snap: HostCapacitySnapshot): void {
    if (snap.freeDiskBytes !== null && snap.freeDiskBytes < this.minFreeDiskBytes) {
      const freeGb = (snap.freeDiskBytes / (1024 ** 3)).toFixed(2);
      const minGb = (this.minFreeDiskBytes / (1024 ** 3)).toFixed(2);
      throw new RunError(
        "environment",
        `Insufficient free disk space (${freeGb} GiB available < ${minGb} GiB floor) before creating worktree.`,
      );
    }
  }

  private openDb(): Database {
    const db = new Database(this.dbPath, { create: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      // Simultaneous first opens can both hold read locks. SQLite skips the busy timeout on this lock upgrade.
      const deadline = Date.now() + 5000;
      for (;;) {
        try {
          db.exec("PRAGMA journal_mode = WAL;");
          break;
        } catch (err) {
          if (!(err instanceof SQLiteError) || err.code !== "SQLITE_BUSY" || Date.now() >= deadline) throw err;
          Bun.sleepSync(10);
        }
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS heavy_leases (
          slot_name TEXT PRIMARY KEY,
          lease_id TEXT NOT NULL,
          owner TEXT NOT NULL,
          host TEXT NOT NULL,
          pid INTEGER NOT NULL,
          process_start_time TEXT,
          acquired_at TEXT NOT NULL,
          heartbeat_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS heavy_waiters (
          ticket INTEGER PRIMARY KEY AUTOINCREMENT,
          waiter_id TEXT NOT NULL UNIQUE,
          owner TEXT NOT NULL,
          run_id TEXT,
          group_id TEXT,
          pid INTEGER NOT NULL,
          process_start_time TEXT,
          enqueued_at TEXT NOT NULL
        );
      `);
      const missing = () => {
        const present = new Set((db.prepare("PRAGMA table_info(heavy_leases)").all() as { name: string }[]).map((c) => c.name));
        return Object.entries(ADDED_LEASE_COLUMNS).filter(([name]) => !present.has(name));
      };
      if (missing().length > 0) {
        // Looks again, because another process may have added them in the meantime
        inTransaction(db, () => {
          for (const [name, type] of missing()) db.exec(`ALTER TABLE heavy_leases ADD COLUMN ${name} ${type};`);
        });
      }
      return db;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  /** The lanes of one program have the same process, and each question about it starts a `ps`. */
  private askOnce(ask: (pid: number, startTime: string | null) => boolean): (pid: number, startTime: string | null) => boolean {
    const answers = new Map<string, boolean>();
    return (pid, startTime) => {
      const key = `${pid} ${startTime}`;
      const known = answers.get(key) ?? ask(pid, startTime);
      answers.set(key, known);
      return known;
    };
  }

  /** The leases that something still needs: this program's, its worker's, or that of a run inside it. Starts `ps`, so never call it in a transaction. */
  private heldLeaseIds(leases: LeaseRow[], releasingId?: string): Set<string> {
    const held = new Set<string>();
    const isAlive = this.askOnce(this.isAliveFn);
    for (const row of leases) {
      const inUse =
        // Nothing can be found out about a process on another computer
        row.host !== os.hostname() ||
        (row.lease_id !== releasingId && row.relinquished_at === null && isAlive(row.pid, row.process_start_time)) ||
        (row.worker_pid !== null && this.isGroupAliveFn(row.worker_pid, row.worker_start_time));
      if (!inUse) continue;
      held.add(row.lease_id);
      if (row.parent_lease_id) held.add(row.parent_lease_id);
    }
    return held;
  }

  private readLeases(db: Database): LeaseRow[] {
    return db.query("SELECT * FROM heavy_leases").all() as LeaseRow[];
  }

  /** Under the write lock, remove children first. A new child or a changed worker since the scan keeps its slot. */
  private deleteUnused(db: Database, unused: LeaseRow[]): void {
    const remove = db.query(`
      DELETE FROM heavy_leases
      WHERE lease_id = ? AND worker_pid IS ? AND worker_start_time IS ?
        AND NOT EXISTS (SELECT 1 FROM heavy_leases WHERE parent_lease_id = ?)
    `);
    for (const child of [true, false]) {
      for (const row of unused) {
        if ((row.parent_lease_id !== null) === child) remove.run(row.lease_id, row.worker_pid, row.worker_start_time, row.lease_id);
      }
    }
  }

  /** Giving up a handle ends only its owner's claim. Workers and other handles can still need the slot. */
  private releaseLease(db: Database, rootId: string, releasingId: string): void {
    const family = this.readLeases(db).filter((row) => row.lease_id === rootId || row.parent_lease_id === rootId);
    const held = this.heldLeaseIds(family, releasingId);
    const unused = family.filter((row) => !held.has(row.lease_id));
    inTransaction(db, () => {
      this.deleteUnused(db, unused);
      db.query("UPDATE heavy_leases SET relinquished_at = ? WHERE lease_id = ?").run(this.nowFn().toISOString(), releasingId);
    });
  }

  /** Removes what dead processes left behind. Finds out outside the transaction, because `ps` can take seconds on a busy computer. */
  private reapDead(db: Database, ownWaiterId: string): void {
    const leases = this.readLeases(db);
    const waiters = db.query("SELECT * FROM heavy_waiters WHERE waiter_id <> ?").all(ownWaiterId) as WaiterRow[];
    const held = this.heldLeaseIds(leases);
    const deadLeases = leases.filter((row) => !held.has(row.lease_id));
    const isAlive = this.askOnce(this.isAliveFn);
    const deadWaiters = waiters.filter((row) => !isAlive(row.pid, row.process_start_time));
    if (deadLeases.length === 0 && deadWaiters.length === 0) return;
    inTransaction(db, () => {
      this.deleteUnused(db, deadLeases);
      for (const row of deadWaiters) db.query("DELETE FROM heavy_waiters WHERE waiter_id = ?").run(row.waiter_id);
    });
  }

  /** Why the computer has no room for one more next to `live` others, or null. */
  private blockedBy(snap: HostCapacitySnapshot, live: number, maxParallel: number, owner: string): string | null {
    const lanes = live + 1;
    const memoryBelow = (floor: number): boolean => snap.availableMemoryBytes !== null && snap.availableMemoryBytes < floor;
    if (live === 0) {
      this.requireDiskFloor(snap);
      const memBlocked = snap.memoryPressure === "critical" || (snap.memoryPressure !== "normal" && memoryBelow(this.minAvailableMemoryBytes));
      return memBlocked ? `host memory pressure=${snap.memoryPressure}` : null;
    }
    if (lanes > maxParallel) return `host heavy slot busy (owner=${owner})`;
    if (snap.memoryPressure !== "normal") return `no room for ${lanes} at once: host memory pressure=${snap.memoryPressure}`;
    const machineCap = Math.max(1, Math.floor(snap.cpuCores));
    if (lanes > machineCap || !(snap.loadAvg1m < snap.cpuCores)) return `no room for ${lanes} at once: load ${snap.loadAvg1m.toFixed(1)} on ${snap.cpuCores} cores`;
    if (snap.freeDiskBytes === null || snap.freeDiskBytes < this.minFreeDiskBytes * lanes) return `no room for ${lanes} at once: free disk space`;
    if (memoryBelow(this.minAvailableMemoryBytes * lanes)) return `no room for ${lanes} at once: available memory`;
    return null;
  }

  /**
   * Acquires a host-wide heavy execution slot without throwing premature timeouts into cleanup.
   * Respects AbortSignal for cooperative cancellation. A run inside another SDD run shares the slot of that run: if it
   * waited for its own, the two would wait for each other.
   */
  async acquireHeavySlot(opts: HeavySlotRequest): Promise<ResourceLeaseHandle> {
    const stopWhenAborted = (): void => {
      if (opts.signal?.aborted) throw new RunError("run-interrupted", `Resource admission aborted while waiting for heavy slot (${opts.owner}).`);
    };
    stopWhenAborted();
    let snap = this.assertDiskHeadroom(opts.targetDir);
    // Anything that is no number allows one
    const maxParallel = Number(opts.maxParallel) >= 1 ? Math.floor(Number(opts.maxParallel)) : 1;
    const startMs = this.nowFn().getTime();
    const id = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
    const waiterId = `waiter-${id}`;
    const db = this.openDb();
    let queued = false;
    let handedOver = false;
    try {
      const inherited = this.inheritLease(db, opts);
      if (inherited) {
        handedOver = true;
        return inherited;
      }

      const processStart = getProcessStartTime(process.pid);
      let announcedWait = false;
      while (true) {
        this.reapDead(db, waiterId);
        const result = inTransaction(db, () => this.admitOrQueue(db, opts, { snap, maxParallel, leaseId: `lease-${id}`, waiterId, processStart }));
        queued = "waitingFor" in result;
        if ("slotName" in result) {
          handedOver = true;
          return this.ownLease(db, `lease-${id}`, result.slotName, result.acquiredAt);
        }

        if (!announcedWait) {
          announcedWait = true;
          this.onWaiting?.(`WAITING_FOR_RESOURCES: ${result.waitingFor}`);
        }
        if (opts.maxWaitMs !== undefined && this.nowFn().getTime() - startMs >= opts.maxWaitMs) {
          throw new RunError("busy", `Timed out waiting for host heavy resource slot after ${opts.maxWaitMs}ms.`);
        }
        await this.sleepUnlessAborted(opts.signal);
        stopWhenAborted();
        snap = this.probeHostFn(opts.targetDir);
      }
    } finally {
      if (!handedOver) {
        try {
          // Left behind, it would hold up everyone after it for as long as this program runs
          if (queued) db.query("DELETE FROM heavy_waiters WHERE waiter_id = ?").run(waiterId);
        } catch {
          // What stopped the wait is the error to report
        } finally {
          db.close();
        }
      }
    }
  }

  /** Runs in a transaction. Takes a slot when it is this one's turn and there is room, and otherwise makes sure that it is in the queue. */
  private admitOrQueue(
    db: Database,
    opts: HeavySlotRequest,
    own: { snap: HostCapacitySnapshot; maxParallel: number; leaseId: string; waiterId: string; processStart: string | null },
  ): { slotName: string; acquiredAt: string } | { waitingFor: string } {
    const nowIso = this.nowFn().toISOString();
    const taken = new Set((db.query("SELECT slot_name FROM heavy_leases WHERE parent_lease_id IS NULL").all() as Pick<LeaseRow, "slot_name">[]).map((r) => r.slot_name));
    const first = db.query("SELECT waiter_id FROM heavy_waiters ORDER BY ticket LIMIT 1").get() as Pick<WaiterRow, "waiter_id"> | null;
    const myTurn = first === null || first.waiter_id === own.waiterId;
    const waitingFor = myTurn ? this.blockedBy(own.snap, taken.size, own.maxParallel, opts.owner) : `host heavy slot busy (owner=${opts.owner}), others wait longer`;
    if (waitingFor !== null) {
      // Again when the row is gone: a computer that shares this folder cannot see that this process lives
      db.query(`
        INSERT INTO heavy_waiters (waiter_id, owner, run_id, group_id, pid, process_start_time, enqueued_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(waiter_id) DO NOTHING
      `).run(own.waiterId, opts.owner, opts.runId ?? null, opts.groupId ?? null, process.pid, own.processStart, nowIso);
      return { waitingFor };
    }

    let index = 0;
    while (taken.has(slotNameAt(index))) index++;
    db.query(`
      INSERT INTO heavy_leases (slot_name, lease_id, owner, host, pid, process_start_time, acquired_at, heartbeat_at, run_id, group_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(slotNameAt(index), own.leaseId, opts.owner, os.hostname(), process.pid, own.processStart, nowIso, nowIso, opts.runId ?? null, opts.groupId ?? null);
    db.query("DELETE FROM heavy_waiters WHERE waiter_id = ?").run(own.waiterId);
    return { slotName: slotNameAt(index), acquiredAt: nowIso };
  }

  /** Ends early, and without an error, when the signal aborts. */
  private sleepUnlessAborted(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const done = () => {
        signal?.removeEventListener("abort", done);
        resolve();
      };
      signal?.addEventListener("abort", done, { once: true });
      this.sleepFn(this.pollIntervalMs).then(done, reject);
    });
  }

  private ownLease(db: Database, leaseId: string, slotName: string, acquiredAt: string): ResourceLeaseHandle {
    let released = false;
    const heartbeat = setInterval(() => {
      try {
        db.query("UPDATE heavy_leases SET heartbeat_at = ? WHERE lease_id = ?").run(this.nowFn().toISOString(), leaseId);
      } catch {
        // ignore transient heartbeat failure
      }
    }, 10_000);
    heartbeat.unref?.();
    return {
      leaseId,
      slotPath: this.dbPath,
      slotName,
      acquiredAt,
      inherited: false,
      attachWorker: (workerPid) => {
        if (released) return;
        db.query("UPDATE heavy_leases SET worker_pid = ?, worker_start_time = ? WHERE lease_id = ?").run(workerPid, getProcessStartTime(workerPid), leaseId);
      },
      release: () => {
        if (released) return;
        released = true;
        clearInterval(heartbeat);
        try {
          this.releaseLease(db, leaseId, leaseId);
        } catch {
          // The next one to look removes it when this program has ended
        } finally {
          db.close();
        }
      },
    };
  }

  /** The slot of the SDD run around this one, or null when there is none, or none that is still held. */
  private inheritLease(db: Database, opts: HeavySlotRequest): ResourceLeaseHandle | null {
    const leaseId = process.env[HEAVY_LEASE_ENV];
    if (!leaseId) return null;
    const nestedId = `nested-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
    const ownStart = getProcessStartTime(process.pid);
    // Probe processes outside the write lock. Recheck the family under the lock, ignoring heartbeats.
    const family = db.query<LeaseRow, [string, string]>(`
      SELECT slot_name, lease_id, host, pid, process_start_time, acquired_at, parent_lease_id, worker_pid, worker_start_time, relinquished_at
      FROM heavy_leases WHERE lease_id = ? OR parent_lease_id = ? ORDER BY slot_name
    `);
    let parent: LeaseRow | undefined;
    for (;;) {
      const seen = family.all(leaseId, leaseId);
      parent = seen.find((row) => row.lease_id === leaseId && row.parent_lease_id === null);
      if (!parent || !this.heldLeaseIds(seen).has(leaseId)) return null;
      const registered = inTransaction(db, () => {
        if (!isDeepStrictEqual(seen, family.all(leaseId, leaseId))) return false;
        const nowIso = this.nowFn().toISOString();
        db.query(`
          INSERT INTO heavy_leases (slot_name, lease_id, owner, host, pid, process_start_time, acquired_at, heartbeat_at, parent_lease_id, run_id, group_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(nestedId, nestedId, opts.owner, os.hostname(), process.pid, ownStart, nowIso, nowIso, leaseId, opts.runId ?? null, opts.groupId ?? null);
        return true;
      });
      if (registered) break;
    }

    let released = false;
    return {
      leaseId,
      slotPath: this.dbPath,
      slotName: parent.slot_name,
      acquiredAt: parent.acquired_at,
      inherited: true,
      attachWorker: (workerPid) => {
        if (released) return;
        const result = db.query(`
          UPDATE heavy_leases SET worker_pid = ?, worker_start_time = ?
          WHERE lease_id = ? AND parent_lease_id = ? AND relinquished_at IS NULL
            AND EXISTS (SELECT 1 FROM heavy_leases WHERE lease_id = ? AND parent_lease_id IS NULL)
        `).run(workerPid, getProcessStartTime(workerPid), nestedId, leaseId, leaseId);
        if (result.changes === 0) throw new RunError("environment", "Cannot attach worker because the inherited heavy lease or its root is missing.");
      },
      release: () => {
        if (released) return;
        released = true;
        try {
          this.releaseLease(db, leaseId, nestedId);
        } catch {
          // A later scan can reclaim it when the owner exits
        } finally {
          db.close();
        }
      },
    };
  }
}
