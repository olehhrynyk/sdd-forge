import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderPreToolUseHook } from "../src/adapters/runtimes.ts";
import { checksOf, compareCheck } from "../src/reconcile/checks.ts";
import { runReconcileCli } from "../src/reconcile/command.ts";
import { parseInventory, writeInventorySql } from "../src/reconcile/inventory.ts";
import { readMapping } from "../src/reconcile/mapping.ts";
import { nameKey, plainKey } from "../src/reconcile/names.ts";
import { findTrackedPrivateReconcilePaths, isPrivateReconcileFile, isPrivateReconcilePath } from "../src/reconcile/privacy.ts";
import { readReladiffResult, RELADIFF_COMPLETE_FILE, RELADIFF_PLAN_FILE, RELADIFF_RUNNER_FILE } from "../src/reconcile/reladiff.ts";
import { readResult } from "../src/reconcile/results.ts";
import { writeSql } from "../src/reconcile/sql.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";

const STUB = path.join(REPO_ROOT, "tests/fixtures/reladiff-stub");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix = "sdd-step6-p0-"): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

const write = (dir: string, rel: string, content: string) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
};

const cli = (dir: string, ...args: string[]) => {
  const lines: string[] = [];
  return { code: runReconcileCli(args, (line) => lines.push(line), dir), text: lines.join("\n") };
};

function makeStubPgDb(
  file: string,
  tableName: string,
  columns: Array<[string, string]>,
  rows: Array<Array<string | number | null>>,
): void {
  fs.rmSync(file, { force: true });
  const db = new Database(file);
  db.exec(`CREATE TABLE stub_columns (table_name TEXT, pos INTEGER, column_name TEXT, data_type TEXT, time_digits INTEGER, digits INTEGER, scale INTEGER);`);
  for (const [i, [name, type]] of columns.entries()) {
    db.query("INSERT INTO stub_columns VALUES (?, ?, ?, ?, NULL, NULL, NULL)").run(tableName, i + 1, name, type);
  }
  const colDefs = columns.map(([name, type]) => `"${name}" ${type === "integer" ? "INTEGER" : "TEXT"}`).join(", ");
  db.exec(`CREATE TABLE "${tableName}" (${colDefs});`);
  if (rows.length > 0) {
    const ph = columns.map(() => "?").join(", ");
    const stmt = db.query(`INSERT INTO "${tableName}" VALUES (${ph})`);
    for (const row of rows) stmt.run(...row);
  }
  db.close();
}

function runPgStubRunner(
  dir: string,
  reladiffDir: string,
  srcDb: string,
  dstDb: string,
  extraArgs: string[] = [],
): { code: number; out: string; err: string } {
  const proc = Bun.spawnSync(["python3", path.join(reladiffDir, RELADIFF_RUNNER_FILE), ...extraArgs], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PYTHONPATH: STUB,
      RECONCILE_SOURCE_DSN: `postgresql://u:p@127.0.0.1${srcDb}`,
      RECONCILE_TARGET_DSN: `postgresql://u:p@127.0.0.1${dstDb}`,
    },
  });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

const PG_MAPPING = (tableBody = "{from: public.orders, to: public.orders, key: [id]}") => `version: "1.0.0"
source: {engine: postgres, schemas: [public]}
target: {engine: postgres}
groups:
  - name: orders
    tables:
      - ${tableBody}
`;

