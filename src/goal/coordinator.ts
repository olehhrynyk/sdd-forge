import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveWorktreesDir } from "../factory/concurrency.ts";
import { readLockfileHashes } from "../factory/lockfiles.ts";
import { needsChange, RunError, type ProblemCode } from "../factory/problems.ts";
import { ResourceGovernor } from "../factory/resource-governor.ts";
import { matchesAllowedOutputPath } from "../factory/scope-guard.ts";
import { persistContext } from "../factory/state-machine.ts";
import { quarantineAndResetCoordinatorWorktree } from "../factory/user-changes.ts";
import type { MockWorkerHandler } from "../factory/drivers/index.ts";
import type { WorkerDriver } from "../factory/types.ts";
import { initInitiative, loadProject } from "../loader.ts";
import type { RoleFlag } from "../models.ts";
import { runCommand } from "../run-command.ts";
import type { FactoryDriverId, FactoryPresetId, LoadedProject } from "../types.ts";
import {
  approveExecutionPlan,
  PLAN_GATE_ID,
  readArchitectDrafts,
  runArchitectPlanner,
  type ArchitectResult,
  type PromotedPlan,
} from "./architect.ts";
import {
  attemptMergeOnlyBaseRefresh,
  checkCandidateAlreadyMerged,
  observePublishedPr,
  probeRefreshMergeTree,
  publishFrozenCandidatePr,
  reconcileRefreshedHead,
  resolveDeliveryBase,
  resolveRemoteRepository,
  type DeliveryCommandRunner,
} from "./delivery.ts";
import {
  type DirectFixEngineOptions,
  groupOversizeApproval,
  installWorktreeLocalExcludes,
  runManagedDirectFixGroup,
} from "./engines/direct-fix.ts";
import { commitLocalCheckpoint, type FactoryEngineRunResult, freezeCleanCandidate, runManagedFactoryEngine } from "./engines/factory.ts";
import { artifactEdgeKey, computeGroupHash, type EffectiveOutcomes, loadExecutionPlan, topologicalSortGroups } from "./plan.ts";
import { canonicalJson, loadGoalBundle, loadGoalSpecOnly, normalizeSafeRepoRelPath, resolveConfinedNoSymlink, resolveGoalDir, sha256Text } from "./spec.ts";
import { activeRepairOf, activeRepairToJson, artifactDigestsOf, artifactDigestsToJson, DEFAULT_GROUP_ID, GoalStore, refreshIntentOf, refreshIntentToJson } from "./store.ts";
import type {
  GoalActiveRepair,
  GoalApprovalRecord,
  GoalDeliveryMode,
  GoalGroupRecord,
  GoalGroupSpec,
  GoalOssProposal,
  GoalRunRecord,
  GoalStatus,
  LoadedGoalBundle,
  OutcomeProofRecord,
  PlanApprovalRecord,
  VerificationPlan,
} from "./types.ts";
import { verifyCandidateOutcomes } from "./verification.ts";

export const OSS_GATE_ID = "gate_oss_adoption";
export const OPEN_PR_GATE_ID = "gate_open_pr";

export interface RunGoalOptions {
  rootDir: string;
  goalId: string;
  driverId?: FactoryDriverId;
  roleDrivers?: Record<string, FactoryDriverId>;
  roleDriverInstances?: Record<string, WorkerDriver>;
  mockHandler?: MockWorkerHandler;
  preset?: FactoryPresetId;
  model?: RoleFlag;
  effort?: RoleFlag;
  maxCostUsd?: number;
  maxWallMs?: number;
  maxBaseRefreshes?: number;
  /** `--max-parallel`: wins over `policy.max_parallel_groups`. Not read yet: groups are still built one after another. */
  maxParallelGroups?: number;
  allowSameVendorReview?: boolean;
  noProofCache?: boolean;
  /**
   * When true (default), requires explicit SQLite human approval on candidateSha to reach HANDED_OFF. False skips only that
   * local sign-off: a pull request always needs `gate_open_pr`.
   */
  requireHumanHandoff?: boolean;
  /** Optional delivery override (must match approved plan.delivery_mode when plan.yaml is present). */
  deliveryMode?: GoalDeliveryMode;
  deliveryProvider?: "github" | "gitlab";
  remote?: string;
  fetchRemote?: boolean;
  deliveryRunCmd?: DeliveryCommandRunner;
  governor?: ResourceGovernor;
  now?: () => Date;
  onEvent?: (msg: string) => void;
}

export interface PlanGoalWithArchitectOptions {
  rootDir: string;
  goalId: string;
  driverId?: FactoryDriverId;
  driver?: WorkerDriver;
  roleDrivers?: Record<string, FactoryDriverId>;
  mockHandler?: MockWorkerHandler;
  preset?: FactoryPresetId;
  model?: RoleFlag;
  effort?: RoleFlag;
  maxCostUsd?: number;
  deliveryMode?: GoalDeliveryMode;
  deliveryProvider?: "github" | "gitlab";
  remote?: string;
  fetchRemote?: boolean;
  deliveryRunCmd?: DeliveryCommandRunner;
  now?: () => Date;
  onEvent?: (msg: string) => void;
}

export interface GoalCoordinatorResult {
  run: GoalRunRecord;
  proofs: OutcomeProofRecord[];
  approvals: GoalApprovalRecord[];
  planApprovals?: PlanApprovalRecord[];
  groups?: GoalGroupRecord[];
  abandonedPaidEffects: number;
  quarantinedPatchPath?: string;
}

function runGit(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const proc = runCommand(["git", ...args], { cwd });
  return {
    ok: proc.exitCode === 0,
    stdout: new TextDecoder().decode(proc.stdout).trim(),
    stderr: new TextDecoder().decode(proc.stderr).trim(),
  };
}

/**
 * Only whether the goal is there. What its files say counts once the owner lock is held, but a mistyped id must not leave a
 * state folder behind.
 */
export function assertGoalExists(rootDir: string, goalId: string): void {
  const specPath = path.join(resolveGoalDir(rootDir, goalId), "goal.yaml");
  if (!fs.lstatSync(specPath, { throwIfNoEntry: false })) {
    throw new RunError("settings", `Goal '${goalId}' not found at ${specPath}. Run 'sdd goal init --id ${goalId}' first.`);
  }
}

/** The digest of an artifact of which nothing can be found in the commit. */
const MISSING_ARTIFACT = sha256Text("missing");

/**
 * SHA-256 of what an artifact is in a commit. A `ref` that is a file or folder of the project is identified by its git
 * object. Any other `ref` is a name for what the group made, so it stands for the files in the group's `outputPaths`.
 */
export function computeArtifactDigestAtCommit(workDir: string, commitSha: string, ref: string, outputPaths: string[] = []): string {
  const commit = runGit(["rev-parse", "--verify", "--quiet", `${commitSha}^{commit}`], workDir);
  if (!commit.ok) throw new RunError("environment", `Cannot read the artifact '${ref}': commit ${commitSha} does not exist.`);
  let relPath: string | null = null;
  try {
    relPath = normalizeSafeRepoRelPath(ref, "artifact");
  } catch {
    // A name, not a path
  }
  // `./` because the project can be a folder of the repository
  const object = relPath === null ? null : runGit(["rev-parse", "--verify", "--quiet", `${commit.stdout}:./${relPath}`], workDir);
  if (object?.ok) return sha256Text(`git-obj:${object.stdout}`);

  const listed = runGit(["ls-tree", "-r", "-z", commit.stdout], workDir);
  if (!listed.ok) throw new RunError("environment", `Cannot read the artifact '${ref}' at ${commitSha}: ${listed.stderr}`);
  const made = listed.stdout.split("\0").filter((entry) => {
    const file = entry.slice(entry.indexOf("\t") + 1);
    return file && !file.startsWith(".sdd/") && matchesAllowedOutputPath(file, outputPaths); // Records of the runs are no artifact
  });
  return made.length > 0 ? sha256Text(`git-tree:${canonicalJson(made)}`) : MISSING_ARTIFACT;
}

function resolveDefaultBaseBranch(rootDir: string, preferred?: string): string {
  return preferred || runGit(["branch", "--show-current"], rootDir).stdout || "main";
}

function resolveBaseForDelivery(
  rootDir: string,
  baseBranch: string,
  deliveryMode: GoalDeliveryMode,
  opts?: { remote?: string; fetchRemote?: boolean; runCmd?: DeliveryCommandRunner },
): { baseBranch: string; baseRef: string; baseSha: string } {
  try {
    return resolveDeliveryBase(rootDir, baseBranch, deliveryMode, {
      remote: opts?.remote,
      fetchRemote: opts?.fetchRemote,
      runCmd: opts?.runCmd,
    });
  } catch (err) {
    throw new RunError("environment", err instanceof Error ? err.message : String(err));
  }
}

/**
 * Validates that `workDir` is a git worktree belonging to the exact same repository as `rootDir`
 * and is checked out on `expectedBranch`, BEFORE any destructive recovery or reset runs.
 */
function assertOwnedGoalWorktree(
  rootDir: string,
  workDir: string,
  expectedBranch: string,
): void {
  if (!fs.existsSync(workDir)) {
    throw new RunError("environment", `Goal worktree directory does not exist: ${workDir}`);
  }
  const rootCommon = runGit(["rev-parse", "--git-common-dir"], rootDir);
  const wtCommon = runGit(["rev-parse", "--git-common-dir"], workDir);
  if (!rootCommon.ok || !wtCommon.ok) {
    throw new RunError("environment", `Cannot verify git repository ownership for goal worktree '${workDir}'.`);
  }
  const realRootCommon = fs.realpathSync(path.resolve(rootDir, rootCommon.stdout));
  const realWtCommon = fs.realpathSync(path.resolve(workDir, wtCommon.stdout));
  if (realRootCommon !== realWtCommon) {
    throw new RunError(
      "environment",
      `Refused operation on '${workDir}': worktree belongs to a different git repository than '${rootDir}'.`,
    );
  }
  const branch = runGit(["branch", "--show-current"], workDir);
  if (!branch.ok || branch.stdout !== expectedBranch) {
    throw new RunError(
      "environment",
      `Goal worktree branch mismatch: expected '${expectedBranch}', found '${branch.stdout || "(detached)"}'.`,
    );
  }
}

/**
 * Reconciles live repo ownership, branch identity, cleanliness, base ancestry (`merge-base --is-ancestor`),
 * HEAD SHA, and tree SHA in the coordinator worktree (Finding #1).
 */
function inspectGoalBranch(
  rootDir: string,
  workDir: string,
  expectedBranch: string,
  requiredBaseSha?: string,
): { headSha: string; treeSha: string } {
  assertOwnedGoalWorktree(rootDir, workDir, expectedBranch);
  const frozen = freezeCleanCandidate(workDir);
  if (requiredBaseSha) {
    const anc = runGit(["merge-base", "--is-ancestor", requiredBaseSha, frozen.candidateSha], workDir);
    if (!anc.ok) {
      throw new RunError(
        "merge-refused",
        `Goal branch '${expectedBranch}' (${frozen.candidateSha.slice(0, 8)}) does not incorporate base commit ${requiredBaseSha.slice(0, 8)}. Refresh and re-verify before handoff.`,
      );
    }
  }
  return { headSha: frozen.candidateSha, treeSha: frozen.candidateTreeSha };
}

/**
 * The worktree in which a branch is checked out already. A run that ended right after it made the worktree did not get to
 * save where that is. Only one that has the name we give them counts, because a person can check the branch out as well.
 */
function findUnsavedWorktree(rootDir: string, branchName: string, ourPrefix: string): string | null {
  runGit(["worktree", "prune"], rootDir); // Git keeps a branch reserved for a folder that is gone
  for (const entry of runGit(["worktree", "list", "--porcelain"], rootDir).stdout.split(/\n\n/)) {
    const lines = entry.split("\n");
    const dir = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
    if (!dir || !lines.includes(`branch refs/heads/${branchName}`) || !fs.existsSync(dir)) continue;
    const worktrees = resolveWorktreesDir();
    const ours = fs.existsSync(worktrees) && path.dirname(fs.realpathSync(dir)) === fs.realpathSync(worktrees) && path.basename(dir).startsWith(ourPrefix);
    if (ours) return dir;
  }
  return null;
}

