import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commitsOf, noteCommandError, noteRunError, noticeAftermath } from "../src/factory/aftermath.ts";
import { evaluateIncidentRecurrence, readIncidents } from "../src/factory/incidents.ts";
import { LiveRunTracker, readLiveRuns } from "../src/factory/live-state.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { type ProblemCode, RunError } from "../src/factory/problems.ts";
import { cancelSupervisedFactoryRun, startSupervisedFactoryRun } from "../src/factory/run-supervisor.ts";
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
  function repo(how: "merge" | "squash" | "ff-only" = "merge") {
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
    const base_sha = byHand;
    git(dir, "switch", "-qc", "sdd/shop-7");
    const part = commit("a.ts", "2\n", "sdd(shop-7): total");
    const head_sha = commit("c.ts", "1\n", "sdd(shop-7): records");
    const commits = commitsOf(dir, { verification_attestation: { base_sha, head_sha } as never });
    git(dir, "switch", "-q", "main");
    if (how === "merge") git(dir, "merge", "-q", "--no-ff", "-m", "Merge PR-1", "sdd/shop-7");
    else if (how === "ff-only") git(dir, "merge", "-q", "--ff-only", "sdd/shop-7");
    else {
      git(dir, "merge", "-q", "--squash", "sdd/shop-7");
      git(dir, "commit", "-qm", "SHOP-7 (squashed)");
    }
    const merge = git(dir, "rev-parse", "--short", "HEAD");
    recordTrustOutcome(dir, { initiative_id: "shop-7", pr_id: "PR-1", branch: "sdd/shop-7", commit_sha: merge, base_branch: "main", commits, undo_tier: "CLEANUP_UNDO", outcome: "merged" });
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

  test("is found when a fast-forward merge brought several commits, and on the remote the project uses", () => {
    const forward = repo("ff-only");
    git(forward.dir, "revert", "--no-edit", forward.part);
    noticeAftermath(forward.dir, PROJECT);
    expect(outcomes(forward.dir)).toEqual(["merged", "reverted"]);

    const server = repo();
    const clone = path.join(tempDir(), "clone");
    git(server.dir, "clone", "-q", server.dir, clone);
    git(clone, "revert", "--no-edit", "-m", "1", server.merge);
    git(server.dir, "remote", "add", "upstream", clone);
    git(server.dir, "fetch", "-q", "upstream");
    noticeAftermath(server.dir, PROJECT); // "origin" would be somebody else's fork
    expect(outcomes(server.dir)).toEqual(["merged"]);
    noticeAftermath(server.dir, { config: { factory: { vcs: { remote: "upstream" } } } } as never);
    expect(outcomes(server.dir)).toEqual(["merged", "reverted"]);
  });

  test("is not taken for one when something else was undone, on another branch, or in a text about it", () => {
    const other = repo();
    git(other.dir, "revert", "--no-edit", other.byHand);
    noticeAftermath(other.dir, PROJECT);
    expect(outcomes(other.dir)).toEqual(["merged"]);

    const text = repo();
    const full = git(text.dir, "rev-parse", text.merge);
    text.commit("README.md", "x\n", `docs: how we undo things\n\nThis reverts commit ${full} only on staging.\n> This reverts commit ${full}.`);
    text.commit("README.md", "y\n", `docs: what Git writes\n\nThis reverts commit ${full}.`);
    noticeAftermath(text.dir, PROJECT);
    expect(outcomes(text.dir)).toEqual(["merged"]);

    const branch = repo();
    git(branch.dir, "switch", "-qc", "try-without");
    git(branch.dir, "revert", "--no-edit", "-m", "1", branch.merge);
    noticeAftermath(branch.dir, PROJECT);
    expect(outcomes(branch.dir)).toEqual(["merged"]);
    // A merge into that other branch is recorded too. The first one still stands on its own
    recordTrustOutcome(branch.dir, { initiative_id: "shop-8", pr_id: "PR-2", commit_sha: "1234567", base_branch: "try-without", outcome: "merged" });
    noticeAftermath(branch.dir, PROJECT);
    expect(outcomes(branch.dir)).toEqual(["merged", "merged"]);
    // Records from before they named the base branch
    const ledger = path.join(branch.dir, ".sdd/audit/trust-outcomes.jsonl");
    fs.writeFileSync(ledger, fs.readFileSync(ledger, "utf8").split("\n")[0].replace(',"base_branch":"main"', ""));
    noticeAftermath(branch.dir, PROJECT);
    expect(outcomes(branch.dir)).toEqual(["merged"]);
  });

  test("is not taken for one when the change stayed: `git revert -m 2` removes the other side", () => {
    const { dir, commit } = repo();
    git(dir, "switch", "-qc", "sdd/shop-9");
    commit("d.ts", "1\n", "sdd(shop-9): d");
    git(dir, "switch", "-q", "main");
    commit("e.ts", "1\n", "meanwhile");
    git(dir, "merge", "-q", "--no-ff", "-m", "Merge PR-9", "sdd/shop-9");
    const merge = git(dir, "rev-parse", "--short", "HEAD");
    recordTrustOutcome(dir, { initiative_id: "shop-9", pr_id: "PR-9", commit_sha: merge, base_branch: "main", outcome: "merged" });
    git(dir, "revert", "--no-edit", "-m", "2", merge);
    noticeAftermath(dir, PROJECT);
    expect(outcomes(dir)).toEqual(["merged", "merged"]);
  });

  test("follows what happens next: brought back, undone again", () => {
    const { dir, merge } = repo();
    const next = (...args: string[]) => {
      git(dir, "revert", "--no-edit", ...args);
      noticeAftermath(dir, PROJECT);
      noticeAftermath(dir, PROJECT);
      return [outcomes(dir).slice(1).join(), evaluateTrustCalibration(dir).shouldDemote];
    };
    expect(next("-m", "1", merge)).toEqual(["reverted", true]);
    expect(next("HEAD")).toEqual(["reverted,restored", false]);
    expect(next("HEAD")).toEqual(["reverted,restored,reverted", true]);
    expect(codes(dir)).toEqual(["merge-undone@-", "merge-undone@-"]);

    // The same when nobody looked in between
    const late = repo();
    git(late.dir, "revert", "--no-edit", "-m", "1", late.merge);
    git(late.dir, "revert", "--no-edit", "HEAD");
    noticeAftermath(late.dir, PROJECT);
    noticeAftermath(late.dir, PROJECT);
    expect(outcomes(late.dir)).toEqual(["merged", "reverted", "restored"]);
    expect(codes(late.dir)).toEqual(["merge-undone@-"]);
    expect(evaluateTrustCalibration(late.dir).shouldDemote).toBe(false);
  });

  test("is brought back only when all of it is back", () => {
    const { dir, part, commit } = repo();
    const other = git(dir, "log", "--format=%H", "-1", "--grep=records");
    git(dir, "revert", "--no-edit", part);
    git(dir, "revert", "--no-edit", other);
    noticeAftermath(dir, PROJECT);
    git(dir, "revert", "--no-edit", "HEAD");
    noticeAftermath(dir, PROJECT);
    expect(outcomes(dir)).toEqual(["merged", "reverted"]);
    commit("z.ts", "1\n", "in between");
    git(dir, "revert", "--no-edit", "HEAD~2~1"); // The revert of the first part
    noticeAftermath(dir, PROJECT);
    expect(outcomes(dir)).toEqual(["merged", "reverted", "restored"]);
  });

  test("is not taken for one when the branch changed its mind before the merge", () => {
    const { dir } = repo();
    const base_sha = git(dir, "rev-parse", "HEAD");
    git(dir, "switch", "-qc", "sdd/shop-8");
    fs.writeFileSync(path.join(dir, "try.ts"), "1\n");
    git(dir, "add", "try.ts");
    git(dir, "commit", "-qm", "sdd(shop-8): try");
    git(dir, "revert", "--no-edit", "HEAD");
    fs.writeFileSync(path.join(dir, "better.ts"), "1\n");
    git(dir, "add", "better.ts");
    git(dir, "commit", "-qm", "sdd(shop-8): better");
    const commits = commitsOf(dir, { verification_attestation: { base_sha, head_sha: git(dir, "rev-parse", "HEAD") } as never });
    git(dir, "switch", "-q", "main");
    git(dir, "merge", "-q", "--no-ff", "-m", "Merge PR-2", "sdd/shop-8");
    recordTrustOutcome(dir, { initiative_id: "shop-8", pr_id: "PR-2", commit_sha: git(dir, "rev-parse", "--short", "HEAD"), base_branch: "main", commits, outcome: "merged" });
    noticeAftermath(dir, PROJECT);
    expect(outcomes(dir)).toEqual(["merged", "merged"]);
  });

  test("follows pull requests: one that undoes it, and one that undoes that", () => {
    const { dir, merge } = repo();
    const pullRequest = (n: number, ...args: string[]) => {
      git(dir, "switch", "-qc", `revert-${n}`);
      git(dir, "revert", "--no-edit", ...args);
      git(dir, "switch", "-q", "main");
      git(dir, "merge", "-q", "--no-ff", "-m", `Merge pull request #${n} from ann/revert-${n}`, `revert-${n}`);
      noticeAftermath(dir, PROJECT);
      return outcomes(dir).slice(1).join();
    };
    expect(pullRequest(2, "-m", "1", merge)).toBe("reverted");
    expect(pullRequest(3, "-m", "1", "main")).toBe("reverted,restored");
    expect(pullRequest(4, "-m", "1", "main")).toBe("reverted,restored,reverted");
  });

  test("a merge that was recorded twice is undone once", () => {
    const { dir, merge } = repo();
    recordTrustOutcome(dir, { initiative_id: "shop-7", pr_id: "PR-1", commit_sha: merge, outcome: "merged" });
    git(dir, "revert", "--no-edit", "-m", "1", merge);
    noticeAftermath(dir, PROJECT);
    expect(outcomes(dir)).toEqual(["merged", "merged", "reverted"]);
    expect(codes(dir)).toHaveLength(1);
  });

  test("is found the next time when it could not be recorded", () => {
    const { dir, merge } = repo();
    git(dir, "revert", "--no-edit", "-m", "1", merge);
    const incidents = path.join(dir, ".sdd/audit/incidents.jsonl");
    fs.mkdirSync(incidents); // Nothing can be written there
    noticeAftermath(dir, PROJECT);
    expect(outcomes(dir)).toEqual(["merged"]);
    fs.rmdirSync(incidents);
    noticeAftermath(dir, PROJECT);
    expect(outcomes(dir)).toEqual(["merged", "reverted"]);
    expect(codes(dir)).toEqual(["merge-undone@-"]);
  });

  test("is found the next time when Git did not answer", () => {
    const { dir, merge } = repo();
    git(dir, "revert", "--no-edit", "-m", "1", merge);
    const run = Bun.spawnSync;
    const spy = spyOn(Bun, "spawnSync").mockImplementation(((...args: Parameters<typeof Bun.spawnSync>) =>
      (args[0] as unknown as string[])[1] === "log" ? { exitCode: 128 } : run(...args)) as typeof Bun.spawnSync);
    noticeAftermath(dir, PROJECT);
    spy.mockRestore();
    expect(outcomes(dir)).toEqual(["merged"]);
    noticeAftermath(dir, PROJECT);
    expect(outcomes(dir)).toEqual(["merged", "reverted"]);
  });

  test("costs a few Git calls with hundreds of merges, and only two when nothing changed", () => {
    const { dir, byHand } = repo();
    const more = Array.from({ length: 300 }, (_, i) => JSON.stringify({ timestamp: new Date().toISOString(), initiative_id: `i-${i}`, commit_sha: (0x1000000 + i).toString(16), base_branch: "main", outcome: "merged" }));
    fs.appendFileSync(path.join(dir, ".sdd/audit/trust-outcomes.jsonl"), `${more.join("\n")}\n`);
    git(dir, "revert", "--no-edit", byHand);
    const calls = () => {
      const run = Bun.spawnSync;
      let count = 0;
      const spy = spyOn(Bun, "spawnSync").mockImplementation(((...args: Parameters<typeof Bun.spawnSync>) => {
        if ((args[0] as unknown as string[]).includes("--git-common-dir") === false) count++;
        return run(...args);
      }) as typeof Bun.spawnSync);
      try {
        noticeAftermath(dir, PROJECT);
      } finally {
        spy.mockRestore();
      }
      return count;
    };
    expect(calls()).toBeLessThanOrEqual(4);
    expect(calls()).toBe(2);
  });

  test("one a person reported is not reported again, and without Git nothing happens", () => {
    const { dir, merge } = repo();
    recordTrustOutcome(dir, { initiative_id: "shop-7", pr_id: "PR-1", outcome: "reverted", note: "by hand" });
    git(dir, "revert", "--no-edit", "-m", "1", merge);
    noticeAftermath(dir, PROJECT);
    expect(outcomes(dir)).toEqual(["merged", "reverted"]);
    expect(codes(dir)).toEqual(["merge-undone@-"]);
    // Brought back, but the person had a reason
    git(dir, "revert", "--no-edit", "HEAD");
    noticeAftermath(dir, PROJECT);
    expect(outcomes(dir)).toEqual(["merged", "reverted"]);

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
  /** Starts a run in a process of its own and returns when a reviewer works. */
  async function started(dir: string) {
    const code = `
      const { runFactory } = await import(${JSON.stringify(path.join(REPO_ROOT, "src/factory/orchestrator.ts"))});
      await runFactory({ rootDir: ${JSON.stringify(dir)}, driverId: "mock", enforceStageGatekeepers: false, maxSteps: 8, driver: { id: "mock", dispatch: async (b) => {
        if (b.role === "reviewer_spec") { console.log("working"); await new Promise((r) => setTimeout(r, 60_000)); }
        return { ok: true, summary: "ok", durationMs: 1 };
      } } });`;
    const proc = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "inherit" });
    const reader = proc.stdout.getReader();
    for (let text = ""; !text.includes("working"); ) text += new TextDecoder().decode((await reader.read()).value);
    return proc;
  }

  test("is recorded once, with the stage it was in, and a signal ends it as always", async () => {
    for (const signal of ["SIGKILL", "SIGINT"] as const) {
      const dir = project();
      const proc = await started(dir);
      noticeAftermath(dir, PROJECT); // Still working
      proc.kill(signal);
      await proc.exited;
      expect(proc.signalCode).toBe(signal);
      expect(codes(dir)).toEqual([]);
      noticeAftermath(dir, PROJECT);
      noticeAftermath(dir, PROJECT);
      expect(codes(dir)).toEqual(["run-interrupted@validation"]);
      expect(readLiveRuns(dir, { includeStale: true })).toEqual([]);
    }
  }, 60_000);

  test("is no problem when a person cancelled it in the dashboard, also when somebody looks at that moment", async () => {
    const dir = project();
    const proc = await started(dir);
    const record = startSupervisedFactoryRun({ workspaceRoot: dir, projectId: "p", projectRoot: dir, command: "run", actor: "ann", spawnOverride: () => ({ pid: proc.pid, exited: proc.exited }) });
    let busy = true;
    const looking = (async () => {
      while (busy) {
        noticeAftermath(dir, PROJECT);
        await new Promise((r) => setTimeout(r, 1));
      }
    })();
    expect((await cancelSupervisedFactoryRun(dir, record.runId)).cancelled).toBe(true);
    busy = false;
    await looking;
    noticeAftermath(dir, PROJECT);
    expect(codes(dir)).toEqual([]);
    expect(readLiveRuns(dir, { includeStale: true })).toEqual([]);
  }, 60_000);

  const dead = { projectId: "shop", driver: "mock", pid: 999_999_9, host: os.hostname(), status: "running", currentStage: "x", stage: "planning", startedAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", activeWorkers: {} };

  test("leaves alone what still works or runs elsewhere, and drops what an old version left", () => {
    const dir = tempDir();
    const live = path.join(dir, ".sdd/.runtime/live");
    fs.mkdirSync(live, { recursive: true });
    const write = (runId: string, more: object) => fs.writeFileSync(path.join(live, `${runId}.json`), JSON.stringify({ runId, ...dead, ...more }));
    write("works", { pid: process.pid });
    write("elsewhere", { host: "another-machine" });
    write("other-folder", { folder: "0123456789abcdef" });
    write("old-version", { stage: undefined });
    write("dead", {});
    fs.writeFileSync(path.join(live, "broken.json"), "{");
    noticeAftermath(dir, PROJECT);
    expect(readIncidents(dir)).toMatchObject([{ run_id: "dead", code: "run-interrupted", stage: "planning", timestamp: "2026-12-01T00:00:00Z" }]);
    expect(fs.readdirSync(live).sort()).toEqual(["broken.json", "elsewhere.json", "other-folder.json", "works.json"]);
  });

  test("is found the next time when it could not be recorded", () => {
    const dir = tempDir();
    const live = path.join(dir, ".sdd/.runtime/live");
    fs.mkdirSync(live, { recursive: true });
    fs.writeFileSync(path.join(live, "dead.json"), JSON.stringify({ runId: "dead", ...dead }));
    fs.writeFileSync(path.join(dir, ".sdd/audit"), "a file where the folder should be");
    noticeAftermath(dir, PROJECT);
    fs.rmSync(path.join(dir, ".sdd/audit"));
    noticeAftermath(dir, PROJECT);
    expect(codes(dir)).toEqual(["run-interrupted@planning"]);
  });

  test("is recorded in the folder it was started in, and its path goes nowhere", () => {
    const main = tempDir();
    git(main, "init", "-q", "-b", "main");
    git(main, "commit", "-q", "--allow-empty", "-m", "x");
    const other = path.join(tempDir(), "worktree");
    git(main, "worktree", "add", "-q", other);
    new LiveRunTracker(main, { runId: "r", projectId: "shop", driver: "mock", stage: "planning" });
    const file = path.join(main, ".git/sdd-state/live/r.json");
    const text = fs.readFileSync(file, "utf8");
    expect(text).not.toContain(path.basename(main));
    expect(readLiveRuns(main)[0]).not.toHaveProperty("folder"); // What the dashboard gets
    fs.writeFileSync(file, text.replace(`"pid": ${process.pid}`, '"pid": 9999999'));
    noticeAftermath(other, PROJECT);
    expect(codes(other)).toEqual([]);
    noticeAftermath(main, PROJECT);
    expect(codes(main)).toEqual(["run-interrupted@planning"]);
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

  test("is recorded once when it is no error object, and when Git does not answer before the run starts", async () => {
    const dir = project();
    expect(await run(dir, () => { throw "just a text"; }).catch((e) => e)).toBe("just a text");
    noteCommandError(dir, "just a text", "factory");
    expect(codes(dir)).toEqual(["sdd-crashed@implementation"]);

    const silent = project();
    fs.mkdirSync(path.join(silent, ".git")); // Looks like a repository, and Git refuses
    await expect(runFactory({ rootDir: silent, driverId: "mock", vcsProvider: "local-git", enforceStageGatekeepers: false, maxSteps: 2 })).rejects.toThrow("git does not answer");
    expect(codes(silent)).toEqual(["environment@implementation"]);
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
