import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runReconcileCli } from "../src/reconcile/command.ts";
import type { Coverage } from "../src/reconcile/inventory.ts";
import { appendLedger, readLedger, type ApproveEntry, type CompareEntry, type ComparedTable, type LedgerEntry, type LoadEntry, type RehearsalEntry } from "../src/reconcile/ledger.ts";
import { findTables, readMapping, type Mapping } from "../src/reconcile/mapping.ts";
import { isCalendarSlice, readDuration, readMoment, showDuration } from "../src/reconcile/moments.ts";
import { EXIT_CODE, worst, type Report, type State } from "../src/reconcile/report.ts";
import { readResult } from "../src/reconcile/results.ts";
import { compareResults } from "../src/reconcile/run.ts";
import { writeSql } from "../src/reconcile/sql.ts";
import { evaluateRuns, openCollisions } from "../src/reconcile/status.ts";
import { evaluateSwitchover } from "../src/reconcile/switchover.ts";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-reconcile-runs-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

let made = 0;
function folder(files: Record<string, string> = {}): string {
  const dir = path.join(root, `case-${++made}`);
  fs.mkdirSync(dir);
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  return dir;
}
const mappingOf = (yaml: string): Mapping => readMapping(path.join(folder({ "reconcile.yaml": yaml }), "reconcile.yaml"));

// ---------------------------------------------------------------------------------------------------
// The state machine, with a record written by hand

const YAML = `version: "1.0.0"
source: {engine: sqlite, path: old.sqlite}
target: {engine: sqlite, path: new.sqlite}
groups:
  - name: shop
    tables:
      - {from: orders, to: orders, key: [id], load: {mode: delta, changed_by: updated_at, full_check: 7d}}
      - {from: customers, to: customers, key: [id], load: {mode: full}}
    relations: [{child: orders.customer_id, parent: customers.id}]
`;
const MAPPING = mappingOf(YAML);
const CUT = "2026-03-01T00:00:00Z";
/** 10:05 is `at(5)`, and 11:00 is `at(60)`. */
const at = (minute: number): string => new Date(Date.UTC(2026, 2, 1, 10, minute)).toISOString();
const NOW = new Date(at(600));

const load = (run: string, table: string, from: number, to: number, rest: Partial<LoadEntry> = {}): LoadEntry => ({ run, kind: "load", mode: "full", group: "shop", table, target: table, cut_off: CUT, started: at(from), finished: at(to), mapping: MAPPING.sha, ...rest });

function comparison(run: string, minute: number, { of = MAPPING, tables = {}, ...entry }: Partial<Omit<CompareEntry, "tables">> & { of?: Mapping; tables?: Record<string, Partial<ComparedTable>> } = {}): CompareEntry {
  const group = of.groups[0]!;
  return {
    run, kind: "compare", group: "shop", cut_off: CUT, started: at(minute), finished: at(minute + 1), mapping: of.sha,
    state: "matched", group_checks_state: "matched", group_sha: group.sha, differences: 0,
    tables: group.tables.map((t) => ({
      from: t.label, to: t.toLabel, table_sha: t.sha, depth: t.depth, state: "matched" as State,
      expected_hits: t.expected.map((e) => ({ id: e.id, rule_sha: e.sha, rows: 1, of: 10, approved_by: e.approvedBy })),
      ...tables[t.toLabel],
    })),
    ...entry,
  };
}
const LOADS = [load("1", "orders", 0, 5), load("1", "customers", 0, 6)];
/** `orders matched`, and the first reason of a table or of the group. */
function judge(entries: LedgerEntry[], mapping = MAPPING, now = NOW) {
  const status = evaluateRuns(mapping, entries, now);
  const group = status.groups[0]!;
  return { state: status.state, tables: Object.fromEntries(group.tables.map((t) => [t.to, t.state])), because: [...group.because, ...group.tables.flatMap((t) => t.because)].join(" "), notes: status.notes };
}

describe("states", () => {
  test("a difference is worse than what nobody compared, and that is worse than what is outdated", () => {
    expect(worst(["matched", "outdated"])).toBe("outdated");
    expect(worst(["outdated", "not-compared", "matched"])).toBe("not-compared");
    expect(worst(["outdated", "not-compared", "different"])).toBe("different");
    expect(worst([])).toBe("matched");
    expect(EXIT_CODE).toEqual({ matched: 0, different: 1, "not-compared": 2, outdated: 2 });
  });
});

describe("freshness: a comparison counts when it started after the last load ended", () => {
  test("loaded and then compared", () => {
    expect(judge([...LOADS, comparison("1", 10)])).toEqual({ state: "matched", tables: { orders: "matched", customers: "matched" }, because: "", notes: [] });
  });

  test("a load that ended while or after it was compared makes it outdated", () => {
    for (const [from, to] of [[8, 12], [9, 10], [20, 30], [8, 10]] as const) {
      const result = judge([...LOADS, load("2", "orders", from, to), comparison("1", 10)]);
      expect(result.tables).toEqual({ orders: "outdated", customers: "matched" });
      expect(result.state).toBe("outdated");
      expect(result.because).toContain("The load 2 ended after the comparison of the run 1 had started.");
    }
    // The order of the lines does not matter, only the moments.
    expect(judge([comparison("1", 10), ...LOADS]).state).toBe("matched");
    expect(judge([...LOADS, load("2", "orders", 20, 30), comparison("1", 10), comparison("2", 31)]).state).toBe("matched");
  });

  test("the latest comparison counts, also when an older one was better", () => {
    const failed = (state: State) => comparison("2", 20, { state, tables: { orders: { state } } });
    expect(judge([...LOADS, comparison("1", 10), failed("different")])).toMatchObject({ state: "different", tables: { orders: "different" } });
    expect(judge([...LOADS, comparison("1", 10), failed("not-compared")])).toMatchObject({ state: "not-compared", tables: { orders: "not-compared" } });
    // An older failure that was written later does not hide the newer match.
    expect(judge([...LOADS, comparison("3", 30), failed("different")]).state).toBe("matched");
    // A new load does not make a difference go away.
    expect(judge([...LOADS, failed("different"), load("3", "orders", 30, 31)]).tables.orders).toBe("different");
  });

  test("relationships and figures of the group stay different, even when each table matched", () => {
    for (const state of ["different", "not-compared"] as const) {
      const result = judge([...LOADS, comparison("1", 10), comparison("2", 20, { state, group_checks_state: state })]);
      expect(result).toMatchObject({ state, tables: { orders: "matched", customers: "matched" } });
      expect(result.because).toContain("relationships and figures, in the run 2,");
    }
    // A relationship that nobody has compared yet.
    const more = mappingOf(YAML.replace("parent: customers.id}]", "parent: customers.id}, {child: customers.id, parent: orders.customer_id}]"));
    expect(judge([...LOADS, comparison("1", 10)], more)).toMatchObject({ state: "outdated", because: expect.stringContaining("relationships or figures changed in the mapping") });
  });

  test("without a load in the record, nothing matches", () => {
    expect(judge([comparison("1", 10)])).toMatchObject({ state: "not-compared", tables: { orders: "not-compared", customers: "not-compared" } });
    expect(judge([LOADS[0]!, comparison("1", 10)]).tables).toEqual({ orders: "matched", customers: "not-compared" });
    expect(judge([]).because).toContain("No comparison of it is recorded.");
    // The loader wrote the name of another group. It is a load of the table, and not the one that was planned.
    expect(judge([...LOADS, comparison("1", 10), load("2", "orders", 20, 21, { group: "shpo" })]).tables.orders).toBe("outdated");
    expect(judge([...LOADS, comparison("1", 10), load("2", "invoices", 20, 21)]).notes).toEqual(["The record has loads of invoices, which the mapping does not name."]);
  });

  test("another file of the target was never compared", () => {
    expect(judge([...LOADS, comparison("1", 10)], mappingOf(YAML.replace("path: new.sqlite", "path: production.sqlite"))).tables).toEqual({ orders: "outdated", customers: "outdated" });
  });

  test("a comparison from the future proves nothing", () => {
    expect(judge([...LOADS, comparison("1", 700)]).tables.orders).toBe("outdated");
  });
});

