import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { setProjectStack } from "../src/compiler.ts";
import { parseStructuredVerdict } from "../src/factory/drivers/index.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { approveGate, persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function createStrictFreshRepo(): string {
  const tmp = createTempStarterRepo("sdd-cross-driver-");
  tempDirs.push(tmp);
  setProjectStack({ rootDir: tmp, factory: "headless" });

  // Configure strict profile + start at discovery with empty decisions & open_questions
  const proj = loadProject(tmp);
  proj.config.governance.profile = "strict";
  fs.writeFileSync(path.join(tmp, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");

  const ctx = proj.context;
  ctx.stage.current = "discovery";
  ctx.stage.status = "in_progress";
  ctx.decisions = [];
  ctx.discovery.open_questions = [];
  ctx.discovery.assumptions = [];
  ctx.checks = {
    explainer: { status: "pending", ran_at: null, failures: [] },
    interviewer: { status: "pending", ran_at: null, failures: [] },
    spec: { status: "pending", ran_at: null, failures: [] },
    planner: { status: "pending", ran_at: null, failures: [] },
  };
  for (const g of Object.keys(ctx.gates)) {
    ctx.gates[g].status = "pending";
  }
  persistContext(tmp, ctx);
  return tmp;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Cross-Driver Phase Review & Two-Step Q&A Loop", () => {
  test("routes discovery author and stage_reviewer to different drivers and pauses at gate_1_discovery", async () => {
    const tmp = createStrictFreshRepo();
    const dispatched: Array<{ driver: string; role: string; stage: string }> = [];

    const authorDriver: WorkerDriver = {
      id: "claude-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        dispatched.push({ driver: "claude-cli", role: brief.role, stage: brief.stage });
        const p = loadProject(brief.cwd);
        if (brief.stage === "discovery") {
          p.context.checks.explainer = { status: "pass", ran_at: new Date().toISOString(), failures: [] };
          persistContext(brief.cwd, p.context);
        }
        return { ok: true, summary: "Discovery completed by author driver", durationMs: 5 };
      },
    };

    const reviewerDriver: WorkerDriver = {
      id: "codex-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        dispatched.push({ driver: "codex-cli", role: brief.role, stage: brief.stage });
        return { ok: true, summary: "Independent cross-driver audit passed", durationMs: 4 };
      },
    };

    const res = await runFactory({
      rootDir: tmp,
      driver: authorDriver,
      driverId: "claude-cli",
      roleDrivers: { stage_reviewer: "codex-cli" },
      roleDriverInstances: { stage_reviewer: reviewerDriver },
      reviewEveryPhase: true,
      enforceStageGatekeepers: false,
      maxSteps: 10,
    });

    expect(res.status).toBe("PAUSED_AT_GATE");
    expect(res.pausedGate?.gateId).toBe("gate_1_discovery");

    // Verify author ran on claude-cli and reviewer ran on codex-cli
    expect(dispatched).toEqual([
      { driver: "claude-cli", role: "explainer", stage: "discovery" },
      { driver: "codex-cli", role: "stage_reviewer", stage: "phase_review:discovery" },
    ]);

    const after = loadProject(tmp);
    expect(after.context.phase_reviews?.discovery?.status).toBe("pass");
    expect(after.context.phase_reviews?.discovery?.reviewer_driver).toBe("codex-cli");
  });

  test("qa_mode=human pauses for human answers, resolves via CLI `factory answer`, and advances to gate_2_requirements", async () => {
    const tmp = createStrictFreshRepo();
    const proj = loadProject(tmp);
    // Start already past discovery (explainer passed, gate_1_discovery approved)
    proj.context.stage.current = "requirements";
    proj.context.stage.status = "in_progress";
    proj.context.checks.explainer = { status: "pass", ran_at: new Date().toISOString(), failures: [] };
    persistContext(tmp, proj.context);
    approveGate(tmp, "gate_1_discovery", "human-lead");

    const interviewerDriver: WorkerDriver = {
      id: "claude-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        const p = loadProject(brief.cwd);
        p.context.discovery.open_questions = [
          { id: "Q-01", topic: "grain", question: "What is the primary key grain?", status: "open" },
          { id: "Q-02", topic: "pii_handling", question: "How should customer_email PII be masked?", status: "open" },
          { id: "Q-03", topic: "idempotency", question: "Which write mode should be used?", status: "open" },
        ];
        persistContext(brief.cwd, p.context);
        return { ok: true, summary: "Generated 3 open questions", durationMs: 5 };
      },
    };

    // Step 1: Run factory -> interviewer generates questions -> pauses with PAUSED_FOR_ANSWERS
    const paused = await runFactory({
      rootDir: tmp,
      driver: interviewerDriver,
      driverId: "claude-cli",
      qaMode: "human",
      enforceStageGatekeepers: false,
      maxSteps: 10,
    });

    expect(paused.status).toBe("PAUSED_FOR_ANSWERS");
    expect(paused.openQuestions?.map((q) => q.id)).toEqual(["Q-01", "Q-02", "Q-03"]);

    // Step 2: Human answers via CLI `factory answer --answers-json`
    const answersPath = path.join(tmp, "human-answers.json");
    fs.writeFileSync(
      answersPath,
      JSON.stringify({
        "Q-01": "1 row per (customer_id, order_date)",
        "Q-02": "SHA-256 hash customer_email; drop customer_phone",
        "Q-03": "Idempotent MERGE / UPSERT on (customer_id, order_date)",
      }),
      "utf8",
    );

    const cliProc = Bun.spawnSync(
      [
        process.execPath,
        path.resolve(import.meta.dir, "../src/cli.ts"),
        "factory",
        "answer",
        "--root",
        tmp,
        "--actor",
        "oleh",
        "--answers-json",
        answersPath,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(cliProc.exitCode).toBe(0);

    const afterAnswer = loadProject(tmp);
    expect(afterAnswer.context.discovery.open_questions.every((q) => q.status === "resolved")).toBe(true);
    expect(afterAnswer.context.decisions.length).toBe(3);
    expect(afterAnswer.context.decisions[0].confirmed_by).toBe("oleh");
    // Mark interviewer check pass (starter fixture pack may require extra topics in strict mode, so test orchestrator transition cleanly)
    afterAnswer.context.checks.interviewer = { status: "pass", ran_at: new Date().toISOString(), failures: [] };
    persistContext(tmp, afterAnswer.context);

    // Step 3: Resume factory -> advances directly to Gate 2 human approval without re-running interviewer
    let interviewerCalledAgain = false;
    const guardDriver: WorkerDriver = {
      id: "claude-cli",
      async dispatch(): Promise<WorkerResult> {
        interviewerCalledAgain = true;
        return { ok: true, summary: "should not be called", durationMs: 1 };
      },
    };

    const resumed = await runFactory({
      rootDir: tmp,
      driver: guardDriver,
      driverId: "claude-cli",
      qaMode: "human",
      enforceStageGatekeepers: false,
      maxSteps: 10,
    });

    expect(interviewerCalledAgain).toBe(false);
    expect(resumed.status).toBe("PAUSED_AT_GATE");
    expect(resumed.pausedGate?.gateId).toBe("gate_2_requirements");
  });

  test("qa_mode=agent-then-human dispatches cross-driver answerer and still pauses at gate_2_requirements for human ratification", async () => {
    const tmp = createStrictFreshRepo();
    const proj = loadProject(tmp);
    proj.context.stage.current = "requirements";
    proj.context.stage.status = "in_progress";
    proj.context.checks.explainer = { status: "pass", ran_at: new Date().toISOString(), failures: [] };
    persistContext(tmp, proj.context);
    approveGate(tmp, "gate_1_discovery", "human-lead");

    const trace: Array<{ driver: string; role: string; stage: string }> = [];

    const claudeDriver: WorkerDriver = {
      id: "claude-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        trace.push({ driver: "claude-cli", role: brief.role, stage: brief.stage });
        const p = loadProject(brief.cwd);
        p.context.discovery.open_questions = [
          { id: "Q-01", topic: "grain", question: "Target mart grain?", status: "open" },
          { id: "Q-02", topic: "pii_handling", question: "PII handling policy?", status: "open" },
        ];
        persistContext(brief.cwd, p.context);
        return { ok: true, summary: "Interviewer drafted 2 questions", durationMs: 5 };
      },
    };

    const codexDriver: WorkerDriver = {
      id: "codex-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        trace.push({ driver: "codex-cli", role: brief.role, stage: brief.stage });
        if (brief.role === "answerer") {
          const p = loadProject(brief.cwd);
          for (const q of p.context.discovery.open_questions) {
            q.status = "resolved";
          }
          p.context.decisions = [
            {
              id: "D-01",
              topic: "grain",
              decision: "1 row per (customer_id, order_date)",
              rationale: "Proposed by codex answerer",
              status: "confirmed",
              confirmed_by: "answerer:codex-cli (pending Gate 2 human ratification)",
              confirmed_at: new Date().toISOString(),
              adr_ref: null,
            },
            {
              id: "D-02",
              topic: "pii_handling",
              decision: "SHA-256 hash email; drop phone",
              rationale: "Proposed by codex answerer",
              status: "confirmed",
              confirmed_by: "answerer:codex-cli (pending Gate 2 human ratification)",
              confirmed_at: new Date().toISOString(),
              adr_ref: null,
            },
          ];
          persistContext(brief.cwd, p.context);
          return { ok: true, summary: "Codex answerer proposed answers for Q-01..Q-02", durationMs: 6 };
        }
        return { ok: true, summary: "Codex phase review passed", durationMs: 4 };
      },
    };

    const res = await runFactory({
      rootDir: tmp,
      driver: claudeDriver,
      driverId: "claude-cli",
      roleDrivers: { answerer: "codex-cli", stage_reviewer: "codex-cli" },
      roleDriverInstances: { answerer: codexDriver, stage_reviewer: codexDriver },
      reviewEveryPhase: true,
      qaMode: "agent-then-human",
      enforceStageGatekeepers: false,
      maxSteps: 10,
    });

    // Must run: claude interviewer -> codex answerer -> codex stage_reviewer -> PAUSE at gate_2_requirements!
    expect(trace).toEqual([
      { driver: "claude-cli", role: "interviewer", stage: "requirements" },
      { driver: "codex-cli", role: "answerer", stage: "requirements_answer" },
      { driver: "codex-cli", role: "stage_reviewer", stage: "phase_review:requirements" },
    ]);
    expect(res.status).toBe("PAUSED_AT_GATE");
    expect(res.pausedGate?.gateId).toBe("gate_2_requirements");
  });

  test("parseStructuredVerdict parses PASS/FAIL JSON blocks and guarantees FAIL always emits a blocking issue", () => {
    const passOut = parseStructuredVerdict(
      'Audit complete.\n```json\n{"verdict":"PASS","summary":"All clean","issues":[]}\n```',
    );
    expect(passOut.verdict).toBe("PASS");
    expect(passOut.issues).toEqual([]);

    const failWithIssues = parseStructuredVerdict(
      'Found SQL issues:\n```json\n{"verdict":"FAIL","summary":"Bad SQL","issues":[{"id":"SQL-1","axis":"spec_fidelity","severity":"critical","description":"Missing grain PK","evidence":"src/pipeline.ts:12"}]}\n```',
    );
    expect(failWithIssues.verdict).toBe("FAIL");
    expect(failWithIssues.issues).toHaveLength(1);
    expect(failWithIssues.issues[0].axis).toBe("spec");
    expect(failWithIssues.issues[0].severity).toBe("blocking");

    const failEmpty = parseStructuredVerdict(
      '```json\n{"verdict":"FAIL","summary":"PII column leaked","issues":[]}\n```',
      "standards",
    );
    expect(failEmpty.verdict).toBe("FAIL");
    expect(failEmpty.issues).toHaveLength(1);
    expect(failEmpty.issues[0].severity).toBe("blocking");
    expect(failEmpty.issues[0].description).toContain("PII column leaked");
  });

  test("per-wave read-only review catches Wave 1 defect, triggers bounded wave fix, and routes Stage 6 to independent verifier", async () => {
    const tmp = createStrictFreshRepo();
    const proj = loadProject(tmp);
    proj.config.factory = { ...(proj.config.factory ?? {}), worktree_isolation: false, max_fix_cycles: 3 };
    fs.writeFileSync(path.join(tmp, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");

    proj.context.stage.current = "implementation";
    proj.context.stage.status = "in_progress";
    proj.context.gates.gate_3_spec.status = "approved";
    proj.context.gates.gate_4_plan.status = "approved";
    proj.context.tasks = [
      { id: "T-01", title: "Wave 1 schema", slice_type: "prefactor", seam: "s1", status: "ready", blocked_by: [], output_paths: ["src/a.ts"], spec_refs: ["REQ-01"] },
      { id: "T-02", title: "Wave 2 mart", slice_type: "vertical_slice", seam: "s2", status: "pending", blocked_by: ["T-01"], output_paths: ["src/b.ts"], spec_refs: ["REQ-02"] },
    ];
    persistContext(tmp, proj.context);

    let wave1ReviewCalls = 0;
    let openBlockingOnSecondWaveReview = -1;
    const accessModesSeen = new Map<string, string | undefined>();
    const structuredFlagSeen = new Map<string, boolean | undefined>();
    const verifierDriversSeen: string[] = [];

    const implDriver: WorkerDriver = {
      id: "claude-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        accessModesSeen.set(`${brief.role}:${brief.stage}`, brief.accessMode);
        return { ok: true, summary: `impl ok (${brief.stage})`, durationMs: 2 };
      },
    };

    const reviewDriver: WorkerDriver = {
      id: "codex-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        accessModesSeen.set(`${brief.role}:${brief.stage}`, brief.accessMode);
        structuredFlagSeen.set(`${brief.role}:${brief.stage}`, brief.expectStructuredVerdict);
        if (brief.stage === "phase_review:wave_1") {
          wave1ReviewCalls++;
          if (wave1ReviewCalls === 1) {
            return {
              ok: false,
              summary: "Wave 1 seam defect found",
              durationMs: 2,
              issues: [
                {
                  id: "WAVE-1-ERR",
                  axis: "standards",
                  severity: "blocking",
                  description: "Missing PRIMARY KEY on staging table",
                  evidence: "src/a.ts:10",
                  status: "open",
                },
              ],
            };
          }
          // Verify WAVE_1_FIX persisted resolved blocking issues to .sdd/context.yaml on disk before re-review
          const diskProj = loadProject(brief.cwd);
          openBlockingOnSecondWaveReview = (diskProj.context.issues ?? []).filter(
            (i) => i.severity === "blocking" && i.status === "open",
          ).length;
        }
        return { ok: true, summary: `review passed (${brief.stage})`, durationMs: 2 };
      },
    };

    const verifierDriver: WorkerDriver = {
      id: "codex-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        verifierDriversSeen.push(`${brief.role}:${brief.stage}:${brief.accessMode}`);
        return { ok: true, summary: "All runtime tests & reconciliation passed", durationMs: 2 };
      },
    };

    const res = await runFactory({
      rootDir: tmp,
      driver: implDriver,
      driverId: "claude-cli",
      roleDrivers: {
        stage_reviewer: "codex-cli",
        reviewer_standards: "codex-cli",
        reviewer_spec: "codex-cli",
        verifier: "codex-cli",
      },
      roleDriverInstances: {
        stage_reviewer: reviewDriver,
        reviewer_standards: reviewDriver,
        reviewer_spec: reviewDriver,
        verifier: verifierDriver,
      },
      reviewEveryPhase: true,
      autonomous: true,
      enforceStageGatekeepers: false,
    });

    expect(res.status).toBe("DONE");
    expect(wave1ReviewCalls).toBe(2);
    expect(openBlockingOnSecondWaveReview).toBe(0);
    expect(res.fixCyclesUsed).toBe(1);
    expect(accessModesSeen.get("stage_reviewer:phase_review:wave_1")).toBe("readonly");
    expect(accessModesSeen.get("reviewer_standards:validation")).toBe("readonly");
    expect(accessModesSeen.get("reviewer_spec:validation")).toBe("readonly");
    expect(structuredFlagSeen.get("reviewer_standards:validation")).toBe(true);
    expect(structuredFlagSeen.get("reviewer_spec:validation")).toBe(true);
    expect(verifierDriversSeen).toEqual(["verifier:runtime_verify:verify"]);
  });

  test("autonomous zero-human mode completes entire strict lifecycle end-to-end with audited auto-gates", async () => {
    const tmp = createStrictFreshRepo();
    const proj = loadProject(tmp);
    proj.config.factory = { ...(proj.config.factory ?? {}), worktree_isolation: false };
    fs.writeFileSync(path.join(tmp, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");

    const claudeAuthor: WorkerDriver = {
      id: "claude-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        const p = loadProject(brief.cwd);
        if (brief.stage === "discovery") {
          p.context.checks.explainer = { status: "pass", ran_at: new Date().toISOString(), failures: [] };
          persistContext(brief.cwd, p.context);
        } else if (brief.stage === "requirements") {
          p.context.discovery.open_questions = [
            { id: "Q-01", topic: "grain", question: "Mart grain?", status: "open" },
          ];
          persistContext(brief.cwd, p.context);
        } else if (brief.stage === "specification") {
          p.context.checks.spec = { status: "pass", ran_at: new Date().toISOString(), failures: [] };
          persistContext(brief.cwd, p.context);
        } else if (brief.stage === "planning") {
          p.context.tasks = [
            { id: "T-01", title: "Build mart", slice_type: "vertical_slice", seam: "mart", status: "ready", blocked_by: [], output_paths: ["src/mart.ts"], spec_refs: ["REQ-01"] },
          ];
          p.context.checks.planner = { status: "pass", ran_at: new Date().toISOString(), failures: [] };
          persistContext(brief.cwd, p.context);
        }
        return { ok: true, summary: `claude completed ${brief.stage}`, durationMs: 2 };
      },
    };

    const codexPeer: WorkerDriver = {
      id: "codex-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        if (brief.role === "answerer") {
          const p = loadProject(brief.cwd);
          for (const q of p.context.discovery.open_questions) q.status = "resolved";
          p.context.decisions = [
            {
              id: "D-01",
              topic: "grain",
              decision: "1 row per (customer_id, order_date)",
              rationale: "Autonomous cross-driver answer",
              status: "confirmed",
              confirmed_by: "answerer:codex-cli",
              confirmed_at: new Date().toISOString(),
              adr_ref: null,
            },
          ];
          persistContext(brief.cwd, p.context);
        }
        return { ok: true, summary: `codex completed ${brief.role}:${brief.stage}`, durationMs: 2 };
      },
    };

    const res = await runFactory({
      rootDir: tmp,
      driver: claudeAuthor,
      driverId: "claude-cli",
      roleDrivers: {
        answerer: "codex-cli",
        stage_reviewer: "codex-cli",
        reviewer_standards: "codex-cli",
        reviewer_spec: "codex-cli",
        verifier: "codex-cli",
      },
      roleDriverInstances: {
        answerer: codexPeer,
        stage_reviewer: codexPeer,
        reviewer_standards: codexPeer,
        reviewer_spec: codexPeer,
        verifier: codexPeer,
      },
      reviewEveryPhase: true,
      qaMode: "human", // Autonomous mode must auto-upgrade human Q&A -> agent-then-human without stalling!
      autonomous: true,
      enforceStageGatekeepers: false,
    });

    expect(res.status).toBe("DONE");
    const autoGates = res.timeline.filter((e) => e.action.startsWith("AUTO_APPROVE_GATE(")).map((e) => e.action);
    expect(autoGates).toEqual([
      "AUTO_APPROVE_GATE(gate_1_discovery)",
      "AUTO_APPROVE_GATE(gate_2_requirements)",
      "AUTO_APPROVE_GATE(gate_3_spec)",
      "AUTO_APPROVE_GATE(gate_4_plan)",
      "AUTO_APPROVE_GATE(gate_5_review)",
      "AUTO_APPROVE_GATE(gate_6_promote)",
    ]);

    const finalCtx = loadProject(tmp).context;
    expect(finalCtx.stage.current).toBe("done");
    expect(finalCtx.gates.gate_6_promote.approvers?.[0]?.actor).toBe("autonomous:factory");
  });

  test("phase review rejection bounces back to stage author via bounded PHASE_FIX and keeps audit TSV single-line", async () => {
    const tmp = createStrictFreshRepo();
    const trace: string[] = [];
    let reviewCount = 0;

    const authorDriver: WorkerDriver = {
      id: "claude-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        trace.push(`${brief.role}:${brief.stage}`);
        const p = loadProject(brief.cwd);
        if (brief.stage === "discovery") {
          p.context.checks.explainer = { status: "pass", ran_at: new Date().toISOString(), failures: [] };
          persistContext(brief.cwd, p.context);
          // Return multiline markdown summary to verify appendAudit sanitizes newlines/tabs!
          return { ok: true, summary: "Line 1\n\n- Bullet with\ttab\n- Line 3", durationMs: 2 };
        }
        return { ok: true, summary: "Fixed all reviewer findings cleanly", durationMs: 2 };
      },
    };

    const reviewerDriver: WorkerDriver = {
      id: "codex-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        trace.push(`${brief.role}:${brief.stage}`);
        reviewCount++;
        if (reviewCount === 1) {
          return {
            ok: false,
            summary: "Found key-enforcement misstatement",
            durationMs: 2,
            issues: [
              {
                id: "REV-1",
                axis: "standards",
                severity: "blocking",
                description: "Clarify candidate keys vs unenforced SQLite PK",
                evidence: "current-state.md:10",
                status: "open",
              },
            ],
          };
        }
        return { ok: true, summary: "Verified fix; discovery clean", durationMs: 2 };
      },
    };

    const res = await runFactory({
      rootDir: tmp,
      driver: authorDriver,
      driverId: "claude-cli",
      roleDrivers: { stage_reviewer: "codex-cli" },
      roleDriverInstances: { stage_reviewer: reviewerDriver },
      reviewEveryPhase: true,
      enforceStageGatekeepers: false,
      maxSteps: 10,
    });

    expect(res.status).toBe("PAUSED_AT_GATE");
    expect(res.pausedGate?.gateId).toBe("gate_1_discovery");
    expect(res.fixCyclesUsed).toBe(1);
    expect(trace).toEqual([
      "explainer:discovery",
      "stage_reviewer:phase_review:discovery",
      "explainer:phase_fix:discovery",
      "stage_reviewer:phase_review:discovery",
    ]);

    // Verify audit TSV has strictly 6 tab-separated columns on every non-empty line (zero multiline corruption)
    const auditRel = loadProject(tmp).context.artifacts?.audit_trail_path;
    if (auditRel) {
      const tsvLines = fs.readFileSync(path.join(tmp, auditRel), "utf8").trim().split("\n");
      for (const line of tsvLines) {
        expect(line.split("\t").length).toBe(6);
      }
    }
  });
});
