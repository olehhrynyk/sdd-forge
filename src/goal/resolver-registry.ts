import fs from "node:fs";
import path from "node:path";
import { locateGlobalStateDir } from "../factory/concurrency.ts";
import { RunError } from "../factory/problems.ts";
import { ENV_NAME_RE, isExecutionEnv } from "../sandbox/credentials.ts";
import { assertOperatorFile, EntryReader, isMapping, readOperatorRegistry, RESOLVERS_FILE } from "../sandbox/operator-registry.ts";

/**
 * `~/.sdd/runtime/resolvers.yaml`: which systems outside of the project agents may be told something about, and how this
 * computer asks them. Only its operator writes it. A goal names an entry and a question, and never a program, an address or a
 * credential.
 */

export type ResolverKind = "mcp" | "cli" | "http";
export type ResolverHttpMethod = "GET" | "HEAD";

interface ResolverBase {
  id: string;
  version: string;
  /** Nothing else exists: a resolver never changes anything. */
  access: "read_only";
  /** Names of variables of this computer. Never their values. */
  authEnv: string[];
  tenant?: string;
  authScope?: string;
  maxResponseBytes: number;
  timeoutMs: number;
}
export interface ProgramResolver extends ResolverBase {
  kind: "mcp" | "cli";
  executable: string;
  executableSha256?: string;
  args: string[];
  /** Of `mcp`. */
  allowedTools: string[];
}
export interface HttpResolver extends ResolverBase {
  kind: "http";
  baseUrl: string;
  allowInsecureHttp: boolean;
  allowedMethods: ResolverHttpMethod[];
  allowedPaths: string[];
  allowPrivateIps: boolean;
  authHeader?: { name: string; env: string; prefix: string };
  maxRedirects: number;
}
export type ResolverEntry = ProgramResolver | HttpResolver;
export type ResolverRegistry = Map<string, ResolverEntry>;

export const RESOLVER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const DEFAULT_RESPONSE_BYTES = 65_536;
export const MAX_RESPONSE_BYTES = 262_144;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 3;
const WHAT = "external resolvers";

const COMMON = ["kind", "version", "access", "auth_env", "tenant", "auth_scope", "max_response_bytes", "timeout_ms"];
const OF_KIND: Record<ResolverKind, string[]> = {
  mcp: ["executable", "executable_sha256", "args", "allowed_tools"],
  cli: ["executable", "executable_sha256", "args"],
  http: ["base_url", "allow_insecure_http", "allowed_methods", "allowed_paths", "allow_private_ips", "auth_header", "max_redirects"],
};
/** Of one connection, or decided by this program. */
const RESERVED_HEADERS = new Set(["host", "connection", "content-length", "transfer-encoding", "accept", "accept-encoding", "user-agent", "te", "trailer", "upgrade", "expect", "proxy-authorization", "proxy-connection", "keep-alive"]);

