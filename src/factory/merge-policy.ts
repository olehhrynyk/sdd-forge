import fs from "node:fs";
import path from "node:path";
import { evaluateProtectedChangePolicy, isAutonomousActor, type ProtectedChangePolicy, whyApprovalDoesNotCount } from "../guardrails.ts";
import { readYamlFile } from "../loader.ts";
import { runCommand } from "../run-command.ts";
import type { LoadedProject, PullRequestRecord, SddContext } from "../types.ts";
import { listHeldUserFiles } from "./user-changes.ts";
import { folderOfBranch, initiativeBranch, projectOnBranch } from "./worktree.ts";

/** Which change an approval is for, and whether a change may be merged (`src/guardrails.ts`). Every way to merge asks here. */

const refExists = (rootDir: string, ref: string): boolean => runCommand(["git", "rev-parse", "-q", "--verify", `${ref}^{commit}`], { cwd: rootDir }).exitCode === 0;
const branchExists = (rootDir: string, branch: string): boolean => refExists(rootDir, `refs/heads/${branch}`);

export interface CandidateOptions {
  /** What it will be merged into, when that is known. */
  baseBranch?: string;
  /** Where the person started the run. */
  callerRootDir?: string;
  /** Uncommitted settings of the person that the run uses and does not commit. Project-relative. */
  localSettings?: readonly string[];
}

/** What the change of an initiative will be merged into. Without such a branch, where it began. */
export function baseOf(rootDir: string, { config, context }: Pick<LoadedProject, "config" | "context">, known?: string): string {
  const named = known ?? context.pull_request?.base_branch;
  if (named) return named;
  const configured = config.factory?.vcs?.base_branch ?? "main";
  return branchExists(rootDir, configured) ? configured : (context.initiative.base_commit ?? "HEAD");
}

/** Looks at the change in `rootDir` as it is now, committed or not. */
export function policyOfFolder(rootDir: string, project: Pick<LoadedProject, "config" | "context">, opts: CandidateOptions = {}): ProtectedChangePolicy {
  return evaluateProtectedChangePolicy(rootDir, {
    baseRef: baseOf(rootDir, project, opts.baseBranch),
    callerRootDir: opts.callerRootDir,
    exclude: listHeldUserFiles(rootDir),
    excludeInProject: opts.localSettings,
  });
}

/** Looks at a branch as it would be merged. */
const policyOfBranch = (rootDir: string, branch: string, baseBranch: string): ProtectedChangePolicy =>
  evaluateProtectedChangePolicy(rootDir, { baseRef: baseBranch, candidate: `refs/heads/${branch}`, callerRootDir: rootDir });

/**
 * The change that somebody approves at Gate 6. A person approves in their own checkout, while the change is on a branch of its
 * own, mostly in another folder.
 */
export function policyOfInitiative(rootDir: string, project: LoadedProject): ProtectedChangePolicy {
  const pr = project.context.pull_request;
  if (pr?.branch && branchExists(rootDir, pr.branch)) return policyOfBranch(rootDir, pr.branch, pr.base_branch);
  const branch = initiativeBranch(project.config, project.context.initiative.id);
  const folder = branchExists(rootDir, branch) && folderOfBranch(rootDir, branch) ? projectOnBranch(rootDir, branch) : undefined;
  return policyOfFolder(folder ?? rootDir, project, { callerRootDir: rootDir });
}

/** For the record of an approval: what exactly was approved. */
export function approvedChange(policy: ProtectedChangePolicy): { head_sha: string | null; change_sha: string | null } {
  return { head_sha: policy.headSha, change_sha: policy.changeSha };
}

/** For an approval that is written on a pull request. Empty when it cannot be told. */
export function approvedChangeOfPr(rootDir: string, pr: PullRequestRecord): { head_sha?: string; change_sha?: string } {
  const { headSha, changeSha } = policyOfBranch(rootDir, pr.branch, pr.base_branch);
  return headSha && changeSha ? { head_sha: headSha, change_sha: changeSha } : {};
}

/** The state of the initiative of a pull request, here and in the folder where it is being worked on. */
function contextsOf(rootDir: string, pr: PullRequestRecord): SddContext[] {
  const folders = [rootDir, projectOnBranch(rootDir, pr.branch)].filter((dir) => dir !== undefined);
  const found = folders.flatMap((dir) => [`.sdd/initiatives/${pr.initiative_id}/context.yaml`, ".sdd/context.yaml"].map((file) => path.join(dir, file)));
  return found
    .filter((file) => fs.existsSync(file))
    .map((file) => readYamlFile<SddContext>(file))
    .filter((context) => context?.initiative?.id === pr.initiative_id);
}

/**
 * Why this pull request must not be merged, or null. For a change to protected files, a person has to have approved Gate 6 for
 * exactly what is on the branch now.
 */
export function whyNotMerge(rootDir: string, pr: PullRequestRecord): string | null {
  const isGit = runCommand(["git", "rev-parse", "--is-inside-work-tree"], { cwd: rootDir }).exitCode === 0;
  const policy = isGit ? policyOfBranch(rootDir, pr.branch, pr.base_branch) : evaluateProtectedChangePolicy(rootDir);
  if (!policy.protected) return null;
  let gates: SddContext["gates"][string][];
  try {
    gates = contextsOf(rootDir, pr).flatMap((context) => (context.gates?.gate_6_promote ? [context.gates.gate_6_promote] : []));
  } catch (err) {
    return `${pr.id} was not merged: the state of '${pr.initiative_id}' cannot be read, so nobody knows whether a person approved it (${err instanceof Error ? err.message : String(err)}).`;
  }
  const onRequest = (pr.approvals ?? [])
    .filter((a) => a.gate_id === "gate_6_promote" && !isAutonomousActor(a.actor))
    .map((a) => ({ mode: "human" as const, status: "approved", head_sha: a.head_sha, change_sha: a.change_sha, approvers: [{ role: "approver", actor: a.actor, status: "approved" }] }));
  const isRejected = gates.some((gate) => gate.status === "rejected");
  const problems = [...gates, ...onRequest].map((gate) => whyApprovalDoesNotCount(gate, policy));
  if (!isRejected && problems.includes(null)) return null;
  const isAsked = [...gates, ...onRequest].findIndex((gate) => gate.status !== "pending"); // Says more than "nobody has approved it yet"
  const why = isRejected ? "a person rejected it" : (problems[Math.max(0, isAsked)] ?? "nobody has approved it yet");
  return `${pr.id} was not merged. This is ${policy.reasons.join("; and ")}, so a person has to approve gate_6_promote for exactly what is on '${pr.branch}' now, and ${why}.`;
}
