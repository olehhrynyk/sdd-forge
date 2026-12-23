import { scanContentForSecrets } from "./secret-scanner.ts";
import { redactQaText, sanitizeQaUrl, type QaSeverity } from "./qa-findings.ts";
import { type ApiOperation, type ApiParam, type ApiSpec } from "./qa-openapi.ts";
import { listSome, type ProbeOutcome, type QaCheckLog, type QaHttpError, type QaHttpResponse, type QaLogin, type QaRequest } from "./qa-probe.ts";

export type QaHttpMethod = "GET" | "HEAD" | "OPTIONS" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface QaApiRouteCheck {
  name?: string;
  method?: QaHttpMethod;
  path: string;
  /** Sent as the JSON body. */
  json?: unknown;
  /** `false` sends the request without the login of `--auth-env`. */
  auth?: boolean;
  expected_status?: number | number[];
  /** On a list, every item must have them. */
  expect_json_keys?: string[];
  expect_min_items?: number;
  expect_max_items?: number;
  forbid_body_patterns?: string[];
}

export interface QaApiContext {
  baseUrl: URL;
  spec?: ApiSpec;
  routes: QaApiRouteCheck[];
  login?: QaLogin;
  request: QaRequest;
  log: QaCheckLog;
  /** Says why a method may not be used, or nothing when it may. */
  refuseMethod: (method: string) => string | undefined;
}

const ADAPTER = "bun_http";
/** Wrong values are tried on this many query parameters per operation. */
const MAX_BAD_PARAMS = 3;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isSuccess = (status: number) => status >= 200 && status < 300;
const parseJson = (body: string): { value: unknown } | undefined => {
  try {
    return { value: JSON.parse(body) };
  } catch {
    return undefined;
  }
};

/** The list in an answer: the answer itself, or the only list in it, as in `{"items": [...], "total": 3}`. */
export function listIn(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  const lists = isObject(value) ? Object.values(value).filter(Array.isArray) : [];
  return lists.length === 1 ? lists[0] : undefined;
}

/** Puts a path under the base URL, so that `http://host/api/v1` and `/orders` give `/api/v1/orders`. */
export function joinUrl(baseUrl: URL, prefix: string, route: string): string {
  const base = baseUrl.pathname.replace(/\/+$/, "") || prefix;
  const isUnder = base !== "" && (route === base || route.startsWith(`${base}/`));
  return new URL(isUnder ? route : `${base}${route.startsWith("/") ? "" : "/"}${route}`, baseUrl.origin).toString();
}

interface Call {
  label: string;
  method: string;
  url: string;
  json?: unknown;
  headers?: Record<string, string>;
  login?: QaLogin;
}

const loginHint = (login: QaLogin) =>
  login.envName ? `Send the login in $${login.envName} in the header ${login.header}.` : `Send any wrong login in the header ${login.header}.`;

/** The command that repeats a request. A login goes in the hint, because redaction cuts off all that follows its header. */
function curl(call: Call): string {
  const parts = ["curl -i"];
  if (call.method !== "GET") parts.push(`-X ${call.method}`);
  if (call.json !== undefined) parts.push(`-H 'Content-Type: application/json' -d '${JSON.stringify(call.json)}'`);
  return `${parts.join(" ")} '${sanitizeQaUrl(call.url)}'`;
}

function failure(call: Call, severity: QaSeverity, failureClass: string, title: string, expected: string, actual: string, body?: string): ProbeOutcome {
  return {
    passed: false,
    failure: {
      severity,
      surface: "api",
      adapter: ADAPTER,
      failureClass,
      title,
      target: call.url,
      expected,
      actual,
      repro: { kind: "http", method: call.method, url: call.url, summary: curl(call), ...(call.login ? { hint: loginHint(call.login) } : {}) },
      ...(body ? { evidence: [`body=${redactQaText(body, 220)}`] } : {}),
    },
  };
}

