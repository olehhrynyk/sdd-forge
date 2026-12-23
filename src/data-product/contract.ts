/** The tables and columns of a data contract, including columns inside other columns. */
import type { Path } from "./json-schema.ts";

export type Obj = Record<string, unknown>;
export const asObject = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {});
export const asText = (v: unknown): string | undefined => (v === undefined || v === null || typeof v === "object" ? undefined : String(v));
/** The objects of a list, each with its place in it. */
export const entriesOf = (v: unknown): Array<{ raw: Obj; index: number }> =>
  Array.isArray(v) ? v.flatMap((raw, index) => (typeof raw === "object" && raw !== null && !Array.isArray(raw) ? [{ raw: raw as Obj, index }] : [])) : [];

export interface Column {
  /** With the names around it: `address.street`, or `tags[]` for what is in a list. */
  name: string;
  physicalName: string;
  raw: Obj;
  path: Path;
  /** The column this one is inside of. */
  parent?: Column;
}

export interface Table {
  name: string;
  physicalName: string;
  raw: Obj;
  path: Path;
  /** A column comes before the columns inside it. */
  columns: Column[];
}

function readColumns(list: unknown, path: Path, parent?: Column): Column[] {
  return entriesOf(list).flatMap(({ raw, index }) => {
    const name = asText(raw.name) ?? `#${index + 1}`;
    const column = { name: parent ? `${parent.name}.${name}` : name, physicalName: asText(raw.physicalName) ?? name, raw, path: [...path, index], parent };
    return [column, ...readInner(column)];
  });
}

/** Columns inside an object, a list (`items`) or a map (`map.key`, `map.value`). */
function readInner(parent: Column): Column[] {
  const map = asObject(parent.raw.map);
  const parts = [
    { inner: parent.raw.items, at: ["items"], suffix: "[]" },
    { inner: map.key, at: ["map", "key"], suffix: "{key}" },
    { inner: map.value, at: ["map", "value"], suffix: "{value}" },
  ].flatMap(({ inner, at, suffix }) => {
    const raw = asObject(inner);
    if (Object.keys(raw).length === 0) return [];
    const column = { name: `${parent.name}${suffix}`, physicalName: suffix, raw, path: [...parent.path, ...at], parent };
    return [column, ...readInner(column)];
  });
  return [...readColumns(parent.raw.properties, [...parent.path, "properties"], parent), ...parts];
}

export function readTables(doc: Obj): Table[] {
  return entriesOf(doc.schema).map(({ raw, index }) => {
    const name = asText(raw.name) ?? `#${index + 1}`;
    const path = ["schema", index];
    return { name, physicalName: asText(raw.physicalName) ?? name, raw, path, columns: readColumns(raw.properties, [...path, "properties"]) };
  });
}

/** Who answers for a contract or a Bitol product: the member with the role owner, else the team. */
export function ownerOf(doc: Obj): string | undefined {
  // Up to ODCS 3.0 the team is the list of members itself.
  const members = entriesOf(Array.isArray(doc.team) ? doc.team : asObject(doc.team).members);
  const owner = members.find(({ raw }) => /owner/i.test(asText(raw.role) ?? ""))?.raw;
  return asText(owner?.username) ?? asText(owner?.name) ?? asText(asObject(doc.team).name);
}
