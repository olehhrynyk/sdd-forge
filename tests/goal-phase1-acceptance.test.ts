import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import { approveGoalGate, getGoalStatus, runGoal } from "../src/goal/coordinator.ts";
import { initGoalScaffold, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { GoalStore } from "../src/goal/store.ts";
import { initInitiative, loadProject } from "../src/loader.ts";
import { runReconcileCli } from "../src/reconcile/command.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function runGit(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

function initRepo(dir: string): string {
  runGit(["init", "-b", "main"], dir);
  runGit(["config", "user.name", "Test User"], dir);
  runGit(["config", "user.email", "test@local"], dir);
  runGit(["add", "-A"], dir);
  runGit(["commit", "-m", "initial commit"], dir);
  return runGit(["rev-parse", "HEAD"], dir);
}

function setupGoalProduct(goalId: string, opts?: { maxCostUsd?: number; maxTaskRepairs?: number; checkerPass?: boolean }) {
  const dir = createTempStarterRepo(`sdd-goal-e2e-${goalId}-`);
  tempDirs.push(dir);
  const globalState = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-goal-global-"));
  tempDirs.push(globalState);

  // Create source + pinned independent checker
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "checkers"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/feature.ts"), "export const answer = () => 0;\n", "utf8");
  fs.writeFileSync(
    path.join(dir, "checkers/check-feature.ts"),
    `import fs from "node:fs";
import { answer } from "../src/feature.ts";
const ok = answer() === 42;
fs.writeFileSync("out-report.json", JSON.stringify({
  executed: 1,
  passed: ok ? 1 : 0,
  failed: ok ? 0 : 1,
  skipped: 0,
  executedIds: ["feature.answer"],
  failedIds: ok ? [] : ["feature.answer"],
  skippedIds: [],
}));
process.exit(ok ? 0 : 1);
`,
    "utf8",
  );

  // Pre-seed initiative at Stage 4 implementation so Factory runs wave -> pre-merge review -> Stage 5 -> Gate 6 cleanly
  const initId = `goal-${goalId}`;
  initInitiative(dir, { id: initId, title: `Goal ${goalId}` });
  const proj = loadProject(dir, { initiativeId: initId });
  proj.context.stage.current = "implementation";
  proj.context.stage.status = "in_progress";
  proj.context.gates.gate_1_discovery = { mode: "auto", status: "approved" };
  proj.context.gates.gate_2_requirements = { mode: "auto", status: "approved" };
  proj.context.gates.gate_3_spec = { mode: "auto", status: "approved" };
  proj.context.gates.gate_4_plan = { mode: "auto", status: "approved" };
  proj.context.gates.gate_5_review = { mode: "auto", status: "pending" };
  proj.context.gates.gate_6_promote = { mode: "human", status: "pending" };
  proj.context.checks.explainer = { status: "pass", ran_at: new Date().toISOString() };
  proj.context.checks.interviewer = { status: "pass", ran_at: new Date().toISOString() };
  proj.context.checks.spec = { status: "pass", ran_at: new Date().toISOString() };
  proj.context.checks.planner = { status: "pass", ran_at: new Date().toISOString() };
  proj.context.tasks = [
    {
      id: "T-01",
      title: "Return 42 from answer()",
      slice_type: "vertical_slice",
      seam: "feature",
      status: "ready",
      blocked_by: [],
      output_paths: ["src/feature.ts"],
      acceptance_criteria: ["answer() returns 42"],
      spec_refs: ["REQ-01"],
    },
  ];
  persistContext(dir, proj.context, proj.contextPath);

  initRepo(dir);
  const pinned = pinCheckerBlobs(dir, ["checkers/check-feature.ts"]);

  initGoalScaffold(dir, {
    id: goalId,
    title: "Return 42",
    goal: "Update src/feature.ts so answer() returns 42",
    maxCostUsd: opts?.maxCostUsd,
    outcomes: [
      {
        id: "OUT-1",
        description: "answer() returns 42",
        verification_kind: "test",
        min_tests_executed: 1,
      },
    ],
  });
  if (opts?.maxTaskRepairs !== undefined) {
    const specPath = path.join(dir, ".sdd", "goals", goalId, "goal.yaml");
    const raw = fs.readFileSync(specPath, "utf8").replace(/max_task_repairs:\s*\d+/, `max_task_repairs: ${opts.maxTaskRepairs}`);
    fs.writeFileSync(specPath, raw, "utf8");
  }
  saveVerificationPlan(dir, goalId, [
    {
      outcome_id: "OUT-1",
      verification_kind: "test",
      argv: [process.execPath, "checkers/check-feature.ts"],
      test_ids: ["feature.answer"],
      reporter: { kind: "json-summary", output_path: "out-report.json" },
      pinned_checkers: pinned,
      min_tests_executed: 1,
      human_approved: true,
      approved_by: "human-test",
    },
  ]);

  runGit(["add", "-A"], dir);
  runGit(["commit", "-m", "add goal spec and verification plan"], dir);

  return { dir, globalState, projectId: proj.config.project.id };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Goal Phase 1 End-to-End Acceptance Suite", () => {
  test("1. End-to-end happy path: pre-merge review -> frozen candidate -> independent proof -> VERIFIED -> SQLite approve -> HANDED_OFF (with Tree-SHA cache reuse)", async () => {
    const { dir, globalState } = setupGoalProduct("happy-42");
    const prevGlobal = process.env.SDD_GLOBAL_STATE_DIR;
    process.env.SDD_GLOBAL_STATE_DIR = globalState;

    try {
      const seenRoles: string[] = [];
      const mockHandler = (brief: WorkerBrief): WorkerResult => {
        seenRoles.push(brief.role);
        if (brief.role === "implementer") {
          fs.writeFileSync(path.join(brief.cwd, "src/feature.ts"), "export const answer = () => 42;\n", "utf8");
          return { ok: true, summary: "Implemented answer() => 42", durationMs: 5 };
        }
        if (brief.role === "code_reviewer" || brief.role === "reviewer_standards" || brief.role === "reviewer_spec") {
          return { ok: true, summary: "PASS", durationMs: 2, issues: [] };
        }
        return { ok: true, summary: "PASS", durationMs: 2 };
      };

      // Run 1: reaches VERIFIED (waiting for human SQLite approval on frozen candidateSha)
      const res1 = await runGoal({ rootDir: dir, goalId: "happy-42", driverId: "mock", mockHandler });
      expect(res1.run.status).toBe("VERIFIED");
      expect(res1.run.candidateSha).toBeTruthy();
      expect(res1.proofs).toHaveLength(1);
      expect(res1.proofs[0].verdict).toBe("PASS");
      expect(res1.proofs[0].reusedFromCache).toBe(false);
      expect(seenRoles).toContain("code_reviewer");

      // Record authoritative human approval in SQLite bound to frozen candidateSha (zero post-freeze commits!)
      const approval = approveGoalGate({
        rootDir: dir,
        goalId: "happy-42",
        gateId: "gate_6_promote",
        actor: "oleh-lead",
        notes: "Looks good",
      });
      expect(approval.candidateSha).toBe(res1.run.candidateSha ?? "");

      // Run 2 (resume): reuses Tree-SHA proof cache at $0.00 and transitions VERIFIED -> HANDED_OFF!
      const res2 = await runGoal({ rootDir: dir, goalId: "happy-42", driverId: "mock", mockHandler });
      expect(res2.run.status).toBe("HANDED_OFF");
      expect(res2.run.candidateSha).toBe(res1.run.candidateSha);
      expect(res2.proofs[0].reusedFromCache).toBe(true);

      const status = getGoalStatus(dir, "happy-42");
      expect(status.run?.status).toBe("HANDED_OFF");
      expect(status.approvals).toHaveLength(1);
    } finally {
      if (prevGlobal === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
      else process.env.SDD_GLOBAL_STATE_DIR = prevGlobal;
    }
  }, 45_000);

  test("1b. With a reconcile.yaml, no option skips the approval of data that does not match, and it is about exactly that result", async () => {
    const { dir, globalState } = setupGoalProduct("open-data");
    const prevGlobal = process.env.SDD_GLOBAL_STATE_DIR;
    process.env.SDD_GLOBAL_STATE_DIR = globalState;
    const goal = { rootDir: dir, goalId: "open-data" };
    try {
      for (const [file, name] of [["old.sqlite", "ann-secret"], ["new.sqlite", "bob-secret"]]) {
        const db = new Database(path.join(dir, file));
        db.exec(`CREATE TABLE orders (id INTEGER, name TEXT); INSERT INTO orders VALUES (1, '${name}')`);
        db.close();
      }
      fs.writeFileSync(path.join(dir, "reconcile.yaml"), 'version: "1.0.0"\nsource: {engine: sqlite, path: old.sqlite}\ntarget: {engine: sqlite, path: new.sqlite}\ngroups: [{name: orders, tables: [{from: orders, to: orders, key: [id]}]}]\n');
      runGit(["add", "-A"], dir);
      runGit(["commit", "-m", "data"], dir);
      const mockHandler = (brief: WorkerBrief): WorkerResult => {
        if (brief.role === "implementer") fs.writeFileSync(path.join(brief.cwd, "src/feature.ts"), "export const answer = () => 42;\n", "utf8");
        return { ok: true, summary: "PASS", durationMs: 2, issues: [] };
      };
      const run = async () => (await runGoal({ ...goal, driverId: "mock", mockHandler, requireHumanHandoff: false })).run;
      const first = await run();
      expect(first.problemDetail ?? "").not.toContain("secret");
      expect(first).toMatchObject({ status: "VERIFIED", problemDetail: expect.stringContaining("The data reconciliation is open (different: 1 table in 1 group, 1 open point, no record of runs): orders.name: 1 row") });

      approveGoalGate({ ...goal, gateId: "gate_6_promote", actor: "oleh-lead" });
      // Somebody records a load, so what was approved is not what is known now
      expect(runReconcileCli(["record-load", "--run", "1", "--mode", "full", "--group", "orders", "--table", "orders", "--started", "2026-03-01T10:00:00Z"], () => {}, dir)).toBe(0);
      expect(await run()).toMatchObject({ status: "VERIFIED", problemDetail: expect.stringContaining("in the record of runs") });
      approveGoalGate({ ...goal, gateId: "gate_6_promote", actor: "oleh-lead" });
      expect((await run()).status).toBe("HANDED_OFF");
    } finally {
      if (prevGlobal === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
      else process.env.SDD_GLOBAL_STATE_DIR = prevGlobal;
    }
  }, 45_000);

  test("2. Factory DONE cannot reach VERIFIED when required outcome fails (even if implementer & reviewers say PASS)", async () => {
    const { dir, globalState } = setupGoalProduct("fail-outcome");
    const prevGlobal = process.env.SDD_GLOBAL_STATE_DIR;
    process.env.SDD_GLOBAL_STATE_DIR = globalState;

    try {
      const mockHandler = (brief: WorkerBrief): WorkerResult => {
        if (brief.role === "implementer") {
          // Wrong value: returns 41 instead of 42!
          fs.writeFileSync(path.join(brief.cwd, "src/feature.ts"), "export const answer = () => 41;\n", "utf8");
          return { ok: true, summary: "Implemented answer() => 41", durationMs: 5 };
        }
        return { ok: true, summary: "PASS", durationMs: 2, issues: [] };
      };

      const res = await runGoal({ rootDir: dir, goalId: "fail-outcome", driverId: "mock", mockHandler });
      expect(res.run.status).toBe("WAITING_FOR_HUMAN");
      expect(["outcome-failed", "repair-gave-up"]).toContain(res.run.problemCode ?? "");
      expect(res.proofs[0].verdict).toBe("FAIL");
      // Premature promotion approval on a failed/non-VERIFIED candidate MUST be refused (Finding #2)
      expect(() =>
        approveGoalGate({ rootDir: dir, goalId: "fail-outcome", gateId: "gate_6_promote", actor: "oleh-lead" }),
      ).toThrow(/must be 'VERIFIED'/);
    } finally {
      if (prevGlobal === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
      else process.env.SDD_GLOBAL_STATE_DIR = prevGlobal;
    }
  }, 45_000);

  test("3. Base branch moving after verification blocks HANDED_OFF (stale baseSha check)", async () => {
    const { dir, globalState } = setupGoalProduct("stale-base");
    const prevGlobal = process.env.SDD_GLOBAL_STATE_DIR;
    process.env.SDD_GLOBAL_STATE_DIR = globalState;

    try {
      const mockHandler = (brief: WorkerBrief): WorkerResult => {
        if (brief.role === "implementer") {
          fs.writeFileSync(path.join(brief.cwd, "src/feature.ts"), "export const answer = () => 42;\n", "utf8");
          return { ok: true, summary: "Implemented 42", durationMs: 5 };
        }
        return { ok: true, summary: "PASS", durationMs: 2, issues: [] };
      };

      const res1 = await runGoal({ rootDir: dir, goalId: "stale-base", driverId: "mock", mockHandler });
      expect(res1.run.status).toBe("VERIFIED");

      approveGoalGate({ rootDir: dir, goalId: "stale-base", gateId: "gate_6_promote", actor: "oleh-lead" });

      // Advance main branch while waiting for handoff
      fs.writeFileSync(path.join(dir, "UPSTREAM_CHANGE.md"), "new upstream commit\n", "utf8");
      runGit(["add", "UPSTREAM_CHANGE.md"], dir);
      runGit(["commit", "-m", "upstream main moved"], dir);

      const res2 = await runGoal({ rootDir: dir, goalId: "stale-base", driverId: "mock", mockHandler });
      expect(res2.run.status).toBe("WAITING_FOR_HUMAN");
      expect(res2.run.problemCode).toBe("merge-refused");
      expect(res2.run.problemDetail).toContain("Base branch 'main' moved");
    } finally {
      if (prevGlobal === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
      else process.env.SDD_GLOBAL_STATE_DIR = prevGlobal;
    }
  }, 45_000);

  test("4. Crash-and-resume: interrupted paid_llm effect charges full reservation, enforces budget, and quarantines dirty coordinator worktree files", async () => {
    const { dir, globalState, projectId } = setupGoalProduct("crash-resume", { maxCostUsd: 5.0 });
    const prevGlobal = process.env.SDD_GLOBAL_STATE_DIR;
    process.env.SDD_GLOBAL_STATE_DIR = globalState;

    try {
      // Simulate a previous crashed process that left a pending $5.00 paid_llm effect + dirty files in its goal worktree
      const store = new GoalStore(dir, projectId, "crash-resume");
      const baseSha = runGit(["rev-parse", "HEAD"], dir);
      const crashedWt = path.join(globalState, "worktrees", "crash-resume-wt");
      const crashedBranch = "goal/crash-resume/crashed";
      fs.mkdirSync(path.dirname(crashedWt), { recursive: true });
      runGit(["worktree", "add", "-b", crashedBranch, crashedWt, baseSha], dir);
      fs.writeFileSync(path.join(crashedWt, "WIP_CRASH.txt"), "partial interrupted write\n", "utf8");

      store.upsertRun({
        goalId: "crash-resume",
        runId: "goal-crash-resume-run1",
        specSha: "pending",
        verificationPlanSha: "pending",
        planRevision: 1,
        baseBranch: "main",
        baseSha,
        candidateSha: null,
        candidateTreeSha: null,
        verifiedBaseSha: null,
        initiativeId: "goal-crash-resume",
        worktreeDir: crashedWt,
        branchName: crashedBranch,
        status: "EXECUTING",
        repairsUsed: 1,
        baseRefreshesUsed: 0,
        spentUsd: 0,
        limitUsd: 5.0,
        problemCode: null,
        problemDetail: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      store.recordEffectIntent({
        effectId: "eff-crashed-1",
        runId: "goal-crash-resume-run1",
        planRevision: 1,
        groupId: "default",
        stepId: "implementation:T-01",
        attempt: 1,
        inputDigest: "abc",
        effectClass: "paid_llm",
        reservedUsd: 5.0,
      });
      store.close();

      // Resume: interrupted $5.00 call is charged -> BUDGET_EXCEEDED without repeating any paid call,
      // repairsUsed=1 is preserved, and dirty worktree files are quarantined & reset cleanly!
      let callsMade = 0;
      const res = await runGoal({
        rootDir: dir,
        goalId: "crash-resume",
        driverId: "mock",
        mockHandler: () => {
          callsMade++;
          return { ok: true, summary: "should not run", durationMs: 1 };
        },
      });
      expect(callsMade).toBe(0);
      expect(res.abandonedPaidEffects).toBe(1);
      expect(res.run.status).toBe("BUDGET_EXCEEDED");
      expect(res.run.problemCode).toBe("budget");
      expect(res.run.spentUsd).toBe(5.0);
      expect(res.run.repairsUsed).toBe(1);
      expect(res.quarantinedPatchPath).toBeTruthy();
      expect(fs.existsSync(res.quarantinedPatchPath!)).toBe(true);
      expect(fs.existsSync(path.join(crashedWt, "WIP_CRASH.txt"))).toBe(false);
    } finally {
      if (prevGlobal === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
      else process.env.SDD_GLOBAL_STATE_DIR = prevGlobal;
    }
  });

  test("5. Cross-vendor review policy blocks same-vendor worker/reviewer before spending tokens", async () => {
    const { dir, globalState } = setupGoalProduct("vendor-enforce");
    const prevGlobal = process.env.SDD_GLOBAL_STATE_DIR;
    process.env.SDD_GLOBAL_STATE_DIR = globalState;

    try {
      const res = await runGoal({
        rootDir: dir,
        goalId: "vendor-enforce",
        driverId: "claude-cli",
        roleDrivers: { implementer: "claude-cli", code_reviewer: "claude-cli" },
        model: { roles: { implementer: "claude-sonnet-5-6", code_reviewer: "claude-opus-5-6" } },
      });
      expect(res.run.status).toBe("PAUSED_VENDOR_LIMIT");
      expect(res.run.problemCode).toBe("vendor-limit");
      expect(res.run.problemDetail).toContain("same vendor 'anthropic'");
    } finally {
      if (prevGlobal === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
      else process.env.SDD_GLOBAL_STATE_DIR = prevGlobal;
    }
  });

  test("6. CLI 'sdd goal' enforces refuseAgent when SDD_FACTORY_ROLE is set", () => {
    const { dir } = setupGoalProduct("cli-guard");
    const cliPath = path.resolve(import.meta.dir, "../src/cli.ts");
    const proc = Bun.spawnSync(
      [process.execPath, cliPath, "goal", "approve", "--id", "cli-guard", "--gate", "gate_6_promote", "--actor", "agent", "--root", dir],
      {
        cwd: dir,
        env: { ...process.env, SDD_FACTORY_ROLE: "implementer" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(proc.exitCode).toBe(1);
    expect(new TextDecoder().decode(proc.stderr)).toContain("Not available to you");
  });

  test("7. REPAIR_PENDING loop fixes a failed outcome within max_task_repairs=1 without double-charging, and a new commit on the goal branch invalidates prior approval (Findings #1, #2, #15)", async () => {
    const { dir, globalState } = setupGoalProduct("repair-loop", { maxTaskRepairs: 1 });
    const prevGlobal = process.env.SDD_GLOBAL_STATE_DIR;
    process.env.SDD_GLOBAL_STATE_DIR = globalState;

    try {
      let implCalls = 0;
      const mockHandler = (brief: WorkerBrief): WorkerResult => {
        if (brief.role === "implementer") {
          implCalls++;
          // First attempt writes wrong value (41); REPAIR_PENDING fix cycle writes 42!
          const val = implCalls === 1 ? 41 : 42;
          fs.writeFileSync(path.join(brief.cwd, "src/feature.ts"), `export const answer = () => ${val};\n`, "utf8");
          return { ok: true, summary: `Wrote ${val}`, durationMs: 5 };
        }
        return { ok: true, summary: "PASS", durationMs: 2, issues: [] };
      };

      const res1 = await runGoal({ rootDir: dir, goalId: "repair-loop", driverId: "mock", mockHandler });
      expect(res1.run.status).toBe("VERIFIED");
      // Strictly 1 repair charged (NOT double-charged by both coordinator and Factory!)
      expect(res1.run.repairsUsed).toBe(1);
      expect(res1.proofs[0].verdict).toBe("PASS");

      // Approve verified candidate
      approveGoalGate({ rootDir: dir, goalId: "repair-loop", gateId: "gate_6_promote", actor: "oleh-lead" });

      // Now add a rogue commit onto the goal branch worktree -> prior approval MUST NOT hand off stale candidate (Finding #1)
      fs.writeFileSync(path.join(res1.run.worktreeDir!, "src/feature.ts"), "export const answer = () => 42; // extra commit\n", "utf8");
      runGit(["add", "src/feature.ts"], res1.run.worktreeDir!);
      runGit(["commit", "-m", "extra commit after approval"], res1.run.worktreeDir!);

      const res2 = await runGoal({ rootDir: dir, goalId: "repair-loop", driverId: "mock", mockHandler });
      expect(res2.run.status).toBe("VERIFIED"); // Re-verified on new HEAD, NOT HANDED_OFF with stale approval!
      expect(res2.run.candidateSha).not.toBe(res1.run.candidateSha);
    } finally {
      if (prevGlobal === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
      else process.env.SDD_GLOBAL_STATE_DIR = prevGlobal;
    }
  }, 60_000);
});
