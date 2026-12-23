import fs from "node:fs";
import path from "node:path";
import { newestKnown, newestModel, parseModelId, type RunCli } from "./latest-models.ts";
import { driverCanRun, MODEL_ENV } from "./models.ts";
import type { FactoryDriverId } from "./types.ts";

/**
 * Which model and effort each driver uses in `evolve`.
 *
 * First match wins: `--model` / `--effort`, the driver's environment variable (e.g. SDD_CODEX_MODEL),
 * `improvements/evolve.yaml`, then `DEFAULTS`. `latest:<family>` is the newest model of that family this machine
 * can use, looked up each time a command runs, so a new release needs no change here.
 */

export const EVOLVE_CONFIG_PATH = "improvements/evolve.yaml";

/** Weakest first. Every driver accepts these. */
const EFFORTS = ["low", "medium", "high", "xhigh"];

interface ModelSetting {
  model: string;
  effort: string;
}

const DEFAULTS: Partial<Record<FactoryDriverId, ModelSetting>> = {
  "claude-cli": { model: "latest:opus", effort: "xhigh" },
  "codex-cli": { model: "latest:astra", effort: "high" },
  "antigravity-cli": { model: "latest:neon", effort: "high" },
  openhands: { model: "claude-sonnet-5-5", effort: "high" },
};
/** Deep reasoning over the whole codebase takes far longer than a Factory step. */
const DEFAULT_TIMEOUT_MINUTES = 30;

export interface EvolveSettings {
  drivers: Partial<Record<FactoryDriverId, ModelSetting>>;
  timeoutMs: number;
  /** The most one arena run, or building one idea, may cost. Without it, what the estimate suggests. */
  maxCostUsd?: number;
}

export interface EvolveModel extends ModelSetting {
  /** Where the model came from, for people. */
  source: string;
  /** Set when a lookup was incomplete, so an older model may be in use. */
  warning?: string;
}

function checkEffort(effort: unknown, where: string): string {
  if (typeof effort === "string" && EFFORTS.includes(effort)) return effort;
  throw new Error(`${where}: unknown effort '${effort}'. Use one of: ${EFFORTS.join(", ")}.`);
}

function checkDriver(driver: string, where: string): FactoryDriverId {
  if (driver in DEFAULTS) return driver as FactoryDriverId;
  throw new Error(`${where}: unknown driver '${driver}'. Use one of: ${Object.keys(DEFAULTS).join(", ")}.`);
}

/** `claude-cli=xhigh,codex-cli=high` */
function parsePerDriver(raw: string, flag: string): Array<[FactoryDriverId, string]> {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((part) => {
      const eq = part.indexOf("=");
      const value = part.slice(eq + 1).trim();
      if (eq === -1 || !value) throw new Error(`${flag}: expected <driver>=<value>, for example claude-cli=${flag === "--model" ? "latest:opus" : "xhigh"}.`);
      return [checkDriver(part.slice(0, eq).trim(), flag), value];
    });
}

export function loadEvolveSettings(
  frameworkRoot: string,
  flags: { model?: string; effort?: string; timeoutSeconds?: number } = {},
): EvolveSettings {
  const drivers = structuredClone(DEFAULTS);
  let timeoutMs = DEFAULT_TIMEOUT_MINUTES * 60_000;
  let maxCostUsd: number | undefined;

  const file = path.join(frameworkRoot, EVOLVE_CONFIG_PATH);
  if (fs.existsSync(file)) {
    const cfg = (Bun.YAML.parse(fs.readFileSync(file, "utf8")) ?? {}) as {
      models?: Record<string, Partial<ModelSetting>>;
      timeout_minutes?: number;
      max_cost_usd?: number;
    };
    for (const [name, own] of Object.entries(cfg.models ?? {})) {
      const setting = drivers[checkDriver(name, EVOLVE_CONFIG_PATH)]!;
      if (own?.model) setting.model = String(own.model);
      if (own?.effort) setting.effort = checkEffort(own.effort, EVOLVE_CONFIG_PATH);
    }
    if (cfg.timeout_minutes !== undefined) {
      if (!(Number(cfg.timeout_minutes) > 0)) throw new Error(`${EVOLVE_CONFIG_PATH}: timeout_minutes must be above 0.`);
      timeoutMs = Number(cfg.timeout_minutes) * 60_000;
    }
    if (cfg.max_cost_usd !== undefined) {
      if (!(Number(cfg.max_cost_usd) > 0)) throw new Error(`${EVOLVE_CONFIG_PATH}: max_cost_usd must be above 0.`);
      maxCostUsd = Number(cfg.max_cost_usd);
    }
  }

  for (const [driver, names] of Object.entries(MODEL_ENV)) {
    const fromEnv = names.map((name) => process.env[name]?.trim()).find(Boolean);
    if (fromEnv) drivers[driver as FactoryDriverId]!.model = fromEnv;
  }

  if (flags.model) for (const [driver, model] of parsePerDriver(flags.model, "--model")) drivers[driver]!.model = model;
  if (flags.effort && !flags.effort.includes("=")) {
    const effort = checkEffort(flags.effort, "--effort");
    for (const setting of Object.values(drivers)) setting.effort = effort;
  } else if (flags.effort) {
    for (const [driver, effort] of parsePerDriver(flags.effort, "--effort")) drivers[driver]!.effort = checkEffort(effort, "--effort");
  }
  if (flags.timeoutSeconds !== undefined) timeoutMs = flags.timeoutSeconds * 1000;
  return { drivers, timeoutMs, ...(maxCostUsd ? { maxCostUsd } : {}) };
}

export async function resolveEvolveModel(
  settings: EvolveSettings,
  driverId: FactoryDriverId,
  /** `lookUp: false` never starts a CLI and uses the newest model known to this version of SDD Forge. */
  opts: { lookUp?: boolean; run?: RunCli } = {},
): Promise<EvolveModel> {
  const setting = settings.drivers[driverId];
  if (!setting) return { model: driverId, effort: "high", source: "no model needed" }; // mock, in-session
  const { model, effort } = setting;
  if (!model.startsWith("latest:")) return { model, effort, source: "set by you" };

  const family = model.slice("latest:".length).trim().toLowerCase();
  const known = newestKnown(model);
  if (opts.lookUp === false && known && driverCanRun(driverId, known)) return { model: known, effort, source: `newest known ${family}` };
  const found = await newestModel(driverId, model, effort, opts.run);
  // Antigravity has one model name per effort
  return { model: found.model, effort: parseModelId(found.model)?.effort ?? effort, source: `newest ${family}`, ...(found.warning ? { warning: found.warning } : {}) };
}

export const describeEvolveModel = (driverId: string, m: EvolveModel): string =>
  `${driverId} -> ${m.model}, effort ${m.effort} (${m.source})`;
