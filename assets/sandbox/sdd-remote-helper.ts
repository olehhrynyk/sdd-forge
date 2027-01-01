#!/usr/bin/env bun
/**
 * Starts containers on this computer for an `sdd` on another one, which connects with ssh and speaks to this program over its
 * input and output (`src/sandbox/remote-protocol.ts`). It needs nothing but Bun and an engine, takes no arguments, and never
 * starts a shell: the engine and git are started directly, with lists of arguments.
 *
 * One request for each connection. A container gets the same rights as those that `sdd` starts on its own computer, because it
 * is the same code that starts it (`src/sandbox/runner.ts`). When the connection ends early, the container is removed.
 *
 * Install it as one file, and name its path as `remote_helper` in `remotes.yaml`:
 *   bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --target=bun-linux-x64 assets/sandbox/sdd-remote-helper.ts --outfile sdd-remote-helper
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCommand } from "../../src/run-command.ts";
import {
  containerUserArgs, defaultSyncProbe, forceRemoveSandboxContainer, isImageId, prepareContainerSandboxInvocation, probeSandboxCapabilities, programProbeArgs, removeLeftSecrets, SANDBOX_LABEL, SANDBOX_REMOVE_TIMEOUT_MS, SANDBOX_REQUIRED_BUDGET_MS,
} from "../../src/sandbox/runner.ts";
import {
  archiveLimit, encodeFrame, MAX_OUTPUT_FRAME, MAX_REMOTE_ENTRIES, MAX_REQUEST_LINE, MAX_SIDE_BYTES, parseRemoteRequest, REMOTE_PROTOCOL, type RemoteFrame, type RemoteLeftover, type RemoteProbeRequest, type RemoteReapRequest,
  type RemoteRemoveRequest, type RemoteRunRequest,
} from "../../src/sandbox/remote-protocol.ts";
import { readTar, type TarEntry, writeTar } from "../../src/sandbox/tar.ts";
import { isGitName, ownGitEnv, readRegularFileBounded, removeTree, walk } from "../../src/sandbox/workspace-stage.ts";

const OWNER_FILE = "owner.json";
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// --- The connection ---------------------------------------------------------------------------------------------------------------

const input = Bun.stdin.stream().getReader();
let unread: Uint8Array = new Uint8Array(0);

async function readLine(): Promise<string> {
  const parts: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const end = unread.indexOf(0x0a);
    if (end !== -1) {
      const line = Buffer.concat([...parts, unread.subarray(0, end)]).toString("utf8");
      unread = unread.subarray(end + 1);
      return line;
    }
    parts.push(unread);
    bytes += unread.byteLength;
    if (bytes > MAX_REQUEST_LINE) throw new Error("The request is too long.");
    const next = await input.read();
    if (next.done) throw new Error("The connection ended before there was a request.");
    unread = next.value;
  }
}
async function readBytes(count: number): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  let left = count;
  while (left > 0) {
    if (unread.byteLength === 0) {
      const next = await input.read();
      if (next.done) throw new Error("The connection ended in the middle of the archive.");
      unread = next.value;
    }
    const part = unread.subarray(0, left);
    parts.push(part);
    left -= part.byteLength;
    unread = unread.subarray(part.byteLength);
  }
  return Buffer.concat(parts);
}

const output = Bun.stdout.writer();
let isLost = false;
let onLost = (): void => {};
/** One frame after the other, also when the output of two streams comes at the same time. */
let sending: Promise<void> = Promise.resolve();
function send(frame: RemoteFrame, bytes?: Uint8Array): Promise<void> {
  sending = sending.then(async () => {
    if (isLost) return;
    try {
      output.write(encodeFrame(frame, bytes));
      await output.flush();
    } catch {
      isLost = true;
      onLost();
    }
  });
  return sending;
}

// --- Folders of containers ------------------------------------------------------------------------------------------------------------