describe("the cut-off of a group", () => {
  test("has to be the same in all last loads and comparisons", () => {
    const other = "2026-03-01T01:00:00Z";
    expect(judge([LOADS[0]!, { ...LOADS[1]!, cut_off: other }, comparison("1", 10)])).toMatchObject({ state: "not-compared", because: expect.stringContaining(`as of different moments: ${CUT}, ${other}`) });
    expect(judge([...LOADS, comparison("1", 10, { cut_off: other })]).state).toBe("not-compared");
    // The same moment in another time zone.
    expect(judge([LOADS[0]!, { ...LOADS[1]!, cut_off: "2026-03-01T02:00:00+02:00" }, comparison("1", 10)]).state).toBe("matched");
    // Older loads had an older one.
    expect(judge([load("0", "orders", -20, -10, { cut_off: other }), ...LOADS, comparison("1", 10)]).state).toBe("matched");
    // Two parts of one run.
    expect(judge([load("1", "orders", -20, -10, { cut_off: other, slices: ["2026-01"] }), ...LOADS, comparison("1", 10)]).state).toBe("not-compared");
  });

  test("a comparison from before the load is outdated, and not of another moment", () => {
    const next = { cut_off: "2026-03-02T00:00:00Z" };
    expect(judge([...LOADS, comparison("1", 10), load("2", "orders", 20, 21, next), load("2", "customers", 20, 21, next)]).state).toBe("outdated");
  });

  test("has to be there", () => {
    const { cut_off: _, ...without } = LOADS[0]!;
    expect(judge([without, LOADS[1]!, comparison("1", 10)])).toMatchObject({ state: "not-compared", because: expect.stringContaining("names no cut-off") });
    expect(judge([...LOADS, comparison("1", 10, { cut_off: undefined })]).state).toBe("not-compared");
  });
});

describe("two loads of one slice at the same time", () => {
  const january = { mode: "delta" as const, slices: ["2026-01"] };
  const collide = [...LOADS, load("a", "orders", 10, 20, january), load("b", "orders", 15, 25, january)];

  test("make it outdated, although it was compared afterwards", () => {
    expect(judge([...collide, comparison("2", 30)])).toMatchObject({ tables: { orders: "outdated", customers: "matched" }, because: expect.stringContaining("The loads a and b wrote the slice 2026-01 at the same time.") });
  });

  test("a clean load of the slice and a new comparison settle it", () => {
    const again = load("c", "orders", 40, 45, january);
    expect(judge([...collide, comparison("2", 30), again, comparison("3", 50)]).state).toBe("matched");
    // Not without the comparison.
    expect(judge([...collide, comparison("2", 30), again]).tables.orders).toBe("outdated");
    expect(judge([...collide, load("c", "orders", 40, 45), comparison("3", 50)]).state).toBe("matched");
    expect(judge([...collide, load("c", "orders", 40, 45, { slices: ["2026"] }), comparison("3", 50)]).state).toBe("matched");
  });

  test("another slice, a delta of the whole table, or another collision do not", () => {
    const open = (...loads: LoadEntry[]) => judge([...collide, ...loads, comparison("3", 90)]).tables.orders;
    expect(open(load("c", "orders", 40, 45, { slices: ["2026-02"] }))).toBe("outdated");
    expect(open(load("c", "orders", 40, 45, { mode: "delta" }))).toBe("outdated");
    expect(open(load("c", "orders", 22, 27, january))).toBe("outdated");
    expect(open(load("c", "orders", 40, 50, january), load("d", "orders", 45, 55, january))).toBe("outdated");
    expect(open(load("c", "orders", 40, 50, january), load("d", "orders", 45, 55, january), load("e", "orders", 55, 60, january))).toBe("matched");
  });

  test("are found for a month and a day in it, and not for others, or one after the other", () => {
    const slices = (a: string[] | undefined, b: string[] | undefined, bFrom = 5) => openCollisions([load("a", "orders", 0, 10, { slices: a }), load("b", "orders", bFrom, 20, { slices: b })]).map((c) => c.slice);
    expect(slices(["2026-01"], ["2026-01-31"])).toEqual(["2026-01-31"]);
    expect(slices(["2026"], ["2026-01", "2025-01"])).toEqual(["2026-01"]);
    expect(slices(undefined, ["2026-01"])).toEqual(["2026-01"]);
    expect(slices(undefined, undefined)).toEqual([""]);
    expect(slices([], [""])).toEqual([""]);
    expect(slices(["2026-01"], ["2026-02"])).toEqual([]);
    expect(slices(["(none)"], ["2026"])).toEqual([]);
    expect(slices(["2026-01"], ["2026-01"], 10)).toEqual([]);
  });
});

describe("the full check of a delta table", () => {
  test("is overdue after its time, whatever the other checks say", () => {
    const day = 24 * 60;
    const entries = [...LOADS, comparison("1", 10)];
    const after = (days: number) => judge(entries, MAPPING, new Date(at(10 + days * day))).tables;
    expect(after(7)).toEqual({ orders: "matched", customers: "matched" });
    expect(after(7.1)).toEqual({ orders: "outdated", customers: "matched" });
    expect(judge(entries, MAPPING, new Date(at(10 + 8 * day))).because).toContain("overdue: the last one that matched is 8 d old, and 7d are allowed. A delta check never relies on changed_by alone.");
    // Only a full comparison that matched counts.
    expect(judge([...LOADS, comparison("1", 10, { tables: { orders: { depth: "totals" } } })]).because).toContain("none has matched yet");
  });
});

// ---------------------------------------------------------------------------------------------------

