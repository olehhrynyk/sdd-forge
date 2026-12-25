import { getFactoryPreset } from "./factory/presets.ts";
import { newestKnown, newestModelToday, type RunCli } from "./latest-models.ts";
import type { FactoryDriverId, FactoryPresetId, LoadedProject, ModelChoice, RuntimeAdapterSpec, RuntimeId } from "./types.ts";

/**
 * Which tool, model and effort each agent role runs on. The Factory, cost estimates, reports and generated docs all ask
 * here. First match wins:
 *
 *   Tool:   `--driver` flags for one role, `model_policy.roles.<role>.driver`, `factory.role_drivers`, the main driver
 *   Model:  `--model`, the tool's environment variable (e.g. SDD_CODEX_MODEL), `model_policy.roles.<role>.model`,
 *           `model_policy.model`, the role's tier
 *   Effort: `--effort`, `--preset`, `model_policy.roles.<role>.effort`, `model_policy.effort`, `factory.preset`
 *   Tier:   `--preset`, `model_policy.roles.<role>.tier`, `factory.preset`
 *
 * What is shown is what runs: every tool is told its model and effort.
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

/** Goal-Driven Development roles (kept separate from FACTORY_ROLES so ordinary factory configs & compiled tables stay untouched). */
export const GOAL_ROLES = [
  "architect",
  "poc_worker",
  "observer",
  "worker",
  "code_reviewer",
  "tester",
  "specialist",
  "conflict_resolver",
  "tie_breaker",
] as const;

export type GoalRole = (typeof GOAL_ROLES)[number];

export type ModelVendorId =
  | "anthropic"
  | "openai"
  | "google"
  | "meta"
  | "deepseek"
  | "qwen"
  | "mistral"
  | "xai"
  | "mock"
  | "unknown";

/** Instead of a model: the tool uses the one from its own settings on this machine. */
export const TOOL_DEFAULT = "tool-default";
/** Instead of an effort: the tool's own setting. */
export const OWN_EFFORT = "session";
const LATEST = "latest:";

/** What each tool accepts, weakest first. */
const EFFORTS: Partial<Record<FactoryDriverId, string[]>> = {
  "claude-cli": ["low", "medium", "high", "xhigh", "max"],
  "codex-cli": ["low", "medium", "high", "xhigh", "max", "ultra"],
  "antigravity-cli": ["low", "medium", "high", "xhigh"],
  openhands: [],
};

/** The effort a tool is really told: none when it takes none, or when the name of the model says it (`gemini-4-neon-high`). */
export function effortToTell(driverId: FactoryDriverId, model: string, effort: string): string | undefined {
  const accepted = EFFORTS[driverId] ?? [];
  if (accepted.length === 0 || accepted.some((e) => driverId === "antigravity-cli" && model.endsWith(`-${e}`))) return undefined;
  return effort === OWN_EFFORT || accepted.includes(effort) ? `${effort} effort` : "an effort of your own";
}

/** A value on the command line: for every role, for one tool, and/or for one role. */
export interface RoleFlag {
  all?: string;
  drivers?: Record<string, string>;
  roles?: Record<string, string>;
}

export interface ModelRunOptions {
  /** `--preset`: beats role settings for this run. */
  preset?: FactoryPresetId;
  /** `--model`: beats everything for this run. */
  model?: RoleFlag;
  /** `--effort`: beats everything for this run. */
  effort?: RoleFlag;
  /** For generated files, which must come out the same on every machine. */
  ignoreEnv?: boolean;
}

export interface ResolvedModel {
  model: string;
  /** As it is written in the settings: `latest:opus` where `model` is `claude-opus-5-5`. */
  asked: string;
  effort: string;
  /** Someone picked this exact model. When false it is the tier's usual model. */
  chosen: boolean;
  /** The setting each value comes from, for people. */
  modelFrom: string;
  effortFrom: string;
}

const isRole = (name: string) =>
  (FACTORY_ROLES as readonly string[]).includes(name) || (GOAL_ROLES as readonly string[]).includes(name);

