import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync } from "../factory/concurrency.ts";
import { RunError } from "../factory/problems.ts";
import { runCommand } from "../run-command.ts";
import { isMapping } from "../sandbox/operator-registry.ts";
import { REMOTE_NODE_NAME_RE } from "../sandbox/settings.ts";
import { RESOLVER_ID_RE, urlPathProblem } from "./resolver-registry.ts";
import type {
  GoalOutcomeIntent,
  GoalResolverRequest,
  GoalSpec,
  LoadedGoalBundle,
  ObserverMode,
  OutcomeMetricConstraint,
  PinnedCheckerBlob,
  ServiceHarnessSpec,
  VerificationBinding,
  VerificationKind,
  VerificationPlan,
} from "./types.ts";

const VALID_VERIFICATION_KINDS = new Set<VerificationKind>([
  "command",
  "test",
  "qa_browser",
  "data_reconcile",
  "metric",
  "human_signoff",
]);

const VALID_METRIC_OPERATORS = new Set<OutcomeMetricConstraint["operator"]>(["<", "<=", ">", ">=", "=="]);
const VALID_REPORTER_KINDS = new Set(["bun-junit", "junit-xml", "json-summary", "none"]);
export const VALID_OBSERVER_MODES = new Set<ObserverMode>(["fast_path", "adaptive", "every_step"]);
/** The whole host and port, so that nothing like `http://localhost:80@example.com/` gets through. */
const LOCAL_SERVICE_URL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost):(\$\{PORT\}|\d{1,5})(?:[/?#][^\s\\]*)?$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/i;
export const SAFE_GOAL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** The highest `policy.max_parallel_groups` and `--max-parallel`. */
export const MAX_PARALLEL_GROUPS = 32;
/** The highest `policy.approval_ttl_hours` and `--expires-in`: a year. */
export const MAX_APPROVAL_TTL_HOURS = 8_760;
export const isApprovalTtl = (hours: unknown): hours is number => typeof hours === "number" && Number.isInteger(hours) && hours >= 1 && hours <= MAX_APPROVAL_TTL_HOURS;

export function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/**
 * Resolves a repo-relative path strictly inside `baseDir`, rejecting traversal and symlinks
 * at EVERY ancestor segment and at the target itself (Finding #6).
 */
export function resolveConfinedNoSymlink(baseDir: string, rawRelPath: string, label: string): string {
  const rel = normalizeSafeRepoRelPath(rawRelPath, label);
  const realBase = fs.realpathSync(baseDir);
  const segments = rel.split("/");
  let cur = realBase;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    const stat = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (stat && stat.isSymbolicLink()) {
      throw new RunError("check-failed", `Refused symlink at '${rel}' (${label}).`);
    }
  }
  const normalizedTarget = path.resolve(cur);
  if (!normalizedTarget.startsWith(realBase + path.sep)) {
    throw new RunError("check-failed", `Path '${rel}' escapes confined root (${label}).`);
  }
  return normalizedTarget;
}

export function computeGoalSpecSha(spec: GoalSpec): string {
  return sha256Text(canonicalJson(spec));
}

export function computeVerificationPlanSha(plan: VerificationPlan): string {
  return sha256Text(canonicalJson(plan));
}

/**
 * Validates and normalizes a repo-relative path, rejecting absolute paths, backslashes,
 * null bytes, and embedded `..` traversal segments.
 */
export function normalizeSafeRepoRelPath(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\\")) {
    throw new RunError("settings", `Invalid ${label} path '${raw}'.`);
  }
  if (path.isAbsolute(trimmed) || trimmed.startsWith("/")) {
    throw new RunError("settings", `${label} path '${raw}' must be repository-relative.`);
  }
  const parts = trimmed.replace(/^\.\//, "").split("/").filter((seg) => seg.length > 0 && seg !== ".");
  if (parts.length === 0 || parts.some((seg) => seg === "..")) {
    throw new RunError("settings", `${label} path '${raw}' contains illegal traversal segment.`);
  }
  return parts.join("/");
}

export function resolveGoalDir(rootDir: string, goalId: string): string {
  if (!SAFE_GOAL_ID_RE.test(goalId)) {
    throw new RunError("settings", `Invalid goal id '${goalId}'. Use lowercase letters, digits, '.', '_' or '-'.`);
  }
  return path.join(path.resolve(rootDir), ".sdd", "goals", goalId);
}

export function validateGoalSpec(raw: unknown): GoalSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RunError("settings", "goal.yaml must be a YAML object.");
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!SAFE_GOAL_ID_RE.test(id)) {
    throw new RunError("settings", `goal.yaml has invalid id '${id}'.`);
  }
  const title = typeof obj.title === "string" ? obj.title.trim() : "";
  const goal = typeof obj.goal === "string" ? obj.goal.trim() : "";
  if (!title) throw new RunError("settings", `goal.yaml '${id}' is missing non-empty 'title'.`);
  if (!goal) throw new RunError("settings", `goal.yaml '${id}' is missing non-empty 'goal'.`);

  if (!Array.isArray(obj.expected_outcomes) || obj.expected_outcomes.length === 0) {
    throw new RunError("settings", `goal.yaml '${id}' must define at least one expected outcome in 'expected_outcomes'.`);
  }

  const seenIds = new Set<string>();
  const outcomes: GoalOutcomeIntent[] = [];
  for (const item of obj.expected_outcomes) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new RunError("settings", "Every entry in expected_outcomes must be an object.");
    }
    const o = item as Record<string, unknown>;
    const oid = typeof o.id === "string" ? o.id.trim() : "";
    const desc = typeof o.description === "string" ? o.description.trim() : "";
    const kind = o.verification_kind as VerificationKind;
    if (!oid) throw new RunError("settings", "Every expected outcome needs an 'id'.");
    if (seenIds.has(oid)) throw new RunError("settings", `Duplicate outcome id '${oid}' in goal.yaml.`);
    seenIds.add(oid);
    if (!desc) throw new RunError("settings", `Outcome '${oid}' is missing 'description'.`);
    if (!VALID_VERIFICATION_KINDS.has(kind)) {
      throw new RunError("settings", `Outcome '${oid}' has unsupported verification_kind '${String(kind)}'.`);
    }

    let metric: OutcomeMetricConstraint | undefined;
    if (o.metric !== undefined) {
      if (!o.metric || typeof o.metric !== "object" || Array.isArray(o.metric)) {
        throw new RunError("settings", `Outcome '${oid}' has invalid 'metric' object.`);
      }
      const m = o.metric as Record<string, unknown>;
      const mName = typeof m.metric === "string" ? m.metric.trim() : "";
      const op = m.operator as OutcomeMetricConstraint["operator"];
      const threshold = typeof m.threshold === "number" && Number.isFinite(m.threshold) ? m.threshold : Number.NaN;
      if (!mName || !VALID_METRIC_OPERATORS.has(op) || !Number.isFinite(threshold)) {
        throw new RunError("settings", `Outcome '${oid}' metric must specify metric name, valid operator, and finite numeric threshold.`);
      }
      metric = {
        metric: mName,
        operator: op,
        threshold,
        ...(typeof m.unit === "string" && m.unit.trim() ? { unit: m.unit.trim() } : {}),
        ...(typeof m.population === "string" && m.population.trim() ? { population: m.population.trim() } : {}),
      };
    }

    const minTests =
      o.min_tests_executed !== undefined
        ? Number(o.min_tests_executed)
        : kind === "test" || kind === "qa_browser" || kind === "metric" || kind === "data_reconcile"
          ? 1
          : undefined;
    if (minTests !== undefined && (!Number.isInteger(minTests) || minTests < 1)) {
      throw new RunError("settings", `Outcome '${oid}' min_tests_executed must be an integer >= 1.`);
    }

    outcomes.push({
      id: oid,
      description: desc,
      verification_kind: kind,
      ...(Array.isArray(o.assertions) ? { assertions: o.assertions.map(String).filter(Boolean) } : {}),
      ...(metric ? { metric } : {}),
      ...(Array.isArray(o.fixture_constraints) ? { fixture_constraints: o.fixture_constraints.map(String).filter(Boolean) } : {}),
      ...(minTests !== undefined ? { min_tests_executed: minTests } : {}),
      ...(typeof o.cacheable_by_tree === "boolean" ? { cacheable_by_tree: o.cacheable_by_tree } : {}),
    });
  }

  if (obj.policy !== undefined) {
    if (!obj.policy || typeof obj.policy !== "object" || Array.isArray(obj.policy)) {
      throw new RunError("settings", `goal.yaml '${id}' policy must be a YAML mapping, not ${Array.isArray(obj.policy) ? "a list" : JSON.stringify(obj.policy)}.`);
    }
    const { max_parallel_groups: parallel, observer_mode: observerMode, auto_resolve_conflicts: autoResolve, review_tie_breaker: tieBreaker, approval_ttl_hours: approvalTtl, isolation, remote_node: remoteNode } = obj.policy as Record<string, unknown>;
    if (parallel !== undefined && !(typeof parallel === "number" && Number.isInteger(parallel) && parallel >= 1 && parallel <= MAX_PARALLEL_GROUPS)) {
      throw new RunError("settings", `goal.yaml '${id}' policy.max_parallel_groups must be a whole number from 1 to ${MAX_PARALLEL_GROUPS}, not ${JSON.stringify(parallel)}.`);
    }
    if (observerMode !== undefined && !VALID_OBSERVER_MODES.has(observerMode as ObserverMode)) {
      throw new RunError("settings", `goal.yaml '${id}' policy.observer_mode must be ${[...VALID_OBSERVER_MODES].join(", ")}, not ${JSON.stringify(observerMode)}.`);
    }
    if (autoResolve !== undefined && typeof autoResolve !== "boolean") {
      throw new RunError("settings", `goal.yaml '${id}' policy.auto_resolve_conflicts must be true or false, not ${JSON.stringify(autoResolve)}.`);
    }
    if (tieBreaker !== undefined && typeof tieBreaker !== "boolean") {
      throw new RunError("settings", `goal.yaml '${id}' policy.review_tie_breaker must be true or false, not ${JSON.stringify(tieBreaker)}.`);
    }
    if (approvalTtl !== undefined && !isApprovalTtl(approvalTtl)) {
      throw new RunError("settings", `goal.yaml '${id}' policy.approval_ttl_hours must be a whole number from 1 to ${MAX_APPROVAL_TTL_HOURS}, not ${JSON.stringify(approvalTtl)}.`);
    }
    if (isolation !== undefined && isolation !== "host" && isolation !== "contained") {
      throw new RunError("settings", `goal.yaml '${id}' policy.isolation must be host or contained, not ${JSON.stringify(isolation)}.`);
    }
    if (remoteNode !== undefined && !(typeof remoteNode === "string" && REMOTE_NODE_NAME_RE.test(remoteNode))) {
      throw new RunError("settings", `goal.yaml '${id}' policy.remote_node must be the name of an entry in remotes.yaml of the computer (small letters, digits, '_' or '-'), not ${JSON.stringify(remoteNode)}.`);
    }
    if (remoteNode !== undefined && isolation === "host") {
      throw new RunError("settings", `goal.yaml '${id}' policy.remote_node runs everything in containers of another computer, and policy.isolation host contradicts that.`);
    }
  }

  const resolvers = obj.resolvers === undefined ? undefined : validateResolvers(obj.resolvers, id);

  return {
    schema_version: 1,
    id,
    title,
    goal,
    expected_outcomes: outcomes,
    ...(Array.isArray(obj.inputs) ? { inputs: obj.inputs.map(String).filter(Boolean) } : {}),
    ...(obj.policy && typeof obj.policy === "object" && !Array.isArray(obj.policy)
      ? { policy: obj.policy as GoalSpec["policy"] }
      : {}),
    ...(obj.role_models && typeof obj.role_models === "object" && !Array.isArray(obj.role_models)
      ? { role_models: obj.role_models as GoalSpec["role_models"] }
      : {}),
    ...(typeof obj.base_branch === "string" && obj.base_branch.trim() ? { base_branch: obj.base_branch.trim() } : {}),
    ...(resolvers ? { resolvers } : {}),
  };
}

