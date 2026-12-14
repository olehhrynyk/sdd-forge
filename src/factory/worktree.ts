import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface TaskWorktree {
  taskId: string;
  isolated: boolean;
  workDir: string;
  branchName?: string;
}

function runGit(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    ok: proc.exitCode === 0,
    stdout: new TextDecoder().decode(proc.stdout).trim(),
    stderr: new TextDecoder().decode(proc.stderr).trim(),
  };
}

export function isGitRepoWithCommit(rootDir: string): boolean {
  const top = runGit(["rev-parse", "--is-inside-work-tree"], rootDir);
  if (!top.ok || top.stdout !== "true") return false;
  const head = runGit(["rev-parse", "--verify", "HEAD"], rootDir);
  return head.ok;
}

/**
 * Creates an isolated git worktree + branch for a concurrent DAG task worker.
 * Falls back cleanly to the shared rootDir when worktree_isolation is disabled
 * or the directory is not a git repository with an initial commit.
 */
export function createTaskWorktree(
  rootDir: string,
  runId: string,
  taskId: string,
  enableWorktrees: boolean,
): TaskWorktree {
  if (!enableWorktrees || !isGitRepoWithCommit(rootDir)) {
    return { taskId, isolated: false, workDir: rootDir };
  }

  const slug = `${runId}-${taskId}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  const branchName = `sdd-factory/${slug}`;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `sdd-wt-${slug}-`));

  const add = runGit(["worktree", "add", "-b", branchName, workDir, "HEAD"], rootDir);
  if (!add.ok) {
    fs.rmSync(workDir, { recursive: true, force: true });
    throw new Error(`Failed to create git worktree for ${taskId}: ${add.stderr}`);
  }

  return {
    taskId,
    isolated: true,
    workDir,
    branchName,
  };
}

/**
 * Commits any changes made by a task worker inside its isolated worktree and merges
 * the task branch back into the parent checkout cleanly.
 */
export function mergeTaskWorktree(rootDir: string, wt: TaskWorktree): { merged: boolean; commitSha?: string } {
  if (!wt.isolated || !wt.branchName) {
    return { merged: false };
  }

  const status = runGit(["status", "--porcelain"], wt.workDir);
  if (!status.stdout) {
    return { merged: false };
  }

  const add = runGit(["add", "-A"], wt.workDir);
  if (!add.ok) throw new Error(`git add failed in worktree ${wt.taskId}: ${add.stderr}`);

  const commit = runGit(
    [
      "-c",
      "user.name=SDD Factory Worker",
      "-c",
      "user.email=sdd-factory@local",
      "commit",
      "-m",
      `sdd-factory(${wt.taskId}): implement vertical slice`,
    ],
    wt.workDir,
  );
  if (!commit.ok) throw new Error(`git commit failed in worktree ${wt.taskId}: ${commit.stderr}`);

  const sha = runGit(["rev-parse", "--short", "HEAD"], wt.workDir).stdout;
  const merge = runGit(
    [
      "-c",
      "user.name=SDD Factory",
      "-c",
      "user.email=sdd-factory@local",
      "merge",
      "--no-ff",
      "--no-edit",
      wt.branchName,
    ],
    rootDir,
  );
  if (!merge.ok) {
    runGit(["merge", "--abort"], rootDir);
    throw new Error(`Merge conflict integrating worktree ${wt.taskId} (${wt.branchName}): ${merge.stderr}`);
  }

  return { merged: true, commitSha: sha };
}

/**
 * Tears down the temporary git worktree and deletes its ephemeral branch.
 */
export function cleanupTaskWorktree(rootDir: string, wt: TaskWorktree): void {
  if (!wt.isolated) return;
  runGit(["worktree", "remove", "--force", wt.workDir], rootDir);
  if (fs.existsSync(wt.workDir)) {
    fs.rmSync(wt.workDir, { recursive: true, force: true });
  }
  if (wt.branchName) {
    runGit(["branch", "-D", wt.branchName], rootDir);
  }
}
