import fs from "node:fs";
import { openOutputFile, readOutputFile } from "./output-file.ts";
import { isContainedRun, withSafeGitFlags } from "./sandbox/host-guard.ts";

export interface CommandResult {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
  /** What ended it from outside, for example after `timeout`. */
  signalCode?: string;
  timedOut: boolean;
}

export interface CommandOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: Uint8Array | "ignore";
  /** Milliseconds. */
  timeout?: number;
  killSignal?: NodeJS.Signals;
}

/**
 * Runs a command and waits for it, for when the output matters. Use it instead of `Bun.spawnSync` with a pipe: on a busy
 * machine Bun 1.3.14 now and then returns an empty output with exit code 0 (about 1 of 3,500 calls, `node:child_process`
 * as well), and an empty `git diff` or linter report reads as "nothing there". Through a file nothing was lost, and
 * neither was with the asynchronous `Bun.spawn`. In a contained run git gets settings that let no file of the project start
 * a program here.
 */
export function runCommand(asked: string[], options: CommandOptions = {}): CommandResult {
  return runExactly(asked[0] === "git" && isContainedRun() ? ["git", ...withSafeGitFlags(asked.slice(1), options.cwd)] : asked, options);
}

/** The same without those settings, for `host-guard.ts`, which asks git what they have to be. */
export function runExactly(command: string[], options: CommandOptions = {}): CommandResult {
  const stdout = openOutputFile();
  const stderr = openOutputFile();
  try {
    const proc = Bun.spawnSync(command, { ...options, stdout: stdout ?? "pipe", stderr: stderr ?? "pipe" });
    return {
      exitCode: proc.exitCode,
      signalCode: proc.signalCode,
      timedOut: proc.exitedDueToTimeout ?? false,
      stdout: stdout === null ? Buffer.from(proc.stdout ?? "") : readOutputFile(stdout),
      stderr: stderr === null ? Buffer.from(proc.stderr ?? "") : readOutputFile(stderr),
    };
  } finally {
    for (const fd of [stdout, stderr]) if (fd !== null) fs.closeSync(fd);
  }
}
