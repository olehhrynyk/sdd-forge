/**
 * Compares rows with reladiff, which knows many databases. We write the plan and a script that is always the same. A person or CI
 * runs it with their own login, which we never see. Then we read what it wrote.
 *
 * Values are only in `private/*.diff.jsonl`. Every file says the SHA-256 of the next one: reladiff.complete.json of each
 * manifest, and each manifest of its lines. A result that is not complete, was changed, or belongs to another mapping, run or
 * cut-off is refused as a whole. Whoever can write all of these files can still invent a result, so Gate 6 does not trust them.
 */
import crypto from "node:crypto";
import path from "node:path";
import { formatPath } from "../data-product/check.ts";
import { SchemaValidator } from "../data-product/json-schema.ts";
import { kindsOfCellChange } from "./changes.ts";
import { readPlainFile } from "./files.ts";
import { targetColumn, type Mapping, type PlainValue, type TableMapping } from "./mapping.ts";
import { readMoment } from "./moments.ts";
import { plainKey, type Engine } from "./names.ts";
import { readDecimal, sameNumber, writeDecimal } from "./numbers.ts";
import RUNNER from "./reladiff_runner.py" with { type: "text" };
import { ResultError } from "./results.ts";
import { CellGroups, Digest, MAX_SAMPLES, type RowResult, type Sample } from "./rows.ts";
import type { Tracking } from "./sql.ts";

export const RELADIFF_FOLDER = "reladiff";
export const RELADIFF_PLAN_FILE = "reladiff.plan.json";
export const RELADIFF_RUNNER_FILE = "reladiff_runner.py";
export const RELADIFF_COMPLETE_FILE = "reladiff.complete.json";
export const RELADIFF_PRIVATE_FOLDER = "private";
/** The same text for every mapping, so nothing of a mapping can become code. */
export const RELADIFF_RUNNER: string = RUNNER;
const FORMAT = "1.0.0";
const RELADIFF_VERSION = "0.6.0";

// ---------------------------------------------------------------------------------------------------
// The plan

export interface ReladiffTable {
  /** Names the files of this table. */
  slug: string;
  group: string;
  from: string;
  to: string;
  fromPath: string[];
  toPath: string[];
  tableSha: string;
  depth: string;
  keys: Array<{ column: string; type: string }>;
  columnRenames: Array<{ from: string; to: string }>;
  skippedColumns: string[];
  /** The condition for the rows, which is the same on both sides. */
  onlyRows: string | null;
  expected: Array<{ id: string; column: string; pairs: Array<{ from: PlainValue; to: PlainValue }> | null; change: string | null; atMost: { rows: number } | { share: number } | null }>;
  eligible: boolean;
  ineligibleReason: string | null;
}

export interface ReladiffPlan {
  version: string;
  mappingSha: string;
  run: string | null;
  cutOff: string | null;
  sourceEngine: Engine;
  targetEngine: Engine;
  /** The script reads one thing at a time, in one transaction, so that everything is as of one moment. That is never too much. */
  maxParallelReads: number | null;
  tables: ReladiffTable[];
}

const slugOf = (table: TableMapping, index: number): string =>
  `t${index + 1}-${table.to.at(-1)!.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-+|-+$/g, "")}`.replace(/-$/, "");

