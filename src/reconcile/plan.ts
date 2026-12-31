/**
 * Proposes a mapping from the list of objects and the lineage, and warns about settings of a loader that
 * would damage the target. A draft approves nothing: every approval in it is missing, so a person has to
 * read it before anything counts.
 */
import { asObject } from "../data-product/contract.ts";
import { parseYaml, YamlError } from "../data-product/yaml.ts";
import { InputError } from "./files.ts";
import { isTableLike, objectKey, type Inventory, type InventoryObject } from "./inventory.ts";
import type { Lineage } from "./lineage.ts";
import { findTables, type KeyType, type Mapping, type TableMapping } from "./mapping.ts";
import { showName, type Engine } from "./names.ts";

type Plain = string | number | { [key: string]: Plain | undefined } | Plain[];

export interface DraftTable {
  from: string;
  to: string;
  key?: Array<string | { column: string; type: KeyType }>;
  load: { mode: "full" } | { mode: "delta"; changed_by: string; full_check: string };
  slices?: { by: string; size: "month" };
}

export interface ReconcilePlan {
  /** The draft of `reconcile.yaml`. */
  yaml: string;
  groups: Array<{ name: string; tables: DraftTable[]; relations: Array<{ child: string; parent: string }> }>;
  /** Tables and objects, those first that others need. */
  order: string[];
  /** What a person has to decide, because the dictionary does not say it. */
  questions: string[];
}

export interface PlanOptions {
  target: { engine: Engine; path?: string; database?: string };
  /** Only for SQLite: the file, from the folder of the mapping. */
  sourcePath?: string;
  maxParallelReads?: number;
}

const DEFAULT_PARALLEL_READS = 4;
const FULL_CHECK = "7d";
const CHANGED = /^(?:last_)?(?:updated|modified|changed)(?:_at|_on|_date|_time|_ts)?$|^last_update(?:_date)?$|^(?:update|modification|change)_(?:date|time|ts)$/i;
/** The best name first. */
const DATES = [/^order_date$/i, /_date$/i, /^created(?:_at|_on)?$/i, /_(?:day|dt)$/i];

const isDate = (type: string, engine: Engine) => (engine === "sqlite" ? /DATE|TIME|TEXT|CHAR/i.test(type) : /^(?:DATE|TIMESTAMP)/i.test(type));

