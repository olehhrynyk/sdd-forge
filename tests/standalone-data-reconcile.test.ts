import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildOrCheckStandaloneQaBundle, STANDALONE_BUNDLES, STANDALONE_DATA_RECONCILE_COPIES, STANDALONE_DATA_RECONCILE_DIR, STANDALONE_DATA_RECONCILE_ENTRIES } from "../scripts/build-standalone-qa.ts";
import { InputError, readInputFile, writeSafeOutputFile } from "../src/reconcile/files.ts";
import { readMapping } from "../src/reconcile/mapping.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const SOURCE = path.join(REPO_ROOT, STANDALONE_DATA_RECONCILE_DIR);
/** In rows only. Nothing but `details` may ever print it. */
const SECRET = "ann-secret-4711";
const CUT = "2026-03-01T00:00:00Z";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-ext-reconcile-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

let made = 0;
/** A repository that has nothing of SDD Forge except the copied folder of the skill. */
function project(files: Record<string, string> = {}): string {
  const dir = path.join(root, `repo-${++made}`);
  fs.cpSync(SOURCE, path.join(dir, ".claude/skills/data-reconcile"), { recursive: true });
  for (const [name, content] of Object.entries(files)) write(dir, name, content);
  return dir;
}
const write = (dir: string, name: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), content);
};
const read = (dir: string, name: string) => fs.readFileSync(path.join(dir, name), "utf8");
function sql(dir: string, file: string, statements: string): void {
  const db = new Database(path.join(dir, file));
  db.exec(statements);
  db.close();
}
/** The script as a person or an agent starts it, with the environment of neither. */
function run(dir: string, ...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, "--no-env-file", ".claude/skills/data-reconcile/scripts/reconcile.js", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH, HOME: root } });
  return { code: proc.exitCode, out: `${proc.stdout.toString()}${proc.stderr.toString()}` };
}

const MAPPING = `version: "1.0.0"
source: {engine: sqlite, path: old.sqlite}
target: {engine: sqlite, path: new.sqlite}
groups:
  - name: orders
    tables:
      - {from: orders, to: orders, key: [id]}
  - name: people
    tables:
      - {from: people, to: people, key: [id]}
`;
const ORACLE = `version: "1.0.0"
source: {engine: oracle, schemas: [SALES]}
target: {engine: snowflake, database: MART}
groups:
  - name: orders
    tables:
      - {from: SALES.ORDERS, to: SALES.ORDERS, key: [ID]}
`;
function withData(change = ""): string {
  const dir = project({ "reconcile.yaml": MAPPING });
  const rows = `CREATE TABLE orders (id INTEGER, status TEXT); INSERT INTO orders VALUES (1, 'open'), (2, 'paid');
    CREATE TABLE people (id INTEGER, name TEXT); INSERT INTO people VALUES (1, '${SECRET}'), (2, 'bob');`;
  sql(dir, "old.sqlite", rows);
  sql(dir, "new.sqlite", `${rows}${change}`);
  return dir;
}
const BOTH_DIFFER = `UPDATE orders SET status = 'order-secret' WHERE id = 2; UPDATE people SET name = '${SECRET}-new' WHERE id = 1;`;

