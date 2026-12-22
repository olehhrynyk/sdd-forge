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

/**
 * Executes a declared CLI/script capability from `.sdd/tools.yaml` (e.g. `test_runner`) with
 * proper quoted-argument parsing, bounded timeout termination, and ENOENT/exit-127 classification (IMP-005).
 */
export async function runToolCapability(
  rootDir: string,
  capabilityId: string,
  opts?: { stage?: string; timeoutMs?: number },
): Promise<ToolCapabilityRunResult> {
  const resolvedRoot = path.resolve(rootDir);
  const manifest = loadToolsManifest(resolvedRoot);
  if (!manifest) {
    return {
      ran: false,
      ok: true,
      exitCode: 0,
      command: "",
      durationMs: 0,
      outputTail: "",
      missingBinary: false,
      timedOut: false,
      skippedReason: ".sdd/tools.yaml not found",
    };
  }

  const cap = manifest.capabilities?.[capabilityId];
  if (!cap) {
    return {
      ran: false,
      ok: true,
      exitCode: 0,
      command: "",
      durationMs: 0,
      outputTail: "",
      missingBinary: false,
      timedOut: false,
      skippedReason: `capability '${capabilityId}' not declared`,
    };
  }

  if (cap.kind !== "cli" && cap.kind !== "script") {
    return {
      ran: false,
      ok: true,
      exitCode: 0,
      command: "",
      durationMs: 0,
      outputTail: "",
      missingBinary: false,
      timedOut: false,
      skippedReason: `capability '${capabilityId}' has non-CLI kind '${cap.kind}'`,
    };
  }

  const command = (cap.command ?? "").trim();
  if (!command) {
    return {
      ran: false,
      ok: true,
      exitCode: 0,
      command: "",
      durationMs: 0,
      outputTail: "",
      missingBinary: false,
      timedOut: false,
      skippedReason: `capability '${capabilityId}' has empty command`,
    };
  }

  if (opts?.stage && Array.isArray(cap.stages) && cap.stages.length > 0 && !cap.stages.includes(opts.stage)) {
    return {
      ran: false,
      ok: true,
      exitCode: 0,
      command,
      durationMs: 0,
      outputTail: "",
      missingBinary: false,
      timedOut: false,
      skippedReason: `capability '${capabilityId}' not bound to stage '${opts.stage}'`,
    };
  }

  const timeoutMs = Math.max(500, opts?.timeoutMs ?? 180_000);
  const needsShell = hasUnquotedShellOperators(command);
  const argv = needsShell
    ? process.platform === "win32"
      ? ["cmd", "/c", command]
      : ["sh", "-c", command]
    : parseCommandArgs(command);

  if (argv.length === 0) {
    return {
      ran: false,
      ok: true,
      exitCode: 0,
      command,
      durationMs: 0,
      outputTail: "",
      missingBinary: false,
      timedOut: false,
      skippedReason: "empty command argv",
    };
  }

  const start = performance.now();
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, {
      cwd: resolvedRoot,
      env: process.env, // explicit, so that a PATH changed at runtime (`sdd` itself) is honoured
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
