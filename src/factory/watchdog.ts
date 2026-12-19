import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type WatchdogTimeoutKind = "silence" | "wall";

export interface WatchedSubprocessOptions {
  cwd: string;
  timeoutMs: number;
  label: string;
  env?: Record<string, string | undefined>;
  /** Opt-in activity-aware silence timeout in ms (0 or omitted disables silence kills while keeping SIGKILL + bounded drain). */
  silenceTimeoutMs?: number;
  /** Grace window in ms between SIGTERM and SIGKILL escalation (default: 3000ms). */
  killGraceMs?: number;
  /** Bounded post-exit pipe drain timeout in ms on timeout/kill so orphaned grandchildren cannot hang the parent (default: 250ms). */
  drainTimeoutMs?: number;
  /** Maximum buffered characters per stream (stdout/stderr) to prevent OOM (default: 8 MiB). */
  maxOutputChars?: number;
  /** Directory to store ephemeral heartbeat files (defaults to os.tmpdir()). */
  heartbeatDir?: string;
  /** Optional heartbeat log interval in ms for stderr progress indicator (default: 15000ms; 0 disables). */
  progressIntervalMs?: number;
  /** Poll interval in ms for SDD_ACTIVITY_FILE mtime checks when silenceTimeoutMs > 0. */
  pollIntervalMs?: number;
  /** Optional throttled callback invoked whenever real stdout/stderr/SDD_ACTIVITY_FILE activity is observed (IMP-018). */
  onActivity?: (snap: { lastActivityEpochMs: number; elapsedMs: number }) => void;
  /** Minimum interval in ms between `onActivity` callback invocations (default: 1500ms). */
  activityCallbackIntervalMs?: number;
}

export interface WatchedSubprocessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  timeoutKind?: WatchdogTimeoutKind;
  lastActivityAgoMs: number;
}

let heartbeatSeq = 0;

/**
 * Streams a ReadableStream<Uint8Array> incrementally, invoking `onActivity()` on every chunk
 * and capping retained text to `maxChars` (retaining the tail when truncated so trailing JSON
 * verdicts / CLI envelopes remain parseable).
 */
async function readStreamWithActivity(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  maxChars: number,
  onActivity: () => void,
): Promise<string> {
  if (!stream || typeof stream === "number") return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let acc = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        onActivity();
        const chunk = decoder.decode(value, { stream: true });
        if (chunk.length > 0) {
          acc += chunk;
          if (acc.length > maxChars) {
            acc = acc.slice(acc.length - maxChars);
          }
        }
      }
    }
    const trailing = decoder.decode();
    if (trailing.length > 0) {
      acc += trailing;
      if (acc.length > maxChars) {
        acc = acc.slice(acc.length - maxChars);
      }
    }
  } catch {
    // Stream aborted or closed after process kill
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors
    }
  }
  return acc;
}

