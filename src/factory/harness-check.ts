import fs from "node:fs";
import path from "node:path";
import { listMcpToolsSync, type McpServerSpec } from "../mcp-client.ts";
import { configuredRoleDrivers } from "../models.ts";
import { runCommand } from "../run-command.ts";
import { assertContainedDriver, type ContainedExecutionContext, type ContainedPolicy, type ContainmentRequest, resolveContainedPolicy } from "../sandbox/contained.ts";
import { containerUserArgs, DEFAULT_WORKER_IMAGE, defaultSyncProbe, isImageId, missingImageText, type NetworkEnforcement, probeSandboxCapabilities, programProbeArgs, type SandboxCapabilitiesReport, SANDBOX_REQUIRED_BUDGET_MS, type SyncProbeRunner } from "../sandbox/runner.ts";
import { probeRemoteNode } from "../sandbox/remote-node.ts";
import type { RemoteProbeAnswer } from "../sandbox/remote-protocol.ts";
import { DIGEST_RE } from "../sandbox/settings.ts";
import type { FactoryDriverId, FactoryMcpPolicyConfig, LoadedProject } from "../types.ts";

export type PreflightStatus = "PASS" | "WARN" | "FAIL";

export interface ProbeResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  missingBinary?: boolean;
  timedOut?: boolean;
}

export type ProbeCommandRunner = (args: string[], opts: { cwd: string; timeoutMs: number }) => ProbeResult;
export type McpToolsLister = (spec: McpServerSpec) => Array<{ name: string; description?: string }>;

export interface DriverPreflightCheck {
  driver: FactoryDriverId;
  status: PreflightStatus;
  binary: string;
  resolvedPath?: string;
  version?: string;
  missingFlags: string[];
  cached: boolean;
  message: string;
  remediation?: string;
}

export interface McpServerPreflightCheck {
  server: string;
  status: PreflightStatus;
  command: string;
  toolCount: number;
  missingAllowedTools: string[];
  message: string;
  remediation?: string;
}

export interface FactoryDoctorReport {
  ok: boolean;
  strictOk: boolean;
  durationMs: number;
  drivers: DriverPreflightCheck[];
  mcpServers: McpServerPreflightCheck[];
  sandbox?: SandboxCapabilitiesReport & {
    runtime: string;
    image: string;
    /** How the network of each kind of container is confined. `proxy-env-only` is a setting that a program may ignore. */
    networkEnforcement: { commands: NetworkEnforcement; agents: NetworkEnforcement | "refused" };
    /** The computer whose engine that is, when it is not this one. */
    remote?: { name: string; host: string; port: number; knownHostsFingerprint: string; allowModelCredentials: boolean };
  };
  warnings: string[];
  failures: string[];
  /** What was left out on purpose. */
  notices: string[];
}

export interface ResolvedMcpTools {
  allowedTools: string[];
  deniedTools: string[];
  warnings: string[];
}

/** The servers in `.mcp.json` are programs of the project, and an agent's tool would start them next to itself. */
export const NO_MCP_WHEN_CONTAINED = "The MCP servers of the project are not started in a contained run, so agents have none of their tools.";

const DEFAULT_READONLY_SERVER_RE = /readonly|sqlite|read_only|metadata|catalog|codegraph|graphify|context_graph/i;

const DRIVER_CAPABILITY_SPEC: Record<
  Exclude<FactoryDriverId, "mock" | "in-session">,
  {
    envVar: string;
    defaultBin: string;
    versionArgs: string[];
    helpArgs: string[];
    requiredFlags: string[];
    testedVersionRe: RegExp;
    installHint: string;
  }
