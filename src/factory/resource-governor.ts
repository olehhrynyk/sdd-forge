import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWriteFileSync, resolveGlobalStateDir } from "./concurrency.ts";
import { RunError } from "./problems.ts";
import { runCommand } from "../run-command.ts";
import { getProcessStartTime, isProcessAliveWithIdentity } from "../goal/store.ts";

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
  release: () => void;
}

export interface ResourceGovernorOptions {
  stateDir?: string;
  /** Minimum free disk bytes required before creating worktrees or running heavy jobs (default: 5 GiB). */
  minFreeDiskBytes?: number;
  /** Minimum free/available RAM floor when availableMemoryBytes is known (default: 1 GiB). */
  minAvailableMemoryBytes?: number;
  /** Poll interval in ms while queued waiting for the host heavy slot. */
  pollIntervalMs?: number;
  /** Injectable host probe for deterministic tests. */
  probeHost?: (targetDir: string) => HostCapacitySnapshot;
  /** Injectable process liveness verifier for deterministic tests. */
  isAlive?: (pid: number, startTime: string | null) => boolean;
  /** Injectable sleep for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  onWaiting?: (reason: string) => void;
}

const DEFAULT_MIN_FREE_DISK_BYTES = 5 * 1024 * 1024 * 1024;
const DEFAULT_MIN_AVAILABLE_MEM_BYTES = 1 * 1024 * 1024 * 1024;

interface HeavyLeasePayload {
  leaseId: string;
  owner: string;
  host: string;
  pid: number;
  processStartTime: string | null;
  acquiredAt: string;
  heartbeatAt: string;
}

function parseMacOsMemory(): { availableMemoryBytes: number | null; pressure: HostCapacitySnapshot["memoryPressure"] } {
  let pressure: HostCapacitySnapshot["memoryPressure"] = "unknown";
  const levelProc = runCommand(["sysctl", "-n", "kern.memorystatus_vm_pressure_level"], { timeout: 1_500 });
  if (levelProc.exitCode === 0) {
    const code = Number(new TextDecoder().decode(levelProc.stdout).trim());
    if (code === 1) pressure = "normal";
    else if (code === 2) pressure = "warn";
    else if (code >= 4) pressure = "critical";
  }

  const vmProc = runCommand(["vm_stat"], { timeout: 1_500 });
  if (vmProc.exitCode !== 0) return { availableMemoryBytes: null, pressure };
  const text = new TextDecoder().decode(vmProc.stdout);
  const pageMatch = text.match(/page size of (\d+) bytes/i);
  const pageSize = pageMatch ? Number(pageMatch[1]) : 16_384;
  const readPages = (label: string): number => {
    const m = text.match(new RegExp(`${label}:\\s+(\\d+)`, "i"));
    return m ? Number(m[1]) : 0;
  };
  // Conservative macOS estimate: Pages free + speculative (never naively adding all inactive/purgeable)
  const freePages = readPages("Pages free") + readPages("Pages speculative");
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
 * Phase 1 host-wide resource governor (E9).
 * In `host-unrestricted` mode, serializes shell-capable sessions through one atomic host-wide heavy slot,
 * enforces a free-disk floor before creating worktrees, and verifies process identity before reclaiming stale leases.
 */
export class ResourceGovernor {
  private readonly leaseDir: string;
  private readonly minFreeDiskBytes: number;
  private readonly minAvailableMemoryBytes: number;
  private readonly pollIntervalMs: number;
  private readonly probeHostFn: (targetDir: string) => HostCapacitySnapshot;
  private readonly isAliveFn: (pid: number, startTime: string | null) => boolean;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => Date;
  private readonly onWaiting?: (reason: string) => void;

  constructor(opts: ResourceGovernorOptions = {}) {
    const baseDir = opts.stateDir ?? resolveGlobalStateDir();
    this.leaseDir = path.join(baseDir, "resource-governor");
    fs.mkdirSync(this.leaseDir, { recursive: true });
    this.minFreeDiskBytes = opts.minFreeDiskBytes ?? DEFAULT_MIN_FREE_DISK_BYTES;
    this.minAvailableMemoryBytes = opts.minAvailableMemoryBytes ?? DEFAULT_MIN_AVAILABLE_MEM_BYTES;
    this.pollIntervalMs = Math.max(20, opts.pollIntervalMs ?? 250);
    this.probeHostFn = opts.probeHost ?? ((dir) => probeHostCapacity(dir, "host-unrestricted"));
    this.isAliveFn = opts.isAlive ?? isProcessAliveWithIdentity;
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
    if (snap.freeDiskBytes !== null && snap.freeDiskBytes < this.minFreeDiskBytes) {
      const freeGb = (snap.freeDiskBytes / (1024 ** 3)).toFixed(2);
      const minGb = (this.minFreeDiskBytes / (1024 ** 3)).toFixed(2);
      throw new RunError(
        "environment",
        `Insufficient free disk space (${freeGb} GiB available < ${minGb} GiB floor) before creating worktree.`,
      );
    }
    return snap;
  }

