import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type WatchdogTimeoutKind = "silence" | "wall";

/** Gets all of stdout as it arrives. `end` is only called when nothing of it is missing. */
export interface StdoutSink {
  write: (text: string) => void;
  end: () => void;
}

export interface WatchedSubprocessOptions {
  cwd: string;
  timeoutMs: number;
  label: string;
  env?: Record<string, string | undefined>;
  /**
   * When true (default), builds a minimal allowlisted subprocess environment instead of
   * leaking unrelated host secrets (`AWS_*`, `DATABASE_URL`, etc.) from `process.env`.
   * Set `minimalEnv: false` only when full host environment inheritance is explicitly required.
   */
  minimalEnv?: boolean;
  /** Additional ambient `process.env` variable names explicitly forwarded when `minimalEnv` is active. */
  passEnv?: string[];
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
  /** Called with every complete line of stdout as it arrives, also when the process is stopped later. */
  onStdoutLine?: (line: string) => void;
  /** Another reader of stdout. Whatever it throws changes nothing. */
  stdoutSink?: StdoutSink;
  /** Minimum interval in ms between `onActivity` callback invocations (default: 1500ms). */
  activityCallbackIntervalMs?: number;
  /** Optional callback invoked immediately after spawn with child PID. */
  onSpawn?: (pid: number) => void;
  /**
   * Watches this instead of starting `args`: a command on another computer (`remote-node.ts`). It has no process group here, so
   * only its own `kill` is used.
   */
  child?: WatchedChild;
  /** Optional cleanup hook invoked on timeout/termination (e.g., `docker rm -f <cid>`). */
  onTerminate?: () => void;
}

export interface WatchedChild {
  pid: number;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill: (signal?: string) => void;
}

const SAFE_WORKER_EXACT_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "COLORTERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "BUN_INSTALL",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "CI",
  "NO_COLOR",
  "FORCE_COLOR",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  // Explicit LLM / agent provider credentials & runtime controls
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "CODEX_HOME",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_CLOUD_PROJECT",
  "OPENHANDS_API_KEY",
  "OPENHANDS_BASE_URL",
  "OPENHANDS_SERVER_URL",
]);

const SAFE_WORKER_ENV_PREFIXES = ["SDD_", "CLAUDE_", "CODEX_", "ANTIGRAVITY_", "OPENHANDS_"];
const BLOCKED_PREFIX_SECRET_RE = /(?:^|_)(?:WEBHOOK|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY)(?:_|$)/i;

/**
 * Builds an allowlisted worker subprocess environment so unrelated host secrets
 * (`AWS_SECRET_ACCESS_KEY`, `DATABASE_URL`, `STRIPE_SECRET_KEY`, `GH_TOKEN`, `SDD_WEBHOOK_SECRET`, etc.)
 * are never inherited automatically by spawned agent CLI workers.
 */
export function buildWorkerSubprocessEnv(
  explicitOverrides?: Record<string, string | undefined>,
  passEnv: string[] = [],
  sourceEnv: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const allowedExtra = new Set(passEnv.map((k) => k.trim()).filter(Boolean));
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (
      SAFE_WORKER_EXACT_ENV_KEYS.has(k) ||
      allowedExtra.has(k) ||
      (SAFE_WORKER_ENV_PREFIXES.some((p) => k.startsWith(p)) && !BLOCKED_PREFIX_SECRET_RE.test(k))
    ) {
      out[k] = v;
    }
  }
  if (explicitOverrides) {
    for (const [k, v] of Object.entries(explicitOverrides)) {
      if (v === undefined) {
        delete out[k];
      } else {
        out[k] = v;
      }
    }
  }
  return out;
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
  onLine?: (line: string) => void,
  sink?: StdoutSink,
): Promise<string> {
  const tellSink = (tell: (sink: StdoutSink) => void) => {
    try {
      if (sink) tell(sink);
    } catch {
      sink = undefined;
    }
  };
  if (!stream || typeof stream === "number") return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let acc = "";
  let line = "";
  const passLines = (chunk: string) => {
    if (!onLine) return;
    const parts = (line + chunk).split("\n");
    line = parts.pop() ?? "";
    for (const part of parts) onLine(part);
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        onActivity();
        const chunk = decoder.decode(value, { stream: true });
        if (chunk.length > 0) {
          tellSink((s) => s.write(chunk));
          passLines(chunk);
          acc += chunk;
          if (acc.length > maxChars) {
            acc = acc.slice(acc.length - maxChars);
          }
        }
      }
    }
    const trailing = decoder.decode();
    if (trailing.length > 0) tellSink((s) => s.write(trailing));
    tellSink((s) => s.end());
    if (trailing.length > 0) {
      passLines(trailing);
      acc += trailing;
      if (acc.length > maxChars) {
        acc = acc.slice(acc.length - maxChars);
      }
    }
  } catch {
    // Stream aborted or closed after process kill
  } finally {
    if (line) onLine?.(line);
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

  const useMinimalEnv = options.minimalEnv !== false;
  const childEnv: Record<string, string | undefined> = useMinimalEnv
    ? buildWorkerSubprocessEnv(
        {
          ...(options.env ?? {}),
          ...(heartbeatFile ? { SDD_ACTIVITY_FILE: heartbeatFile } : {}),
        },
        options.passEnv ?? [],
      )
    : {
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

  const proc = options.child ?? Bun.spawn(args, {
    cwd: options.cwd,
    env: childEnv,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    ...(process.platform !== "win32" ? { detached: true } : {}),
  });
  if (typeof proc.pid === "number") {
    try {
      options.onSpawn?.(proc.pid);
    } catch {
      // Ignore spawn callback errors
    }
  }

  let timedOut = false;
  let timeoutKind: WatchdogTimeoutKind | undefined;
  let killEscalation: ReturnType<typeof setTimeout> | undefined;
  let terminated = false;

  const signalProcessTree = (sig: "SIGTERM" | "SIGKILL") => {
    if (!options.child && process.platform !== "win32" && typeof proc.pid === "number" && proc.pid > 1) {
      try {
        process.kill(-proc.pid, sig);
      } catch {
        // Not a separate process group leader; fall back to direct child signal
      }
    }
    try {
      proc.kill(sig);
    } catch {
      // Already exited
    }
  };

  const triggerTerminate = (kind: WatchdogTimeoutKind) => {
    if (terminated) return;
    terminated = true;
    timedOut = true;
    timeoutKind = kind;
    signalProcessTree("SIGTERM");
    try {
      options.onTerminate?.();
    } catch {
      // Ignore terminate hook errors
    }
    killEscalation = setTimeout(() => {
      signalProcessTree("SIGKILL");
    }, killGraceMs);
  };

  const stdoutPromise = readStreamWithActivity(proc.stdout, maxOutputChars, markActivity, options.onStdoutLine, options.stdoutSink);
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
