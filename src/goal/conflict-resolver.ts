import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { exactOutput, listed, readInside, some, WITHOUT_HOOKS } from "../factory/leftovers.ts";
import { RunError } from "../factory/problems.ts";
import { INPUTS_THAT_COUNT } from "../factory/review-rules.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../factory/types.ts";
import { OWN_EFFORT, TOOL_DEFAULT } from "../models.ts";
import { runCommand } from "../run-command.ts";
import { changesBetween, isOwnRecord } from "./branch-head.ts";
import { installWorktreeLocalExcludes } from "./engines/direct-fix.ts";
import { type LaneScope, projectDirIn, refusedChanges, runGit, withWorktreeLock } from "./lanes.ts";
import { truthMapPointers } from "./truth-map.ts";

/** What an agent runs on. The tool's own model and effort when left out. */
export interface ConflictAgentModel {
  model?: string;
  modelChosen?: boolean;
  effort?: string;
  timeoutMs?: number;
}

export interface ResolveMergeConflictOptions {
  rootDir: string;
  worktreesBaseDir: string;
  runId: string;
  /** Names the folder and the two calls, for example the id of the group. */
  tag: string;
  /** First parent (e.g. goalHead or child candidateSha). */
  oursSha: string;
  /** Second parent being merged in (e.g. groupHead or new baseSha). */
  theirsSha: string;
  /** Optional explicit 3-way merge base (e.g. verifiedBaseSha after a parent squash merge) so reverted parent changes are never resurrected. */
  mergeBaseSha?: string;
  commitMessage: string;
  /** What may be changed. Paths count from the project. */
  allowedOutputPaths: string[];
  /** Never changed, next to those that no agent may change anyway. */
  protectedPaths: string[];
  initiativeId: string;
  objective: string;
  /** Has to count what it spends (`createGoalMeteredDriver`), and so has the reviewer. */
  resolverDriver: WorkerDriver;
  /** Mandatory cross-vendor reviewer driver (role: code_reviewer). */
  reviewerDriver: WorkerDriver;
  /** Of the model, not of the tool (`resolveModelVendor`). Give both: when one is left out, nothing is compared. */
  resolverVendor?: string;
  reviewerVendor?: string;
  allowSameVendorReview?: boolean;
  resolver?: ConflictAgentModel;
  reviewer?: ConflictAgentModel;
  onEvent?: (msg: string) => void;
}

export type ConflictRefusal = "cross_vendor_required" | "not_conflicted" | "resolver_failed" | "markers_remain" | "scope_violation" | "review_rejected" | "git_error";
export type ResolveMergeConflictResult =
  | { ok: true; commitSha: string; treeSha: string; resolvedFiles: string[] }
  | { ok: false; reason: string; code: ConflictRefusal };

const RESOLVER_TIMEOUT_MS = 600_000;
const REVIEWER_TIMEOUT_MS = 300_000;
const MAX_DIFF_CHARS = 120_000;
/** Settings of the person that change what git writes into a conflicted file, or resolve it without anybody looking. */
const PLAIN_MERGE = [...WITHOUT_HOOKS, "-c", "merge.conflictStyle=merge", "-c", "rerere.enabled=false"];
const COORDINATOR = ["-c", "user.name=SDD Goal Coordinator", "-c", "user.email=sdd-goal@local"];
const MARKERS = [/^<<<<<<< /m, /^=======$/m, /^>>>>>>> /m];

const inName = (text: string): string => text.replace(/[^a-z0-9._-]+/gi, "-");
const reasonOf = (result: WorkerResult): string => (result.error || result.summary).trim().slice(0, 500);

function git(cwd: string, ...args: string[]): string {
  const result = runGit([...WITHOUT_HOOKS, ...args], cwd);
  if (!result.ok) throw new RunError("environment", `git ${args[0]} failed: ${result.stderr}`);
  return result.stdout;
}
const unmergedIn = (top: string): string[] => listed(exactOutput(top, ["diff", "--name-only", "--diff-filter=U", "-z"]));

