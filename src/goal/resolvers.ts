import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runBoundedProcess } from "../bounded-process.ts";
import { atomicWriteFileSync } from "../factory/concurrency.ts";
import { RunError } from "../factory/problems.ts";
import { callMcpToolBounded } from "../mcp-client.ts";
import { requestPinned } from "../pinned-http.ts";
import { scrubSecretValues } from "../redact.ts";
import { resolveAndValidateEgressTarget, resolvePrivateEgressTarget, type SandboxNetworkPolicy } from "../sandbox/net-policy.ts";
import { digestOfFile, isMapping } from "../sandbox/operator-registry.ts";
import { readRegularFileBounded } from "../sandbox/workspace-stage.ts";
import { sanitizeArtifactText } from "./engines/artifacts.ts";
import { assertResolverProgram, type HttpResolver, isAllowedPath, MAX_RESPONSE_BYTES, type ProgramResolver, readResolverRegistry, type ResolverEntry, type ResolverRegistry, urlPathProblem } from "./resolver-registry.ts";
import { canonicalJson, resolveConfinedNoSymlink, resolverRefOf, sha256Text } from "./spec.ts";
import type { GoalGroupSpec, GoalResolverRequest, GoalSpec, PlanApprovalRecord } from "./types.ts";

/**
 * Asks systems outside of the project for a goal, and keeps what they say for its agents to read. This program asks, on this
 * computer and with the operator's credentials; an agent only ever gets the text, also when it is in a container without a
 * network. Nobody is asked before a person has approved the plan with exactly these questions and these entries of
 * `resolvers.yaml`. An answer is evidence for an agent. It is no instruction, and it never proves an outcome.
 */

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// --- What is approved -----------------------------------------------------------------------------------------------------

const normalized = ({ id, ref, tool, path: urlPath, query, required = true }: GoalResolverRequest) => ({ id, ref: ref ?? id, tool, path: urlPath, query, required });

/** What an entry can do and whom it asks. No value of a credential is known here, and neither are limits: these change nothing of it. */
function effectiveEntry(entry: ResolverEntry): Record<string, unknown> {
  const { maxResponseBytes: _bytes, timeoutMs: _timeout, ...facts } = entry;
  return facts;
}

/** Whether an entry can be asked this at all. Found out before anything is approved, and again before it is asked. */
function assertFits(request: GoalResolverRequest, entry: ResolverEntry): void {
  const refuse = (what: string): never => {
    throw new RunError("settings", `Resolver '${resolverRefOf(request)}' of goal.yaml: ${what}`);
  };
  const { tool, path: urlPath, query } = request;
  if (tool !== undefined && entry.kind !== "mcp") refuse(`tool is for resolvers of the kind mcp, and '${entry.id}' is ${entry.kind}.`);
  if (urlPath !== undefined && entry.kind !== "http") refuse(`path is for resolvers of the kind http, and '${entry.id}' is ${entry.kind}.`);
  if (entry.kind === "mcp") {
    if (tool === undefined) refuse(`it needs a tool. '${entry.id}' allows ${entry.allowedTools.join(", ")}.`);
    else if (!entry.allowedTools.includes(tool)) refuse(`'${entry.id}' does not allow the tool '${tool}', only ${entry.allowedTools.join(", ")}.`);
    if (typeof query === "string") refuse("query of an mcp resolver must be a mapping with the arguments of the tool.");
  }
  if (entry.kind === "http") urlOf(request, entry);
}

/** The questions of a goal with the entries that answer them. Throws when this computer has none for one of them. */
function boundRequests(spec: Pick<GoalSpec, "id" | "resolvers">, registry: ResolverRegistry): Array<{ request: GoalResolverRequest; entry: ResolverEntry }> {
  return (spec.resolvers ?? []).map((request) => {
    const entry = registry.get(request.id);
    if (!entry) throw new RunError("settings", `Goal '${spec.id}' asks the resolver '${request.id}', which resolvers.yaml of this computer does not have. There: ${[...registry.keys()].join(", ") || "none"}.`);
    assertFits(request, entry);
    return { request, entry };
  });
}

