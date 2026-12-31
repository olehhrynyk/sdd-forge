/** Compares the groups of a mapping and judges what came out: with two SQLite files, or with the results of our queries. */
import crypto from "node:crypto";
import { explainChange } from "./changes.ts";
import { checksOf, compareCheck, publicSlice, sideOf, type Check, type Measured, type PartDifference } from "./checks.ts";
import { namedColumns, shaOf, targetColumn, usedColumns, type Expected, type Group, type Mapping, type SliceSize, type TableMapping } from "./mapping.ts";
import { nameKey, plainKey } from "./names.ts";
import type { ReladiffColumn, ReladiffResult } from "./reladiff.ts";
import { count, worst, type CheckLine, type Details, type Difference, type ExpectedReport, type Report, type State, type TableReport } from "./report.ts";
import { compareRows, MAX_SAMPLES, type RowResult, type Sample } from "./rows.ts";
import { SqliteFile } from "./sqlite.ts";

/** What the record of runs keeps about a table, besides its state. */
export interface TableFacts {
  /** All columns of the source, as `plainKey` writes them. */
  columns?: string[];
  schemaSha?: string;
  /** Columns that are new since the last accepted comparison. They stopped the table. */
  newColumns?: string[];
  /** How often each expected difference occurred. Missing when the rows were not compared. */
  hits?: Array<{ expected: Expected; rows: number; of: number; exceeded: boolean }>;
  ms: number;
}

export interface Outcome {
  report: Report;
  details: Details;
  facts: Map<TableMapping, TableFacts>;
  /** Stable SHA-256 of every compared discrepancy (including keys & values), never published. */
  discrepancyDigest: string;
}

/** What earlier runs say about a table. */
export interface Baseline {
  /** The columns of the source that somebody has accepted. */
  columns?: string[];
  /** Approvals that count only after a person renews them. */
  openApprovals: Array<{ rule: string; because: string }>;
}

export interface RunOptions {
  /** As shown in the report. */
  mappingFile: string;
  cutOff?: string;
  now?: Date;
  /** From the record of runs. Without it, this run is the first one. */
  baselines?: Map<TableMapping, Baseline>;
  /** Workspace root used for SQLite symlink validation. */
  workspace?: string;
}

const VALIDATOR = "Snowflake's validator compares this. Reading its result is not built yet.";

/** Collects what a run finds, and turns it into the report. */
class Findings {
  readonly differences: Difference[] = [];
  readonly samples: Record<string, Sample[]> = {};
  readonly notCompared: Report["notCompared"] = [];
  readonly expected: ExpectedReport[] = [];
  readonly notes: string[] = [];
  readonly facts = new Map<TableMapping, TableFacts>();
  private readonly groups: Report["groups"] = [];
  private readonly rawDigests: string[] = [];

  constructor(private readonly mapping: Mapping) {}

  noteDigest(tag: string, value: unknown): void {
    this.rawDigests.push(crypto.createHash("sha256").update(JSON.stringify([tag, value])).digest("hex"));
  }

  difference(d: Omit<Difference, "id">, samples: Sample[] = []): void {
    const id = `D${this.differences.length + 1}`;
    this.differences.push({ id, ...d });
    if (samples.length > 0) this.samples[id] = samples;
    this.noteDigest("diff", [d.group, d.object, d.column ?? "", d.kind, d.rows ?? "", d.what, samples]);
  }

  factsOf(table: TableMapping): TableFacts {
    const facts = this.facts.get(table) ?? { ms: 0 };
    this.facts.set(table, facts);
    return facts;
  }

