import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWriteFileSync, resolveRepoStateDir } from "./concurrency.ts";
import type { Stage } from "./problems.ts";

export interface LiveWorkerEntry {
  workerKey: string;
  step: number;
  action: string;
  role: string;
  model: string;
  driver: string;
  taskId?: string;
  worktree?: string;
  startedAt: string;
  /** Timestamp of real watchdog-observed stdout/stderr/SDD_ACTIVITY_FILE activity (distinct from orchestrator liveness). */
  lastWorkerActivityAt: string;
  /** Last time the orchestrator refreshed this worker entry. */
  orchestratorHeartbeatAt: string;
  timeoutMs: number;
  silenceTimeoutMs: number;
  /** What this call has cost so far. Only tools that report while they work have it. */
  costUsd?: number;
  tokens?: number;
  status: "running";
}

/** What a run may cost, what it has cost, and where it is likely to end. */
export interface LiveSpend {
  /** Finished calls, earlier runs of the same initiative included. */
  spentUsd: number;
  limitUsd?: number;
  likelyTotalUsd?: number;
}

export interface LiveRunState {
  runId: string;
  /** Default: `factory`. */
  kind?: "factory" | "evolve";
  /** For people: what an `evolve` run is about. */
  title?: string;
  spend?: LiveSpend;
  projectId: string;
  initiativeId?: string;
  driver: string;
  pid: number;
  host: string;
  status: "running";
  /** What it is doing, to show. */
  currentStage: string;
  /** The stage of the project it works in. */
  stage?: Stage;
  /** Where it was started. Not the path: this goes to the dashboard and into its exports. */
  folder?: string;
  startedAt: string;
  updatedAt: string;
  activeWorkers: Record<string, LiveWorkerEntry>;
}

export interface LiveRunSnapshot extends LiveRunState {
  stale: boolean;
  staleReason?: string;
}

const DEFAULT_STALE_GRACE_MS = 60_000;

function sanitizeRunFilename(runId: string): string {
  const cleaned = String(runId || "run")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
  return `${cleaned || "run"}.json`;
}

const folderId = (rootDir: string): string => crypto.createHash("sha256").update(fs.realpathSync(rootDir)).digest("hex").slice(0, 16);

function liveStateDir(rootDir: string): string {
  return path.join(resolveRepoStateDir(rootDir), "live");
}

function liveStatePath(rootDir: string, runId: string): string {
  return path.join(liveStateDir(rootDir), sanitizeRunFilename(runId));
}

function isSameHostPidDead(pid: number, host: string): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  if (host && host !== os.hostname()) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "ESRCH";
  }
}

