/**
 * What is still true after several loads, from the mapping and the record of runs.
 *
 * Every rule here errs on one side: a result counts only when the record shows that it still holds. The
 * comparison has to start after the last load ended, the latest comparison counts even when an older one was
 * better, and without a record of a load nobody can say what became outdated.
 */
import type { ApproveEntry, ComparedTable, CompareEntry, LedgerEntry, LoadEntry } from "./ledger.ts";
import { findTables, type Group, type Mapping, type TableMapping } from "./mapping.ts";
import { readMoment, showDuration } from "./moments.ts";
import { NO_VALUE } from "./checks.ts";
import { worst, type State } from "./report.ts";
import type { Baseline } from "./run.ts";

export interface TableStatus {
  group: string;
  table: string;
  to: string;
  state: State;
  /** Why it is not `matched`. */
  because: string[];
  /** The latest comparison. */
  run?: string;
  comparedAt?: string;
  cutOff?: string;
  /** When its last load ended. */
  loadedAt?: string;
}

export interface GroupStatus {
  name: string;
  state: State;
  /** Of the group itself: its relationships, its figures and its cut-off. A group passes as a whole. */
  own: State;
  because: string[];
  tables: TableStatus[];
}

export interface RunStatus {
  state: State;
  groups: GroupStatus[];
  notes: string[];
}

interface Compared {
  entry: CompareEntry;
  table: ComparedTable;
}

interface History {
  /** Every load that can have changed the table. */
  loads: LoadEntry[];
  /** Whether one of them was recorded for this table in this group. */
  recorded: boolean;
  /** Runs of loads that do not say which of several targets they are about. */
  unclear: string[];
  compared: Compared[];
  baseline: Baseline;
}

const at = (moment: string): number => readMoment(moment)!;
/** The last one of those with the highest value. */
const latest = <T>(items: T[], valueOf: (item: T) => number): T | undefined => items.reduce<T | undefined>((best, item) => (best === undefined || valueOf(item) >= valueOf(best) ? item : best), undefined);

const resolved = new WeakMap<Mapping, Map<string, TableMapping[]>>();

/** Remembered, because a record has the same few names in every line. */
function tablesOf(mapping: Mapping, from: string, to?: string): TableMapping[] {
  const known = resolved.get(mapping) ?? new Map<string, TableMapping[]>();
  resolved.set(mapping, known);
  const key = JSON.stringify([from, to]);
  if (!known.has(key)) {
    let tables: TableMapping[] = [];
    try {
      tables = findTables(mapping, from, to);
    } catch {
      // Not a name in this database, so no table of the mapping.
    }
    known.set(key, tables);
  }
  return known.get(key)!;
}

const comparedAs = (entry: CompareEntry, table: TableMapping, mapping: Mapping): ComparedTable | undefined => (entry.group === table.group ? entry.tables.find((t) => tablesOf(mapping, t.from, t.to).includes(table)) : undefined);

