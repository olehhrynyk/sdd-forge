import crypto from "node:crypto";
import path from "node:path";
import { prepareSandboxCredentials, type SandboxProviderKind } from "./credentials.ts";
import { startEgressProxy, type RunningEgressProxy } from "./egress-proxy.ts";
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
}

export interface SandboxCapabilitiesReport {
  platform: NodeJS.Platform;
  engine: "docker" | "podman" | "none";
  available: boolean;
  version?: string;
  rootless?: boolean;
  runscAvailable: boolean;
  runscNote: string;
  imagePresent?: boolean;
  warnings: string[];
}

export class SandboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxUnavailableError";
  }
}

export interface SandboxInvocation {
  args: string[];
  containerName: string;
  engine: "docker" | "podman";
  enforcementSummary: string;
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

const defaultSyncProbe: SyncProbeRunner = (cmd, timeoutMs) => {
  try {
    const proc = Bun.spawnSync(cmd, {
      env: process.env, // explicit: Bun otherwise resolves the binary with the PATH from process start
      stdout: "pipe",
      stderr: "pipe",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    return {
      ok: proc.exitCode === 0,
      ...(proc.exitedDueToTimeout ? { timedOut: true } : {}),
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
    const info = run([cand, "info", "--format", "{{.SecurityOptions}}|{{.Runtimes}}"]);
    if (!info.ok) {
      warnings.push(`'${cand}' CLI found (${ver.stdout}), but daemon ${info.timedOut ? noResponse : "is not reachable"}.`);
      continue;
    }
    engine = cand;
    version = ver.stdout;
    const rawInfo = info.stdout.toLowerCase();
    rootless = rawInfo.includes("rootless");
    if (platform === "linux" && rawInfo.includes("runsc")) {
      runscAvailable = true;
      runscNote = "gVisor (runsc) available on Linux host";
    }
    break;
  }

  let imagePresent: boolean | undefined;
  if (engine !== "none" && opts?.image) {
    const imgCheck = run([engine, "image", "inspect", opts.image]);
    imagePresent = imgCheck.ok;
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
    warnings,
  };
}

/**
 * Best-effort forced removal of a sandbox container on watchdog timeout or run cancellation.
 * Asynchronous because it runs inside the watchdog: a blocking call would freeze every parallel worker,
 * its egress proxy, and the SIGKILL escalation timer. Never rejects; resolves `false` if the engine did
 * not answer in time, after warning that the container may have been left running.
 */
export async function forceRemoveSandboxContainer(
  engine: "docker" | "podman",
  containerName: string,
  timeoutMs: number = SANDBOX_REMOVE_TIMEOUT_MS,
): Promise<boolean> {
  if (!containerName || !/^[a-zA-Z0-9._-]+$/.test(containerName)) return true;
  let timedOut = false;
  try {
    const proc = Bun.spawn([engine, "rm", "-f", containerName], {
      env: process.env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, timeoutMs);
    await proc.exited;
    clearTimeout(timer);
  } catch {
    // Engine binary missing: nothing to remove with
  }
  if (timedOut) {
    process.stderr.write(
      `[sandbox] '${engine} rm -f ${containerName}' did not finish within ${timeoutMs}ms; the container may still be running. Once ${engine} responds, run it again.\n`,
    );
  }
  return !timedOut;
}

/**
 * Builds a hardened, opt-in container sandbox invocation (`docker` or `podman`) around either:
 *  - a Factory CLI worker (`claude`, `codex`, `antigravity`) with optional host-side egress filter proxy
 *  - a credential-free Playwright `black-box-qa` runner (`--network=none` or single-port loopback proxy)
 *
 * Always FAILS CLOSED (throws `SandboxUnavailableError`) if sandbox mode is requested but unavailable;
 * never silently downgrades to unsandboxed host execution.
 */
export async function prepareContainerSandboxInvocation(opts: {
  engine: "docker" | "podman";
  runtime?: SandboxRuntimeMode;
  provider: SandboxProviderKind;
  image?: string;
  workDir: string;
  workDirReadOnly?: boolean;
  extraMounts?: Array<{ hostPath: string; containerPath: string; readOnly?: boolean }>;
  commandArgs: string[];
  networkMode?: "none" | "egress-proxy";
  allowDomains?: string[];
  allowLoopbackPorts?: number[];
  passEnv?: string[];
  extraEnv?: Record<string, string>;
  auditLogPath?: string;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  platform?: NodeJS.Platform;
  probeRunner?: SyncProbeRunner;
  /** Skip live daemon probe (useful for pure unit testing of generated argv). */
  skipDaemonProbe?: boolean;
}): Promise<SandboxInvocation> {
  const platform = opts.platform ?? process.platform;
  const runtime = opts.runtime ?? "runc";
  const image =
    opts.image || (opts.provider === "playwright" ? DEFAULT_PLAYWRIGHT_IMAGE : DEFAULT_WORKER_IMAGE);

  if (!opts.skipDaemonProbe) {
    const cap = probeSandboxCapabilities({
      preferredEngine: opts.engine,
      platform,
      probeRunner: opts.probeRunner,
    });
    if (!cap.available) {
      throw new SandboxUnavailableError(
        `Refusing to silently fall back to host: requested sandbox engine '${opts.engine}' is unavailable (${cap.warnings.join("; ") || "not installed or daemon stopped"}).`,
      );
    }
    if (runtime === "runsc" && !cap.runscAvailable) {
      throw new SandboxUnavailableError(
        `Refusing to weaken isolation: requested '--sandbox-runtime=runsc' (gVisor) is unavailable (${cap.runscNote}).`,
      );
    }
  } else if (runtime === "runsc" && platform !== "linux") {
    throw new SandboxUnavailableError(
      `Refusing to weaken isolation: '--sandbox-runtime=runsc' (gVisor) is Linux-only (current platform: ${platform}).`,
    );
  }

  const containerName = `sdd-sbx-${opts.provider}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  const networkMode =
    opts.networkMode ??
    (opts.provider === "playwright" && !(opts.allowLoopbackPorts?.length) ? "none" : "egress-proxy");

  const creds = prepareSandboxCredentials(opts.provider, { passEnv: opts.passEnv });
  let proxy: RunningEgressProxy | undefined;

  if (networkMode === "egress-proxy") {
    const policy: SandboxNetworkPolicy = {
      allowDomains:
        opts.allowDomains && opts.allowDomains.length > 0
          ? opts.allowDomains
          : opts.provider === "playwright"
            ? []
            : [...DEFAULT_LLM_ALLOW_DOMAINS],
      allowLoopbackPorts: opts.allowLoopbackPorts ?? [],
    };
    // Bind host proxy so container reaches it via host.docker.internal / host.containers.internal
    proxy = await startEgressProxy({
      policy,
      listenHost: "127.0.0.1",
      listenPort: 0,
      auditLogPath: opts.auditLogPath,
    });
  }

  const containerArgs: string[] = [
    opts.engine,
    "run",
    "--rm",
    "--init",
    "--name",
    containerName,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=512m",
    "--pids-limit",
    String(Math.max(32, Math.min(2048, opts.pidsLimit ?? 512))),
    "--memory",
    opts.memory ?? "4g",
    "--cpus",
    opts.cpus ?? "2",
  ];

  // Playwright official image ships its own unprivileged pwuser (uid 1000); worker image uses uid 10001
  if (opts.provider !== "playwright") {
    containerArgs.push("--user", "10001:10001");
  } else {
    containerArgs.push("--ipc=host");
  }

  if (runtime === "runsc") {
    containerArgs.push("--runtime=runsc");
  }

  const hostAlias = opts.engine === "podman" ? "host.containers.internal" : "host.docker.internal";
  if (networkMode === "none") {
    containerArgs.push("--network=none");
  } else if (proxy) {
    if (opts.engine === "docker" && platform === "linux") {
      containerArgs.push("--add-host=host.docker.internal:host-gateway");
    }
    const proxyUrlForContainer = `http://${hostAlias}:${proxy.port}`;
    containerArgs.push(
      "-e",
      `HTTP_PROXY=${proxyUrlForContainer}`,
      "-e",
      `HTTPS_PROXY=${proxyUrlForContainer}`,
      "-e",
      `http_proxy=${proxyUrlForContainer}`,
      "-e",
      `https_proxy=${proxyUrlForContainer}`,
      "-e",
      "NO_PROXY=",
    );
  }

  // Mount ONLY the explicit worktree + declared output dirs (never $HOME, .ssh, or Docker socket)
  const absWork = path.resolve(opts.workDir);
  containerArgs.push("-v", `${absWork}:/work:${opts.workDirReadOnly ? "ro" : "rw"}`, "-w", "/work");

  for (const m of [...creds.mounts, ...(opts.extraMounts ?? [])]) {
    containerArgs.push("-v", `${path.resolve(m.hostPath)}:${m.containerPath}:${m.readOnly ? "ro" : "rw"}`);
  }

  // Forward strictly allowlisted credentials & safe task env vars
  for (const [k, v] of Object.entries({ ...creds.env, ...(opts.extraEnv ?? {}) })) {
    containerArgs.push("-e", `${k}=${v}`);
  }

  containerArgs.push(image, ...opts.commandArgs);

  const enforcementSummary =
    networkMode === "none"
      ? `${opts.engine}/${runtime} (network=none, cap-drop=ALL, read-only rootfs)`
      : `${opts.engine}/${runtime} (egress-proxy=${proxy?.proxyUrl}, cap-drop=ALL, read-only rootfs)`;

  const cleanup = async () => {
    creds.cleanup();
    if (proxy) {
      await proxy.stop();
    }
  };

  return {
    args: containerArgs,
    containerName,
    engine: opts.engine,
    enforcementSummary,
    proxy,
    cleanup,
  };
}
