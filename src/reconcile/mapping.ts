/**
 * Reads `reconcile.yaml`: which table belongs to which, how deep they are compared, and what is approved.
 *
 * What cannot be understood stops the run with the line in the file. A typo must not leave a table out,
 * or approve a difference that nobody meant.
 */
import crypto from "node:crypto";
import path from "node:path";
import mappingSchema from "../../schemas/reconcile.schema.json";
import { formatPath } from "../data-product/check.ts";
import { SchemaValidator, type Path } from "../data-product/json-schema.ts";
import { parseYaml, YamlError } from "../data-product/yaml.ts";
import { canBeApproved } from "./changes.ts";
import { LinkError, readInputFile } from "./files.ts";
import { readDuration } from "./moments.ts";
import { carryName, nameKey, parseName, plainKey, type Engine } from "./names.ts";

export const MAPPING_FILE = "reconcile.yaml";

export class MappingError extends Error {}

export type Depth = "structure" | "totals" | "rows";
export type SliceSize = "day" | "month" | "year";
export type KeyType = "text" | "integer" | "char" | "date" | "timestamp";
/** A value as YAML has it. */
export type PlainValue = string | number | boolean | null;

export interface Side {
  engine: Engine;
  /** Absolute. Only SQLite. */
  path?: string;
  /** Only Snowflake, PostgreSQL and DuckDB: the database of names that have only a schema and a table. */
  database?: string;
  /** Only the source: the schemas whose objects all have to be accounted for. */
  schemas?: string[];
}

export interface Approval {
  because: string;
  approvedBy?: string;
}

export interface Expected extends Approval {
  id: string;
  column: string;
  pairs?: Array<{ from: PlainValue; to: PlainValue }>;
  change?: string;
  /** A number of rows, or a share of all rows from 0 to 1. */
  atMost?: { rows: number } | { share: number };
  atMostText?: string;
  /** Changes with everything in the rule, so an approval belongs to one version of it. */
  sha: string;
}

export interface Load {
  mode: "full" | "delta";
  /** A column of the source. The comparison never uses it to choose rows. */
  changedBy?: string;
  fullCheckMs?: number;
  fullCheckText?: string;
}

export const MANUAL_KINDS = ["procedure", "function", "package", "trigger", "job", "db_link", "sequence", "synonym", "right", "report", "dynamic_sql", "other"] as const;
export type ManualKind = (typeof MANUAL_KINDS)[number];

export interface ManualCheck extends Approval {
  label: string;
  name: string[];
  kind?: ManualKind;
}

export interface TableMapping {
  /** With both keys, the identity of the table: one source can become several targets. */
  group: string;
  sourceKey: string;
  targetKey: string;
  /** Changes with everything that decides how this table is compared. */
  sha: string;
  /** The name of the source as the person wrote it. Reports use it. */
  label: string;
  toLabel: string;
  from: string[];
  to: string[];
  key: Array<{ column: string; type: KeyType }>;
  depth: Depth;
  because?: string;
  slices?: { by: string; size: SliceSize };
  totals: Array<{ by: string; size?: SliceSize; sum: string[]; tolerance: number }>;
  onlyRows?: Approval & { source?: string; target?: string };
  expected: Expected[];
  load?: Load;
  /** What the final switch may do with less depth. No other run uses it. */
  finalCheck?: Approval & { depth: Exclude<Depth, "rows"> };
  /** Columns of the source that are left out on purpose. */
  skipped: Array<Approval & { column: string }>;
  /** Columns of the source that have another name in the target. */
  renamed: Array<{ from: string; to: string }>;
}

export interface Relation {
  label: string;
  child: { table: TableMapping; column: string };
  parent: { table: TableMapping; column: string };
}

export interface Figure {
  name: string;
  sourceSql: string;
  targetSql: string;
  tolerance: number;
}

export interface Group {
  name: string;
  /** Changes with the relationships and the figures. */
  sha: string;
  tables: TableMapping[];
  relations: Relation[];
  figures: Figure[];
}