const RESOLVER_FIELDS = ["id", "ref", "tool", "path", "query", "required"];
const MAX_RESOLVERS = 32;
const MAX_QUERY_BYTES = 16_384;
/** What `resolver_refs` of a group calls it. */
export const resolverRefOf = ({ id, ref }: Pick<GoalResolverRequest, "id" | "ref">): string => ref ?? id;

/** A question goes to a system outside of this computer, with credentials of its operator. So nothing in it is corrected or left out. */
function validateResolvers(raw: unknown, goalId: string): GoalResolverRequest[] {
  const refuse = (what: string): never => {
    throw new RunError("settings", `goal.yaml '${goalId}' ${what}`);
  };
  if (!Array.isArray(raw) || raw.length === 0) return refuse("resolvers must be a list with at least one entry. Leave it out when nobody is asked.");
  if (raw.length > MAX_RESOLVERS) refuse(`has ${raw.length} resolvers, more than the ${MAX_RESOLVERS} that are allowed.`);
  const seen = new Set<string>();
  return raw.map((item: unknown, i): GoalResolverRequest => {
    const what = `resolvers[${i}]`;
    if (!isMapping(item)) return refuse(`${what} must be a mapping with an id.`);
    const other = Object.keys(item).find((key) => !RESOLVER_FIELDS.includes(key));
    if (other !== undefined) refuse(`${what} has the unknown setting '${other}'. There are ${RESOLVER_FIELDS.join(", ")}. Programs, addresses and credentials are only in resolvers.yaml of the computer.`);
    const { id, ref, tool, path: urlPath, query, required } = item;
    const isId = (value: unknown): value is string => typeof value === "string" && RESOLVER_ID_RE.test(value);
    if (!isId(id)) return refuse(`${what}.id must be the id of a resolver (small letters, digits, '_' or '-'), not ${JSON.stringify(id)}.`);
    if (ref !== undefined && !isId(ref)) return refuse(`${what}.ref must have small letters, digits, '_' or '-', not ${JSON.stringify(ref)}.`);
    if (tool !== undefined && !(typeof tool === "string" && /^[^\s\0-\x1f\x7f]{1,200}$/.test(tool))) return refuse(`${what}.tool must be the name of a tool, not ${JSON.stringify(tool)}.`);
    if (urlPath !== undefined) {
      const problem = typeof urlPath === "string" ? urlPathProblem(urlPath) : "must be a text";
      if (problem) refuse(`${what}.path ${JSON.stringify(urlPath)} ${problem}.`);
    }
    if (query !== undefined && !isMapping(query) && !(typeof query === "string" && !query.includes("\0"))) return refuse(`${what}.query must be a text or a mapping, not ${JSON.stringify(query)}.`);
    if (query !== undefined && Buffer.byteLength(JSON.stringify(query), "utf8") > MAX_QUERY_BYTES) refuse(`${what}.query is larger than ${MAX_QUERY_BYTES} bytes.`);
    if (required !== undefined && typeof required !== "boolean") return refuse(`${what}.required must be true or false, not ${JSON.stringify(required)}.`);
    const name = ref ?? id;
    if (seen.has(name)) refuse(`${what} is called '${name}', as another one is. Give it a ref of its own.`);
    seen.add(name);
    return {
      id, ...(ref !== undefined ? { ref } : {}), ...(tool !== undefined ? { tool } : {}), ...(urlPath !== undefined ? { path: urlPath as string } : {}),
      ...(query !== undefined ? { query: query as string | Record<string, unknown> } : {}), ...(required !== undefined ? { required } : {}),
    };
  });
}