describe("approvals that open again", () => {
  const withRule = (rest: string) => YAML.replace("full_check: 7d}}", `full_check: 7d}, expected: [{id: words, column: status, pairs: [{from: a, to: b}], ${rest}, approved_by: Ann}]}`);
  const before = mappingOf(withRule("because: Agreed, at_most: 5"));
  const after = mappingOf(withRule("because: Agreed, at_most: 9"));
  const orders = (m: Mapping) => m.groups[0]!.tables[0]!;
  const approval = (m: Mapping, rest: Partial<ApproveEntry> = {}): ApproveEntry => ({ run: "x", kind: "approve", group: "shop", from: "orders", to: "orders", table_sha: orders(m).sha, rule_id: "words", rule_sha: orders(m).expected[0]!.sha, approved_by: "Ann", because: "Seen", approved_at: at(55), ...rest });
  const matched = (m: Mapping, minute: number) => comparison(`m${minute}`, minute, { of: m });
  const hit = (m: Mapping, exceeded: boolean) => ({ expected_hits: [{ id: "words", rule_sha: orders(m).expected[0]!.sha, rows: 8, of: 10, approved_by: "Ann", ...(exceeded ? { exceeded: true as const } : {}) }] });
  const exceeded = comparison("over", 20, { of: before, state: "different", tables: { orders: { state: "different", ...hit(before, true) } } });

  test("the first match needs only the name in the mapping", () => {
    expect(judge([...LOADS, matched(before, 10)], before).state).toBe("matched");
  });

  test("a changed rule needs a new comparison and a new approval, in any order", () => {
    const start = [...LOADS, matched(before, 10)];
    expect(judge(start, after)).toMatchObject({ tables: { orders: "outdated" }, because: expect.stringContaining("Its mapping changed after") });
    const compared = [...start, matched(after, 20)];
    expect(judge(compared, after)).toMatchObject({ tables: { orders: "outdated" }, because: expect.stringContaining("The approval of 'words': It is open again, because the rule changed after the table matched.") });
    // Another match does not settle it.
    expect(judge([...compared, matched(after, 30)], after).tables.orders).toBe("outdated");
    expect(judge([...compared, approval(after)], after).state).toBe("matched");
    expect(judge([...start, approval(after), matched(after, 20)], after).state).toBe("matched");
    expect(judge([...start, approval(after)], after).tables.orders).toBe("outdated");
  });

  test("an approval is about one version of the rule and of the table", () => {
    const compared = [...LOADS, matched(before, 10), matched(after, 20)];
    expect(judge([...compared, approval(before)], after).tables.orders).toBe("outdated");
    expect(judge([...compared, approval(after, { table_sha: orders(before).sha })], after).tables.orders).toBe("outdated");
    expect(judge([...compared, approval(after, { group: "other" })], after).tables.orders).toBe("outdated");
    expect(judge([...compared, approval(after, { rule_id: undefined, rule_sha: undefined })], after).state).toBe("matched");
    // Later, the table mapping changes: because acceptance is bound to both table and rule hashes (P0 #1), the rule reopens until renewed for the new table version.
    const later = mappingOf(withRule("because: Agreed, at_most: 9").replace("key: [id], load: {mode: delta", "key: [id], slices: {by: updated_at, size: month}, load: {mode: delta"));
    expect(judge([...compared, approval(after), matched(later, 40)], later).tables.orders).toBe("outdated");
    expect(judge([...compared, approval(after), matched(later, 40), approval(later)], later).state).toBe("matched");
  });

  test("more rows than approved open it, and neither a better run nor another number in the mapping close it", () => {
    const start = [...LOADS, matched(before, 10), exceeded];
    expect(judge(start, before).tables.orders).toBe("different");
    expect(judge([...start, matched(before, 30)], before)).toMatchObject({ tables: { orders: "outdated" }, because: expect.stringContaining("more rows differed than were approved, in the run over") });
    expect(judge([...start, matched(after, 30)], after).tables.orders).toBe("outdated");
    expect(judge([...start, matched(after, 30), approval(after)], after).state).toBe("matched");
    // An approval from before the overflow is not an answer to it.
    expect(judge([...LOADS, matched(before, 10), approval(before), exceeded, matched(before, 30)], before).tables.orders).toBe("outdated");
    // Also in the first run, and when the rule comes back under another name.
    expect(judge([...LOADS, exceeded, matched(after, 30)], after).tables.orders).toBe("outdated");
    const renamed = mappingOf(withRule("because: Agreed").replace("id: words", "id: phrases"));
    expect(judge([...LOADS, exceeded, matched(renamed, 30)], renamed).tables.orders).toBe("outdated");
  });

  test("a new rule after a match needs an approval too", () => {
    expect(judge([...LOADS, comparison("1", 10), matched(before, 20)], before)).toMatchObject({ tables: { orders: "outdated" }, because: expect.stringContaining("the rule was added after the table matched") });
  });
});

describe("one table of the source that becomes two", () => {
  const two = mappingOf(YAML.replace("- {from: customers, to: customers, key: [id], load: {mode: full}}", "- {from: orders, to: archive, key: [id], load: {mode: full}, only_rows: {source: id < 5, because: Old, approved_by: Ann}}").replace(/ {4}relations.*\n/, ""));
  const loads = (target?: string) => load(`l-${target}`, "orders", 0, 5, { target });

  test("is judged for each target", () => {
    expect(findTables(two, "orders").map((t) => [t.toLabel, t.sourceKey === two.groups[0]!.tables[0]!.sourceKey])).toEqual([["orders", true], ["archive", true]]);
    const compared = (tables: Record<string, Partial<ComparedTable>> = {}) => comparison("1", 10, { of: two, tables });
    expect(judge([loads("orders"), loads("archive"), compared()], two).state).toBe("matched");
    expect(judge([loads("orders"), loads("archive"), compared({ archive: { state: "different" } })], two).tables).toEqual({ orders: "matched", archive: "different" });
    expect(judge([loads("orders"), loads("archive"), compared(), load("2", "orders", 20, 21, { target: "archive" })], two).tables).toEqual({ orders: "matched", archive: "outdated" });
    expect(judge([loads("orders"), compared()], two).tables).toEqual({ orders: "matched", archive: "not-compared" });
    // It touched one of them, and nobody can say which.
    expect(judge([loads(), compared()], two)).toMatchObject({ tables: { orders: "not-compared", archive: "not-compared" }, because: expect.stringContaining("does not say which of the targets") });
    expect(judge([loads("orders"), loads("archive"), compared(), load("2", "orders", 20, 21, { target: undefined })], two).tables).toEqual({ orders: "outdated", archive: "outdated" });
  });
});

// ---------------------------------------------------------------------------------------------------

