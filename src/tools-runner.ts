import fs from "node:fs";
import path from "node:path";

export interface ToolsCapabilityEntry {
  kind: string;
  description?: string;
  stages?: string[];
  command?: string;
  read_only?: boolean;
  required?: boolean;
  /** Files and folders it writes that git ignores, and that `sdd pipeline` keeps on the run's branch all the same. */
  outputs?: string[];
}

export interface ToolsManifest {
  version?: string;
  capabilities?: Record<string, ToolsCapabilityEntry>;
}

export interface ToolCapabilityRunResult {
  ran: boolean;
  ok: boolean;
  exitCode: number;
  command: string;
  durationMs: number;
  outputTail: string;
  missingBinary: boolean;
  timedOut: boolean;
  skippedReason?: string;
}

/**
 * Shell-aware command tokenizer supporting single quotes, double quotes, and backslash escapes.
 * Avoids invoking `/bin/sh -c` for simple commands while preserving quoted arguments cleanly.
 */
export function parseCommandArgs(command: string): string[] {
  const args: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaping = false;
  let tokenStarted = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaping) {
      cur += ch;
      escaping = false;
      tokenStarted = true;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaping = true;
      tokenStarted = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      tokenStarted = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      tokenStarted = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (tokenStarted) {
        args.push(cur);
        cur = "";
        tokenStarted = false;
      }
      continue;
    }
    cur += ch;
    tokenStarted = true;
  }
  if (tokenStarted) args.push(cur);
  return args;
}

function hasUnquotedShellOperators(command: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaping = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaping) {
      escaping = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaping = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && "|&;<>`$()".includes(ch)) {
      return true;
    }
  }
  return false;
}

export function loadToolsManifest(rootDir: string): ToolsManifest | null {
  const full = path.join(path.resolve(rootDir), ".sdd/tools.yaml");
  if (!fs.existsSync(full)) return null;
  try {
    return (Bun.YAML.parse(fs.readFileSync(full, "utf8")) as ToolsManifest) ?? null;
  } catch {
    return null;
  }
}

/** The command of a capability in `.sdd/tools.yaml`, or why it does not run in this stage. */
export function findToolCommand(rootDir: string, capabilityId: string, stage?: string): { command: string; skippedReason?: string } {
  const manifest = loadToolsManifest(rootDir);
  if (!manifest) return { command: "", skippedReason: ".sdd/tools.yaml is missing or cannot be read" };
  const cap = manifest.capabilities?.[capabilityId];
  if (!cap) return { command: "", skippedReason: `'${capabilityId}' is missing in .sdd/tools.yaml` };
  if (cap.kind !== "cli" && cap.kind !== "script") return { command: "", skippedReason: `'${capabilityId}' in .sdd/tools.yaml is of kind '${cap.kind}', not a command` };
  const command = (cap.command ?? "").trim();
  if (parseCommandArgs(command).length === 0) return { command, skippedReason: `'${capabilityId}' has no command in .sdd/tools.yaml` };
  if (stage && cap.stages?.length && !cap.stages.includes(stage)) return { command, skippedReason: `'${capabilityId}' in .sdd/tools.yaml does not run in the stage '${stage}'` };
  return { command };
}

/**
 * Executes a declared CLI/script capability from `.sdd/tools.yaml` (e.g. `test_runner`) with
 * proper quoted-argument parsing, bounded timeout termination, and ENOENT/exit-127 classification (IMP-005).
 */
export async function runToolCapability(
  rootDir: string,
  capabilityId: string,
  opts?: { stage?: string; timeoutMs?: number; /** Left out: the environment of this program. */ env?: Record<string, string> },
): Promise<ToolCapabilityRunResult> {
  const resolvedRoot = path.resolve(rootDir);
  const { command, skippedReason } = findToolCommand(resolvedRoot, capabilityId, opts?.stage);
  if (skippedReason) {
    return { ran: false, ok: true, exitCode: 0, command, durationMs: 0, outputTail: "", missingBinary: false, timedOut: false, skippedReason };
  }

  const timeoutMs = Math.max(500, opts?.timeoutMs ?? 180_000);
  const needsShell = hasUnquotedShellOperators(command);
  const argv = needsShell
    ? process.platform === "win32"
      ? ["cmd", "/c", command]
      : ["sh", "-c", command]
    : parseCommandArgs(command);

  const start = performance.now();
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, {
      cwd: resolvedRoot,
      env: opts?.env ?? process.env, // explicit, so that a PATH changed at runtime (`sdd` itself) is honoured
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isMissing = /ENOENT|not found|No such file|Executable not found/i.test(msg);
    return {
      ran: true,
      ok: false,
      exitCode: 127,
      command,
      durationMs: Math.round(performance.now() - start),
      outputTail: msg.slice(-1500),
      missingBinary: isMissing,
      timedOut: false,
    };
  }

  let timedOut = false;
  let killEscalation: ReturnType<typeof setTimeout> | undefined;
  const stdoutPromise = new Response(proc.stdout as ReadableStream).text().catch(() => "");
  const stderrPromise = new Response(proc.stderr as ReadableStream).text().catch(() => "");

  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGTERM");
    } catch {
      // already exited
    }
    killEscalation = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already exited
      }
    }, 150);
  }, timeoutMs);

  try {
    const exitCode = await proc.exited;
    // Bound pipe reads briefly after process exit so orphaned grandchildren holding FDs cannot hang
    const drainLimit = new Promise<string>((resolve) => setTimeout(() => resolve(""), timedOut ? 200 : 2000));
    const [stdout, stderr] = await Promise.all([
      Promise.race([stdoutPromise, drainLimit]),
      Promise.race([stderrPromise, drainLimit]),
    ]);
    const combined = `${stdout}\n${stderr}`.trim();
    const tail = combined.length > 1500 ? combined.slice(-1500) : combined;
    const missingBinary =
      exitCode === 127 ||
      /command not found|not recognized as an internal or external command|ENOENT/i.test(stderr);
    const effectiveExit = timedOut ? 124 : exitCode;

    return {
      ran: true,
      ok: !timedOut && effectiveExit === 0,
      exitCode: effectiveExit,
      command,
      durationMs: Math.round(performance.now() - start),
      outputTail: timedOut ? `Timed out after ${timeoutMs}ms\n${tail}`.trim() : tail,
      missingBinary: !timedOut && missingBinary,
      timedOut,
    };
  } finally {
    clearTimeout(timer);
    if (killEscalation) clearTimeout(killEscalation);
  }
}