/** Follows one table through the record: which columns and which versions of its rules somebody has accepted. */
function readBaseline(table: TableMapping, entries: LedgerEntry[], mapping: Mapping): Baseline {
  const approvals: Array<{ index: number; entry: ApproveEntry }> = [];
  /** The accepted (tableSha, ruleSha) of each rule. Undefined until the table matched once: until then, the mapping alone decides. */
  let accepted: Map<string, { tableSha: string; ruleSha: string }> | undefined;
  /** Where more rows differed than were approved, by the id of the rule. Persists until explicitly renewed after the overflow. */
  const overflow = new Map<string, number>();
  let columns: string[] | undefined;
  let newColumns: string[] = [];
  let last: ComparedTable | undefined;

  const isApproved = (tableSha: string, rule: string, ruleSha: string, after: number) =>
    approvals.some(({ index, entry }) => index > after && entry.table_sha === tableSha && (entry.rule_id === undefined || (entry.rule_id === rule && entry.rule_sha === ruleSha)));
  const isWholeTableApproved = (tableSha: string, after: number) =>
    approvals.some(({ index, entry }) => index > after && entry.table_sha === tableSha && entry.rule_id === undefined);
  /** Rules that were exceeded and are gone. The same rule under another name is not a new approval. */
  const replacedRules = (now: string[]) => [...overflow.keys()].filter((id) => !now.includes(id));
  const accept = (compared: ComparedTable) => {
    if (compared.state !== "matched") return;
    const hits = compared.expected_hits ?? [];
    const next = new Map(accepted);
    const replaced = replacedRules(hits.map((h) => h.id));
    for (const { id, rule_sha } of hits) {
      const prev = accepted?.get(id);
      const known = overflow.has(id)
        ? false
        : accepted === undefined
          ? replaced.length === 0
          : prev !== undefined && prev.ruleSha === rule_sha && prev.tableSha === compared.table_sha;
      if (!known && !isApproved(compared.table_sha, id, rule_sha, overflow.get(id) ?? -1)) {
        continue;
      }
      next.set(id, { tableSha: compared.table_sha, ruleSha: rule_sha });
      overflow.delete(id);
    }
    // Only an explicit whole-table approval after the overflow can clear a removed rule's overflow history.
    for (const id of replaced) {
      const exceededAt = overflow.get(id)!;
      if (isWholeTableApproved(compared.table_sha, exceededAt)) overflow.delete(id);
    }
    accepted = next;
  };

  for (const [index, entry] of entries.entries()) {
    if (entry.kind === "compare") {
      const compared = comparedAs(entry, table, mapping);
      if (!compared) continue;
      for (const hit of compared.expected_hits ?? []) if (hit.exceeded) overflow.set(hit.id, index);
      if (compared.new_columns) newColumns = [...new Set([...newColumns, ...compared.new_columns])];
      else if (compared.source_columns) [columns, newColumns] = [compared.source_columns, []];
      last = compared;
      accept(compared);
    } else if (entry.kind === "approve" && entry.group === table.group && tablesOf(mapping, entry.from, entry.to).includes(table)) {
      approvals.push({ index, entry });
      // The approval of the whole table is also about the columns that stopped it, and about no later ones.
      if (entry.rule_id === undefined && entry.table_sha === table.sha && columns) [columns, newColumns] = [[...columns, ...newColumns], []];
      // The comparison can come before the approval.
      if (last) accept(last);
    }
  }

  const openApprovals = table.expected.flatMap((rule): Baseline["openApprovals"] => {
    const renew = `A person has to renew it: 'reconcile approve --group ${table.group} --table ${table.label} --rule ${rule.id}'.`;
    const exceeded = overflow.get(rule.id);
    if (exceeded !== undefined) return isApproved(table.sha, rule.id, rule.sha, exceeded) ? [] : [{ rule: rule.id, because: `It is open again, because more rows differed than were approved, in the run ${entries[exceeded]!.run}. ${renew}` }];
    const prev = accepted?.get(rule.id);
    const isNew = accepted
      ? prev === undefined || prev.ruleSha !== rule.sha || prev.tableSha !== table.sha
      : replacedRules(table.expected.map((e) => e.id)).length > 0;
    if (!isNew || isApproved(table.sha, rule.id, rule.sha, -1)) return [];
    if (!accepted) return [{ rule: rule.id, because: `It replaces a rule that covered more rows than were approved. ${renew}` }];
    const whatChanged = !prev ? "was added" : prev.ruleSha !== rule.sha ? "changed" : "depends on a table mapping that changed";
    return [{ rule: rule.id, because: `It is open again, because the rule ${whatChanged} after the table matched. ${renew}` }];
  });
  return { ...(columns ? { columns } : {}), openApprovals };
}

export const readBaselines = (mapping: Mapping, entries: LedgerEntry[]): Map<TableMapping, Baseline> => new Map(mapping.groups.flatMap((g) => g.tables).map((t) => [t, readBaseline(t, entries, mapping)]));

/** Every load of the record at the tables it is about, and notes about those that are about none. */
function readHistories(mapping: Mapping, entries: LedgerEntry[]): { histories: Map<TableMapping, History>; notes: string[] } {
  const baselines = readBaselines(mapping, entries);
  const histories = new Map([...baselines].map(([table, baseline]): [TableMapping, History] => [table, { loads: [], recorded: false, unclear: [], compared: [], baseline }]));
  const unknown = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "compare") {
      for (const [table, history] of histories) {
        const compared = comparedAs(entry, table, mapping);
        if (compared) history.compared.push({ entry, table: compared });
      }
    }
    if (entry.kind !== "load") continue;
    const meant = tablesOf(mapping, entry.table, entry.target);
    if (meant.length === 0) unknown.add(entry.table);
    const own = meant.filter((t) => t.group === entry.group);
    for (const table of own.length > 0 ? own : meant) {
      const history = histories.get(table)!;
      // It counts as a load in any case. Whether it was the load of THIS target is verified by target identity (or same mapping for legacy entries).
      history.loads.push(entry);
      const targetVerified = entry.target !== undefined || entry.mapping === mapping.sha;
      if (own.length === 1 && targetVerified) history.recorded = true;
      if (own.length > 1 || (own.length === 1 && !targetVerified)) history.unclear.push(entry.run);
    }
  }
  return { histories, notes: [...unknown].sort().map((name) => `The record has loads of ${name}, which the mapping does not name.`) };
}

