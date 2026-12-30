import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderPreToolUseHook } from "../src/adapters/runtimes.ts";
import { isPrIndependentlyMerged, whyNotMerge } from "../src/factory/merge-policy.ts";
import { evaluateFactoryReconciliation } from "../src/factory/reconcile-gate.ts";
import { approveGate, persistContext, planNextFactoryAction } from "../src/factory/state-machine.ts";
import { acquireInitiativeWorktree, createTaskWorktree, mainCheckoutOf } from "../src/factory/worktree.ts";
import { commitCheckpoint } from "../src/goal/branch-head.ts";
import { loadProject } from "../src/loader.ts";
import { runReconcileCli } from "../src/reconcile/command.ts";
import { isPrivateReconcileFile } from "../src/reconcile/privacy.ts";
import { isExcludedPath, stageContainerWorkspace } from "../src/sandbox/workspace-stage.ts";
import type { PullRequestRecord } from "../src/types.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const SECRET = "p0-secret-val-991";
const CUT = "2026-03-01T00:00:00Z";
const tempDirs: string[] = [];

const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-p0-state-")));
const savedState = process.env.SDD_GLOBAL_STATE_DIR;
beforeAll(() => {
  process.env.SDD_GLOBAL_STATE_DIR = stateDir;
});
afterAll(() => {
  if (savedState === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = savedState;
  fs.rmSync(stateDir, { recursive: true, force: true });
});
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix = "sdd-step5-p0-"): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

const write = (dir: string, rel: string, content: string) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
};
const git = (dir: string, ...args: string[]) => {
  const res = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  return { ok: res.exitCode === 0, stdout: res.stdout.toString().trim(), stderr: res.stderr.toString().trim() };
};

const MAPPING = `version: "1.0.0"
source: {engine: sqlite, path: data/old.sqlite}
target: {engine: sqlite, path: data/new.sqlite}
groups:
  - name: orders
    tables:
      - {from: orders, to: orders, key: [id]}
`;

