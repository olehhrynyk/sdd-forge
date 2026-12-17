import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runFactory } from "../src/factory/orchestrator.ts";
import { loadProject } from "../src/loader.ts";
import { onboardProject } from "../src/onboard.ts";
import { parseCommandArgs, runToolCapability } from "../src/tools-runner.ts";

const WORKSPACE_ROOT = path.resolve(import.meta.dir, "..");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setupReadyForStage5(dir: string, testRunnerCmd: string) {
  onboardProject(WORKSPACE_ROOT, {
    target: dir,
    name: "test-gate-demo",
    packs: ["backend-api"],
    runtimes: ["claude-code"],
  });
  fs.writeFileSync(
    path.join(dir, ".sdd/tools.yaml"),
    `version: "0.1.0"
capabilities:
  test_runner:
    kind: "cli"
    stages: ["implementation", "validation", "runtime_verify"]
    command: ${JSON.stringify(testRunnerCmd)}
    read_only: false
    required: true
`,
    "utf8",
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/app.ts"), "export const ok = true;\n", "utf8");

  const ctxPath = path.join(dir, ".sdd/context.yaml");
  const ctx = Bun.YAML.parse(fs.readFileSync(ctxPath, "utf8")) as Record<string, any>;
  ctx.stage = { current: "implementation", status: "in_progress" };
  ctx.gates.gate_1_discovery.status = "approved";
  ctx.gates.gate_2_requirements.status = "approved";
  ctx.gates.gate_3_spec.status = "approved";
  ctx.gates.gate_4_plan.status = "approved";
  ctx.tasks = [
    {
      id: "T-01",
      title: "App module",
      slice_type: "vertical_slice",
      seam: "app",
      status: "done",
      blocked_by: [],
      output_paths: ["src/app.ts"],
      spec_refs: ["REQ-01"],
    },
  ];
  fs.writeFileSync(ctxPath, Bun.YAML.stringify(ctx, null, 2), "utf8");
}

describe("IMP-005: Mechanical .sdd/tools.yaml test_runner Pre-Review Gate", () => {
  test("parseCommandArgs preserves single/double quoted arguments and escapes", () => {
    expect(parseCommandArgs(`bun test --filter "my spaced test" 'single arg'`)).toEqual([
      "bun",
      "test",
      "--filter",
      "my spaced test",
      "single arg",
    ]);
  });

  test("runToolCapability handles passing command, failing command, stage filter, missing binary, and timeout", async () => {
    const dir = makeTempDir("sdd-tool-cap-");
    try {
      fs.mkdirSync(path.join(dir, ".sdd"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, ".sdd/tools.yaml"),
        `version: "0.1.0"
capabilities:
  pass_cmd:
    kind: "cli"
    stages: ["validation"]
    command: "${process.execPath} -e \\"console.log('ALL_OK')\\""
  fail_cmd:
    kind: "cli"
    stages: ["validation"]
    command: "${process.execPath} -e \\"console.error('ASSERT_BOOM'); process.exit(1)\\""
  missing_cmd:
    kind: "cli"
    stages: ["validation"]
    command: "nonexistent-sdd-binary-xyz-999 --version"
  slow_cmd:
    kind: "cli"
    stages: ["validation"]
    command: "${process.execPath} -e \\"setTimeout(() => {}, 10000)\\""
`,
        "utf8",
      );

      const passRes = await runToolCapability(dir, "pass_cmd", { stage: "validation" });
      expect(passRes.ran).toBe(true);
      expect(passRes.ok).toBe(true);
      expect(passRes.outputTail).toContain("ALL_OK");

      const skipStage = await runToolCapability(dir, "pass_cmd", { stage: "discovery" });
      expect(skipStage.ran).toBe(false);

      const failRes = await runToolCapability(dir, "fail_cmd", { stage: "validation" });
      expect(failRes.ran).toBe(true);
      expect(failRes.ok).toBe(false);
      expect(failRes.exitCode).toBe(1);
      expect(failRes.missingBinary).toBe(false);
      expect(failRes.outputTail).toContain("ASSERT_BOOM");

      const missRes = await runToolCapability(dir, "missing_cmd", { stage: "validation" });
      expect(missRes.ran).toBe(true);
      expect(missRes.ok).toBe(false);
      expect(missRes.missingBinary).toBe(true);

      const slowRes = await runToolCapability(dir, "slow_cmd", { stage: "validation", timeoutMs: 500 });
      expect(slowRes.ran).toBe(true);
      expect(slowRes.ok).toBe(false);
      expect(slowRes.timedOut).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("failing test_runner short-circuits Stage 5 LLM reviewers ($0.00), routes to RUN_FIX_CYCLE, and passes after fix", async () => {
    const dir = makeTempDir("sdd-test-gate-fix-");
    try {
      const marker = path.join(dir, ".fixed");
      fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "scripts/run-tests.ts"),
        `import fs from "node:fs";
if (!fs.existsSync(${JSON.stringify(marker)})) {
  console.error("TEST_BROKEN");
  process.exit(1);
}
console.log("TEST_GREEN");
`,
        "utf8",
      );
      setupReadyForStage5(dir, `${process.execPath} scripts/run-tests.ts`);

      const rolesRun: string[] = [];
      const res = await runFactory({
        rootDir: dir,
        driverId: "mock",
        runTestGate: true,
        enforceStageGatekeepers: false,
        maxSteps: 12,
        mockHandler: (brief) => {
          rolesRun.push(brief.role);
          if (brief.role === "implementer") {
            fs.writeFileSync(marker, "fixed", "utf8");
          }
          return { ok: true, summary: "PASS", durationMs: 1 };
        },
      });

      expect(res.status).toBe("PAUSED_AT_GATE");
      expect(res.pausedGate?.gateId).toBe("gate_6_promote");
      // Cycle 1 test_runner failed -> short-circuited reviewers -> implementer ran FIRST -> cycle 2 test_runner passed -> reviewers ran!
      expect(rolesRun[0]).toBe("implementer");
      expect(rolesRun).toContain("reviewer_standards");
      expect(rolesRun).toContain("reviewer_spec");

      const loaded = loadProject(dir);
      expect(loaded.context.checks?.test_runner?.status).toBe("pass");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("missing test_runner binary returns ENVIRONMENT_FAILURE immediately without wasting LLM fix cycles", async () => {
    const dir = makeTempDir("sdd-test-gate-env-");
    try {
      setupReadyForStage5(dir, "nonexistent-test-runner-bin-xyz --run");
      let llmCalls = 0;
      const res = await runFactory({
        rootDir: dir,
        driverId: "mock",
        runTestGate: true,
        enforceStageGatekeepers: false,
        mockHandler: () => {
          llmCalls++;
          return { ok: true, summary: "never", durationMs: 1 };
        },
      });
      expect(res.status).toBe("ENVIRONMENT_FAILURE");
      expect(llmCalls).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
