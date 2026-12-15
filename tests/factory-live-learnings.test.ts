import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runFactory } from "../src/factory/orchestrator.ts";
import {
  archiveResolvedIssues,
  classifyWorkerFailure,
  computeStageArtifactSha,
  isSandboxNetworkError,
  reconcileFactoryStateOnStartup,
} from "../src/factory/reliability.ts";
import { approveGate, persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function makeRepo(): string {
  const dir = createTempStarterRepo("sdd-learnings-");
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

describe("Live Factory Run Learnings (Convergent Review, Wave Escape Hatch, Draft Policy, Tight SHA, Issue Archival, Sandbox Fallback)", () => {
  test("1 & 3. Convergent PHASE_REVIEW (Cycle 1 exhaustive -> Cycle 2 convergent) + --rung draft policy note + .sdd/tickets auto-injection", async () => {
    const dir = makeRepo();
    fs.mkdirSync(path.join(dir, ".sdd/tickets"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".sdd/tickets/TICKET-001.md"), "# Ticket 001\nBuild weather forecast mart.\n", "utf8");

    const proj = loadProject(dir);
    proj.context.stage.current = "planning";
    proj.context.stage.status = "awaiting_gate";
    proj.context.gates.gate_1_discovery = { status: "approved", actor: "autonomous:factory", approved_at: new Date().toISOString() };
    proj.context.gates.gate_2_requirements = { status: "approved", actor: "autonomous:factory", approved_at: new Date().toISOString() };
    proj.context.gates.gate_3_spec = { status: "approved", actor: "autonomous:factory", approved_at: new Date().toISOString() };
    proj.context.gates.gate_4_plan = { status: "pending" };
    proj.context.phase_reviews = {
      discovery: { status: "pass", artifact_sha: computeStageArtifactSha(dir, proj, "discovery") },
      requirements: { status: "pass", artifact_sha: computeStageArtifactSha(dir, proj, "requirements") },
      specification: { status: "pass", artifact_sha: computeStageArtifactSha(dir, proj, "specification") },
    };
    persistContext(dir, proj.context);

    const reviewBriefs: WorkerBrief[] = [];
    let reviewCalls = 0;

    const customReviewer: WorkerDriver = {
      id: "codex-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        reviewBriefs.push(brief);
        reviewCalls++;
        if (reviewCalls === 1) {
          return {
            ok: false,
            summary: "Found missing output_paths on T-01",
            durationMs: 10,
            issues: [
              {
                id: "REV-PLAN-1",
                axis: "spec",
                severity: "blocking",
                description: "T-01 output_paths missing tests/t01.test.ts",
                evidence: ".sdd/context.yaml:22",
                status: "open",
              },
            ],
          };
        }
        return { ok: true, summary: "REV-PLAN-1 resolved; planning clean.", durationMs: 10, issues: [] };
      },
    };

    const customAuthor: WorkerDriver = {
      id: "mock",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        if (brief.stage === "phase_fix:planning") {
          // Mutate tasks.md slightly so diff changes between cycles
          const p = loadProject(dir);
          const tasksPath = path.join(dir, p.context.artifacts?.tasks_path ?? ".sdd/specs/default/tasks.md");
          if (fs.existsSync(tasksPath)) fs.appendFileSync(tasksPath, "\n<!-- fixed REV-PLAN-1 -->\n", "utf8");
          return { ok: true, summary: "Fixed REV-PLAN-1", durationMs: 10 };
        }
        return { ok: true, summary: `Mock ${brief.stage} ok`, durationMs: 10 };
      },
    };

    const res = await runFactory({
      rootDir: dir,
      driver: customAuthor,
      roleDriverInstances: { stage_reviewer: customReviewer },
      autonomyRung: "draft",
      reviewEveryPhase: true,
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
      maxSteps: 4,
    });

    expect(reviewBriefs.length).toBeGreaterThanOrEqual(2);
    // Cycle 1: exhaustive audit + draft rung autonomy policy + ticket pointer auto-injected
    expect(reviewBriefs[0].objective).toContain("single exhaustive pass");
    expect(reviewBriefs[0].objective).toContain("Autonomy Policy: Active rung is 'draft'");
    expect(reviewBriefs[0].pointers).toContain(".sdd/tickets/TICKET-001.md");

    // Cycle 2: convergent re-review referencing exact prior blocking ID
    expect(reviewBriefs[1].objective).toContain("CONVERGENT RE-REVIEW (Cycle 2)");
    expect(reviewBriefs[1].objective).toContain("[REV-PLAN-1]");
    expect(reviewBriefs[1].objective).toContain("Autonomy Policy: Active rung is 'draft'");
    expect(res.timeline.some((t) => t.action === "PHASE_REVIEW(planning)" && t.verdict === "PASS")).toBe(true);

    // Resolved REV-PLAN-1 should have been auto-archived to resolved-issues.jsonl on clean pass
    const archiveFile = path.join(dir, ".sdd/audit/resolved-issues.jsonl");
    expect(fs.existsSync(archiveFile)).toBe(true);
    expect(fs.readFileSync(archiveFile, "utf8")).toContain("REV-PLAN-1");
  });

  test("2. WAVE_FIX cross-task shared-root-cause escape hatch expands outputPaths with reviewer-cited files while blocking immutable governance files", async () => {
    const dir = makeRepo();
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/shared_store.ts"), "export const schema = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, "src/task_b.ts"), "export const b = 2;\n", "utf8");
    fs.writeFileSync(path.join(dir, "tests/task_b.test.ts"), "export {};\n", "utf8");

    const proj = loadProject(dir);
    proj.context.stage.current = "implementation";
    proj.context.stage.status = "in_progress";
    proj.context.gates.gate_1_discovery = { status: "approved", actor: "autonomous:factory", approved_at: new Date().toISOString() };
    proj.context.gates.gate_2_requirements = { status: "approved", actor: "autonomous:factory", approved_at: new Date().toISOString() };
    proj.context.gates.gate_3_spec = { status: "approved", actor: "autonomous:factory", approved_at: new Date().toISOString() };
    proj.context.gates.gate_4_plan = { status: "approved", actor: "autonomous:factory", approved_at: new Date().toISOString() };
    proj.context.tasks = [
      {
        id: "T-01",
        title: "Shared store",
        status: "done",
        blocked_by: [],
        output_paths: ["src/shared_store.ts"],
      },
      {
        id: "T-02",
        title: "Consumer B",
        status: "ready",
        blocked_by: ["T-01"],
        output_paths: ["src/task_b.ts", "tests/task_b.test.ts"],
      },
    ];
    persistContext(dir, proj.context);

    const waveReviewBriefs: WorkerBrief[] = [];
    const waveFixBriefs: WorkerBrief[] = [];
    const events: string[] = [];
    let waveRevCount = 0;

    const implDriver: WorkerDriver = {
      id: "mock",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        if (brief.stage.startsWith("wave_fix:")) {
          waveFixBriefs.push(brief);
          fs.appendFileSync(path.join(dir, "src/shared_store.ts"), "// fixed\n", "utf8");
          return { ok: true, summary: "Fixed shared store + consumer", durationMs: 10 };
        }
        return { ok: true, summary: `Executed ${brief.stage}`, durationMs: 10 };
      },
    };

    const revDriver: WorkerDriver = {
      id: "codex-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        waveReviewBriefs.push(brief);
        waveRevCount++;
        if (waveRevCount === 1) {
          return {
            ok: false,
            summary: "Shared store mismatch in src/shared_store.ts",
            durationMs: 10,
            issues: [
              {
                id: "REV-W1-1",
                axis: "spec",
                severity: "blocking",
                description: "src/shared_store.ts missing index required by T-02 (see .sdd/constitution.md and .sdd/config.yaml)",
                evidence: "src/shared_store.ts:1; src/task_b.ts:1",
                status: "open",
              },
            ],
          };
        }
        return { ok: true, summary: "Wave clean after fix.", durationMs: 10, issues: [] };
      },
    };

    await runFactory({
      rootDir: dir,
      driver: implDriver,
      roleDriverInstances: { stage_reviewer: revDriver },
      reviewEveryPhase: true,
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
      maxSteps: 1,
      onEvent: (line) => events.push(line),
    });

    expect(waveFixBriefs.length).toBe(1);
    // Reviewer-cited src/shared_store.ts was unioned into WAVE_FIX outputPaths
    expect(waveFixBriefs[0].outputPaths).toContain("src/task_b.ts");
    expect(waveFixBriefs[0].outputPaths).toContain("src/shared_store.ts");
    // Immutable governance files MUST NEVER be added to WAVE_FIX outputPaths
    expect(waveFixBriefs[0].outputPaths).not.toContain(".sdd/config.yaml");
    expect(waveFixBriefs[0].outputPaths).not.toContain(".sdd/constitution.md");
    expect(events.some((e) => e.includes("[WAVE-FIX]") && e.includes("src/shared_store.ts"))).toBe(true);

    // Cycle 2 wave review received convergent re-review prompt
    expect(waveReviewBriefs.length).toBe(2);
    expect(waveReviewBriefs[1].objective).toContain("CONVERGENT RE-REVIEW (Cycle 2)");
    expect(waveReviewBriefs[1].objective).toContain("[REV-W1-1]");

    // Passed wave review stamped `reviewed_files` tightly (T-02 is Wave 2 since it depends on T-01)
    const updated = loadProject(dir);
    expect(updated.context.phase_reviews?.wave_2?.reviewed_files).toEqual(["src/task_b.ts", "tests/task_b.test.ts"]);
  });

  test("4. Tight per-stage artifact_sha prevents false STALE badges on discovery, specification, and wave_N", () => {
    const dir = makeRepo();
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/wave1.ts"), "export const w1 = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, "odps.yaml"), "apiVersion: v4.0.0\nkind: DataProduct\nstatus: draft\n", "utf8");

    // Approve Gate 1 & Gate 3
    approveGate(dir, "gate_1_discovery", "human", "ok");
    approveGate(dir, "gate_3_spec", "human", "ok");

    const proj = loadProject(dir);
    proj.context.phase_reviews = {
      wave_1: {
        status: "pass",
        reviewer_driver: "codex-cli",
        reviewer_model: "gpt-5.4",
        reviewed_at: new Date().toISOString(),
        reviewed_files: ["src/wave1.ts"],
        artifact_sha: computeStageArtifactSha(dir, proj, "wave_1", ["src/wave1.ts"]),
      },
    };
    persistContext(dir, proj.context);

    // Downstream mutations that should NOT invalidate earlier stages:
    // (a) Stage 1 resolves open_questions in discovery
    const projMut = loadProject(dir);
    projMut.context.discovery = {
      ...(projMut.context.discovery ?? {}),
      open_questions: [{ id: "Q-99", topic: "freshness", question: "SLA?", status: "resolved" }],
    };
    persistContext(dir, projMut.context);
    // (b) Stage 4 updates odps.yaml
    fs.writeFileSync(path.join(dir, "odps.yaml"), "apiVersion: v4.0.0\nkind: DataProduct\nstatus: active\n", "utf8");
    // (c) Wave 2 creates src/wave2.ts
    fs.writeFileSync(path.join(dir, "src/wave2.ts"), "export const w2 = 2;\n", "utf8");

    const rec1 = reconcileFactoryStateOnStartup(dir, loadProject(dir));
    expect(rec1.invalidatedGates).toEqual([]);
    expect(rec1.invalidatedReviews).toEqual([]);

    // Real mutation to Wave 1's own file MUST still invalidate wave_1!
    fs.appendFileSync(path.join(dir, "src/wave1.ts"), "export const mutated = true;\n", "utf8");
    const rec2 = reconcileFactoryStateOnStartup(dir, loadProject(dir));
    expect(rec2.invalidatedReviews).toContain("wave_1");
  });

  test("5. archiveResolvedIssues moves fixed issues to .sdd/audit/resolved-issues.jsonl while preserving open issues", () => {
    const dir = makeRepo();
    const proj = loadProject(dir);
    proj.context.issues = [
      { id: "REV-1", axis: "standards", severity: "blocking", description: "Fixed one", evidence: "src/a.ts:1", status: "fixed" },
      { id: "REV-2", axis: "spec", severity: "blocking", description: "Still open", evidence: "src/b.ts:2", status: "open" },
    ];
    persistContext(dir, proj.context);

    const loaded = loadProject(dir);
    const out = archiveResolvedIssues(dir, loaded);
    expect(out.archivedCount).toBe(1);
    expect(out.archivePath).toBe(".sdd/audit/resolved-issues.jsonl");
    expect(loaded.context.issues?.map((i) => i.id)).toEqual(["REV-2"]);

    const lines = fs
      .readFileSync(path.join(dir, ".sdd/audit/resolved-issues.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.length).toBe(1);
    expect(lines[0].id).toBe("REV-1");
    expect(lines[0].status).toBe("fixed");
  });

  test("6. Stage 6 runtime_verify detects sandbox network/socket restrictions and automatically retries with verifier_fallback_driver", async () => {
    expect(isSandboxNetworkError("Cannot connect to api.open-meteo.com: Operation not permitted")).toBe(true);
    expect(isSandboxNetworkError("Sandbox network and socket restrictions prevented localhost bind (EPERM)")).toBe(true);
    expect(classifyWorkerFailure("Codex workspace-write sandbox network restriction: Operation not permitted")).toBe("environment");

    const dir = makeRepo();
    const proj = loadProject(dir);
    proj.config.factory = {
      ...(proj.config.factory ?? {}),
      driver: "mock",
      verifier_fallback_driver: "mock",
      worktree_isolation: false,
      vcs: { provider: "disabled" },
    };
    fs.writeFileSync(path.join(dir, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");

    proj.context.stage.current = "validation";
    proj.context.stage.status = "awaiting_gate";
    proj.context.gates.gate_1_discovery = { status: "approved", actor: "human", approved_at: new Date().toISOString() };
    proj.context.gates.gate_2_requirements = { status: "approved", actor: "human", approved_at: new Date().toISOString() };
    proj.context.gates.gate_3_spec = { status: "approved", actor: "human", approved_at: new Date().toISOString() };
    proj.context.gates.gate_4_plan = { status: "approved", actor: "human", approved_at: new Date().toISOString() };
    proj.context.gates.gate_5_review = { status: "approved", actor: "human", approved_at: new Date().toISOString() };
    proj.context.gates.gate_6_promote = { status: "pending" };
    proj.context.tasks = [{ id: "T-01", title: "Done", status: "done", blocked_by: [], output_paths: [] }];
    persistContext(dir, proj.context);

    const events: string[] = [];
    let primaryVerifierCalls = 0;
    let fallbackVerifierCalls = 0;

    const sandboxBlockedCodex: WorkerDriver = {
      id: "codex-cli",
      async dispatch(): Promise<WorkerResult> {
        primaryVerifierCalls++;
        return {
          ok: false,
          failureKind: "environment",
          summary: "Live verification blocked by Codex Seatbelt sandbox network and socket restrictions",
          error: "urllib.error.URLError: <urlopen error [Errno 1] Operation not permitted>",
          durationMs: 15,
        };
      },
    };

    const fallbackDriver: WorkerDriver = {
      id: "mock",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        if (brief.stage === "runtime_verify") {
          fallbackVerifierCalls++;
          expect(brief.objective).toContain("sandbox network/socket restrictions");
          return { ok: true, summary: "Fallback live Stage 6 verification PASSED (all HTTP + localhost checks green).", durationMs: 20 };
        }
        return { ok: true, summary: "ok", durationMs: 5 };
      },
    };

    const res = await runFactory({
      rootDir: dir,
      driver: fallbackDriver,
      roleDriverInstances: { verifier: sandboxBlockedCodex },
      autonomyRung: "draft",
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
      maxSteps: 3,
      onEvent: (line) => events.push(line),
    });

    expect(primaryVerifierCalls).toBe(1);
    expect(fallbackVerifierCalls).toBe(1);
    expect(events.some((e) => e.includes("[VERIFY-FALLBACK]"))).toBe(true);
    expect(res.timeline.some((t) => t.action === "RUN_STAGE(runtime_verify:sandbox_fallback)")).toBe(true);
    expect(res.status).toBe("PAUSED_AT_GATE");
    expect(res.pausedGate?.gateId).toBe("gate_6_promote");
  });
});