function metricWeakened(intent: OutcomeMetricConstraint, bound?: OutcomeMetricConstraint): boolean {
  if (!bound) return true;
  if (bound.metric !== intent.metric || bound.operator !== intent.operator) return true;
  if (intent.unit && bound.unit !== intent.unit) return true;
  if (intent.population && bound.population !== intent.population) return true;
  if (!Number.isFinite(bound.threshold)) return true;
  switch (intent.operator) {
    case "<":
    case "<=":
      return bound.threshold > intent.threshold;
    case ">":
    case ">=":
      return bound.threshold < intent.threshold;
    case "==":
      return bound.threshold !== intent.threshold;
  }
}

/** Nothing is corrected or left out silently: this is a command that approving the plan runs. */
function validateServiceHarness(raw: unknown, outcomeId: string): ServiceHarnessSpec {
  const refuse = (what: string): never => {
    throw new RunError("settings", `Binding '${outcomeId}' service_harness${what}`);
  };
  const isText = (value: unknown): value is string => typeof value === "string" && !value.includes("\0");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return refuse(" must be an object.");
  const { start_argv: argv, readiness_url: url, readiness_tcp_port: tcp, port_env: portEnv, ready_timeout_ms: timeout, env_values: env } = raw as Record<string, unknown>;

  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a): a is string => isText(a) && a.trim() !== "")) return refuse(".start_argv must be a list of texts, and none of them empty.");
  if (url !== undefined) {
    const port = typeof url === "string" ? LOCAL_SERVICE_URL_RE.exec(url)?.[1] : undefined;
    if (port !== "${PORT}") {
      return refuse(`.readiness_url must start with http://127.0.0.1:\${PORT} or http://localhost:\${PORT}, not ${JSON.stringify(url)}.`);
    }
  }
  if (tcp !== undefined && typeof tcp !== "boolean") return refuse(".readiness_tcp_port must be true or false.");
  if (url === undefined && tcp !== true) return refuse(" needs a readiness_url or 'readiness_tcp_port: true', or nobody knows when the service is ready.");
  if (portEnv !== undefined && !(isText(portEnv) && ENV_NAME_RE.test(portEnv))) return refuse(`.port_env must be the name of an environment variable, not ${JSON.stringify(portEnv)}.`);
  if (timeout !== undefined && !(typeof timeout === "number" && Number.isInteger(timeout) && timeout >= 500 && timeout <= 120_000)) {
    return refuse(`.ready_timeout_ms must be a whole number from 500 to 120000, not ${JSON.stringify(timeout)}.`);
  }
  if (env !== undefined && (!env || typeof env !== "object" || Array.isArray(env) || !Object.entries(env).every(([name, value]) => ENV_NAME_RE.test(name) && isText(value)))) {
    return refuse(".env_values must have texts by the name of their environment variable. Put numbers in quotes.");
  }
  return {
    start_argv: argv,
    ...(url !== undefined ? { readiness_url: url as string } : {}),
    ...(tcp !== undefined ? { readiness_tcp_port: tcp } : {}),
    ...(portEnv !== undefined ? { port_env: portEnv as string } : {}),
    ...(timeout !== undefined ? { ready_timeout_ms: timeout as number } : {}),
    ...(env !== undefined ? { env_values: { ...(env as Record<string, string>) } } : {}),
  };
}

