import fs from "node:fs";
import path from "node:path";
import { listMcpToolsSync, type McpServerSpec } from "../mcp-client.ts";
import { configuredRoleDrivers } from "../models.ts";
import { runCommand } from "../run-command.ts";
import { probeSandboxCapabilities, type SandboxCapabilitiesReport, type SyncProbeRunner } from "../sandbox/runner.ts";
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
  sandbox?: SandboxCapabilitiesReport;
  warnings: string[];
  failures: string[];
}

export interface ResolvedMcpTools {
  allowedTools: string[];
  deniedTools: string[];
  warnings: string[];
}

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
): ResolvedMcpTools {
  const allowedTools: string[] = [];
  const deniedTools: string[] = [];
  const warnings: string[] = [];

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
  },
): FactoryDoctorReport {
  const start = performance.now();
  const factoryCfg = project.config.factory;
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

  const drivers: DriverPreflightCheck[] = [];
  for (const d of driverSet) {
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

  const mcpServers = checkMcpServersPreflight(rootDir, factoryCfg?.mcp_policy, {
    timeoutMs: opts?.mcpTimeoutMs,
    mcpLister: opts?.mcpLister,
  });

  const sandboxCfg = factoryCfg?.sandbox;
  const sandbox =
    sandboxCfg?.mode && sandboxCfg.mode !== "host"
      ? probeSandboxCapabilities({
          preferredEngine: sandboxCfg.mode,
          image: sandboxCfg.image,
          probeRunner: opts?.sandboxProbe,
        })
      : undefined;

  const warnings: string[] = [];
  const failures: string[] = [];
  for (const d of drivers) {
    if (d.status === "WARN") warnings.push(`[driver:${d.driver}] ${d.message}`);
    if (d.status === "FAIL") failures.push(`[driver:${d.driver}] ${d.message}`);
  }
  for (const m of mcpServers) {
    if (m.status === "WARN") warnings.push(`[mcp:${m.server}] ${m.message}`);
    if (m.status === "FAIL") failures.push(`[mcp:${m.server}] ${m.message}`);
  }
  if (sandbox && sandboxCfg?.mode && sandboxCfg.mode !== "host") {
    if (!sandbox.available) {
      failures.push(
        `[sandbox:${sandboxCfg.mode}] Configured container sandbox '${sandboxCfg.mode}' is unavailable (${sandbox.warnings.join("; ") || "engine not running"}).`,
      );
    }
    if (sandboxCfg.runtime === "runsc" && !sandbox.runscAvailable) {
      failures.push(`[sandbox:runsc] Configured gVisor runtime 'runsc' is unavailable (${sandbox.runscNote}).`);
    }
    for (const sw of sandbox.warnings) {
      warnings.push(`[sandbox] ${sw}`);
    }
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
  };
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
    lines.push("  (none configured)");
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
    lines.push(
      `  [${report.sandbox.available ? "PASS" : "FAIL"}] engine=${report.sandbox.engine} (${report.sandbox.version ?? "unavailable"}, platform=${report.sandbox.platform}, rootless=${String(report.sandbox.rootless ?? false)})`,
    );
    lines.push(`  [INFO] gVisor (runsc): ${report.sandbox.runscNote}`);
  }
  return lines.join("\n");
}