/** How both databases write the value for the checksum of the keys. */
function keyType(type: string, engine: Engine): KeyType {
  if (engine === "sqlite") return "text";
  if (/^(?:N?CHAR\b|character\((?!.*varying))/i.test(type)) return "char";
  // DATE has a time of day in Oracle, and nowhere else.
  if (/^DATE$/i.test(type) && engine !== "oracle") return "date";
  return /^(?:DATE|TIMESTAMP)/i.test(type) ? "timestamp" : "text";
}

const isPlain = (text: string): boolean => /^[A-Za-z_][A-Za-z0-9_.$ -]*$/.test(text) && !/\s$|\s#|^(?:true|false|null|yes|no|on|off|y|n)$/i.test(text);
const scalar = (value: string | number): string => (typeof value === "number" || isPlain(value) ? String(value) : JSON.stringify(value));

/** One line for a small value, as a person would write it. */
function flow(value: Plain): string {
  if (Array.isArray(value)) return `[${value.map(flow).join(", ")}]`;
  if (typeof value !== "object") return typeof value === "string" && /[,[\]{}:]/.test(value) ? JSON.stringify(value) : scalar(value);
  return `{${Object.entries(value).flatMap(([k, v]) => (v === undefined ? [] : [`${k}: ${flow(v)}`])).join(", ")}}`;
}

const slug = (text: string): string => text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "group";

/** A key that holds: the primary key, or a unique one without empty values. */
function keyOf(object: InventoryObject): string[] | undefined {
  const neverEmpty = (columns: string[]) => columns.every((c) => object.columns.some((x) => x.name === c && !x.nullable));
  return object.primaryKey ?? object.uniqueKeys.filter(neverEmpty).sort((a, b) => a.length - b.length || (a.join() < b.join() ? -1 : 1))[0];
}

export function buildReconcilePlan(inventory: Inventory, lineage: Lineage, options: PlanOptions): ReconcilePlan {
  const { engine, schemas } = inventory;
  const key = (name: string[]) => objectKey(name, engine, schemas, inventory.database);
  const show = (name: string[]) => showName(name, engine);
  const questions: string[] = [];
  const objects = new Map(inventory.objects.filter((o) => isTableLike(o.kind)).map((o) => [show(o.name), o]));
  const used = new Set<string>();
  const nameGroup = (table: InventoryObject): string => {
    const base = slug(table.name.at(-1)!);
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base}-${n}`;
    used.add(name);
    return name;
  };

  const groups = lineage.suggestedGroups.flatMap((names): ReconcilePlan["groups"] => {
    const members = names.flatMap((n) => objects.get(n) ?? []);
    if (members.length === 0) return [];
    const byKey = new Map(members.map((m) => [key(m.name), m]));
    const relations: Array<{ child: string; parent: string }> = [];
    const tables = members.map((object): DraftTable => {
      const label = show(object.name);
      const column = (name: string) => object.columns.find((c) => c.name === name);
      const own = keyOf(object);
      if (!own) questions.push(`${label} has no key in the dictionary. Which columns identify a row? Without them, a report can say that rows differ, but not where.`);
      const changed = object.columns.find((c) => CHANGED.test(c.name) && isDate(c.type, engine));
      const date = DATES.map((d) => object.columns.find((c) => d.test(c.name) && c !== changed && isDate(c.type, engine))).find((c) => c);
      if (object.dynamicSql) questions.push(`${label} uses dynamic SQL. What does it read?`);
      const isDelta = own !== undefined && changed !== undefined && object.kind === "table";
      if (isDelta) questions.push(`${label}: does every update and every deletion change ${show([changed.name])}? If not, a full load is safer.`);
      for (const f of object.foreignKeys) {
        const parent = byKey.get(key(f.parent));
        const what = `The foreign key of ${label} (${f.columns.join(", ")})`;
        if (!parent) questions.push(`${what} refers to ${show(f.parent)}, which is not in the list.`);
        else if (f.columns.length > 1) questions.push(`${what} has several columns, and a relationship compares one. Compare it as a figure.`);
        else if (f.parentColumns[0]) relations.push({ child: show([...object.name, f.columns[0]!]), parent: show([...parent.name, f.parentColumns[0]]) });
      }
      return {
        from: label,
        to: label,
        ...(own
          ? {
              key: own.map((c) => {
                const type = keyType(column(c)?.type ?? "", engine);
                return type === "text" ? show([c]) : { column: show([c]), type };
              }),
            }
          : {}),
        load: isDelta ? { mode: "delta", changed_by: show([changed.name]), full_check: FULL_CHECK } : { mode: "full" },
        ...(date ? { slices: { by: show([date.name]), size: "month" as const } } : {}),
      };
    });
    return [{ name: nameGroup(members[0]!), tables, relations: relations.filter((r, i) => relations.findIndex((o) => o.child === r.child && o.parent === r.parent) === i) }];
  });
  if (groups.length === 0) throw new InputError("The list has no table and no view, so there is nothing to plan.");

  const others = inventory.objects.filter((o) => !isTableLike(o.kind)).sort((a, b) => (show(a.name) < show(b.name) ? -1 : show(a.name) > show(b.name) ? 1 : a.kind < b.kind ? -1 : 1));
  for (const o of others) if (o.dynamicSql) questions.push(`${show(o.name)} (${o.kind}) uses dynamic SQL. What does it read and write?`);
  for (const cycle of lineage.cycles) questions.push(`${cycle.join(", ")} need each other. In which order are they loaded?`);
  for (const hole of lineage.holes) questions.push(`${hole.object}: ${hole.because}`);

  const { target } = options;
  const lines = [
    "# A draft. Read every line, and change what is wrong: the names in the target, keys, slices, and full or delta.",
    "# Nothing is approved in it. An exception counts only when a person adds 'approved_by'.",
    'version: "1.0.0"',
    `source: ${flow({ engine, path: options.sourcePath, database: inventory.database === undefined ? undefined : show([inventory.database]), schemas: schemas.length > 0 ? schemas.map((s) => show([s])) : undefined })}`,
    `target: ${flow({ engine: target.engine, path: target.path, database: target.database })}`,
    `max_parallel_reads: ${options.maxParallelReads ?? DEFAULT_PARALLEL_READS}   # For the loader and the comparison together. Ask who runs the source`,
    "groups:",
    ...groups.flatMap((g) => [
      `  - name: ${g.name}`,
      "    tables:",
      ...g.tables.flatMap((t) => [
        `      - from: ${scalar(t.from)}`,
        `        to: ${scalar(t.to)}`,
        ...(t.key ? [`        key: ${flow(t.key)}`] : []),
        `        load: ${flow(t.load)}`,
        ...(t.slices ? [`        slices: ${flow(t.slices)}`] : []),
      ]),
      ...(g.relations.length > 0 ? ["    relations:", ...g.relations.map((r) => `      - ${flow(r)}`)] : []),
    ]),
    ...(others.length > 0
      ? ["manual_checks:   # Nobody has checked these yet. Without 'approved_by' they stay open", ...others.map((o) => `  - ${flow({ object: show(o.name), kind: o.kind, because: "Not checked yet" })}`)]
      : []),
  ];
  return { yaml: `${lines.join("\n")}\n`, groups, order: lineage.migrationOrder, questions: [...new Set(questions)] };
}

