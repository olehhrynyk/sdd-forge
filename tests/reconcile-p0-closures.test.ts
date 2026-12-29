import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runReconcileCli } from "../src/reconcile/command.ts";
import { evaluateInventory, type Inventory } from "../src/reconcile/inventory.ts";
import { type CompareEntry, type LedgerEntry, type LoadEntry, readLedger } from "../src/reconcile/ledger.ts";
import { readMapping } from "../src/reconcile/mapping.ts";
import { readResult } from "../src/reconcile/results.ts";
import { compareResults, compareSqlite } from "../src/reconcile/run.ts";
import { writeSql } from "../src/reconcile/sql.ts";
import { evaluateRuns, readBaselines } from "../src/reconcile/status.ts";
import { evaluateSwitchover } from "../src/reconcile/switchover.ts";

const tempDirs: string[] = [];

function tempDir(prefix = "sdd-rec-p0-"): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function write(root: string, rel: string, content: string): string {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

function db(file: string, sql: string): void {
  const conn = new Database(file);
  try {
    conn.exec(sql);
  } finally {
    conn.close();
  }
}

const CUT = "2026-03-01T00:00:00Z";
const CUT2 = "2026-03-02T00:00:00Z";
const at = (minute: number): string => new Date(Date.UTC(2026, 2, 1, 10, minute)).toISOString();
const NOW = new Date(at(600));

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("IMP-a81c3d7 Steps 2-3 Astra High P0 closures", () => {
  test("P0 #1: changing only_rows while retaining an expected rule reopens approval until renewed for new (tableSha, ruleSha)", () => {
    const dir = tempDir();
    const yaml = (onlyRows: string) => `
version: "1.0.0"
source: {engine: sqlite, path: old.sqlite}
target: {engine: sqlite, path: new.sqlite}
groups:
  - name: shop
    tables:
      - from: orders
        to: orders
        key: [id]
        only_rows: {source: "${onlyRows}", because: Filter, approved_by: Ann}
        expected:
          - {id: words, column: status, pairs: [{from: "Y", to: "YES"}], at_most: 50%, because: Whole words, approved_by: Ann}
`;
    const m1 = readMapping(write(dir, "m1.yaml", yaml("id >= 1")));
    const m2 = readMapping(write(dir, "m2.yaml", yaml("id >= 2")));
    const t1 = m1.groups[0]!.tables[0]!;
    const t2 = m2.groups[0]!.tables[0]!;
    expect(t1.expected[0]!.sha).toBe(t2.expected[0]!.sha);
    expect(t1.sha).not.toBe(t2.sha);

    const entries: LedgerEntry[] = [
      { run: "1", kind: "load", mode: "full", group: "shop", table: "orders", target: "orders", cut_off: CUT, started: at(0), finished: at(5), mapping: m1.sha },
      {
        run: "1",
        kind: "compare",
        group: "shop",
        cut_off: CUT,
        started: at(6),
        finished: at(7),
        mapping: m1.sha,
        state: "matched",
        group_checks_state: "matched",
        group_sha: m1.groups[0]!.sha,
        differences: 0,
        tables: [{ from: "orders", to: "orders", table_sha: t1.sha, depth: "rows", state: "matched", expected_hits: [{ id: "words", rule_sha: t1.expected[0]!.sha, rows: 1, of: 10, approved_by: "Ann" }] }],
      },
      // Re-compared under m2 (only_rows changed, same rule_sha) without renewed approval
      { run: "2", kind: "load", mode: "full", group: "shop", table: "orders", target: "orders", cut_off: CUT2, started: at(8), finished: at(9), mapping: m2.sha },
      {
        run: "2",
        kind: "compare",
        group: "shop",
        cut_off: CUT2,
        started: at(10),
        finished: at(11),
        mapping: m2.sha,
        state: "matched",
        group_checks_state: "matched",
        group_sha: m2.groups[0]!.sha,
        differences: 0,
        tables: [{ from: "orders", to: "orders", table_sha: t2.sha, depth: "rows", state: "matched", expected_hits: [{ id: "words", rule_sha: t2.expected[0]!.sha, rows: 1, of: 10, approved_by: "Ann" }] }],
      },
    ];
    const baseline = readBaselines(m2, entries).get(t2)!;
    expect(baseline.openApprovals).toHaveLength(1);
    expect(baseline.openApprovals[0]!.rule).toBe("words");
    expect(evaluateRuns(m2, entries, NOW).state).toBe("outdated");

    // Explicit renewal bound to (t2.sha, rule.sha) clears it
    const renewed: LedgerEntry[] = [
      ...entries,
      { run: "3", kind: "approve", group: "shop", from: "orders", to: "orders", table_sha: t2.sha, rule_id: "words", rule_sha: t2.expected[0]!.sha, approved_by: "Ann", because: "Re-approved with new filter", approved_at: at(12) },
    ];
    expect(readBaselines(m2, renewed).get(t2)!.openApprovals).toEqual([]);
    expect(evaluateRuns(m2, renewed, NOW).state).toBe("matched");
  });

  test("P0 #2: removing a rule after at_most overflow, comparing cleanly, and restoring it does NOT clear the overflow without explicit approve", () => {
    const dir = tempDir();
    const withRule = readMapping(
      write(
        dir,
        "with.yaml",
        `version: "1.0.0"\nsource: {engine: sqlite, path: old.sqlite}\ntarget: {engine: sqlite, path: new.sqlite}\ngroups:\n  - name: shop\n    tables:\n      - from: orders\n        to: orders\n        key: [id]\n        expected:\n          - {id: words, column: status, pairs: [{from: "Y", to: "YES"}], at_most: 10%, because: Whole words, approved_by: Ann}\n`,
      ),
    );
    const withoutRule = readMapping(
      write(
        dir,
        "without.yaml",
        `version: "1.0.0"\nsource: {engine: sqlite, path: old.sqlite}\ntarget: {engine: sqlite, path: new.sqlite}\ngroups:\n  - name: shop\n    tables:\n      - {from: orders, to: orders, key: [id]}\n`,
      ),
    );
    const tWith = withRule.groups[0]!.tables[0]!;
    const tWithout = withoutRule.groups[0]!.tables[0]!;
    const rule = tWith.expected[0]!;

    const entries: LedgerEntry[] = [
      { run: "1", kind: "load", mode: "full", group: "shop", table: "orders", target: "orders", cut_off: CUT, started: at(0), finished: at(1), mapping: withRule.sha },
      // Run 1: overflow!
      {
        run: "1",
        kind: "compare",
        group: "shop",
        cut_off: CUT,
        started: at(2),
        finished: at(3),
        mapping: withRule.sha,
        state: "different",
        group_checks_state: "matched",
        group_sha: withRule.groups[0]!.sha,
        differences: 1,
        tables: [{ from: "orders", to: "orders", table_sha: tWith.sha, depth: "rows", state: "different", expected_hits: [{ id: "words", rule_sha: rule.sha, rows: 9, of: 10, approved_by: "Ann", exceeded: true }] }],
      },
      // Run 2: remove rule, compare cleanly
      {
        run: "2",
        kind: "compare",
        group: "shop",
        cut_off: CUT,
        started: at(4),
        finished: at(5),
        mapping: withoutRule.sha,
        state: "matched",
        group_checks_state: "matched",
        group_sha: withoutRule.groups[0]!.sha,
        differences: 0,
        tables: [{ from: "orders", to: "orders", table_sha: tWithout.sha, depth: "rows", state: "matched" }],
      },
      // Run 3: restore rule, compare cleanly — still must NOT clear overflow!
      {
        run: "3",
        kind: "compare",
        group: "shop",
        cut_off: CUT,
        started: at(6),
        finished: at(7),
        mapping: withRule.sha,
        state: "matched",
        group_checks_state: "matched",
        group_sha: withRule.groups[0]!.sha,
        differences: 0,
        tables: [{ from: "orders", to: "orders", table_sha: tWith.sha, depth: "rows", state: "matched", expected_hits: [{ id: "words", rule_sha: rule.sha, rows: 1, of: 10, approved_by: "Ann" }] }],
      },
    ];
    expect(readBaselines(withRule, entries).get(tWith)!.openApprovals).toHaveLength(1);
    expect(evaluateRuns(withRule, entries, NOW).state).toBe("outdated");
  });

  test("P0 #3: record-load always persists target identity so remapping staging -> prod requires a production load", () => {
    const dir = tempDir();
    db(path.join(dir, "old.sqlite"), "CREATE TABLE orders (id INTEGER PRIMARY KEY); INSERT INTO orders VALUES (1);");
    db(path.join(dir, "new.sqlite"), "CREATE TABLE stg_orders (id INTEGER PRIMARY KEY); CREATE TABLE prod_orders (id INTEGER PRIMARY KEY); INSERT INTO stg_orders VALUES (1); INSERT INTO prod_orders VALUES (1);");
    const mappingFile = write(
      dir,
      "reconcile.yaml",
      `version: "1.0.0"\nsource: {engine: sqlite, path: old.sqlite}\ntarget: {engine: sqlite, path: new.sqlite}\ngroups:\n  - name: shop\n    tables:\n      - {from: orders, to: stg_orders, key: [id], load: {mode: full}}\n`,
    );
    const out: string[] = [];
    const code = runReconcileCli(["record-load", "--mapping", mappingFile, "--run", "r1", "--group", "shop", "--table", "orders", "--mode", "full", "--cut-off", CUT, "--started", at(0), "--finished", at(5)], (l) => out.push(l), dir);
    expect(code).toBe(0);
    const ledger = readLedger(path.join(dir, ".reconcile/runs.jsonl"));
    expect((ledger[0] as LoadEntry).target).toBe("stg_orders");

    // Remap to prod_orders and compare without loading prod_orders
    write(
      dir,
      "reconcile.yaml",
      `version: "1.0.0"\nsource: {engine: sqlite, path: old.sqlite}\ntarget: {engine: sqlite, path: new.sqlite}\ngroups:\n  - name: shop\n    tables:\n      - {from: orders, to: prod_orders, key: [id], load: {mode: full}}\n`,
    );
    const prodMapping = readMapping(mappingFile);
    const cmp: CompareEntry = {
      run: "r2",
      kind: "compare",
      group: "shop",
      cut_off: CUT,
      started: at(6),
      finished: at(7),
      mapping: prodMapping.sha,
      state: "matched",
      group_checks_state: "matched",
      group_sha: prodMapping.groups[0]!.sha,
      differences: 0,
      tables: [{ from: "orders", to: "prod_orders", table_sha: prodMapping.groups[0]!.tables[0]!.sha, depth: "rows", state: "matched" }],
    };
    const st = evaluateRuns(prodMapping, [...ledger, cmp], NOW);
    expect(st.state).toBe("not-compared");
    expect(st.groups[0]!.tables[0]!.because.join(" ")).toContain("no load");
  });

  test("P0 #4: disjoint slices loaded under different runs and cut-offs fail cut-off consistency", () => {
    const dir = tempDir();
    const mapping = readMapping(
      write(
        dir,
        "reconcile.yaml",
        `version: "1.0.0"\nsource: {engine: sqlite, path: old.sqlite}\ntarget: {engine: sqlite, path: new.sqlite}\ngroups:\n  - name: shop\n    tables:\n      - {from: orders, to: orders, key: [id], slices: {by: order_date, size: month}, load: {mode: full}}\n`,
      ),
    );
    const t = mapping.groups[0]!.tables[0]!;
    const entries: LedgerEntry[] = [
      { run: "r1", kind: "load", mode: "full", group: "shop", table: "orders", target: "orders", slices: ["2026-01"], cut_off: CUT, started: at(0), finished: at(2), mapping: mapping.sha },
      { run: "r2", kind: "load", mode: "full", group: "shop", table: "orders", target: "orders", slices: ["2026-02"], cut_off: CUT2, started: at(3), finished: at(5), mapping: mapping.sha },
      {
        run: "r2",
        kind: "compare",
        group: "shop",
        cut_off: CUT2,
        started: at(6),
        finished: at(7),
        mapping: mapping.sha,
        state: "matched",
        group_checks_state: "matched",
        group_sha: mapping.groups[0]!.sha,
        differences: 0,
        tables: [{ from: "orders", to: "orders", table_sha: t.sha, depth: "rows", state: "matched" }],
      },
    ];
    const st = evaluateRuns(mapping, entries, NOW);
    expect(st.state).toBe("not-compared");
    expect(st.groups[0]!.because.join(" ")).toContain("different moments");
  });

  test("P0 #5: an unmapped dynamic-SQL view with an approved dynamic_sql manual_check stays not-compared", () => {
    const dir = tempDir();
    const mapping = readMapping(
      write(
        dir,
        "reconcile.yaml",
        `version: "1.0.0"\nsource: {engine: oracle, schemas: [SALES]}\ntarget: {engine: snowflake, database: ANALYTICS}\ngroups:\n  - name: shop\n    tables:\n      - {from: SALES.ORDERS, to: MART.ORDERS, key: [ID]}\nmanual_checks:\n  - {object: SALES.V_DYNAMIC, kind: dynamic_sql, because: Reviewed lineage, approved_by: Ann}\n`,
      ),
    );
    const inv: Inventory = {
      engine: "oracle",
      schemas: ["SALES"],
      objects: [
        { name: ["SALES", "ORDERS"], kind: "table", columns: [], uniqueKeys: [], foreignKeys: [], dynamicSql: false },
        { name: ["SALES", "V_DYNAMIC"], kind: "view", columns: [], uniqueKeys: [], foreignKeys: [], dynamicSql: true },
      ],
      dependencies: [],
    };
    const cov = evaluateInventory(mapping, inv);
    const view = cov.objects.find((o) => o.object === "SALES.V_DYNAMIC")!;
    expect(view.state).toBe("not-compared");
    expect(view.because).toContain("has rows");
  });

  test("P0 #6: readResult rejects rows after END sentinel and missing relation measurement stays not-compared instead of defaulting to 0", () => {
    const dir = tempDir();
    const mapping = readMapping(
      write(
        dir,
        "reconcile.yaml",
        `version: "1.0.0"\nsource: {engine: oracle}\ntarget: {engine: snowflake, database: ANALYTICS}\ngroups:\n  - name: shop\n    tables:\n      - {from: SALES.ORDERS, to: MART.ORDERS, key: [ID]}\n      - {from: SALES.CUSTOMERS, to: MART.CUSTOMERS, key: [ID]}\n    relations:\n      - {child: SALES.ORDERS.CUSTOMER_ID, parent: SALES.CUSTOMERS.ID}\n`,
      ),
    );
    const group = mapping.groups[0]!;
    const sql = writeSql(mapping, group, "source");
    expect(sql).toContain(mapping.sha);
    const trailingCsv = `CHECK_ID,PART,RESULT\nc1,,rows=5;keys=10\nc2,,rows=2;keys=3\nc3,,broken=0\nend,,${mapping.sha}\nc3,,broken=99\n`;
    expect(() => readResult(trailingCsv, mapping, group, "shop.source.csv")).toThrow(/extra rows after 'end'/i);

    // Missing relation measurement (c3 omitted) must be not-compared, NEVER matched
    const missingRelCsv = `CHECK_ID,PART,RESULT\nc1,,rows=5;keys=10\nc2,,rows=2;keys=3\nend,,${mapping.sha}\n`;
    const src = readResult(missingRelCsv, mapping, group, "shop.source.csv");
    const tgt = readResult(missingRelCsv, mapping, group, "shop.target.csv");
    const outcome = compareResults(mapping, new Map([["shop", { source: src, target: tgt }]]), { mappingFile: "reconcile.yaml" });
    const relCheck = outcome.report.groups[0]!.checks.find((c) => c.check.startsWith("relation"))!;
    expect(relCheck.state).toBe("not-compared");
  });

  test("P0 #7: switchover rejects sliced-only full loads and unchecked intermediate delta load cycles", () => {
    const dir = tempDir();
    const mapping = readMapping(
      write(
        dir,
        "reconcile.yaml",
        `version: "1.0.0"\nsource: {engine: sqlite, path: old.sqlite}\ntarget: {engine: sqlite, path: new.sqlite}\ngroups:\n  - name: shop\n    tables:\n      - {from: orders, to: orders, key: [id], slices: {by: order_date, size: month}, load: {mode: delta, changed_by: updated_at, full_check: 7d}}\n`,
      ),
    );
    const t = mapping.groups[0]!.tables[0]!;
    const cmp = (run: string, min: number): CompareEntry => ({
      run,
      kind: "compare",
      group: "shop",
      cut_off: CUT,
      started: at(min),
      finished: at(min + 1),
      mapping: mapping.sha,
      state: "matched",
      group_checks_state: "matched",
      group_sha: mapping.groups[0]!.sha,
      differences: 0,
      tables: [{ from: "orders", to: "orders", table_sha: t.sha, depth: "rows", state: "matched", check_ms: 1000 }],
    });

    // Sliced-only full load fails step 1
    const slicedOnly: LedgerEntry[] = [
      { run: "f1", kind: "load", mode: "full", group: "shop", table: "orders", target: "orders", slices: ["2026-01"], cut_off: CUT, started: at(0), finished: at(2), mapping: mapping.sha },
      cmp("f1", 3),
    ];
    const sw1 = evaluateSwitchover(mapping, slicedOnly, { now: NOW, freezeWindowMs: 3_600_000, rollbackPlan: "back" });
    expect(sw1.steps[0]!.state).toBe("not-ready");
    expect(sw1.steps[0]!.details.join(" ")).toContain("only sliced full loads");

    // Two delta cycles with only one comparison at the end fails step 2
    const uncheckedDelta: LedgerEntry[] = [
      { run: "f1", kind: "load", mode: "full", group: "shop", table: "orders", target: "orders", cut_off: CUT, started: at(0), finished: at(2), mapping: mapping.sha },
      cmp("f1", 3),
      { run: "d1", kind: "load", mode: "delta", group: "shop", table: "orders", target: "orders", cut_off: CUT, started: at(5), finished: at(6), mapping: mapping.sha },
      { run: "d2", kind: "load", mode: "delta", group: "shop", table: "orders", target: "orders", cut_off: CUT, started: at(8), finished: at(9), mapping: mapping.sha },
      cmp("d2", 10),
    ];
    const sw2 = evaluateSwitchover(mapping, uncheckedDelta, { now: NOW, freezeWindowMs: 3_600_000, rollbackPlan: "back" });
    expect(sw2.steps[0]!.state).toBe("ready");
    expect(sw2.steps[1]!.state).toBe("not-ready");
    expect(sw2.steps[1]!.details.join(" ")).toContain("d1");
  });

  test("P0 #8: switchover requires measured reduced-check duration and rejects when fixed + reduced exceeds freeze window", () => {
    const dir = tempDir();
    const mapping = readMapping(
      write(
        dir,
        "reconcile.yaml",
        `version: "1.0.0"\nsource: {engine: sqlite, path: old.sqlite}\ntarget: {engine: sqlite, path: new.sqlite}\ngroups:\n  - name: shop\n    tables:\n      - {from: orders, to: orders, key: [id], load: {mode: full}, final_check: {depth: totals, because: Large, approved_by: Ann}}\n`,
      ),
    );
    const t = mapping.groups[0]!.tables[0]!;
    // Rehearsal: 15 min freeze, full check took 10 min -> fixed load+switch = 5 min
    const baseEntries: LedgerEntry[] = [
      { run: "f1", kind: "load", mode: "full", group: "shop", table: "orders", target: "orders", cut_off: CUT, started: at(0), finished: at(2), mapping: mapping.sha },
      {
        run: "f1",
        kind: "compare",
        group: "shop",
        cut_off: CUT,
        started: at(3),
        finished: at(13),
        mapping: mapping.sha,
        state: "matched",
        group_checks_state: "matched",
        group_sha: mapping.groups[0]!.sha,
        differences: 0,
        tables: [{ from: "orders", to: "orders", table_sha: t.sha, depth: "rows", state: "matched", check_ms: 10 * 60_000 }],
      },
      { run: "reh1", kind: "rehearsal", started: at(20), finished: at(40), freeze_duration_ms: 15 * 60_000, groups: ["shop"] },
    ];
    // 5-min freeze window: without measured totals check -> not-ready
    const unmeasured = evaluateSwitchover(mapping, baseEntries, { now: NOW, freezeWindowMs: 5 * 60_000, rollbackPlan: "back" });
    expect(unmeasured.steps[5]!.state).toBe("not-ready");
    expect(unmeasured.steps[5]!.details.join(" ")).toContain("has not been measured yet");

    // Measured totals check takes 2 min -> 5 min fixed + 2 min totals = 7 min > 5 min window -> still not-ready!
    const withReduced: LedgerEntry[] = [
      {
        run: "red0",
        kind: "compare",
        group: "shop",
        cut_off: CUT,
        started: at(1),
        finished: at(2),
        mapping: mapping.sha,
        state: "matched",
        group_checks_state: "matched",
        group_sha: mapping.groups[0]!.sha,
        differences: 0,
        tables: [{ from: "orders", to: "orders", table_sha: t.sha, depth: "totals", state: "matched", check_ms: 2 * 60_000 }],
      },
      ...baseEntries,
    ];
    const tooTight = evaluateSwitchover(mapping, withReduced, { now: NOW, freezeWindowMs: 5 * 60_000, rollbackPlan: "back" });
    expect(tooTight.steps[5]!.state).toBe("not-ready");
    expect(tooTight.steps[5]!.details.join(" ")).toContain("exceeds");

    // With 8-min freeze window (5 min fixed + 2 min totals = 7 min <= 8 min) -> ready!
    const fits = evaluateSwitchover(mapping, withReduced, { now: NOW, freezeWindowMs: 8 * 60_000, rollbackPlan: "back" });
    expect(fits.steps[5]!.state).toBe("ready");
  });

  test("P0 #9: raw SQLite exception messages containing cell values never leak into public reports", () => {
    const dir = tempDir();
    const secretCell = "SECRET_SSN_999_88_7777";
    db(path.join(dir, "old.sqlite"), `CREATE TABLE orders (id INTEGER PRIMARY KEY, payload TEXT); INSERT INTO orders VALUES (1, '${secretCell}');`);
    db(path.join(dir, "new.sqlite"), `CREATE TABLE orders (id INTEGER PRIMARY KEY, payload TEXT); INSERT INTO orders VALUES (1, '${secretCell}');`);
    write(dir, "fig.sql", "SELECT 'all' AS PART, json_extract('{\"a\":1}', payload) AS RESULT FROM orders");
    const mapping = readMapping(
      write(
        dir,
        "reconcile.yaml",
        `version: "1.0.0"\nsource: {engine: sqlite, path: old.sqlite}\ntarget: {engine: sqlite, path: new.sqlite}\ngroups:\n  - name: shop\n    tables:\n      - {from: orders, to: orders, key: [id]}\n    figures:\n      - {name: secret-fig, source_sql: fig.sql, target_sql: fig.sql}\n`,
      ),
    );
    const { report } = compareSqlite(mapping, { mappingFile: "reconcile.yaml" });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(secretCell);
    expect(serialized).toContain("omitted to avoid exposing row data");
  });
});