function sanitizeLabel(value: string | undefined, maxLen = 120): string {
  if (!value) return "";
  return String(value)
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * Per-run, crash-safe live telemetry tracker (IMP-018).
 *
 * Uses one file per `runId` under `<resolveRepoStateDir(rootDir)>/live/<runId>.json` so parallel
 * runs on the same repo/initiative never overwrite or delete each other's in-flight state, and
 * strictly verifies `runId` ownership before cleanup.
 */
export class LiveRunTracker {
  private readonly filePath: string;
  private state: LiveRunState;
  private disposed = false;

  constructor(
    rootDir: string,
    init: {
      runId: string;
      projectId: string;
      initiativeId?: string;
      driver: string;
      currentStage?: string;
      kind?: LiveRunState["kind"];
      title?: string;
      stage?: Stage;
    },
  ) {
    this.filePath = liveStatePath(rootDir, init.runId);
    const nowIso = new Date().toISOString();
    this.state = {
      runId: sanitizeLabel(init.runId, 120),
      ...(init.kind ? { kind: init.kind } : {}),
      ...(init.title ? { title: sanitizeLabel(init.title, 160) } : {}),
      projectId: sanitizeLabel(init.projectId, 120),
      ...(init.initiativeId ? { initiativeId: sanitizeLabel(init.initiativeId, 120) } : {}),
      driver: sanitizeLabel(init.driver, 60),
      pid: process.pid,
      host: os.hostname(),
      status: "running",
      currentStage: sanitizeLabel(init.currentStage ?? "startup", 80),
      ...(init.stage ? { stage: init.stage } : {}),
      folder: folderId(rootDir),
      startedAt: nowIso,
      updatedAt: nowIso,
      activeWorkers: {},
    };
    this.persist();
  }

  private persist(): void {
    if (this.disposed) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      this.state.updatedAt = new Date().toISOString();
      atomicWriteFileSync(this.filePath, `${JSON.stringify(this.state, null, 2)}\n`);
    } catch {
      // Live telemetry is best-effort and must never fail an orchestration run
    }
  }

  get stage(): Stage | undefined {
    return this.state.stage;
  }

  setStage(stage: string): void {
    this.state.currentStage = sanitizeLabel(stage, 80) || this.state.currentStage;
    this.persist();
  }

  enterStage(stage: Stage | undefined): void {
    if (!stage || stage === this.state.stage) return;
    this.state.stage = stage;
    this.persist();
  }

  registerWorker(worker: {
    workerKey: string;
    step: number;
    action: string;
    role: string;
    model: string;
    driver: string;
    taskId?: string;
    worktree?: string;
    timeoutMs: number;
    silenceTimeoutMs?: number;
  }): void {
    const nowIso = new Date().toISOString();
    const key = sanitizeLabel(worker.workerKey, 120);
    this.state.currentStage = sanitizeLabel(worker.action, 80) || this.state.currentStage;
    this.state.activeWorkers[key] = {
      workerKey: key,
      step: worker.step,
      action: sanitizeLabel(worker.action, 80),
      role: sanitizeLabel(worker.role, 60),
      model: sanitizeLabel(worker.model, 80),
      driver: sanitizeLabel(worker.driver, 60),
      ...(worker.taskId ? { taskId: sanitizeLabel(worker.taskId, 60) } : {}),
      ...(worker.worktree ? { worktree: sanitizeLabel(worker.worktree, 120) } : {}),
      startedAt: nowIso,
      lastWorkerActivityAt: nowIso,
      orchestratorHeartbeatAt: nowIso,
      timeoutMs: worker.timeoutMs,
      silenceTimeoutMs: worker.silenceTimeoutMs ?? 0,
      status: "running",
    };
    this.persist();
  }

  /**
   * Records real watchdog-observed worker activity (stdout/stderr chunk or SDD_ACTIVITY_FILE mtime).
   * Kept distinct from `touchOrchestratorHeartbeat()` so UI consumers never confuse orchestrator
   * liveness with actual worker progress.
   */
  recordWorkerActivity(workerKey: string, epochMs = Date.now()): void {
    const entry = this.state.activeWorkers[workerKey];
    if (!entry) return;
    const iso = new Date(epochMs).toISOString();
    entry.lastWorkerActivityAt = iso;
    entry.orchestratorHeartbeatAt = new Date().toISOString();
    this.persist();
  }

  recordWorkerUsage(workerKey: string, costUsd: number, tokens: number): void {
    const entry = this.state.activeWorkers[workerKey];
    if (!entry) return;
    entry.costUsd = Math.round(costUsd * 10_000) / 10_000;
    entry.tokens = tokens;
    this.persist();
  }

  setSpend(spend: LiveSpend): void {
    this.state.spend = spend;
    this.persist();
  }

  touchOrchestratorHeartbeat(workerKey: string): void {
    const entry = this.state.activeWorkers[workerKey];
    if (!entry) return;
    entry.orchestratorHeartbeatAt = new Date().toISOString();
    this.persist();
  }

  unregisterWorker(workerKey: string): void {
    if (!this.state.activeWorkers[workerKey]) return;
    delete this.state.activeWorkers[workerKey];
    this.persist();
  }

  /**
   * Removes this run's live-state file after verifying `runId` ownership so sibling runs are never touched.
   */
  finalize(): void {
    this.disposed = true;
    try {
      if (!fs.existsSync(this.filePath)) return;
      const onDisk = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<LiveRunState>;
      if (onDisk?.runId === this.state.runId) {
        fs.unlinkSync(this.filePath);
      }
    } catch {
      // Ignore cleanup errors
    }
  }
}

/**
 * Classifies whether a persisted live-run file is stale (same-host dead PID or exceeded max timeout + grace TTL).
 */
