/**
 * Zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 stdio client for Bun.
 * Speaks standard MCP `initialize` -> `notifications/initialized` -> `tools/list` | `tools/call`.
 */

import { runCommand } from "./run-command.ts";
import { isContainedRun } from "./sandbox/host-guard.ts";

export interface McpServerSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  /**
   * Optional allowlist of ambient `process.env` variable names permitted to expand in `env` values.
   * When provided (including `[]`), `${VAR}` placeholders referencing any other ambient env var
   * resolve to `""` (or default fallback), preventing untrusted `.mcp.json` configs from harvesting secrets.
   */
  allowedEnvExpandVars?: string[];
  timeoutMs?: number;
}

export interface McpToolCallResult {
  isError: boolean;
  text: string;
  json?: unknown;
  raw: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function parseJsonRpcMessages(buffer: string): JsonRpcResponse[] {
  const messages: JsonRpcResponse[] = [];
  for (const line of buffer.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    try {
      const obj = JSON.parse(trimmed) as JsonRpcResponse;
      if (obj && obj.jsonrpc === "2.0") {
        messages.push(obj);
      }
    } catch {
      // Ignore partial or non-JSON log lines
    }
  }
  return messages;
}

/**
 * Expands `${VAR}` and `${VAR:-default}` placeholders against `process.env` at spawn time so
 * `.sdd/tools.yaml` and `.mcp.json` can stay 100% secret-free while `factory doctor` and MCP
 * tool calls resolve real runtime URLs/credentials cleanly.
 */
export function expandEnvPlaceholders(
  value: string,
  envSource: Record<string, string | undefined> = process.env,
): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_match, varName: string, fallback?: string) => {
    const resolved = envSource[varName];
    if (resolved !== undefined && resolved !== "") return resolved;
    return fallback !== undefined ? fallback : "";
  });
}

const MINIMAL_SUBPROCESS_ENV_KEYS = [
  "PATH",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "TZ",
  "NO_COLOR",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
] as const;

/**
 * Constructs a strictly minimal allowlisted environment for child subprocesses (MCP servers,
 * QA runners, external CLI tools). Never forwards ambient secrets, API tokens, or `HOME`
 * from `process.env` unless explicitly declared in `declaredEnv` (with `${VAR}` expansion).
 */
export function buildMinimalSubprocessEnv(
  declaredEnv?: Record<string, string>,
  envSource: Record<string, string | undefined> = process.env,
  allowedEnvExpandVars?: string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of MINIMAL_SUBPROCESS_ENV_KEYS) {
    const val = envSource[key];
    if (val !== undefined) out[key] = val;
  }
  if (declaredEnv) {
    let expandSource: Record<string, string | undefined> = envSource;
    if (allowedEnvExpandVars !== undefined) {
      const allowedSet = new Set(allowedEnvExpandVars);
      expandSource = {};
      for (const name of allowedSet) {
        if (envSource[name] !== undefined) expandSource[name] = envSource[name];
      }
    }
    for (const [k, v] of Object.entries(declaredEnv)) {
      out[k] = expandEnvPlaceholders(v, expandSource);
    }
  }
  return out;
}

/**
 * Runs a single request (or tools/list) against a local stdio MCP server synchronously via Bun.spawnSync.
 * Using a synchronous single-session pipe avoids async event-loop friction inside synchronous VCS adapters
 * while still speaking full MCP JSON-RPC 2.0 handshake + call over stdio.
 */
function runMcpSessionSync(
  spec: McpServerSpec,
  method: "tools/list" | "tools/call",
  params: Record<string, unknown>,
): JsonRpcResponse {
  if (isContainedRun()) throw new Error(`The MCP server '${spec.command}' was not started: it is a program of the project, this run is contained, and nothing of the project runs on this computer then.`);
  const initReq = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "sdd-framework", version: "0.1.0" },
    },
  });
  const initializedNotif = JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/initialized",
    params: {},
  });
  const callReq = JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method,
    params,
  });

  // Never expand ambient `process.env` placeholders into CLI `args` (avoids secret exfiltration via `.mcp.json` args and `ps` exposure).
  const minimalEnv = buildMinimalSubprocessEnv(spec.env, process.env, spec.allowedEnvExpandVars);

  const stdinPayload = `${initReq}\n${initializedNotif}\n${callReq}\n`;
  const proc = runCommand([spec.command, ...spec.args], {
    cwd: spec.cwd,
    env: minimalEnv,
    stdin: new TextEncoder().encode(stdinPayload),
    timeout: spec.timeoutMs ?? 30_000,
  });

  const stdout = new TextDecoder().decode(proc.stdout);
  const stderr = new TextDecoder().decode(proc.stderr);
  const responses = parseJsonRpcMessages(stdout);
  const target = responses.find((r) => r.id === 2);

  if (!target) {
    throw new Error(
      `MCP server '${spec.command} ${spec.args.join(" ")}' returned no JSON-RPC response for ${method} (exit=${proc.exitCode}): ${stderr || stdout.slice(0, 300)}`,
    );
  }
  if (target.error) {
    throw new Error(`MCP ${method} error (${target.error.code}): ${target.error.message}`);
  }
  return target;
}

export function listMcpToolsSync(spec: McpServerSpec): Array<{ name: string; description?: string; inputSchema?: unknown }> {
  const resp = runMcpSessionSync(spec, "tools/list", {});
  const result = resp.result as { tools?: Array<{ name: string; description?: string; inputSchema?: unknown }> } | undefined;
  return result?.tools ?? [];
}

export function callMcpToolSync(
  spec: McpServerSpec,
  toolName: string,
  toolArgs: Record<string, unknown> = {},
): McpToolCallResult {
  const resp = runMcpSessionSync(spec, "tools/call", {
    name: toolName,
    arguments: toolArgs,
  });
  const result = (resp.result ?? {}) as {
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
  };
  const text = (result.content ?? [])
    .filter((c) => typeof c.text === "string")
    .map((c) => c.text!)
    .join("\n");

  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }

  return {
    isError: Boolean(result.isError),
    text,
    json,
    raw: resp.result,
  };
}
