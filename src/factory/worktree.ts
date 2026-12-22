import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireConcurrencySlot,
  atomicWriteFileSync,
  resolveRepoStateDir,
  withFileLockSync,
  type ConcurrencySlotHandle,
} from "./concurrency.ts";
import { stashFactoryChanges, unstageHeldFiles } from "./user-changes.ts";

export interface TaskWorktree {
  taskId: string;
  isolated: boolean;
  /** Project working directory inside the worktree (equals worktreeRoot for standalone repos, or worktreeRoot/<relSubdir> in monorepos). */
  workDir: string;
  /** Root directory passed to `git worktree add/remove`. */
  worktreeRoot?: string;
  branchName?: string;
}

export interface InitiativeWorktree {
  initiativeId: string;
  isolated: boolean;
  workDir: string;
  worktreeRoot?: string;
  branchName?: string;
  baseBranch?: string;
  leaseHandle?: ConcurrencySlotHandle;
  /** Files the person changed without committing them, and which this run uses all the same. */
  uncommitted?: { requirements: string[]; settings: string[] };
}

/** What describes the change: it becomes part of it. */
export const REQUIREMENT_PATHS = ["inputs", ".sdd/tickets"];
/** What steers the run: used, but left to the person to commit. */
const SETTING_PATHS = [".sdd/config.yaml", ".sdd/tools.yaml", ".sdd/constitution.md", ".sdd/glossary.md", ".sdd/skills.yaml", ".sdd/skills"];

/** The worktree is made from the last commit. People edit a brief or a setting, start a run and expect it to count. */
function bringUncommitted(rootDir: string, workDir: string, paths: string[]): string[] {
  const list = (args: string[]) => runGit([...args, "-z", "--", ...paths], rootDir).stdout.split("\0").filter(Boolean);
  const files = [...new Set([...list(["diff", "--name-only", "--relative", "HEAD"]), ...list(["ls-files", "--others", "--exclude-standard"])])];
  for (const file of files) {
    const target = path.join(workDir, file);
    if (!fs.existsSync(path.join(rootDir, file))) fs.rmSync(target, { force: true });
    else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(rootDir, file), target);
    }
  }
  return files;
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
  const worktreeRoot = fs.mkdtempSync(path.join(os.tmpdir(), `sdd-wt-${slug}-`));
  const gitLock = path.join(resolveRepoStateDir(rootDir), "locks", "git-worktree.lock");

  const add = withFileLockSync(
    gitLock,
    () => runGit(["worktree", "add", "-b", branchName, worktreeRoot, "HEAD"], rootDir),
    { owner: `task-wt:${taskId}` },
  );
  if (!add.ok) {
    fs.rmSync(worktreeRoot, { recursive: true, force: true });
    throw new Error(`Failed to create git worktree for ${taskId}: ${add.stderr}`);
  }

  // If rootDir is a subdirectory inside a monorepo, resolve the matching subdirectory inside the worktree
  const topRes = runGit(["rev-parse", "--show-toplevel"], rootDir);
  let workDir = worktreeRoot;
  if (topRes.ok && topRes.stdout) {
    const rel = path.relative(fs.realpathSync(topRes.stdout), fs.realpathSync(rootDir));
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      const candidate = path.join(worktreeRoot, rel);
      fs.mkdirSync(candidate, { recursive: true });
      workDir = candidate;
    }
  }

  return {
    taskId,
    isolated: true,
    workDir,
    worktreeRoot,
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

  // Stash any dirty orchestrator metadata (e.g., .sdd/audit/*.tsv or .sdd/context.yaml) on parent before merging
  // (never the person's own uncommitted files: a conflicting restore below ends in `stash drop`)
  unstageHeldFiles(rootDir);
  const parentDirty = runGit(["status", "--porcelain", "--untracked-files=no"], rootDir).stdout;
  const stashed = Boolean(parentDirty) && stashFactoryChanges(rootDir, `sdd-factory-pre-merge-${wt.taskId}`);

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
    if (stashed) runGit(["stash", "pop"], rootDir);
    throw new Error(`Merge conflict integrating worktree ${wt.taskId} (${wt.branchName}): ${merge.stderr}`);
  }

  if (stashed) {
    const pop = runGit(["stash", "pop"], rootDir);
    if (!pop.ok) {
      // Auto-resolve append-only audit TSV conflict by preserving both sides without conflict markers
      const unmerged = runGit(["diff", "--name-only", "--diff-filter=U"], rootDir).stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const topRes = runGit(["rev-parse", "--show-toplevel"], rootDir);
      const repoRoot = topRes.ok && topRes.stdout ? topRes.stdout : rootDir;
      for (const rel of unmerged) {
        if (rel.endsWith(".tsv")) {
          const full = path.join(repoRoot, rel);
          if (fs.existsSync(full)) {
            const cleaned = fs
              .readFileSync(full, "utf8")
              .split("\n")
              .filter((line) => !/^(<<<<<<<|=======|>>>>>>>)/.test(line))
              .join("\n");
            fs.writeFileSync(full, cleaned, "utf8");
            runGit(["add", rel], repoRoot);
          }
        }
      }
      runGit(["stash", "drop"], rootDir);
    }
  }

  return { merged: true, commitSha: sha };
}