function safeStatMtimeMs(filePath: string): number {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Formats a concise, standardized timeout diagnostic message distinguishing
 * `[silence_timeout]` (hung worker) from `[wall_timeout]` (active worker exceeding hard wall cap).
 */
export function formatWatchdogTimeoutError(
  driverLabel: string,
  res: Pick<WatchedSubprocessResult, "timeoutKind" | "lastActivityAgoMs" | "durationMs">,
  timeoutMs: number,
  silenceTimeoutMs?: number,
): string {
  const agoSec = Math.round(res.lastActivityAgoMs / 1000);
  if (res.timeoutKind === "silence") {
    const capSec = Math.round((silenceTimeoutMs ?? res.lastActivityAgoMs) / 1000);
    return `[silence_timeout] ${driverLabel} produced no activity for ${agoSec}s (limit ${capSec}s; elapsed ${Math.round(res.durationMs / 1000)}s)`;
  }
  return `[wall_timeout] ${driverLabel} timed out after ${Math.round(timeoutMs / 1000)}s (last activity ${agoSec}s ago)`;
}

/**
 * Runs a child process with:
 *  1. Incremental streaming stdout/stderr capture (updating `lastActivityMs` on every chunk)
 *  2. Ephemeral `SDD_ACTIVITY_FILE` heartbeat probe (touched by PreToolUse hooks or child tools)
 *  3. Dual timeouts: opt-in `silenceTimeoutMs` (`timeoutKind: "silence"`) + hard `timeoutMs` (`timeoutKind: "wall"`)
 *  4. SIGTERM -> `killGraceMs` -> SIGKILL escalation + bounded post-exit pipe drain
 */
export async function runWatchedSubprocess(
  args: string[],
  options: WatchedSubprocessOptions,
): Promise<WatchedSubprocessResult> {
  const start = performance.now();
  const silenceTimeoutMs =
    typeof options.silenceTimeoutMs === "number" && options.silenceTimeoutMs > 0
      ? options.silenceTimeoutMs
      : 0;
  const killGraceMs = Math.max(25, options.killGraceMs ?? 3_000);
  const drainTimeoutMs = Math.max(25, options.drainTimeoutMs ?? 250);
  const maxOutputChars = Math.max(4_096, options.maxOutputChars ?? 8 * 1024 * 1024);
  const progressIntervalMs = options.progressIntervalMs ?? 15_000;

  // Allocate ephemeral heartbeat file path for SDD_ACTIVITY_FILE
  const hbBaseDir = options.heartbeatDir ?? path.join(os.tmpdir(), "sdd-heartbeats");
  let heartbeatFile = "";
  let initialHbMtime = 0;
  try {
    fs.mkdirSync(hbBaseDir, { recursive: true });
    heartbeatSeq++;
    heartbeatFile = path.join(hbBaseDir, `hb-${process.pid}-${Date.now()}-${heartbeatSeq}.hb`);
    fs.writeFileSync(heartbeatFile, "", "utf8");
    initialHbMtime = safeStatMtimeMs(heartbeatFile);
  } catch {
    heartbeatFile = "";
  }

  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    ...(options.env ?? {}),
    ...(heartbeatFile ? { SDD_ACTIVITY_FILE: heartbeatFile } : {}),
  };

  let lastActivityMs = start;
  let lastSeenHbMtime = initialHbMtime;
  let lastCallbackMs = 0;
  const callbackIntervalMs = Math.max(50, options.activityCallbackIntervalMs ?? 1_500);
  const markActivity = () => {
    const nowPerf = performance.now();
    lastActivityMs = nowPerf;
    if (options.onActivity && nowPerf - lastCallbackMs >= callbackIntervalMs) {
      lastCallbackMs = nowPerf;
      try {
        options.onActivity({
          lastActivityEpochMs: Date.now(),
          elapsedMs: Math.round(nowPerf - start),
        });
      } catch {
        // Never allow telemetry callback errors to interrupt worker supervision
      }
    }
  };

  const proc = Bun.spawn(args, {
    cwd: options.cwd,
    env: childEnv,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  let timeoutKind: WatchdogTimeoutKind | undefined;
  let killEscalation: ReturnType<typeof setTimeout> | undefined;
  let terminated = false;

  const triggerTerminate = (kind: WatchdogTimeoutKind) => {
    if (terminated) return;
    terminated = true;
    timedOut = true;
    timeoutKind = kind;
    try {
      proc.kill("SIGTERM");
    } catch {
      // Already exited
    }
    killEscalation = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Already exited
      }
    }, killGraceMs);
  };

  const stdoutPromise = readStreamWithActivity(proc.stdout, maxOutputChars, markActivity);
  const stderrPromise = readStreamWithActivity(proc.stderr, maxOutputChars, markActivity);

  const progressTimer =
    progressIntervalMs > 0
      ? setInterval(() => {
          const secs = Math.round((performance.now() - start) / 1000);
          process.stderr.write(`  ... still running ${options.label} (${secs}s elapsed)\n`);
        }, progressIntervalMs)
      : undefined;

  const wallTimer = setTimeout(() => {
    triggerTerminate("wall");
  }, options.timeoutMs);

  let silencePoller: ReturnType<typeof setInterval> | undefined;
  if (silenceTimeoutMs > 0 || options.onActivity) {
    const pollMs =
      options.pollIntervalMs ??
      (silenceTimeoutMs > 0
        ? Math.min(1_000, Math.max(40, Math.floor(silenceTimeoutMs / 4)))
        : Math.min(1_500, callbackIntervalMs));
    silencePoller = setInterval(() => {
      if (terminated) return;
      if (heartbeatFile) {
        const curMtime = safeStatMtimeMs(heartbeatFile);
        if (curMtime > lastSeenHbMtime) {
          lastSeenHbMtime = curMtime;
          markActivity();
        }
      }
      if (silenceTimeoutMs > 0 && performance.now() - lastActivityMs >= silenceTimeoutMs) {
        triggerTerminate("silence");
      }
    }, pollMs);
  }

  try {
    const exitCode = await proc.exited;
    // Bound post-exit pipe drain so orphaned grandchildren holding stdout/stderr FDs cannot hang the parent
    const effectiveDrainMs = timedOut ? drainTimeoutMs : Math.max(drainTimeoutMs, 1_500);
    const drainGuard = () => new Promise<string>((resolve) => setTimeout(() => resolve(""), effectiveDrainMs));
    const [stdout, stderr] = await Promise.all([
      Promise.race([stdoutPromise, drainGuard()]),
      Promise.race([stderrPromise, drainGuard()]),
    ]);
    const end = performance.now();
    return {
      exitCode: timedOut ? 124 : exitCode,
      stdout: stdout.trim(),
      stderr: stderr.trim(),
      durationMs: Math.round(end - start),
      timedOut,
      timeoutKind,
      lastActivityAgoMs: Math.max(0, Math.round(end - lastActivityMs)),
    };
  } finally {
    clearTimeout(wallTimer);
    if (killEscalation) clearTimeout(killEscalation);
    if (progressTimer) clearInterval(progressTimer);
    if (silencePoller) clearInterval(silencePoller);
    if (heartbeatFile) {
      try {
        if (fs.existsSync(heartbeatFile)) fs.unlinkSync(heartbeatFile);
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}
