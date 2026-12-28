import fs from "node:fs";
import path from "node:path";

export const WORKER_IMAGE_ID = `sha256:${"a1".repeat(32)}`;
export const OTHER_IMAGE_ID = `sha256:${"b2".repeat(32)}`;
export const PLAYWRIGHT_IMAGE_ID = `sha256:${"c3".repeat(32)}`;

interface EngineSettings {
  /** The id by the name. */
  images: Record<string, string>;
  info?: string;
  isDown?: boolean;
  failsToStart?: boolean;
  failsToRemove?: boolean;
  keepsContainers?: boolean;
}
export interface EngineCall {
  engine: string;
  command: "run" | "exec" | "rm" | "image inspect";
  args: string[];
  argv: string[];
  image: string;
  env: Record<string, string>;
  mounts: Array<{ real: string; to: string; mode: string }>;
  flags: string[];
  labels: Record<string, string>;
  name: string;
  cwd: string;
  detach: boolean;
}

export interface FakeEngine {
  home: string;
  set: (change: Partial<EngineSettings>) => void;
  calls: () => EngineCall[];
  runs: () => EngineCall[];
  /** Names of the containers that are there. */
  left: () => string[];
  /** Puts a container there that somebody else has started. */
  addContainer: (name: string, labels: Record<string, string>) => void;
  /** A program that only containers have. */
  tool: (name: string, source: string) => void;
  uninstall: () => void;
}

/** Puts a `docker` (or `podman`) first on `PATH` that runs containers without any engine. Nothing on this computer is needed for it. */
export function installFakeEngine(home: string, name: "docker" | "podman" = "docker"): FakeEngine {
  for (const dir of ["bin", "tools", "containers"]) fs.mkdirSync(path.join(home, dir), { recursive: true });
  const settingsFile = path.join(home, "engine.json");
  const callsFile = path.join(home, "calls.jsonl");
  let settings: EngineSettings = { images: { "sdd-forge-worker:local": WORKER_IMAGE_ID } };
  const save = () => fs.writeFileSync(settingsFile, JSON.stringify(settings));
  save();
  const script = (file: string, text: string) => fs.writeFileSync(file, text, { mode: 0o755 });
  // Both names, so that a test never reaches an engine that this computer has
  for (const other of ["docker", "podman"]) {
    script(path.join(home, "bin", other), other === name ? `#!/bin/sh\nexec '${process.execPath}' '${path.join(import.meta.dir, "fake-engine-cli.ts")}' '${home}' ${name} "$@"\n` : "#!/bin/sh\nexit 127\n");
  }
  const before = process.env.PATH;
  process.env.PATH = `${path.join(home, "bin")}${path.delimiter}${before ?? ""}`;
  const calls = () => (fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as EngineCall) : []);
  return {
    home, calls,
    set: (change) => {
      settings = { ...settings, ...change };
      save();
    },
    runs: () => calls().filter((call) => call.command === "run"),
    left: () => fs.readdirSync(path.join(home, "containers")),
    addContainer: (container, labels) => {
      fs.mkdirSync(path.join(home, "containers", container));
      fs.writeFileSync(path.join(home, "containers", container, "meta.json"), JSON.stringify({ id: container, labels, pids: [], mounts: [], env: {} }));
    },
    tool: (tool, source) => {
      fs.writeFileSync(path.join(home, `${tool}.ts`), source);
      script(path.join(home, "tools", tool), `#!/bin/sh\nexec '${process.execPath}' '${path.join(home, `${tool}.ts`)}' "$@"\n`);
    },
    uninstall: () => {
      process.env.PATH = before;
    },
  };
}