/**
 * Tears down the temporary git worktree and deletes its ephemeral branch.
 */
export function cleanupTaskWorktree(rootDir: string, wt: TaskWorktree): void {
  if (!wt.isolated) return;
  const targetRoot = wt.worktreeRoot ?? wt.workDir;
  const gitLock = path.join(resolveRepoStateDir(rootDir), "locks", "git-worktree.lock");
  withFileLockSync(
    gitLock,
    () => {
      runGit(["worktree", "remove", "--force", targetRoot], rootDir);
      if (fs.existsSync(targetRoot)) {
        fs.rmSync(targetRoot, { recursive: true, force: true });
      }
      if (wt.branchName) {
        runGit(["branch", "-D", wt.branchName], rootDir);
      }
    },
    { owner: `task-wt-cleanup:${wt.taskId}` },
  );
}

function copyTreeIfMissingOrNewer(srcDir: string, destDir: string, overwrite = false): void {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".tmp.") || entry.name === ".runtime" || entry.name === "worktrees") continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeIfMissingOrNewer(srcPath, destPath, overwrite);
    } else if (entry.isFile()) {
      if (overwrite || !fs.existsSync(destPath)) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        atomicWriteFileSync(destPath, fs.readFileSync(srcPath, "utf8"));
      }
    }
  }
}

function resolveWorkDirInWorktree(rootDir: string, worktreeRoot: string): string {
  const topRes = runGit(["rev-parse", "--show-toplevel"], rootDir);
  if (topRes.ok && topRes.stdout) {
    const rel = path.relative(fs.realpathSync(topRes.stdout), fs.realpathSync(rootDir));
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      const candidate = path.join(worktreeRoot, rel);
      fs.mkdirSync(candidate, { recursive: true });
      return candidate;
    }
  }
  return worktreeRoot;
}

/**
 * Acquires an exclusive per-initiative lease and dedicated whole-run git worktree so
 * Stages 0-6, VCS stage commits, Stage 4 sub-worktrees, and scope-guard audits execute
 * in complete isolation without mutating the user's primary `rootDir` checkout.
 * Explicitly seeds untracked `.sdd/` state into the worktree so gitignored/untracked
 * initiative contexts and specs stay isolated across concurrent runs.
 */
