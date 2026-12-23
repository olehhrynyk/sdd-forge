import path from "node:path";
import { fileURLToPath } from "node:url";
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

export function checkCandidateAlreadyMerged(opts: { rootDir: string; candidateSha: string; baseRef: string; runCmd?: DeliveryCommandRunner }): boolean {
  const result = (opts.runCmd ?? runCommand)(["git", "merge-base", "--is-ancestor", opts.candidateSha, opts.baseRef], { cwd: opts.rootDir });
  if (result.exitCode === 0 || result.exitCode === 1) return result.exitCode === 0;
  throw new Error(`Cannot check candidate ancestry: ${result.stderr.toString().trim()}`);
}

function cleanHead(workDir: string, expectedBranch: string, run?: DeliveryCommandRunner) {
  const git = (...args: string[]) => checked(workDir, ["git", ...args], run);
  if (git("symbolic-ref", "--short", "HEAD") !== expectedBranch) throw new Error(`Expected branch ${expectedBranch}.`);
  if (git("status", "--porcelain")) throw new Error("The goal worktree has uncommitted changes.");
  return { headSha: git("rev-parse", "HEAD"), treeSha: git("rev-parse", "HEAD^{tree}") };
}

interface RefreshOptions {
  workDir: string;
  expectedBranch: string;
  currentHeadSha: string;
  targetBaseSha: string;
  runCmd?: DeliveryCommandRunner;
}

interface HeadSnapshot {
  headSha: string;
  treeSha: string;
}

type RefreshProbe = HeadSnapshot & {
  status: "up_to_date" | "clean" | "conflict" | "error";
  expectedMergeTreeSha?: string;
  detail?: string;
};

export function probeRefreshMergeTree(opts: RefreshOptions): RefreshProbe {
  const { workDir, expectedBranch, targetBaseSha, currentHeadSha, runCmd = runCommand } = opts;
  const before = cleanHead(workDir, expectedBranch, runCmd);
  if (before.headSha !== currentHeadSha) throw new Error("Goal HEAD changed before base refresh.");
  try {
    if (checkCandidateAlreadyMerged({ rootDir: workDir, candidateSha: targetBaseSha, baseRef: currentHeadSha, runCmd })) {
      return { status: "up_to_date", ...before };
    }
    const probe = runCmd(["git", "merge-tree", "--write-tree", currentHeadSha, targetBaseSha], { cwd: workDir });
    const output = probe.stdout.toString().trim();
    const expectedMergeTreeSha = output.split(/\r?\n/, 1)[0];
    const hasTree = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedMergeTreeSha);
    if (probe.exitCode === 0 && hasTree) return { status: "clean", ...before, expectedMergeTreeSha };
    const detail = [probe.stderr.toString().trim(), output].filter(Boolean).join("\n");
    const conflict = probe.exitCode === 1 && (hasTree || /^CONFLICT\b/m.test(detail));
    return { status: conflict ? "conflict" : "error", ...before, detail: detail || "git merge-tree returned no tree." };
  } catch (err) {
    return { status: "error", ...before, detail: err instanceof Error ? err.message : String(err) };
  }
}

export function reconcileRefreshedHead(opts: Omit<RefreshOptions, "currentHeadSha"> & {
  intent?: { oldHeadSha: string; targetBaseSha: string; expectedMergeTreeSha: string } | null;
}): HeadSnapshot & { status: "already_merged" | "intent_matched" | "not_merged"; matchedIntent: boolean } {
  const { workDir, expectedBranch, targetBaseSha, intent, runCmd } = opts;
  const head = cleanHead(workDir, expectedBranch, runCmd);
  if (!checkCandidateAlreadyMerged({ rootDir: workDir, candidateSha: targetBaseSha, baseRef: head.headSha, runCmd })) {
    return { ...head, status: "not_merged", matchedIntent: false };
  }
  const matchedIntent = intent?.targetBaseSha === targetBaseSha && intent.expectedMergeTreeSha === head.treeSha &&
    checked(workDir, ["git", "show", "-s", "--format=%P", head.headSha], runCmd) === `${intent.oldHeadSha} ${targetBaseSha}`;
  return { ...head, status: matchedIntent ? "intent_matched" : "already_merged", matchedIntent };
}

