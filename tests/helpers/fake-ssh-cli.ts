/**
 * Stands in for ssh in tests: writes down how it was called, and starts the helper of a remote node on this computer, where
 * `fake-engine.ts` has put a `docker` on `PATH`. No server and no engine is needed. See `fake-ssh.ts`.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [home, ...args] = process.argv.slice(2);
const { mode = "works" } = JSON.parse(fs.readFileSync(path.join(home, "ssh.json"), "utf8")) as { mode?: "works" | "refuses" | "breaks" | "babbles" };
fs.appendFileSync(path.join(home, "ssh-calls.jsonl"), `${JSON.stringify({ args, env: process.env })}\n`);
if (mode === "refuses") {
  fs.writeSync(2, "Host key verification failed.\n");
  process.exit(255);
}
if (mode === "babbles") {
  fs.writeSync(1, "Welcome to Ubuntu 24.04 LTS\n");
  process.exit(0);
}
// A real server gives a session none of the variables of the client
const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
const helper = spawn(process.execPath, ["--no-env-file", path.join(import.meta.dir, "../../assets/sandbox/sdd-remote-helper.ts")], { env, stdio: ["pipe", "pipe", "inherit"] });
process.stdin.pipe(helper.stdin);
helper.stdin.on("error", () => {});
let writing: Promise<void> = Promise.resolve();
helper.stdout.on("data", (chunk: Buffer) => {
  // Serialize and flush every chunk before exiting on close so large tar + end frames are never truncated on Linux pipes.
  writing = writing.then(
    () =>
      new Promise<void>((resolve) => {
        process.stdout.write(chunk, () => {
          if (mode === "breaks" && chunk.includes('"started"')) process.exit(255);
          resolve();
        });
      }),
  );
});
helper.on("close", (code) => {
  void writing.then(() => process.stdout.end(() => process.exit(code ?? 255)));
});