> = {
  "claude-cli": {
    envVar: "SDD_CLAUDE_BIN",
    defaultBin: "claude",
    versionArgs: ["--version"],
    helpArgs: ["--help"],
    requiredFlags: ["--output-format", "--allowedTools", "--tools", "--permission-mode", "--no-session-persistence"],
    testedVersionRe: /\b[12]\.\d+\.\d+/,
    installHint: "Install Claude Code CLI (`npm i -g @anthropic-ai/claude-code`) or set SDD_CLAUDE_BIN.",
  },
  "codex-cli": {
    envVar: "SDD_CODEX_BIN",
    defaultBin: "codex",
    versionArgs: ["--version"],
    helpArgs: ["exec", "--help"],
    requiredFlags: ["--ephemeral", "-o", "--skip-git-repo-check", "--json"],
    testedVersionRe: /\b0\.\d+\.\d+/,
    installHint: "Install OpenAI Codex CLI (`npm i -g @openai/codex`) or set SDD_CODEX_BIN.",
  },
  "antigravity-cli": {
    envVar: "SDD_ANTIGRAVITY_BIN",
    defaultBin: "agy",
    versionArgs: ["--version"],
    helpArgs: ["--help"],
    requiredFlags: ["--print-timeout", "--sandbox"],
    testedVersionRe: /\b\d+\.\d+\.\d+/,
    installHint: "Install Antigravity CLI (`agy`) or set SDD_ANTIGRAVITY_BIN.",
  },
  openhands: {
    envVar: "SDD_OPENHANDS_BIN",
    defaultBin: "openhands",
    versionArgs: ["--version"],
    helpArgs: ["--help"],
    requiredFlags: ["--headless", "--json"],
    testedVersionRe: /\b\d+\.\d+\.\d+/,
    installHint: "Install OpenHands CLI (`openhands`), set SDD_OPENHANDS_BIN, or configure SDD_OPENHANDS_SERVER_URL.",
  },
};

const fingerprintCache = new Map<string, DriverPreflightCheck>();

export function clearHarnessCheckCache(): void {
  fingerprintCache.clear();
}

function defaultProbeRunner(args: string[], opts: { cwd: string; timeoutMs: number }): ProbeResult {
  try {
    const proc = runCommand(args, {
      cwd: opts.cwd,
      stdin: "ignore",
      timeout: opts.timeoutMs,
    });
    const stdout = new TextDecoder().decode(proc.stdout);
    const stderr = new TextDecoder().decode(proc.stderr);
    const exitCode = typeof proc.exitCode === "number" ? proc.exitCode : 1;
    const missingBinary = exitCode === 127 || /ENOENT|not found/i.test(stderr);
    return {
      ok: exitCode === 0,
      exitCode,
      stdout,
      stderr,
      missingBinary,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      exitCode: 127,
      stdout: "",
      stderr: msg,
      missingBinary: /ENOENT|No such file|not found/i.test(msg),
    };
  }
}

function computeExecutableFingerprint(driver: FactoryDriverId, rawBin: string): {
  resolvedPath?: string;
  fingerprint?: string;
} {
  const firstToken = rawBin.trim().split(/\s+/)[0] ?? rawBin;
  let resolved: string | undefined;
  if (path.isAbsolute(firstToken) || firstToken.includes("/") || firstToken.includes("\\")) {
    resolved = path.resolve(firstToken);
    if (!fs.existsSync(resolved)) return {};
  } else {
    resolved = Bun.which(firstToken) ?? undefined;
    if (!resolved) return {};
  }
  try {
    const st = fs.statSync(resolved);
    return {
      resolvedPath: resolved,
      fingerprint: `${driver}|${rawBin}|${resolved}|${st.size}|${Math.round(st.mtimeMs)}`,
    };
  } catch {
    return { resolvedPath: resolved };
  }
}

function extractVersionString(output: string): string | undefined {
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  const firstLine = trimmed.split(/\r?\n/)[0]?.trim() ?? "";
  const semver = firstLine.match(/\bv?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?\b/);
  return semver ? semver[0] : firstLine.slice(0, 64);
}

/**
 * Shared cross-driver MCP tool-policy resolver (IMP-017).
 * Replaces the ad-hoc server-name wildcard regex with auditable `factory.mcp_policy` rules
 * while remaining 100% backward compatible when `policy` is omitted.
 */