  addGroup(group: Group, lines: Map<TableMapping, CheckLine[]>, checks: CheckLine[]): void {
    const tables = group.tables.map((t): TableReport => {
      const own = lines.get(t) ?? [];
      for (const s of t.skipped) if (!s.approvedBy) own.push({ check: `column ${s.column}`, state: "not-compared", detail: "It is out of scope, but nobody approved that." });
      for (const line of own) if (line.state === "not-compared") this.notCompared.push({ object: `${t.label}, ${line.check}`, because: line.detail });
      return { table: t.label, to: t.toLabel, depth: t.depth, state: worst(own.map((l) => l.state)), checks: own };
    });
    for (const line of checks) if (line.state === "not-compared") this.notCompared.push({ object: line.check, because: line.detail });
    this.groups.push({ name: group.name, state: worst([...tables, ...checks].map((x) => x.state)), tables, checks });
  }

  finish(options: RunOptions): Outcome {
    const { mapping } = this;
    const outOfScope: Report["outOfScope"] = [];
    const leaveOut = (object: string, because: string, approvedBy?: string) => {
      if (approvedBy) outOfScope.push({ object, because, approvedBy });
    };
    for (const o of mapping.outOfScope) {
      leaveOut(o.label, o.because, o.approvedBy);
      if (!o.approvedBy) this.notCompared.push({ object: o.label, because: "It is out of scope, but nobody approved that." });
    }
    for (const t of mapping.groups.flatMap((g) => g.tables)) for (const s of t.skipped) leaveOut(`${t.label}.${s.column}`, s.because, s.approvedBy);
    if (!options.cutOff) this.notes.push("No cut-off was named. When data was written while it was compared or loaded, differences can come from that.");
    const state = worst([...this.groups.map((g) => g.state), ...(this.differences.length > 0 ? (["different"] as const) : []), ...(this.notCompared.length > 0 ? (["not-compared"] as const) : [])]);
    const comparedAt = (options.now ?? new Date()).toISOString();
    return {
      report: {
        state,
        mapping: { file: options.mappingFile, sha: mapping.sha },
        comparedAt,
        ...(options.cutOff ? { cutOff: options.cutOff } : {}),
        groups: this.groups,
        differences: this.differences,
        notCompared: this.notCompared,
        outOfScope,
        expected: this.expected,
        notes: this.notes,
      },
      details: {
        about: `Values of the data, at most ${MAX_SAMPLES} for each difference. Do not commit this file or pass it on, and let no agent read it unless its owner agrees.`,
        mapping: mapping.sha,
        comparedAt,
        groups: Object.fromEntries(mapping.groups.map((g) => [g.name, this.differences.filter((d) => d.group === g.name).map((d) => d.id)])),
        differences: this.samples,
      },
      facts: this.facts,
      discrepancyDigest: crypto.createHash("sha256").update([...this.rawDigests].sort().join("\n")).digest("hex"),
    };
  }
}

/** Slices are dates, so they can be named, and `size` says how they look. Other groups are values of the data. */
function namePlaces(parts: string[], total: number, size: SliceSize | undefined, areSlices = size !== undefined): string {
  if (total === 1 && parts[0] === "") return "";
  const names = [...new Set(parts.map((p) => publicSlice(p, size)))];
  const shown = areSlices ? `: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ", ..." : ""}` : "";
  return `in ${parts.length} of ${total} ${areSlices ? "slices" : "groups"}${shown}`;
}

const sentence = (text: string): string => `${text[0]!.toUpperCase()}${text.slice(1)}.`;

const samplesOf = (differences: PartDifference[]): Sample[] => differences.slice(0, MAX_SAMPLES).map((d) => ({ key: [d.part, ...(d.measure ? [d.measure] : [])], source: d.source ?? null, target: d.target ?? null }));