function ensureGoalWorktree(opts: {
  rootDir: string;
  goalId: string;
  baseSha: string;
  existingWorktreeDir?: string | null;
  existingBranchName?: string | null;
  governor: ResourceGovernor;
}): { worktreeDir: string; branchName: string; workDir: string } {
  const topRes = runGit(["rev-parse", "--show-toplevel"], opts.rootDir);
  if (!topRes.ok || !topRes.stdout) {
    throw new RunError("environment", `Goal execution requires a git repository with at least one commit (${opts.rootDir}).`);
  }
  const relSubdir = path.relative(fs.realpathSync(topRes.stdout), fs.realpathSync(opts.rootDir));

  const toWorkDir = (wtRoot: string): string => {
    if (relSubdir && !relSubdir.startsWith("..") && !path.isAbsolute(relSubdir)) {
      const sub = resolveConfinedNoSymlink(wtRoot, relSubdir, "goal worktree subdir");
      fs.mkdirSync(sub, { recursive: true });
      return sub;
    }
    return fs.realpathSync(wtRoot);
  };

  if (opts.existingWorktreeDir && opts.existingBranchName && fs.existsSync(opts.existingWorktreeDir)) {
    assertOwnedGoalWorktree(opts.rootDir, opts.existingWorktreeDir, opts.existingBranchName);
    const anc = runGit(["merge-base", "--is-ancestor", opts.baseSha, "HEAD"], opts.existingWorktreeDir);
    if (!anc.ok) {
      throw new RunError(
        "merge-refused",
        `Existing goal worktree branch '${opts.existingBranchName}' does not incorporate base commit ${opts.baseSha.slice(0, 8)}.`,
      );
    }
    return {
      worktreeDir: opts.existingWorktreeDir,
      branchName: opts.existingBranchName,
      workDir: toWorkDir(opts.existingWorktreeDir),
    };
  }

  opts.governor.assertDiskHeadroom(opts.rootDir);
  const safeId = opts.goalId.replace(/[^a-z0-9._-]+/gi, "-");
  const branchName = opts.existingBranchName || `goal/${safeId}`;
  const worktreeDir = path.join(resolveWorktreesDir(), `goal-${safeId}-${crypto.randomBytes(3).toString("hex")}`);

  const branchExists = runGit(["rev-parse", "--verify", `refs/heads/${branchName}`], opts.rootDir).ok;
  if (branchExists) {
    const anc = runGit(["merge-base", "--is-ancestor", opts.baseSha, `refs/heads/${branchName}`], opts.rootDir);
    if (!anc.ok) {
      throw new RunError(
        "merge-refused",
        `Refusing to reuse existing goal branch '${branchName}': it does not incorporate base commit ${opts.baseSha.slice(0, 8)}.`,
      );
    }
    const unsaved = findUnsavedWorktree(opts.rootDir, branchName, `goal-${safeId}-`);
    if (unsaved) {
      assertOwnedGoalWorktree(opts.rootDir, unsaved, branchName);
      return { worktreeDir: unsaved, branchName, workDir: toWorkDir(unsaved) };
    }
  }
  const addArgs = branchExists
    ? ["worktree", "add", worktreeDir, branchName]
    : ["worktree", "add", "-b", branchName, worktreeDir, opts.baseSha];
  const add = runGit(addArgs, opts.rootDir);
  if (!add.ok) {
    throw new RunError("environment", `Failed to create goal worktree '${worktreeDir}': ${add.stderr}`);
  }

  return { worktreeDir, branchName, workDir: toWorkDir(worktreeDir) };
}

/** Only what the person listed. Undefined: they approved the packages and did not restrict the files. */
function approvedManifestFiles(notes: string | null): string[] | undefined {
  if (!notes) return undefined;
  try {
    const parsed = JSON.parse(notes) as { allowedManifestFiles?: unknown } | null;
    const files = Array.isArray(parsed?.allowedManifestFiles) ? parsed.allowedManifestFiles : [];
    const named = files.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
    return named.length > 0 ? named : undefined;
  } catch {
    return undefined; // Plain text
  }
}

/** The lockfiles whose exact content the person approved. Undefined: none, as in every approval from before version 5. */
function approvedLockfileHashesOf({ bindingJson }: PlanApprovalRecord): Record<string, string> | undefined {
  if (!bindingJson) return undefined;
  try {
    const hashes = (JSON.parse(bindingJson) as { approvedLockfileHashes?: Record<string, string> } | null)?.approvedLockfileHashes;
    return hashes && readLockfileHashes(Object.entries(hashes));
  } catch (err) {
    throw new RunError("environment", `The approval of ${OSS_GATE_ID} in the goal's database cannot be read: ${messageOf(err)}`);
  }
}

/** What the edits of a planned goal may do to manifests and lockfiles: exactly the approved packages, or without an approval nothing. */
function dependencyGuardFor(proposals: GoalOssProposal[], approval: PlanApprovalRecord | null): NonNullable<DirectFixEngineOptions["dependencyGuard"]> {
  if (!approval) return { allowDependencyChanges: false, approvedProposals: [] };
  return {
    allowDependencyChanges: false,
    approvedProposals: proposals.map(({ package: packageName, version, ecosystem }) => ({ packageName, version, ecosystem })),
    allowedManifestFiles: approvedManifestFiles(approval.notes),
    approvedLockfileHashes: approvedLockfileHashesOf(approval),
  };
}

// --- Where a pull request goes --------------------------------------------------------------------------------------

type DeliveryProvider = "github" | "gitlab";

interface DeliveryDestination {
  provider: DeliveryProvider;
  remote: string;
  repository: string;
  targetBranch: string;
}

interface DestinationChoice {
  deliveryProvider?: DeliveryProvider;
  remote?: string;
  deliveryRunCmd?: DeliveryCommandRunner;
}

/** What `gate_open_pr` approves besides the candidate. Another repository, branch, remote or provider needs another approval. */
const destinationBinding = ({ provider, repository, targetBranch, remote }: DeliveryDestination): string => canonicalJson({ provider, repository, targetBranch, remote });
const describeDestination = (d: DeliveryDestination): string => `branch '${d.targetBranch}' of '${d.repository}' (${d.provider}, remote '${d.remote}')`;

/** A goal keeps the destination it has: a different `--provider` or `--remote` on a resume would act on another repository. */
function refuseOtherDestination(run: GoalRunRecord | null, choice: DestinationChoice & { deliveryMode?: GoalDeliveryMode }): void {
  if (!run) return;
  const refuse = (flag: string, asked: string, saved: string): never => {
    throw new RunError("settings", `${flag} '${asked}' conflicts with '${saved}', where goal '${run.goalId}' delivers. To choose another destination: sdd goal reopen ${run.goalId} ${flag} ${asked}`);
  };
  if (choice.deliveryProvider && run.prProvider && choice.deliveryProvider !== run.prProvider) refuse("--provider", choice.deliveryProvider, run.prProvider);
  if (choice.remote && run.prRemote && choice.remote !== run.prRemote) refuse("--remote", choice.remote, run.prRemote);
  if (isDelivering(run) && choice.deliveryMode && choice.deliveryMode !== run.deliveryMode) {
    throw new RunError("settings", `Delivery mode '${choice.deliveryMode}' conflicts with '${run.deliveryMode}': goal '${run.goalId}' is being delivered (${run.deliveryPhase}).`);
  }
}

const isDelivering = (run: GoalRunRecord): boolean => (run.deliveryPhase ?? "none") !== "none";

/** What was saved for the run wins; then what was asked for; then the project's settings. */
function resolveDestination(
  rootDir: string,
  run: Pick<GoalRunRecord, "prProvider" | "prRemote"> | null,
  targetBranch: string,
  configuredProvider: string | undefined,
  choice: DestinationChoice,
): DeliveryDestination {
  const provider = run?.prProvider ?? choice.deliveryProvider ?? configuredProvider;
  const remote = run?.prRemote ?? choice.remote ?? "origin";
  try {
    return { provider: provider === "gitlab" ? "gitlab" : "github", remote, repository: resolveRemoteRepository(rootDir, remote, choice.deliveryRunCmd), targetBranch };
  } catch (err) {
    throw new RunError("environment", messageOf(err));
  }
}

/** The approval that lets this candidate leave. For a pull request it also has to be about this destination. */
const handoffApproval = (store: GoalStore, run: GoalRunRecord, candidateSha: string, destination: DeliveryDestination | null): GoalApprovalRecord | null =>
  store.hasCurrentApproval({
    goalId: run.goalId,
    runId: run.runId,
    gateId: destination ? OPEN_PR_GATE_ID : "gate_6_promote",
    candidateSha,
    planRevision: run.planRevision,
    specSha: run.specSha,
    verificationPlanSha: run.verificationPlanSha,
    executionPlanSha: run.executionPlanSha ?? null,
    verifiedBaseSha: run.baseSha,
    ...(destination ? { bindingJson: destinationBinding(destination) } : {}),
  });

/** Pull requests this run gave up. Something unreadable is an error: one of them could be taken for the new one. */
function supersededPrIdsOf(run: Pick<GoalRunRecord, "supersededPrIdsJson">): string[] {
  if (!run.supersededPrIdsJson) return [];
  let ids: unknown;
  try {
    ids = JSON.parse(run.supersededPrIdsJson);
  } catch {
    // Reported below
  }
  if (Array.isArray(ids) && ids.every((id): id is string => typeof id === "string")) return ids;
  throw new RunError("environment", `The superseded pull requests in the goal's database cannot be read: ${run.supersededPrIdsJson.slice(0, 200)}`);
}

/** The tip of the target branch of `repository` when it contains the candidate, whatever the provider says about the pull request. */
function targetWithCandidate(rootDir: string, run: GoalRunRecord, repository: string | null | undefined, opts: { fetchRemote?: boolean; deliveryRunCmd?: DeliveryCommandRunner }): string | null {
  if (!run.candidateSha) return null;
  const remote = run.prRemote ?? "origin";
  let baseSha: string;
  try {
    if (resolveRemoteRepository(rootDir, remote, opts.deliveryRunCmd) !== repository) return null;
    ({ baseSha } = resolveDeliveryBase(rootDir, run.baseBranch, "mode_b_pr", { remote, fetchRemote: opts.fetchRemote, runCmd: opts.deliveryRunCmd }));
  } catch {
    return null; // The provider's answer is what is left to go by
  }
  return checkCandidateAlreadyMerged({ rootDir, candidateSha: run.candidateSha, baseRef: baseSha }) ? baseSha : null;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// --- Planning -------------------------------------------------------------------------------------------------------

/**
 * Runs the Phase 2A draft-only Architect planner under the coordinator's exclusive owner lock.
 * Drafts live under `<stateDir>/drafts/` and never mutate `.sdd/goals/<id>/` until `approveGoalPlan`.
 */
export async function planGoalWithArchitect(opts: PlanGoalWithArchitectOptions): Promise<ArchitectResult> {
  const now = opts.now ?? (() => new Date());
  const rootDir = path.resolve(opts.rootDir);
  const project = loadProject(rootDir);
  const store = new GoalStore(rootDir, project.config.project.id, opts.goalId, now);
  const lock = store.acquireOwnerLock();
  try {
    const base = loadGoalSpecOnly(rootDir, opts.goalId);
    const existing = store.getRun(base.spec.id);
    if (existing && isDelivering(existing)) {
      throw new RunError(
        "settings",
        `Goal '${base.spec.id}' is in delivery phase '${existing.deliveryPhase}' and cannot be replanned.`,
      );
    }
    refuseOtherDestination(existing, opts);
    if (existing) {
      store.reconcileInterruptedPaidEffects(existing.runId);
    }
    const deliveryMode: GoalDeliveryMode = opts.deliveryMode ?? existing?.deliveryMode ?? "local_handoff";
    const baseBranch = resolveDefaultBaseBranch(
      rootDir,
      existing?.baseBranch ?? base.spec.base_branch ?? project.config.factory?.vcs?.base_branch,
    );
    const destination = deliveryMode === "mode_b_pr" ? resolveDestination(rootDir, existing, baseBranch, project.config.factory?.vcs?.provider, opts) : null;
    const resolvedBase = resolveBaseForDelivery(rootDir, baseBranch, deliveryMode, {
      remote: destination?.remote,
      fetchRemote: opts.fetchRemote,
      runCmd: opts.deliveryRunCmd,
    });
    const planned = await runArchitectPlanner({
      rootDir,
      goalId: base.spec.id,
      store,
      baseSha: resolvedBase.baseSha,
      baseBranch: resolvedBase.baseBranch,
      deliveryMode,
      driverId: opts.driverId,
      driver: opts.driver,
      roleDrivers: opts.roleDrivers,
      mockHandler: opts.mockHandler,
      preset: opts.preset,
      model: opts.model,
      effort: opts.effort,
      maxCostUsd: opts.maxCostUsd,
      now,
      onEvent: opts.onEvent,
    });
    if (!destination) return planned;
    // The base came from this remote, so the pull request has to go there too
    return { ...planned, run: store.upsertRun({ ...planned.run, prProvider: destination.provider, prRemote: destination.remote, prRepo: destination.repository }) };
  } finally {
    lock.release();
    store.close();
  }
}

/**
 * Commits the approved checkers to the goal's branch. Doing it again after a crash or a refused commit does no harm. It
 * returns only when each of them is in HEAD with exactly the approved content: `git add` leaves out ignored files without
 * a word, and a hook or a filter can change what is committed.
 */
function installPlanCheckers(
  rootDir: string,
  store: GoalStore,
  goalId: string,
  governor: ResourceGovernor,
  checkers: Array<{ relPath: string; content: string }>,
): void {
  const run = store.getRun(goalId)!;
  const wt = ensureGoalWorktree({
    rootDir,
    goalId,
    baseSha: run.baseSha,
    existingWorktreeDir: run.worktreeDir,
    existingBranchName: run.branchName,
    governor,
  });
  store.upsertRun({ ...run, worktreeDir: wt.worktreeDir, branchName: wt.branchName });
  const clean = () => quarantineAndResetCoordinatorWorktree(wt.worktreeDir, (tag, content) => store.writeQuarantinePatch(tag, content), "plan-checkers");
  clean();
  const { candidateSha: before } = freezeCleanCandidate(wt.workDir);
  try {
    for (const { relPath } of checkers) {
      const ignored = runCommand(["git", "check-ignore", "--quiet", "--", `./${relPath}`], { cwd: wt.workDir });
      if (ignored.exitCode === 0) throw new RunError("settings", `Not approved: git ignores the new checker '${relPath}', so it would never be committed. Change .gitignore, or plan again with another path.`);
      if (ignored.exitCode !== 1) throw new RunError("environment", `Cannot tell whether git ignores '${relPath}': ${ignored.stderr.toString().trim()}`);
    }
    for (const { relPath, content } of checkers) {
      const dest = resolveConfinedNoSymlink(wt.workDir, relPath, "promoted checker");
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content, "utf8");
    }
    commitLocalCheckpoint(wt.workDir, "plan_checkers", `add ${checkers.length} approved checker(s)`);
    for (const { relPath, content } of checkers) {
      const entry = runGit(["ls-tree", "HEAD", "--", relPath], wt.workDir);
      const blob = runCommand(["git", "cat-file", "-p", `HEAD:./${relPath}`], { cwd: wt.workDir });
      if (!entry.ok || !/^100(?:644|755) blob /.test(entry.stdout) || blob.exitCode !== 0) {
        throw new RunError("check-failed", `Not approved: the checker '${relPath}' is missing from the commit on '${wt.branchName}'.`);
      }
      if (crypto.createHash("sha256").update(blob.stdout).digest("hex") !== sha256Text(content)) {
        throw new RunError("check-failed", `Not approved: the checker '${relPath}' was committed with other content than was approved. A commit hook or a git filter changes it.`);
      }
    }
  } catch (err) {
    clean();
    runGit(["reset", "--hard", before], wt.worktreeDir); // Our own commit, when it is not what was approved
    throw err;
  }
}