/** `--model opus`, `--model codex-cli=latest:sol`, `--model implementer=opus,reviewer_spec=gpt-6.2-sol`, or combined. Same for `--effort`. */
export function parseRoleFlag(flagName: "--model" | "--effort", raw: string): RoleFlag {
  const what = flagName.slice(2);
  const flag: RoleFlag = {};
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq === -1) {
      if (flag.all) throw new Error(`${flagName} names two ${what}s for every role: '${flag.all}' and '${part}'.`);
      flag.all = part;
      continue;
    }
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!isRole(key) && !(key in EFFORTS)) {
      throw new Error(`${flagName}: unknown role '${key}'.${suggest(key, [...FACTORY_ROLES])} Roles: ${FACTORY_ROLES.join(", ")}. Tools: ${Object.keys(EFFORTS).join(", ")}`);
    }
    if (!value) throw new Error(`${flagName}: no ${what} given for '${key}'.`);
    if (isRole(key)) flag.roles = { ...flag.roles, [key]: value };
    else flag.drivers = { ...flag.drivers, [key]: value };
  }
  if (!flag.all && !flag.roles && !flag.drivers) throw new Error(`${flagName} needs a value.`);
  return flag;
}

const DRIVER_RUNTIME: Partial<Record<FactoryDriverId, RuntimeId>> = {
  "claude-cli": "claude-code",
  "codex-cli": "codex",
  "antigravity-cli": "antigravity",
};