/** Judges the counts, totals, relationships and figures. Returns the lines for the group itself. */
function judgeChecks(group: Group, checks: Check[], source: Measured, target: Measured, mapping: Mapping, findings: Findings, lines: Map<TableMapping, CheckLine[]>, failed: Map<string, string>): CheckLine[] {
  const own: CheckLine[] = [];
  for (const check of checks) {
    const table = "table" in check ? check.table : undefined;
    const add = (line: CheckLine) => (table ? lines.get(table)!.push(line) : own.push(line));
    const title =
      check.kind === "counts" ? (check.table.key.length > 0 ? "rows and keys counted" : "rows counted") : check.kind === "left-out" ? "rows left out" : check.kind === "totals" ? `totals by ${check.total.by}` : check.kind === "relation" ? `relation ${check.relation.label}` : `figure ${check.figure.name}`;
    const result = compareCheck(check, source, target, mapping.source.engine);
    if (!result) {
      add({ check: title, state: "not-compared", detail: failed.get(check.id) ?? "There is no result for it, or not all of its numbers." });
      continue;
    }
    const { parts, differences } = result;
    if (check.kind === "left-out") {
      const all = Number(source.get(check.id)?.get("")?.rows ?? 0);
      const counts = source.get(checks.find((c) => c.kind === "counts" && c.table === check.table)!.id);
      const compared = [...(counts?.values() ?? [])].reduce((n, p) => n + Number(p.rows), 0);
      const { because, approvedBy } = check.table.onlyRows!;
      add({ check: title, state: approvedBy ? "matched" : "not-compared", detail: `${count(all - compared, "row")} of ${all.toLocaleString("en-US")} in the source: ${because} (${approvedBy ?? "nobody approved that"})` });
      continue;
    }
    if (check.kind === "relation") {
      const [rawBefore, rawAfter] = [source.get(check.id)?.get("")?.broken, target.get(check.id)?.get("")?.broken];
      if (rawBefore === undefined || rawAfter === undefined || !/^\d+$/.test(rawBefore.trim()) || !/^\d+$/.test(rawAfter.trim())) {
        add({ check: title, state: "not-compared", detail: "The relationship measurement is missing or malformed on one side." });
        continue;
      }
      const [before, after] = [Number(rawBefore), Number(rawAfter)];
      if (after > before) findings.difference({ group: group.name, object: check.relation.label, kind: "relation", what: `${count(after - before, "row")} lost the row they belong to`, rows: after - before });
      add({ check: title, state: after > before ? "different" : "matched", detail: before === 0 && after === 0 ? "Every row has the row it belongs to." : `Rows without the row they belong to: ${before.toLocaleString("en-US")} in the source, ${after.toLocaleString("en-US")} in the target.` });
      continue;
    }
    if (differences.length === 0) {
      add({ check: title, state: "matched", detail: parts <= 1 ? "The same on both sides." : `The same in all ${parts} parts.` });
      continue;
    }
    if (check.kind === "counts") {
      const areRows = (d: PartDifference) => d.measure === undefined || d.measure === "rows";
      const places = (some: PartDifference[]) => namePlaces([...new Set(some.map((d) => d.part))], parts, check.table.slices?.size, true);
      const inRows = differences.filter(areRows);
      const onlyKeys = differences.filter((d) => !inRows.some((r) => r.part === d.part));
      const texts = [
        ...(inRows.length > 0 ? [{ kind: "row-count", what: `another number of rows ${places(inRows)}`.trim(), some: inRows }] : []),
        ...(onlyKeys.length > 0 ? [{ kind: "keys", what: `the same number of rows, but other keys ${places(onlyKeys)}`.trim(), some: onlyKeys }] : []),
      ];
      add({ check: title, state: "different", detail: sentence(texts.map((t) => t.what).join(", and ")) });
      // When the rows were compared, they are already there one by one.
      findings.noteDigest("check-counts", [group.name, check.table.label, differences]);
      if (!lines.get(check.table)!.some((l) => l.check === ROWS && l.state !== "not-compared")) for (const { kind, what, some } of texts) findings.difference({ group: group.name, object: check.table.label, kind, what }, samplesOf(some));
      continue;
    }
    const places = [...new Set(differences.map((d) => d.part))];
    const what = check.kind === "figure" ? `the figure differs in ${places.length} of ${parts} parts` : `other totals ${namePlaces(places, parts, check.total.size)}`;
    findings.noteDigest(`check-${check.kind}`, [group.name, check.kind === "figure" ? check.figure.name : check.table.label, differences]);
    findings.difference(
      { group: group.name, object: check.kind === "figure" ? check.figure.name : check.table.label, ...(check.kind === "totals" ? { column: check.total.by } : {}), kind: check.kind === "figure" ? "figure" : "group-total", what },
      samplesOf(differences),
    );
    add({ check: title, state: "different", detail: sentence(what) });
  }
  return own;
}

