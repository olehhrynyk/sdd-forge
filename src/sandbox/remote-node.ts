import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RunError } from "../factory/problems.ts";
import { runCommand } from "../run-command.ts";
import { SAFE_GIT_CONFIG_FLAGS } from "./host-guard.ts";
import { DEFAULT_LLM_ALLOW_DOMAINS } from "./net-policy.ts";
import { assertOperatorFile, enclosingRepository, EntryReader, isMapping, readOperatorRegistry, REMOTES_FILE } from "./operator-registry.ts";
import {
  archiveLimit, encodeFrame, FrameReader, isRemotePath, MAX_REMOTE_ENTRIES, REMOTE_PROTOCOL, type RemoteFrame, type RemoteLeftover, type RemoteProbeAnswer, type RemoteRequest, type RemoteRunRequest,
} from "./remote-protocol.ts";
import { newContainerName, SandboxUnavailableError, type SandboxRuntimeMode, thisProgram } from "./runner.ts";
import { IMAGE_RE, REMOTE_NODE_NAME_RE } from "./settings.ts";
import { readTar, symlinkLeadsTo, TarError, type TarEntry, writeTar } from "./tar.ts";
import { inspectRepoVisibility, isExcludedPath, isGitName, isLocalSecretPath, readRegularFileBounded, removeTree, type SyncedFiles, syncTree, walk, type WorkspaceManifest } from "./workspace-stage.ts";

/**
 * Containers on another computer. Which ones there are says `~/.sdd/runtime/remotes.yaml`, which only the operator writes; a
 * project, a goal and a flag only name one. This program connects with ssh, whose command line is always the same, and says
 * everything else over that connection to a helper there (`assets/sandbox/sdd-remote-helper.ts`). It sends ordinary files, and
 * takes back ordinary files. What the work began from is written down here, and only that is believed afterwards.
 */

// --- remotes.yaml ---------------------------------------------------------------------------------------------------------------------

export interface RemoteNodeTarget {
  name: string;
  host: string;
  port: number;
  user: string;
  identityFile?: string;
  knownHostsFile: string;
  /** Digest of the entries for this host and port. A computer with another key is another computer. */
  knownHostsFingerprint: string;
  helper: string;
  stageRoot: string;
  engine: "docker" | "podman";
  runtime: SandboxRuntimeMode;
  image?: string;
  playwrightImage?: string;
  requireImageDigest: boolean;
  allowModelCredentials: boolean;
  /** Of the files, in each direction. */
  maxTransferBytes: number;
  connectTimeoutSec: number;
}

const FIELDS = [
  "transport", "host", "port", "user", "identity_file", "known_hosts_file", "remote_helper", "remote_stage_root", "engine", "runtime", "image", "playwright_image", "require_image_digest", "allow_model_credentials", "max_transfer_bytes",
  "connect_timeout_sec",
];
const DEFAULT_TRANSFER_BYTES = 64 * 1024 * 1024;
const MAX_TRANSFER_BYTES = 4 * 1024 ** 3;
const WHAT = "remote nodes";
/** A name or an address, IPv6 included. Nothing that ssh could take for an option, a user or a port. */
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7})$/i;
const USER_RE = /^[a-z_][a-z0-9._-]{0,63}$/i;
const READABLE_BY_OTHERS = 0o066;

/** One pattern of `known_hosts`, as ssh reads it. */
function matchesHost(patterns: string, wanted: string): boolean {
  if (patterns.startsWith("|1|")) {
    const [, , salt, hash] = patterns.split("|");
    if (!salt || !hash) return false;
    return crypto.createHmac("sha1", Buffer.from(salt, "base64")).update(wanted).digest("base64") === hash;
  }
  let isIn = false;
  for (const raw of patterns.split(",")) {
    const isNot = raw.startsWith("!");
    const pattern = (isNot ? raw.slice(1) : raw).toLowerCase();
    const re = new RegExp(`^${[...pattern].map((c) => (c === "*" ? ".*" : c === "?" ? "." : RegExp.escape(c))).join("")}$`);
    if (!re.test(wanted)) continue;
    if (isNot) return false;
    isIn = true;
  }
  return isIn;
}