  /**
   * Acquires the host-wide heavy execution slot without throwing premature timeouts into cleanup.
   * Respects AbortSignal for cooperative cancellation.
   */
  async acquireHeavySlot(opts: {
    targetDir: string;
    owner: string;
    signal?: AbortSignal;
    /** Optional max wait for tests; omitted waits cooperatively until the slot clears or signal aborts. */
    maxWaitMs?: number;
  }): Promise<ResourceLeaseHandle> {
    this.assertDiskHeadroom(opts.targetDir);
    const slotPath = path.join(this.leaseDir, "heavy-slot-0.lock");
    const leaseId = `lease-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
    const startMs = this.nowFn().getTime();
    let announcedWait = false;

    const withTxnLock = <T>(fn: () => T): T | undefined => {
      const txnLockDir = path.join(this.leaseDir, ".txn.lock");
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        try {
          fs.mkdirSync(txnLockDir);
          try {
            return fn();
          } finally {
            fs.rmSync(txnLockDir, { recursive: true, force: true });
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
          try {
            const st = fs.statSync(txnLockDir);
            if (Date.now() - st.mtimeMs > 10_000) {
              fs.rmSync(txnLockDir, { recursive: true, force: true });
              continue;
            }
          } catch {
            // disappeared concurrently
          }
          Bun.sleepSync(15);
        }
      }
      return undefined;
    };

    const tryAcquire = (): boolean => {
      return (
        withTxnLock(() => {
          const payload: HeavyLeasePayload = {
            leaseId,
            owner: opts.owner,
            host: os.hostname(),
            pid: process.pid,
            processStartTime: getProcessStartTime(process.pid),
            acquiredAt: this.nowFn().toISOString(),
            heartbeatAt: this.nowFn().toISOString(),
          };
          const writeAndLink = (): boolean => {
            const tmpPath = path.join(this.leaseDir, `.lease-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
            try {
              fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
              try {
                fs.linkSync(tmpPath, slotPath);
                return true;
              } catch (err) {
                if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
                return false;
              }
            } finally {
              fs.rmSync(tmpPath, { force: true });
            }
          };

          if (writeAndLink()) return true;

          // Under serialized txn lock, inspect & reclaim stale lease safely without racing another acquirer (Finding #14)
          try {
            const existing = JSON.parse(fs.readFileSync(slotPath, "utf8")) as Partial<HeavyLeasePayload>;
            if (
              existing.host === os.hostname() &&
              typeof existing.pid === "number" &&
              typeof existing.leaseId === "string" &&
              !this.isAliveFn(existing.pid, existing.processStartTime ?? null)
            ) {
              const retired = path.join(this.leaseDir, `.stale-${existing.leaseId}-${crypto.randomBytes(3).toString("hex")}`);
              fs.renameSync(slotPath, retired);
              fs.rmSync(retired, { force: true });
              return writeAndLink();
            }
          } catch {
            // Unreadable or removed
          }
          return false;
        }) ?? false
      );
    };

    while (true) {
      if (opts.signal?.aborted) {
        throw new RunError("run-interrupted", `Resource admission aborted while waiting for heavy slot (${opts.owner}).`);
      }

      const snap = this.probeHostFn(opts.targetDir);
      const memBlocked =
        snap.memoryPressure === "critical" ||
        (snap.memoryPressure !== "normal" &&
          snap.availableMemoryBytes !== null &&
          snap.availableMemoryBytes < this.minAvailableMemoryBytes);

      if (!memBlocked && tryAcquire()) {
        let released = false;
        const heartbeat = setInterval(() => {
          if (released) return;
          try {
            const cur = JSON.parse(fs.readFileSync(slotPath, "utf8")) as HeavyLeasePayload;
            if (cur.leaseId === leaseId) {
              atomicWriteFileSync(slotPath, JSON.stringify({ ...cur, heartbeatAt: this.nowFn().toISOString() }, null, 2));
            }
          } catch {
            // ignore transient heartbeat failure
          }
        }, 10_000);
        heartbeat.unref?.();

        const release = () => {
          if (released) return;
          released = true;
          clearInterval(heartbeat);
          try {
            const cur = JSON.parse(fs.readFileSync(slotPath, "utf8")) as Partial<HeavyLeasePayload>;
            if (cur.leaseId === leaseId) fs.unlinkSync(slotPath);
          } catch {
            // already removed
          }
        };

        return {
          leaseId,
          slotPath,
          acquiredAt: this.nowFn().toISOString(),
          release,
        };
      }

      if (!announcedWait) {
        announcedWait = true;
        const reason = memBlocked
          ? `WAITING_FOR_RESOURCES: host memory pressure=${snap.memoryPressure}`
          : `WAITING_FOR_RESOURCES: host heavy slot busy (owner=${opts.owner})`;
        this.onWaiting?.(reason);
      }

      if (opts.maxWaitMs !== undefined && this.nowFn().getTime() - startMs >= opts.maxWaitMs) {
        throw new RunError("busy", `Timed out waiting for host heavy resource slot after ${opts.maxWaitMs}ms.`);
      }

      await this.sleepFn(this.pollIntervalMs);
    }
  }
}