const ROWS = "rows";

/** What a type is for, or undefined when nobody can say. */
type FamilyOf = (column: ReladiffColumn) => string | undefined;

/** The types of databases on a server. Unlike in SQLite, a name says exactly what it is. */
const serverFamily: FamilyOf = ({ type }) => {
  const t = type.toLowerCase();
  if (/^(?:(?:tiny|small|medium|big|huge|u|utiny|usmall|ubig|uhuge)?int(?:eger)?\d?\b|number|numeric|decimal|float|double|real|bool)/.test(t)) return "number";
  if (/^(?:n?char|n?varchar|character|(?:tiny|medium|long)?text|n?clob|string)/.test(t)) return "text";
  if (/^(?:date|timestamp)/.test(t)) return "time";
  return /^(?:(?:tiny|medium|long)?blob|bytea|(?:var)?binary|(?:long )?raw)/.test(t) ? "bytes" : undefined;
};

/** Undefined when SQLite would take the type for anything. */
const sqliteFamily: FamilyOf = ({ type }) => {
  const t = type.toUpperCase();
  if (/INT|REAL|FLOA|DOUB|NUM|DEC|BOOL/.test(t)) return "number";
  if (/CHAR|CLOB|TEXT/.test(t)) return "text";
  return /BLOB|BINARY/.test(t) ? "bytes" : undefined;
};

/** Maps SQLite exceptions to fixed safe diagnostic categories so raw row/cell data can never leak into public reports. */
function describeSqliteFailure(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/no such (?:table|column)/i.test(msg)) return "the query named a table or column that does not exist";
  if (/no such function/i.test(msg)) return "the query used a SQL function that SQLite does not support";
  if (/ambiguous column/i.test(msg)) return "the query has an ambiguous column name";
  if (/syntax error|incomplete input|unrecognized token/i.test(msg)) return "the query has a SQL syntax error";
  if (/malformed json|bad json|json path|\bjson\b/i.test(msg)) return "a row value failed JSON evaluation (details omitted to avoid exposing row data)";
  if (/database is locked|sqlite_busy/i.test(msg)) return "the database was busy";
  return "the database query failed (raw error omitted to avoid exposing row data)";
}

interface OpenTable {
  /** The names as they are in the files. */
  columns: Array<{ source: string; target: string }>;
}

interface Structure {
  group: Group;
  table: TableMapping;
  /** Undefined when there is no such table. */
  from?: ReladiffColumn[];
  to?: ReladiffColumn[];
  familyOf: FamilyOf;
}

