/**
 * Collects who reads what, from everything that knows a part of it, and marks the holes. We do not parse
 * SQL: every edge says which source it comes from, and what no source knows stays a hole.
 */
import { asObject, asText, entriesOf, readTables, type Obj } from "../data-product/contract.ts";
import { parseYaml, YamlError } from "../data-product/yaml.ts";
import { readRecords, type CsvRecords } from "./csv.ts";
import { InputError } from "./files.ts";
import { isTableLike, objectKey, oracleKind, parseInventory, schemaToken, type Inventory } from "./inventory.ts";
import type { Mapping } from "./mapping.ts";
import { nameKey, parseName, quoteName, showName, type Engine } from "./names.ts";

export type Provenance = "database" | "tool" | "ai" | "person";
const PROVENANCES: Provenance[] = ["database", "tool", "ai", "person"];

export interface LineageEdge {
  /** Read by `to`. Names as in SQL. A column has its table in front. */
  from: string;
  to: string;
  kind: "object" | "column";
  provenance: Provenance;
  /** Only an edge of an AI needs it. */
  reviewed?: boolean;
  detail?: string;
}

/** What a source says about an object beside its edges. */
export interface LineageNode {
  name: string;
  kind?: string;
  /** `external`: outside of both databases, such as a report. */
  side?: "source" | "target" | "external";
}

export interface LineageHole {
  object: string;
  because: string;
}

/** What one source gives. */
export interface LineageInput {
  edges: LineageEdge[];
  nodes: LineageNode[];
  holes: LineageHole[];
  /** Objects whose code builds SQL while it runs. A person can answer for them in the mapping. */
  dynamic: string[];
  notes: string[];
}

export interface Lineage {
  edges: LineageEdge[];
  holes: LineageHole[];
  /** Objects that the mapping neither compares nor leaves out. */
  unlistedObjects: Array<{ name: string; parts: string[]; kind?: string }>;
  /** Tables that belong together, through foreign keys or because something reads both. They need one cut-off. */
  suggestedGroups: string[][];
  /** What is read comes before what reads it. The objects of a cycle stand together. */
  migrationOrder: string[];
  cycles: string[][];
  notes: string[];
  /** Everything that shows wrong data when this table does. Undefined for a name the lineage does not have. */
  downstreamImpact(table: string): Array<{ name: string; kind?: string }> | undefined;
}

export const emptyLineage = (): LineageInput => ({ edges: [], nodes: [], holes: [], dynamic: [], notes: [] });

/** A name of a report can be any text. In quotes, it is a name too. */
function nameOf(text: string, engine: Engine): string {
  try {
    parseName(text, engine);
    return text;
  } catch {
    const plain = text.replace(/\p{Cc}/gu, " ").trim();
    if (plain === "") throw new InputError("An object has no name.");
    return quoteName([plain]);
  }
}

