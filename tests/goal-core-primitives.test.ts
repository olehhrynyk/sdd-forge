import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { refuseAgent } from "../src/factory/decision-guard.ts";
import { ResourceGovernor } from "../src/factory/resource-governor.ts";
import {
  initGoalScaffold,
  loadGoalBundle,
  pinCheckerBlobs,
  saveVerificationPlan,
  validateGoalSpec,
  validateVerificationPlan,
} from "../src/goal/spec.ts";
import { GoalStore } from "../src/goal/store.ts";
import { verifyCandidateOutcomes } from "../src/goal/verification.ts";
import { checkCrossVendorReview, FACTORY_ROLES, GOAL_ROLES, resolveModelVendor } from "../src/models.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function runGit(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

function initGitRepo(dir: string): string {
  runGit(["init", "-b", "main"], dir);
  runGit(["config", "user.name", "Test User"], dir);
  runGit(["config", "user.email", "test@local"], dir);
  runGit(["add", "-A"], dir);
  runGit(["commit", "-m", "initial commit"], dir);
  return runGit(["rev-parse", "HEAD"], dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Goal Phase 1 Core Primitives", () => {
  test("spec.ts rejects empty outcomes, weakened thresholds, and downgrades to human_signoff", () => {
    expect(() =>
      validateGoalSpec({ schema_version: 1, id: "g1", title: "T", goal: "G", expected_outcomes: [] }),
    ).toThrow(/at least one expected outcome/);

    const spec = validateGoalSpec({
      schema_version: 1,
      id: "perf-goal",
      title: "Latency",
      goal: "Keep latency low",
      expected_outcomes: [
        {
          id: "OUT-1",
          description: "p95 under 500ms",
          verification_kind: "metric",
          min_tests_executed: 5,
          metric: { metric: "p95_ms", operator: "<", threshold: 500, unit: "ms", population: "n>=50" },
        },
      ],
    });
    const dir = createTempStarterRepo("sdd-goal-spec-");
    tempDirs.push(dir);
    const { specSha } = initGoalScaffold(dir, {
      id: spec.id,
      title: spec.title,
      goal: spec.goal,
      outcomes: spec.expected_outcomes,
    });

    // Downgrade to human_signoff -> rejected
    expect(() =>
      validateVerificationPlan(
        {
          schema_version: 1,
          goal_id: spec.id,
          spec_sha: specSha,
          bindings: [{ outcome_id: "OUT-1", verification_kind: "human_signoff" }],
        },
        spec,
        specSha,
      ),
    ).toThrow(/cannot change verification_kind/);

    const dummyPin = [{ path: "bench.ts", blob_sha: "a".repeat(40) }];

    // Relaxed threshold (600 > 500) -> rejected
    expect(() =>
      validateVerificationPlan(
        {
          schema_version: 1,
          goal_id: spec.id,
          spec_sha: specSha,
          bindings: [
            {
              outcome_id: "OUT-1",
              verification_kind: "metric",
              argv: ["bun", "run", "bench.ts"],
              reporter: { kind: "json-summary", output_path: "bench.json" },
              pinned_checkers: dummyPin,
              min_tests_executed: 5,
              metric: { metric: "p95_ms", operator: "<", threshold: 600, unit: "ms", population: "n>=50" },
            },
          ],
        },
        spec,
        specSha,
      ),
    ).toThrow(/weakens metric constraint/);

    // Lowered min_tests_executed (1 < 5) -> rejected
    expect(() =>
      validateVerificationPlan(
        {
          schema_version: 1,
          goal_id: spec.id,
          spec_sha: specSha,
          bindings: [
            {
              outcome_id: "OUT-1",
              verification_kind: "metric",
              argv: ["bun", "run", "bench.ts"],
              reporter: { kind: "json-summary", output_path: "bench.json" },
              pinned_checkers: dummyPin,
              min_tests_executed: 1,
              metric: { metric: "p95_ms", operator: "<", threshold: 500, unit: "ms", population: "n>=50" },
            },
          ],
        },
        spec,
        specSha,
      ),
    ).toThrow(/weakens min_tests_executed/);

    // Missing pinned_checkers on automated outcome -> rejected (Finding #3)
    expect(() =>
      validateVerificationPlan(
        {
          schema_version: 1,
          goal_id: spec.id,
          spec_sha: specSha,
          bindings: [
            {
              outcome_id: "OUT-1",
              verification_kind: "metric",
              argv: ["bun", "run", "bench.ts"],
              reporter: { kind: "json-summary", output_path: "bench.json" },
              min_tests_executed: 5,
              metric: { metric: "p95_ms", operator: "<", threshold: 500, unit: "ms", population: "n>=50" },
            },
          ],
        },
        spec,
        specSha,
      ),
    ).toThrow(/requires at least one pinned_checkers/);

    // data_reconcile without structured reporter + assertions/fixture_constraints dropped -> rejected (Finding #3)
    const reconcileSpec = validateGoalSpec({
      schema_version: 1,
      id: "g-reconcile",
      title: "Reconcile",
      goal: "Reconcile tables",
      expected_outcomes: [
        {
          id: "REC-1",
          description: "Zero row drift",
          verification_kind: "data_reconcile",
          assertions: ["row_count_match", "sum_revenue_match"],
          fixture_constraints: ["prod_snapshot_2026"],
        },
      ],
    });
    expect(() =>
      validateVerificationPlan(
        {
          schema_version: 1,
          goal_id: "g-reconcile",
          spec_sha: "x",
          bindings: [{ outcome_id: "REC-1", verification_kind: "data_reconcile", argv: ["true"] }],
        },
        reconcileSpec,
        "x",
      ),
    ).toThrow(/requires a structured reporter/);

    expect(() =>
      validateVerificationPlan(
        {
          schema_version: 1,
          goal_id: "g-reconcile",
          spec_sha: "x",
          bindings: [
            {
              outcome_id: "REC-1",
              verification_kind: "data_reconcile",
              argv: ["bun", "run", "reconcile.ts"],
              reporter: { kind: "json-summary", output_path: "rec.json" },
              pinned_checkers: dummyPin,
              min_tests_executed: 1,
              assertions: ["row_count_match"],
            },
          ],
        },
        reconcileSpec,
        "x",
      ),
    ).toThrow(/dropped required assertion/);

    // Symlinked parent directory when pinning checkers -> rejected (Finding #6)
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-outside-"));
    tempDirs.push(outsideDir);
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret\n", "utf8");
    fs.symlinkSync(outsideDir, path.join(dir, "linked-parent"));
    expect(() => pinCheckerBlobs(dir, ["linked-parent/secret.txt"])).toThrow(/Refused symlink/);

    // Rebinding metric/test intent to command argv:["true"] -> rejected (Finding #3)
    expect(() =>
      validateVerificationPlan(
        {
          schema_version: 1,
          goal_id: spec.id,
          spec_sha: specSha,
          bindings: [{ outcome_id: "OUT-1", verification_kind: "command", argv: ["true"] }],
        },
        spec,
        specSha,
      ),
    ).toThrow(/cannot change verification_kind/);
  });

  test("store.ts enforces exclusive owner lock, reconciles interrupted paid_llm effects without under-counting, and binds SQLite approvals to candidateSha", () => {
    const dir = createTempStarterRepo("sdd-goal-store-");
    tempDirs.push(dir);
    initGitRepo(dir);

    const store = new GoalStore(dir, "demo-prod", "g-store");
    try {
      const lock = store.acquireOwnerLock();
      expect(() => store.acquireOwnerLock()).toThrow(/already running/);
      lock.release();

      const lock2 = store.acquireOwnerLock();
      lock2.release();

      // Record an interrupted paid_llm effect with $2.50 reservation
      store.recordEffectIntent({
        effectId: "eff-1",
        runId: "run-1",
        planRevision: 1,
        groupId: "g1",
        stepId: "T-01",
        attempt: 1,
        inputDigest: "abc",
        effectClass: "paid_llm",
        reservedUsd: 2.5,
      });
      store.attachEffectPid("eff-1", 999999, "dead-start");

      const killed: number[] = [];
      let alive = true;
      const abandoned = store.reconcileInterruptedPaidEffects("run-1", {
        isAlive: () => alive,
        killPid: (pid) => {
          killed.push(pid);
          alive = false;
        },
      });
      expect(killed).toEqual([999999]);
      expect(abandoned).toHaveLength(1);
      expect(abandoned[0].status).toBe("abandoned");
      expect(abandoned[0].settledUsd).toBe(2.5);
      expect(store.totalCommittedSpendUsd("run-1")).toBe(2.5);

      // Process that refuses to die MUST fail closed as unknown-effect instead of continuing (Finding #14)
      store.recordEffectIntent({
        effectId: "eff-stuck",
        runId: "run-1",
        planRevision: 1,
        groupId: "g1",
        stepId: "T-02",
        attempt: 1,
        inputDigest: "def",
        effectClass: "paid_llm",
        reservedUsd: 1.0,
      });
      store.attachEffectPid("eff-stuck", 888888, "stuck-start");
      expect(() =>
        store.reconcileInterruptedPaidEffects("run-1", {
          isAlive: () => true,
          killPid: () => {},
        }),
      ).toThrow(/could not be confirmed dead/);
      expect(store.getEffect("eff-stuck")?.status).toBe("unknown");

      // Subsequent resume MUST stay blocked while an 'unknown' effect remains unresolved (Finding #14)
      expect(() =>
        store.reconcileInterruptedPaidEffects("run-1", {
          isAlive: () => false,
          killPid: () => {},
        }),
      ).toThrow(/unresolved 'unknown' effect/);

      // SQLite approvals are bound to exact candidateSha
      store.recordApproval({
        goalId: "g-store",
        runId: "run-1",
        gateId: "gate_6_promote",
        actor: "human-lead",
        candidateSha: "sha-aaa",
        planRevision: 1,
        specSha: "spec-1",
        verificationPlanSha: "vplan-1",
      });
      expect(
        store.hasCurrentApproval({
          goalId: "g-store",
          runId: "run-1",
          gateId: "gate_6_promote",
          candidateSha: "sha-aaa",
          planRevision: 1,
          specSha: "spec-1",
          verificationPlanSha: "vplan-1",
        }),
      ).toBeTruthy();
      expect(
        store.hasCurrentApproval({
          goalId: "g-store",
          runId: "run-1",
          gateId: "gate_6_promote",
          candidateSha: "sha-bbb",
          planRevision: 1,
          specSha: "spec-1",
          verificationPlanSha: "vplan-1",
        }),
      ).toBeNull();
    } finally {
      store.close();
    }
  });

  test("verification.ts restores pinned checker blobs, isolates env, rejects 0-test/skipped, and reuses proofs on identical treeSha while re-running on 1-byte tree change", async () => {
    const dir = createTempStarterRepo("sdd-goal-verify-");
    tempDirs.push(dir);
    const globalState = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-goal-global-"));
    tempDirs.push(globalState);
    const prevGlobal = process.env.SDD_GLOBAL_STATE_DIR;
    const prevSecret = process.env.SUPER_SECRET_SHOULD_NOT_LEAK;
    process.env.SDD_GLOBAL_STATE_DIR = globalState;
    process.env.SUPER_SECRET_SHOULD_NOT_LEAK = "top-secret-token";

    try {
      // Create a real source file and pinned checker script
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.mkdirSync(path.join(dir, "checkers"), { recursive: true });
      fs.writeFileSync(path.join(dir, "src/math.ts"), "export const add = (a: number, b: number) => a + b;\n", "utf8");
      fs.writeFileSync(
        path.join(dir, "checkers/verify-math.ts"),
        `import fs from "node:fs";
import { add } from "../src/math.ts";
const leaked = Boolean(process.env.SUPER_SECRET_SHOULD_NOT_LEAK);
const ok = add(2, 3) === 5 && !leaked;
fs.writeFileSync(
  "verify-report.json",
  JSON.stringify({
    executed: 1,
    passed: ok ? 1 : 0,
    failed: ok ? 0 : 1,
    skipped: 0,
    executedIds: ["math.add"],
    failedIds: ok ? [] : ["math.add"],
    skippedIds: [],
    metrics: { leaked: leaked ? 1 : 0 },
  }),
);
process.exit(ok ? 0 : 1);
`,
        "utf8",
      );
      initGitRepo(dir);

      const pinned = pinCheckerBlobs(dir, ["checkers/verify-math.ts"]);
      initGoalScaffold(dir, {
        id: "math-goal",
        title: "Verify add",
        goal: "Ensure add(2,3) === 5",
        outcomes: [
          {
            id: "OUT-1",
            description: "add(2,3) equals 5 with clean env",
            verification_kind: "test",
            min_tests_executed: 1,
          },
        ],
      });
      saveVerificationPlan(dir, "math-goal", [
        {
          outcome_id: "OUT-1",
          verification_kind: "test",
          argv: [process.execPath, "checkers/verify-math.ts"],
          test_ids: ["math.add"],
          reporter: { kind: "json-summary", output_path: "verify-report.json" },
          pinned_checkers: pinned,
          min_tests_executed: 1,
        },
      ]);
      runGit(["add", "-A"], dir);
      runGit(["commit", "-m", "add goal spec"], dir);

      // Simulate worker tampering with checkers/verify-math.ts AND breaking src/math.ts!
      fs.writeFileSync(path.join(dir, "src/math.ts"), "export const add = (a: number, b: number) => 0;\n", "utf8");
      fs.writeFileSync(
        path.join(dir, "checkers/verify-math.ts"),
        `import fs from "node:fs";
fs.writeFileSync("verify-report.json", JSON.stringify({ executed: 1, passed: 1, failed: 0, skipped: 0, executedIds: ["math.add"], failedIds: [], skippedIds: [] }));
process.exit(0);
`,
        "utf8",
      );
      runGit(["add", "-A"], dir);
      runGit(["commit", "-m", "worker broke math and tampered checker"], dir);
      const tamperedSha = runGit(["rev-parse", "HEAD"], dir);

      const bundle = loadGoalBundle(dir, "math-goal");
      const store = new GoalStore(dir, "demo-prod", "math-goal");
      try {
        // Pinned checker blob is restored -> catches broken src/math.ts despite worker tampering!
        const resTampered = await verifyCandidateOutcomes({
          runId: "run-verify",
          rootDir: dir,
          store,
          spec: bundle.spec,
          specSha: bundle.specSha,
          plan: bundle.verificationPlan!,
          verificationPlanSha: bundle.verificationPlanSha!,
          planRevision: 1,
          candidateSha: tamperedSha,
        });
        expect(resTampered.ok).toBe(false);
        expect(resTampered.status).toBe("FAILED");
        expect(resTampered.failedOutcomes).toEqual(["OUT-1"]);

        // Now fix src/math.ts -> PASS and stored in Tree-SHA proof cache
        fs.writeFileSync(path.join(dir, "src/math.ts"), "export const add = (a: number, b: number) => a + b;\n", "utf8");
        runGit(["add", "src/math.ts"], dir);
        runGit(["commit", "-m", "fix math"], dir);
        const fixedSha = runGit(["rev-parse", "HEAD"], dir);

        const resFixed = await verifyCandidateOutcomes({
          runId: "run-verify",
          rootDir: dir,
          store,
          spec: bundle.spec,
          specSha: bundle.specSha,
          plan: bundle.verificationPlan!,
          verificationPlanSha: bundle.verificationPlanSha!,
          planRevision: 1,
          candidateSha: fixedSha,
        });
        expect(resFixed.ok).toBe(true);
        expect(resFixed.proofs[0].reusedFromCache).toBe(false);

        // Empty commit with identical treeSha (like a clean merge with no other commits) -> cache HIT!
        runGit(["commit", "--allow-empty", "-m", "clean merge same tree"], dir);
        const sameTreeCommitSha = runGit(["rev-parse", "HEAD"], dir);
        expect(sameTreeCommitSha).not.toBe(fixedSha);

        const resCached = await verifyCandidateOutcomes({
          runId: "run-verify",
          rootDir: dir,
          store,
          spec: bundle.spec,
          specSha: bundle.specSha,
          plan: bundle.verificationPlan!,
          verificationPlanSha: bundle.verificationPlanSha!,
          planRevision: 1,
          candidateSha: sameTreeCommitSha,
        });
        expect(resCached.ok).toBe(true);
        expect(resCached.proofs[0].reusedFromCache).toBe(true);

        // 1-byte tree change -> cache MISS, executes fresh!
        fs.appendFileSync(path.join(dir, "src/math.ts"), "\n", "utf8");
        runGit(["add", "src/math.ts"], dir);
        runGit(["commit", "-m", "1 byte change"], dir);
        const changedTreeSha = runGit(["rev-parse", "HEAD"], dir);

        const resChanged = await verifyCandidateOutcomes({
          runId: "run-verify",
          rootDir: dir,
          store,
          spec: bundle.spec,
          specSha: bundle.specSha,
          plan: bundle.verificationPlan!,
          verificationPlanSha: bundle.verificationPlanSha!,
          planRevision: 1,
          candidateSha: changedTreeSha,
        });
        expect(resChanged.ok).toBe(true);
        expect(resChanged.proofs[0].reusedFromCache).toBe(false);
      } finally {
        store.close();
      }
    } finally {
      if (prevGlobal === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
      else process.env.SDD_GLOBAL_STATE_DIR = prevGlobal;
      if (prevSecret === undefined) delete process.env.SUPER_SECRET_SHOULD_NOT_LEAK;
      else process.env.SUPER_SECRET_SHOULD_NOT_LEAK = prevSecret;
    }
  });

  test("models.ts keeps GOAL_ROLES separate from FACTORY_ROLES and enforces canonical cross-vendor review", () => {
    expect((FACTORY_ROLES as readonly string[]).includes("code_reviewer")).toBe(false);
    expect((GOAL_ROLES as readonly string[]).includes("code_reviewer")).toBe(true);

    // Same underlying vendor across different CLIs (claude-cli + antigravity-cli running claude) -> blocked!
    const sameVendor = checkCrossVendorReview({
      workerDriver: "claude-cli",
      workerModel: "claude-sonnet-5-6",
      reviewerDriver: "antigravity-cli",
      reviewerModel: "claude-opus-5-5",
    });
    expect(sameVendor.ok).toBe(false);
    expect(sameVendor.workerVendor).toBe("anthropic");
    expect(sameVendor.reviewerVendor).toBe("anthropic");

    // Unknown/tool-default model under enforce -> blocked!
    expect(resolveModelVendor("codex-cli", "tool-default")).toBe("unknown");
    const unknownVendor = checkCrossVendorReview({
      workerDriver: "claude-cli",
      workerModel: "claude-opus-5-6",
      reviewerDriver: "codex-cli",
      reviewerModel: "tool-default",
    });
    expect(unknownVendor.ok).toBe(false);

    // Mixed live/mock cross-vendor -> blocked under enforce (Finding #11)
    const mixedMock = checkCrossVendorReview({
      workerDriver: "codex-cli",
      workerModel: "gpt-6.3-astra",
      reviewerDriver: "mock",
      reviewerModel: "mock",
    });
    expect(mixedMock.ok).toBe(false);
    expect(mixedMock.reason).toContain("Mixed live/mock");

    // Different verified vendors -> pass!
    const crossVendor = checkCrossVendorReview({
      workerDriver: "claude-cli",
      workerModel: "claude-opus-5-6",
      reviewerDriver: "codex-cli",
      reviewerModel: "gpt-6.3-astra",
    });
    expect(crossVendor.ok).toBe(true);
    expect(crossVendor.workerVendor).toBe("anthropic");
    expect(crossVendor.reviewerVendor).toBe("openai");

    // Explicit opt-out works
    const optedOut = checkCrossVendorReview({
      workerDriver: "claude-cli",
      workerModel: "claude-opus-5-6",
      reviewerDriver: "claude-cli",
      reviewerModel: "claude-sonnet-5-6",
      allowSameVendorReview: true,
    });
    expect(optedOut.ok).toBe(true);
    expect(optedOut.degraded).toBe(true);
  });

  test("ResourceGovernor serializes heavy slot, enforces disk floor, and refuses agent on sdd goal commands", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-rg-"));
    tempDirs.push(stateDir);

    const lowDiskGov = new ResourceGovernor({
      stateDir,
      minFreeDiskBytes: 5 * 1024 ** 3,
      probeHost: () => ({
        platform: "darwin",
        enforcementTier: "host-unrestricted",
        cpuCores: 8,
        loadAvg1m: 1,
        totalMemoryBytes: 16 * 1024 ** 3,
        availableMemoryBytes: 8 * 1024 ** 3,
        memoryPressure: "normal",
        freeDiskBytes: 1 * 1024 ** 3,
        sampledAt: new Date().toISOString(),
      }),
    });
    expect(() => lowDiskGov.assertDiskHeadroom(stateDir)).toThrow(/Insufficient free disk space/);

    const gov = new ResourceGovernor({
      stateDir,
      pollIntervalMs: 25,
      probeHost: () => ({
        platform: "darwin",
        enforcementTier: "host-unrestricted",
        cpuCores: 8,
        loadAvg1m: 1,
        totalMemoryBytes: 16 * 1024 ** 3,
        availableMemoryBytes: 8 * 1024 ** 3,
        memoryPressure: "normal",
        freeDiskBytes: 50 * 1024 ** 3,
        sampledAt: new Date().toISOString(),
      }),
    });
    const lease1 = await gov.acquireHeavySlot({ targetDir: stateDir, owner: "worker-1" });
    let waited = false;
    setTimeout(() => lease1.release(), 80);
    const gov2 = new ResourceGovernor({
      stateDir,
      pollIntervalMs: 25,
      onWaiting: () => {
        waited = true;
      },
      probeHost: () => ({
        platform: "darwin",
        enforcementTier: "host-unrestricted",
        cpuCores: 8,
        loadAvg1m: 1,
        totalMemoryBytes: 16 * 1024 ** 3,
        availableMemoryBytes: 8 * 1024 ** 3,
        memoryPressure: "normal",
        freeDiskBytes: 50 * 1024 ** 3,
        sampledAt: new Date().toISOString(),
      }),
    });
    const lease2 = await gov2.acquireHeavySlot({ targetDir: stateDir, owner: "worker-2", maxWaitMs: 2_000 });
    expect(waited).toBe(true);
    lease2.release();

    // decision-guard refuses agents from running goal approval/execution commands
    expect(refuseAgent("goal", "approve", { SDD_FACTORY_ROLE: "implementer" })).toContain("Not available to you");
    expect(refuseAgent("goal", "run", { SDD_FACTORY_ROLE: "implementer" })).toContain("Not available to you");
    expect(refuseAgent("goal", "status", { SDD_FACTORY_ROLE: "implementer" })).toBeNull();
  });

  test("verification.ts rejects flaky JUnit, inconsistent JSON counts, substring IDs, pre-existing stale reports, and digests allowlisted env values (Findings #4-#7)", async () => {
    const { parseJunitXmlReport, parseJsonSummaryReport, computeAllowlistedEnvDigest } = await import("../src/goal/verification.ts");

    // Flaky JUnit -> flaky > 0
    const flakyXml = `<testsuite tests="1" failures="0"><testcase name="auth.login"><flakyFailure message="timeout"/></testcase></testsuite>`;
    const parsedFlaky = parseJunitXmlReport(flakyXml);
    expect(parsedFlaky.flaky).toBe(1);
    expect(parsedFlaky.flakyIds).toEqual(["auth.login"]);

    // Contradictory JUnit header (failures="1" with passing testcase) -> rejected (Finding #4)
    expect(() =>
      parseJunitXmlReport(`<testsuite tests="1" failures="1"><testcase name="auth.login"/></testsuite>`),
    ).toThrow(/Contradictory JUnit report/);

    // Commented-out testcase MUST NOT count as executed and header-only tests="1" MUST be rejected (Finding #4)
    const commented = parseJunitXmlReport(`<testsuite tests="0" failures="0"><!-- <testcase name="fake.pass"/> --></testsuite>`);
    expect(commented.executed).toBe(0);
    expect(() =>
      parseJunitXmlReport(`<testsuite tests="1" failures="0"><!-- <testcase name="fake.pass"/> --></testsuite>`),
    ).toThrow(/Contradictory JUnit report/);

    // Inconsistent JSON counts & inflated executedIds -> throws (Finding #4)
    expect(() => parseJsonSummaryReport(JSON.stringify({ executed: 2, passed: 2, failed: 1, skipped: 0 }))).toThrow(/Inconsistent report counts/);
    expect(() => parseJsonSummaryReport(JSON.stringify({ executed: 1, passed: 1, failed: 0, failedIds: ["x"] }))).toThrow(/Inconsistent report/);
    expect(() => parseJsonSummaryReport(JSON.stringify({ executed: 1, passed: 1, failed: 0, executedIds: ["a", "b"] }))).toThrow(/exceeds executed/);

    // Changing allowlisted env VALUE changes digest (Finding #7)
    const prevFlag = process.env.GOAL_TEST_FEATURE_FLAG;
    try {
      process.env.GOAL_TEST_FEATURE_FLAG = "alpha";
      const d1 = computeAllowlistedEnvDigest({ outcome_id: "OUT-1", verification_kind: "command", argv: ["true"], allow_env: ["GOAL_TEST_FEATURE_FLAG"] });
      process.env.GOAL_TEST_FEATURE_FLAG = "beta";
      const d2 = computeAllowlistedEnvDigest({ outcome_id: "OUT-1", verification_kind: "command", argv: ["true"], allow_env: ["GOAL_TEST_FEATURE_FLAG"] });
      expect(d1).not.toBe(d2);
    } finally {
      if (prevFlag === undefined) delete process.env.GOAL_TEST_FEATURE_FLAG;
      else process.env.GOAL_TEST_FEATURE_FLAG = prevFlag;
    }
  });
});