/** Ours alone, or somebody else could change what a container gets. */
function openStageRoot(stageRoot: string): string {
  fs.mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(stageRoot);
  if (!stat.isDirectory()) throw new Error(`${stageRoot} is not a folder.`);
  if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0)) throw new Error(`${stageRoot} belongs to another user, or others can write to it. Choose another remote_stage_root, or close it: chmod 700 ${stageRoot}`);
  return fs.realpathSync(stageRoot);
}

/** The folder of a container goes only once the container is surely gone. */
async function removeContainer(engine: "docker" | "podman", stageRoot: string, name: string): Promise<boolean> {
  if (!(await forceRemoveSandboxContainer(engine, name))) return false;
  const stage = path.join(stageRoot, name);
  if (fs.lstatSync(stage, { throwIfNoEntry: false })?.isDirectory()) removeTree(stage);
  return true;
}

function leftIn(engine: "docker" | "podman", stageRoot: string): RemoteLeftover[] {
  const found = new Map<string, RemoteLeftover>();
  const label = (name: string) => `{{index .Config.Labels "${name}"}}`;
  const listed = defaultSyncProbe([engine, "ps", "-aq", "--no-trunc", "--filter", `label=${SANDBOX_LABEL}`], SANDBOX_REMOVE_TIMEOUT_MS);
  for (const id of listed.ok ? listed.stdout.split(/\s+/).filter((word) => /^[0-9a-zA-Z_.-]+$/.test(word)) : []) {
    const seen = defaultSyncProbe([engine, "container", "inspect", "--format", ["sdd.name", "sdd.owner-pid", "sdd.owner-start", "sdd.owner-host"].map(label).join("|"), id], SANDBOX_REMOVE_TIMEOUT_MS);
    const [name = "", pid = "", startTime = "", host = ""] = seen.ok ? seen.stdout.trim().split("|") : [];
    if (name && /^\d+$/.test(pid)) found.set(name, { name, owner: { pid: Number(pid), startTime, host } });
  }
  for (const name of fs.readdirSync(stageRoot)) {
    try {
      const owner = JSON.parse(readRegularFileBounded(path.join(stageRoot, name, OWNER_FILE), 4_096).toString("utf8")) as RemoteLeftover["owner"];
      if (!found.has(name)) found.set(name, { name, owner });
    } catch {
      // Not one of ours
    }
  }
  return [...found.values()];
}

// --- What a container gets ----------------------------------------------------------------------------------------------------------------

function unpack(entries: TarEntry[], stage: string): void {
  const links: Array<Extract<TarEntry, { kind: "symlink" }>> = [];
  for (const entry of entries) {
    const file = path.join(stage, entry.path);
    if (entry.kind === "dir") fs.mkdirSync(file, { recursive: true, mode: 0o755 });
    else if (entry.kind === "symlink") links.push(entry);
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
      fs.writeFileSync(file, entry.data, { flag: "wx", mode: entry.mode });
      fs.chmodSync(file, entry.mode); // Whatever the umask is
    }
  }
  for (const link of links) fs.symlinkSync(link.target, path.join(stage, link.path)); // Last, so that nothing is written through one
}

/**
 * A repository of its own with one commit, so that `git diff` works in the container. It is made here from ordinary files:
 * those of `work`, without the ones that are new, and with the older versions in `base`. No git object ever comes over the net.
 */