function readYamlOrJson(content: string, what: string): unknown {
  if (/^﻿?\s*[[{]/.test(content)) {
    try {
      return JSON.parse(content.replace(/^﻿/, ""));
    } catch {
      // YAML can start with a brace too.
    }
  }
  try {
    return parseYaml(content).value;
  } catch (err) {
    if (err instanceof YamlError) throw new InputError(`${what}:${err.position.line}: ${err.message}`);
    throw err;
  }
}

/** Refuses a CSV file of which a part is missing. */
function checkCsv(csv: CsvRecords | undefined, what: string, columns: string): CsvRecords {
  if (!csv) throw new InputError(`${what} has no header with ${columns}. Save the result as CSV with its header.`);
  if (!csv.closed) throw new InputError(`${what} is not complete: it ends inside a value.`);
  if (csv.uneven.length > 0) throw new InputError(`${what} has a line with another number of values than its header: number ${csv.uneven[0]} after the header.`);
  return csv;
}

// ---------------------------------------------------------------------------------------------------
// 1. Oracle: ALL_DEPENDENCIES

const ORACLE_ITSELF = new Set(["SYS", "SYSTEM", "PUBLIC", "XDB", "MDSYS", "CTXSYS"]);

export function lineageOfInventory({ engine, dependencies, objects }: Inventory): LineageInput {
  const input = emptyLineage();
  const show = (parts: string[]) => showName(parts, engine);
  const kindOf = (type: string | undefined) => (type === undefined || type === "" ? undefined : engine === "sqlite" ? type : oracleKind(type));
  for (const { from, fromKind, link, to, toKind } of dependencies) {
    // An object behind a link belongs to a database that nobody has looked at.
    const name = link ? quoteName([`${from.join(".")}@${link}`], engine) : show(from);
    input.nodes.push({ name, side: link ? "external" : "source", kind: link ? "db_link" : kindOf(fromKind) }, { name: show(to), side: "source", kind: kindOf(toKind) });
    input.edges.push({ from: name, to: show(to), kind: "object", provenance: "database" });
    if (/^NON-EXISTENT$/i.test(fromKind ?? "")) input.holes.push({ object: show(to), because: `It uses ${name}, which does not exist.` });
  }
  input.dynamic.push(...objects.filter((o) => o.dynamicSql).map((o) => show(o.name)));
  return input;
}

/** The view ALL_DEPENDENCIES as a client saved it, or the result of `reconcile inventory-sql`, which has it too. */
export function readDependencies(content: string, what: string, schemas?: string[], engine: Engine = "oracle"): LineageInput {
  if (/\bREF_NAME\b/i.test(content.slice(0, 5000))) return lineageOfInventory(parseInventory(content, what, schemas, engine));
  const columns = ["OWNER", "NAME", "TYPE", "REFERENCED_OWNER", "REFERENCED_NAME", "REFERENCED_TYPE"];
  const csv = readRecords(content, columns.map((c) => [c]));
  if (!csv?.closed) checkCsv(csv, what, columns.join(", "));
  const { rows, uneven } = csv!;
  const end = rows.findIndex((r) => r.OWNER!.toLowerCase() === "end");
  if (end !== -1 && rows.slice(end + 1).some((r) => r.REFERENCED_NAME || r.OWNER!.toLowerCase() === "end")) throw new InputError(`${what} has lines after its last line. Is it the result of one query?`);
  const bad = uneven.find((n) => end === -1 || n <= end);
  if (bad !== undefined) throw new InputError(`${what} has a line with another number of values than its header: number ${bad} after the header.`);
  const token = end === -1 ? "" : rows[end]!.NAME!;
  if (token && schemas && token !== schemaToken(schemas)) throw new InputError(`${what} is about other schemas than the mapping.`);

  const input: Inventory = { engine: "oracle", schemas: [], objects: [], dependencies: [] };
  const dynamic = new Set<string>();
  for (const [i, r] of (end === -1 ? rows : rows.slice(0, end)).entries()) {
    if (!r.OWNER || !r.NAME || !r.REFERENCED_NAME) throw new InputError(`${what} has a line without a name: number ${i + 1} after the header.`);
    const user = [r.OWNER, r.NAME];
    if (r.REFERENCED_NAME === "DBMS_SQL") dynamic.add(showName(user, "oracle"));
    const link = r.REFERENCED_LINK_NAME;
    if (!link && ORACLE_ITSELF.has(r.REFERENCED_OWNER!)) continue;
    input.dependencies.push({ from: [r.REFERENCED_OWNER!, r.REFERENCED_NAME].filter((p) => p !== ""), fromKind: r.REFERENCED_TYPE, ...(link ? { link } : {}), to: user, toKind: r.TYPE });
  }
  const lineage = lineageOfInventory(input);
  if (end === -1) lineage.notes.push(`${what} has no last line of ours, so nobody can tell whether it is complete.`);
  return { ...lineage, dynamic: [...dynamic] };
}

// ---------------------------------------------------------------------------------------------------
// 2. The lineage export of Snowflake's migration agent

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
const upperKeys = (row: Raw): Raw => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toUpperCase(), v]));

/** Rows of a JSON list, also inside one of the given fields. */
function jsonRows(value: unknown, fields: string[], what: string): Raw[] {
  const list = Array.isArray(value) ? value : isRecord(value) ? fields.map((f) => value[f]).find(Array.isArray) : undefined;
  if (!list) throw new InputError(`${what} has no list called ${fields.join(" or ")}.`);
  return list.map((row: unknown, i) => {
    if (!isRecord(row)) throw new InputError(`${what}: entry ${i + 1} is not an object.`);
    return upperKeys(row);
  });
}