/**
 * Validates that `verification_plan.yaml` covers every outcome in `spec`, matches `specSha`,
 * enforces matching verification kinds, valid structured reporters for test/qa_browser/metric
 * outcomes, safe pinned checker & reporter paths, and NEVER weakens user intent.
 */
export function validateVerificationPlan(raw: unknown, spec: GoalSpec, specSha: string): VerificationPlan {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RunError("settings", "verification_plan.yaml must be a YAML object.");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.goal_id !== spec.id) {
    throw new RunError("settings", `verification_plan.yaml goal_id '${String(obj.goal_id)}' does not match goal '${spec.id}'.`);
  }
  if (typeof obj.spec_sha === "string" && obj.spec_sha.trim() && obj.spec_sha.trim() !== specSha) {
    throw new RunError("settings", `verification_plan.yaml is stale: spec_sha '${obj.spec_sha}' != current '${specSha}'. Re-plan/re-approve bindings.`);
  }
  if (!Array.isArray(obj.bindings) || obj.bindings.length === 0) {
    throw new RunError("settings", "verification_plan.yaml must contain bindings for every expected outcome.");
  }

  const byOutcome = new Map<string, VerificationBinding>();
  for (const item of obj.bindings) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new RunError("settings", "Every verification binding must be an object.");
    }
    const b = item as Record<string, unknown>;
    const outcomeId = typeof b.outcome_id === "string" ? b.outcome_id.trim() : "";
    const kind = b.verification_kind as VerificationKind;
    if (!outcomeId) throw new RunError("settings", "Verification binding missing 'outcome_id'.");
    if (byOutcome.has(outcomeId)) throw new RunError("settings", `Duplicate verification binding for '${outcomeId}'.`);
    if (!VALID_VERIFICATION_KINDS.has(kind)) {
      throw new RunError("settings", `Binding '${outcomeId}' has invalid verification_kind '${String(kind)}'.`);
    }

    const argv = Array.isArray(b.argv) ? b.argv.map(String).filter(Boolean) : undefined;
    if (kind !== "human_signoff" && (!argv || argv.length === 0)) {
      throw new RunError("settings", `Automated binding '${outcomeId}' must specify non-empty 'argv' command array.`);
    }

    let reporter: VerificationBinding["reporter"];
    if (b.reporter !== undefined) {
      if (!b.reporter || typeof b.reporter !== "object" || Array.isArray(b.reporter)) {
        throw new RunError("settings", `Binding '${outcomeId}' has invalid 'reporter' object.`);
      }
      const r = b.reporter as Record<string, unknown>;
      const rKind = String(r.kind ?? "");
      if (!VALID_REPORTER_KINDS.has(rKind)) {
        throw new RunError("settings", `Binding '${outcomeId}' has unsupported reporter kind '${rKind}'.`);
      }
      const outPath = rKind === "none" ? "" : normalizeSafeRepoRelPath(String(r.output_path ?? ""), `reporter.output_path for '${outcomeId}'`);
      reporter = { kind: rKind as NonNullable<VerificationBinding["reporter"]>["kind"], output_path: outPath };
    }

    if (
      (kind === "test" || kind === "qa_browser" || kind === "metric" || kind === "data_reconcile") &&
      (!reporter || reporter.kind === "none")
    ) {
      throw new RunError(
        "settings",
        `Binding '${outcomeId}' of kind '${kind}' requires a structured reporter (bun-junit, junit-xml, or json-summary).`,
      );
    }

    const pinned: PinnedCheckerBlob[] | undefined = Array.isArray(b.pinned_checkers)
      ? b.pinned_checkers.map((p) => {
          const rec = p as Record<string, unknown>;
          const rel = normalizeSafeRepoRelPath(String(rec.path ?? ""), `pinned_checkers.path for '${outcomeId}'`);
          const sha = typeof rec.blob_sha === "string" ? rec.blob_sha.trim() : "";
          if (!/^[0-9a-f]{40}$/i.test(sha)) {
            throw new RunError("settings", `Binding '${outcomeId}' has invalid pinned_checkers blob_sha '${sha}' for '${rel}'.`);
          }
          return { path: rel, blob_sha: sha.toLowerCase() };
        })
      : undefined;

    if (
      (kind === "test" || kind === "qa_browser" || kind === "metric" || kind === "data_reconcile") &&
      (!pinned || pinned.length === 0)
    ) {
      throw new RunError(
        "settings",
        `Binding '${outcomeId}' of kind '${kind}' requires at least one pinned_checkers entry so the checker cannot be altered.`,
      );
    }

    let minTestsExecuted: number | undefined;
    if (b.min_tests_executed !== undefined) {
      const n = Number(b.min_tests_executed);
      if (!Number.isInteger(n) || n < 0) {
        throw new RunError("settings", `Binding '${outcomeId}' min_tests_executed must be a finite non-negative integer.`);
      }
      minTestsExecuted = n;
    } else if (kind === "test" || kind === "qa_browser" || kind === "metric" || kind === "data_reconcile") {
      minTestsExecuted = 1;
    }

    const binding: VerificationBinding = {
      outcome_id: outcomeId,
      verification_kind: kind,
      ...(argv ? { argv } : {}),
      ...(Array.isArray(b.test_ids) ? { test_ids: b.test_ids.map(String).filter(Boolean) } : {}),
      ...(reporter ? { reporter } : {}),
      ...(pinned ? { pinned_checkers: pinned } : {}),
      ...(Array.isArray(b.allow_env) ? { allow_env: b.allow_env.map(String).filter(Boolean) } : {}),
      ...(b.env_values && typeof b.env_values === "object" && !Array.isArray(b.env_values)
        ? { env_values: Object.fromEntries(Object.entries(b.env_values as Record<string, unknown>).map(([k, v]) => [k, String(v)])) }
        : {}),
      ...(Array.isArray(b.assertions) ? { assertions: b.assertions.map(String).filter(Boolean) } : {}),
      ...(Array.isArray(b.fixture_constraints)
        ? { fixture_constraints: b.fixture_constraints.map(String).filter(Boolean) }
        : {}),
      ...(minTestsExecuted !== undefined ? { min_tests_executed: minTestsExecuted } : {}),
      ...(b.metric && typeof b.metric === "object" ? { metric: b.metric as OutcomeMetricConstraint } : {}),
      ...(typeof b.cacheable_by_tree === "boolean" ? { cacheable_by_tree: b.cacheable_by_tree } : {}),
      ...(b.service_harness !== undefined ? { service_harness: validateServiceHarness(b.service_harness, outcomeId) } : {}),
      ...(typeof b.human_approved === "boolean" ? { human_approved: b.human_approved } : {}),
      ...(typeof b.approved_by === "string" ? { approved_by: b.approved_by } : {}),
      ...(typeof b.approved_at === "string" ? { approved_at: b.approved_at } : {}),
    };
    byOutcome.set(outcomeId, binding);
  }

  // Enforce 100% outcome fidelity (exact kind compatibility, no weakened thresholds or dropped constraints)
  for (const intent of spec.expected_outcomes) {
    const binding = byOutcome.get(intent.id);
    if (!binding) {
      throw new RunError("settings", `verification_plan.yaml is missing binding for expected outcome '${intent.id}'.`);
    }
    if (binding.verification_kind !== intent.verification_kind) {
      throw new RunError(
        "settings",
        `Binding '${intent.id}' cannot change verification_kind from '${intent.verification_kind}' to '${binding.verification_kind}'.`,
      );
    }
    const intentMinTests =
      intent.min_tests_executed ??
      (intent.verification_kind === "test" ||
      intent.verification_kind === "qa_browser" ||
      intent.verification_kind === "metric" ||
      intent.verification_kind === "data_reconcile"
        ? 1
        : 0);
    if (intentMinTests > 0 && (binding.min_tests_executed ?? 0) < intentMinTests) {
      throw new RunError("settings", `Binding '${intent.id}' weakens min_tests_executed (${binding.min_tests_executed ?? 0} < ${intentMinTests}).`);
    }
    if (intent.metric && metricWeakened(intent.metric, binding.metric)) {
      throw new RunError("settings", `Binding '${intent.id}' weakens metric constraint for '${intent.metric.metric}'.`);
    }
    if (intent.assertions && intent.assertions.length > 0) {
      const boundAssertions = new Set(binding.assertions ?? []);
      for (const a of intent.assertions) {
        if (!boundAssertions.has(a)) {
          throw new RunError("settings", `Binding '${intent.id}' dropped required assertion '${a}'.`);
        }
      }
    }
    if (intent.fixture_constraints && intent.fixture_constraints.length > 0) {
      const boundFixtures = new Set(binding.fixture_constraints ?? []);
      for (const f of intent.fixture_constraints) {
        if (!boundFixtures.has(f)) {
          throw new RunError("settings", `Binding '${intent.id}' dropped required fixture_constraint '${f}'.`);
        }
      }
    }
    if (intent.cacheable_by_tree === false && binding.cacheable_by_tree === true) {
      throw new RunError("settings", `Binding '${intent.id}' cannot enable cacheable_by_tree when outcome intent forbids caching.`);
    }
  }

  return {
    schema_version: 1,
    goal_id: spec.id,
    spec_sha: specSha,
    bindings: spec.expected_outcomes.map((o) => byOutcome.get(o.id)!),
  };
}