/** Compares the structure. Undefined when nothing more can be compared. */
function openTable(findings: Findings, mapping: Mapping, options: RunOptions, { group, table, from, to, familyOf }: Structure, add: (line: CheckLine) => void): OpenTable | undefined {
  const [engine, targetEngine] = [mapping.source.engine, mapping.target.engine];
  const same = (a: string, b: string) => plainKey(a, engine) === plainKey(b, engine);
  if (!from) {
    add({ check: "structure", state: "not-compared", detail: `The source has no ${table.label}. The mapping is wrong, or ${engine === "sqlite" ? "the file is" : "this user may not see it"}.` });
    return undefined;
  }
  const facts = findings.factsOf(table);
  facts.columns = from.map((c) => plainKey(c.name, engine));
  facts.schemaSha = shaOf(from.map((c) => [plainKey(c.name, engine), c.type.toUpperCase()]));
  const known = options.baselines?.get(table)?.columns;
  if (known) {
    const inMapping = new Set([...namedColumns(table), ...table.skipped.map((s) => s.column)].map((c) => plainKey(c, engine)));
    const added = from.filter((_, i) => !known.includes(facts.columns![i]!) && !inMapping.has(facts.columns![i]!)).map((c) => c.name);
    const gone = known.filter((c) => !facts.columns!.includes(c));
    if (gone.length > 0) findings.notes.push(`${table.label} no longer has ${count(gone.length, "column")} that the last accepted comparison had: ${gone.join(", ")}.`);
    if (added.length > 0) {
      facts.newColumns = added.map((c) => plainKey(c, engine));
      for (const column of added) findings.difference({ group: group.name, object: table.label, column, kind: "column-added", what: "the source got this column after the last accepted comparison" });
      add({
        check: "structure",
        state: "different",
        detail: `The source has ${count(added.length, "new column")}: ${added.join(", ")}. Nothing else of this table was compared, because nobody has decided what the mapping does with it. Name it in 'columns' or 'out_of_scope', or accept the mapping as it is with 'reconcile approve --group ${group.name} --table ${table.label}'.`,
      });
      return undefined;
    }
  }
  if (!to) {
    findings.difference({ group: group.name, object: table.label, kind: "table-missing", what: `the target has no ${table.toLabel}` });
    add({ check: "structure", state: "different", detail: `The target has no ${table.toLabel}.` });
    return undefined;
  }
  const needed = usedColumns(table);
  // SQLite reads an unknown name in quotes as a text, so a typo has to be found before any query.
  const unknown = [...new Set([...namedColumns(table), ...table.skipped.map((s) => s.column)])].filter((c) => !from.some((f) => same(f.name, c)));
  if (unknown.length > 0) {
    add({ check: "structure", state: "not-compared", detail: `The mapping names columns that ${table.label} does not have: ${unknown.join(", ")}.` });
    return undefined;
  }
  const columns: OpenTable["columns"] = [];
  const problems: string[] = [];
  for (const column of from) {
    if (table.skipped.some((s) => same(s.column, column.name))) continue;
    const wanted = targetColumn(table, column.name, engine, targetEngine);
    const other = to.find((c) => plainKey(c.name, targetEngine) === plainKey(wanted, targetEngine));
    if (!other) {
      problems.push(`${column.name} is missing`);
      findings.difference({ group: group.name, object: table.label, column: column.name, kind: "column-missing", what: `the target has no column ${wanted}` });
      continue;
    }
    columns.push({ source: column.name, target: other.name });
    const [a, b] = [familyOf(column), familyOf(other)];
    if (a && b && a !== b) {
      problems.push(`${column.name} has another type`);
      findings.difference({ group: group.name, object: table.label, column: column.name, kind: "column-type", what: `${column.type} became ${other.type}` });
    }
  }
  const extra = to.filter((c) => !columns.some((x) => x.target === c.name)).map((c) => c.name);
  if (extra.length > 0) findings.notes.push(`${table.toLabel} has columns that do not come from the source: ${extra.join(", ")}.`);
  add({ check: "structure", state: problems.length > 0 ? "different" : "matched", detail: problems.length > 0 ? `${problems.join(", ")}.` : `${count(columns.length, "column")} compared.` });
  const lost = needed.filter((c) => !columns.some((x) => same(x.source, c)));
  if (lost.length > 0 && table.depth !== "structure") {
    add({ check: table.depth === "rows" ? ROWS : "totals", state: "not-compared", detail: `This needs columns that the target does not have: ${[...new Set(lost)].join(", ")}.` });
    return undefined;
  }
  return { columns };
}