/**
 * Approves (`gate_plan`) the Architect's draft or, without one, the plan.yaml that a person wrote or edited. Its checks are
 * probed on `baseSha` and its new checkers are committed to the goal branch first, so a refused commit approves nothing.
 */
export async function approveGoalPlan(opts: {
  rootDir: string;
  goalId: string;
  actor: string;
  notes?: string;
  ackBaselinePass?: boolean;
  skipBaselineProbe?: boolean;
  requirePreserveExistingPins?: boolean;
  allowPinUpdate?: boolean;
  timeoutMs?: number;
  governor?: ResourceGovernor;
}): Promise<PromotedPlan> {
  const rootDir = path.resolve(opts.rootDir);
  const project = loadProject(rootDir);
  const store = new GoalStore(rootDir, project.config.project.id, opts.goalId);
  const lock = store.acquireOwnerLock();
  try {
    return await approveExecutionPlan({
      rootDir,
      goalId: opts.goalId,
      store,
      actor: opts.actor,
      notes: opts.notes,
      ackBaselinePass: opts.ackBaselinePass,
      skipBaselineProbe: opts.skipBaselineProbe,
      requirePreserveExistingPins: opts.requirePreserveExistingPins ?? true,
      allowPinUpdate: opts.allowPinUpdate,
      timeoutMs: opts.timeoutMs,
      installCheckers: (checkers) => installPlanCheckers(rootDir, store, opts.goalId, opts.governor ?? new ResourceGovernor(), checkers),
    });
  } finally {
    lock.release();
    store.close();
  }
}

// --- Running a goal -------------------------------------------------------------------------------------------------

type ReadyBundle = LoadedGoalBundle & { verificationPlan: VerificationPlan; verificationPlanSha: string };

interface GoalSession {
  opts: RunGoalOptions;
  now: () => Date;
  rootDir: string;
  project: LoadedProject;
  governor: ResourceGovernor;
  store: GoalStore;
}

function resultOf(
  store: GoalStore,
  run: GoalRunRecord,
  proofs: OutcomeProofRecord[],
  recovery: Pick<GoalCoordinatorResult, "abandonedPaidEffects" | "quarantinedPatchPath"> = { abandonedPaidEffects: 0 },
): GoalCoordinatorResult {
  return {
    run,
    proofs,
    approvals: store.listApprovals(run.goalId),
    planApprovals: store.listPlanApprovals(run.goalId),
    groups: store.listGroups(run.runId, run.planRevision),
    ...recovery,
  };
}

/** After the merge the proofs are about the merged tree, which is another one when the merge changed something. */
function provenOutcomes(store: GoalStore, run: GoalRunRecord): OutcomeProofRecord[] {
  const treeSha = run.postMergeTreeSha ?? run.candidateTreeSha;
  return treeSha && run.verificationPlanSha ? store.listProofsForTree(treeSha, run.verificationPlanSha) : [];
}

/**
 * The limit of the run. What a person asked for stays in force until they ask for something else. Without that, goal.yaml
 * may lower the limit of a run that has started, but not raise it unnoticed.
 */
function budgetOf(existing: GoalRunRecord | null, fromGoal: number | undefined, asked: number | undefined): { limitUsd: number | null; explicitBudgetCapUsd: number | null } {
  if (asked !== undefined && !(asked >= 0)) throw new RunError("settings", `The cost limit must be a number of US dollars, not '${asked}'.`);
  const explicitBudgetCapUsd = asked ?? existing?.explicitBudgetCapUsd ?? null;
  const known = [existing?.limitUsd, fromGoal].filter((usd): usd is number => typeof usd === "number");
  return { explicitBudgetCapUsd, limitUsd: explicitBudgetCapUsd ?? (known.length > 0 ? Math.min(...known) : null) };
}

/** Such a goal must not run as one without a plan, also when its plan.yaml is gone. */
const hasBeenPlanned = (store: GoalStore, run: GoalRunRecord): boolean =>
  Boolean(run.hasEverHadPlan || run.executionPlanSha) || store.listPlanApprovals(run.goalId).length > 0 || store.listGroups(run.runId).length > 0;

const WITH_CANDIDATE: ReadonlySet<GoalStatus> = new Set(["READY_FOR_VERIFICATION", "VERIFYING", "VERIFIED", "INCONCLUSIVE", "HANDED_OFF"]);

/** There is a finished candidate, so what is left is to verify and to deliver it. That costs nothing. */
const hasFinishedCandidate = (run: GoalRunRecord): boolean =>
  run.candidateSha !== null &&
  (run.verifiedBaseSha !== null ||
    WITH_CANDIDATE.has(run.status) ||
    (run.status === "WAITING_FOR_HUMAN" && run.problemCode === "other" && (run.problemDetail ?? "").includes("human sign-off")));

/** Failed outcomes for which no group was approved to change any named file. */
const outcomesWithoutScope = (groups: GoalGroupSpec[], failedOutcomes: string[]): string[] =>
  failedOutcomes.filter((id) => !groups.some((g) => g.outcome_ids.includes(id) && g.output_paths?.length));

/**
 * What a repair of the whole goal may change: the approved paths of the groups that were to bring about the failed
 * outcomes, never those of other groups. Empty when one of the outcomes has none: then the plan allows no repair.
 */
export function repairOutputPaths(groups: GoalGroupSpec[], failedOutcomes: string[]): string[] {
  if (outcomesWithoutScope(groups, failedOutcomes).length > 0) return [];
  const covering = groups.filter((g) => g.outcome_ids.some((id) => failedOutcomes.includes(id)));
  return [...new Set(covering.flatMap((g) => g.output_paths ?? []))].sort();
}

/** The repair that was started for the plan the run has now. One of another plan has another scope, so it is never taken up. */
function repairOfPlan(run: GoalRunRecord): GoalActiveRepair | null {
  const repair = activeRepairOf(run);
  return repair && repair.planRevision === run.planRevision && repair.executionPlanSha === (run.executionPlanSha ?? null) ? repair : null;
}

const ENGINE_PROBLEMS: Record<FactoryEngineRunResult["status"], ProblemCode> = {
  READY_FOR_VERIFICATION: "other",
  WAITING_FOR_HUMAN: "other",
  PAUSED_VENDOR_LIMIT: "vendor-limit",
  BUDGET_EXCEEDED: "budget",
  ENVIRONMENT_FAILURE: "environment",
  BLOCKED: "review-blocked",
};
const statusAfter = (status: FactoryEngineRunResult["status"]): GoalStatus => (status === "BLOCKED" ? "WAITING_FOR_HUMAN" : status);

/**
 * Primary Goal Coordinator entry point (`sdd goal run` / `sdd goal resume`), supporting both legacy Phase 1
 * single-group goals and Phase 2A planned multi-group DAGs (`sdd-full` + `direct-fix`), merge-only base-refresh,
 * and frozen-candidate Mode B PR publish-and-observe delivery.
 */
export async function runGoal(opts: RunGoalOptions): Promise<GoalCoordinatorResult> {
  const now = opts.now ?? (() => new Date());
  const rootDir = path.resolve(opts.rootDir);
  const project = loadProject(rootDir);
  const governor = opts.governor ?? new ResourceGovernor({ onWaiting: opts.onEvent });
  const store = new GoalStore(rootDir, project.config.project.id, opts.goalId, now);
  // Acquire coordinator ownership lock BEFORE loading any YAML or mutating state (Slice 1)
  const lock = store.acquireOwnerLock();
  try {
    const session: GoalSession = { opts, now, rootDir, project, governor, store };
    const existing = store.getRun(opts.goalId);
    refuseOtherDestination(existing, opts);
    // A goal that is being delivered never gets to plan changes, quarantine, budget or an engine
    if (existing?.deliveryPhase === "delivered") return resultOf(store, existing, provenOutcomes(store, existing));
    if (existing && isDelivering(existing)) return await continueDelivery(session, existing);
    return await buildAndVerify(session, existing);
  } finally {
    lock.release();
    store.close();
  }
}

function loadReadyBundle(rootDir: string, goalId: string, missing: string): ReadyBundle {
  const bundle = loadGoalBundle(rootDir, goalId);
  const { verificationPlan, verificationPlanSha } = bundle;
  if (!verificationPlan || !verificationPlanSha) throw new RunError("settings", missing);
  return { ...bundle, verificationPlan, verificationPlanSha };
}

/**
 * Verifies the commit that contains the merged candidate. The caller has saved it with the phase `post_merge_verifying`,
 * so whatever the verdict is, the goal stays in delivery and is never built again.
 */
async function verifyAfterMerge(s: GoalSession, merged: GoalRunRecord, bundle: ReadyBundle): Promise<GoalCoordinatorResult> {
  const { store, rootDir, opts } = s;
  const { mergedSha } = merged;
  if (!mergedSha) {
    throw new RunError("environment", `Goal '${merged.goalId}' is in '${merged.deliveryPhase}' without a persisted mergedSha.`);
  }
  let run = merged;
  const isHere = () => runGit(["rev-parse", "--verify", "--quiet", `${mergedSha}^{commit}`], rootDir).ok;
  if (!isHere()) {
    let problem = "the target branch does not contain it";
    try {
      resolveBaseForDelivery(rootDir, run.baseBranch, run.deliveryMode ?? "mode_b_pr", {
        remote: run.prRemote ?? opts.remote,
        fetchRemote: opts.fetchRemote,
        runCmd: opts.deliveryRunCmd,
      });
    } catch (err) {
      problem = messageOf(err);
    }
    if (!isHere()) {
      run = store.upsertRun({
        ...run,
        status: "ENVIRONMENT_FAILURE",
        deliveryPhase: "post_merge_verifying",
        problemCode: "environment",
        problemDetail: `Failed to fetch merged commit ${mergedSha.slice(0, 8)}: ${problem}`,
      });
      return resultOf(store, run, []);
    }
  }

  const verified = await verifyCandidateOutcomes({
    rootDir,
    store,
    spec: bundle.spec,
    specSha: bundle.specSha,
    plan: bundle.verificationPlan,
    verificationPlanSha: bundle.verificationPlanSha,
    planRevision: run.planRevision,
    candidateSha: mergedSha,
    runId: run.runId,
    executionPlanSha: run.executionPlanSha ?? null,
    priorVerifiedCandidateSha: run.candidateSha,
    priorVerifiedTreeSha: run.candidateTreeSha,
    noProofCache: opts.noProofCache,
    now: s.now,
  });
  // Whatever the verdict is: from now on the goal is judged by the merged tree and not by the candidate
  const postMergeTreeSha = verified.treeSha;
  if (verified.status === "VERIFIED") {
    run = store.upsertRun({ ...run, deliveryPhase: "delivered", status: "DELIVERED", postMergeTreeSha, problemCode: null, problemDetail: null });
    return resultOf(store, run, verified.proofs);
  }
  const waiting = verified.status === "WAITING_FOR_HUMAN";
  const inconclusive = verified.status === "INCONCLUSIVE";
  run = store.upsertRun({
    ...run,
    deliveryPhase: "post_merge_verifying",
    postMergeTreeSha,
    status: inconclusive ? "INCONCLUSIVE" : "WAITING_FOR_HUMAN",
    problemCode: inconclusive ? "outcome-inconclusive" : waiting ? "other" : "outcome-failed",
    problemDetail: waiting
      ? `Post-merge human sign-off required on merged commit ${mergedSha.slice(0, 8)} for: ${verified.awaitingApprovalOutcomes.join(", ")}.`
      : `Post-merge verification ${verified.status} on ${mergedSha.slice(0, 8)}: ${[...verified.failedOutcomes, ...verified.inconclusiveOutcomes].join(", ")}.`,
  });
  return resultOf(store, run, verified.proofs);
}

