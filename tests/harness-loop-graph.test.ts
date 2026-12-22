import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runFactory } from "../src/factory/orchestrator.ts";
import {
  appendFactoryRunLog,
  auditFactoryRunLog,
  buildFactoryRetro,
  classifyDiffUndoTier,
  classifyFailureLayer,
  computeTaskSpecSliceSha,
  emitPostmortemConstraints,
  makeActionId,
  reconcileFactoryStateOnStartup,
  resolveEffectiveAutonomyRung,
} from "../src/factory/reliability.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { LocalGitVcsAdapter } from "../src/factory/vcs/index.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function makeRepo(vcsProvider: "disabled" | "local-git" = "disabled"): string {
  const dir = createTempStarterRepo("sdd-hlg-");
  tempDirs.push(dir);
  const proj = loadProject(dir);
  proj.config.factory = {
    ...(proj.config.factory ?? {}),
    driver: "mock",
    worktree_isolation: false,
    max_fix_cycles: 3,
    vcs: { provider: vcsProvider, auto_init_git: true, base_branch: "main" },
  };
  fs.writeFileSync(path.join(dir, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Harness / Loop / Graph Upgrades (Approval Package, Incremental REQ Invalidation, Idempotent VCS Actions & Layer Attribution)", () => {
  test("1. PAUSED_AT_GATE emits a self-contained 4-box Human Approval Evidence Package and posts it idempotently to the PR", async () => {
    const dir = makeRepo("local-git");
    const res = await runFactory({
      rootDir: dir,
      driverId: "mock",
      vcsProvider: "local-git",
      enforceStageGatekeepers: false,
    });

    expect(res.status).toBe("PAUSED_AT_GATE");
    expect(res.pausedGate?.approvalPackagePath).toBeTruthy();

    const pkgFull = path.join(dir, res.pausedGate!.approvalPackagePath!);
    expect(fs.existsSync(pkgFull)).toBe(true);
    const md = fs.readFileSync(pkgFull, "utf8");
    expect(md).toContain("## 1. Artifact Under Review");
    expect(md).toContain("## 2. Traceable Sources, Decisions & ADRs");
    expect(md).toContain("## 3. Checks & Cross-Driver Verdicts Already Performed");
    expect(md).toContain("## 4. Open Caveats, Risks & Uncertainties");
    expect(md).toContain("Artifact Version (SHA)");

    // Running again while still paused at the exact same gate & SHA must NOT post a duplicate PR comment
    const commentsAfterFirst = res.pullRequest?.comments.length ?? 0;
    const res2 = await runFactory({
      rootDir: dir,
      driverId: "mock",
      vcsProvider: "local-git",
      enforceStageGatekeepers: false,
    });
    expect(res2.status).toBe("PAUSED_AT_GATE");
    expect(res2.pullRequest?.comments.length).toBe(commentsAfterFirst);
  });

  test("2. Per-REQ incremental dependency invalidation resets only affected tasks + transitive dependents while preserving green waves", () => {
    const dir = makeRepo("disabled");
    const proj = loadProject(dir);
    const specPath = path.join(dir, proj.context.artifacts!.spec_path!);

    // Write a clean spec with REQ-01 and REQ-02
    fs.writeFileSync(
      specPath,
      `# Spec\n\n## Assumptions\n- Deterministic UTC.\n\n## Functional Requirements\n- REQ-01: Deduplicate customers by updated_at.\n- REQ-02: Compute net revenue with non-negative clamp.\n`,
      "utf8",
    );

    const fresh = loadProject(dir);
    fresh.context.tasks = [
      {
        id: "T-01",
        title: "Customer dedup (REQ-01)",
        slice_type: "vertical_slice",
        seam: "dedupCustomers",
        status: "done",
        blocked_by: [],
        output_paths: ["src/dedup.ts"],
        spec_refs: ["REQ-01"],
      },
      {
        id: "T-02",
        title: "Net revenue (REQ-02, independent)",
        slice_type: "vertical_slice",
        seam: "computeNetRevenue",
        status: "done",
        blocked_by: [],
        output_paths: ["src/revenue.ts"],
        spec_refs: ["REQ-02"],
      },
      {
        id: "T-03",
        title: "Downstream mart (depends on T-01)",
        slice_type: "vertical_slice",
        seam: "buildMart",
        status: "done",
        blocked_by: ["T-01"],
        output_paths: ["src/mart.ts"],
        spec_refs: ["REQ-02"],
      },
    ];
    for (const t of fresh.context.tasks) {
      t.spec_slice_sha = computeTaskSpecSliceSha(fresh, t);
    }
    persistContext(dir, fresh.context);

    // Edit ONLY REQ-01 (REQ-02 is untouched)
    const updatedSpec = fs
      .readFileSync(specPath, "utf8")
      .replace("Deduplicate customers by updated_at.", "Deduplicate customers by updated_at DESC, segment ASC.");
    fs.writeFileSync(specPath, updatedSpec, "utf8");

    // Startup reconciliation detects REQ-01 drift -> invalidates T-01 (direct) and T-03 (transitive), preserves T-02!
    const reloaded = loadProject(dir);
    const rec = reconcileFactoryStateOnStartup(dir, reloaded);
    expect(rec.invalidatedTasks).toEqual(["T-01", "T-03"]);
    expect(reloaded.context.tasks.find((t) => t.id === "T-01")?.status).toBe("ready");
    expect(reloaded.context.tasks.find((t) => t.id === "T-02")?.status).toBe("done");
    expect(reloaded.context.tasks.find((t) => t.id === "T-03")?.status).toBe("pending");
    expect(reloaded.context.tasks.find((t) => t.id === "T-03")?.invalidated_reason).toContain("T-01");
  });

  test("3. Idempotent VCS action IDs prevent duplicate comments, approvals, and commits on crash/retry", () => {
    const dir = makeRepo("local-git");
    const vcs = new LocalGitVcsAdapter({ auto_init_git: true, base_branch: "main" });
    let pr = vcs.ensureChangePr({ rootDir: dir, initiativeId: "idemp-test", title: "Idempotency Test" });

    const commentId = makeActionId(["review", "stage-5", "cycle-1"]);
    pr = vcs.postComment({
      rootDir: dir,
      pr,
      actionId: commentId,
      comment: { author: "reviewer", role: "stage_reviewer", stage: "validation", verdict: "PASS", body: "All green" },
    });
    const afterFirstComment = pr.comments.length;

    // Replay same comment actionId (simulating crash before caller saved state)
    pr = vcs.postComment({
      rootDir: dir,
      pr,
      actionId: commentId,
      comment: { author: "reviewer", role: "stage_reviewer", stage: "validation", verdict: "PASS", body: "All green" },
    });
    expect(pr.comments.length).toBe(afterFirstComment);

    const approveId = makeActionId(["approve", "gate_3_spec", "sha-abc"]);
    pr = vcs.recordApproval({ rootDir: dir, pr, gateId: "gate_3_spec", actor: "lead", actionId: approveId });
    const afterFirstApproval = pr.approvals.length;
    const afterApprovalComments = pr.comments.length;

    // Replay same approval actionId -> zero duplicate approval or comment
    pr = vcs.recordApproval({ rootDir: dir, pr, gateId: "gate_3_spec", actor: "lead", actionId: approveId });
    expect(pr.approvals.length).toBe(afterFirstApproval);
    expect(pr.comments.length).toBe(afterApprovalComments);
  });

  test("4. Factory retro attributes failures to Harness/Loop/Graph layers and computes cost-per-accepted & self-recovery rate", () => {
    expect(classifyFailureLayer("issue:standards", "Raw PII email leaked in fixture").layer).toBe("Harness");
    expect(classifyFailureLayer("RUN_FIX_CYCLE", "STALLED after max_fix_cycles").layer).toBe("Loop");
    expect(classifyFailureLayer("issue:spec", "Stale OpenSpec projection drifted").layer).toBe("Graph");

    const dir = makeRepo("disabled");
    const proj = loadProject(dir);
    proj.context.tasks = [
      { id: "T-01", title: "A", slice_type: "vertical_slice", status: "done", blocked_by: [], output_paths: ["src/a.ts"] },
      { id: "T-02", title: "B", slice_type: "vertical_slice", status: "done", blocked_by: [], output_paths: ["src/b.ts"] },
    ];
    proj.context.issues = [
      { id: "REV-1", axis: "standards", severity: "blocking", description: "Raw PII in test fixture", status: "fixed" },
      { id: "REV-2", axis: "spec", severity: "blocking", description: "Stale spec projection", status: "fixed" },
    ];
    persistContext(dir, proj.context);

    const auditDir = path.join(dir, ".sdd/audit");
    fs.mkdirSync(auditDir, { recursive: true });
    fs.writeFileSync(
      path.join(auditDir, "factory-timeline.json"),
      JSON.stringify(
        {
          runId: "factory-retro-test",
          timeline: [
            {
              timestamp: new Date().toISOString(),
              step: 1,
              action: "REVIEW_STANDARDS(cycle=1)",
              role: "reviewer_standards",
              model: "gpt-5.4",
              verdict: "FAIL",
              durationMs: 100,
              usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200, costUsd: 0.1, source: "cli" },
              summary: "Raw PII in test fixture",
            },
            {
              timestamp: new Date().toISOString(),
              step: 2,
              action: "FIX_CYCLE(1/3)",
              role: "implementer",
              model: "sonnet",
              verdict: "PASS",
              durationMs: 200,
              usage: { inputTokens: 2000, outputTokens: 400, totalTokens: 2400, costUsd: 0.3, source: "cli" },
              summary: "Fixed PII fixture",
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const retro = buildFactoryRetro(dir, loadProject(dir));
    expect(retro.acceptedArtifacts).toBe(2);
    expect(retro.costPerAcceptedArtifactUsd).toBe(0.2); // $0.40 / 2 accepted tasks
    expect(retro.selfRecoveryRate).toBe(100);
    expect(retro.layerBreakdown.map((l) => l.layer)).toContain("Harness");
    expect(retro.layerBreakdown.map((l) => l.layer)).toContain("Graph");
  });

  test("5. Autonomy rungs price gates by cost-to-undo: draft parks once before merge, autopilot steps down on live/PII, investigate stays read-only", async () => {
    // 5a. autopilot auto-steps down to draft when odps.yaml has status: active or PII candidates exist
    const dir = makeRepo("local-git");
    const rungCheck = resolveEffectiveAutonomyRung(dir, loadProject(dir), "autopilot");
    expect(rungCheck.requested).toBe("autopilot");
    expect(rungCheck.effective).toBe("draft");
    expect(rungCheck.steppedDownReason).toContain("odps.status=active");

    // 5b. draft finishes ALL reversible work (code, review, verify, open PR + Approval Package) and parks ONCE at gate_6_promote
    const resDraft = await runFactory({
      rootDir: dir,
      driverId: "mock",
      vcsProvider: "local-git",
      autonomyRung: "draft",
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
    });
    expect(resDraft.status).toBe("PAUSED_AT_GATE");
    expect(resDraft.pausedGate?.gateId).toBe("gate_6_promote");
    expect(resDraft.pausedGate?.approvalPackagePath).toBeTruthy();
    expect(resDraft.pullRequest?.status).toBe("open"); // NOT merged!
    expect(loadProject(dir).context.tasks.every((t) => t.status === "done")).toBe(true);

    // 5c. investigate runs discovery/requirements read-only, then stops cleanly before specification/coding and never opens a PR
    const invDir = makeRepo("local-git");
    const invProj = loadProject(invDir);
    invProj.config.governance.profile = "fast";
    fs.writeFileSync(path.join(invDir, ".sdd/config.yaml"), Bun.YAML.stringify(invProj.config, null, 2), "utf8");
    invProj.context.stage.current = "discovery";
    invProj.context.stage.status = "in_progress";
    invProj.context.checks.explainer = { status: "not_run", ran_at: null, failures: [] };
    invProj.context.checks.interviewer = { status: "not_run", ran_at: null, failures: [] };
    invProj.context.discovery = { entities: [], seams: [], risks: [], open_questions: [] };
    persistContext(invDir, invProj.context);

    const resInv = await runFactory({
      rootDir: invDir,
      driverId: "mock",
      vcsProvider: "local-git",
      autonomyRung: "investigate",
      enforceStageGatekeepers: false,
    });
    expect(resInv.status).toBe("PAUSED_AT_GATE");
    expect(resInv.pausedGate?.gateId).toBe("gate_2_requirements");
    expect(resInv.pausedGate?.escalatedBy[0]).toContain("investigate");
    expect(resInv.pullRequest).toBeUndefined();
  });

  test("6. Pre-flight $0.00 change check (--if-changed) exits NO_CHANGE without invoking workers when nothing moved, and re-runs once a file changes", async () => {
    const dir = makeRepo("disabled");
    let workerCalls = 0;

    // First run executes normally and saves last-run-fingerprint.txt
    const first = await runFactory({
      rootDir: dir,
      driverId: "mock",
      autonomyRung: "full-autopilot",
      ifChanged: true,
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
      mockHandler: async () => {
        workerCalls++;
        return { ok: true, summary: "done", durationMs: 1 };
      },
    });
    expect(first.status).toBe("DONE");
    expect(workerCalls).toBeGreaterThan(0);

    // Second run with zero edits -> instant NO_CHANGE with zero worker calls ($0.00)
    const callsBeforeSecond = workerCalls;
    const second = await runFactory({
      rootDir: dir,
      driverId: "mock",
      autonomyRung: "full-autopilot",
      ifChanged: true,
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
      mockHandler: async () => {
        workerCalls++;
        return { ok: true, summary: "should not run", durationMs: 1 };
      },
    });
    expect(second.status).toBe("NO_CHANGE");
    expect(second.stepsExecuted).toBe(0);
    expect(workerCalls).toBe(callsBeforeSecond);

    // Edit a file under src/ -> fingerprint changes -> third run proceeds!
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/new-feature.ts"), "export const v = 2;\n", "utf8");
    const third = await runFactory({
      rootDir: dir,
      driverId: "mock",
      autonomyRung: "full-autopilot",
      ifChanged: true,
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
    });
    expect(third.status).toBe("DONE");
  });

  test("7. Factory retro audits uncached input token waste and flags top expensive steps with SLICE/SCRIPT/LOWER_EFFORT", () => {
    const dir = makeRepo("disabled");
    const auditDir = path.join(dir, ".sdd/audit");
    fs.mkdirSync(auditDir, { recursive: true });
    fs.writeFileSync(
      path.join(auditDir, "factory-timeline.json"),
      JSON.stringify({
        runId: "factory-cache-audit",
        timeline: [
          {
            timestamp: new Date().toISOString(),
            step: 1,
            action: "WAVE_1_TASK",
            role: "implementer",
            model: "claude-sonnet-4-6",
            verdict: "PASS",
            durationMs: 500,
            usage: { inputTokens: 85000, cacheReadTokens: 5000, outputTokens: 2000, totalTokens: 92000, costUsd: 0.28, source: "cli" },
            summary: "Implemented slice",
          },
          {
            timestamp: new Date().toISOString(),
            step: 2,
            action: "REVIEW_STANDARDS(cycle=1)",
            role: "reviewer_standards",
            model: "gpt-5.4",
            verdict: "FAIL",
            durationMs: 300,
            usage: { inputTokens: 8000, cacheReadTokens: 0, outputTokens: 500, totalTokens: 8500, costUsd: 0.04, source: "cli" },
            summary: "Found raw PII in test",
          },
        ],
      }),
      "utf8",
    );

    const retro = buildFactoryRetro(dir, loadProject(dir));
    expect(retro.tokenEfficiency.inputTokens).toBeGreaterThan(80000);
    expect(retro.tokenEfficiency.outputSharePct).toBeLessThan(5);
    expect(retro.tokenEfficiency.topExpensiveSteps[0].suggestion).toBe("SLICE");
    expect(retro.tokenEfficiency.topExpensiveSteps[1].suggestion).toBe("SCRIPT");
    expect(retro.recommendations.some((r) => r.includes("[Efficiency]"))).toBe(true);
  });

  test("8. Cross-run ledger (factory-runs.tsv) logs every run including NO_CHANGE and flags wasteful/failing schedules in factory retro", async () => {
    const dir = makeRepo("disabled");

    // First run logs DONE; second run (--if-changed) logs NO_CHANGE
    await runFactory({
      rootDir: dir,
      driverId: "mock",
      autonomyRung: "full-autopilot",
      ifChanged: true,
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
    });
    await runFactory({
      rootDir: dir,
      driverId: "mock",
      autonomyRung: "full-autopilot",
      ifChanged: true,
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
    });

    const logPath = path.join(dir, ".sdd/audit/factory-runs.tsv");
    expect(fs.existsSync(logPath)).toBe(true);
    const initialAudit = auditFactoryRunLog(dir)!;
    expect(initialAudit.loggedRuns).toBe(2);
    expect(initialAudit.noChangeCount).toBe(1);
    expect(initialAudit.verdict).toBe("KEEP");

    // Simulate 19 more NO_CHANGE ticks (20/21 = 95.2% NO_CHANGE -> SLOW_DOWN)
    for (let i = 0; i < 19; i++) {
      appendFactoryRunLog(dir, {
        runId: `noop-${i}`,
        initiativeId: "example-sdd-project",
        status: "NO_CHANGE",
        driver: "mock",
        rung: "draft",
        steps: 0,
        fixCycles: 0,
        tokens: 0,
        costUsd: 0,
        note: "unchanged",
      });
    }
    const slowRetro = buildFactoryRetro(dir, loadProject(dir));
    expect(slowRetro.scheduleHealth?.verdict).toBe("SLOW_DOWN");
    expect(slowRetro.recommendations.some((r) => r.includes("[Schedule] SLOW_DOWN"))).toBe(true);

    // Simulate 5 failed runs (>10% FAIL -> PAUSE_FAILING)
    for (let i = 0; i < 5; i++) {
      appendFactoryRunLog(dir, {
        runId: `fail-${i}`,
        initiativeId: "example-sdd-project",
        status: "ENVIRONMENT_FAILURE",
        driver: "claude-cli",
        rung: "draft",
        steps: 1,
        fixCycles: 0,
        tokens: 100,
        costUsd: 0.01,
        note: "auth expired",
      });
    }
    const failAudit = auditFactoryRunLog(dir)!;
    expect(failAudit.verdict).toBe("PAUSE_FAILING");
  });

  test("9. Diff-based undo-cost classifier distinguishes NO_UNDO, CLEANUP_UNDO, and ONE_CLICK_UNDO deterministically", () => {
    const noUndo = classifyDiffUndoTier(["migrations/002_add_idx.sql", "docs/README.md"]);
    expect(noUndo.tier).toBe("NO_UNDO");
    expect(noUndo.policy).toBe("human_signoff_required");

    const contractUndo = classifyDiffUndoTier(["odps.yaml", "contracts/odcs/orders.odcs.yaml"]);
    expect(contractUndo.tier).toBe("NO_UNDO");

    const cleanup = classifyDiffUndoTier(["src/pipeline.ts", "tests/pipeline.test.ts"]);
    expect(cleanup.tier).toBe("CLEANUP_UNDO");
    expect(cleanup.policy).toBe("green_tests_and_independent_reviewer");

    const oneClick = classifyDiffUndoTier(["docs/SOLUTION-ARCHITECTURE.md", "README.md"]);
    expect(oneClick.tier).toBe("ONE_CLICK_UNDO");
    expect(oneClick.policy).toBe("auto_ship_on_green");
  });

  test("10. Mechanical frozen-node fence catches a Stage 5 fix worker mutating an already-verified preserveVerified file", async () => {
    const dir = makeRepo("disabled");
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/dedup.ts"), "export const dedup = () => 'clean';\n", "utf8");
    fs.writeFileSync(path.join(dir, "src/mart.ts"), "export const mart = () => 'buggy';\n", "utf8");

    const proj = loadProject(dir);
    proj.context.stage.current = "validation";
    proj.context.stage.status = "in_progress";
    proj.context.tasks = [
      {
        id: "T-01",
        title: "Clean dedup slice (frozen)",
        slice_type: "vertical_slice",
        seam: "dedup",
        status: "done",
        blocked_by: [],
        output_paths: ["src/dedup.ts"],
      },
      {
        id: "T-02",
        title: "Buggy mart slice (target)",
        slice_type: "vertical_slice",
        seam: "mart",
        status: "done",
        blocked_by: ["T-01"],
        output_paths: ["src/mart.ts"],
      },
    ];
    proj.context.issues = [
      {
        id: "REV-1",
        axis: "standards",
        severity: "blocking",
        description: "Fix SQL bug in src/mart.ts",
        evidence: "src/mart.ts:1",
        status: "open",
      },
    ];
    persistContext(dir, proj.context);

    let fixCalls = 0;
    const rogueFixDriver: WorkerDriver = {
      id: "mock",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        if (brief.stage === "fix_cycle") {
          fixCalls++;
          // Rogue worker illegally mutates frozen src/dedup.ts outside targetFiles!
          fs.writeFileSync(path.join(dir, "src/dedup.ts"), "export const dedup = () => 'corrupted';\n", "utf8");
          return { ok: true, summary: "Claimed fix complete", durationMs: 2 };
        }
        return {
          ok: false,
          summary: "Still blocked",
          durationMs: 2,
          issues: [
            {
              id: "REV-1",
              axis: "standards",
              severity: "blocking",
              description: "Fix SQL bug in src/mart.ts",
              evidence: "src/mart.ts:1",
              status: "open",
            },
          ],
        };
      },
    };

    const res = await runFactory({
      rootDir: dir,
      driver: rogueFixDriver,
      driverId: "mock",
      enforceStageGatekeepers: false,
      maxSteps: 6,
    });

    expect(fixCalls).toBeGreaterThanOrEqual(1);
    const fixEntry = res.timeline.find((e) => e.action.startsWith("FIX_CYCLE"));
    expect(fixEntry?.verdict).toBe("FAIL");
    expect(fixEntry?.summary).toContain("FENCE VIOLATION");
    expect(fixEntry?.summary).toContain("src/dedup.ts");

    const after = loadProject(dir);
    expect((after.context.issues ?? []).some((i) => String(i.id).startsWith("FENCE-"))).toBe(true);
    expect((after.context.rejected_approaches ?? []).some((r) => r.rejection_reason.includes("src/dedup.ts"))).toBe(true);
  });

  test("11. Stage 7 emitPostmortemConstraints writes human-reviewable .sdd/audit/postmortem-constraints.yaml without mutating rules", () => {
    const dir = makeRepo("disabled");
    const constitutionBefore = fs.readFileSync(path.join(dir, ".sdd/constitution.md"), "utf8");
    const proj = loadProject(dir);
    proj.context.issues = [
      { id: "REV-1", axis: "standards", severity: "blocking", description: "Raw PII in test fixture", status: "fixed" },
      { id: "REV-2", axis: "standards", severity: "blocking", description: "Raw PII in second test", status: "fixed" },
      { id: "REV-3", axis: "spec", severity: "blocking", description: "Stale spec projection", status: "fixed" },
      { id: "REV-4", axis: "spec", severity: "blocking", description: "Missing REQ-05 mapping", status: "fixed" },
    ];
    persistContext(dir, proj.context);

    const retro = buildFactoryRetro(dir, loadProject(dir));
    const draft = emitPostmortemConstraints(dir, loadProject(dir), retro);
    expect(draft.relativePath).toBe(".sdd/audit/postmortem-constraints.yaml");
    expect(draft.upgradeCount).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(path.join(dir, draft.relativePath))).toBe(true);
    expect(draft.yaml).toContain("NEVER auto-applied");
    expect(draft.yaml).toContain("src/gatekeeper.ts");
    // Constitution itself is completely untouched
    expect(fs.readFileSync(path.join(dir, ".sdd/constitution.md"), "utf8")).toBe(constitutionBefore);
  });
});