export function attemptMergeOnlyBaseRefresh(opts: RefreshOptions): HeadSnapshot & {
  status: "up_to_date" | "merged" | "conflict" | "error"; detail?: string;
} {
  const { workDir, expectedBranch, targetBaseSha, currentHeadSha, runCmd = runCommand } = opts;
  const probe = probeRefreshMergeTree(opts);
  if (probe.status !== "clean") return { ...probe, status: probe.status };

  const merge = runCmd([
    "git", "merge", "--no-edit", "--no-ff", "-m", `goal(refresh): merge base ${targetBaseSha.slice(0, 8)}`, targetBaseSha,
  ], { cwd: workDir });
  if (merge.exitCode !== 0) {
    // A hook or local merge driver can still refuse a clean probe.
    if (runCmd(["git", "rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: workDir }).exitCode === 0) {
      checked(workDir, ["git", "merge", "--abort"], runCmd);
    }
    const detail = merge.stderr.toString().trim() || merge.stdout.toString().trim();
    return { status: "error", ...cleanHead(workDir, expectedBranch, runCmd), detail: `Cannot merge the new base: ${detail}` };
  }
  const after = cleanHead(workDir, expectedBranch, runCmd);
  if (after.treeSha !== probe.expectedMergeTreeSha ||
      checked(workDir, ["git", "show", "-s", "--format=%P", after.headSha], runCmd) !== `${currentHeadSha} ${targetBaseSha}`) {
    throw new Error("The refresh commit differs from the probed merge.");
  }
  return { status: "merged", ...after };
}

/**
 * `host/path` of a network remote, or the absolute path of a local one. Git, curl and this parser can read an unusual URL
 * in different ways, so anything but the plain forms is refused. Errors never repeat the URL: it can hold a token.
 */
function canonicalRepository(rootDir: string, value: string, remote: string): string {
  const refuse = (reason: string): never => {
    throw new Error(`Cannot identify the repository of remote '${remote}': ${reason}.`);
  };
  if (/^file:\/\//i.test(value)) return path.resolve(fileURLToPath(value));
  // As Git does it: a colon before the first slash is never a local path
  if (!/^[^/]*:/.test(value)) return path.resolve(rootDir, value);
  if (/[\s\\\x00-\x1f\x7f]/.test(value)) refuse("its URL has unsafe characters");
  let host: string;
  let repo: string;
  if (/^[^/]*:\/\//.test(value)) {
    const url = URL.canParse(value) ? new URL(value) : refuse("its URL is invalid");
    if (!/^(?:https?|ssh|git|git\+ssh|ssh\+git):$/.test(url.protocol)) refuse(`transport '${url.protocol}' is not supported`);
    if (url.search || url.hash) refuse("its URL has a query or a fragment");
    // An SSH port says nothing about the web address. Another HTTP port is another server
    host = /^https?:$/.test(url.protocol) ? url.host : url.hostname;
    repo = url.pathname;
  } else {
    const scp = /^(?:[^/@:]+@)?(\[[^\]/]+\]|[^/:]+):(?!:)(.+)$/.exec(value) ?? refuse("its URL is invalid");
    [, host, repo] = scp;
  }
  if (!/^(?:[a-z0-9._-]+|\[[a-f0-9:.]+\])(?::\d+)?$/i.test(host)) refuse("its host is invalid");
  repo = repo.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  if (repo.split("/").some((part) => !part || part === "." || part === "..")) refuse("its path is invalid");
  return `${host.toLowerCase()}/${repo}`;
}

/**
 * The one repository that `remote` reads from and pushes to. Git pushes to every push URL, and `pushurl`, a second `url`
 * or `pushInsteadOf` can each send commits elsewhere, so a remote with more than one destination has no identity.
 */
export function resolveEffectiveRemoteIdentity(rootDir: string, remote = "origin", runCmd?: DeliveryCommandRunner): string {
  const identities = (...flags: string[]) => {
    const urls = checked(rootDir, ["git", "remote", "get-url", ...flags, remote], runCmd).split(/\r?\n/).filter(Boolean);
    if (!urls.length) throw new Error(`Remote '${remote}' has no repository URL.`);
    return urls.map((url) => canonicalRepository(rootDir, url, remote));
  };
  const [repository, ...rest] = [...identities(), ...identities("--push", "--all")];
  const other = rest.find((pushed) => pushed !== repository);
  if (other) throw new Error(`Remote '${remote}' reads from repository '${repository}' but pushes to '${other}'. Both must be the same.`);
  return repository;
}

/** The name callers know. The push URLs are checked too, so no caller can approve half a remote. */
export const resolveRemoteRepository = resolveEffectiveRemoteIdentity;

interface ProviderOptions {
  workDir: string;
  provider: "github" | "gitlab";
  expectedProvider?: "github" | "gitlab";
  expectedRepo?: string;
  expectedTargetBranch?: string;
  remote?: string;
  baseRef?: string;
  runCmd?: DeliveryCommandRunner;
}

interface PrObservation {
  state: "open" | "merged" | "closed" | "head_mismatch" | "target_mismatch" | "error";
  headRefOid: string | null;
  mergeCommitSha: string | null;
  headSha?: string;
  mergedSha?: string;
  detail?: string;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a provider JSON object.");
  return value as Record<string, unknown>;
}

function field(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** `glab` reads `host/group/repo` as a group unless it is signed in to that host. A URL is never ambiguous. */
function repositoryArgs(provider: ProviderOptions["provider"], repo?: string): string[] {
  return repo && !path.isAbsolute(repo) ? ["--repo", provider === "gitlab" ? `https://${repo}` : repo] : [];
}

function repositoryMismatch(expected: string | undefined, url: string | null): string | undefined {
  // A local test remote has no provider namespace to compare with a web URL.
  if (!expected || path.isAbsolute(expected)) return;
  const web = url && URL.canParse(url) ? new URL(url) : null;
  const repo = web && /^https?:$/.test(web.protocol)
    ? web.pathname.match(/^\/(.+?)\/(?:pull|(?:-\/)?merge_requests)\/\d+\/?$/)?.[1] : undefined;
  // An SSH remote does not tell the port of the website, so a port counts only when the remote names one
  const observed = web && repo ? `${/^[^/]*:\d+\//.test(expected) ? web.host : web.hostname}/${repo}` : "unknown";
  if (observed !== expected) return `Expected repository '${expected}', got '${observed}'.`;
}

function parsePr(data: Record<string, unknown>, opts: ProviderOptions, expected: string): PrObservation {
  const github = opts.provider === "github";
  const headRefOid = github ? field(data.headRefOid) : field(data.sha) ?? field(object(data.diff_refs ?? {}).head_sha);
  const target = field(github ? data.baseRefName : data.target_branch);
  const mismatch = opts.expectedTargetBranch !== undefined && target !== opts.expectedTargetBranch
    ? `Expected target branch '${opts.expectedTargetBranch}', got '${target ?? "unknown"}'.`
    : repositoryMismatch(opts.expectedRepo, field(github ? data.url : data.web_url));
  if (mismatch) return { state: "target_mismatch", headRefOid, mergeCommitSha: null, detail: mismatch };
  if (!headRefOid) throw new Error("Provider omitted the PR head SHA.");
  if (headRefOid !== expected) {
    return { state: "head_mismatch", headRefOid, mergeCommitSha: null, detail: `Expected ${expected}, got ${headRefOid}.` };
  }
  const state = field(data.state)?.toLowerCase();
  if (state === "merged") {
    const mergeCommitSha = github ? field(object(data.mergeCommit ?? {}).oid)
      : field(data.merge_commit_sha) ?? field(data.squash_commit_sha);
    if (!github && !mergeCommitSha) {
      // A GitLab fast-forward has no merge commit. Require independent ancestry proof.
      const { workDir, remote, runCmd } = opts;
      const baseRef = opts.baseRef ?? (target && resolveDeliveryBase(workDir, target, "mode_b_pr", { remote, runCmd }).baseSha);
      if (baseRef && checkCandidateAlreadyMerged({ rootDir: workDir, candidateSha: expected, baseRef, runCmd })) {
        return { state, headRefOid, mergeCommitSha: expected, headSha: expected, mergedSha: expected };
      }
    }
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
    if (opts.expectedProvider && opts.expectedProvider !== opts.provider) {
      return { state: "target_mismatch", headRefOid: null, mergeCommitSha: null, detail: `Expected provider '${opts.expectedProvider}', got '${opts.provider}'.` };
    }
    const cmd = opts.provider === "github"
      ? ["gh", "pr", "view", opts.prId, "--json", "state,headRefOid,baseRefName,mergeCommit,mergedAt,url"]
      : ["glab", "mr", "view", opts.prId, "--output", "json"];
    cmd.push(...repositoryArgs(opts.provider, opts.expectedRepo));
    return parsePr(object(JSON.parse(checked(opts.workDir, cmd, opts.runCmd))), opts, opts.expectedHeadSha);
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
  /** Pull requests this delivery gave up, for example with `sdd goal reopen`. Never reused, whatever their state. */
  supersededPrIds?: string[];
}

interface Publication {
  prRepo: string;
  prId: string;
  prUrl: string;
  prHeadSha: string;
  reusedExisting: boolean;
}

/** The open PR of this branch, if any. A closed or merged one is history. An empty list is distinct from a failed lookup. */
function existingPr(opts: PublicationOptions & { expectedRepo: string }): Publication | null {
  const { branchName, baseBranch, provider, candidateSha } = opts;
  const github = provider === "github";
  const cmd = github
    ? ["gh", "pr", "list", "--head", branchName, "--base", baseBranch, "--state", "open",
        "--json", "number,url,state,headRefOid,baseRefName,mergeCommit,isCrossRepository"]
    : ["glab", "mr", "list", "--source-branch", branchName, "--target-branch", baseBranch, "--output", "json"]; // Lists open ones; it has no --state
  cmd.push(...repositoryArgs(opts.provider, opts.expectedRepo));
  const rows: unknown = JSON.parse(checked(opts.workDir, cmd, opts.runCmd));
  if (!Array.isArray(rows)) throw new Error("Expected a PR list from the provider.");
  for (const row of rows) {
    const data = object(row);
    if (data.isCrossRepository || (data.source_project_id && data.source_project_id !== data.target_project_id)) continue;
    const prId = String((github ? data.number : data.iid) ?? "");
    if (["closed", "merged"].includes(field(data.state)?.toLowerCase() ?? "") || opts.supersededPrIds?.includes(prId)) continue;
    const observed = parsePr(data, opts, candidateSha);
    if (observed.state !== "open") throw new Error(observed.detail ?? `Unexpected PR state: ${observed.state}`);
    const prUrl = field(github ? data.url : data.web_url);
    if (!/^\d+$/.test(prId) || !prUrl) throw new Error("Provider omitted the PR number or URL.");
    return { prRepo: opts.expectedRepo, prId, prUrl, prHeadSha: candidateSha, reusedExisting: true };
  }
  return null;
}

export function publishFrozenCandidatePr(opts: PublicationOptions): Publication {
  const { workDir, branchName, candidateSha, provider, baseBranch, title, body, remote = "origin", runCmd } = opts;
  const before = cleanHead(workDir, branchName, runCmd);
  if (before.headSha !== candidateSha) throw new Error("HEAD does not match the frozen candidate.");
  const run = (...args: string[]) => checked(workDir, args, runCmd);
  if (opts.expectedProvider && opts.expectedProvider !== provider) throw new Error("PR provider changed.");
  if (opts.expectedTargetBranch !== undefined && opts.expectedTargetBranch !== baseBranch) throw new Error("PR target branch changed.");
  const approvedRepository = (expected = opts.expectedRepo) => {
    const actual = resolveEffectiveRemoteIdentity(workDir, remote, runCmd);
    if (expected !== undefined && expected !== actual) {
      throw new Error(`PR remote repository changed: expected '${expected}', got '${actual}'.`);
    }
    return actual;
  };
  const prRepo = approvedRepository();
  const destination = { ...opts, expectedRepo: prRepo };
  try {
    const existing = existingPr(destination);
    if (existing) return existing;

    const ref = `refs/heads/${branchName}`;
    const remoteHead = run("git", "ls-remote", "--heads", remote, ref).split(/\s+/)[0];
    if (remoteHead !== candidateSha) {
      approvedRepository(prRepo); // Again: the provider calls above leave time to change the remote
      run("git", "push", remote, `${candidateSha}:${ref}`);
    }
    const output = provider === "github"
      ? run("gh", "pr", "create", "--base", baseBranch, "--head", branchName, "--title", title, "--body", body, ...repositoryArgs(provider, prRepo))
      : run("glab", "mr", "create", "--source-branch", branchName, "--target-branch", baseBranch,
          "--title", title, "--description", body, "--yes", ...repositoryArgs(provider, prRepo));
    const match = output.match(/https?:\/\/[^\s]+\/(?:pull|merge_requests)\/(\d+)\b/);
    if (!match) throw new Error("Provider did not return a PR URL. Reconcile publication on resume.");
    const [prUrl, prId] = match;
    const mismatch = repositoryMismatch(prRepo, prUrl);
    if (mismatch) throw new Error(mismatch);
    const observed = observePublishedPr({ ...destination, prId, expectedHeadSha: candidateSha });
    if (observed.state !== "open" && observed.state !== "merged") {
      throw new Error(observed.detail ?? `Unexpected PR state after publication: ${observed.state}`);
    }
    return { prRepo, prId, prUrl, prHeadSha: candidateSha, reusedExisting: false };
  } finally {
    const after = cleanHead(workDir, branchName, runCmd);
    if (before.headSha !== after.headSha || before.treeSha !== after.treeSha) {
      throw new Error("Publication changed the frozen candidate.");
    }
  }
}