/** The path of a goal's file, refused when any part of it below `rootDir` is a symlink. Ask for it before the file is touched. */
export function confinedGoalFile(rootDir: string, goalId: string, name: string): string {
  const file = path.join(resolveGoalDir(rootDir, goalId), name);
  resolveConfinedNoSymlink(rootDir, path.relative(path.resolve(rootDir), file), name);
  return file;
}

/** Loads only `goal.yaml` (allowing `sdd goal plan` to overwrite an obsolete `verification_plan.yaml`). */
export function loadGoalSpecOnly(rootDir: string, goalId: string): {
  goalDir: string;
  specPath: string;
  verificationPlanPath: string;
  spec: GoalSpec;
  specSha: string;
} {
  const goalDir = resolveGoalDir(rootDir, goalId);
  const specPath = confinedGoalFile(rootDir, goalId, "goal.yaml");
  const verificationPlanPath = path.join(goalDir, "verification_plan.yaml");
  if (!fs.existsSync(specPath)) {
    throw new RunError("settings", `Goal '${goalId}' not found at ${specPath}. Run 'sdd goal init --id ${goalId}' first.`);
  }
  const spec = validateGoalSpec(Bun.YAML.parse(fs.readFileSync(specPath, "utf8")));
  const specSha = computeGoalSpecSha(spec);
  return { goalDir, specPath, verificationPlanPath, spec, specSha };
}

