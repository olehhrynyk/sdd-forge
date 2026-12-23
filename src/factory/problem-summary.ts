import path from "node:path";
import configSchema from "../../schemas/config.schema.json";
import { asObject, entriesOf, type Obj, readTables } from "../data-product/contract.ts";
import { PRODUCT_FILE, readProjectProduct } from "../data-product/project.ts";
import { frameworkBuild } from "../framework.ts";
import { isKnownModel } from "../latest-models.ts";
import { FACTORY_ROLES, resolveRoleDriver, resolveRoleModel } from "../models.ts";
import { DOMAIN_PACKS } from "../onboard.ts";
import type { FactoryDriverId, LoadedProject } from "../types.ts";
import { INCIDENTS_LEDGER_REL_PATH, readIncidents } from "./incidents.ts";
import { type ProblemCode, PROBLEMS, type Stage } from "./problems.ts";
import { readRunLedger } from "./reliability.ts";
import { standingOutcomes } from "./trust-ledger.ts";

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
  contracts: { version: string; count: number }[];
  tables: number;
  columns: number;
  rules: { type: string; count: number }[];
}

const DAY = 24 * 60 * 60_000;

export function summarizeProblems(rootDir: string, project: LoadedProject, options: { days?: number; now?: number } = {}): ProblemSummary {
  const days = options.days ?? 30;
  const now = options.now ?? Date.now();
  const isIn = (time: string, end: number) => Date.parse(time) > end - days * DAY && Date.parse(time) <= end;

  const incidents = readIncidents(rootDir);
  const recent = incidents.filter((i) => isIn(i.timestamp, now));
  const earlier = incidents.filter((i) => isIn(i.timestamp, now - days * DAY));
  const runsOf = (list: typeof incidents) => new Set(list.map((i) => i.run_id)).size;
  const problems = [...Map.groupBy(recent, (i) => i.code)].map(([code, list]) => ({
    code,
    count: runsOf(list),
    before: runsOf(earlier.filter((i) => i.code === code)),
    stages: [...Map.groupBy(list.filter((i) => i.stage), (i) => i.stage as Stage)].map(([stage, of]) => ({ stage, count: runsOf(of) })).sort((a, b) => b.count - a.count),
    last: list.map((i) => i.timestamp).sort().at(-1)!,
  }));

  const version = frameworkBuild();
  const outcomes = standingOutcomes(rootDir);
  const merged = new Set(outcomes.filter((o) => o.outcome === "merged" && isIn(o.timestamp, now)).map((o) => o.commit_sha ?? `${o.initiative_id} ${o.pr_id}`));
  const undone = new Set(outcomes.filter((o) => o.outcome === "reverted").map((o) => o.commit_sha ?? `${o.initiative_id} ${o.pr_id}`));
  return {
    version,
    days,
    runs: readRunLedger(rootDir).filter((r) => r.status !== "NO_CHANGE" && isIn(r.timestamp, now)).length,
    merges: merged.size,
    mergesUndone: [...merged].filter((m) => undone.has(m)).length,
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
    const { asked, effort } = resolveRoleModel(project, role, driver, { ignoreEnv: true });
    const own = [isKnownModel(asked) ? asked : "a model of your own", ["low", "medium", "high", "xhigh", "max", "session"].includes(effort) ? `${effort} effort` : "an effort of your own"];
    return [isOneOf(driver, factorySchema.driver) ? driver : "a tool of your own", ...(driver === "mock" ? [] : own)].join(", ");
  });
  return [...byTool].map(([tool, roles]) => ({ with: tool, roles: [...roles] }));
}

// --- Settings ---------------------------------------------------------------------------------

interface Schema {
  type?: string | string[];
  enum?: unknown[];
  default?: unknown;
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
  if ((schema.type === "integer" || schema.type === "number") && typeof value === "number") return String(value);
  if (schema.type === "array" && schema.items && Array.isArray(value) && value.length > 0) {
    const values = value.map((v) => safeValue(v, schema.items!));
    return values.every((v) => v !== undefined) ? values.join(", ") : undefined;
  }
  return undefined;
}