export interface AllowlistedArgvRunResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  missingBinary: boolean;
  envKeysUsed: string[];
}

const BASE_ALLOWLISTED_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ", "USER"];

/**
 * Builds a strictly allowlisted environment (no ambient API keys, tokens, or `.env` secrets)
 * for independent verification runs.
 */
export function buildAllowlistedVerificationEnv(opts?: {
  allowEnv?: string[];
  envValues?: Record<string, string>;
  sourceEnv?: Record<string, string | undefined>;
}): { env: Record<string, string>; keysUsed: string[] } {
  const source = opts?.sourceEnv ?? process.env;
  const env: Record<string, string> = {};
  const allowed = new Set([...BASE_ALLOWLISTED_ENV_KEYS, ...(opts?.allowEnv ?? []).map((k) => k.trim()).filter(Boolean)]);
  for (const key of allowed) {
    const val = source[key];
    if (typeof val === "string") env[key] = val;
  }
  for (const [k, v] of Object.entries(opts?.envValues ?? {})) {
    env[k] = v;
  }
  return { env, keysUsed: Object.keys(env).sort() };
}

/**
 * Executes an explicit argv command directly (without a shell so piped exit codes can never mask failures)
 * using a strictly allowlisted environment and returning untruncated stdout/stderr.
 */
export async function runArgvAllowlisted(
  cwd: string,
  argv: string[],
  opts?: {
    allowEnv?: string[];
    envValues?: Record<string, string>;
    timeoutMs?: number;
    sourceEnv?: Record<string, string | undefined>;
  },
): Promise<AllowlistedArgvRunResult> {
  const resolvedCwd = path.resolve(cwd);
  if (argv.length === 0) {
    return {
      ok: false,
      exitCode: 127,
      stdout: "",
      stderr: "Verification command argv is empty.",
      durationMs: 0,
      timedOut: false,
      missingBinary: true,
      envKeysUsed: [],
    };
  }
  const { env, keysUsed } = buildAllowlistedVerificationEnv(opts);
  const timeoutMs = Math.max(500, opts?.timeoutMs ?? 180_000);
  const start = performance.now();

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, {
      cwd: resolvedCwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      exitCode: 127,
      stdout: "",
      stderr: msg,
      durationMs: Math.round(performance.now() - start),
      timedOut: false,
      missingBinary: /ENOENT|not found|No such file|Executable not found/i.test(msg),
      envKeysUsed: keysUsed,
    };
  }

  let timedOut = false;
  let killEscalation: ReturnType<typeof setTimeout> | undefined;
  const stdoutPromise = new Response(proc.stdout as ReadableStream).text().catch(() => "");
  const stderrPromise = new Response(proc.stderr as ReadableStream).text().catch(() => "");

  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    killEscalation = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 300);
  }, timeoutMs);

  try {
    const exitCode = await proc.exited;
    const drainLimit = new Promise<string>((resolve) => setTimeout(() => resolve(""), timedOut ? 200 : 2000));
    const [stdout, stderr] = await Promise.all([
      Promise.race([stdoutPromise, drainLimit]),
      Promise.race([stderrPromise, drainLimit]),
    ]);
    const effectiveExit = timedOut ? 124 : exitCode;
    const missingBinary =
      effectiveExit === 127 ||
      /command not found|not recognized as an internal or external command|ENOENT/i.test(stderr);
    return {
      ok: !timedOut && effectiveExit === 0,
      exitCode: effectiveExit,
      stdout,
      stderr,
      durationMs: Math.round(performance.now() - start),
      timedOut,
      missingBinary: !timedOut && missingBinary,
      envKeysUsed: keysUsed,
    };
  } finally {
    clearTimeout(timer);
    if (killEscalation) clearTimeout(killEscalation);
  }
}
