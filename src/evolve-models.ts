import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildWorkerSubprocessEnv } from "./factory/watchdog.ts";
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

export const MODEL_ENV: Partial<Record<FactoryDriverId, string[]>> = {
  "claude-cli": ["SDD_CLAUDE_MODEL"],
  "codex-cli": ["SDD_CODEX_MODEL"],
  "antigravity-cli": ["SDD_ANTIGRAVITY_MODEL"],
  openhands: ["SDD_OPENHANDS_MODEL", "LLM_MODEL"],
};

/** Used when the lookup fails. For Claude also the version from which newer ones are searched. */
const NEWEST_KNOWN: Record<string, string> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
  fable: "claude-fable-5-2",
  astra: "gpt-6.3-astra",
  sol: "gpt-6.2-sol",
  neon: "gemini-4-neon-high",
};

export interface EvolveSettings {
  drivers: Partial<Record<FactoryDriverId, ModelSetting>>;
  timeoutMs: number;
}

export interface EvolveModel extends ModelSetting {
  /** Where the model came from, for people. */
  source: string;
  /** Set when a lookup was incomplete, so an older model may be in use. */
  warning?: string;
}

/** Runs a CLI and returns its output. Tests replace it. */
export type RunCli = (args: string[]) => Promise<{ stdout: string; stderr: string }>;