export async function acquireInitiativeWorktree(opts: {
  rootDir: string;
  initiativeId: string;
  runId: string;
  baseBranch?: string;
  branchPrefix?: string;
  contextRelPath?: string;
  enableWorktrees?: boolean;
  leaseTimeoutMs?: number;
  /** A small fix is described by its record, and has nothing to do with the requirements lying around. */
  withoutRequirements?: boolean;
}): Promise<InitiativeWorktree> {
  const slug = opts.initiativeId.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "") || "default";
  const stateDir = resolveRepoStateDir(opts.rootDir);
  const initLeaseDir = path.join(stateDir, "locks", `initiative-${slug}`);
  const leaseHandle = await acquireConcurrencySlot(initLeaseDir, 1, {
    owner: `initiative:${opts.initiativeId}`,
    runId: opts.runId,
    timeoutMs: opts.leaseTimeoutMs ?? 5_000,
    ttlMs: 90_000,
  });

  if (opts.enableWorktrees === false || !isGitRepoWithCommit(opts.rootDir)) {
    return {
      initiativeId: opts.initiativeId,
      isolated: false,
      workDir: opts.rootDir,
      leaseHandle,
    };
  }

  try {
    const baseCandidate = opts.baseBranch ?? "main";
    const baseExists = runGit(["rev-parse", "--verify", `refs/heads/${baseCandidate}`], opts.rootDir).ok;
    const baseBranch = baseExists ? baseCandidate : runGit(["branch", "--show-current"], opts.rootDir).stdout || "HEAD";
    const branchPrefix = opts.branchPrefix ?? "sdd/";
    const branchName = `${branchPrefix}${slug}`;
    const repoHash = crypto.createHash("sha256").update(fs.realpathSync(opts.rootDir)).digest("hex").slice(0, 8);
    let worktreeRoot = path.join(os.tmpdir(), `sdd-init-${repoHash}-${slug}`);
    const gitLock = path.join(stateDir, "locks", "git-worktree.lock");

    withFileLockSync(
      gitLock,
      () => {
        runGit(["worktree", "prune"], opts.rootDir);
        // An agent's session, an editor and a terminal can each have their own temporary folder
        const registered = runGit(["worktree", "list", "--porcelain"], opts.rootDir).stdout.split("\n\n").find((w) => w.split("\n").includes(`branch refs/heads/${branchName}`));
        const usedBy = registered && /^worktree (.+)$/m.exec(registered)?.[1];
        if (usedBy && path.basename(usedBy).startsWith("sdd-init-")) worktreeRoot = usedBy;
        else if (usedBy) throw new Error(`'${branchName}' is checked out in ${usedBy}. Switch to another branch there first: git switch ${baseBranch}`);
        // The folder may be left over from an earlier clone at this path, which git no longer knows about
        const alreadyExists =
          fs.existsSync(path.join(worktreeRoot, ".git")) && runGit(["rev-parse", "--git-dir"], worktreeRoot).ok;
        if (!alreadyExists) {
          if (fs.existsSync(worktreeRoot)) {
            fs.rmSync(worktreeRoot, { recursive: true, force: true });
          }
          const branchExists = runGit(["rev-parse", "--verify", `refs/heads/${branchName}`], opts.rootDir).ok;
          const addArgs = branchExists
            ? ["worktree", "add", worktreeRoot, branchName]
            : ["worktree", "add", "-b", branchName, worktreeRoot, baseBranch];
          const add = runGit(addArgs, opts.rootDir);
          if (!add.ok) {
            throw new Error(`Failed to create initiative worktree for '${opts.initiativeId}': ${add.stderr}`);
          }
        }
      },
      { owner: `init-wt:${opts.initiativeId}`, runId: opts.runId },
    );

    const workDir = resolveWorkDirInWorktree(opts.rootDir, worktreeRoot);

    // Seed untracked `.sdd/` files (config, constitution, tools, specs, skills, initiative context)
    // from rootDir into the worktree; always sync the active initiative context so human approvals
    // made via `factory resume --approve` on rootDir propagate into the resumed worktree.
    const rootSdd = path.join(opts.rootDir, ".sdd");
    const wtSdd = path.join(workDir, ".sdd");
    for (const staticFile of ["config.yaml", "constitution.md", "glossary.md", "tools.yaml", "upstream.yaml"]) {
      const src = path.join(rootSdd, staticFile);
      const dst = path.join(wtSdd, staticFile);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        atomicWriteFileSync(dst, fs.readFileSync(src, "utf8"));
      }
    }
    copyTreeIfMissingOrNewer(path.join(rootSdd, "specs"), path.join(wtSdd, "specs"), false);
    copyTreeIfMissingOrNewer(path.join(rootSdd, "skills"), path.join(wtSdd, "skills"), false);
    const uncommitted = {
      requirements: opts.withoutRequirements ? [] : bringUncommitted(opts.rootDir, workDir, REQUIREMENT_PATHS),
      settings: bringUncommitted(opts.rootDir, workDir, SETTING_PATHS),
    };
    if (opts.contextRelPath) {
      const recordDir = path.dirname(opts.contextRelPath);
      if (recordDir !== ".sdd") copyTreeIfMissingOrNewer(path.join(opts.rootDir, recordDir), path.join(workDir, recordDir), false);
      const srcCtx = path.join(opts.rootDir, opts.contextRelPath);
      const dstCtx = path.join(workDir, opts.contextRelPath);
      if (fs.existsSync(srcCtx)) {
        // Refresh context if rootDir's context is newer (e.g., gate approved on rootDir) or missing in worktree
        const shouldCopy =
          !fs.existsSync(dstCtx) ||
          fs.statSync(srcCtx).mtimeMs > fs.statSync(dstCtx).mtimeMs;
        if (shouldCopy) {
          atomicWriteFileSync(dstCtx, fs.readFileSync(srcCtx, "utf8"));
        }
      }
    }

    return {
      initiativeId: opts.initiativeId,
      isolated: true,
      workDir,
      worktreeRoot,
      branchName,
      baseBranch,
      leaseHandle,
      uncommitted,
    };
  } catch (err) {
    leaseHandle.release();
    throw err;
  }
}

