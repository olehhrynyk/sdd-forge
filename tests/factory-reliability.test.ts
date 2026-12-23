import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runFactory } from "../src/factory/orchestrator.ts";
import {
  buildFactoryRetro,
  classifyWorkerFailure,
  computeStageArtifactSha,
  extractTargetAndPreservedScope,
  reconcileFactoryStateOnStartup,
} from "../src/factory/reliability.ts";
import { approveGate, persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function makeRepo(): string {
  const dir = createTempStarterRepo("sdd-rel-");
  tempDirs.push(dir);
  const proj = loadProject(dir);
  proj.config.factory = {
    ...(proj.config.factory ?? {}),
    driver: "mock",
    worktree_isolation: false,
    max_fix_cycles: 3,
    vcs: { provider: "disabled" },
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

describe("Agent Reliability Architecture (Artifact-Bound Approvals, Stall Detection, Env vs Defect, Rejected Ledger, Targeted Returns, Reconciliation & Retro)", () => {
  test("1. Artifact-hash-bound approvals invalidate stale gate & phase review when spec.md is edited after sign-off", () => {
    const dir = makeRepo();

    // Approve Gate 3 -> stamps artifact_sha of spec.md + design.md
    const approvedCtx = approveGate(dir, "gate_3_spec", "tech-lead", "Looks good");
    expect(approvedCtx.gates.gate_3_spec.status).toBe("approved");
    expect(approvedCtx.gates.gate_3_spec.artifact_sha).toBeTruthy();

    // Also stamp a passed phase review for specification
    const proj1 = loadProject(dir);
    proj1.context.phase_reviews = {
      specification: {
        status: "pass",
        reviewer_driver: "codex-cli",
        reviewer_model: "gpt-5.4",
        reviewed_at: new Date().toISOString(),
        artifact_sha: computeStageArtifactSha(dir, proj1, "specification"),
      },
    };
    persistContext(dir, proj1.context);

    // Clean startup reconciliation keeps both valid
    const cleanRec = reconcileFactoryStateOnStartup(dir, loadProject(dir));
    expect(cleanRec.invalidatedGates).toEqual([]);
    expect(cleanRec.invalidatedReviews).toEqual([]);

    // Now mutate spec.md AFTER approval -> startup reconciliation MUST invalidate both!
    const specRel = proj1.context.artifacts?.spec_path!;
    fs.appendFileSync(path.join(dir, specRel), "\n- REQ-99: Sneaky post-approval edit.\n", "utf8");

    const driftedProj = loadProject(dir);
    const driftRec = reconcileFactoryStateOnStartup(dir, driftedProj);
    expect(driftRec.invalidatedGates).toContain("gate_3_spec");
    expect(driftRec.invalidatedReviews).toContain("specification");
    expect(driftedProj.context.gates.gate_3_spec.status).toBe("pending");
    expect(driftedProj.context.gates.gate_3_spec.invalidated_reason).toContain("Artifact drifted");
    expect(driftedProj.context.phase_reviews?.specification.status).toBe("stale");
  });

  test("2. Startup recovery-as-reconciliation cleans orphaned .sdd/worktrees/* directories from crashed runs", () => {
    const dir = makeRepo();
    const orphanDir = path.join(dir, ".sdd/worktrees/factory-crashed-t-01");
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, "leftover.txt"), "orphan", "utf8");

    const rec = reconcileFactoryStateOnStartup(dir, loadProject(dir));
    expect(rec.orphanedWorktreesCleaned).toBe(1);
    expect(fs.existsSync(orphanDir)).toBe(false);
  });

  test("3. Environment/timeout failures halt cleanly as ENVIRONMENT_FAILURE instead of burning code-fix cycles", async () => {
    const dir = makeRepo();
    const proj = loadProject(dir);
    proj.context.stage.current = "discovery";
    proj.context.stage.status = "in_progress";
    proj.context.checks.explainer = { status: "not_run" };
    persistContext(dir, proj.context);

    expect(classifyWorkerFailure("ERROR: model not supported when using Codex with ChatGPT", 1, false)).toBe("environment");
    expect(classifyWorkerFailure("claude-cli timed out after 300s", 124, true)).toBe("timeout");
    expect(classifyWorkerFailure("Missing PRIMARY KEY on mart table", 1, false)).toBe("defect");

    const envFailingDriver: WorkerDriver = {
      id: "claude-cli",
      async dispatch(): Promise<WorkerResult> {
        return {
          ok: false,
          summary: "Auth expired",
          error: "HTTP 401 authentication failed",
          failureKind: "environment",
          durationMs: 5,
        };
      },
    };

    const res = await runFactory({
      rootDir: dir,
      driver: envFailingDriver,
      driverId: "claude-cli",
      enforceStageGatekeepers: false,
    });
    expect(res.status).toBe("ENVIRONMENT_FAILURE");
    expect(res.blockedReason).toContain("[environment]");
    expect(res.fixCyclesUsed).toBe(0);
  });

  test("4 & 5. Stage 5 detects STALLED fix loop, passes targeted preserveVerified scope, and records rejected_approaches", async () => {
    const dir = makeRepo();
    const proj = loadProject(dir);
    proj.context.stage.current = "validation";
    proj.context.stage.status = "in_progress";
    proj.context.tasks = [
      {
        id: "T-01",
        title: "Clean dedup seam",
        slice_type: "vertical_slice",
        seam: "deduplicateCustomers",
        status: "done",
        blocked_by: [],
        output_paths: ["src/dedup.ts", "tests/dedup.test.ts"],
        spec_refs: ["REQ-01"],
      },
      {
        id: "T-02",
        title: "Reconcile script",
        slice_type: "verification",
        seam: "reconcileMart",
        status: "done",
        blocked_by: ["T-01"],
        output_paths: ["scripts/reconcile-local.ts"],
        spec_refs: ["REQ-02"],
      },
    ];
    persistContext(dir, proj.context);

    // Verify targeted return extraction preserves T-01 files when only scripts/reconcile-local.ts is cited
    const scope = extractTargetAndPreservedScope(loadProject(dir), [
      { evidence: "scripts/reconcile-local.ts:42", description: "Missing phone regex" },
    ]);
    expect(scope.targetFiles).toEqual(["scripts/reconcile-local.ts"]);
    expect(scope.preserveVerified).toEqual(["src/dedup.ts", "tests/dedup.test.ts"]);

    const seenFixBriefs: WorkerBrief[] = [];
    const res = await runFactory({
      rootDir: dir,
      driverId: "mock",
      detectStalls: true,
      enforceStageGatekeepers: false,
      mockHandler: async (brief) => {
        if (brief.role === "reviewer_standards") {
          return {
            ok: false,
            durationMs: 2,
            summary: "Missing phone regex",
            issues: [
              {
                id: "REV-1",
                axis: "standards",
                severity: "blocking",
                description: "Missing phone regex in scripts/reconcile-local.ts",
                evidence: "scripts/reconcile-local.ts:42",
                status: "open",
              },
            ],
          };
        }
        if (brief.stage === "fix_cycle") {
          seenFixBriefs.push(brief);
          // No file change on disk -> triggers STALLED on the very next review cycle!
          return { ok: true, durationMs: 2, summary: "Tried regex tweak without editing file" };
        }
        return { ok: true, durationMs: 2, summary: "ok" };
      },
    });

    // Stopped after 1 fix cycle instead of wasting all 3 cycles!
    expect(res.status).toBe("STALLED");
    expect(res.fixCyclesUsed).toBe(1);
    expect(seenFixBriefs).toHaveLength(1);
    expect(seenFixBriefs[0].preserveVerified).toEqual(["src/dedup.ts", "tests/dedup.test.ts"]);

    // Rejected approach was persisted in context.yaml
    const after = loadProject(dir);
    expect(after.context.rejected_approaches?.length).toBe(1);
    expect(after.context.rejected_approaches?.[0].scope).toBe("validation");
    expect(after.context.rejected_approaches?.[0].approach).toContain("Tried regex tweak");

    // 6. Operational retro summarizes hotspots, rejected approaches, and spend cleanly
    const retro = buildFactoryRetro(dir, after);
    expect(retro.runsAnalyzed).toBe(1);
    expect(retro.totalFixCycles).toBe(1);
    expect(retro.rejectedApproachCount).toBe(1);
    expect(retro.failureHotspots.length).toBeGreaterThan(0);
    expect(retro.recommendations.length).toBeGreaterThan(0);
  });
});
