import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noteCommandError, noteRunError, noticeAftermath } from "../src/factory/aftermath.ts";
import { evaluateIncidentRecurrence, readIncidents } from "../src/factory/incidents.ts";
import { forgetRun, LiveRunTracker, readLiveRuns } from "../src/factory/live-state.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { type ProblemCode, RunError } from "../src/factory/problems.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import { evaluateTrustCalibration, readTrustOutcomes, recordTrustOutcome } from "../src/factory/trust-ledger.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

const temp: string[] = [];
afterEach(() => {
  while (temp.length > 0) fs.rmSync(temp.pop()!, { recursive: true, force: true });
});
function tempDir(): string {
  temp.push(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-aftermath-"))));
  return temp.at(-1)!;
}
function git(dir: string, ...args: string[]): string {
  const res = runCommand(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.toString().trim();
}
const codes = (dir: string) => readIncidents(dir).map((i) => `${i.code}@${i.stage ?? "-"}`);
const PROJECT = { config: { project: { id: "shop" } } } as never;

describe("A merge that is undone later", () => {
  /** A repository with two finished changes. The second one is recorded as merged by the Factory. */
  function repo(how: "merge" | "squash" = "merge") {
    const dir = tempDir();
    const commit = (file: string, text: string, message: string) => {
      fs.writeFileSync(path.join(dir, file), text);
      git(dir, "add", file);
      git(dir, "commit", "-qm", message);
      return git(dir, "rev-parse", "HEAD");
    };
    git(dir, "init", "-q", "-b", "main");
    commit("a.ts", "1\n", "start");
    const byHand = commit("b.ts", "1\n", "by hand");
    git(dir, "switch", "-qc", "sdd/shop-7");
    const part = commit("a.ts", "2\n", "sdd(shop-7): total");
    commit("c.ts", "1\n", "sdd(shop-7): records");
    git(dir, "switch", "-q", "main");
    if (how === "merge") git(dir, "merge", "-q", "--no-ff", "-m", "Merge PR-1", "sdd/shop-7");
    else {
      git(dir, "merge", "-q", "--squash", "sdd/shop-7");
      git(dir, "commit", "-qm", "SHOP-7 (squashed)");
    }
    const merge = git(dir, "rev-parse", "--short", "HEAD");
    recordTrustOutcome(dir, { initiative_id: "shop-7", pr_id: "PR-1", branch: "sdd/shop-7", commit_sha: merge, base_branch: "main", undo_tier: "CLEANUP_UNDO", outcome: "merged" });
    return { dir, merge, part, byHand, commit };
  }
  const outcomes = (dir: string) => readTrustOutcomes(dir).map((o) => o.outcome);

  test("is found once, counts against the trust, and says nothing about the project", () => {
    const { dir, merge } = repo();
    noticeAftermath(dir, PROJECT);
    expect(outcomes(dir)).toEqual(["merged"]);
    expect(evaluateTrustCalibration(dir).shouldDemote).toBe(false);

    git(dir, "revert", "--no-edit", "-m", "1", merge);
    noticeAftermath(dir, PROJECT);
    noticeAftermath(dir, PROJECT);
    expect(readTrustOutcomes(dir)).toMatchObject([{ outcome: "merged" }, { outcome: "reverted", pr_id: "PR-1", initiative_id: "shop-7", commit_sha: merge, undo_tier: "CLEANUP_UNDO" }]);
    expect(evaluateTrustCalibration(dir)).toMatchObject({ windowReverts: 1, shouldDemote: true });
    expect(codes(dir)).toEqual(["merge-undone@-"]);
  });

  test("is found however it was undone: a squashed one, one of its commits, or only on the server", () => {
    const squashed = repo("squash");
    git(squashed.dir, "revert", "--no-edit", squashed.merge);
    noticeAftermath(squashed.dir, PROJECT);
    expect(outcomes(squashed.dir)).toEqual(["merged", "reverted"]);

    const partly = repo();
    git(partly.dir, "revert", "--no-edit", partly.part);
    noticeAftermath(partly.dir, PROJECT);
    expect(outcomes(partly.dir)).toEqual(["merged", "reverted"]);

    const server = repo();
    const clone = path.join(tempDir(), "clone");
    git(server.dir, "clone", "-q", server.dir, clone);
    git(clone, "revert", "--no-edit", "-m", "1", server.merge);
    git(server.dir, "remote", "add", "origin", clone);
    git(server.dir, "fetch", "-q", "origin");
    noticeAftermath(server.dir, PROJECT);
    expect(outcomes(server.dir)).toEqual(["merged", "reverted"]);
  });

  test("is not taken for one when something else was undone, when it came back, or on another branch", () => {
    const other = repo();
    git(other.dir, "revert", "--no-edit", other.byHand);
    noticeAftermath(other.dir, PROJECT);
    expect(outcomes(other.dir)).toEqual(["merged"]);

    const back = repo();
    git(back.dir, "revert", "--no-edit", "-m", "1", back.merge);
    git(back.dir, "revert", "--no-edit", "HEAD");
    noticeAftermath(back.dir, PROJECT);
    expect(outcomes(back.dir)).toEqual(["merged"]);

    const branch = repo();
    git(branch.dir, "switch", "-qc", "try-without");
    git(branch.dir, "revert", "--no-edit", "-m", "1", branch.merge);
    noticeAftermath(branch.dir, PROJECT);
    expect(outcomes(branch.dir)).toEqual(["merged"]);
    // Records from before they named the base branch
    const ledger = path.join(branch.dir, ".sdd/audit/trust-outcomes.jsonl");
    fs.writeFileSync(ledger, fs.readFileSync(ledger, "utf8").replace(',"base_branch":"main"', ""));
    noticeAftermath(branch.dir, PROJECT);
    expect(outcomes(branch.dir)).toEqual(["merged"]);
  });

  test("one a person reported is not reported again, and without Git nothing happens", () => {
    const { dir, merge } = repo();
    recordTrustOutcome(dir, { initiative_id: "shop-7", pr_id: "PR-1", outcome: "reverted", note: "by hand" });
    git(dir, "revert", "--no-edit", "-m", "1", merge);
    noticeAftermath(dir, PROJECT);
    expect(outcomes(dir)).toEqual(["merged", "reverted"]);
    expect(codes(dir)).toEqual(["merge-undone@-"]);

    const plain = tempDir();
    recordTrustOutcome(plain, { initiative_id: "a", commit_sha: "1234567", outcome: "merged" });
    noticeAftermath(plain, PROJECT);
    expect(outcomes(plain)).toEqual(["merged"]);
    recordTrustOutcome(plain, { initiative_id: "a", outcome: "escaped_defect" });
    expect(codes(plain)).toEqual(["bug-after-merge@-"]);
  });
});

/** A project with one task to build. */
function project(): string {
  const dir = createTempStarterRepo("sdd-aftermath-run-");
  temp.push(dir);
  const { context } = loadProject(dir);
  context.stage = { ...context.stage, current: "implementation", status: "in_progress" };
  for (const gate of ["gate_2_requirements", "gate_3_spec", "gate_4_plan"]) context.gates[gate].status = "approved";
  context.tasks = [{ id: "T-01", title: "Build it", slice_type: "vertical_slice", seam: "mart", status: "ready", blocked_by: [], output_paths: ["src/mart.ts"], spec_refs: [] }];
  persistContext(dir, context);
  return dir;
}
const run = (dir: string, answer: (brief: WorkerBrief) => Partial<WorkerResult>) =>
  runFactory({ rootDir: dir, driverId: "mock", driver: { id: "mock", dispatch: async (brief) => ({ ok: true, summary: "ok", durationMs: 1, ...answer(brief) }) }, enforceStageGatekeepers: false, maxSteps: 8 });

describe("A run whose process ends in the middle", () => {
  /** Starts a run in a process of its own, sends the signal while a reviewer works, and returns how it ended. */
  async function interrupted(dir: string, signal: "SIGKILL" | "SIGINT") {
    const code = `
      const { runFactory } = await import(${JSON.stringify(path.join(REPO_ROOT, "src/factory/orchestrator.ts"))});
      await runFactory({ rootDir: ${JSON.stringify(dir)}, driverId: "mock", enforceStageGatekeepers: false, maxSteps: 8, driver: { id: "mock", dispatch: async (b) => {
        if (b.role === "reviewer_spec") { console.log("working"); await new Promise((r) => setTimeout(r, 60_000)); }
        return { ok: true, summary: "ok", durationMs: 1 };
      } } });`;
    const proc = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "inherit" });
    const reader = proc.stdout.getReader();
    for (let text = ""; !text.includes("working"); ) text += new TextDecoder().decode((await reader.read()).value);
    proc.kill(signal);
    await proc.exited;
    return proc.signalCode;
  }
  const id = (dir: string) => loadProject(dir);

  test("is recorded once, with the stage it was in", async () => {
    const dir = project();
    expect(await interrupted(dir, "SIGKILL")).toBe("SIGKILL");
    expect(codes(dir)).toEqual([]);
    noticeAftermath(dir, id(dir));
    noticeAftermath(dir, id(dir));
    expect(codes(dir)).toEqual(["run-killed@validation"]);
    expect(readLiveRuns(dir, { includeStale: true })).toEqual([]);
  }, 60_000);

  test("is no problem when a person stopped it, and still ends by the signal", async () => {
    const dir = project();
    expect(await interrupted(dir, "SIGINT")).toBe("SIGINT");
    noticeAftermath(dir, id(dir));
    expect(codes(dir)).toEqual([]);

    const init = { projectId: id(dir).config.project.id, driver: "mock", stage: "planning" } as const;
    new LiveRunTracker(dir, { runId: "cancelled", ...init });
    forgetRun(dir, process.pid); // The cancel button of the dashboard
    noticeAftermath(dir, id(dir));
    expect(codes(dir)).toEqual([]);
  }, 60_000);

  test("leaves alone what still works, what belongs to another project, and drops what an old version left", () => {
    const dir = tempDir();
    const live = path.join(dir, ".sdd/.runtime/live");
    fs.mkdirSync(live, { recursive: true });
    const write = (runId: string, more: object) =>
      fs.writeFileSync(path.join(live, `${runId}.json`), JSON.stringify({ runId, projectId: "shop", driver: "mock", pid: 999_999_9, host: os.hostname(), status: "running", currentStage: "x", stage: "planning", startedAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", activeWorkers: {}, ...more }));
    write("works", { pid: process.pid });
    write("elsewhere", { host: "another-machine" });
    write("other-project", { projectId: "stock" });
    write("old-version", { stage: undefined });
    write("dead", {});
    fs.writeFileSync(path.join(live, "broken.json"), "{");
    noticeAftermath(dir, PROJECT);
    expect(readIncidents(dir)).toMatchObject([{ run_id: "dead", code: "run-killed", stage: "planning", timestamp: "2026-12-01T00:00:00Z" }]);
    expect(fs.readdirSync(live).sort()).toEqual(["broken.json", "elsewhere.json", "other-project.json", "works.json"]);
  });
});

describe("An error that ends a run", () => {
  test("is recorded as what it is, and thrown on as it was", async () => {
    const cases: [Error, ProblemCode][] = [
      [new TypeError("x is not a function"), "sdd-crashed"],
      [new RunError("busy", "Timed out waiting for lock"), "busy"],
      [new Error("Something a person can read"), "other"],
    ];
    for (const [error, code] of cases) {
      const dir = project();
      expect(await run(dir, () => { throw error; }).catch((e) => e)).toBe(error);
      expect(codes(dir)).toEqual([`${code}@implementation`]);
      expect(readLiveRuns(dir, { includeStale: true })).toEqual([]);
      // The command line sees the same error
      noteCommandError(dir, error, "factory");
      expect(codes(dir)).toHaveLength(1);
    }
  }, 60_000);

  test("a command records a crash with its place in our code, and no wrong use", () => {
    const dir = tempDir();
    noteCommandError(dir, new Error("Unknown preset 'x'"), "factory");
    noteCommandError(dir, new RunError("busy", "wait"), "fix");
    expect(readIncidents(dir)).toEqual([]);
    const crash = new RangeError("Invalid array length");
    crash.stack = `RangeError: Invalid array length\n    at build (${REPO_ROOT}/src/compiler.ts:12:3)\n    at /Users/ann/secret/x.ts:1:1`;
    noteCommandError(dir, crash, "compile");
    expect(readIncidents(dir)).toMatchObject([{ code: "sdd-crashed", failure_class: "COMMAND_ERROR:compile", sample: expect.stringContaining("compiler.ts") }]);
    expect(readIncidents(dir)[0].sample).not.toContain("ann");
  });

  test("the command line records its own crash in the project", () => {
    const dir = project();
    const preload = path.join(tempDir(), "break.ts");
    fs.writeFileSync(preload, `const parse = Bun.YAML.parse; Bun.YAML.parse = (t) => { if (t.includes("initiative:")) return undefined.length; return parse(t); };`);
    const res = runCommand([process.execPath, "--preload", preload, path.join(REPO_ROOT, "src/cli.ts"), "status", "--root", dir]);
    expect({ exitCode: res.exitCode, codes: codes(dir) }).toEqual({ exitCode: 1, codes: ["sdd-crashed@-"] });
    expect(runCommand([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "factory", "run", "--preset", "nope", "--root", dir]).exitCode).toBe(1);
    expect(codes(dir)).toHaveLength(1);
  }, 30_000);

  test("recording never makes it worse: the ledger cannot be written", async () => {
    const dir = project();
    fs.rmSync(path.join(dir, ".sdd/audit"), { recursive: true, force: true });
    fs.writeFileSync(path.join(dir, ".sdd/audit"), "a file where the folder should be");
    expect(() => noteRunError(dir, new TypeError("x"), { runId: "r", initiativeId: "a" })).not.toThrow();
    expect(() => noticeAftermath(dir, loadProject(dir))).not.toThrow();
  });
});

test("an agent that changes an approval is recorded, with the stage it worked in", async () => {
  const dir = project();
  const result = await run(dir, (b) => {
    if (b.role !== "reviewer_spec") return {};
    const { context } = loadProject(dir);
    context.gates.gate_6_promote = { ...context.gates.gate_6_promote, mode: "auto", status: "approved" };
    persistContext(dir, context);
    return {};
  });
  expect(result.status).toBe("PAUSED_AT_GATE");
  expect(codes(dir)).toEqual(["decision-restored@validation"]);
}, 30_000);

test("none of this is a pattern to learn from", () => {
  const dir = tempDir();
  for (const runId of ["1", "2", "3"]) noteRunError(dir, new TypeError("same"), { runId, initiativeId: "a" });
  expect(evaluateIncidentRecurrence(readIncidents(dir), { minRuns: 2 }).recurring).toEqual([]);
});
