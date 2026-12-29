/**
 * The record of runs, `runs.jsonl`: one line for each load, each comparison of a group, each renewed approval
 * and each rehearsal. Lines are only added. One line that cannot be understood stops everything that reads
 * the record, because it could be the load that makes a result outdated.
 */
import fs from "node:fs";
import path from "node:path";
import runsSchema from "../../schemas/reconcile-runs.schema.json";
import { formatPath } from "../data-product/check.ts";
import { SchemaValidator } from "../data-product/json-schema.ts";
import { isSlice } from "./checks.ts";
import { checkPlainFile, InputError, readPlainFile } from "./files.ts";
import type { Depth, Mapping } from "./mapping.ts";
import { MOMENT_HELP, readMoment } from "./moments.ts";
import { worst, type State } from "./report.ts";
import type { Outcome } from "./run.ts";
import type { Tracking } from "./sql.ts";

export const LEDGER_FILE = "runs.jsonl";

export class LedgerError extends Error {}

export interface LoadEntry {
  run: string;
  kind: "load";
  mode: "full" | "delta";
  group: string;
  table: string;
  target?: string;
  slices?: string[];
  cut_off?: string;
  started: string;
  finished: string;
  mapping: string;
}

export interface ExpectedHit {
  id: string;
  rule_sha: string;
  rows: number;
  of: number;
  approved_by?: string;
  exceeded?: true;
}

export interface ComparedTable {
  from: string;
  to: string;
  table_sha: string;
  source_columns?: string[];
  source_schema_sha?: string;
  new_columns?: string[];
  depth: Depth;
  state: State;
  check_ms?: number;
  expected_hits?: ExpectedHit[];
}

export interface CompareEntry {
  run: string;
  kind: "compare";
  group: string;
  cut_off?: string;
  started: string;
  finished: string;
  mapping: string;
  state: State;
  group_checks_state: State;
  group_sha?: string;
  tables: ComparedTable[];
  differences: number;
}

export interface ApproveEntry {
  run: string;
  kind: "approve";
  group: string;
  from: string;
  to: string;
  table_sha: string;
  rule_id?: string;
  rule_sha?: string;
  approved_by: string;
  because: string;
  approved_at: string;
}

export interface RehearsalEntry {
  run: string;
  kind: "rehearsal";
  started: string;
  finished: string;
  freeze_duration_ms: number;
  groups: string[];
  notes?: string;
}

export type LedgerEntry = LoadEntry | CompareEntry | ApproveEntry | RehearsalEntry;

const KINDS = ["load", "compare", "approve", "rehearsal"] as const;
const validators = new Map(KINDS.map((kind) => [kind, new SchemaValidator({ $ref: `#/$defs/${kind}`, $defs: runsSchema.$defs }, "the record of runs")]));

/** The problem with an entry, or undefined. A slice is never repeated in it, because it can be a value of the data. */
function problemOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "it is not an object.";
  const kind = KINDS.find((k) => "kind" in value && value.kind === k);
  if (!kind) return `'kind' has to be one of ${KINDS.join(", ")}.`;
  const issue = validators.get(kind)!.validate(value)[0];
  if (issue) return issue.path[0] === "slices" ? "'slices' has to be a list of years, months or days." : `${issue.path.length > 0 ? `${formatPath(issue.path)}: ` : ""}${issue.message}.`;
  const entry = value as LedgerEntry;
  const moments = entry.kind === "approve" ? { approved_at: entry.approved_at } : { started: entry.started, finished: entry.finished, ...("cut_off" in entry ? { cut_off: entry.cut_off } : {}) };
  for (const [field, moment] of Object.entries(moments)) if (moment !== undefined && readMoment(moment) === undefined) return `'${field}' has to be ${MOMENT_HELP}.`;
  if (entry.kind !== "approve" && readMoment(entry.finished)! < readMoment(entry.started)!) return "it finished before it started.";
  if (entry.kind === "load" && entry.slices?.some((s) => !isSlice(s))) return "a slice is not a year, a month or a day of the calendar. It is not shown here, because it can be a value of the data.";
  if (entry.kind === "approve" && (entry.rule_id === undefined) !== (entry.rule_sha === undefined)) return "'rule_id' and 'rule_sha' belong together.";
  return undefined;
}