export function resolveAllowedMcpTools(
  cwd: string,
  accessMode: "edit" | "verify" | "readonly",
  policy?: FactoryMcpPolicyConfig,
  opts: { contained?: boolean } = {},
): ResolvedMcpTools {
  const allowedTools: string[] = [];
  const deniedTools: string[] = [];
  const warnings: string[] = [];
  if (opts.contained) return { allowedTools, deniedTools, warnings: [NO_MCP_WHEN_CONTAINED] };

  const mcpPath = path.join(cwd, ".mcp.json");
  if (!fs.existsSync(mcpPath)) {
    return { allowedTools, deniedTools, warnings };
  }

  let servers: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as { mcpServers?: Record<string, unknown> };
    servers = parsed?.mcpServers ?? {};
  } catch {
    warnings.push("Malformed .mcp.json ignored during MCP tool resolution.");
    return { allowedTools, deniedTools, warnings };
  }

  const explicitReadonly = Array.isArray(policy?.readonly_servers)
    ? new Set(policy!.readonly_servers)
    : null;

  for (const serverName of Object.keys(servers)) {
    const isReadOnlyServer = explicitReadonly
      ? explicitReadonly.has(serverName)
      : DEFAULT_READONLY_SERVER_RE.test(serverName);

    if (accessMode !== "edit" && !isReadOnlyServer) {
      continue;
    }

    const deniedForServer = new Set(policy?.denied_tools?.[serverName] ?? []);
    for (const d of deniedForServer) {
      deniedTools.push(`mcp__${serverName}__${d}`);
    }

    const explicitAllowed = policy?.allowed_tools?.[serverName];
    if (Array.isArray(explicitAllowed) && explicitAllowed.length > 0) {
      for (const tool of explicitAllowed) {
        if (!deniedForServer.has(tool)) {
          allowedTools.push(`mcp__${serverName}__${tool}`);
        }
      }
    } else {
      allowedTools.push(`mcp__${serverName}__*`);
    }
  }

  return { allowedTools, deniedTools, warnings };
}

/**
 * Checks a single driver binary, version, and required CLI capability flags at $0.00 LLM cost.
 * Results are cached by executable fingerprint (`driver + path + size + mtimeMs`) unless `noCache` is set.
 */