function noAnswer(call: Call, res: QaHttpError): ProbeOutcome {
  if (res.budget) return { passed: false, notRun: res.error, budget: res.budget };
  return failure(
    call,
    res.failureClass === "safety_policy_violation" ? "high" : "critical",
    res.failureClass,
    `${call.label} failed (${res.failureClass})`,
    "An answer, within the limits for hosts and redirects",
    res.error,
  );
}

const serverError = (call: Call, res: QaHttpResponse, expected: string) =>
  failure(call, "critical", "http_5xx", `Server error HTTP ${res.status} on ${call.label}`, expected, `HTTP ${res.status} (${redactQaText(res.body, 180)})`, res.body);

function leakedSecret(call: Call, res: QaHttpResponse): ProbeOutcome | undefined {
  const [secret] = scanContentForSecrets(call.url, res.body);
  if (!secret) return undefined;
  return failure(
    call, "critical", "secret_leak", `Secret in the response of ${call.label}`,
    "No credentials or tokens in a response", `Looks like a secret: ${secret.rule}`, res.body,
  );
}

/** Compares an answer with the schema that the API description gives for its status. */
function schemaProblem(ctx: QaApiContext, op: ApiOperation, call: Call, res: QaHttpResponse): ProbeOutcome | undefined {
  if (call.method === "HEAD" || res.status === 204 || !ctx.spec?.schemaFor(op, res.status)) return undefined;
  if (res.truncated) return undefined;
  const parsed = parseJson(res.body);
  if (!parsed) {
    return failure(call, "high", "invalid_json", `No valid JSON from ${call.label}`, "JSON, as the API description says", `Not JSON: ${redactQaText(res.body, 140)}`);
  }
  const problems = ctx.spec.check(op, res.status, parsed.value);
  if (!problems || problems.length === 0) return undefined;
  return failure(
    call, "high", "schema_drift", `Response of ${call.label} does not match the API description: ${problems[0]}`,
    `The schema for HTTP ${res.status} in the API description`, listSome(problems, 4), res.body,
  );
}

const tooLong = (call: Call) => `The response of ${call.label} is longer than budgets.max_artifact_bytes, so its content was not checked.`;

/** The checks that a route in the config asks for. */
function checkRoute(ctx: QaApiContext, route: QaApiRouteCheck, op: ApiOperation | undefined, call: Call, res: QaHttpResponse): ProbeOutcome {
  const expected = route.expected_status === undefined ? undefined : [route.expected_status].flat();
  const wanted = expected ? `HTTP ${expected.join(" or ")}` : "HTTP 2xx or 3xx";
  if (res.status >= 500 && !expected?.includes(res.status)) return serverError(call, res, wanted);
  if (expected ? !expected.includes(res.status) : res.status >= 400) {
    return failure(call, "high", "status_mismatch", `Unexpected HTTP ${res.status} on ${call.label}`, wanted, `HTTP ${res.status}`, res.body);
  }
  const problem = leakedSecret(call, res) ?? (op && schemaProblem(ctx, op, call, res));
  if (problem) return problem;

  for (const pattern of route.forbid_body_patterns ?? []) {
    if (pattern && res.body.includes(pattern)) {
      return failure(
        call, "high", "forbidden_content", `Forbidden text in the response of ${call.label}`,
        `A response without '${redactQaText(pattern, 60)}'`, "The text is in the response", res.body,
      );
    }
  }

  const keys = route.expect_json_keys ?? [];
  const wantsItems = route.expect_min_items !== undefined || route.expect_max_items !== undefined;
  if (keys.length === 0 && !wantsItems) {
    return res.truncated && op && ctx.spec?.schemaFor(op, res.status) ? { passed: true, untested: tooLong(call) } : { passed: true };
  }
  if (res.truncated) return { passed: true, untested: tooLong(call) };
  const parsed = parseJson(res.body);
  if (!parsed) return failure(call, "high", "invalid_json", `No valid JSON from ${call.label}`, "Valid JSON", `Not JSON: ${redactQaText(res.body, 140)}`);

  if (wantsItems) {
    const list = listIn(parsed.value);
    const [min, max] = [route.expect_min_items ?? 0, route.expect_max_items ?? Infinity];
    const range = max === Infinity ? `at least ${min}` : min === 0 ? `at most ${max}` : `${min} to ${max}`;
    if (!list || list.length < min || list.length > max) {
      return failure(
        call, "high", "item_count_mismatch", `${list ? `${list.length} item(s)` : "No list"} in the response of ${call.label}, expected ${range}`,
        `A list with ${range} item(s)`, list ? `${list.length} item(s)` : "The response has no list, or more than one", res.body,
      );
    }
  }
  if (keys.length > 0) {
    const items = Array.isArray(parsed.value) ? parsed.value : [parsed.value];
    if (items.length === 0) return { passed: true, untested: `${call.label} gave an empty list, so its fields (${keys.join(", ")}) were not checked.` };
    const missing = keys.filter((key) => items.some((item) => !isObject(item) || !(key in item)));
    if (missing.length > 0) {
      return failure(
        call, "high", "schema_drift", `Missing JSON keys [${missing.join(", ")}] on ${call.label}`,
        `${Array.isArray(parsed.value) ? "Every item" : "An object"} with: ${keys.join(", ")}`, `Missing: ${missing.join(", ")}`, res.body,
      );
    }
  }
  return { passed: true };
}