describe("the record of runs", () => {
  test("gets lines, and keeps those it has", () => {
    const file = path.join(folder(), "runs.jsonl");
    appendLedger(file, [LOADS[0]!]);
    const first = fs.readFileSync(file, "utf8");
    // Somebody forgot the end of the line.
    fs.writeFileSync(file, first.trimEnd());
    appendLedger(file, [LOADS[1]!, comparison("1", 10)]);
    expect(fs.readFileSync(file, "utf8").startsWith(first)).toBe(true);
    expect(readLedger(file)).toEqual([...LOADS, comparison("1", 10)].map((e) => JSON.parse(JSON.stringify(e))));
    expect(readLedger(path.join(folder(), "runs.jsonl"))).toEqual([]);
  });

  test("one line that cannot be understood stops everything", () => {
    const bad: Array<[value: unknown, message: string]> = [
      ["not json", "this is not JSON"],
      [[], "it is not an object"],
      [{ ...LOADS[0], kind: "delete" }, "'kind' has to be one of load, compare, approve, rehearsal"],
      [{ ...LOADS[0], rows: 5 }, "'rows' is not a field of the record of runs here"],
      [{ ...LOADS[0], mode: "swarm" }, "is not one of: full, delta"],
      [{ ...LOADS[0], started: "yesterday" }, "'started' has to be a moment"],
      [{ ...LOADS[0], started: "2026-02-30T00:00:00Z" }, "'started' has to be a moment"],
      [{ ...LOADS[0], cut_off: "2026-03-01T00:00:00" }, "'cut_off' has to be a moment"],
      [{ ...LOADS[0], finished: at(-1) }, "it finished before it started"],
      [{ ...LOADS[0], run: "../14" }, "run: "],
      [{ ...LOADS[0], slices: ["2026-02-30"] }, "a slice is not a year, a month or a day"],
      [{ ...LOADS[0], slices: [4711] }, "'slices' has to be a list"],
      [{ ...comparison("1", 10), state: "fine" }, "is not one of"],
      [{ run: "1", kind: "rehearsal", started: at(0), finished: at(1), freeze_duration_ms: 0, groups: ["shop"] }, "less than 1"],
      [{ run: "1", kind: "approve", group: "shop", from: "a", to: "a", table_sha: "x", rule_id: "r", approved_by: "Ann", because: "x", approved_at: at(0) }, "belong together"],
    ];
    for (const [value, message] of bad) {
      const line = typeof value === "string" ? value : JSON.stringify(value);
      const file = path.join(folder({ "runs.jsonl": `${JSON.stringify(LOADS[0])}\n${line}\n` }), "runs.jsonl");
      expect(() => readLedger(file)).toThrow(message);
      expect(() => readLedger(file)).toThrow("runs.jsonl:2:");
      const size = fs.statSync(file).size;
      expect(() => appendLedger(file, [LOADS[0]!])).toThrow(message);
      expect(fs.statSync(file).size).toBe(size);
      if (typeof value !== "string") expect(() => appendLedger(path.join(folder(), "runs.jsonl"), [value as LedgerEntry])).toThrow(message);
    }
  });

  test("a slice that is no date is not repeated in the message", () => {
    const file = path.join(folder({ "runs.jsonl": `${JSON.stringify({ ...LOADS[0], slices: ["Ann Smith"] })}\n` }), "runs.jsonl");
    expect(() => readLedger(file)).toThrow(/^(?!.*Ann Smith)/);
  });

  test("a link is refused, for the file and for its folder", () => {
    const dir = folder({ "real.jsonl": "" });
    fs.symlinkSync("real.jsonl", path.join(dir, "runs.jsonl"));
    fs.symlinkSync("gone.jsonl", path.join(dir, "dangling.jsonl"));
    fs.symlinkSync(folder(), path.join(dir, "elsewhere"));
    for (const file of ["runs.jsonl", "dangling.jsonl", "elsewhere/runs.jsonl"]) {
      expect(() => readLedger(path.join(dir, file))).toThrow("link");
      expect(() => appendLedger(path.join(dir, file), [LOADS[0]!])).toThrow("link");
    }
    expect(fs.readFileSync(path.join(dir, "real.jsonl"), "utf8")).toBe("");
  });

  test("moments, slices and durations", () => {
    expect(["2026", "2026-12", "2024-02-29"].every((s) => isCalendarSlice(s))).toBe(true);
    expect(["2026-13", "2026-00", "2026-02-29", "2026-02-30", "2026-1", "26", "Ann", "2026-01-01 ", "2026-01-01T"].some((s) => isCalendarSlice(s))).toBe(false);
    expect([isCalendarSlice("2026", "month"), isCalendarSlice("2026-01", "month")]).toEqual([false, true]);
    expect(readMoment("2026-03-01T02:00:00+02:00")).toBe(readMoment("2026-03-01T00:00Z"));
    // More than milliseconds would be lost when two moments are compared.
    for (const bad of ["2026-03-01", "2026-03-01T00:00:00", "2026-03-01T24:00:00Z", "2026-03-01T00:00:00.1234Z", "2026-13-01T00:00:00Z"]) expect(readMoment(bad)).toBeUndefined();
    expect([readDuration("4h"), readDuration("30m"), readDuration("30m", "hdw"), readDuration("0h"), readDuration("4")]).toEqual([14_400_000, 1_800_000, undefined, undefined, undefined]);
    expect([1500, 90 * 60_000, 86_400_000].map(showDuration)).toEqual(["1.5 s", "1 h 30 min", "1 d"]);
  });
});

// ---------------------------------------------------------------------------------------------------
// The commands, with two SQLite files

const minutesAgo = (n: number): string => new Date(Date.now() - n * 60_000).toISOString();

interface Shop {
  dir: string;
  run(...args: string[]): { code: number; output: string };
  sql(which: "old" | "new", sql: string): void;
  /** Adds a load of each table that has just ended. */
  load(run: string, options?: { cutOff?: string; tables?: string[]; mode?: string; args?: string[] }): void;
  compare(run: string, cutOff?: string): { code: number; output: string; report: Report };
  status(): { code: number; state: State; tables: Record<string, State>; inventory: Coverage; text: string };
  edit(from: string, to: string): void;
}

const SHOP = `
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT);
  INSERT INTO customers VALUES (1, 'Ann'), (2, 'Bo');
  CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers, amount REAL, status TEXT, order_date TEXT, updated_at TEXT);
  INSERT INTO orders VALUES
    (1, 1, 100.25, 'Y', '2026-01-10', '2026-01-10'), (2, 1, 250.5, 'Y', '2026-01-31', '2026-01-31'),
    (3, 2, 0, 'N', '2026-02-01', '2026-02-01'), (4, 2, 75.125, 'N', '2026-02-15', '2026-02-15');
`;
const SHOP_YAML = `version: "1.0.0"
source: {engine: sqlite, path: old.sqlite}
target: {engine: sqlite, path: new.sqlite}
max_parallel_reads: 4
groups:
  - name: shop
    tables:
      - {from: customers, to: customers, key: [id], load: {mode: full}}
      - from: orders
        to: orders
        key: [id]
        load: {mode: delta, changed_by: updated_at, full_check: 7d}
        slices: {by: order_date, size: month}
        totals: [{by: status, sum: [amount]}]
        expected:
          - {id: words, column: status, pairs: [{from: "Y", to: "YES"}], at_most: 50%, because: Whole words, approved_by: Ann}
    relations: [{child: orders.customer_id, parent: customers.id}]
`;

function shop(yaml = SHOP_YAML, more = ""): Shop {
  const dir = folder({ "reconcile.yaml": yaml });
  const sql: Shop["sql"] = (which, text) => {
    const db = new Database(path.join(dir, `${which}.sqlite`));
    db.exec(text);
    db.close();
  };
  sql("old", SHOP + more);
  sql("new", `${SHOP}UPDATE orders SET status = 'YES' WHERE status = 'Y';`);
  const run: Shop["run"] = (...args) => {
    const lines: string[] = [];
    const code = runReconcileCli(args, (line) => lines.push(line), dir);
    return { code, output: lines.join("\n") };
  };
  return {
    dir,
    run,
    sql,
    load(name, { cutOff = CUT, tables = ["customers", "orders"], mode = "full", args = [] } = {}) {
      for (const table of tables) {
        const started = new Date().toISOString();
        // Longer than a millisecond, so that no load overlaps with the next one, and every comparison starts later.
        Bun.sleepSync(2);
        const result = run("record-load", "--run", name, "--mode", mode, "--group", "shop", "--table", table, "--cut-off", cutOff, "--started", started, "--finished", new Date().toISOString(), ...args);
        if (result.code !== 0) throw new Error(result.output);
        Bun.sleepSync(2);
      }
    },
    compare(name, cutOff = CUT) {
      const result = run("compare", "--run", name, "--cut-off", cutOff);
      return { ...result, report: JSON.parse(fs.readFileSync(path.join(dir, ".reconcile/report.json"), "utf8")) as Report };
    },
    status() {
      const { code, output } = run("status", "--json");
      const value = JSON.parse(output) as { state: State; groups: Array<{ tables: Array<{ to: string; state: State }> }>; inventory: Coverage };
      return { code, state: value.state, tables: Object.fromEntries(value.groups.flatMap((g) => g.tables.map((t) => [t.to, t.state]))), inventory: value.inventory, text: run("status").output };
    },
    edit(from, to) {
      const file = path.join(dir, "reconcile.yaml");
      const text = fs.readFileSync(file, "utf8");
      if (!text.includes(from)) throw new Error(`The mapping has no '${from}'.`);
      fs.writeFileSync(file, text.replace(from, to));
    },
  };
}
const found = (report: Report) => report.differences.map((d) => [`${d.object}${d.column ? `.${d.column}` : ""}`, d.kind, d.rows].filter((x) => x !== undefined).join(" "));

