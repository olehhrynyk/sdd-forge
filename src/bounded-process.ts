/**
 * Runs a program that is only trusted as far as its output goes: what it writes is read as it comes, and the program and all
 * that it started are ended as soon as it writes more than it may, or takes too long. It is the leader of a process group of
 * its own, so nothing of it is left behind.
 */

export interface BoundedProcessOptions {
  cwd?: string;
  /** All that it gets of an environment. */
  env: Record<string, string>;
  /** Written at once. The input is closed afterwards, unless `onStdout` is there. */
  stdin?: string;
  timeoutMs: number;
  /** For each of stdout and stderr. */
  maxBytes: number;
  /** For a conversation. It may write to the program, and `finish` ends it once everything has been said. */
  onStdout?: (chunk: Uint8Array, io: { write: (text: string) => void; finish: () => void }) => void;
}

export interface BoundedProcessResult {
  /** Null when it was ended from here. */
  exitCode: number | null;
  /** Why it ended. `finished`: `onStdout` had what it wanted. */
  ended: "exit" | "timeout" | "overflow" | "finished";
  stdout: Buffer;
  stderr: Buffer;
}

const KILL_GRACE_MS = 500;
const DRAIN_MS = 1_000;

/** Throws only when the program cannot be started. */
export async function runBoundedProcess(argv: string[], opts: BoundedProcessOptions): Promise<BoundedProcessResult> {
  const { maxBytes, onStdout } = opts;
  const isPosix = process.platform !== "win32";
  const proc = Bun.spawn(argv, { cwd: opts.cwd, env: opts.env, stdin: "pipe", stdout: "pipe", stderr: "pipe", ...(isPosix ? { detached: true } : {}) });
  const signal = (sig: "SIGTERM" | "SIGKILL"): void => {
    try {
      if (isPosix) process.kill(-proc.pid, sig);
      else proc.kill(sig);
    } catch {
      // Nothing of it is left
    }
  };

  let ended: BoundedProcessResult["ended"] = "exit";
  let killer: ReturnType<typeof setTimeout> | undefined;
  const stop = (why: BoundedProcessResult["ended"]): void => {
    if (ended !== "exit") return;
    ended = why;
    signal("SIGTERM");
    killer = setTimeout(() => signal("SIGKILL"), KILL_GRACE_MS);
  };
  const timer = setTimeout(() => stop("timeout"), opts.timeoutMs);

  const write = (text: string): void => {
    try {
      proc.stdin.write(text);
      Promise.resolve(proc.stdin.flush()).catch(() => {});
    } catch {
      // It has closed its input, or has ended. What it said by then counts
    }
  };
  const closeInput = (): void => {
    try {
      Promise.resolve(proc.stdin.end()).catch(() => {});
    } catch {
      // The same
    }
  };

  const readers: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
  const read = async (stream: ReadableStream<Uint8Array>, onChunk?: (chunk: Uint8Array) => void): Promise<Buffer> => {
    const reader = stream.getReader();
    readers.push(reader);
    const kept: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (let part = await reader.read(); !part.done; part = await reader.read()) {
        const room = maxBytes - bytes;
        bytes += part.value.byteLength;
        // Never more than was allowed, not even of the piece that was too much
        if (room > 0) kept.push(part.value.byteLength <= room ? part.value : part.value.slice(0, room));
        if (bytes > maxBytes) {
          stop("overflow");
          break;
        }
        onChunk?.(part.value);
      }
    } catch {
      // Cancelled below
    }
    return Buffer.concat(kept);
  };
  const stdout = read(proc.stdout, onStdout && ((chunk) => ended === "exit" && onStdout(chunk, { write, finish: () => stop("finished") })));
  const stderr = read(proc.stderr);
  if (opts.stdin !== undefined) write(opts.stdin);
  if (!onStdout) closeInput();

  try {
    const exitCode = await proc.exited;
    clearTimeout(timer);
    // What it started can hold the pipes open, and would live on
    const drained = Promise.all([stdout, stderr]);
    if (ended === "exit") await Promise.race([drained, Bun.sleep(DRAIN_MS)]);
    signal("SIGKILL");
    for (const reader of readers) reader.cancel().catch(() => {});
    const [out, err] = await drained;
    return { exitCode: ended === "exit" ? exitCode : null, ended, stdout: out, stderr: err };
  } finally {
    clearTimeout(timer);
    clearTimeout(killer);
    closeInput();
  }
}