// ----------------------------------------------------------------------------
// Requests made from the API description
// ----------------------------------------------------------------------------

interface Value {
  text: string;
  /** Taken from a real answer, so the operation has to work with it. */
  real: boolean;
}

function invent(schema: Record<string, unknown>): string | undefined {
  const type = [schema.type].flat().find((t) => t !== "null");
  if (type === "integer" || type === "number") {
    if (typeof schema.minimum === "number") return String(schema.exclusiveMinimum === true ? schema.minimum + 1 : schema.minimum);
    if (typeof schema.exclusiveMinimum === "number") return String(Math.floor(schema.exclusiveMinimum) + 1);
    return typeof schema.maximum === "number" && schema.maximum < 1 ? String(schema.maximum) : "1";
  }
  if (type === "boolean") return "true";
  if (type === "array" && isObject(schema.items)) return invent(schema.items);
  if (type !== "string") return undefined;
  if (schema.format === "date") return new Date().toISOString().slice(0, 10);
  if (schema.format === "date-time") return new Date().toISOString();
  if (schema.format === "uuid") return UNKNOWN_UUID;
  return "1".padEnd(typeof schema.minLength === "number" ? schema.minLength : 1, "0");
}

const UNKNOWN_UUID = "00000000-0000-4000-8000-000000000000";
const asText = (v: unknown): string | undefined => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : undefined);

function valueOf(param: ApiParam): Value | undefined {
  const example = Array.isArray(param.example) ? param.example[0] : param.example;
  const text = asText(example) ?? invent(param.schema);
  return text === undefined || text === "" ? undefined : { text, real: false };
}

/** A value the API should refuse. */
function badValue(param: ApiParam): string | undefined {
  const s = param.schema;
  if (Array.isArray(s.enum)) return "qa-not-allowed";
  if (s.type !== "integer" && s.type !== "number") return undefined;
  return typeof s.minimum === "number" ? String(s.minimum - 1) : "not-a-number";
}

function unknownId(param: ApiParam): string {
  if (param.schema.type === "integer" || param.schema.type === "number") {
    return String(typeof param.schema.maximum === "number" ? param.schema.maximum : 999_999_999);
  }
  return param.schema.format === "uuid" ? UNKNOWN_UUID : "qa-no-such-id";
}

const PARAM = /\{([^}]+)\}/;
const idNames = (param: string) => {
  const camel = param.replace(/[_-](\w)/g, (_, c: string) => c.toUpperCase());
  const snake = param.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  return [...new Set([param, camel, snake, "id"])];
};

interface Target {
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  real: boolean;
}

class SpecChecks {
  /** Answers per path, as it was requested, to take ids for `/orders/{id}` from `/orders`. */
  private readonly answers = new Map<string, unknown>();
  private readonly noValue: string[] = [];
  private readonly guessed: string[] = [];
  private readonly needLogin: string[] = [];
  private readonly refused: string[] = [];

