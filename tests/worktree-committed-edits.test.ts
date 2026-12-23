import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveWorktreesDir } from "../src/factory/concurrency.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import {
  captureWorktreeTreeSha,
  cleanupTaskWorktree,
  createTaskWorktree,
  listWorktreeChangesFromBase,
  mergeTaskWorktree,
} from "../src/factory/worktree.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

let state: string;
let repo: string;
let previousState: string | undefined;

beforeEach(() => {
  previousState = process.env.SDD_GLOBAL_STATE_DIR;
  state = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-task-state-"));
  process.env.SDD_GLOBAL_STATE_DIR = state;
  repo = path.join(state, "repo");
});

afterEach(() => {
  if (previousState === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = previousState;
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(state, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const result = runCommand(["git", ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.toString().trim();
}

function commit(dir: string) {
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "edit");
}

function initRepo() {
  git(repo, "init", "-qb", "main");
  git(repo, "config", "user.name", "Test Worker");
  git(repo, "config", "user.email", "worker@local");
  commit(repo);
}

function task(project = repo) {
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "allowed.txt"), "base");
  initRepo();
  const wt = createTaskWorktree(project, "run", "T-01", true);
  if (!wt.isolated) throw new Error("Expected a linked worktree");
  return wt;
}

describe("task worktree snapshots", () => {
  test("records the starting commit and tree, and cleans up the durable folder and branch", () => {
    const wt = task();
    expect(wt.baseSha).toBe(git(repo, "rev-parse", "HEAD"));
    expect(wt.baseTreeSha).toBe(git(repo, "rev-parse", "HEAD^{tree}"));
    expect(path.dirname(wt.worktreeRoot)).toBe(resolveWorktreesDir());
    expect(resolveWorktreesDir()).toBe(path.join(state, "worktrees"));
    expect(fs.existsSync(wt.worktreeRoot)).toBe(true);
    cleanupTaskWorktree(repo, wt);
    expect(fs.existsSync(wt.worktreeRoot)).toBe(false);
    expect(git(repo, "branch", "--list", wt.branchName)).toBe("");
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
  });

  test("a clean worker HEAD with committed edits merges as the exact tree on the original base", () => {
    const wt = task();
    fs.writeFileSync(path.join(wt.workDir, "allowed.txt"), "committed");
    commit(wt.workDir);
    const tree = git(wt.workDir, "rev-parse", "HEAD^{tree}");
    expect(git(wt.workDir, "status", "--porcelain")).toBe("");
    const result = mergeTaskWorktree(repo, wt);
    expect(result.merged).toBe(true);
    expect(git(repo, "rev-parse", "HEAD^{tree}")).toBe(tree);
    expect(git(repo, "rev-parse", "HEAD^2")).toBe(result.commitSha!);
    expect(git(repo, "rev-parse", wt.branchName)).toBe(result.commitSha!);
    expect(git(repo, "rev-parse", "HEAD^2^")).toBe(wt.baseSha);
  });

  test("all commits, staged, unstaged and untracked files are frozen without changing HEAD or the real index", () => {
    const wt = task();
    const dir = wt.workDir;
    fs.writeFileSync(path.join(dir, "outside.txt"), "committed");
    commit(dir);
    fs.writeFileSync(path.join(dir, "also.txt"), "second commit");
    commit(dir);
    fs.writeFileSync(path.join(dir, "staged.txt"), "staged");
    git(dir, "add", "staged.txt");
    fs.writeFileSync(path.join(dir, "allowed.txt"), "dirty");
    fs.writeFileSync(path.join(dir, "new\tfile.txt"), "untracked");
    const head = git(dir, "rev-parse", "HEAD");
    const index = git(dir, "write-tree");
    const tree = captureWorktreeTreeSha(dir);
    expect(listWorktreeChangesFromBase(dir, wt.baseSha, tree)).toEqual([
      { path: "allowed.txt", kind: "modified" },
      { path: "also.txt", kind: "added" },
      { path: "new\tfile.txt", kind: "added" },
      { path: "outside.txt", kind: "added" },
      { path: "staged.txt", kind: "added" },
    ]);
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    expect(git(dir, "write-tree")).toBe(index);

    fs.writeFileSync(path.join(dir, "allowed.txt"), "after audit");
    fs.writeFileSync(path.join(dir, "late.txt"), "never audited");
    expect(mergeTaskWorktree(repo, wt, { expectedTreeSha: tree }).merged).toBe(true);
    expect(git(repo, "rev-parse", "HEAD^{tree}")).toBe(tree);
    expect(git(repo, "rev-parse", "HEAD^2^")).toBe(wt.baseSha);
    expect(fs.readFileSync(path.join(repo, "allowed.txt"), "utf8")).toBe("dirty");
    expect(fs.existsSync(path.join(repo, "late.txt"))).toBe(false);
  });

  test("monorepo paths stay project-relative, including both ends of a rename across the project boundary", () => {
    const wt = task(path.join(repo, "products", "one"));
    fs.renameSync(path.join(wt.workDir, "allowed.txt"), path.join(wt.worktreeRoot, "other.txt"));
    commit(wt.workDir);
    fs.writeFileSync(path.join(wt.workDir, "new.txt"), "new");
    expect(listWorktreeChangesFromBase(wt.workDir, wt.baseSha)).toEqual([
      { path: "../../other.txt", kind: "added" },
      { path: "allowed.txt", kind: "deleted" },
      { path: "new.txt", kind: "added" },
    ]);
  });

  test("a dirty reversal of a worker commit has zero net changes", () => {
    const wt = task();
    fs.writeFileSync(path.join(wt.workDir, "allowed.txt"), "temporary");
    commit(wt.workDir);
    fs.writeFileSync(path.join(wt.workDir, "allowed.txt"), "base");
    expect(mergeTaskWorktree(repo, wt)).toEqual({ merged: false, emptyDiff: true });
    expect(git(repo, "rev-parse", "HEAD")).toBe(wt.baseSha);
  });
});

function wave(count = 1) {
  repo = createTempStarterRepo("sdd-task-wave-");
  const { context } = loadProject(repo);
  context.stage.current = "implementation";
  context.stage.status = "in_progress";
  context.gates.gate_4_plan.status = "approved";
  context.tasks = Array.from({ length: count }, (_, i) => ({
    id: `T-0${i + 1}`, title: "Write output", slice_type: "vertical_slice", seam: `output-${i}`,
    status: "ready", blocked_by: [], output_paths: [`output-${i}.txt`], acceptance_criteria: ["ok"], spec_refs: ["REQ-01"],
  }));
  fs.writeFileSync(path.join(repo, ".sdd/context.yaml"), Bun.YAML.stringify(context, null, 2));
  initRepo();
  return { rootDir: repo, enforceStageGatekeepers: false, enforceDiffScope: true };
}

const success = { ok: true, durationMs: 1, summary: "finished" };

describe("isolated factory waves", () => {
  test("a committed out-of-scope file blocks the allowed dirty file too", async () => {
    const result = await runFactory({
      ...wave(),
      mockHandler: ({ cwd }) => {
        fs.writeFileSync(path.join(cwd, "outside.txt"), "committed");
        commit(cwd);
        fs.writeFileSync(path.join(cwd, "output-0.txt"), "allowed dirty");
        return success;
      },
    });
    expect(result.problem?.code).toBe("out-of-scope");
    expect(result.blockedReason).toContain("outside.txt");
    expect(fs.existsSync(path.join(repo, "output-0.txt"))).toBe(false);
    expect(fs.existsSync(path.join(repo, "outside.txt"))).toBe(false);
  });

  test("the normal secret scan still runs on an allowed file committed by the worker", async () => {
    const result = await runFactory({
      ...wave(),
      mockHandler: ({ cwd }) => {
        fs.writeFileSync(path.join(cwd, "output-0.txt"), ["AKIA", "IOSFODNN7EXAMPLE"].join(""));
        commit(cwd);
        return success;
      },
    });
    expect(result.problem?.code).toBe("check-failed");
    expect(result.blockedReason).toContain("Secret detected in 'output-0.txt'");
    expect(fs.existsSync(path.join(repo, "output-0.txt"))).toBe(false);
  });

  test("a successful response with no edits is a no-change failure and never marks the task done", async () => {
    const result = await runFactory({ ...wave(), mockHandler: () => success });
    expect(result.status).toBe("BLOCKED");
    expect(result.problem?.code).toBe("no-change");
    expect(result.timeline.find((entry) => entry.taskId === "T-01")?.verdict).toBe("FAIL");
    expect(loadProject(repo).context.tasks[0].status).not.toBe("done");
    expect(fs.readdirSync(resolveWorktreesDir())).toEqual([]);
  });

  for (const failure of ["timeout", "rejection"]) {
    test(`preserves a later-finishing sibling on ${failure} and removes the failed worktree`, async () => {
      let sibling = "";
      let failed = "";
      const run = runFactory({
        ...wave(2),
        mockHandler: async ({ taskId, cwd }) => {
          if (taskId === "T-01") {
            failed = cwd;
            if (failure === "rejection") throw new Error("dispatch rejected");
            return { ...success, ok: false, failureKind: "timeout" };
          }
          sibling = cwd;
          await Bun.sleep(40);
          fs.writeFileSync(path.join(cwd, "output-1.txt"), "finished work");
          return success;
        },
      });
      if (failure === "rejection") await expect(run).rejects.toThrow("dispatch rejected");
      else expect((await run).problem?.code).toBe("agent-timeout");
      expect(failed).not.toBe("");
      expect(fs.existsSync(failed)).toBe(false);
      expect(path.dirname(sibling)).toBe(resolveWorktreesDir());
      expect(fs.readFileSync(path.join(sibling, "output-1.txt"), "utf8")).toBe("finished work");
      expect(git(repo, "worktree", "list")).toContain(path.basename(sibling));
      expect(fs.existsSync(path.join(repo, "output-1.txt"))).toBe(false);
    });
  }
});