/** Without a file, there are no entries. */
export function readLedger(file: string, workspace?: string): LedgerEntry[] {
  const content = readPlainFile(file, workspace);
  return content === undefined ? [] : parseLedger(content, path.basename(file));
}

/** `what` names the record in messages. */
export function parseLedger(content: string, what: string): LedgerEntry[] {
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line, i): LedgerEntry => {
    const fail = (problem: string): never => {
      throw new LedgerError(`${what}:${i + 1}: ${problem} Nothing is judged with a record that cannot be read.`);
    };
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return fail("this is not JSON.");
    }
    const problem = problemOf(value);
    return problem ? fail(problem) : (value as LedgerEntry);
  });
}

/** Adds lines to a record that can be read. Never changes one that is there. */
export function appendLedger(file: string, entries: LedgerEntry[], workspace?: string): void {
  for (const entry of entries) {
    const problem = problemOf(entry);
    if (problem) throw new LedgerError(`This cannot be recorded: ${problem}`);
  }
  readLedger(file, workspace);
  const stats = checkPlainFile(file, workspace);
  let handle: number;
  try {
    handle = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o644);
  } catch (err) {
    throw new InputError(`'${file}' cannot be written: ${(err as Error).message}`);
  }
  try {
    const last = Buffer.alloc(1);
    // Somebody can have written the last line without its end.
    const open = !!stats && stats.size > 0 && fs.readSync(handle, last, 0, 1, stats.size - 1) === 1 && last.toString() !== "\n";
    // In one piece, so that two programs that write at the same time do not mix their lines.
    fs.writeSync(handle, `${open ? "\n" : ""}${entries.map((e) => `${JSON.stringify(e)}\n`).join("")}`);
  } finally {
    fs.closeSync(handle);
  }
}

/** One entry for each group. An approval that is open again is judged from the record, so it does not change what the data showed. */
export function compareEntries(mapping: Mapping, { report, facts }: Pick<Outcome, "report" | "facts">, run: Tracking & { run: string; started: string; finished: string }): CompareEntry[] {
  const ofData = (states: State[]) => worst(states.filter((s) => s !== "outdated"));
  return mapping.groups.map((group, gi): CompareEntry => {
    const result = report.groups[gi]!;
    const tables = group.tables.map((table, ti): ComparedTable => {
      const fact = facts.get(table);
      return {
        from: table.label,
        to: table.toLabel,
        table_sha: table.sha,
        ...(fact?.columns ? { source_columns: fact.columns, source_schema_sha: fact.schemaSha } : {}),
        ...(fact?.newColumns ? { new_columns: fact.newColumns } : {}),
        depth: table.depth,
        state: ofData(result.tables[ti]!.checks.map((c) => c.state)),
        ...(fact ? { check_ms: Math.ceil(fact.ms) } : {}),
        ...(fact?.hits
          ? { expected_hits: fact.hits.map(({ expected, rows, of, exceeded }) => ({ id: expected.id, rule_sha: expected.sha, rows, of, ...(expected.approvedBy ? { approved_by: expected.approvedBy } : {}), ...(exceeded ? { exceeded: true as const } : {}) })) }
          : {}),
      };
    });
    const checks = ofData(result.checks.map((c) => c.state));
    return {
      run: run.run,
      kind: "compare",
      group: group.name,
      ...(run.cutOff ? { cut_off: run.cutOff } : {}),
      started: run.started,
      finished: run.finished,
      mapping: mapping.sha,
      state: worst([...tables.map((t) => t.state), checks]),
      group_checks_state: checks,
      group_sha: group.sha,
      tables,
      differences: report.differences.filter((d) => d.group === group.name).length,
    };
  });
}