/** What is wrong with a path that a URL is made of, or null. The strict spelling means that no two programs read it in two ways. */
export function urlPathProblem(path: string): string | null {
  if (/[\0-\x20\x7f]/.test(path)) return "must not have spaces or control characters";
  if (!path.startsWith("/")) return "must begin with '/'";
  if (/[?#]/.test(path)) return "must not have a query or a fragment";
  if (/\\|%5c/i.test(path)) return "must not have a backslash";
  if (/%(?:25)*(?:2e|2f|5c|00)/i.test(path)) return "must not hide '.', '/' or a zero byte behind '%'";
  if (path.includes("//")) return "must not have an empty part";
  if (path.split("/").some((part) => part === "." || part === ".." || /^\.{1,2};/.test(part))) return "must not have '.' or '..'";
  if (!URL.canParse(path, "https://x") || new URL(path, "https://x").pathname !== path) return "is not in its canonical form (encode special characters with '%')";
  return null;
}

/** `/v1/issues` is itself and all below it. `*` stands for one part. */
export function isAllowedPath(path: string, allowed: readonly string[]): boolean {
  const parts = path.split("/");
  return allowed.some((rule) => {
    const wanted = rule.replace(/(?<=.)\/$/, "").split("/");
    if (rule === "/") return true;
    return wanted.length <= parts.length && wanted.every((part, i) => part === parts[i] || (part === "*" && parts[i] !== ""));
  });
}

function readHttp(read: EntryReader, base: ResolverBase, raw: unknown): HttpResolver {
  const allowInsecureHttp = read.flag("allow_insecure_http") ?? false;
  const given = read.needText("base_url");
  const url = URL.canParse(given) ? new URL(given) : read.wrong(`: base_url '${given}' is not a URL.`);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && allowInsecureHttp)) read.wrong(`: base_url must begin with https://${url.protocol === "http:" ? " (or set allow_insecure_http: true, and everybody on the way can read and change what is said)" : ""}.`);
  if (url.username || url.password) read.wrong(": base_url must not have a user name or password. Use auth_header and auth_env.");
  if (url.search || url.hash || /[?#]/.test(given)) read.wrong(": base_url must not have a query or a fragment.");
  const pathProblem = urlPathProblem(url.pathname) ?? (given.replace(/^[^:]+:\/\/[^/]*/, "") || "/") !== url.pathname;
  if (pathProblem) read.wrong(`: the path of base_url ${typeof pathProblem === "string" ? pathProblem : "is not in its canonical form"}.`);

  const methods = read.texts("allowed_methods") ?? [];
  const wrongMethod = methods.find((method) => method !== "GET" && method !== "HEAD");
  if (methods.length === 0 || wrongMethod !== undefined) read.wrong(`: allowed_methods must have GET, HEAD or both${wrongMethod === undefined ? "" : `, and never ${JSON.stringify(wrongMethod)}: a resolver only reads`}.`);
  const paths = read.texts("allowed_paths") ?? [];
  if (paths.length === 0) read.wrong(": allowed_paths must name at least one path, for example /v1/issues.");
  for (const path of paths) {
    const problem = urlPathProblem(path);
    if (problem) read.wrong(`: allowed_paths has '${path}', which ${problem}.`);
  }

  const header = (raw as Record<string, unknown>).auth_header;
  let authHeader: HttpResolver["authHeader"];
  if (header !== undefined) {
    if (!isMapping(header)) return read.wrong(": auth_header must be a mapping with name, env and prefix.");
    const other = Object.keys(header).find((key) => !["name", "env", "prefix"].includes(key));
    if (other !== undefined) read.wrong(`has an unknown setting 'auth_header.${other}'. There are name, env and prefix.`);
    const { name, env, prefix = "" } = header;
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/i.test(name) || RESERVED_HEADERS.has(name.toLowerCase())) return read.wrong(`: auth_header.name must be the name of a header for credentials, not ${JSON.stringify(name)}.`);
    if (typeof env !== "string" || !base.authEnv.includes(env)) return read.wrong(`: auth_header.env must be one of auth_env, not ${JSON.stringify(env)}.`);
    if (typeof prefix !== "string" || !/^[\x20-\x7e]{0,64}$/.test(prefix)) return read.wrong(": auth_header.prefix must be a short text, for example \"Bearer \".");
    authHeader = { name, env, prefix };
  }
  if (base.authEnv.some((name) => name !== authHeader?.env)) read.wrong(": auth_env has a variable that auth_header does not use, so it would never be sent.");
  return {
    ...base, kind: "http", baseUrl: url.href.replace(/\/$/, ""), allowInsecureHttp, allowedMethods: [...new Set(methods as ResolverHttpMethod[])], allowedPaths: paths,
    allowPrivateIps: read.flag("allow_private_ips") ?? false, ...(authHeader ? { authHeader } : {}), maxRedirects: read.whole("max_redirects", 0, MAX_REDIRECTS) ?? 0,
  };
}

function readProgram(read: EntryReader, base: ResolverBase, kind: "mcp" | "cli", needsDigest: boolean): ProgramResolver {
  const executableSha256 = read.matching("executable_sha256", /^[0-9a-f]{64}$/i, "a SHA-256 (64 hexadecimal digits)")?.toLowerCase();
  if (needsDigest && !executableSha256) read.wrong("needs executable_sha256, because require_resolver_digest is set.");
  const allowedTools = kind === "mcp" ? (read.texts("allowed_tools") ?? []) : [];
  if (kind === "mcp" && allowedTools.length === 0) read.wrong(": allowed_tools must name at least one tool.");
  const vague = allowedTools.find((tool) => /[*?\s]/.test(tool));
  if (vague !== undefined) read.wrong(`: allowed_tools has '${vague}'. Name every tool exactly.`);
  return { ...base, kind, executable: read.needText("executable"), ...(executableSha256 ? { executableSha256 } : {}), args: read.texts("args") ?? [], allowedTools: [...new Set(allowedTools)] };
}

function readEntry(id: string, raw: unknown, needsDigest: boolean): ResolverEntry {
  const where = `${RESOLVERS_FILE} of this computer: resolver '${id}'`;
  if (!RESOLVER_ID_RE.test(id)) throw new RunError("settings", `${where} has an invalid id. Use small letters, digits, '_' or '-'.`);
  if (!isMapping(raw)) throw new RunError("settings", `${where} must be a mapping.`);
  const { kind } = raw;
  if (kind !== "mcp" && kind !== "cli" && kind !== "http") throw new RunError("settings", `${where}: kind must be mcp, cli or http, not ${JSON.stringify(kind)}.`);
  const read = new EntryReader(raw, where, [...COMMON, ...OF_KIND[kind]]);
  if (raw.access !== "read_only") read.wrong(`: access must be read_only, not ${JSON.stringify(raw.access)}. A resolver never changes anything.`);
  const authEnv = [...new Set(read.texts("auth_env") ?? [])];
  for (const name of authEnv) {
    if (!ENV_NAME_RE.test(name)) read.wrong(`: auth_env has '${name}', which is no name of an environment variable.`);
    if (isExecutionEnv(name)) read.wrong(`: auth_env has '${name}', which changes what is executed and holds no credential.`);
  }
  const tenant = read.text("tenant");
  const authScope = read.text("auth_scope");
  const base: ResolverBase = {
    id, version: read.needText("version"), access: "read_only", authEnv, ...(tenant ? { tenant } : {}), ...(authScope ? { authScope } : {}),
    maxResponseBytes: read.whole("max_response_bytes", 1, MAX_RESPONSE_BYTES) ?? DEFAULT_RESPONSE_BYTES, timeoutMs: read.whole("timeout_ms", 1, MAX_TIMEOUT_MS) ?? DEFAULT_TIMEOUT_MS,
  };
  return kind === "http" ? readHttp(read, base, raw) : readProgram(read, base, kind, needsDigest);
}

/**
 * All entries, or none when there is no file. One that is wrong is an error for all of them. `rootDir` is null where nobody
 * knows the project. The programs are looked at when an entry is used (`assertResolverProgram`).
 */
export function readResolverRegistry(rootDir: string | null): ResolverRegistry {
  const top = readOperatorRegistry(RESOLVERS_FILE, rootDir, WHAT);
  if (top === null) return new Map();
  const wrong = (message: string): never => {
    throw new RunError("settings", `${RESOLVERS_FILE} of this computer ${message}`);
  };
  const { resolvers, require_resolver_digest: needsDigest, ...others } = top;
  const [other] = Object.keys(others);
  if (other !== undefined) wrong(`has an unknown setting '${other}'. There are resolvers and require_resolver_digest.`);
  if (needsDigest !== undefined && typeof needsDigest !== "boolean") wrong(`: require_resolver_digest must be true or false, not ${JSON.stringify(needsDigest)}.`);
  if (!isMapping(resolvers)) return wrong("must have a mapping 'resolvers', with an entry for each id.");
  return new Map(Object.entries(resolvers).map(([id, raw]) => [id, readEntry(id, raw, needsDigest === true)]));
}

/** The program of an entry is a file of the operator, outside of everything an agent can write to. Nor may its arguments lead there. */
export function assertResolverProgram(entry: ProgramResolver, rootDir: string | null): void {
  assertOperatorFile(entry.executable, `Resolver '${entry.id}': executable`, { rootDir, executable: true, outsideRepositories: true });
  const inProject = rootDir && entry.args.find((arg) => arg.includes(rootDir));
  if (inProject) throw new RunError("settings", `Resolver '${entry.id}': its argument '${inProject}' is inside of the project, where agents can write.`);
}

/**
 * The names of all variables that hold credentials of resolvers. No container ever gets one of them, whoever asks for it.
 * Without a `resolvers.yaml` there are none. One that cannot be read is an error: nobody would know what to keep back.
 */
export function reservedResolverEnv(): ReadonlySet<string> {
  if (!fs.lstatSync(path.join(locateGlobalStateDir(), RESOLVERS_FILE), { throwIfNoEntry: false })) return new Set();
  return new Set([...readResolverRegistry(null).values()].flatMap((entry) => entry.authEnv));
}