export function checkDriverHarness(
  driver: FactoryDriverId,
  opts?: {
    cwd?: string;
    timeoutMs?: number;
    probeRunner?: ProbeCommandRunner;
    noCache?: boolean;
    env?: Record<string, string | undefined>;
  },
): DriverPreflightCheck {
  if (driver === "mock" || driver === "in-session") {
    return {
      driver,
      status: "PASS",
      binary: driver,
      missingFlags: [],
      cached: false,
      message: `${driver} driver requires no external CLI binary.`,
    };
  }

  const env = opts?.env ?? process.env;
  const cwd = opts?.cwd ?? process.cwd();
  const timeoutMs = opts?.timeoutMs ?? 3_000;
  const runner = opts?.probeRunner ?? defaultProbeRunner;

  // OpenHands HTTP Server mode bypasses local CLI check when SDD_OPENHANDS_SERVER_URL is configured
  if (driver === "openhands" && env.SDD_OPENHANDS_SERVER_URL?.trim()) {
    const serverUrl = env.SDD_OPENHANDS_SERVER_URL.trim();
    const validUrl = /^https?:\/\/[^/\s]+/i.test(serverUrl);
    return {
      driver,
      status: validUrl ? "PASS" : "FAIL",
      binary: serverUrl,
      missingFlags: [],
      cached: false,
      message: validUrl
        ? `OpenHands HTTP server transport configured (${serverUrl}).`
        : `Invalid SDD_OPENHANDS_SERVER_URL '${serverUrl}'.`,
      remediation: validUrl ? undefined : "Set SDD_OPENHANDS_SERVER_URL to a valid http(s):// host URL.",
    };
  }

  const spec = DRIVER_CAPABILITY_SPEC[driver];
  const rawBin = env[spec.envVar]?.trim() || spec.defaultBin;
  const binTokens = rawBin.split(/\s+/).filter(Boolean);

  // Only use executable fingerprint cache when using the real probe runner (not injected mock runners)
  const canCache = !opts?.noCache && !opts?.probeRunner;
  const fp = canCache ? computeExecutableFingerprint(driver, rawBin) : {};
  if (canCache && fp.fingerprint && fingerprintCache.has(fp.fingerprint)) {
    return { ...fingerprintCache.get(fp.fingerprint)!, cached: true };
  }

  const verProbe = runner([...binTokens, ...spec.versionArgs], { cwd, timeoutMs });
  if (verProbe.missingBinary || (!verProbe.ok && !verProbe.stdout.trim() && !verProbe.stderr.trim())) {
    const failRes: DriverPreflightCheck = {
      driver,
      status: "FAIL",
      binary: rawBin,
      resolvedPath: fp.resolvedPath,
      missingFlags: [...spec.requiredFlags],
      cached: false,
      message: `Driver binary '${rawBin}' not found or failed to execute (${verProbe.stderr.trim() || `exit ${verProbe.exitCode}`}).`,
      remediation: spec.installHint,
    };
    return failRes;
  }

  const version = extractVersionString(`${verProbe.stdout}\n${verProbe.stderr}`);
  const helpProbe = runner([...binTokens, ...spec.helpArgs], { cwd, timeoutMs });
  const helpText = `${helpProbe.stdout}\n${helpProbe.stderr}`;
  const missingFlags = spec.requiredFlags.filter((flag) => !helpText.includes(flag));

  let result: DriverPreflightCheck;
  if (missingFlags.length > 0) {
    result = {
      driver,
      status: "FAIL",
      binary: rawBin,
      resolvedPath: fp.resolvedPath,
      version,
      missingFlags,
      cached: false,
      message: `Driver '${driver}' (${rawBin}${version ? ` ${version}` : ""}) is missing required CLI flag(s): ${missingFlags.join(", ")}.`,
      remediation: `Upgrade/downgrade '${rawBin}' or inspect \`${rawBin} ${spec.helpArgs.join(" ")}\` to verify flag compatibility.`,
    };
  } else if (version && !spec.testedVersionRe.test(version)) {
    result = {
      driver,
      status: "WARN",
      binary: rawBin,
      resolvedPath: fp.resolvedPath,
      version,
      missingFlags: [],
      cached: false,
      message: `[COMPAT-WARN] Driver '${driver}' (${rawBin} ${version}) is outside the tested version pattern, but all required capability flags passed.`,
      remediation: "Run with --strict only if you want unverified CLI versions to block execution.",
    };
  } else {
    result = {
      driver,
      status: "PASS",
      binary: rawBin,
      resolvedPath: fp.resolvedPath,
      version,
      missingFlags: [],
      cached: false,
      message: `Driver '${driver}' (${rawBin}${version ? ` ${version}` : ""}) passed capability preflight (${spec.requiredFlags.length} flags verified).`,
    };
  }

  if (canCache && fp.fingerprint) {
    fingerprintCache.set(fp.fingerprint, result);
  }
  return result;
}

/**
 * Probes every stdio MCP server declared in `.mcp.json` via `listMcpToolsSync()` at $0.00 LLM cost
 * and validates any explicit `factory.mcp_policy.allowed_tools` entries against the live tool list.
 */
