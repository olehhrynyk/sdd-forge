import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeUsage, sumTokenUsages } from "../src/cost-tracker.ts";
import { listImprovementSpecs } from "../src/evolve.ts";
import { evaluateImprovementOutcomes } from "../src/evolve-outcomes.ts";
import { recordIncident } from "../src/factory/incidents.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import {
  buildEfficiencyWindowMeter,
  buildFactoryRetro,
  readRunLedger,
} from "../src/factory/reliability.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerDriver } from "../src/factory/types.ts";
import { buildFactoryUiSnapshot } from "../src/factory/ui-model.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

describe("Slice C: Accounting Invariants, Window Efficiency Meter & Fixed SLICE Heuristic", () => {
  test("1. sumTokenUsages preserves 'mixed' provenance instead of labeling estimated+cli totals as 'cli'", () => {
    const cliU = normalizeUsage("claude-sonnet-4-6", { inputTokens: 1000, outputTokens: 200, source: "cli" });
    const estU = normalizeUsage("claude-sonnet-4-6", { inputTokens: 500, outputTokens: 100, source: "estimated" });
    const offU = normalizeUsage("mock", { source: "offline" });

    expect(sumTokenUsages([cliU, estU]).source).toBe("mixed");
    expect(sumTokenUsages([cliU, cliU]).source).toBe("cli");
    expect(sumTokenUsages([estU, offU]).source).toBe("estimated");
    expect(sumTokenUsages([offU]).source).toBe("offline");
  });

  test("2. BUDGET_EXCEEDED writes exactly ONE row per run_id in factory-runs.tsv and readRunLedger deduplicates legacy rows", async () => {
    const dir = createTempStarterRepo("sdd-budget-single-row-");
    const cfgPath = path.join(dir, ".sdd/config.yaml");
    const cfg = Bun.YAML.parse(fs.readFileSync(cfgPath, "utf8")) as any;
    cfg.governance.profile = "fast";
    cfg.stack = { ...(cfg.stack ?? {}), factory: "headless" };
    cfg.factory = {
      ...(cfg.factory ?? {}),
      worktree_isolation: false,
      budgets: { max_cost_usd: 0.1 },
    };
    fs.writeFileSync(cfgPath, Bun.YAML.stringify(cfg, null, 2), "utf8");

    const proj = loadProject(dir);
    proj.context.stage.current = "implementation";
    proj.context.gates.gate_3_spec.status = "approved";
    proj.context.gates.gate_4_plan.status = "approved";
    proj.context.gates.gate_6_promote.status = "approved";
    proj.context.tasks = [
      { ...proj.context.tasks[0], id: "T-01", status: "ready", blocked_by: [], output_paths: ["src/a.ts"], spec_refs: ["REQ-02"] },
      { ...proj.context.tasks[0], id: "T-02", status: "pending", blocked_by: ["T-01"], output_paths: ["src/b.ts"], spec_refs: ["REQ-02"] },
    ];
    persistContext(dir, proj.context);

    const expensiveDriver: WorkerDriver = {
      id: "mock",
      async dispatch(brief: WorkerBrief) {
        return {
          ok: true,
          summary: `done ${brief.taskId}`,
          durationMs: 5,
          usage: { inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000, costUsd: 0.25, source: "cli" },
        };
      },
    };

    const res = await runFactory({
      rootDir: dir,
      driver: expensiveDriver,
      driverId: "mock",
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
      runTestGate: false,
      maxSteps: 10,
    });

    expect(res.status).toBe("BUDGET_EXCEEDED");
    const tsvPath = path.join(dir, ".sdd/audit/factory-runs.tsv");
    const rawRows = fs
      .readFileSync(tsvPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .slice(1)
      .filter((l) => l.includes(res.runId));
    expect(rawRows.length).toBe(1);

    // Append a duplicate legacy row for the same run_id and verify readRunLedger deduplicates it
    fs.appendFileSync(tsvPath, `${rawRows[0]}\n`, "utf8");
    const ledger = readRunLedger(dir);
    expect(ledger.filter((r) => r.runId === res.runId).length).toBe(1);
    expect(ledger[0].usageSource).toBe("cli");
  });

  test("3. Failed parallel wave preserves ALL sibling usage AND Stage 5 critic budget check accounts for both reviewers first", async () => {
    // (a) Parallel wave batch failure retains both T-01 and T-02 spend
    const dir = createTempStarterRepo("sdd-parallel-usage-");
    const cfgPath = path.join(dir, ".sdd/config.yaml");
    const cfg = Bun.YAML.parse(fs.readFileSync(cfgPath, "utf8")) as any;
    cfg.governance.profile = "fast";
    cfg.stack = { ...(cfg.stack ?? {}), factory: "headless" };
    cfg.factory = { ...(cfg.factory ?? {}), worktree_isolation: false, max_parallel_tasks: 2 };
    fs.writeFileSync(cfgPath, Bun.YAML.stringify(cfg, null, 2), "utf8");

    const proj = loadProject(dir);
    proj.context.stage.current = "implementation";
    proj.context.gates.gate_3_spec.status = "approved";
    proj.context.gates.gate_4_plan.status = "approved";
    proj.context.tasks = [
      { ...proj.context.tasks[0], id: "T-01", status: "ready", blocked_by: [], output_paths: ["src/a.ts"], spec_refs: ["REQ-02"] },
      { ...proj.context.tasks[0], id: "T-02", status: "ready", blocked_by: [], output_paths: ["src/b.ts"], spec_refs: ["REQ-02"] },
    ];
    persistContext(dir, proj.context);

    const waveDriver: WorkerDriver = {
      id: "mock",
      async dispatch(brief: WorkerBrief) {
        if (brief.taskId === "T-01") {
          return {
            ok: false,
            error: "boom",
            summary: "T-01 failed",
            durationMs: 4,
            usage: { inputTokens: 4000, outputTokens: 1000, totalTokens: 5000, costUsd: 0.1, source: "cli" },
          };
        }
        return {
          ok: true,
          summary: "T-02 ok",
          durationMs: 4,
          usage: { inputTokens: 6000, outputTokens: 1000, totalTokens: 7000, costUsd: 0.15, source: "cli" },
        };
      },
    };

    const waveRes = await runFactory({
      rootDir: dir,
      driver: waveDriver,
      driverId: "mock",
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
      runTestGate: false,
      maxSteps: 4,
    });
    expect(waveRes.status).toBe("BLOCKED");
    expect(waveRes.totalUsage?.totalTokens).toBe(12_000);
    expect(waveRes.totalUsage?.costUsd).toBeCloseTo(0.25, 4);

    // (b) Stage 5 critic budget check sees both completed reviewers' spend BEFORE dispatching critic
    const dir2 = createTempStarterRepo("sdd-critic-budget-");
    const cfg2Path = path.join(dir2, ".sdd/config.yaml");
    const cfg2 = Bun.YAML.parse(fs.readFileSync(cfg2Path, "utf8")) as any;
    cfg2.governance = {
      ...(cfg2.governance ?? {}),
      profile: "fast",
      doubt_driven: { enabled: true, triggers: ["pii_or_security"], max_cycles: 1 },
    };
    cfg2.stack = { ...(cfg2.stack ?? {}), factory: "headless" };
    cfg2.factory = { ...(cfg2.factory ?? {}), worktree_isolation: false, budgets: { max_cost_usd: 0.2 } };
    fs.writeFileSync(cfg2Path, Bun.YAML.stringify(cfg2, null, 2), "utf8");

    const proj2 = loadProject(dir2);
    proj2.context.stage.current = "validation";
    proj2.context.stage.status = "in_progress";
    proj2.context.gates.gate_3_spec.status = "approved";
    proj2.context.gates.gate_4_plan.status = "approved";
    proj2.context.discovery = {
      ...(proj2.context.discovery ?? {}),
      entities: [{ name: "raw.users", grain: "user_id", pii_candidates: ["email"] }],
    };
    for (const t of proj2.context.tasks) t.status = "done";
    persistContext(dir2, proj2.context);

    let criticDispatches = 0;
    const revDriver: WorkerDriver = {
      id: "mock",
      async dispatch(brief: WorkerBrief) {
        if (brief.role === "adversarial_critic") {
          criticDispatches++;
          return { ok: true, summary: "critic ran", issues: [], durationMs: 2 };
        }
        return {
          ok: true,
          summary: `reviewed ${brief.role}`,
          issues: [],
          durationMs: 2,
          usage: { inputTokens: 5000, outputTokens: 1000, totalTokens: 6000, costUsd: 0.12, source: "cli" },
        };
      },
    };

    const criticRes = await runFactory({
      rootDir: dir2,
      driver: revDriver,
      driverId: "mock",
      runDoubtCritic: true,
      enforceStageGatekeepers: false,
      runTestGate: false,
      maxSteps: 4,
    });
    expect(criticRes.status).toBe("BUDGET_EXCEEDED");
    expect(criticDispatches).toBe(0);
    expect(criticRes.totalUsage?.costUsd).toBeCloseTo(0.24, 4);
  });

  test("4. Window efficiency meter compares last-N vs prior-N active runs, flags >20% estimated as unreliable, and evolve outcomes honors cost_per_run", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-window-meter-"));
    const tsvPath = path.join(dir, ".sdd/audit/factory-runs.tsv");
    fs.mkdirSync(path.dirname(tsvPath), { recursive: true });
    fs.mkdirSync(path.join(dir, "improvements/adopted"), { recursive: true });

    const header = "timestamp\trun_id\tinitiative\tstatus\tdriver\trung\tsteps\tfix_cycles\ttokens\tcost_usd\tnote\tusage_source";
    const rows = [
      header,
      "2026-01-01T00:00:00Z\tr1\ti1\tDONE\tclaude-cli\tdraft\t6\t1\t100000\t1.0000\tok\tcli",
      "2026-01-02T00:00:00Z\tr2\ti1\tDONE\tclaude-cli\tdraft\t6\t1\t100000\t1.0000\tok\tcli",
      "2026-01-03T00:00:00Z\tr3\ti1\tBLOCKED\tclaude-cli\tdraft\t4\t2\t120000\t1.1000\tfail\tcli",
      "2026-01-04T00:00:00Z\tr4\ti1\tDONE\tclaude-cli\tdraft\t6\t1\t100000\t1.0000\tok\tcli",
      "2026-01-05T00:00:00Z\tr5\ti1\tNO_CHANGE\tclaude-cli\tdraft\t0\t0\t0\t0.0000\tskip\toffline",
      "2026-01-11T00:00:00Z\tr6\ti1\tDONE\tclaude-cli\tdraft\t5\t0\t50000\t0.5000\tok\tcli",
      "2026-01-12T00:00:00Z\tr7\ti1\tDONE\tclaude-cli\tdraft\t5\t0\t50000\t0.5000\tok\tcli",
      "2026-01-13T00:00:00Z\tr8\ti1\tDONE\tclaude-cli\tdraft\t5\t0\t48000\t0.4800\tok\tcli",
      "2026-01-14T00:00:00Z\tr9\ti1\tDONE\tclaude-cli\tdraft\t5\t0\t52000\t0.5200\tok\tcli",
    ];
    fs.writeFileSync(tsvPath, `${rows.join("\n")}\n`, "utf8");

    const meter = buildEfficiencyWindowMeter(dir, { windowSize: 4 });
    expect(meter?.status).toBe("compared");
    expect(meter?.reliable).toBe(true);
    expect(meter?.prior?.medianCostUsd).toBe(1.0);
    expect(meter?.recent?.medianCostUsd).toBe(0.5);
    expect(meter?.medianCostDeltaPct).toBe(-50);
    expect(meter?.prior?.completionRatePct).toBe(75);
    expect(meter?.recent?.completionRatePct).toBe(100);

    // evolve outcomes honors cost_per_run metric
    fs.writeFileSync(
      path.join(dir, "improvements/adopted/IMP-050-wave-pregate.md"),
      `---\nid: IMP-050\nslug: wave-pregate\ntitle: "Wave Pre-Gate"\norigin: post-run\nlayer: Harness\nstatus: adopted\nadopted_at: "2026-01-10T00:00:00Z"\nsuccess_metric:\n  kind: retro_metric\n  key: cost_per_run\n  direction: down\n  min_runs: 3\n---\n# IMP-050\n`,
      "utf8",
    );
    const out1 = evaluateImprovementOutcomes({
      frameworkRoot: dir,
      projectRoot: dir,
      specs: listImprovementSpecs(dir),
    });
    expect(out1.outcomes[0].verdict).toBe("helped");
    expect(out1.outcomes[0].reason).toContain("cost_per_run");

    // If >20% of runs have estimated usage -> meter marks reliable=false and outcomes refuses to grade cost_per_run
    const estRows = rows.map((r, i) => (i >= 1 && i <= 4 ? r.replace(/\tcli$/, "\testimated") : r));
    fs.writeFileSync(tsvPath, `${estRows.join("\n")}\n`, "utf8");
    const estMeter = buildEfficiencyWindowMeter(dir, { windowSize: 4 });
    expect(estMeter?.reliable).toBe(false);
    expect(estMeter?.estimatedSharePct).toBe(50);

    const out2 = evaluateImprovementOutcomes({
      frameworkRoot: dir,
      projectRoot: dir,
      specs: listImprovementSpecs(dir),
    });
    expect(out2.outcomes[0].verdict).toBe("unclear");
    expect(out2.outcomes[0].reason).toContain("estimated/mixed");
  });

  test("5. SLICE heuristic uses uncached-input cost share (never penalizing cheap cache hits) and retro surfaces recurring offload candidates", () => {
    const dir = createTempStarterRepo("sdd-slice-heuristic-");
    const auditDir = path.join(dir, ".sdd/audit");
    fs.mkdirSync(auditDir, { recursive: true });
    // Step 1: 95% cacheReadTokens (healthy cache hit!) -> MUST be KEEP, NOT SLICE
    // Step 2: 60,000 uncached inputTokens vs 1,000 output -> MUST be SLICE
    fs.writeFileSync(
      path.join(auditDir, "factory-timeline.json"),
      JSON.stringify({
        runId: "run-eff-1",
        timeline: [
          {
            timestamp: "2026-01-01T00:00:00Z",
            step: 1,
            action: "WAVE_1_TASK",
            role: "implementer",
            model: "claude-sonnet-4-6",
            verdict: "PASS",
            durationMs: 1000,
            usage: {
              inputTokens: 2000,
              cacheReadTokens: 150000,
              outputTokens: 3000,
              totalTokens: 155000,
              costUsd: 0.096,
              source: "cli",
            },
            summary: "cache-friendly step",
          },
          {
            timestamp: "2026-01-01T00:01:00Z",
            step: 2,
            action: "RUN_STAGE(specification)",
            role: "spec_author",
            model: "claude-sonnet-4-6",
            verdict: "PASS",
            durationMs: 1000,
            usage: {
              inputTokens: 60000,
              cacheReadTokens: 0,
              outputTokens: 1000,
              totalTokens: 61000,
              costUsd: 0.195,
              source: "cli",
            },
            summary: "uncached heavy step",
          },
        ],
      }),
      "utf8",
    );

    // Seed recurring cross-run defect across 2 distinct runs
    recordIncident(dir, {
      runId: "r-a",
      initiativeId: "init-1",
      kind: "fix_cycle",
      failureClass: "FIX_CYCLE:implementer",
      problem: { code: "tests-failed" },
      layer: "Harness",
      subsystem: "scope-guard",
      ruleId: "FENCE_VIOLATION",
      sample: "FENCE VIOLATION on src/a.ts",
    });
    recordIncident(dir, {
      runId: "r-b",
      initiativeId: "init-1",
      kind: "fix_cycle",
      failureClass: "FIX_CYCLE:implementer",
      problem: { code: "tests-failed" },
      layer: "Harness",
      subsystem: "scope-guard",
      ruleId: "FENCE_VIOLATION",
      sample: "FENCE VIOLATION on src/b.ts",
    });

    const retro = buildFactoryRetro(dir, loadProject(dir));
    const cacheStep = retro.tokenEfficiency.topExpensiveSteps.find((s) => s.action === "WAVE_1_TASK");
    const uncachedStep = retro.tokenEfficiency.topExpensiveSteps.find((s) => s.action === "RUN_STAGE(specification)");
    expect(cacheStep?.suggestion).toBe("KEEP");
    expect(uncachedStep?.suggestion).toBe("SLICE");
    expect(retro.recommendations.some((r) => r.includes("[Harness/Offload]") && r.includes("FIX_CYCLE:implementer"))).toBe(true);
  });

  test("6. Factory UI snapshot projects deduplicated runHistory with usageSource, cross-run ledger spend, windowMeter, and offloadCandidates", () => {
    const dir = createTempStarterRepo("sdd-ui-cost-meter-");
    const initId = loadProject(dir).context.initiative.id;
    const tsvPath = path.join(dir, ".sdd/audit/factory-runs.tsv");
    fs.mkdirSync(path.dirname(tsvPath), { recursive: true });
    fs.writeFileSync(
      tsvPath,
      [
        "timestamp\trun_id\tinitiative\tstatus\tdriver\trung\tsteps\tfix_cycles\ttokens\tcost_usd\tnote\tusage_source",
        `2026-01-01T00:00:00Z\tr1\t${initId}\tDONE\tclaude-cli\tdraft\t5\t0\t50000\t0.5000\tok\tcli`,
        `2026-01-01T00:00:01Z\tr1\t${initId}\tDONE\tclaude-cli\tdraft\t5\t0\t50000\t0.5000\tdup\tcli`,
        `2026-01-02T00:00:00Z\tr2\t${initId}\tDONE\tclaude-cli\tdraft\t5\t0\t50000\t0.5000\tok\tcli`,
        `2026-01-03T00:00:00Z\tr3\t${initId}\tDONE\tclaude-cli\tdraft\t5\t0\t25000\t0.2500\tok\tcli`,
        `2026-01-04T00:00:00Z\tr4\t${initId}\tDONE\tclaude-cli\tdraft\t5\t0\t25000\t0.2500\tok\testimated`,
      ].join("\n") + "\n",
      "utf8",
    );
    recordIncident(dir, {
      runId: "r1",
      initiativeId: initId,
      kind: "fix_cycle",
      failureClass: "FIX_CYCLE:implementer",
      problem: { code: "tests-failed" },
      layer: "Harness",
      ruleId: "SLOP_MARKER",
      sample: "SLOP_MARKER @ts-ignore",
    });
    recordIncident(dir, {
      runId: "r2",
      initiativeId: initId,
      kind: "fix_cycle",
      failureClass: "FIX_CYCLE:implementer",
      problem: { code: "tests-failed" },
      layer: "Harness",
      ruleId: "SLOP_MARKER",
      sample: "SLOP_MARKER TODO",
    });

    const snap = buildFactoryUiSnapshot(dir);
    // Deduplicated r1 -> 4 distinct runs
    expect(snap.runHistory.length).toBe(4);
    expect(snap.runHistory[3].usageSource).toBe("estimated");
    expect(snap.overview.ledgerTokens).toBe(150_000);
    expect(snap.overview.ledgerCostUsd).toBeCloseTo(1.5, 4);
    expect(snap.overview.estimatedRunSharePct).toBe(25);
    expect(snap.inbox[0]?.ledgerRuns).toBe(4);
    expect(snap.inbox[0]?.ledgerTokens).toBe(150_000);
    expect(snap.inbox[0]?.ledgerCostUsd).toBeCloseTo(1.5, 4);
    expect(snap.inbox[0]?.estimatedRunSharePct).toBe(25);
    expect(snap.governance[0]?.retroSummary.windowMeter?.status).toBe("compared");
    expect(snap.governance[0]?.retroSummary.windowMeter?.reliable).toBe(false);
    expect(snap.governance[0]?.retroSummary.offloadCandidates?.some((c) => c.includes("[Harness/Offload]"))).toBe(true);
  });
});