/** Worth telling whatever they are. */
const ALWAYS = new Set(["governance.profile", "stack.runtimes", "factory.preset", "factory.autonomy_rung", "factory.review_every_phase", "factory.qa_mode", "factory.vcs.provider"]);
/** What \`sdd onboard\` writes although it is not the built-in value, or what follows from the packs. */
const USUAL: Record<string, string[]> = {
  "project.issue_tracker.kind": ["local"],
  "governance.doubt_driven.enabled": ["yes"],
  "governance.doubt_driven.max_cycles": ["3"],
  "governance.token_budget.amendment_max": ["45000"],
  "governance.token_budget.partial_rerun_max": ["110000"],
  "governance.token_budget.full_rerun_max": ["270000"],
  "adapters.spec_engine.id": ["openspec"],
  "adapters.spec_engine.sync_mode": ["canonical-primary"],
  "stack.spec_engines": ["openspec"],
  "stack.factory": ["headless"],
  "quality_checks.etl.enabled": ["yes", "no"],
  "quality_checks.ai.enabled": ["yes", "no"],
};
/** Told with the agents. */
const TOOLS = new Set(["factory.driver", "factory.verifier_fallback_driver"]);

export function describeSettings(config: LoadedProject["config"]): ProblemSummary["settings"] {
  const found: ProblemSummary["settings"] = [];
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
    if (shown === undefined || TOOLS.has(name)) return;
    if (ALWAYS.has(name) || (value !== schema.default && !USUAL[name]?.includes(shown))) found.push({ name, value: shown });
  };
  walk(config, configSchema as Schema, "");
  const packs = (config.domain_packs ?? []).filter((p) => p.enabled !== false).map((p) => p.id);
  const known = packs.filter((id) => DOMAIN_PACKS.includes(id as never));
  const own = packs.length - known.length;
  return [{ name: "domain_packs", value: [...known, ...(own > 0 ? [`${own} of your own`] : [])].join(", ") || "none" }, ...found];
}

// --- Contracts --------------------------------------------------------------------------------

const STANDARDS: Record<string, string> = { "odps-bitol": "ODPS (Bitol)", "odps-odpi": "ODPS (ODPI)" };
const RULE_TYPES = ["library", "sql", "text", "custom"];
const versionOf = (value: unknown): string => /^v?(\d+(?:\.\d+){1,2})$/.exec(String(value))?.[1] ?? "of an unknown version";

function countContracts(rootDir: string): ContractCounts | undefined {
  const found = readProjectProduct(path.join(rootDir, PRODUCT_FILE));
  if (!found) return undefined;
  const count = <T>(items: T[], name: (item: T) => string) => [...Map.groupBy(items, name)].map(([key, list]) => ({ key, count: list.length }));
  const tables = found.contracts.flatMap(({ doc }) => readTables(doc as Obj));
  const holders = [...tables, ...tables.flatMap((t) => t.columns)];
  const rules = holders.flatMap(({ raw }) => entriesOf(raw.quality).map((q) => String(q.raw.type ?? "library")));
  return {
    product: `${STANDARDS[found.product.standard] ?? "ODPS"} ${versionOf(found.product.specVersion)}`,
    contracts: count(found.contracts, ({ doc }) => versionOf(doc.apiVersion)).map(({ key, count: n }) => ({ version: key, count: n })),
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
    lines.push("", "Contracts:", `  1 product, ${product}`, ...contracts.map((c) => `  ${plural(c.count, "contract")}, ODCS ${c.version}`), `  ${plural(tables, "table")}, ${plural(columns, "column")}, ${plural(all, "quality rule")}${all > 0 ? ` (${rules.map((r) => `${r.type} ${r.count}`).join(", ")})` : ""}`);
  }
  lines.push("", "Nothing was sent anywhere. Names, paths, commands and other free text are left out. Read it before you pass it on.");
  return lines.join("\n");
}
