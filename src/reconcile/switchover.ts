/**
 * The plan for the final switch: what is done, what is missing, and what only a person can decide. It takes
 * times from the record of a rehearsal. Without one it says so, and does not guess.
 */
import type { Coverage } from "./inventory.ts";
import type { LedgerEntry, RehearsalEntry } from "./ledger.ts";
import type { Lineage } from "./lineage.ts";
import type { Mapping, TableMapping } from "./mapping.ts";
import { readMoment, showDuration } from "./moments.ts";
import { count, worst, type State } from "./report.ts";
import { evaluateRuns, loadsOf, type RunStatus } from "./status.ts";

export interface SwitchoverStep {
  step: number;
  title: string;
  /** `person`: nothing is missing, and a person does or decides it. */
  state: "ready" | "not-ready" | "person";
  details: string[];
}

export interface SwitchoverPlan {
  /** Whether a person can decide now. The decision itself is never ours. */
  ready: boolean;
  /** The state of the data, for the exit code. */
  state: State;
  steps: SwitchoverStep[];
  advice: string[];
}

export interface SwitchoverOptions {
  now: Date;
  freezeWindowMs?: number;
  /** How to go back after the switch: the text, or where it is written. */
  rollbackPlan?: string;
  inventory?: Coverage;
  lineage?: Pick<Lineage, "holes">;
  /** When it is known already. */
  runs?: RunStatus;
}

const CONTINUOUS_BELOW_MS = 15 * 60_000;
const at = (moment: string): number => readMoment(moment)!;

export function evaluateSwitchover(mapping: Mapping, entries: LedgerEntry[], options: SwitchoverOptions): SwitchoverPlan {
  const runs = options.runs ?? evaluateRuns(mapping, entries, options.now);
  const tables = mapping.groups.flatMap((g) => g.tables);
  const histories = loadsOf(mapping, entries);
  const steps: SwitchoverStep[] = [];
  const add = (title: string, missing: string[], done: string[], state: "ready" | "person" = "ready") =>
    steps.push({ step: steps.length + 1, title, state: missing.length > 0 ? "not-ready" : state, details: [...missing, ...done] });
  const matchedAfter = (table: TableMapping, moment: number) => histories.get(table)!.compared.some((c) => c.table.state === "matched" && at(c.entry.started) > moment);

  // 1. Every table once completely, and checked. A swarm can bring the parts of a full load.
  const fullMissing: string[] = [];
  for (const table of tables) {
    const full = histories.get(table)!.loads.filter((l) => l.mode === "full").map((l) => at(l.finished));
    if (full.length === 0) fullMissing.push(`${table.label}: the record has no full load.`);
    else if (!matchedAfter(table, Math.min(...full))) fullMissing.push(`${table.label}: no comparison after its full load matched.`);
  }
  add("Load everything completely, and check it completely", fullMissing, fullMissing.length === 0 ? [`${count(tables.length, "table")} loaded completely and matched afterwards.`] : []);

  // 2. The delta loads.
  const deltas = tables.filter((t) => t.load?.mode === "delta");
  const deltaMissing: string[] = [];
  for (const table of deltas) {
    const delta = histories.get(table)!.loads.filter((l) => l.mode === "delta").map((l) => at(l.finished));
    if (delta.length === 0) deltaMissing.push(`${table.label}: the record has no delta load.`);
    else if (!matchedAfter(table, Math.max(...delta))) deltaMissing.push(`${table.label}: no comparison after its last delta load matched.`);
  }
  add("Load the changes, and check each load", deltaMissing, deltas.length === 0 ? ["No table is loaded by its changes."] : deltaMissing.length === 0 ? [`${count(deltas.length, "table")} matched after the last delta load.`] : []);

  // 3. The rehearsal.
  const rehearsals = entries.filter((e): e is RehearsalEntry => e.kind === "rehearsal").sort((a, b) => at(a.finished) - at(b.finished));
  const complete = rehearsals.filter((r) => mapping.groups.every((g) => r.groups.includes(g.name)));
  const rehearsal = complete.at(-1);
  add(
    "Rehearse the switch, and measure it",
    rehearsal ? [] : [rehearsals.length > 0 ? "No rehearsal covered all groups, so nobody knows how long the source has to stand still." : "There was no rehearsal, so nobody knows how long the source has to stand still. We do not guess it: rehearse steps 5 to 7, and record it with 'reconcile record-load --rehearsal'."],
    rehearsal ? [`The source stood still for ${showDuration(rehearsal.freeze_duration_ms)} in the rehearsal ${rehearsal.run}.`] : [],
  );

  // 4. Everything explained while the source is still in use.
  const open: string[] = [];
  for (const group of runs.groups) {
    if (group.state === "matched") continue;
    const own = group.tables.filter((t) => t.state !== "matched").map((t) => `${t.table} is ${t.state}`);
    open.push(`Group ${group.name} is ${group.state}: ${[...own, ...group.because].join("; ")}`);
  }
  if (!options.inventory) open.push("Nobody has listed the objects of the source, so something can be missing. Give the list with --inventory.");
  else {
    const mapped = new Set(tables.map((t) => t.label));
    const others = options.inventory.objects.filter((o) => o.state !== "matched" && o.state !== "out-of-scope" && !mapped.has(o.object));
    if (others.length > 0) open.push(`${count(others.length, "object")} of the source ${others.length === 1 ? "is" : "are"} open: ${others.slice(0, 5).map((o) => o.object).join(", ")}${others.length > 5 ? ", ..." : ""}.`);
    else if (options.inventory.state !== "matched" && open.length === 0) open.push("Not every object of the source is accounted for. See 'reconcile inventory'.");
  }
  const holes = options.lineage?.holes ?? [];
  if (holes.length > 0) open.push(`The lineage has ${count(holes.length, "hole")}: ${[...new Set(holes.map((h) => h.object))].slice(0, 5).join(", ")}${holes.length > 5 ? ", ..." : ""}.`);
  add("Check everything while the source is still in use", open, [...(open.length === 0 ? ["All groups matched, and every object of the source is accounted for."] : []), ...(options.lineage ? [] : ["No lineage was given, so unknown consumers of the source would not show."])]);

  // 5. The freeze.
  const last = tables.map((t) => `${t.label} (${t.load?.mode ?? "full"})`);
  add("Stop all writing in the source, and load the last changes", [], [`Load ${last.join(", ")} as of one cut-off for each group, and record each load.`], "person");

  // 6. Whether the final check fits.
  add(...finalCheck(mapping, histories, rehearsal, options.freezeWindowMs));

  // 7. The decision.
  const rollback = options.rollbackPlan?.trim();
  add(
    "A person decides about the switch",
    rollback ? [] : ["Nobody has written how to go back after the switch. Say it with --rollback-plan."],
    ["Until the switch, going back only means staying on the source.", ...(rollback ? [`After the switch: ${rollback}`] : [])],
    "person",
  );

  const advice =
    options.freezeWindowMs !== undefined && options.freezeWindowMs <= CONTINUOUS_BELOW_MS
      ? [`${showDuration(options.freezeWindowMs)} are short for a last load and a check. Consider continuous replication. The checks stay the same.`]
      : [];
  return { ready: steps.every((s) => s.state !== "not-ready"), state: worst([runs.state, ...(options.inventory ? [options.inventory.state] : [])]), steps, advice };
}

