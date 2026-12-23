import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync, resolveRepoStateDir } from "./concurrency.ts";
import { forgetCancelled, markCancelled } from "./live-state.ts";
import { buildWorkerSubprocessEnv } from "./watchdog.ts";

export interface SupervisedRunRecord {
  runId: string;
  projectId: string;
  projectRoot: string;
  initiativeId?: string;
  command: "run" | "resume";
  preset?: string;
  pid: number;
  status: "running" | "completed" | "failed" | "cancelled";
  startedAt: string;
  finishedAt?: string;
  exitCode?: number;
  actor: string;
}

const MAX_SUPERVISED_RECORDS = 30;
const ALLOWED_PRESETS = new Set(["safe", "balanced", "fast", "autonomous", "draft", "investigate", "autopilot"]);

function runsRegistryPath(workspaceRoot: string): string {
  return path.join(resolveRepoStateDir(workspaceRoot), "ui-runs.json");
}

function pauseFlagPath(projectRoot: string, initiativeId?: string): string {
  const safeInit = initiativeId ? initiativeId.replace(/[^a-zA-Z0-9._-]/g, "-") : "default";
  return path.join(resolveRepoStateDir(projectRoot), `pause-${safeInit}.flag`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function requestPauseFactoryRun(projectRoot: string, initiativeId?: string, actor = "ui"): string {
  const flag = pauseFlagPath(projectRoot, initiativeId);
  fs.mkdirSync(path.dirname(flag), { recursive: true });
  atomicWriteFileSync(flag, JSON.stringify({ requestedAt: new Date().toISOString(), actor }) + "\n");
  return flag;
}

export function clearPauseFlag(projectRoot: string, initiativeId?: string): void {
  const flag = pauseFlagPath(projectRoot, initiativeId);
  if (fs.existsSync(flag)) {
    try {
      fs.unlinkSync(flag);
    } catch {
      // ignore
    }
  }
}

export function isPauseRequested(projectRoot: string, initiativeId?: string): boolean {
  return fs.existsSync(pauseFlagPath(projectRoot, initiativeId)) || fs.existsSync(pauseFlagPath(projectRoot));
}

function readRegistryRaw(workspaceRoot: string): SupervisedRunRecord[] {
  const file = runsRegistryPath(workspaceRoot);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(parsed) ? (parsed as SupervisedRunRecord[]) : [];
  } catch {
    return [];
  }
}

function writeRegistry(workspaceRoot: string, records: SupervisedRunRecord[]): void {
  const file = runsRegistryPath(workspaceRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFileSync(file, JSON.stringify(records.slice(-MAX_SUPERVISED_RECORDS), null, 2) + "\n");
}

/**
 * Lists supervised UI-triggered Factory runs, reconciling any dead PIDs cleanly.
 */
export function listSupervisedRuns(workspaceRoot: string): SupervisedRunRecord[] {
  const records = readRegistryRaw(workspaceRoot);
  let mutated = false;
  for (const r of records) {
    if (r.status === "running" && !isPidAlive(r.pid)) {
      r.status = "completed";
      r.finishedAt = r.finishedAt ?? new Date().toISOString();
      mutated = true;
    }
  }
  if (mutated) writeRegistry(workspaceRoot, records);
  return records;
}

/**
 * Spawns one detached, minimally-env'd Factory `run` or `resume` subprocess for an allowlisted
 * workspace project & initiative, recording its PID in `.sdd/state/ui-runs.json`.
 */
export function startSupervisedFactoryRun(opts: {
  workspaceRoot: string;
  projectId: string;
  projectRoot: string;
  initiativeId?: string;
  command: "run" | "resume";
  preset?: string;
  maxCostUsd?: number;
  actor: string;
  /** Optional override for tests (never set from HTTP). */
  spawnOverride?: (args: string[], cwd: string) => { pid: number; exited: Promise<number> };
}): SupervisedRunRecord {
  const existing = listSupervisedRuns(opts.workspaceRoot);
  const alreadyRunning = existing.find(
    (r) =>
      r.status === "running" &&
      r.projectId === opts.projectId &&
      (r.initiativeId ?? "") === (opts.initiativeId ?? ""),
  );
  if (alreadyRunning) {
    throw new Error(
      `Run '${alreadyRunning.runId}' (pid=${alreadyRunning.pid}) is already running for ${opts.projectId}${opts.initiativeId ? `/${opts.initiativeId}` : ""}.`,
    );
  }

  if (opts.preset && !ALLOWED_PRESETS.has(opts.preset)) {
    throw new Error(`Unsupported preset '${opts.preset}'.`);
  }

  clearPauseFlag(opts.projectRoot, opts.initiativeId);

  const runId = `ui-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  const cliPath = path.resolve(import.meta.dir, "../cli.ts");
  const args = [process.execPath, cliPath, "factory", opts.command, "--dir", opts.projectRoot];
  if (opts.initiativeId) args.push("--initiative", opts.initiativeId);
  if (opts.preset) args.push("--preset", opts.preset);
  if (typeof opts.maxCostUsd === "number" && Number.isFinite(opts.maxCostUsd) && opts.maxCostUsd > 0) {
    args.push("--max-cost", String(Math.min(500, opts.maxCostUsd)));
  }

  let pid = 0;
  let exitedPromise: Promise<number>;
  if (opts.spawnOverride) {
    const spawned = opts.spawnOverride(args, opts.projectRoot);
    pid = spawned.pid;
    exitedPromise = spawned.exited;
  } else {
    const proc = Bun.spawn(args, {
      cwd: opts.projectRoot,
      env: buildWorkerSubprocessEnv(),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    pid = proc.pid;
    exitedPromise = proc.exited;
  }

  const record: SupervisedRunRecord = {
    runId,
    projectId: opts.projectId,
    projectRoot: opts.projectRoot,
    initiativeId: opts.initiativeId,
    command: opts.command,
    preset: opts.preset,
    pid,
    status: "running",
    startedAt: new Date().toISOString(),
    actor: opts.actor,
  };

  writeRegistry(opts.workspaceRoot, [...existing, record]);

  void exitedPromise.then((code) => {
    const cur = readRegistryRaw(opts.workspaceRoot);
    const hit = cur.find((r) => r.runId === runId);
    if (hit && hit.status === "running") {
      hit.status = code === 0 ? "completed" : "failed";
      hit.exitCode = code;
      hit.finishedAt = new Date().toISOString();
      writeRegistry(opts.workspaceRoot, cur);
    }
  });

  return record;
}

/**
 * Cancels a supervised Factory run via SIGTERM -> SIGKILL escalation (process group first, then direct PID).
 */
export async function cancelSupervisedFactoryRun(
  workspaceRoot: string,
  runId: string,
  killGraceMs = 1_500,
): Promise<{ cancelled: boolean; record?: SupervisedRunRecord }> {
  const records = listSupervisedRuns(workspaceRoot);
  const hit = records.find((r) => r.runId === runId);
  if (!hit) return { cancelled: false };

  const sendSignal = (sig: "SIGTERM" | "SIGKILL") => {
    if (process.platform !== "win32" && hit.pid > 1) {
      try {
        process.kill(-hit.pid, sig);
      } catch {
        // Not a group leader; fall through to direct PID
      }
    }
    try {
      process.kill(hit.pid, sig);
    } catch {
      // Already exited
    }
  };

  if (hit.status === "running" && isPidAlive(hit.pid)) {
    markCancelled(hit.projectRoot, hit.pid);
    sendSignal("SIGTERM");
    const deadline = Date.now() + Math.max(50, killGraceMs);
    while (Date.now() < deadline && isPidAlive(hit.pid)) {
      await new Promise((r) => setTimeout(r, 40));
    }
    if (isPidAlive(hit.pid)) {
      sendSignal("SIGKILL");
      for (let i = 0; i < 50 && isPidAlive(hit.pid); i++) await new Promise((r) => setTimeout(r, 20));
    }
  }

  if (!isPidAlive(hit.pid)) forgetCancelled(hit.projectRoot, hit.pid);
  hit.status = "cancelled";
  hit.finishedAt = new Date().toISOString();
  writeRegistry(workspaceRoot, records);
  return { cancelled: true, record: hit };
}