describe("a correct migration with several runs has no findings", () => {
  test("full load, two deltas, and each one compared", () => {
    const s = shop();
    s.load("1");
    expect(s.compare("1")).toMatchObject({ code: 0, report: { differences: [], notCompared: [] } });
    expect(s.status()).toMatchObject({ code: 0, state: "matched" });
    for (const [n, cutOff] of [["2", "2026-03-02T00:00:00Z"], ["3", "2026-03-03T00:00:00Z"]] as const) {
      const change = `INSERT INTO orders VALUES (${n}0, 1, ${n}, 'N', '2026-03-0${n}', '2026-03-0${n}'); DELETE FROM orders WHERE id = ${n}; UPDATE customers SET name = 'Name ${n}' WHERE id = 1;`;
      s.sql("old", change);
      s.sql("new", change);
      s.load(n, { cutOff, mode: "delta", tables: ["orders"], args: ["--slices", "2026-01,2026-02,2026-03"] });
      s.load(n, { cutOff, tables: ["customers"] });
      expect(s.status()).toMatchObject({ code: 2, state: "outdated", tables: { orders: "outdated", customers: "outdated" } });
      expect(s.compare(n, cutOff)).toMatchObject({ code: 0, report: { state: "matched", differences: [], notCompared: [] } });
      const status = s.status();
      expect(status).toMatchObject({ code: 0, state: "matched", tables: { orders: "matched", customers: "matched" } });
      expect(status.inventory.objects.map((o) => o.state)).toEqual(["matched", "matched"]);
      expect(status.text).not.toContain("## Notes");
    }
    expect(s.run("inventory").code).toBe(0);
    expect(readLedger(path.join(s.dir, ".reconcile/runs.jsonl")).map((e) => `${e.kind} ${e.run}`)).toEqual(["load 1", "load 1", "compare 1", "load 2", "load 2", "compare 2", "load 3", "load 3", "compare 3"]);
    expect(fs.readFileSync(path.join(s.dir, ".reconcile/.gitignore"), "utf8")).toBe("*\n");
  });
});

describe("a migration with errors: each one is found", () => {
  test("a table that nobody listed, and a view that uses dynamic SQL through a function", () => {
    const s = shop(SHOP_YAML, "CREATE TABLE notes (id INTEGER); CREATE VIEW rates AS SELECT id /* DBMS_SQL.PARSE */ FROM orders;");
    s.load("1");
    expect(s.compare("1").code).toBe(2);
    const { code, inventory } = s.status();
    expect(code).toBe(2);
    expect(inventory.objects.filter((o) => o.state !== "matched").map((o) => [o.object, o.state, o.because])).toEqual([
      ["notes", "not-compared", "The mapping does not mention it."],
      ["rates", "not-compared", expect.stringContaining("dynamic SQL")],
    ]);
    s.edit("groups:", "out_of_scope: [{object: notes, because: Never used, approved_by: Ann}]\nmanual_checks: [{object: rates, kind: dynamic_sql, because: Reads only orders, approved_by: Ann}]\ngroups:");
    // Unmapped view still requires comparison or explicit out_of_scope even after its dynamic SQL lineage is answered (P0 #5)
    expect(s.status().inventory.objects.find((o) => o.object === "rates")).toMatchObject({ state: "not-compared", because: expect.stringContaining("has rows") });
    s.edit("out_of_scope: [", "out_of_scope: [{object: rates, because: Replaced by new report, approved_by: Ann}, ");
    expect(s.status().inventory.objects.map((o) => [o.object, o.state])).toEqual([["customers", "matched"], ["notes", "out-of-scope"], ["orders", "matched"], ["rates", "out-of-scope"]]);
  });

  test("a second full load that doubled the rows", () => {
    const s = shop();
    s.sql("new", "CREATE TABLE copy AS SELECT * FROM orders; DROP TABLE orders; ALTER TABLE copy RENAME TO orders;");
    s.load("1");
    expect(s.compare("1").code).toBe(0);
    s.sql("new", "INSERT INTO orders SELECT * FROM orders");
    s.load("2");
    expect(s.status().state).toBe("outdated");
    expect(found(s.compare("2").report)).toEqual(["orders key-twice-in-target 4", "orders.status group-total"]);
    // The older match does not hide it.
    expect(s.status()).toMatchObject({ code: 1, state: "different", tables: { customers: "matched", orders: "different" } });
  });

  test("a delta that missed a deleted row, a late row, and an update without a new updated_at", () => {
    const s = shop();
    s.load("1");
    s.compare("1");
    // The loader takes what has a later updated_at than its last run, so it sees none of these.
    s.sql("old", "DELETE FROM orders WHERE id = 1; INSERT INTO orders VALUES (9, 2, 9, 'N', '2026-02-20', '2026-01-01'); UPDATE orders SET amount = 76 WHERE id = 4;");
    s.load("2", { mode: "delta" });
    // The comparison looks at every row, and never at the column of the loader.
    expect(found(s.compare("2").report)).toEqual(["orders rows-missing 1", "orders rows-extra 1", "orders.amount number 1", "orders.status group-total"]);
    expect(s.status().code).toBe(1);
  });

  test("orders and customers with different cut-offs", () => {
    const s = shop();
    s.load("1", { tables: ["customers"] });
    s.load("1", { tables: ["orders"], cutOff: "2026-03-01T06:00:00Z" });
    expect(s.compare("1").code).toBe(0);
    expect(s.status()).toMatchObject({ code: 2, state: "not-compared", tables: { customers: "matched", orders: "matched" }, text: expect.stringContaining("as of different moments") });
  });

  test("an approved difference that suddenly concerns more rows: only a new approval closes it", () => {
    const s = shop();
    s.load("1");
    expect(s.compare("1").code).toBe(0);
    const change = "UPDATE orders SET status = 'Y' WHERE id = 3;";
    s.sql("old", change);
    s.sql("new", "UPDATE orders SET status = 'YES' WHERE id = 3;");
    s.load("2");
    expect(found(s.compare("2").report)).toEqual(["orders.status more-than-approved 3"]);
    expect(s.status().code).toBe(1);

    // Another number and the same name in the mapping are not a decision.
    s.edit("at_most: 50%", "at_most: 80%");
    const again = s.compare("3");
    expect(again).toMatchObject({ code: 2, report: { state: "outdated", differences: [] }, output: expect.stringContaining("approval of 'words': outdated. It is open again") });
    expect(s.compare("4").code).toBe(2);
    expect(s.status()).toMatchObject({ code: 2, state: "outdated", tables: { orders: "outdated" } });
    expect(s.run("approve", "--group", "shop", "--table", "orders", "--rule", "word", "--by", "Ann", "--because", "x").output).toContain("has no expected difference 'word'");
    expect(s.run("approve", "--group", "shop", "--table", "orders", "--rule", "words", "--by", "Ann").output).toContain("needs --because");
    expect(s.run("approve", "--group", "shop", "--table", "orders", "--rule", "words", "--by", "Ann", "--because", "Three of four orders are paid now").code).toBe(0);
    expect(s.status()).toMatchObject({ code: 0, state: "matched" });
    expect(s.compare("5").code).toBe(0);

    // The approval was about that version of the rule only.
    s.edit("at_most: 80%", "at_most: 90%");
    expect(s.compare("6").code).toBe(2);
    expect(s.status().state).toBe("outdated");
  });
});

