import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface CommandResult {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
}

/** An open file that nobody else can see: it has no name any more. Null where nothing can be written, as in a read-only sandbox. */
function openOutput(): number | null {
  const file = path.join(os.tmpdir(), `sdd-output-${crypto.randomUUID()}`);
  try {
    const fd = fs.openSync(file, "wx+", 0o600);
    fs.unlinkSync(file);
    return fd;
  } catch {
    return null;
  }
}

function readOutput(fd: number): Buffer {
  const output = Buffer.alloc(fs.fstatSync(fd).size);
  let at = 0;
  for (let n = -1; n !== 0 && at < output.length; at += n) n = fs.readSync(fd, output, at, output.length - at, at);
  return output.subarray(0, at);
}

/**
 * Runs a command and waits for it, for when the output matters. Use it instead of `Bun.spawnSync` with a pipe: on a busy
 * machine Bun 1.3.14 now and then returns an empty output with exit code 0 (about 1 of 4,000 calls, `node:child_process`
 * as well), and an empty `git diff` or `git status` reads as "nothing changed". Through a file nothing was lost.
 */
export function runCommand(command: string[], options: { cwd?: string; env?: Record<string, string | undefined>; stdin?: Uint8Array } = {}): CommandResult {
  const stdout = openOutput();
  const stderr = openOutput();
  try {
    const proc = Bun.spawnSync(command, { ...options, stdout: stdout ?? "pipe", stderr: stderr ?? "pipe" });
    return {
      exitCode: proc.exitCode,
      stdout: stdout === null ? Buffer.from(proc.stdout ?? "") : readOutput(stdout),
      stderr: stderr === null ? Buffer.from(proc.stderr ?? "") : readOutput(stderr),
    };
  } finally {
    for (const fd of [stdout, stderr]) if (fd !== null) fs.closeSync(fd);
  }
}