describe("IMP-a81c3d7 Step 6 Astra High P0 closures", () => {
  test("P0 #1: custom output root reladiff/private/last-error.txt and runner tracebacks are blocked by both hooks and path/tracked checks", () => {
    const dir = tempDir();
    const secret = "db-row-value-8821";
    const traceback = `Traceback (most recent call last):\n  File "/x/reladiff_runner.py", line 42, in run\nRuntimeError: value=${secret}\n`;
    write(dir, "out/reladiff/private/last-error.txt", traceback);
    write(dir, "out/reladiff/private/.last-error.txt.abc.tmp", traceback);
    write(dir, "copied-error.txt", traceback);

    expect(isPrivateReconcilePath("out/reladiff/private/last-error.txt")).toBe(true);
    expect(isPrivateReconcilePath("out/reladiff/private/.last-error.txt.abc.tmp")).toBe(true);
    expect(isPrivateReconcileFile("copied-error.txt", path.join(dir, "copied-error.txt"))).toBe(true);

    // Tracked-file scanner catches committed custom-out reladiff private error and copied traceback
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir });
    git("init", "-q", "-b", "main");
    git("add", "-f", "out/reladiff/private/last-error.txt", "copied-error.txt");
    git("commit", "-qm", "commit private errors");
    expect(findTrackedPrivateReconcilePaths(dir, "HEAD")).toEqual(expect.arrayContaining(["out/reladiff/private/last-error.txt", "copied-error.txt"]));

    // Both Bun and no-Bun hooks block reads of out/reladiff/private/last-error.txt and copied-error.txt
    const hookPath = path.join(dir, ".claude/hooks/sdd-pre-tool-use.sh");
    fs.mkdirSync(path.dirname(hookPath), { recursive: true });
    fs.writeFileSync(hookPath, renderPreToolUseHook({ id: "claude-code" }, false), { mode: 0o755 });

    const runWithBun = (payload: object) =>
      Bun.spawnSync(["bash", hookPath], { cwd: dir, stdin: Buffer.from(JSON.stringify({ cwd: dir, ...payload })), stderr: "pipe" }).exitCode;

    const noBunBin = tempDir("sdd-nobun-");
    for (const cmd of ["bash", "sh", "cat", "tr", "sed", "head", "tail", "grep", "sort", "dirname", "realpath", "readlink"]) {
      const which = Bun.spawnSync(["which", cmd]).stdout.toString().trim();
      if (which && fs.existsSync(which)) fs.symlinkSync(which, path.join(noBunBin, cmd));
    }
    const runNoBun = (payload: object) =>
      Bun.spawnSync([path.join(noBunBin, "bash"), hookPath], {
        cwd: dir,
        stdin: Buffer.from(JSON.stringify({ cwd: dir, ...payload })),
        stderr: "pipe",
        env: { PATH: noBunBin, HOME: os.homedir() },
      }).exitCode;

    for (const file of ["out/reladiff/private/last-error.txt", "out/reladiff/private/.last-error.txt.abc.tmp", "copied-error.txt"]) {
      expect(runWithBun({ tool_name: "Read", tool_input: { file_path: file } })).toBe(2);
      expect(runNoBun({ tool_name: "Read", tool_input: { file_path: file } })).toBe(2);
      expect(runWithBun({ tool_name: "Bash", tool_input: { command: `cat ${file}` } })).toBe(2);
      expect(runNoBun({ tool_name: "Bash", tool_input: { command: `cat ${file}` } })).toBe(2);
    }
  });

  test("P0 #2: modifying onlyRows in reladiff.plan.json before execution is rejected via planSha256 verification", () => {
    const dir = tempDir();
    write(dir, "reconcile.yaml", PG_MAPPING());
    expect(cli(dir, "reladiff").code).toBe(0);

    const reladiffDir = path.join(dir, ".reconcile/reladiff");
    const planPath = path.join(reladiffDir, RELADIFF_PLAN_FILE);
    const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
    plan.tables[0].onlyRows = "1=0";
    fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");

    const srcDb = path.join(dir, "src.sqlite");
    const dstDb = path.join(dir, "dst.sqlite");
    makeStubPgDb(srcDb, "orders", [["id", "integer"], ["name", "text"]], [[1, "alice"]]);
    makeStubPgDb(dstDb, "orders", [["id", "integer"], ["name", "text"]], [[1, "bob"]]);
    const ran = runPgStubRunner(dir, reladiffDir, srcDb, dstDb);
    expect(ran.code).toBe(0);

    const mapping = readMapping(path.join(dir, "reconcile.yaml"), dir);
    expect(() => readReladiffResult(reladiffDir, mapping, {}, dir)).toThrow(/modified or outdated plan/i);
  });

  test("P0 #3: DuckDB identifier folding is ASCII-only (keeping Ä and ä distinct) and runner rejects colliding columns", () => {
    // DuckDB ASCII-folds A-Z -> a-z only; Ä and ä remain distinct
    expect(plainKey("Ä", "duckdb")).not.toBe(plainKey("ä", "duckdb"));
    expect(nameKey(["MAIN", "Ä"], "duckdb")).toBe(nameKey(["main", "Ä"], "duckdb"));
    expect(nameKey(["main", "Ä"], "duckdb")).not.toBe(nameKey(["main", "ä"], "duckdb"));

    // Runner rejects colliding folded columns (foo vs FOO) as ambiguous-column instead of silently dropping one
    const dir = tempDir();
    write(
      dir,
      "reconcile.yaml",
      `version: "1.0.0"
source: {engine: mysql, schemas: [public]}
target: {engine: mysql}
groups:
  - name: orders
    tables:
      - {from: public.orders, to: public.orders, key: [id]}
`,
    );
    expect(cli(dir, "reladiff").code).toBe(0);
    const reladiffDir = path.join(dir, ".reconcile/reladiff");
    const srcDb = path.join(dir, "src.sqlite");
    const dstDb = path.join(dir, "dst.sqlite");
    // In SQLite stub_columns we record two distinct column names that collide under case-insensitive folding
    for (const dbFile of [srcDb, dstDb]) {
      const db = new Database(dbFile);
      db.exec(`CREATE TABLE stub_columns (table_name TEXT, pos INTEGER, column_name TEXT, data_type TEXT, time_digits INTEGER, digits INTEGER, scale INTEGER);`);
      db.exec(`INSERT INTO stub_columns VALUES ('orders', 1, 'id', 'int', NULL, NULL, NULL), ('orders', 2, 'foo', 'varchar', NULL, NULL, NULL), ('orders', 3, 'FOO', 'varchar', NULL, NULL, NULL);`);
      db.exec(`CREATE TABLE orders (id INTEGER);`);
      db.close();
    }
    const proc = Bun.spawnSync(["python3", path.join(reladiffDir, RELADIFF_RUNNER_FILE)], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PYTHONPATH: STUB, RECONCILE_SOURCE_DSN: `mysql://u:p@127.0.0.1${srcDb}`, RECONCILE_TARGET_DSN: `mysql://u:p@127.0.0.1${dstDb}` },
    });
    expect(proc.exitCode).toBe(0);
    const mapping = readMapping(path.join(dir, "reconcile.yaml"), dir);
    const res = readReladiffResult(reladiffDir, mapping, {}, dir);
    const tableResult = [...res.tables.values()][0]!;
    expect(tableResult.rows).toBeUndefined();
    expect(tableResult.because).toMatch(/collide under this database/i);
  });

  test("P0 #4: an approved change rule (case) cannot suppress a mandatory pair violation (y -> Y)", () => {
    const dir = tempDir();
    write(
      dir,
      "reconcile.yaml",
      PG_MAPPING(
        `{from: public.orders, to: public.orders, key: [id], expected: [{id: status-pair, column: status, pairs: [{from: "y", to: "Y"}], because: "upper", approved_by: "Ann"}, {id: status-case, column: status, change: case, because: "case", approved_by: "Ann"}]}`,
      ),
    );
    expect(cli(dir, "reladiff").code).toBe(0);
    const reladiffDir = path.join(dir, ".reconcile/reladiff");
    const srcDb = path.join(dir, "src.sqlite");
    const dstDb = path.join(dir, "dst.sqlite");
    makeStubPgDb(srcDb, "orders", [["id", "integer"], ["status", "text"]], [[1, "y"], [2, "y"]]);
    makeStubPgDb(dstDb, "orders", [["id", "integer"], ["status", "text"]], [[1, "y"], [2, "Y"]]);
    const ran = runPgStubRunner(dir, reladiffDir, srcDb, dstDb);
    expect(ran.code).toBe(0);

    const imported = cli(dir, "results", "--reladiff", reladiffDir);
    expect(imported.code).toBe(1);
    expect(imported.text).toContain("DIFFERENT");
    expect(imported.text).toContain("status");
  });

  test("P0 #5: --started cannot make an earlier reladiff run appear newer than a subsequent load", () => {
    const dir = tempDir();
    write(dir, "reconcile.yaml", PG_MAPPING());
    const cutOff = "2026-03-01T00:00:00Z";
    expect(cli(dir, "reladiff", "--run", "r1", "--cut-off", cutOff).code).toBe(0);
    const reladiffDir = path.join(dir, ".reconcile/reladiff");
    const srcDb = path.join(dir, "src.sqlite");
    const dstDb = path.join(dir, "dst.sqlite");
    makeStubPgDb(srcDb, "orders", [["id", "integer"]], [[1]]);
    makeStubPgDb(dstDb, "orders", [["id", "integer"]], [[1]]);
    expect(runPgStubRunner(dir, reladiffDir, srcDb, dstDb).code).toBe(0);

    // Backdate the runner timestamps to 00:00:00Z (updating manifest + complete checksums cleanly)
    const completePath = path.join(reladiffDir, RELADIFF_COMPLETE_FILE);
    const complete = JSON.parse(fs.readFileSync(completePath, "utf8"));
    const mPath = path.join(reladiffDir, `${complete.tables[0].slug}.manifest.json`);
    const manifest = JSON.parse(fs.readFileSync(mPath, "utf8"));
    manifest.started = "2026-03-01T00:00:00.000Z";
    manifest.finished = "2026-03-01T00:00:05.000Z";
    const mText = `${JSON.stringify(manifest, null, 2)}\n`;
    fs.writeFileSync(mPath, mText, "utf8");
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(mText);
    complete.tables[0].manifestSha256 = hasher.digest("hex");
    complete.started = "2026-03-01T00:00:00.000Z";
    complete.finished = "2026-03-01T00:00:05.000Z";
    fs.writeFileSync(completePath, `${JSON.stringify(complete, null, 2)}\n`, "utf8");

    // Record a load at 01:00:00Z (AFTER reladiff ran at 00:00:00Z)
    expect(
      cli(dir, "record-load", "--run", "r1", "--mode", "full", "--group", "orders", "--table", "public.orders", "--cut-off", cutOff, "--started", "2026-03-01T00:55:00Z", "--finished", "2026-03-01T01:00:00Z").code,
    ).toBe(0);

    // Import reladiff with a future --started 02:00:00Z — must retain 00:00:00Z so status stays outdated!
    cli(dir, "results", "--reladiff", reladiffDir, "--run", "r1", "--cut-off", cutOff, "--started", "2026-03-01T02:00:00Z");
    const ledger = fs.readFileSync(path.join(dir, ".reconcile/runs.jsonl"), "utf8");
    expect(ledger).toContain('"started":"2026-03-01T00:00:00.000Z"');
    const st = cli(dir, "status");
    expect(st.code).toBe(2);
    expect(st.text.toLowerCase()).toContain("outdated");
  });

  test("P0 #6: failed reruns (bad CLI args, malformed JSON, wrong plan version) immediately invalidate reladiff.complete.json", () => {
    const dir = tempDir();
    write(dir, "reconcile.yaml", PG_MAPPING());
    expect(cli(dir, "reladiff").code).toBe(0);
    const reladiffDir = path.join(dir, ".reconcile/reladiff");
    const completePath = path.join(reladiffDir, RELADIFF_COMPLETE_FILE);
    const planPath = path.join(reladiffDir, RELADIFF_PLAN_FILE);
    const validPlan = fs.readFileSync(planPath, "utf8");
    const srcDb = path.join(dir, "src.sqlite");
    const dstDb = path.join(dir, "dst.sqlite");
    makeStubPgDb(srcDb, "orders", [["id", "integer"]], [[1]]);
    makeStubPgDb(dstDb, "orders", [["id", "integer"]], [[1]]);

    // 1. Bad CLI args
    expect(runPgStubRunner(dir, reladiffDir, srcDb, dstDb).code).toBe(0);
    expect(fs.existsSync(completePath)).toBe(true);
    expect(runPgStubRunner(dir, reladiffDir, srcDb, dstDb, ["--extra"]).code).toBe(1);
    expect(fs.existsSync(completePath)).toBe(false);

    // 2. Malformed plan JSON
    expect(runPgStubRunner(dir, reladiffDir, srcDb, dstDb).code).toBe(0);
    expect(fs.existsSync(completePath)).toBe(true);
    fs.writeFileSync(planPath, "{bad json", "utf8");
    expect(runPgStubRunner(dir, reladiffDir, srcDb, dstDb).code).toBe(1);
    expect(fs.existsSync(completePath)).toBe(false);

    // 3. Unsupported plan version
    fs.writeFileSync(planPath, validPlan, "utf8");
    expect(runPgStubRunner(dir, reladiffDir, srcDb, dstDb).code).toBe(0);
    expect(fs.existsSync(completePath)).toBe(true);
    const badVer = JSON.parse(validPlan);
    badVer.version = "9.9.9";
    fs.writeFileSync(planPath, JSON.stringify(badVer), "utf8");
    expect(runPgStubRunner(dir, reladiffDir, srcDb, dstDb).code).toBe(1);
    expect(fs.existsSync(completePath)).toBe(false);
  });

  test("P0 #7: parseInventory rejects empty REF_OWNER when mapping requires a database catalog", () => {
    const csv = "ITEM,OWNER,OBJECT_NAME,KIND,PART,POS,DETAIL,REF_OWNER,REF_NAME,REF_PART,REF_KIND\n" +
      "object,public,orders,TABLE,,,,,,,\n" +
      "end,,,,,,postgres:public,,,,\n";
    expect(() => parseInventory(csv, "inv.csv", ["public"], "postgres", "shop")).toThrow(/does not say which database/i);
    const withCatalog = csv.replace("postgres:public,,,,", "postgres:public,shop,,,");
    expect(parseInventory(withCatalog, "inv.csv", ["public"], "postgres", "shop").objects).toHaveLength(1);
  });

  test("P0 #8: keyed SQL counts reject missing keys on rows=0, negative/decimal empty keys, and duplicate measurement names", () => {
    const dir = tempDir();
    write(dir, "reconcile.yaml", PG_MAPPING());
    const mapping = readMapping(path.join(dir, "reconcile.yaml"), dir);
    const group = mapping.groups[0]!;
    const countsCheck = checksOf(group).find((c) => c.kind === "counts")!;

    // Duplicate measurement key in readResult throws ResultError
    const dupCsv = `CHECK_ID,PART,RESULT\n${countsCheck.id},,rows=5;keys=ERR;keys=1\n${countsCheck.id},__done__,ok=1\nend,,${mapping.sha}\n`;
    expect(() => readResult(dupCsv, mapping, group, "s.csv")).toThrow(/twice/i);

    // Missing keys on rows=0 and negative/fractional keys on rows=0 must NOT match
    const mk = (result: string) => new Map([[countsCheck.id, new Map([["", Object.fromEntries(result.split(";").map((p) => p.split("=")))]])]]);
    expect(compareCheck(countsCheck, mk("rows=0"), mk("rows=0"), "postgres")).toBeUndefined();
    expect(compareCheck(countsCheck, mk("rows=0;keys=-7.5"), mk("rows=0;keys=-7.5"), "postgres")).toBeUndefined();
    expect(compareCheck(countsCheck, mk("rows=0;keys="), mk("rows=0;keys="), "postgres")).toEqual({ parts: 1, differences: [] });
    expect(compareCheck(countsCheck, mk("rows=0;keys=0"), mk("rows=0;keys=0"), "postgres")).toEqual({ parts: 1, differences: [] });
  });

  test("P0 #9: timestamp key checksums preserve 6-digit fractional microseconds across all 5 server dialects", () => {
    const dir = tempDir();
    for (const [engine, expectFrag] of [
      ["oracle", "YYYY-MM-DD HH24:MI:SS.FF6"],
      ["snowflake", "YYYY-MM-DD HH24:MI:SS.FF6"],
      ["postgres", "YYYY-MM-DD HH24:MI:SS.US"],
      ["mysql", "%Y-%m-%d %H:%i:%s.%f"],
      ["duckdb", "%Y-%m-%d %H:%M:%S.%f"],
    ] as const) {
      write(
        dir,
        "reconcile.yaml",
        `version: "1.0.0"
source: {engine: ${engine}, schemas: [s]}
target: {engine: ${engine}}
groups:
  - name: g
    tables:
      - {from: s.t, to: s.t, key: [{column: ts, type: timestamp}]}
`,
      );
      const mapping = readMapping(path.join(dir, "reconcile.yaml"), dir);
      expect(writeSql(mapping, mapping.groups[0]!, "source")).toContain(expectFrag);
    }
  });

  test("P0 #10: DuckDB inventory SQL resolves schema names using ASCII-only folding and accepts main for MAIN", () => {
    const sql = writeInventorySql(["MAIN"], "duckdb");
    expect(sql).toContain("TRANSLATE(schema_name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('main')");
    const csv = "ITEM,OWNER,OBJECT_NAME,KIND,PART,POS,DETAIL,REF_OWNER,REF_NAME,REF_PART,REF_KIND\n" +
      "object,main,orders,TABLE,,,,,,,\n" +
      "end,,,,,,duckdb:MAIN,memory,,,\n";
    const inv = parseInventory(csv, "duck.csv", ["MAIN"], "duckdb", "memory");
    expect(inv.objects.map((o) => o.name)).toEqual([["main", "orders"]]);

    // Unrelated schema must still be rejected
    const badSchema = csv.replace("object,main,orders", "object,other,orders");
    expect(() => parseInventory(badSchema, "duck.csv", ["MAIN"], "duckdb", "memory")).toThrow();
  });
});
