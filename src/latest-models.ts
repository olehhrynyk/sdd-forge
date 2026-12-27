import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWriteFileSync, locateGlobalStateDir } from "./factory/concurrency.ts";
import { buildWorkerSubprocessEnv } from "./factory/watchdog.ts";
import type { FactoryDriverId } from "./types.ts";

/** `latest:<family>`: the newest model of a family that this machine can use, so that a new release needs no new setting. */

/** Weakest first. Antigravity has one model name per effort. */
const EFFORTS = ["low", "medium", "high", "xhigh"];

/** Used when the lookup fails. For Claude also the version from which newer ones are searched. */
const NEWEST_KNOWN: Record<string, string> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
  fable: "claude-fable-5-2",
  astra: "gpt-6.3-astra",
  sol: "gpt-6.2-sol",
  terra: "gpt-6.1-terra",
  luna: "gpt-6-luna",
  neon: "gemini-4-neon-high",
  carbon: "gemini-4-carbon-high",
  helium: "gemini-helium-high",
  hydrogen: "gemini-4-hydrogen-high",
};

/** A model of a vendor, however it is written: `opus`, `claude-opus-5-5`, `latest:opus`. Not a name somebody gave their own. */
export function isKnownModel(name: string): boolean {
  if (Object.hasOwn(NEWEST_KNOWN, name.replace(/^latest:/, "")) || name === "tool-default") return true;
  const [, family = ""] =
    /^claude-([a-z]+)-\d{1,2}(?:-\d{1,2})?(?:-20\d{6})?$/.exec(name) ??
    /^gpt-\d{1,2}(?:\.\d{1,2})?-([a-z]+)$/.exec(name) ??
    /^gemini(?:-\d{1,2}(?:\.\d{1,2})?)?-([a-z]+)(?:-(?:low|medium|high|xhigh))?$/.exec(name) ??
    [];
  // `gpt-6.3-carbon` is nobody's: carbon is a family of another vendor
  return Object.hasOwn(NEWEST_KNOWN, family) && NEWEST_KNOWN[family].split("-", 1)[0] === name.split("-", 1)[0];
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

const familyOf = (model: string) => model.replace(/^latest:/, "").trim().toLowerCase();

/** The newest model this version of SDD Forge knows, without asking anyone. */
export const newestKnown = (model: string): string | undefined => NEWEST_KNOWN[familyOf(model)];

export interface NewestModel {
  model: string;
  /** Set when the lookup was incomplete, so an older model may be in use. */
  warning?: string;
}

/** Turns `latest:opus` into the exact name of the newest Opus. Throws when the tool has no such family. */
export async function newestModel(driverId: FactoryDriverId, model: string, effort: string, run: RunCli = runCli): Promise<NewestModel> {
  const family = familyOf(model);
  const known = NEWEST_KNOWN[family];
  if (driverId === "claude-cli") {
    if (!known?.startsWith("claude-")) throw new Error(`'${model}' is not a Claude family. Use latest:opus, latest:sonnet, latest:haiku or latest:fable, or an exact model name.`);
    const found = await newestClaude(family, run);
    if (found.unclear.length === 0) return { model: found.model };
    return { model: found.model, warning: `Could not check ${found.unclear.length} possible newer version(s) of ${family}, such as ${found.unclear[0]}. Using ${found.model}.` };
  }
  const vendor = driverId === "codex-cli" ? "gpt-" : driverId === "antigravity-cli" ? "gemini-" : null;
  if (!vendor) throw new Error(`'${model}': ${driverId} cannot list its models. Set an exact model name.`);
  const ids = vendor === "gpt-" ? await listCodexModels(run) : await listAntigravityModels(run);
  const found = newestInList(ids, family, effort);
  if (found) return { model: found };
  if (ids.length > 0) throw new Error(`'${model}': ${driverId} offers no '${family}' model. It lists: ${ids.join(", ")}.`);
  if (!known?.startsWith(vendor)) throw new Error(`'${model}': could not list the models of ${driverId}. Set an exact model name.`);
  return { model: known, warning: `Could not list the models of ${driverId}. Using ${known}.` };
}

const CACHE_HOURS = 24;
const cacheFile = () => path.join(locateGlobalStateDir(), "latest-models.json");
type Cache = Record<string, { model: string; at: number }>;

function readCache(): Cache {
  try {
    return JSON.parse(fs.readFileSync(cacheFile(), "utf8")) as Cache;
  } catch {
    return {};
  }
}

/** Like `newestModel`, but asks only once a day: for Claude it takes about ten seconds and a cent. */
export async function newestModelToday(driverId: FactoryDriverId, model: string, effort: string, options: { refresh?: boolean; run?: RunCli } = {}): Promise<NewestModel> {
  const key = [driverId, model, ...(driverId === "antigravity-cli" ? [effort] : [])].join(" ");
  const cached = readCache()[key];
  if (cached && !options.refresh && Date.now() - cached.at < CACHE_HOURS * 3_600_000) return { model: cached.model };
  const found = await newestModel(driverId, model, effort, options.run);
  if (!found.warning) {
    fs.mkdirSync(path.dirname(cacheFile()), { recursive: true });
    atomicWriteFileSync(cacheFile(), JSON.stringify({ ...readCache(), [key]: { model: found.model, at: Date.now() } }, null, 2));
  }
  return found;
}

/** Whether `a` is a later version than `b`. False for different families and for names that say no version. */
export function isNewerModel(a: string, b: string): boolean {
  const [one, other] = [parseModelId(a), parseModelId(b)];
  return one !== null && other !== null && one.family === other.family && compareVersions(one.version, other.version) > 0;
}

/**
 * The newest model of every family as far as this computer knows without asking anyone: what the last lookup found, or what
 * this version of SDD Forge knows when that is newer. Starts no program and makes no file.
 */
export function readCurrentDefaultModels(): Record<string, string> {
  const models = { ...NEWEST_KNOWN };
  for (const entry of Object.values(readCache() ?? {})) {
    const model: unknown = entry?.model;
    if (typeof model !== "string" || !isKnownModel(model)) continue;
    const family = parseModelId(model)?.family;
    if (family && isNewerModel(model, models[family])) models[family] = model;
  }
  return models;
}
