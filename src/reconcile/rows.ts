/**
 * Compares every row: first a hash of each row, then the cells of the rows whose hash differs. It holds the
 * keys and hashes in memory, so it is for what fits on one machine.
 */
import crypto from "node:crypto";
import { canBeApproved, canonical, kindsOfChange, type Value } from "./changes.ts";
import type { Expected, PlainValue } from "./mapping.ts";

/** One value for each compared column, in the same order on both sides. */
export type Row = Value[];

export interface RowSpec {
  /** Names of the source. */
  columns: string[];
  /** Places of the key in `columns`. */
  key: number[];
  expected: Array<{ at: number; expected: Expected }>;
}

export interface Sample {
  key?: string[];
  source?: string | null;
  target?: string | null;
}

export interface ChangedCells {
  column: string;
  kind: string;
  rows: number;
  samples: Sample[];
}

export interface RowResult {
  source: number;
  target: number;
  missing: { rows: number; samples: Sample[] };
  extra: { rows: number; samples: Sample[] };
  /** Keys that belong to more than one row. Their rows are not compared. */
  twiceInSource: { rows: number; samples: Sample[] };
  twiceInTarget: { rows: number; samples: Sample[] };
  changed: ChangedCells[];
  /** For each expected difference the number of rows where it occurred. */
  expected: Map<string, number>;
  /** Rows whose key is not complete, where they cannot be compared because of that. */
  withoutKey?: { source: number; target: number };
  /** Order-independent SHA-256 of every compared discrepancy (keys and values), never shown to agents. */
  digest: string;
}

/** Enough to find the cause. The report has the full number. */
export const MAX_SAMPLES = 100;

/** A SHA-256 that stands for all discrepancies, whatever their order. */
export class Digest {
  private readonly items: string[] = [];
  add(value: unknown): void {
    this.items.push(crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex"));
  }
  finish(): string {
    return crypto.createHash("sha256").update(this.items.sort().join("\n")).digest("hex");
  }
}

/** The cells that differ, for each column together with others that could have the same causes. */
export class CellGroups {
  private readonly cells = new Map<number, Map<string, { kinds: string[]; rows: number; samples: Sample[] }>>();

  add(at: number, kinds: string[], rows: number, sample: () => Sample): void {
    if (!this.cells.has(at)) this.cells.set(at, new Map());
    const group = this.cells.get(at)!.get(kinds.join(" ")) ?? { kinds, rows: 0, samples: [] };
    this.cells.get(at)!.set(kinds.join(" "), group);
    group.rows += rows;
    if (group.samples.length < MAX_SAMPLES) group.samples.push(sample());
  }