export interface Mapping {
  /** Changes with the mapping and with the queries it names, so that a result cannot be read with another mapping. */
  sha: string;
  source: Side;
  target: Side;
  groups: Group[];
  outOfScope: Array<Approval & { label: string; name: string[] }>;
  manualChecks: ManualCheck[];
  maxParallelReads?: number;
}

/** Where a table can have three parts: database, schema and table. */
const HAS_DATABASE: ReadonlySet<Engine> = new Set<Engine>(["snowflake", "postgres", "duckdb"]);

const validate = new SchemaValidator(mappingSchema as never, "a mapping");

interface RawTable {
  from: string;
  to: string;
  key?: Array<string | { column: string; type: KeyType }>;
  depth?: Depth;
  because?: string;
  columns?: Record<string, string>;
  only_rows?: { source?: string; target?: string; because: string; approved_by?: string };
  slices?: { by: string; size: SliceSize };
  load?: { mode: Load["mode"]; changed_by?: string; full_check?: string };
  final_check?: { depth: Exclude<Depth, "rows">; because: string; approved_by?: string };
  totals?: Array<{ by: string; size?: SliceSize; sum?: string[]; tolerance?: number }>;
  expected?: Array<{ id: string; column: string; pairs?: Expected["pairs"]; change?: string; at_most?: number | string; because: string; approved_by?: string }>;
}
interface RawMapping {
  source: { engine: Engine; path?: string; database?: string; schemas?: string[] };
  target: { engine: Engine; path?: string; database?: string; schemas?: string[] };
  max_parallel_reads?: number;
  groups: Array<{
    name: string;
    tables: RawTable[];
    relations?: Array<{ child: string; parent: string }>;
    figures?: Array<{ name: string; source_sql: string; target_sql: string; tolerance?: number }>;
  }>;
  out_of_scope?: Array<{ object: string; because: string; approved_by?: string }>;
  manual_checks?: Array<{ object: string; kind?: ManualKind; because: string; approved_by?: string }>;
}

const QUOTED = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g;
/** MySQL also knows names in backticks, comments after `#`, and a backslash in front of a quote. */
const QUOTED_MYSQL = /'(?:[^'\\]|''|\\[\s\S])*'|"(?:[^"\\]|""|\\[\s\S])*"|`(?:[^`]|``)*`|--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\//g;