export function loadGoalBundle(rootDir: string, goalId: string): LoadedGoalBundle {
  const base = loadGoalSpecOnly(rootDir, goalId);
  let verificationPlan: VerificationPlan | null = null;
  let verificationPlanSha: string | null = null;
  if (fs.existsSync(confinedGoalFile(rootDir, goalId, "verification_plan.yaml"))) {
    verificationPlan = validateVerificationPlan(
      Bun.YAML.parse(fs.readFileSync(base.verificationPlanPath, "utf8")),
      base.spec,
      base.specSha,
    );
    verificationPlanSha = computeVerificationPlanSha(verificationPlan);
  }
  return { ...base, verificationPlan, verificationPlanSha };
}

export function pinCheckerBlobs(rootDir: string, relPaths: string[]): PinnedCheckerBlob[] {
  const out: PinnedCheckerBlob[] = [];
  for (const raw of relPaths) {
    const rel = normalizeSafeRepoRelPath(raw, "pinned checker");
    // Enforce ancestor-to-leaf no-symlink containment so symlinked parents cannot leak host files (Finding #6)
    const abs = resolveConfinedNoSymlink(rootDir, rel, "pinned checker");
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new RunError("settings", `Cannot pin missing or non-file checker '${rel}'.`);
    }
    const res = runCommand(["git", "hash-object", "-w", abs], { cwd: rootDir });
    if (res.exitCode !== 0) {
      throw new RunError("environment", `git hash-object failed for '${rel}': ${new TextDecoder().decode(res.stderr)}`);
    }
    const blobSha = new TextDecoder().decode(res.stdout).trim().toLowerCase();
    out.push({ path: rel, blob_sha: blobSha });
  }
  return out;
}

