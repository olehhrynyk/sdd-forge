import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RunError } from "../factory/problems.ts";
import { getProcessStartTime, isProcessAliveWithIdentity } from "../process-identity.ts";
import { runCommand } from "../run-command.ts";
import { assertEnvLine, prepareSandboxCredentials, refuseResolverEnvValues, type SandboxProviderKind, validateContainedEnv, validateHostEnvAllowlist } from "./credentials.ts";
import { PROXY_USER, startEgressProxy, type RunningEgressProxy } from "./egress-proxy.ts";
import { DEFAULT_LLM_ALLOW_DOMAINS, type SandboxNetworkPolicy } from "./net-policy.ts";

export type SandboxEngineMode = "host" | "docker" | "podman";
export type SandboxRuntimeMode = "runc" | "runsc";

export interface SandboxConfig {
  mode?: SandboxEngineMode;
  runtime?: SandboxRuntimeMode;
  /** Digest-pinned or explicit container image for Factory CLI workers. */
  image?: string;
  /** Digest-pinned or explicit Playwright container image for Black-Box QA UI specs. */
  playwright_image?: string;
  network?: {
    /** Network mode inside container: `none` (zero network) or `egress-proxy` (filtered allowlist). */
    mode?: "none" | "egress-proxy";
    allow_domains?: string[];
    allow_loopback_ports?: number[];
  };
  pass_env?: string[];
  memory?: string;
  cpus?: string;
  pids_limit?: number;
  /** Only images that are named with their digest (`image@sha256:...`). */
  require_image_digest?: boolean;
  /** Only steps without any network. A filter that a container is merely told about does not count. */
  require_strict_network?: boolean;
}

/**
 * How the network of a container is confined. `none`: the kernel gives it no network at all. `proxy-env-only`: it has a network
 * and is told to use our filter. Programs that respect `HTTPS_PROXY` are filtered and written down; one that does not can
 * reach whatever the engine's network reaches, services of this computer included.
 */
export type NetworkEnforcement = "none" | "proxy-env-only";

export interface SandboxCapabilitiesReport {
  platform: NodeJS.Platform;
  engine: "docker" | "podman" | "none";
  available: boolean;
  version?: string;
  rootless?: boolean;
  runscAvailable: boolean;
  runscNote: string;
  imagePresent?: boolean;
  /** What the engine calls the image: it never changes, whatever a tag points to later. */
  imageId?: string;
  warnings: string[];
}

/** Something that a container needs is not there. Nothing may run on this computer instead. */
export class SandboxUnavailableError extends RunError {
  constructor(message: string) {
    super("environment", message);
    this.name = "SandboxUnavailableError";
  }
}

/** Nobody knows whether the container has ended, so what it can write to must neither be read nor deleted. */
export class ContainerNotRemovedError extends RunError {
  constructor(message: string) {
    super("environment", message);
    this.name = "ContainerNotRemovedError";
  }
}

export interface SandboxInvocation {
  args: string[];
  containerName: string;
  engine: "docker" | "podman";
  enforcementSummary: string;
  networkEnforcement: NetworkEnforcement;
  proxy?: RunningEgressProxy;
  cleanup: () => Promise<void>;
}

export const DEFAULT_WORKER_IMAGE = "sdd-forge-worker:local";
export const DEFAULT_PLAYWRIGHT_IMAGE = "mcr.microsoft.com/playwright:v1.52.0-noble";

export type SyncProbeRunner = (
  cmd: string[],
  timeoutMs: number,
) => { ok: boolean; stdout: string; stderr: string; timedOut?: boolean };

/** Total budget for informational probes (`qa detect`), where a slow engine is reported rather than waited for. */
export const SANDBOX_DETECT_BUDGET_MS = 2_000;
/** Total budget when a sandbox was explicitly requested: long enough for a cold engine, but never unbounded. */
export const SANDBOX_REQUIRED_BUDGET_MS = 15_000;
/** Limit for `docker rm -f`, which normally finishes in well under a second. */
export const SANDBOX_REMOVE_TIMEOUT_MS = 10_000;