/** Digest of the lines of a `known_hosts` file that are about a computer. Throws when there is none, because then nobody could tell whether it is the right one. */
export function fingerprintKnownHosts(text: string, host: string, port: number, file: string): string {
  const wanted = (port === 22 ? host : `[${host}]:${port}`).toLowerCase();
  const matched = text.split(/\r?\n/).map((line) => line.trim().split(/\s+/)).filter((words) => {
    const [patterns, type, key] = words[0]?.startsWith("@") ? words.slice(1) : words;
    return words[0] !== "" && !words[0].startsWith("#") && Boolean(type) && /^[A-Za-z0-9+/]+=*$/.test(key ?? "") && matchesHost(patterns, wanted);
  });
  if (!matched.some((words) => words[0] !== "@revoked")) throw new RunError("settings", `${file} has no key of ${wanted}. Get it, compare it with the one on that computer itself, and add it: ssh-keyscan -p ${port} ${host}`);
  // Without the comment, and in one order: neither says anything about the computer
  const lines = matched.map((words) => (words[0].startsWith("@") ? [words[0], ...words.slice(2, 4)] : words.slice(1, 3)).join(" "));
  return crypto.createHash("sha256").update([...new Set(lines)].sort().join("\n")).digest("hex");
}

const readKnownHosts = (file: string, host: string, port: number): string =>
  fingerprintKnownHosts(readRegularFileBounded(assertOperatorFile(file, "known_hosts_file"), 4 * 1024 * 1024).toString("utf8"), host, port, file);

function readNode(name: string, raw: unknown, rootDir: string | null): RemoteNodeTarget {
  const where = `${REMOTES_FILE} of this computer: remote '${name}'`;
  if (!REMOTE_NODE_NAME_RE.test(name)) throw new RunError("settings", `${where} has an invalid name. Use small letters, digits, '_' or '-'.`);
  if (!isMapping(raw)) throw new RunError("settings", `${where} must be a mapping.`);
  const read = new EntryReader(raw, where, FIELDS);
  if (read.oneOf("transport", ["ssh"]) === undefined) read.wrong("needs transport: ssh.");
  read.needText("host");
  const host = read.matching("host", HOST_RE, "the name or address of a computer")!;
  const port = read.whole("port", 1, 65_535) ?? 22;
  read.needText("user");
  const user = read.matching("user", USER_RE, "the name of a user")!;
  const remotePath = (field: "remote_helper" | "remote_stage_root"): string => {
    const value = read.needText(field);
    return isRemotePath(value) ? value : read.wrong(`: ${field} must be an absolute path of letters, digits, '.', '_' and '-', without '..', not ${JSON.stringify(value)}.`);
  };
  const helper = remotePath("remote_helper");
  const stageRoot = remotePath("remote_stage_root");
  if (stageRoot.split("/").length < 3) read.wrong(`: remote_stage_root must be a folder for sdd alone, for example /var/tmp/sdd-remote, not '${stageRoot}'.`);
  const engine = read.oneOf("engine", ["docker", "podman"]) ?? read.wrong("needs engine: docker or podman.");
  const image = read.matching("image", IMAGE_RE, "the name of an image");
  const playwrightImage = read.matching("playwright_image", IMAGE_RE, "the name of an image");
  const identityFile = read.text("identity_file");
  if (identityFile !== undefined) assertOperatorFile(identityFile, `${where}: identity_file`, { rootDir, forbiddenMode: READABLE_BY_OTHERS, outsideRepositories: true });
  const knownHostsFile = assertOperatorFile(read.needText("known_hosts_file"), `${where}: known_hosts_file`, { rootDir, outsideRepositories: true });
  return {
    name, host, port, user, helper, stageRoot, engine, knownHostsFile, knownHostsFingerprint: readKnownHosts(knownHostsFile, host, port), ...(identityFile ? { identityFile } : {}),
    runtime: read.oneOf("runtime", ["runc", "runsc"]) ?? "runc", ...(image ? { image } : {}), ...(playwrightImage ? { playwrightImage } : {}),
    requireImageDigest: read.flag("require_image_digest") ?? true, allowModelCredentials: read.flag("allow_model_credentials") ?? false,
    maxTransferBytes: read.whole("max_transfer_bytes", 1_024, MAX_TRANSFER_BYTES) ?? DEFAULT_TRANSFER_BYTES, connectTimeoutSec: read.whole("connect_timeout_sec", 1, 120) ?? 15,
  };
}

/** The entry of a name that somebody asked for. Never makes a file, and never falls back to anything. */
export function loadRemoteNode(name: string, rootDir: string | null): RemoteNodeTarget {
  const wrong = (message: string): never => {
    throw new RunError("settings", message);
  };
  const top = readOperatorRegistry(REMOTES_FILE, rootDir, WHAT);
  if (top === null) return wrong(`The remote node '${name}' was asked for, and this computer has no ${REMOTES_FILE} in its global state folder. Nothing runs here instead.`);
  const { remotes, ...others } = top;
  const [other] = Object.keys(others);
  if (other !== undefined) wrong(`${REMOTES_FILE} of this computer has an unknown setting '${other}'. There is only remotes.`);
  if (!isMapping(remotes)) return wrong(`${REMOTES_FILE} of this computer must have a mapping 'remotes', with an entry for each name.`);
  if (!Object.hasOwn(remotes, name)) return wrong(`${REMOTES_FILE} of this computer has no remote node '${name}'. There: ${Object.keys(remotes).join(", ") || "none"}. Nothing runs here instead.`);
  return readNode(name, remotes[name], rootDir);
}