/** Pushes the frozen candidate and opens its pull request. The caller has saved the phase `pr_open`, so a crash in here is reconciled. */
function publishCandidate(s: GoalSession, run: GoalRunRecord, bundle: ReadyBundle, destination: DeliveryDestination): GoalRunRecord {
  const { store, opts } = s;
  if (!run.candidateSha || !run.branchName || !run.worktreeDir) {
    throw new RunError("environment", `Cannot publish the PR of '${run.goalId}': missing candidate/branch metadata.`);
  }
  const outcomes = provenOutcomes(store, run).map((p) => `${p.outcomeId}=${p.verdict}`);
  try {
    const pub = publishFrozenCandidatePr({
      workDir: run.worktreeDir,
      branchName: run.branchName,
      candidateSha: run.candidateSha,
      baseBranch: run.baseBranch,
      provider: destination.provider,
      title: `${bundle.spec.title} (${bundle.spec.id})`,
      body: `Goal: ${bundle.spec.goal}\nCandidate: ${run.candidateSha}\nVerified Outcomes: ${outcomes.join(", ")}`,
      remote: destination.remote,
      expectedRepo: destination.repository,
      expectedTargetBranch: destination.targetBranch,
      expectedProvider: destination.provider,
      supersededPrIds: supersededPrIdsOf(run),
      runCmd: opts.deliveryRunCmd,
    });
    return store.upsertRun({
      ...run,
      prRepo: pub.prRepo,
      prId: pub.prId,
      prUrl: pub.prUrl,
      prHeadSha: pub.prHeadSha,
      deliveryPhase: "pr_open",
      status: "PR_OPEN",
      problemCode: null,
      problemDetail: `Published PR #${pub.prId} (${pub.prUrl}) for frozen candidate ${pub.prHeadSha.slice(0, 8)}.`,
    });
  } catch (err) {
    return store.upsertRun({
      ...run,
      deliveryPhase: "pr_open",
      status: "ENVIRONMENT_FAILURE",
      problemCode: "environment",
      problemDetail: `Failed to publish PR: ${messageOf(err)}`,
    });
  }
}

/** Where the pull request of this run is. Runs from before version 3 did not save the repository and the remote. */
function savedDestination(s: GoalSession, run: GoalRunRecord): DeliveryDestination {
  const configured = s.project.config.factory?.vcs?.provider;
  if (!run.prRepo) return resolveDestination(s.rootDir, run, run.baseBranch, configured, s.opts);
  return { provider: run.prProvider === "gitlab" ? "gitlab" : "github", remote: run.prRemote ?? s.opts.remote ?? "origin", repository: run.prRepo, targetBranch: run.baseBranch };
}

/** The phases `pr_open`, `merged` and `post_merge_verifying`: only the provider, git and the pinned checks are asked, never an agent. */
async function continueDelivery(s: GoalSession, existing: GoalRunRecord): Promise<GoalCoordinatorResult> {
  const { store, rootDir, opts } = s;
  const bundle = loadReadyBundle(rootDir, existing.goalId, `Goal '${existing.goalId}' verification_plan.yaml is missing during active delivery (${existing.deliveryPhase}).`);
  const loadedPlan = loadExecutionPlan(rootDir, bundle.spec.id, bundle.spec, bundle.specSha, bundle.verificationPlanSha);
  if (
    existing.specSha !== bundle.specSha ||
    existing.verificationPlanSha !== bundle.verificationPlanSha ||
    (existing.executionPlanSha ?? null) !== (loadedPlan?.executionPlanSha ?? null)
  ) {
    throw new RunError(
      "settings",
      `Cannot modify goal.yaml, verification_plan.yaml, or plan.yaml while goal '${existing.goalId}' is in active delivery phase '${existing.deliveryPhase}'.`,
    );
  }
  if (existing.deliveryPhase !== "pr_open") return verifyAfterMerge(s, existing, bundle);

  let run = existing;
  const stay = (status: GoalStatus, problemCode: ProblemCode | null, problemDetail: string): GoalCoordinatorResult => {
    // The phase stays `pr_open`, so the next resume asks the provider again and does not build again
    run = store.upsertRun({ ...run, status, deliveryPhase: "pr_open", problemCode, problemDetail });
    return resultOf(store, run, provenOutcomes(store, run));
  };

  let destination: DeliveryDestination;
  try {
    destination = savedDestination(s, run);
  } catch (err) {
    return stay("ENVIRONMENT_FAILURE", "environment", `Cannot tell where the PR of this goal is: ${messageOf(err)}`);
  }
  run = store.upsertRun({ ...run, prProvider: destination.provider, prRemote: destination.remote, prRepo: destination.repository });

  const reopen = `To deliver again: sdd goal reopen ${run.goalId}`;

  // Interrupted after the phase was saved and before the pull request was
  if (!run.prId) {
    // As strict as the first time: the remote can be another one by now, and the phase alone does not prove an approval
    let refused: string | null = null;
    try {
      const { repository } = resolveDestination(rootDir, run, run.baseBranch, destination.provider, opts);
      if (repository !== destination.repository) refused = `Remote '${destination.remote}' is '${repository}' now, but the PR was to go to '${destination.repository}'.`;
      else if (!handoffApproval(store, run, run.candidateSha ?? "", destination)) refused = `Nobody approved (${OPEN_PR_GATE_ID}) a PR to ${describeDestination(destination)}.`;
    } catch (err) {
      refused = messageOf(err);
    }
    if (refused) return stay("WAITING_FOR_HUMAN", "merge-refused", `No PR was published. ${refused} ${reopen}`);
    run = publishCandidate(s, run, bundle, destination);
    if (!run.prId) return resultOf(store, run, provenOutcomes(store, run));
  }

  const obs = observePublishedPr({
    workDir: run.worktreeDir && fs.existsSync(run.worktreeDir) ? run.worktreeDir : rootDir,
    provider: destination.provider,
    prId: run.prId!,
    expectedHeadSha: run.prHeadSha ?? run.candidateSha!,
    expectedProvider: destination.provider,
    expectedRepo: destination.repository,
    expectedTargetBranch: destination.targetBranch,
    remote: destination.remote,
    runCmd: opts.deliveryRunCmd,
  });
  const verifyMerge = (mergedSha: string | null) => {
    run = store.upsertRun({ ...run, mergedSha, deliveryPhase: "post_merge_verifying", status: "POST_MERGE_VERIFYING", problemCode: null, problemDetail: null });
    return verifyAfterMerge(s, run, bundle);
  };
  if (obs.state === "closed" || obs.state === "head_mismatch" || obs.state === "target_mismatch") {
    const target = targetWithCandidate(rootDir, run, destination.repository, opts);
    if (target) return verifyMerge(target); // Somebody merged the candidate without this pull request
  }
  switch (obs.state) {
    case "open":
      return stay("PR_OPEN", null, `PR #${run.prId} (${run.prUrl ?? ""}) is open and awaiting merge on head ${(run.prHeadSha ?? "").slice(0, 8)}.`);
    case "error":
      return stay("ENVIRONMENT_FAILURE", "environment", `Provider query failed for PR #${run.prId}: ${obs.detail ?? "unknown error"}`);
    case "head_mismatch":
      return stay("WAITING_FOR_HUMAN", "merge-refused", `PR #${run.prId} head mismatch: ${obs.detail ?? "headRefOid differs from verified candidateSha"} ${reopen}`);
    case "target_mismatch":
      return stay("WAITING_FOR_HUMAN", "merge-refused", `PR #${run.prId} does not go where it was approved to go (${describeDestination(destination)}): ${obs.detail ?? "target differs"} ${reopen}`);
    case "closed":
      return stay("WAITING_FOR_HUMAN", "merge-refused", `PR #${run.prId} was closed without merging verified candidate ${(run.prHeadSha ?? "").slice(0, 8)}. ${reopen}`);
  }
  return verifyMerge(obs.mergeCommitSha);
}

