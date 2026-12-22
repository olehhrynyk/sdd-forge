import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runFactory } from "../src/factory/orchestrator.ts";
import {
  captureWorkspaceMutationSnapshot,
  detectUnauthorizedMutations,
  measureGitDiffBudget,
} from "../src/factory/scope-guard.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { holdBackUserFiles, listHeldProjectFiles } from "../src/factory/user-changes.ts";
import { createVcsAdapter } from "../src/factory/vcs/index.ts";
import { cleanupTaskWorktree, createTaskWorktree, mergeTaskWorktree } from "../src/factory/worktree.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString();
}

const write = (dir: string, rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
};
const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), "utf8");
const isDirty = (dir: string, rel: string) => git(dir, "status", "--porcelain", "-uall", "--", rel).trim() !== "";
/** Every version of `rel` committed on any branch. */
const committedVersions = (dir: string, rel: string) =>
  git(dir, "log", "--all", "--format=%H", "--", rel)
    .split("\n")
    .filter(Boolean)
    .map((sha) => git(dir, "show", `${sha}:${rel}`));

/** A committed project, one ready task away from Stage 5, plus work in progress its owner never committed. */
function createRepoWithUserWork(outputPath = "src/orders_mart.ts"): string {
  const dir = createTempStarterRepo("sdd-user-work-");
  tempDirs.push(dir);
  const project = loadProject(dir);
  project.config.governance.profile = "strict";
  project.config.factory = {
    ...(project.config.factory ?? {}),
    driver: "mock",
    worktree_isolation: true,
    vcs: { provider: "local-git", base_branch: "main", auto_merge_on_approve: true },
  };
  write(dir, ".sdd/config.yaml", Bun.YAML.stringify(project.config, null, 2));
  const ctx = project.context;
  ctx.stage = { ...ctx.stage, current: "implementation", status: "in_progress" };
  for (const gate of ["gate_2_requirements", "gate_3_spec", "gate_4_plan"]) ctx.gates[gate].status = "approved";
  ctx.tasks = [
    {
      id: "T-01",
      title: "Build orders mart",
      slice_type: "vertical_slice",
      seam: "orders_mart",
      status: "ready",
      blocked_by: [],
      output_paths: [outputPath],
      spec_refs: ["REQ-01"],
    },
  ];
  persistContext(dir, ctx);
  write(dir, "src/billing.ts", "export const rate = 1;\n");
  write(dir, "src/staged.ts", "export const staged = 1;\n");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "baseline");

  write(dir, "notes private.txt", "salary talks\n");
  write(dir, "src/billing.ts", "export const rate = 2; // half-finished\n");
  write(dir, "src/staged.ts", "export const staged = 2; // staged, not committed\n");
  git(dir, "add", "src/staged.ts");
  return dir;
}

const USER_FILES = ["notes private.txt", "src/billing.ts", "src/staged.ts"];

const driver: WorkerDriver = {
  id: "claude-cli",
  async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
    if (brief.stage === "implementation") write(brief.cwd, "src/orders_mart.ts", "export const mart = 1;\n");
    return { ok: true, summary: "done", durationMs: 1 };
  },
};