/**
 * Lets an agent resolve the conflicts of one merge, and another one, of another vendor, review that. The result is a merge
 * commit with both parents that no branch has yet: the caller moves the branch. Whatever goes wrong, no branch was touched.
 *
 * The agent answers for the conflicts and for nothing else. Whatever it changed next to what git had merged by itself, and
 * every file that is neither as in one parent nor as in the other, has to be in scope. What a driver throws (no money left,
 * the goal was stopped) is thrown on.
 */
export async function resolveMergeConflict(opts: ResolveMergeConflictOptions): Promise<ResolveMergeConflictResult> {
  const { rootDir, resolverVendor, reviewerVendor } = opts;
  if (opts.allowSameVendorReview !== true && resolverVendor && reviewerVendor && resolverVendor === reviewerVendor) {
    return { ok: false, code: "cross_vendor_required", reason: `The resolver and its reviewer are both of the vendor '${resolverVendor}'. Another one has to review a resolved conflict. Nothing was started.` };
  }

  const folder = path.join(opts.worktreesBaseDir, `conflict-${inName(opts.runId)}-${inName(opts.tag)}-${crypto.randomBytes(4).toString("hex")}`);
  let thrownByDriver: { error: unknown } | null = null;
  const dispatch = async (driver: WorkerDriver, brief: WorkerBrief): Promise<WorkerResult> => {
    try {
      return await driver.dispatch(brief);
    } catch (error) {
      thrownByDriver = { error };
      throw error;
    }
  };
  try {
    const oursSha = git(rootDir, "rev-parse", "--verify", `${opts.oursSha}^{commit}`);
    const theirsSha = git(rootDir, "rev-parse", "--verify", `${opts.theirsSha}^{commit}`);
    fs.mkdirSync(opts.worktreesBaseDir, { recursive: true });
    withWorktreeLock(rootDir, () => git(rootDir, "-c", "core.sparseCheckout=false", "worktree", "add", "--detach", folder, oursSha));
    return await resolveIn(folder, { ...opts, oursSha, theirsSha }, dispatch);
  } catch (err) {
    if (thrownByDriver) throw err;
    return { ok: false, code: "git_error", reason: err instanceof Error ? err.message : String(err) };
  } finally {
    withWorktreeLock(rootDir, () => {
      runGit([...WITHOUT_HOOKS, "worktree", "remove", "--force", folder], rootDir);
      fs.rmSync(folder, { recursive: true, force: true });
      runGit(["worktree", "prune"], rootDir);
    });
  }
}

