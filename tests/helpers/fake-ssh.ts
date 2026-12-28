import fs from "node:fs";
import path from "node:path";

export interface SshCall {
  args: string[];
  env: Record<string, string>;
}
export interface FakeSsh {
  /** `breaks`: the connection is lost as soon as a container has started. `babbles`: something else than the helper answers. */
  set: (mode: "works" | "refuses" | "breaks" | "babbles") => void;
  calls: () => SshCall[];
}

/** Puts an `ssh` next to the engine of `installFakeEngine`, whose `home` it gets. It goes away with the engine. */
export function installFakeSsh(home: string): FakeSsh {
  const settings = path.join(home, "ssh.json");
  const calls = path.join(home, "ssh-calls.jsonl");
  const set: FakeSsh["set"] = (mode) => fs.writeFileSync(settings, JSON.stringify({ mode }));
  set("works");
  fs.writeFileSync(path.join(home, "bin", "ssh"), `#!/bin/sh\nexec '${process.execPath}' '${path.join(import.meta.dir, "fake-ssh-cli.ts")}' '${home}' "$@"\n`, { mode: 0o755 });
  return { set, calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as SshCall) : []) };
}