  finish(columns: string[]): ChangedCells[] {
    return [...this.cells].sort(([a], [b]) => a - b).flatMap(([i, groups]) => {
      const fits = new Map<string, number>();
      for (const { kinds, rows } of groups.values()) for (const kind of kinds) if (canBeApproved(kind)) fits.set(kind, (fits.get(kind) ?? 0) + rows);
      const byKind = new Map<string, ChangedCells>();
      for (const { kinds, rows, samples } of groups.values()) {
        // Of all kinds that fit, the one that explains most rows of the column.
        const kind = kinds.reduce((best, k) => ((fits.get(k) ?? 0) > (fits.get(best) ?? 0) ? k : best), kinds[0]!);
        const known = byKind.get(kind) ?? { column: columns[i]!, kind, rows: 0, samples: [] };
        byKind.set(kind, { ...known, rows: known.rows + rows, samples: [...known.samples, ...samples].slice(0, MAX_SAMPLES) });
      }
      return [...byKind.values()].sort((a, b) => b.rows - a.rows);
    });
  }
}

const toValue = (v: PlainValue): Value => (typeof v === "boolean" ? BigInt(v) : typeof v === "number" && Number.isInteger(v) ? BigInt(v) : v);
export const show = (v: Value): string | null => (v === null ? null : v instanceof Uint8Array ? `0x${Buffer.from(v).toString("hex")}` : String(v));

/** Whether a key is stored as a number or as text is a difference of the column, not of every row. */
const keyOf = (row: Row, key: number[]): string => JSON.stringify(key.map((i) => (row[i] === null ? null : canonical(row[i]!).slice(1))));
const hashOf = (row: Row): string => crypto.createHash("md5").update(JSON.stringify(row.map(canonical))).digest("base64");

export function compareRows(source: () => Iterable<Row>, target: () => Iterable<Row>, spec: RowSpec): RowResult {
  const pairs = new Map<number, Map<string, { to: Value; id: string }>>();
  const occurred = new Map(spec.expected.map(({ expected }) => [expected.id, 0]));
  const count = (id: string) => occurred.set(id, occurred.get(id)! + 1);
  for (const { at, expected } of spec.expected) {
    for (const { from, to } of expected.pairs ?? []) {
      if (!pairs.has(at)) pairs.set(at, new Map());
      pairs.get(at)!.set(canonical(toValue(from)), { to: toValue(to), id: expected.id });
    }
  }
  /** The row as it should be in the target. */
  const translate = (row: Row, onPair?: (id: string) => void): Row => {
    if (pairs.size === 0) return row;
    return row.map((value, i) => {
      const pair = pairs.get(i)?.get(canonical(value));
      if (pair) onPair?.(pair.id);
      return pair ? pair.to : value;
    });
  };

  const digest = new Digest();
  const hashItem = (value: unknown) => digest.add(value);
  const finalizeDigest = () => {
    result.digest = digest.finish();
    return result;
  };
  const result: RowResult = {
    source: 0,
    target: 0,
    missing: { rows: 0, samples: [] },
    extra: { rows: 0, samples: [] },
    twiceInSource: { rows: 0, samples: [] },
    twiceInTarget: { rows: 0, samples: [] },
    changed: [],
    expected: occurred,
    digest: "",
  };
  const note = (into: { rows: number; samples: Sample[] }, rows: number, sample: () => Sample) => {
    into.rows += rows;
    if (into.samples.length < MAX_SAMPLES) into.samples.push(sample());
  };

  if (spec.key.length === 0) {
    const balance = new Map<string, number>();
    for (const row of source()) {
      result.source++;
      const hash = hashOf(translate(row, count));
      balance.set(hash, (balance.get(hash) ?? 0) + 1);
    }
    for (const row of target()) {
      result.target++;
      const hash = hashOf(row);
      balance.set(hash, (balance.get(hash) ?? 0) - 1);
    }
    for (const [hash, n] of balance.entries()) {
      if (n > 0) {
        result.missing.rows += n;
        hashItem(["keyless-missing", hash, n]);
      }
      if (n < 0) {
        result.extra.rows -= n;
        hashItem(["keyless-extra", hash, -n]);
      }
    }
    return finalizeDigest();
  }

  const read = (rows: Iterable<Row>, which: "source" | "target") => {
    const hashes = new Map<string, string>();
    const twice = new Set<string>();
    for (const raw of rows) {
      result[which]++;
      const row = which === "source" ? translate(raw, count) : raw;
      const key = keyOf(row, spec.key);
      if (hashes.has(key)) twice.add(key);
      else hashes.set(key, hashOf(row));
    }
    for (const key of twice) {
      hashItem([`twice-${which}`, key]);
      note(which === "source" ? result.twiceInSource : result.twiceInTarget, 1, () => ({ key: JSON.parse(key) }));
    }
    return { hashes, twice };
  };
  const before = read(source(), "source");
  const after = read(target(), "target");
  const changed = new Map<string, Row | undefined>();
  for (const [key, hash] of before.hashes) {
    const other = after.hashes.get(key);
    if (other === undefined) {
      hashItem(["missing", key]);
      note(result.missing, 1, () => ({ key: JSON.parse(key) }));
    } else if (other !== hash && !before.twice.has(key) && !after.twice.has(key)) changed.set(key, undefined);
  }
  for (const key of after.hashes.keys()) {
    if (!before.hashes.has(key)) {
      hashItem(["extra", key]);
      note(result.extra, 1, () => ({ key: JSON.parse(key) }));
    }
  }
  if (changed.size === 0) return finalizeDigest();

  for (const raw of source()) {
    const row = translate(raw);
    const key = keyOf(row, spec.key);
    if (changed.has(key)) changed.set(key, row);
  }
  const approved = spec.expected.filter(({ expected }) => expected.change);
  const cells = new CellGroups();
  for (const row of target()) {
    const key = keyOf(row, spec.key);
    const old = changed.get(key);
    if (!old) continue;
    for (const [i, value] of row.entries()) {
      if (canonical(old[i]!) === canonical(value)) continue;
      const kinds = kindsOfChange(old[i]!, value);
      const approval = approved.find(({ at, expected }) => at === i && kinds.includes(expected.change!));
      if (approval) {
        count(approval.expected.id);
        continue;
      }
      hashItem(["cell", spec.columns[i]!, key, canonical(old[i]!), canonical(value)]);
      cells.add(i, kinds, 1, () => ({ key: JSON.parse(key), source: show(old[i]!), target: show(value) }));
    }
  }

  result.changed = cells.finish(spec.columns);
  return finalizeDigest();
}