export function checkMcpServersPreflight(
  rootDir: string,
  policy?: FactoryMcpPolicyConfig,
  opts?: { timeoutMs?: number; mcpLister?: McpToolsLister },
): McpServerPreflightCheck[] {
  const mcpPath = path.join(rootDir, ".mcp.json");
  if (!fs.existsSync(mcpPath)) return [];

  let parsed: { mcpServers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }> };
  try {
    parsed = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as typeof parsed;
  } catch (err) {
    return [
      {
        server: ".mcp.json",
        status: "FAIL",
        command: "",
        toolCount: 0,
        missingAllowedTools: [],
        message: `Malformed .mcp.json: ${err instanceof Error ? err.message : String(err)}`,
        remediation: "Fix JSON syntax in .mcp.json or re-run `bun run compile`.",
      },
    ];
  }

  const lister = opts?.mcpLister ?? listMcpToolsSync;
  const timeoutMs = opts?.timeoutMs ?? 5_000;
  const results: McpServerPreflightCheck[] = [];

  for (const [serverName, cfg] of Object.entries(parsed?.mcpServers ?? {})) {
    const command = String(cfg?.command ?? "").trim();
    const args = Array.isArray(cfg?.args) ? cfg.args.map(String) : [];
    const displayCmd = [command, ...args].filter(Boolean).join(" ");
    if (!command) {
      results.push({
        server: serverName,
        status: "FAIL",
        command: displayCmd,
        toolCount: 0,
        missingAllowedTools: [],
        message: `MCP server '${serverName}' has no command configured.`,
        remediation: `Check .mcp.json entry for '${serverName}'.`,
      });
      continue;
    }

    try {
      const tools = lister({
        command,
        args,
        cwd: rootDir,
        env: cfg?.env,
        timeoutMs,
      });
      const availableNames = new Set(tools.map((t) => t.name));
      const declaredAllowed = policy?.allowed_tools?.[serverName] ?? [];
      const missingAllowedTools = declaredAllowed.filter((t) => !availableNames.has(t));

      if (missingAllowedTools.length > 0) {
        results.push({
          server: serverName,
          status: "FAIL",
          command: displayCmd,
          toolCount: tools.length,
          missingAllowedTools,
          message: `MCP server '${serverName}' responded (${tools.length} tools), but declared mcp_policy.allowed_tools missing: ${missingAllowedTools.join(", ")}.`,
          remediation: `Update factory.mcp_policy.allowed_tools.${serverName} in .sdd/config.yaml to match live tools.`,
        });
      } else {
        results.push({
          server: serverName,
          status: "PASS",
          command: displayCmd,
          toolCount: tools.length,
          missingAllowedTools: [],
          message: `MCP server '${serverName}' healthy (${tools.length} tool(s) advertised).`,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({
        server: serverName,
        status: "FAIL",
        command: displayCmd,
        toolCount: 0,
        missingAllowedTools: [],
        message: `MCP server '${serverName}' handshake failed: ${msg.slice(0, 240)}`,
        remediation: `Verify '${displayCmd}' works locally and speaks JSON-RPC 2.0 over stdio.`,
      });
    }
  }

  return results;
}

/**
 * Collects all unique configured drivers + MCP servers for a project and runs the full $0.00 preflight.
 */
export function runFactoryDoctor(
  rootDir: string,
  project: LoadedProject,
  opts?: {
    driverOverrides?: Array<FactoryDriverId | undefined>;
    timeoutMs?: number;
    mcpTimeoutMs?: number;
    probeRunner?: ProbeCommandRunner;
    mcpLister?: McpToolsLister;
    sandboxProbe?: SyncProbeRunner;
    noCache?: boolean;
    env?: Record<string, string | undefined>;
    /** Of the run that asks. Left out: what this computer and the project require is looked up. */
    contained?: ContainedExecutionContext | null;
    /** `--isolation` and `--sandbox...` of the command line. */
    containment?: ContainmentRequest;
  },
): FactoryDoctorReport {
  const start = performance.now();
  const factoryCfg = project.config.factory;
  const warnings: string[] = [];
  const failures: string[] = [];
  const notices: string[] = [];
  let policy: ContainedPolicy | undefined = opts?.contained?.policy;
  if (opts?.contained === undefined) {
    try {
      policy = resolveContainedPolicy({ rootDir, project: factoryCfg?.sandbox, cli: opts?.containment });
    } catch (err) {
      failures.push(`[sandbox:settings] ${err instanceof Error ? err.message : String(err)}`);
      // Fail closed immediately: never execute local host driver or MCP probes after containment/remote policy resolution fails!
      return {
        ok: false,
        strictOk: false,
        durationMs: Math.round(performance.now() - start),
        drivers: [],
        mcpServers: [],
        warnings,
        failures,
        notices,
      };
    }
  }
  const isContained = policy?.tier === "contained";
  const sandboxProbe = opts?.sandboxProbe ?? opts?.contained?.probeRunner;
  const driverSet = new Set<FactoryDriverId>();

  const primary = opts?.driverOverrides?.[0] ?? factoryCfg?.driver ?? "mock";
  driverSet.add(primary);
  for (const ov of opts?.driverOverrides ?? []) {
    if (ov) driverSet.add(ov);
  }
  for (const rd of Object.values(configuredRoleDrivers(project.config))) {
    if (rd) driverSet.add(rd);
  }
  if (factoryCfg?.verifier_fallback_driver) {
    driverSet.add(factoryCfg.verifier_fallback_driver);
  }

  // On another computer everything is asked at once, and nothing of it here
  const node = isContained ? policy!.remote : undefined;
  let there: RemoteProbeAnswer | undefined;
  if (node) {
    const programs = [...driverSet].flatMap((d) => (d === "mock" || d === "in-session" || !isConfinable(d) ? [] : [DRIVER_CAPABILITY_SPEC[d].defaultBin]));
    const isDigestMissing = policy!.requireImageDigest && !DIGEST_RE.test(policy!.image);
    try {
      there = probeRemoteNode(node, { runtime: policy!.runtime, image: policy!.image, playwrightImage: policy!.playwrightImage, programs: isDigestMissing ? [] : programs });
      if (there.userProblem) failures.push(`[remote:${node.name}] ${there.userProblem}`);
      if (!there.hasGit) warnings.push(`[remote:${node.name}] There is no git, so no agent can work there.`);
    } catch (err) {
      failures.push(`[remote:${node.name}] ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const cap = !isContained ? undefined : node ? (there?.capabilities ?? NOT_THERE) : probeSandboxCapabilities({ preferredEngine: policy!.engine, runtime: policy!.runtime, image: policy!.image, probeRunner: sandboxProbe });

  const drivers: DriverPreflightCheck[] = [];
  for (const d of driverSet) {
    if (isContained) {
      drivers.push(checkContainedDriver(d, policy!, cap!, sandboxProbe, there));
      continue;
    }
    drivers.push(
      checkDriverHarness(d, {
        cwd: rootDir,
        timeoutMs: opts?.timeoutMs,
        probeRunner: opts?.probeRunner,
        noCache: opts?.noCache,
        env: opts?.env,
      }),
    );
  }

  // Also when nobody can tell what was asked for: these are programs of the project
  const startsNothing = isContained || (policy === undefined && opts?.contained === undefined);
  const mcpServers = startsNothing
    ? []
    : checkMcpServersPreflight(rootDir, factoryCfg?.mcp_policy, {
        timeoutMs: opts?.mcpTimeoutMs,
        mcpLister: opts?.mcpLister,
      });
  if (startsNothing && fs.existsSync(path.join(rootDir, ".mcp.json"))) notices.push(NO_MCP_WHEN_CONTAINED);

  for (const d of drivers) {
    if (d.status === "WARN") warnings.push(`[driver:${d.driver}] ${d.message}`);
    if (d.status === "FAIL") failures.push(`[driver:${d.driver}] ${d.message}`);
  }
  for (const m of mcpServers) {
    if (m.status === "WARN") warnings.push(`[mcp:${m.server}] ${m.message}`);
    if (m.status === "FAIL") failures.push(`[mcp:${m.server}] ${m.message}`);
  }
  let sandbox: FactoryDoctorReport["sandbox"];
  if (cap && policy) {
    const { engine, runtime, image, requireImageDigest, requireStrictNetwork, network } = policy;
    const needsNetwork = network.mode !== "none";
    sandbox = { ...cap, runtime, image, ...(node ? { remote: { name: node.name, host: node.host, port: node.port, knownHostsFingerprint: node.knownHostsFingerprint, allowModelCredentials: node.allowModelCredentials } } : {}), networkEnforcement: { commands: "none", agents: !needsNetwork ? "none" : requireStrictNetwork ? "refused" : "proxy-env-only" } };
    if (!cap.available) {
      failures.push(`[sandbox:${engine ?? "docker|podman"}] Configured container sandbox '${engine ?? "docker or podman"}' is unavailable (${cap.warnings.join("; ") || "engine not running"}).`);
    } else {
      if (!cap.imageId) failures.push(`[sandbox:image] ${node ? `The sandbox image '${image}' is not on the remote node '${node.name}', and sdd never pulls one by itself.` : missingImageText(cap.engine, image)}`);
      if (image === DEFAULT_WORKER_IMAGE) warnings.push(`[sandbox:image] '${image}' is the default image. It has bun and git, and an agent's tool only when it was built with AGENT_PACKAGES.`);
    }
    if (requireImageDigest && !DIGEST_RE.test(image)) failures.push(`[sandbox:image] require_image_digest is set, and '${image}' is not named with its digest (name@sha256:<64 hexadecimal digits>).`);
    if (runtime === "runsc" && !cap.runscAvailable) failures.push(`[sandbox:runsc] Configured gVisor runtime 'runsc' is unavailable (${cap.runscNote}).`);
    if (needsNetwork && requireStrictNetwork && drivers.some((d) => d.driver !== "mock")) failures.push("[sandbox:network] require_strict_network is set, and agents need a network. The egress filter is only proxy-env-only, so no agent can start.");
    for (const sw of cap.warnings) warnings.push(`[sandbox] ${sw}`);
  }

  return {
    ok: failures.length === 0,
    strictOk: failures.length === 0 && warnings.length === 0,
    durationMs: Math.round(performance.now() - start),
    drivers,
    mcpServers,
    ...(sandbox ? { sandbox } : {}),
    warnings,
    failures,
    notices,
  };
}

/** The report when the other computer did not answer at all. */
const NOT_THERE: SandboxCapabilitiesReport = { platform: "linux", engine: "none", available: false, runscAvailable: false, runscNote: "not known", warnings: [] };
function isConfinable(driver: FactoryDriverId): boolean {
  try {
    assertContainedDriver(driver);
    return true;
  } catch {
    return false;
  }
}

/** Whether the image has the program of a driver. Enforces mandatory digest, runtime, and hardened flags before any container launch. */
function checkContainedDriver(driver: FactoryDriverId, policy: ContainedPolicy, cap: SandboxCapabilitiesReport, probe: SyncProbeRunner | undefined, there?: RemoteProbeAnswer): DriverPreflightCheck {
  const said = (status: PreflightStatus, binary: string, message: string, remediation?: string): DriverPreflightCheck => ({ driver, status, binary, missingFlags: [], cached: false, message, remediation });
  try {
    assertContainedDriver(driver);
  } catch (err) {
    return said("FAIL", driver, err instanceof Error ? err.message : String(err), "Choose another driver, or run without containers.");
  }
  if (driver === "mock" || driver === "in-session") return said("PASS", driver, `${driver} driver requires no external CLI binary.`);
  const { defaultBin } = DRIVER_CAPABILITY_SPEC[driver];
  if (!cap.available || cap.engine === "none" || !cap.imageId || !isImageId(cap.imageId)) {
    return said("FAIL", defaultBin, `Whether the image has '${defaultBin}' cannot be told: there is no engine or no image.`);
  }
  if (policy.requireImageDigest && !DIGEST_RE.test(policy.image)) {
    return said("FAIL", defaultBin, `Refusing to launch probe container: require_image_digest is set and '${policy.image}' is not digest-pinned.`, "Pin the image with '@sha256:<64-hex>'.");
  }
  if (policy.runtime === "runsc" && !cap.runscAvailable) {
    return said("FAIL", defaultBin, `Refusing to launch probe container: configured runtime 'runsc' is unavailable (${cap.runscNote}).`, "Install gVisor (runsc) on Linux or configure runtime 'runc'.");
  }
  const { remote } = policy;
  if (remote && !remote.allowModelCredentials) {
    return said("FAIL", defaultBin, `Its key is not sent to the remote node '${remote.name}': allow_model_credentials is not set for it in remotes.yaml.`, "Set allow_model_credentials: true there only when you trust that computer with the key. Tests, checks and code nodes run there without it.");
  }
  let seen: { ok: boolean; stdout: string; stderr: string };
  if (remote) {
    const { ok = false, said: text = "" } = there?.programs[defaultBin] ?? {};
    seen = { ok, stdout: text, stderr: text };
  } else {
    let userArgs: string[];
    try {
      userArgs = containerUserArgs({ engine: cap.engine, platform: cap.platform, rootless: cap.rootless === true });
    } catch (err) {
      return said("FAIL", defaultBin, err instanceof Error ? err.message : String(err));
    }
    const { memory, cpus, pidsLimit } = policy;
    seen = (probe ?? defaultSyncProbe)(programProbeArgs({ engine: cap.engine, runtime: policy.runtime, imageId: cap.imageId, userArgs, program: defaultBin, memory, cpus, pidsLimit }), SANDBOX_REQUIRED_BUDGET_MS);
  }
  return seen.ok
    ? { ...said("PASS", defaultBin, `The image has '${defaultBin}'.`), version: extractVersionString(seen.stdout) }
    : said("FAIL", defaultBin, `The image does not have a working '${defaultBin}' (${seen.stderr.trim().slice(0, 200) || "it ended with an error"}).`, "Build an image that has it: --build-arg AGENT_PACKAGES=\"<npm packages>\" with assets/sandbox/Dockerfile.worker.");
}

export function formatFactoryDoctorReport(report: FactoryDoctorReport): string {
  const lines: string[] = [
    `SDD Factory Doctor (${report.durationMs}ms, $0.00 LLM cost) — ${report.ok ? (report.warnings.length > 0 ? "PASS WITH WARNINGS" : "PASS") : "FAIL"}`,
    "",
    "Drivers:",
  ];
  for (const d of report.drivers) {
    const cacheTag = d.cached ? " [cached]" : "";
    lines.push(`  [${d.status}] ${d.driver}${cacheTag} — ${d.message}`);
    if (d.remediation && d.status !== "PASS") {
      lines.push(`         Fix: ${d.remediation}`);
    }
  }
  lines.push("", "MCP Servers (.mcp.json):");
  if (report.mcpServers.length === 0) {
    lines.push(report.notices.includes(NO_MCP_WHEN_CONTAINED) ? `  (not started: ${NO_MCP_WHEN_CONTAINED})` : "  (none configured)");
  } else {
    for (const m of report.mcpServers) {
      lines.push(`  [${m.status}] ${m.server} — ${m.message}`);
      if (m.remediation && m.status !== "PASS") {
        lines.push(`         Fix: ${m.remediation}`);
      }
    }
  }
  if (report.sandbox) {
    lines.push("", "Sandbox:");
    const { remote } = report.sandbox;
    if (remote) {
      lines.push(`  [${report.sandbox.available ? "PASS" : "FAIL"}] remote node '${remote.name}' at ${remote.host}:${remote.port} (known_hosts ${remote.knownHostsFingerprint.slice(0, 12)}). Everything below is there`);
      lines.push(`  [INFO] Keys of models: ${remote.allowModelCredentials ? "are sent there (allow_model_credentials)" : "are not sent there, so no agent can run"}`);
    }
    lines.push(
      `  [${report.sandbox.available ? "PASS" : "FAIL"}] engine=${report.sandbox.engine} (${report.sandbox.version ?? "unavailable"}, platform=${report.sandbox.platform}, rootless=${String(report.sandbox.rootless ?? false)})`,
    );
    lines.push(`  [${report.sandbox.imageId ? "PASS" : "FAIL"}] image=${report.sandbox.image} (${report.sandbox.imageId ?? `not ${remote ? "there" : "on this computer"}; it is never pulled`})`);
    lines.push(`  [INFO] gVisor (runsc): ${report.sandbox.runscNote}`);
    const { commands, agents } = report.sandbox.networkEnforcement;
    lines.push(`  [INFO] Network of commands, tests and checks: ${commands} (the kernel gives them none)`);
    lines.push(`  [INFO] Network of agents: ${agents}${agents === "proxy-env-only" ? " (they are told to use the egress filter; a program that does not can reach whatever the engine's network reaches)" : agents === "refused" ? " (require_strict_network is set, so none can start)" : ""}`);
  }
  return lines.join("\n");
}
