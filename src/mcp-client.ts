/**
 * Zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 stdio client for Bun.
 * Speaks standard MCP `initialize` -> `notifications/initialized` -> `tools/list` | `tools/call`.
 */

import fs from "node:fs";
import { runBoundedProcess } from "./bounded-process.ts";
import { scrubSecretValues } from "./redact.ts";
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

const MAX_ERROR_TAIL = 2_000;
const notInContained = (spec: McpServerSpec): string =>
  `The MCP server '${spec.command}' was not started: it is a program of the project, this run is contained, and nothing of the project runs on this computer then.`;

/** The three lines of a session with one request. The answer to the request has the id 2. */
function sessionMessages(method: "tools/list" | "tools/call", params: Record<string, unknown>): [initialize: string, initialized: string, request: string] {
  const line = (message: object): string => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;
  return [
    line({ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "sdd-framework", version: "0.1.0" } } }),
    line({ method: "notifications/initialized", params: {} }),
    line({ id: 2, method, params }),
  ];
}

/** The values that the server got for the variables its settings name. Without a file of this computer or a short word: these are no secrets, and an error could not be read without them. */
const declaredValues = (spec: McpServerSpec, env: Record<string, string>): string[] =>
  Object.keys(spec.env ?? {}).map((name) => env[name] ?? "").filter((value) => value.length >= 6 && !(value.startsWith("/") && fs.existsSync(value)));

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
  if (isContainedRun()) throw new Error(notInContained(spec));
  const [initReq, initializedNotif, callReq] = sessionMessages(method, params);

  // Never expand ambient `process.env` placeholders into CLI `args` (avoids secret exfiltration via `.mcp.json` args and `ps` exposure).
  const minimalEnv = buildMinimalSubprocessEnv(spec.env, process.env, spec.allowedEnvExpandVars);

  const stdinPayload = `${initReq}${initializedNotif}${callReq}`;
  // What it was given may be in what it says when it fails
  const scrub = (text: string): string => scrubSecretValues(text, declaredValues(spec, minimalEnv));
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
      scrub(`MCP server '${spec.command} ${spec.args.join(" ")}' returned no JSON-RPC response for ${method} (exit=${proc.exitCode}): ${stderr.slice(-MAX_ERROR_TAIL) || stdout.slice(0, 300)}`),
    );
  }
  if (target.error) {
    throw new Error(scrub(`MCP ${method} error (${target.error.code}): ${target.error.message}`));
  }
  return target;
}

type ToolList = Array<{ name: string; description?: string; inputSchema?: unknown }>;
const toolsIn = (resp: JsonRpcResponse): ToolList => (resp.result as { tools?: ToolList } | undefined)?.tools ?? [];

export function listMcpToolsSync(spec: McpServerSpec): ToolList {
  return toolsIn(runMcpSessionSync(spec, "tools/list", {}));
}

function toolResultOf(resp: JsonRpcResponse): McpToolCallResult {
  const result = (resp.result ?? {}) as { isError?: boolean; content?: Array<{ type?: string; text?: string }> };
  const text = (Array.isArray(result.content) ? result.content : []).flatMap((c) => (typeof c?.text === "string" ? [c.text] : [])).join("\n");
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { isError: Boolean(result.isError), text, json, raw: resp.result };
}

export function callMcpToolSync(
  spec: McpServerSpec,
  toolName: string,
  toolArgs: Record<string, unknown> = {},
): McpToolCallResult {
  return toolResultOf(runMcpSessionSync(spec, "tools/call", { name: toolName, arguments: toolArgs }));
}

// --- For servers whose answers are not trusted --------------------------------------------------------------------------

export const DEFAULT_MCP_RESPONSE_BYTES = 256 * 1024;
export const MAX_MCP_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface BoundedMcpOptions {
  /** Of stdout and of stderr, each. 262144 when left out, and 2097152 at most. With more the server is ended. */
  maxResponseBytes?: number;
  timeoutMs?: number;
  /**
   * The program is one that the operator of this computer has approved in `resolvers.yaml`, outside of every repository. Only
   * such a one starts in a contained run. Never set it for a server of `.mcp.json`.
   */
  operatorApprovedBroker?: boolean;
  /** All that the server gets of an environment. Left out: the same minimal one as in `callMcpToolSync`. */
  exactEnv?: Record<string, string>;
  /** Credentials that the server got. They are taken out of every error. */
  redactValues?: readonly string[];
}