function makeRepository(work: string, base: string, added: string[], readOnly: boolean): void {
  if (!Bun.which("git")) return;
  const git = (args: string[], stdin?: string, env: Record<string, string> = {}): string => {
    const run = runCommand(["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd: work, env: ownGitEnv(env), ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin) }) });
    if (run.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${run.stderr.toString().trim().slice(0, 500)}`);
    return run.stdout.toString().trim();
  };
  git(["init", "-q", "--template=", "-b", "work", "."]);
  for (const [key, value] of [["user.name", "sdd"], ["user.email", "sdd@local"], ["maintenance.auto", "false"], ["gc.auto", "0"], ["core.excludesFile", "/dev/null"]]) git(["config", key, value]);
  git(["add", "-A", "-f"]);
  const removals = added.map((file) => `0 ${"0".repeat(40)}\t${file}\0`);
  const older = fs.existsSync(base) ? [...walk(base, () => true)].filter((found) => found.kind === "file") : [];
  const versions = older.map(({ rel, abs }) => `${fs.lstatSync(abs).mode & 0o111 ? "100755" : "100644"} ${git(["hash-object", "-w", "--no-filters", "--", abs])}\t${rel}\0`);
  if (removals.length + versions.length > 0) git(["update-index", "-z", "--add", "--index-info"], [...removals, ...versions].join(""));
  const commit = git(["commit-tree", git(["write-tree"]), "-m", "What the work began from"]);
  git(["update-ref", "refs/heads/work", commit]);
  git(["read-tree", commit]);
  if (readOnly) git(["add", "-A", "-N"]); // A reviewer cannot write to it, and sees new files in `git diff` all the same
}

/** What a container left, as an archive. A text: why nothing can be sent back. */
function pack(stage: string, tops: string[], maxBytes: number): { archive: Buffer; links: Array<[path: string, target: string]> } | string {
  const entries: TarEntry[] = [];
  const links: Array<[string, string]> = [];
  let bytes = 0;
  for (const top of tops) {
    entries.push({ kind: "dir", path: top });
    for (const found of walk(path.join(stage, top), ({ rel }) => rel !== ".git")) {
      if (found.rel === ".git") continue; // The one that was made here
      const name = `${top}/${found.rel}`;
      if (isGitName(found.name)) return `it made '${found.rel}', a name that is not taken over`;
      if (found.kind === "special") return `it made '${found.rel}', which is neither a file nor a folder`;
      if (entries.length + links.length > MAX_REMOTE_ENTRIES) return `it left more than ${MAX_REMOTE_ENTRIES} files and folders`;
      if (found.kind === "dir") entries.push({ kind: "dir", path: name });
      else if (found.kind === "symlink") links.push([name, fs.readlinkSync(found.abs)]);
      else {
        const { size } = fs.lstatSync(found.abs);
        if (bytes + size > maxBytes) return `it left more than the ${maxBytes} bytes that max_transfer_bytes allows`;
        const data = readRegularFileBounded(found.abs, maxBytes - bytes);
        bytes += data.length;
        entries.push({ kind: "file", path: name, mode: fs.lstatSync(found.abs).mode & 0o111 ? 0o755 : 0o644, data });
      }
    }
  }
  return { archive: writeTar(entries), links };
}

// --- The four things it does --------------------------------------------------------------------------------------------------------------------

async function probe(request: RemoteProbeRequest): Promise<void> {
  const { engine, runtime } = request;
  const capabilities = probeSandboxCapabilities({ preferredEngine: engine, runtime, image: request.image });
  const imageOf = (image: string | null): string | null => (image === null ? null : image === request.image ? (capabilities.imageId ?? null) : (probeSandboxCapabilities({ preferredEngine: engine, image }).imageId ?? null));
  let userArgs: string[] = [];
  let userProblem: string | null = null;
  try {
    userArgs = containerUserArgs({ engine, platform: process.platform, rootless: capabilities.rootless === true });
  } catch (err) {
    userProblem = messageOf(err);
  }
  const { imageId } = capabilities;
  const canStart = capabilities.available && imageId !== undefined && isImageId(imageId) && userProblem === null && (runtime !== "runsc" || capabilities.runscAvailable);
  const programs = Object.fromEntries(request.programs.map((program) => {
    if (!canStart) return [program, { ok: false, said: "no container can be started" }];
    const seen = defaultSyncProbe(programProbeArgs({ engine, runtime, imageId, userArgs, program }), SANDBOX_REQUIRED_BUDGET_MS);
    return [program, { ok: seen.ok, said: (seen.ok ? seen.stdout : seen.stderr).slice(0, 500) }];
  }));
  await send({ t: "probe", v: REMOTE_PROTOCOL, capabilities, playwrightImageId: imageOf(request.playwrightImage), programs, hasGit: Bun.which("git") !== null, userProblem });
}

async function remove({ engine, name, stageRoot }: RemoteRemoveRequest): Promise<void> {
  const isGone = await removeContainer(engine, openStageRoot(stageRoot), name);
  await send({ t: "removed", names: isGone ? [name] : [] });
}

async function reap({ engine, stageRoot, remove: names }: RemoteReapRequest): Promise<void> {
  const root = openStageRoot(stageRoot);
  removeLeftSecrets(); // Of helpers that were killed before they could do it
  if (!names) return send({ t: "left", containers: leftIn(engine, root) });
  const gone: string[] = [];
  for (const name of names) if (await removeContainer(engine, root, name)) gone.push(name);
  await send({ t: "removed", names: gone });
}

async function run(request: RemoteRunRequest): Promise<void> {
  const { engine, name, maxTransferBytes, readOnly, mounts } = request;
  const archive = await readBytes(request.payloadBytes);
  const tops = new Set(["work", "base", ...mounts.map((_, i) => `m${i}`)]);
  const entries = readTar(archive, { maxEntries: MAX_REMOTE_ENTRIES, maxBytes: maxTransferBytes, allowSymlinks: true, refusePath: (file) => (tops.has(file.split("/")[0]) ? (file.split("/").some(isGitName) ? "is git metadata, which is never sent" : null) : "is in no folder that was agreed on") });
  const stage = path.join(openStageRoot(request.stageRoot), name);

  let why: "exit" | "timeout" | "abort" = "exit";
  let ending: Promise<boolean> | null = null;
  const stop = (reason: "timeout" | "abort"): void => {
    if (ending) return;
    why = reason;
    ending = forceRemoveSandboxContainer(engine, name);
  };
  onLost = () => stop("abort");
  for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"] as const) process.on(signal, () => stop("abort"));
  // Nothing more is said after the request. The end of the input means that the other side does not want the result any more
  void (async () => {
    while (!(await input.read()).done);
    stop("abort");
  })().catch(() => stop("abort"));

  fs.mkdirSync(stage, { mode: 0o700 }); // Fails when it is there: a name is used once
  let isGone = true;
  try {
    fs.writeFileSync(path.join(stage, OWNER_FILE), JSON.stringify(request.owner), { flag: "wx", mode: 0o600 });
    for (const top of ["work", ...mounts.map((_, i) => `m${i}`)]) fs.mkdirSync(path.join(stage, top), { mode: 0o755 });
    unpack(entries, stage);
    makeRepository(path.join(stage, "work"), path.join(stage, "base"), request.addedSinceBase, readOnly);
    const audit = path.join(stage, "egress.jsonl");
    const cap = probeSandboxCapabilities({ preferredEngine: engine, runtime: request.runtime });
    if (!cap.available) throw new Error(`${engine} is not available (${cap.warnings.join(" ") || "not installed"}).`);
    if (request.runtime === "runsc" && !cap.runscAvailable) throw new Error(`The runtime 'runsc' is not available (${cap.runscNote}).`);

    const prepared = await prepareContainerSandboxInvocation({
      engine, runtime: request.runtime, provider: "generic", imageId: request.imageId, rootless: cap.rootless, workDir: path.join(stage, "work"), workDirReadOnly: readOnly, hasOwnGit: true,
      extraMounts: mounts.map((mount, i) => ({ hostPath: path.join(stage, `m${i}`), containerPath: mount.to, readOnly: mount.readOnly })), commandArgs: request.argv, containerCwd: request.cwd,
      networkMode: request.network, allowDomains: request.allowDomains, extraEnv: request.env, auditLogPath: audit, memory: request.memory ?? undefined, cpus: request.cpus ?? undefined, pidsLimit: request.pidsLimit ?? undefined,
      labels: request.labels, onBehalfOf: { owner: request.owner, containerName: name },
    });
    let code = 0;
    try {
      if (!ending) {
        isGone = false;
        const proc = Bun.spawn(prepared.args, { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        await send({ t: "started" });
        const timer = setTimeout(() => stop("timeout"), request.timeoutMs);
        const readers: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
        const pass = async (from: "stdout" | "stderr"): Promise<void> => {
          const reader = proc[from].getReader();
          readers.push(reader);
          for (let part = await reader.read(); !part.done; part = await reader.read()) {
            for (let at = 0; at < part.value.byteLength; at += MAX_OUTPUT_FRAME) {
              const piece = part.value.subarray(at, at + MAX_OUTPUT_FRAME);
              await send({ t: "out", s: from, n: piece.byteLength }, piece);
            }
          }
        };
        const drained = Promise.allSettled([pass("stdout"), pass("stderr")]);
        const waited = (async () => {
          for (;;) {
            const ended = await Promise.race([proc.exited, Bun.sleep(250).then(() => null)]);
            if (ended !== null) return ended;
            // The container is gone, and the engine's own program did not notice
            if (ending && (await ending)) {
              const last = await Promise.race([proc.exited, Bun.sleep(2_000).then(() => null)]);
              if (last === null) proc.kill("SIGKILL");
              return last ?? 137;
            }
          }
        })();
        code = await waited;
        clearTimeout(timer);
        await Promise.race([drained, Bun.sleep(2_000)]);
        for (const reader of readers) reader.cancel().catch(() => {});
        // Asked every time, and not only when it looks as if it went wrong: what it can write to is read next
        isGone = (ending === null || (await ending)) && (await forceRemoveSandboxContainer(engine, name));
      }
    } finally {
      await prepared.cleanup(); // Its variables, and the egress filter
    }
    const ended = why as "exit" | "timeout" | "abort"; // `stop` has changed it meanwhile
    await send({ t: "exit", code: ended === "timeout" ? 124 : code, why: ended, removed: isGone });
    if (!isGone) {
      fs.writeFileSync(path.join(stage, "QUARANTINED.txt"), `${new Date().toISOString()} The container ${name} could not be removed.\n`);
    } else {
      if (fs.lstatSync(audit, { throwIfNoEntry: false })) {
        const log = fs.readFileSync(audit).subarray(-MAX_SIDE_BYTES);
        await send({ t: "audit", n: log.length }, log);
      }
      if (ended === "exit") {
        const left = pack(stage, [...(readOnly ? [] : ["work"]), ...mounts.flatMap((mount, i) => (mount.readOnly ? [] : [`m${i}`]))], maxTransferBytes);
        const links = typeof left === "string" ? null : Buffer.from(JSON.stringify(left.links), "utf8");
        if (typeof left === "string") await send({ t: "refused", reason: left });
        else if (links!.length > MAX_SIDE_BYTES || left.archive.length > archiveLimit(maxTransferBytes)) await send({ t: "refused", reason: "it left more than can be sent" });
        else {
          await send({ t: "links", n: links!.length }, links!);
          await send({ t: "tree", n: left.archive.length }, left.archive);
        }
      }
    }
  } finally {
    if (isGone) removeTree(stage);
  }
}

async function main(): Promise<void> {
  // An egress filter and git look at these. Nothing of the connection may change what they do
  process.umask(0o022);
  process.chdir(os.tmpdir());
  try {
    const request = parseRemoteRequest(await readLine());
    if (request.action === "probe") await probe(request);
    else if (request.action === "exec-remove") await remove(request);
    else if (request.action === "reap") await reap(request);
    else await run(request);
  } catch (err) {
    await send({ t: "error", message: messageOf(err).slice(0, 4_000) });
  }
  await send({ t: "end" });
  try {
    await output.end();
  } catch {
    // Connection already closed
  }
  process.exit(isLost ? 1 : 0);
}

await main();