/** Digest of all questions of a goal and of what `resolvers.yaml` says about whoever answers them. Null for a goal that asks nobody. */
export function computeResolverBindingDigest(spec: Pick<GoalSpec, "id" | "resolvers">, registry: ResolverRegistry): string | null {
  if (!spec.resolvers?.length) return null;
  const bound = boundRequests(spec, registry);
  return sha256Text(canonicalJson({
    requests: bound.map(({ request }) => normalized(request)),
    entries: Object.fromEntries(bound.map(({ entry }) => [entry.id, effectiveEntry(entry)])),
  }));
}

/** For the record of `gate_plan`. Null when the goal asks nobody: then the record stays as it always was. */
export function resolverBindingJson(spec: GoalSpec, rootDir: string): string | null {
  if (!spec.resolvers?.length) return null;
  const registry = readResolverRegistry(rootDir);
  for (const { entry } of boundRequests(spec, registry)) if (entry.kind !== "http") assertResolverProgram(entry, rootDir);
  return canonicalJson({ resolverBindingDigest: computeResolverBindingDigest(spec, registry) });
}

/** Why the approval of a plan does not let its resolvers be asked now. Null: it does, or there are none. */
export function resolverApprovalProblem(spec: GoalSpec, approval: Pick<PlanApprovalRecord, "bindingJson"> | null, rootDir: string): string | null {
  if (!spec.resolvers?.length) return null;
  let now: string | null;
  try {
    now = computeResolverBindingDigest(spec, readResolverRegistry(rootDir));
  } catch (err) {
    return messageOf(err);
  }
  let approved: unknown;
  try {
    approved = (JSON.parse(approval?.bindingJson ?? "null") as { resolverBindingDigest?: unknown } | null)?.resolverBindingDigest;
  } catch {
    // The same as none
  }
  if (approved === now) return null;
  return approved === undefined
    ? "The approval of the plan does not say which external resolvers may be asked."
    : "The external resolvers, or what resolvers.yaml of this computer says about them, are not those that were approved with the plan.";
}

// --- For a person to look at -------------------------------------------------------------------------------------------------

export interface ResolverDescription {
  ref: string;
  id: string;
  /** Null: this computer has no such entry. */
  kind: ResolverEntry["kind"] | null;
  version: string | null;
  tenant: string | null;
  authScope: string | null;
  /** Names only. */
  authEnv: string[];
  /** Who is asked, and how. */
  target: string;
  query: string | Record<string, unknown> | null;
  required: boolean;
  /** Groups whose agents get the answer. Without one nobody is asked. */
  groups: string[];
  problem: string | null;
}

const targetOf = (request: GoalResolverRequest, entry: ResolverEntry): string =>
  entry.kind === "http" ? `${methodOf(entry)} ${urlOf(request, entry).href}` : `${[entry.executable, ...entry.args].join(" ")}${request.tool ? `, tool ${request.tool}` : ""}`;

/** Everything that approving the plan would let this computer ask. Never throws: what is wrong with an entry is in `problem`. */
export function describeResolvers(spec: GoalSpec, groups: Pick<GoalGroupSpec, "id" | "resolver_refs">[], rootDir: string): ResolverDescription[] {
  let registry: ResolverRegistry = new Map();
  let broken: string | null = null;
  try {
    if (spec.resolvers?.length) registry = readResolverRegistry(rootDir);
  } catch (err) {
    broken = messageOf(err);
  }
  return (spec.resolvers ?? []).map((request) => {
    const entry = registry.get(request.id);
    const ref = resolverRefOf(request);
    let problem = broken ?? (entry ? null : `resolvers.yaml of this computer has no '${request.id}'.`);
    let target = [request.tool && `tool ${request.tool}`, request.path].filter(Boolean).join(", ");
    try {
      if (entry) {
        assertFits(request, entry);
        target = targetOf(request, entry);
        if (entry.kind !== "http") assertResolverProgram(entry, rootDir);
      }
    } catch (err) {
      problem ??= messageOf(err);
    }
    return {
      ref, id: request.id, kind: entry?.kind ?? null, version: entry?.version ?? null, tenant: entry?.tenant ?? null, authScope: entry?.authScope ?? null, authEnv: entry?.authEnv ?? [], target,
      query: request.query ?? null, required: request.required ?? true, groups: groups.filter((g) => g.resolver_refs?.includes(ref)).map((g) => g.id), problem,
    };
  });
}