/** reladiff puts names into quotes, and does not look for quotes in them. */
const hasQuote = (name: string): boolean => /["'`\\]/.test(name);

function whyNotEligible(table: TableMapping): string | null {
  if (table.key.length === 0) return "It has no key, so nobody can say which rows belong together.";
  if (table.depth === "structure") return "The mapping compares only its structure.";
  if (table.onlyRows && table.onlyRows.source?.trim() !== table.onlyRows.target?.trim()) return "'only_rows' does not have the same condition on both sides, so both would not show the same rows.";
  if ([...table.from, ...table.to].some(hasQuote)) return "Its name has a quote or a backslash in it, which reladiff cannot write.";
  return null;
}

export function buildReladiffPlan(mapping: Mapping, tracking: Tracking = {}): ReladiffPlan {
  return {
    version: FORMAT,
    mappingSha: mapping.sha,
    run: tracking.run ?? null,
    cutOff: tracking.cutOff ?? null,
    sourceEngine: mapping.source.engine,
    targetEngine: mapping.target.engine,
    maxParallelReads: mapping.maxParallelReads ?? null,
    tables: mapping.groups.flatMap((g) => g.tables).map((table, i): ReladiffTable => {
      const ineligibleReason = whyNotEligible(table);
      return {
        slug: slugOf(table, i),
        group: table.group,
        from: table.label,
        to: table.toLabel,
        fromPath: table.from,
        toPath: table.to,
        tableSha: table.sha,
        depth: table.depth,
        keys: table.key.map((k) => ({ column: k.column, type: k.type })),
        columnRenames: table.renamed.map((r) => ({ from: r.from, to: r.to })),
        skippedColumns: table.skipped.map((s) => s.column),
        onlyRows: (ineligibleReason === null && table.onlyRows?.source?.trim()) || null,
        expected: table.expected.map((e) => ({ id: e.id, column: e.column, pairs: e.pairs ?? null, change: e.change ?? null, atMost: e.atMost ?? null })),
        eligible: ineligibleReason === null,
        ineligibleReason,
      };
    }),
  };
}

// ---------------------------------------------------------------------------------------------------
// The result

const text = { type: "string", minLength: 1, maxLength: 1000 };
const sha256 = { type: "string", pattern: "^[0-9a-f]{64}$" };
const rows = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const orNull = (type: string) => ({ type: [type, "null"] });
const object = (properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
const list = (items: unknown) => ({ type: "array", items });

const ORIGIN = { completed: { const: true }, version: { const: FORMAT }, mappingSha: text, planSha256: sha256, sourceEngine: text, targetEngine: text, run: orNull("string"), cutOff: orNull("string"), started: text, finished: text };

/** Canonical sorted-key JSON matching Python's `json.dumps(..., sort_keys=True, separators=(",", ":"), ensure_ascii=False)`. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export const planShaOf = (plan: ReladiffPlan): string => hashOf(canonicalJson(plan));

/** Why the rows of a table were not compared. The script writes the word, and never a sentence. */
const NOT_COMPARED: Record<string, string> = {
  "no-table": "The table is missing on one side.",
  "unknown-column": "The mapping names a column that the source does not have.",
  "missing-column": "This needs a column that the target does not have.",
  "same-target": "Two columns of the source would become the same column of the target. Give each its own name in 'columns'.",
  "ambiguous-column": "Two distinct columns collide under this database's identifier folding rules and cannot be unambiguously projected.",
  name: "The name of a column it needs has a quote or a backslash in it, which reladiff cannot write.",
  "key-type": "reladiff cannot use the type of the key. It takes whole numbers and UUIDs, and texts everywhere but in MySQL.",
  "key-text": "The key has texts with other signs than letters from A to Z, digits, spaces, '-' and '_', which reladiff cannot sort.",
  "pair-type": "'pairs' are only for texts and numbers here.",
  "not-every-row": "reladiff did not look at every row. For texts as keys, the databases sort in different ways. Or rows were written in between.",
};
/** Why a match in a column would prove nothing. */
const LOSSY: Record<string, string> = {
  type: "reladiff does not know its type, or cannot compare the types of both sides.",
  float: "Its numbers are not exact, and each database writes them in another way. Compare its sum in 'totals', with a tolerance.",
  zone: "Only one side has a time zone.",
  digits: "It has more digits than reladiff compares.",
  "null-text": "It has the text '<null>', which reladiff cannot tell from NULL.",
  separator: "It has a '|' in its texts, and so has another column. reladiff would not see a part that moved from one to the other.",
  length: "It has texts of more than 1024 bytes, and reladiff cuts them off in Oracle.",
  characters: "It has characters that reladiff loses when it reads them.",
  name: "Its name has a quote or a backslash in it, which reladiff cannot write.",
};
const STATS = { sourceRows: rows, targetRows: rows, sourceDuplicateKeys: rows, targetDuplicateKeys: rows, sourceNullKeys: rows, targetNullKeys: rows, onlyInSource: rows, onlyInTarget: rows };
const COLUMNS = { type: ["array", "null"], items: object({ name: text, type: { type: "string", maxLength: 200 } }) };

export interface ReladiffColumn {
  name: string;
  type: string;
}
interface Origin {
  mappingSha: string;
  planSha256: string;
  sourceEngine: string;
  targetEngine: string;
  run: string | null;
  cutOff: string | null;
  started: string;
  finished: string;
}
interface Complete extends Origin {
  tables: Array<{ slug: string; manifestSha256: string }>;
}
interface Manifest extends Origin {
  tableSha: string;
  group: string;
  from: string;
  to: string;
  columnsOrder: Array<{ source: string; target: string; family: string }>;
  sourceSchema: ReladiffColumn[] | null;
  targetSchema: ReladiffColumn[] | null;
  lossyColumns: Array<{ column: string; because: string }>;
  notCompared: string | null;
  stats: Record<keyof typeof STATS, number> | null;
  pairChecks: Array<{ id: string; pair: number; sourceRows: number; comparableRows: number; unchangedRows: number }>;
  diffFile: string | null;
  diffSha256: string | null;
  diffLines: number;
}

const COMPLETE_SCHEMA = new SchemaValidator(object({ ...ORIGIN, reladiff: { const: RELADIFF_VERSION }, tables: list(object({ slug: text, manifestSha256: sha256 })) }) as never, "the result");
const MANIFEST_SCHEMA = new SchemaValidator(
  object({
    ...ORIGIN,
    tableSha: text,
    group: text,
    from: text,
    to: text,
    columnsOrder: list(object({ source: text, target: text, family: { enum: ["number", "text", "time", "uuid", "exact"] } })),
    sourceSchema: COLUMNS,
    targetSchema: COLUMNS,
    lossyColumns: list(object({ column: text, because: { enum: Object.keys(LOSSY) } })),
    notCompared: { enum: [null, ...Object.keys(NOT_COMPARED)] },
    stats: { anyOf: [{ type: "null" }, object(STATS)] },
    pairChecks: list(object({ id: text, pair: rows, sourceRows: rows, comparableRows: rows, unchangedRows: rows })),
    diffFile: orNull("string"),
    diffSha256: { anyOf: [{ type: "null" }, sha256] },
    diffLines: rows,
  }) as never,
  "a manifest",
);

export interface ReladiffTableResult {
  sourceColumns?: ReladiffColumn[];
  targetColumns?: ReladiffColumn[];
  /** Why the rows were not compared. Then there are no `rows`. */
  because?: string;
  rows?: RowResult;
  lossy: Array<{ column: string; because: string }>;
  ms: number;
}

export interface ReladiffResult {
  started: string;
  tables: Map<TableMapping, ReladiffTableResult>;
  /** Why a table is not in the result. */
  missing: Map<TableMapping, string>;
}

const hashOf = (content: string): string => crypto.createHash("sha256").update(content).digest("hex");

/** `folder` is what the person named. Every other name comes from the mapping, and never from a file in it. */
export function readReladiffResult(folder: string, mapping: Mapping, tracking: Tracking, workspace?: string): ReladiffResult {
  const read = (...names: string[]): string => {
    const content = readPlainFile(path.join(folder, ...names), workspace);
    return content ?? refuse(names.join("/"), names[0] === RELADIFF_COMPLETE_FILE ? `is not there, so the comparison has not finished without an error. Run ${RELADIFF_RUNNER_FILE} again.` : "is missing.");
  };
  const plan = buildReladiffPlan(mapping, tracking);
  const parse = <T extends Origin>(name: string, content: string, schema: SchemaValidator): T => {
    let value: unknown;
    try {
      value = JSON.parse(content);
    } catch {
      return refuse(name, "is not JSON.");
    }
    // Only where the problem is. What is there can be anything.
    const issue = schema.validate(value)[0];
    if (issue) refuse(name, `is not a finished result of ${RELADIFF_RUNNER_FILE}${issue.path.length > 0 ? `: look at ${formatPath(issue.path)}` : ""}.`);
    const origin = value as T;
    checkOrigin(origin, name, mapping, tracking);
    return origin;
  };

  const complete = parse<Complete>(RELADIFF_COMPLETE_FILE, read(RELADIFF_COMPLETE_FILE), COMPLETE_SCHEMA);
  const tables = new Map<TableMapping, ReladiffTableResult>();
  const missing = new Map<TableMapping, string>();
  const listed = new Map(complete.tables.map((t) => [t.slug, t.manifestSha256]));
  const expected = plan.tables.filter((t) => t.eligible).map((t) => t.slug);
  if (listed.size !== complete.tables.length || [...listed.keys()].some((slug) => !expected.includes(slug))) refuse(RELADIFF_COMPLETE_FILE, "names a table that the plan does not have.");

  for (const [i, table] of mapping.groups.flatMap((g) => g.tables).entries()) {
    const { slug, eligible, ineligibleReason } = plan.tables[i]!;
    if (!eligible || !listed.has(slug)) {
      missing.set(table, ineligibleReason ?? "It is not in the result of reladiff.");
      continue;
    }
    const name = `${slug}.manifest.json`;
    const content = read(name);
    if (hashOf(content) !== listed.get(slug)) refuse(name, `is not the one that ${RELADIFF_COMPLETE_FILE} is about. Somebody changed it, or it is from another run.`);
    const manifest = parse<Manifest>(name, content, MANIFEST_SCHEMA);
    if (manifest.tableSha !== table.sha || manifest.group !== table.group || manifest.from !== table.label || manifest.to !== table.toLabel) refuse(name, "is about another table, or another version of its mapping.");
    const problem = problemWithColumns(manifest, table, mapping);
    if (problem) refuse(name, problem);
    const result: ReladiffTableResult = {
      ...(manifest.sourceSchema ? { sourceColumns: manifest.sourceSchema } : {}),
      ...(manifest.targetSchema ? { targetColumns: manifest.targetSchema } : {}),
      lossy: manifest.lossyColumns.map((l) => ({ column: l.column, because: LOSSY[l.because]! })),
      ms: readMoment(manifest.finished)! - readMoment(manifest.started)!,
    };
    if (manifest.notCompared !== null) {
      if (manifest.stats || manifest.diffFile !== null) refuse(name, "says that the rows were not compared, and has a result of them.");
      result.because = NOT_COMPARED[manifest.notCompared]!;
    } else {
      const file = `${RELADIFF_PRIVATE_FOLDER}/${slug}.diff.jsonl`;
      // The name is ours, so nothing outside of the folder can be read.
      if (!manifest.stats || manifest.diffFile !== file) refuse(name, "does not say where its lines are.");
      const lines = read(RELADIFF_PRIVATE_FOLDER, `${slug}.diff.jsonl`);
      if (hashOf(lines) !== manifest.diffSha256) refuse(file, `is not the one that ${name} is about. Somebody changed it.`);
      result.rows = judgeLines(lines, manifest, table, mapping, { lines: file, manifest: name });
    }
    tables.set(table, result);
  }
  const earliestStart = Math.min(
    readMoment(complete.started)!,
    ...[...tables.values()].length === 0 ? [] : [],
  );
  let minStartMs = earliestStart;
  for (const [i] of mapping.groups.flatMap((g) => g.tables).entries()) {
    const { slug, eligible } = plan.tables[i]!;
    if (!eligible || !listed.has(slug)) continue;
    const manifest = JSON.parse(read(`${slug}.manifest.json`)) as Manifest;
    const ms = readMoment(manifest.started);
    if (ms !== undefined && ms < minStartMs) minStartMs = ms;
  }
  return { started: new Date(minStartMs).toISOString(), tables, missing };
}

function refuse(name: string, problem: string): never {
  throw new ResultError(`${name} ${problem}`);
}

function checkOrigin(origin: Origin, name: string, mapping: Mapping, tracking: Tracking): void {
  const again = "Write the plan again with 'reconcile reladiff', and run it.";
  if (origin.mappingSha !== mapping.sha) refuse(name, `was made with another version of the mapping. ${again}`);
  if (origin.sourceEngine !== mapping.source.engine || origin.targetEngine !== mapping.target.engine) refuse(name, `is about other databases than the mapping. ${again}`);
  if (origin.run !== (tracking.run ?? null)) refuse(name, `belongs to another run than ${tracking.run ?? "this one, which has no name"}. Say the same --run for both. ${again}`);
  const moment = (cutOff: string | null | undefined) => (cutOff ? readMoment(cutOff) : undefined);
  if ((origin.cutOff === null) !== (tracking.cutOff === undefined) || moment(origin.cutOff) !== moment(tracking.cutOff)) refuse(name, `was read as of another moment than ${tracking.cutOff ?? "one that nobody named"}. Say the same --cut-off for both. ${again}`);
  // After confirming equivalent cut-off instant, bind to the independently regenerated plan using the recorded cut-off notation
  const expectedPlanSha = planShaOf(buildReladiffPlan(mapping, { run: tracking.run, cutOff: origin.cutOff ?? undefined }));
  if (origin.planSha256 !== expectedPlanSha) refuse(name, `was made with a modified or outdated plan (${RELADIFF_PLAN_FILE}). ${again}`);
  const [started, finished] = [readMoment(origin.started), readMoment(origin.finished)];
  if (started === undefined || finished === undefined || finished < started) refuse(name, "does not say when it was made.");
}

/** Whether the cells in every line are what the mapping says, and whether each other column is accounted for. */
function problemWithColumns({ columnsOrder, sourceSchema, targetSchema, lossyColumns, notCompared }: Manifest, table: TableMapping, mapping: Mapping): string | undefined {
  const [source, target] = [mapping.source.engine, mapping.target.engine];
  const beforeList = (sourceSchema ?? []).map((c) => plainKey(c.name, source));
  const afterList = (targetSchema ?? []).map((c) => plainKey(c.name, target));
  const before = new Set(beforeList);
  const after = new Set(afterList);
  if (notCompared === null && (before.size !== beforeList.length || after.size !== afterList.length)) return "has distinct columns that collide under identifier folding.";
  const order = columnsOrder.map((c) => plainKey(c.source, source));
  const lossy = new Set(lossyColumns.map((c) => plainKey(c.column, source)));
  const skipped = new Set(table.skipped.map((s) => plainKey(s.column, source)));
  const wanted = (column: string) => plainKey(targetColumn(table, column, source, target), target);
  if (new Set(order).size !== order.length || new Set(columnsOrder.map((c) => plainKey(c.target, target))).size !== order.length) return "has a column twice.";
  if (columnsOrder.some((c, i) => !before.has(order[i]!) || !after.has(plainKey(c.target, target)) || skipped.has(order[i]!) || wanted(c.source) !== plainKey(c.target, target))) return "compares columns that do not belong together.";
  if ([...lossy].some((c) => !before.has(c))) return "names a column that the source does not have.";
  if (notCompared !== null) return undefined;
  if (table.key.some((k, i) => order[i] !== plainKey(k.column, source) || lossy.has(order[i]!))) return "does not have the key of the mapping.";
  const forgotten = (sourceSchema ?? []).filter((c) => after.has(wanted(c.name))).map((c) => plainKey(c.name, source)).filter((c) => !order.includes(c) && !lossy.has(c) && !skipped.has(c));
  return forgotten.length > 0 ? `does not say what happened to ${forgotten.length} columns that both sides have.` : undefined;
}

type Cell = string | null;
type Side = "-" | "+";

const textOf = (value: PlainValue): Cell => (value === null ? null : typeof value === "boolean" ? String(Number(value)) : String(value));

function sameCell(a: Cell, b: Cell, isNumber: boolean): boolean {
  if (a === null || b === null || !isNumber) return a === b;
  const [x, y] = [readDecimal(a), readDecimal(b)];
  return x && y ? sameNumber(x, y) : a === b;
}

const isCell = (value: unknown): value is Cell => value === null || typeof value === "string";
const isCells = (value: unknown, length: number): value is Cell[] => Array.isArray(value) && value.length === length && value.every(isCell);

/** The same judgement as `compareRows`, from the lines that reladiff wrote. Rows that are equal are in none of them. */
function judgeLines(content: string, manifest: Manifest, table: TableMapping, mapping: Mapping, names: { lines: string; manifest: string }): RowResult {
  const stats = manifest.stats!;
  const engine = mapping.source.engine;
  const columns = manifest.columnsOrder;
  const width = table.key.length;
  const isNumber = columns.map((c) => c.family === "number");
  const keyOf = (cells: Cell[]) =>
    JSON.stringify(cells.slice(0, width).map((c, i) => {
      const number = c !== null && isNumber[i] ? readDecimal(c) : undefined;
      return number ? writeDecimal(number) : c;
    }));

  const found: Record<Side, Map<string, Cell[]>> = { "-": new Map(), "+": new Map() };
  const count: Record<Side, number> = { "-": 0, "+": 0 };
  const twice: Record<Side, Set<string>> = { "-": new Set(), "+": new Set() };
  const again: Record<Side, Set<string>> = { "-": new Set(), "+": new Set() };
  const digest = new Digest();

  // A value of the source that has to become another one.
  const rules = table.expected.flatMap((e) => {
    const at = columns.findIndex((c) => plainKey(c.source, engine) === plainKey(e.column, engine));
    return at === -1 ? [] : [{ at, expected: e }];
  });
  const pairs = rules.flatMap(({ at, expected }) =>
    (expected.pairs ?? []).map((p, pair) => {
      const fits = p.from === null || (typeof p.from === "string") !== isNumber[at];
      return { at, id: expected.id, pair, from: textOf(p.from), to: textOf(p.to), changed: 0, is: (cell: Cell) => fits && sameCell(cell, textOf(p.from), isNumber[at]!) };
    }),
  );
  const occurred = new Map(rules.map(({ expected }) => [expected.id, 0]));
  const occur = (id: string, times: number) => occurred.set(id, occurred.get(id)! + times);

  const lines = content.split("\n");
  if (lines.pop() !== "" || lines.length !== manifest.diffLines) refuse(names.lines, "does not have as many lines as it should have.");
  for (const [i, line] of lines.entries()) {
    const wrong = (): never => refuse(names.lines, `has a line that does not come from ${RELADIFF_RUNNER_FILE}: number ${i + 1}.`);
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      wrong();
    }
    if (!Array.isArray(value)) return wrong();
    const [sign, cells, times] = value as unknown[];
    if ((sign === "2-" || sign === "2+") && value.length === 3 && isCells(cells, width) && Number.isSafeInteger(times) && (times as number) > 1) {
      const side = sign === "2-" ? "-" : "+";
      const key = keyOf(cells);
      if (twice[side].has(key)) wrong();
      twice[side].add(key);
      digest.add([sign, key, times]);
      continue;
    }
    if ((sign !== "-" && sign !== "+") || value.length !== 2 || !isCells(cells, columns.length) || cells.slice(0, width).includes(null)) return wrong();
    const key = keyOf(cells);
    count[sign]++;
    if (found[sign].has(key)) again[sign].add(key);
    else found[sign].set(key, cells);
    if (sign === "-") for (const p of pairs) if (p.is(cells[p.at]!)) p.changed++;
    digest.add([sign, cells]);
  }

  const fits =
    count["-"] === stats.onlyInSource &&
    count["+"] === stats.onlyInTarget &&
    twice["-"].size === stats.sourceDuplicateKeys &&
    twice["+"].size === stats.targetDuplicateKeys &&
    stats.sourceNullKeys <= stats.sourceRows &&
    stats.targetNullKeys <= stats.targetRows &&
    count["-"] - count["+"] === stats.sourceRows - stats.sourceNullKeys - (stats.targetRows - stats.targetNullKeys) &&
    (["-", "+"] as const).every((side) => [...again[side]].every((key) => twice[side].has(key)));
  if (!fits) refuse(names.lines, "does not fit to the numbers of rows in its manifest.");

  const samplesOf = (keys: Iterable<string>): Sample[] => [...keys].slice(0, MAX_SAMPLES).map((key) => ({ key: JSON.parse(key) as string[] }));
  const isTwice = (key: string) => twice["-"].has(key) || twice["+"].has(key);
  const missing = [...found["-"].keys()].filter((key) => !found["+"].has(key) && !isTwice(key));
  const extra = [...found["+"].keys()].filter((key) => !found["-"].has(key) && !isTwice(key));
  const cells = new CellGroups();
  /** Counts for an approved kind of change, or as a difference. Mandatory pair violations are never suppressed by generic change approvals. */
  const differ = (at: number, old: Cell, value: Cell, times: number, key?: string, allowChangeApproval = true) => {
    const kinds = kindsOfCellChange(old, value, isNumber[at]!);
    const approval = allowChangeApproval ? rules.find((r) => r.at === at && r.expected.change !== undefined && kinds.includes(r.expected.change)) : undefined;
    if (approval) occur(approval.expected.id, times);
    else cells.add(at, kinds, times, () => ({ ...(key === undefined ? {} : { key: JSON.parse(key) as string[] }), source: old, target: value }));
  };

  // Rows that did not get their new value, although nothing else says so: both sides are the same.
  const checks = new Map(manifest.pairChecks.map((c) => [`${c.pair} ${c.id}`, c]));
  if (checks.size !== pairs.length || manifest.pairChecks.length !== pairs.length) refuse(names.manifest, "does not have a check for each of the 'pairs' in the mapping.");
  for (const p of pairs) {
    const check = checks.get(`${p.pair} ${p.id}`);
    if (!check || check.comparableRows > check.sourceRows || check.sourceRows > stats.sourceRows || check.unchangedRows !== check.comparableRows - p.changed) return refuse(names.lines, "does not fit to the checks of the 'pairs' in its manifest.");
    occur(p.id, check.sourceRows);
    if (check.unchangedRows === 0 || sameCell(p.from, p.to, isNumber[p.at]!)) continue;
    digest.add(["unchanged", p.id, p.pair, check.unchangedRows]);
    differ(p.at, p.to, p.from, check.unchangedRows, undefined, false);
  }

  for (const [key, before] of found["-"]) {
    const after = found["+"].get(key);
    if (!after || isTwice(key)) continue;
    for (const [at, value] of after.entries()) {
      const pair = pairs.find((p) => p.at === at && p.is(before[at]!));
      const old = pair ? pair.to : before[at]!;
      if (at >= width && !sameCell(old, value, isNumber[at]!)) differ(at, old, value, 1, key, pair === undefined);
    }
  }
  digest.add(["without-key", stats.sourceNullKeys, stats.targetNullKeys]);
  return {
    source: stats.sourceRows,
    target: stats.targetRows,
    missing: { rows: missing.length, samples: samplesOf(missing) },
    extra: { rows: extra.length, samples: samplesOf(extra) },
    twiceInSource: { rows: twice["-"].size, samples: samplesOf(twice["-"]) },
    twiceInTarget: { rows: twice["+"].size, samples: samplesOf(twice["+"]) },
    withoutKey: { source: stats.sourceNullKeys, target: stats.targetNullKeys },
    changed: cells.finish(columns.map((c) => c.source)),
    expected: occurred,
    digest: digest.finish(),
  };
}

/** For a person: how the script is started. */
export const reladiffHelp = (folder: string, { run, cutOff }: Tracking): string[] => [
  `  pip install 'reladiff==${RELADIFF_VERSION}'          # and the driver of each database`,
  "  export RECONCILE_SOURCE_DSN=...             # never as an argument. Use accounts that can only read",
  "  export RECONCILE_TARGET_DSN=...",
  `  python3 ${folder}/${RELADIFF_RUNNER_FILE}`,
  `Then run 'reconcile results --reladiff ${folder}${run ? ` --run ${run}` : ""}${cutOff ? ` --cut-off ${cutOff}` : ""}'.`,
];