export const defaultSyncProbe: SyncProbeRunner = (cmd, timeoutMs) => {
  try {
    const proc = runCommand(cmd, {
      env: process.env, // explicit: Bun otherwise resolves the binary with the PATH from process start
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    return {
      ok: proc.exitCode === 0,
      ...(proc.timedOut ? { timedOut: true } : {}),
      stdout: new TextDecoder().decode(proc.stdout).trim(),
      stderr: new TextDecoder().decode(proc.stderr).trim(),
    };
  } catch (err) {
    return { ok: false, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
  }
};

/**
 * Probes host container engine readiness (Docker/Podman), rootless status, Linux-only gVisor (`runsc`),
 * and local image availability — honestly reporting platform limits (e.g. macOS Docker Desktop has no native `runsc`).
 * All commands share one `budgetMs` deadline, so a cold or hung engine can never stall the caller beyond it.
 */
export function probeSandboxCapabilities(opts?: {
  preferredEngine?: SandboxEngineMode;
  runtime?: SandboxRuntimeMode;
  image?: string;
  platform?: NodeJS.Platform;
  probeRunner?: SyncProbeRunner;
  budgetMs?: number;
}): SandboxCapabilitiesReport {
  const platform = opts?.platform ?? process.platform;
  const probe = opts?.probeRunner ?? defaultSyncProbe;
  const budgetMs = opts?.budgetMs ?? SANDBOX_REQUIRED_BUDGET_MS;
  const deadline = performance.now() + budgetMs;
  const run = (cmd: string[]): ReturnType<SyncProbeRunner> => {
    const remainingMs = Math.floor(deadline - performance.now());
    return remainingMs > 0 ? probe(cmd, remainingMs) : { ok: false, stdout: "", stderr: "", timedOut: true };
  };
  const noResponse = `did not respond within the ${budgetMs}ms probe budget`;
  const warnings: string[] = [];

  const candidates: Array<"docker" | "podman"> =
    opts?.preferredEngine === "docker"
      ? ["docker"]
      : opts?.preferredEngine === "podman"
        ? ["podman"]
        : ["docker", "podman"];

  let engine: "docker" | "podman" | "none" = "none";
  let version: string | undefined;
  let rootless: boolean | undefined;
  let runscAvailable = false;
  let runscNote =
    platform === "linux"
      ? "gVisor (runsc) not detected in container runtime list"
      : `gVisor (runsc) is Linux-only and not supported natively on ${platform}`;

  for (const cand of candidates) {
    if (performance.now() >= deadline) {
      warnings.push(`'${cand}' was not checked: the ${budgetMs}ms probe budget was already used up.`);
      continue;
    }
    const ver = run([cand, "--version"]);
    if (!ver.ok) {
      if (ver.timedOut) warnings.push(`'${cand}' ${noResponse}.`);
      continue;
    }
    // Podman has other names for the same, and fails for the ones of Docker
    const info = run([cand, "info", "--format", cand === "podman" ? "rootless={{.Host.Security.Rootless}}|{{.Host.OCIRuntime.Name}}" : "{{.SecurityOptions}}|{{.Runtimes}}"]);
    if (!info.ok) {
      warnings.push(`'${cand}' CLI found (${ver.stdout}), but daemon ${info.timedOut ? noResponse : "is not reachable"}.`);
      continue;
    }
    engine = cand;
    version = ver.stdout;
    const rawInfo = info.stdout.toLowerCase();
    rootless = cand === "podman" && rawInfo.includes("rootless=") ? rawInfo.includes("rootless=true") : rawInfo.includes("rootless");
    // Podman only names the runtime it uses by default
    if (platform === "linux" && (rawInfo.includes("runsc") || (cand === "podman" && opts?.runtime === "runsc" && run(["runsc", "--version"]).ok))) {
      runscAvailable = true;
      runscNote = "gVisor (runsc) available on Linux host";
    }
    break;
  }

  let imagePresent: boolean | undefined;
  let imageId: string | undefined;
  if (engine !== "none" && opts?.image) {
    const imgCheck = run([engine, "image", "inspect", "--format", "{{.Id}}", opts.image]);
    imageId = imgCheck.ok ? readImageId(imgCheck.stdout) : undefined;
    imagePresent = imageId !== undefined;
    if (imgCheck.timedOut) {
      warnings.push(`Could not check sandbox image '${opts.image}': '${engine}' ${noResponse}.`);
    } else if (!imagePresent) {
      warnings.push(`Sandbox image '${opts.image}' is not present locally (build or pull before running).`);
    }
  }

  return {
    platform,
    engine,
    available: engine !== "none",
    version,
    rootless,
    runscAvailable,
    runscNote,
    imagePresent,
    imageId,
    warnings,
  };
}

/** Podman leaves `sha256:` out. */
function readImageId(stdout: string): string | undefined {
  const [, digest] = /^(?:sha256:)?([0-9a-f]{64})$/.exec(stdout.trim()) ?? [];
  return digest && `sha256:${digest}`;
}
export const isImageId = (value: string): boolean => /^sha256:[0-9a-f]{64}$/.test(value);

/** Runs a command of the engine without blocking this program, which has other containers and their proxies to look after. */
async function askEngine(args: string[], timeoutMs: number): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean } | null> {
  let timedOut = false;
  try {
    const proc = Bun.spawn(args, { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const texts = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, timeoutMs);
    const exitCode = await proc.exited;
    clearTimeout(timer);
    // Something it started can hold the pipe open for longer
    const [stdout, stderr] = await Promise.race([texts, Bun.sleep(250).then((): [string, string] => ["", ""])]);
    return { exitCode, stdout, stderr, timedOut };
  } catch {
    return null; // The program of the engine is not there
  }
}

const NO_SUCH_CONTAINER = /no such (?:container|object)|no container with/i;

/**
 * Forced removal of a sandbox container on watchdog timeout or run cancellation. Asynchronous because it runs inside the
 * watchdog: a blocking call would freeze every parallel worker, its egress proxy, and the SIGKILL escalation timer. Never
 * rejects. True only when the container is surely gone, so that what it could write to may be read; `false` comes with a
 * warning that it may still be running.
 */
export async function forceRemoveSandboxContainer(
  engine: "docker" | "podman",
  containerName: string,
  timeoutMs: number = SANDBOX_REMOVE_TIMEOUT_MS,
): Promise<boolean> {
  if (!containerName || !/^[a-zA-Z0-9._-]+$/.test(containerName)) return true;
  const removal = await askEngine([engine, "rm", "-f", containerName], timeoutMs);
  if (removal && !removal.timedOut && (removal.exitCode === 0 || NO_SUCH_CONTAINER.test(removal.stderr))) return true;
  if (removal && !removal.timedOut) {
    // `--rm` can have been faster, which some versions report as an error of another kind.
    // Require an EXPLICIT missing-container error; empty/ambiguous failures must return false so the stage is quarantined.
    const left = await askEngine([engine, "container", "inspect", "--format", "{{.Id}}", containerName], timeoutMs);
    const isGone = left !== null && !left.timedOut && left.exitCode !== 0 && left.stdout.trim() === "" && NO_SUCH_CONTAINER.test(left.stderr);
    if (isGone) return true;
  }
  const why = removal?.timedOut ? `did not finish within ${timeoutMs}ms` : `failed (${removal?.stderr.trim().slice(0, 200) || "the engine cannot be started"})`;
  process.stderr.write(`[sandbox] '${engine} rm -f ${containerName}' ${why}; the container may still be running. Once ${engine} responds, run it again.\n`);
  return false;
}

// --- Whose container it is ------------------------------------------------------------------------------------------------

export const SANDBOX_LABEL = "sdd.managed=true";
let ownStartTime: string | null | undefined;

/** The program that has to look after a container. */
export interface ContainerOwner {
  pid: number;
  startTime: string;
  host: string;
}
export const thisProgram = (): ContainerOwner => ({ pid: process.pid, startTime: (ownStartTime ??= getProcessStartTime(process.pid)) ?? "", host: os.hostname() });

/** So that a later run knows whether the program that started a container is gone. A process number means nothing on another host. */
function ownerLabels(extra: { goal?: string; run?: string } = {}, owner = thisProgram(), name?: string): string[] {
  const labels = [
    SANDBOX_LABEL, `sdd.owner-pid=${owner.pid}`, `sdd.owner-start=${owner.startTime}`, `sdd.owner-host=${owner.host}`,
    ...(name ? [`sdd.name=${name}`] : []),
    ...(extra.goal ? [`sdd.goal=${extra.goal}`] : []), ...(extra.run ? [`sdd.run=${extra.run}`] : []),
  ];
  return labels.flatMap((label) => ["--label", label]);
}

/**
 * Removes the containers of runs that were killed. One counts as left behind only when the program that started it, by number
 * and start time, is surely gone from this computer: whatever a living sibling runs stays, and so does what cannot be told.
 * Returns the ids that were removed.
 */
export function reapOrphanedSandboxContainers(
  engine: "docker" | "podman",
  opts: { isAlive?: (pid: number, startTime: string | null) => boolean; probeRunner?: SyncProbeRunner; timeoutMs?: number } = {},
): string[] {
  const { isAlive = isProcessAliveWithIdentity, probeRunner: probe = defaultSyncProbe, timeoutMs = SANDBOX_REMOVE_TIMEOUT_MS } = opts;
  const listed = probe([engine, "ps", "-aq", "--no-trunc", "--filter", `label=${SANDBOX_LABEL}`], timeoutMs);
  if (!listed.ok) return [];
  const label = (name: string) => `{{index .Config.Labels "${name}"}}`;
  const reaped: string[] = [];
  for (const id of listed.stdout.split(/\s+/).filter((word) => /^[0-9a-zA-Z_.-]+$/.test(word))) {
    const seen = probe([engine, "container", "inspect", "--format", ["sdd.owner-pid", "sdd.owner-start", "sdd.owner-host"].map(label).join("|"), id], timeoutMs);
    const [pid = "", startTime = "", host = ""] = seen.ok ? seen.stdout.trim().split("|") : [];
    if (!/^\d+$/.test(pid) || host !== os.hostname() || isAlive(Number(pid), startTime || null)) continue;
    if (probe([engine, "rm", "-f", id], timeoutMs).ok) reaped.push(id);
  }
  return reaped;
}

// --- Secrets --------------------------------------------------------------------------------------------------------------

const SECRET_DIR_PREFIX = "sdd-sbx-env-";
const secretDirs = new Set<string>();

function shredDir(dir: string): void {
  try {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (stat.isFile()) fs.writeFileSync(file, Buffer.alloc(stat.size));
    }
  } catch {
    // It is deleted all the same
  }
  fs.rmSync(dir, { recursive: true, force: true });
  secretDirs.delete(dir);
}
const shredAll = () => {
  for (const dir of secretDirs) shredDir(dir);
};

/** Variables for a container, in a file that only this user can read: what is in the arguments of a program, everybody can see. */
export function writeEnvFile(env: Record<string, string>): { file: string; remove: () => void } {
  for (const [name, value] of Object.entries(env)) assertEnvLine(name, value, "The container");
  if (secretDirs.size === 0) process.once("exit", shredAll);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${SECRET_DIR_PREFIX}${process.pid}-`)); // Always 0700
  secretDirs.add(dir);
  const file = path.join(dir, "env");
  fs.writeFileSync(file, Object.entries(env).map(([name, value]) => `${name}=${value}\n`).join(""), { flag: "wx", mode: 0o600 });
  return {
    file,
    remove: () => {
      shredDir(dir);
      if (secretDirs.size === 0) process.off("exit", shredAll);
    },
  };
}

/** The files of programs that were killed before they could do it. */
export function removeLeftSecrets(isAlive: (pid: number) => boolean = isProcessAliveWithIdentity): void {
  for (const name of fs.readdirSync(os.tmpdir())) {
    const [, pid] = new RegExp(`^${SECRET_DIR_PREFIX}(\\d+)-`).exec(name) ?? [];
    if (!pid || isAlive(Number(pid))) continue;
    const dir = path.join(os.tmpdir(), name);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat?.isDirectory() && stat.uid === process.getuid?.()) shredDir(dir);
  }
}

// --- One container --------------------------------------------------------------------------------------------------------

export interface ContainerHost {
  engine: "docker" | "podman";
  platform: NodeJS.Platform;
  rootless?: boolean;
  uid?: number;
  gid?: number;
}

/**
 * As whom the container runs: never as root, and on Linux as the person, because there the files of a mounted folder keep
 * their owner. Docker Desktop maps every user to the person, so any will do.
 */
export function containerUserArgs({ engine, platform, rootless, uid = process.getuid?.() ?? 10001, gid = process.getgid?.() ?? 10001 }: ContainerHost): string[] {
  if (engine === "podman" && rootless) return ["--userns=keep-id", "--user", `${uid}:${gid}`];
  if (platform !== "linux") return ["--user", "10001:10001"];
  if (uid === 0) throw new SandboxUnavailableError("Refusing to run a container as root: start sdd as an ordinary user, or use rootless Podman.");
  if (rootless) throw new SandboxUnavailableError("Rootless Docker gives the files of a container to another user of this computer, so nothing could be written or read back. Use rootless Podman, or Docker with its system service.");
  return ["--user", `${uid}:${gid}`];
}

/** Where containers reach this computer. On Linux that is the address of the bridge, and nothing that listens on 127.0.0.1. */
export function proxyListenHost(engine: "docker" | "podman", platform: NodeJS.Platform, probe: SyncProbeRunner = defaultSyncProbe): string {
  if (engine !== "docker" || platform !== "linux") return "127.0.0.1";
  const seen = probe([engine, "network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"], SANDBOX_REMOVE_TIMEOUT_MS);
  const [address] = /^\d{1,3}(?:\.\d{1,3}){3}$/.exec(seen.stdout.trim()) ?? [];
  if (!seen.ok || !address) throw new SandboxUnavailableError("The address of Docker's bridge network is not known, so no container could reach the egress filter.");
  return address;
}

export interface ContainerSandboxOptions {
  engine: "docker" | "podman";
  runtime?: SandboxRuntimeMode;
  provider: SandboxProviderKind;
  image?: string;
  /** The image as it was looked at before (`sha256:...`). Left out: it is looked at now. */
  imageId?: string;
  workDir: string;
  workDirReadOnly?: boolean;
  /** `workDir` is a copy with a repository of its own. Otherwise its `.git` is hidden: it leads to the person's repository. */
  hasOwnGit?: boolean;
  extraMounts?: Array<{ hostPath: string; containerPath: string; readOnly?: boolean }>;
  commandArgs: string[];
  /** Where the command starts. `/work` when left out. */
  containerCwd?: string;
  networkMode?: "none" | "egress-proxy";
  allowDomains?: string[];
  /** Ports of this computer. Only what a person said on the command line may get here, never something of the project's files. */
  allowLoopbackPorts?: number[];
  passEnv?: string[];
  /** When set, enforces that every name in `passEnv` is explicitly permitted by this host-controlled allowlist. */
  hostAllowEnv?: readonly string[];
  extraEnv?: Record<string, string>;
  auditLogPath?: string;
  requireStrictNetwork?: boolean;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  labels?: { goal?: string; run?: string };
  /** For a container that is started on behalf of a program on another computer. Left out: this program, and a name that is made up. */
  onBehalfOf?: { owner: ContainerOwner; containerName: string };
  /** Returns at once and keeps the container until it is removed, also after its end. */
  detach?: boolean;
  platform?: NodeJS.Platform;
  rootless?: boolean;
  uid?: number;
  gid?: number;
  proxyListenHost?: string;
  probeRunner?: SyncProbeRunner;
  /** Skip live daemon probe (useful for pure unit testing of generated argv). */
  skipDaemonProbe?: boolean;
}

/**
 * Builds a hardened, opt-in container sandbox invocation (`docker` or `podman`) around:
 *  - a Factory CLI worker (`claude`, `codex`, `antigravity`) with a host-side egress filter proxy
 *  - a credential-free Playwright `black-box-qa` runner (`--network=none` or single-port loopback proxy)
 *  - any command of the project (`generic`), without a network
 *
 * Always FAILS CLOSED (throws `SandboxUnavailableError`) if sandbox mode is requested but unavailable;
 * never silently downgrades to unsandboxed host execution, and never pulls an image.
 */
export async function prepareContainerSandboxInvocation(opts: ContainerSandboxOptions): Promise<SandboxInvocation> {
  const { engine, provider } = opts;
  const platform = opts.platform ?? process.platform;
  const runtime = opts.runtime ?? "runc";
  const image = opts.image || (provider === "playwright" ? DEFAULT_PLAYWRIGHT_IMAGE : DEFAULT_WORKER_IMAGE);
  let { imageId, rootless } = opts;

  if (!opts.skipDaemonProbe && imageId === undefined) {
    const cap = probeSandboxCapabilities({ preferredEngine: engine, runtime, image, platform, probeRunner: opts.probeRunner });
    if (!cap.available) {
      throw new SandboxUnavailableError(
        `Refusing to silently fall back to host: requested sandbox engine '${engine}' is unavailable (${cap.warnings.join("; ") || "not installed or daemon stopped"}).`,
      );
    }
    if (runtime === "runsc" && !cap.runscAvailable) {
      throw new SandboxUnavailableError(`Refusing to weaken isolation: requested '--sandbox-runtime=runsc' (gVisor) is unavailable (${cap.runscNote}).`);
    }
    if (!cap.imageId) throw new SandboxUnavailableError(missingImageText(engine, image));
    ({ imageId, rootless } = cap);
  } else if (runtime === "runsc" && platform !== "linux") {
    throw new SandboxUnavailableError(`Refusing to weaken isolation: '--sandbox-runtime=runsc' (gVisor) is Linux-only (current platform: ${platform}).`);
  }

  const networkMode = opts.networkMode ?? (provider === "generic" || (provider === "playwright" && !opts.allowLoopbackPorts?.length) ? "none" : "egress-proxy");
  if (networkMode !== "none" && opts.requireStrictNetwork) {
    throw new SandboxUnavailableError("require_strict_network is set, and this step needs a network. The egress filter is only a setting that programs in the container may ignore (HTTPS_PROXY), so it does not count as strict. Set network.mode to none, or take require_strict_network away.");
  }
  const user = containerUserArgs({ engine, platform, rootless, uid: opts.uid, gid: opts.gid });
  if (opts.hostAllowEnv !== undefined) validateHostEnvAllowlist(opts.passEnv ?? [], opts.hostAllowEnv, "factory.sandbox.pass_env");
  else validateContainedEnv(opts.passEnv ?? [], {}, "factory.sandbox.pass_env");

  const containerName = opts.onBehalfOf?.containerName ?? newContainerName(provider);
  const undo: Array<() => void | Promise<void>> = [];
  const cleanup = async () => {
    for (const step of undo.splice(0).reverse()) await step();
  };
  try {
    const creds = prepareSandboxCredentials(provider, { passEnv: opts.passEnv });
    undo.push(creds.cleanup);
    let proxy: RunningEgressProxy | undefined;
    const env: Record<string, string> = { HOME: "/tmp", TMPDIR: "/tmp", ...creds.env, ...opts.extraEnv };
    refuseResolverEnvValues(env, "container environment");

    if (networkMode === "egress-proxy") {
      const policy: SandboxNetworkPolicy = {
        allowDomains: opts.allowDomains && opts.allowDomains.length > 0 ? opts.allowDomains : provider === "playwright" ? [] : [...DEFAULT_LLM_ALLOW_DOMAINS],
        allowLoopbackPorts: opts.allowLoopbackPorts ?? [],
      };
      // A browser does not know what to do with a password in HTTP_PROXY. It gets one port of this computer, and no secrets
      const authSecret = provider === "playwright" ? undefined : crypto.randomBytes(24).toString("hex");
      const listenHost = opts.proxyListenHost ?? (opts.skipDaemonProbe || provider === "playwright" ? "127.0.0.1" : proxyListenHost(engine, platform, opts.probeRunner));
      const started = await startEgressProxy({ policy, listenHost, listenPort: 0, auditLogPath: opts.auditLogPath, authSecret });
      proxy = started;
      undo.push(started.stop);
      const url = `http://${authSecret ? `${PROXY_USER}:${authSecret}@` : ""}${engine === "podman" ? "host.containers.internal" : "host.docker.internal"}:${started.port}`;
      Object.assign(env, { HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, NO_PROXY: "" });
    }
    const envFile = writeEnvFile(env);
    undo.push(envFile.remove);

    const containerArgs: string[] = [
      engine,
      ...(runtime === "runsc" && engine === "podman" ? ["--runtime=runsc"] : []), // Podman has it before the command
      "run",
      opts.detach ? "--detach" : "--rm",
      "--init",
      "--pull=never",
      "--name", containerName,
      ...ownerLabels(opts.labels, opts.onBehalfOf?.owner, opts.onBehalfOf?.containerName),
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--read-only",
      "--tmpfs", "/tmp:rw,noexec,nosuid,size=512m",
      "--ipc=private",
      ...(provider === "playwright" ? ["--shm-size=1g"] : []), // Chromium needs more than the usual 64 MB
      "--pids-limit", String(Math.max(32, Math.min(2048, opts.pidsLimit ?? 512))),
      "--memory", opts.memory ?? "4g",
      "--cpus", opts.cpus ?? "2",
      ...user,
      ...(runtime === "runsc" && engine === "docker" ? ["--runtime=runsc"] : []),
      ...(networkMode === "none" ? ["--network=none"] : engine === "docker" && platform === "linux" ? ["--add-host=host.docker.internal:host-gateway"] : []),
      "--env-file", envFile.file,
    ];

    // Mount ONLY the explicit worktree + declared output dirs (never $HOME, .ssh, or Docker socket)
    const absWork = path.resolve(opts.workDir);
    containerArgs.push("-v", `${absWork}:/work:${opts.workDirReadOnly ? "ro" : "rw"}`, "-w", opts.containerCwd ?? "/work");
    const git = opts.hasOwnGit ? undefined : fs.lstatSync(path.join(absWork, ".git"), { throwIfNoEntry: false });
    if (git?.isDirectory()) containerArgs.push("--tmpfs", "/work/.git:ro,size=64k");
    else if (git) {
      const nothing = path.join(path.dirname(envFile.file), "no-git");
      fs.writeFileSync(nothing, "", { mode: 0o444 });
      containerArgs.push("-v", `${nothing}:/work/.git:ro`);
    }
    for (const m of [...creds.mounts, ...(opts.extraMounts ?? [])]) {
      containerArgs.push("-v", `${path.resolve(m.hostPath)}:${m.containerPath}:${m.readOnly ? "ro" : "rw"}`);
    }
    containerArgs.push(imageId ?? image, ...opts.commandArgs);

    const confined = "cap-drop=ALL, read-only rootfs";
    return {
      args: containerArgs,
      containerName,
      engine,
      networkEnforcement: networkMode === "none" ? "none" : "proxy-env-only",
      enforcementSummary:
        networkMode === "none"
          ? `${engine}/${runtime} (network=none, ${confined})`
          : `${engine}/${runtime} (network: proxy-env-only, egress filter ${proxy?.proxyUrl}, ${confined})`,
      proxy,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

export const newContainerName = (provider: SandboxProviderKind): string => `sdd-sbx-${provider}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;

/** Asks a program of an image for its version, in a container with nothing in it. */
export function programProbeArgs(of: { engine: "docker" | "podman"; runtime: SandboxRuntimeMode; imageId: string; userArgs: string[]; program: string; memory?: string; cpus?: string; pidsLimit?: number }): string[] {
  return [
    of.engine, ...(of.runtime === "runsc" && of.engine === "podman" ? ["--runtime=runsc"] : []), "run", "--rm", "--init", "--pull=never", "--network=none", "--ipc=private",
    "--cap-drop=ALL", "--security-opt=no-new-privileges", "--read-only",
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
    "--pids-limit", String(Math.max(32, Math.min(2048, of.pidsLimit ?? 512))),
    "--memory", of.memory ?? "4g",
    "--cpus", of.cpus ?? "2",
    ...of.userArgs,
    ...(of.runtime === "runsc" && of.engine === "docker" ? ["--runtime=runsc"] : []),
    "-e", "HOME=/tmp",
    of.imageId, of.program, "--version",
  ];
}

/** The engine could not start the container at all. A command can end with 125 too, but it does not say this. */
export const engineCouldNotStart = (exitCode: number, stderr: string): boolean =>
  exitCode === 125 && /^(?:docker: |Error: |Error response from daemon|error during connect|Cannot connect to the Docker daemon|podman: )/m.test(stderr);

export const missingImageText = (engine: string, image: string): string =>
  `The sandbox image '${image}' is not on this computer, and sdd never pulls one by itself. ${image === DEFAULT_WORKER_IMAGE ? `Build it: ${engine} build -f assets/sandbox/Dockerfile.worker -t ${image} .` : `Get it first: ${engine} pull ${image}`}`;