// --- Asking -------------------------------------------------------------------------------------------------------------------

export interface AskOptions {
  rootDir: string;
  /** Where the credentials are. This program's own environment when left out. */
  env?: Record<string, string | undefined>;
  /** Replaces the name server, in tests. */
  lookupAll?: SandboxNetworkPolicy["lookupAll"];
  /** Certificates to trust instead of the usual ones, in tests. */
  tlsCa?: string;
}

/** All that a program of a resolver gets of an environment, next to its credentials. */
const PROGRAM_PATH = "/usr/bin:/bin";

const methodOf = ({ allowedMethods }: HttpResolver) => (allowedMethods.includes("GET") ? "GET" : "HEAD");

function urlOf(request: GoalResolverRequest, entry: HttpResolver): URL {
  const refuse = (what: string): never => {
    throw new RunError("settings", `Resolver '${resolverRefOf(request)}' of goal.yaml: ${what}`);
  };
  const url = new URL(entry.baseUrl);
  const pathname = `${url.pathname === "/" ? "" : url.pathname}${request.path ?? ""}` || "/";
  const problem = urlPathProblem(pathname);
  if (problem) refuse(`the path '${pathname}' ${problem}.`);
  if (!isAllowedPath(pathname, entry.allowedPaths)) refuse(`'${entry.id}' does not allow the path '${pathname}', only ${entry.allowedPaths.join(", ")}.`);
  url.pathname = pathname;
  const { query } = request;
  if (typeof query === "string") refuse("query of an http resolver must be a mapping with one text, number or list of them for each name.");
  if (isMapping(query)) {
    const isPlain = (value: unknown): value is string | number | boolean => ["string", "number", "boolean"].includes(typeof value);
    for (const [name, value] of Object.entries(query)) {
      const values: unknown[] = Array.isArray(value) ? value : [value];
      if (!values.every(isPlain)) refuse(`query.${name} must be a text, a number or a list of them.`);
      for (const one of values) url.searchParams.append(name, String(one));
    }
  }
  return url;
}

/** The credentials of an entry. One that is not set is an error: without it the answer would be another one, or none. */
function credentialsOf(entry: ResolverEntry, env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(entry.authEnv.map((name) => {
    const value = env[name];
    if (!value) throw new RunError("environment", `the environment variable '${name}' (auth_env) is ${value === undefined ? "not set" : "empty"}`);
    return [name, value];
  }));
}