/** Environment variables that name a tool's model on this machine. */
export const MODEL_ENV: Partial<Record<FactoryDriverId, string[]>> = {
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

const CLAUDE_FAMILIES = ["opus", "sonnet", "haiku", "fable"];
const OPENAI_FAMILIES = ["astra", "sol", "terra", "luna"];
const GEMINI_FAMILIES = ["neon", "carbon", "helium", "hydrogen"];

/**
 * Resolves the canonical underlying model vendor AFTER aliases, `latest:`, presets, and env overrides.
 * Treats `tool-default`, unknown gateways, and unverified mappings honestly as `"unknown"`.
 */
export function resolveModelVendor(driverId: FactoryDriverId | undefined, resolvedModel: string): ModelVendorId {
  if (driverId === "mock") return "mock";
  const raw = resolvedModel.trim().toLowerCase();
  if (!raw || raw === TOOL_DEFAULT || raw === "default" || raw === "balanced" || raw === "reasoning" || raw === "fast") {
    return "unknown";
  }
  const name = raw.replace(LATEST, "");
  const startsWith = (families: string[]) => families.some((f) => new RegExp(`(^|[/:-])${f}(\\b|[-_0-9])`).test(name));
  if (name.includes("claude") || name.includes("anthropic") || startsWith(CLAUDE_FAMILIES)) return "anthropic";
  if (/(^|\/)(gpt-|o\d(\b|-)|codex|openai)/.test(name) || startsWith(OPENAI_FAMILIES)) return "openai";
  if (name.includes("gemini") || name.includes("google") || startsWith(GEMINI_FAMILIES)) return "google";
  if (/(^|\/)(llama|meta-llama)/.test(name)) return "meta";
  if (name.includes("deepseek")) return "deepseek";
  if (name.includes("qwen")) return "qwen";
  if (/(^|\/)(mistral|mixtral|codestral|devstral)/.test(name)) return "mistral";
  if (/(^|\/)(grok|xai)/.test(name)) return "xai";
  return "unknown";
}

export interface CrossVendorCheckResult {
  ok: boolean;
  policy: "enforce" | "prefer" | "off";
  workerVendor: ModelVendorId;
  reviewerVendor: ModelVendorId;
  degraded: boolean;
  reason?: string;
}

/**
 * Enforces cross-vendor independence between a worker and its code reviewer (E11).
 * Defaults to `"enforce"`; `"unknown"` vendor fails under `"enforce"`.
 */
export function checkCrossVendorReview(opts: {
  workerDriver: FactoryDriverId;
  workerModel: string;
  reviewerDriver: FactoryDriverId;
  reviewerModel: string;
  policy?: "enforce" | "prefer" | "off";
  allowSameVendorReview?: boolean;
}): CrossVendorCheckResult {
  const policy = opts.policy ?? "enforce";
  const workerVendor = resolveModelVendor(opts.workerDriver, opts.workerModel);
  const reviewerVendor = resolveModelVendor(opts.reviewerDriver, opts.reviewerModel);

  if (policy === "off" || opts.allowSameVendorReview) {
    return {
      ok: true,
      policy,
      workerVendor,
      reviewerVendor,
      degraded: workerVendor === reviewerVendor || workerVendor === "unknown" || reviewerVendor === "unknown",
      ...(opts.allowSameVendorReview ? { reason: "Explicitly allowed via --allow-same-vendor-review." } : {}),
    };
  }

  if (workerVendor === "mock" && reviewerVendor === "mock") {
    return { ok: true, policy, workerVendor, reviewerVendor, degraded: false };
  }

  const mixedMockLive = (workerVendor === "mock") !== (reviewerVendor === "mock");
  const sameOrUnknown =
    mixedMockLive || workerVendor === "unknown" || reviewerVendor === "unknown" || workerVendor === reviewerVendor;

  if (!sameOrUnknown) {
    return { ok: true, policy, workerVendor, reviewerVendor, degraded: false };
  }

  const detail = mixedMockLive
    ? `Mixed live/mock review is not valid cross-vendor independence: worker=${opts.workerDriver}/${opts.workerModel} (${workerVendor}), reviewer=${opts.reviewerDriver}/${opts.reviewerModel} (${reviewerVendor}).`
    : workerVendor === "unknown" || reviewerVendor === "unknown"
      ? `Cannot verify cross-vendor review: worker=${opts.workerDriver}/${opts.workerModel} (${workerVendor}), reviewer=${opts.reviewerDriver}/${opts.reviewerModel} (${reviewerVendor}).`
      : `Worker and code_reviewer resolve to the same vendor '${workerVendor}' (${opts.workerDriver}/${opts.workerModel} vs ${opts.reviewerDriver}/${opts.reviewerModel}).`;

  if (policy === "enforce") {
    return {
      ok: false,
      policy,
      workerVendor,
      reviewerVendor,
      degraded: true,
      reason: `${detail} Configure a different vendor for code_reviewer or pass --allow-same-vendor-review.`,
    };
  }

  return {
    ok: true,
    policy,
    workerVendor,
    reviewerVendor,
    degraded: true,
    reason: `${detail} Proceeding in degraded single-vendor review mode (policy=prefer).`,
  };
}

/**
 * False only when the model plainly belongs to another vendor's CLI, so that one model for "every role" does not
 * reach a reviewer running on a different tool. Names we do not recognise (gateways, private deployments) pass.
 */
export function driverCanRun(driverId: FactoryDriverId | undefined, model: string): boolean {
  const name = model.toLowerCase().replace(LATEST, "");
  const startsWith = (families: string[]) => families.some((f) => new RegExp(`^${f}\\b`).test(name));
  const isClaude = name.includes("claude") || startsWith(CLAUDE_FAMILIES);
  const isOpenAi = /(^|\/)(gpt-|o\d\b|codex)/.test(name) || startsWith(OPENAI_FAMILIES);
  const isGemini = name.includes("gemini") || startsWith(GEMINI_FAMILIES);
  if (driverId === "claude-cli") return !isOpenAi && !isGemini;
  if (driverId === "codex-cli") return !isClaude && !isGemini;
  return true;
}

function pickChoice(choice: ModelChoice | undefined, driverId: FactoryDriverId | undefined): string | undefined {
  if (!choice) return undefined;
  if (typeof choice === "string") return choice;
  return driverId ? choice[driverId] : undefined;
}

const fromFlag = (flag: RoleFlag | undefined, role: string, driverId: FactoryDriverId | undefined) =>
  flag?.roles?.[role] ?? (driverId && flag?.drivers?.[driverId]) ?? flag?.all;

export function resolveRoleModel(
  project: LoadedProject,
  role: string,
  driverId?: FactoryDriverId,
  run: ModelRunOptions = {},
): ResolvedModel {
  const policy = project.config.model_policy;
  const roleCfg = policy?.roles?.[role];
  const runPreset = getFactoryPreset(run.preset);
  const presetName = project.config.factory?.preset;
  const projectPreset = getFactoryPreset(presetName);

  const ownRuntime = driverId && DRIVER_RUNTIME[driverId];
  const adapter: RuntimeAdapterSpec | undefined = ownRuntime
    ? project.runtimeAdapters.find((r) => r.id === ownRuntime)
    : project.runtimeAdapters.find((r) => Object.keys(r.model_tiers ?? {}).length > 0);

  const first = (options: Array<[value: string | undefined, from: string]>) => options.find(([value]) => value) as [string, string] | undefined;
  const [tier, tierFrom] = first([
    [runPreset?.roles[role]?.tier, `--preset ${run.preset}`],
    [roleCfg?.tier, `roles.${role}.tier`],
    [projectPreset?.roles[role]?.tier ?? projectPreset?.defaultTier, `preset ${presetName}`],
    [policy?.default_tier, "default_tier"],
    ["balanced", "default"],
  ])!;
  const tierSpec = adapter?.model_tiers?.[tier];
  const [effort, effortFrom] = first([
    [fromFlag(run.effort, role, driverId), "--effort"],
    [runPreset?.roles[role]?.effort, `--preset ${run.preset}`],
    [roleCfg?.effort, `roles.${role}.effort`],
    [pickChoice(policy?.effort, driverId), "model_policy.effort"],
    [projectPreset?.roles[role]?.effort ?? projectPreset?.defaultEffort, `preset ${presetName}`],
    [tierSpec?.default_effort, `tier ${tier}`],
    ["medium", "default"],
  ])!;

  const envNames = driverId && !run.ignoreEnv ? (MODEL_ENV[driverId] ?? []) : [];
  const chosen = first(
    (
      [
        [fromFlag(run.model, role, driverId), "--model"],
        ...envNames.map((name) => [process.env[name]?.trim(), name]),
        [pickChoice(roleCfg?.model, driverId), `roles.${role}.model`],
        [pickChoice(policy?.model, driverId), "model_policy.model"],
      ] as Array<[string | undefined, string]>
    ).filter(([model]) => model && driverCanRun(driverId, model)),
  );
  if (chosen) {
    const [asked, modelFrom] = chosen;
    return { model: run.ignoreEnv ? asked : withoutLatest(asked, driverId, effort), asked, effort, chosen: true, modelFrom, effortFrom };
  }

  const fallback = driverId && DRIVER_FALLBACK_MODEL[driverId];
  const model = tierSpec?.models?.[0] ?? tierSpec?.model ?? fallback?.[tier] ?? fallback?.default ?? tier;
  return { model, asked: model, effort, chosen: false, modelFrom: `${tierFrom} (${tier})`, effortFrom };
}

/** Which driver runs a role: this run's choice, the role's own setting, then the main driver. */
export function resolveRoleDriver(
  project: LoadedProject,
  role: string,
  mainDriver: FactoryDriverId,
  runRoleDrivers?: Record<string, FactoryDriverId>,
): FactoryDriverId {
  // A mock run must never reach a paid driver through the project's own settings
  const configured = mainDriver === "mock" ? undefined : configuredRoleDriver(project.config, role);
  const own = runRoleDrivers?.[role] ?? configured;
  // The critic is a reviewer: without a tool of its own it runs where they do
  if (!own && role === "adversarial_critic") return resolveRoleDriver(project, "stage_reviewer", mainDriver, runRoleDrivers);
  return own ?? mainDriver;
}

/** Every driver a project names for its roles, by role. */
export function configuredRoleDrivers(config: LoadedProject["config"]): Record<string, FactoryDriverId> {
  const named = FACTORY_ROLES.map((role) => [role, configuredRoleDriver(config, role)] as const);
  return Object.fromEntries(named.filter(([, driver]) => driver)) as Record<string, FactoryDriverId>;
}

/** The driver a project names for one role. `factory.role_drivers` is the older place for it. */
export const configuredRoleDriver = (config: LoadedProject["config"], role: string): FactoryDriverId | undefined =>
  config.model_policy?.roles?.[role]?.driver ?? config.factory?.role_drivers?.[role];

// --- latest:<family> --------------------------------------------------------------------------------------------

/** Newest models found for this process. Filled by `lookUpLatest`; without it, the newest ones known to this version. */
const newest = new Map<string, string>();
const newestKey = (driverId: FactoryDriverId | undefined, model: string, effort: string) => [driverId, model, driverId === "antigravity-cli" ? effort : ""].join(" ");

function withoutLatest(model: string, driverId: FactoryDriverId | undefined, effort: string): string {
  return model.startsWith(LATEST) ? (newest.get(newestKey(driverId, model, effort)) ?? newestKnown(model) ?? model) : model;
}

/** Finds out what every `latest:<family>` in use stands for today. Call once before a run; returns what people should know. */
export async function lookUpLatest(
  project: LoadedProject,
  mainDriver: FactoryDriverId,
  run: ModelRunOptions & { roleDrivers?: Record<string, FactoryDriverId> } = {},
  options: { refresh?: boolean; run?: RunCli } = {},
): Promise<string[]> {
  const wanted = new Map<string, [FactoryDriverId, string, string]>();
  for (const role of FACTORY_ROLES) {
    const driver = resolveRoleDriver(project, role, mainDriver, run.roleDrivers);
    const { asked, effort } = resolveRoleModel(project, role, driver, run);
    if (driver in EFFORTS && asked.startsWith(LATEST)) wanted.set(newestKey(driver, asked, effort), [driver, asked, effort]);
  }
  const warnings: string[] = [];
  await Promise.all(
    [...wanted].map(async ([key, [driver, model, effort]]) => {
      const found = await newestModelToday(driver, model, effort, options);
      newest.set(key, found.model);
      if (found.warning) warnings.push(found.warning);
    }),
  );
  return warnings;
}

// --- Mistakes ---------------------------------------------------------------------------------------------------

/** Edits between two words; swapping two neighbours counts as one. */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

function closest(word: string, names: string[]): string | undefined {
  const longer = names.filter((name) => word.length > 2 && name.startsWith(word.toLowerCase()));
  if (longer.length === 1) return longer[0]; // `codex` for `codex-cli`
  const best = names.map((name) => ({ name, edits: distance(word.toLowerCase(), name) })).sort((a, b) => a.edits - b.edits)[0];
  return best && best.edits <= (best.name.length <= 5 ? 1 : 2) ? best.name : undefined;
}
const suggest = (word: string, names: string[]) => (closest(word, names) ? ` Did you mean '${closest(word, names)}'?` : "");

/** `claude-sonet-5-5` looks like a slip. A family we have never heard of does not: it may be new. */
function misspelledFamily(model: string): string | undefined {
  const families = [...CLAUDE_FAMILIES, ...OPENAI_FAMILIES, ...GEMINI_FAMILIES];
  if (!/^(latest:|claude-|gpt-|gemini-)|^[a-z]+$/.test(model) || model === TOOL_DEFAULT) return undefined;
  const words = model.replace(LATEST, "").split("-").filter((part) => /^[a-z]+$/.test(part) && !["claude", "gpt", "gemini"].includes(part));
  if (words.length !== 1 || families.includes(words[0])) return undefined;
  const meant = closest(words[0], families);
  return meant && model.replace(words[0], meant);
}

/** What is wrong with the settings, in words that say how to fix it. Checked before an agent is paid. */
export function findModelProblems(
  project: LoadedProject,
  mainDriver: FactoryDriverId,
  run: ModelRunOptions & { roleDrivers?: Record<string, FactoryDriverId> } = {},
): string[] {
  const problems: string[] = [];
  const policy = project.config.model_policy;
  const drivers = [...Object.keys(EFFORTS), "mock", "in-session"];
  const names: Array<[string, Record<string, unknown> | undefined]> = [["model_policy.roles", policy?.roles], ["factory.role_drivers", project.config.factory?.role_drivers]];
  for (const [where, roles] of names) {
    for (const role of Object.keys(roles ?? {})) {
      if (!isRole(role)) problems.push(`${where}: unknown role '${role}'.${suggest(role, [...FACTORY_ROLES])} Roles: ${FACTORY_ROLES.join(", ")}.`);
    }
  }
  for (const role of FACTORY_ROLES) {
    const driver = resolveRoleDriver(project, role, mainDriver, run.roleDrivers);
    if (!drivers.includes(driver)) {
      problems.push(`${role}: unknown tool '${driver}'.${suggest(driver, drivers)} Tools: ${drivers.join(", ")}.`);
      continue;
    }
    const accepted = EFFORTS[driver];
    if (!accepted) continue; // mock, in-session
    const own = policy?.roles?.[role]?.model;
    // A model for every role may skip a tool. One for this very role is a contradiction
    for (const [model, where] of [[run.model?.roles?.[role], "--model"], [typeof own === "string" ? own : undefined, `model_policy.roles.${role}`]] as const) {
      if (model && !driverCanRun(driver, model)) {
        problems.push(`${where}: '${role}' runs on ${driver}, which cannot run '${model}'. Choose another model, or set the tool too: roles.${role}.driver.`);
      }
    }
    const { model, modelFrom, effort, effortFrom } = resolveRoleModel(project, role, driver, run);
    const meant = misspelledFamily(model);
    if (meant) problems.push(`${modelFrom}: there is no model '${model}'. Did you mean '${meant}'?`);
    if (effort !== OWN_EFFORT && accepted.length > 0 && !accepted.includes(effort)) {
      problems.push(`${effortFrom}: ${driver} does not know the effort '${effort}'.${suggest(effort, accepted)} It accepts: ${accepted.join(", ")}.`);
    }
  }
  return [...new Set(problems)];
}