/** What a proof from there is bound to, next to the engine and the image. */
export interface RemoteIdentity {
  remoteNodeId: string;
  remoteHost: string;
  remotePort: number;
  knownHostsFingerprint: string;
}
export const remoteIdentityOf = ({ name, host, port, knownHostsFingerprint }: RemoteNodeTarget): RemoteIdentity => ({ remoteNodeId: name, remoteHost: host, remotePort: port, knownHostsFingerprint });

// --- ssh --------------------------------------------------------------------------------------------------------------------------------

/**
 * The whole command line. It has nothing in it that belongs to a run, and nothing of the settings that a person has for ssh:
 * no other keys, no forwarding, no program to start, no connection that somebody else opened.
 */
export function sshArgv(node: RemoteNodeTarget): string[] {
  return [
    "ssh", "-F", "/dev/null",
    "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${node.knownHostsFile}`, "-o", "IdentitiesOnly=yes", "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes",
    "-o", "PermitLocalCommand=no", "-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "ControlPersist=no", "-o", `ConnectTimeout=${node.connectTimeoutSec}`,
    // Or a key of /etc/ssh would count that is not in the fingerprint, and the server could add keys to our file
    "-o", "GlobalKnownHostsFile=/dev/null", "-o", "UpdateHostKeys=no", "-o", "RequestTTY=no",
    // A connection that is gone is noticed after a minute
    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4",
    "-p", String(node.port), ...(node.identityFile ? ["-i", node.identityFile] : []), "--", `${node.user}@${node.host}`, node.helper,
  ];
}