/** Everything before delivery: plan gate, groups, repairs, verification and the handoff itself. */
async function buildAndVerify(s: GoalSession, known: GoalRunRecord | null): Promise<GoalCoordinatorResult> {
  const { opts, now, rootDir, project, governor, store } = s;
  let existing = known;

  // ------------------------------------------------------------------------
  // 1. What a person has to do first
  // ------------------------------------------------------------------------
  const specOnly = loadGoalSpecOnly(rootDir, opts.goalId);
  const goalId = specOnly.spec.id;
  const budget = budgetOf(existing, specOnly.spec.policy?.max_cost_usd, opts.maxCostUsd);
  // At once: also when this run stops at a gate, the next one has to know what the person asked for
  if (existing) existing = store.upsertRun({ ...existing, ...budget });

  const stopAtPlanGate = (run: GoalRunRecord, problemCode: ProblemCode | null, problemDetail: string, abandonedPaidEffects = 0) =>
    resultOf(store, store.upsertRun({ ...run, status: "PLAN_GATE", hasEverHadPlan: true, problemCode, problemDetail }), [], { abandonedPaidEffects });

  // Before any plan that is in force: a person asked for a new one and has not decided about it yet
  const drafts = readArchitectDrafts(store);
  if (drafts) {
    if (!existing || drafts.meta.runId !== existing.runId) {
      throw new RunError("settings", `The drafted plan in ${drafts.paths.draftsDir} belongs to another run (${drafts.meta.runId}). Plan the goal again, or remove that folder.`);
    }
    return stopAtPlanGate(existing, null, `Architect draft awaiting human approval. Run 'sdd goal approve --id ${goalId} --gate gate_plan --actor <name>', or remove ${drafts.paths.draftsDir} to discard it.`);
  }
  const bundle = loadReadyBundle(
    rootDir,
    opts.goalId,
    `Goal '${opts.goalId}' has no approved verification_plan.yaml at ${specOnly.verificationPlanPath}. Bind outcomes first ('sdd goal plan --id ${opts.goalId}').`,
  );
  const { verificationPlan, verificationPlanSha } = bundle;
  const loadedPlan = loadExecutionPlan(rootDir, goalId, bundle.spec, bundle.specSha, verificationPlanSha);
  const executionPlanSha = loadedPlan?.executionPlanSha ?? null;
  if (!loadedPlan && existing && hasBeenPlanned(store, existing)) {
    return stopAtPlanGate(existing, "settings", `Goal '${goalId}' was planned, but its plan.yaml is gone. Put it back, or plan again ('sdd goal plan --id ${goalId} --architect'). Nothing runs without it.`);
  }

  // Reject delivery override conflicting with an approved plan.yaml!
  if (loadedPlan && opts.deliveryMode && opts.deliveryMode !== loadedPlan.plan.delivery_mode) {
    throw new RunError(
      "settings",
      `CLI delivery mode '${opts.deliveryMode}' conflicts with approved plan delivery_mode '${loadedPlan.plan.delivery_mode}'.`,
    );
  }
  const effectiveDeliveryMode: GoalDeliveryMode =
    loadedPlan?.plan.delivery_mode ?? opts.deliveryMode ?? existing?.deliveryMode ?? "local_handoff";
  const baseBranchName = resolveDefaultBaseBranch(
    rootDir,
    existing?.baseBranch ?? bundle.spec.base_branch ?? project.config.factory?.vcs?.base_branch,
  );
  const { destination, noDestination } = ((): { destination: DeliveryDestination | null; noDestination?: unknown } => {
    if (effectiveDeliveryMode !== "mode_b_pr") return { destination: null };
    try {
      return { destination: resolveDestination(rootDir, existing, baseBranchName, project.config.factory?.vcs?.provider, opts) };
    } catch (err) {
      return { destination: null, noDestination: err }; // Thrown before anything is paid for or delivered
    }
  })();
  const resolveBase = (branch: string) =>
    resolveBaseForDelivery(rootDir, branch, effectiveDeliveryMode, {
      remote: existing?.prRemote ?? opts.remote,
      fetchRemote: opts.fetchRemote,
      runCmd: opts.deliveryRunCmd,
    });

  // Our own candidate is part of the base. Saved before it is verified, so the goal stays in delivery whatever comes out
  const deliverOwnMerge = (merged: GoalRunRecord, mergedSha: string) =>
    verifyAfterMerge(s, store.upsertRun({ ...merged, mergedSha, deliveryPhase: "post_merge_verifying", status: "POST_MERGE_VERIFYING", problemCode: null, problemDetail: null }), bundle);

  if (
    existing?.status === "HANDED_OFF" &&
    existing.candidateSha &&
    existing.specSha === bundle.specSha &&
    existing.verificationPlanSha === verificationPlanSha &&
    (existing.executionPlanSha ?? null) === executionPlanSha
  ) {
    const latestBase = resolveBase(existing.baseBranch);
    if (checkCandidateAlreadyMerged({ rootDir, candidateSha: existing.candidateSha, baseRef: latestBase.baseSha })) return deliverOwnMerge(existing, latestBase.baseSha);
    if (latestBase.baseSha === existing.baseSha) return resultOf(store, existing, provenOutcomes(store, existing));
  }

  // ------------------------------------------------------------------------
  // 2. The run and its plan revision
  // ------------------------------------------------------------------------
  const maxTaskRepairs = Math.max(0, bundle.spec.policy?.max_task_repairs ?? 2);
  const maxBaseRefreshes = Math.max(0, opts.maxBaseRefreshes ?? bundle.spec.policy?.max_base_refreshes ?? 0);
  const inForce = {
    specSha: bundle.specSha,
    verificationPlanSha,
    executionPlanSha,
    deliveryMode: effectiveDeliveryMode,
    ...(destination ? { prProvider: destination.provider, prRemote: destination.remote, prRepo: destination.repository } : {}),
    ...budget,
  };
  let run: GoalRunRecord;
  if (existing) {
    const planChanged =
      existing.specSha !== bundle.specSha ||
      existing.verificationPlanSha !== verificationPlanSha ||
      (existing.executionPlanSha ?? null) !== executionPlanSha;
    // A plan that was approved before and is back is not a new one: its approvals and groups are those of its old revision
    const approvedBefore =
      planChanged && executionPlanSha
        ? store.findPlanApprovalByHashes(existing.runId, { goalSpecSha: bundle.specSha, verificationPlanSha, executionPlanSha, baseSha: existing.baseSha })
        : null;
    const next: GoalRunRecord = {
      ...existing,
      ...inForce,
      ...(planChanged
        ? {
            planRevision: approvedBefore?.planRevision ?? store.nextPlanRevision(existing.runId),
            candidateSha: null,
            candidateTreeSha: null,
            verifiedBaseSha: null,
            status: "PREFLIGHT",
          }
        : {}),
    };
    // A repair goes with the plan it was started for, also when that plan comes back later
    run = store.upsertRun({ ...next, activeRepairJson: repairOfPlan(next) ? next.activeRepairJson : null });
  } else {
    const base = resolveBase(baseBranchName);
    run = store.upsertRun({
      goalId,
      runId: `goal-${goalId}-${crypto.randomBytes(4).toString("hex")}`,
      planRevision: 1,
      baseBranch: base.baseBranch,
      baseSha: base.baseSha,
      candidateSha: null,
      candidateTreeSha: null,
      verifiedBaseSha: null,
      deliveryPhase: "none",
      initiativeId: `goal-${goalId}`,
      worktreeDir: null,
      branchName: null,
      status: "PREFLIGHT",
      repairsUsed: 0,
      baseRefreshesUsed: 0,
      spentUsd: 0,
      problemCode: null,
      problemDetail: null,
      createdAt: now().toISOString(),
      updatedAt: now().toISOString(),
      ...inForce,
    });
  }

  // Reconcile any interrupted paid LLM effects from a previous crashed process
  const recovery: { abandonedPaidEffects: number; quarantinedPatchPath?: string } = { abandonedPaidEffects: store.reconcileInterruptedPaidEffects(run.runId).length };
  run = store.upsertRun({ ...run, spentUsd: store.totalCommittedSpendUsd(run.runId) });
  const planApproval = (gateId: string) =>
    loadedPlan &&
    store.hasCurrentPlanApproval({
      goalId,
      runId: run.runId,
      gateId,
      planRevision: run.planRevision,
      specSha: bundle.specSha,
      verificationPlanSha,
      executionPlanSha: loadedPlan.executionPlanSha,
    });

  // Enforce PLAN_GATE approval whenever plan.yaml is present (zero executions before human approves!)
  if (loadedPlan && !planApproval(PLAN_GATE_ID)) {
    return stopAtPlanGate(
      run,
      null,
      `Execution plan (${loadedPlan.executionPlanSha.slice(0, 12)}) requires human approval before execution. Run 'sdd goal approve --id ${goalId} --gate gate_plan --actor <name>'.`,
      recovery.abandonedPaidEffects,
    );
  }

  let lastProofs: OutcomeProofRecord[] = [];
  const stop = (fields: Partial<GoalRunRecord>, proofs = lastProofs): GoalCoordinatorResult => {
    run = store.upsertRun({ ...run, ...fields });
    return resultOf(store, run, proofs, recovery);
  };

  /** Asked right before an agent is paid, and nowhere else: verifying and delivering what is finished costs nothing. */
  const overBudget = (): GoalCoordinatorResult | null => {
    const spentUsd = store.totalCommittedSpendUsd(run.runId);
    if (run.limitUsd === null || spentUsd < run.limitUsd) {
      if (noDestination) throw noDestination; // Do not pay for what could not be delivered
      return null;
    }
    return stop({
      spentUsd,
      status: "BUDGET_EXCEEDED",
      problemCode: "budget",
      problemDetail: `Committed spend ($${spentUsd.toFixed(2)}, including ${recovery.abandonedPaidEffects} abandoned interrupted call(s)) reached limit $${run.limitUsd.toFixed(2)}. To allow more: --max-cost <usd>.`,
    }, lastProofs.length > 0 ? lastProofs : provenOutcomes(store, run));
  };

  // Without a worktree nothing can be finished yet, so there is no reason to make one
  if (!run.worktreeDir) {
    const broke = overBudget();
    if (broke) return broke;
  }

  // ------------------------------------------------------------------------
  // 3. The goal's worktree, as the last checkpoint left it
  // ------------------------------------------------------------------------
  // Repo and branch ownership are checked BEFORE anything is reset
  const wt = ensureGoalWorktree({
    rootDir,
    goalId,
    baseSha: run.baseSha,
    existingWorktreeDir: run.worktreeDir,
    existingBranchName: run.branchName,
    governor,
  });
  run = store.upsertRun({ ...run, worktreeDir: wt.worktreeDir, branchName: wt.branchName });
  const quarantined = quarantineAndResetCoordinatorWorktree(wt.worktreeDir, (tag, content) => store.writeQuarantinePatch(tag, content), `resume-${run.runId}`);
  if (quarantined.hadDirtyFiles) {
    recovery.quarantinedPatchPath = quarantined.quarantinePatchPath;
    opts.onEvent?.(`[RECOVERY] Quarantined ${quarantined.dirtyFiles.length} dirty file(s) from interrupted effect -> ${quarantined.quarantinePatchPath}`);
  }
  const refreshTarget = { workDir: wt.workDir, expectedBranch: wt.branchName, runCmd: opts.deliveryRunCmd };

  /** The goal's branch contains the new base. What was merged for us counts as a refresh; what a person merged does not. */
  const takeRefreshedHead = (head: { headSha: string; treeSha: string }, baseSha: string, counts: boolean): GoalRunRecord =>
    store.upsertRun({
      ...run,
      refreshIntentJson: null,
      baseRefreshesUsed: run.baseRefreshesUsed + (counts ? 1 : 0),
      baseSha,
      // Without a candidate the groups are not finished, for example because the plan changed
      ...(run.candidateSha
        ? { candidateSha: head.headSha, candidateTreeSha: head.treeSha, verifiedBaseSha: null, status: "READY_FOR_VERIFICATION" as const, problemCode: null, problemDetail: null }
        : {}),
    });

  // A refresh that was interrupted. Judged by the base it was for: by now there may be an even newer one
  const interrupted = refreshIntentOf(run);
  if (interrupted) {
    const head = reconcileRefreshedHead({ ...refreshTarget, targetBaseSha: interrupted.targetBaseSha, intent: interrupted });
    run = head.status === "not_merged" ? store.upsertRun({ ...run, refreshIntentJson: null }) : takeRefreshedHead(head, interrupted.targetBaseSha, head.status === "intent_matched");
  }

  const requireHumanHandoff = opts.requireHumanHandoff ?? true;
  const dependencyGuard = loadedPlan ? dependencyGuardFor(loadedPlan.plan.oss_proposals ?? [], planApproval(OSS_GATE_ID)) : undefined;
  const effectiveOutcomes: EffectiveOutcomes = Object.fromEntries(
    bundle.spec.expected_outcomes.map((intent) => [intent.id, { intent, binding: verificationPlan.bindings.find((b) => b.outcome_id === intent.id) }]),
  );

  type Handoff = { done: true; result: GoalCoordinatorResult } | { done: false };
  const finish = (result: GoalCoordinatorResult): Handoff => ({ done: true, result });

  /** The candidate is verified: refresh its base if that moved, then hand it over. `done: false`: it has to be verified again. */
  const tryFinishHandoff = async (liveHeadSha: string, liveTreeSha: string, proofs: OutcomeProofRecord[]): Promise<Handoff> => {
    if (noDestination) throw noDestination;
    // Reload goal.yaml + verification_plan.yaml + plan.yaml from disk right before handoff
    const fresh = loadGoalBundle(rootDir, goalId);
    const freshPlan = fresh.verificationPlanSha ? loadExecutionPlan(rootDir, goalId, fresh.spec, fresh.specSha, fresh.verificationPlanSha) : null;
    if (fresh.specSha !== bundle.specSha || fresh.verificationPlanSha !== verificationPlanSha || (freshPlan?.executionPlanSha ?? null) !== executionPlanSha) {
      // The next run compares the files with this one, and gives them a revision or finds their approval
      return finish(stop({
        candidateSha: null,
        candidateTreeSha: null,
        verifiedBaseSha: null,
        status: "PREFLIGHT",
        problemCode: "merge-refused",
        problemDetail: "goal.yaml, verification_plan.yaml, or plan.yaml changed during verification. Re-verify against the updated plan before handoff.",
      }, proofs));
    }

    // Re-verify live branch ownership, cleanliness, base ancestry, and HEAD right before handoff
    const live = inspectGoalBranch(rootDir, wt.workDir, wt.branchName, run.baseSha);
    if (live.headSha !== liveHeadSha || live.treeSha !== liveTreeSha) {
      return finish(stop({
        candidateSha: live.headSha,
        candidateTreeSha: live.treeSha,
        verifiedBaseSha: null,
        status: "READY_FOR_VERIFICATION",
        problemCode: "merge-refused",
        problemDetail: `Goal branch '${wt.branchName}' moved from ${liveHeadSha.slice(0, 8)} to ${live.headSha.slice(0, 8)} during verification. Re-verify required.`,
      }, proofs));
    }
    // From here on the candidate counts as verified, also when a later step has to wait for something
    run = store.upsertRun({ ...run, candidateSha: liveHeadSha, candidateTreeSha: liveTreeSha, verifiedBaseSha: run.baseSha });

    const latestBase = resolveBase(run.baseBranch);
    if (latestBase.baseSha !== run.baseSha) {
      if (checkCandidateAlreadyMerged({ rootDir, candidateSha: liveHeadSha, baseRef: latestBase.baseSha })) {
        return finish({ ...(await deliverOwnMerge(run, latestBase.baseSha)), ...recovery });
      }
      return refreshBase(latestBase, liveHeadSha, proofs);
    }

    // A pull request leaves this computer, so no option skips its approval (`gate_open_pr`, separate from `gate_6_promote`)
    if ((destination || requireHumanHandoff) && !handoffApproval(store, run, liveHeadSha, destination)) {
      return finish(stop({
        status: "VERIFIED",
        problemCode: null,
        problemDetail: `All ${proofs.length} outcome(s) verified on ${liveHeadSha.slice(0, 8)}. Run 'sdd goal approve --id ${goalId} --gate ${destination ? OPEN_PR_GATE_ID : "gate_6_promote"} --actor <name>' ${destination ? `to publish a PR to ${describeDestination(destination)}` : "to hand off"}.`,
      }, proofs));
    }
    if (!destination) return finish(stop({ status: "HANDED_OFF", problemCode: null, problemDetail: null }, proofs));

    // Persist publication intent BEFORE pushing/creating PR so crash recovery reconciles without duplicate PRs!
    run = store.upsertRun({ ...run, deliveryPhase: "pr_open", prId: null, prUrl: null, prHeadSha: liveHeadSha });
    run = publishCandidate(s, run, bundle, destination);
    return finish(resultOf(store, run, proofs, recovery));
  };

  /** Bounded merge-only base refresh (NEVER git rebase!). Only a merge that is really made uses up a refresh. */
  const refreshBase = (latestBase: { baseRef: string; baseSha: string }, liveHeadSha: string, proofs: OutcomeProofRecord[]): Handoff => {
    const target = { ...refreshTarget, targetBaseSha: latestBase.baseSha };
    const from = `Base branch '${run.baseBranch}' moved from ${run.baseSha.slice(0, 8)} to ${latestBase.baseSha.slice(0, 8)} since verification.`;
    const head = reconcileRefreshedHead({ ...target, intent: refreshIntentOf(run) });
    if (head.status !== "not_merged") {
      run = takeRefreshedHead(head, latestBase.baseSha, head.status === "intent_matched");
      opts.onEvent?.(`[REFRESH] The goal branch already contains base ${latestBase.baseSha.slice(0, 8)} -> re-verifying ${head.headSha.slice(0, 8)}.`);
      return { done: false };
    }
    if (run.baseRefreshesUsed >= maxBaseRefreshes) {
      return finish(stop({
        status: "WAITING_FOR_HUMAN",
        problemCode: "merge-refused",
        problemDetail: `${from} Refresh and re-verify before handoff: allow it with --max-base-refreshes (used ${run.baseRefreshesUsed} of ${maxBaseRefreshes}), or merge it into '${wt.branchName}' yourself and resume.`,
      }, proofs));
    }
    const failed = (detail: string | undefined) =>
      finish(stop({ refreshIntentJson: null, status: "ENVIRONMENT_FAILURE", problemCode: "environment", problemDetail: `${from} It could not be merged into the goal branch: ${detail ?? "unknown git error"}` }, proofs));
    const conflicted = (detail: string | undefined) =>
      finish(stop({
        refreshIntentJson: null,
        status: "WAITING_FOR_HUMAN",
        problemCode: "merge-refused",
        problemDetail: `Merge-only base refresh against '${latestBase.baseRef}' (${latestBase.baseSha.slice(0, 8)}) hit a conflict: ${detail ?? "merge conflict"}. Merge it into '${wt.branchName}' in ${wt.worktreeDir} yourself, commit, and resume.`,
      }, proofs));

    const probe = probeRefreshMergeTree({ ...target, currentHeadSha: liveHeadSha });
    if (probe.status === "conflict") return conflicted(probe.detail);
    if (probe.status !== "clean" || !probe.expectedMergeTreeSha) return failed(probe.detail);
    // Before git is touched, so a crash after the merge is recognised and counted once
    run = store.upsertRun({
      ...run,
      refreshIntentJson: refreshIntentToJson({
        oldHeadSha: liveHeadSha,
        targetBaseSha: latestBase.baseSha,
        expectedMergeTreeSha: probe.expectedMergeTreeSha,
        createdAt: now().toISOString(),
      }),
    });
    const refresh = attemptMergeOnlyBaseRefresh({ ...target, currentHeadSha: liveHeadSha });
    if (refresh.status === "conflict") return conflicted(refresh.detail);
    if (refresh.status !== "merged") return failed(refresh.detail);
    run = takeRefreshedHead(refresh, latestBase.baseSha, true);
    opts.onEvent?.(
      `[REFRESH] Merged base ${latestBase.baseSha.slice(0, 8)} cleanly (${run.baseRefreshesUsed}/${maxBaseRefreshes}) -> re-verifying ${refresh.headSha.slice(0, 8)}.`,
    );
    return { done: false };
  };

  // ------------------------------------------------------------------------
  // 4. Groups and repairs
  // ------------------------------------------------------------------------
  const engineOptions = () => ({
    workDir: wt.workDir,
    goalRunId: run.runId,
    spec: bundle.spec,
    plan: verificationPlan,
    planRevision: run.planRevision,
    store,
    governor,
    driverId: opts.driverId,
    roleDrivers: opts.roleDrivers,
    roleDriverInstances: opts.roleDriverInstances,
    mockHandler: opts.mockHandler,
    preset: opts.preset,
    model: opts.model,
    effort: opts.effort,
    cumulativeLimitUsd: run.limitUsd ?? undefined,
    maxWallMs: opts.maxWallMs,
    allowSameVendorReview: opts.allowSameVendorReview,
    onEvent: opts.onEvent,
  });

  /**
   * What completed groups settled goes to the builders. What this one settles is saved at once, but stays provisional until
   * `completeGroup`: when the group fails or is planned again, its findings are about code that nobody kept.
   */
  const findingsOf = (groupId: string, initiativeId: string) => {
    const earlier = store.listSettledFindingsForRun(run.runId).map((f) => (f.filePath ? `[${f.filePath}] ${f.summary}` : f.summary));
    return {
      settledFindingsContext: earlier.length > 0 ? earlier : undefined,
      onSettledBlockingFindings: (items: Array<{ summary: string; filePath?: string }>) =>
        store.appendProvisionalFindings(run.runId, run.planRevision, groupId, initiativeId, items),
    };
  };
  const completeGroup = (group: Omit<GoalGroupRecord, "updatedAt" | "status">) =>
    store.completeGroupWithFindings({ ...group, status: "completed" }, [], { planRevision: run.planRevision, initiativeId: group.initiativeId });

  const isFinished = (res: FactoryEngineRunResult): res is FactoryEngineRunResult & { candidateSha: string; candidateTreeSha: string } =>
    res.status === "READY_FOR_VERIFICATION" && Boolean(res.candidateSha && res.candidateTreeSha);

  /** Takes up the repair that is saved with the run. Until it ends, it stays the same one, whatever interrupts it. */
  const runRepair = async (repair: GoalActiveRepair): Promise<GoalCoordinatorResult | null> => {
    const { groupId, initiativeId, groupHash, baseSha } = repair;
    const broke = overBudget();
    if (broke) return broke;
    run = store.upsertRun({ ...run, status: "EXECUTING", problemCode: null, problemDetail: null });
    const res = await runManagedDirectFixGroup({
      ...engineOptions(),
      ...findingsOf(groupId, initiativeId),
      initiativeId,
      group: repairGroup(repair),
      groupHash,
      explicitBaseSha: baseSha,
      approvedOutputPaths: repair.allowedOutputPaths,
      requireApprovedOutputPaths: true,
      dependencyGuard,
    });
    run = { ...run, spentUsd: res.spentUsd };
    if (isFinished(res)) {
      const { candidateSha, candidateTreeSha } = res;
      store.transaction(() => {
        completeGroup({ runId: run.runId, planRevision: run.planRevision, groupId, groupHash, engine: "direct-fix", initiativeId, baseSha, headSha: candidateSha, treeSha: candidateTreeSha, repairsUsed: res.repairsUsed });
        run = store.upsertRun({ ...run, activeRepairJson: null, candidateSha, candidateTreeSha, status: "READY_FOR_VERIFICATION", problemCode: null, problemDetail: null });
      });
      return null;
    }
    const code: ProblemCode = res.problemCode === "no-change" ? "repair-gave-up" : (res.problemCode ?? ENGINE_PROBLEMS[res.status]);
    // A verdict on the work ends this repair: trying the same one again would pay for repairs that nobody counts
    const ended = res.status === "BLOCKED" && needsChange({ code });
    const group = store.getGroup(run.runId, run.planRevision, groupId);
    if (ended && group) store.upsertGroup({ ...group, status: "failed" });
    return stop({
      ...(ended ? { activeRepairJson: null } : {}),
      status: statusAfter(res.status),
      problemCode: code,
      problemDetail: res.reason ?? `Outcome repair ${repair.repairOrdinal} halted with ${res.status}.`,
    });
  };

  const repairGroup = (repair: Pick<GoalActiveRepair, "repairOrdinal" | "groupId" | "failureText" | "allowedOutputPaths">): GoalGroupSpec => ({
    id: repair.groupId,
    title: `Outcome repair #${repair.repairOrdinal}`,
    engine: "direct-fix",
    objective: repair.failureText,
    output_paths: repair.allowedOutputPaths,
    outcome_ids: bundle.spec.expected_outcomes.map((o) => o.id),
  });

  /** Uses up one repair and saves what it is, in one step and before anything of it runs. */
  const startRepair = (allowedOutputPaths: string[], failures: string[], baseSha: string): GoalRunRecord => {
    const repairOrdinal = run.repairsUsed + 1;
    const definition = {
      repairOrdinal,
      groupId: `__repair_${repairOrdinal}__`,
      // Without the candidate's SHA: the text is part of the group's hash, and commits come and go
      failureText: `Fix failed independent goal outcome(s):\n${failures.map((f) => `- ${f}`).join("\n")}`,
      allowedOutputPaths,
    };
    return store.upsertRun({
      ...run,
      repairsUsed: repairOrdinal,
      activeRepairJson: activeRepairToJson({
        ...definition,
        initiativeId: `goal-${goalId}-repair-${repairOrdinal}`,
        groupHash: computeGroupHash(repairGroup(definition), {}, effectiveOutcomes),
        baseSha,
        planRevision: run.planRevision,
        executionPlanSha: run.executionPlanSha ?? null,
        createdAt: now().toISOString(),
      }),
    });
  };

  /** Multi-group serial DAG execution on consolidated branch `goal/<id>` (Slices 2, 3, 5). Null: every group is finished. */
  const runGroups = async (groups: GoalGroupSpec[]): Promise<GoalCoordinatorResult | null> => {
    const depHashes: Record<string, string> = {};
    /** Finished before, and not only just now. What builds on a group that was made again is made again too. */
    const reusedGroupIds = new Set<string>();
    installWorktreeLocalExcludes(wt.workDir);
    run = store.upsertRun({ ...run, status: "EXECUTING", problemCode: null, problemDetail: null });
    const head = () => runGit(["rev-parse", "HEAD"], wt.workDir).stdout;

    const edges = groups.flatMap((g) => (g.depends_on ?? []).filter((d) => d.reason === "artifact").map(({ from, ref }) => ({ from, ref, to: g.id })));
    const digestsAt = (sha: string, of: typeof edges): Record<string, string> =>
      Object.fromEntries(of.map(({ from, ref }) => [artifactEdgeKey(from, ref), computeArtifactDigestAtCommit(wt.workDir, sha, ref, groups.find((g) => g.id === from)?.output_paths)]));
    const builtOn = (group: GoalGroupSpec, sha: string) => digestsAt(sha, edges.filter((e) => e.to === group.id));
    /** Includes what is in the artifacts at `sha`: when a later commit changes one, what was built on it is not finished any more. */
    const hashAt = (group: GoalGroupSpec, sha: string) => computeGroupHash(group, depHashes, effectiveOutcomes, builtOn(group, sha));
    /**
     * The same work that was paused, although it already changed an artifact it builds on. Its own commits are no reason to
     * begin again; what somebody else changed since the pause is.
     */
    const goesOn = (group: GoalGroupSpec, live: string, { status, groupHash, baseSha, headSha }: GoalGroupRecord): boolean =>
      status !== "completed" && baseSha !== null && headSha !== null && hashAt(group, baseSha) === groupHash &&
      canonicalJson(builtOn(group, headSha)) === canonicalJson(builtOn(group, live));

    for (const group of topologicalSortGroups(groups)) {
      const startHead = head();
      const liveHash = hashAt(group, startHead);
      // Where this group began and what it used up. The same unfinished group of an earlier revision is still the same one
      const isSame = (g: GoalGroupRecord) => g.groupId === group.id && (g.groupHash === liveHash || goesOn(group, startHead, g));
      const begun =
        store.listGroups(run.runId, run.planRevision).find(isSame) ??
        store.listGroups(run.runId).filter((g) => g.status !== "completed" && isSame(g)).at(-1);
      const groupHash = begun?.groupHash ?? liveHash;
      depHashes[group.id] = groupHash;
      const key = { runId: run.runId, planRevision: run.planRevision, groupId: group.id, groupHash, engine: group.engine };

      // Waiting for an approval or a mutex says when a group runs, not what it builds on
      const reusable = (group.depends_on ?? []).every((d) => d.reason !== "artifact" || reusedGroupIds.has(d.from));
      const prior = reusable ? store.findCompletedGroupByHash(run.runId, groupHash) : null;
      if (prior?.headSha && checkCandidateAlreadyMerged({ rootDir: wt.workDir, candidateSha: prior.headSha, baseRef: "HEAD" })) {
        reusedGroupIds.add(group.id);
        store.upsertGroup({ ...prior, ...key });
        const made = digestsAt(startHead, edges.filter((e) => e.from === group.id));
        const changed = Object.entries(artifactDigestsOf(prior) ?? {}).filter(([edge, digest]) => made[edge] !== undefined && made[edge] !== digest);
        if (changed.length > 0) opts.onEvent?.(`[GOAL] Changed since '${group.id}' was completed: ${changed.map(([edge]) => edge).join(", ")}. What was built on the older content is made again.`);
        opts.onEvent?.(`[GOAL] Reused completed group '${group.id}' (${groupHash.slice(0, 8)}) already integrated in HEAD.`);
        continue;
      }
      const broke = overBudget();
      if (broke) return broke;

      const initiativeId = `goal-${goalId}-${group.id}-${groupHash.slice(0, 6)}`;
      const baseSha = begun?.baseSha ?? startHead;
      let current = store.upsertGroup({ ...key, initiativeId, status: "executing", baseSha, headSha: startHead, treeSha: null, repairsUsed: begun?.repairsUsed ?? 0 });
      const shared = {
        ...engineOptions(),
        ...findingsOf(group.id, initiativeId),
        initiativeId,
        groupOutcomes: bundle.spec.expected_outcomes.filter((o) => group.outcome_ids.includes(o.id)),
        approvedOutputPaths: group.output_paths,
        dependencyGuard,
      };

      let res: FactoryEngineRunResult;
      if (group.engine === "direct-fix") {
        res = await runManagedDirectFixGroup({ ...shared, group, groupHash, explicitBaseSha: baseSha });
      } else {
        seedInitiative(wt.workDir, initiativeId, { title: group.title, text: group.objective, message: `seed group ${group.id} (${initiativeId})` });
        res = await runManagedFactoryEngine({
          ...shared,
          groupId: group.id,
          groupObjective: group.objective,
          initialRepairsUsed: current.repairsUsed,
          onRepairConsumed: (repairsUsed) => {
            current = store.upsertGroup({ ...current, repairsUsed });
          },
        });
      }
      run = { ...run, spentUsd: res.spentUsd };

      if (!isFinished(res)) {
        const status = statusAfter(res.status);
        store.upsertGroup({
          ...current,
          status: status === "WAITING_FOR_HUMAN" ? "executing" : "failed",
          headSha: res.candidateSha ?? head(),
          treeSha: res.candidateTreeSha ?? null,
          repairsUsed: res.repairsUsed,
        });
        return stop({ status, problemCode: res.problemCode ?? ENGINE_PROBLEMS[res.status], problemDetail: res.reason ?? `Group '${group.id}' halted with ${res.status}.` });
      }
      // With the artifacts as this group leaves them, so its own changes to one do not make it look out of date
      depHashes[group.id] = hashAt(group, res.candidateSha);
      completeGroup({
        ...current,
        groupHash: depHashes[group.id],
        headSha: res.candidateSha,
        treeSha: res.candidateTreeSha,
        repairsUsed: res.repairsUsed,
        artifactDigestsJson: artifactDigestsToJson(digestsAt(res.candidateSha, edges.filter((e) => e.from === group.id))),
      });
    }
    return null;
  };

  /** Legacy Phase 1 single-group path (no plan.yaml). Null: it is finished. */
  const runWithoutPlan = async (): Promise<GoalCoordinatorResult | null> => {
    const broke = overBudget();
    if (broke) return broke;
    seedInitiative(wt.workDir, run.initiativeId, { title: bundle.spec.title, text: bundle.spec.goal, message: `seed initiative ${run.initiativeId} for goal ${goalId}` });
    const wasRepairCycle = run.status === "REPAIR_PENDING";
    const repairsBefore = run.repairsUsed;
    run = store.upsertRun({ ...run, status: "EXECUTING", problemCode: null, problemDetail: null });
    const res = await runManagedFactoryEngine({ ...engineOptions(), initiativeId: run.initiativeId, groupId: DEFAULT_GROUP_ID });
    run = {
      ...run,
      spentUsd: res.spentUsd,
      repairsUsed: wasRepairCycle && res.status === "READY_FOR_VERIFICATION" && res.repairsUsed === repairsBefore ? repairsBefore + 1 : res.repairsUsed,
    };
    if (isFinished(res)) return null;
    return stop({
      status: statusAfter(res.status),
      problemCode:
        wasRepairCycle && (res.problemCode === "no-change" || res.problemCode === "repair-gave-up") ? "repair-gave-up" : (res.problemCode ?? ENGINE_PROBLEMS[res.status]),
      problemDetail: res.reason ?? `Execution halted with ${res.status}.`,
    });
  };

  // ------------------------------------------------------------------------
  // 5. Bounded Execution -> Verification -> REPAIR_PENDING / Base-Refresh Loop
  // ------------------------------------------------------------------------
  // The two extra rounds are for a base that somebody else merged into the branch, which uses up no refresh
  const maxLoopIterations = maxTaskRepairs + maxBaseRefreshes + 3;
  for (let cycle = 0; cycle <= maxLoopIterations; cycle++) {
    const liveBranch = inspectGoalBranch(rootDir, wt.workDir, wt.branchName, run.baseSha);
    const repair = repairOfPlan(run);
    if (loadedPlan && repair) {
      const halted = await runRepair(repair);
      if (halted) return halted;
    } else if (hasFinishedCandidate(run)) {
      if (liveBranch.headSha !== run.candidateSha) {
        run = store.upsertRun({ ...run, candidateSha: liveBranch.headSha, candidateTreeSha: liveBranch.treeSha, verifiedBaseSha: null });
      }
    } else {
      const halted = loadedPlan ? await runGroups(loadedPlan.plan.groups) : await runWithoutPlan();
      if (halted) return halted;
      const frozen = freezeCleanCandidate(wt.workDir);
      run = store.upsertRun({ ...run, ...frozen, status: "READY_FOR_VERIFICATION", problemCode: null, problemDetail: null });
    }

    const { candidateSha, candidateTreeSha } = run;
    const frozenNow = inspectGoalBranch(rootDir, wt.workDir, wt.branchName, run.baseSha);
    if (!candidateSha || frozenNow.headSha !== candidateSha || frozenNow.treeSha !== candidateTreeSha) {
      throw new RunError(
        "merge-refused",
        `Candidate SHA drifted after execution (expected ${candidateSha?.slice(0, 8)}, live HEAD is ${frozenNow.headSha.slice(0, 8)}).`,
      );
    }

    // Independent verification on exact frozen live candidateSha (E7 + Tree-SHA Proof Cache)
    run = store.upsertRun({ ...run, status: "VERIFYING" });
    const verifyRes = await verifyCandidateOutcomes({
      rootDir: wt.workDir,
      store,
      spec: bundle.spec,
      specSha: bundle.specSha,
      plan: verificationPlan,
      verificationPlanSha,
      planRevision: run.planRevision,
      candidateSha,
      runId: run.runId,
      executionPlanSha,
      verifiedBaseSha: run.baseSha,
      noProofCache: opts.noProofCache,
      now,
    });
    lastProofs = verifyRes.proofs;

    if (verifyRes.status === "VERIFIED") {
      const handoff = await tryFinishHandoff(candidateSha, verifyRes.treeSha, verifyRes.proofs);
      if (handoff.done) return handoff.result;
      continue; // The base was refreshed: verify the new candidate
    }

    // It is not verified, whatever an earlier check of the same commit said
    run = { ...run, candidateSha, candidateTreeSha: verifyRes.treeSha, verifiedBaseSha: null };
    if (verifyRes.status === "FAILED" && run.repairsUsed < maxTaskRepairs) {
      const failures = verifyRes.proofs.filter((p) => p.verdict === "FAIL").map((p) => `${p.outcomeId}: ${p.summary}`);
      const ordinal = run.repairsUsed + 1;
      const pending = {
        candidateSha: null,
        candidateTreeSha: null,
        status: "REPAIR_PENDING" as const,
        problemCode: "outcome-failed" as const,
        problemDetail: `Outcome verification failed; starting repair ${ordinal}/${maxTaskRepairs}: ${failures.join("; ")}`,
      };
      if (loadedPlan) {
        // Planned goals never reopen finished groups: a direct fix of its own starts at HEAD
        const allowed = repairOutputPaths(loadedPlan.plan.groups, verifyRes.failedOutcomes);
        if (allowed.length === 0) {
          const unscoped = outcomesWithoutScope(loadedPlan.plan.groups, verifyRes.failedOutcomes);
          return stop({
            status: "WAITING_FOR_HUMAN",
            problemCode: "outcome-failed",
            problemDetail: `Failed outcome(s): ${verifyRes.failedOutcomes.join(", ")}. No repair was started. ${unscoped.map((id) => `Outcome '${id}' has no approved repair output_paths scope; edit plan.yaml to expand scope`).join(". ")}, approve it, and resume. Or fix it on '${wt.branchName}' yourself.`,
          });
        }
        run = { ...run, ...pending };
        run = startRepair(allowed, failures, candidateSha);
      } else {
        // Legacy Phase 1 single-group path
        const initProj = loadProject(wt.workDir, { initiativeId: run.initiativeId });
        initProj.context.stage.current = "validation";
        initProj.context.stage.status = "in_progress";
        initProj.context.gates.gate_5_review = { ...initProj.context.gates.gate_5_review, status: "pending" };
        initProj.context.issues = [
          ...(initProj.context.issues ?? []),
          ...verifyRes.proofs
            .filter((p) => p.verdict === "FAIL")
            .map((p) => ({
              id: `OUTCOME-${p.outcomeId}-R${ordinal}`,
              axis: "runtime" as const,
              severity: "blocking" as const,
              description: `Independent outcome ${p.outcomeId} failed on ${candidateSha.slice(0, 8)}: ${p.summary}`,
              evidence: p.outcomeId,
              status: "open" as const,
            })),
        ];
        persistContext(wt.workDir, initProj.context, initProj.contextPath);
        commitLocalCheckpoint(wt.workDir, "repair_pending", `queue outcome repair #${ordinal}`);
        run = store.upsertRun({ ...run, ...pending });
      }
      opts.onEvent?.(`[GOAL] ${run.problemDetail}`);
      continue;
    }

    const { status } = verifyRes;
    return stop({
      status: status === "INCONCLUSIVE" ? "INCONCLUSIVE" : "WAITING_FOR_HUMAN",
      problemCode:
        status === "INCONCLUSIVE"
          ? "outcome-inconclusive"
          : status === "WAITING_FOR_HUMAN"
            ? "other"
            : run.repairsUsed >= maxTaskRepairs && maxTaskRepairs > 0
              ? "repair-gave-up"
              : "outcome-failed",
      problemDetail:
        status === "WAITING_FOR_HUMAN"
          ? `Awaiting human sign-off for outcome(s): ${verifyRes.awaitingApprovalOutcomes.join(", ")}.`
          : status === "INCONCLUSIVE"
            ? `Inconclusive outcome(s): ${verifyRes.inconclusiveOutcomes.join(", ")}.`
            : `Failed outcome(s): ${verifyRes.failedOutcomes.join(", ")} (repairs used: ${run.repairsUsed}/${maxTaskRepairs}).`,
    });
  }

  throw new RunError("repair-gave-up", `Goal '${goalId}' exhausted repair loop.`);
}