/** The whole table. */
const ALL = "";
const slicesOf = (load: LoadEntry): string[] => (load.slices && load.slices.length > 0 && !load.slices.includes(ALL) ? load.slices : [ALL]);
/** A month is a part of its year, and everything is a part of the table. */
const isIn = (part: string, whole: string): boolean => part === whole || whole === ALL || (whole !== NO_VALUE && part.startsWith(`${whole}-`));
const overlap = (a: LoadEntry, b: LoadEntry): string[] => slicesOf(a).flatMap((x) => slicesOf(b).flatMap((y) => (isIn(x, y) ? [x] : isIn(y, x) ? [y] : [])));

/**
 * Slices that two loads wrote at the same time, without a clean load since. Which of the two won is not known,
 * and rows of both can be there.
 */
export function openCollisions(loads: LoadEntry[]): Array<{ slice: string; runs: [string, string] }> {
  const inTime = loads.map((load) => ({ load, from: at(load.started), to: at(load.finished) })).sort((a, b) => a.from - b.from);
  type Timed = (typeof inTime)[number];
  const collisions: Array<{ slice: string; a: Timed; b: Timed }> = [];
  for (const [i, a] of inTime.entries()) {
    for (const b of inTime.slice(i + 1)) {
      if (b.from >= a.to) break;
      if (a.from < b.to) for (const slice of new Set(overlap(a.load, b.load))) collisions.push({ slice, a, b });
    }
  }
  const replaces = (load: LoadEntry, slice: string) => slicesOf(load).some((s) => (s === ALL ? load.mode === "full" : isIn(slice, s)));
  const isClean = (x: Timed, slice: string) => !collisions.some((c) => (c.a === x || c.b === x) && (isIn(c.slice, slice) || isIn(slice, c.slice)));
  return collisions
    .filter(({ slice, a, b }) => !inTime.some((x) => x.from >= Math.max(a.to, b.to) && replaces(x.load, slice) && isClean(x, slice)))
    .map(({ slice, a, b }) => ({ slice, runs: [a.load.run, b.load.run] }));
}

function judgeTable(table: TableMapping, history: History, now: number): TableStatus {
  const { loads, compared, baseline } = history;
  const found: Array<{ state: State; because: string }> = [];
  const add = (state: State, because: string) => found.push({ state, because });
  const last = latest(compared, (c) => at(c.entry.started));
  const lastLoad = latest(loads, (l) => at(l.finished));

  if (!history.recorded) {
    const unclear = history.unclear.at(-1);
    add("not-compared", unclear ? `The load ${unclear} does not say which of the targets of ${table.label} it is about.` : "The record has no load of it, so nobody can say whether a result is outdated.");
  }
  if (!last) add("not-compared", "No comparison of it is recorded.");
  else {
    const started = at(last.entry.started);
    const run = `the comparison of the run ${last.entry.run}`;
    if (last.table.state === "different") add("different", `The latest comparison, in the run ${last.entry.run}, found differences without a decision.`);
    if (last.table.state === "not-compared") add("not-compared", `The latest comparison, in the run ${last.entry.run}, was not complete.`);
    if (last.table.state === "outdated") add("outdated", `The latest comparison, in the run ${last.entry.run}, says so.`);
    const later = loads.filter((l) => at(l.finished) >= started);
    if (later.length > 0) add("outdated", `The load ${latest(later, (l) => at(l.finished))!.run} ended after ${run} had started.`);
    if (started > now) add("outdated", `The time of ${run} is in the future, so nobody can say what was loaded before it.`);
    if (last.table.table_sha !== table.sha) add("outdated", `Its mapping changed after ${run}.`);
    const { load } = table;
    if (load?.mode === "delta" && load.fullCheckMs !== undefined) {
      const full = latest(compared.filter((c) => c.table.depth === "rows" && c.table.state === "matched"), (c) => at(c.entry.started));
      const age = full && now - at(full.entry.started);
      if (age === undefined) add("outdated", "Its full check of all rows is due: none has matched yet. A delta check never relies on changed_by alone.");
      else if (age > load.fullCheckMs) add("outdated", `Its full check of all rows is overdue: the last one that matched is ${showDuration(age)} old, and ${load.fullCheckText} are allowed. A delta check never relies on changed_by alone.`);
    }
  }
  const collisions = openCollisions(loads);
  if (collisions.length > 0) {
    const { slice, runs } = collisions.at(-1)!;
    add("outdated", `The loads ${runs.join(" and ")} wrote ${slice === ALL ? "the table" : `the slice ${slice}`} at the same time${collisions.length > 1 ? `, and ${collisions.length - 1} more pairs did` : ""}. Load it again, alone, and compare it.`);
  }
  for (const { rule, because } of baseline.openApprovals) add("outdated", `The approval of '${rule}': ${because}`);
  return {
    group: table.group,
    table: table.label,
    to: table.toLabel,
    state: worst(found.map((f) => f.state)),
    because: found.map((f) => f.because),
    ...(last ? { run: last.entry.run, comparedAt: last.entry.started } : {}),
    ...(last?.entry.cut_off ? { cutOff: last.entry.cut_off } : {}),
    ...(lastLoad ? { loadedAt: lastLoad.finished } : {}),
  };
}

