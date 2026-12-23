import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import {
  approveGoalGate,
  approveGoalOssAdoption,
  approveGoalPlan,
  getGoalStatus,
  OPEN_PR_GATE_ID,
  planGoalWithArchitect,
  runGoal,
} from "../src/goal/coordinator.ts";
import { type DeliveryCommandRunner } from "../src/goal/delivery.ts";
import { saveExecutionPlan } from "../src/goal/plan.ts";
import { initGoalScaffold, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { GoalStore } from "../src/goal/store.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function runGit(args: string[], cwd: string): string {
  const proc = runCommand(["git", ...args], { cwd });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString().trim();
}

function initRepo(dir: string): string {
  runGit(["init", "-b", "main"], dir);
  runGit(["config", "user.name", "Test User"], dir);
  runGit(["config", "user.email", "test@local"], dir);
  runGit(["add", "-A"], dir);
  runGit(["commit", "-m", "initial commit"], dir);
  return runGit(["rev-parse", "HEAD"], dir);
}

function setupPhase2aRepo(goalId: string, opts?: { maxCostUsd?: number; maxBaseRefreshes?: number; withRemote?: boolean; humanSignoff?: boolean }) {
  const dir = createTempStarterRepo(`sdd-goal-p2a-${goalId}-`);
  tempDirs.push(dir);
  const globalState = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-goal-p2a-state-"));
  tempDirs.push(globalState);

  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "checkers"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/a.ts"), "export const partA = () => 0;\n", "utf8");
  fs.writeFileSync(path.join(dir, "src/b.ts"), "export const partB = () => 0;\n", "utf8");
  fs.writeFileSync(
    path.join(dir, "checkers/check-ab.ts"),
    `import fs from "node:fs";
import { partA } from "../src/a.ts";
import { partB } from "../src/b.ts";
const okA = partA() === 20;
const okB = partB() === 22;
const ok = okA && okB;
fs.writeFileSync("ab-report.json", JSON.stringify({
  executed: 2,
  passed: (okA ? 1 : 0) + (okB ? 1 : 0),
  failed: (okA ? 0 : 1) + (okB ? 0 : 1),
  skipped: 0,
  executedIds: ["partA.20", "partB.22"],
  failedIds: [...(okA ? [] : ["partA.20"]), ...(okB ? [] : ["partB.22"])],
  skippedIds: [],
}));
process.exit(ok ? 0 : 1);
`,
    "utf8",
  );

  initRepo(dir);
  let bareRemote: string | undefined;
  if (opts?.withRemote) {
    bareRemote = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-goal-p2a-remote-"));
    tempDirs.push(bareRemote);
    runGit(["init", "--bare", "-b", "main"], bareRemote);
    runGit(["remote", "add", "origin", bareRemote], dir);
    runGit(["push", "-u", "origin", "main"], dir);
  }

  const outcomes = opts?.humanSignoff
    ? [
        { id: "OUT-1", description: "partA() returns 20 and partB() returns 22", verification_kind: "test" as const, min_tests_executed: 2 },
        { id: "OUT-2", description: "Lead approves release notes", verification_kind: "human_signoff" as const },
      ]
    : [{ id: "OUT-1", description: "partA() returns 20 and partB() returns 22", verification_kind: "test" as const, min_tests_executed: 2 }];

  const scaffold = initGoalScaffold(dir, {
    id: goalId,
    title: "Deliver partA + partB",
    goal: "Update src/a.ts so partA()=20 and src/b.ts so partB()=22",
    maxCostUsd: opts?.maxCostUsd,
    outcomes,
  });

  if (opts?.maxBaseRefreshes !== undefined) {
    const raw = fs.readFileSync(scaffold.specPath, "utf8");
    const patched = raw.replace("max_task_repairs: 2", `max_task_repairs: 2\n  max_base_refreshes: ${opts.maxBaseRefreshes}`);
    fs.writeFileSync(scaffold.specPath, patched, "utf8");
  }

  runGit(["add", "-A"], dir);
  runGit(["commit", "-m", "add goal spec"], dir);
  if (opts?.withRemote) runGit(["push", "origin", "main"], dir);

  const proj = loadProject(dir);
  const pinned = pinCheckerBlobs(dir, ["checkers/check-ab.ts"]);

  return { dir, globalState, bareRemote, projectId: proj.config.project.id, pinned, specSha: scaffold.specSha };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Goal Phase 2A End-to-End Coordinator Acceptance Suite", () => {
  test("1. Draft-only Architect -> PLAN_GATE blocks execution -> atomic gate_plan approval -> serial 2-group direct-fix DAG -> cross-group settled findings -> VERIFIED -> selective replan", async () => {
    const { dir, globalState, pinned } = setupPhase2aRepo("dag-e2e");
    const prevGlobal = process.env.SDD_GLOBAL_STATE_DIR;
    process.env.SDD_GLOBAL_STATE_DIR = globalState;

    try {
      const architectDriver: WorkerDriver = {
        id: "mock",
        async dispatch(): Promise<WorkerResult> {
          const payload = {
            executionPlan: {
              groups: [
                {
                  id: "grp-a",
                  title: "Implement partA",
                  engine: "direct-fix",
                  objective: "Update src/a.ts so partA returns 20",
                  output_paths: ["src/a.ts"],
                  file_hints: ["src/a.ts"],
                  outcome_ids: ["OUT-1"],
                },
                {
                  id: "grp-b",
                  title: "Implement partB",
                  engine: "direct-fix",
                  objective: "Update src/b.ts so partB returns 22",
                  output_paths: ["src/b.ts"],
                  file_hints: ["src/b.ts"],
                  outcome_ids: ["OUT-1"],
                  depends_on: [{ from: "grp-a", reason: "artifact", ref: "src/a.ts" }],
                },
              ],
            },
            verificationBindings: [
              {
                outcome_id: "OUT-1",
                verification_kind: "test",
                argv: [process.execPath, "checkers/check-ab.ts"],
                test_ids: ["partA.20", "partB.22"],
                reporter: { kind: "json-summary", output_path: "ab-report.json" },
                pinned_checkers: pinned,
                min_tests_executed: 2,
              },
            ],
          };
          return { ok: true, summary: `\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``, durationMs: 5 };
        },
      };

      // 1) Draft-only Architect writes ONLY to <stateDir>/drafts/, leaving .sdd/goals/ untouched
      const planned = await planGoalWithArchitect({
        rootDir: dir,
        goalId: "dag-e2e",
        driverId: "mock",
        driver: architectDriver,
        deliveryMode: "local_handoff",
      });
      expect(planned.run.status).toBe("PLAN_GATE");
      expect(fs.existsSync(path.join(dir, ".sdd/goals/dag-e2e/plan.yaml"))).toBe(false);

      // 2) Running before gate_plan approval executes ZERO paid steps
      let calledBeforeApproval = 0;
      const beforeRes = await runGoal({
        rootDir: dir,
        goalId: "dag-e2e",
        driverId: "mock",
        mockHandler: () => {
          calledBeforeApproval++;
          return { ok: true, summary: "should not run", durationMs: 1 };
        },
      });
      expect(calledBeforeApproval).toBe(0);
      expect(beforeRes.run.status).toBe("PLAN_GATE");

      // 3) Approving gate_plan runs $0 baseline probe (red_as_expected) and promotes atomically
      const promoted = await approveGoalPlan({ rootDir: dir, goalId: "dag-e2e", actor: "oleh-lead" });
      expect(promoted.baseline?.results[0]?.classification).toBe("red_as_expected");
      expect(fs.existsSync(path.join(dir, ".sdd/goals/dag-e2e/plan.yaml"))).toBe(true);

      // CLI delivery override conflicting with approved plan MUST be rejected
      await expect(
        runGoal({ rootDir: dir, goalId: "dag-e2e", driverId: "mock", deliveryMode: "mode_b_pr" }),
      ).rejects.toThrow(/conflicts with approved plan/);

      // 4) Execute 2-group serial DAG: grp-a gets a genuine blocking pre-merge finding & fixes it -> grp-b receives that settled finding!
      let grpAReviews = 0;
      let grpBBuilderSawSettledFinding = false;
      let grpBReviewerSawSettledFinding = false;
      let grpACalls = 0;
      let grpBCalls = 0;

      const mockHandler = (brief: WorkerBrief): WorkerResult => {
        const inlineText = (brief.inlineContext ?? []).map((c) => c.content).join("\n");
        const isGrpA = (brief.outputPaths ?? []).includes("src/a.ts") || brief.objective.includes("partA");
        if (brief.role === "implementer") {
          if (isGrpA) {
            grpACalls++;
            const val = grpACalls === 1 ? 19 : 20;
            fs.writeFileSync(path.join(brief.cwd, "src/a.ts"), `export const partA = () => ${val};\n`, "utf8");
            return { ok: true, summary: `Set partA=${val}`, durationMs: 4 };
          }
          grpBCalls++;
          const settledText = (brief.settledFindings ?? []).join("\n");
          if (settledText.includes("Use strict integer return")) {
            grpBBuilderSawSettledFinding = true;
          }
          fs.writeFileSync(path.join(brief.cwd, "src/b.ts"), "export const partB = () => 22;\n", "utf8");
          return { ok: true, summary: "Set partB=22", durationMs: 4 };
        }
        if (brief.role === "code_reviewer") {
          if (isGrpA && grpAReviews === 0) {
            grpAReviews++;
            return {
              ok: false,
              summary: "Blocking finding on partA",
              durationMs: 2,
              issues: [{ id: "CR-1", axis: "standards", severity: "blocking", description: "Use strict integer return 20", evidence: "src/a.ts", status: "open" }],
            };
          }
          const reviewerSettled = (brief.settledFindings ?? []).join("\n");
          if (!isGrpA && (reviewerSettled.includes("Use strict integer return") || brief.objective.includes("Use strict integer return") || inlineText.includes("Use strict integer return"))) {
            grpBReviewerSawSettledFinding = true;
          }
          return { ok: true, summary: "PASS", durationMs: 2, issues: [] };
        }
        return { ok: true, summary: "PASS", durationMs: 2, issues: [] };
      };

      const res = await runGoal({ rootDir: dir, goalId: "dag-e2e", driverId: "mock", mockHandler });
      expect(res.run.status).toBe("VERIFIED");
      expect(res.proofs[0].verdict).toBe("PASS");
      expect(res.groups?.map((g) => [g.groupId, g.status])).toEqual([
        ["grp-a", "completed"],
        ["grp-b", "completed"],
      ]);
      // Cross-group settled finding reached grp-b builder ONLY (never reviewer!)
      expect(grpBBuilderSawSettledFinding).toBe(true);
      expect(grpBReviewerSawSettledFinding).toBe(false);

      // 5) Selective replan: edit ONLY grp-b's objective -> grp-a is reused, only grp-b re-runs!
      const callsBeforeReplan = { a: grpACalls, b: grpBCalls };
      const specText = fs.readFileSync(path.join(dir, ".sdd/goals/dag-e2e/plan.yaml"), "utf8");
      const updatedPlan = specText.replace("Update src/b.ts so partB returns 22", "Update src/b.ts cleanly so partB returns 22");
      fs.writeFileSync(path.join(dir, ".sdd/goals/dag-e2e/plan.yaml"), updatedPlan, "utf8");

      // Replan advances revision -> blocked at PLAN_GATE until re-approved
      const gateBlocked = await runGoal({ rootDir: dir, goalId: "dag-e2e", driverId: "mock", mockHandler });
      expect(gateBlocked.run.status).toBe("PLAN_GATE");

      // The person approves the edited plan.yaml the same way as a draft: with a baseline probe and a check of the pins
      const reapproved = await approveGoalPlan({ rootDir: dir, goalId: "dag-e2e", actor: "oleh-lead", notes: "replan approved" });
      expect(reapproved.baseline?.results[0]?.classification).toBe("red_as_expected");
      expect(reapproved.run).toMatchObject({ planRevision: gateBlocked.run.planRevision, executionPlanSha: gateBlocked.run.executionPlanSha, status: "PREFLIGHT" });

      // Make grp-b produce a small clean comment change so it isn't no-change
      const resReplan = await runGoal({
        rootDir: dir,
        goalId: "dag-e2e",
        driverId: "mock",
        mockHandler: (brief) => {
          const inlineText = (brief.inlineContext ?? []).map((c) => c.content).join("\n");
          if (brief.role === "implementer" && (brief.objective.includes("cleanly") || inlineText.includes("cleanly"))) {
            grpBCalls++;
            fs.writeFileSync(path.join(brief.cwd, "src/b.ts"), "// clean\nexport const partB = () => 22;\n", "utf8");
            return { ok: true, summary: "Updated partB cleanly", durationMs: 4 };
          }
          return mockHandler(brief);
        },
      });
      expect(resReplan.run.status).toBe("VERIFIED");
      expect(grpACalls).toBe(callsBeforeReplan.a); // grp-a REUSED, zero re-runs!
      expect(grpBCalls).toBeGreaterThan(callsBeforeReplan.b); // only grp-b re-ran!
    } finally {
      if (prevGlobal === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
      else process.env.SDD_GLOBAL_STATE_DIR = prevGlobal;
    }
  }, 90_000);

  test("2. Mode B frozen-candidate PR delivery -> provider error resilience -> squash merge -> post-merge human_signoff carryover -> DELIVERED ($0 resume)", async () => {
    const { dir, globalState, bareRemote, pinned, projectId } = setupPhase2aRepo("mode-b-e2e", {
      withRemote: true,
      humanSignoff: true,
    });
    const prevGlobal = process.env.SDD_GLOBAL_STATE_DIR;
    process.env.SDD_GLOBAL_STATE_DIR = globalState;

    try {
      const savedVPlan = saveVerificationPlan(dir, "mode-b-e2e", [
        {
          outcome_id: "OUT-1",
          verification_kind: "test",
          argv: [process.execPath, "checkers/check-ab.ts"],
          test_ids: ["partA.20", "partB.22"],
          reporter: { kind: "json-summary", output_path: "ab-report.json" },
          pinned_checkers: pinned,
          min_tests_executed: 2,
        },
        {
          outcome_id: "OUT-2",
          verification_kind: "human_signoff",
        },
      ]);
      const bundleSpec = loadProject(dir);
      const specObj = Bun.YAML.parse(fs.readFileSync(path.join(dir, ".sdd/goals/mode-b-e2e/goal.yaml"), "utf8")) as { id: string };
      const { loadGoalBundle } = await import("../src/goal/spec.ts");
      const b = loadGoalBundle(dir, "mode-b-e2e");
      const savedExec = saveExecutionPlan(
        dir,
        "mode-b-e2e",
        {
          schema_version: 1,
          goal_id: "mode-b-e2e",
          spec_sha: b.specSha,
          verification_plan_sha: savedVPlan.verificationPlanSha,
          delivery_mode: "mode_b_pr",
          groups: [
            {
              id: "grp-all",
              title: "Implement both",
              engine: "direct-fix",
              objective: "Update partA=20 and partB=22",
              output_paths: ["src/a.ts", "src/b.ts"],
              outcome_ids: ["OUT-1", "OUT-2"],
            },
          ],
        },
        b.spec,
        b.specSha,
        savedVPlan.verificationPlanSha,
      );
      expect(bundleSpec.config.project.id).toBe(projectId);
      expect(specObj.id).toBe("mode-b-e2e");

      runGit(["add", "-A"], dir);
      runGit(["commit", "-m", "add approved plans"], dir);
      runGit(["push", "origin", "main"], dir);

      // First run stops at PLAN_GATE -> approve gate_plan in SQLite
      const gateRes = await runGoal({ rootDir: dir, goalId: "mode-b-e2e", driverId: "mock" });
      expect(gateRes.run.status).toBe("PLAN_GATE");
      const store = new GoalStore(dir, projectId, "mode-b-e2e");
      store.recordPlanApproval({
        goalId: "mode-b-e2e",
        runId: gateRes.run.runId,
        gateId: "gate_plan",
        planRevision: gateRes.run.planRevision,
        specSha: b.specSha,
        verificationPlanSha: savedVPlan.verificationPlanSha,
        executionPlanSha: savedExec.executionPlanSha,
        actor: "oleh-lead",
      });
      store.close();

      const mockHandler = (brief: WorkerBrief): WorkerResult => {
        if (brief.role === "implementer") {
          fs.writeFileSync(path.join(brief.cwd, "src/a.ts"), "export const partA = () => 20;\n", "utf8");
          fs.writeFileSync(path.join(brief.cwd, "src/b.ts"), "export const partB = () => 22;\n", "utf8");
          return { ok: true, summary: "Done", durationMs: 4 };
        }
        return { ok: true, summary: "PASS", durationMs: 2, issues: [] };
      };

      // Runs execution -> waits for human_signoff OUT-2
      const r1 = await runGoal({ rootDir: dir, goalId: "mode-b-e2e", driverId: "mock", mockHandler });
      expect(r1.run.status).toBe("WAITING_FOR_HUMAN");
      expect(r1.run.candidateSha).toBeTruthy();

      // Approve OUT-2 -> re-run reaches VERIFIED (waiting for gate_open_pr!)
      approveGoalGate({ rootDir: dir, goalId: "mode-b-e2e", gateId: "outcome:OUT-2", actor: "oleh-lead" });
      const r2 = await runGoal({ rootDir: dir, goalId: "mode-b-e2e", driverId: "mock", mockHandler });
      expect(r2.run.status).toBe("VERIFIED");
      expect(r2.run.problemDetail).toContain(OPEN_PR_GATE_ID);

      // Approve gate_open_pr -> publish frozen candidate PR!
      approveGoalGate({ rootDir: dir, goalId: "mode-b-e2e", gateId: OPEN_PR_GATE_ID, actor: "oleh-lead" });
      const candidateSha = r2.run.candidateSha!;
      const beforeTree = runGit(["rev-parse", "HEAD^{tree}"], r2.run.worktreeDir!);

      let prState: "OPEN" | "MERGED" | "ERROR" | "WRONG_HEAD" = "OPEN";
      let mergedCommitSha = "";
      const pr = { baseRefName: "main", url: "https://github.com/acme/repo/pull/77" };
      const fakeProvider: DeliveryCommandRunner = (argv, opts) => {
        if (argv[0] === "git") return runCommand(argv, opts);
        if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "list") {
          return { exitCode: 0, stdout: "[]", stderr: "" };
        }
        if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "create") {
          return { exitCode: 0, stdout: "https://github.com/acme/repo/pull/77\n", stderr: "" };
        }
        if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "view") {
          if (prState === "ERROR") return { exitCode: 1, stdout: "", stderr: "HTTP 502 Bad Gateway" };
          if (prState === "WRONG_HEAD") {
            return { exitCode: 0, stdout: JSON.stringify({ ...pr, state: "MERGED", headRefOid: "0".repeat(40), mergeCommit: { oid: "1".repeat(40) } }), stderr: "" };
          }
          if (prState === "MERGED") {
            return { exitCode: 0, stdout: JSON.stringify({ ...pr, state: "MERGED", headRefOid: candidateSha, mergeCommit: { oid: mergedCommitSha } }), stderr: "" };
          }
          return { exitCode: 0, stdout: JSON.stringify({ ...pr, state: "OPEN", headRefOid: candidateSha, mergeCommit: null }), stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: `unexpected ${argv.join(" ")}` };
      };

      const r3 = await runGoal({
        rootDir: dir,
        goalId: "mode-b-e2e",
        driverId: "mock",
        deliveryProvider: "github",
        deliveryRunCmd: fakeProvider,
        mockHandler: () => { throw new Error("NO LLM CALLS DURING DELIVERY!"); },
      });
      expect(r3.run.status).toBe("PR_OPEN");
      expect(r3.run.deliveryPhase).toBe("pr_open");
      expect(r3.run).toMatchObject({ prId: "77", prProvider: "github", prRemote: "origin", prRepo: bareRemote });
      // Candidate tree MUST remain 100% frozen after PR publication!
      expect(runGit(["rev-parse", "HEAD"], r2.run.worktreeDir!)).toBe(candidateSha);
      expect(runGit(["rev-parse", "HEAD^{tree}"], r2.run.worktreeDir!)).toBe(beforeTree);
      expect(runGit(["status", "--porcelain"], r2.run.worktreeDir!)).toBe("");

      // Provider error during PR_OPEN -> ENVIRONMENT_FAILURE while keeping deliveryPhase="pr_open" & ZERO LLM calls!
      prState = "ERROR";
      const rErr = await runGoal({
        rootDir: dir,
        goalId: "mode-b-e2e",
        driverId: "mock",
        deliveryProvider: "github",
        deliveryRunCmd: fakeProvider,
        mockHandler: () => { throw new Error("NO LLM CALLS AFTER PROVIDER ERROR!"); },
      });
      expect(rErr.run.status).toBe("ENVIRONMENT_FAILURE");
      expect(rErr.run.deliveryPhase).toBe("pr_open");

      // Wrong headRefOid on merged PR -> refused (NEVER delivered!)
      prState = "WRONG_HEAD";
      const rWrong = await runGoal({
        rootDir: dir,
        goalId: "mode-b-e2e",
        driverId: "mock",
        deliveryProvider: "github",
        deliveryRunCmd: fakeProvider,
        mockHandler: () => { throw new Error("NO LLM CALLS!"); },
      });
      expect(rWrong.run.status).toBe("WAITING_FOR_HUMAN");
      expect(rWrong.run.problemCode).toBe("merge-refused");

      // Simulate squash merge on remote main producing IDENTICAL treeSha -> OUT-1 reuses Tree-SHA cache, OUT-2 carries over human_signoff -> DELIVERED!
      const squashDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-squash-"));
      tempDirs.push(squashDir);
      runGit(["clone", bareRemote!, squashDir], os.tmpdir());
      runGit(["config", "user.name", "Merger"], squashDir);
      runGit(["config", "user.email", "merger@local"], squashDir);
      runGit(["fetch", "origin", "goal/mode-b-e2e"], squashDir);
      runGit(["merge", "--squash", "FETCH_HEAD"], squashDir);
      runGit(["commit", "-m", "Squash merge PR #77"], squashDir);
      mergedCommitSha = runGit(["rev-parse", "HEAD"], squashDir);
      runGit(["push", "origin", "main"], squashDir);

      prState = "MERGED";
      const rDelivered = await runGoal({
        rootDir: dir,
        goalId: "mode-b-e2e",
        driverId: "mock",
        deliveryProvider: "github",
        deliveryRunCmd: fakeProvider,
        mockHandler: () => { throw new Error("NO LLM CALLS DURING POST_MERGE_VERIFYING!"); },
      });
      expect(rDelivered.run.status).toBe("DELIVERED");
      expect(rDelivered.run.deliveryPhase).toBe("delivered");
      expect(rDelivered.proofs.every((p) => p.verdict === "PASS" && p.reusedFromCache)).toBe(true);

      // Resuming DELIVERED does zero work & zero LLM calls
      const rFinal = await runGoal({
        rootDir: dir,
        goalId: "mode-b-e2e",
        driverId: "mock",
        mockHandler: () => { throw new Error("NO LLM CALLS AFTER DELIVERED!"); },
      });
      expect(rFinal.run.status).toBe("DELIVERED");
      expect(rFinal.run.postMergeTreeSha).toBe(runGit(["rev-parse", "HEAD^{tree}"], squashDir));
    } finally {
      if (prevGlobal === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
      else process.env.SDD_GLOBAL_STATE_DIR = prevGlobal;
    }
  }, 90_000);

  test("3. Merge-only base-refresh handles upstream drift cleanly (re-verifies & invalidates stale approval), and conflict stops cleanly without detached HEAD", async () => {
    const { dir, globalState, pinned, projectId } = setupPhase2aRepo("refresh-e2e", { maxBaseRefreshes: 2 });
    const prevGlobal = process.env.SDD_GLOBAL_STATE_DIR;
    process.env.SDD_GLOBAL_STATE_DIR = globalState;

    try {
      const savedVPlan = saveVerificationPlan(dir, "refresh-e2e", [
        {
          outcome_id: "OUT-1",
          verification_kind: "test",
          argv: [process.execPath, "checkers/check-ab.ts"],
          test_ids: ["partA.20", "partB.22"],
          reporter: { kind: "json-summary", output_path: "ab-report.json" },
          pinned_checkers: pinned,
          min_tests_executed: 2,
        },
      ]);
      const { loadGoalBundle } = await import("../src/goal/spec.ts");
      const b = loadGoalBundle(dir, "refresh-e2e");
      const savedExec = saveExecutionPlan(
        dir,
        "refresh-e2e",
        {
          schema_version: 1,
          goal_id: "refresh-e2e",
          spec_sha: b.specSha,
          verification_plan_sha: savedVPlan.verificationPlanSha,
          delivery_mode: "local_handoff",
          groups: [
            {
              id: "grp-1",
              title: "Set values",
              engine: "direct-fix",
              objective: "Set partA=20 and partB=22",
              output_paths: ["src/a.ts", "src/b.ts"],
              outcome_ids: ["OUT-1"],
            },
          ],
        },
        b.spec,
        b.specSha,
        savedVPlan.verificationPlanSha,
      );
      runGit(["add", "-A"], dir);
      runGit(["commit", "-m", "commit plans"], dir);

      const gateRes = await runGoal({ rootDir: dir, goalId: "refresh-e2e", driverId: "mock" });
      const store = new GoalStore(dir, projectId, "refresh-e2e");
      store.recordPlanApproval({
        goalId: "refresh-e2e",
        runId: gateRes.run.runId,
        gateId: "gate_plan",
        planRevision: gateRes.run.planRevision,
        specSha: b.specSha,
        verificationPlanSha: savedVPlan.verificationPlanSha,
        executionPlanSha: savedExec.executionPlanSha,
        actor: "oleh-lead",
      });
      store.close();

      const mockHandler = (brief: WorkerBrief): WorkerResult => {
        if (brief.role === "implementer") {
          fs.writeFileSync(path.join(brief.cwd, "src/a.ts"), "export const partA = () => 20;\n", "utf8");
          fs.writeFileSync(path.join(brief.cwd, "src/b.ts"), "export const partB = () => 22;\n", "utf8");
          return { ok: true, summary: "Set 20 and 22", durationMs: 4 };
        }
        return { ok: true, summary: "PASS", durationMs: 2, issues: [] };
      };

      const r1 = await runGoal({ rootDir: dir, goalId: "refresh-e2e", driverId: "mock", mockHandler });
      expect(r1.run.status).toBe("VERIFIED");
      approveGoalGate({ rootDir: dir, goalId: "refresh-e2e", gateId: "gate_6_promote", actor: "oleh-lead" });

      // Non-conflicting commit on main -> merge-only refresh succeeds, re-verifies on new commit, invalidates old approval -> VERIFIED (not HANDED_OFF)!
      fs.writeFileSync(path.join(dir, "NOTES.md"), "upstream docs\n", "utf8");
      runGit(["add", "NOTES.md"], dir);
      runGit(["commit", "-m", "non-conflicting upstream commit"], dir);

      const r2 = await runGoal({ rootDir: dir, goalId: "refresh-e2e", driverId: "mock", mockHandler });
      expect(r2.run.status).toBe("VERIFIED");
      expect(r2.run.baseRefreshesUsed).toBe(1);
      expect(r2.run.candidateSha).not.toBe(r1.run.candidateSha);
      expect(runGit(["branch", "--show-current"], r2.run.worktreeDir!)).toBe("goal/refresh-e2e");

      // Conflicting commit on main touching src/a.ts -> stops cleanly at WAITING_FOR_HUMAN without detached HEAD or dirty files!
      fs.writeFileSync(path.join(dir, "src/a.ts"), "export const partA = () => 999;\n", "utf8");
      runGit(["add", "src/a.ts"], dir);
      runGit(["commit", "-m", "conflicting edit to src/a.ts"], dir);

      const r3 = await runGoal({ rootDir: dir, goalId: "refresh-e2e", driverId: "mock", mockHandler });
      expect(r3.run.status).toBe("WAITING_FOR_HUMAN");
      expect(r3.run.problemCode).toBe("merge-refused");
      expect(r3.run.baseRefreshesUsed).toBe(1); // Nothing was merged, so the conflict uses up no refresh
      expect(runGit(["branch", "--show-current"], r3.run.worktreeDir!)).toBe("goal/refresh-e2e");
      expect(runGit(["status", "--porcelain"], r3.run.worktreeDir!)).toBe("");
    } finally {
      if (prevGlobal === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
      else process.env.SDD_GLOBAL_STATE_DIR = prevGlobal;
    }
  }, 90_000);

  test("4. Cross-group outcome failure seeds a fresh direct-fix repair at HEAD without reopening finished groups, and exact gate_oss_adoption guards manifests", async () => {
    const { dir, globalState, pinned, projectId } = setupPhase2aRepo("repair-oss-e2e");
    const prevGlobal = process.env.SDD_GLOBAL_STATE_DIR;
    process.env.SDD_GLOBAL_STATE_DIR = globalState;

    try {
      const savedVPlan = saveVerificationPlan(dir, "repair-oss-e2e", [
        {
          outcome_id: "OUT-1",
          verification_kind: "test",
          argv: [process.execPath, "checkers/check-ab.ts"],
          test_ids: ["partA.20", "partB.22"],
          reporter: { kind: "json-summary", output_path: "ab-report.json" },
          pinned_checkers: pinned,
          min_tests_executed: 2,
        },
      ]);
      const { loadGoalBundle } = await import("../src/goal/spec.ts");
      const b = loadGoalBundle(dir, "repair-oss-e2e");
      const savedExec = saveExecutionPlan(
        dir,
        "repair-oss-e2e",
        {
          schema_version: 1,
          goal_id: "repair-oss-e2e",
          spec_sha: b.specSha,
          verification_plan_sha: savedVPlan.verificationPlanSha,
          delivery_mode: "local_handoff",
          oss_proposals: [
            { package: "zod", ecosystem: "npm", version: "3.23.0", license: "MIT", rationale: "Schema validation" },
          ],
          groups: [
            { id: "grp-a", title: "partA", engine: "direct-fix", objective: "Set partA=20", output_paths: ["src/a.ts"], outcome_ids: ["OUT-1"] },
            { id: "grp-b", title: "partB", engine: "direct-fix", objective: "Set partB=22", output_paths: ["src/b.ts"], outcome_ids: ["OUT-1"] },
          ],
        },
        b.spec,
        b.specSha,
        savedVPlan.verificationPlanSha,
      );
      runGit(["add", "-A"], dir);
      runGit(["commit", "-m", "add plan with oss proposal"], dir);

      const gateRes = await runGoal({ rootDir: dir, goalId: "repair-oss-e2e", driverId: "mock" });
      const store = new GoalStore(dir, projectId, "repair-oss-e2e");
      store.recordPlanApproval({
        goalId: "repair-oss-e2e",
        runId: gateRes.run.runId,
        gateId: "gate_plan",
        planRevision: gateRes.run.planRevision,
        specSha: b.specSha,
        verificationPlanSha: savedVPlan.verificationPlanSha,
        executionPlanSha: savedExec.executionPlanSha,
        actor: "oleh-lead",
      });
      store.close();

      // Approve OSS proposal (only allowing package.json, NOT arbitrary other manifests)
      const ossRec = approveGoalOssAdoption({
        rootDir: dir,
        goalId: "repair-oss-e2e",
        actor: "oleh-lead",
        allowedManifestFiles: ["package.json"],
      });
      expect(ossRec.gateId).toBe("gate_oss_adoption");

      // grp-a writes 20, grp-b initially writes 21 (wrong!) -> whole-goal OUT-1 fails -> fresh direct-fix repair at HEAD fixes ONLY src/b.ts!
      let repairReviewedFiles: string[] = [];
      const mockHandler = (brief: WorkerBrief): WorkerResult => {
        const inlineText = (brief.inlineContext ?? []).map((c) => c.content).join("\n");
        if (brief.role === "implementer") {
          if (brief.objective.includes("Outcome repair") || inlineText.includes("Fix failed independent goal outcome")) {
            fs.writeFileSync(path.join(brief.cwd, "src/b.ts"), "export const partB = () => 22;\n", "utf8");
            return { ok: true, summary: "Fixed partB to 22", durationMs: 4 };
          }
          if ((brief.outputPaths ?? []).includes("src/a.ts")) {
            fs.writeFileSync(path.join(brief.cwd, "src/a.ts"), "export const partA = () => 20;\n", "utf8");
            return { ok: true, summary: "Set partA=20", durationMs: 4 };
          }
          fs.writeFileSync(path.join(brief.cwd, "src/b.ts"), "export const partB = () => 21;\n", "utf8");
          return { ok: true, summary: "Set partB=21 (buggy)", durationMs: 4 };
        }
        if (brief.role === "code_reviewer" && brief.objective.includes("src/b.ts") && !brief.objective.includes("src/a.ts")) {
          repairReviewedFiles.push("src/b.ts");
        }
        return { ok: true, summary: "PASS", durationMs: 2, issues: [] };
      };

      const res = await runGoal({ rootDir: dir, goalId: "repair-oss-e2e", driverId: "mock", mockHandler });
      expect(res.run.status).toBe("VERIFIED");
      expect(res.run.repairsUsed).toBe(1);
      expect(res.proofs[0].verdict).toBe("PASS");
      expect(repairReviewedFiles.length).toBeGreaterThanOrEqual(1);

      const st = getGoalStatus(dir, "repair-oss-e2e");
      expect(st.planApprovals.some((a) => a.gateId === "gate_oss_adoption")).toBe(true);
    } finally {
      if (prevGlobal === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
      else process.env.SDD_GLOBAL_STATE_DIR = prevGlobal;
    }
  }, 90_000);
});
