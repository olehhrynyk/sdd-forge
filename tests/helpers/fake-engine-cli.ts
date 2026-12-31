/**
 * Stands in for Docker and Podman in tests: `docker run` starts the command on this computer, in the folders that are mounted.
 * It knows as much of the engine as sdd uses, and refuses what sdd must never do. See `fake-engine.ts`.
 */
import { spawn, spawnSync, type StdioOptions } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const [home, engine, ...args] = process.argv.slice(2);
interface Mount { real: string; to: string; mode: string }
interface Meta { id: string; labels: Record<string, string>; pids: number[]; mounts: Mount[]; env: Record<string, string>; tmp: string; port: number }
interface Settings { images: Record<string, string>; info?: string; isDown?: boolean; failsToStart?: boolean; failsToRemove?: boolean; keepsContainers?: boolean }

const settings: Settings = JSON.parse(fs.readFileSync(path.join(home, "engine.json"), "utf8"));
const containers = path.join(home, "containers");
const say = (text: string) => fs.writeSync(1, `${text}\n`);
function fail(code: number, text: string): never {
  fs.writeSync(2, `${text}\n`);
  process.exit(code);
}
const note = (what: object) => fs.appendFileSync(path.join(home, "calls.jsonl"), `${JSON.stringify({ engine, ...what })}\n`);
const folderOf = (name: string) => path.join(containers, name);
const metaOf = (name: string): Meta | null => {
  try {
    return JSON.parse(fs.readFileSync(path.join(folderOf(name), "meta.json"), "utf8"));
  } catch {
    return null;
  }
};
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const formatOf = () => args[args.indexOf("--format") + 1] ?? "";
const readEnvFile = (file: string): Record<string, string> => Object.fromEntries(fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));

if (settings.isDown && args[0] !== "--version") fail(1, "Cannot connect to the Docker daemon");

/** The names of a container for folders, and its port, as they are on this computer. */
function outside(meta: Meta): (text: string) => string {
  const entries = [...meta.mounts.map((m): [string, string] => [m.to, m.real]), ["/tmp", meta.tmp]].sort((a, b) => b[0].length - a[0].length);
  const byTarget = new Map<string, string>();
  for (const [to, real] of entries) if (!byTarget.has(to)) byTarget.set(to, real);
  // Single-pass alternation: on Linux `os.tmpdir()` is `/tmp`, so sequential replacement would rewrite `/tmp` inside already-mapped host paths.
  const pattern = new RegExp(`(?<![\\w.\\-/])(?:${[...byTarget.keys()].map((to) => to.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\w.-])`, "g");
  return (text) => text.replace(pattern, (matched) => byTarget.get(matched) ?? matched).replaceAll("18080", String(meta.port));
}
function start(meta: Meta, argv: string[], env: Record<string, string>, cwd: string, stdio: StdioOptions, detached = false) {
  const map = outside(meta);
  const own = { PATH: [path.join(home, "tools"), path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"), ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, map(v)])) };
  return spawn(map(argv[0]), argv.slice(1).map(map), { env: own, cwd: map(cwd), stdio, detached });
}
function remove(name: string): boolean {
  const meta = metaOf(name);
  if (!meta) return false;
  for (const pid of meta.pids ?? []) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // It has ended
    }
  }
  spawnSync("chmod", ["-R", "u+w", folderOf(name)]);
  fs.rmSync(folderOf(name), { recursive: true, force: true });
  return true;
}
const freePort = () => new Promise<number>((resolve) => {
  const server = net.createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as net.AddressInfo;
    server.close(() => resolve(port));
  });
});

