import path from "node:path";
import configSchema from "../../schemas/config.schema.json";
import { asObject, entriesOf, type Obj, readTables } from "../data-product/contract.ts";
import { isProduct } from "../data-product/check.ts";
import { PRODUCT_FILE, readProjectProduct } from "../data-product/project.ts";
import { recognise } from "../data-product/standards.ts";
import { frameworkBuild, isOurBuild } from "../framework.ts";
import { isKnownModel } from "../latest-models.ts";
import { effortToTell, FACTORY_ROLES, resolveRoleDriver, resolveRoleModel } from "../models.ts";
import { DOMAIN_PACKS } from "../onboard.ts";
import { isListedModel } from "../spend/usage.ts";
import type { FactoryDriverId, LoadedProject } from "../types.ts";
import { INCIDENTS_LEDGER_REL_PATH, readIncidents } from "./incidents.ts";
import { type ProblemCode, PROBLEMS, type Stage } from "./problems.ts";
import { timeLimits } from "./presets.ts";
import { readRunLedger } from "./reliability.ts";
import { countMerges, standingOutcomes } from "./trust-ledger.ts";

/**
 * What went wrong lately, in a form a person may pass on although the project is private: codes, counts, stages, versions
 * and settings. A value gets in only when it is on a list of ours or a number. What a person wrote freely never does.
 */
export interface ProblemSummary {
  version: string;
  days: number;
  /** Runs that worked on something. */
  runs: number;
  merges: number;
  mergesUndone: number;
  problems: ProblemCount[];
  /** Records of other versions in this time, by version. */
  otherVersions: { version: string; records: number }[];
  agents: { with: string; roles: string[] }[];
  settings: { name: string; value: string }[];
  contracts?: ContractCounts;
}

export interface ProblemCount {
  code: ProblemCode;
  /** In how many runs. What happened outside a run counts by itself. */
  count: number;
  /** The same number for the time before, just as long. */
  before: number;
  stages: { stage: Stage; count: number }[];
  last: string;
}

interface ContractCounts {
  product: string;
  contracts: { standard: string; count: number }[];
  tables: number;
  columns: number;
  rules: { type: string; count: number }[];
}

const DAY = 24 * 60 * 60_000;
export const USUAL_DAYS = 30;
/** Whether something happened in the `days` before `end`. */
export const isInPeriod = (time: string, days: number, end: number): boolean => Date.parse(time) > end - days * DAY && Date.parse(time) <= end;

export function summarizeProblems(rootDir: string, project: LoadedProject, options: { days?: number; now?: number } = {}): ProblemSummary {
  const days = options.days ?? USUAL_DAYS;
  const now = options.now ?? Date.now();
  const isRecent = (time: string) => isInPeriod(time, days, now);

  const incidents = readIncidents(rootDir);
  const recent = incidents.filter((i) => isRecent(i.timestamp));
  const earlier = incidents.filter((i) => isInPeriod(i.timestamp, days, now - days * DAY));
  const runsOf = (list: typeof incidents) => new Set(list.map((i) => i.run_id)).size;
  const problems = [...Map.groupBy(recent, (i) => i.code)].map(([code, list]) => ({
    code,
    count: runsOf(list),
    before: runsOf(earlier.filter((i) => i.code === code)),
    stages: [...Map.groupBy(list.filter((i) => i.stage), (i) => i.stage as Stage)].map(([stage, of]) => ({ stage, count: runsOf(of) })).sort((a, b) => b.count - a.count),
    // Written anew: a date can have a comment in it
    last: new Date(Math.max(...list.map((i) => Date.parse(i.timestamp)))).toISOString(),
  }));

  const build = frameworkBuild();
  const version = isOurBuild(build) ? build : "of your own";
  const { merges, undone } = countMerges(standingOutcomes(rootDir), isRecent);
  // A run that was interrupted or ended by an error is only in the incidents. Other events have ids of another form
  const runs = new Set(recent.filter((i) => i.run_id.startsWith("factory-")).map((i) => i.run_id));
  for (const r of readRunLedger(rootDir)) if (r.status !== "NO_CHANGE" && isRecent(r.timestamp)) runs.add(r.runId);
  return {
    version,
    days,
    runs: runs.size,
    merges,
    mergesUndone: undone,
    problems: problems.sort((a, b) => b.count - a.count || a.code.localeCompare(b.code)),
    otherVersions: [...Map.groupBy(recent, (i) => i.version ?? "older")].filter(([v]) => v !== version).map(([v, list]) => ({ version: v, records: list.length })),
    agents: describeAgents(project),
    settings: describeSettings(project.config),
    contracts: countContracts(rootDir),
  };
}

