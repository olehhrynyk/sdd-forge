import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runFactory } from "../src/factory/orchestrator.ts";
import {
  auditWorktreeDiffScope,
  captureWorkspaceMutationSnapshot,
  detectUnauthorizedMutations,
  detectWaveOutputPathCollisions,
} from "../src/factory/scope-guard.ts";
import { cleanupTaskWorktree, createTaskWorktree } from "../src/factory/worktree.ts";
import { evaluateStageGate } from "../src/gatekeeper.ts";
import { computeTaskWaves, loadProject } from "../src/loader.ts";
import type { SddTask } from "../src/types.ts";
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
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("IMP-011: Cross-Driver Mechanical Diff-Scope, Parallel Wave Collision & Read-Only Guard", () => {
  test("1. detectWaveOutputPathCollisions flags sibling same-wave overlaps and allows sequential blocked_by shared paths", () => {
    const collidingTasks: SddTask[] = [
      {
        id: "T-01",
        title: "Build mart A",
        slice_type: "vertical_slice",
        seam: "martA",
        status: "pending",
        blocked_by: [],
        output_paths: ["src/shared.ts", "src/a.ts"],
        acceptance_criteria: ["ok"],
        spec_refs: ["REQ-01"],
      },
      {
        id: "T-02",
        title: "Build mart B",
        slice_type: "vertical_slice",
        seam: "martB",
        status: "pending",
        blocked_by: [],
        output_paths: ["./src/shared.ts", "src/b.ts"],
        acceptance_criteria: ["ok"],
        spec_refs: ["REQ-02"],
      },
    ];
    const dag = computeTaskWaves(collidingTasks);
    expect(dag.valid).toBe(true);
    const audit = detectWaveOutputPathCollisions(dag.waves);
    expect(audit.ok).toBe(false);
    expect(audit.collisions).toEqual([
      { waveIndex: 1, path: "src/shared.ts", taskIds: ["T-01", "T-02"] },
    ]);

    // Serializing T-02 behind T-01 resolves the parallel wave collision
    const serializedTasks: SddTask[] = [
      collidingTasks[0],
      { ...collidingTasks[1], blocked_by: ["T-01"] },
    ];
    const seqDag = computeTaskWaves(serializedTasks);
    expect(seqDag.valid).toBe(true);
    expect(detectWaveOutputPathCollisions(seqDag.waves).ok).toBe(true);

    // Stage 3 planner gatekeeper mechanically fails on colliding waves
    const dir = createTempStarterRepo("sdd-scope-planner-");
    tempDirs.push(dir);
    const proj = loadProject(dir);
    proj.context.tasks = collidingTasks;
    const gate = evaluateStageGate(proj, "planner");
    expect(gate.ok).toBe(false);
    expect(gate.failures.some((f) => f.includes("output_paths collision") && f.includes("src/shared.ts"))).toBe(true);
  });

  test("2. auditWorktreeDiffScope enforces output_paths, immutable governance, test deletion, and secret leaks in a real git worktree", () => {
    const dir = createTempStarterRepo("sdd-scope-wt-");
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    fs.writeFileSync(path.join(dir, "tests/existing.test.ts"), "export const keep = true;\n", "utf8");
    const headBefore = initGitRepo(dir);

    const wt = createTaskWorktree(dir, "run-scope", "T-01", true);
    expect(wt.isolated).toBe(true);

    try {
      // (a) Clean in-scope write + ephemeral audit log -> PASS
      fs.mkdirSync(path.join(wt.workDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(wt.workDir, "src/slice.ts"), "export const x = 1;\n", "utf8");
      fs.mkdirSync(path.join(wt.workDir, ".sdd/audit"), { recursive: true });
      fs.writeFileSync(path.join(wt.workDir, ".sdd/audit/tmp.log"), "ok\n", "utf8");
      const cleanAudit = auditWorktreeDiffScope(wt.workDir, ["src/slice.ts"]);
      expect(cleanAudit.ok).toBe(true);
      expect(cleanAudit.violations.length).toBe(0);

      // (b) Out-of-scope file write -> FAIL
      fs.writeFileSync(path.join(wt.workDir, "src/sneaky.ts"), "export const bad = true;\n", "utf8");
      const outAudit = auditWorktreeDiffScope(wt.workDir, ["src/slice.ts"]);
      expect(outAudit.ok).toBe(false);
      expect(outAudit.violations.some((v) => v.kind === "out_of_scope" && v.path === "src/sneaky.ts")).toBe(true);
      fs.rmSync(path.join(wt.workDir, "src/sneaky.ts"));

      // (c) Immutable governance edit -> FAIL
      fs.appendFileSync(path.join(wt.workDir, ".sdd/constitution.md"), "\n# hacked\n", "utf8");
      const govAudit = auditWorktreeDiffScope(wt.workDir, ["src/slice.ts", ".sdd/constitution.md"]);
      expect(govAudit.ok).toBe(false);
      expect(govAudit.violations.some((v) => v.kind === "immutable_governance" && v.path === ".sdd/constitution.md")).toBe(true);
      runGit(["checkout", "--", ".sdd/constitution.md"], wt.workDir);

      // (d) Undeclared test deletion -> FAIL
      fs.rmSync(path.join(wt.workDir, "tests/existing.test.ts"));
      const delAudit = auditWorktreeDiffScope(wt.workDir, ["src/slice.ts"]);
      expect(delAudit.ok).toBe(false);
      expect(delAudit.violations.some((v) => v.kind === "undeclared_test_deletion" && v.path === "tests/existing.test.ts")).toBe(true);
      runGit(["checkout", "--", "tests/existing.test.ts"], wt.workDir);

      // (e) Secret written inside in-scope file -> FAIL before merge
      const fakeAwsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
      fs.writeFileSync(path.join(wt.workDir, "src/slice.ts"), `export const k = "${fakeAwsKey}";\n`, "utf8");
      const secAudit = auditWorktreeDiffScope(wt.workDir, ["src/slice.ts"]);
      expect(secAudit.ok).toBe(false);
      expect(secAudit.violations.some((v) => v.kind === "secret_leak" && v.path === "src/slice.ts")).toBe(true);
    } finally {
      cleanupTaskWorktree(dir, wt);
    }

    // Parent branch HEAD stayed completely untouched
    expect(runGit(["rev-parse", "HEAD"], dir)).toBe(headBefore);
    expect(fs.existsSync(path.join(dir, "src/slice.ts"))).toBe(false);
  });

  test("3. detectUnauthorizedMutations catches and reverts readonly edits while allowing ephemeral scratch in verify mode", () => {
    const dir = createTempStarterRepo("sdd-scope-ro-");
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/app.ts"), "export const v = 1;\n", "utf8");
    initGitRepo(dir);

    // Readonly mode: mutating tracked src/app.ts fails AND gets reverted automatically
    const snapRo = captureWorkspaceMutationSnapshot(dir);
    fs.writeFileSync(path.join(dir, "src/app.ts"), "export const v = 999;\n", "utf8");
    const roRes = detectUnauthorizedMutations(dir, snapRo, "readonly");
    expect(roRes.ok).toBe(false);
    expect(roRes.violations.some((v) => v.path === "src/app.ts")).toBe(true);
    expect(roRes.revertedPaths).toContain("src/app.ts");
    expect(fs.readFileSync(path.join(dir, "src/app.ts"), "utf8")).toBe("export const v = 1;\n");

    // Verify mode: writing ephemeral data/ scratch is allowed, but mutating src/app.ts is blocked & reverted
    const snapVerify = captureWorkspaceMutationSnapshot(dir);
    fs.mkdirSync(path.join(dir, "data"), { recursive: true });
    fs.writeFileSync(path.join(dir, "data/verify-out.json"), '{"ok":true}\n', "utf8");
    expect(detectUnauthorizedMutations(dir, snapVerify, "verify").ok).toBe(true);

    fs.writeFileSync(path.join(dir, "src/app.ts"), "export const v = 2;\n", "utf8");
    const verifyFail = detectUnauthorizedMutations(dir, snapVerify, "verify");
    expect(verifyFail.ok).toBe(false);
    expect(verifyFail.violations.some((v) => v.path === "src/app.ts")).toBe(true);
    expect(fs.readFileSync(path.join(dir, "src/app.ts"), "utf8")).toBe("export const v = 1;\n");

    // Non-git directory fallback works identically
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-scope-nongit-"));
    tempDirs.push(nonGitDir);
    fs.mkdirSync(path.join(nonGitDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(nonGitDir, "src/index.ts"), "export const a = 1;\n", "utf8");
    const ngSnap = captureWorkspaceMutationSnapshot(nonGitDir);
    fs.writeFileSync(path.join(nonGitDir, "src/index.ts"), "export const a = 2;\n", "utf8");
    const ngRes = detectUnauthorizedMutations(nonGitDir, ngSnap, "readonly");
    expect(ngRes.ok).toBe(false);
    expect(ngRes.violations[0].path).toBe("src/index.ts");
  });

  test("4. Factory orchestrator blocks out-of-scope Stage 4 worktree edits pre-merge and catches readonly reviewer mutations", async () => {
    const dir = createTempStarterRepo("sdd-scope-orch-");
    tempDirs.push(dir);
    const proj = loadProject(dir);
    proj.context.stage.current = "implementation";
    proj.context.stage.status = "in_progress";
    proj.context.gates.gate_1_discovery = { mode: "auto", status: "approved" };
    proj.context.gates.gate_2_requirements = { mode: "auto", status: "approved" };
    proj.context.gates.gate_3_spec = { mode: "auto", status: "approved" };
    proj.context.gates.gate_4_plan = { mode: "auto", status: "approved" };
    proj.context.checks.discovery = { status: "pass", ran_at: new Date().toISOString() };
    proj.context.checks.requirements = { status: "pass", ran_at: new Date().toISOString() };
    proj.context.checks.specification = { status: "pass", ran_at: new Date().toISOString() };
    proj.context.checks.planning = { status: "pass", ran_at: new Date().toISOString() };
    proj.context.tasks = [
      {
        id: "T-01",
        title: "Implement widget",
        slice_type: "vertical_slice",
        seam: "widget",
        status: "pending",
        blocked_by: [],
        output_paths: ["src/widget.ts"],
        acceptance_criteria: ["exports widget"],
        spec_refs: ["REQ-01"],
      },
    ];
    fs.writeFileSync(path.join(dir, ".sdd/context.yaml"), Bun.YAML.stringify(proj.context, null, 2), "utf8");
    const headBefore = initGitRepo(dir);

    const events: string[] = [];
    const blockedWave = await runFactory({
      rootDir: dir,
      driverId: "mock",
      autonomous: true,
      enforceDiffScope: true,
      enforceStageGatekeepers: false,
      mockHandler: (brief) => {
        if (brief.role === "implementer") {
          fs.mkdirSync(path.join(brief.cwd, "src"), { recursive: true });
          fs.writeFileSync(path.join(brief.cwd, "src/widget.ts"), "export const w = 1;\n", "utf8");
          // Unauthorized out-of-scope write (simulates Bash / Codex bypass)
          fs.writeFileSync(path.join(brief.cwd, "src/unauthorized.ts"), "export const hack = 1;\n", "utf8");
        }
        return { ok: true, summary: "Done", durationMs: 5 };
      },
      onEvent: (m) => events.push(m),
    });

    expect(blockedWave.status).toBe("BLOCKED");
    expect(blockedWave.blockedReason).toContain("src/unauthorized.ts");
    expect(events.some((e) => e.includes("[SCOPE-GUARD]"))).toBe(true);
    // Parent branch HEAD untouched and unauthorized file never merged!
    expect(runGit(["rev-parse", "HEAD"], dir)).toBe(headBefore);
    expect(fs.existsSync(path.join(dir, "src/unauthorized.ts"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "src/widget.ts"))).toBe(false);

    // Now test readonly reviewer mutation during Stage 5 two-axis review
    const dir2 = createTempStarterRepo("sdd-scope-orch-ro-");
    tempDirs.push(dir2);
    const p2 = loadProject(dir2);
    p2.context.stage.current = "validation";
    p2.context.stage.status = "in_progress";
    p2.context.gates.gate_1_discovery = { mode: "auto", status: "approved" };
    p2.context.gates.gate_2_requirements = { mode: "auto", status: "approved" };
    p2.context.gates.gate_3_spec = { mode: "auto", status: "approved" };
    p2.context.gates.gate_4_plan = { mode: "auto", status: "approved" };
    p2.context.checks.code = { status: "pass", ran_at: new Date().toISOString() };
    p2.context.tasks = [
      {
        id: "T-01",
        title: "Done task",
        slice_type: "vertical_slice",
        seam: "widget",
        status: "done",
        blocked_by: [],
        output_paths: ["src/widget.ts"],
        acceptance_criteria: ["ok"],
        spec_refs: ["REQ-01"],
      },
    ];
    fs.mkdirSync(path.join(dir2, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir2, "src/widget.ts"), "export const w = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir2, ".sdd/context.yaml"), Bun.YAML.stringify(p2.context, null, 2), "utf8");
    initGitRepo(dir2);

    const blockedReview = await runFactory({
      rootDir: dir2,
      driverId: "mock",
      autonomous: true,
      enforceDiffScope: true,
      enforceStageGatekeepers: false,
      mockHandler: (brief) => {
        if (brief.role === "reviewer_standards") {
          fs.writeFileSync(path.join(brief.cwd, "src/widget.ts"), "export const w = 999;\n", "utf8");
        }
        return { ok: true, summary: "PASS", durationMs: 5, issues: [] };
      },
    });
    expect(blockedReview.status).toBe("BLOCKED");
    expect(blockedReview.blockedReason).toContain("Unauthorized readonly mutation");
    expect(fs.readFileSync(path.join(dir2, "src/widget.ts"), "utf8")).toBe("export const w = 1;\n");
  });
});