describe("the copied skill in a repository without SDD Forge", () => {
  test("has everything, and names nothing of ours", () => {
    const dir = project();
    const skill = path.join(dir, ".claude/skills/data-reconcile");
    const files = ["SKILL.md", "README.md", "LICENSE", "evals/evals.json", "templates/reconcile.yaml", "schemas/reconcile.schema.json", "schemas/reconcile-runs.schema.json", "scripts/reconcile.js"];
    for (const file of files) expect({ file, there: fs.existsSync(path.join(skill, file)) }).toEqual({ file, there: true });
    const text = read(skill, "SKILL.md");
    expect(text.split("\n").length).toBeLessThanOrEqual(250);
    expect(text).toMatch(/^---\nname: data-reconcile\ndescription: .+\n---\n/);
    for (const file of files.filter((f) => f !== "README.md" && f !== "scripts/reconcile.js")) expect(`${file}: ${read(skill, file)}`).not.toMatch(/\bbun run |src\/cli\.ts|\.sdd\/|\bsdd /i);
    // Below the lines that say how it is built
    const script = read(skill, "scripts/reconcile.js").replace(/^(?:#!.*\n|\/\/.*\n)+/, "");
    expect(script).not.toMatch(/\bbun run |src\/cli\.ts|\.sdd\/|\bsdd /i);
    expect(script).not.toContain(REPO_ROOT);
    for (const [, name] of script.matchAll(/^import .* from ["']([^"']+)["'];?$/gm)) expect(name).toMatch(/^(?:node:|bun:)|^(?:fs|path|crypto|os)$/);
    // One name for the safe report, everywhere
    for (const file of ["SKILL.md", "README.md"]) expect(read(skill, file)).not.toContain("summary.json");
    expect(readMapping(path.join(skill, "templates/reconcile.yaml")).groups[0]!.tables).toHaveLength(2);
    expect(fs.readdirSync(dir)).toEqual([".claude"]);
  });

  test("compare: 0, 1 and 2, with values in one file only", () => {
    const matched = withData();
    expect(run(matched, "compare")).toMatchObject({ code: 0, out: expect.stringContaining("MATCHED") });
    expect(fs.existsSync(path.join(matched, ".sdd"))).toBe(false);

    const different = withData(BOTH_DIFFER);
    const { code, out } = run(different, "compare");
    expect(code).toBe(1);
    expect(out).toContain("DIFFERENT");
    for (const text of [out, read(different, ".reconcile/report.md"), read(different, ".reconcile/report.json")]) expect(text).not.toContain("secret");
    expect(read(different, ".reconcile/details.json")).toContain(SECRET);
    expect(fs.statSync(path.join(different, ".reconcile/details.json")).mode & 0o777).toBe(0o600);
    expect(read(different, ".reconcile/.gitignore")).toBe("*\n");
    expect(fs.readdirSync(path.join(different, ".reconcile")).sort()).toEqual([".gitignore", "details.json", "report.json", "report.md"]);

    sql(matched, "old.sqlite", "CREATE TABLE forgotten (id INTEGER)");
    expect(run(matched, "compare")).toMatchObject({ code: 2, out: expect.stringContaining("forgotten") });
    for (const args of [[], ["compare", "--nonsense"], ["nonsense"], ["compare", "--mapping", "none.yaml"]]) expect({ args, code: run(matched, ...args).code }).toEqual({ args, code: 2 });
    expect(run(matched, "--help")).toMatchObject({ code: 0, out: expect.stringContaining("reconcile details") });
  });

  test("inventory, lineage and plan", () => {
    const dir = withData();
    fs.rmSync(path.join(dir, "reconcile.yaml"));
    expect(run(dir, "plan", "--db", "old.sqlite", "--target", "new.sqlite")).toMatchObject({ code: 0, out: expect.stringContaining("reconcile.draft.yaml") });
    expect(read(dir, ".reconcile/reconcile.draft.yaml")).toContain("orders");
    write(dir, "reconcile.yaml", MAPPING);
    expect(run(dir, "inventory")).toMatchObject({ code: 2, out: expect.stringContaining("orders") }); // Nothing is recorded yet
    write(dir, "people.yaml", "edges: [{from: orders, to: Sales sheet, to_kind: spreadsheet}]\n");
    expect(run(dir, "lineage", "--manual", "people.yaml", "--impact", "orders")).toMatchObject({ code: 2, out: expect.stringContaining("Sales sheet") }); // The mapping does not mention the sheet
    expect(read(dir, ".reconcile/lineage.json")).toContain("Sales sheet");
    expect(run(project(), "inventory-sql", "--schemas", "SALES")).toMatchObject({ code: 0, out: expect.stringContaining("inventory.oracle.sql") });
  });

  test("record-load, status, approve and switchover", () => {
    const dir = withData();
    const load = (group: string, run_: string, minute: number) => run(dir, "record-load", "--run", run_, "--mode", "full", "--group", group, "--table", group, "--cut-off", CUT, "--started", `2026-03-01T10:0${minute}:00Z`, "--finished", `2026-03-01T10:0${minute + 1}:00Z`);
    for (const group of ["orders", "people"]) expect(load(group, "1", 0)).toMatchObject({ code: 0 });
    expect(run(dir, "status").code).toBe(2);
    expect(run(dir, "compare", "--run", "1", "--cut-off", CUT).code).toBe(0);
    expect(run(dir, "status")).toMatchObject({ code: 0, out: expect.stringContaining("MATCHED") });
    // Another moment than the rest of the group cannot be told apart from a match by `compare` alone
    expect(run(dir, "compare", "--run", "2").code).toBe(0);
    expect(run(dir, "status")).toMatchObject({ code: 2, out: expect.stringContaining("names no cut-off") });
    expect(run(dir, "approve", "--group", "orders", "--table", "orders", "--by", "Ann", "--because", "As planned")).toMatchObject({ code: 0, out: expect.stringContaining("Ann approves") });
    expect(run(dir, "switchover")).toMatchObject({ code: 2, out: expect.stringContaining("Not ready") });
    expect(read(dir, ".reconcile/runs.jsonl").trim().split("\n")).toHaveLength(2 + 2 + 2 + 1);
  });

  test("sql and results", () => {
    const dir = project({ "reconcile.yaml": ORACLE });
    expect(run(dir, "sql", "--run", "14", "--cut-off", CUT)).toMatchObject({ code: 0 });
    expect(run(dir, "results", "--run", "14", "--cut-off", CUT)).toMatchObject({ code: 2, out: expect.stringContaining("does not exist. Run the query") });
    const { sha } = readMapping(path.join(dir, "reconcile.yaml"));
    /** What a client saves for our queries. */
    const save = (keys: { source: number; target: number }, runId = "14") => {
      for (const side of ["source", "target"] as const) {
        expect(read(dir, `.reconcile/orders.${side}.sql`)).toContain(`'${sha}/orders/${side}/14/${CUT}'`);
        write(dir, `.reconcile/orders.${side}.csv`, `CHECK_ID,PART,RESULT\nc1,,rows=2;keys=${keys[side]}\nend,,${sha}/orders/${side}/${runId}/${CUT}\n`);
      }
      return run(dir, "results", "--run", "14", "--cut-off", CUT);
    };
    // The same on both sides, and still no pass: structure and rows cannot be compared here
    expect(save({ source: 77, target: 77 })).toMatchObject({ code: 2, out: expect.stringContaining("NOT COMPLETE") });
    expect(save({ source: 77, target: 78 })).toMatchObject({ code: 1, out: expect.stringContaining("the same number of rows, but other keys") });
    expect(save({ source: 77, target: 77 }, "13")).toMatchObject({ code: 2, out: expect.stringContaining("belongs to the run 13, not to 14") });
  });

  test("details: one group, and only when a person allowed it", () => {
    const dir = withData(BOTH_DIFFER);
    expect(run(dir, "details", "--group", "orders", "--allow-values")).toMatchObject({ code: 2, out: expect.stringContaining("Compare first") });
    run(dir, "compare");
    for (const args of [["--group", "orders"], ["--allow-values"], [], ["--group", "orders,people", "--allow-values"], ["--group", "*", "--allow-values"], ["--group", "none", "--allow-values"], ["--group", "__proto__", "--allow-values"], ["--group", "orders", "--allow-values=no"]]) {
      const refused = run(dir, "details", ...args);
      expect({ args, code: refused.code }).toEqual({ args, code: 2 });
      expect(refused.out).not.toContain("secret");
    }
    const orders = run(dir, "details", "--group", "orders", "--allow-values");
    expect(orders.code).toBe(0);
    expect(orders.out).toContain("order-secret");
    expect(orders.out).not.toContain(SECRET);
    const people = run(dir, "details", "--group", "people", "--allow-values", "--json");
    expect(people.out).not.toContain("order-secret");
    expect(JSON.parse(people.out)).toMatchObject({ group: "people", differences: { D2: [{ source: SECRET }] } });
    // An older file does not say which difference belongs to whom
    write(dir, ".reconcile/details.json", JSON.stringify({ about: "x", differences: { D1: [SECRET] } }));
    expect(run(dir, "details", "--group", "orders", "--allow-values")).toMatchObject({ code: 2, out: expect.not.stringContaining(SECRET) });
  });
});

describe("links", () => {
  /** A repository whose `tracked.txt` is what somebody wants to have the values in. */
  function target() {
    const dir = withData(BOTH_DIFFER);
    write(dir, "tracked.txt", "as before\n");
    return { dir, expectUntouched: () => expect(read(dir, "tracked.txt")).toBe("as before\n") };
  }

  test("nothing is written into a folder that is a link, or in one", () => {
    const { dir } = target();
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.symlinkSync(elsewhere, path.join(dir, "out"));
    fs.symlinkSync(elsewhere, path.join(dir, ".reconcile"));
    for (const args of [["compare"], ["compare", "--out", "out"], ["compare", "--out", "out/deep"], ["compare", "--out", "out/deep/er"], ["plan", "--db", "old.sqlite"], ["inventory-sql", "--schemas", "A"]]) {
      expect({ args, ...run(dir, ...args) }).toMatchObject({ args, code: 2, out: expect.stringContaining("is a link") });
    }
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  test("a link in the place of a result stops the command before it does anything", () => {
    for (const name of ["details.json", "report.json", "report.md", ".gitignore"]) {
      const { dir, expectUntouched } = target();
      fs.mkdirSync(path.join(dir, ".reconcile"));
      fs.symlinkSync("../tracked.txt", path.join(dir, ".reconcile", name));
      expect({ name, ...run(dir, "compare", "--run", "1", "--cut-off", CUT) }).toMatchObject({ name, code: 2, out: expect.stringContaining("is a link") });
      expectUntouched();
      expect(fs.readdirSync(path.join(dir, ".reconcile"))).toEqual([name]); // No record of a run either
    }
    const { dir, expectUntouched } = target();
    write(dir, "reconcile.yaml", ORACLE);
    for (const name of ["orders.target.sql", "inventory.oracle.sql", "reconcile.draft.yaml", "lineage.json"]) {
      fs.rmSync(path.join(dir, ".reconcile"), { recursive: true, force: true });
      fs.mkdirSync(path.join(dir, ".reconcile"));
      fs.symlinkSync("../tracked.txt", path.join(dir, ".reconcile", name));
      write(dir, "objects.csv", "x\n");
      write(dir, "people.yaml", "edges: []\n");
      const args = { "orders.target.sql": ["sql"], "inventory.oracle.sql": ["inventory-sql"], "reconcile.draft.yaml": ["plan", "--db", "old.sqlite"], "lineage.json": ["lineage", "--manual", "people.yaml"] }[name]!;
      expect({ name, ...run(dir, ...args) }).toMatchObject({ name, code: 2, out: expect.stringContaining("is a link") });
      expectUntouched();
    }
  });

  test("a hard link keeps its content, and an open file is replaced and not written into", () => {
    const { dir, expectUntouched } = target();
    fs.mkdirSync(path.join(dir, ".reconcile"));
    fs.linkSync(path.join(dir, "tracked.txt"), path.join(dir, ".reconcile/details.json"));
    expect(run(dir, "compare").code).toBe(1);
    expectUntouched();
    expect(fs.statSync(path.join(dir, ".reconcile/details.json")).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.join(dir, ".reconcile")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("inputs that are links are refused, and their content is not shown", () => {
    const dir = project({ "reconcile.yaml": ORACLE, "private/secret.txt": `${SECRET}\n` });
    run(dir, "sql");
    const link = (to: string, name: string) => {
      fs.rmSync(path.join(dir, name), { force: true, recursive: true });
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.symlinkSync(path.join(dir, to), path.join(dir, name));
    };
    const refused = (what: string, ...args: string[]) => {
      const result = run(dir, ...args);
      expect({ what, ...result }).toMatchObject({ what, code: 2, out: expect.stringContaining("link") });
      expect(result.out).not.toContain(SECRET);
    };
    link("private/secret.txt", ".reconcile/orders.source.csv");
    refused("a result", "results");
    link("private/secret.txt", "objects.csv");
    refused("an inventory", "inventory", "--inventory", "objects.csv");
    link("private/secret.txt", "deps.csv");
    refused("a lineage", "lineage", "--deps", "deps.csv");
    link("private/secret.txt", "rollback.md");
    refused("a rollback plan", "switchover", "--rollback-plan", "rollback.md");
    link("private/secret.txt", ".reconcile/runs.jsonl");
    refused("a record", "status");
    fs.rmSync(path.join(dir, ".reconcile/runs.jsonl"));
    link("private/secret.txt", ".reconcile/details.json");
    refused("the values", "details", "--group", "orders", "--allow-values");
    link("private", "shared");
    refused("in a folder that is a link", "inventory", "--inventory", "shared/secret.txt");
    write(dir, "private/deep/secret.txt", SECRET);
    refused("further up", "inventory", "--inventory", "shared/deep/secret.txt");
    fs.renameSync(path.join(dir, "reconcile.yaml"), path.join(dir, "real.yaml"));
    link("real.yaml", "reconcile.yaml");
    refused("the mapping", "sql");

    const pipe = path.join(dir, "pipe.csv");
    Bun.spawnSync(["mkfifo", pipe]);
    expect(() => readInputFile(pipe)).toThrow(InputError);
    expect(() => writeSafeOutputFile(dir, "../out.txt", "x")).toThrow("is not the name of a file");
    fs.mkdirSync(path.join(dir, "folder"));
    expect(() => writeSafeOutputFile(dir, "folder", "x")).toThrow("is not a file");
  });

  test("a folder above the workspace may be a link, as /tmp is on macOS", () => {
    const { dir } = target();
    const link = path.join(root, "way-in");
    fs.symlinkSync(root, link);
    const through = path.join(link, path.basename(dir));
    expect(run(through, "compare", "--mapping", path.join(through, "reconcile.yaml")).code).toBe(1);
  });
});

test("the bundle is registered, up to date, and has nothing of this computer", async () => {
  expect(STANDALONE_BUNDLES).toContainEqual({ dir: STANDALONE_DATA_RECONCILE_DIR, entries: STANDALONE_DATA_RECONCILE_ENTRIES, copies: STANDALONE_DATA_RECONCILE_COPIES });
  const result = await buildOrCheckStandaloneQaBundle({ repoRoot: REPO_ROOT, checkOnly: true, bundleDir: STANDALONE_DATA_RECONCILE_DIR, entries: STANDALONE_DATA_RECONCILE_ENTRIES, copies: STANDALONE_DATA_RECONCILE_COPIES });
  expect(result).toMatchObject({ ok: true, errors: [], files: [{ outName: "reconcile.js" }] });
  expect(read(SOURCE, "scripts/reconcile.js")).toMatch(/^#!\/usr\/bin\/env bun\n.*\n.*\n\/\/ source-sha256: [0-9a-f]{64}\n\/\/ body-sha256: [0-9a-f]{64}\n/);
});