// --- Agents -----------------------------------------------------------------------------------

function describeAgents(project: LoadedProject): ProblemSummary["agents"] {
  const main: FactoryDriverId = project.config.factory?.driver ?? "mock";
  const byTool = Map.groupBy(FACTORY_ROLES, (role) => {
    const driver = resolveRoleDriver(project, role, main);
    const { asked, effort } = resolveRoleModel(project, role, driver);
    const model = isKnownModel(asked) || isListedModel(asked) ? asked : "a model of your own";
    // These two run no model
    const own = driver === "mock" || driver === "in-session" ? [] : [model, effortToTell(driver, asked, effort)].filter((v) => v !== undefined);
    return [isOneOf(driver, factorySchema.driver) ? driver : "a tool of your own", ...own].join(", ");
  });
  return [...byTool].map(([tool, roles]) => ({ with: tool, roles: [...roles] }));
}

// --- Settings ---------------------------------------------------------------------------------

interface Schema {
  type?: string | string[];
  enum?: unknown[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  properties?: Record<string, Schema>;
  items?: Schema;
  oneOf?: Schema[];
}
const factorySchema = (configSchema as Schema).properties!.factory.properties!;
const isOneOf = (value: unknown, schema: Schema): boolean => (schema.enum ?? []).includes(value);

/** What the schema calls a number, yes or no, or a choice from a list. Undefined for free text, also when it is new there. */
function safeValue(value: unknown, schema: Schema): string | undefined {
  if (schema.enum) return isOneOf(value, schema) ? String(value) : undefined;
  if (schema.oneOf) return schema.oneOf.map((s) => safeValue(value, s)).find((v) => v !== undefined);
  if (schema.type === "boolean" && typeof value === "boolean") return value ? "yes" : "no";
  if ((schema.type === "integer" || schema.type === "number") && typeof value === "number") {
    // No setting needs more digits. A phone number does
    return value >= (schema.minimum ?? 0) && value <= (schema.maximum ?? 999_999_999) && String(value).length <= 10 ? String(value) : undefined;
  }
  if (schema.type === "array" && schema.items && Array.isArray(value) && value.length > 0) {
    const values = value.map((v) => safeValue(v, schema.items!));
    return values.every((v) => v !== undefined) ? values.join(", ") : undefined;
  }
  return undefined;
}

/** Worth telling whatever they are. */
const ALWAYS = new Set(["governance.profile", "stack.runtimes", "factory.preset", "factory.autonomy_rung", "factory.review_every_phase", "factory.qa_mode", "factory.vcs.provider"]);
/** What `sdd onboard` writes although it is not the built-in value. */
const USUAL: Record<string, string> = {
  "project.issue_tracker.kind": "local",
  "governance.doubt_driven.enabled": "yes",
  "governance.doubt_driven.max_cycles": "3",
  "governance.token_budget.amendment_max": "45000",
  "governance.token_budget.partial_rerun_max": "110000",
  "governance.token_budget.full_rerun_max": "270000",
  "adapters.spec_engine.id": "openspec",
  "adapters.spec_engine.sync_mode": "canonical-primary",
  "stack.spec_engines": "openspec",
  "stack.factory": "headless",
};

export function describeSettings(config: LoadedProject["config"]): ProblemSummary["settings"] {
  const found: ProblemSummary["settings"] = [];
  const packs = (config.domain_packs ?? []).filter((p) => p.enabled !== false).map((p) => p.id);
  const has = (...ids: string[]) => (ids.some((id) => packs.includes(id)) ? "yes" : "no");
  const time = timeLimits({ preset: config.factory?.preset });
  const usual: Record<string, string | undefined> = {
    ...USUAL,
    "quality_checks.etl.enabled": has("data-engineering", "open-data-product"),
    "quality_checks.ai.enabled": has("ai-data-product"),
    "factory.verifier_fallback_driver": config.factory?.driver,
    "factory.budgets.per_worker_timeout_ms": String(time.agentMs),
    "factory.budgets.max_wall_minutes": String(time.runMs / 60_000),
  };
  const walk = (value: unknown, schema: Schema, name: string) => {
    if (schema.properties) {
      const holder = asObject(value);
      for (const [key, inner] of Object.entries(schema.properties)) {
        // What is switched off has no other settings worth telling
        if (key in holder && (holder.enabled !== false || key === "enabled")) walk(holder[key], inner, name ? `${name}.${key}` : key);
      }
      return;
    }
    const shown = safeValue(value, schema);
    if (shown === undefined || name === "factory.driver") return; // The tools are told with the agents
    if (ALWAYS.has(name) || (value !== schema.default && usual[name] !== shown)) found.push({ name, value: shown });
  };
  walk(config, configSchema as Schema, "");
  const known = packs.filter((id) => DOMAIN_PACKS.includes(id as never));
  const own = packs.length - known.length;
  return [{ name: "domain_packs", value: [...known, ...(own > 0 ? [`${own} of your own`] : [])].join(", ") || "none" }, ...found];
}

// --- Contracts --------------------------------------------------------------------------------

const RULE_TYPES = ["library", "sql", "text", "custom"];
/** Such as `ODCS v3.1.0`, for the versions we have a schema of. */
function standardOf(doc: unknown): string {
  const found = recognise(doc);
  return found?.validator ? found.label : "a standard or version we do not know";
}

function countContracts(rootDir: string): ContractCounts | undefined {
  const found = readProjectProduct(path.join(rootDir, PRODUCT_FILE));
  if (!found) return undefined;
  const count = <T>(items: T[], name: (item: T) => string) => [...Map.groupBy(items, name)].map(([key, list]) => ({ key, count: list.length }));
  const tables = found.contracts.flatMap(({ doc }) => readTables(doc as Obj));
  const holders = [...tables, ...tables.flatMap((t) => t.columns)];
  const rules = holders.flatMap(({ raw }) => entriesOf(raw.quality).map((q) => String(q.raw.type ?? "library")));
  return {
    product: standardOf(found.check.documents.find((d) => isProduct(d) && !d.foreign)?.doc),
    contracts: count(found.contracts, ({ doc }) => standardOf(doc)).map(({ key, count: n }) => ({ standard: key, count: n })),
    tables: tables.length,
    columns: tables.reduce((sum, t) => sum + t.columns.length, 0),
    rules: count(rules, (type) => (RULE_TYPES.includes(type) ? type : "other")).map(({ key, count: n }) => ({ type: key, count: n })),
  };
}

// --- Text -------------------------------------------------------------------------------------

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export function renderProblemSummary(s: ProblemSummary): string {
  const table = (rows: [string, string][]) => {
    const width = Math.max(...rows.map(([left]) => left.length));
    return rows.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`);
  };
  const held = s.merges - s.mergesUndone;
  const lines = [
    `SDD Forge ${s.version}`,
    `Last ${plural(s.days, "day")}: ${plural(s.runs, "run")}, ${plural(s.merges, "merge")}${s.merges > 0 ? ` (${held} still there, ${s.mergesUndone} undone)` : ""}`,
    "",
  ];
  if (s.problems.length === 0) lines.push("Nothing went wrong that was recorded.");
  else {
    lines.push("What went wrong, and in how many runs:");
    for (const p of s.problems) {
      const stages = p.stages.length > 0 ? `  in ${p.stages.map(({ stage, count }) => `${stage} ${count}`).join(", ")}` : "";
      lines.push(`  ${String(p.count).padStart(3)}  ${p.code}${stages}  (${p.before} in the ${plural(s.days, "day")} before)`, `       ${PROBLEMS[p.code]}`);
    }
  }
  if (s.problems.length > 0) lines.push("", `For yourself: what exactly happened is in ${INCIDENTS_LEDGER_REL_PATH}. Do not pass that file on, it can name files and tables.`);
  if (s.otherVersions.length > 0) lines.push("", `Some of it was recorded by other versions: ${s.otherVersions.map((v) => `${v.version} (${plural(v.records, "record")})`).join(", ")}`);
  lines.push("", "Agents:", ...table(s.agents.map((a) => [a.with, a.roles.length === FACTORY_ROLES.length ? "all roles" : a.roles.join(", ")])));
  lines.push("", "Settings (the others are as usual):", ...table(s.settings.map(({ name, value }) => [name, value])));
  if (s.contracts) {
    const { product, contracts, tables, columns, rules } = s.contracts;
    const all = rules.reduce((sum, r) => sum + r.count, 0);
    lines.push("", "Contracts:", `  1 product, ${product}`, ...contracts.map((c) => `  ${plural(c.count, "contract")}, ${c.standard}`), `  ${plural(tables, "table")}, ${plural(columns, "column")}, ${plural(all, "quality rule")}${all > 0 ? ` (${rules.map((r) => `${r.type} ${r.count}`).join(", ")})` : ""}`);
  }
  lines.push("", "Nothing was sent anywhere. Names, paths, commands and other free text are left out. Read it before you pass it on.");
  return lines.join("\n");
}
