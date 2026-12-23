import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runFactory } from "../src/factory/orchestrator.ts";
import { approveGate } from "../src/factory/state-machine.ts";
import { loadProject } from "../src/loader.ts";
import { onboardProject } from "../src/onboard.ts";
import { parseCommandArgs, runToolCapability } from "../src/tools-runner.ts";
import type { DomainPackManifest } from "../src/types.ts";

const WORKSPACE_ROOT = path.resolve(import.meta.dir, "..");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setupReadyForStage5(dir: string, testRunnerCmd: string, stages = ["implementation", "validation", "runtime_verify"]) {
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
    stages: ${JSON.stringify(stages)}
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

describe("A change whose tests did not run is not merged without a person", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  async function runToTheEnd(command: string, stages?: string[], verifier: (cwd: string) => void = () => {}) {
    const dir = makeTempDir("sdd-no-tests-");
    dirs.push(dir);
    setupReadyForStage5(dir, command, stages);
    const events: string[] = [];
    const start = () =>
      runFactory({
        rootDir: dir,
        driverId: "mock",
        autonomyRung: "full-autopilot",
        runTestGate: true,
        enforceStageGatekeepers: false,
        onEvent: (e) => events.push(e),
        mockHandler: (brief) => {
          if (brief.role === "verifier") verifier(brief.cwd);
          return { ok: true, summary: "PASS", durationMs: 1, issues: [] };
        },
      });
    return { dir, events, start, result: await start() };
  }

  test("without a test command, full autopilot warns at the start and waits for approval", async () => {
    const { dir, events, start, result } = await runToTheEnd("");
    const reason = "not covered by an automatic test run: 'test_runner' has no command in .sdd/tools.yaml";
    expect(events.filter((e) => e.startsWith("[TESTS]"))).toEqual([expect.stringContaining("No tests will run before the reviews: 'test_runner' has no command in .sdd/tools.yaml")]);
    expect(result).toMatchObject({ status: "PAUSED_AT_GATE", pausedGate: { gateId: "gate_6_promote", escalatedBy: [reason] } });
    expect(fs.readFileSync(path.join(dir, result.pausedGate!.approvalPackagePath!), "utf8")).toContain(reason);

    approveGate(dir, "gate_6_promote", "Ann");
    expect((await start()).status).toBe("DONE");
  });

  test("a command that is not used in the review stage counts as none", async () => {
    const { result } = await runToTheEnd("true", ["runtime_verify"]);
    expect(result).toMatchObject({ status: "PAUSED_AT_GATE", pausedGate: { escalatedBy: [expect.stringContaining("does not run in the stage 'validation'")] } });
  });

  test("with tests that ran, full autopilot goes on as before", async () => {
    const { events, result } = await runToTheEnd("true");
    expect(result.status).toBe("DONE");
    expect(events.join("\n")).not.toContain("[TESTS]");
  });

  test("an agent cannot say that they passed", async () => {
    const { dir, events, result } = await runToTheEnd("", undefined, (cwd) => {
      const file = path.join(cwd, ".sdd/context.yaml");
      const state = Bun.YAML.parse(fs.readFileSync(file, "utf8")) as Record<string, any>;
      state.checks.test_runner = { status: "pass", failures: [] };
      fs.writeFileSync(file, Bun.YAML.stringify(state, null, 2));
    });
    expect(events.join("\n")).toContain("An agent changed checks.test_runner. Restored.");
    expect(result.status).toBe("PAUSED_AT_GATE");
    expect(loadProject(dir).context.checks.test_runner.status).toBe("not_run");
  });
});

test("builders of data products are told what their reviewers check", () => {
  const pack = path.join(WORKSPACE_ROOT, "skills/packs/data-engineering");
  const { stage_hooks } = Bun.YAML.parse(fs.readFileSync(path.join(pack, "pack.yaml"), "utf8")) as DomainPackManifest;
  const rules = stage_hooks!.implementation!.safety_rules!;
  const checklist = fs.readFileSync(path.join(pack, "checklists/data-product-gates.md"), "utf8").split("\n");
  // Rules that said less than the checklist cost blocked reviews and repairs
  for (const [about, terms] of [
    ["PII patterns", ["column names", "string values", "emails", "phone numbers", "SSNs"]],
    ["untime metrics", ["row counts", "per-partition duration", "source freshness maxima", "staleness warnings", "pipeline run"]],
  ] as const) {
    for (const said of [rules, checklist]) for (const term of terms) expect(said.find((line) => line.includes(about))).toContain(term);
  }
});