describe("a new column in the source stops the table", () => {
  const add = "ALTER TABLE orders ADD COLUMN note TEXT; UPDATE orders SET amount = amount + 1 WHERE id = 1;";

  test("also when the target got it too, until a person accepts it", () => {
    const s = shop();
    s.load("1");
    expect(s.compare("1").code).toBe(0);
    s.sql("old", add);
    s.sql("new", "ALTER TABLE orders ADD COLUMN note TEXT");
    s.load("2");
    const { code, report } = s.compare("2");
    expect([code, found(report)]).toEqual([1, ["orders.note column-added"]]);
    // Nothing behind the structure was compared, so the changed amount is not there yet.
    const table = report.groups[0]!.tables[1]!;
    expect(table.checks.map((c) => `${c.check} ${c.state}`)).toEqual(["structure different"]);
    expect(table.checks[0]!.detail).toContain("reconcile approve --group shop --table orders");
    expect(report.notCompared.map((n) => n.object)).toEqual(["relation orders.customer_id in customers.id"]);
    // Asking again does not make it known.
    expect(found(s.compare("3").report)).toEqual(["orders.note column-added"]);
    // The approval of a rule is not about columns.
    s.run("approve", "--group", "shop", "--table", "orders", "--rule", "words", "--by", "Ann", "--because", "x");
    expect(found(s.compare("4").report)).toEqual(["orders.note column-added"]);
    expect(s.run("approve", "--group", "shop", "--table", "orders", "--by", "Ann", "--because", "The note belongs to the order").code).toBe(0);
    expect(found(s.compare("5").report)).toEqual(["orders.amount number 1", "orders.status group-total"]);
    s.sql("new", "UPDATE orders SET amount = amount + 1 WHERE id = 1");
    s.load("6");
    expect(s.compare("6").code).toBe(0);
    expect(s.status().code).toBe(0);

    // It was about that column, and not about the next one.
    for (const which of ["old", "new"] as const) s.sql(which, "ALTER TABLE orders ADD COLUMN colour TEXT");
    expect(found(s.compare("7").report)).toEqual(["orders.colour column-added"]);
  });

  test("or until the mapping says what happens with it", () => {
    const s = shop();
    s.load("1");
    s.compare("1");
    s.sql("old", "ALTER TABLE orders ADD COLUMN note TEXT");
    expect(found(s.compare("2").report)).toEqual(["orders.note column-added"]);
    s.edit("groups:", "out_of_scope: [{object: orders.note, because: Never used, approved_by: Ann}]\ngroups:");
    // Excluding orders.note clears the column-added failure; because table.sha changed, the existing expected rule 'words' reopens until renewed (P0 #1)
    const afterExclude = s.compare("3");
    expect(found(afterExclude.report)).toEqual([]);
    expect(afterExclude.code).toBe(2);
    expect(s.run("approve", "--group", "shop", "--table", "orders", "--rule", "words", "--by", "Ann", "--because", "Still holds after excluding note").code).toBe(0);
    expect(s.compare("4").code).toBe(0);
  });

  test("the first run has nothing to compare with", () => {
    const s = shop();
    s.sql("old", add);
    expect(found(s.compare("1").report)).toEqual(["orders.note column-missing", "orders.amount number 1", "orders.status group-total"]);
  });
});

describe("names of slices", () => {
  test("what is no date is not in the report, the output or the record", () => {
    const s = shop();
    const secret = "Zebra-4711 Street";
    s.sql("old", `UPDATE orders SET order_date = '${secret}' WHERE id = 1; UPDATE orders SET order_date = '2026-13-01' WHERE id = 2`);
    s.sql("new", "DELETE FROM orders WHERE id = 3");
    const { output, code } = s.compare("1");
    expect(code).toBe(1);
    expect(output).toContain("[invalid-slice]");
    expect(output).toContain("2026-02");
    const read = (name: string) => fs.readFileSync(path.join(s.dir, ".reconcile", name), "utf8");
    // As the slice is cut: YYYY-MM has seven characters.
    for (const text of [output, read("report.json"), read("report.md"), read("runs.jsonl")]) for (const value of [secret.slice(0, 7), "2026-13"]) expect(text).not.toContain(value);
    expect(read("details.json")).toContain(secret);
  });

  test("also not when it comes from the result of a query", () => {
    const mapping = mappingOf(`version: "1.0.0"\nsource: {engine: oracle}\ntarget: {engine: snowflake}\ngroups:\n  - {name: a, tables: [{from: S.A, to: T.A, key: [ID], slices: {by: D, size: month}, totals: [{by: E, size: day}]}]}\n`);
    const measured = (rows: number) => readResult(`CHECK_ID,PART,RESULT\nc1,Ann Smith,rows=${rows};keys=1\nc1,2026-02,rows=${rows};keys=1\nc1,2026-13,rows=${rows};keys=1\nc2,2026-02-30,rows=${rows}\nc2,2026-02-28,rows=${rows}\nend,,${mapping.sha}\n`, mapping, mapping.groups[0]!, "a.csv");
    const { report, details } = compareResults(mapping, new Map([["a", { source: measured(1), target: measured(2) }]]), { mappingFile: "reconcile.yaml" });
    expect(report.differences.map((d) => d.what)).toEqual(["another number of rows in 3 of 3 slices: 2026-02, [invalid-slice]", "other totals in 2 of 2 slices: 2026-02-28, [invalid-slice]"]);
    expect(JSON.stringify(report)).not.toMatch(/Ann Smith|2026-13|2026-02-30/);
    expect(JSON.stringify(details)).toContain("Ann Smith");
  });

  test("record-load takes dates only, and does not repeat what it refuses", () => {
    const s = shop();
    for (const slices of ["Ann Smith", "2026-02-30", "2026-01,,2026-02"]) {
      const { code, output } = s.run("record-load", "--run", "1", "--mode", "delta", "--group", "shop", "--table", "orders", "--started", minutesAgo(2), "--slices", slices);
      expect([code, output.includes(slices)]).toEqual([2, false]);
    }
    expect(fs.existsSync(path.join(s.dir, ".reconcile"))).toBe(false);
  });
});