// ---------------------------------------------------------------------------------------------------
// The settings of the loader

export interface LoaderFinding {
  level: "error" | "warning";
  rule: "adds-rows-again" | "empties-target" | "duplicates-changes" | "keeps-deleted-rows" | "too-many-reads" | "unknown-mode" | "not-loaded" | "not-in-mapping";
  table?: string;
  message: string;
}

const MODES = ["none", "full-replace", "watermark"];

export function readLoaderConfig(content: string, what: string): unknown {
  try {
    return parseYaml(content).value;
  } catch (err) {
    if (err instanceof YamlError) throw new InputError(`${what}:${err.position.line}: ${err.message}`);
    throw err;
  }
}

/**
 * Looks at what a second run of the loader would do. The settings are those of Snowflake's loader: `mode`,
 * `trackModifications` and `trackDeletions`, for everything or for each entry of `tables`.
 */
export function validateLoaderConfig(loaderConfig: unknown, mapping: Mapping): LoaderFinding[] {
  const config = asObject(loaderConfig);
  if (Object.keys(config).length === 0) throw new InputError("The configuration of the loader is empty.");
  const findings: LoaderFinding[] = [];
  const entries = config.tables === undefined ? [{}] : config.tables;
  if (!Array.isArray(entries)) throw new InputError("'tables' in the configuration of the loader has to be a list.");
  const loaded = new Set<TableMapping>();

  for (const [i, raw] of entries.entries()) {
    const entry = { ...config, ...asObject(raw) };
    const name = config.tables === undefined ? undefined : [entry.table, entry.source, entry.from].find((n): n is string => typeof n === "string");
    if (config.tables !== undefined && name === undefined) throw new InputError(`Entry ${i + 1} of 'tables' in the configuration of the loader does not name its 'table'.`);
    const add = (level: LoaderFinding["level"], rule: LoaderFinding["rule"], message: string) => findings.push({ level, rule, ...(name === undefined ? {} : { table: name }), message });
    if (name !== undefined) {
      let meant: TableMapping[] = [];
      try {
        meant = findTables(mapping, name);
      } catch {
        // Not a name, so not in the mapping.
      }
      for (const t of meant) loaded.add(t);
      if (meant.length === 0) add("warning", "not-in-mapping", "The mapping does not name it, so nobody compares what is loaded.");
    }
    // The default of the loader is the one that adds rows again.
    const mode = entry.mode ?? "none";
    if (mode === "none") add("error", "adds-rows-again", `The mode ${entry.mode === undefined ? "is not set, and the default 'none'" : "'none'"} adds every row again on a second run.`);
    else if (mode === "full-replace") add("warning", "empties-target", "The mode 'full-replace' empties the target first. Until the load is finished, or when it fails, rows are missing.");
    else if (mode === "watermark") {
      if (entry.trackModifications !== true) add("warning", "duplicates-changes", "The mode 'watermark' without 'trackModifications: true' adds a changed row a second time.");
      if (entry.trackDeletions !== true) add("warning", "keeps-deleted-rows", "The mode 'watermark' without 'trackDeletions: true' keeps rows that were deleted in the source.");
    } else add("error", "unknown-mode", `This mode is not known. It can be ${MODES.join(", ")}.`);
  }
  if (config.tables !== undefined) for (const t of mapping.groups.flatMap((g) => g.tables)) if (!loaded.has(t)) findings.push({ level: "warning", rule: "not-loaded", table: t.label, message: "The mapping names it, and the loader does not load it." });

  const reads = [config.maxParallelReads, config.max_parallel_reads, config.concurrency, ...entries.flatMap((e) => [asObject(e).maxParallelReads, asObject(e).concurrency])].filter((n): n is number => typeof n === "number");
  const most = Math.max(0, ...reads);
  if (mapping.maxParallelReads !== undefined && most > mapping.maxParallelReads) {
    findings.push({ level: "warning", rule: "too-many-reads", message: `The loader may read ${most} times at once, and the mapping allows ${mapping.maxParallelReads} (max_parallel_reads), for the loader and the comparison together. That can overload the source. We cannot enforce the limit on another loader.` });
  }
  return findings;
}
