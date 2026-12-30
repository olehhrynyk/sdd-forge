import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LocalGitVcsAdapter } from "../src/factory/vcs/index.ts";
import { whyNotMerge } from "../src/factory/merge-policy.ts";
import type { RunFactoryOptions } from "../src/factory/orchestrator.ts";
import { evaluateFactoryReconciliation, evaluateReconciliationAt, privateFolderFor } from "../src/factory/reconcile-gate.ts";
import { buildApprovalPackage, computeStageArtifactSha, reconcileFactoryStateOnStartup } from "../src/factory/reliability.ts";
import { approveGate, persistContext, planNextFactoryAction } from "../src/factory/state-machine.ts";
import { startFix } from "../src/fix.ts";
import { loadProject, resolveContextRelPath, resolveEffectiveGates, whyPersonMerges } from "../src/loader.ts";
import { runReconcileCli } from "../src/reconcile/command.ts";
import type { LoadedProject, SddGate } from "../src/types.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";
import { git, goodFix, makeRepo, read, removeTempDirs, run, tempDirs, write } from "./helpers/small-fix.ts";

/** In rows only. Wherever it shows up outside of `details.json`, a value got out. */
const SECRET = "ann-secret-4711";
const CUT = "2026-03-01T00:00:00Z";

// The values go to the folder of the person. Here to one of this test
const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-gate-state-")));
const savedState = process.env.SDD_GLOBAL_STATE_DIR;
beforeAll(() => {
  process.env.SDD_GLOBAL_STATE_DIR = state;
});
afterAll(() => {
  if (savedState === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = savedState;
  fs.rmSync(state, { recursive: true, force: true });
});
afterEach(removeTempDirs);

function tempDir(prefix = "sdd-gate-"): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

const MAPPING = `version: "1.0.0"
source: {engine: sqlite, path: data/old.sqlite}
target: {engine: sqlite, path: data/new.sqlite}
groups:
  - name: orders
    tables:
      - {from: orders, to: orders, key: [id]}
`;
const ORACLE = `version: "1.0.0"
source: {engine: oracle, schemas: [SALES]}
target: {engine: snowflake, database: MART}
groups:
  - name: orders
    tables:
      - {from: SALES.ORDERS, to: SALES.ORDERS, key: [ID]}
`;
function sql(dir: string, file: string, statements: string): void {
  fs.mkdirSync(path.join(dir, "data"), { recursive: true });
  const db = new Database(path.join(dir, "data", file));
  db.exec(statements);
  db.close();
}
/** Two databases that match, except for `change` in the target. */
function addData(dir: string, change = "", mapping = MAPPING): void {
  const rows = `CREATE TABLE orders (id INTEGER, name TEXT); INSERT INTO orders VALUES (1, '${SECRET}'), (2, 'bob-${SECRET}'), (3, 'eve');`;
  for (const file of ["old.sqlite", "new.sqlite"]) {
    fs.rmSync(path.join(dir, "data", file), { force: true });
    sql(dir, file, rows);
  }
  if (change) sql(dir, "new.sqlite", change);
  write(dir, "reconcile.yaml", mapping);
}
const DIFFERENT = `UPDATE orders SET name = 'x${SECRET}' WHERE id = 1`;
const cli = (dir: string, ...args: string[]) => {
  const lines: string[] = [];
  return { code: runReconcileCli(args, (line) => lines.push(line), dir), text: lines.join("\n") };
};
const recordLoad = (dir: string, ...args: string[]) => expect(cli(dir, "record-load", "--mode", "full", "--group", "orders", "--table", "orders", "--started", "2026-03-01T10:00:00Z", ...args).code).toBe(0);

describe("evaluateFactoryReconciliation", () => {
  test("does nothing at all without a reconcile.yaml", () => {
    const dir = tempDir();
    sql(dir, "old.sqlite", "CREATE TABLE a (id)");
    expect(evaluateFactoryReconciliation(dir)).toBeNull();
    expect(evaluateFactoryReconciliation(dir, { callerRootDir: tempDir() })).toBeNull();
    expect(fs.readdirSync(dir)).toEqual(["data"]);
  });

  test("0 when everything matches, 1 for differences, and the evidence says which", () => {
    const dir = tempDir();
    addData(dir);
    const matched = evaluateFactoryReconciliation(dir)!;
    expect(matched).toMatchObject({ exitCode: 0, state: "matched", openPoints: [], ledgerSha: null, mappingSha: expect.stringMatching(/^[0-9a-f]{16}$/), evidenceSha: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(evaluateFactoryReconciliation(dir)).toEqual(matched);

    addData(dir, DIFFERENT);
    const one = evaluateFactoryReconciliation(dir)!;
    expect(one).toMatchObject({ exitCode: 1, state: "different", openPoints: [expect.stringMatching(/^orders\.name: 1 row \[/)] });
    addData(dir, `${DIFFERENT}; DELETE FROM orders WHERE id = 3`);
    const two = evaluateFactoryReconciliation(dir)!;
    expect(two).toMatchObject({ exitCode: 1 });
    expect(new Set([matched.evidenceSha, one.evidenceSha, two.evidenceSha]).size).toBe(3);
    for (const result of [matched, one, two]) expect(JSON.stringify(result)).not.toContain(SECRET);

    // A table that the mapping does not mention
    addData(dir);
    sql(dir, "old.sqlite", "CREATE TABLE invoices (id)");
    expect(evaluateFactoryReconciliation(dir)).toMatchObject({ exitCode: 2, state: "not-compared", openPoints: ["invoices: not-compared"] });
  });

  test("the values go to a folder of the person, and never next to the project", () => {
    const [dir, caller, out] = [tempDir(), tempDir(), tempDir()];
    addData(dir, DIFFERENT);
    evaluateFactoryReconciliation(dir, { callerRootDir: caller, privateOutRoot: out });
    const file = path.join(out, ".reconcile/details.json");
    expect(fs.readFileSync(file, "utf8")).toContain(SECRET);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    for (const place of [dir, caller]) expect(fs.existsSync(path.join(place, ".reconcile"))).toBe(false);
    expect(Bun.spawnSync(["grep", "-rlI", SECRET, dir]).stdout.toString()).toBe("");

    // Where an agent works is no place for them, also when somebody asks for it or a link leads there
    fs.symlinkSync(dir, path.join(caller, "link"));
    for (const inside of [dir, path.join(dir, "deep"), caller, path.join(caller, "link/x")]) expect(privateFolderFor(dir, { callerRootDir: caller, privateOutRoot: inside })).toBeUndefined();
    expect(privateFolderFor(dir)!.startsWith(state)).toBe(true);
    sql(dir, "new.sqlite", "INSERT INTO orders VALUES (9, 'new')");
    expect(evaluateFactoryReconciliation(dir, { privateOutRoot: path.join(dir, "deep") })).toMatchObject({ exitCode: 1 });
    expect(fs.existsSync(path.join(dir, "deep"))).toBe(false);
  });

  test("a mapping or database that is wrong is an open point, without what is in it", () => {
    const dir = tempDir();
    const wrong = (what: string, problem: string) => {
      const result = evaluateFactoryReconciliation(dir);
      expect({ what, ...result }).toMatchObject({ what, exitCode: 2, state: "error", openPoints: [expect.stringContaining(problem)] });
      expect(JSON.stringify(result)).not.toContain(SECRET);
      return result!.evidenceSha;
    };
    addData(dir, "", `${MAPPING}${SECRET}: 1\n`);
    const first = wrong("an unknown field", "has a mistake");
    write(dir, "reconcile.yaml", `${MAPPING}${SECRET}: 2\n`);
    expect(wrong("another one", "has a mistake")).not.toBe(first);
    addData(dir);
    fs.rmSync(path.join(dir, "data/new.sqlite"));
    wrong("no database", "a database that the mapping names is not there");

    addData(dir);
    fs.renameSync(path.join(dir, "reconcile.yaml"), path.join(dir, "real.yaml"));
    fs.symlinkSync("real.yaml", path.join(dir, "reconcile.yaml"));
    wrong("a link", "is a link");
    fs.rmSync(path.join(dir, "real.yaml"));
    wrong("a link to nothing", "is a link");
  });

  test("compare and status have to agree: a load without a cut-off, or after the comparison, is never 0", () => {
    const dir = tempDir();
    addData(dir);
    recordLoad(dir, "--run", "1", "--finished", "2026-03-01T10:05:00Z", "--cut-off", CUT);
    expect(evaluateFactoryReconciliation(dir)).toMatchObject({ exitCode: 2, state: "not-compared" }); // Nobody has recorded a comparison
    expect(cli(dir, "compare", "--run", "1", "--cut-off", CUT).code).toBe(0);
    const fresh = evaluateFactoryReconciliation(dir)!;
    expect(fresh).toMatchObject({ exitCode: 0, state: "matched", ledgerSha: expect.stringMatching(/^[0-9a-f]{64}$/) });

    // The databases still match, and the record says that this proves nothing
    const record = read(dir, ".reconcile/runs.jsonl");
    recordLoad(dir, "--run", "2", "--started", "2026-03-01T10:06:00Z", "--finished", "2026-03-01T10:07:00Z", "--cut-off", CUT);
    expect(cli(dir, "compare", "--run", "2").code).toBe(0); // Without a cut-off
    expect(evaluateFactoryReconciliation(dir)).toMatchObject({ exitCode: 2, state: "not-compared", openPoints: [expect.stringContaining("Group orders: not-compared in the record of runs")] });
    write(dir, ".reconcile/runs.jsonl", record);
    recordLoad(dir, "--run", "3", "--started", "2026-03-01T10:06:00Z", "--cut-off", CUT);
    const outdated = evaluateFactoryReconciliation(dir)!;
    expect(outdated).toMatchObject({ exitCode: 2, state: "outdated", openPoints: ["orders -> orders: outdated in the record of runs"] });
    expect(outdated.evidenceSha).not.toBe(fresh.evidenceSha);
    write(dir, ".reconcile/runs.jsonl", `${record}not json ${SECRET}\n`);
    expect(evaluateFactoryReconciliation(dir)).toMatchObject({ exitCode: 2, state: "error", openPoints: [expect.stringContaining("the record of runs has a line that cannot be read")] });
  });

  test("an approval that is open again is open here too", () => {
    const rule = (atMost: string) => MAPPING.replace("key: [id]}", `key: [id], expected: [{id: words, column: name, pairs: [{from: eve, to: EVE}], at_most: ${atMost}, because: Upper case, approved_by: Ann}]}`);
    const dir = tempDir();
    addData(dir, "UPDATE orders SET name = 'EVE' WHERE id = 3", rule("50%"));
    recordLoad(dir, "--run", "1", "--finished", "2026-03-01T10:05:00Z", "--cut-off", CUT);
    expect(cli(dir, "compare", "--run", "1", "--cut-off", CUT).code).toBe(0);
    expect(evaluateFactoryReconciliation(dir)).toMatchObject({ exitCode: 0 });
    write(dir, "reconcile.yaml", rule("90%"));
    expect(evaluateFactoryReconciliation(dir)).toMatchObject({ exitCode: 2, state: "outdated", openPoints: expect.arrayContaining(["orders: an approval is open again"]) });
  });

  test("reads the person's record when the worktree has none, and writes neither", () => {
    const [caller, worktree] = [tempDir(), tempDir()];
    for (const dir of [caller, worktree]) addData(dir);
    recordLoad(caller, "--run", "1", "--cut-off", CUT);
    const record = read(caller, ".reconcile/runs.jsonl");
    expect(evaluateFactoryReconciliation(worktree)).toMatchObject({ exitCode: 0, ledgerSha: null });
    for (let i = 0; i < 3; i++) expect(evaluateFactoryReconciliation(worktree, { callerRootDir: caller })).toMatchObject({ exitCode: 2, ledgerSha: expect.any(String) });
    expect(read(caller, ".reconcile/runs.jsonl")).toBe(record);
    expect(fs.existsSync(path.join(worktree, ".reconcile"))).toBe(false);
    // Its own one comes first, and a link is no record
    fs.mkdirSync(path.join(worktree, ".reconcile"));
    fs.symlinkSync(path.join(caller, ".reconcile/runs.jsonl"), path.join(worktree, ".reconcile/runs.jsonl"));
    expect(evaluateFactoryReconciliation(worktree, { callerRootDir: caller })).toMatchObject({ exitCode: 2, state: "error" });
    fs.rmSync(path.join(worktree, ".reconcile/runs.jsonl"));
    recordLoad(worktree, "--run", "w", "--finished", "2026-03-01T10:05:00Z", "--cut-off", CUT);
    expect(cli(worktree, "compare", "--run", "w", "--cut-off", CUT).code).toBe(0);
    expect(evaluateFactoryReconciliation(worktree, { callerRootDir: caller })).toMatchObject({ exitCode: 0 });
  });

  test("Oracle and Snowflake are never matched, whatever the record says", () => {
    const dir = tempDir();
    write(dir, "reconcile.yaml", ORACLE);
    const open = "oracle to snowflake: structure and rows are not-compared";
    expect(evaluateFactoryReconciliation(dir)).toMatchObject({ exitCode: 2, state: "not-compared", ledgerSha: null, openPoints: [expect.stringContaining(open), expect.stringContaining("no record of runs")] });

    const { mappingSha } = evaluateFactoryReconciliation(dir)!;
    expect(cli(dir, "record-load", "--run", "1", "--mode", "full", "--group", "orders", "--table", "SALES.ORDERS", "--started", "2026-03-01T10:00:00Z", "--finished", "2026-03-01T10:05:00Z", "--cut-off", CUT)).toMatchObject({ code: 0 });
    // As somebody could write it by hand
    const table = (tableState: string) => ({ from: "SALES.ORDERS", to: "MART.SALES.ORDERS", table_sha: "0123456789abcdef", depth: "rows", state: tableState });
    const entry = (tableState: string) => JSON.stringify({ run: "1", kind: "compare", group: "orders", cut_off: CUT, started: "2026-03-01T11:00:00Z", finished: "2026-03-01T11:01:00Z", mapping: mappingSha, state: tableState, group_checks_state: "matched", tables: [table(tableState)], differences: tableState === "different" ? 1 : 0 });
    const loads = read(dir, ".reconcile/runs.jsonl");
    write(dir, ".reconcile/runs.jsonl", `${loads}${entry("matched")}\n`);
    expect(evaluateFactoryReconciliation(dir)).toMatchObject({ exitCode: 2, openPoints: expect.arrayContaining([expect.stringContaining(open)]) });
    write(dir, ".reconcile/runs.jsonl", `${loads}${entry("different")}\n`);
    expect(evaluateFactoryReconciliation(dir)).toMatchObject({ exitCode: 1, state: "different" });
  });
});

// ---------------------------------------------------------------------------------------------------------------------

/** A project at the end of stage 6, without Git and without a run. */
function atPromotion(profile = "fast"): string {
  const dir = createTempStarterRepo();
  tempDirs.push(dir);
  write(dir, ".sdd/config.yaml", read(dir, ".sdd/config.yaml").replace(/profile: "?\w+"?/, `profile: "${profile}"`));
  const { context } = loadProject(dir);
  context.stage = { ...context.stage, current: "runtime_verify", status: "awaiting_gate" };
  context.gates.gate_6_promote = { mode: "auto", status: "pending", approvers: [] };
  context.discovery = { entities: [], risks: [], open_questions: [] }; // Or the pack asks for a person
  persistContext(dir, context);
  return dir;
}
const change = (dir: string, how: (project: LoadedProject) => void): void => {
  const project = loadProject(dir);
  how(project);
  persistContext(dir, project.context);
};
const next = (dir: string) => planNextFactoryAction(loadProject(dir), 0, 2, { autonomous: true });

describe("the plan of the Factory", () => {
  test("without a reconcile.yaml, nothing changes", () => {
    const dir = atPromotion();
    expect(next(dir)).toEqual({ kind: "DONE" });
    expect(whyPersonMerges(loadProject(dir).context)).toEqual([]);
    const before = computeStageArtifactSha(dir, loadProject(dir), "gate_6_promote");
    expect(approveGate(dir, "gate_6_promote", "Ann").gates.gate_6_promote!.artifact_sha).toBe(before);
    change(dir, ({ context }) => void (context.gates.gate_6_promote!.artifact_sha = "of an earlier version"));
    // An approval of another version was never invalidated at the start, and still is not
    expect(reconcileFactoryStateOnStartup(dir, loadProject(dir)).invalidatedGates).toEqual([]);
    change(dir, ({ context }) => void (context.stage = { ...context.stage, current: "done", status: "completed" }));
    expect(next(dir)).toEqual({ kind: "DONE" });
  });

  test("a match passes, and anything else waits for a person in every state", () => {
    const dir = atPromotion();
    addData(dir);
    expect(next(dir)).toEqual({ kind: "DONE" });
    const open = [
      ["1", () => addData(dir, DIFFERENT), "orders.name: 1 row"],
      ["2, a table nobody mentions", () => (addData(dir), sql(dir, "old.sqlite", "CREATE TABLE invoices (id)")), "invoices: not-compared"],
      ["2, Oracle", () => write(dir, "reconcile.yaml", ORACLE), "oracle to snowflake"],
      ["2, a mistake", () => write(dir, "reconcile.yaml", "groups: 1\n"), "has a mistake"],
    ] as const;
    for (const [what, how, point] of open) {
      how();
      for (const stage of [{ current: "runtime_verify", status: "awaiting_gate" }, { current: "done", status: "completed" }, { current: "validation", status: "completed" }]) {
        change(dir, ({ context }) => {
          context.stage = { ...context.stage, ...stage };
          // An agent wrote that all is well
          context.checks.data_reconcile = { status: "pass", artifact_sha: "x" };
        });
        const action = next(dir);
        expect({ what, stage, action }).toMatchObject({ what, stage, action: { kind: "PAUSE_FOR_GATE", gateId: "gate_6_promote" } });
        expect(JSON.stringify(action)).toContain(point);
        expect(JSON.stringify(action)).not.toContain(SECRET);
      }
    }
  });

  test("whyPersonMerges makes the gate human in every profile", () => {
    const { config, context } = loadProject(atPromotion());
    context.checks.data_reconcile = { status: "fail", failures: ["orders: 3 rows [text]", ...Array.from({ length: 9 }, (_, i) => `t${i}: not-compared`)] };
    expect(whyPersonMerges(context)).toEqual([expect.stringMatching(/data does not match, or was not compared: orders: 3 rows \[text\]; .*; and 5 more$/)]);
    for (const profile of ["fast", "balanced", "strict"]) {
      expect(resolveEffectiveGates({ governance: { ...config.governance, profile: profile as typeof config.governance.profile } }, context, []).gate_6_promote!.mode).toBe("human");
    }
    context.checks.data_reconcile = { status: "pass", failures: [] };
    expect(whyPersonMerges(context)).toEqual([]);
  });

  test("an approval counts from a person only, for these points only", () => {
    const dir = atPromotion();
    addData(dir, DIFFERENT);
    const isOpen = () => next(dir).kind === "PAUSE_FOR_GATE";
    const setGate = (over: Partial<SddGate>) => change(dir, ({ context }) => void (context.gates.gate_6_promote = { ...context.gates.gate_6_promote!, ...over }));
    approveGate(dir, "gate_6_promote", "Ann");
    expect(isOpen()).toBe(false);
    const approved = loadProject(dir).context.gates.gate_6_promote!;
    for (const over of [
      { status: "skipped" },
      { status: "rejected" },
      { approvers: [] },
      { approvers: [{ role: "approver", actor: "autonomous:factory", status: "approved" }] },
      { approvers: [{ role: "approver", actor: "", status: "approved" }] },
      { artifact_sha: "0123456789abcdef" },
      { artifact_sha: null },
    ] as Array<Partial<SddGate>>) {
      setGate({ ...approved, ...over });
      expect({ over, open: isOpen() }).toEqual({ over, open: true });
    }
    setGate(approved);
    expect(isOpen()).toBe(false);

    // One more row is different now
    sql(dir, "new.sqlite", "DELETE FROM orders WHERE id = 3");
    expect(next(dir)).toMatchObject({ kind: "PAUSE_FOR_GATE", escalatedBy: expect.arrayContaining(["the change or its data is another one now than when it was approved"]) });
    const project = loadProject(dir);
    expect(reconcileFactoryStateOnStartup(dir, project).invalidatedGates).toEqual(["gate_6_promote"]);
    expect(project.context.gates.gate_6_promote).toMatchObject({ status: "pending", invalidated_reason: expect.stringContaining("drifted") });

    // Repaired: it matches, and the old approval was still about something else
    addData(dir);
    expect(isOpen()).toBe(true);
    approveGate(dir, "gate_6_promote", "Ann");
    expect(isOpen()).toBe(false);
    change(dir, ({ context }) => void (context.stage = { ...context.stage, current: "done", status: "completed" }));
    expect(next(dir)).toEqual({ kind: "DONE" });
    addData(dir, DIFFERENT);
    expect(isOpen()).toBe(true);
  });

  test("the approval package names the mapping, the check and every open point, and no value", () => {
    const dir = atPromotion();
    addData(dir, `${DIFFERENT}; DELETE FROM orders WHERE id = 3`);
    const result = evaluateFactoryReconciliation(dir)!;
    change(dir, ({ context }) => void (context.checks.data_reconcile = { status: "fail", result: result.summary, failures: result.openPoints, artifact_sha: result.evidenceSha }));
    const build = (gateId: string) => buildApprovalPackage(dir, loadProject(dir), { gateId, stage: "runtime_verify", escalatedBy: [], requiredApprovers: [] });
    const pkg = build("gate_6_promote");
    expect(pkg.artifacts[0]).toBe("reconcile.yaml");
    expect(pkg.checksAndVerdicts.join("\n")).toContain("Gatekeeper `data_reconcile`: **FAIL**");
    for (const point of result.openPoints) expect(pkg.caveats).toContain(`Data Reconciliation: ${point}`);
    expect(result.openPoints.length).toBeGreaterThan(1);
    expect(pkg.artifactSha).toBe(computeStageArtifactSha(dir, loadProject(dir), "gate_6_promote"));
    expect(JSON.stringify(pkg)).not.toContain(SECRET);
    expect(build("gate_5_review").caveats.join("\n")).not.toContain("Data Reconciliation");
  });
});

// ---------------------------------------------------------------------------------------------------------------------

const gateOf = (dir: string, id: string) => loadProject(dir, { initiativeId: id }).context.gates.gate_6_promote;
const isMerged = (dir: string) => git(dir, "show", "trunk:src/total.ts").includes("Math.round");
const worktreeOf = (dir: string) => /^worktree (.*sdd-init-.*)$/m.exec(git(dir, "worktree", "list", "--porcelain"))![1]!;
function commitAll(dir: string, message: string): void {
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", message);
}
function repoWithData(how = ""): string {
  const dir = makeRepo();
  addData(dir, how);
  commitAll(dir, "data");
  return dir;
}
/** Everything that Git has, and what the run left in both folders. */
function expectNoValues(dir: string): void {
  for (const place of [dir, ...(git(dir, "worktree", "list", "--porcelain").includes("sdd-init-") ? [worktreeOf(dir)] : [])]) {
    expect(Bun.spawnSync(["grep", "-rlI", "--exclude-dir=.git", SECRET, place]).stdout.toString()).toBe("");
  }
  expect(git(dir, "log", "--all", "-p", "--no-textconv")).not.toContain(SECRET);
}

describe("a run of the Factory", () => {
  const autopilot: Partial<RunFactoryOptions> = { autonomyRung: "full-autopilot" };

  test("merges by itself when the data matches, and says so in the audit trail", async () => {
    const dir = repoWithData();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const { result } = await run(dir, id, goodFix, autopilot);
    expect([result.status, isMerged(dir)]).toEqual(["DONE", true]);
    expect(result.timeline.filter((t) => t.action === "DATA_RECONCILE").map((t) => t.verdict)).toEqual(["PASS"]);
    expectNoValues(dir);
  }, 60_000);

  test("without a reconcile.yaml, no trace of it", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const { result } = await run(dir, id, goodFix, autopilot);
    expect([result.status, isMerged(dir)]).toEqual(["DONE", true]);
    expect(JSON.stringify(result)).not.toMatch(/data[-_ ]reconcile/i);
  }, 60_000);

  for (const [name, options] of [["full-autopilot", autopilot], ["draft", { autonomyRung: "draft" }]] as Array<[string, Partial<RunFactoryOptions>]>) {
    test(`a repair that breaks the data waits for a person with ${name}`, async () => {
      const dir = repoWithData();
      const { id } = startFix(dir, { what: "Totals drop half a cent" });
      const breakData = (cwd: string) => {
        goodFix(cwd);
        sql(cwd, "new.sqlite", DIFFERENT);
      };
      const { result } = await run(dir, id, breakData, options);
      expect(result).toMatchObject({ status: "PAUSED_AT_GATE", pausedGate: { gateId: "gate_6_promote" } });
      expect(result.pausedGate!.escalatedBy.join("\n")).toContain("orders.name: 1 row");
      const { context } = loadProject(dir, { initiativeId: id });
      expect(context.checks.data_reconcile).toMatchObject({ status: "fail", failures: [expect.stringContaining("orders.name: 1 row")], artifact_sha: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(read(dir, result.pausedGate!.approvalPackagePath!)).toContain("Data Reconciliation: orders.name: 1 row");
      expectNoValues(dir);

      // Past the Factory it does not work either
      expect(whyNotMerge(dir, result.pullRequest!)).toContain("orders.name: 1 row");
      expect(() => new LocalGitVcsAdapter({ base_branch: "trunk" }).mergePr({ rootDir: dir, pr: result.pullRequest!, actor: "Ann" })).toThrow("The data reconciliation is open");
      expect(isMerged(dir)).toBe(false);

      // Approved, and then the data changes on the branch
      approveGate(dir, "gate_6_promote", "Ann", "ok", id);
      expect(whyNotMerge(dir, result.pullRequest!)).toBeNull();
      sql(worktreeOf(dir), "new.sqlite", "DELETE FROM orders WHERE id = 3");
      commitAll(worktreeOf(dir), "more data drift");
      expect(whyNotMerge(dir, result.pullRequest!)).toContain("another one now than when it was approved");
      const again = (await run(dir, id, breakData, options)).result;
      expect(again.status).toBe("PAUSED_AT_GATE");
      expect(again.pausedGate!.escalatedBy.join("\n")).toContain("orders: 1 row");
      expect(gateOf(dir, id)).toMatchObject({ status: "pending" });
      expect(isMerged(dir)).toBe(false);

      approveGate(dir, "gate_6_promote", "Ann", "ok", id);
      expect((await run(dir, id, breakData, options)).result.status).toBe("DONE");
      expect(isMerged(dir)).toBe(true);
    }, 90_000);
  }

  test("a finished state, a skipped gate and an approval of the Factory do not get past it", async () => {
    const dir = repoWithData(DIFFERENT);
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const pr = (await run(dir, id, goodFix, autopilot)).result.pullRequest!;
    approveGate(dir, "gate_6_promote", "Ann", "ok", id);
    const approved = gateOf(dir, id)!;
    for (const over of [{ status: "skipped" }, { approvers: [{ role: "approver", actor: "autonomous:factory", status: "approved" }] }, { status: "rejected" }] as Array<Partial<SddGate>>) {
      const { context } = loadProject(dir, { initiativeId: id });
      context.gates.gate_6_promote = { ...approved, ...over };
      context.stage = { ...context.stage, current: "done", status: "completed" };
      context.checks.data_reconcile = { status: "pass", failures: [] };
      persistContext(dir, context, resolveContextRelPath(id));
      expect(whyNotMerge(dir, pr)).toContain("The data reconciliation is open");
      const { result } = await run(dir, id, goodFix, autopilot);
      expect({ over, status: result.status, merged: isMerged(dir) }).toEqual({ over, status: "PAUSED_AT_GATE", merged: false });
    }
  }, 120_000);

  test("the person's record of runs decides, although the worktree has none", async () => {
    const dir = repoWithData();
    recordLoad(dir, "--run", "1", "--cut-off", CUT);
    const record = read(dir, ".reconcile/runs.jsonl");
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const { result } = await run(dir, id, goodFix, autopilot);
    expect(result).toMatchObject({ status: "PAUSED_AT_GATE" });
    expect(result.pausedGate!.escalatedBy.join("\n")).toContain("in the record of runs");
    approveGate(dir, "gate_6_promote", "Ann", "ok", id);
    expect((await run(dir, id, goodFix, autopilot)).result.status).toBe("DONE");
    expect(isMerged(dir)).toBe(true);
    expect(read(dir, ".reconcile/runs.jsonl")).toBe(record);
  }, 90_000);

  test("a change cannot take the mapping away", async () => {
    const dir = repoWithData();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const { result } = await run(dir, id, (cwd) => (goodFix(cwd), fs.rmSync(path.join(cwd, "reconcile.yaml"))), { ...autopilot, enforceDiffScope: false });
    expect(result).toMatchObject({ status: "PAUSED_AT_GATE" });
    expect(result.pausedGate!.escalatedBy.join("\n")).toContain("Deleted the mapping of the data reconciliation");
  }, 60_000);
});

describe("whyNotMerge", () => {
  /** A branch with a change that is checked out nowhere. */
  function branch(onMain: (dir: string) => void, onBranch: (dir: string) => void) {
    const dir = createTempStarterRepo();
    tempDirs.push(dir);
    write(dir, "src/a.ts", "export const a = 1;\n");
    onMain(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.name", "T");
    git(dir, "config", "user.email", "t@example.com");
    commitAll(dir, "init");
    const vcs = new LocalGitVcsAdapter({ provider: "local-git", base_branch: "main" });
    const pr = vcs.ensureChangePr({ rootDir: dir, initiativeId: loadProject(dir).context.initiative.id, title: "x" })!;
    write(dir, "src/a.ts", "export const a = 2;\n");
    onBranch(dir);
    commitAll(dir, "change");
    git(dir, "checkout", "-q", "main");
    return { dir, pr };
  }

  test("without a reconcile.yaml, an ordinary change is as free as before", () => {
    const { dir, pr } = branch(() => {}, () => {});
    expect(whyNotMerge(dir, pr)).toBeNull();
  });

  test("looks at the branch, and at what is committed there", () => {
    const matching = branch(() => {}, (dir) => addData(dir));
    expect(fs.existsSync(path.join(matching.dir, "reconcile.yaml"))).toBe(false);
    expect(whyNotMerge(matching.dir, matching.pr)).toBeNull();
    const broken = branch((dir) => addData(dir), (dir) => addData(dir, DIFFERENT));
    expect(evaluateFactoryReconciliation(broken.dir)).toMatchObject({ exitCode: 0 });
    expect(evaluateReconciliationAt(broken.dir, `refs/heads/${broken.pr.branch}`)).toMatchObject({ exitCode: 1 });
    const refused = whyNotMerge(broken.dir, broken.pr)!;
    expect(refused).toMatch(/The data reconciliation is open \(different: .*orders\.name: 1 row/);
    expect(refused).toContain("nobody has approved it yet");
    expect(refused).not.toContain(SECRET);

    // The folder says something else than the commit
    git(broken.dir, "checkout", "-q", broken.pr.branch);
    write(broken.dir, "reconcile.yaml", `${MAPPING}out_of_scope: [{object: orders.name, because: x, approved_by: Ann}]\n`);
    expect(whyNotMerge(broken.dir, broken.pr)).toContain("is not the one that would be merged");
  });

  test("a database that Git does not have cannot be compared for a branch that is checked out nowhere", () => {
    const { dir, pr } = branch((d) => (addData(d), write(d, ".gitignore", "data/\n")), () => {});
    expect(whyNotMerge(dir, pr)).toContain("a database that the mapping names is not there");
    git(dir, "checkout", "-q", pr.branch);
    expect(whyNotMerge(dir, pr)).toBeNull();
    // The merge checks out the base branch in this very folder
    expect(new LocalGitVcsAdapter({ base_branch: "main" }).mergePr({ rootDir: dir, pr, actor: "Ann" }).status).toBe("merged");
  });

  test("a reconcile.yaml that only the person's checkout has counts too", () => {
    const { dir, pr } = branch(() => {}, () => {});
    write(dir, "reconcile.yaml", ORACLE);
    expect(whyNotMerge(dir, pr)).toContain("oracle to snowflake: structure and rows are not-compared");
  });
});

test("the skill of the Factory says the same, and keeps its six checks", () => {
  const skill = fs.readFileSync(path.join(REPO_ROOT, "skills/packs/data-engineering/skills/sdd-reconcile/SKILL.md"), "utf8");
  expect(skill).toContain("disable-model-invocation: true");
  for (const check of ["Row Counts & Completeness", "Duplicate Grain / Primary Keys", "PII Leak Scan in Output", "Data Quality Assertions", "SLA Conformance", "Volume Anomaly Detection"]) expect(skill).toContain(`**${check}**`);
  for (const text of [".reconcile/details.json", ".reconcile/*.csv", "reports/data-validation/", ".reconcile/report.md", ".reconcile/report.json", "Gate 6"]) expect(skill).toContain(text);
  expect(skill).not.toContain("summary.json");
});
