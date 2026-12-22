import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  buildSparsePrompt,
  evaluateLiveDriverOutcome,
  OpenHandsDriver,
} from "../src/factory/drivers/index.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerDriver } from "../src/factory/types.ts";
import { evaluateStageGate } from "../src/gatekeeper.ts";
import { loadProject } from "../src/loader.ts";
import { sliceSpecForTask } from "../src/spec-slicer.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

function initGitRepo(dir: string) {
  const run = (args: string[]) => {
    const p = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (p.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(p.stderr)}`);
    }
  };
  run(["init", "-b", "main"]);
  run(["config", "user.email", "test@sdd-forge.local"]);
  run(["config", "user.name", "SDD Test"]);
  run(["add", "-A"]);
  run(["commit", "-m", "chore: initial fixture"]);
}

describe("Slice A: Fail-Closed Verdicts, OpenHands Timeout, Worktree Spec Slices & Ask-Once Prompt", () => {
  test("1. evaluateLiveDriverOutcome fails closed when expectStructuredVerdict=true receives prose or missing verdict", () => {
    // Reproduces Astra's finding: "BLOCKED missing input" with exit 0 MUST fail closed
    const blockedProse = evaluateLiveDriverOutcome({
      driverLabel: "claude-cli",
      exitCode: 0,
      summaryText: "BLOCKED missing input: credentials not provided",
      defaultAxis: "standards",
      expectStructuredVerdict: true,
    });
    expect(blockedProse.ok).toBe(false);
    expect(blockedProse.failureKind).toBe("environment");
    expect(blockedProse.error).toContain("[INVALID_VERDICT]");

    // Explicit valid PASS succeeds
    const validPass = evaluateLiveDriverOutcome({
      driverLabel: "claude-cli",
      exitCode: 0,
      summaryText: '```json\n{"verdict":"PASS","summary":"Clean","issues":[]}\n```',
      defaultAxis: "standards",
      expectStructuredVerdict: true,
    });
    expect(validPass.ok).toBe(true);
    expect(validPass.error).toBeUndefined();

    // Explicit FAIL synthesizes blocking issue & returns defect failureKind
    const validFail = evaluateLiveDriverOutcome({
      driverLabel: "codex-cli",
      exitCode: 0,
      summaryText: '```json\n{"verdict":"FAIL","summary":"SQL bug","issues":[]}\n```',
      defaultAxis: "spec",
      expectStructuredVerdict: true,
    });
    expect(validFail.ok).toBe(false);
    expect(validFail.failureKind).toBe("defect");
    expect((validFail.structured?.issues ?? []).some((i) => i.severity === "blocking")).toBe(true);

    // Non-structured worker (expectStructuredVerdict=false) accepts normal prose on exit 0
    const nonReview = evaluateLiveDriverOutcome({
      driverLabel: "claude-cli",
      exitCode: 0,
      summaryText: "Implemented slice cleanly.",
      defaultAxis: "standards",
      expectStructuredVerdict: false,
    });
    expect(nonReview.ok).toBe(true);
  });

  test("2. OpenHandsDriver fails closed with timeout when async polling never reaches a terminal status", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/api/conversations") {
          return Response.json({ conversation_id: "conv-stuck-1", status: "running" });
        }
        if (req.method === "GET" && url.pathname === "/api/conversations/conv-stuck-1") {
          return Response.json({ conversation_id: "conv-stuck-1", status: "running" });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const prevUrl = process.env.SDD_OPENHANDS_SERVER_URL;
    const prevPoll = process.env.SDD_OPENHANDS_POLL_MS;
    process.env.SDD_OPENHANDS_SERVER_URL = `http://127.0.0.1:${server.port}`;
    process.env.SDD_OPENHANDS_POLL_MS = "50";
    try {
      const driver = new OpenHandsDriver();
      const res = await driver.dispatch({
        runId: "run-oh-timeout",
        role: "reviewer_standards",
        stage: "validation",
        model: "claude-sonnet-4-6",
        effort: "medium",
        cwd: process.cwd(),
        workerPreamblePath: ".sdd/constitution.md",
        pointers: [".sdd/context.yaml"],
        objective: "Review code",
        timeoutMs: 130,
        expectStructuredVerdict: true,
      });
      expect(res.ok).toBe(false);
      expect(res.failureKind).toBe("timeout");
      expect(res.timeoutKind).toBe("wall");
      expect(res.error).toContain("timed out");
      expect(res.error).toContain("running");
    } finally {
      server.stop(true);
      if (prevUrl === undefined) delete process.env.SDD_OPENHANDS_SERVER_URL;
      else process.env.SDD_OPENHANDS_SERVER_URL = prevUrl;
      if (prevPoll === undefined) delete process.env.SDD_OPENHANDS_POLL_MS;
      else process.env.SDD_OPENHANDS_POLL_MS = prevPoll;
    }
  });

  test("3. Stage 5 two-axis review fails closed (never advances to awaiting_gate) when a reviewer returns ok:false with empty issues", async () => {
    const dir = createTempStarterRepo("sdd-stage5-fail-closed-");
    const proj = loadProject(dir);
    proj.context.stage.current = "validation";
    proj.context.stage.status = "in_progress";
    proj.context.gates.gate_3_spec.status = "approved";
    proj.context.gates.gate_4_plan.status = "approved";
    for (const t of proj.context.tasks) t.status = "done";
    persistContext(dir, proj.context);

    const brokenReviewerDriver: WorkerDriver = {
      id: "mock",
      async dispatch(brief: WorkerBrief) {
        if (brief.role === "reviewer_standards") {
          return {
            ok: false,
            summary: "Malformed output",
            error: "[INVALID_VERDICT] claude-cli exited 0 without a valid structured JSON verdict (PASS|FAIL)",
            failureKind: "environment",
            issues: [],
            durationMs: 5,
          };
        }
        return { ok: true, summary: "Spec clean", issues: [], durationMs: 5 };
      },
    };

    const res = await runFactory({
      rootDir: dir,
      driver: brokenReviewerDriver,
      driverId: "mock",
      enforceStageGatekeepers: false,
      runTestRunnerGate: false,
      maxSteps: 3,
    });

    expect(res.status).toBe("ENVIRONMENT_FAILURE");
    expect(res.blockedReason).toContain("failed closed");
    const after = loadProject(dir);
    expect(after.context.stage.status).toBe("in_progress");
    expect(after.context.stage.status).not.toBe("awaiting_gate");
  });

  test("4. spec-slicer collects continuation-line REQ IDs and gatekeeper catches dangling task spec_refs", () => {
    const dir = createTempStarterRepo("sdd-slicer-cont-");
    const proj = loadProject(dir);
    proj.specMd = [
      "# Demo Spec",
      "",
      "## Requirements",
      "- **REQ-01**: Parent requirement.",
      "  - Extends **REQ-99**: nested continuation requirement.",
      "- **REQ-02**: Independent requirement.",
    ].join("\n");

    const slice = sliceSpecForTask(proj, {
      id: "T-01",
      title: "Test continuation capture",
      slice_type: "vertical_slice",
      status: "ready",
      blocked_by: [],
      output_paths: ["src/a.ts"],
      acceptance_criteria: ["ok"],
      spec_refs: ["REQ-01", "REQ-99"],
    });
    expect(slice.matchedReqIds).toEqual(["REQ-01", "REQ-99"]);
    expect(slice.missingReqIds).toEqual([]);

    // Gatekeeper plan stage must reject a task referencing nonexistent REQ-77
    const badProj = loadProject(dir);
    badProj.context.tasks = [
      {
        ...badProj.context.tasks[0],
        spec_refs: ["REQ-01", "REQ-02", "REQ-03", "REQ-04", "REQ-77"],
      },
    ];
    const gateRes = evaluateStageGate(badProj, "planner", { verifyOutputFilesOnDisk: false });
    expect(gateRes.ok).toBe(false);
    expect(gateRes.failures.some((f) => f.includes("REQ-77") && f.includes("unknown spec_ref"))).toBe(true);
  });

  test("5. Isolated worktree dispatch blocks dangling spec_refs with 0 dispatches, delivers slice inline without untracked worktree files, and includes ask-once rule", async () => {
    const dir = createTempStarterRepo("sdd-wt-slice-");
    const cfgPath = path.join(dir, ".sdd/config.yaml");
    const cfg = Bun.YAML.parse(fs.readFileSync(cfgPath, "utf8")) as any;
    cfg.governance.profile = "fast";
    cfg.stack = { ...(cfg.stack ?? {}), factory: "headless" };
    cfg.factory = { ...(cfg.factory ?? {}), worktree_isolation: true };
    fs.writeFileSync(cfgPath, Bun.YAML.stringify(cfg, null, 2), "utf8");

    const ctxPath = path.join(dir, ".sdd/context.yaml");
    const ctx = Bun.YAML.parse(fs.readFileSync(ctxPath, "utf8")) as any;
    ctx.stage.current = "implementation";
    ctx.gates.gate_3_spec.status = "approved";
    ctx.gates.gate_4_plan.status = "approved";
    ctx.gates.gate_6_promote.status = "approved";
    // (a) Dangling REQ-99 -> MUST block BEFORE dispatching any implementer!
    ctx.tasks = [{ ...ctx.tasks[0], id: "T-BAD", spec_refs: ["REQ-02", "REQ-99"] }];
    fs.writeFileSync(ctxPath, Bun.YAML.stringify(ctx, null, 2), "utf8");
    initGitRepo(dir);

    let badDispatches = 0;
    const badRes = await runFactory({
      rootDir: dir,
      driverId: "mock",
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
      runTestRunnerGate: false,
      mockHandler: async () => {
        badDispatches++;
        return { ok: true, durationMs: 1, summary: "should not run" };
      },
    });
    expect(badRes.status).toBe("BLOCKED");
    expect(badRes.blockedReason).toContain("REQ-99");
    expect(badDispatches).toBe(0);

    // (b) Valid REQ-02 in isolated worktree -> receives slice via inlineContext, NO dangling slice pointer, and ask-once rule in prompt
    const ctxGood = Bun.YAML.parse(fs.readFileSync(ctxPath, "utf8")) as any;
    ctxGood.tasks = [{ ...ctxGood.tasks[0], id: "T-01", spec_refs: ["REQ-02"] }];
    fs.writeFileSync(ctxPath, Bun.YAML.stringify(ctxGood, null, 2), "utf8");
    Bun.spawnSync(["git", "add", ".sdd/context.yaml"], { cwd: dir });
    Bun.spawnSync(["git", "commit", "-m", "chore: restore valid T-01"], { cwd: dir });

    let capturedBrief: WorkerBrief | null = null;
    let sliceExistsInWorktree = false;
    let worktreeGitStatus = "";
    const goodRes = await runFactory({
      rootDir: dir,
      driverId: "mock",
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
      runTestRunnerGate: false,
      mockHandler: async (brief) => {
        if (brief.stage === "implementation" && brief.taskId === "T-01") {
          capturedBrief = brief;
          sliceExistsInWorktree = fs.existsSync(path.join(brief.cwd, ".sdd/audit/slices"));
          const st = Bun.spawnSync(["git", "status", "--short"], { cwd: brief.cwd, stdout: "pipe", stderr: "pipe" });
          worktreeGitStatus = new TextDecoder().decode(st.stdout).trim();
        }
        return { ok: true, durationMs: 1, summary: `ok ${brief.stage}` };
      },
    });

    expect(goodRes.status).toBe("DONE");
    expect(capturedBrief).not.toBeNull();
    expect(capturedBrief!.cwd).not.toBe(dir); // genuinely isolated worktree!
    // No broken parent-only slice pointer in isolated worktree pointers
    expect(capturedBrief!.pointers.some((p) => p.includes(".sdd/audit/slices/"))).toBe(false);
    // No untracked slice written inside wt.workDir (keeps git add -A clean)
    expect(sliceExistsInWorktree).toBe(false);
    expect(worktreeGitStatus).toBe("");
    // Slice delivered inline and rendered cleanly into sparse prompt alongside ask-once rule
    expect(capturedBrief!.inlineContext?.length).toBe(1);
    const renderedPrompt = buildSparsePrompt(capturedBrief!);
    expect(renderedPrompt).toContain("## Inline Context: Task Spec Slice (T-01)");
    expect(renderedPrompt).toContain("REQ-02");
    expect(renderedPrompt).not.toContain("REQ-04:");
    expect(renderedPrompt).toContain("stop immediately and report the exact missing prerequisite once");
    // Only reviewers judge; what they lack themselves must not reach the implementer as a defect
    const toolRule = "A tool, MCP server or permission that you lack is not one";
    expect(renderedPrompt).not.toContain(toolRule);
    expect(buildSparsePrompt({ ...capturedBrief!, role: "reviewer_standards", expectStructuredVerdict: true })).toContain(toolRule);
    // Or reviewers block on invoices of 90 trillion, and a small feature runs out of repair rounds
    expect(buildSparsePrompt({ ...capturedBrief!, role: "stage_reviewer", expectStructuredVerdict: true })).toContain("With only warnings the verdict is PASS");
  });
});