export function evaluateLiveRunStaleness(
  state: LiveRunState,
  nowMs = Date.now(),
): { stale: boolean; reason?: string } {
  if (isSameHostPidDead(state.pid, state.host)) {
    return { stale: true, reason: `owner PID ${state.pid} is no longer alive` };
  }
  const updatedMs = Date.parse(state.updatedAt);
  const workerTimeouts = Object.values(state.activeWorkers ?? {}).map((w) => w.timeoutMs || 0);
  const maxTimeoutMs = workerTimeouts.length > 0 ? Math.max(...workerTimeouts) : 300_000;
  const ttlMs = Math.max(60_000, maxTimeoutMs + DEFAULT_STALE_GRACE_MS);
  if (!Number.isFinite(updatedMs) || nowMs - updatedMs > ttlMs) {
    return {
      stale: true,
      reason: `no update for ${Math.round((nowMs - (Number.isFinite(updatedMs) ? updatedMs : 0)) / 1000)}s (TTL ${Math.round(ttlMs / 1000)}s)`,
    };
  }
  return { stale: false };
}

/**
 * Reads all live runs for a repository from `<resolveRepoStateDir(rootDir)>/live/*.json`.
 * By default filters out stale/dead runs (and optionally prunes dead-PID files).
 */
export function readLiveRuns(
  rootDir: string,
  opts?: { includeStale?: boolean; pruneDead?: boolean; nowMs?: number },
): LiveRunSnapshot[] {
  const dir = liveStateDir(rootDir);
  if (!fs.existsSync(dir)) return [];
  const nowMs = opts?.nowMs ?? Date.now();
  const out: LiveRunSnapshot[] = [];

  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const full = path.join(dir, file);
    try {
      const parsed = JSON.parse(fs.readFileSync(full, "utf8")) as LiveRunState;
      if (!parsed || typeof parsed.runId !== "string" || typeof parsed.pid !== "number") continue;
      const { folder: _, ...shown } = parsed; // Only to find it again
      const check = evaluateLiveRunStaleness(parsed, nowMs);
      if (check.stale && opts?.pruneDead && isSameHostPidDead(parsed.pid, parsed.host)) {
        try {
          fs.unlinkSync(full);
        } catch {
          // Ignore prune failure
        }
      }
      if (!check.stale || opts?.includeStale) {
        out.push({
          ...shown,
          stale: check.stale,
          ...(check.reason ? { staleReason: check.reason } : {}),
        });
      }
    } catch {
      // Ignore malformed/in-flight file
    }
  }
  return out;
}

const isHere = (run: LiveRunState): boolean => run.host === os.hostname();
const cancelMark = (rootDir: string, pid: number) => path.join(liveStateDir(rootDir), `cancelled-${pid}`);

/** The runs started in this folder whose process is gone. A run that ends by itself removes its file, also after an error. */
export function listDeadRuns(rootDir: string): LiveRunState[] {
  const dir = liveStateDir(rootDir);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().flatMap((file) => {
    try {
      const run = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as LiveRunState;
      if (typeof run?.runId !== "string" || !Number.isInteger(run.pid) || !isHere(run) || !isSameHostPidDead(run.pid, run.host)) return [];
      // Worktrees of a repository share this folder, but each keeps its own records. Old versions did not say where they ran
      const isOurs = run.folder === undefined || run.folder === folderId(rootDir);
      return isOurs && !fs.existsSync(cancelMark(rootDir, run.pid)) ? [run] : [];
    } catch {
      return [];
    }
  });
}

export function dropDeadRun(rootDir: string, run: Pick<LiveRunState, "runId">): void {
  fs.rmSync(liveStatePath(rootDir, run.runId), { force: true });
}

/** Call it before a person's cancel ends the process: nobody may take that for an accident. */
export function markCancelled(rootDir: string, pid: number): void {
  try {
    fs.mkdirSync(liveStateDir(rootDir), { recursive: true });
    fs.writeFileSync(cancelMark(rootDir, pid), "");
  } catch {
    // Cancelling matters more
  }
}

/** Call it after a cancelled process has ended. */
export function forgetCancelled(rootDir: string, pid: number): void {
  try {
    for (const run of readLiveRuns(rootDir, { includeStale: true })) if (run.pid === pid && isHere(run)) dropDeadRun(rootDir, run);
    fs.rmSync(cancelMark(rootDir, pid), { force: true });
  } catch {
    // The mark stays, so it is still no accident
  }
}