async function resolveIn(
  top: string,
  opts: ResolveMergeConflictOptions,
  dispatch: (driver: WorkerDriver, brief: WorkerBrief) => Promise<WorkerResult>,
): Promise<ResolveMergeConflictResult> {
  const { rootDir, oursSha, theirsSha, initiativeId, allowedOutputPaths: outputPaths, protectedPaths, onEvent } = opts;
  const refuse = (code: ConflictRefusal, reason: string): ResolveMergeConflictResult => ({ ok: false, code, reason });
  const workDir = projectDirIn(rootDir, top);
  installWorktreeLocalExcludes(workDir);
  const project = path.relative(fs.realpathSync(top), workDir).split(path.sep).join("/");
  /** Git counts from the top of the repository, and scopes from the project. */
  const fromProject = (file: string): string => path.posix.relative(project, file);

  // --- The conflict ---
  let conflicted: string[];
  let mergedTree: string;
  if (opts.mergeBaseSha) {
    const probe = runCommand(["git", ...PLAIN_MERGE, "merge-tree", "--write-tree", "--name-only", "-z", "-X", "no-renames", `--merge-base=${opts.mergeBaseSha}`, oursSha, theirsSha], { cwd: top });
    if (probe.exitCode === 0) return refuse("not_conflicted", `Git can merge ${theirsSha.slice(0, 8)} into ${oursSha.slice(0, 8)} by itself.`);
    const parts = probe.stdout.toString("utf8").split("\0");
    mergedTree = parts[0] ?? "";
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(mergedTree)) return refuse("git_error", `git merge-tree returned no tree: ${probe.stderr.toString("utf8").trim()}`);
    const end = parts.indexOf("", 1);
    conflicted = (end === -1 ? parts.slice(1) : parts.slice(1, end)).filter(Boolean);
    if (conflicted.length === 0) return refuse("git_error", `git merge-tree failed without a conflict: ${probe.stderr.toString("utf8").trim()}`);
    const checkedOut = runGit([...WITHOUT_HOOKS, "read-tree", "--reset", "-u", mergedTree], top);
    if (!checkedOut.ok) return refuse("git_error", `git read-tree failed: ${checkedOut.stderr}`);
  } else {
    const merge = runGit([...PLAIN_MERGE, ...COORDINATOR, "merge", "--no-commit", "--no-ff", "-X", "no-renames", theirsSha], top);
    if (merge.ok) return refuse("not_conflicted", `Git can merge ${theirsSha.slice(0, 8)} into ${oursSha.slice(0, 8)} by itself.`);
    conflicted = unmergedIn(top);
    if (conflicted.length === 0) return refuse("git_error", `git merge failed without a conflict: ${merge.stderr || merge.stdout}`);
    // The same merge as a tree, with the markers in it. What differs from it afterwards is what the agent did
    mergedTree = runGit([...PLAIN_MERGE, "merge-tree", "--write-tree", "-X", "no-renames", oursSha, theirsSha], top).stdout.split(/\r?\n/, 1)[0];
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(mergedTree)) return refuse("git_error", "git merge-tree returned no tree.");
  }
  const resolvedFiles = conflicted.map(fromProject);

  const scope: LaneScope = { initiativeId, outputPaths, protectedPaths };
  const between = changesBetween(workDir, oursSha, theirsSha);
  const outside = refusedChanges(new Map(resolvedFiles.map((file) => [file, between.get(file) ?? ":100644 100644"])), scope);
  // To resolve it the agent would have to decide what is in such a file, so it is not even asked
  if (outside.length > 0) return refuse("scope_violation", `The conflict is in files that no agent may resolve: ${some(outside)}. Nothing was started.`);

  // --- The resolver ---
  const before = new Map(conflicted.map((file) => [file, readInside(top, file)]));
  onEvent?.(`Resolving merge conflicts in ${some(resolvedFiles)}`);
  const pointers = [".sdd/constitution.md", ...truthMapPointers(workDir)];
  const briefOf = (agent: ConflictAgentModel | undefined) => ({
    runId: opts.runId, taskId: `conflict-${inName(opts.tag)}`, cwd: workDir, workerPreamblePath: ".sdd/constitution.md", pointers, outputPaths,
    model: agent?.model ?? TOOL_DEFAULT, modelChosen: agent?.modelChosen, effort: agent?.effort ?? OWN_EFFORT,
  });
  const resolved = await dispatch(opts.resolverDriver, {
    ...briefOf(opts.resolver),
    role: "implementer", // So that the write guard inside the agent knows its output_paths
    stage: "conflict_resolution",
    accessMode: "edit",
    timeoutMs: opts.resolver?.timeoutMs ?? RESOLVER_TIMEOUT_MS,
    objective: [
      `A merge of ${theirsSha} into ${oursSha} stopped with conflicts in this folder. Resolve them in: ${resolvedFiles.join(", ")}.`,
      `What the merge brings in: ${opts.objective}`,
      `Keep what both sides wanted. 'git log' and 'git show' of both commits say what that was. "Ours" is ${oursSha}, "theirs" is ${theirsSha}.`,
      "Edit the files until no conflict marker is left. When one side deleted a file and it should stay as it is, or a file has no markers, settle it with 'git add' or 'git rm'.",
      "Do NOT commit, rebase, reset, switch or push, and do not end or abort the merge: that is done for you. Do not change files without a conflict unless the resolution needs it, and none outside of the allowed output_paths, no protected file (.sdd/, .claude/, .mcp.json), no manifest and no lockfile.",
    ].join("\n\n"),
  });
  if (!resolved.ok) return refuse("resolver_failed", `The resolver failed: ${reasonOf(resolved)}`);
  if (runGit(["rev-parse", "--verify", "HEAD"], top).stdout !== oursSha || runGit(["symbolic-ref", "--quiet", "HEAD"], top).ok) {
    return refuse("resolver_failed", "The resolver committed or switched the folder, although it was told not to.");
  }

  // --- What it left ---
  // `git add -A` also settles a conflict that nobody looked at, for example a file that one side deleted
  const pendingCheck = opts.mergeBaseSha ? conflicted : unmergedIn(top);
  const untouched = pendingCheck.filter((file) => {
    const old = before.get(file) ?? null;
    const now = readInside(top, file);
    return old === null || now === null ? old === now : old.equals(now);
  });
  if (untouched.length > 0) return refuse("markers_remain", `Still not resolved: ${some(untouched.map(fromProject))}.`);
  git(top, "add", "-A");
  const unmerged = unmergedIn(top);
  if (unmerged.length > 0) return refuse("markers_remain", `Still not resolved: ${some(unmerged.map(fromProject))}.`);
  const treeSha = git(top, "write-tree");

  const byResolver = changesBetween(workDir, mergedTree, treeSha);
  const fromOurs = changesBetween(workDir, oursSha, treeSha);
  const fromTheirs = changesBetween(workDir, theirsSha, treeSha);
  // In the tree and not on disk: that is what gets committed
  const withMarkers = [...new Set([...resolvedFiles, ...byResolver.keys()])].filter((file) => {
    const blob = path.posix.join(project, file);
    if (!exactOutput(top, ["ls-tree", "-z", treeSha, "--", blob]).toString().includes(" blob ")) return false;
    const content = exactOutput(top, ["cat-file", "blob", `${treeSha}:${blob}`]).toString("latin1");
    return MARKERS.some((marker) => marker.test(content));
  });
  if (withMarkers.length > 0) return refuse("markers_remain", `Conflict markers are left in ${some(withMarkers)}.`);

  const toCheck = new Map([...[...fromOurs].filter(([file]) => fromTheirs.has(file)), ...byResolver]);
  const refused = [
    ...refusedChanges(toCheck, scope),
    // Git had merged the records of the group. Workers and reviewers believe them, so no agent corrects them
    ...[...byResolver.keys()].filter((file) => isOwnRecord(file, initiativeId) && !resolvedFiles.includes(file)).map((file) => `'${file}' is a record of the group and had no conflict`),
  ];
  if (refused.length > 0) return refuse("scope_violation", `The resolution has changes that it may not make: ${some(refused)}`);

  const commitSha = git(top, ...COORDINATOR, "commit-tree", treeSha, "-p", oursSha, "-p", theirsSha, "-m", opts.commitMessage);

  // --- The review ---
  onEvent?.(`Reviewing the resolution ${commitSha.slice(0, 8)}`);
  const diff = exactOutput(top, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", mergedTree, treeSha]).toString();
  const review = await dispatch(opts.reviewerDriver, {
    ...briefOf(opts.reviewer),
    role: "code_reviewer",
    stage: "conflict_review",
    accessMode: "readonly",
    expectStructuredVerdict: true,
    timeoutMs: opts.reviewer?.timeoutMs ?? REVIEWER_TIMEOUT_MS,
    inlineContext: [{
      label: "What the resolver changed. Lines with '-' are what git left, with the markers and both sides",
      content: diff.length <= MAX_DIFF_CHARS ? diff : `${diff.slice(0, MAX_DIFF_CHARS)}\n[Cut here: ${MAX_DIFF_CHARS} of ${diff.length} characters. Read the rest in the files.]`,
    }],
    objective: [
      `Another agent resolved the conflicts of merging ${theirsSha} into ${oursSha}, in ${resolvedFiles.join(", ")}. The files in this folder are the result (tree ${treeSha}).`,
      `What the merge brings in: ${opts.objective}`,
      "Check that what both sides wanted is still there and works together, that nothing was dropped or made up, and that nothing was changed that the conflict did not need. A side that was lost without a reason is blocking.",
      INPUTS_THAT_COUNT,
    ].join("\n\n"),
  });
  const blocking = (review.issues ?? []).filter((issue) => issue.severity === "blocking");
  if (!review.ok || blocking.length > 0) {
    return refuse("review_rejected", `The reviewer refused the resolution: ${blocking.map((i) => `[${i.id}] ${i.description} (${i.evidence})`).join("; ") || reasonOf(review)}`);
  }
  return { ok: true, commitSha, treeSha, resolvedFiles };
}