export function compareSqlite(mapping: Mapping, options: RunOptions): Outcome {
  const findings = new Findings(mapping);
  const engine = mapping.source.engine;
  const same = (a: string, b: string) => plainKey(a, engine) === plainKey(b, engine);
  const source = new SqliteFile(mapping.source.path!, "source", mapping, options.workspace);
  let target: SqliteFile;
  try {
    target = new SqliteFile(mapping.target.path!, "target", mapping, options.workspace);
  } catch (err) {
    source.close();
    throw err;
  }

  const compareAllRows = (group: Group, table: TableMapping, { columns }: OpenTable): CheckLine => {
    const at = (name: string) => columns.findIndex((c) => same(c.source, name));
    const result = compareRows(
      () => source.rows(sideOf(table, "source", mapping), columns.map((c) => c.source)),
      () => target.rows(sideOf(table, "target", mapping), columns.map((c) => c.target)),
      { columns: columns.map((c) => c.source), key: table.key.map((k) => at(k.column)), expected: table.expected.map((expected) => ({ at: at(expected.column), expected })) },
    );
    const before = findings.differences.length;
    reportRows(group, table, result, findings);
    const compared = `${count(result.source, "row")} in the source, ${result.target.toLocaleString("en-US")} in the target`;
    return { check: ROWS, state: findings.differences.length > before ? "different" : "matched", detail: `${compared}${table.key.length === 0 ? ", compared without a key" : ""}.` };
  };

  const compareTotals = (group: Group, table: TableMapping, { columns }: OpenTable): CheckLine => {
    const before = source.columnTotals(sideOf(table, "source", mapping), columns.map((c) => c.source));
    const after = target.columnTotals(sideOf(table, "target", mapping), columns.map((c) => c.target));
    let different = 0;
    for (const [i, { source: column }] of columns.entries()) {
      const measures = Object.keys(before[i]!).filter((m) => before[i]![m] !== after[i]![m]);
      if (measures.length === 0) continue;
      different++;
      findings.difference(
        { group: group.name, object: table.label, column, kind: "column-total", what: `another ${measures.join(", another ")}` },
        measures.map((m) => ({ key: [m], source: before[i]![m], target: after[i]![m] })),
      );
    }
    return { check: "totals of the columns", state: different > 0 ? "different" : "matched", detail: different > 0 ? `${count(different, "column")} of ${columns.length} differ.` : `The same in ${count(columns.length, "column")}. Values that were exchanged between rows would not show.` };
  };

  try {
    for (const group of mapping.groups) {
      const lines = new Map<TableMapping, CheckLine[]>(group.tables.map((t) => [t, []]));
      const usable = new Set<TableMapping>();
      for (const table of group.tables) {
        const add = (line: CheckLine) => lines.get(table)!.push(line);
        const start = performance.now();
        const facts = findings.factsOf(table);
        for (const { rule, because } of options.baselines?.get(table)?.openApprovals ?? []) add({ check: `approval of '${rule}'`, state: "outdated", detail: because });
        const open = openTable(findings, mapping, options, { group, table, from: source.columns(table.from), to: target.columns(table.to), familyOf: sqliteFamily }, add);
        facts.ms = performance.now() - start;
        if (!open) continue;
        usable.add(table);
        if (table.depth === "structure") continue;
        try {
          add(table.depth === "rows" ? compareAllRows(group, table, open) : compareTotals(group, table, open));
        } catch (err) {
          add({ check: table.depth === "rows" ? ROWS : "totals of the columns", state: "not-compared", detail: `SQLite refused it: ${describeSqliteFailure(err)}.` });
        }
        facts.ms = performance.now() - start;
      }
      const checks = checksOf(group).filter((c) => c.kind === "relation" || c.kind === "figure" || (usable.has(c.table) && c.table.depth !== "structure"));
      const failed = new Map<string, string>();
      const measure = (file: SqliteFile, which: string): Measured => {
        const measured: Measured = new Map();
        for (const check of checks) {
          const closed = check.kind === "relation" ? [check.relation.child.table, check.relation.parent.table].find((t) => !usable.has(t)) : undefined;
          if (closed) {
            failed.set(check.id, `${closed.label} was not compared, or not on both sides.`);
            continue;
          }
          const start = performance.now();
          try {
            if (check.kind === "relation") {
              for (const { table, column } of [check.relation.child, check.relation.parent]) {
                const name = sideOf(table, which as "source" | "target", mapping);
                if (!file.columns(name.name)?.some((c) => same(c.name, name.column(column)))) throw new Error(`there is no column ${name.column(column)}`);
              }
            }
            measured.set(check.id, file.measure(check));
          } catch (err) {
            failed.set(check.id, `The query failed in the ${which}: ${describeSqliteFailure(err)}.`);
          }
          if ("table" in check) findings.factsOf(check.table).ms += performance.now() - start;
        }
        return measured;
      };
      findings.addGroup(group, lines, judgeChecks(group, checks, measure(source, "source"), measure(target, "target"), mapping, findings, lines, failed));
    }

    const known = new Set([...mapping.groups.flatMap((g) => g.tables.map((t) => t.from)), ...mapping.outOfScope.map((o) => o.name)].map((n) => nameKey(n.slice(-1), engine)));
    // Before and after a change, both can be in one file.
    if (source.realPath === target.realPath) for (const t of mapping.groups.flatMap((g) => g.tables)) known.add(nameKey(t.to.slice(-1), engine));
    const objects = source.objects();
    for (const name of objects) if (!known.has(nameKey([name], engine))) findings.notCompared.push({ object: name, because: "The mapping does not mention it." });
    for (const o of mapping.outOfScope) if (!objects.some((name) => nameKey([name], engine) === nameKey(o.name.slice(-1), engine))) findings.notes.push(`${o.label} is out of scope, but the source does not have it.`);
    return findings.finish(options);
  } finally {
    source.close();
    target.close();
  }
}