/** One request, with an answer that is read as it comes. The server and all that it started are gone afterwards. */
async function runMcpSessionBounded(spec: McpServerSpec, method: "tools/list" | "tools/call", params: Record<string, unknown>, opts: BoundedMcpOptions): Promise<JsonRpcResponse> {
  if (isContainedRun() && opts.operatorApprovedBroker !== true) throw new Error(notInContained(spec));
  const env = opts.exactEnv ?? buildMinimalSubprocessEnv(spec.env, process.env, spec.allowedEnvExpandVars);
  const secrets = [...(opts.redactValues ?? []), ...declaredValues(spec, env)];
  const fail = (message: string): never => {
    throw new Error(scrubSecretValues(message, secrets));
  };
  const maxBytes = Math.min(MAX_MCP_RESPONSE_BYTES, Math.max(1, opts.maxResponseBytes ?? DEFAULT_MCP_RESPONSE_BYTES));
  const timeoutMs = Math.max(1, opts.timeoutMs ?? spec.timeoutMs ?? 30_000);
  const [initialize, initialized, request] = sessionMessages(method, params);

  const decoder = new TextDecoder();
  const answers: JsonRpcResponse[] = [];
  let line = "";
  const answerTo = (id: number) => answers.find((answer) => answer.id === id && (answer.result !== undefined || answer.error !== undefined));
  let isAsked = false;
  const run = await runBoundedProcess([spec.command, ...spec.args], {
    cwd: spec.cwd, env, timeoutMs, maxBytes, stdin: initialize,
    onStdout: (chunk, io) => {
      const parts = (line + decoder.decode(chunk, { stream: true })).split("\n");
      line = parts.pop() ?? "";
      answers.push(...parts.flatMap(parseJsonRpcMessages));
      if (answerTo(1)?.error) return io.finish();
      if (!isAsked && answerTo(1)) {
        isAsked = true;
        io.write(initialized + request);
      }
      if (answerTo(2)) io.finish();
    },
  }).catch((err: unknown) => fail(`MCP server '${spec.command}' could not be started: ${err instanceof Error ? err.message : String(err)}`));
  answers.push(...parseJsonRpcMessages(line)); // Without a line end, when it ended right after it

  if (run.ended === "overflow") return fail(`MCP server '${spec.command}' wrote more than the ${maxBytes} bytes that are allowed for ${method}, so it was ended.`);
  const answer = answerTo(2) ?? (answerTo(1)?.error ? answerTo(1) : undefined);
  if (answer?.error) return fail(`MCP ${method} error (${answer.error.code}): ${answer.error.message}`);
  if (answer) return answer;
  if (run.ended === "timeout") return fail(`MCP server '${spec.command}' did not answer ${method} within ${timeoutMs} ms, so it was ended.`);
  const fullDiag = scrubSecretValues(run.stderr.toString("utf8") || run.stdout.toString("utf8"), secrets);
  const said = fullDiag.slice(-MAX_ERROR_TAIL);
  return fail(`MCP server '${spec.command}' returned no JSON-RPC response for ${method} (exit=${run.exitCode}): ${said}`);
}

/** As `listMcpToolsSync`, with an answer that has a limit. */
export const listMcpToolsBounded = async (spec: McpServerSpec, opts: BoundedMcpOptions = {}): Promise<ToolList> => toolsIn(await runMcpSessionBounded(spec, "tools/list", {}, opts));

/** Calls a tool that `allowedTools` names exactly. For any other one the server is not even started. */
export async function callMcpToolBounded(
  spec: McpServerSpec,
  toolName: string,
  toolArgs: Record<string, unknown>,
  opts: BoundedMcpOptions & { allowedTools: readonly string[] },
): Promise<McpToolCallResult> {
  if (!opts.allowedTools.includes(toolName)) throw new Error(`The tool '${toolName}' of the MCP server '${spec.command}' is not one of those that are allowed (${opts.allowedTools.join(", ") || "none"}), so it was not called.`);
  return toolResultOf(await runMcpSessionBounded(spec, "tools/call", { name: toolName, arguments: toolArgs }, opts));
}
