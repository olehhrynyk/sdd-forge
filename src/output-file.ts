import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * An open file for what a command prints. Nobody else can see it, because it has no name any more. Null where nothing can
 * be written, as in a read-only sandbox. `runCommand` says what it is for. Only `node:*` here: the standalone data-product
 * script runs without Bun.
 */
export function openOutputFile(): number | null {
  const file = path.join(os.tmpdir(), `sdd-output-${crypto.randomUUID()}`);
  let fd: number;
  try {
    fd = fs.openSync(file, "wx+", 0o600);
  } catch {
    return null;
  }
  fs.rmSync(file, { force: true });
  return fd;
}

export function readOutputFile(fd: number): Buffer {
  const output = Buffer.alloc(fs.fstatSync(fd).size);
  let at = 0;
  for (let n = -1; n !== 0 && at < output.length; at += n) n = fs.readSync(fd, output, at, output.length - at, at);
  return output.subarray(0, at);
}