function makeDb(dir: string, file: string, statements: string): void {
  const full = path.join(dir, "data", file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.rmSync(full, { force: true });
  const db = new Database(full);
  db.exec(statements);
  db.close();
}

function seedDatabases(dir: string, targetMutate = ""): void {
  const base = `CREATE TABLE orders (id INTEGER, name TEXT); INSERT INTO orders VALUES (1, 'row1-${SECRET}'), (2, 'row2-${SECRET}'), (3, 'row3');`;
  makeDb(dir, "old.sqlite", base);
  makeDb(dir, "new.sqlite", targetMutate ? `${base} ${targetMutate};` : base);
  write(dir, "reconcile.yaml", MAPPING);
}

function initStarterAtPromotion(): string {
  const dir = createTempStarterRepo();
  tempDirs.push(dir);
  const cfgPath = path.join(dir, ".sdd/config.yaml");
  fs.writeFileSync(cfgPath, fs.readFileSync(cfgPath, "utf8").replace(/profile: "?\w+"?/, 'profile: "fast"'));
  const { context } = loadProject(dir);
  context.stage = { ...context.stage, current: "runtime_verify", status: "awaiting_gate" };
  context.gates.gate_6_promote = { mode: "auto", status: "pending", approvers: [] };
  context.discovery = { entities: [], risks: [], open_questions: [] };
  persistContext(dir, context);
  return dir;
}

describe("IMP-a81c3d7 Step 5 Astra High P0 closures", () => {
  test("P0 #1: moving one discrepancy from row 1 to row 2 changes evidenceSha and invalidates approval without leaking values", () => {
    const dir = initStarterAtPromotion();
    seedDatabases(dir, "UPDATE orders SET name = 'changed-1' WHERE id = 1");
    const first = evaluateFactoryReconciliation(dir)!;
    expect(first.exitCode).toBe(1);
    expect(JSON.stringify(first)).not.toContain(SECRET);
    expect(JSON.stringify(first)).not.toContain("changed-1");

    approveGate(dir, "gate_6_promote", "Ann");
    expect(planNextFactoryAction(loadProject(dir), 0, 2, { autonomous: true })).toEqual({ kind: "DONE" });

    // Move identical-count text discrepancy from row 1 to row 2
    seedDatabases(dir, "UPDATE orders SET name = 'changed-2' WHERE id = 2");
    const second = evaluateFactoryReconciliation(dir)!;
    expect(second.exitCode).toBe(1);
    expect(second.openPoints).toEqual(first.openPoints);
    expect(second.evidenceSha).not.toBe(first.evidenceSha);
    expect(JSON.stringify(second)).not.toContain(SECRET);
    expect(JSON.stringify(second)).not.toContain("changed-2");

    // Previous human approval must NO LONGER pass validation
    expect(planNextFactoryAction(loadProject(dir), 0, 2, { autonomous: true })).toMatchObject({
      kind: "PAUSE_FOR_GATE",
      gateId: "gate_6_promote",
    });
  });

  test("P0 #2: autonomous approval cannot inherit a previous human signature or approve open reconciliation results", () => {
    const dir = initStarterAtPromotion();
    seedDatabases(dir, "UPDATE orders SET name = 'changed-1' WHERE id = 1");
    approveGate(dir, "gate_6_promote", "Ann");

    // Evidence changes without any git commit / change_sha change
    seedDatabases(dir, "UPDATE orders SET name = 'changed-2' WHERE id = 2");
    expect(() => approveGate(dir, "gate_6_promote", "autonomous:factory")).toThrow(/cannot approve gate_6_promote/i);

    // Even when evidence becomes clean (exit 0) and artifact_sha changes, autonomous approval resets prior human actor
    seedDatabases(dir);
    const updated = approveGate(dir, "gate_6_promote", "autonomous:factory");
    const approvers = updated.gates.gate_6_promote?.approvers ?? [];
    expect(approvers.some((a) => a.actor === "Ann")).toBe(false);
    expect(approvers.every((a) => a.actor === "autonomous:factory")).toBe(true);
  });

  test("P0 #3: whyNotMerge refuses when tracked SQLite target DB in worktree differs from pinned candidate commit", () => {
    const dir = initStarterAtPromotion();
    git(dir, "init", "-q", "-b", "main");
    seedDatabases(dir);
    git(dir, "add", "-A");
    expect(git(dir, "commit", "-qm", "init").ok).toBe(true);

    // Create feature branch with a MISMATCHING tracked target database committed
    expect(git(dir, "checkout", "-qb", "sdd/fix-db").ok).toBe(true);
    seedDatabases(dir, "UPDATE orders SET name = 'bad-committed' WHERE id = 1");
    git(dir, "add", "data/new.sqlite");
    expect(git(dir, "commit", "-qm", "commit broken target db").ok).toBe(true);
    const candidateSha = git(dir, "rev-parse", "HEAD").stdout;

    // Switch base checkout back to main, create linked worktree for sdd/fix-db, and repair DB WITHOUT committing
    expect(git(dir, "checkout", "-q", "main").ok).toBe(true);
    const wt = tempDir("sdd-wt-db-");
    fs.rmSync(wt, { recursive: true, force: true });
    expect(git(dir, "worktree", "add", wt, "sdd/fix-db").ok).toBe(true);
    seedDatabases(wt); // Uncommitted fix in worktree only!

    const pr: PullRequestRecord = {
      id: "PR-1",
      initiative_id: loadProject(dir).context.initiative.id,
      title: "Fix DB",
      branch: "sdd/fix-db",
      base_branch: "main",
      provider: "local-git",
      status: "open",
      approvals: [],
      comments: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const refusal = whyNotMerge(dir, pr, { candidateRef: candidateSha });
    expect(refusal).not.toBeNull();
    expect(refusal).toContain("data/new.sqlite");
    expect(refusal).toContain("is not the one that would be merged");
  });

  test("P0 #4: direct merge from a linked worktree without callerRootDir finds the main checkout's authoritative ledger", () => {
    const dir = initStarterAtPromotion();
    git(dir, "init", "-q", "-b", "main");
    seedDatabases(dir);
    write(dir, ".gitignore", ".reconcile/\n");
    git(dir, "add", "-A");
    expect(git(dir, "commit", "-qm", "init").ok).toBe(true);

    // Main checkout records an uncompared load in .reconcile/runs.jsonl (git-ignored)
    const lines: string[] = [];
    expect(
      runReconcileCli(
        ["record-load", "--run", "1", "--mode", "full", "--group", "orders", "--table", "orders", "--started", "2026-03-01T10:00:00Z", "--finished", "2026-03-01T10:05:00Z", "--cut-off", CUT],
        (l) => lines.push(l),
        dir,
      ),
    ).toBe(0);

    // Create linked worktree with matching SQLite files and NO local .reconcile/
    const wt = tempDir("sdd-wt-ledger-");
    fs.rmSync(wt, { recursive: true, force: true });
    expect(git(dir, "worktree", "add", "-b", "sdd/work", wt, "main").ok).toBe(true);
    expect(fs.existsSync(path.join(wt, ".reconcile"))).toBe(false);
    expect(mainCheckoutOf(wt)).toBe(fs.realpathSync(dir));

    // Calling directly from worktree WITHOUT callerRootDir must still find the main checkout's ledger
    const evalRes = evaluateFactoryReconciliation(wt);
    expect(evalRes).toMatchObject({ exitCode: 2, state: "not-compared" });

    const pr: PullRequestRecord = {
      id: "PR-2",
      initiative_id: loadProject(wt).context.initiative.id,
      title: "Work",
      branch: "sdd/work",
      base_branch: "main",
      provider: "local-git",
      status: "open",
      approvals: [],
      comments: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    const refusal = whyNotMerge(wt, pr);
    expect(refusal).not.toBeNull();
    expect(refusal).toContain("data reconciliation is open");
  });

  test("P0 #5: a spoofed context.pull_request.status='merged' does not skip reconciliation without independent Git confirmation", () => {
    const dir = initStarterAtPromotion();
    git(dir, "init", "-q", "-b", "main");
    seedDatabases(dir, "UPDATE orders SET name = 'diff' WHERE id = 1");
    git(dir, "add", "-A");
    expect(git(dir, "commit", "-qm", "init").ok).toBe(true);

    const project = loadProject(dir);
    project.context.stage = { ...project.context.stage, current: "done", status: "completed" };
    project.context.pull_request = {
      id: "PR-fake",
      provider: "local-git",
      branch: "sdd/fake",
      base_branch: "main",
      status: "merged",
      merge_commit: "0000000000000000000000000000000000000000",
    };
    persistContext(dir, project.context);

    expect(isPrIndependentlyMerged(dir, project.context.pull_request)).toBe(false);
    expect(planNextFactoryAction(loadProject(dir), 0, 2, { autonomous: true })).toMatchObject({
      kind: "PAUSE_FOR_GATE",
      gateId: "gate_6_promote",
    });

    // Once a real commit IS an ancestor of main, independent check returns true
    const headSha = git(dir, "rev-parse", "HEAD").stdout;
    project.context.pull_request.merge_commit = headSha;
    persistContext(dir, project.context);
    expect(isPrIndependentlyMerged(dir, project.context.pull_request)).toBe(true);
    expect(planNextFactoryAction(loadProject(dir), 0, 2, { autonomous: true })).toEqual({ kind: "DONE" });
  });

  test("P0 #6: tracked private files are excluded from container Git history and rejected by agent worktree creation", async () => {
    const dir = initStarterAtPromotion();
    git(dir, "init", "-q", "-b", "main");
    write(dir, "src/app.ts", "export const ok = true;\n");
    write(dir, ".reconcile/details.json", JSON.stringify({ about: "Values of the data, at most 100", secret: SECRET }));
    git(dir, "add", "-f", "src/app.ts", ".reconcile/details.json");
    expect(git(dir, "commit", "-qm", "accidentally committed private details").ok).toBe(true);

    // 1. Container staging must NOT import raw Git tree containing .reconcile/details.json
    const staged = stageContainerWorkspace({ workDir: dir, readOnly: true });
    try {
      expect(fs.existsSync(path.join(staged.workDir, ".reconcile/details.json"))).toBe(false);
      const allGitObjects = git(staged.workDir, "rev-list", "--objects", "--all").stdout;
      expect(allGitObjects).not.toContain("details.json");
      const showAttempt = git(staged.workDir, "show", "HEAD:.reconcile/details.json");
      expect(showAttempt.ok).toBe(false);
    } finally {
      staged.cleanup();
    }

    // 2. Task and initiative worktrees refuse base commits with tracked private files
    expect(() => createTaskWorktree(dir, "run1", "T1", true)).toThrow(/tracked private reconciliation file/i);
    await expect(
      acquireInitiativeWorktree({
        rootDir: dir,
        initiativeId: "init-1",
        runId: "run-1",
        baseBranch: "main",
      }),
    ).rejects.toThrow(/tracked private reconciliation file/i);
  });

  test("P0 #7: coordinator commitCheckpoint excludes private outputs even without .gitignore", () => {
    const dir = tempDir("sdd-ckpt-");
    git(dir, "init", "-q", "-b", "goal/g1");
    write(dir, "README.md", "hello\n");
    git(dir, "add", "README.md");
    expect(git(dir, "commit", "-qm", "init").ok).toBe(true);

    write(dir, "src/ok.ts", "export const x = 1;\n");
    write(dir, "reports/data-validation/result.csv", `col,val\n1,${SECRET}\n`);
    write(dir, "custom-out/details.json", JSON.stringify({ about: "Values of the data, at most 100 for each difference.", secret: SECRET }));

    const sha = commitCheckpoint(dir, { stage: "implementation", message: "checkpoint", expectedBranch: "goal/g1" });
    expect(sha).toBeTruthy();
    const committedFiles = git(dir, "ls-tree", "-r", "--name-only", sha!).stdout.split("\n");
    expect(committedFiles).toContain("src/ok.ts");
    expect(committedFiles).not.toContain("reports/data-validation/result.csv");
    expect(committedFiles).not.toContain("custom-out/details.json");
  });

  test("P0 #8: no-Bun fallback blocks wildcards and directory searches over .reconcile while allowing safe summary files", () => {
    const dir = tempDir("sdd-nobun-");
    write(dir, ".reconcile/report.md", "# Report\n");
    write(dir, ".reconcile/report.json", "{}\n");
    write(dir, ".reconcile/details.json", JSON.stringify({ about: "Values of the data, at most 100", secret: SECRET }));
    write(dir, "alt/details.json", JSON.stringify({ about: "Values of the data, at most 100", secret: SECRET }));

    const hookPath = path.join(dir, ".claude/hooks/sdd-pre-tool-use.sh");
    fs.mkdirSync(path.dirname(hookPath), { recursive: true });
    fs.writeFileSync(hookPath, renderPreToolUseHook({ id: "claude-code" }, false), { mode: 0o755 });

    // Create a minimal bin dir WITHOUT bun
    const noBunBin = tempDir("sdd-bin-");
    for (const cmd of ["bash", "sh", "cat", "tr", "sed", "head", "tail", "grep", "sort", "dirname", "realpath", "readlink"]) {
      const which = Bun.spawnSync(["which", cmd]).stdout.toString().trim();
      if (which && fs.existsSync(which)) fs.symlinkSync(which, path.join(noBunBin, cmd));
    }

    const runNoBun = (payload: object) => {
      const proc = Bun.spawnSync([path.join(noBunBin, "bash"), hookPath], {
        cwd: dir,
        stdin: Buffer.from(JSON.stringify({ cwd: dir, ...payload })),
        stderr: "pipe",
        env: { PATH: noBunBin, HOME: os.homedir() },
      });
      return { code: proc.exitCode, stderr: proc.stderr.toString() };
    };

    // Must block wildcards, directory reads, and custom --out details.json
    expect(runNoBun({ tool_name: "Bash", tool_input: { command: "cat .reconcile/*" } }).code).toBe(2);
    expect(runNoBun({ tool_name: "Bash", tool_input: { command: "cat .reconcile/[d]etails.json" } }).code).toBe(2);
    expect(runNoBun({ tool_name: "Grep", tool_input: { path: ".reconcile", pattern: "secret" } }).code).toBe(2);
    expect(runNoBun({ tool_name: "Read", tool_input: { file_path: "alt/details.json" } }).code).toBe(2);

    // Must still allow safe summary reads
    expect(runNoBun({ tool_name: "Read", tool_input: { file_path: ".reconcile/report.md" } }).code).toBe(0);
    expect(runNoBun({ tool_name: "Read", tool_input: { file_path: ".reconcile/report.json" } }).code).toBe(0);
    expect(runNoBun({ tool_name: "Bash", tool_input: { command: "head -n 5 .reconcile/report.md && echo ok" } }).code).toBe(0);
  });

  test("P0 #9: symlinked SQLite database (or WAL sidecar) is rejected instead of falsely matching against source", () => {
    const dir = tempDir("sdd-sql-link-");
    seedDatabases(dir);
    fs.rmSync(path.join(dir, "data/new.sqlite"));
    fs.symlinkSync("old.sqlite", path.join(dir, "data/new.sqlite"));

    const lines: string[] = [];
    expect(runReconcileCli(["compare"], (l) => lines.push(l), dir)).toBe(2);
    expect(lines.join("\n")).toMatch(/is a link/i);

    const gateRes = evaluateFactoryReconciliation(dir)!;
    expect(gateRes.exitCode).toBe(2);
    expect(gateRes.state).toBe("error");
    expect(gateRes.openPoints[0]).toMatch(/is a link/i);

    // Symlinked WAL sidecar is also rejected
    seedDatabases(dir);
    write(dir, "outside.wal", "dummy");
    fs.symlinkSync(path.join(dir, "outside.wal"), path.join(dir, "data/new.sqlite-wal"));
    expect(evaluateFactoryReconciliation(dir)).toMatchObject({ exitCode: 2, state: "error" });
  });

  test("P0 #10: custom --out with non-excluding .gitignore is refused, and custom --out private files are excluded from staging", () => {
    const dir = tempDir("sdd-custom-out-");
    seedDatabases(dir, "UPDATE orders SET name = 'diff' WHERE id = 1");
    write(dir, "out/.gitignore", "*.log\n");

    const lines: string[] = [];
    const code = runReconcileCli(["compare", "--out", "out"], (l) => lines.push(l), dir);
    expect(code).toBe(2);
    expect(lines.join("\n")).toMatch(/does not ignore details\.json and \*\.csv/i);
    expect(fs.existsSync(path.join(dir, "out/details.json"))).toBe(false);

    // Even if private files already exist in a custom dir without .gitignore, privacy detectors & staging exclude them
    write(dir, "custom/details.json", JSON.stringify({ about: "Values of the data, at most 100 for each difference.", secret: SECRET }));
    write(dir, "custom/orders.source.csv", `CHECK_ID,PART,RESULT\nc1,,rows=1\nend,,abc123\n`);
    expect(isPrivateReconcileFile("custom/details.json", path.join(dir, "custom/details.json"))).toBe(true);
    expect(isPrivateReconcileFile("custom/orders.source.csv", path.join(dir, "custom/orders.source.csv"))).toBe(true);
    expect(isExcludedPath("custom/details.json", new Set(), new Set(), path.join(dir, "custom/details.json"))).toBe(true);
    expect(isExcludedPath("custom/orders.source.csv", new Set(), new Set(), path.join(dir, "custom/orders.source.csv"))).toBe(true);
  });
});