function finalCheck(mapping: Mapping, histories: ReturnType<typeof loadsOf>, rehearsal: RehearsalEntry | undefined, window: number | undefined): [title: string, missing: string[], done: string[]] {
  const title = "Check everything a last time while the source stands still";
  /** What was measured in one piece: a table, or a group when nobody measured its tables. */
  const pieces: Array<{ tables: TableMapping[]; ms: number }> = [];
  const unmeasured: string[] = [];
  let ofGroups = 0;
  for (const group of mapping.groups) {
    const last = group.tables.map((t) => ({ table: t, compared: histories.get(t)!.compared.filter((c) => c.table.state !== "not-compared").sort((a, b) => at(a.entry.started) - at(b.entry.started)).at(-1) }));
    const missing = last.filter((l) => !l.compared);
    unmeasured.push(...missing.map((l) => l.table.label));
    if (missing.length > 0) continue;
    const runs = [...new Set(last.map((l) => l.compared!.entry))];
    const whole = Math.max(...runs.map((e) => at(e.finished) - at(e.started)));
    if (last.some((l) => l.compared!.table.check_ms === undefined)) pieces.push({ tables: group.tables, ms: whole });
    else {
      for (const { table, compared } of last) pieces.push({ tables: [table], ms: compared!.table.check_ms! });
      ofGroups += Math.max(0, whole - last.reduce((n, l) => n + l.compared!.table.check_ms!, 0));
    }
  }
  const checks = pieces.reduce((n, p) => n + p.ms, 0) + ofGroups;
  const measured = unmeasured.length === 0 ? [`The last complete comparisons took ${showDuration(checks)} together.`] : [];
  const missing = unmeasured.length > 0 ? [`No comparison of ${unmeasured.join(", ")} was measured.`] : [];
  if (window === undefined) return [title, [...missing, "Nobody has said how long the source may stand still, so nobody can say whether the check fits. Say it with --freeze-window, such as 4h."], measured];
  if (missing.length > 0) return [title, missing, measured];

  // The rehearsal has the loads and the switch in it as well. They need their time whatever is compared.
  const fixed = Math.max(ofGroups, (rehearsal?.freeze_duration_ms ?? 0) - (checks - ofGroups));
  const needed = checks - ofGroups + fixed;
  if (needed <= window) return [title, [], [...measured, `The switch needs ${showDuration(needed)}, and the source may stand still for ${showDuration(window)}. All tables are compared to their full depth.`]];
  if (fixed > window) return [title, [`Without any check, the last load and the switch need ${showDuration(fixed)}, and the source may stand still for ${showDuration(window)}.`], measured];

  // Those with an approval give way first. Of the others, as many as possible keep the full check.
  const reducible = (p: (typeof pieces)[number]) => p.tables.every((t) => t.finalCheck?.approvedBy);
  let left = window - fixed;
  const without: TableMapping[] = [];
  for (const piece of [...pieces].sort((a, b) => Number(reducible(a)) - Number(reducible(b)) || a.ms - b.ms)) {
    if (piece.ms <= left) left -= piece.ms;
    else without.push(...piece.tables);
  }
  const intro = `The switch needs ${showDuration(needed)}, and the source may stand still for ${showDuration(window)}, so not every table can be compared to its full depth.`;
  const open = without.filter((t) => !t.finalCheck?.approvedBy).map((t) => `${t.label} does not fit, and ${t.finalCheck ? "nobody has approved its final_check" : "has no final_check in the mapping"}. Say before the switch which depth is enough, and who accepts it.`);
  const accepted = without.flatMap((t) => (t.finalCheck?.approvedBy ? [`${t.label} gets only ${t.finalCheck.depth === "totals" ? "counts, keys and totals" : "its structure"}: ${t.finalCheck.because} (${t.finalCheck.approvedBy}).`] : []));
  return [title, open, [intro, ...accepted, ...(accepted.length > 0 ? ["How long the smaller checks take was not measured. Rehearse them."] : []), ...measured]];
}
