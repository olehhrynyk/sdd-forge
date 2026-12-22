import { getFactoryPreset } from "./factory/presets.ts";
import type { FactoryDriverId, FactoryPresetId, LoadedProject, ModelChoice, RuntimeAdapterSpec, RuntimeId } from "./types.ts";

/**
 * Which model each agent role runs on. The Factory, cost estimates, reports and generated docs all ask here.
 *
 * Model, first match wins:
 *   1. `--model` for this run
 *   2. the driver's environment variable (e.g. SDD_CODEX_MODEL)
 *   3. `model_policy.roles.<role>.model`, then `model_policy.model`
 *   4. the role's tier, looked up in the runtime adapter
 *
 * Tier and effort: `--preset` for this run, then `model_policy.roles.<role>`, then `factory.preset`.
 */

/** Every role the Factory can dispatch, in pipeline order. */
export const FACTORY_ROLES = [
  "explainer",
  "interviewer",
  "answerer",
  "spec_author",
  "planner",
  "implementer",
  "stage_reviewer",
  "reviewer_standards",
  "reviewer_spec",
  "adversarial_critic",
  "verifier",
] as const;

/** Models chosen on the command line: one for every role, and/or one per role. */
export interface ModelFlag {
  all?: string;
  roles?: Record<string, string>;
}

export interface ModelRunOptions {
  /** `--preset`: beats role settings for this run. */
  preset?: FactoryPresetId;
  /** `--model`: beats everything for this run. */
  model?: ModelFlag;
  /** For generated files, which must come out the same on every machine. */
  ignoreEnv?: boolean;
}

export interface ResolvedModel {
  model: string;
  effort: string;
  /** Someone picked this exact model. When false it is the tier's usual model, and a CLI may use its own default. */
  chosen: boolean;
}

/** `--model opus`, `--model implementer=opus,reviewer_spec=gpt-6.2-sol`, or both combined. */
export function parseModelFlag(raw: string): ModelFlag {
  const flag: ModelFlag = {};
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq === -1) {
      if (flag.all) throw new Error(`--model names two models for every role: '${flag.all}' and '${part}'.`);
      flag.all = part;
      continue;
    }
    const role = part.slice(0, eq).trim();
    const model = part.slice(eq + 1).trim();
    if (!(FACTORY_ROLES as readonly string[]).includes(role)) {
      throw new Error(`--model: unknown role '${role}'. Roles: ${FACTORY_ROLES.join(", ")}`);
    }
    if (!model) throw new Error(`--model: no model given for role '${role}'.`);
    flag.roles = { ...flag.roles, [role]: model };
  }
  if (!flag.all && !flag.roles) throw new Error("--model needs a model name.");
  return flag;
}

const DRIVER_RUNTIME: Partial<Record<FactoryDriverId, RuntimeId>> = {
  "claude-cli": "claude-code",
  "codex-cli": "codex",
  "antigravity-cli": "antigravity",
};

const DRIVER_MODEL_ENV: Partial<Record<FactoryDriverId, string[]>> = {
  "claude-cli": ["SDD_CLAUDE_MODEL"],
  "codex-cli": ["SDD_CODEX_MODEL"],
  "antigravity-cli": ["SDD_ANTIGRAVITY_MODEL"],
  openhands: ["SDD_OPENHANDS_MODEL", "LLM_MODEL"],
};

/** Used when the project has no adapter for the driver's own tool. */
const DRIVER_FALLBACK_MODEL: Partial<Record<FactoryDriverId, Record<string, string>>> = {
  "claude-cli": { reasoning: "opus", fast: "haiku", default: "sonnet" },
  "codex-cli": { fast: "gpt-6-luna", default: "gpt-6.2-sol" },
  "antigravity-cli": { fast: "gemini-4-hydrogen", balanced: "gemini-helium", default: "gemini-4-neon" },
};

/**
 * False only when the model plainly belongs to another vendor's CLI, so that one model for "every role" does not
 * reach a reviewer running on a different tool. Names we do not recognise (gateways, private deployments) pass.
 */
export function driverCanRun(driverId: FactoryDriverId | undefined, model: string): boolean {
  const name = model.toLowerCase();
  const isClaude = /claude|^(opus|sonnet|haiku|fable)\b/.test(name);
  const isOpenAi = /(^|\/)(gpt-|o\d\b|codex)/.test(name);
  const isGemini = /gemini/.test(name);
  if (driverId === "claude-cli") return !isOpenAi && !isGemini;
  if (driverId === "codex-cli") return !isClaude && !isGemini;
  return true;
}

function pickChoice(choice: ModelChoice | undefined, driverId: FactoryDriverId | undefined): string | undefined {
  if (!choice) return undefined;
  if (typeof choice === "string") return choice;
  return driverId ? choice[driverId] : undefined;
}

export function resolveRoleModel(
  project: LoadedProject,
  role: string,
  driverId?: FactoryDriverId,
  run: ModelRunOptions = {},
): ResolvedModel {
  const policy = project.config.model_policy;
  const roleCfg = policy?.roles?.[role];
  const runPreset = getFactoryPreset(run.preset);
  const projectPreset = getFactoryPreset(project.config.factory?.preset);

  const ownRuntime = driverId && DRIVER_RUNTIME[driverId];
  const adapter: RuntimeAdapterSpec | undefined = ownRuntime
    ? project.runtimeAdapters.find((r) => r.id === ownRuntime)
    : project.runtimeAdapters.find((r) => Object.keys(r.model_tiers ?? {}).length > 0);
  const tier =
    runPreset?.roles[role]?.tier ??
    roleCfg?.tier ??
    projectPreset?.roles[role]?.tier ??
    projectPreset?.defaultTier ??
    policy?.default_tier ??
    "balanced";
  const tierSpec = adapter?.model_tiers?.[tier];
  const effort =
    runPreset?.roles[role]?.effort ??
    roleCfg?.effort ??
    projectPreset?.roles[role]?.effort ??
    projectPreset?.defaultEffort ??
    tierSpec?.default_effort ??
    "medium";

  const chosen = [
    run.model?.roles?.[role],
    run.model?.all,
    ...(driverId && !run.ignoreEnv ? (DRIVER_MODEL_ENV[driverId] ?? []) : []).map((name) => process.env[name]?.trim()),
    pickChoice(roleCfg?.model, driverId),
    pickChoice(policy?.model, driverId),
  ].find((model) => model && driverCanRun(driverId, model));
  if (chosen) return { model: chosen, effort, chosen: true };

  const fallback = driverId && DRIVER_FALLBACK_MODEL[driverId];
  const model = tierSpec?.models?.[0] ?? tierSpec?.model ?? fallback?.[tier] ?? fallback?.default ?? tier;
  return { model, effort, chosen: false };
}

/** Which driver runs a role: this run's choice, then `factory.role_drivers`, then the main driver. */
export function resolveRoleDriver(
  project: LoadedProject,
  role: string,
  mainDriver: FactoryDriverId,
  runRoleDrivers?: Record<string, FactoryDriverId>,
): FactoryDriverId {
  // A mock run must never reach a paid driver through the project's own settings
  const configured = mainDriver === "mock" ? undefined : project.config.factory?.role_drivers?.[role];
  return runRoleDrivers?.[role] ?? configured ?? mainDriver;
}