/**
 * Loads whose data still contributes to the table's current state:
 * - Always includes every load belonging to the latest load's run (so conflicting cut-offs within one run are caught).
 * - Includes any earlier sliced load whose slices were not completely covered by a later unsliced full load or later loads of the same/enclosing slices.
 * - Earlier unsliced loads from prior runs are superseded once a later run loads/advances the table.
 */
function contributingLoads(loads: LoadEntry[]): LoadEntry[] {
  const lastLoad = latest(loads, (l) => at(l.finished));
  if (!lastLoad) return [];
  const ordered = loads.map((load, idx) => ({ load, idx, finished: at(load.finished) }));
  return ordered
    .filter(({ load, idx, finished }) => {
      if (load.run === lastLoad.run) return true;
      const ownSlices = slicesOf(load);
      // Earlier unsliced loads from a previous run are superseded by the later run's load/delta.
      if (ownSlices.length === 1 && ownSlices[0] === ALL) return false;
      const later = ordered.filter((other) => other.finished > finished || (other.finished === finished && other.idx > idx));
      if (later.length === 0) return true;
      return !ownSlices.every((slice) =>
        later.some(({ load: newer }) =>
          slicesOf(newer).some((newerSlice) => (newerSlice === ALL ? newer.mode === "full" : isIn(slice, newerSlice))),
        ),
      );
    })
    .map((x) => x.load);
}

/** All tables of a group have to show one moment, across all contributing unsuperseded loads and their last comparisons. */
function cutOffProblem(group: Group, histories: Map<TableMapping, History>): string | undefined {
  const cutOffs = new Map<number, string>();
  for (const table of group.tables) {
    const { loads, compared } = histories.get(table)!;
    const lastLoad = latest(loads, (l) => at(l.finished));
    const comparison = latest(compared, (c) => at(c.entry.started))?.entry;
    // One older than the load is outdated anyway, and its moment has to be another one.
    const isLater = comparison !== undefined && (!lastLoad || at(comparison.started) > at(lastLoad.finished));
    const activeLoads = contributingLoads(loads);
    for (const entry of [...activeLoads, ...(isLater ? [comparison] : [])]) {
      if (entry.cut_off === undefined) return `The ${entry.kind === "load" ? "load" : "comparison"} ${entry.run} of ${table.label} names no cut-off, so nobody can say whether the tables of the group show the same moment.`;
      cutOffs.set(at(entry.cut_off), entry.cut_off);
    }
  }
  return cutOffs.size > 1 ? `Its tables were loaded or compared as of different moments: ${[...cutOffs].sort(([a], [b]) => a - b).map(([, text]) => text).join(", ")}.` : undefined;
}

export function evaluateRuns(mapping: Mapping, entries: LedgerEntry[], now: Date): RunStatus {
  const { histories, notes } = readHistories(mapping, entries);
  const groups = mapping.groups.map((group): GroupStatus => {
    const tables = group.tables.map((t) => judgeTable(t, histories.get(t)!, now.getTime()));
    const found: Array<{ state: State; because: string }> = [];
    const last = latest(entries.filter((e): e is CompareEntry => e.kind === "compare" && e.group === group.name), (e) => at(e.started));
    if (last && last.group_checks_state !== "matched") {
      const what = last.group_checks_state === "different" ? "has differences without a decision" : "was not complete";
      found.push({ state: last.group_checks_state, because: `The comparison of its relationships and figures, in the run ${last.run}, ${what}.` });
    }
    const hasChecks = group.relations.length + group.figures.length > 0;
    if (last && hasChecks && (last.group_sha === undefined ? last.mapping !== mapping.sha : last.group_sha !== group.sha)) found.push({ state: "outdated", because: `Its relationships or figures changed in the mapping after the run ${last.run}.` });
    const problem = cutOffProblem(group, histories);
    if (problem) found.push({ state: "not-compared", because: problem });
    const own = worst(found.map((f) => f.state));
    return { name: group.name, state: worst([...tables.map((t) => t.state), own]), own, because: found.map((f) => f.because), tables };
  });
  return { state: worst(groups.map((g) => g.state)), groups, notes };
}

/** Whether one table was loaded completely, and which modes the record has. For the plan of the switch. */
export function loadsOf(mapping: Mapping, entries: LedgerEntry[]): Map<TableMapping, { loads: LoadEntry[]; compared: Compared[] }> {
  return new Map([...readHistories(mapping, entries).histories].map(([table, { loads, compared }]) => [table, { loads, compared }]));
}
