/**
 * What is counted and summed on both sides: rows and keys for each slice, totals for each group, broken
 * relationships, and the figures people know. Each database calculates its own side, and only the small
 * results are compared.
 */
import { targetColumn, type Figure, type Group, type Mapping, type PlainValue, type Relation, type SliceSize, type TableMapping } from "./mapping.ts";
import { isCalendarSlice } from "./moments.ts";
import { plainKey, type Engine } from "./names.ts";
import { add, readDecimal, sameNumber, writeDecimal } from "./numbers.ts";

export type Check =
  | { id: string; kind: "counts"; table: TableMapping }
  | { id: string; kind: "left-out"; table: TableMapping }
  | { id: string; kind: "totals"; table: TableMapping; total: TableMapping["totals"][number] }
  | { id: string; kind: "relation"; relation: Relation }
  | { id: string; kind: "figure"; figure: Figure };

/** For each check the parts (a slice, a status) with their numbers. A check that did not run is missing. */
export type Measured = Map<string, Map<string, Record<string, string>>>;

/** How a missing value is named as a part. */
export const NO_VALUE = "(none)";

/** Stands for a part that should be a slice of the calendar and is not one. */
export const INVALID_SLICE = "[invalid-slice]";

/** Whether a report may print this name of a slice. Text in a date column would come through as a part of itself. */
export const isSlice = (part: string, size?: SliceSize): boolean => part === "" || part === NO_VALUE || isCalendarSlice(part, size);
export const publicSlice = (part: string, size?: SliceSize): string => (isSlice(part, size) ? part : INVALID_SLICE);

/** The ids depend on the order in the mapping. A result says with which mapping it was made. */
export function checksOf(group: Group): Check[] {
  const checks: Array<Check extends infer C ? (C extends Check ? Omit<C, "id"> : never) : never> = [
    ...group.tables.flatMap((table) => [
      { kind: "counts" as const, table },
      ...(table.onlyRows ? [{ kind: "left-out" as const, table }] : []),
      ...table.totals.map((total) => ({ kind: "totals" as const, table, total })),
    ]),
    ...group.relations.map((relation) => ({ kind: "relation" as const, relation })),
    ...group.figures.map((figure) => ({ kind: "figure" as const, figure })),
  ];
  return checks.map((check, i) => ({ ...check, id: `c${i + 1}` }) as Check);
}

export interface SideOfTable {
  name: string[];
  column: (sourceColumn: string) => string;
  onlyRows?: string;
}

export const sideOf = (table: TableMapping, which: "source" | "target", mapping: Pick<Mapping, "source" | "target">): SideOfTable =>
  which === "source"
    ? { name: table.from, column: (c) => c, onlyRows: table.onlyRows?.source }
    : { name: table.to, column: (c) => targetColumn(table, c, mapping.source.engine, mapping.target.engine), onlyRows: table.onlyRows?.target };

const DATE_LENGTH: Record<SliceSize, number> = { year: 4, month: 7, day: 10 };
export const dateLength = (size: SliceSize): number => DATE_LENGTH[size];

const partOf = (value: PlainValue): string => (value === null ? NO_VALUE : typeof value === "boolean" ? String(Number(value)) : String(value));

/** The groups of the source under the names they are expected to have in the target. */
function rename(parts: Map<string, Record<string, string>>, table: TableMapping, column: string, engine: Engine): Map<string, Record<string, string>> {
  const pairs = table.expected.filter((e) => plainKey(e.column, engine) === plainKey(column, engine)).flatMap((e) => e.pairs ?? []);
  if (pairs.length === 0) return parts;
  const names = new Map(pairs.map((p) => [partOf(p.from), partOf(p.to)]));
  const out = new Map<string, Record<string, string>>();
  for (const [part, numbers] of parts) {
    const name = names.get(part) ?? part;
    const known = out.get(name);
    out.set(name, known ? Object.fromEntries(Object.entries(numbers).map(([k, v]) => [k, sum(known[k] ?? "", v)])) : numbers);
  }
  return out;
}

function sum(a: string, b: string): string {
  const [x, y] = [readDecimal(a), readDecimal(b)];
  return x && y ? writeDecimal(add(x, y)) : x ? a : b;
}

export interface PartDifference {
  part: string;
  /** `rows`, `keys`, `sum1`, ... Missing when only one side has the part. */
  measure?: string;
  source?: string;
  target?: string;
}

const same = (a: string, b: string, tolerance: number): boolean => {
  const [x, y] = [readDecimal(a), readDecimal(b)];
  return x && y ? sameNumber(x, y, tolerance) : a.trim() === b.trim();
};

const isCount = (text: string | undefined): boolean => text !== undefined && /^\d+$/.test(text.trim());
/** A sum of nothing is NULL, which comes back as an empty text. It has to be there all the same. */
const isAmount = (text: string | undefined): boolean => text !== undefined && (text.trim() === "" || readDecimal(text) !== undefined);

/** Whether every part of a check has all of its numbers. One that is missing, or is no number, must never look like a match. */
function isMeasured(check: Check, parts: Map<string, Record<string, string>>): boolean {
  const isWhole = check.kind === "relation" || check.kind === "left-out" || (check.kind === "counts" && !check.table.slices);
  if (isWhole && !parts.has("")) return false;
  return [...parts.values()].every((numbers) => {
    if (check.kind === "relation") return isCount(numbers.broken);
    if (check.kind === "figure") return isAmount(numbers.value);
    if (!isCount(numbers.rows)) return false;
    if (check.kind === "counts") {
      if (check.table.key.length === 0) return true;
      if (numbers.keys === undefined) return false;
      if (BigInt(numbers.rows!) === 0n) return numbers.keys.trim() === "" || numbers.keys.trim() === "0";
      return isCount(numbers.keys);
    }
    return check.kind !== "totals" || check.total.sum.every((_, i) => isAmount(numbers[`sum${i + 1}`]));
  });
}

/** Undefined when one side has no result for the check, or not all of its numbers. */
export function compareCheck(check: Check, source: Measured, target: Measured, engine: Engine): { parts: number; differences: PartDifference[] } | undefined {
  let [before, after] = [source.get(check.id), target.get(check.id)];
  if (!before || !after) return undefined;
  if (!isMeasured(check, before) || !isMeasured(check, after)) return undefined;
  if (check.kind === "totals") before = rename(before, check.table, check.total.by, engine);
  const tolerance = check.kind === "totals" ? check.total.tolerance : check.kind === "figure" ? check.figure.tolerance : 0;
  const parts = [...new Set([...before.keys(), ...after.keys()])].sort();
  const differences: PartDifference[] = [];
  for (const part of parts) {
    const [a, b] = [before.get(part), after.get(part)];
    if (!a || !b) {
      differences.push({ part, source: a && Object.values(a).join(", "), target: b && Object.values(b).join(", ") });
      continue;
    }
    for (const measure of new Set([...Object.keys(a), ...Object.keys(b)])) {
      // Rows are counted exactly. The tolerance is for amounts.
      if (!same(a[measure] ?? "", b[measure] ?? "", measure === "rows" ? 0 : tolerance)) differences.push({ part, measure, source: a[measure], target: b[measure] });
    }
  }
  // Where a figure has no number on both sides, nobody knows whether it matches. Differences in its other parts count all the same.
  if (check.kind === "figure" && differences.length === 0 && [...before.values()].some((a) => a.value!.trim() === "")) return undefined;
  return { parts: parts.length, differences };
}