function seedInitiative(workDir: string, id: string, { title, text, message }: { title: string; text: string; message: string }): void {
  if (fs.existsSync(path.join(workDir, ".sdd", "initiatives", id, "context.yaml"))) return;
  initInitiative(workDir, { id, title });
  const { context, contextPath } = loadProject(workDir, { initiativeId: id });
  context.initiative.title = `${title} — ${text.slice(0, 140)}`;
  persistContext(workDir, context, contextPath);
  commitLocalCheckpoint(workDir, "init", message);
}

export function getGoalStatus(rootDir: string, goalId: string): {
  run: GoalRunRecord | null;
  proofs: OutcomeProofRecord[];
  approvals: GoalApprovalRecord[];
  planApprovals: PlanApprovalRecord[];
  groups: GoalGroupRecord[];
} {
  const project = loadProject(rootDir);
  const specOnly = loadGoalSpecOnly(rootDir, goalId);
  const store = new GoalStore(rootDir, project.config.project.id, specOnly.spec.id);
  try {
    const run = store.getRun(specOnly.spec.id);
    const proofs = run ? provenOutcomes(store, run) : [];
    const approvals = store.listApprovals(specOnly.spec.id);
    const planApprovals = store.listPlanApprovals(specOnly.spec.id);
    const groups = run ? store.listGroups(run.runId, run.planRevision) : [];
    return { run, proofs, approvals, planApprovals, groups };
  } finally {
    store.close();
  }
}