  constructor(private readonly ctx: QaApiContext, private readonly spec: ApiSpec) {}

  remember(call: Call, res: QaHttpResponse): void {
    const parsed = call.method === "GET" && isSuccess(res.status) && !res.truncated ? parseJson(res.body) : undefined;
    const { pathname } = new URL(call.url);
    if (parsed && !this.answers.has(pathname)) this.answers.set(pathname, parsed.value);
  }

  /** `covered`: the config has a route for this operation. `done`: it has this very request. */
  async run(covered: (op: ApiOperation) => boolean, done: (call: Call) => boolean): Promise<void> {
    const reads = this.spec.operations.filter((op) => op.method === "GET");
    // The routes without parameters come first, because their answers have the ids for the others.
    const params = (op: ApiOperation) => op.path.split("{").length;
    reads.sort((a, b) => params(a) - params(b));

    const later: Array<() => Promise<unknown>> = [];
    for (const op of reads) {
      const target = this.resolve(op);
      if (!target) {
        if (!covered(op)) this.noValue.push(`GET ${op.path}`);
        continue;
      }
      if (op.login) await this.withoutLogin(op, target);
      const login = op.login ? this.loginFor(op) : undefined;
      if (op.login && !login) {
        this.needLogin.push(`GET ${op.path}`);
        continue;
      }
      const call = this.call(target.path, target.query, target.headers, login);
      if (!done(call)) await this.normal(op, call, target.real);
      later.push(() => this.wrongInput(op, target, login));
    }
    for (const check of later) await check();
    this.report(covered);
  }

  /** The login, unless this operation wants another kind than the one there is. */
  private loginFor(op: ApiOperation): QaLogin | undefined {
    const { login } = this.ctx;
    const wanted = op.login?.header;
    return !login || !wanted || wanted.toLowerCase() === login.header.toLowerCase() ? login : undefined;
  }

  private resolve(op: ApiOperation): Target | undefined {
    let route = op.path;
    let real = true;
    for (let match = PARAM.exec(route); match; match = PARAM.exec(route)) {
      const param = op.params.find((p) => p.in === "path" && p.name === match![1]);
      const parent = route.slice(0, match.index).replace(/\/$/, "");
      const value = this.idFrom(parent, match[1]!) ?? (param && valueOf(param));
      if (!value) return undefined;
      real &&= value.real;
      route = route.slice(0, match.index) + encodeURIComponent(value.text) + route.slice(match.index + match[0].length);
    }
    const query = new URLSearchParams();
    const headers: Record<string, string> = {};
    for (const param of op.params) {
      if (!param.required || param.in === "path") continue;
      const value = param.in === "query" || param.in === "header" ? valueOf(param) : undefined;
      if (!value) return undefined;
      real = false;
      if (param.in === "query") query.set(param.name, value.text);
      else headers[param.name] = value.text;
    }
    return { path: route, query, headers, real };
  }

  private idFrom(parent: string, param: string): Value | undefined {
    const { pathname } = new URL(joinUrl(this.ctx.baseUrl, this.spec.basePath, parent || "/"));
    const [first] = listIn(this.answers.get(pathname)) ?? [];
    if (!isObject(first)) return undefined;
    const text = idNames(param).map((name) => asText(first[name])).find((id) => id !== undefined && id !== "");
    return text === undefined ? undefined : { text, real: true };
  }

  private call(route: string, query: URLSearchParams, headers: Record<string, string>, login?: QaLogin): Call {
    const search = query.size > 0 ? `?${query}` : "";
    return {
      label: `GET ${route}${search}`,
      method: "GET",
      url: joinUrl(this.ctx.baseUrl, this.spec.basePath, route) + search,
      headers,
      ...(login ? { login } : {}),
    };
  }

