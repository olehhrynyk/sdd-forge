import { runCommand } from "../run-command.ts";
import type { GoalDeliveryMode } from "./types.ts";

export interface DeliveryCommandRunner {
  (argv: string[], options: { cwd: string }): { exitCode: number; stdout: string | Buffer; stderr: string | Buffer };
}

function checked(cwd: string, argv: string[], run: DeliveryCommandRunner = runCommand): string {
  const result = run(argv, { cwd });
  if (result.exitCode !== 0) {
    throw new Error(`${argv.slice(0, 2).join(" ")} failed (${result.exitCode}): ${result.stderr.toString().trim() || result.stdout.toString().trim()}`);
  }
  return result.stdout.toString().trim();
}

export function resolveDeliveryBase(
  rootDir: string,
  baseBranch: string,
  deliveryMode: GoalDeliveryMode,
  opts: { remote?: string; fetchRemote?: boolean; runCmd?: DeliveryCommandRunner } = {},
): { baseBranch: string; baseRef: string; baseSha: string } {
  const git = (...args: string[]) => checked(rootDir, ["git", ...args], opts.runCmd);
  const remote = opts.remote ?? "origin";
  const publish = deliveryMode === "mode_b_pr";
  const baseRef = publish ? `${remote}/${baseBranch}` : baseBranch;
  if (publish && opts.fetchRemote !== false) git("fetch", remote, baseBranch);
  // A local branch named origin/main must never shadow the remote-tracking ref.
  const ref = publish ? `refs/remotes/${baseRef}` : `refs/heads/${baseBranch}`;
  const baseSha = git("rev-parse", "--verify", `${ref}^{commit}`);
  if (publish && opts.fetchRemote !== false && git("rev-parse", "FETCH_HEAD") !== baseSha) {
    throw new Error(`Fetch did not update ${ref} to the fetched commit.`);
  }
  return { baseBranch, baseRef, baseSha };
}

export function checkCandidateAlreadyMerged(opts: { rootDir: string; candidateSha: string; baseRef: string }): boolean {
  const result = runCommand(["git", "merge-base", "--is-ancestor", opts.candidateSha, opts.baseRef], { cwd: opts.rootDir });
  if (result.exitCode === 0 || result.exitCode === 1) return result.exitCode === 0;
  throw new Error(`Cannot check candidate ancestry: ${result.stderr.toString().trim()}`);
}

function cleanHead(workDir: string, expectedBranch: string, run?: DeliveryCommandRunner) {
  const git = (...args: string[]) => checked(workDir, ["git", ...args], run);
  if (git("symbolic-ref", "--short", "HEAD") !== expectedBranch) throw new Error(`Expected branch ${expectedBranch}.`);
  if (git("status", "--porcelain")) throw new Error("The goal worktree has uncommitted changes.");
  return { headSha: git("rev-parse", "HEAD"), treeSha: git("rev-parse", "HEAD^{tree}") };
}