function reportRows(group: Group, table: TableMapping, result: RowResult, findings: Findings): void {
  findings.noteDigest("rows", [group.name, table.label, table.toLabel, result.digest]);
  const add = (kind: string, rows: number, what: string, samples: Sample[], column?: string) => {
    if (rows > 0) findings.difference({ group: group.name, object: table.label, ...(column ? { column } : {}), kind, what, rows }, samples);
  };
  const noKey = table.key.length === 0 ? ", or changed. Without a key, nobody can tell" : "";
  add("rows-missing", result.missing.rows, `${count(result.missing.rows, "row")} missing in the target${noKey}`, result.missing.samples);
  for (const [side, rows] of Object.entries(result.withoutKey ?? {})) add("null-key", rows, `${count(rows, "row")} in the ${side} whose key has an empty part. Nobody can say which row belongs to them, so they are not compared`, []);
  add("rows-extra", result.extra.rows, `${count(result.extra.rows, "row")} only in the target${noKey}`, result.extra.samples);
  add("key-twice-in-source", result.twiceInSource.rows, `${count(result.twiceInSource.rows, "key")} with more than one row in the source. The key of the mapping is not unique`, result.twiceInSource.samples);
  add("key-twice-in-target", result.twiceInTarget.rows, `${count(result.twiceInTarget.rows, "key")} with more than one row in the target`, result.twiceInTarget.samples);
  for (const { column, kind, rows, samples } of result.changed) add(kind, rows, `${count(rows, "row")}: ${explainChange(kind)}`, samples, column);

  const hits = (findings.factsOf(table).hits ??= []);
  for (const e of table.expected) {
    const rows = result.expected.get(e.id);
    if (rows === undefined) {
      findings.notes.push(`${table.label}: nobody checked the expected difference '${e.id}', because its column was not compared.`);
      continue;
    }
    const exceeded = e.approvedBy !== undefined && e.atMost !== undefined && rows > ("rows" in e.atMost ? e.atMost.rows : e.atMost.share * result.source);
    hits.push({ expected: e, rows, of: result.source, exceeded });
    findings.expected.push({ table: table.label, id: e.id, rows, of: result.source, atMost: e.atMostText, because: e.because, approvedBy: e.approvedBy });
    if (rows === 0) findings.notes.push(`${table.label}: the expected difference '${e.id}' did not occur. The mapping is wrong, or the source has no such value any more.`);
    else if (!e.approvedBy) add("not-approved", rows, `${count(rows, "row")} changed as in '${e.id}', and nobody approved that`, [], e.column);
    else if (exceeded) add("more-than-approved", rows, `${count(rows, "row")} changed as in '${e.id}', and at most ${e.atMostText} were approved`, [], e.column);
  }
}

