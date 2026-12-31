import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCommand } from "../run-command.ts";
import { RunError } from "./problems.ts";
import type { WorkerBrief, WorkerResult } from "./types.ts";

export interface FileLockPayload {
  host: string;
  pid: number;
  run_id: string;
  owner: string;
  acquired_at: number;
  heartbeat_at: number;
  ttl_ms: number;
}

export interface FileLockOptions {
  /** Lease TTL in ms; lock is reclaimable once `now - heartbeat_at > ttlMs` (default: 60s). */
  ttlMs?: number;
  /** Max time to wait before throwing a contention error (default: 15s). */
  timeoutMs?: number;
  /** Poll retry interval in ms (default: 25ms). */
  retryDelayMs?: number;
  /** Descriptive owner tag stored inside the lock file. */
  owner?: string;
  /** Unique run identifier stored inside the lock file. */
  runId?: string;
  /** Heartbeat renewal interval for async locks (default: ttlMs / 3, clamped >= 50ms). */
  heartbeatIntervalMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

export interface ConcurrencySlotHandle {
  slotIndex: number;
  lockPath: string;
  poolDir: string;
  acquiredAt: number;
  release: () => void;
}

export interface ProviderCooldownState {
  driver_id: string;
  until_epoch_ms: number;
  reason: string;
  recorded_at: string;
}

export interface BackpressureOptions {
  stateDir: string;
  driverId: string;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Remaining wall-clock budget in ms; backoff will never sleep past this ceiling. */
  remainingWallMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onEvent?: (msg: string) => void;
}

/** What `git rev-parse <option>` prints, or "" when Git refuses, for example outside a repository. */
export function gitRevParse(option: "--show-toplevel" | "--git-common-dir", cwd: string): string {
  const proc = runCommand(["git", "rev-parse", option], { cwd });
  return proc.exitCode === 0 ? proc.stdout.toString().trim() : "";
}

/**
 * The repo-shared runtime state directory under `<git-common-dir>/sdd-state`, so all linked git worktrees of the same
 * repository share locks, PR sequences, and cooldowns without dirtying tracked working trees. Falls back to
 * `<rootDir>/.sdd/.runtime` for non-git dirs. Only says where it is or would be, and makes nothing.
 */
export function locateRepoStateDir(rootDir: string): string {
  const envOverride = process.env.SDD_STATE_DIR?.trim();
  if (envOverride) return path.resolve(envOverride);
  const common = gitRevParse("--git-common-dir", rootDir);
  return common ? path.join(path.resolve(rootDir, common), "sdd-state") : path.join(path.resolve(rootDir), ".sdd/.runtime");
}

/** The same directory, which is there afterwards. */
export function resolveRepoStateDir(rootDir: string): string {
  const dir = locateRepoStateDir(rootDir);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * The global cross-repo runtime state directory for shared LLM driver slot pools and provider cooldown markers
 * (`SDD_GLOBAL_STATE_DIR` or `~/.sdd/runtime`). Only says where it is or would be, and makes nothing.
 */
export function locateGlobalStateDir(): string {
  const envOverride = process.env.SDD_GLOBAL_STATE_DIR?.trim();
  return envOverride ? path.resolve(envOverride) : path.join(os.homedir(), ".sdd", "runtime");
}

/** The same directory, which is there afterwards. */
export function resolveGlobalStateDir(): string {
  const dir = locateGlobalStateDir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** `/tmp`, `/var` and `/etc` of macOS, which the system itself makes as links to `/private`. */
const isSystemAlias = (dir: string): boolean => {
  if (process.platform !== "darwin" || path.dirname(dir) !== "/") return false;
  const name = dir.slice(1);
  return (name === "tmp" || name === "var" || name === "etc") && fs.readlinkSync(dir) === `private/${name}`;
};

/**
 * The global state directory, for what decides about money or is trusted without a question. Refuses it when it, or a folder
 * above it, is a symlink: whoever made that could choose what is read there. `what` names the thing in the error.
 */
export function assertSafeGlobalStateDir(what: string): string {
  const dir = locateGlobalStateDir();
  assertNoSymlinkOnPath(dir, what);
  return dir;
}

/** Throws when `dir`, or a folder above it, is a symlink or no folder. What is not there yet is fine. */
export function assertNoSymlinkOnPath(dir: string, what: string): void {
  const ancestors: string[] = [];
  for (let cur = dir; ; cur = path.dirname(cur)) {
    ancestors.push(cur);
    if (path.dirname(cur) === cur) break;
  }
  for (const ancestor of ancestors.reverse()) {
    const st = fs.lstatSync(ancestor, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink()) {
      if (isSystemAlias(ancestor)) continue;
      throw new RunError("check-failed", `Refused symlinked ancestor '${ancestor}' for ${what}.`);
    }
    if (!st.isDirectory()) throw new RunError("check-failed", `Expected directory at '${ancestor}' for ${what}.`);
  }
}

/** A file in that directory, which has to be an ordinary one when it is there. Makes nothing. */
export function assertSafeGlobalStateFile(name: string, what: string): string {
  const file = path.join(assertSafeGlobalStateDir(what), name);
  const target = fs.lstatSync(file, { throwIfNoEntry: false });
  if (target?.isSymbolicLink()) throw new RunError("check-failed", `Refused symlinked ${what} '${file}'.`);
  if (target && !target.isFile()) throw new RunError("check-failed", `Expected regular file for ${what} '${file}'.`);
  return file;
}

/** What such a file says, without following a link that somebody puts there meanwhile. Null: there is none. */
export function readSafeGlobalStateFile(name: string, what: string): string | null {
  const file = assertSafeGlobalStateFile(name, what);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new RunError("check-failed", `Expected regular file for ${what} '${file}'.`);
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The bytes of an ordinary file, or null when there is none. Throws for a symlink, a folder, a named pipe (which would hold a
 * plain read up for ever) and for more than `maxBytes`. The errors name no path.
 */
export function readPlainFile(file: string, maxBytes: number): Buffer | null {
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  let fd: number;
  try {
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new RunError("check-failed", "Expected a regular file.");
    if (stat.size > maxBytes) throw new RunError("check-failed", `The file has more than ${maxBytes} bytes.`);
    // Not more than it had when it was opened: somebody may be adding to it
    const content = Buffer.alloc(stat.size);
    let length = 0;
    for (let read = -1; read !== 0 && length < content.length; length += read) read = fs.readSync(fd, content, length, content.length - length, null);
    return content.subarray(0, length);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Where worktrees live that may have to outlast a night, because they wait for a person or hold paid work.
 * Not the system's temporary folder: macOS and Linux delete old files there.
 */
export function resolveWorktreesDir(): string {
  const envOverride = process.env.SDD_GLOBAL_STATE_DIR?.trim();
  const dir = envOverride ? path.join(path.resolve(envOverride), "worktrees") : path.join(os.homedir(), ".sdd", "worktrees");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Crash-safe atomic file write: writes to a sibling temporary file in the same directory
 * and atomically replaces the target via `fs.renameSync`.
 */
export function atomicWriteFileSync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${rand}`);
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

function isSameHostPidDead(host: string, pid: number): boolean {
  if (!host || host !== os.hostname() || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "ESRCH";
  }
}

const MAX_LOCK_BYTES = 64 * 1024;

function readLockPayload(lockPath: string): FileLockPayload | null {
  try {
    const parsed = JSON.parse(readPlainFile(lockPath, MAX_LOCK_BYTES)?.toString("utf8") ?? "") as Partial<FileLockPayload>;
    if (typeof parsed.heartbeat_at === "number" && typeof parsed.ttl_ms === "number") {
      return {
        host: String(parsed.host ?? ""),
        pid: Number(parsed.pid ?? 0),
        run_id: String(parsed.run_id ?? ""),
        owner: String(parsed.owner ?? ""),
        acquired_at: Number(parsed.acquired_at ?? parsed.heartbeat_at),
        heartbeat_at: parsed.heartbeat_at,
        ttl_ms: parsed.ttl_ms,
      };
    }
  } catch {
    // Partially written or corrupted lock file
  }
  return null;
}

function isLockStale(lockPath: string, nowMs: number, fallbackTtlMs: number): boolean {
  const payload = readLockPayload(lockPath);
  if (payload) {
    const ageMs = nowMs - payload.heartbeat_at;
    if (ageMs > payload.ttl_ms) return true;
    // Only trust PID liveness when on the same host AND the lock is not brand-new (> 250ms)
    if (ageMs > 250 && isSameHostPidDead(payload.host, payload.pid)) return true;
    return false;
  }
  try {
    const st = fs.statSync(lockPath);
    return nowMs - st.mtimeMs > Math.max(2_000, fallbackTtlMs);
  } catch {
    return false;
  }
}

function tryAcquireLockOnce(lockPath: string, payload: FileLockPayload, nowMs: number): boolean {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  try {
    const fd = fs.openSync(lockPath, "wx", 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(payload), 0, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "EEXIST") throw err;
    if (isLockStale(lockPath, nowMs, payload.ttl_ms)) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Another contender may have already reclaimed it
      }
    }
    return false;
  }
}

function releaseLockOwned(lockPath: string, runId: string): void {
  try {
    const current = readLockPayload(lockPath);
    if (!current || current.run_id === runId) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // Already removed
  }
}

function renewLockHeartbeat(lockPath: string, payload: FileLockPayload, nowMs: number): void {
  try {
    const current = readLockPayload(lockPath);
    if (!current || current.run_id !== payload.run_id) return;
    const updated: FileLockPayload = { ...payload, heartbeat_at: nowMs };
    atomicWriteFileSync(lockPath, JSON.stringify(updated));
  } catch {
    // Ignore transient heartbeat errors
  }
}

function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, Math.max(1, Math.floor(ms)));
}

/**
 * Synchronous cross-process advisory file lock using atomic `O_CREAT | O_EXCL` (`wx`)
 * with `{ host, pid, run_id, heartbeat_at, ttl_ms }` metadata and stale-lease reclamation.
 */
export function withFileLockSync<T>(lockPath: string, fn: () => T, opts?: FileLockOptions): T {
  const ttlMs = opts?.ttlMs ?? 60_000;
  const timeoutMs = opts?.timeoutMs ?? 15_000;
  const retryDelayMs = opts?.retryDelayMs ?? 20;
  const now = opts?.now ?? (() => Date.now());
  const runId = opts?.runId ?? `lock-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const owner = opts?.owner ?? "sdd-factory";
  const deadline = now() + timeoutMs;

  let acquired = false;
  while (true) {
    const ts = now();
    const payload: FileLockPayload = {
      host: os.hostname(),
      pid: process.pid,
      run_id: runId,
      owner,
      acquired_at: ts,
      heartbeat_at: ts,
      ttl_ms: ttlMs,
    };
    if (tryAcquireLockOnce(lockPath, payload, ts)) {
      acquired = true;
      break;
    }
    if (now() >= deadline) {
      const holder = readLockPayload(lockPath);
      throw new RunError(
        "busy",
        `Timed out waiting for lock '${path.basename(lockPath)}' after ${timeoutMs}ms` +
          (holder ? ` (held by owner=${holder.owner}, host=${holder.host}, pid=${holder.pid}, run=${holder.run_id})` : ""),
      );
    }
    sleepSync(retryDelayMs);
  }

  try {
    return fn();
  } finally {
    if (acquired) releaseLockOwned(lockPath, runId);
  }
}

/**
 * Async cross-process advisory file lock with active heartbeat renewal so long-running
 * operations keep their lease alive while crashed processes expire cleanly after `ttlMs`.
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T> | T,
  opts?: FileLockOptions,
): Promise<T> {
  const ttlMs = opts?.ttlMs ?? 60_000;
  const timeoutMs = opts?.timeoutMs ?? 30_000;
  const retryDelayMs = opts?.retryDelayMs ?? 35;
  const now = opts?.now ?? (() => Date.now());
  const runId = opts?.runId ?? `lock-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const owner = opts?.owner ?? "sdd-factory";
  const deadline = now() + timeoutMs;

  let payload!: FileLockPayload;
  while (true) {
    const ts = now();
    payload = {
      host: os.hostname(),
      pid: process.pid,
      run_id: runId,
      owner,
      acquired_at: ts,
      heartbeat_at: ts,
      ttl_ms: ttlMs,
    };
    if (tryAcquireLockOnce(lockPath, payload, ts)) {
      break;
    }
    if (now() >= deadline) {
      const holder = readLockPayload(lockPath);
      throw new RunError(
        "busy",
        `Timed out waiting for lock '${path.basename(lockPath)}' after ${timeoutMs}ms` +
          (holder ? ` (held by owner=${holder.owner}, host=${holder.host}, pid=${holder.pid}, run=${holder.run_id})` : ""),
      );
    }
    const jitter = Math.floor(Math.random() * Math.max(5, Math.floor(retryDelayMs / 2)));
    await new Promise((r) => setTimeout(r, retryDelayMs + jitter));
  }

  const hbMs = opts?.heartbeatIntervalMs ?? Math.max(50, Math.floor(ttlMs / 3));
  const timer = setInterval(() => renewLockHeartbeat(lockPath, payload, now()), hbMs);
  if (typeof timer.unref === "function") timer.unref();

  try {
    return await fn();
  } finally {
    clearInterval(timer);
    releaseLockOwned(lockPath, runId);
  }
}

/**
 * Race-free append-only line writer for TSV/JSONL audit logs: ensures header is written
 * once under an advisory lock and appends `line` atomically without header duplication.
 */
export function lockedAppendLineSync(
  filePath: string,
  header: string | null,
  line: string,
  lockPath: string,
): void {
  withFileLockSync(
    lockPath,
    () => {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      if (header && !fs.existsSync(filePath)) {
        fs.writeFileSync(filePath, header.endsWith("\n") ? header : `${header}\n`, "utf8");
      }
      fs.appendFileSync(filePath, line.endsWith("\n") ? line : `${line}\n`, "utf8");
    },
    { owner: "audit-append", ttlMs: 15_000, timeoutMs: 10_000 },
  );
}

/**
 * Acquires one of `maxSlots` cross-process concurrency leases (`slot-0.lock .. slot-(N-1).lock`)
 * with active heartbeat renewal. Caller MUST call `handle.release()` in a `try/finally` block
 * (and immediately when parking at `PAUSED_AT_GATE`).
 */
export async function acquireConcurrencySlot(
  poolDir: string,
  maxSlots: number,
  opts?: FileLockOptions,
): Promise<ConcurrencySlotHandle> {
  const cap = Math.max(1, Math.floor(maxSlots));
  const ttlMs = opts?.ttlMs ?? 60_000;
  const timeoutMs = opts?.timeoutMs ?? 120_000;
  const retryDelayMs = opts?.retryDelayMs ?? 40;
  const now = opts?.now ?? (() => Date.now());
  const runId = opts?.runId ?? `slot-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const owner = opts?.owner ?? "sdd-slot";
  const deadline = now() + timeoutMs;

  fs.mkdirSync(poolDir, { recursive: true });

  while (true) {
    const ts = now();
    for (let slotIndex = 0; slotIndex < cap; slotIndex++) {
      const lockPath = path.join(poolDir, `slot-${slotIndex}.lock`);
      const payload: FileLockPayload = {
        host: os.hostname(),
        pid: process.pid,
        run_id: runId,
        owner,
        acquired_at: ts,
        heartbeat_at: ts,
        ttl_ms: ttlMs,
      };
      if (tryAcquireLockOnce(lockPath, payload, ts)) {
        const hbMs = opts?.heartbeatIntervalMs ?? Math.max(50, Math.floor(ttlMs / 3));
        const timer = setInterval(() => renewLockHeartbeat(lockPath, payload, now()), hbMs);
        if (typeof timer.unref === "function") timer.unref();
        let released = false;
        return {
          slotIndex,
          lockPath,
          poolDir,
          acquiredAt: ts,
          release: () => {
            if (released) return;
            released = true;
            clearInterval(timer);
            releaseLockOwned(lockPath, runId);
          },
        };
      }
    }
    if (now() >= deadline) {
      throw new RunError(
        "busy",
        `Timed out waiting for concurrency slot in '${path.basename(poolDir)}' (limit=${cap}, timeoutMs=${timeoutMs})`,
      );
    }
    const jitter = Math.floor(Math.random() * Math.max(10, Math.floor(retryDelayMs / 2)));
    await new Promise((r) => setTimeout(r, retryDelayMs + jitter));
  }
}

// --- Provider-Aware 429/529 Backpressure & Shared Cooldown ---

const TRANSIENT_RATE_LIMIT_RE =
  /(?:http\s*(?:429|529)\b|\b(?:429|529)\b.*(?:too many|rate|overload)|rate[_\s-]?limit(?:ed)?|too many requests|overloaded_error|service overloaded|quota.*retry|try again in \d+)/i;

const NON_RETRYABLE_AUTH_RE =
  /(?:http\s*(?:401|403)\b|unauthorized|invalid[_\s-]?api[_\s-]?key|authentication failed|not logged in|permission denied|forbidden)/i;

export function detectTransientRateLimit(res: WorkerResult): {
  isRateLimit: boolean;
  retryAfterMs?: number;
  reason?: string;
} {
  if (res.ok) return { isRateLimit: false };
  const text = [res.error, res.summary, res.rawOutput].filter(Boolean).join("\n");
  if (!text || NON_RETRYABLE_AUTH_RE.test(text)) {
    return { isRateLimit: false };
  }
  if (!TRANSIENT_RATE_LIMIT_RE.test(text)) {
    return { isRateLimit: false };
  }
  let retryAfterMs: number | undefined;
  const headerMatch = text.match(/retry[-_\s]?after\s*[:=]\s*(\d+(?:\.\d+)?)/i);
  if (headerMatch) {
    retryAfterMs = Math.ceil(Number(headerMatch[1]) * 1000);
  } else {
    const proseMatch = text.match(/try again in\s+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds|m|min)/i);
    if (proseMatch) {
      const val = Number(proseMatch[1]);
      const unit = proseMatch[2].toLowerCase();
      retryAfterMs = unit.startsWith("ms")
        ? Math.ceil(val)
        : unit.startsWith("m")
          ? Math.ceil(val * 60_000)
          : Math.ceil(val * 1000);
    }
  }
  return {
    isRateLimit: true,
    retryAfterMs,
    reason: (res.error ?? res.summary ?? "HTTP 429 rate limit").slice(0, 180),
  };
}

function getCooldownPath(stateDir: string, driverId: string): string {
  const safe = driverId.replace(/[^a-z0-9_-]+/gi, "-");
  return path.join(stateDir, "cooldowns", `cooldown-${safe}.json`);
}

export function readProviderCooldown(stateDir: string, driverId: string, nowMs = Date.now()): ProviderCooldownState | null {
  const file = getCooldownPath(stateDir, driverId);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as ProviderCooldownState;
    if (typeof parsed.until_epoch_ms === "number" && parsed.until_epoch_ms > nowMs) {
      return parsed;
    }
  } catch {
    // Ignore malformed marker
  }
  return null;
}

export function writeProviderCooldown(
  stateDir: string,
  driverId: string,
  untilEpochMs: number,
  reason: string,
): void {
  const file = getCooldownPath(stateDir, driverId);
  const existing = readProviderCooldown(stateDir, driverId, 0);
  const effectiveUntil = Math.max(untilEpochMs, existing?.until_epoch_ms ?? 0);
  const state: ProviderCooldownState = {
    driver_id: driverId,
    until_epoch_ms: effectiveUntil,
    reason,
    recorded_at: new Date().toISOString(),
  };
  atomicWriteFileSync(file, JSON.stringify(state, null, 2));
}

function deterministicJitterMs(seedInput: string, maxJitterMs: number): number {
  if (maxJitterMs <= 0) return 0;
  const hash = crypto.createHash("sha256").update(seedInput).digest();
  const ratio = hash.readUInt16BE(0) / 0xffff;
  return Math.floor(ratio * maxJitterMs);
}

/**
 * Wraps a worker dispatch with shared provider cooldown awareness and bounded jittered
 * exponential backoff on transient HTTP 429 / 529 / overload responses.
 * NEVER retries auth errors (401/403), timeouts, or code defects, and strictly bounds
 * all sleeps to remaining wall-clock budget.
 */
export async function dispatchWithBackpressure(
  dispatchFn: () => Promise<WorkerResult>,
  brief: Pick<WorkerBrief, "runId" | "role" | "stage">,
  opts: BackpressureOptions,
): Promise<WorkerResult & { retriesUsed?: number }> {
  const rawRetries = opts.maxRetries ?? 3;
  const maxRetries = Number.isFinite(rawRetries) ? Math.max(0, Math.min(10, Math.floor(rawRetries))) : 3;
  const rawBaseDelay = opts.baseDelayMs ?? 1500;
  const baseDelayMs = Number.isFinite(rawBaseDelay) ? Math.max(1, Math.floor(rawBaseDelay)) : 1500;
  const rawMaxDelay = opts.maxDelayMs ?? 30_000;
  const maxDelayMs = Number.isFinite(rawMaxDelay) ? Math.max(baseDelayMs, Math.floor(rawMaxDelay)) : 30_000;
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  let retriesUsed = 0;
  let justSleptRetry = false;
  while (true) {
    // Respect active shared provider cooldown before dispatching so sibling workers don't thundering-herd
    const activeCooldown = justSleptRetry ? null : readProviderCooldown(opts.stateDir, opts.driverId, now());
    justSleptRetry = false;
    if (activeCooldown) {
      const waitMs = Math.min(maxDelayMs, Math.max(0, activeCooldown.until_epoch_ms - now()));
      const remaining = opts.remainingWallMs?.();
      if (waitMs > 0) {
        if (remaining !== undefined && waitMs >= remaining) {
          return {
            ok: false,
            durationMs: 0,
            failureKind: "timeout",
            outOfTime: true,
            summary: `Provider '${opts.driverId}' in cooldown (${waitMs}ms) exceeds remaining wall-clock budget (${Math.max(0, Math.round(remaining))}ms).`,
            error: `Rate-limit cooldown exceeded remaining wall-clock budget`,
            retriesUsed,
          };
        }
        opts.onEvent?.(
          `[BACKPRESSURE] Provider '${opts.driverId}' in shared cooldown (${Math.ceil(waitMs)}ms remaining) before ${brief.role}/${brief.stage}...`,
        );
        await sleep(waitMs);
      }
    }

    const res = await dispatchFn();
    const rl = detectTransientRateLimit(res);
    if (!rl.isRateLimit || retriesUsed >= maxRetries) {
      return { ...res, retriesUsed };
    }

    retriesUsed++;
    const expDelay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, retriesUsed - 1));
    const jitter = deterministicJitterMs(`${brief.runId}:${brief.stage}:${retriesUsed}`, Math.max(10, Math.floor(expDelay * 0.25)));
    const delayMs = Math.min(maxDelayMs, Math.max(rl.retryAfterMs ?? 0, expDelay + jitter));

    const remaining = opts.remainingWallMs?.();
    if (remaining !== undefined && delayMs >= remaining) {
      return {
        ...res,
        failureKind: "timeout",
        outOfTime: true,
        error: `${res.error ?? "HTTP 429 rate limit"} (retry backoff ${delayMs}ms exceeds remaining wall-clock budget)`,
        retriesUsed,
      };
    }

    writeProviderCooldown(opts.stateDir, opts.driverId, now() + delayMs, rl.reason ?? "HTTP 429");
    opts.onEvent?.(
      `[BACKPRESSURE] Transient rate-limit on '${opts.driverId}' (${rl.reason}); retry ${retriesUsed}/${maxRetries} after ${delayMs}ms...`,
    );
    await sleep(delayMs);
    justSleptRetry = true;
  }
}