  /** Tries an operation that requires a login without one, and with a wrong one. */
  private async withoutLogin(op: ApiOperation, target: Target): Promise<void> {
    const { header, scheme } = op.login ?? {};
    const wrong = scheme === "Basic" ? Buffer.from("qa:wrong-login").toString("base64") : "qa-wrong-login";
    const attempts: Array<[string, QaLogin?]> = [["without a login"]];
    if (header) attempts.push(["with a wrong login", { header, value: scheme ? `${scheme} ${wrong}` : wrong, envName: "", origin: this.ctx.baseUrl.origin }]);

    for (const [how, login] of attempts) {
      const call = { ...this.call(target.path, target.query, target.headers, login), label: `GET ${target.path} ${how}` };
      const refused = await this.ctx.log.probe("api", ADAPTER, call.label, async () => {
        // A redirect is a correct answer too: it leads to the login page.
        const res = await this.ctx.request(call.url, "GET", { headers: call.headers, login, followRedirects: false });
        if (!res.ok) return noAnswer(call, res);
        const expected = "HTTP 401 or 403: the API description requires a login here";
        if (res.status >= 500) return serverError(call, res, expected);
        if (!isSuccess(res.status)) return { passed: true };
        return failure(call, "critical", "missing_login_check", `GET ${target.path} answers ${how}`, expected, `HTTP ${res.status}`, res.body);
      });
      // Open to everyone, so a wrong login adds nothing.
      if (!refused) return;
    }
  }

  /** `real`: every value in the request exists, so it has to succeed. */
  private async normal(op: ApiOperation, call: Call, real: boolean): Promise<void> {
    const { login } = call;
    const documented = [...op.responses.keys()];
    const good = documented.filter((s) => /^[23]/.test(s));
    const redirects = good.length > 0 && good.every((s) => s.startsWith("3"));
    const isGood = (status: number) =>
      good.length > 0 ? good.some((s) => s === String(status) || s === `${String(status)[0]}XX`) : status < 400;
    const expected = `HTTP ${good.length > 0 ? good.join(" or ") : "2xx"}`;

    await this.ctx.log.probe("api", ADAPTER, call.label, async () => {
      const res = await this.ctx.request(call.url, "GET", { headers: call.headers, login, followRedirects: !redirects });
      if (!res.ok) return noAnswer(call, res);
      if (res.status >= 500) return serverError(call, res, expected);
      if (login && (res.status === 401 || res.status === 403)) {
        if (!this.refused.includes(call.label)) this.refused.push(call.label);
        return { passed: true };
      }
      if (!isGood(res.status)) {
        // An invented id may well not exist, so that answer is fine. A real one, or none, has to work.
        const isRefusal = documented.includes(String(res.status)) || [400, 404, 422].includes(res.status);
        if (real || !isRefusal) {
          return failure(call, "high", "status_mismatch", `Unexpected HTTP ${res.status} on ${call.label}`, expected, `HTTP ${res.status}`, res.body);
        }
        this.guessed.push(`GET ${op.path}`);
      }
      this.remember(call, res);
      const problem = leakedSecret(call, res) ?? schemaProblem(this.ctx, op, call, res);
      if (problem) return problem;
      return res.truncated && this.spec.schemaFor(op, res.status) ? { passed: true, untested: tooLong(call) } : { passed: true };
    });
  }

  /** An unknown id and values the description forbids. How the API refuses them is its choice, but it may not crash. */
  private async wrongInput(op: ApiOperation, target: Target, login?: QaLogin): Promise<void> {
    const calls: Call[] = [];
    const last = op.params.findLast((p) => p.in === "path" && op.path.endsWith(`{${p.name}}`));
    if (last) calls.push(this.call(target.path.replace(/[^/]+$/, unknownId(last)), target.query, target.headers, login));
    for (const param of op.params.filter((p) => p.in === "query")) {
      const bad = badValue(param);
      if (bad === undefined || calls.length > MAX_BAD_PARAMS) continue;
      const query = new URLSearchParams(target.query);
      query.set(param.name, bad);
      calls.push(this.call(target.path, query, target.headers, login));
    }
    for (const call of calls) {
      await this.ctx.log.probe(
        "api", ADAPTER, call.label,
        async () => {
          const res = await this.ctx.request(call.url, "GET", { headers: call.headers, login });
          if (!res.ok) return noAnswer(call, res);
          return res.status >= 500 ? serverError(call, res, "HTTP 4xx, not a crash") : leakedSecret(call, res) ?? { passed: true };
        },
        { extra: true },
      );
    }
  }