async function run(rest: string[]) {
  const o = { env: {} as Record<string, string>, mounts: [] as Mount[], labels: {} as Record<string, string>, flags: [] as string[], cwd: "/", name: "", detach: false, rm: false };
  let at = 0;
  for (; at < rest.length && rest[at].startsWith("-"); at++) {
    const flag = rest[at];
    const next = () => rest[++at];
    if (flag === "--env-file") Object.assign(o.env, readEnvFile(next()));
    else if (flag === "-e") Object.assign(o.env, Object.fromEntries([next().split(/=(.*)/s).slice(0, 2)]));
    else if (flag === "-v") {
      const [real, to, mode] = next().split(":");
      o.mounts.push({ real, to, mode });
    } else if (flag === "-w") o.cwd = next();
    else if (flag === "--name") o.name = next();
    else if (flag === "--label") {
      const [, key, value] = /^([^=]+)=(.*)$/s.exec(next()) ?? [];
      o.labels[key!] = value!;
    } else if (["--tmpfs", "--pids-limit", "--memory", "--cpus", "--user"].includes(flag)) o.flags.push(`${flag}=${next()}`);
    else if (flag === "--detach") o.detach = true;
    else if (flag === "--rm") o.rm = true;
    else o.flags.push(flag);
  }
  const [image, ...argv] = rest.slice(at);
  note({ command: "run", args, image, argv, env: o.env, mounts: o.mounts, flags: o.flags, labels: o.labels, name: o.name, cwd: o.cwd, detach: o.detach });
  if (!o.flags.includes("--pull=never")) fail(125, "docker: a test must never pull an image");
  if (!Object.values(settings.images).includes(image)) fail(125, `docker: Error response from daemon: No such image: ${image}`);
  if (settings.failsToStart) fail(125, "docker: Error response from daemon: it does not want to");
  for (const mount of o.mounts.filter((m) => m.to === "/work")) {
    const git = path.join(mount.real, ".git");
    if (fs.existsSync(git) && !fs.lstatSync(git).isDirectory()) fail(125, "docker: the .git of a linked worktree was mounted");
  }

  const folder = folderOf(o.name);
  const tmp = path.join(folder, "tmp");
  fs.mkdirSync(tmp, { recursive: true });
  // What is mounted read-only is a copy that cannot be written
  const mounts = o.mounts.map((mount, i) => {
    if (mount.mode !== "ro" || !fs.statSync(mount.real).isDirectory()) return mount;
    const real = path.join(folder, `ro-${i}`);
    fs.cpSync(mount.real, real, { recursive: true, verbatimSymlinks: true });
    spawnSync("chmod", ["-R", "a-w", real]);
    return { ...mount, real };
  });
  const meta: Meta = { ...o, id: o.name, mounts, tmp: fs.realpathSync(tmp), port: await freePort(), pids: [] };
  const save = () => fs.writeFileSync(path.join(folder, "meta.json"), JSON.stringify(meta));
  save();
  const log = o.detach ? fs.openSync(path.join(folder, "log"), "w") : null;
  const child = start(meta, argv, o.env, o.cwd, log === null ? ["ignore", "inherit", "inherit"] : ["ignore", log, log], true);
  const failed = new Promise<Error | null>((resolve) => child.once("error", (err) => resolve(err)));
  const spawned = new Promise<null>((resolve) => child.once("spawn", () => resolve(null)));
  const problem = await Promise.race([failed, spawned]);
  if (problem) {
    remove(o.name);
    fail(127, `docker: Error response from daemon: failed to create task: exec: "${argv[0]}": executable file not found in $PATH`);
  }
  meta.pids.push(child.pid!);
  save();
  if (o.detach) {
    child.unref();
    say(o.name);
    process.exit(0);
  }
  const code = await new Promise<number>((resolve) => child.once("exit", (status, signal) => resolve(status ?? 137)));
  if (o.rm && !settings.keepsContainers) remove(o.name);
  process.exit(code);
}

async function exec(rest: string[]) {
  const env: Record<string, string> = {};
  let cwd = "/work";
  let at = 0;
  for (; at < rest.length && rest[at].startsWith("-"); at++) {
    if (rest[at] === "--env-file") Object.assign(env, readEnvFile(rest[++at]));
    else if (rest[at] === "-w") cwd = rest[++at];
  }
  const [name, ...argv] = rest.slice(at);
  const meta = metaOf(name);
  if (!meta) fail(1, `Error response from daemon: No such container: ${name}`);
  note({ command: "exec", args, argv, env, name });
  const child = start(meta, argv, { ...meta.env, ...env }, cwd, ["ignore", "inherit", "inherit"], true);
  child.once("error", () => fail(127, `OCI runtime exec failed: exec: "${argv[0]}": executable file not found in $PATH`));
  child.once("spawn", () => {
    meta.pids.push(child.pid!);
    fs.writeFileSync(path.join(folderOf(name), "meta.json"), JSON.stringify(meta));
  });
  process.exit(await new Promise<number>((resolve) => child.once("exit", (status) => resolve(status ?? 137))));
}

async function logs(name: string) {
  const file = path.join(folderOf(name), "log");
  let sent = 0;
  for (;;) {
    const meta = metaOf(name);
    if (!meta) return;
    const text = fs.readFileSync(file);
    if (text.length > sent) fs.writeSync(1, text.subarray(sent));
    sent = text.length;
    if (!isAlive(meta.pids[0])) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

function inspect(name: string) {
  const meta = metaOf(name);
  if (!meta) fail(1, `Error response from daemon: No such container: ${name}`);
  const answer = formatOf()
    .replace(/\{\{index \.Config\.Labels "([^"]+)"\}\}/g, (_, key: string) => meta.labels[key] ?? "")
    .replace("{{.Id}}", meta.id)
    .replace("{{.State.Running}}", String((meta.pids ?? []).length > 0 && isAlive(meta.pids[0])))
    .replace("{{.State.ExitCode}}", "1");
  say(answer);
}

switch (args[0]) {
  case "--version":
    say(engine === "podman" ? "podman version 5.0.0" : "Docker version 27.0.0");
    break;
  case "info":
    say(settings.info ?? (engine === "podman" ? "rootless=true|crun" : "seccomp|runc"));
    break;
  case "image": {
    const ref = args.at(-1)!;
    const id = settings.images[ref] ?? Object.values(settings.images).find((known) => known === ref);
    note({ command: "image inspect", ref });
    if (!id) fail(1, `Error response from daemon: No such image: ${ref}`);
    say(id);
    break;
  }
  case "network":
    say("127.0.0.1");
    break;
  case "ps":
    for (const name of fs.readdirSync(containers)) if (metaOf(name)?.labels["sdd.managed"] === "true") say(name);
    break;
  case "container":
    inspect(args.at(-1)!);
    break;
  case "rm": {
    const name = args.at(-1)!;
    note({ command: "rm", name });
    if (settings.failsToRemove) fail(1, `Error response from daemon: cannot remove container "${name}": it is busy`);
    if (!remove(name)) fail(1, `Error response from daemon: No such container: ${name}`);
    say(name);
    break;
  }
  case "logs":
    await logs(args.at(-1)!);
    break;
  case "exec":
    await exec(args.slice(1));
    break;
  case "run":
    await run(args.slice(1));
    break;
  default:
    fail(1, `unknown command ${args.join(" ")}`);
}