const NO_QUERIES = "Nobody ran the queries of 'reconcile sql' for it.";

/** What reladiff found about one table, as `compareSqlite` says it. */
function reportReladiff(group: Group, table: TableMapping, reladiff: ReladiffResult, mapping: Mapping, options: RunOptions, findings: Findings): CheckLine[] {
  const lines: CheckLine[] = [];
  const add = (line: CheckLine) => lines.push(line);
  for (const { rule, because } of options.baselines?.get(table)?.openApprovals ?? []) add({ check: `approval of '${rule}'`, state: "outdated", detail: because });
  const result = reladiff.tables.get(table);
  if (!result) {
    for (const check of table.depth === "structure" ? ["structure"] : ["structure", ROWS]) add({ check, state: "not-compared", detail: reladiff.missing.get(table) ?? VALIDATOR });
    return lines;
  }
  findings.factsOf(table).ms = result.ms;
  const open = openTable(findings, mapping, options, { group, table, from: result.sourceColumns, to: result.targetColumns, familyOf: serverFamily }, add);
  if (!open) return lines;
  for (const { column, because } of result.lossy) add({ check: `column ${column}`, state: "not-compared", detail: because });
  if (!result.rows) {
    if (!lines.some((l) => l.check === ROWS)) add({ check: ROWS, state: "not-compared", detail: result.because ?? VALIDATOR });
    return lines;
  }
  const before = findings.differences.length;
  reportRows(group, table, result.rows, findings);
  add({ check: ROWS, state: findings.differences.length > before ? "different" : "matched", detail: `${count(result.rows.source, "row")} in the source, ${result.rows.target.toLocaleString("en-US")} in the target, compared with reladiff.` });
  return lines;
}

/**
 * With what the queries of `sql.ts` returned, and with what reladiff found. Without that, rows and structure stay open. A group
 * has no `results` when only reladiff ran for it.
 */
export function compareResults(mapping: Mapping, results: Map<string, { source: Measured; target: Measured }>, options: RunOptions, reladiff?: ReladiffResult): Outcome {
  const findings = new Findings(mapping);
  for (const group of mapping.groups) {
    const lines = new Map<TableMapping, CheckLine[]>(
      group.tables.map((t) => [
        t,
        reladiff
          ? reportReladiff(group, t, reladiff, mapping, options, findings)
          : [{ check: "structure", state: "not-compared", detail: VALIDATOR }, ...(t.depth === "structure" ? [] : [{ check: t.depth === "rows" ? ROWS : "totals of the columns", state: "not-compared" as const, detail: VALIDATOR }])],
      ]),
    );
    const measured = results.get(group.name);
    // Who compared every row has counted them.
    const checks = checksOf(group).filter((c) => measured !== undefined || c.kind !== "counts" || !reladiff?.tables.get(c.table)?.rows);
    const { source, target } = measured ?? { source: new Map(), target: new Map() };
    findings.addGroup(group, lines, judgeChecks(group, checks, source, target, mapping, findings, lines, new Map(measured ? [] : checks.map((c) => [c.id, NO_QUERIES]))));
  }
  findings.notCompared.push({ object: "All other objects of the source", because: "This compares only what the mapping names. 'reconcile inventory' lists the others." });
  return findings.finish(options);
}