  private report(covered: (op: ApiOperation) => boolean): void {
    const { log } = this.ctx;
    const about = (names: string[]) => `${new Set(names).size} operation(s): ${listSome(names)}`;
    if (this.refused.length > 0) {
      log.missed("api", "login", `The login was refused (HTTP 401 or 403), so its answers were not checked. The login or the API is wrong. ${about(this.refused)}.`);
    }
    if (this.needLogin.length > 0) {
      log.note("api", "login", `Only tested without a login, for lack of a fitting one (--auth-env NAME). ${about(this.needLogin)}.`);
    }
    if (this.noValue.length > 0) {
      log.note("api", "openapi", `Not tested, because a required parameter has no known value. Add an 'example' to the API description, or a route to the config. ${about(this.noValue)}.`);
    }
    if (this.guessed.length > 0) {
      log.note("api", "openapi", `Only refusals were seen, because the parameters are made up. Add a route with real ones to the config. ${about(this.guessed)}.`);
    }
    const writes = this.spec.operations.filter((op) => !["GET", "HEAD", "OPTIONS"].includes(op.method) && !covered(op));
    if (writes.length > 0) {
      log.note("api", "openapi", `Not tested, because they change data. Add routes with a 'json' body and pass --allow-mutations --env local. ${about(writes.map((op) => `${op.method} ${op.path}`))}.`);
    }
  }
}

export async function runApiChecks(ctx: QaApiContext): Promise<void> {
  const { spec, log } = ctx;
  const specChecks = spec && new SpecChecks(ctx, spec);
  const covered = new Set<ApiOperation>();
  const done = new Set<string>();
  const key = (call: Call) => `${call.method} ${call.url} ${Boolean(call.login)}`;
  const fullBase = ctx.baseUrl.pathname.replace(/\/+$/, "") || spec?.basePath || "";

  for (const route of ctx.routes) {
    const method = (route.method ?? "GET").toUpperCase();
    const url = joinUrl(ctx.baseUrl, spec?.basePath ?? "", route.path);
    const { pathname } = new URL(url);
    const op = spec?.find(method, pathname.startsWith(`${fullBase}/`) ? pathname.slice(fullBase.length) : pathname);
    const login = route.auth === false ? undefined : ctx.login;
    const call: Call = { label: route.name ? `${method} ${route.path} (${route.name})` : `${method} ${route.path}`, method, url, json: route.json, ...(login ? { login } : {}) };

    const refusal = ctx.refuseMethod(method);
    if (refusal) {
      log.missed("api", ADAPTER, `${call.label} was not tested. ${refusal}`);
      continue;
    }
    if (op) covered.add(op);
    done.add(key(call));
    const statuses = [route.expected_status ?? []].flat();
    const followRedirects = statuses.length === 0 || !statuses.every((s) => s >= 300 && s < 400);
    await log.probe("api", ADAPTER, call.label, async () => {
      const res = await ctx.request(url, method, { json: route.json, login, followRedirects });
      if (!res.ok) return noAnswer(call, res);
      specChecks?.remember(call, res);
      return checkRoute(ctx, route, op, call, res);
    });
  }
  await specChecks?.run(
    (op) => covered.has(op),
    // The login does not matter on an operation that needs none.
    (call) => done.has(key(call)) || (!call.login && done.has(`${call.method} ${call.url} true`)),
  );
  if (spec && spec.unreadable.size > 0) {
    log.note("api", "openapi", `Answers were not compared with the API description, because their schema cannot be read (${[...spec.unreadable.values()][0]}): ${listSome([...spec.unreadable.keys()])}.`);
  }
}