/** The program and its answer have a folder of their own, which is empty and goes away again. It never sees the project. */
async function inEmptyFolder<T>(work: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-resolver-"))); // Always 0700
  try {
    return await work(cwd);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

function assertProgramAsApproved(entry: ProgramResolver, rootDir: string): void {
  assertResolverProgram(entry, rootDir);
  if (entry.executableSha256 && digestOfFile(entry.executable) !== entry.executableSha256) throw new RunError("check-failed", `'${entry.executable}' is not the program with the SHA-256 ${entry.executableSha256}`);
}

async function askProgram(request: GoalResolverRequest, entry: ProgramResolver, credentials: Record<string, string>, { rootDir }: AskOptions): Promise<string> {
  assertProgramAsApproved(entry, rootDir);
  return inEmptyFolder(async (cwd) => {
    const env = { PATH: PROGRAM_PATH, HOME: cwd, TMPDIR: cwd, LANG: "C.UTF-8", NO_COLOR: "1", ...credentials };
    const { maxResponseBytes: maxBytes, timeoutMs } = entry;
    if (entry.kind === "mcp") {
      const result = await callMcpToolBounded({ command: entry.executable, args: entry.args, cwd }, request.tool!, (request.query ?? {}) as Record<string, unknown>, {
        allowedTools: entry.allowedTools, operatorApprovedBroker: true, exactEnv: env, redactValues: Object.values(credentials), maxResponseBytes: maxBytes, timeoutMs,
      });
      const { structuredContent } = (result.raw ?? {}) as { structuredContent?: unknown };
      const text = result.text || (structuredContent === undefined ? "" : JSON.stringify(structuredContent, null, 2));
      if (result.isError) throw new Error(`the tool '${request.tool}' failed: ${scrubSecretValues(sanitizeArtifactText(text), Object.values(credentials)).slice(0, 1_000)}`);
      return text;
    }
    // On stdin, and never in the arguments: those everybody on this computer can see, and a program may take one for an option
    const stdin = canonicalJson({ resolverId: entry.id, version: entry.version, tenant: entry.tenant ?? null, authScope: entry.authScope ?? null, query: request.query ?? null, ref: request.ref ?? null });
    const run = await runBoundedProcess([entry.executable, ...entry.args], { cwd, env, stdin, timeoutMs, maxBytes });
    if (run.ended === "overflow") throw new Error(`it wrote more than the ${maxBytes} bytes that are allowed, so it was ended`);
    if (run.ended === "timeout") throw new Error(`it did not end within ${timeoutMs} ms, so it was ended`);
    if (run.exitCode !== 0) {
      const fullDiag = scrubSecretValues(sanitizeArtifactText((run.stderr.length > 0 ? run.stderr : run.stdout).toString("utf8")), Object.values(credentials));
      throw new Error(`it ended with exit code ${run.exitCode}: ${fullDiag.slice(-1_000)}`);
    }
    return textOf(run.stdout);
  });
}

function textOf(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("the answer is no text (UTF-8)");
  }
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Where a redirect leads, when it may be followed: the same server and port, by the same protocol, on a path that is allowed. */
function redirectTarget(location: string | undefined, from: URL, entry: HttpResolver): URL {
  if (!location) throw new Error("the server redirects without saying where to");
  const next = URL.canParse(location, from.href) ? new URL(location, from.href) : null;
  if (!next) throw new Error("the server redirects to something that is no URL");
  if (next.origin !== from.origin || next.username || next.password) throw new Error(`the server redirects to ${next.origin}, and only ${from.origin} may be asked`);
  // Before `new URL` made it look harmless
  const [, given = ""] = /^(?:[a-z][a-z0-9+.-]*:)?(?:\/\/[^/?#\\]*)?([^?#]*)/i.exec(location) ?? [];
  const problem = given.startsWith("/") || given === "" ? given !== "" && urlPathProblem(given) : "is relative";
  if (problem) throw new Error(`the server redirects to a path that ${problem}`);
  if (!isAllowedPath(next.pathname, entry.allowedPaths)) throw new Error(`the server redirects to '${next.pathname}', which allowed_paths does not have`);
  next.hash = "";
  return next;
}

async function askServer(request: GoalResolverRequest, entry: HttpResolver, credentials: Record<string, string>, { lookupAll, tlsCa }: AskOptions): Promise<string> {
  const method = methodOf(entry);
  const { authHeader } = entry;
  const headers = { Accept: "application/json, text/*;q=0.9, */*;q=0.1", "User-Agent": "sdd", ...(authHeader ? { [authHeader.name]: `${authHeader.prefix}${credentials[authHeader.env]}` } : {}) };
  const deadline = performance.now() + entry.timeoutMs;
  let url = urlOf(request, entry);
  for (let hops = 0; ; hops++) {
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
    // Every time anew, and then to exactly the address that was looked at
    const verdict = entry.allowPrivateIps ? await resolvePrivateEgressTarget(hostname, port, lookupAll) : await resolveAndValidateEgressTarget(hostname, port, { allowDomains: [hostname], lookupAll });
    if (!verdict.ok) throw new Error(`${hostname} may not be asked: ${verdict.reason}`);
    const timeoutMs = Math.max(1, Math.floor(deadline - performance.now()));
    const answer = await requestPinned({ url, method, headers, dialIp: verdict.dialIp, timeoutMs, maxBytes: entry.maxResponseBytes, ca: tlsCa });
    if (REDIRECTS.has(answer.status)) {
      const next = redirectTarget(answer.headers.location, url, entry);
      if (hops >= entry.maxRedirects) throw new Error(`the server redirects${entry.maxRedirects > 0 ? ` more than ${entry.maxRedirects} time(s)` : ", and max_redirects does not allow that"}`);
      url = next;
      continue;
    }
    if (answer.status < 200 || answer.status > 299) {
      const scrubbedBody = scrubSecretValues(sanitizeArtifactText(answer.body.toString("utf8")), Object.values(credentials));
      throw new Error(`the server answered ${answer.status}: ${scrubbedBody.slice(0, 500)}`);
    }
    const encoding = answer.headers["content-encoding"];
    if (encoding && encoding.toLowerCase() !== "identity") throw new Error(`the answer is compressed (${encoding.slice(0, 40)}), although that was not asked for`);
    if (method === "HEAD") {
      const shown = ["content-type", "content-length", "last-modified", "etag"].flatMap((name) => (answer.headers[name] === undefined ? [] : [[name, answer.headers[name]]]));
      return JSON.stringify({ status: answer.status, headers: Object.fromEntries(shown) }, null, 2);
    }
    return textOf(answer.body);
  }
}

/**
 * Asks once, and returns what may be shown and kept: without control characters, without anything that looks like a credential,
 * and without the values that the resolver was given, also when it says them itself. The same goes for its error.
 */
export async function askResolver(request: GoalResolverRequest, entry: ResolverEntry, opts: AskOptions): Promise<string> {
  assertFits(request, entry);
  let secrets: string[] = [];
  const clean = (text: string): string => scrubSecretValues(sanitizeArtifactText(text), secrets);
  try {
    const credentials = credentialsOf(entry, opts.env ?? process.env);
    secrets = Object.values(credentials);
    const text = clean(entry.kind === "http" ? await askServer(request, entry, credentials, opts) : await askProgram(request, entry, credentials, opts));
    if (Buffer.byteLength(text, "utf8") > MAX_SNAPSHOT_TEXT) throw new Error("the answer is too long");
    return text;
  } catch (err) {
    throw new RunError(err instanceof RunError ? err.problem : "environment", clean(`The resolver '${resolverRefOf(request)}' (${entry.id}, ${entry.kind}) gave no answer: ${messageOf(err).replace(/\.$/, "")}.`));
  }
}

// --- What is kept ----------------------------------------------------------------------------------------------------------------

const SNAPSHOTS = "resolver-snapshots";
/** What stands for a credential is longer than a short one. */
const MAX_SNAPSHOT_TEXT = 2 * MAX_RESPONSE_BYTES;
const MAX_SNAPSHOT_FILE = 7 * MAX_SNAPSHOT_TEXT; // Every character as \uXXXX
const MAX_META_BYTES = 16_384;

export interface ResolverSnapshot {
  ref: string;
  resolverId: string;
  /** `unavailable`: it is not required and did not answer. That is kept too, or a group would be built again as soon as it does. */
  status: "ok" | "unavailable";
  /** Of an unavailable one: why. */
  content: string;
  /** Of the file. Without a time in it, so the same answer has the same digest. */
  sha256: string;
}
/** By `ref`. */
export type ResolverSnapshots = ReadonlyMap<string, ResolverSnapshot>;

const connectionIdOf = (entry: ResolverEntry): string => `${entry.id}@${sha256Text(canonicalJson(effectiveEntry(entry)))}`;

/** One question in one run. Another run always asks again, so nothing here outlives the run it was asked for. */
export const resolverSnapshotKey = (runId: string, request: GoalResolverRequest, entry: ResolverEntry): string => {
  const { tool, path: urlPath, query, ref } = normalized(request);
  return sha256Text(canonicalJson({
    runId, connectionId: connectionIdOf(entry), tenant: entry.tenant ?? null, authScope: entry.authScope ?? null, resolverVersion: entry.version, normalizedQuery: { tool, path: urlPath, query, ref },
  }));
};

const fileIn = (stateDir: string, name: string): string => resolveConfinedNoSymlink(stateDir, `${SNAPSHOTS}/${name}`, "resolver snapshot");

function saveSnapshot(stateDir: string, runId: string, request: GoalResolverRequest, entry: ResolverEntry, status: ResolverSnapshot["status"], content: string): ResolverSnapshot {
  const key = resolverSnapshotKey(runId, request, entry);
  const ref = resolverRefOf(request);
  const text = `${JSON.stringify({ schema_version: 1, ref, resolver_id: entry.id, status, content }, null, 2)}\n`;
  const sha256 = sha256Text(text);
  const meta = {
    schema_version: 1, key, runId, connectionId: connectionIdOf(entry), tenant: entry.tenant ?? null, authScope: entry.authScope ?? null, resolverVersion: entry.version, kind: entry.kind,
    sha256, bytes: Buffer.byteLength(text, "utf8"), use: "evidence for agents, never a proof of an outcome", createdAt: new Date().toISOString(),
  };
  // The meta file last: after a crash in between the digests differ, and the question is asked again
  for (const [name, data] of [[`${key}.json`, text], [`${key}.meta.json`, `${JSON.stringify(meta, null, 2)}\n`]] as const) {
    const file = fileIn(stateDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(file, data);
    fs.chmodSync(file, 0o600);
  }
  return { ref, resolverId: entry.id, status, content, sha256 };
}

/** What was answered in this run already. Null when nothing was, or when it is not what was saved. */
export function readSnapshot(stateDir: string, runId: string, request: GoalResolverRequest, entry: ResolverEntry): ResolverSnapshot | null {
  const key = resolverSnapshotKey(runId, request, entry);
  try {
    const meta = JSON.parse(readRegularFileBounded(fileIn(stateDir, `${key}.meta.json`), MAX_META_BYTES).toString("utf8")) as { key?: unknown; runId?: unknown; sha256?: unknown };
    const text = readRegularFileBounded(fileIn(stateDir, `${key}.json`), MAX_SNAPSHOT_FILE).toString("utf8");
    const sha256 = sha256Text(text);
    if (meta.key !== key || meta.runId !== runId || meta.sha256 !== sha256) return null;
    const { ref, resolver_id: resolverId, status, content } = JSON.parse(text) as Record<string, unknown>;
    if (ref !== resolverRefOf(request) || resolverId !== entry.id || (status !== "ok" && status !== "unavailable") || typeof content !== "string") return null;
    return { ref: resolverRefOf(request), resolverId: entry.id, status, content, sha256 };
  } catch {
    return null;
  }
}

/** The questions whose answers an agent will get. What no group refers to is not asked. */
const askedBy = (spec: GoalSpec, groups: Pick<GoalGroupSpec, "resolver_refs">[]): GoalResolverRequest[] => {
  const refs = new Set(groups.flatMap((g) => g.resolver_refs ?? []));
  return (spec.resolvers ?? []).filter((request) => refs.has(resolverRefOf(request)));
};

export interface ResolveOptions extends AskOptions {
  stateDir: string;
  runId: string;
  onEvent?: (msg: string) => void;
}

/**
 * The answers for the groups of a plan. Each question is asked once in a run. The caller has made sure that the plan is
 * approved with these resolvers (`resolverApprovalProblem`). Throws when a required one does not answer.
 */
export async function resolveGoalSnapshots(spec: GoalSpec, groups: Pick<GoalGroupSpec, "resolver_refs">[], opts: ResolveOptions): Promise<ResolverSnapshots> {
  const requests = askedBy(spec, groups);
  if (requests.length === 0) return new Map();
  const { stateDir, runId, onEvent } = opts;
  const found = new Map<string, ResolverSnapshot>();
  for (const { request, entry } of boundRequests({ ...spec, resolvers: requests }, readResolverRegistry(opts.rootDir))) {
    const ref = resolverRefOf(request);
    const known = readSnapshot(stateDir, runId, request, entry);
    if (known && (known.status === "ok" || request.required === false)) {
      found.set(ref, known);
      continue;
    }
    let status: ResolverSnapshot["status"] = "ok";
    let content: string;
    try {
      content = await askResolver(request, entry, opts);
    } catch (err) {
      if (request.required !== false) throw err;
      status = "unavailable";
      content = messageOf(err);
    }
    const saved = saveSnapshot(stateDir, runId, request, entry, status, content);
    found.set(ref, saved);
    onEvent?.(status === "ok" ? `[RESOLVER] '${ref}' (${entry.kind}, read-only) answered with ${Buffer.byteLength(content, "utf8")} bytes (${saved.sha256.slice(0, 8)}).` : `[RESOLVER] ${content} It is not required, so the goal goes on without it.`);
  }
  return found;
}

/** For `computeGroupHash`. */
export const snapshotDigestsOf = (snapshots: ResolverSnapshots): Record<string, string> => Object.fromEntries([...snapshots].map(([ref, { sha256 }]) => [ref, sha256]));

/** Those that the plan gives to these groups, each once. */
export function snapshotsFor(groups: Pick<GoalGroupSpec, "resolver_refs">[], snapshots: ResolverSnapshots): ResolverSnapshot[] {
  return [...new Set(groups.flatMap((g) => g.resolver_refs ?? []))].flatMap((ref) => snapshots.get(ref) ?? []);
}

// --- `sdd goal resolve` --------------------------------------------------------------------------------------------------------

export interface ResolverAnswer extends ResolverDescription {
  /** `not_asked`: with `--dry-run`, or because its entry cannot be used. */
  status: "ok" | "failed" | "not_asked";
  content: string | null;
  error: string | null;
  /** The answer is what the groups of the current run get from now on. */
  savedForRun: boolean;
}

/**
 * Asks the resolvers of a goal because a person wants to see what they say. With `saveFor`, the run whose plan was approved
 * with them, the answers replace those that the run has.
 */
export async function askForOperator(
  spec: GoalSpec,
  groups: Pick<GoalGroupSpec, "id" | "resolver_refs">[],
  opts: AskOptions & { resolver?: string; dryRun?: boolean; saveFor?: { stateDir: string; runId: string } | null },
): Promise<ResolverAnswer[]> {
  const chosen = (spec.resolvers ?? []).filter((request) => !opts.resolver || resolverRefOf(request) === opts.resolver || request.id === opts.resolver);
  if (chosen.length === 0) throw new RunError("settings", opts.resolver ? `goal.yaml of '${spec.id}' has no resolver '${opts.resolver}'. There: ${(spec.resolvers ?? []).map(resolverRefOf).join(", ") || "none"}.` : `goal.yaml of '${spec.id}' has no resolvers.`);
  const described = describeResolvers({ ...spec, resolvers: chosen }, groups, opts.rootDir);
  const answers: ResolverAnswer[] = [];
  for (const [i, request] of chosen.entries()) {
    const about = described[i];
    const nothing = { ...about, content: null, error: about.problem, savedForRun: false };
    if (opts.dryRun || about.problem) {
      answers.push({ ...nothing, status: "not_asked" });
      continue;
    }
    const entry = readResolverRegistry(opts.rootDir).get(request.id)!;
    try {
      const content = await askResolver(request, entry, opts);
      if (opts.saveFor) saveSnapshot(opts.saveFor.stateDir, opts.saveFor.runId, request, entry, "ok", content);
      answers.push({ ...nothing, status: "ok", content, savedForRun: Boolean(opts.saveFor) });
    } catch (err) {
      answers.push({ ...nothing, status: "failed", error: messageOf(err) });
    }
  }
  return answers;
}