describe("the commands around the record", () => {
  test("a comparison stays out of the record until somebody starts one, and then none is left out", () => {
    const s = shop();
    expect(s.run("compare").code).toBe(0);
    expect(fs.existsSync(path.join(s.dir, ".reconcile/runs.jsonl"))).toBe(false);
    expect(s.status()).toMatchObject({ code: 2, state: "not-compared" });
    s.load("1");
    expect(s.run("compare", "--cut-off", CUT).output).toMatch(/Recorded as the run compare-\d+T\d+Z\./);
    expect(s.status().code).toBe(0);
    s.sql("new", "DELETE FROM orders WHERE id = 1");
    expect(s.run("compare").code).toBe(1);
    expect(s.status().code).toBe(1);
  });

  test("another file for the record", () => {
    const s = shop();
    expect(s.run("status", "--ledger", "gone.jsonl").output).toContain("does not exist");
    expect(s.run("compare", "--run", "1", "--ledger", "all.jsonl").code).toBe(0);
    expect(readLedger(path.join(s.dir, "all.jsonl"))).toHaveLength(1);
    expect(fs.existsSync(path.join(s.dir, ".reconcile/runs.jsonl"))).toBe(false);
    fs.appendFileSync(path.join(s.dir, "all.jsonl"), "broken\n");
    for (const command of [["status"], ["compare"], ["inventory"], ["switchover"]]) expect(s.run(...command, "--ledger", "all.jsonl")).toMatchObject({ code: 2, output: expect.stringContaining("Record: all.jsonl:2: this is not JSON.") });
  });

  test("a wrong use is explained", () => {
    const s = shop();
    const one = ["record-load", "--run", "1", "--group", "shop", "--table", "orders", "--mode", "full", "--started", minutesAgo(5)];
    const cases: Array<[args: string[], message: string]> = [
      [["record-load"], "needs --run"],
      [one.map((a) => (a === "shop" ? "shpo" : a)), "has no group 'shpo'"],
      [one.map((a) => (a === "orders" ? "order" : a)), "has no table 'order'"],
      [one.map((a) => (a === "full" ? "swarm" : a)), "--mode has to be full or delta"],
      [[...one, "--finished", minutesAgo(9)], "it finished before it started"],
      [[...one, "--cut-off", "2026-03-01 00:00"], "--cut-off needs a moment with its time zone"],
      [[...one, "--run", "../x"], "--run needs a name"],
      [[...one, "--freeze-ms", "5"], "only for a rehearsal"],
      [["record-load", "--rehearsal", "--run", "r", "--started", minutesAgo(5), "--freeze-ms", "99999999"], "for longer than the rehearsal took"],
      [["record-load", "--rehearsal", "--run", "r", "--started", minutesAgo(5), "--freeze-ms", "1", "--group", "x"], "has no group 'x'"],
      [["record-load", "--rehearsal", "--run", "r", "--started", minutesAgo(5), "--freeze-ms", "1", "--mode", "full"], "is for a load"],
      [["switchover", "--freeze-window", "soon"], "--freeze-window needs a time"],
      [["switchover", "--rollback-plan", "rollback.md"], "does not exist"],
    ];
    for (const [args, message] of cases) expect(s.run(...args)).toMatchObject({ code: 2, output: expect.stringContaining(message) });
    expect(fs.existsSync(path.join(s.dir, ".reconcile/runs.jsonl"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------

describe("queries that belong to one run", () => {
  const yaml = `version: "1.0.0"\nsource: {engine: oracle}\ntarget: {engine: snowflake}\ngroups:\n  - {name: a, tables: [{from: S.A, to: T.A, key: [ID]}]}\n  - {name: b, tables: [{from: S.B, to: T.B, key: [ID]}]}\n`;
  const mapping = mappingOf(yaml);
  const [a, b] = mapping.groups as [Mapping["groups"][number], Mapping["groups"][number]];
  const run = { run: "14", cutOff: CUT };
  /** What a client saves: the last line has what the query says. */
  const result = (sql: string) => `CHECK_ID,PART,RESULT\nc1,,rows=1;keys=5\nend,,"${/AS PART, '([^']*)' AS RESULT/.exec(sql.slice(sql.lastIndexOf("SELECT 'end'")))![1]}"\n`;

  test("without a run, the queries are as before", () => {
    expect(writeSql(mapping, a, "source")).toBe(writeSql(mapping, a, "source", {}));
    expect(writeSql(mapping, a, "source")).toContain(`'' AS PART, '${mapping.sha}' AS RESULT`);
    expect(readResult(result(writeSql(mapping, a, "source")), mapping, a, "a.csv").get("c1")!.size).toBe(1);
  });

  test("a result of another run, cut-off, side, group or mapping is refused", () => {
    const sql = writeSql(mapping, a, "source", run);
    expect(sql).toContain(`'${mapping.sha}/a/source/14/${CUT}'`);
    const read = (text: string, expected: Parameters<typeof readResult>[4], group = a) => () => readResult(result(text), mapping, group, "a.csv", expected);
    const good = { side: "source" as const, ...run };
    expect(read(sql, good)).not.toThrow();
    expect(read(sql, { ...good, cutOff: "2026-03-01T01:00:00+01:00" })).not.toThrow();
    expect(read(sql, { ...good, run: "15" })).toThrow("belongs to the run 14, not to 15");
    expect(read(sql, { side: "source", cutOff: CUT })).toThrow("Say so with --run 14");
    expect(read(sql, { ...good, cutOff: "2026-03-02T00:00:00Z" })).toThrow("was read as of 2026-03-01T00:00:00Z, not as of 2026-03-02T00:00:00Z");
    expect(read(sql, { side: "source", run: "14" })).toThrow("Say so with --cut-off");
    expect(read(sql, { ...good, side: "target" })).toThrow("is the result of the other side");
    expect(read(sql, good, b)).toThrow("is the result of another group, not of b");
    expect(read(writeSql({ ...mapping, sha: "other" }, a, "source", run), good)).toThrow("another version of the mapping");
    expect(read(writeSql(mapping, a, "source"), good)).toThrow("does not say which run or cut-off");
    expect(read(writeSql(mapping, a, "source", { run: "14" }), good)).toThrow("names no cut-off");
    expect(read(writeSql(mapping, a, "source", { cutOff: CUT }), good)).toThrow("belongs to no run");
    for (const forged of [`${mapping.sha}/a/source/14`, `${mapping.sha}/a/source/14/${CUT}/x`, `${mapping.sha}/a/source/14/Ann Smith`, `${mapping.sha}/a/source/Ann Smith/${CUT}`]) {
      const broken = () => readResult(`CHECK_ID,PART,RESULT\nend,,${forged}\n`, mapping, a, "a.csv", good);
      expect(broken).toThrow("another version of the mapping");
      expect(broken).not.toThrow("Ann");
    }
  });

  test("the commands use the same run, and what the validator has to compare stays open", () => {
    const dir = folder({ "reconcile.yaml": yaml });
    const cli = (...args: string[]) => {
      const lines: string[] = [];
      return { code: runReconcileCli(args, (l) => lines.push(l), dir), output: lines.join("\n") };
    };
    const save = () => {
      for (const file of fs.readdirSync(path.join(dir, ".reconcile")).filter((f) => f.endsWith(".sql"))) fs.writeFileSync(path.join(dir, ".reconcile", file.replace(".sql", ".csv")), result(fs.readFileSync(path.join(dir, ".reconcile", file), "utf8")));
    };
    expect(cli("sql", "--run", "14", "--cut-off", CUT).output).toContain(`Then run 'reconcile results --run 14 --cut-off ${CUT}'.`);
    save();
    expect(cli("results", "--run", "14", "--cut-off", CUT).code).toBe(2);
    const [first] = readLedger(path.join(dir, ".reconcile/runs.jsonl")) as [CompareEntry];
    expect(first).toMatchObject({ run: "14", group: "a", cut_off: CUT, state: "not-compared", group_checks_state: "matched", tables: [{ state: "not-compared" }] });
    // The queries ran before their results were read. A load in between makes them outdated.
    expect(readMoment(first.started)!).toBeLessThanOrEqual(fs.statSync(path.join(dir, ".reconcile/a.source.sql")).mtimeMs);
    // The next run without new results.
    cli("sql", "--run", "15", "--cut-off", CUT);
    expect(cli("results", "--run", "15", "--cut-off", CUT)).toMatchObject({ code: 2, output: expect.stringContaining("Result: a.source.csv belongs to the run 14, not to 15.") });
    expect(readLedger(path.join(dir, ".reconcile/runs.jsonl"))).toHaveLength(2);
    // Never a match, whatever the counts say.
    expect(cli("status").output).toContain("S.A -> T.A: not-compared");
  });
});

// ---------------------------------------------------------------------------------------------------

describe("the final switch", () => {
  const rehearsal = (minutes: number, rest: Partial<RehearsalEntry> = {}): RehearsalEntry => ({ run: "r", kind: "rehearsal", started: at(100), finished: at(500), freeze_duration_ms: minutes * 60_000, groups: ["shop"], ...rest });
  const everything: Coverage = { state: "matched", objects: [], notes: [] };
  /** Orders take 40 minutes to compare, customers 10, and the relationship 5. */
  const measured = (run: string, minute: number, of = MAPPING, rest: Partial<CompareEntry> = {}) =>
    ({ ...comparison(run, minute, { of, tables: { orders: { check_ms: 40 * 60_000 }, customers: { check_ms: 10 * 60_000 } } }), finished: at(minute + 55), ...rest }) as CompareEntry;
  const DONE = [...LOADS, measured("1", 10), load("2", "orders", 70, 71, { mode: "delta" }), load("2", "customers", 70, 71), measured("2", 80), rehearsal(80)];
  const plan = (entries: LedgerEntry[], options: Partial<Parameters<typeof evaluateSwitchover>[2]> = {}, mapping = MAPPING) =>
    evaluateSwitchover(mapping, entries, { now: NOW, inventory: everything, lineage: { holes: [] }, freezeWindowMs: 2 * 3_600_000, rollbackPlan: "Copy the new rows back", ...options });
  const missing = (p: ReturnType<typeof plan>) => p.steps.filter((s) => s.state === "not-ready").map((s) => s.step);

  test("is ready for a person when nothing is missing", () => {
    const result = plan(DONE);
    expect(result).toMatchObject({ ready: true, state: "matched", advice: [] });
    expect(result.steps.map((s) => s.state)).toEqual(["ready", "ready", "ready", "ready", "person", "ready", "person"]);
    expect(result.steps[2]!.details).toEqual(["The source stood still for 1 h 20 min in the rehearsal r."]);
    expect(result.steps[6]!.details).toEqual(["Until the switch, going back only means staying on the source.", "After the switch: Copy the new rows back"]);
  });

  test("names what is missing", () => {
    expect(missing(plan([]))).toEqual([1, 2, 3, 4, 6]);
    const { steps } = plan(DONE.filter((e) => e.kind !== "rehearsal"));
    expect(steps[2]).toMatchObject({ state: "not-ready", details: [expect.stringContaining("We do not guess it")] });
    expect(missing(plan([...DONE.slice(0, -1), rehearsal(80, { groups: ["other"] })]))).toEqual([3]);
    expect(missing(plan(DONE.filter((e) => e.kind !== "load" || e.mode !== "delta")))).toEqual([2]);
    expect(missing(plan([...DONE, load("3", "orders", 200, 201, { mode: "delta" })]))).toEqual([2, 4]);
    expect(plan([...DONE, comparison("3", 200, { state: "different", tables: { orders: { state: "different", check_ms: 1 } } })])).toMatchObject({ ready: false, state: "different" });
    expect(missing(plan(DONE, { inventory: undefined }))).toEqual([4]);
    expect(missing(plan(DONE, { inventory: { state: "not-compared", notes: [], objects: [{ object: "notes", kind: "table", state: "not-compared", because: "x" }] } }))).toEqual([4]);
    expect(missing(plan(DONE, { lineage: { holes: [{ object: "x", because: "y" }] } }))).toEqual([4]);
    expect(missing(plan(DONE, { rollbackPlan: undefined }))).toEqual([7]);
    expect(missing(plan(DONE, { rollbackPlan: "  " }))).toEqual([7]);
    expect(missing(plan(DONE, { freezeWindowMs: undefined }))).toEqual([6]);
  });

  test("when the time is too short, only tables with an approval in advance and measured reduced-check duration get less than all rows", () => {
    // Without the checks, the loads and the switch need 30 minutes. 60 minutes are enough for customers, and not for orders.
    const window = { freezeWindowMs: 3_600_000 };
    const step = (yaml: string, entries: LedgerEntry[] = DONE) => {
      const mapping = mappingOf(yaml);
      const result = plan(entries, window, mapping);
      // The normal depth, and so the state of each table, does not depend on the final check.
      expect(result.steps[3]!.state).toBe("ready");
      return result.steps[5]!;
    };
    const reduced = (approval: string) => YAML.replace("full_check: 7d}}", `full_check: 7d}, final_check: {depth: totals, because: Forty minutes${approval}}}`);
    expect(step(YAML)).toMatchObject({ state: "not-ready", details: [expect.stringContaining("orders does not fit, and has no final_check in the mapping"), expect.any(String), expect.any(String)] });
    expect(step(reduced(""))).toMatchObject({ state: "not-ready", details: [expect.stringContaining("nobody has approved its final_check"), expect.any(String), expect.any(String)] });
    // Approved final_check still stays not-ready until its reduced-check duration is measured (P0 #8)
    const unmeasured = step(reduced(", approved_by: Ann"));
    expect(unmeasured.state).toBe("not-ready");
    expect(unmeasured.details.join(" ")).toContain("has not been measured yet");
    // Once a reduced totals comparison is measured and fits within the remaining freeze window, step 6 is ready
    const measuredFits = [
      ...DONE,
      comparison("1-reduced", 15, {
        tables: {
          orders: { depth: "totals", check_ms: 5 * 60_000 },
          customers: { check_ms: 10 * 60_000 },
        },
      }),
    ];
    // Re-add the full row comparison after 1-reduced so latest run stays full depth while reduced check duration is in history
    const withMeasured = [
      comparison("0-reduced", 7, {
        tables: {
          orders: { depth: "totals", check_ms: 5 * 60_000 },
          customers: { check_ms: 10 * 60_000 },
        },
      }),
      ...DONE,
    ];
    expect(measuredFits.length).toBeGreaterThan(0);
    const good = step(reduced(", approved_by: Ann"), withMeasured);
    expect(good.state).toBe("ready");
    expect(good.details.join(" ")).toContain("orders gets only counts, keys and totals: Forty minutes (Ann).");
    expect(good.details.join(" ")).not.toContain("customers gets");
    // With enough time, the exception is not used.
    expect(plan(DONE, {}, mappingOf(reduced(", approved_by: Ann"))).steps[5]!.details.join(" ")).toContain("All tables are compared to their full depth.");
  });

  test("when even the last load does not fit, no smaller check helps", () => {
    const result = plan(DONE, { freezeWindowMs: 15 * 60_000 });
    expect(result.steps[5]).toMatchObject({ state: "not-ready", details: [expect.stringContaining("Without any check, the last load and the switch need 30 min"), expect.any(String)] });
    expect(result.advice).toEqual([expect.stringContaining("Consider continuous replication")]);
  });

  test("the command", () => {
    const s = shop();
    s.load("1");
    s.load("1b", { mode: "delta", tables: ["orders"] });
    expect(s.compare("1").code).toBe(0);
    fs.writeFileSync(path.join(s.dir, "back.md"), "Load the new rows into the old database.\n");
    fs.writeFileSync(path.join(s.dir, "empty.md"), "\n");
    const args = ["switchover", "--freeze-window", "4h", "--rollback-plan", "back.md"];
    expect(s.run(...args)).toMatchObject({ code: 2, output: expect.stringContaining("Not ready: step 3.") });
    expect(s.run("record-load", "--rehearsal", "--run", "r1", "--started", minutesAgo(90), "--freeze-ms", "3600000", "--notes", "On a copy").code).toBe(0);
    expect(s.run(...args)).toMatchObject({ code: 0, output: expect.stringContaining("Nothing is missing. A person can decide.") });
    expect(s.run(...args.slice(0, 3)).output).toContain("Not ready: step 7.");
    expect(s.run("switchover", "--rollback-plan", "empty.md").output).toContain("is empty");
    s.sql("new", "DELETE FROM orders WHERE id = 1");
    s.compare("2");
    expect(s.run(...args).code).toBe(1);
  });
});