/** Our queries put this SQL into brackets. What closes them, or starts another statement, would quietly change what is compared. */
function problemInSql(sql: string, engine: Engine): string | undefined {
  const code = sql.replace(engine === "mysql" ? QUOTED_MYSQL : QUOTED, " ");
  if (/['"]|\/\*|\*\//.test(code) || (engine === "mysql" && code.includes("`"))) return "a quote or a comment is not closed.";
  if ((engine === "postgres" || engine === "duckdb") && /\$\w*\$/.test(code)) return "it has a text between dollar signs. Put it in single quotes.";
  if (code.includes(";")) return "it has more than one statement.";
  let open = 0;
  for (const c of code) {
    if (c === "(") open++;
    if (c === ")" && --open < 0) break;
  }
  return open === 0 ? undefined : "the brackets do not fit together.";
}

/** The columns of the source that the mapping needs for more than the comparison of the column itself. */
export const usedColumns = (t: TableMapping): string[] => [
  ...t.key.map((k) => k.column),
  ...(t.slices ? [t.slices.by] : []),
  ...t.totals.flatMap((x) => [x.by, ...x.sum]),
  ...t.expected.map((e) => e.column),
];

/** Every column of the source that the mapping names, except those it leaves out. */
export const namedColumns = (t: TableMapping): string[] => [...usedColumns(t), ...(t.load?.changedBy ? [t.load.changedBy] : []), ...t.renamed.map((r) => r.from)];

/** The same content gives the same text, whatever the order of the fields. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "null";
  const fields = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${fields.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
}
/** 16 hexadecimal digits of a SHA-256. */
export const shaOf = (value: unknown): string => crypto.createHash("sha256").update(stable(value)).digest("hex").slice(0, 16);

const inOrder = <T>(items: T[]): T[] => [...items].sort((a, b) => (stable(a) < stable(b) ? -1 : 1));

/** Which database a side is. Approvals and results of one pair of databases say nothing about another pair. */
const placeOf = ({ engine, database }: Side) => ({ engine, database: database && nameKey([database], engine) });

/** Runs when it is known which columns are left out. The order of the lines in the file does not matter, except in the key. */
function fingerprint(table: TableMapping, source: Side, target: Side, files: Array<string | undefined>): void {
  const from = (c: string) => plainKey(c, source.engine);
  for (const e of table.expected) {
    e.sha = shaOf({ id: e.id, column: from(e.column), pairs: e.pairs && inOrder(e.pairs), change: e.change, atMost: e.atMost, because: e.because, approvedBy: e.approvedBy });
  }
  table.sha = shaOf({
    from: table.sourceKey,
    to: table.targetKey,
    // Another file has other data, also when its tables have the same names.
    files,
    source: placeOf(source),
    target: placeOf(target),
    key: table.key.map((k) => [from(k.column), k.type]),
    depth: table.depth,
    because: table.because,
    columns: inOrder(table.renamed.map((r) => [from(r.from), plainKey(r.to, target.engine)])),
    onlyRows: table.onlyRows,
    slices: table.slices && [from(table.slices.by), table.slices.size],
    totals: inOrder(table.totals.map((t) => ({ by: from(t.by), size: t.size, sum: t.sum.map(from).sort(), tolerance: t.tolerance }))),
    load: table.load && { mode: table.load.mode, changedBy: table.load.changedBy && from(table.load.changedBy), fullCheckMs: table.load.fullCheckMs },
    skipped: inOrder(table.skipped.map((s) => ({ column: from(s.column), because: s.because, approvedBy: s.approvedBy }))),
    expected: table.expected.map((e) => e.sha).sort(),
  });
}

/** The tables that a name of the source, and if given one of the target, means. Throws when it is not a name. */
export function findTables(mapping: Mapping, table: string, target?: string): TableMapping[] {
  const keyOf = (which: "source" | "target", text: string) => {
    const { engine, database } = mapping[which];
    const parts = parseName(text, engine);
    return nameKey(database && parts.length === 2 ? [database, ...parts] : parts, engine);
  };
  const [from, to] = [keyOf("source", table), target === undefined ? undefined : keyOf("target", target)];
  return mapping.groups.flatMap((g) => g.tables).filter((t) => t.sourceKey === from && (to === undefined || t.targetKey === to));
}

/** The name a column of the source has in the target. */
export function targetColumn(table: TableMapping, column: string, source: Engine, target: Engine = source): string {
  const key = plainKey(column, source);
  return table.renamed.find((r) => plainKey(r.from, source) === key)?.to ?? carryName(column, source, target);
}

/** `workspace`: from there on down, no folder on the way to the mapping may be a link. */
export function readMapping(file: string, workspace?: string): Mapping {
  const shown = path.basename(file);
  const folder = path.dirname(path.resolve(file));
  let content: string;
  try {
    content = readInputFile(file, workspace);
  } catch (err) {
    throw new MappingError(err instanceof LinkError ? err.message : `The mapping '${file}' cannot be read.`);
  }
  let yaml: ReturnType<typeof parseYaml>;
  try {
    yaml = parseYaml(content);
  } catch (err) {
    if (!(err instanceof YamlError)) throw err;
    throw new MappingError(`${shown}:${err.position.line}: ${err.message}`);
  }
  const fail = (at: Path, message: string): never => {
    throw new MappingError(`${shown}:${yaml.locate(at).line}: ${at.length > 0 ? `${formatPath(at)}: ` : ""}${message}`);
  };
  const issue = validate.validate(yaml.value)[0];
  if (issue) fail(issue.path, issue.message);
  const raw = yaml.value as RawMapping;
  const hash = crypto.createHash("sha256").update(content);

  const name = (text: string, engine: Engine, at: Path): string[] => {
    try {
      return parseName(text, engine);
    } catch (err) {
      return fail(at, (err as Error).message);
    }
  };
  const column = (text: string, engine: Engine, at: Path): string => {
    const parts = name(text, engine, at);
    return parts.length === 1 ? parts[0]! : fail(at, `'${text}' has to be a column, without its table.`);
  };
  /** Two entries that mean the same thing are a mistake: only one of them would count. */
  const once = <T>(items: T[], keyOf: (item: T) => string, at: (index: number) => Path, message: (item: T) => string) => {
    const seen = new Set<string>();
    for (const [i, item] of items.entries()) {
      if (seen.has(keyOf(item))) fail(at(i), message(item));
      seen.add(keyOf(item));
    }
  };

  const side = (which: "source" | "target"): Side => {
    const { engine, path: dbPath, database, schemas } = raw[which];
    if (engine === "sqlite" && !dbPath) fail([which], "sqlite needs the path of the file.");
    if (engine !== "sqlite" && dbPath) fail([which, "path"], "Only sqlite has a path.");
    if (!HAS_DATABASE.has(engine) && database) fail([which, "database"], `${engine} has no database in front of its schemas. Only ${[...HAS_DATABASE].join(", ")} have one.`);
    if (schemas && which === "target") fail([which, "schemas"], "Only the source has schemas: they say which objects have to be accounted for.");
    if (schemas && engine === "sqlite") fail([which, "schemas"], "sqlite has no schemas. All tables and views of the file count.");
    const names = schemas?.map((s, i) => {
      const parts = name(s, engine, [which, "schemas", i]);
      return parts.length === 1 ? parts[0]! : fail([which, "schemas", i], `'${s}' has to be the name of one schema.`);
    });
    if (names) once(names, (n) => nameKey([n], engine), (i) => [which, "schemas", i], (n) => `${n} is there twice.`);
    const parts = database === undefined ? undefined : name(database, engine, [which, "database"]);
    if (parts && parts.length !== 1) fail([which, "database"], `'${database}' has to be the name of one database.`);
    return { engine, ...(dbPath ? { path: path.resolve(folder, dbPath) } : {}), ...(parts ? { database: parts[0]! } : {}), ...(names ? { schemas: names } : {}) };
  };
  const source = side("source");
  const target = side("target");
  hash.update("\0").update(stable([placeOf(source), placeOf(target)]));
  if ((source.engine === "sqlite") !== (target.engine === "sqlite")) {
    fail(["target", "engine"], "SQLite can only be compared with SQLite.");
  }
  /** With the database in front, so that one table always has one name. */
  const complete = (which: "source" | "target", parts: string[]): string[] => {
    const { database } = which === "source" ? source : target;
    return database && parts.length === 2 ? [database, ...parts] : parts;
  };
  const tableName = (which: "source" | "target", text: string, at: Path): string[] => {
    const { engine } = raw[which];
    const parts = name(text, engine, at);
    return parts.length > (HAS_DATABASE.has(engine) ? 3 : 2) ? fail(at, `'${text}' has too many parts for a table in ${engine}.`) : complete(which, parts);
  };
  const sourceKey = (parts: string[]) => nameKey(parts, source.engine);
  const targetKey = (parts: string[]) => nameKey(parts, target.engine);
  const sourceColumn = (name: string) => plainKey(name, source.engine);

  const readLoad = (load: NonNullable<RawTable["load"]>, at: Path): Load => {
    if (load.mode === "full") {
      const extra = load.changed_by !== undefined ? "changed_by" : load.full_check !== undefined ? "full_check" : undefined;
      if (extra) fail([...at, extra], `'${extra}' is only for the mode 'delta'. A full load brings every row, and its check looks at every row.`);
      return { mode: "full" };
    }
    if (load.changed_by === undefined) return fail(at, "A delta load needs 'changed_by', the column that says when a row changed.");
    const ms = load.full_check === undefined ? undefined : readDuration(load.full_check, "hdw");
    if (load.full_check !== undefined && ms === undefined) fail([...at, "full_check"], `'${load.full_check}' is too long.`);
    return { mode: "delta", changedBy: column(load.changed_by, source.engine, [...at, "changed_by"]), fullCheckMs: ms, fullCheckText: load.full_check };
  };

  const readTable = (t: RawTable, group: string, at: Path): TableMapping => {
    const col = (text: string, ...rest: Path) => column(text, source.engine, [...at, ...rest]);
    const [from, to] = [tableName("source", t.from, [...at, "from"]), tableName("target", t.to, [...at, "to"])];
    const table: TableMapping = {
      group,
      sourceKey: sourceKey(from),
      targetKey: targetKey(to),
      sha: "",
      label: t.from,
      toLabel: t.to,
      from,
      to,
      key: (t.key ?? []).map((k, i) => (typeof k === "string" ? { column: col(k, "key", i), type: "text" } : { column: col(k.column, "key", i), type: k.type })),
      depth: t.depth ?? "rows",
      because: t.because,
      slices: t.slices && { by: col(t.slices.by, "slices", "by"), size: t.slices.size },
      totals: (t.totals ?? []).map((x, i) => ({
        by: col(x.by, "totals", i, "by"),
        size: x.size,
        sum: (x.sum ?? []).map((s, j) => col(s, "totals", i, "sum", j)),
        tolerance: x.tolerance ?? 0,
      })),
      onlyRows: t.only_rows && { source: t.only_rows.source, target: t.only_rows.target, because: t.only_rows.because, approvedBy: t.only_rows.approved_by },
      renamed: Object.entries(t.columns ?? {}).map(([from, to]) => ({ from: col(from, "columns", from), to: column(to, target.engine, [...at, "columns", from]) })),
      skipped: [],
      load: t.load && readLoad(t.load, [...at, "load"]),
      finalCheck: t.final_check && { depth: t.final_check.depth, because: t.final_check.because, approvedBy: t.final_check.approved_by },
      expected: (t.expected ?? []).map((e, i) => {
        const here: Path = [...at, "expected", i];
        if (e.change !== undefined && !canBeApproved(e.change)) {
          fail([...here, "change"], `'${e.change}' is not a kind of change that can be approved. Take the word in brackets from the report. Kinds that say nothing, such as [number], need pairs instead.`);
        }
        const share = typeof e.at_most === "string" ? Number(e.at_most.slice(0, -1)) / 100 : undefined;
        if (share !== undefined && share > 1) fail([...here, "at_most"], "More than 100% of the rows cannot differ.");
        return {
          id: e.id,
          column: col(e.column, "expected", i, "column"),
          pairs: e.pairs,
          change: e.change,
          atMost: share !== undefined ? { share } : typeof e.at_most === "number" ? { rows: e.at_most } : undefined,
          atMostText: e.at_most === undefined ? undefined : typeof e.at_most === "string" ? e.at_most : `${e.at_most} rows`,
          because: e.because,
          approvedBy: e.approved_by,
          sha: "",
        };
      }),
    };
    for (const which of ["source", "target"] as const) {
      const problem = t.only_rows?.[which] && problemInSql(t.only_rows[which], raw[which].engine);
      if (problem) fail([...at, "only_rows", which], `This condition cannot be used: ${problem}`);
    }
    if (table.depth !== "rows" && !table.because) fail([...at, "depth"], "Comparing less than the rows needs a reason in 'because'.");
    if (table.depth !== "rows" && table.expected.length > 0) fail([...at, "expected"], "Expected differences are counted by row, so they need the depth 'rows'.");
    if (table.load?.mode === "delta" && table.key.length === 0) fail([...at, "load"], "A delta load needs a key: without it, a changed row cannot replace the old one.");
    if (table.load?.fullCheckMs && table.depth !== "rows") fail([...at, "load", "full_check"], "A full check compares the rows, so it needs the depth 'rows'.");
    if (table.finalCheck && (table.depth === "structure" || table.depth === table.finalCheck.depth)) fail([...at, "final_check"], `The depth is '${table.depth}' already, so the final check cannot do less.`);
    if (table.key.length === 0 && table.expected.some((e) => e.change)) fail([...at, "expected"], "A kind of change can only be seen with a key: without it, nobody knows which rows belong together.");
    once(table.key, (k) => sourceColumn(k.column), (i) => [...at, "key", i], (k) => `${k.column} is in the key twice.`);
    once(table.renamed, (r) => sourceColumn(r.from), () => [...at, "columns"], (r) => `${r.from} is there twice.`);
    once(table.renamed, (r) => plainKey(r.to, target.engine), () => [...at, "columns"], (r) => `Two columns become ${r.to}.`);
    once(table.expected, (e) => e.id, (i) => [...at, "expected", i, "id"], (e) => `'${e.id}' is there twice.`);
    const pairs = table.expected.flatMap((e, i) => (e.pairs ?? []).map((p, j) => ({ key: JSON.stringify([sourceColumn(e.column), typeof p.from, p.from]), at: [...at, "expected", i, "pairs", j] as Path, from: p.from })));
    once(pairs, (p) => p.key, (i) => pairs[i]!.at, (p) => `There are two pairs for ${JSON.stringify(p.from)} in this column.`);
    const changes = table.expected.filter((e) => e.change);
    once(changes, (e) => `${sourceColumn(e.column)} ${e.change}`, () => [...at, "expected"], (e) => `[${e.change}] is there twice for ${e.column}.`);

    // Keys, slices and sums are calculated in the databases, which do not know what is expected. They would differ by design.
    const grouped = [...table.key.map((k) => k.column), ...(table.slices ? [table.slices.by] : []), ...table.totals.flatMap((x) => (x.size ? [x.by] : []))];
    const summed = table.totals.flatMap((x) => x.sum);
    for (const [i, e] of table.expected.entries()) {
      const isIn = (columns: string[]) => columns.some((c) => sourceColumn(c) === sourceColumn(e.column));
      if (isIn(grouped)) fail([...at, "expected", i], `${e.column} is expected to change, so it cannot be in 'key', in 'slices', or be the date in 'totals'. Use another column there.`);
      if (e.pairs && isIn(summed)) fail([...at, "expected", i], `${e.column} has pairs, so its sums cannot be compared.`);
    }
    return table;
  };

  const readSql = (file: string, engine: Engine, at: Path): string => {
    let sql: string;
    try {
      sql = readInputFile(path.resolve(folder, file), workspace);
    } catch (err) {
      return fail(at, `The file '${file}' cannot be read${err instanceof LinkError ? ", because it is a link, or is in a folder that is one" : ""}.`);
    }
    hash.update("\0").update(sql);
    const query = sql.replace(/;(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*$/, "").trim();
    if (!/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*(?:select|with)\b/i.test(query)) fail(at, `'${file}' has to be one query that starts with SELECT or WITH.`);
    const problem = problemInSql(query, engine);
    return problem ? fail(at, `'${file}' cannot be used: ${problem}`) : query;
  };

  const groups = raw.groups.map((g, gi): Group => {
    const at: Path = ["groups", gi];
    const tables = g.tables.map((t, i) => readTable(t, g.name, [...at, "tables", i]));
    const end = (text: string, where: Path) => {
      const parts = name(text, source.engine, where);
      const owner = sourceKey(complete("source", parts.slice(0, -1)));
      const table = tables.find((t) => sourceKey(t.from) === owner);
      return table ? { table, column: parts.at(-1)! } : fail(where, `'${text}' has to be a column of a table in this group, such as ${tables[0]!.label}.ID.`);
    };
    const group: Group = {
      name: g.name,
      sha: "",
      tables,
      relations: (g.relations ?? []).map((r, i) => ({
        label: `${r.child} in ${r.parent}`,
        child: end(r.child, [...at, "relations", i, "child"]),
        parent: end(r.parent, [...at, "relations", i, "parent"]),
      })),
      figures: (g.figures ?? []).map((f, i) => ({
        name: f.name,
        sourceSql: readSql(f.source_sql, source.engine, [...at, "figures", i, "source_sql"]),
        targetSql: readSql(f.target_sql, target.engine, [...at, "figures", i, "target_sql"]),
        tolerance: f.tolerance ?? 0,
      })),
    };
    const place = (e: Relation["child"]) => [e.table.sourceKey, e.table.targetKey, sourceColumn(e.column)];
    group.sha = shaOf({ relations: inOrder(group.relations.map((r) => [place(r.child), place(r.parent)])), figures: inOrder(group.figures) });
    return group;
  });
  once(groups, (g) => g.name, (i) => ["groups", i, "name"], (g) => `There are two groups called '${g.name}'.`);
  const all = groups.flatMap((g, gi) => g.tables.map((table, i) => ({ table, at: ["groups", gi, "tables", i] as Path })));
  once(all, (t) => targetKey(t.table.to), (i) => [...all[i]!.at, "to"], (t) => `Two tables become ${t.table.toLabel}. Compare them through a view that puts them together.`);

  const outOfScope: Mapping["outOfScope"] = [];
  for (const [i, o] of (raw.out_of_scope ?? []).entries()) {
    const at: Path = ["out_of_scope", i, "object"];
    const parts = name(o.object, source.engine, at);
    const approval = { because: o.because, approvedBy: o.approved_by };
    const object = sourceKey(complete("source", parts));
    if (all.some((t) => sourceKey(t.table.from) === object)) fail(at, `${o.object} is also in a group.`);
    const owner = sourceKey(complete("source", parts.slice(0, -1)));
    const owners = all.filter((t) => sourceKey(t.table.from) === owner);
    for (const { table } of owners) table.skipped.push({ column: parts.at(-1)!, ...approval });
    if (owners.length === 0) outOfScope.push({ label: o.object, name: parts, ...approval });
  }
  once(outOfScope, (o) => sourceKey(o.name), () => ["out_of_scope"], (o) => `${o.label} is there twice.`);
  for (const { table, at } of all) {
    const skipped = new Set(table.skipped.map((s) => sourceColumn(s.column)));
    const used = namedColumns(table).find((c) => skipped.has(sourceColumn(c)));
    if (used) fail(at, `${used} is out of scope, and used here.`);
    fingerprint(table, source, target, [raw.source.path, raw.target.path]);
  }

  const manualChecks = (raw.manual_checks ?? []).map((m, i): ManualCheck => {
    const at: Path = ["manual_checks", i, "object"];
    const parts = name(m.object, source.engine, at);
    const object = sourceKey(complete("source", parts));
    // A trigger can have the name of its table, so an entry that says its kind is not about the table.
    if (!m.kind && all.some((t) => t.table.sourceKey === object)) fail(at, `${m.object} is also in a group. Say in 'kind' what is checked by hand.`);
    if (!m.kind && outOfScope.some((o) => sourceKey(complete("source", o.name)) === object)) fail(at, `${m.object} is also out of scope.`);
    return { label: m.object, name: parts, kind: m.kind, because: m.because, approvedBy: m.approved_by };
  });
  once(manualChecks, (m) => `${sourceKey(m.name)} ${m.kind ?? ""}`, (i) => ["manual_checks", i], (m) => `${m.label} is there twice.`);
  return { sha: hash.digest("hex").slice(0, 16), source, target, groups, outOfScope, manualChecks, ...(raw.max_parallel_reads ? { maxParallelReads: raw.max_parallel_reads } : {}) };
}
