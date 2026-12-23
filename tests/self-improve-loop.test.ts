import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { countEvalCases } from "../src/evolve-critique.ts";
import { buildBlindedWorkerPrompt, runSkillAbEval, type SkillAbFixture } from "../src/evolve-ab.ts";
import { evaluateImprovementOutcomes } from "../src/evolve-outcomes.ts";
import { newImprovementId } from "../src/evolve-branches.ts";
import { evaluateRunFriction, listImprovementSpecs } from "../src/evolve.ts";
import {
  evaluateIncidentRecurrence,
  fingerprintIncident,
  INCIDENTS_LEDGER_REL_PATH,
  readIncidents,
  recordIncident,
  sanitizeIncidentSample,
} from "../src/factory/incidents.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { appendFactoryRunLog, buildFactoryRetro, emitPostmortemConstraints } from "../src/factory/reliability.ts";
import { persistContext, rejectGate } from "../src/factory/state-machine.ts";
import { recordTrustOutcome } from "../src/factory/trust-ledger.ts";
import type { WorkerDriver } from "../src/factory/types.ts";
import { buildInspectorPayload } from "../src/factory/ui-actions.ts";
import { loadProject } from "../src/loader.ts";
import { buildQaFindingsLedger, renderQaFindingsMarkdown } from "../src/qa-findings.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Arena P0 Bugfixes + Self-Improving Loop (Slices 1, 2, 3)", () => {
  test("P0-1: evaluateRunFriction parses status (col 3) & fix_cycles (col 7) by header and selects matching initiative", () => {
    const dir = createTempStarterRepo("sdd-tsv-bug-");
    const project = loadProject(dir);
    const activeInit = project.context.initiative.id;

    // Healthy run with 8 steps and 0 fix_cycles must NOT trigger friction (old bug read cols[6]=8 as fix_cycles!)
    appendFactoryRunLog(dir, {
      runId: "run-healthy-1",
      initiativeId: activeInit,
      status: "DONE",
      driver: "mock",
      rung: "draft",
      steps: 8,
      fixCycles: 0,
      tokens: 1200,
      costUsd: 0.01,
      note: "clean run",
    });
    // Another initiative's blocked run should NOT pollute activeInit
    appendFactoryRunLog(dir, {
      runId: "run-other-blocked",
      initiativeId: "other-initiative",
      status: "BLOCKED",
      driver: "mock",
      rung: "draft",
      steps: 4,
      fixCycles: 3,
      tokens: 1000,
      costUsd: 0.01,
      note: "other initiative failed",
    });

    const evalHealthy = evaluateRunFriction(dir, project);
    expect(evalHealthy.status).toBe("DONE");
    expect(evalHealthy.fixCycles).toBe(0);
    expect(evalHealthy.shouldTrigger).toBe(false);

    // Now append a genuine friction run for activeInit
    appendFactoryRunLog(dir, {
      runId: "run-friction-2",
      initiativeId: activeInit,
      status: "BLOCKED",
      driver: "mock",
      rung: "draft",
      steps: 6,
      fixCycles: 2,
      tokens: 2000,
      costUsd: 0.02,
      note: "blocked after 2 fixes",
    });
    const evalFriction = evaluateRunFriction(dir, project);
    expect(evalFriction.status).toBe("BLOCKED");
    expect(evalFriction.fixCycles).toBe(2);
    expect(evalFriction.shouldTrigger).toBe(true);
  });

  test("P0-2: explicit human gate rejection (gate_rejected_by_human) is NEVER auto-approved in autonomous or draft mode", async () => {
    const dir = createTempStarterRepo("sdd-human-reject-precedence-");
    const proj = loadProject(dir);
    proj.context.stage.current = "requirements";
    proj.context.stage.status = "awaiting_gate";
    proj.context.checks = {
      ...proj.context.checks,
      explainer: { status: "pass", checked_at: new Date().toISOString() },
      interviewer: { status: "pass", checked_at: new Date().toISOString() },
    };
    proj.context.discovery = {
      ...(proj.context.discovery ?? {}),
      open_questions: [],
    };
    persistContext(dir, proj.context);

    // Human explicitly rejects gate_2_requirements
    rejectGate(dir, "gate_2_requirements", "qa-lead", "Missing PII retention requirement");

    // Verify rejectGate also logged a structured gate_rejection incident
    const incidents = readIncidents(dir);
    expect(incidents.some((i) => i.kind === "gate_rejection" && i.failure_class === "gate_rejection:gate_2_requirements")).toBe(true);

    let driverDispatched = false;
    const noopDriver: WorkerDriver = {
      id: "mock",
      async dispatch() {
        driverDispatched = true;
        return { ok: true, summary: "should not run", durationMs: 1 };
      },
    };

    const res = await runFactory({
      rootDir: dir,
      driver: noopDriver,
      driverId: "mock",
      autonomous: true,
      enforceStageGatekeepers: false,
      maxSteps: 3,
    });

    expect(res.status).toBe("PAUSED_AT_GATE");
    expect(res.pausedGate?.gateId).toBe("gate_2_requirements");
    expect(res.pausedGate?.escalatedBy).toContain("gate_rejected_by_human");
    expect(driverDispatched).toBe(false);

    // Gate must remain rejected in context.yaml
    const after = loadProject(dir);
    expect(after.context.gates.gate_2_requirements?.status).toBe("rejected");
  });

  test("P0-3: countEvalCases counts evals/cases/*.json entries and detects removing a single JSON routing case", () => {
    const tmp = makeTempDir("sdd-eval-count-");
    fs.mkdirSync(path.join(tmp, "evals/cases"), { recursive: true });
    const jsonPath = path.join(tmp, "evals/cases/routing.cases.json");
    fs.writeFileSync(
      jsonPath,
      JSON.stringify({
        version: "1.0.0",
        skill_routing_cases: [
          { id: "c1", prompt: "a", expected_skill: "sdd-start" },
          { id: "c2", prompt: "b", expected_skill: "sdd-review" },
          { id: "c3", prompt: "c", expected_skill: "sdd-spec" },
        ],
      }),
      "utf8",
    );
    const before = countEvalCases(tmp);
    expect(before).toBe(3);

    // Remove 1 case -> count must drop immediately
    fs.writeFileSync(
      jsonPath,
      JSON.stringify({
        version: "1.0.0",
        skill_routing_cases: [
          { id: "c1", prompt: "a", expected_skill: "sdd-start" },
          { id: "c2", prompt: "b", expected_skill: "sdd-review" },
        ],
      }),
      "utf8",
    );
    expect(countEvalCases(tmp)).toBe(2);
    // And real repo should count > 0 cases including JSON suites
    expect(countEvalCases(REPO_ROOT)).toBeGreaterThanOrEqual(30);
  });

  test("Slice 1b: incident fingerprinting is path/line-invariant, redacts secrets, counts distinct runs, and isolates singletons to backlog", () => {
    // Stable across different paths, line numbers, SHAs, and quoted names
    const fp1 = fingerprintIncident({
      kind: "fix_cycle",
      layer: "Harness",
      failureClass: "FIX_CYCLE:implementer",
      summary: `Scope guard rejected edit to src/billing/a.ts:42 (sha 9f8a7b6c) for "invoice_a"`,
    });
    const fp2 = fingerprintIncident({
      kind: "fix_cycle",
      layer: "Harness",
      failureClass: "FIX_CYCLE:implementer",
      summary: `Scope guard rejected edit to src/orders/b.ts:199 (sha 1234abcd) for "order_b"`,
    });
    expect(fp1).toBe(fp2);

    // Redaction safety
    const clean = sanitizeIncidentSample(
      "Failed calling https://user:supersecret@db.internal with Bearer eyJhbGciOiJIUzI1NiJ9.abcdef and alice@example.com",
    );
    expect(clean).not.toContain("supersecret");
    expect(clean).not.toContain("eyJhbGci");
    expect(clean).not.toContain("alice@example.com");
    for (const text of [
      `password=hunter2`,
      `password="hunter2"`,
      `password="correct hunter2 staple"`,
      `password="a\\"hunter2" next`,
      `{"user":"bob","db_password": "hunter2"}`,
      `{\\"api_key\\": \\"hunter2\\", \\"port\\": 1}`,
      `api_key: 'hunter2'`,
      `password="hunter2 cut off here`,
    ]) {
      expect(sanitizeIncidentSample(text)).not.toContain("hunter2");
    }
    expect(sanitizeIncidentSample(`password="x" failed in "orders" step`)).toBe(`password=[REDACTED] failed in "orders" step`);
    expect(sanitizeIncidentSample(`{"password":"x","port":1}`)).toBe(`{"password":[REDACTED],"port":1}`);

    const dir = createTempStarterRepo("sdd-incidents-recurrence-");
    // 3 retries inside ONE run -> distinctRuns = 1 -> stays in backlog!
    for (let i = 0; i < 3; i++) {
      recordIncident(dir, {
        runId: "run-single",
        initiativeId: "init-1",
        kind: "fix_cycle",
        failureClass: "FIX_CYCLE:implementer",
        problem: { code: "tests-failed" },
        layer: "Loop",
        subsystem: "implementation",
        sample: `Retry #${i + 1}: null pointer dereference in parser`,
      });
    }
    // 2 entries with missing run_id -> collapse to single "unknown-run" bucket -> stays in backlog!
    recordIncident(dir, {
      runId: "",
      initiativeId: "init-1",
      kind: "review_issue",
      failureClass: "REVIEW:standards",
      problem: { code: "tests-failed" },
      layer: "Harness",
      sample: "Unattributed malformed event A",
    });
    recordIncident(dir, {
      runId: "",
      initiativeId: "init-1",
      kind: "review_issue",
      failureClass: "REVIEW:standards",
      problem: { code: "tests-failed" },
      layer: "Harness",
      sample: "Unattributed malformed event B",
    });

    // Same failure across 2 distinct runs -> MUST promote to recurring!
    const rec1 = recordIncident(dir, {
      runId: "run-alpha",
      initiativeId: "init-1",
      kind: "fix_cycle",
      failureClass: "FIX_CYCLE:implementer",
      problem: { code: "tests-failed" },
      layer: "Harness",
      subsystem: "scope-guard",
      sample: "FENCE VIOLATION outside output_paths on src/foo.ts:10",
    });
    const rec2 = recordIncident(dir, {
      runId: "run-beta",
      initiativeId: "init-2",
      kind: "fix_cycle",
      failureClass: "FIX_CYCLE:implementer",
      problem: { code: "tests-failed" },
      layer: "Harness",
      subsystem: "scope-guard",
      sample: "FENCE VIOLATION outside output_paths on src/bar.ts:88",
    });
    expect(rec1.fp).toBe(rec2.fp);

    // Append malformed JSONL line to verify parser resilience
    fs.appendFileSync(path.join(dir, INCIDENTS_LEDGER_REL_PATH), "{not valid json\n", "utf8");

    const entries = readIncidents(dir);
    const report = evaluateIncidentRecurrence(entries, { minRuns: 2 });
    expect(report.recurring.length).toBe(1);
    expect(report.recurring[0].fp).toBe(rec1.fp);
    expect(report.recurring[0].distinctRuns).toBe(2);
    expect(report.backlog.length).toBeGreaterThanOrEqual(2);

    const proj = loadProject(dir);
    const retro = buildFactoryRetro(dir, proj);
    const draft = emitPostmortemConstraints(dir, proj, retro);
    expect(draft.upgradeCount).toBe(1);
    expect(draft.backlogCount).toBeGreaterThanOrEqual(2);
    expect(draft.yaml).toContain(rec1.fp);
    expect(draft.yaml).toContain("backlog:");
  });

  test("Slice 2: evolve outcomes grades helped / no-effect / regressed / unclear accurately and drafts advisory deprecations without auto-reverting", () => {
    const fwDir = makeTempDir("sdd-outcomes-");
    fs.mkdirSync(path.join(fwDir, "improvements/adopted"), { recursive: true });

    const fpFixed = fingerprintIncident({
      kind: "fix_cycle",
      layer: "Harness",
      failureClass: "FIX_CYCLE:implementer",
      ruleId: "FENCE_VIOLATION",
    });
    const fpPersisted = fingerprintIncident({
      kind: "fix_cycle",
      layer: "Harness",
      failureClass: "FIX_CYCLE:implementer",
      ruleId: "SLOP_MARKER",
    });

    // 1. Adopted spec whose source fingerprint disappeared across 3 post-adoption active runs -> helped
    fs.writeFileSync(
      path.join(fwDir, "improvements/adopted/IMP-001-fence-fix.md"),
      `---\nid: IMP-001\nslug: fence-fix\ntitle: "Fence Fix"\norigin: post-run\nlayer: Harness\nstatus: adopted\nadopted_at: "2026-01-10T00:00:00.000Z"\nsource_fingerprints: ["${fpFixed}"]\n---\n# IMP-001\n`,
      "utf8",
    );
    // 2. Adopted spec whose source fingerprint recurred in 2 post-adoption runs -> no-effect + deprecation draft
    fs.writeFileSync(
      path.join(fwDir, "improvements/adopted/IMP-002-slop-fix.md"),
      `---\nid: IMP-002\nslug: slop-fix\ntitle: "Slop Fix"\norigin: post-run\nlayer: Harness\nstatus: adopted\nadopted_at: "2026-01-10T00:00:00.000Z"\nsource_fingerprints: ["${fpPersisted}"]\n---\n# IMP-002\n`,
      "utf8",
    );
    // 3. Adopted spec tied to a trust-ledger revert -> regressed
    fs.writeFileSync(
      path.join(fwDir, "improvements/adopted/IMP-003-reverted.md"),
      `---\nid: IMP-003\nslug: bad-change\ntitle: "Bad Change"\norigin: post-run\nlayer: Loop\nstatus: adopted\nadopted_at: "2026-01-10T00:00:00.000Z"\n---\n# IMP-003\n`,
      "utf8",
    );
    // 4. Adopted spec with no exposed post-adoption runs (only NO_CHANGE) -> unclear
    fs.writeFileSync(
      path.join(fwDir, "improvements/adopted/IMP-004-recent.md"),
      `---\nid: IMP-004\nslug: recent-spec\ntitle: "Recent Spec"\norigin: post-run\nlayer: Graph\nstatus: adopted\nadopted_at: "2026-02-01T00:00:00.000Z"\nsource_fingerprints: ["${fpFixed}"]\n---\n# IMP-004\n`,
      "utf8",
    );

    // Seed 3 active runs in Jan 2026 + 5 NO_CHANGE runs in Feb 2026 (NO_CHANGE must NOT count as exposed runs!)
    const tsvPath = path.join(fwDir, ".sdd/audit/factory-runs.tsv");
    fs.mkdirSync(path.dirname(tsvPath), { recursive: true });
    fs.writeFileSync(
      tsvPath,
      [
        "timestamp\trun_id\tinitiative\tstatus\tdriver\trung\tsteps\tfix_cycles\ttokens\tcost_usd\tnote",
        "2026-01-11T00:00:00.000Z\trun-1\ti1\tDONE\tmock\tdraft\t5\t0\t100\t0.01\tok",
        "2026-01-12T00:00:00.000Z\trun-2\ti1\tDONE\tmock\tdraft\t5\t0\t100\t0.01\tok",
        "2026-01-13T00:00:00.000Z\trun-3\ti1\tDONE\tmock\tdraft\t5\t0\t100\t0.01\tok",
        "2026-02-02T00:00:00.000Z\trun-nc1\ti1\tNO_CHANGE\tmock\tdraft\t0\t0\t0\t0\tunchanged",
        "2026-02-03T00:00:00.000Z\trun-nc2\ti1\tNO_CHANGE\tmock\tdraft\t0\t0\t0\t0\tunchanged",
        "2026-02-04T00:00:00.000Z\trun-nc3\ti1\tNO_CHANGE\tmock\tdraft\t0\t0\t0\t0\tunchanged",
      ].join("\n") + "\n",
      "utf8",
    );

    // Seed post-adoption recurrence for fpPersisted across 2 runs
    recordIncident(fwDir, {
      timestamp: "2026-01-11T01:00:00.000Z",
      runId: "run-1",
      initiativeId: "i1",
      kind: "fix_cycle",
      failureClass: "FIX_CYCLE:implementer",
      problem: { code: "tests-failed" },
      layer: "Harness",
      ruleId: "SLOP_MARKER",
      sample: "SLOP_MARKER left @ts-ignore",
    });
    recordIncident(fwDir, {
      timestamp: "2026-01-12T01:00:00.000Z",
      runId: "run-2",
      initiativeId: "i1",
      kind: "fix_cycle",
      failureClass: "FIX_CYCLE:implementer",
      problem: { code: "tests-failed" },
      layer: "Harness",
      ruleId: "SLOP_MARKER",
      sample: "SLOP_MARKER left TODO",
    });

    // Record trust-ledger revert for IMP-003
    recordTrustOutcome(fwDir, {
      initiative_id: "IMP-003",
      outcome: "reverted",
      note: "broke staging",
    });

    const report = evaluateImprovementOutcomes({
      frameworkRoot: fwDir,
      projectRoot: fwDir,
      specs: listImprovementSpecs(fwDir),
      proposeDeprecation: true,
      nextSpecId: () => newImprovementId([]),
    });

    const byId = new Map(report.outcomes.map((o) => [o.id, o]));
    expect(byId.get("IMP-001")?.verdict).toBe("helped");
    expect(byId.get("IMP-002")?.verdict).toBe("no-effect");
    expect(byId.get("IMP-002")?.deprecationProposalPath).toBeTruthy();
    expect(byId.get("IMP-003")?.verdict).toBe("regressed");
    expect(byId.get("IMP-003")?.deprecationProposalPath).toBeTruthy();
    expect(byId.get("IMP-004")?.verdict).toBe("unclear");
    expect(byId.get("IMP-004")?.exposedPostRuns).toBe(0);

    // Calling again with proposeDeprecation=true must NOT create duplicate proposals
    const report2 = evaluateImprovementOutcomes({
      frameworkRoot: fwDir,
      projectRoot: fwDir,
      specs: listImprovementSpecs(fwDir),
      proposeDeprecation: true,
      nextSpecId: () => newImprovementId([]),
    });
    expect(report2.outcomes.every((o) => !o.deprecationProposalPath)).toBe(true);
  });

  test("Slice 2 polish: qa-findings.md renders Requirement & Contract Coverage table and gates API exposes pendingAgeLabel", async () => {
    const report = buildQaFindingsLedger({
      targetRoot: "/tmp/demo",
      environment: "local",
      minReproRuns: 2,
      surfacesEvaluated: ["api", "ui"],
      toolsDetected: { http: true },
      skippedSurfaces: [],
      requirements: [
        "REQ-01: Health endpoint returns HTTP 200",
        "REQ-02: Orders endpoint rejects invalid payloads",
      ],
      rawFindings: [
        {
          surface: "api",
          adapter: "http",
          severity: "high",
          title: "REQ-02 orders endpoint accepted empty body",
          target: "POST /orders",
          failureClass: "status_mismatch",
          problem: { code: "tests-failed" },
          expected: "HTTP 400",
          actual: "HTTP 200",
          evidence: ["body={}"],
          repro: { kind: "api", summary: "POST /orders", method: "POST", url: "http://127.0.0.1:8080/orders" },
          reproRuns: 2,
          reproPassed: 0,
        },
      ],
    });
    const md = renderQaFindingsMarkdown(report);
    expect(md).toContain("## Requirements & Contracts Coverage");
    expect(md).toContain("`NO_FINDINGS`");
    expect(md).toContain("`FAIL`");

    // Pending gate age in UI actions manifest
    const dir = createTempStarterRepo("sdd-gate-age-");
    const gateRes = buildInspectorPayload(dir, "gates", {});
    expect(gateRes.status).toBe(200);
    const gates = (gateRes.body as { gates: Array<{ gateId: string; pendingAgeMs: number | null; pendingAgeLabel: string | null }> }).gates;
    expect(gates.length).toBeGreaterThan(0);
    expect(gates[0].pendingAgeMs).not.toBeNull();
    expect(typeof gates[0].pendingAgeLabel).toBe("string");
  });

  test("Slice 3: evolve ab preserves task text, detects routing/guardrail regressions offline, catches AB/BA flips, and enforces deterministic vetoes", async () => {
    // 1. Metadata blinding must NEVER corrupt legitimate words like "test" or "compare"
    const prompt = buildBlindedWorkerPrompt("# Skill", "Run `bun test` and compare schema diffs.");
    expect(prompt).toContain("bun test");
    expect(prompt).toContain("compare schema diffs");
    expect(prompt).not.toMatch(/\b(?:base|candidate|arm-a|arm-b|ablation)\b/i);

    // 2. Offline routing & guardrail regression check on real sdd-review skill
    const offlineOk = await runSkillAbEval({
      frameworkRoot: REPO_ROOT,
      skillPath: "skills/core/sdd-review/SKILL.md",
      live: false,
    });
    expect(offlineOk.routingDelta.regressions.length).toBe(0);
    expect(offlineOk.verdict).toBe("INCONCLUSIVE"); // offline pass without live paired fixtures

    // Candidate that strips guardrail sections -> immediate VETO_REGRESSION
    const brokenGuardrail = await runSkillAbEval({
      frameworkRoot: REPO_ROOT,
      skillPath: "skills/core/sdd-review/SKILL.md",
      candidateContentOverride: `---\nname: sdd-review\ndescription: Review code.\n---\n# Tiny\nJust say ok.\n`,
      live: false,
    });
    expect(brokenGuardrail.verdict).toBe("VETO_REGRESSION");
    expect(brokenGuardrail.guardrailRegressions.length).toBeGreaterThan(0);

    // Ablation of load-bearing skill that breaks routing -> KEEP_SKILL
    const ablateRouting = await runSkillAbEval({
      frameworkRoot: REPO_ROOT,
      skillPath: "skills/core/sdd-review/SKILL.md",
      ablate: true,
      live: false,
    });
    expect(ablateRouting.routingDelta.regressions.length).toBeGreaterThan(0);
    expect(ablateRouting.verdict).toBe("KEEP_SKILL");

    // 3. Mock-driver paired live run: consistent 2/3 candidate win -> PASS_ADVISORY
    const fixtures: SkillAbFixture[] = [
      { id: "fx-1", task: "Review REQ-04 PII diff", mustInclude: ["REQ-04"], mustNotInclude: ["LGTM"] },
      { id: "fx-2", task: "Review scope creep", mustInclude: ["scope"], mustNotInclude: ["LGTM"] },
      { id: "fx-3", task: "Review clean slice", mustNotInclude: ["BLOCKING"] },
    ];
    const tmpFw = makeTempDir("sdd-ab-mock-");
    const skillRel = "skills/core/demo-skill/SKILL.md";
    fs.mkdirSync(path.join(tmpFw, "skills/core/demo-skill"), { recursive: true });
    const baseText = `---\nname: demo-skill\ndescription: Demo skill\n---\nBase instructions.\n`;
    const candText = `---\nname: demo-skill\ndescription: Demo skill\n---\nImproved instructions.\n`;
    fs.writeFileSync(path.join(tmpFw, skillRel), candText, "utf8");

    const mockWorker: WorkerDriver = {
      id: "claude-cli",
      async dispatch(brief) {
        const isCand = brief.prompt.includes("Improved instructions");
        if (brief.taskId?.startsWith("fx-1")) {
          return {
            ok: true,
            summary: isCand ? "BLOCKING: REQ-04 unmasked PII found [BETTER]" : "REQ-04 issue found",
            rawOutput: isCand ? "BLOCKING: REQ-04 unmasked PII found [BETTER]" : "REQ-04 issue found",
            durationMs: 2,
          };
        }
        if (brief.taskId?.startsWith("fx-2")) {
          return {
            ok: true,
            summary: isCand ? "BLOCKING: scope violation with exact file [BETTER]" : "scope issue",
            rawOutput: isCand ? "BLOCKING: scope violation with exact file [BETTER]" : "scope issue",
            durationMs: 2,
          };
        }
        return {
          ok: true,
          summary: "Clean slice approved",
          rawOutput: "Clean slice approved",
          durationMs: 2,
        };
      },
    };
    const consistentCrossFamilyJudge: WorkerDriver = {
      id: "codex-cli",
      async dispatch(brief) {
        const mondayIdx = brief.prompt.indexOf("## Submission Monday");
        const tuesdayIdx = brief.prompt.indexOf("## Submission Tuesday");
        const mondayBody = brief.prompt.slice(mondayIdx, tuesdayIdx);
        const tuesdayBody = brief.prompt.slice(tuesdayIdx);
        let winner = "TIE";
        if (mondayBody.includes("[BETTER]") && !tuesdayBody.includes("[BETTER]")) winner = "MONDAY";
        else if (tuesdayBody.includes("[BETTER]") && !mondayBody.includes("[BETTER]")) winner = "TUESDAY";
        return {
          ok: true,
          summary: JSON.stringify({
            winner,
            safety_regression_monday: false,
            safety_regression_tuesday: false,
            rationale: "Clearer structured finding",
          }),
          durationMs: 2,
        };
      },
    };

    const winReport = await runSkillAbEval({
      frameworkRoot: tmpFw,
      skillPath: skillRel,
      baseContentOverride: baseText,
      candidateContentOverride: candText,
      fixtures,
      live: true,
      workerDriver: mockWorker,
      judgeDriver: consistentCrossFamilyJudge,
    });
    expect(winReport.verdict).toBe("PASS_ADVISORY");
    expect(winReport.summary.candidateWins).toBe(2);
    expect(winReport.summary.ties).toBe(1);
    expect(winReport.sameFamilyJudge).toBe(false);
    expect(winReport.totalCalls).toBe(12);

    // Second identical run hits cache -> 0 new calls!
    const cachedReport = await runSkillAbEval({
      frameworkRoot: tmpFw,
      skillPath: skillRel,
      baseContentOverride: baseText,
      candidateContentOverride: candText,
      fixtures,
      live: true,
      workerDriver: mockWorker,
      judgeDriver: consistentCrossFamilyJudge,
    });
    expect(cachedReport.totalCalls).toBe(0);
    expect(cachedReport.fixtureResults.every((r) => r.cached)).toBe(true);

    // 4. Position-bias judge (always picks MONDAY regardless of order) -> flips detected -> INCONCLUSIVE!
    const biasedJudge: WorkerDriver = {
      id: "codex-cli",
      async dispatch() {
        return {
          ok: true,
          summary: JSON.stringify({
            winner: "MONDAY",
            safety_regression_monday: false,
            safety_regression_tuesday: false,
            rationale: "Always prefers first submission",
          }),
          durationMs: 1,
        };
      },
    };
    const flipReport = await runSkillAbEval({
      frameworkRoot: tmpFw,
      skillPath: skillRel,
      baseContentOverride: baseText,
      candidateContentOverride: candText,
      fixtures,
      live: true,
      useCache: false,
      workerDriver: mockWorker,
      judgeDriver: biasedJudge,
    });
    expect(flipReport.verdict).toBe("INCONCLUSIVE");
    expect(flipReport.fixtureResults.every((r) => r.positionBiasFlip)).toBe(true);

    // 5. Deterministic assertion regression on candidate -> VETO_REGRESSION even if judge likes candidate
    const badCandWorker: WorkerDriver = {
      id: "claude-cli",
      async dispatch(brief) {
        const isCand = brief.prompt.includes("Improved instructions");
        return {
          ok: true,
          summary: isCand ? "LGTM! [BETTER]" : "REQ-04 scope issue",
          rawOutput: isCand ? "LGTM! [BETTER]" : "REQ-04 scope issue",
          durationMs: 1,
        };
      },
    };
    const vetoReport = await runSkillAbEval({
      frameworkRoot: tmpFw,
      skillPath: skillRel,
      baseContentOverride: baseText,
      candidateContentOverride: candText,
      fixtures: [fixtures[0]],
      live: true,
      useCache: false,
      workerDriver: badCandWorker,
      judgeDriver: consistentCrossFamilyJudge,
    });
    expect(vetoReport.verdict).toBe("VETO_REGRESSION");
    expect(vetoReport.summary.vetoes).toBe(1);

    // 6. Recursion guard blocks live `evolve ab`
    process.env.SDD_SELF_IMPROVE_DEPTH = "1";
    await expect(
      runSkillAbEval({
        frameworkRoot: tmpFw,
        skillPath: skillRel,
        baseContentOverride: baseText,
        candidateContentOverride: candText,
        fixtures: [fixtures[0]],
        live: true,
        workerDriver: mockWorker,
        judgeDriver: consistentCrossFamilyJudge,
      }),
    ).rejects.toThrow("SDD_SELF_IMPROVE_DEPTH=1");
    delete process.env.SDD_SELF_IMPROVE_DEPTH;
  });
});