/**
 * Atomically mirrors updated initiative context, audit packages/timelines, and PR ledgers
 * from an isolated initiative worktree back to `rootDir` so operators inspecting `rootDir`
 * via `factory status` / `factory inbox` / `pr list` see live state while `rootDir` stays on `main`.
 */
export function syncInitiativeStateToRoot(
  rootDir: string,
  initWt: InitiativeWorktree,
  contextRelPath: string,
  options: { onlyUncommitted?: boolean } = {},
): void {
  if (!initWt.isolated || path.resolve(initWt.workDir) === path.resolve(rootDir)) return;
  const committed = new Set(options.onlyUncommitted ? runGit(["ls-files", "--", ".sdd"], rootDir).stdout.split("\n") : []);
  const isCommitted = (file: string) => committed.has(path.relative(rootDir, file).replaceAll(path.sep, "/"));

  const srcCtx = path.join(initWt.workDir, contextRelPath);
  const dstCtx = path.join(rootDir, contextRelPath);
  if (fs.existsSync(srcCtx) && !isCommitted(dstCtx)) {
    atomicWriteFileSync(dstCtx, fs.readFileSync(srcCtx, "utf8"));
  }

  // Mirror initiative-scoped audit files (timelines, approval packages)
  const srcAudit = path.join(initWt.workDir, ".sdd/audit");
  const dstAudit = path.join(rootDir, ".sdd/audit");
  if (fs.existsSync(srcAudit)) {
    fs.mkdirSync(dstAudit, { recursive: true });
    for (const name of fs.readdirSync(srcAudit)) {
      if (
        name.startsWith("factory-timeline") ||
        name.startsWith("approval-package") ||
        name.startsWith("typed-reconcile")
      ) {
        const s = path.join(srcAudit, name);
        const d = path.join(dstAudit, name);
        if (fs.statSync(s).isFile() && !isCommitted(d)) {
          atomicWriteFileSync(d, fs.readFileSync(s, "utf8"));
        }
      }
    }
  }

  // Mirror local PR ledgers (.sdd/prs/PR-*.yaml/.md)
  const srcPrs = path.join(initWt.workDir, ".sdd/prs");
  const dstPrs = path.join(rootDir, ".sdd/prs");
  if (fs.existsSync(srcPrs)) {
    fs.mkdirSync(dstPrs, { recursive: true });
    for (const name of fs.readdirSync(srcPrs)) {
      if (/^PR-\d+\.(yaml|md)$/.test(name)) {
        // Merging already committed the final ledger here; a copy would differ only in its timestamp
        const ledger = path.join(dstPrs, name.replace(/\.md$/, ".yaml"));
        if (fs.existsSync(ledger) && /^status: "?merged"?$/m.test(fs.readFileSync(ledger, "utf8"))) continue;
        const s = path.join(srcPrs, name);
        const d = path.join(dstPrs, name);
        if (fs.statSync(s).isFile()) {
          atomicWriteFileSync(d, fs.readFileSync(s, "utf8"));
        }
      }
    }
  }
}

/**
 * Releases the initiative lease and optionally tears down the initiative worktree
 * (keep worktree when paused at a human gate; remove on terminal completion).
 */
export function releaseInitiativeWorktree(
  rootDir: string,
  initWt: InitiativeWorktree,
  opts?: { removeWorktree?: boolean },
): void {
  try {
    if (initWt.isolated && opts?.removeWorktree && initWt.worktreeRoot) {
      const gitLock = path.join(resolveRepoStateDir(rootDir), "locks", "git-worktree.lock");
      withFileLockSync(
        gitLock,
        () => {
          runGit(["worktree", "remove", "--force", initWt.worktreeRoot!], rootDir);
          if (fs.existsSync(initWt.worktreeRoot!)) {
            fs.rmSync(initWt.worktreeRoot!, { recursive: true, force: true });
          }
          runGit(["worktree", "prune"], rootDir);
        },
        { owner: `init-wt-cleanup:${initWt.initiativeId}` },
      );
    }
  } finally {
    initWt.leaseHandle?.release();
  }
}
