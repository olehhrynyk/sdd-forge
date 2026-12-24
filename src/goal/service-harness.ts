import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { RunError } from "../factory/problems.ts";
import type { ResourceGovernor } from "../factory/resource-governor.ts";
import type { ServiceHarnessSpec } from "./types.ts";

const HOST = "127.0.0.1";
const DEFAULT_READY_TIMEOUT_MS = 15_000;
const POLL_MS = 100;
/** One attempt to reach the service. A service that accepts a request and never answers must not use up all the time. */
const PROBE_TIMEOUT_MS = 2_000;
const TERM_GRACE_MS = 2_000;
const KILL_WAIT_MS = 2_000;
const LOG_TAIL_CHARS = 500;
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** The service never became ready, so nothing was run against it. */
export class ServiceHarnessError extends RunError {
  constructor(
    message: string,
    /** It still ran when the time was up. False: it ended or could not be started. */
    readonly timedOut: boolean,
  ) {
    super("check-failed", message);
  }
}

/** A port that nobody has now. Another program can take it before the service does; then the service fails to start. */
export function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, HOST, () => {
      const address = server.address();
      server.close((err) => {
        if (err) reject(err);
        else if (address === null || typeof address === "string") reject(new RunError("environment", "The system gave no free port."));
        else resolve(address.port);
      });
    });
  });
}

export const substitutePort = (value: string, port: number): string => value.replaceAll("${PORT}", String(port));

/** True also while those that were killed still wait to be collected: macOS says EPERM for them. */
function groupIsAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Nobody is left in it
  }
}

async function groupEnds(pid: number, withinMs: number): Promise<boolean> {
  const deadline = performance.now() + withinMs;
  while (groupIsAlive(pid)) {
    if (performance.now() >= deadline) return false;
    await Bun.sleep(20);
  }
  return true;
}

/**
 * Whether the port accepts a connection, and with `url` also whether it answers a GET with 2xx or 3xx. Not with `fetch` or
 * `node:http`: in Bun both go through the proxy of the environment, also to this computer. A redirect is not followed.
 */
function isReady(port: number, url: URL | null, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(url ? { host: url.hostname, port: Number(url.port || 80) } : { host: HOST, port });
    let head = "";
    const end = (ready: boolean) => {
      signal.removeEventListener("abort", abort);
      socket.destroy();
      resolve(ready);
    };
    const abort = () => end(false);
    signal.addEventListener("abort", abort, { once: true });
    socket.once("error", abort);
    socket.once("close", abort);
    socket.once("connect", () => {
      if (!url) return end(true);
      socket.write(`GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk) => {
      head += chunk.toString("latin1");
      if (head.includes("\n")) end(/^HTTP\/1\.[01] [23]\d\d\b/.test(head));
    });
  });
}

function logTail(logPath: string): string {
  try {
    const tail = fs.readFileSync(logPath, "utf8").trim().slice(-LOG_TAIL_CHARS);
    return tail ? ` The end of its log:\n${tail}` : " Its log is empty.";
  } catch {
    return "";
  }
}

/**
 * Runs `fn` while a service runs, and ends the service with everything it has started, however `fn` ends. The service gets a
 * process group of its own for that; only a process that leaves the group by itself (`setsid`) is not found again.
 */
export async function withServiceHarness<T>(
  opts: {
    spec: ServiceHarnessSpec;
    cwd: string;
    env: Record<string, string>;
    logPath: string;
    /** Asked before the service starts, and throws when the disk is too full for it. */
    governor?: Pick<ResourceGovernor, "assertDiskHeadroom">;
  },
  fn: (ctx: { port: number; readinessUrl: string | null; logPath: string }) => Promise<T>,
): Promise<T> {
  const { spec, cwd, logPath } = opts;
  opts.governor?.assertDiskHeadroom(cwd);
  const port = await allocateFreePort();
  const argv = spec.start_argv.map((arg) => substitutePort(arg, port));
  const readinessUrl = spec.readiness_url ? substitutePort(spec.readiness_url, port) : null;
  const env = {
    ...opts.env,
    ...Object.fromEntries(Object.entries(spec.env_values ?? {}).map(([name, value]) => [name, substitutePort(value, port)])),
    [spec.port_env ?? "PORT"]: String(port),
    SDD_SERVICE_PORT: String(port),
  };

  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = fs.openSync(logPath, "w", 0o600);
  let child: ChildProcess | undefined;
  /** Why it is gone. Set as soon as the service has ended. */
  let ended: string | null = null;
  /** Once nobody is left in the group its number can be given to somebody else, who must not be killed. */
  let groupIsGone = false;
  const whenEnded = new AbortController();

  // Ctrl-C reaches only the group of the terminal, and it ends this program without the `finally` below
  const onSignal = (signal: NodeJS.Signals) => {
    if (child?.pid && !groupIsGone) signalGroup(child.pid, "SIGKILL");
    for (const name of STOP_SIGNALS) process.off(name, onSignal);
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };

  try {
    for (const name of STOP_SIGNALS) process.on(name, onSignal);
    const end = (why: string) => {
      ended ??= why;
      groupIsGone = !child?.pid || !groupIsAlive(child.pid);
      whenEnded.abort();
    };
    try {
      child = spawn(argv[0], argv.slice(1), { cwd, env, detached: true, stdio: ["ignore", logFd, logFd] });
      child.once("error", (err) => end(`could not be started: ${err.message}`));
      child.once("exit", (code, signal) => end(`ended with ${signal ? `signal ${signal}` : `exit code ${code}`}`));
    } catch (err) {
      end(`could not be started: ${err instanceof Error ? err.message : String(err)}`);
    }

    const name = `The service (${JSON.stringify(argv)})`;
    const timeoutMs = spec.ready_timeout_ms ?? DEFAULT_READY_TIMEOUT_MS;
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const leftMs = deadline - performance.now();
      if (!ended && leftMs <= 0) throw new ServiceHarnessError(`${name} was not ready after ${timeoutMs} ms.${logTail(logPath)}`, true);
      const signal = AbortSignal.any([whenEnded.signal, AbortSignal.timeout(Math.max(1, Math.min(PROBE_TIMEOUT_MS, Math.ceil(leftMs))))]);
      const ready = !ended && (await isReady(port, readinessUrl ? new URL(readinessUrl) : null, signal));
      // Looked at after the probe too: another program on that port can answer for a service that has ended
      if (ended) throw new ServiceHarnessError(`${name} ${ended} before it was ready.${logTail(logPath)}`, false);
      if (ready) break;
      await Bun.sleep(POLL_MS);
    }
    const result = await fn({ port, readinessUrl, logPath });
    if (ended || (child && (child.exitCode !== null || child.signalCode !== null))) {
      const why = ended ?? (child?.signalCode ? `ended with signal ${child.signalCode}` : `ended with exit code ${child?.exitCode}`);
      throw new ServiceHarnessError(`${name} ${why} while the check was running.${logTail(logPath)}`, false);
    }
    return result;
  } finally {
    const pid = child?.pid;
    if (pid && !groupIsGone) {
      signalGroup(pid, "SIGTERM");
      if (!(await groupEnds(pid, TERM_GRACE_MS))) {
        signalGroup(pid, "SIGKILL");
        await groupEnds(pid, KILL_WAIT_MS);
      }
    }
    for (const name of STOP_SIGNALS) process.off(name, onSignal);
    fs.closeSync(logFd);
  }
}