const isJson = (content: string): boolean => /^﻿?\s*[[{]/.test(content);
const textOf = (row: Raw, ...names: string[]): string => {
  const value = names.map((n) => row[n]).find((v) => v !== undefined && v !== null && v !== "");
  return value === undefined ? "" : (asText(value)?.trim() ?? "");
};
const isTrue = (value: unknown): boolean => value === true || (typeof value === "string" && value.trim().toLowerCase() === "true");

/** Objects come from reading code, so from a tool. Columns are derived by an AI, and count only when a person has reviewed them. */
export function readMigrationAgent(content: string, what: string, engine: Engine = "oracle"): LineageInput {
  const rows: Raw[] = isJson(content) ? jsonRows(readYamlOrJson(content, what), ["edges", "lineage"], what) : checkCsv(readRecords(content, [["SOURCE", "FROM"], ["TARGET", "TO"]]), what, "SOURCE, TARGET").rows;
  const input = emptyLineage();
  for (const [i, row] of rows.entries()) {
    const [from, to] = [textOf(row, "SOURCE", "FROM"), textOf(row, "TARGET", "TO")];
    if (!from || !to) throw new InputError(`${what}: entry ${i + 1} has no source or no target.`);
    const [fromColumn, toColumn] = [textOf(row, "SOURCE_COLUMN"), textOf(row, "TARGET_COLUMN")];
    const level = (textOf(row, "KIND", "LEVEL") || (fromColumn && toColumn ? "column" : "object")).toLowerCase();
    if (level !== "object" && level !== "column") throw new InputError(`${what}: the kind of entry ${i + 1} has to be object or column.`);
    const given = textOf(row, "PROVENANCE", "DERIVED_BY").toLowerCase();
    const isAi = level === "column" ? given !== "tool" && given !== "database" : given === "ai";
    const confidence = Number(textOf(row, "CONFIDENCE") || NaN);
    const place = (object: string, column: string) => (column ? `${nameOf(object, engine)}.${nameOf(column, engine)}` : nameOf(object, engine));
    input.edges.push({
      from: place(from, fromColumn),
      to: place(to, toColumn),
      kind: level,
      provenance: isAi ? "ai" : "tool",
      ...(isAi ? { reviewed: isTrue(row.REVIEWED) } : {}),
      ...(Number.isNaN(confidence) ? {} : { detail: `confidence ${confidence}` }),
    });
    if (level === "object") {
      const kinds = [textOf(row, "SOURCE_KIND", "SOURCE_TYPE"), textOf(row, "TARGET_KIND", "TARGET_TYPE")].map((k) => k.toLowerCase().replaceAll(" ", "_") || undefined);
      input.nodes.push({ name: nameOf(from, engine), kind: kinds[0] }, { name: nameOf(to, engine), kind: kinds[1] });
    }
  }
  return input;
}

// ---------------------------------------------------------------------------------------------------
// 3. Snowflake: GET_LINEAGE

const MAX_DISTANCE = 5;

export function readGetLineage(content: string, what: string): LineageInput {
  const columns = ["SOURCE_OBJECT_NAME", "TARGET_OBJECT_NAME"];
  const rows: Raw[] = isJson(content) ? jsonRows(readYamlOrJson(content, what), ["data", "rows"], what) : checkCsv(readRecords(content, columns.map((c) => [c])), what, columns.join(", ")).rows;
  const input = emptyLineage();
  const ends = new Set<string>();
  for (const [i, row] of rows.entries()) {
    if (!columns.every((c) => c in row)) throw new InputError(`${what}: entry ${i + 1} does not come from GET_LINEAGE.`);
    const side = (which: "SOURCE" | "TARGET") => {
      const parts = [`${which}_OBJECT_DATABASE`, `${which}_OBJECT_SCHEMA`, `${which}_OBJECT_NAME`].map((f) => textOf(row, f));
      return { parts: parts.filter((p) => p !== ""), hidden: parts[2] === "" || /MASKED/i.test(textOf(row, `${which}_STATUS`)), column: textOf(row, `${which}_COLUMN_NAME`), kind: textOf(row, `${which}_OBJECT_DOMAIN`).toLowerCase().replaceAll(" ", "_") || undefined };
    };
    const [from, to] = [side("SOURCE"), side("TARGET")];
    const show = (parts: string[]) => showName(parts, "snowflake");
    if (from.hidden || to.hidden) {
      const seen = from.hidden ? to : from;
      input.holes.push({ object: seen.hidden ? "An object" : show(seen.parts), because: `Snowflake hides ${from.hidden ? "what it reads" : "what reads it"} from this role.` });
      continue;
    }
    input.nodes.push({ name: show(from.parts), kind: from.kind, side: "target" }, { name: show(to.parts), kind: to.kind, side: "target" });
    const isColumn = from.column !== "" && to.column !== "";
    input.edges.push({ from: show(isColumn ? [...from.parts, from.column] : from.parts), to: show(isColumn ? [...to.parts, to.column] : to.parts), kind: isColumn ? "column" : "object", provenance: "database" });
    if (Number(textOf(row, "DISTANCE")) >= MAX_DISTANCE) ends.add(show(to.parts));
  }
  if (ends.size > 0) input.notes.push(`${what}: GET_LINEAGE stops after ${MAX_DISTANCE} steps. Ask it again for what comes after ${[...ends].sort().join(", ")}.`);
  return input;
}

// ---------------------------------------------------------------------------------------------------
// 4. dbt: manifest.json

export function readDbtManifest(content: string, what: string): LineageInput {
  const doc = readYamlOrJson(content, what);
  if (!isRecord(doc) || !isRecord(doc.nodes)) throw new InputError(`${what} is not the manifest.json of dbt: it has no 'nodes'.`);
  const input = emptyLineage();
  const names = new Map<string, string>();
  const has = new Set(["model", "seed", "snapshot", "source", "exposure"]);
  const entries = [...Object.entries(doc.nodes), ...Object.entries(asObject(doc.sources)), ...Object.entries(asObject(doc.exposures))].flatMap(([id, node]) => (isRecord(node) ? [{ id, node }] : []));
  const typeOf = (id: string, node: Raw) => asText(node.resource_type) ?? id.split(".")[0]!;
  for (const { id, node } of entries) {
    const type = typeOf(id, node);
    if (!has.has(type)) continue;
    if (type === "exposure") {
      names.set(id, quoteName([asText(node.name) ?? id]));
      input.nodes.push({ name: names.get(id)!, kind: asText(node.type) ?? "report", side: "external" });
      continue;
    }
    const relation = asText(node.relation_name)?.replaceAll("`", '"');
    const parts = [node.database, node.schema, node.identifier ?? node.alias ?? node.name].map(asText).filter((p): p is string => !!p);
    names.set(id, relation && relation.trim() !== "" ? nameOf(relation, "snowflake") : parts.map((p) => nameOf(p, "snowflake")).join("."));
    // A source of dbt is a table that somebody loads, so somebody has to have listed it, in whatever database it is.
    input.nodes.push({ name: names.get(id)!, kind: type === "source" ? "table" : `dbt ${type}`, side: type === "source" ? "source" : "target" });
  }
  for (const { id, node } of entries) {
    const to = names.get(id);
    const reads = asObject(node.depends_on).nodes;
    if (!to || !Array.isArray(reads)) continue;
    for (const read of reads.map(String)) {
      const from = names.get(read);
      if (from) input.edges.push({ from, to, kind: "object", provenance: "tool", detail: `dbt ${typeOf(id, node)}` });
      else if (has.has(read.split(".")[0]!)) input.holes.push({ object: to, because: `It reads ${read}, which the manifest does not have.` });
    }
  }
  return input;
}

// ---------------------------------------------------------------------------------------------------
// 5. Data contracts (ODCS)

export function readContractLineage(content: string, what: string, provenance: "person" | "tool" = "person", engine: Engine = "oracle"): LineageInput {
  const doc = asObject(readYamlOrJson(content, what)) as Obj;
  if (doc.kind !== "DataContract" || !Array.isArray(doc.schema)) throw new InputError(`${what} is not a data contract with a schema.`);
  const input = emptyLineage();
  for (const table of readTables(doc)) {
    const to = nameOf(table.physicalName, engine);
    input.nodes.push({ name: to, kind: "table", side: "target" });
    const readBy = new Map<string, string[]>();
    for (const { name, raw } of table.columns) {
      const objects = raw.transformSourceObjects;
      if (objects !== undefined && (!Array.isArray(objects) || objects.some((o) => typeof o !== "string" || o.trim() === ""))) throw new InputError(`${what}: transformSourceObjects of ${table.name}.${name} has to be a list of names.`);
      const from = (objects ?? []) as string[];
      if (from.length === 0 && asText(raw.transformLogic)) input.holes.push({ object: `${to}, column ${name}`, because: "The contract says that it is calculated (transformLogic), but not from what (transformSourceObjects)." });
      for (const object of from) readBy.set(object.trim(), [...(readBy.get(object.trim()) ?? []), name]);
    }
    for (const [object, columns] of readBy) input.edges.push({ from: nameOf(object, engine), to, kind: "object", provenance, detail: `for ${columns.join(", ")}` });
  }
  return input;
}

// ---------------------------------------------------------------------------------------------------
// 6. A person, and the file that `reconcile lineage` writes

const MANUAL_FIELDS = ["from", "to", "kind", "detail", "from_kind", "to_kind"];
const EXTERNAL_KINDS = new Set(["report", "application", "script", "spreadsheet", "dashboard", "notebook", "file", "db_link", "other"]);

function oneOfFields(row: Raw, allowed: string[], what: string): void {
  const unknown = Object.keys(row).find((k) => !allowed.includes(k));
  if (unknown) throw new InputError(`${what} has the unknown field '${unknown}'. It can have ${allowed.join(", ")}.`);
}

const listOf = (value: unknown, field: string, what: string): Raw[] => {
  const list = isRecord(value) ? value[field] : undefined;
  if (!Array.isArray(list) || !list.every(isRecord)) throw new InputError(`${what} needs a list called '${field}', and each entry of it is an object.`);
  return list;
};

/** `edges: [{from: SALES.ORDERS, to: "Monthly revenue", to_kind: report}]` */
export function readManualLineage(content: string, what: string, engine: Engine = "oracle"): LineageInput {
  const doc = readYamlOrJson(content, what);
  const input = emptyLineage();
  if (isRecord(doc)) oneOfFields(doc, ["edges"], what);
  for (const [i, row] of listOf(doc, "edges", what).entries()) {
    const at = `${what}: edge ${i + 1}`;
    oneOfFields(row, MANUAL_FIELDS, at);
    if (MANUAL_FIELDS.some((f) => row[f] !== undefined && typeof row[f] !== "string") || !row.from || !row.to) throw new InputError(`${at} needs 'from' and 'to', and every field of it is a text.`);
    const { from, to, kind, detail, from_kind, to_kind } = row as Record<string, string | undefined>;
    if (kind !== undefined && kind !== "object" && kind !== "column") throw new InputError(`${at}: 'kind' has to be object or column.`);
    const [source, target] = [nameOf(from!, engine), nameOf(to!, engine)];
    input.edges.push({ from: source, to: target, kind: kind ?? "object", provenance: "person", ...(detail ? { detail } : {}) });
    const nodeOf = (name: string, of: string | undefined): LineageNode => ({ name, ...(of ? { kind: of } : {}), ...(of && EXTERNAL_KINDS.has(of) ? { side: "external" as const } : {}) });
    if (kind !== "column") input.nodes.push(nodeOf(source, from_kind), nodeOf(target, to_kind));
  }
  return input;
}

export const LINEAGE_FILE = "lineage.json";
const MERGED_FIELDS = ["about", "edges", "nodes", "holes", "dynamic", "notes"];

export const writeLineage = (input: LineageInput): string => `${JSON.stringify({ about: "Written by 'reconcile lineage'. Change its sources, not this file.", ...input }, null, 2)}\n`;

export function readLineage(content: string, what: string): LineageInput {
  let doc: unknown;
  try {
    doc = JSON.parse(content);
  } catch {
    throw new InputError(`${what} is not JSON. It has to be the file that 'reconcile lineage' writes.`);
  }
  if (!isRecord(doc)) throw new InputError(`${what} is not the file that 'reconcile lineage' writes.`);
  oneOfFields(doc, MERGED_FIELDS, what);
  const texts = (field: string): string[] => {
    const list = (doc as Raw)[field] ?? [];
    if (!Array.isArray(list) || !list.every((t) => typeof t === "string")) throw new InputError(`${what}: '${field}' has to be a list of texts.`);
    return list;
  };
  const optional = (row: Raw, fields: string[]) => fields.every((f) => row[f] === undefined || typeof row[f] === "string");
  const edges = listOf(doc, "edges", what).map((e, i): LineageEdge => {
    oneOfFields(e, ["from", "to", "kind", "provenance", "reviewed", "detail"], `${what}: edge ${i + 1}`);
    const provenance = PROVENANCES.find((p) => p === e.provenance);
    if (typeof e.from !== "string" || typeof e.to !== "string" || (e.kind !== "object" && e.kind !== "column") || !provenance || !optional(e, ["detail"]) || (e.reviewed !== undefined && typeof e.reviewed !== "boolean")) {
      throw new InputError(`${what}: edge ${i + 1} needs from, to, a kind (object or column) and a provenance (${PROVENANCES.join(", ")}).`);
    }
    return e as unknown as LineageEdge;
  });
  const nodes = listOf({ nodes: [], ...doc }, "nodes", what).map((n, i): LineageNode => {
    if (typeof n.name !== "string" || !optional(n, ["kind"]) || ![undefined, "source", "target", "external"].includes(n.side as string | undefined)) throw new InputError(`${what}: node ${i + 1} is not one of ours.`);
    return n as unknown as LineageNode;
  });
  const holes = listOf({ holes: [], ...doc }, "holes", what).map((h, i): LineageHole => {
    if (typeof h.object !== "string" || typeof h.because !== "string") throw new InputError(`${what}: hole ${i + 1} is not one of ours.`);
    return h as unknown as LineageHole;
  });
  return { edges, nodes, holes, dynamic: texts("dynamic"), notes: texts("notes") };
}

export const mergeInputs = (inputs: LineageInput[]): LineageInput => ({
  edges: inputs.flatMap((i) => i.edges),
  nodes: inputs.flatMap((i) => i.nodes),
  holes: inputs.flatMap((i) => i.holes),
  dynamic: [...new Set(inputs.flatMap((i) => i.dynamic))],
  notes: [...new Set(inputs.flatMap((i) => i.notes))],
});

// ---------------------------------------------------------------------------------------------------
// Everything together

interface Graph {
  nodes: Set<string>;
  next: Map<string, Set<string>>;
}

const link = (graph: Graph, from: string, to: string): void => {
  graph.nodes.add(from).add(to);
  if (from === to) return;
  if (!graph.next.has(from)) graph.next.set(from, new Set());
  graph.next.get(from)!.add(to);
};
const sorted = (items: Iterable<string>): string[] => [...items].sort();

/** The strongly connected parts (Tarjan), without recursion, because a chain of views can be long. */
function partsOf({ nodes, next }: Graph): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const parts: string[][] = [];
  for (const root of sorted(nodes)) {
    if (index.has(root)) continue;
    const work: Array<{ node: string; rest: string[] }> = [];
    const enter = (node: string) => {
      index.set(node, index.size);
      low.set(node, index.get(node)!);
      stack.push(node);
      onStack.add(node);
      work.push({ node, rest: sorted(next.get(node) ?? []) });
    };
    enter(root);
    while (work.length > 0) {
      const { node, rest } = work.at(-1)!;
      const child = rest.shift();
      if (child !== undefined) {
        if (!index.has(child)) enter(child);
        else if (onStack.has(child)) low.set(node, Math.min(low.get(node)!, index.get(child)!));
        continue;
      }
      work.pop();
      const parent = work.at(-1)?.node;
      if (parent !== undefined) low.set(parent, Math.min(low.get(parent)!, low.get(node)!));
      if (low.get(node) !== index.get(node)) continue;
      const part: string[] = [];
      let member: string;
      do {
        member = stack.pop()!;
        onStack.delete(member);
        part.push(member);
      } while (member !== node);
      parts.push(part.sort());
    }
  }
  return parts;
}

/** What is read first, and by name where the order is free, so that the same lineage always gives the same order. */
function orderOf(graph: Graph): { order: string[]; cycles: string[][] } {
  const parts = partsOf(graph);
  const partOf = new Map(parts.flatMap((part, i) => part.map((node): [string, number] => [node, i])));
  const waits = new Map<number, Set<number>>();
  const users = new Map<number, Set<number>>();
  for (const [from, targets] of graph.next) {
    for (const to of targets) {
      const [a, b] = [partOf.get(from)!, partOf.get(to)!];
      if (a === b) continue;
      waits.set(b, (waits.get(b) ?? new Set()).add(a));
      users.set(a, (users.get(a) ?? new Set()).add(b));
    }
  }
  const byName = (a: number, b: number) => (parts[a]![0]! < parts[b]![0]! ? -1 : 1);
  const order: string[] = [];
  let ready = [...parts.keys()].filter((i) => !waits.has(i)).sort(byName);
  while (ready.length > 0) {
    const later: number[] = [];
    for (const i of ready) {
      order.push(...parts[i]!);
      for (const user of users.get(i) ?? []) {
        const open = waits.get(user)!;
        open.delete(i);
        if (open.size === 0) later.push(user);
      }
    }
    ready = later.sort(byName);
  }
  return { order, cycles: parts.filter((p) => p.length > 1).sort((a, b) => (a[0]! < b[0]! ? -1 : 1)) };
}

export interface LineageOptions {
  engine: Engine;
  mapping?: Mapping;
  inventory?: Inventory;
}

export function buildLineage(inputs: LineageInput[], { engine, mapping, inventory }: LineageOptions): Lineage {
  const all = mergeInputs([...inputs, ...(inventory ? [lineageOfInventory(inventory)] : [])]);
  const schemas = inventory?.schemas ?? mapping?.source.schemas ?? [];
  const holes: LineageHole[] = [...all.holes];
  const names = new Map<string, string[]>();
  const database = inventory?.database ?? mapping?.source.database;
  const keyOf = (parts: string[]) => objectKey(parts, engine, schemas, database);
  const know = (parts: string[]): string => {
    const key = keyOf(parts);
    if (!names.has(key)) names.set(key, engine !== "sqlite" && parts.length === 1 && schemas.length === 1 && key !== nameKey(parts, engine) ? [schemas[0]!, ...parts] : parts);
    return key;
  };
  const tables = mapping?.groups.flatMap((g) => g.tables) ?? [];
  for (const t of tables) [t.from, t.to].forEach(know);
  for (const o of [...(mapping?.outOfScope ?? []), ...(mapping?.manualChecks ?? [])]) know(o.name);
  for (const o of inventory?.objects ?? []) know(o.name);
  const known = [...names.entries()];
  const ends = (a: string[], b: string[]) => b.length < a.length && nameKey(a.slice(-b.length), engine) === nameKey(b, engine);
  const resolved = new Map<string, string>();

  /** `ORDERS` in one source and `SALES.ORDERS` in another are one object, when only one can be meant. */
  const resolve = (parts: string[]): string => {
    const written = nameKey(parts, engine);
    const before = resolved.get(written);
    if (before !== undefined) return before;
    let key = keyOf(parts);
    if (!names.has(key)) {
      const meant = known.filter(([, other]) => ends(other, parts) || ends(parts, other));
      if (meant.length === 1) key = meant[0]![0];
      else if (meant.length > 1) holes.push({ object: showName(parts, engine), because: `It can mean ${meant.map(([, p]) => showName(p, engine)).sort().join(" or ")}. Write its full name.` });
    }
    if (!names.has(key)) names.set(key, parts);
    resolved.set(written, key);
    return key;
  };
  const read = (name: string): string[] => {
    try {
      return parseName(name, engine);
    } catch {
      throw new InputError(`'${name}' in the lineage is not a name.`);
    }
  };
  const objectOf = (name: string, kind: LineageEdge["kind"]): { key: string; column?: string } => {
    const parts = read(name);
    if (kind === "object") return { key: resolve(parts) };
    if (parts.length < 2) throw new InputError(`The lineage has the column '${name}' without its table.`);
    return { key: resolve(parts.slice(0, -1)), column: parts.at(-1)! };
  };
  const show = (key: string): string => showName(names.get(key)!, engine);

  const graph: Graph = { nodes: new Set(), next: new Map() };
  const edges = new Map<string, LineageEdge>();
  /** What something else than an AI says as well. */
  const confirmed = new Set<string>();
  for (const edge of all.edges) {
    const [from, to] = [objectOf(edge.from, edge.kind), objectOf(edge.to, edge.kind)];
    // A package body uses its own package.
    if (from.key === to.key && edge.kind === "object") continue;
    link(graph, from.key, to.key);
    const full = (e: { key: string; column?: string }) => showName([...names.get(e.key)!, ...(e.column === undefined ? [] : [e.column])], engine);
    const complete: LineageEdge = { ...edge, from: full(from), to: full(to) };
    const pair = JSON.stringify([edge.kind, complete.from, complete.to]);
    if (edge.provenance !== "ai" || edge.reviewed === true) confirmed.add(pair);
    const id = JSON.stringify([pair, edge.provenance]);
    const same = edges.get(id);
    edges.set(id, same ? { ...same, ...(same.reviewed || complete.reviewed ? { reviewed: true } : {}) } : complete);
  }
  const sortedEdges = [...edges.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, edge]) => edge);
  for (const e of sortedEdges) {
    if (e.provenance === "ai" && !confirmed.has(JSON.stringify([e.kind, e.from, e.to]))) holes.push({ object: e.to, because: `An AI says that it comes from ${e.from}, and nobody has reviewed that${e.detail ? ` (${e.detail})` : ""}.` });
  }

  const kinds = new Map<string, string>();
  const sides = new Map<string, LineageNode["side"]>();
  for (const node of all.nodes) {
    const key = resolve(read(node.name));
    graph.nodes.add(key);
    if (node.kind && !kinds.has(key)) kinds.set(key, node.kind);
    // When one source knows it as a table of the target, it is one.
    if (node.side && sides.get(key) !== "target") sides.set(key, node.side);
  }
  for (const o of inventory?.objects ?? []) if (o.kind !== "right" && (isTableLike(o.kind) || !kinds.has(keyOf(o.name)))) kinds.set(keyOf(o.name), o.kind);
  const isTarget = (key: string) => sides.get(key) === "target" || (sides.get(key) === undefined && mapping?.target.database !== undefined && names.get(key)!.length === 3 && names.get(key)![0] === mapping.target.database);

  const accounted = new Set([...(mapping?.outOfScope ?? []), ...(mapping?.manualChecks ?? [])].map((o) => keyOf(o.name)));
  const answered = new Set([...(mapping?.outOfScope ?? []), ...(mapping?.manualChecks ?? [])].filter((o) => o.approvedBy).map((o) => keyOf(o.name)));
  for (const name of new Set(all.dynamic)) {
    const key = resolve(read(name));
    if (!answered.has(key)) holes.push({ object: show(key), because: "It uses dynamic SQL, so nobody knows what it reads and writes until a person answers." });
  }
  if (inventory && inventory.schemas.length > 0) {
    const listed = new Set(inventory.objects.map((o) => keyOf(o.name)));
    for (const key of sorted(graph.nodes)) {
      const parts = names.get(key)!;
      if (!listed.has(key) && parts.length === 2 && inventory.schemas.includes(parts[0]!) && sides.get(key) !== "target" && sides.get(key) !== "external" && !tables.some((t) => nameKey(t.to, engine) === key)) holes.push({ object: show(key), because: "The lineage names it, and the list of the source does not have it." });
    }
  }

  const mapped = new Set(tables.flatMap((t) => [keyOf(t.from), keyOf(t.to)]));
  const unlistedObjects = mapping
    ? sorted(graph.nodes)
        .filter((key) => !mapped.has(key) && !accounted.has(key) && !isTarget(key))
        .map((key) => ({ name: show(key), parts: names.get(key)!, ...(kinds.has(key) ? { kind: kinds.get(key)! } : {}) }))
    : [];

  // Foreign keys say what belongs together and what is loaded first, but no data flows along them.
  const related: Graph = { nodes: new Set(graph.nodes), next: new Map([...graph.next].map(([k, v]) => [k, new Set(v)])) };
  for (const o of inventory?.objects ?? []) {
    if (isTableLike(o.kind)) related.nodes.add(keyOf(o.name));
    for (const f of o.foreignKeys) link(related, resolve(f.parent), keyOf(o.name));
  }
  const isTable = (key: string) => !isTarget(key) && sides.get(key) !== "external" && (inventory ? isTableLike(kinds.get(key)) : kinds.get(key) === undefined || isTableLike(kinds.get(key)));
  const group = new Map<string, string>();
  const neighbours = new Map<string, Set<string>>();
  for (const [from, targets] of related.next) for (const to of targets) for (const [a, b] of [[from, to], [to, from]] as const) neighbours.set(a, (neighbours.get(a) ?? new Set()).add(b));
  for (const start of sorted(related.nodes)) {
    if (group.has(start)) continue;
    const open = [start];
    while (open.length > 0) {
      const node = open.pop()!;
      if (group.has(node)) continue;
      group.set(node, start);
      open.push(...(neighbours.get(node) ?? []));
    }
  }
  const members = new Map<string, string[]>();
  for (const key of sorted(related.nodes)) if (isTable(key)) members.set(group.get(key)!, [...(members.get(group.get(key)!) ?? []), key]);
  const { order, cycles } = orderOf(related);
  const place = new Map(order.map((key, i) => [key, i]));

  const impact: Graph = { nodes: new Set(graph.nodes), next: new Map([...graph.next].map(([k, v]) => [k, new Set(v)])) };
  for (const t of tables) link(impact, keyOf(t.from), keyOf(t.to));

  return {
    edges: sortedEdges,
    holes: [...new Map(holes.map((h) => [JSON.stringify(h), h])).values()].sort((a, b) => (a.object < b.object ? -1 : a.object > b.object ? 1 : a.because < b.because ? -1 : 1)),
    unlistedObjects,
    suggestedGroups: [...members.values()].map((keys) => keys.sort((a, b) => place.get(a)! - place.get(b)!).map(show)).sort((a, b) => (a[0]! < b[0]! ? -1 : 1)),
    migrationOrder: order.filter((key) => !isTarget(key) && sides.get(key) !== "external").map(show),
    cycles: cycles.map((c) => c.map(show)),
    notes: all.notes,
    downstreamImpact: (table) => {
      let start: string;
      try {
        start = resolve(parseName(table, engine));
      } catch {
        return undefined;
      }
      if (!impact.nodes.has(start) && !known.some(([key]) => key === start)) return undefined;
      const seen = new Set([start]);
      const open = [start];
      while (open.length > 0) for (const next of impact.next.get(open.pop()!) ?? []) if (!seen.has(next)) open.push(...(seen.add(next), [next]));
      seen.delete(start);
      return sorted(seen).map((key) => ({ name: show(key), ...(kinds.has(key) ? { kind: kinds.get(key)! } : {}) }));
    },
  };
}