export function attemptMergeOnlyBaseRefresh(opts: {
  workDir: string; expectedBranch: string; targetBaseSha: string; currentHeadSha: string;
}): { status: "up_to_date" | "merged" | "conflict"; headSha: string; treeSha: string; detail?: string } {
  const { workDir, expectedBranch, targetBaseSha, currentHeadSha } = opts;
  const before = cleanHead(workDir, expectedBranch);
  if (before.headSha !== currentHeadSha) throw new Error("Goal HEAD changed before base refresh.");
  if (checkCandidateAlreadyMerged({ rootDir: workDir, candidateSha: targetBaseSha, baseRef: currentHeadSha })) {
    return { status: "up_to_date", ...before };
  }
  const probe = runCommand(["git", "merge-tree", "--write-tree", currentHeadSha, targetBaseSha], { cwd: workDir });
  if (probe.exitCode !== 0) {
    return { status: "conflict", ...before, detail: (probe.stderr.toString() || probe.stdout.toString()).trim() };
  }

  const merge = runCommand([
    "git", "merge", "--no-edit", "--no-ff", "-m", `goal(refresh): merge base ${targetBaseSha.slice(0, 8)}`, targetBaseSha,
  ], { cwd: workDir });
  if (merge.exitCode !== 0) {
    // A hook or local merge driver can still refuse a clean probe.
    if (runCommand(["git", "rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: workDir }).exitCode === 0) {
      checked(workDir, ["git", "merge", "--abort"]);
    }
    throw new Error(`Cannot merge the new base: ${merge.stderr.toString().trim() || merge.stdout.toString().trim()}`);
  }
  const after = cleanHead(workDir, expectedBranch);
  if (after.treeSha !== probe.stdout.toString().trim() ||
      checked(workDir, ["git", "show", "-s", "--format=%P", "HEAD"]) !== `${currentHeadSha} ${targetBaseSha}`) {
    throw new Error("The refresh commit differs from the probed merge.");
  }
  return { status: "merged", ...after };
}

interface ProviderOptions {
  workDir: string;
  provider: "github" | "gitlab";
  runCmd?: DeliveryCommandRunner;
}

interface PrObservation {
  state: "open" | "merged" | "closed" | "head_mismatch" | "error";
  headRefOid: string | null;
  mergeCommitSha: string | null;
  detail?: string;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a provider JSON object.");
  return value as Record<string, unknown>;
}

function field(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parsePr(data: Record<string, unknown>, provider: ProviderOptions["provider"], expected: string): PrObservation {
  const github = provider === "github";
  const headRefOid = github ? field(data.headRefOid) : field(data.sha) ?? field(object(data.diff_refs ?? {}).head_sha);
  if (!headRefOid) throw new Error("Provider omitted the PR head SHA.");
  if (headRefOid !== expected) {
    return { state: "head_mismatch", headRefOid, mergeCommitSha: null, detail: `Expected ${expected}, got ${headRefOid}.` };
  }
  const state = field(data.state)?.toLowerCase();
  if (state === "merged") {
    const mergeCommitSha = github ? field(object(data.mergeCommit ?? {}).oid)
      : field(data.merge_commit_sha) ?? field(data.squash_commit_sha);
    if (!mergeCommitSha) throw new Error("Provider omitted the merged commit SHA.");
    return { state, headRefOid, mergeCommitSha };
  }
  if (state === "opened" || state === "open" || state === "closed") {
    return { state: state === "opened" ? "open" : state, headRefOid, mergeCommitSha: null };
  }
  throw new Error(`Unknown PR state: ${state}`);
}

export function observePublishedPr(opts: ProviderOptions & { prId: string; expectedHeadSha: string }): PrObservation {
  try {
    const cmd = opts.provider === "github"
      ? ["gh", "pr", "view", opts.prId, "--json", "state,headRefOid,mergeCommit"]
      : ["glab", "mr", "view", opts.prId, "--output", "json"];
    return parsePr(object(JSON.parse(checked(opts.workDir, cmd, opts.runCmd))), opts.provider, opts.expectedHeadSha);
  } catch (err) {
    return { state: "error", headRefOid: null, mergeCommitSha: null, detail: err instanceof Error ? err.message : String(err) };
  }
}

interface PublicationOptions extends ProviderOptions {
  branchName: string;
  candidateSha: string;
  baseBranch: string;
  title: string;
  body: string;
  remote?: string;
}

interface Publication {
  prId: string;
  prUrl: string;
  prHeadSha: string;
  reusedExisting: boolean;
}

/** A successful empty list is distinct from a failed lookup. Also recover a PR merged immediately after creation. */
function existingPr(opts: PublicationOptions): Publication | null {
  const { branchName, baseBranch, provider, candidateSha } = opts;
  const github = provider === "github";
  const cmd = github
    ? ["gh", "pr", "list", "--head", branchName, "--base", baseBranch, "--state", "all",
        "--json", "number,url,state,headRefOid,mergeCommit,isCrossRepository"]
    : ["glab", "mr", "list", "--source-branch", branchName, "--target-branch", baseBranch, "--all", "--output", "json"];
  const rows: unknown = JSON.parse(checked(opts.workDir, cmd, opts.runCmd));
  if (!Array.isArray(rows)) throw new Error("Expected a PR list from the provider.");
  for (const row of rows) {
    const data = object(row);
    if (data.isCrossRepository || (data.source_project_id && data.source_project_id !== data.target_project_id)) continue;
    const observed = parsePr(data, provider, candidateSha);
    if (observed.state === "head_mismatch") {
      if (["open", "opened"].includes(field(data.state)?.toLowerCase() ?? "")) throw new Error(observed.detail);
      continue;
    }
    if (observed.state === "closed") throw new Error("The PR for this candidate was closed.");
    const prId = String((github ? data.number : data.iid) ?? "");
    const prUrl = field(github ? data.url : data.web_url);
    if (!/^\d+$/.test(prId) || !prUrl) throw new Error("Provider omitted the PR number or URL.");
    return { prId, prUrl, prHeadSha: candidateSha, reusedExisting: true };
  }
  return null;
}

export function publishFrozenCandidatePr(opts: PublicationOptions): Publication {
  const { workDir, branchName, candidateSha, provider, baseBranch, title, body, remote = "origin", runCmd } = opts;
  const before = cleanHead(workDir, branchName, runCmd);
  if (before.headSha !== candidateSha) throw new Error("HEAD does not match the frozen candidate.");
  const run = (...args: string[]) => checked(workDir, args, runCmd);
  try {
    const existing = existingPr(opts);
    if (existing) return existing;

    const ref = `refs/heads/${branchName}`;
    const remoteHead = run("git", "ls-remote", "--heads", remote, ref).split(/\s+/)[0];
    if (remoteHead !== candidateSha) run("git", "push", remote, `${candidateSha}:${ref}`);
    const output = provider === "github"
      ? run("gh", "pr", "create", "--base", baseBranch, "--head", branchName, "--title", title, "--body", body)
      : run("glab", "mr", "create", "--source-branch", branchName, "--target-branch", baseBranch,
          "--title", title, "--description", body, "--yes");
    const match = output.match(/https?:\/\/[^\s]+\/(?:pull|merge_requests)\/(\d+)\b/);
    if (!match) throw new Error("Provider did not return a PR URL. Reconcile publication on resume.");
    const [prUrl, prId] = match;
    const observed = observePublishedPr({ ...opts, prId, expectedHeadSha: candidateSha });
    if (observed.state !== "open" && observed.state !== "merged") {
      throw new Error(observed.detail ?? `Unexpected PR state after publication: ${observed.state}`);
    }
    return { prId, prUrl, prHeadSha: candidateSha, reusedExisting: false };
  } finally {
    const after = cleanHead(workDir, branchName, runCmd);
    if (before.headSha !== after.headSha || before.treeSha !== after.treeSha) {
      throw new Error("Publication changed the frozen candidate.");
    }
  }
}