/** Only what ssh itself needs. It gets none of our keys, not even in its environment. */
const sshEnv = (): Record<string, string> =>
  Object.fromEntries(["PATH", "HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "SSH_AUTH_SOCK"].flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));

/** A path with a space or a `%` would be read by ssh as something else. */
function assertConnectable(node: RemoteNodeTarget): void {
  for (const file of [node.knownHostsFile, node.identityFile]) if (file && /[\s%"'~$\\]/.test(file)) throw new RunError("settings", `Remote node '${node.name}': ssh cannot take the path '${file}'. Use one without spaces and without %, ~, $, quotes and backslashes.`);
  const now = readKnownHosts(node.knownHostsFile, node.host, node.port);
  if (now !== node.knownHostsFingerprint) throw new SandboxUnavailableError(`Remote node '${node.name}': the keys of ${node.host} in ${node.knownHostsFile} have changed since this run began. Nothing was sent.`);
}

const about = (node: RemoteNodeTarget): string => `Remote node '${node.name}' (${node.host}:${node.port})`;
const PROBE_TIMEOUT_MS = 120_000;
const REMOVE_TIMEOUT_MS = 45_000;
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;

function readAnswer(node: RemoteNodeTarget, bytes: Buffer, stderr: string): RemoteFrame {
  const frames: RemoteFrame[] = [];
  let problem = "";
  try {
    if (bytes.length > MAX_ANSWER_BYTES) throw new Error("it answered with too much");
    new FrameReader(0, (frame) => frames.push(frame)).push(bytes);
  } catch (err) {
    problem = err instanceof Error ? err.message : String(err);
  }
  const [first, last] = frames;
  if (first?.t === "error") throw new SandboxUnavailableError(`${about(node)} refused: ${first.message}`);
  if (problem || !first || last?.t !== "end") throw new SandboxUnavailableError(`${about(node)} did not answer: ${problem || stderr.trim().slice(-600) || "the connection ended"}. Look at it with: sdd factory doctor --remote-node ${node.name}`);
  return first;
}

type SmallRequest = Exclude<RemoteRequest, RemoteRunRequest>;
const lineOf = (request: RemoteRequest): Buffer => Buffer.from(`${JSON.stringify(request)}\n`, "utf8");

/** Before a run begins there is nothing else to look after, so this waits. */
function askSync(node: RemoteNodeTarget, request: SmallRequest, timeoutMs: number): RemoteFrame {
  assertConnectable(node);
  let said: ReturnType<typeof runCommand>;
  try {
    said = runCommand(sshArgv(node), { env: sshEnv(), stdin: lineOf(request), timeout: timeoutMs, killSignal: "SIGKILL" });
  } catch (err) {
    throw new SandboxUnavailableError(`${about(node)}: ssh cannot be started: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (said.timedOut) throw new SandboxUnavailableError(`${about(node)} did not answer within ${timeoutMs} ms.`);
  return readAnswer(node, said.stdout, said.stderr.toString());
}

/** While other containers run, this program has them to look after. */
async function askLater(node: RemoteNodeTarget, request: SmallRequest, timeoutMs: number): Promise<RemoteFrame> {
  assertConnectable(node);
  const proc = Bun.spawn(sshArgv(node), { env: sshEnv(), stdin: lineOf(request), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
  try {
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited]);
    return readAnswer(node, Buffer.from(stdout), stderr);
  } finally {
    clearTimeout(timer);
  }
}

// --- What is there ------------------------------------------------------------------------------------------------------------------------

export function probeRemoteNode(node: RemoteNodeTarget, of: { runtime: SandboxRuntimeMode; image: string; playwrightImage?: string | null; programs?: string[] }): RemoteProbeAnswer {
  const answer = askSync(node, { v: REMOTE_PROTOCOL, action: "probe", engine: node.engine, runtime: of.runtime, image: of.image, playwrightImage: of.playwrightImage ?? null, programs: of.programs ?? [] }, PROBE_TIMEOUT_MS);
  if (answer.t !== "probe" || typeof answer.capabilities !== "object" || answer.capabilities === null || typeof answer.programs !== "object" || answer.programs === null) throw new SandboxUnavailableError(`${about(node)} gave an answer that nobody asked for.`);
  return { ...answer, capabilities: { ...answer.capabilities, warnings: Array.isArray(answer.capabilities.warnings) ? answer.capabilities.warnings.map(String) : [] } };
}

/** True only when the container is surely gone there. Its folder is deleted then, too. */
export async function removeRemoteContainer(node: RemoteNodeTarget, name: string): Promise<boolean> {
  try {
    const answer = await askLater(node, { v: REMOTE_PROTOCOL, action: "exec-remove", engine: node.engine, name, stageRoot: node.stageRoot }, REMOVE_TIMEOUT_MS);
    return answer.t === "removed" && answer.names.includes(name);
  } catch (err) {
    process.stderr.write(`[sandbox] ${err instanceof Error ? err.message : String(err)} The container ${name} may still run there.\n`);
    return false;
  }
}

/** The same as `reapOrphanedSandboxContainers`: only what a program of this computer has left there that is surely gone. */
export function reapRemoteContainers(node: RemoteNodeTarget, isAlive: (pid: number, startTime: string | null) => boolean): string[] {
  const base = { v: REMOTE_PROTOCOL, action: "reap", engine: node.engine, stageRoot: node.stageRoot } as const;
  const found = askSync(node, base, REMOVE_TIMEOUT_MS);
  const isOurs = (left: RemoteLeftover) => left?.owner?.host === os.hostname() && Number.isInteger(left.owner.pid) && !isAlive(left.owner.pid, left.owner.startTime || null);
  const gone = found.t === "left" && Array.isArray(found.containers) ? found.containers.filter(isOurs).map(({ name }) => name) : [];
  if (gone.length === 0) return [];
  const removed = askSync(node, { ...base, remove: gone }, REMOVE_TIMEOUT_MS + 15_000 * gone.length);
  return removed.t === "removed" ? removed.names.filter((name) => gone.includes(name)) : [];
}

// --- What is sent ----------------------------------------------------------------------------------------------------------------------------

/** A folder as it goes to another computer, and what it was. */
export interface RemoteExport {
  dir: string;
  /** Its name in the archive. */
  top: string;
  entries: TarEntry[];
  /** Only what was sent. */
  manifest: WorkspaceManifest;
  isExcluded: (rel: string) => boolean;
  bytes: number;
}

/**
 * Collects what may leave this computer of a folder: never a file that can hold a secret, whether git tracks it or not, never
 * what git ignores (except `.sdd/initiatives/`, which agents need), and nothing named `.git`. When git cannot say what it
 * ignores, nothing is sent at all.
 */
export function exportWorkspace(dir: string, top: string, maxBytes: number): RemoteExport {
  const { isComplete, ignored, tracked } = inspectRepoVisibility(dir);
  if (!isComplete && enclosingRepository(fs.realpathSync(dir))) throw new RunError("environment", `Git cannot say which files of ${dir} it tracks and ignores, so nobody knows which of them may be sent to another computer. Nothing was sent.`);
  const isExcluded = (rel: string): boolean => isLocalSecretPath(rel) || isExcludedPath(rel, ignored, tracked);
  const entries: TarEntry[] = [{ kind: "dir", path: top }];
  const manifest: WorkspaceManifest = new Map();
  let bytes = 0;
  for (const found of walk(dir, ({ name, rel }) => !isGitName(name) && !isExcluded(rel))) {
    const { rel, abs, kind, name } = found;
    if (isGitName(name) || isExcluded(rel)) continue;
    if (entries.length >= MAX_REMOTE_ENTRIES) throw new RunError("settings", `${dir} has more than ${MAX_REMOTE_ENTRIES} files and folders, too many to send to another computer.`);
    if (kind === "dir") {
      entries.push({ kind, path: `${top}/${rel}` });
      manifest.set(rel, { kind });
    } else if (kind === "symlink") {
      const target = fs.readlinkSync(abs);
      if (symlinkLeadsTo(rel, target) === null) throw new RunError("settings", `The symlink '${rel}' leads out of ${dir} (to '${target}'), so the folder is not sent to another computer. Replace it by what it leads to, or remove it.`);
      entries.push({ kind, path: `${top}/${rel}`, target });
      manifest.set(rel, { kind, target });
    } else if (kind === "file") {
      bytes += fs.lstatSync(abs).size;
      if (bytes > maxBytes) throw new RunError("settings", `${dir} has more than the ${maxBytes} bytes that max_transfer_bytes of the remote node allows ('${rel}' was too much). Allow more there, or let git ignore what is not needed.`);
      const data = readRegularFileBounded(abs, maxBytes);
      const mode = fs.lstatSync(abs).mode & 0o777;
      entries.push({ kind, path: `${top}/${rel}`, mode: mode & 0o111 ? 0o755 : 0o644, data });
      manifest.set(rel, { kind, mode, sha256: crypto.createHash("sha256").update(data).digest("hex") });
    } // Sockets and pipes belong to a program that runs here
  }
  return { dir, top, entries, manifest, isExcluded, bytes };
}

/**
 * What the work began from, as far as it differs from what is there now, as ordinary files: with it the helper makes a
 * repository in which `git diff` says the same as here. The same files are left out as everywhere.
 */
function sinceBase(dir: string, isExcluded: (rel: string) => boolean, manifest: WorkspaceManifest, maxBytes: number): { older: TarEntry[]; added: string[] } {
  if (!fs.lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false })?.isDirectory()) return { older: [], added: [] };
  const git = (args: string[]): Buffer => {
    const run = runCommand(["git", ...SAFE_GIT_CONFIG_FLAGS, ...args], { cwd: dir });
    if (run.exitCode !== 0) throw new RunError("environment", `git ${args[0]} failed in ${dir}, so nobody knows what the work began from: ${run.stderr.toString().trim().slice(0, 300)}`);
    return run.stdout;
  };
  const names = (out: Buffer): string[] => out.toString("utf8").split("\0").filter(Boolean);
  const isSent = (rel: string): boolean => !isExcluded(rel) && !rel.split("/").some(isGitName);
  const entries: TarEntry[] = [];
  const added = new Set(names(git(["ls-files", "--others", "--exclude-standard", "-z"])));
  const changed = names(git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-status", "-z", "HEAD", "--"]));
  let bytes = 0;
  for (let i = 0; i + 1 < changed.length; i += 2) {
    const [status, rel] = [changed[i], changed[i + 1]];
    if (status === "A") added.add(rel);
    if (status === "A" || !isSent(rel)) continue;
    const [, mode] = /^(\d{6}) blob /.exec(git(["ls-tree", "HEAD", "--", rel]).toString("utf8")) ?? [];
    if (mode !== "100644" && mode !== "100755") continue; // It was a symlink or a submodule
    const data = git(["cat-file", "blob", `HEAD:./${rel}`]);
    bytes += data.length;
    if (bytes > maxBytes) throw new RunError("settings", `What was changed in ${dir} is more than the ${maxBytes} bytes that max_transfer_bytes of the remote node still allows.`);
    entries.push({ kind: "file", path: `base/${rel}`, mode: mode === "100755" ? 0o755 : 0o644, data });
  }
  return { older: entries.length > 0 ? [{ kind: "dir", path: "base" }, ...entries] : [], added: [...added].filter((rel) => isSent(rel) && manifest.has(rel)) };
}

// --- What comes back ---------------------------------------------------------------------------------------------------------------------------

/**
 * Takes over what a container left, from an archive that nobody trusts. All of it is looked at before the first byte is
 * written, then unpacked into a new folder, and compared there with what was sent. Only ordinary files that were added, changed
 * or deleted come into the folders here. Throws a `RunError`, and then nothing has changed.
 */
export function takeOverArchive(archive: Uint8Array, links: unknown, exports: RemoteExport[], maxBytes: number): SyncedFiles[] {
  const refuse = (message: string): never => {
    throw new RunError("check-failed", `What came back from the other computer was not taken over: ${message}`);
  };
  const byTop = new Map(exports.map((sent) => [sent.top, sent]));
  const splitTop = (file: string): [sent: RemoteExport | undefined, rel: string] => {
    const at = file.indexOf("/");
    return [byTop.get(at === -1 ? file : file.slice(0, at)), at === -1 ? "" : file.slice(at + 1)];
  };
  let entries: TarEntry[];
  try {
    entries = readTar(archive, {
      maxEntries: MAX_REMOTE_ENTRIES, maxBytes,
      refusePath: (file) => {
        const [sent, rel] = splitTop(file);
        if (!sent) return "is in no folder that was sent";
        if (rel.split("/").some(isGitName)) return "is git metadata";
        return rel !== "" && isLocalSecretPath(rel) ? "is a file that can hold a secret" : null;
      },
    });
  } catch (err) {
    return refuse(err instanceof TarError ? err.message : String(err));
  }
  // Those that were sent and are as they were. They are told apart from the archive, in which every symlink is an error
  if (!Array.isArray(links)) return refuse("the list of its symlinks cannot be read.");
  const kept: Array<{ sent: RemoteExport; rel: string; target: string }> = [];
  /** Every path that the archive has something at, folders above it included. */
  const files = new Set(entries.flatMap(({ path: file }) => file.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"))));
  for (const link of links as unknown[]) {
    const [file, target] = Array.isArray(link) ? (link as unknown[]) : [];
    const [sent, rel] = typeof file === "string" ? splitTop(file) : [undefined, ""];
    const known = sent?.manifest.get(rel);
    if (!sent || known?.kind !== "symlink" || known.target !== target || files.has(file as string)) return refuse(`it made or changed the symlink '${String(file).slice(0, 200)}', and symlinks are not taken over.`);
    kept.push({ sent, rel, target: known.target });
  }

  const fresh = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-remote-return-"))); // Always 0700, and empty
  try {
    for (const sent of exports) fs.mkdirSync(path.join(fresh, sent.top), { mode: 0o700 });
    for (const entry of entries) {
      const file = path.join(fresh, entry.path);
      if (entry.kind === "dir") fs.mkdirSync(file, { recursive: true, mode: 0o755 });
      else if (entry.kind === "file") {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
        const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), entry.mode);
        try {
          fs.writeFileSync(fd, entry.data);
          fs.fchmodSync(fd, entry.mode);
        } finally {
          fs.closeSync(fd);
        }
      }
    }
    // Last, and only our own: nothing was written through one
    for (const { sent, rel, target } of kept) {
      const file = path.join(fresh, sent.top, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.symlinkSync(target, file);
    }
    return exports.map((sent) => syncTree(path.join(fresh, sent.top), sent.dir, sent.manifest, sent.isExcluded));
  } catch (err) {
    if (err instanceof RunError) throw err;
    return refuse(err instanceof Error ? err.message : String(err)); // Two names that are one file on this computer, for example
  } finally {
    removeTree(fresh);
  }
}

// --- One container there --------------------------------------------------------------------------------------------------------------------------

/** What a program that was started here looks like, as far as anybody needs it. */
export interface RemoteChild {
  /** Of ssh. Whoever ends that has not ended the container. */
  pid: number;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  /** SIGTERM asks for the container to be removed, and SIGKILL closes the connection. */
  kill: (signal?: string) => void;
}
export interface RemoteRun {
  child: RemoteChild;
  containerName: string;
  /** Whether the container is surely gone. When the connection did not say so, this asks in another one. Resolves once `child` has ended. */
  confirmGone: () => Promise<boolean>;
  /** Why the run says nothing about the command: the connection was lost, or nothing was started. Null: it does. */
  problem: () => string | null;
  /** What the other side says about the end. Null: it did not say. */
  endedBecause: () => "exit" | "timeout" | "abort" | null;
  /** Takes over what the container left. Throws unless it is surely gone and has ended by itself. */
  takeOver: () => SyncedFiles[];
}
export interface RemoteCommand {
  imageId: string;
  runtime: SandboxRuntimeMode;
  /** Becomes `/work` there. It must be a copy that is thrown away. */
  mountDir: string;
  readOnly: boolean;
  extraMounts: Array<{ hostPath: string; containerPath: string; readOnly?: boolean }>;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  network: "none" | "egress-proxy";
  allowDomains: string[];
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  timeoutMs: number;
  labels?: { goal?: string; run?: string };
  auditLogPath?: string;
}

/** On top of the time of the command: to connect, to send the files there and back, and to remove the container. */
const OVERHEAD_MS = 10 * 60_000;
/** For the helper to remove a container that nobody wants any more, and to say so. */
const ABORT_TIMEOUT_MS = 30_000;

/** Sends a folder to a node and starts a command on it there. Everything that can be wrong with the folder is found before anybody connects. */
export function startRemoteRun(node: RemoteNodeTarget, command: RemoteCommand): RemoteRun {
  const { maxTransferBytes: maxBytes } = node;
  const work = exportWorkspace(command.mountDir, "work", maxBytes);
  const mounts = command.extraMounts.map((mount, i) => exportWorkspace(mount.hostPath, `m${i}`, maxBytes));
  const base = sinceBase(command.mountDir, work.isExcluded, work.manifest, maxBytes);
  const sentBytes = [work, ...mounts].reduce((sum, { bytes }) => sum + bytes, 0) + base.older.reduce((sum, entry) => sum + (entry.kind === "file" ? entry.data.byteLength : 0), 0);
  if (sentBytes > maxBytes) throw new RunError("settings", `${command.mountDir} and what the work began from are more than the ${maxBytes} bytes that max_transfer_bytes of the remote node allows.`);
  let payload: Buffer;
  try {
    payload = writeTar([...work.entries, ...mounts.flatMap(({ entries }) => entries), ...base.older]);
  } catch (err) {
    throw new RunError("settings", `${command.mountDir} cannot be sent to another computer: ${err instanceof Error ? err.message : String(err)}`);
  }
  const containerName = newContainerName("generic");
  const request: RemoteRunRequest = {
    v: REMOTE_PROTOCOL, action: "run", engine: node.engine, runtime: command.runtime, imageId: command.imageId, name: containerName, stageRoot: node.stageRoot, owner: thisProgram(), labels: command.labels ?? {},
    argv: command.argv, cwd: command.cwd, readOnly: command.readOnly, env: command.env, network: command.network,
    allowDomains: command.network === "none" ? [] : command.allowDomains.length > 0 ? command.allowDomains : [...DEFAULT_LLM_ALLOW_DOMAINS],
    memory: command.memory ?? null, cpus: command.cpus ?? null, pidsLimit: command.pidsLimit ?? null, timeoutMs: command.timeoutMs, mounts: command.extraMounts.map((mount) => ({ to: mount.containerPath, readOnly: mount.readOnly === true })),
    addedSinceBase: base.added, maxTransferBytes: maxBytes, payloadBytes: payload.length,
  };
  const returned = [...(command.readOnly ? [] : [work]), ...mounts.filter((_, i) => !command.extraMounts[i].readOnly)];

  assertConnectable(node);
  const proc = Bun.spawn(sshArgv(node), { env: sshEnv(), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const got = { started: false, ended: false, exit: null as Extract<RemoteFrame, { t: "exit" }> | null, error: null as string | null, refused: null as string | null, links: null as unknown, tree: null as Buffer | null };

  const outputs = { stdout: null as ReadableStreamDefaultController<Uint8Array> | null, stderr: null as ReadableStreamDefaultController<Uint8Array> | null };
  const streamOf = (which: "stdout" | "stderr") =>
    new ReadableStream<Uint8Array>({
      start: (controller) => void (outputs[which] = controller),
      cancel: () => void (outputs[which] = null),
    });
  const child = { stdout: streamOf("stdout"), stderr: streamOf("stderr") };
  const say = (which: "stdout" | "stderr", bytes: Uint8Array): void => {
    try {
      outputs[which]?.enqueue(bytes);
    } catch {
      outputs[which] = null; // Nobody reads it any more
    }
  };

  const frames = new FrameReader(archiveLimit(maxBytes), (frame, data) => {
    if (got.ended) throw new Error("it went on after its end");
    if (frame.t === "started") got.started = true;
    else if (frame.t === "out" && !got.exit) say(frame.s === "stderr" ? "stderr" : "stdout", new Uint8Array(data));
    else if (frame.t === "exit" && Number.isInteger(frame.code)) got.exit = frame;
    else if (frame.t === "error") got.error = String(frame.message);
    else if (frame.t === "refused") got.refused = String(frame.reason);
    else if (frame.t === "links") got.links = JSON.parse(data.toString("utf8"));
    else if (frame.t === "tree") got.tree = Buffer.from(data);
    else if (frame.t === "audit") appendAudit(command.auditLogPath, node, data);
    else if (frame.t === "end") got.ended = true;
    else throw new Error(`it sent '${frame.t}', which nobody asked for`);
  });

  let broken: string | null = null;
  let isAborted = false;
  let impatience: ReturnType<typeof setTimeout> | undefined;
  const closeInput = (): void => {
    try {
      Promise.resolve(proc.stdin.end()).catch(() => {});
    } catch {
      // It is closed
    }
  };
  /** The helper takes the end of its input for "remove the container", and answers whether it could. */
  const abort = (): void => {
    if (isAborted) return;
    isAborted = true;
    closeInput();
    impatience = setTimeout(() => proc.kill("SIGKILL"), ABORT_TIMEOUT_MS); // Then another connection has to find out
  };
  const reading = (async () => {
    try {
      for await (const chunk of proc.stdout) frames.push(chunk);
    } catch (err) {
      broken = err instanceof Error ? err.message : String(err);
      proc.kill("SIGKILL");
    }
  })();
  let ownErrors = "";
  const complaining = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) ownErrors = (ownErrors + decoder.decode(chunk, { stream: true })).slice(-4_000);
  })().catch(() => {});
  const guard = setTimeout(() => proc.kill("SIGKILL"), command.timeoutMs + node.connectTimeoutSec * 1_000 + OVERHEAD_MS);

  try {
    proc.stdin.write(lineOf(request));
    proc.stdin.write(payload);
    Promise.resolve(proc.stdin.flush()).catch(() => {}); // Its end says what went wrong
  } catch {
    // The same
  }

  const problem = (): string | null => {
    if (got.error !== null) return `${about(node)} refused: ${got.error}`;
    if (broken === null && got.ended && got.exit) return null;
    return `${about(node)}: ${broken ?? "the connection ended before the command had"}${ownErrors.trim() ? ` (${ownErrors.trim().slice(-600)})` : ""}.`;
  };
  const exited = (async (): Promise<number> => {
    await Promise.all([reading, proc.exited]);
    await Promise.race([complaining, Bun.sleep(500)]);
    clearTimeout(guard);
    clearTimeout(impatience);
    closeInput();
    const wrong = problem();
    if (wrong) say("stderr", Buffer.from(`${wrong}\n`));
    for (const which of ["stdout", "stderr"] as const) {
      try {
        outputs[which]?.close();
      } catch {
        // It was cancelled
      }
      outputs[which] = null;
    }
    return wrong ? 255 : got.exit!.code;
  })();

  let confirming: Promise<boolean> | undefined;
  const confirmGone = (): Promise<boolean> =>
    (confirming ??= exited.then(() => {
      if (broken === null && got.ended && got.exit?.removed === true) return true;
      if (broken === null && got.ended && got.error !== null && !got.started) return true; // Nothing was started
      return removeRemoteContainer(node, containerName);
    }));

  return {
    containerName, confirmGone, problem, endedBecause: () => got.exit?.why ?? null,
    child: { pid: proc.pid, ...child, exited, kill: (signal) => (signal === "SIGKILL" || signal === "9" ? proc.kill("SIGKILL") : abort()) },
    takeOver: () => {
      if (problem() !== null || got.exit?.removed !== true || got.exit.why !== "exit") throw new RunError("environment", `Nothing is taken over from ${about(node)}: its container has not ended by itself, or may still run.`);
      if (got.refused !== null) throw new RunError("check-failed", `What the container on ${about(node)} left was not taken over: ${got.refused}.`);
      if (returned.length === 0) return [];
      if (!got.tree) throw new RunError("environment", `${about(node)} did not send back what the container left.`);
      return takeOverArchive(got.tree, got.links, returned, maxBytes);
    },
  };
}

/** What the egress filter there let through and refused, next to what the one here does. Never through a symlink. */
function appendAudit(file: string | undefined, node: RemoteNodeTarget, data: Buffer): void {
  if (!file) return;
  const lines = data.toString("utf8").split("\n").flatMap((line) => {
    try {
      return line ? [JSON.stringify({ ...(JSON.parse(line) as object), remoteNode: node.name })] : [];
    } catch {
      return [];
    }
  });
  if (lines.length === 0) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW = 0 } = fs.constants;
    const fd = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600);
    try {
      if (fs.fstatSync(fd).isFile()) fs.writeSync(fd, `${lines.join("\n")}\n`);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // A log that cannot be written does not stop the run
  }
}