/**
 * Records an authoritative SQLite human approval for `gate_oss_adoption` bound to exact
 * `(runId, planRevision, specSha, verificationPlanSha, executionPlanSha)` and explicit manifest files. The newest approval
 * replaces the ones before it, with its files and hashes.
 */
export function approveGoalOssAdoption(opts: {
  rootDir: string;
  goalId: string;
  actor: string;
  allowedManifestFiles?: string[];
  /**
   * SHA-256 of lockfiles the person reviewed, by their path from the top of the repository. For those that cannot be read
   * entry by entry (`bun.lock`, `uv.lock`, ...). It does not extend `allowedManifestFiles`: when that is given, it has to name
   * these files too.
   */
  allowLockfileHashes?: Record<string, string>;
  notes?: string;
}): PlanApprovalRecord {
  const rootDir = path.resolve(opts.rootDir);
  const approvedLockfileHashes = readLockfileHashes(Object.entries(opts.allowLockfileHashes ?? {}));
  const lockfiles = Object.keys(approvedLockfileHashes);
  if (opts.allowedManifestFiles?.length) {
    const unlisted = lockfiles.filter((file) => !opts.allowedManifestFiles!.includes(file));
    if (unlisted.length > 0) {
      throw new RunError("settings", `--allow-manifests limits the changes to the files it names, and ${unlisted.map((f) => `'${f}'`).join(", ")} of --allow-lockfile-hash is not one of them. Add it there, or leave out --allow-manifests.`);
    }
  }
  const project = loadProject(rootDir);
  const store = new GoalStore(rootDir, project.config.project.id, opts.goalId);
  const lock = store.acquireOwnerLock();
  try {
    const bundle = loadGoalBundle(rootDir, opts.goalId);
    if (!bundle.verificationPlanSha) {
      throw new RunError("settings", `Goal '${opts.goalId}' has no approved verification_plan.yaml.`);
    }
    const loadedPlan = loadExecutionPlan(rootDir, bundle.spec.id, bundle.spec, bundle.specSha, bundle.verificationPlanSha);
    if (!loadedPlan) {
      throw new RunError("settings", `Goal '${opts.goalId}' has no plan.yaml to approve OSS proposals for.`);
    }
    if (!loadedPlan.plan.oss_proposals || loadedPlan.plan.oss_proposals.length === 0) {
      throw new RunError("settings", `Goal '${opts.goalId}' plan.yaml has no oss_proposals to approve.`);
    }
    const run = store.getRun(bundle.spec.id);
    if (!run) {
      throw new RunError("settings", `Goal '${opts.goalId}' has no run record yet. Approve gate_plan first.`);
    }
    const notesPayload =
      opts.allowedManifestFiles && opts.allowedManifestFiles.length > 0
        ? JSON.stringify({ allowedManifestFiles: opts.allowedManifestFiles, note: opts.notes ?? "" })
        : (opts.notes ?? null);
    return store.recordPlanApproval({
      goalId: bundle.spec.id,
      runId: run.runId,
      gateId: OSS_GATE_ID,
      planRevision: run.planRevision,
      specSha: bundle.specSha,
      verificationPlanSha: bundle.verificationPlanSha,
      executionPlanSha: loadedPlan.executionPlanSha,
      bindingJson: lockfiles.length > 0 ? canonicalJson({ approvedLockfileHashes }) : null,
      actor: opts.actor,
      notes: notesPayload,
    });
  } finally {
    lock.release();
    store.close();
  }
}