describe("Uncommitted work of the person running the Factory", () => {
  test("a full run to merge commits only the Factory's changes and leaves the rest exactly as it was", async () => {
    const dir = createRepoWithUserWork();
    const before = USER_FILES.map((f) => read(dir, f));
    const events: string[] = [];

    const res = await runFactory({
      rootDir: dir,
      driverId: "claude-cli",
      driver,
      autonomous: true,
      reviewEveryPhase: false,
      onEvent: (e) => events.push(e),
    });

    expect(res.status).toBe("DONE");
    expect(res.pullRequest?.status).toBe("merged");
    expect(git(dir, "show", "main:src/orders_mart.ts")).toContain("mart = 1");
    expect(USER_FILES.map((f) => read(dir, f))).toEqual(before);
    expect(USER_FILES.every((f) => isDirty(dir, f))).toBe(true);
    expect(git(dir, "log", "--all", "--format=%H", "--", "notes private.txt")).toBe("");
    expect(committedVersions(dir, "src/billing.ts")).toEqual(["export const rate = 1;\n"]);
    expect(committedVersions(dir, "src/staged.ts")).toEqual(["export const staged = 1;\n"]);
    expect(git(dir, "stash", "list")).toBe("");
    expect(events.some((e) => e.includes("Leaving 3 uncommitted file(s) of yours alone") && e.includes("src/billing.ts"))).toBe(true);
  }, 30_000);

  test("a task that would write to a file with uncommitted edits stops before any worker starts", async () => {
    const dir = createRepoWithUserWork("src/billing.ts");
    let dispatched = 0;
    const res = await runFactory({
      rootDir: dir,
      driverId: "claude-cli",
      driver: { id: "claude-cli", dispatch: async () => ({ ok: true, summary: String(++dispatched), durationMs: 1 }) },
      autonomous: true,
      reviewEveryPhase: false,
    });
    expect(res.status).toBe("BLOCKED");
    expect(res.blockedReason).toContain("src/billing.ts (T-01)");
    expect(dispatched).toBe(0);
    expect(read(dir, "src/billing.ts")).toContain("half-finished");
  }, 30_000);

  test("a partly staged file blocks the run, because committing around it would lose one of the two versions", async () => {
    const dir = createRepoWithUserWork();
    write(dir, "src/staged.ts", "export const staged = 3; // edited after staging\n");
    const head = git(dir, "rev-parse", "HEAD");
    const res = await runFactory({ rootDir: dir, driverId: "claude-cli", driver, autonomous: true });
    expect(res.status).toBe("BLOCKED");
    expect(res.blockedReason).toContain("src/staged.ts");
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    expect(git(dir, "show", ":src/staged.ts")).toContain("staged = 2");
  }, 30_000);

  test("a worker branch that changed the same file is refused instead of overwriting or stashing the person's version", () => {
    const dir = createRepoWithUserWork();
    holdBackUserFiles(dir);
    const wt = createTaskWorktree(dir, "run", "T-01", true);
    try {
      write(wt.workDir, "src/billing.ts", "export const rate = 99; // worker\n");
      expect(() => mergeTaskWorktree(dir, wt)).toThrow(/src\/billing\.ts/);
      expect(read(dir, "src/billing.ts")).toBe("export const rate = 2; // half-finished\n");
      expect(git(dir, "stash", "list")).toBe("");
    } finally {
      cleanupTaskWorktree(dir, wt);
    }
  });

  test("undoing a reviewer's edit restores the uncommitted version, not the last commit", () => {
    const dir = createRepoWithUserWork();
    holdBackUserFiles(dir);
    const before = captureWorkspaceMutationSnapshot(dir);
    write(dir, "src/billing.ts", "reviewer was here\n");
    write(dir, "odps.yaml", "reviewer was here\n");

    const audit = detectUnauthorizedMutations(dir, before, "readonly");
    expect(audit.ok).toBe(false);
    expect(read(dir, "src/billing.ts")).toBe("export const rate = 2; // half-finished\n");
    expect(read(dir, "odps.yaml")).toBe(git(dir, "show", "HEAD:odps.yaml"));
  });

  test("held files do not count toward the change under review", () => {
    const dir = createRepoWithUserWork();
    const countedBefore = measureGitDiffBudget(dir).files.map((f) => f.path);
    expect(countedBefore).toContain("src/billing.ts");
    holdBackUserFiles(dir);
    write(dir, "src/orders_mart.ts", "export const mart = 1;\n");
    expect(measureGitDiffBudget(dir).files.map((f) => f.path)).toEqual(["src/orders_mart.ts"]);
  });

  test("on resume, unfinished task output is the Factory's own and project files stay included", () => {
    const dir = createRepoWithUserWork();
    holdBackUserFiles(dir, ["src/orders_mart.ts"]);
    write(dir, "src/orders_mart.ts", "export const mart = 0; // worker was interrupted\n");
    write(dir, ".sdd/tickets/T-1.md", "ticket\n");
    write(dir, "inputs/requirements.md", "brief\n");
    expect(holdBackUserFiles(dir, ["src/orders_mart.ts"]).held).toEqual(USER_FILES);

    write(dir, "src/other.ts", "export const other = 1;\n");
    expect(holdBackUserFiles(dir, ["src/orders_mart.ts"]).held).toEqual([...USER_FILES, "src/other.ts"].sort());
    git(dir, "add", "src/billing.ts");
    git(dir, "commit", "-qm", "finished billing", "--", "src/billing.ts");
    expect(listHeldProjectFiles(dir)).not.toContain("src/billing.ts");
  });

  test("the MCP commit server, a separate process, holds the same files back", () => {
    const dir = createRepoWithUserWork();
    holdBackUserFiles(dir);
    const vcs = createVcsAdapter({ provider: "local-git", transport: "mcp" });
    const pr = vcs.ensureChangePr({ rootDir: dir, initiativeId: "mcp-demo", title: "Demo" })!;
    write(dir, "src/orders_mart.ts", "export const mart = 1;\n");
    expect(vcs.commitStage({ rootDir: dir, pr, stage: "implementation", message: "mart" })).toBeTruthy();
    const files = git(dir, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean);
    expect(files).toContain("src/orders_mart.ts");
    expect(files.filter((f) => USER_FILES.includes(f))).toEqual([]);
  }, 60_000);

  test("work elsewhere in a monorepo is held back too", () => {
    const dir = createTempStarterRepo("sdd-user-mono-");
    const repo = `${dir}-repo`;
    tempDirs.push(repo);
    fs.mkdirSync(path.join(repo, "products"), { recursive: true });
    fs.renameSync(dir, path.join(repo, "products/orders"));
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "baseline");
    const product = path.join(repo, "products/orders");
    write(repo, "products/billing/wip.ts", "wip\n");
    write(product, "src/wip.ts", "wip\n");
    holdBackUserFiles(product);

    const vcs = createVcsAdapter({ provider: "local-git" });
    const pr = vcs.ensureChangePr({ rootDir: product, initiativeId: "mono", title: "Demo" })!;
    write(product, "src/new.ts", "factory\n");
    vcs.commitStage({ rootDir: product, pr, stage: "implementation", message: "new" });
    const files = git(repo, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean);
    expect(files).toContain("products/orders/src/new.ts");
    expect(files.some((f) => f.endsWith("wip.ts"))).toBe(false);
  }, 60_000);
});