export function initGoalScaffold(
  rootDir: string,
  opts: {
    id: string;
    title: string;
    goal: string;
    outcomes?: GoalOutcomeIntent[];
    baseBranch?: string;
    maxCostUsd?: number;
  },
): { specPath: string; verificationPlanPath: string; spec: GoalSpec; specSha: string } {
  const goalDir = resolveGoalDir(rootDir, opts.id);
  const specPath = path.join(goalDir, "goal.yaml");
  const verificationPlanPath = path.join(goalDir, "verification_plan.yaml");
  if (fs.existsSync(specPath)) {
    throw new RunError("settings", `Goal '${opts.id}' already exists at ${specPath}.`);
  }

  const spec = validateGoalSpec({
    schema_version: 1,
    id: opts.id,
    title: opts.title,
    goal: opts.goal,
    expected_outcomes: opts.outcomes && opts.outcomes.length > 0
      ? opts.outcomes
      : [
          {
            id: "OUT-1",
            description: "Primary test suite passes with zero failures",
            verification_kind: "test",
            min_tests_executed: 1,
          },
        ],
    policy: {
      cross_vendor_review: "enforce",
      max_task_repairs: 2,
      ...(opts.maxCostUsd !== undefined ? { max_cost_usd: opts.maxCostUsd } : {}),
    },
    ...(opts.baseBranch ? { base_branch: opts.baseBranch } : {}),
  });

  const specSha = computeGoalSpecSha(spec);
  fs.mkdirSync(goalDir, { recursive: true });
  atomicWriteFileSync(specPath, Bun.YAML.stringify(spec, null, 2));
  return { specPath, verificationPlanPath, spec, specSha };
}

export function saveVerificationPlan(
  rootDir: string,
  goalId: string,
  bindings: VerificationBinding[],
): { verificationPlanPath: string; plan: VerificationPlan; verificationPlanSha: string } {
  const base = loadGoalSpecOnly(rootDir, goalId);
  const plan = validateVerificationPlan(
    {
      schema_version: 1,
      goal_id: base.spec.id,
      spec_sha: base.specSha,
      bindings,
    },
    base.spec,
    base.specSha,
  );
  const verificationPlanSha = computeVerificationPlanSha(plan);
  atomicWriteFileSync(base.verificationPlanPath, Bun.YAML.stringify(plan, null, 2));
  return { verificationPlanPath: base.verificationPlanPath, plan, verificationPlanSha };
}