/**
 * Records an authoritative SQLite human approval bound to exact `runId`, `candidateSha`, `planRevision`,
 * `specSha`, `verificationPlanSha`, `executionPlanSha`, and `verifiedBaseSha`.
 * Promotion (`gate_6_promote` and `gate_open_pr`) strictly requires `status === "VERIFIED"`
 * and a live branch HEAD matching `candidateSha`. `gate_open_pr` is also bound to where the pull request goes.
 */
export function approveGoalGate(opts: {
  rootDir: string;
  goalId: string;
  gateId: string;
  actor: string;
  groupId?: string;
  notes?: string;
  /** For `gate_open_pr`: must be where the goal delivers. The approval holds only for that place. */
  deliveryProvider?: "github" | "gitlab";
  remote?: string;
  deliveryRunCmd?: DeliveryCommandRunner;
}): GoalApprovalRecord {
  const rootDir = path.resolve(opts.rootDir);
  const project = loadProject(rootDir);
  const store = new GoalStore(rootDir, project.config.project.id, opts.goalId);
  // Acquire coordinator ownership lock BEFORE loading goal.yaml + verification_plan.yaml to prevent stale approvals
  const lock = store.acquireOwnerLock();
  try {
    const bundle = loadGoalBundle(rootDir, opts.goalId);
    const run = store.getRun(bundle.spec.id);
    if (!run) {
      throw new RunError(
        "settings",
        `Cannot approve '${opts.gateId}' for goal '${opts.goalId}': no run exists yet. Run 'sdd goal run --id ${opts.goalId}' first.`,
      );
    }
    const loadedPlan = bundle.verificationPlanSha
      ? loadExecutionPlan(rootDir, bundle.spec.id, bundle.spec, bundle.specSha, bundle.verificationPlanSha)
      : null;
    const executionPlanSha = loadedPlan?.executionPlanSha ?? null;

    if (
      run.specSha !== bundle.specSha ||
      run.verificationPlanSha !== bundle.verificationPlanSha ||
      (run.executionPlanSha ?? null) !== executionPlanSha
    ) {
      throw new RunError(
        "settings",
        `Cannot approve '${opts.gateId}' for goal '${opts.goalId}': goal.yaml, verification_plan.yaml, or plan.yaml changed since last run. Re-run verification first.`,
      );
    }

    // Group oversize escape hatch (`gate_group_oversize`)
    if (opts.gateId === "gate_group_oversize") {
      if (!opts.groupId) {
        throw new RunError("settings", "Approving 'gate_group_oversize' requires --group <group-id>.");
      }
      const group = store.getGroup(run.runId, run.planRevision, opts.groupId);
      if (!group || !group.headSha) {
        throw new RunError("settings", `Group '${opts.groupId}' has no paused checkpoint to approve.`);
      }
      return store.recordApproval({
        ...groupOversizeApproval(run, group.groupHash, group.headSha),
        actor: opts.actor,
        notes: opts.notes,
      });
    }

    // Post-merge human_signoff outcome approval bound to persisted mergedSha!
    if (opts.gateId.startsWith("outcome:") && run.deliveryPhase === "post_merge_verifying" && run.mergedSha) {
      return store.recordApproval({
        goalId: bundle.spec.id,
        runId: run.runId,
        gateId: opts.gateId,
        actor: opts.actor,
        candidateSha: run.mergedSha,
        planRevision: run.planRevision,
        specSha: bundle.specSha,
        verificationPlanSha: bundle.verificationPlanSha!,
        executionPlanSha,
        notes: opts.notes,
      });
    }

    if ((opts.gateId === "gate_6_promote" || opts.gateId === OPEN_PR_GATE_ID) && run.status !== "VERIFIED") {
      throw new RunError(
        "settings",
        `Cannot approve promotion gate '${opts.gateId}' while goal status is '${run.status}' (must be 'VERIFIED' with all outcomes passing).`,
      );
    }
    if (!run.candidateSha) {
      throw new RunError(
        "settings",
        `Cannot approve '${opts.gateId}' for goal '${opts.goalId}': no frozen candidateSha exists yet. Run 'sdd goal run --id ${opts.goalId}' first.`,
      );
    }
    // Fail closed if goal worktree or branch evidence is missing, dirty, or diverged from verified candidateSha
    if (!run.worktreeDir || !run.branchName || !fs.existsSync(run.worktreeDir)) {
      throw new RunError(
        "environment",
        `Cannot approve '${opts.gateId}': goal worktree or branch evidence is missing (${run.worktreeDir ?? "none"}). Re-verify first.`,
      );
    }
    const live = inspectGoalBranch(rootDir, run.worktreeDir, run.branchName, run.baseSha);
    if (live.headSha !== run.candidateSha) {
      throw new RunError(
        "settings",
        `Cannot approve '${opts.gateId}': goal branch HEAD (${live.headSha.slice(0, 8)}) moved past verified candidateSha (${run.candidateSha.slice(0, 8)}). Re-verify first.`,
      );
    }
    let bindingJson: string | undefined;
    if (opts.gateId === OPEN_PR_GATE_ID) {
      if (run.deliveryMode !== "mode_b_pr") {
        throw new RunError("settings", `Goal '${opts.goalId}' is handed over locally and opens no PR. Approve 'gate_6_promote' instead.`);
      }
      refuseOtherDestination(run, opts);
      const destination = resolveDestination(rootDir, run, run.baseBranch, project.config.factory?.vcs?.provider, opts);
      if (run.prRepo && run.prRepo !== destination.repository) {
        throw new RunError("settings", `Remote '${destination.remote}' pointed to '${run.prRepo}' when the goal was verified, and now to '${destination.repository}'. Run the goal again first.`);
      }
      bindingJson = destinationBinding(destination);
    }
    return store.recordApproval({
      goalId: bundle.spec.id,
      runId: run.runId,
      gateId: opts.gateId,
      actor: opts.actor,
      bindingJson,
      candidateSha: run.candidateSha,
      planRevision: run.planRevision,
      specSha: bundle.specSha,
      verificationPlanSha: bundle.verificationPlanSha!,
      executionPlanSha,
      verifiedBaseSha: run.verifiedBaseSha ?? run.baseSha,
      notes: opts.notes,
    });
  } finally {
    lock.release();
    store.close();
  }
}

/**
 * The way out when a pull request cannot be delivered any more: closed, on another commit, or on another branch. The goal
 * goes back to before its delivery and keeps its verified candidate, so the next run checks it at no cost and publishes it
 * again. `deliveryProvider` and `remote` choose another destination, which needs a new `gate_open_pr`. Without an answer of
 * the provider nothing changes: a squash merge shows nowhere else, and the goal would be delivered twice.
 */
export function reopenGoalDelivery(opts: {
  rootDir: string;
  goalId: string;
  deliveryProvider?: "github" | "gitlab";
  remote?: string;
  fetchRemote?: boolean;
  deliveryRunCmd?: DeliveryCommandRunner;
}): GoalRunRecord {
  const rootDir = path.resolve(opts.rootDir);
  const project = loadProject(rootDir);
  assertGoalExists(rootDir, opts.goalId);
  const store = new GoalStore(rootDir, project.config.project.id, opts.goalId);
  const lock = store.acquireOwnerLock(); // Before goal.yaml is read
  try {
    const { spec } = loadGoalSpecOnly(rootDir, opts.goalId);
    const run = store.getRun(spec.id);
    if (!run) throw new RunError("settings", `Goal '${spec.id}' has not been run yet, so there is no delivery to reopen.`);
    if (run.mergedSha || (isDelivering(run) && run.deliveryPhase !== "pr_open")) {
      throw new RunError("settings", `Goal '${spec.id}' is already merged (${run.deliveryPhase}), so its delivery cannot be reopened. Start a new goal for what is left.`);
    }
    const elsewhere = run.deliveryMode === "mode_b_pr" && Boolean(opts.deliveryProvider || opts.remote);
    if (!isDelivering(run) && !elsewhere) throw new RunError("settings", `Goal '${spec.id}' has no pull request, so there is nothing to reopen.`);

    let stillOpen = false;
    if (isDelivering(run)) {
      const finishInstead = `Resume the goal to finish its delivery: sdd goal resume ${spec.id}`;
      let repository = run.prRepo;
      try {
        const here = resolveRemoteRepository(rootDir, run.prRemote ?? "origin", opts.deliveryRunCmd);
        if (!repository || here.endsWith(`/${repository}`)) repository = here; // Saved without its host by an earlier version
      } catch {
        // The remote is gone or was changed. The provider still knows the pull request
      }
      if (run.prId) {
        // Nobody may have looked since it was merged. Publishing it once more would be wrong then
        const seen = observePublishedPr({
          workDir: run.worktreeDir && fs.existsSync(run.worktreeDir) ? run.worktreeDir : rootDir,
          provider: run.prProvider === "gitlab" ? "gitlab" : "github",
          prId: run.prId,
          expectedHeadSha: run.prHeadSha ?? run.candidateSha ?? "",
          expectedRepo: repository ?? undefined,
          expectedTargetBranch: run.baseBranch,
          remote: run.prRemote ?? undefined,
          runCmd: opts.deliveryRunCmd,
        });
        if (seen.state === "error") throw new RunError("environment", `Cannot tell whether PR #${run.prId} is merged, so nothing was changed: ${seen.detail ?? "unknown error"}. Try again when the provider answers.`);
        if (seen.state === "merged") throw new RunError("settings", `PR #${run.prId} is merged. ${finishInstead}`);
        stillOpen = seen.state === "open";
      }
      if (targetWithCandidate(rootDir, run, repository, opts)) throw new RunError("settings", `Candidate ${run.candidateSha!.slice(0, 8)} is already merged into '${run.baseBranch}'. ${finishInstead}`);
    }
    // Resolved now, so a mistyped remote is refused here and not in the next run
    const destination = elsewhere
      ? resolveDestination(
          rootDir,
          { prProvider: opts.deliveryProvider ?? run.prProvider, prRemote: opts.remote ?? run.prRemote },
          run.baseBranch,
          project.config.factory?.vcs?.provider,
          { deliveryRunCmd: opts.deliveryRunCmd },
        )
      : null;
    const superseded = [...new Set([...supersededPrIdsOf(run), ...(run.prId ? [run.prId] : [])])].sort();
    // Numbers of another repository say nothing about the ones there
    const elsewhereNow = destination !== null && (destination.repository !== run.prRepo || destination.provider !== run.prProvider);
    return store.upsertRun({
      ...run,
      supersededPrIdsJson: elsewhereNow || superseded.length === 0 ? null : canonicalJson(superseded),
      ...(isDelivering(run)
        ? {
            status: "PREFLIGHT" as const,
            deliveryPhase: "none" as const,
            prId: null,
            prUrl: null,
            prHeadSha: null,
            problemCode: null,
            problemDetail: `Delivery reopened${run.prId ? ` (before: PR #${run.prId} ${run.prUrl ?? ""})` : ""}.${stillOpen ? ` PR #${run.prId} is still open: close it, or the provider refuses a new one for this branch.` : ""} Resume the goal to verify it and deliver it again.`,
          }
        : {}),
      ...(destination ? { prProvider: destination.provider, prRemote: destination.remote, prRepo: destination.repository } : {}),
    });
  } finally {
    lock.release();
    store.close();
  }
}
