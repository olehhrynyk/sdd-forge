import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { RunError } from "../factory/problems.ts";
import { atomicWriteFileSync } from "../factory/concurrency.ts";
import { runCommand } from "../run-command.ts";
import type {
  GoalOutcomeIntent,
  GoalSpec,
  LoadedGoalBundle,
  OutcomeMetricConstraint,
  PinnedCheckerBlob,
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
const SAFE_GOAL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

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

export function computeGoalSpecSha(spec: GoalSpec): string {
  return sha256Text(canonicalJson(spec));
}

export function computeVerificationPlanSha(plan: VerificationPlan): string {
  return sha256Text(canonicalJson(plan));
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
        : kind === "test" || kind === "qa_browser"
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
  };
}

function metricWeakened(intent: OutcomeMetricConstraint, bound?: OutcomeMetricConstraint): boolean {
  if (!bound) return true;
  if (bound.metric !== intent.metric || bound.operator !== intent.operator) return true;
  if (intent.unit && bound.unit !== intent.unit) return true;
  if (intent.population && bound.population !== intent.population) return true;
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

/**
 * Validates that `verification_plan.yaml` covers every outcome in `spec`, matches `specSha`,
 * and NEVER weakens user intent (cannot downgrade automated checks to human_signoff, lower
 * min_tests_executed, or relax metric thresholds).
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

    const pinned: PinnedCheckerBlob[] | undefined = Array.isArray(b.pinned_checkers)
      ? b.pinned_checkers.map((p) => {
          const rec = p as Record<string, unknown>;
          const rel = typeof rec.path === "string" ? rec.path.trim() : "";
          const sha = typeof rec.blob_sha === "string" ? rec.blob_sha.trim() : "";
          if (!rel || !/^[0-9a-f]{40}$/i.test(sha)) {
            throw new RunError("settings", `Binding '${outcomeId}' has invalid pinned_checkers entry (${rel}:${sha}).`);
          }
          return { path: rel, blob_sha: sha.toLowerCase() };
        })
      : undefined;

    const binding: VerificationBinding = {
      outcome_id: outcomeId,
      verification_kind: kind,
      ...(argv ? { argv } : {}),
      ...(Array.isArray(b.test_ids) ? { test_ids: b.test_ids.map(String).filter(Boolean) } : {}),
      ...(b.reporter && typeof b.reporter === "object" ? { reporter: b.reporter as VerificationBinding["reporter"] } : {}),
      ...(pinned ? { pinned_checkers: pinned } : {}),
      ...(Array.isArray(b.allow_env) ? { allow_env: b.allow_env.map(String).filter(Boolean) } : {}),
      ...(b.env_values && typeof b.env_values === "object" && !Array.isArray(b.env_values)
        ? { env_values: Object.fromEntries(Object.entries(b.env_values as Record<string, unknown>).map(([k, v]) => [k, String(v)])) }
        : {}),
      ...(b.min_tests_executed !== undefined ? { min_tests_executed: Number(b.min_tests_executed) } : {}),
      ...(b.metric && typeof b.metric === "object" ? { metric: b.metric as OutcomeMetricConstraint } : {}),
      ...(typeof b.cacheable_by_tree === "boolean" ? { cacheable_by_tree: b.cacheable_by_tree } : {}),
      ...(typeof b.human_approved === "boolean" ? { human_approved: b.human_approved } : {}),
      ...(typeof b.approved_by === "string" ? { approved_by: b.approved_by } : {}),
      ...(typeof b.approved_at === "string" ? { approved_at: b.approved_at } : {}),
    };
    byOutcome.set(outcomeId, binding);
  }

  // Enforce 100% outcome fidelity (no dropped outcomes, no weakened thresholds, no unauthorized downgrade)
  for (const intent of spec.expected_outcomes) {
    const binding = byOutcome.get(intent.id);
    if (!binding) {
      throw new RunError("settings", `verification_plan.yaml is missing binding for expected outcome '${intent.id}'.`);
    }
    if (intent.verification_kind !== "human_signoff" && binding.verification_kind === "human_signoff") {
      throw new RunError("settings", `Binding '${intent.id}' cannot downgrade automated outcome '${intent.verification_kind}' to 'human_signoff'.`);
    }
    const intentMinTests = intent.min_tests_executed ?? (intent.verification_kind === "test" || intent.verification_kind === "qa_browser" ? 1 : 0);
    if (intentMinTests > 0 && (binding.min_tests_executed ?? 0) < intentMinTests) {
      throw new RunError("settings", `Binding '${intent.id}' weakens min_tests_executed (${binding.min_tests_executed ?? 0} < ${intentMinTests}).`);
    }
    if (intent.metric && metricWeakened(intent.metric, binding.metric)) {
      throw new RunError("settings", `Binding '${intent.id}' weakens metric constraint for '${intent.metric.metric}'.`);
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

export function loadGoalBundle(rootDir: string, goalId: string): LoadedGoalBundle {
  const goalDir = resolveGoalDir(rootDir, goalId);
  const specPath = path.join(goalDir, "goal.yaml");
  const verificationPlanPath = path.join(goalDir, "verification_plan.yaml");
  if (!fs.existsSync(specPath)) {
    throw new RunError("settings", `Goal '${goalId}' not found at ${specPath}. Run 'sdd goal init --id ${goalId}' first.`);
  }
  const spec = validateGoalSpec(Bun.YAML.parse(fs.readFileSync(specPath, "utf8")));
  const specSha = computeGoalSpecSha(spec);

  let verificationPlan: VerificationPlan | null = null;
  let verificationPlanSha: string | null = null;
  if (fs.existsSync(verificationPlanPath)) {
    verificationPlan = validateVerificationPlan(
      Bun.YAML.parse(fs.readFileSync(verificationPlanPath, "utf8")),
      spec,
      specSha,
    );
    verificationPlanSha = computeVerificationPlanSha(verificationPlan);
  }

  return {
    goalDir,
    specPath,
    verificationPlanPath,
    spec,
    specSha,
    verificationPlan,
    verificationPlanSha,
  };
}

export function pinCheckerBlobs(rootDir: string, relPaths: string[]): PinnedCheckerBlob[] {
  const out: PinnedCheckerBlob[] = [];
  for (const raw of relPaths) {
    const rel = raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
    const abs = path.resolve(rootDir, rel);
    if (!fs.existsSync(abs)) {
      throw new RunError("settings", `Cannot pin missing checker file '${rel}'.`);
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
  const bundle = loadGoalBundle(rootDir, goalId);
  const plan = validateVerificationPlan(
    {
      schema_version: 1,
      goal_id: bundle.spec.id,
      spec_sha: bundle.specSha,
      bindings,
    },
    bundle.spec,
    bundle.specSha,
  );
  const verificationPlanSha = computeVerificationPlanSha(plan);
  atomicWriteFileSync(bundle.verificationPlanPath, Bun.YAML.stringify(plan, null, 2));
  return { verificationPlanPath: bundle.verificationPlanPath, plan, verificationPlanSha };
}
