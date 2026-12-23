/**
 * Reads `reconcile.yaml`: which table belongs to which, how deep they are compared, and what is approved.
 *
 * What cannot be understood stops the run with the line in the file. A typo must not leave a table out,
 * or approve a difference that nobody meant.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import mappingSchema from "../../schemas/reconcile.schema.json";
import { formatPath } from "../data-product/check.ts";
import { SchemaValidator, type Path } from "../data-product/json-schema.ts";
import { parseYaml, YamlError } from "../data-product/yaml.ts";
import { canBeApproved } from "./changes.ts";
import { nameKey, parseName, type Engine } from "./names.ts";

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
}

export interface TableMapping {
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
}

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
  totals?: Array<{ by: string; size?: SliceSize; sum?: string[]; tolerance?: number }>;
  expected?: Array<{ id: string; column: string; pairs?: Expected["pairs"]; change?: string; at_most?: number | string; because: string; approved_by?: string }>;
}
interface RawMapping {
  source: { engine: Engine; path?: string; database?: string };
  target: { engine: Engine; path?: string; database?: string };
  groups: Array<{
    name: string;
    tables: RawTable[];
    relations?: Array<{ child: string; parent: string }>;
    figures?: Array<{ name: string; source_sql: string; target_sql: string; tolerance?: number }>;
  }>;
  out_of_scope?: Array<{ object: string; because: string; approved_by?: string }>;
}

/** Our queries put this SQL into brackets. What closes them, or starts another statement, would quietly change what is compared. */
function problemInSql(sql: string): string | undefined {
  const code = sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g, " ");
  if (/['"]|\/\*/.test(code)) return "a quote or a comment is not closed.";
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

/** The name a column of the source has in the target. */
export function targetColumn(table: TableMapping, column: string, source: Engine): string {
  const key = nameKey([column], source);
  return table.renamed.find((r) => nameKey([r.from], source) === key)?.to ?? column;
}

export function readMapping(file: string): Mapping {
  const shown = path.basename(file);
  const folder = path.dirname(path.resolve(file));
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    throw new MappingError(`The mapping '${file}' cannot be read.`);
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
    const { engine, path: dbPath, database } = raw[which];
    if (engine === "sqlite" && !dbPath) fail([which], "sqlite needs the path of the file.");
    if (engine !== "sqlite" && dbPath) fail([which, "path"], "Only sqlite has a path.");
    if (engine !== "snowflake" && database) fail([which, "database"], "Only snowflake has a database.");
    return { engine, ...(dbPath ? { path: path.resolve(folder, dbPath) } : {}) };
  };
  const source = side("source");
  const target = side("target");
  if ((source.engine === "sqlite") !== (target.engine === "sqlite")) {
    fail(["target", "engine"], "SQLite can only be compared with SQLite.");
  }
  /** With the database in front, so that one table always has one name. */
  const complete = (which: "source" | "target", parts: string[]): string[] => {
    const { engine, database } = raw[which];
    return database && parts.length === 2 ? [...name(database, engine, [which, "database"]), ...parts] : parts;
  };
  const tableName = (which: "source" | "target", text: string, at: Path): string[] => {
    const { engine } = raw[which];
    const parts = name(text, engine, at);
    return parts.length > (engine === "snowflake" ? 3 : 2) ? fail(at, `'${text}' has too many parts for a table in ${engine}.`) : complete(which, parts);
  };
  const sourceKey = (parts: string[]) => nameKey(parts, source.engine);
  const targetKey = (parts: string[]) => nameKey(parts, target.engine);

  const readTable = (t: RawTable, at: Path): TableMapping => {
    const col = (text: string, ...rest: Path) => column(text, source.engine, [...at, ...rest]);
    const table: TableMapping = {
      label: t.from,
      toLabel: t.to,
      from: tableName("source", t.from, [...at, "from"]),
      to: tableName("target", t.to, [...at, "to"]),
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
        };
      }),
    };
    for (const which of ["source", "target"] as const) {
      const problem = t.only_rows?.[which] && problemInSql(t.only_rows[which]);
      if (problem) fail([...at, "only_rows", which], `This condition cannot be used: ${problem}`);
    }
    if (table.depth !== "rows" && !table.because) fail([...at, "depth"], "Comparing less than the rows needs a reason in 'because'.");
    if (table.depth !== "rows" && table.expected.length > 0) fail([...at, "expected"], "Expected differences are counted by row, so they need the depth 'rows'.");
    if (table.key.length === 0 && table.expected.some((e) => e.change)) fail([...at, "expected"], "A kind of change can only be seen with a key: without it, nobody knows which rows belong together.");
    once(table.key, (k) => sourceKey([k.column]), (i) => [...at, "key", i], (k) => `${k.column} is in the key twice.`);
    once(table.renamed, (r) => sourceKey([r.from]), () => [...at, "columns"], (r) => `${r.from} is there twice.`);
    once(table.renamed, (r) => targetKey([r.to]), () => [...at, "columns"], (r) => `Two columns become ${r.to}.`);
    once(table.expected, (e) => e.id, (i) => [...at, "expected", i, "id"], (e) => `'${e.id}' is there twice.`);
    const pairs = table.expected.flatMap((e, i) => (e.pairs ?? []).map((p, j) => ({ key: JSON.stringify([sourceKey([e.column]), typeof p.from, p.from]), at: [...at, "expected", i, "pairs", j] as Path, from: p.from })));
    once(pairs, (p) => p.key, (i) => pairs[i]!.at, (p) => `There are two pairs for ${JSON.stringify(p.from)} in this column.`);
    const changes = table.expected.filter((e) => e.change);
    once(changes, (e) => `${sourceKey([e.column])} ${e.change}`, () => [...at, "expected"], (e) => `[${e.change}] is there twice for ${e.column}.`);

    // Keys, slices and sums are calculated in the databases, which do not know what is expected. They would differ by design.
    const grouped = [...table.key.map((k) => k.column), ...(table.slices ? [table.slices.by] : []), ...table.totals.flatMap((x) => (x.size ? [x.by] : []))];
    const summed = table.totals.flatMap((x) => x.sum);
    for (const [i, e] of table.expected.entries()) {
      const isIn = (columns: string[]) => columns.some((c) => sourceKey([c]) === sourceKey([e.column]));
      if (isIn(grouped)) fail([...at, "expected", i], `${e.column} is expected to change, so it cannot be in 'key', in 'slices', or be the date in 'totals'. Use another column there.`);
      if (e.pairs && isIn(summed)) fail([...at, "expected", i], `${e.column} has pairs, so its sums cannot be compared.`);
    }
    return table;
  };

  const readSql = (file: string, at: Path): string => {
    let sql: string;
    try {
      sql = fs.readFileSync(path.resolve(folder, file), "utf8");
    } catch {
      return fail(at, `The file '${file}' cannot be read.`);
    }
    hash.update("\0").update(sql);
    const query = sql.replace(/;(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*$/, "").trim();
    if (!/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*(?:select|with)\b/i.test(query)) fail(at, `'${file}' has to be one query that starts with SELECT or WITH.`);
    const problem = problemInSql(query);
    return problem ? fail(at, `'${file}' cannot be used: ${problem}`) : query;
  };

  const groups = raw.groups.map((g, gi): Group => {
    const at: Path = ["groups", gi];
    const tables = g.tables.map((t, i) => readTable(t, [...at, "tables", i]));
    const end = (text: string, where: Path) => {
      const parts = name(text, source.engine, where);
      const owner = sourceKey(complete("source", parts.slice(0, -1)));
      const table = tables.find((t) => sourceKey(t.from) === owner);
      return table ? { table, column: parts.at(-1)! } : fail(where, `'${text}' has to be a column of a table in this group, such as ${tables[0]!.label}.ID.`);
    };
    return {
      name: g.name,
      tables,
      relations: (g.relations ?? []).map((r, i) => ({
        label: `${r.child} in ${r.parent}`,
        child: end(r.child, [...at, "relations", i, "child"]),
        parent: end(r.parent, [...at, "relations", i, "parent"]),
      })),
      figures: (g.figures ?? []).map((f, i) => ({
        name: f.name,
        sourceSql: readSql(f.source_sql, [...at, "figures", i, "source_sql"]),
        targetSql: readSql(f.target_sql, [...at, "figures", i, "target_sql"]),
        tolerance: f.tolerance ?? 0,
      })),
    };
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
    const skipped = new Set(table.skipped.map((s) => sourceKey([s.column])));
    const used = [...usedColumns(table), ...table.renamed.map((r) => r.from)].find((c) => skipped.has(sourceKey([c])));
    if (used) fail(at, `${used} is out of scope, and used here.`);
  }
  return { sha: hash.digest("hex").slice(0, 16), source, target, groups, outOfScope };
}