const runCli: RunCli = async (args) => {
  try {
    const proc = Bun.spawn(args, {
      cwd: os.tmpdir(), // away from any project's instructions
      env: buildWorkerSubprocessEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { stdout, stderr };
  } catch (err) {
    return { stdout: "", stderr: err instanceof Error ? err.message : String(err) };
  }
};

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

  const file = path.join(frameworkRoot, EVOLVE_CONFIG_PATH);
  if (fs.existsSync(file)) {
    const cfg = (Bun.YAML.parse(fs.readFileSync(file, "utf8")) ?? {}) as {
      models?: Record<string, Partial<ModelSetting>>;
      timeout_minutes?: number;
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
  return { drivers, timeoutMs };
}

interface ParsedModel {
  id: string;
  family: string;
  version: number[];
  effort?: string;
}

/**
 * `claude-opus-5-6`, `gpt-6.3-astra`, `gemini-4-neon-high` -> family, version and effort.
 * Null for names with extra words (`gemini-pro-orchestrator-neon`): those are variants, not the family's main model.
 */
export function parseModelId(id: string): ParsedModel | null {
  const parts = id.toLowerCase().split("-").slice(1);
  const effort = EFFORTS.includes(parts.at(-1) ?? "") ? parts.pop() : undefined;
  if (/^\d{8}$/.test(parts.at(-1) ?? "")) parts.pop(); // release date
  const isNumber = (part: string) => /^\d+(\.\d+)?$/.test(part);
  const words = parts.filter((part) => !isNumber(part));
  if (words.length !== 1) return null;
  return { id, family: words[0], version: parts.filter(isNumber).flatMap((part) => part.split(".").map(Number)), effort };
}

function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Antigravity lists one entry per effort. When the newest version lacks the wanted one, take the closest below it. */
export function newestInList(ids: string[], family: string, effort: string): string | null {
  const models = ids.map(parseModelId).filter((m): m is ParsedModel => m?.family === family);
  if (models.length === 0) return null;
  const newest = models.map((m) => m.version).sort(compareVersions).at(-1)!;
  const wanted = EFFORTS.indexOf(effort);
  const distance = (m: ParsedModel) => {
    if (!m.effort) return 0;
    const below = wanted - EFFORTS.indexOf(m.effort);
    return below >= 0 ? below : EFFORTS.length - below;
  };
  return models
    .filter((m) => compareVersions(m.version, newest) === 0)
    .sort((a, b) => distance(a) - distance(b))[0].id;
}

const cliCommand = (envName: string, fallback: string) => (process.env[envName]?.trim() || fallback).split(/\s+/);

async function listCodexModels(run: RunCli): Promise<string[]> {
  const { stdout } = await run([...cliCommand("SDD_CODEX_BIN", "codex"), "debug", "models"]);
  try {
    const { models } = JSON.parse(stdout) as { models: Array<{ slug: string; visibility?: string }> };
    return models.filter((m) => m.visibility !== "hide").map((m) => m.slug);
  } catch {
    return [];
  }
}

async function listAntigravityModels(run: RunCli): Promise<string[]> {
  const { stdout } = await run([...cliCommand("SDD_ANTIGRAVITY_BIN", "agy"), "models"]);
  return stdout
    .split("\n")
    .map((line) => line.split("\t")[0].trim())
    .filter((id) => id.startsWith("gemini-"));
}

/** Asks for a one-word answer: a fraction of a cent when the model exists, free when it does not. */
async function claudeModelExists(model: string, run: RunCli): Promise<"yes" | "no" | "unclear"> {
  const { stdout } = await run([
    ...cliCommand("SDD_CLAUDE_BIN", "claude"),
    "-p", "Reply with the single word ok.",
    "--model", model,
    "--effort", "low",
    "--system-prompt", "Reply with one word.",
    "--tools", "",
    "--setting-sources", "",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--output-format", "json",
  ]);
  try {
    const answer = JSON.parse(stdout) as { is_error?: boolean; result?: string };
    if (!answer.is_error) return "yes";
    return /may not exist|not have access/i.test(answer.result ?? "") ? "no" : "unclear";
  } catch {
    return "unclear";
  }
}

const oneToNine = [1, 2, 3, 4, 5, 6, 7, 8, 9];

/**
 * Claude Code has no command that lists models, and its short names (`opus`) stay behind until the CLI itself is
 * updated. So try every version that could follow the newest known one. Releases skip numbers (Opus 5 -> 5.5,
 * Haiku 4.5 -> 5.5), so one missing version does not end the search.
 */
async function newestClaude(family: string, run: RunCli): Promise<{ model: string; unclear: string[] }> {
  const toId = (version: number[]) => `claude-${family}-${version.join("-")}`;
  const unclear: string[] = [];
  let newest = parseModelId(NEWEST_KNOWN[family])!.version;
  for (;;) {
    const [major, minor = 0] = newest;
    const candidates = [
      ...oneToNine.filter((n) => n > minor).map((n) => [major, n]),
      [major + 1],
      ...oneToNine.map((n) => [major + 1, n]),
    ];
    const found: number[][] = [];
    for (let i = 0; i < candidates.length; i += 5) {
      await Promise.all(
        candidates.slice(i, i + 5).map(async (version) => {
          const exists = await claudeModelExists(toId(version), run);
          if (exists === "yes") found.push(version);
          if (exists === "unclear") unclear.push(toId(version));
        }),
      );
    }
    const best = found.sort(compareVersions).at(-1);
    if (best) newest = best;
    // Everything up to the next major version was tried, so only a jump to it can hide something newer
    if (!best || best[0] === major) return { model: toId(newest), unclear };
  }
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
  const known = NEWEST_KNOWN[family];
  const run = opts.run ?? runCli;
  if (driverId === "claude-cli") {
    if (!known?.startsWith("claude-")) {
      throw new Error(`'${model}' is not a Claude family. Use latest:opus, latest:sonnet, latest:haiku or latest:fable, or an exact model name.`);
    }
    if (opts.lookUp === false) return { model: known, effort, source: `newest known ${family}` };
    const found = await newestClaude(family, run);
    return {
      model: found.model,
      effort,
      source: `newest ${family}`,
      ...(found.unclear.length > 0
        ? { warning: `Could not check ${found.unclear.length} possible newer version(s), such as ${found.unclear[0]}. Using ${found.model}.` }
        : {}),
    };
  }

  const vendor = driverId === "codex-cli" ? "gpt-" : driverId === "antigravity-cli" ? "gemini-" : null;
  if (!vendor) throw new Error(`'${model}': ${driverId} cannot list its models. Set an exact model name.`);
  const fallback = known?.startsWith(vendor) ? known : undefined;
  if (opts.lookUp === false && fallback) return { model: fallback, effort, source: `newest known ${family}` };
  const ids = vendor === "gpt-" ? await listCodexModels(run) : await listAntigravityModels(run);
  const found = newestInList(ids, family, effort);
  if (found) return { model: found, effort: parseModelId(found)?.effort ?? effort, source: `newest ${family}` };
  if (ids.length > 0) throw new Error(`'${model}': ${driverId} offers no '${family}' model. It lists: ${ids.join(", ")}.`);
  if (!fallback) throw new Error(`'${model}': could not list the models of ${driverId}. Set an exact model name.`);
  return { model: fallback, effort, source: `newest known ${family}`, warning: `Could not list the models of ${driverId}. Using ${fallback}.` };
}

export const describeEvolveModel = (driverId: string, m: EvolveModel): string =>
  `${driverId} -> ${m.model}, effort ${m.effort} (${m.source})`;
