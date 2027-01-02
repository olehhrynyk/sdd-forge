import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveWorktreesDir } from "../factory/concurrency.ts";
import { assertNoConflicts, assertOnBranch, editedBytes, editedPatch, exactOutput, ignoredInTheWay, type LeftoverPatch, listed, readInside, resetTo, samePatches, saveLeftovers, some, statInside, WITHOUT_HOOKS } from "../factory/leftovers.ts";
import { readLockfileHashes } from "../factory/lockfiles.ts";
import { reconciliationOfCandidate } from "../factory/merge-policy.ts";
import { needsChange, RunError, type ProblemCode } from "../factory/problems.ts";
import type { FactoryReconcileResult } from "../factory/reconcile-gate.ts";
import { ResourceGovernor } from "../factory/resource-governor.ts";
import { matchesAllowedOutputPath } from "../factory/scope-guard.ts";
import { persistContext } from "../factory/state-machine.ts";
import { quarantineAndResetCoordinatorWorktree } from "../factory/user-changes.ts";
import { prepareWorktree } from "../factory/worktree.ts";
import type { MockWorkerHandler } from "../factory/drivers/index.ts";
import type { WorkerDriver } from "../factory/types.ts";
import { initInitiative, loadProject } from "../loader.ts";
import { configuredRoleDrivers, type RoleFlag } from "../models.ts";
import { runCommand } from "../run-command.ts";
import { type ContainedExecutionContext, type ContainmentRequest, ContainerNotRemovedError, describeContained, enforcementTierOf, imageForKind, isolationIdentityOf, HOST_IDENTITY, noServiceOn, preflightContainedPlan, resolveContainedPolicy, sandboxConfigOf, SandboxUnavailableError } from "../sandbox/contained.ts";
import { inContainedRun } from "../sandbox/host-guard.ts";
import { captureManifest, changedSince } from "../sandbox/workspace-stage.ts";
import { buildAllowlistedVerificationEnv, findToolCommand, runToolCapability, type ToolCapabilityRunResult } from "../tools-runner.ts";
import type { FactoryDriverId, FactoryPresetId, LoadedProject } from "../types.ts";
import { changesBetween, commitCheckpoint, recoverHead } from "./branch-head.ts";
import {
  approveExecutionPlan,
  PLAN_GATE_ID,
  planOptionsOf,
  readArchitectDrafts,
  recordPlanEdit,
  runArchitectPlanner,
  type ArchitectResult,
  type PromotedPlan,
} from "./architect.ts";
import {
  attemptMergeOnlyBaseRefresh,
  checkCandidateAlreadyMerged,
  findFrozenCandidateMergedPr,
  findFrozenCandidatePr,
  observePublishedPr,
  probeRefreshMergeTree,
  publishFrozenCandidatePr,
  reconcileRefreshedHead,
  resolveDeliveryBase,
  resolveRemoteRepository,
  type DeliveryCommandRunner,
} from "./delivery.ts";
import { isArtifactOnlyEngine, SELF_ARTIFACT_KEY } from "./engines/artifacts.ts";
import { runManagedCodeNodeGroup, withStandaloneScratch } from "./engines/code-node.ts";
import {
  type DirectFixEngineOptions,
  groupOversizeApproval,
  installWorktreeLocalExcludes,
  runManagedDirectFixGroup,
} from "./engines/direct-fix.ts";
import { type FactoryEngineRunOptions, type FactoryEngineRunResult, freezeCleanCandidate, runManagedFactoryEngine, type SettledEngineFinding } from "./engines/factory.ts";
import { runManagedPocGroup } from "./engines/poc.ts";
import { currentArtifactOf, requireArtifactOf, reuseArtifact, savedArtifactOf, upstreamArtifactsOf } from "./group-artifacts.ts";
import {
  advanceBranch,
  assertLaneInPlace,
  assertOwnedGoalWorktree,
  budgetBell,
  checkoutProblem,
  commitExists,
  decisiveHalt,
  haltOfError,
  headOf,
  integrationState,
  isIn,
  type Lane,
  type LaneHalt,
  laneOf,
  mergeGroup,
  newLane,
  openLane,
  projectDirIn,
  refusedChanges,
  removeLane,
  runGit,
  snapshotCheckout,
  tipOf,
  withDetachedCheckout,
} from "./lanes.ts";
import { guidanceForRepair, observeBeforeRepair, observeFinished, type Oversight, resolveConflictWithAgents, resolvesConflicts, specialistLensesFor, takeSteeringNotes } from "./oversight.ts";
import { approveModeAGate, GROUP_PR_GATE_ID, type ModeAInputs, provenGroupOutcomes, reopenModeAGroup, runModeAGoal } from "./mode-a.ts";
import { artifactEdgeKey, computeGroupHash, type EffectiveOutcomes, loadExecutionPlan, nextBatch, topologicalSortGroups } from "./plan.ts";
import { resolveGoalSnapshots, resolverApprovalProblem, type ResolverSnapshots, snapshotDigestsOf, snapshotsFor } from "./resolvers.ts";
import { fingerprintRootCause, recordOutcomeFriction } from "./root-cause.ts";
import { globalStopFile, GlobalStopReached, globalStopReason, type StopClock, stopClock } from "./stop-clock.ts";
import { canonicalJson, loadGoalBundle, loadGoalSpecOnly, MAX_PARALLEL_GROUPS, normalizeSafeRepoRelPath, resolveConfinedNoSymlink, resolveGoalDir, sha256Text } from "./spec.ts";
import {
  type ApprovalQuery,
  activeRepairOf,
  activeRepairToJson,
  artifactDigestsOf,
  artifactDigestsToJson,
  assertExpectedCandidate,
  DEFAULT_GROUP_ID,
  describeExpired,
  GoalStore,
  integrationIntentOf,
  integrationIntentToJson,
  ownCommitsOf,
  pendingCombinationOf,
  pendingCombinationToJson,
  refreshIntentOf,
  refreshIntentToJson,
} from "./store.ts";
import type {
  GoalActiveRepair,
  GoalApprovalRecord,
  GoalDeliveryMode,
  GoalGroupRecord,
  GoalGroupSpec,
  GoalObserverEventRecord,
  GoalOssProposal,
  GoalPendingCombination,
  GoalRunRecord,
  GoalSpec,
  GoalStatus,
  GoalSteeringNoteRecord,
  LoadedGoalBundle,
  ObserverMode,
  OutcomeProofRecord,
  PlanApprovalRecord,
  RecordEvidenceMode,
  VerificationPlan,
} from "./types.ts";
import { type GoalUnattendedSpendGuard, resolveUnattendedPolicy, type RunEnd, type RunSource, UnattendedGuard, type UnattendedOptions, type UnattendedPolicy, type UnattendedRefusal } from "./unattended-limits.ts";
import { lacksRecording, provenWhereItRunsNow, verifyCandidateOutcomes } from "./verification.ts";
import { type GoalWakeupExpectation, staleWakeupReason } from "./wakeup-match.ts";

export const OSS_GATE_ID = "gate_oss_adoption";
export const OPEN_PR_GATE_ID = GROUP_PR_GATE_ID;
/** Hands the candidate over on this computer. */
export const LOCAL_HANDOFF_GATE_ID = "gate_6_promote";

interface GoalContainment extends ContainmentRequest {
  /** Left out: what the computer, the project, goal.yaml and the command line ask for is looked up. Null: on this computer. */
  contained?: ContainedExecutionContext | null;
  driverId?: FactoryDriverId;
  /** The driver itself, or those of some roles. Nobody has to look for their programs. */
  driver?: WorkerDriver;
  roleDrivers?: Record<string, FactoryDriverId>;
  roleDriverInstances?: Record<string, WorkerDriver>;
}

/**
 * Where a goal runs, found out before anything is counted, paid for or started. Throws `SandboxUnavailableError` when
 * containers were asked for and something for them is missing.
 */
function containmentOfGoal(rootDir: string, goalId: string, project: LoadedProject, opts: GoalContainment, runsAgents = true): ContainedExecutionContext | null {
  if (opts.contained !== undefined) return opts.contained;
  let spec: GoalSpec | undefined;
  let needsPlaywright = false;
  let withService: string | undefined;
  try {
    ({ spec } = loadGoalSpecOnly(rootDir, goalId));
    const bindings = loadGoalBundle(rootDir, goalId).verificationPlan?.bindings ?? [];
    needsPlaywright = bindings.some((b) => imageForKind(b.verification_kind) === "playwright");
    withService = bindings.find((b) => b.service_harness)?.outcome_id;
  } catch {
    // Whoever needs these files says what is wrong with them, before anything runs
  }
  const policy = resolveContainedPolicy({ rootDir, project: project.config.factory?.sandbox, goal: spec?.policy?.isolation, goalRemoteNode: spec?.policy?.remote_node, cli: opts });
  if (policy.tier === "host") return null;
  // Before an agent is paid, and not only when its work is to be verified
  if (policy.remote && withService !== undefined) throw new SandboxUnavailableError(noServiceOn(policy.remote, `The check of outcome '${withService}'`));
  const main = opts.driverId ?? project.config.factory?.driver ?? "mock";
  const byRole: Record<string, FactoryDriverId | undefined> = {
    ...(main === "mock" ? {} : configuredRoleDrivers(project.config)), ...Object.fromEntries(Object.entries(spec?.role_models ?? {}).map(([role, { driver }]) => [role, driver as FactoryDriverId | undefined])), ...opts.roleDrivers,
  };
  const drivers = !runsAgents || opts.driver ? [] : [main, ...Object.entries(byRole).flatMap(([role, id]) => (id && !opts.roleDriverInstances?.[role] ? [id] : []))];
  return preflightContainedPlan(policy, { rootDir, drivers: [...new Set(drivers)], needsPlaywright, labels: { goal: goalId } });
}

/** Whether goal.yaml names external resolvers. What is wrong with the file is said by whoever needs more of it. */
function asksResolvers(rootDir: string, goalId: string): boolean {
  try {
    return Boolean(loadGoalSpecOnly(rootDir, goalId).spec.resolvers?.length);
  } catch {
    return false;
  }
}

/** With one of `unattended`, `maxRuns24h` and `maxCost24hUsd` the limits of goals that nobody watches hold (`unattended-limits.ts`). */
export interface RunGoalOptions extends UnattendedOptions, ContainmentRequest, Pick<GoalContainment, "contained"> {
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
  /** `--max-parallel`: how many independent groups are built at once. Kept for the run, and wins over `policy.max_parallel_groups`. */
  maxParallelGroups?: number;
  allowSameVendorReview?: boolean;
  /** `--observer-mode`, for this run. Wins over `policy.observer_mode`. */
  observerMode?: ObserverMode;
  /** `--auto-resolve-conflicts`, for this run. Wins over `policy.auto_resolve_conflicts`. */
  autoResolveConflicts?: boolean;
  /** `--review-tie-breaker`, for this run. Wins over `policy.review_tie_breaker`. */
  reviewTieBreaker?: boolean;
  /** `--record-evidence`, for this run. Off when left out. The goal's files cannot turn it on. */
  recordEvidence?: RecordEvidenceMode;
  /** `--stop-at HH:MM`, for this run: from then on no group and no repair begins, and the goal is `PAUSED`. So does a file `STOP` in the goal's state folder. */
  stopAt?: string;
  noProofCache?: boolean;
  /** For a run that an event started: when the goal does not wait for exactly this pull request any more, nothing happens and nothing is counted. */
  expectedWakeup?: GoalWakeupExpectation;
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

export interface PlanGoalWithArchitectOptions extends UnattendedOptions, ContainmentRequest, Pick<GoalContainment, "contained"> {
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
  /** The limits of unattended goals did not let the run begin. `run` says so too, but nothing of that was saved. */
  unattendedRefusal?: UnattendedRefusal;
  /** Why the event that started the run is about something that is over. Nothing was done. */
  staleWakeup?: string;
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

/** The git object of `ref` in a commit. Null when it is a name for what a group made, and no file or folder of the project there. */
function artifactObjectAt(workDir: string, commitSha: string, ref: string): string | null {
  let relPath: string;
  try {
    relPath = normalizeSafeRepoRelPath(ref, "artifact");
  } catch {
    return null; // A name, not a path
  }
  // `./` because the project can be a folder of the repository
  const object = runGit(["rev-parse", "--verify", "--quiet", `${commitSha}:./${relPath}`], workDir);
  return object.ok ? object.stdout : null;
}

/** The scheduler has to read a `ref` as the digest below does, or it takes a name such as `src/v1.2` for a file nobody writes. */
export const refExistsInCommit = (workDir: string, commitSha: string, ref: string): boolean => artifactObjectAt(workDir, commitSha, ref) !== null;

/**
 * SHA-256 of what an artifact is in a commit. A `ref` that is a file or folder of the project is identified by its git
 * object. Any other `ref` is a name for what the group made, so it stands for the files in the group's `outputPaths`.
 */
export function computeArtifactDigestAtCommit(workDir: string, commitSha: string, ref: string, outputPaths: string[] = []): string {
  const commit = runGit(["rev-parse", "--verify", "--quiet", `${commitSha}^{commit}`], workDir);
  if (!commit.ok) throw new RunError("environment", `Cannot read the artifact '${ref}': commit ${commitSha} does not exist.`);
  const object = artifactObjectAt(workDir, commit.stdout, ref);
  if (object) return sha256Text(`git-obj:${object}`);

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
  const toWorkDir = (wtRoot: string): string => projectDirIn(opts.rootDir, wtRoot);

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

/**
 * Finishes what a crash left of bringing a group into the goal's branch, or takes it back. It has to come before anything
 * that looks at the worktree or resets it: between `update-ref` and `reset --hard` all of its files look changed, although
 * nobody touched them. What somebody did change since is saved as a patch first. `unclear` says why a person has to look,
 * and then nothing was changed.
 */
function reconcileIntegrations(
  rootDir: string,
  store: GoalStore,
  run: Pick<GoalRunRecord, "goalId" | "runId">,
  wt: { worktreeDir: string; workDir: string; branchName: string },
  onEvent?: (msg: string) => void,
): { unclear?: string; quarantinedPatchPath?: string } {
  let quarantinedPatchPath: string | undefined;
  /** What a person has to put right is a reason to stop here, and no error. */
  const refusalOf = (work: () => void): string | null => {
    try {
      work();
      return null;
    } catch (err) {
      if (err instanceof RunError && err.problem === "merge-refused") return err.message;
      throw err;
    }
  };
  // First of all, and also when nothing was being merged: a reset would lose the sides of a conflict, and the index is the only place that has them
  const conflicts = refusalOf(() => assertNoConflicts(wt.worktreeDir));
  if (conflicts) return { unclear: conflicts };
  for (const group of store.listGroups(run.runId)) {
    const intent = integrationIntentOf(group);
    if (!intent) continue;
    const tip = tipOf(wt.workDir, wt.branchName) ?? "";
    const state = integrationState(wt.workDir, tip, intent);
    if (state === "not_merged") {
      store.upsertGroup({ ...group, integrationIntentJson: null });
      continue;
    }
    if (state === "unclear") {
      const unclear =
        `Bringing group '${group.groupId}' into '${wt.branchName}' was interrupted, and the branch is now at ${tip.slice(0, 8)}: neither where it was (${intent.oldHeadSha.slice(0, 8)}) nor the merge of the group. ` +
        `Nothing was changed. Keep what you need of it, put the branch back with 'git reset --hard ${intent.oldHeadSha.slice(0, 12)}' in ${wt.workDir}, and resume.`;
      return { unclear, quarantinedPatchPath };
    }
    const refused = refusalOf(() => {
      const at = { tipSha: tip, branch: wt.branchName };
      // All of them before anything is reset
      const { clean, patches, unseen } = saveLeftovers(wt.worktreeDir, { ...at, oldSha: intent.oldHeadSha }, ({ kind, files, patch }) => {
        const saved = store.writeQuarantinePatch(`integration-recovery-${kind}-${group.groupId}`, patch);
        // What is only in the index can be what the crash left, so the others are the better one to name
        if (kind !== "staged" || !quarantinedPatchPath) quarantinedPatchPath = saved;
        onEvent?.(`[RECOVERY] Quarantined ${files.length} file(s) (${kind}) that were not as in the merge of group '${group.groupId}' -> ${saved}`);
      });
      if (!clean) resetTo(wt.worktreeDir, at, unseen, patches);
    });
    if (refused) return { unclear: refused, quarantinedPatchPath };
    const completed = completeIntegration(rootDir, store, run.goalId, { ...group, groupHash: intent.groupHash ?? group.groupHash }, tip);
    onEvent?.(`[RECOVERY] Group '${group.groupId}' was already merged (${tip.slice(0, 8)}) when the run was interrupted. Finished it.`);
    const kept = refusalOf(() => removeLaneOf(rootDir, store, completed, (file) => (quarantinedPatchPath ??= file), onEvent));
    if (kept) return { unclear: `Group '${group.groupId}' is part of '${wt.branchName}', but its own folder is still there: ${kept}`, quarantinedPatchPath };
  }
  return { quarantinedPatchPath };
}

/** Where a completed group is in the goal's branch. */
const shaOf = (group: GoalGroupRecord): string | null => group.integratedSha ?? group.headSha;

/**
 * The group is part of the goal's branch. When it was built without something that other groups brought there, nobody has
 * seen them together yet: that a test of the combination is owed is saved in the same step, and holds for whatever plan
 * comes later. Its folder goes after that (`removeLaneOf`), so a crash leaves at most something to tidy up.
 */
function completeIntegration(rootDir: string, store: GoalStore, goalId: string, group: GoalGroupRecord, integratedSha: string): GoalGroupRecord {
  // Asked of git and not of the plan: a group of an older plan, or one that comes later in this one, is in the branch as well
  const unseen = store
    .listGroups(group.runId)
    .filter((g) => g.groupId !== group.groupId && g.status === "completed" && !isArtifactOnlyEngine(g.engine) && isIn(rootDir, shaOf(g), integratedSha) && !(group.baseSha && isIn(rootDir, shaOf(g), group.baseSha)))
    .map((g) => g.groupId);
  const treeSha = runGit(["rev-parse", "--verify", `${integratedSha}^{tree}`], rootDir).stdout;
  return store.transaction(() => {
    const run = store.getRun(goalId)!;
    if (unseen.length > 0) {
      const known = pendingCombinationOf(run);
      // Groups that have passed together are not to blame when the next ones do not fit, so no repair may touch their files
      const unsettled = known && !(known.passedTreeSha && known.passedTreeSha === known.treeSha) ? known : null;
      store.upsertRun({
        ...run,
        pendingCombinationJson: pendingCombinationToJson({
          treeSha,
          outputPaths: [], // From the plan that is in force when the tests run
          groupIds: [...new Set([...(unsettled?.groupIds ?? []), group.groupId, ...unseen])].sort(),
          passedTreeSha: null,
          ...(unsettled?.migratedNeedsCheck ? { migratedNeedsCheck: true } : {}),
          updatedAt: new Date().toISOString(),
        }),
      });
    }
    return store.completeIntegratedGroup(group, integratedSha, { planRevision: group.planRevision, initiativeId: group.initiativeId });
  });
}

/**
 * Removes the lane of a completed group, and saves as patches what somebody left in its folder. Refuses a folder that is on
 * another branch, and a branch with commits that the goal's branch does not have: both would be lost.
 */
function removeLaneOf(rootDir: string, store: GoalStore, group: GoalGroupRecord, onSaved: (file: string) => void, onEvent?: (msg: string) => void): void {
  const lane = laneOf(group);
  if (!lane) return;
  const tip = tipOf(rootDir, lane.branchName);
  if (group.status === "completed" && tip && !isIn(rootDir, tip, shaOf(group)!)) {
    throw new RunError("merge-refused", `Branch '${lane.branchName}' was not removed, because it has commits since group '${group.groupId}' was merged (now ${tip.slice(0, 8)}). Rename or delete it, and resume.`);
  }
  removeLane(rootDir, lane, ({ kind, files, patch }) => {
    const saved = store.writeQuarantinePatch(`lane-${kind}-${group.groupId}`, patch);
    onSaved(saved);
    onEvent?.(`[RECOVERY] Quarantined ${files.length} file(s) (${kind}) that were left in the folder of group '${group.groupId}' -> ${saved}`);
  }, tip ?? undefined);
  store.upsertGroup({ ...group, worktreeDir: null, branchName: null });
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
/** The binding of an approval that lets a candidate leave: where it goes, and what is known about its data. */
const handoffBinding = (destination: DeliveryDestination | null, data: FactoryReconcileResult | null): string | undefined => {
  if (!data) return destination ? destinationBinding(destination) : undefined;
  return canonicalJson({ ...(destination ? (JSON.parse(destinationBinding(destination)) as object) : {}), dataReconcile: data.evidenceSha });
};
/** Null for a project without a `reconcile.yaml`. Looked at in the folder of the goal, where its code ran. */
const reconciliationOfGoal = (rootDir: string, run: Pick<GoalRunRecord, "worktreeDir" | "candidateSha">, candidateSha = run.candidateSha): FactoryReconcileResult | null =>
  reconciliationOfCandidate(rootDir, {
    ...(run.worktreeDir && fs.existsSync(run.worktreeDir) ? { folder: projectDirIn(rootDir, run.worktreeDir) } : {}),
    ...(candidateSha ? { candidateRef: candidateSha } : {}),
  });
const describeOpenData = (data: FactoryReconcileResult | null): string => (data && data.exitCode !== 0 ? ` The data reconciliation is open (${data.summary}): ${data.openPoints.join("; ")}.` : "");
const describeDestination = (d: DeliveryDestination): string => `branch '${d.targetBranch}' of '${d.repository}' (${d.provider}, remote '${d.remote}')`;

/** A goal keeps the destination it has: a different `--provider` or `--remote` on a resume would act on another repository. */
function refuseOtherDestination(run: GoalRunRecord | null, choice: DestinationChoice & { deliveryMode?: GoalDeliveryMode }): void {
  if (!run) return;
  const refuse = (flag: string, asked: string, saved: string): never => {
    if (run.deliveryMode === "mode_a_prs") throw new RunError("settings", `${flag} '${asked}' conflicts with '${saved}', where the PRs of goal '${run.goalId}' go. All its groups go to the same place, so that cannot change any more.`);
    throw new RunError("settings", `${flag} '${asked}' conflicts with '${saved}', where goal '${run.goalId}' delivers. To choose another destination: sdd goal reopen ${run.goalId} ${flag} ${asked}`);
  };
  if (choice.deliveryProvider && run.prProvider && choice.deliveryProvider !== run.prProvider) refuse("--provider", choice.deliveryProvider, run.prProvider);
  if (choice.remote && run.prRemote && choice.remote !== run.prRemote) refuse("--remote", choice.remote, run.prRemote);
  if (isDelivering(run) && choice.deliveryMode && choice.deliveryMode !== run.deliveryMode) {
    throw new RunError("settings", `Delivery mode '${choice.deliveryMode}' conflicts with '${run.deliveryMode}': goal '${run.goalId}' is being delivered (${run.deliveryPhase}).`);
  }
}

/** Groups have pull requests of their own. Such a goal never takes the way of one pull request (`continueDelivery`). */
const isModeA = (run: GoalRunRecord): boolean => run.deliveryMode === "mode_a_prs";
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
const handoffApprovalOf = (run: GoalRunRecord, candidateSha: string, destination: DeliveryDestination | null, data: FactoryReconcileResult | null, policyTtlHours?: number): ApprovalQuery => ({
  goalId: run.goalId,
  runId: run.runId,
  gateId: destination ? OPEN_PR_GATE_ID : LOCAL_HANDOFF_GATE_ID,
  candidateSha,
  planRevision: run.planRevision,
  specSha: run.specSha,
  verificationPlanSha: run.verificationPlanSha,
  executionPlanSha: run.executionPlanSha ?? null,
  verifiedBaseSha: run.baseSha,
  ...(destination || data ? { bindingJson: handoffBinding(destination, data) } : {}),
  ...(policyTtlHours !== undefined ? { maxTtlHours: policyTtlHours } : {}),
});

/** For how long a new approval counts: what goal.yaml says, or less when the person asks for that. */
function approvalTtlOf(gateId: string, policyHours: number | undefined, askedHours: number | undefined): number | undefined {
  if (gateId !== OPEN_PR_GATE_ID && gateId !== LOCAL_HANDOFF_GATE_ID) {
    if (askedHours !== undefined) throw new RunError("settings", `--expires-in is for approvals that let a candidate leave (${OPEN_PR_GATE_ID}, ${LOCAL_HANDOFF_GATE_ID}), not for '${gateId}'.`);
    return undefined;
  }
  if (askedHours !== undefined && policyHours !== undefined && askedHours > policyHours) {
    throw new RunError("settings", `--expires-in ${askedHours} is longer than the ${policyHours} hours that policy.approval_ttl_hours of goal.yaml allows.`);
  }
  return askedHours ?? policyHours;
}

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

// --- Goals that nobody watches ----------------------------------------------------------------------------------------

/** A run that counts in the last 24 hours, or that may not begin. */
interface UnattendedRun {
  refusal: UnattendedRefusal | null;
  spendGuard?: GoalUnattendedSpendGuard;
  /** Has to be called however the run ends. */
  end: (status: RunEnd) => void;
}

/** Counts a run before anything of the goal is changed. The caller holds the owner lock, so it is the only one of this goal. */
function beginUnattended(policy: UnattendedPolicy, run: { store: GoalStore; projectId: string; goalId: string; runId: string | null; source: RunSource; now: () => Date }): UnattendedRun {
  const { store, projectId, goalId, runId, source, now } = run;
  const stopped = globalStopReason(); // First, so that a stopped computer does not even get the database
  if (stopped) return { refusal: { kind: "stop", reason: stopped }, end: () => {} };
  const guard = new UnattendedGuard(policy, { now: () => now().getTime() });
  try {
    const admission = guard.reserveRun({ projectId, goalId, runId, source });
    if (!admission.ok) {
      const { kind, reason, nextWindowAt } = admission;
      guard.close();
      return { refusal: { kind, reason, nextWindowAt }, end: () => {} };
    }
    return {
      refusal: null,
      spendGuard: guard.spendGuardFor({ reservationId: admission.reservationId, projectId, goalId, localDbPath: store.dbPath }),
      end: (status) => {
        try {
          admission.finalize(status, store.getRun(goalId)?.runId);
        } catch {
          // It is in the window already, and whoever finds this program gone settles the rest
        } finally {
          guard.close();
        }
      },
    };
  } catch (err) {
    guard.close();
    throw err;
  }
}

/** A run that did not begin, for a goal that never had one. Nothing of it is saved. */
function unstartedRun(rootDir: string, goalId: string, now: () => Date): GoalRunRecord {
  const { spec, specSha } = loadGoalSpecOnly(rootDir, goalId);
  const at = now().toISOString();
  return {
    goalId: spec.id, runId: "", specSha, verificationPlanSha: null, planRevision: 1, baseBranch: spec.base_branch ?? "", baseSha: "", candidateSha: null, candidateTreeSha: null, verifiedBaseSha: null,
    deliveryPhase: "none", initiativeId: `goal-${spec.id}`, worktreeDir: null, branchName: null, status: "PREFLIGHT", repairsUsed: 0, baseRefreshesUsed: 0, spentUsd: 0, limitUsd: null, problemCode: null, problemDetail: null, createdAt: at, updatedAt: at,
  };
}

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
  let unattended: UnattendedRun | null = null;
  let ended: RunEnd = "failed";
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
    const policy = resolveUnattendedPolicy(opts, project.config.factory?.budgets);
    const contained = containmentOfGoal(rootDir, base.spec.id, project, opts); // Before the run is counted
    if (contained) opts.onEvent?.(`[CONTAINED] ${describeContained(contained)}`);
    unattended = policy && beginUnattended(policy, { store, projectId: project.config.project.id, goalId: base.spec.id, runId: existing?.runId ?? null, source: "plan", now });
    if (unattended?.refusal) {
      const { kind, reason } = unattended.refusal;
      throw kind === "stop" ? new GlobalStopReached(`${reason} Nothing was planned.`) : new RunError("budget", `${reason} Nothing was planned.`);
    }
    if (existing) {
      store.reconcileInterruptedPaidEffects(existing.runId);
    }
    const deliveryMode: GoalDeliveryMode = opts.deliveryMode ?? existing?.deliveryMode ?? "local_handoff";
    const baseBranch = resolveDefaultBaseBranch(
      rootDir,
      existing?.baseBranch ?? base.spec.base_branch ?? project.config.factory?.vcs?.base_branch,
    );
    const destination = deliveryMode !== "local_handoff" ? resolveDestination(rootDir, existing, baseBranch, project.config.factory?.vcs?.provider, opts) : null;
    const resolvedBase = resolveBaseForDelivery(rootDir, baseBranch, deliveryMode, {
      remote: destination?.remote,
      fetchRemote: opts.fetchRemote,
      runCmd: opts.deliveryRunCmd,
    });
    const planned = await inContainedRun(contained !== null, () => runArchitectPlanner({
      contained,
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
      unattendedGuard: unattended?.spendGuard,
      onEvent: opts.onEvent,
    }));
    ended = "completed";
    if (!destination) return planned;
    // The base came from this remote, so the pull request has to go there too
    return { ...planned, run: store.upsertRun({ ...planned.run, prProvider: destination.provider, prRemote: destination.remote, prRepo: destination.repository }) };
  } finally {
    unattended?.end(ended);
    lock.release();
    store.close();
  }
}

/**
 * Commits the approved checkers to the goal's branch, and nothing else. Doing it again after a crash or a refused commit does
 * no harm. The hook of the project gets them staged, as in any commit, and may refuse them. When it, or a filter, stages
 * something else than was approved, that is refused too, and the commit is made from the approved content all the same.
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
  const { unclear } = reconcileIntegrations(rootDir, store, run, wt);
  if (unclear) throw new RunError("merge-refused", `Not approved: ${unclear}`);
  const clean = () => quarantineAndResetCoordinatorWorktree(wt.worktreeDir, (tag, content) => store.writeQuarantinePatch(tag, content), "plan-checkers", wt.branchName);
  clean();
  const { candidateSha: before } = freezeCleanCandidate(wt.workDir);
  /** `git add` leaves out ignored files without a word, and a hook or a filter can change what is staged. */
  const assertApproved = (tree: string) => {
    for (const { relPath, content } of checkers) {
      const entry = runGit(["ls-tree", tree, "--", relPath], wt.workDir);
      const blob = runCommand(["git", "cat-file", "-p", `${tree}:./${relPath}`], { cwd: wt.workDir });
      if (!entry.ok || !/^100(?:644|755) blob /.test(entry.stdout) || blob.exitCode !== 0) {
        throw new RunError("check-failed", `Not approved: the checker '${relPath}' is missing from the commit on '${wt.branchName}'.`);
      }
      if (crypto.createHash("sha256").update(blob.stdout).digest("hex") !== sha256Text(content)) {
        throw new RunError("check-failed", `Not approved: the checker '${relPath}' was committed with other content than was approved. A commit hook or a git filter changes it.`);
      }
    }
  };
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
    // These are files of the project, so its hook may refuse them. It runs before, and not in, the commit: a hook can switch the branch
    const staged = runGit([...WITHOUT_HOOKS, "--literal-pathspecs", "add", "--", ...checkers.map(({ relPath }) => `./${relPath}`)], wt.workDir);
    if (!staged.ok) throw new RunError("environment", `git add failed in ${wt.workDir}: ${staged.stderr}`);
    if (!runGit(["diff", "--cached", "--quiet"], wt.workDir).ok) {
      const hook = runGit(["hook", "run", "--ignore-missing", "pre-commit"], wt.workDir);
      if (!hook.ok) throw new RunError("check-failed", `Not approved: the commit of the checkers was refused: ${hook.stderr || hook.stdout}`);
      assertApproved(exactOutput(wt.workDir, ["write-tree"]).toString().trim());
      commitCheckpoint(wt.workDir, {
        stage: "plan_checkers", message: `add ${checkers.length} approved checker(s)`, expectedBranch: wt.branchName, exactly: checkers.map(({ relPath, content }) => ({ file: relPath, content })),
      });
    }
    assertApproved("HEAD");
  } catch (err) {
    assertOnBranch(wt.workDir, wt.branchName); // A commit hook can have changed it, and then these resets would hit that branch
    clean();
    runGit(["reset", "--hard", before], wt.worktreeDir); // Our own commit, when it is not what was approved
    throw err;
  }
}

/**
 * Approves (`gate_plan`) the Architect's draft or, without one, the plan.yaml that a person wrote or edited. Its checks are
 * probed on `baseSha` and its new checkers are committed to the goal branch first, so a refused commit approves nothing.
 */
export async function approveGoalPlan(opts: GoalContainment & {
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
    // The checks were written by an agent, and this is the first time that they run
    const contained = opts.skipBaselineProbe && opts.contained === undefined ? null : containmentOfGoal(rootDir, opts.goalId, project, opts, false);
    return await inContainedRun(contained !== null, () => approveExecutionPlan({
      contained,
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
      installCheckers: (checkers) => installPlanCheckers(rootDir, store, opts.goalId, opts.governor ?? new ResourceGovernor({ enforcementTier: enforcementTierOf(contained) }), checkers),
    }));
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
  /** Trees of which the committed `.sdd/tools.yaml` has no `test_runner`. */
  withoutTestRunner: Set<string>;
  clock: StopClock;
  /** For a goal that nobody watches: every paid call has to ask it, too. */
  unattendedGuard?: GoalUnattendedSpendGuard;
  /** Where everything of the project runs. Null: on this computer. */
  contained: ContainedExecutionContext | null;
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
  if (isModeA(run) && !run.postMergeTreeSha) return provenGroupOutcomes(store, run);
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

/** `--max-parallel` as it was given. Undefined: what was given before, or else goal.yaml, stays in force. */
function askedParallelGroups(asked: number | undefined): Pick<GoalRunRecord, "maxParallelGroups"> {
  if (asked === undefined) return {};
  if (!Number.isInteger(asked) || asked < 1 || asked > MAX_PARALLEL_GROUPS) throw new RunError("settings", `The number of groups built at once must be a whole number from 1 to ${MAX_PARALLEL_GROUPS}, not '${asked}'.`);
  return { maxParallelGroups: asked };
}

/** One group after another, unless somebody asked for more. `factory.max_parallel_workers` is about something else. */
const parallelGroupsOf = (run: GoalRunRecord | null, spec: GoalSpec): number => run?.maxParallelGroups ?? spec.policy?.max_parallel_groups ?? 1;

/** Such a goal must not run as one without a plan, also when its plan.yaml is gone. */
const hasBeenPlanned = (store: GoalStore, run: GoalRunRecord): boolean =>
  Boolean(run.hasEverHadPlan || run.executionPlanSha) || store.listPlanApprovals(run.goalId).length > 0 || store.listGroups(run.runId).length > 0;

const WITH_CANDIDATE: ReadonlySet<GoalStatus> = new Set(["READY_FOR_VERIFICATION", "VERIFYING", "VERIFIED", "INCONCLUSIVE", "HANDED_OFF"]);

/** False for a goal of which no group changed code: its candidate is the base itself, and so is part of whatever the base branch becomes. */
const hasOwnCommits = (run: Pick<GoalRunRecord, "baseSha">, candidateSha: string): boolean => candidateSha !== run.baseSha;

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
/** The repair of a combination of groups is not about an outcome: other groups may still be waiting to be built. */
const isAboutCombination = (repair: GoalActiveRepair | null): boolean => Boolean(repair?.combinedGroupIds);

/** Who runs the project's own tests, in the goal's database. */
const COMBINED_TESTS = "__combined_tests__";
const COMBINED_TESTS_TIMEOUT_MS = 10 * 60_000;

/** Only exactly the files that the tests passed on count, where they would run now, and nothing that an earlier version said about them. */
const isSettled = (owed: GoalPendingCombination | null, treeSha: string | null, contained: ContainedExecutionContext | null): boolean =>
  !owed || (!owed.migratedNeedsCheck && owed.passedTreeSha !== null && owed.passedTreeSha === treeSha && (owed.passedIsolationIdentity ?? HOST_IDENTITY) === isolationIdentityOf(contained));
/** For the record of a test that has passed. On this computer there is nothing to say, as before there were containers. */
const passedWhere = (contained: ContainedExecutionContext | null): Pick<GoalPendingCombination, "passedIsolationIdentity"> => (contained ? { passedIsolationIdentity: contained.identity } : {});

/** Why a file with settings in a checkout does not say what was committed. Null when it does, also when neither has it. */
function settingsProblem(testDir: string, commitSha: string, file: string, repoDir: string): string | null {
  const [entry] = listed(exactOutput(repoDir, ["ls-tree", "-z", commitSha, "--", `./${file}`]));
  const stat = statInside(testDir, file);
  if (!entry) return stat ? "is there, but not in the commit" : null;
  if (!stat) return "is missing";
  if (!/^100(?:644|755) blob /.test(entry)) return "is no ordinary file in the commit";
  if (!stat.isFile()) return "is no ordinary file any more";
  const sha256 = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");
  const bytes = readInside(testDir, file)!;
  if (sha256(bytes) !== sha256(exactOutput(repoDir, ["cat-file", "blob", `${commitSha}:./${file}`]))) return "does not have the bytes that were committed";
  try {
    const settings: unknown = Bun.YAML.parse(bytes.toString("utf8")) ?? {}; // An empty file is one without settings
    return typeof settings === "object" && !Array.isArray(settings) ? null : "has no settings in it";
  } catch (err) {
    return `is no valid YAML (${messageOf(err)})`;
  }
}

/**
 * Why "this project has no tests" cannot be believed in a checkout: a file is missing there, or its settings are not the committed
 * ones. `repoDir` has the commit, when the checkout is a copy that does not know it.
 */
function incompleteCheckout(testDir: string, commitSha: string, files: ReadonlyMap<string, string> = snapshotCheckout(testDir), repoDir = testDir): string | null {
  const settings = [".sdd/tools.yaml", ".sdd/config.yaml"].flatMap((file) => {
    const problem = settingsProblem(testDir, commitSha, file, repoDir);
    return problem ? [`'${file}' ${problem}`] : [];
  });
  const missing = [...files].filter(([, state]) => state === "missing").map(([file]) => `'${file}' is missing`);
  const problems = [...new Set([...settings, ...missing])];
  return problems.length === 0 ? null : `The checkout for the tests is not what was committed in ${commitSha.slice(0, 8)}, or cannot be read, so nobody knows what they would say: ${some(problems)}. Look for a sparse checkout, a git filter, or line ends that git converts (\`.sdd/*.yaml -text\` in .gitattributes turns that off), and resume.`;
}

/**
 * Whether the project has tests to run at a commit, or nobody can say. Asked of a checkout of that commit and never of a folder where somebody
 * works: there the file can be another one than is delivered, without git saying so (`--assume-unchanged`).
 */
async function mayHaveTestRunner(s: GoalSession, runId: string, commitSha: string, treeSha: string): Promise<boolean> {
  if (s.withoutTestRunner.has(treeSha)) return false;
  return withDetachedCheckout(s.rootDir, runId, COMBINED_TESTS, commitSha, async (testDir) => {
    const { skippedReason } = findToolCommand(testDir, "test_runner"); // First: what it has read is looked at after that
    return incompleteCheckout(testDir, commitSha) !== null || !skippedReason;
  });
}

/**
 * Runs the project's own tests on a commit, in a checkout of its own with none of this program's secrets. What they are, and
 * how the checkout is set up, is read there too. Null when the project has none. `changed` says why the result does not
 * count: at the end the checkout has to be still exactly that commit. `notReady`: the setup failed.
 */
const runCombinedTests = async (
  s: GoalSession, runId: string, commitSha: string, treeSha: string, onStart?: (command: string) => void,
): Promise<{ command: string; notReady: string | null; tests: ToolCapabilityRunResult | null; changed: string | null } | null> => {
  const { rootDir, opts, contained } = s;
  if (s.withoutTestRunner.has(treeSha)) return null;
  if (contained) return runCombinedTestsContained(s, contained, runId, commitSha, treeSha, onStart);
  return withDetachedCheckout(rootDir, runId, COMBINED_TESTS, commitSha, async (testDir) => {
    const pristine = snapshotCheckout(testDir); // Before anything of the project has run here
    const { command, skippedReason } = findToolCommand(testDir, "test_runner");
    const incomplete = incompleteCheckout(testDir, commitSha, pristine);
    if (incomplete) return { command, notReady: incomplete, tests: null, changed: null };
    const { env } = buildAllowlistedVerificationEnv();
    const changedBy = (what: string): string | null => {
      const problem = checkoutProblem(testDir, commitSha, treeSha, pristine);
      return problem && `${what}: ${problem}`;
    };
    if (skippedReason) {
      if (s.withoutTestRunner.size === 0) opts.onEvent?.(NO_TEST_RUNNER);
      s.withoutTestRunner.add(treeSha);
      return null;
    }
    onStart?.(command);
    const nothing = { command, notReady: null, tests: null, changed: null };
    const before = changedBy("a new checkout is not what was committed");
    if (before) return { ...nothing, changed: before };
    const setupProblem = await prepareWorktree(rootDir, testDir, opts.onEvent, { env });
    const after = changedBy("worktree_setup changed the checkout");
    if (after || setupProblem) return { ...nothing, changed: after, notReady: setupProblem };
    const tests = await runToolCapability(testDir, "test_runner", { timeoutMs: COMBINED_TESTS_TIMEOUT_MS, env, goalId: opts.goalId, maxConcurrency: s.governor.recommendedConcurrency(testDir, 4) });
    if (!tests.ran) return { ...nothing, notReady: `The tests did not run: ${tests.skippedReason}.` };
    return { ...nothing, tests, changed: changedBy(`'${command}' changed the checkout`) };
  });
};

/**
 * The same in containers without a network, on a copy that does not know the repository. What it was before is kept here: git
 * in the copy cannot be asked afterwards, because the tests could write to it.
 */
const runCombinedTestsContained = (s: GoalSession, contained: ContainedExecutionContext, runId: string, commitSha: string, treeSha: string, onStart?: (command: string) => void): ReturnType<typeof runCombinedTests> => {
  const { rootDir, opts } = s;
  s.governor.assertDiskHeadroom(rootDir);
  return withStandaloneScratch({ workDir: rootDir, baseSha: commitSha, label: `combined-${runId}` }, async ({ top, cwd }) => {
    const pristine = captureManifest(top); // Before anything of the project has run here
    const { command, skippedReason } = findToolCommand(cwd, "test_runner");
    const nothing = { command, notReady: null, tests: null, changed: null };
    const incomplete = incompleteCheckout(cwd, commitSha, new Map(), rootDir);
    if (incomplete) return { ...nothing, notReady: incomplete };
    const changedBy = (what: string): string | null => {
      const changed = changedSince(pristine, top);
      return changed.length > 0 ? `${what}: files of the commit were changed: ${some(changed)}` : null;
    };
    if (skippedReason) {
      if (s.withoutTestRunner.size === 0) opts.onEvent?.(NO_TEST_RUNNER);
      s.withoutTestRunner.add(treeSha);
      return null;
    }
    onStart?.(command);
    const setupProblem = await prepareWorktree(rootDir, cwd, opts.onEvent, { contained, scratchTop: top });
    const after = changedBy("worktree_setup changed the checkout");
    if (after || setupProblem) return { ...nothing, changed: after, notReady: setupProblem };
    const tests = await runToolCapability(cwd, "test_runner", {
      timeoutMs: COMBINED_TESTS_TIMEOUT_MS, goalId: opts.goalId, maxConcurrency: s.governor.recommendedConcurrency(rootDir, 4), contained, scratchTop: top, stateRootDir: rootDir,
    });
    if (!tests.ran) return { ...nothing, notReady: `The tests did not run: ${tests.skippedReason}.` };
    return { ...nothing, tests, changed: changedBy(`'${command}' changed the checkout`) };
  });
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
  // Validate unattended policy & global-state confinement BEFORE initializing ResourceGovernor (which can touch global state)
  const policy = resolveUnattendedPolicy(opts, project.config.factory?.budgets);
  const store = new GoalStore(rootDir, project.config.project.id, opts.goalId, now);
  // Acquire coordinator ownership lock BEFORE loading any YAML or mutating state (Slice 1)
  const lock = store.acquireOwnerLock();
  let unattended: UnattendedRun | null = null;
  let ended: RunEnd = "failed";
  try {
    const existing = store.getRun(opts.goalId);
    const asItIs = (): GoalCoordinatorResult => (existing ? resultOf(store, existing, provenOutcomes(store, existing)) : resultOf(store, unstartedRun(rootDir, opts.goalId, now), []));
    if (opts.expectedWakeup) {
      const staleWakeup = staleWakeupReason(existing, existing ? store.listGroups(existing.runId, existing.planRevision) : [], opts.expectedWakeup);
      if (staleWakeup) return { ...asItIs(), staleWakeup };
    }
    refuseOtherDestination(existing, opts);
    // A goal that is being delivered never gets to plan changes, quarantine, budget or an engine
    if (existing?.deliveryPhase === "delivered") return asItIs();

    // Before the run is counted: one that cannot begin must not use up a place
    let contained: ContainedExecutionContext | null;
    try {
      contained = containmentOfGoal(rootDir, opts.goalId, project, opts);
    } catch (err) {
      if (!(err instanceof SandboxUnavailableError)) throw err;
      const { status, problemCode, reason } = haltOfError(opts.goalId, err);
      const refused = asItIs();
      // Not saved either, as below: where the run goes on is still the same
      return { ...refused, run: { ...refused.run, status, problemCode, problemDetail: `${reason} Nothing was changed.` } };
    }
    unattended = policy && beginUnattended(policy, { store, projectId: project.config.project.id, goalId: opts.goalId, runId: existing?.runId ?? null, source: opts.expectedWakeup ? "wake" : "run", now });
    if (unattended?.refusal) {
      const { kind, reason } = unattended.refusal;
      const refused = asItIs();
      // Not saved: the status of a run says where it goes on, and this one did not even begin
      const run: GoalRunRecord = {
        ...refused.run, ...(isDelivering(refused.run) ? {} : { status: "PAUSED" as const }), problemCode: kind === "stop" ? "run-interrupted" : "budget",
        problemDetail: `${reason} Nothing was changed. Go on ${kind === "stop" ? "once the file is gone" : "then"} with: sdd goal resume ${opts.goalId}`,
      };
      return { ...refused, run, unattendedRefusal: unattended.refusal };
    }
    if (contained) opts.onEvent?.(`[CONTAINED] ${describeContained(contained)}`);
    const governor = opts.governor ?? new ResourceGovernor({ onWaiting: opts.onEvent, enforcementTier: enforcementTierOf(contained, asksResolvers(rootDir, opts.goalId)) });
    const clock = stopClock({ stateDir: store.stateDir, goalId: opts.goalId, stopAt: opts.stopAt, now, globalStopFile: policy ? globalStopFile() : undefined });
    if (clock.stopTime) opts.onEvent?.(`[GOAL] From ${clock.stopTime.toLocaleString()} on no group and no repair begins (--stop-at ${opts.stopAt}).`);
    if (policy) opts.onEvent?.(`[GOAL] Unattended: all such goals together may begin ${policy.maxRuns24h} run(s) and spend $${policy.maxCost24hUsd.toFixed(2)} in 24 hours.`);
    const session: GoalSession = { opts, now, rootDir, project, governor, store, withoutTestRunner: new Set(), clock, unattendedGuard: unattended?.spendGuard, contained };
    const goOn = inContainedRun(contained !== null, () =>
      existing && isDelivering(existing) ? (isModeA(existing) ? continueModeA(session, existing) : continueDelivery(session, existing)) : buildAndVerify(session, existing));
    const result = await goOn.catch((err: unknown) => {
      const run = store.getRun(opts.goalId);
      if (run && (err instanceof SandboxUnavailableError || err instanceof ContainerNotRemovedError)) {
        const { status, problemCode, reason } = haltOfError(opts.goalId, err);
        return resultOf(store, store.upsertRun({ ...run, status, problemCode, problemDetail: reason, spentUsd: store.totalCommittedSpendUsd(run.runId) }), provenOutcomes(store, run));
      }
      if (!(err instanceof GlobalStopReached) || !run) throw err;
      // As a pause before a group: whatever was finished is saved, and the phase of the delivery stays
      const problemDetail = `${err.message} Remove the file and go on with: sdd goal resume ${opts.goalId}`;
      return resultOf(store, store.upsertRun({ ...run, status: "PAUSED", problemCode: null, problemDetail, spentUsd: store.totalCommittedSpendUsd(run.runId) }), provenOutcomes(store, run));
    });
    ended = "completed";
    return result;
  } finally {
    unattended?.end(ended);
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

type Halt = Required<Pick<GoalRunRecord, "status" | "problemCode" | "problemDetail">>;

/** The stage of the checkpoint that a goal without a plan makes on the candidate that failed. */
const REPAIR_PENDING = "repair_pending";
const NO_TEST_RUNNER = "[GOAL] No project test_runner configured; relying on declared outcomes after parallel batch integration.";

/**
 * Before a goal is handed over, published or delivered. It can still owe the test of its combination: an earlier version did
 * not know that it is owed, and what is merged can be other files than the candidate. The test runs on the frozen commit and
 * starts no agent. `halt` says why the goal must not go on; the caller keeps the phase, so nothing is ever built again.
 */
async function settleCombination(s: GoalSession, run: GoalRunRecord, commitSha: string): Promise<{ run: GoalRunRecord; halt?: Halt }> {
  const owed = pendingCombinationOf(run);
  if (!owed) return { run };
  const tree = runGit(["rev-parse", "--verify", "--quiet", `${commitSha}^{tree}`], s.rootDir);
  if (!tree.ok) return { run, halt: { status: "ENVIRONMENT_FAILURE", problemCode: "environment", problemDetail: `The combination of the groups cannot be tested: commit ${commitSha.slice(0, 8)} is not here.` } };
  const treeSha = tree.stdout;
  if (isSettled(owed, treeSha, s.contained)) return { run };

  const on = `the combination of the groups ${owed.groupIds.map((id) => `'${id}'`).join(", ")} at ${commitSha.slice(0, 8)}`;
  const tested = await runCombinedTests(s, run.runId, commitSha, treeSha, () => s.opts.onEvent?.(`[GOAL] Running the tests of ${on}.`));
  if (!tested) return { run };
  const { command, notReady, tests, changed } = tested;
  if (changed) return { run, halt: { status: "WAITING_FOR_HUMAN", problemCode: "check-failed", problemDetail: `The tests of ${on} do not count, because they did not run on exactly that commit. ${changed}.` } };
  if (!tests || tests.missingBinary) {
    return { run, halt: { status: "ENVIRONMENT_FAILURE", problemCode: "environment", problemDetail: notReady ?? `'${command}' (test_runner in .sdd/tools.yaml) was not found. ${tests?.outputTail ?? ""}`.trim() } };
  }
  if (!tests.ok) {
    return { run, halt: { status: "WAITING_FOR_HUMAN", problemCode: "tests-failed", problemDetail: `'${command}' (test_runner in .sdd/tools.yaml) fails on ${on}, so the goal is not delivered. ${tests.outputTail.slice(-600)}`.trim() } };
  }
  const { migratedNeedsCheck: _settled, passedIsolationIdentity: _earlier, ...combination } = owed;
  return { run: s.store.upsertRun({ ...run, pendingCombinationJson: pendingCombinationToJson({ ...combination, treeSha, passedTreeSha: treeSha, ...passedWhere(s.contained), updatedAt: s.now().toISOString() }) }) };
}

/** Tests that fail on what was merged. A computer without the tool, or a checkout that was changed, says nothing about the goal. */
export function recordCombinationFriction(store: GoalStore, run: GoalRunRecord, halt: Pick<GoalRunRecord, "problemCode" | "problemDetail">, mergedSha: string): void {
  if (halt.problemCode !== "tests-failed") return;
  const cause = fingerprintRootCause({ summary: halt.problemDetail ?? "", problemCode: halt.problemCode });
  store.recordFrictionEvent({
    goalId: run.goalId, runId: run.runId, eventKind: "post_merge_failure", problemCode: halt.problemCode,
    rootCauseFingerprint: cause.fingerprint, rootCauseCategory: cause.category, preventableAt: cause.preventableAt,
    metadata: { reason: "combined_tests", planRevision: run.planRevision, deliveryMode: run.deliveryMode ?? "local_handoff", subjectSha: mergedSha },
  });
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
    governor: s.governor,
    recordEvidence: opts.recordEvidence,
    isEscalation: true, // Nothing is built after a merge, so a person has to look
    contained: s.contained,
    onEvent: opts.onEvent,
  });
  // Whatever the verdict is: from now on the goal is judged by the merged tree and not by the candidate
  const postMergeTreeSha = verified.treeSha;
  if (verified.status === "VERIFIED") {
    const combination = await settleCombination(s, run, mergedSha);
    run = combination.run;
    if (combination.halt) {
      run = store.transaction(() => {
        recordCombinationFriction(store, run, combination.halt!, mergedSha);
        return store.upsertRun({ ...run, deliveryPhase: "post_merge_verifying", postMergeTreeSha, ...combination.halt });
      });
      return resultOf(store, run, verified.proofs);
    }
    run = store.finishRun({ ...run, deliveryPhase: "delivered", status: "DELIVERED", postMergeTreeSha, problemCode: null, problemDetail: null }, verified.proofs);
    return resultOf(store, run, verified.proofs);
  }
  const waiting = verified.status === "WAITING_FOR_HUMAN";
  const inconclusive = verified.status === "INCONCLUSIVE";
  run = store.transaction(() => {
    recordOutcomeFriction(store, run, "post_merge_failure", verified.proofs, { subjectSha: mergedSha });
    return store.upsertRun({
      ...run,
      deliveryPhase: "post_merge_verifying",
      postMergeTreeSha,
      status: inconclusive ? "INCONCLUSIVE" : "WAITING_FOR_HUMAN",
      problemCode: inconclusive ? "outcome-inconclusive" : waiting ? "other" : "outcome-failed",
      problemDetail: waiting
        ? `Post-merge human sign-off required on merged commit ${mergedSha.slice(0, 8)} for: ${verified.awaitingApprovalOutcomes.join(", ")}.`
        : `Post-merge verification ${verified.status} on ${mergedSha.slice(0, 8)}: ${[...verified.failedOutcomes, ...verified.inconclusiveOutcomes].join(", ")}.`,
    });
  });
  return resultOf(store, run, verified.proofs);
}

class ApprovalExpiredDuringMutation extends Error {
  constructor(
    readonly expired: GoalApprovalRecord | null,
    readonly action: "push" | "create_pr",
  ) {
    super("approval expired before outbound mutation");
  }
}

/** Pushes the frozen candidate and opens its pull request. The caller has saved the phase `pr_open`, so a crash in here is reconciled. */
function publishCandidate(
  s: GoalSession,
  run: GoalRunRecord,
  bundle: ReadyBundle,
  destination: DeliveryDestination,
  publishOpts: { initialHandoff?: boolean } = {},
): GoalRunRecord {
  const { store, opts } = s;
  if (!run.candidateSha || !run.branchName || !run.worktreeDir) {
    throw new RunError("environment", `Cannot publish the PR of '${run.goalId}': missing candidate/branch metadata.`);
  }
  const policyTtl = bundle.spec.policy?.approval_ttl_hours;
  const approval = handoffApprovalOf(run, run.candidateSha, destination, reconciliationOfGoal(s.rootDir, run), policyTtl);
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
      beforeMutate: (action) => {
        if (!store.hasCurrentApproval(approval)) {
          throw new ApprovalExpiredDuringMutation(store.expiredApproval(approval), action);
        }
      },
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
    if (err instanceof ApprovalExpiredDuringMutation) {
      const reason = err.expired
        ? describeExpired(err.expired, policyTtl)
        : `Nobody approved (${OPEN_PR_GATE_ID}) a PR to ${describeDestination(destination)}.`;
      if (err.action === "push" && publishOpts.initialHandoff) {
        // Nothing left the machine yet, so the verified candidate stays ready for a fresh approval
        return store.upsertRun({
          ...run,
          deliveryPhase: "none",
          prId: null,
          prUrl: null,
          prHeadSha: null,
          status: "VERIFIED",
          problemCode: null,
          problemDetail: `All ${outcomes.length} outcome(s) verified on ${run.candidateSha.slice(0, 8)}. ${reason} Run 'sdd goal approve --id ${run.goalId} --gate ${OPEN_PR_GATE_ID} --actor <name>' to publish a PR to ${describeDestination(destination)}.`,
        });
      }
      // Branch may already be pushed or we are recovering a prior intent; keep `pr_open` so crash recovery reconciles cleanly
      return store.upsertRun({
        ...run,
        deliveryPhase: "pr_open",
        status: "WAITING_FOR_HUMAN",
        problemCode: "merge-refused",
        problemDetail: `No PR was published. ${reason} To deliver again: sdd goal reopen ${run.goalId}`,
      });
    }
    return store.upsertRun({
      ...run,
      deliveryPhase: "pr_open",
      status: "ENVIRONMENT_FAILURE",
      problemCode: "environment",
      problemDetail: `Failed to publish PR: ${messageOf(err)}`,
    });
  }
}

/** The pull request that a run opened before it was interrupted, and did not get to save. */
const findInterruptedPr = ({ rootDir, opts }: GoalSession, run: GoalRunRecord, destination: DeliveryDestination) =>
  run.candidateSha && run.branchName
    ? findFrozenCandidatePr({
        workDir: run.worktreeDir && fs.existsSync(run.worktreeDir) ? run.worktreeDir : rootDir,
        branchName: run.branchName, candidateSha: run.candidateSha, baseBranch: run.baseBranch, provider: destination.provider, remote: destination.remote,
        expectedRepo: destination.repository, supersededPrIds: supersededPrIdsOf(run), runCmd: opts.deliveryRunCmd,
      })
    : null;

/** A merged pull request of this exact frozen candidate whose number an interrupted run did not get to save. */
const findInterruptedMergedPr = ({ rootDir, opts }: GoalSession, run: GoalRunRecord, destination: DeliveryDestination) =>
  run.candidateSha && run.branchName
    ? findFrozenCandidateMergedPr({
        workDir: run.worktreeDir && fs.existsSync(run.worktreeDir) ? run.worktreeDir : rootDir,
        branchName: run.branchName, candidateSha: run.candidateSha, baseBranch: run.baseBranch, provider: destination.provider, remote: destination.remote,
        expectedRepo: destination.repository, supersededPrIds: supersededPrIdsOf(run), runCmd: opts.deliveryRunCmd,
      })
    : null;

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
  const loadedPlan = loadExecutionPlan(rootDir, bundle.spec.id, bundle.spec, bundle.specSha, bundle.verificationPlanSha, planOptionsOf(s.project));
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
  const policyTtl = bundle.spec.policy?.approval_ttl_hours;
  const verifyMerge = (mergedSha: string | null) => {
    run = store.upsertRun({ ...run, mergedSha, deliveryPhase: "post_merge_verifying", status: "POST_MERGE_VERIFYING", problemCode: null, problemDetail: null });
    return verifyAfterMerge(s, run, bundle);
  };
  /** Before other people merge it. What was merged already is tested as it is there. */
  const untestedCandidate = async (what: string): Promise<GoalCoordinatorResult | null> => {
    const { run: tested, halt } = await settleCombination(s, run, run.candidateSha ?? "");
    run = tested;
    return halt ? stay(halt.status, halt.problemCode, `${what} ${halt.problemDetail} ${reopen}`) : null;
  };

  /** What was verified on this computer, or in another image, is verified again where the goal runs now, before it leaves. */
  const unprovenHere = async (): Promise<GoalCoordinatorResult | null> => {
    const candidateSha = run.candidateSha ?? "";
    const proven = provenOutcomes(store, run);
    const isProvenHere = provenWhereItRunsNow(proven, bundle.verificationPlan, s.contained);
    if (isProvenHere && !lacksRecording(store, proven, bundle.verificationPlan, opts.recordEvidence, { candidateSha, groupId: null, contained: s.contained })) return null;
    opts.onEvent?.(`[GOAL] ${candidateSha.slice(0, 8)} ${isProvenHere ? "has no recording of every browser check" : "was verified somewhere else than the goal runs now"}, so it is verified again before it is published.`);
    const verified = await verifyCandidateOutcomes({
      rootDir, store, spec: bundle.spec, specSha: bundle.specSha, plan: bundle.verificationPlan, verificationPlanSha: bundle.verificationPlanSha, planRevision: run.planRevision, candidateSha, runId: run.runId,
      executionPlanSha: run.executionPlanSha ?? null, verifiedBaseSha: run.verifiedBaseSha, noProofCache: opts.noProofCache, now: s.now, governor: s.governor, recordEvidence: opts.recordEvidence, isEscalation: true,
      contained: s.contained, onEvent: opts.onEvent,
    });
    if (verified.status === "VERIFIED") return null;
    const why = verified.proofs.filter((p) => p.verdict !== "PASS").map((p) => `${p.outcomeId}: ${p.summary}`).join("; ");
    return stay("WAITING_FOR_HUMAN", verified.status === "INCONCLUSIVE" ? "outcome-inconclusive" : "outcome-failed", `No PR was published. The candidate is ${verified.status} where the goal runs now. ${why} ${reopen}`);
  };

  // Interrupted after the phase was saved and before the pull request was
  if (!run.prId) {
    // As strict as the first time: the remote can be another one by now, and the phase alone does not prove an approval
    let refused: string | null = null;
    let expired: GoalApprovalRecord | null = null;
    let approval: ApprovalQuery | null = null;
    try {
      const { repository } = resolveDestination(rootDir, run, run.baseBranch, destination.provider, opts);
      if (repository !== destination.repository) refused = `Remote '${destination.remote}' is '${repository}' now, but the PR was to go to '${destination.repository}'.`;
      else {
        // If the candidate already landed on the target branch before resume, reconcile directly into post-merge verification
        const mergedTarget = targetWithCandidate(rootDir, run, destination.repository, opts);
        if (mergedTarget) return verifyMerge(mergedTarget);
        approval = handoffApprovalOf(run, run.candidateSha ?? "", destination, reconciliationOfGoal(rootDir, run), policyTtl);
        expired = store.expiredApproval(approval);
        if (!expired && !store.hasCurrentApproval(approval)) refused = `Nobody approved (${OPEN_PR_GATE_ID}) a PR to ${describeDestination(destination)}.`;
      }
    } catch (err) {
      refused = messageOf(err);
    }
    if (!refused && expired) {
      // What was opened or merged while it counted is persisted directly; NEVER fall through to publishing a new PR
      try {
        const found = findInterruptedPr(s, run, destination);
        if (found) {
          run = store.upsertRun({
            ...run,
            prRepo: found.prRepo,
            prId: found.prId,
            prUrl: found.prUrl,
            prHeadSha: found.prHeadSha,
            deliveryPhase: "pr_open",
            status: "PR_OPEN",
            problemCode: null,
            problemDetail: `Recovered PR #${found.prId} (${found.prUrl}) for frozen candidate ${found.prHeadSha.slice(0, 8)}.`,
          });
        } else {
          const merged = findInterruptedMergedPr(s, run, destination);
          if (merged) {
            run = store.upsertRun({ ...run, prRepo: merged.prRepo, prId: merged.prId, prUrl: merged.prUrl, prHeadSha: merged.prHeadSha });
            return verifyMerge(merged.mergeCommitSha);
          }
          refused = describeExpired(expired, policyTtl);
        }
      } catch (err) {
        return stay("ENVIRONMENT_FAILURE", "environment", `${describeExpired(expired, policyTtl)} Cannot tell whether a PR was opened before that: ${messageOf(err)} Resume when the provider answers.`);
      }
    }
    if (refused) return stay("WAITING_FOR_HUMAN", "merge-refused", `No PR was published. ${refused} ${reopen}`);
    if (!run.prId) {
      const halted = await untestedCandidate("No PR was published.") ?? await unprovenHere();
      if (halted) return halted;
      // Re-check live approval right after combination tests (which can take time) before calling publishCandidate
      if (approval && !store.hasCurrentApproval(approval)) {
        const nowExpired = store.expiredApproval(approval);
        return stay(
          "WAITING_FOR_HUMAN",
          "merge-refused",
          `No PR was published. ${nowExpired ? describeExpired(nowExpired, policyTtl) : `Nobody approved (${OPEN_PR_GATE_ID}) a PR to ${describeDestination(destination)}.`} ${reopen}`,
        );
      }
      run = publishCandidate(s, run, bundle, destination);
      if (!run.prId) return resultOf(store, run, provenOutcomes(store, run));
    }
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
  if (obs.state === "closed" || obs.state === "head_mismatch" || obs.state === "target_mismatch") {
    const target = targetWithCandidate(rootDir, run, destination.repository, opts);
    if (target) return verifyMerge(target); // Somebody merged the candidate without this pull request
  }
  switch (obs.state) {
    case "open": {
      const halted = await untestedCandidate(`PR #${run.prId} (${run.prUrl ?? ""}) must not be merged.`);
      if (halted) return halted;
      return stay("PR_OPEN", null, `PR #${run.prId} (${run.prUrl ?? ""}) is open and awaiting merge on head ${(run.prHeadSha ?? "").slice(0, 8)}.`);
    }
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

// --- A pull request for each group (`mode-a.ts`) ----------------------------------------------------------------------

/** The goal's files as they are now, when they are those that the run has. Otherwise why not. */
function modeAInputs({ rootDir, project, store }: Pick<GoalSession, "rootDir" | "project" | "store">, run: GoalRunRecord): { inputs: ModeAInputs; changed: null } | { inputs: null; changed: string } {
  const changed = (what: string) => ({ inputs: null, changed: `goal.yaml, verification_plan.yaml or plan.yaml of goal '${run.goalId}' ${what}.` });
  try {
    const bundle = loadReadyBundle(rootDir, run.goalId, "verification_plan.yaml is missing");
    const loaded = loadExecutionPlan(rootDir, bundle.spec.id, bundle.spec, bundle.specSha, bundle.verificationPlanSha, planOptionsOf(project));
    if (!loaded) return changed("changed: plan.yaml is gone");
    if (bundle.specSha !== run.specSha || bundle.verificationPlanSha !== run.verificationPlanSha || loaded.executionPlanSha !== run.executionPlanSha) return changed("changed");
    const { spec, specSha, verificationPlan, verificationPlanSha } = bundle;
    // Also while its pull requests are open: nobody is asked something, or with rights, that no person has approved
    const resolverProblem = spec.resolvers?.length ? resolverApprovalProblem(spec, currentPlanApproval(store, run, PLAN_GATE_ID), rootDir) : null;
    if (resolverProblem) return { inputs: null, changed: resolverProblem };
    return { inputs: { spec, specSha, verificationPlan, verificationPlanSha, plan: loaded.plan, executionPlanSha: loaded.executionPlanSha }, changed: null };
  } catch (err) {
    return changed(`changed, and cannot be read: ${messageOf(err).replace(/\.$/, "")}`);
  }
}

/** The approval of the plan that the run has now, for one of the gates of a plan. */
const currentPlanApproval = (store: GoalStore, { goalId, runId, planRevision, specSha, verificationPlanSha, executionPlanSha }: GoalRunRecord, gateId: string): PlanApprovalRecord | null =>
  store.hasCurrentPlanApproval({ goalId, runId, gateId, planRevision, specSha, verificationPlanSha, executionPlanSha: executionPlanSha ?? "" });

/** What the resolvers of the plan say, asked now or earlier in this run. The caller has checked that the plan is approved with them. */
const snapshotsOf = (s: GoalSession, run: GoalRunRecord, spec: GoalSpec, groups: GoalGroupSpec[]): Promise<ResolverSnapshots> =>
  resolveGoalSnapshots(spec, groups, { rootDir: s.rootDir, stateDir: s.store.stateDir, runId: run.runId, onEvent: s.opts.onEvent });

/** Hands the goal over to `mode-a.ts`. `gate_plan` is approved, and interrupted paid calls are accounted for. */
async function runWithGroupPrs(s: GoalSession, run: GoalRunRecord, abandonedPaidEffects: number): Promise<GoalCoordinatorResult> {
  const { opts, rootDir, store, governor, now } = s;
  let { inputs } = modeAInputs(s, run);
  const { goalId } = run;
  let resolverSnapshots: ResolverSnapshots = new Map();
  /** A resolver that has to answer does not. Nothing is built then, and pull requests are still observed. */
  let unanswered: string | null = null;
  if (inputs) {
    try {
      resolverSnapshots = await snapshotsOf(s, run, inputs.spec, inputs.plan.groups);
    } catch (err) {
      if (!(err instanceof RunError)) throw err;
      if (!isDelivering(run)) return stoppedByResolver(s, run, err, abandonedPaidEffects);
      unanswered = err.message;
      inputs = null;
    }
  }
  const ossApproval = currentPlanApproval(store, run, OSS_GATE_ID);
  return runModeAGoal({
    opts, rootDir, goalId, store, governor, now, inputs, abandonedPaidEffects, seedInitiative, clock: s.clock, unattendedGuard: s.unattendedGuard, contained: s.contained, resolverSnapshots,
    changedFiles: () => unanswered ?? modeAInputs(s, run).changed,
    dependencyGuard: dependencyGuardFor(inputs?.plan.oss_proposals ?? [], ossApproval),
    maxParallelGroups: inputs ? parallelGroupsOf(run, inputs.spec) : 1,
    settleCombination: (current, commitSha) => settleCombination(s, current, commitSha),
    recordCombinationFriction: (current, halt, mergedSha) => recordCombinationFriction(store, current, halt, mergedSha),
    artifactDigestAt: computeArtifactDigestAtCommit,
    refExistsAt: refExistsInCommit,
    resultOf: (current, proofs, recovery) => resultOf(store, current, proofs, recovery),
  });
}

/** Before a group begins or anybody is paid. The next run asks again. */
const stoppedByResolver = ({ store }: GoalSession, run: GoalRunRecord, err: RunError, abandonedPaidEffects: number): GoalCoordinatorResult =>
  resultOf(store, store.upsertRun({ ...run, status: err.problem === "check-failed" ? "WAITING_FOR_HUMAN" : "ENVIRONMENT_FAILURE", problemCode: err.problem, problemDetail: `${err.message} It is required, so nothing was built.` }), provenOutcomes(store, run), { abandonedPaidEffects });

/** Once a group was published the plan is frozen. So there is no plan gate any more, and a plan that is changed all the same stops everything but looking at pull requests. */
async function continueModeA(s: GoalSession, existing: GoalRunRecord): Promise<GoalCoordinatorResult> {
  const { opts, store } = s;
  const { inputs } = modeAInputs(s, existing);
  const run = store.upsertRun({ ...existing, ...budgetOf(existing, inputs?.spec.policy?.max_cost_usd, opts.maxCostUsd), ...askedParallelGroups(opts.maxParallelGroups) });
  return runWithGroupPrs(s, run, store.reconcileInterruptedPaidEffects(run.runId).length);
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
  const asked = { ...budget, ...askedParallelGroups(opts.maxParallelGroups) };
  if (existing) existing = store.upsertRun({ ...existing, ...asked });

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
  const loadedPlan = loadExecutionPlan(rootDir, goalId, bundle.spec, bundle.specSha, verificationPlanSha, planOptionsOf(project));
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
  if (bundle.spec.resolvers?.length && !loadedPlan) {
    throw new RunError("settings", `Goal '${goalId}' asks external resolvers, and only a person can allow that: by approving a plan.yaml. Plan it first: sdd goal plan --id ${goalId} --architect. Nobody was asked.`);
  }
  if (effectiveDeliveryMode === "mode_a_prs" && !loadedPlan) {
    throw new RunError("settings", `Delivery mode 'mode_a_prs' opens a PR for each group, and goal '${goalId}' has no plan.yaml with groups. Plan it first: sdd goal plan --id ${goalId} --architect --delivery mode_a_prs.`);
  }
  const baseBranchName = resolveDefaultBaseBranch(
    rootDir,
    existing?.baseBranch ?? bundle.spec.base_branch ?? project.config.factory?.vcs?.base_branch,
  );
  const { destination, noDestination } = ((): { destination: DeliveryDestination | null; noDestination?: unknown } => {
    if (effectiveDeliveryMode === "local_handoff") return { destination: null };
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
    (existing.executionPlanSha ?? null) === executionPlanSha &&
    // An earlier version handed over without this test: it did not know that it was owed, or where to look for the test runner
    // Handed over before, and proven on this computer or in another image: then it is proven again
    provenWhereItRunsNow(provenOutcomes(store, existing), verificationPlan, s.contained) &&
    !lacksRecording(store, provenOutcomes(store, existing), verificationPlan, opts.recordEvidence, { candidateSha: existing.candidateSha, groupId: null, contained: s.contained }) &&
    (isSettled(pendingCombinationOf(existing), existing.candidateTreeSha, s.contained) || !(await mayHaveTestRunner(s, existing.runId, existing.candidateSha, existing.candidateTreeSha ?? "")))
  ) {
    const latestBase = resolveBase(existing.baseBranch);
    const ownCommits = hasOwnCommits(existing, existing.candidateSha);
    if (ownCommits && checkCandidateAlreadyMerged({ rootDir, candidateSha: existing.candidateSha, baseRef: latestBase.baseSha })) return deliverOwnMerge(existing, latestBase.baseSha);
    if (!ownCommits || latestBase.baseSha === existing.baseSha) return resultOf(store, existing, provenOutcomes(store, existing));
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
    ...asked,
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
    run = store.transaction(() => {
      // Approving a draft of the Architect saves its hashes with the run, so whatever differs here was changed by hand
      if (planChanged) recordPlanEdit(store, existing!, next, approvedBefore ? "restored" : "edited");
      return store.upsertRun({ ...next, activeRepairJson: repairOfPlan(next) ? next.activeRepairJson : null });
    });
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

  const resolverProblem = loadedPlan && resolverApprovalProblem(bundle.spec, planApproval(PLAN_GATE_ID), rootDir);
  if (resolverProblem) {
    return stopAtPlanGate(run, null, `${resolverProblem} Nobody was asked. See what they would be asked with 'sdd goal resolve --id ${goalId} --dry-run', and approve it with 'sdd goal approve --id ${goalId} --gate gate_plan --actor <name>'.`, recovery.abandonedPaidEffects);
  }

  if (effectiveDeliveryMode === "mode_a_prs") {
    if (noDestination) throw noDestination;
    return runWithGroupPrs(s, run, recovery.abandonedPaidEffects);
  }

  let resolverSnapshots: ResolverSnapshots;
  try {
    resolverSnapshots = await snapshotsOf(s, run, bundle.spec, loadedPlan?.plan.groups ?? []);
  } catch (err) {
    if (!(err instanceof RunError)) throw err;
    return stoppedByResolver(s, run, err, recovery.abandonedPaidEffects);
  }
  const snapshotDigests = snapshotDigestsOf(resolverSnapshots);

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

  /** Asked right before a group or a repair begins. What is finished is verified and delivered all the same. */
  const pausedByOperator = (fields: Partial<GoalRunRecord> = {}, about = ""): GoalCoordinatorResult | null => {
    const why = s.clock.reason();
    return why === null ? null : stop({ spentUsd: store.totalCommittedSpendUsd(run.runId), status: "PAUSED", problemCode: null, problemDetail: `${why}${about && ` ${about}`}`, ...fields });
  };

  // Without a worktree nothing can be finished yet, so there is no reason to make one. A command that waits for nothing costs
  // nothing: then the first group that has to pay asks for the money
  const beginsForFree = loadedPlan?.plan.groups.some((g) => g.engine === "code-node" && !g.depends_on?.length) ?? false;
  if (!run.worktreeDir && !beginsForFree) {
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
  /** An engine throws this when the branch is not what it left: a person has to look. Everything else goes on as an error. */
  const stopRefused = (err: unknown): GoalCoordinatorResult => {
    if (!(err instanceof RunError) || err.problem !== "merge-refused") throw err;
    // An engine writes the repairs of a goal without groups to the database by itself
    return stop({ spentUsd: store.totalCommittedSpendUsd(run.runId), repairsUsed: store.getRun(goalId)!.repairsUsed, status: "WAITING_FOR_HUMAN", problemCode: err.problem, problemDetail: err.message });
  };
  const reconciled = reconcileIntegrations(rootDir, store, run, wt, opts.onEvent);
  /** Bringing a group in writes this one field of the run by itself. */
  const withSavedCombination = (): GoalRunRecord => ({ ...run, pendingCombinationJson: store.getRun(goalId)!.pendingCombinationJson });
  run = withSavedCombination();
  recovery.quarantinedPatchPath = reconciled.quarantinedPatchPath;
  if (reconciled.unclear) return stop({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused", problemDetail: reconciled.unclear });
  let quarantined: ReturnType<typeof quarantineAndResetCoordinatorWorktree>;
  try {
    quarantined = quarantineAndResetCoordinatorWorktree(wt.worktreeDir, (tag, content) => store.writeQuarantinePatch(tag, content), `resume-${run.runId}`, wt.branchName);
  } catch (err) {
    return stopRefused(err);
  }
  if (quarantined.hadDirtyFiles) {
    recovery.quarantinedPatchPath ??= quarantined.quarantinePatchPath;
    opts.onEvent?.(`[RECOVERY] Quarantined ${quarantined.dirtyFiles.length} dirty file(s) from interrupted effect -> ${quarantined.quarantinePatchPath}`);
  }
  /** Somebody switched the folder to another branch. That one can be at the same commit, so nothing else would notice it. */
  const strayed = (): GoalCoordinatorResult | null => {
    try {
      assertOnBranch(wt.workDir, wt.branchName);
      return null;
    } catch (err) {
      return stopRefused(err);
    }
  };
  const refreshTarget = { workDir: wt.workDir, expectedBranch: wt.branchName, runCmd: opts.deliveryRunCmd };

  /**
   * The goal's branch contains the new base. What was merged for us counts as a refresh; what a person merged does not. Either
   * can have changed an artifact that a group was built on, so a planned goal looks at its groups again before it verifies.
   */
  const takeRefreshedHead = (head: { headSha: string; treeSha: string }, baseSha: string, counts: boolean): GoalRunRecord =>
    store.upsertRun({
      ...run,
      refreshIntentJson: null,
      baseRefreshesUsed: run.baseRefreshesUsed + (counts ? 1 : 0),
      baseSha,
      // Without a candidate the groups are not finished, for example because the plan changed
      ...(run.candidateSha
        ? {
            ...(loadedPlan
              ? { candidateSha: null, candidateTreeSha: null, status: "PREFLIGHT" as const }
              : { candidateSha: head.headSha, candidateTreeSha: head.treeSha, status: "READY_FOR_VERIFICATION" as const }),
            verifiedBaseSha: null,
            problemCode: null,
            problemDetail: null,
          }
        : {}),
    });

  // A refresh that was interrupted. Judged by the base it was for: by now there may be an even newer one
  const interrupted = refreshIntentOf(run);
  if (interrupted) {
    const head = reconcileRefreshedHead({ ...refreshTarget, targetBaseSha: interrupted.targetBaseSha, intent: interrupted });
    run = head.status === "not_merged" ? store.upsertRun({ ...run, refreshIntentJson: null }) : takeRefreshedHead(head, interrupted.targetBaseSha, head.status === "intent_matched");
  }

  const requireHumanHandoff = opts.requireHumanHandoff ?? true;
  const maxParallelGroups = parallelGroupsOf(run, bundle.spec);
  const dependencyGuard = loadedPlan ? dependencyGuardFor(loadedPlan.plan.oss_proposals ?? [], planApproval(OSS_GATE_ID)) : undefined;
  const effectiveOutcomes: EffectiveOutcomes = Object.fromEntries(
    bundle.spec.expected_outcomes.map((intent) => [intent.id, { intent, binding: verificationPlan.bindings.find((b) => b.outcome_id === intent.id) }]),
  );

  const oversight: Oversight = { opts, rootDir, store, governor, spec: bundle.spec, unattendedGuard: s.unattendedGuard, contained: s.contained };
  const protectedPaths = verificationPlan.bindings.flatMap((b) => (b.pinned_checkers ?? []).map((p) => p.path));

  /**
   * Saves what `reset --hard` to a commit would write over in the goal's folder and `git status` does not show: files that
   * git ignores, and changes that it does not see. Why the folder must not be reset, or null.
   */
  const saveHidden = (from: string, to: string, tag: string, whose: string): string | null => {
    const touched = new Set(changesBetween(wt.worktreeDir, from, to).keys());
    const lookForHidden = (): LeftoverPatch[] =>
      [ignoredInTheWay(wt.worktreeDir, from, to), editedPatch(wt.worktreeDir, from, editedBytes(wt.worktreeDir, from, touched))].filter((left) => left !== null);
    try {
      const hidden = lookForHidden();
      for (const { kind, files, patch } of hidden) {
        const saved = store.writeQuarantinePatch(`integration-${kind}-${tag}`, patch);
        recovery.quarantinedPatchPath ??= saved;
        opts.onEvent?.(`[GOAL] Quarantined ${files.length} file(s) that git ${kind === "ignored" ? "ignores" : "takes for unchanged"} and that ${whose} brings too: ${files.join(", ")} -> ${saved}`);
      }
      // Whoever was told about them can have used the folder
      const used = hidden.length > 0 && (runGit(["status", "--porcelain"], wt.workDir).stdout || !samePatches(hidden, lookForHidden()));
      return used ? `somebody changed files in ${wt.workDir} while what was there was being saved.` : null;
    } catch (err) {
      if (err instanceof RunError && err.problem === "merge-refused") return err.message;
      throw err;
    }
  };

  type Handoff = { done: true; result: GoalCoordinatorResult } | { done: false };
  const finish = (result: GoalCoordinatorResult): Handoff => ({ done: true, result });

  /** The candidate is verified: refresh its base if that moved, then hand it over. `done: false`: it has to be verified again. */
  const tryFinishHandoff = async (liveHeadSha: string, liveTreeSha: string, proofs: OutcomeProofRecord[]): Promise<Handoff> => {
    if (noDestination) throw noDestination;
    // Reload goal.yaml + verification_plan.yaml + plan.yaml from disk right before handoff
    const fresh = loadGoalBundle(rootDir, goalId);
    const freshPlan = fresh.verificationPlanSha ? loadExecutionPlan(rootDir, goalId, fresh.spec, fresh.specSha, fresh.verificationPlanSha, planOptionsOf(loadProject(rootDir))) : null;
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

    // Whatever was looked at before, nothing leaves here untested. First, because it can take a while
    const combination = await settleCombination(s, run, liveHeadSha);
    run = combination.run;
    if (combination.halt) return finish(stop(combination.halt, proofs));

    // Re-verify live branch ownership, cleanliness, base ancestry, and HEAD right before handoff
    const live = inspectGoalBranch(rootDir, wt.workDir, wt.branchName, run.baseSha);
    if (live.headSha !== liveHeadSha || live.treeSha !== liveTreeSha) {
      return finish(stop({
        // Of a planned goal the old one stays, so the next run sees that the branch moved and looks at the groups again
        ...(loadedPlan ? { candidateSha: liveHeadSha, candidateTreeSha: liveTreeSha } : { candidateSha: live.headSha, candidateTreeSha: live.treeSha }),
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
      if (hasOwnCommits(run, liveHeadSha) && checkCandidateAlreadyMerged({ rootDir, candidateSha: liveHeadSha, baseRef: latestBase.baseSha })) {
        return finish({ ...(await deliverOwnMerge(run, latestBase.baseSha)), ...recovery });
      }
      return refreshBase(latestBase, liveHeadSha, proofs);
    }

    // A pull request leaves this computer, so no option skips its approval (`gate_open_pr`, separate from `gate_6_promote`)
    const policyTtl = bundle.spec.policy?.approval_ttl_hours;
    let data = reconciliationOfGoal(rootDir, run, liveHeadSha);
    let approval = handoffApprovalOf(run, liveHeadSha, destination, data, policyTtl);
    // No option skips a person when the data does not match, or nobody can tell
    const needsPerson = () => Boolean(destination) || requireHumanHandoff || (data !== null && data.exitCode !== 0);
    const awaitingApproval = (): Handoff => {
      const expired = store.expiredApproval(approval);
      return finish(stop({
        status: "VERIFIED",
        problemCode: null,
        problemDetail: `All ${proofs.length} outcome(s) verified on ${liveHeadSha.slice(0, 8)}.${describeOpenData(data)} ${expired ? `${describeExpired(expired, policyTtl)} ` : ""}Run 'sdd goal approve --id ${goalId} --gate ${approval.gateId} --actor <name>' ${destination ? `to publish a PR to ${describeDestination(destination)}` : "to hand off"}.`,
      }, proofs));
    };
    if (needsPerson() && !store.hasCurrentApproval(approval)) return awaitingApproval();
    // Whoever gets the candidate also gets what it was built on, and verifying can take a while
    const lost = lostArtifacts();
    if (lost.length > 0) {
      return finish(stop({
        status: "WAITING_FOR_HUMAN",
        problemCode: "check-failed",
        problemDetail: `${liveHeadSha.slice(0, 8)} is verified, but was not handed over: the artifact of ${lost.join(", ")} is not what the goal was built on any more. Put it back, or resume to have it made again.`,
      }, proofs));
    }
    // Re-validate immediately before local handoff or outbound publication intent
    data = reconciliationOfGoal(rootDir, run, liveHeadSha);
    approval = handoffApprovalOf(run, liveHeadSha, destination, data, policyTtl);
    if (needsPerson() && !store.hasCurrentApproval(approval)) return awaitingApproval();
    if (!destination) {
      run = store.finishRun({ ...run, status: "HANDED_OFF", problemCode: null, problemDetail: null }, proofs);
      return finish(resultOf(store, run, proofs, recovery));
    }

    // Persist publication intent BEFORE pushing/creating PR so crash recovery reconciles without duplicate PRs!
    run = store.upsertRun({ ...run, deliveryPhase: "pr_open", prId: null, prUrl: null, prHeadSha: liveHeadSha });
    run = publishCandidate(s, run, bundle, destination, { initialHandoff: true });
    return finish(resultOf(store, run, proofs, recovery));
  };

  /** Bounded merge-only base refresh (NEVER git rebase!). Only a merge that is really made uses up a refresh. */
  const refreshBase = async (latestBase: { baseRef: string; baseSha: string }, liveHeadSha: string, proofs: OutcomeProofRecord[]): Promise<Handoff> => {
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
    const conflicted = (detail: string | undefined, why: Pick<LaneHalt, "status" | "problemCode"> = { status: "WAITING_FOR_HUMAN", problemCode: "merge-refused" }) =>
      finish(stop({
        refreshIntentJson: null,
        spentUsd: store.totalCommittedSpendUsd(run.runId),
        status: why.status,
        problemCode: why.problemCode,
        problemDetail: `Merge-only base refresh against '${latestBase.baseRef}' (${latestBase.baseSha.slice(0, 8)}) hit a conflict: ${(detail ?? "merge conflict").replace(/\.$/, "")}. Merge it into '${wt.branchName}' in ${wt.worktreeDir} yourself, commit, and resume.`,
      }, proofs));

    // Before git is touched, so a crash after the merge is recognised and counted once
    const saveIntent = (expectedMergeTreeSha: string) => {
      run = store.upsertRun({
        ...run,
        refreshIntentJson: refreshIntentToJson({ oldHeadSha: liveHeadSha, targetBaseSha: latestBase.baseSha, expectedMergeTreeSha, createdAt: now().toISOString() }),
      });
    };

    const probe = probeRefreshMergeTree({ ...target, currentHeadSha: liveHeadSha });
    if (probe.status === "conflict") {
      // Without output_paths nobody has approved which files an agent may touch
      const outputPaths = [...new Set(planGroups.flatMap((g) => g.output_paths ?? []))].sort();
      if (!resolvesConflicts(oversight) || outputPaths.length === 0 || run.repairsUsed >= maxTaskRepairs) return conflicted(probe.detail);
      const paused = pausedByOperator({ refreshIntentJson: null }, `${from} Agents have to resolve a conflict with it.`);
      if (paused) return finish(paused);
      const resolved = await resolveConflictWithAgents(oversight, {
        groupId: "__refresh__", initiativeId: run.initiativeId, tag: `refresh-${run.repairsUsed + 1}`, oursSha: liveHeadSha, theirsSha: latestBase.baseSha, outputPaths, protectedPaths,
        commitMessage: `goal(refresh): merge base ${latestBase.baseSha.slice(0, 8)} with resolved conflicts`,
        objective: `What others brought into '${run.baseBranch}' meanwhile. The branch it goes into has the work on this goal: ${bundle.spec.goal}`,
        useRepair: () => {
          run = store.upsertRun({ ...run, repairsUsed: run.repairsUsed + 1 });
        },
      });
      if (!resolved.ok) return conflicted(`${probe.detail ?? "merge conflict"}\nNo agent resolved it: ${resolved.reason}`, resolved);
      const refused = usedMeanwhile(liveHeadSha) ?? saveHidden(liveHeadSha, resolved.commitSha, "refresh", `base ${latestBase.baseSha.slice(0, 8)}`);
      if (refused) return conflicted(`it was resolved, but not merged, because ${refused}`);
      saveIntent(resolved.treeSha);
      const moved = advanceBranch(wt.workDir, wt.branchName, resolved.commitSha, liveHeadSha);
      if (!moved.ok) return conflicted(`it was resolved, but git did not move the branch: ${moved.detail}`);
      run = takeRefreshedHead({ headSha: resolved.commitSha, treeSha: resolved.treeSha }, latestBase.baseSha, true);
      run = store.upsertRun({ ...run, spentUsd: store.totalCommittedSpendUsd(run.runId) });
      opts.onEvent?.(`[REFRESH] Merged base ${latestBase.baseSha.slice(0, 8)} with resolved conflicts (${run.baseRefreshesUsed}/${maxBaseRefreshes}) -> re-verifying ${resolved.commitSha.slice(0, 8)}.`);
      return { done: false };
    }
    if (probe.status !== "clean" || !probe.expectedMergeTreeSha) return failed(probe.detail);
    saveIntent(probe.expectedMergeTreeSha);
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
    expectedBranch: wt.branchName,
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
    reviewTieBreaker: opts.reviewTieBreaker,
    unattendedGuard: s.unattendedGuard,
    contained: s.contained,
    onEvent: opts.onEvent,
  });

  /**
   * What completed groups settled goes to the builders. What this one settles is saved at once, but stays provisional until
   * `completeGroup`: when the group fails or is planned again, its findings are about code that nobody kept. Every builder is
   * told only about builds that are part of `builtOn`, the commit it goes on from. What others settled meanwhile, a newer
   * build of the same group, or one that the branch was taken back from is about code it does not have.
   */
  const findingsOf = (groupId: string, initiativeId: string, builtOn: string) => {
    const builds = new Set(store.listGroups(run.runId).flatMap((g) => (g.status === "completed" ? (shaOf(g) ?? []) : [])));
    const settled = store.listSettledFindingsByBuildShas(run.runId, [...builds].filter((sha) => isIn(wt.workDir, sha, builtOn)));
    const earlier = settled.map((f) => (f.filePath ? `[${f.filePath}] ${f.summary}` : f.summary));
    return {
      settledFindingsContext: earlier.length > 0 ? earlier : undefined,
      onSettledBlockingFindings: (items: SettledEngineFinding[]) =>
        store.appendProvisionalFindings(run.runId, run.planRevision, groupId, initiativeId, items),
    };
  };
  const completeGroup = (group: Omit<GoalGroupRecord, "updatedAt" | "status">) =>
    store.completeGroupWithFindings({ ...group, status: "completed" }, [], { planRevision: run.planRevision, initiativeId: group.initiativeId });

  const isFinished = (res: FactoryEngineRunResult): res is FactoryEngineRunResult & { candidateSha: string; candidateTreeSha: string } =>
    res.status === "READY_FOR_VERIFICATION" && Boolean(res.candidateSha && res.candidateTreeSha);

  /** In the goal's own folder people commit too, so this only finds an edit that a killed run had merged there and not written down. */
  const findSavedStep = (groupId: string) =>
    recoverHead({ store, key: { runId: run.runId, planRevision: run.planRevision, groupId }, workDir: wt.workDir, tip: headOf(wt.workDir) });

  /**
   * What a group is given besides its own definition: the artifacts of groups that commit nothing, and the lenses of the plan
   * and of the observer. Read from the database and the disk each time, so work that goes on after a crash gets the same.
   */
  const inputsOf = (group: GoalGroupSpec): Pick<FactoryEngineRunOptions, "upstreamArtifacts" | "resolverSnapshots" | "attachedSpecialistLenses" | "groupFileHints"> => ({
    resolverSnapshots: snapshotsFor([group], resolverSnapshots),
    upstreamArtifacts: upstreamArtifactsOf(store, run, group, planGroups),
    attachedSpecialistLenses: [...new Set([...(group.specialist_lenses ?? []), ...specialistLensesFor(store, run, [group.id])])],
    groupFileHints: group.file_hints,
  });
  /** The same for a repair of these groups. It goes on without an artifact that is gone: their work is done, and this is only to read. */
  const inputsOfRepair = (groups: GoalGroupSpec[]): Pick<FactoryEngineRunOptions, "upstreamArtifacts" | "resolverSnapshots" | "attachedSpecialistLenses" | "groupFileHints"> => {
    const lost = (from: string): boolean => {
      const producer = planGroups.find((g) => g.id === from);
      return producer !== undefined && isArtifactOnlyEngine(producer.engine) && !savedArtifactOf(store, store.getGroup(run.runId, run.planRevision, from)).ok;
    };
    const edges = groups.flatMap((g) => g.depends_on ?? []).filter(({ from, reason }) => reason === "artifact" && !lost(from));
    const all = groups.map((g) => inputsOf({ ...g, depends_on: [] }));
    return {
      resolverSnapshots: snapshotsFor(groups, resolverSnapshots),
      upstreamArtifacts: groups.length > 0 ? upstreamArtifactsOf(store, run, { ...groups[0], depends_on: edges }, planGroups) : [],
      attachedSpecialistLenses: [...new Set(all.flatMap((i) => i.attachedSpecialistLenses ?? []))],
      groupFileHints: [...new Set(all.flatMap((i) => i.groupFileHints ?? []))],
    };
  };

  /** An agent worked while nobody looked at the goal's folder. Why it is not as it was at `headSha`, or null. */
  const usedMeanwhile = (headSha: string): string | null => {
    try {
      assertOnBranch(wt.workDir, wt.branchName);
    } catch (err) {
      return messageOf(err);
    }
    if (headOf(wt.workDir) !== headSha) return `'${wt.branchName}' moved away from ${headSha.slice(0, 8)} meanwhile.`;
    return runGit(["status", "--porcelain"], wt.workDir).stdout ? `the goal worktree ${wt.workDir} has uncommitted changes.` : null;
  };

  /** Takes up the repair that is saved with the run. Until it ends, it stays the same one, whatever interrupts it. */
  const runRepair = async (repair: GoalActiveRepair): Promise<GoalCoordinatorResult | null> => {
    const { groupId, initiativeId, groupHash, baseSha } = repair;
    const goesOn = isAboutCombination(repair);
    // The repair is saved with the run already, so the next run takes up the same one
    const halted = pausedByOperator({}, `Repair ${repair.repairOrdinal} is next.`) ?? overBudget();
    if (halted) return halted;
    run = store.upsertRun({ ...run, status: "EXECUTING", problemCode: null, problemDetail: null });
    const elsewhere = strayed();
    if (elsewhere) return elsewhere;
    findSavedStep(groupId);
    const isAbout = (g: GoalGroupSpec) => Boolean(g.output_paths?.length) && g.output_paths!.every((file) => repair.allowedOutputPaths.includes(file));
    const groupIds = repair.combinedGroupIds ?? planGroups.filter(isAbout).map((g) => g.id);
    const { guidance, consume } = guidanceForRepair(oversight, { id: groupId, groupIds });
    consume();
    const res = await runManagedDirectFixGroup({
      ...engineOptions(),
      ...findingsOf(groupId, initiativeId, headOf(wt.workDir)),
      ...guidance,
      ...inputsOfRepair(planGroups.filter((g) => groupIds.includes(g.id))),
      initiativeId,
      group: repairGroup(repair),
      groupHash,
      explicitBaseSha: baseSha,
      approvedOutputPaths: repair.allowedOutputPaths,
      requireApprovedOutputPaths: true,
      dependencyGuard,
    }).catch(stopRefused);
    if ("run" in res) return res;
    run = { ...run, spentUsd: res.spentUsd };
    if (isFinished(res)) {
      const { candidateSha, candidateTreeSha } = res;
      store.transaction(() => {
        completeGroup({ runId: run.runId, planRevision: run.planRevision, groupId, groupHash, engine: "direct-fix", initiativeId, baseSha, headSha: candidateSha, treeSha: candidateTreeSha, repairsUsed: res.repairsUsed });
        run = store.upsertRun({
          ...run,
          activeRepairJson: null,
          ...(goesOn ? { candidateSha: null, candidateTreeSha: null, status: "EXECUTING" } : { candidateSha, candidateTreeSha, status: "READY_FOR_VERIFICATION" }),
          problemCode: null,
          problemDetail: null,
        });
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
      problemDetail: res.reason ?? `${goesOn ? "Repair" : "Outcome repair"} ${repair.repairOrdinal} halted with ${res.status}.`,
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
  const startRepair = (allowedOutputPaths: string[], failureText: string, baseSha: string, combinedGroupIds?: string[]): GoalRunRecord => {
    const repairOrdinal = run.repairsUsed + 1;
    const definition = {
      repairOrdinal,
      groupId: `__repair_${repairOrdinal}__`,
      failureText,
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
        combinedGroupIds,
        createdAt: now().toISOString(),
      }),
    });
  };

  const planGroups = loadedPlan?.plan.groups ?? [];
  /** The groups whose artifact is gone, was changed, or was made from something else than they would work with now, and why. */
  const lostArtifacts = (): string[] =>
    planGroups.filter((g) => isArtifactOnlyEngine(g.engine)).flatMap((g) => {
      const artifact = currentArtifactOf(store, g, store.getGroup(run.runId, run.planRevision, g.id), s.contained);
      return artifact.ok ? [] : [`'${g.id}' (${artifact.reason.replace(/\.$/, "")})`];
    });
  /** Groups whose persisted hash no longer matches the current resolver snapshots (or upstream hashes depending on them). */
  const staleResolverGroups = (): string[] => {
    if (planGroups.length === 0 || Object.keys(snapshotDigests).length === 0) return [];
    const edges = planGroups.flatMap((g) => (g.depends_on ?? []).filter((d) => d.reason === "artifact").map(({ from, ref }) => ({ from, ref, to: g.id })));
    const depHashes: Record<string, string> = {};
    const stale: string[] = [];
    for (const group of planGroups) {
      const row = store.getGroup(run.runId, run.planRevision, group.id);
      if (!row || row.status !== "completed" || !row.baseSha) {
        stale.push(group.id);
        depHashes[group.id] = row?.groupHash ?? "";
        continue;
      }
      const builtOn: Record<string, string> = {};
      for (const { from, ref } of edges.filter((e) => e.to === group.id)) {
        const producer = planGroups.find((g) => g.id === from);
        if (producer && isArtifactOnlyEngine(producer.engine)) {
          const art = savedArtifactOf(store, store.getGroup(run.runId, run.planRevision, from));
          if (!art.ok) {
            stale.push(group.id);
            break;
          }
          builtOn[artifactEdgeKey(from, ref)] = art.meta.sha256;
        } else {
          builtOn[artifactEdgeKey(from, ref)] = computeArtifactDigestAtCommit(wt.workDir, row.baseSha, ref, producer?.output_paths);
        }
      }
      const expectedHash = computeGroupHash(group, depHashes, effectiveOutcomes, builtOn, snapshotDigests);
      depHashes[group.id] = expectedHash;
      if (expectedHash !== row.groupHash) stale.push(group.id);
    }
    return [...new Set(stale)];
  };
  /** Saves for which files the test of the combination is owed, and on which of them it has passed. The scope is what the plan allows now. */
  const saveCombination = (treeSha: string, passedTreeSha: string | null): GoalPendingCombination => {
    const { groupIds, migratedNeedsCheck } = pendingCombinationOf(run)!;
    const named = planGroups.filter((g) => groupIds.includes(g.id));
    // An upgraded database can name groups that the plan does not have any more. Then nobody knows whose files do not fit
    const scope = named.length === 0 && migratedNeedsCheck ? planGroups : named;
    const outputPaths = [...new Set(scope.flatMap((g) => g.output_paths ?? []))].sort();
    const combination: GoalPendingCombination = {
      treeSha, outputPaths, groupIds, passedTreeSha, ...(passedTreeSha ? passedWhere(s.contained) : {}), ...(migratedNeedsCheck && !passedTreeSha ? { migratedNeedsCheck } : {}), updatedAt: now().toISOString(),
    };
    run = store.upsertRun({ ...run, pendingCombinationJson: pendingCombinationToJson(combination) });
    return combination;
  };

  /**
   * The project's own tests on groups that came together in the goal's branch: each of them was only ever checked without
   * the others. A repair changes the branch, so the caller has to look at it again.
   */
  const testCombination = async (): Promise<GoalCoordinatorResult | null> => {
    const { candidateSha, candidateTreeSha } = freezeCleanCandidate(wt.workDir);
    const inputDigest = sha256Text(canonicalJson({ treeSha: candidateTreeSha, ...passedWhere(s.contained) })); // The command is in the tree
    if (store.findCompletedEffect(run.runId, run.planRevision, COMBINED_TESTS, inputDigest, COMBINED_TESTS)) {
      saveCombination(candidateTreeSha, candidateTreeSha);
      return null;
    }

    const names = pendingCombinationOf(run)!.groupIds.map((id) => `'${id}'`).join(", ");
    const tested = await runCombinedTests(s, run.runId, candidateSha, candidateTreeSha, (command) => opts.onEvent?.(`[GOAL] Running '${command}' on the combination of ${names}.`));
    if (!tested) return null;
    const { command, notReady, tests, changed } = tested;
    const { groupIds, outputPaths } = saveCombination(candidateTreeSha, null);
    if (changed) {
      return stop({
        status: "WAITING_FOR_HUMAN",
        problemCode: "check-failed",
        problemDetail: `The tests of the combination of the groups ${names} do not count, because they did not run on exactly ${candidateSha.slice(0, 8)}. ${changed}. Change worktree_setup or test_runner in .sdd/tools.yaml, or commit what they make on '${wt.branchName}', and resume.`,
      });
    }
    if (!tests || tests.missingBinary) {
      return stop({ status: "ENVIRONMENT_FAILURE", problemCode: "environment", problemDetail: notReady ?? `'${command}' (test_runner in .sdd/tools.yaml) was not found. ${tests?.outputTail ?? ""}`.trim() });
    }
    if (tests.ok) {
      store.transaction(() => {
        const { effectId } = store.recordEffectIntent({
          effectId: crypto.randomUUID(), runId: run.runId, planRevision: run.planRevision, groupId: COMBINED_TESTS, stepId: COMBINED_TESTS, attempt: 1, inputDigest, effectClass: "queryable",
        });
        store.settleEffect(effectId, "completed", 0, { command, durationMs: tests.durationMs });
        saveCombination(candidateTreeSha, candidateTreeSha);
      });
      return null;
    }
    const failed = `'${command}' (test_runner in .sdd/tools.yaml) fails on the combination of the groups ${names}, although each of them passed on its own`;
    if (run.repairsUsed >= maxTaskRepairs || outputPaths.length === 0) {
      return stop({
        status: "WAITING_FOR_HUMAN",
        problemCode: maxTaskRepairs > 0 ? "repair-gave-up" : "tests-failed",
        problemDetail: `${failed} (repairs used: ${run.repairsUsed}/${maxTaskRepairs}). Fix it on '${wt.branchName}' yourself, commit, and resume. ${tests.outputTail.slice(-600)}`.trim(),
      });
    }
    opts.onEvent?.(`[GOAL] ${failed}; starting repair ${run.repairsUsed + 1}/${maxTaskRepairs}.`);
    run = startRepair(outputPaths, `${failed}. Make them work together:\n${tests.outputTail}`, candidateSha, groupIds);
    return runRepair(repairOfPlan(run)!);
  };

  /**
   * Builds the groups of the plan on the goal's branch. One that nothing can run next to is built right there. Independent
   * ones are built at the same time, each in a lane, and merged in the order of the plan. Null: every group is finished.
   */
  const runGroups = async (groups: GoalGroupSpec[]): Promise<GoalCoordinatorResult | null> => {
    const depHashes: Record<string, string> = {};
    /** Finished before, and not only just now. What builds on a group that was made again is made again too. */
    const reusedGroupIds = new Set<string>();
    const integrated = new Set<string>();
    installWorktreeLocalExcludes(wt.workDir);
    run = store.upsertRun({ ...run, status: "EXECUTING", problemCode: null, problemDetail: null });
    const head = () => headOf(wt.workDir);

    const edges = groups.flatMap((g) => (g.depends_on ?? []).filter((d) => d.reason === "artifact").map(({ from, ref }) => ({ from, ref, to: g.id })));
    /** Of a group that commits nothing it is the digest of its verified artifact, whatever the commit has. Throws when that is gone or was changed. */
    const digestOf = (sha: string, from: string, ref: string): string => {
      const producer = groups.find((g) => g.id === from);
      if (producer && isArtifactOnlyEngine(producer.engine)) return requireArtifactOf(store, run, from).meta.sha256;
      return computeArtifactDigestAtCommit(wt.workDir, sha, ref, producer?.output_paths);
    };
    const digestsAt = (sha: string, of: typeof edges): Record<string, string> => Object.fromEntries(of.map(({ from, ref }) => [artifactEdgeKey(from, ref), digestOf(sha, from, ref)]));
    const builtOn = (group: GoalGroupSpec, sha: string) => digestsAt(sha, edges.filter((e) => e.to === group.id));
    const madeAt = (group: GoalGroupSpec, sha: string) => artifactDigestsToJson(digestsAt(sha, edges.filter((e) => e.from === group.id)));
    /** Includes what is in the artifacts at `sha`: when a later commit changes one, what was built on it is not finished any more. */
    const hashAt = (group: GoalGroupSpec, sha: string) => computeGroupHash(group, depHashes, effectiveOutcomes, builtOn(group, sha), snapshotDigests);
    /**
     * The same work that was paused, although it already changed an artifact it builds on. Its own commits are no reason to
     * begin again; what somebody else changed since the pause is.
     */
    const goesOn = (group: GoalGroupSpec, live: string, { status, groupHash, baseSha, headSha }: GoalGroupRecord): boolean =>
      status !== "completed" && baseSha !== null && headSha !== null && hashAt(group, baseSha) === groupHash &&
      canonicalJson(builtOn(group, headSha)) === canonicalJson(builtOn(group, live));

    /** `withoutLane` was saved: the work went on elsewhere or was dropped, and only the number of repairs is left of it. */
    const isGivenAway = (g: GoalGroupRecord): boolean => g.status !== "completed" && !laneOf(g) && g.baseSha === null && g.headSha === null;

    interface Start {
      group: GoalGroupSpec;
      groupHash: string;
      /** Where this group began and what it used up. The same unfinished group of an earlier revision is still the same one. */
      begun?: GoalGroupRecord;
      lane: Lane | null;
    }
    const startOf = (group: GoalGroupSpec, live: string): Start => {
      const liveHash = hashAt(group, live);
      const isSame = (g: GoalGroupRecord): boolean => {
        if (g.groupId !== group.id) return false;
        const lane = laneOf(g);
        if (!lane) return g.groupHash === liveHash || goesOn(group, live, g);
        // The goal's branch does not have what a lane did, so the hash there says whether its inputs are still the same
        const kept = g.status !== "executed" || tipOf(wt.workDir, lane.branchName) !== null || (g.headSha !== null && commitExists(wt.workDir, g.headSha));
        return kept && (g.groupHash === liveHash || (isIn(wt.workDir, g.headSha, live) && goesOn(group, live, g)));
      };
      // Of a finished group whose commits the branch was taken back from nothing is left to go on with
      const isObsolete = (g: GoalGroupRecord): boolean => g.status === "completed" && !isIn(wt.workDir, shaOf(g), live);
      const own = store.listGroups(run.runId, run.planRevision).find((g) => isSame(g) && !isObsolete(g));
      const others = store.listGroups(run.runId).filter((g) => g.planRevision !== run.planRevision && g.status !== "completed" && isSame(g));
      // A plan that is back finds the row that its group left behind when it went on under another plan. The work is there
      const begun = (own && !isGivenAway(own) ? own : null) ?? others.findLast((g) => !isGivenAway(g)) ?? own ?? others.at(-1);
      return { group, begun, groupHash: begun?.groupHash ?? liveHash, lane: begun && begun.status !== "completed" ? laneOf(begun) : null };
    };
    const keyOf = ({ group, groupHash }: Start) => ({ runId: run.runId, planRevision: run.planRevision, groupId: group.id, groupHash, engine: group.engine });
    const initiativeOf = ({ group, groupHash }: Start): string => `goal-${goalId}-${group.id}-${groupHash.slice(0, 6)}`;

    /** What is saved of a group whose lane is gone: nothing that a later run could go on with. */
    const withoutLane = { status: "failed" as const, worktreeDir: null, branchName: null, baseSha: null, headSha: null, treeSha: null, integrationIntentJson: null };
    const dropLane = (group: GoalGroupRecord): void => {
      const lane = laneOf(group);
      if (!lane) return;
      const tip = tipOf(rootDir, lane.branchName);
      removeLaneOf(rootDir, store, group, (file) => (recovery.quarantinedPatchPath ??= file), opts.onEvent);
      if (group.status !== "completed") store.upsertGroup({ ...group, ...withoutLane });
      if (group.status !== "completed") opts.onEvent?.(`[GOAL] Removed the unfinished work on group '${group.groupId}'${tip ? ` (${lane.branchName} was at ${tip})` : ""}: what it builds on or what it has to do has changed.`);
    };
    /** A lane from before the plan changed, for a group that is still the same, belongs to the plan that is in force now. */
    const adopt = (start: Start): Start => {
      const { begun, lane } = start;
      if (!begun || !lane || begun.planRevision === run.planRevision) return start;
      const ofThisPlan = store.getGroup(run.runId, run.planRevision, begun.groupId);
      if (ofThisPlan) dropLane(ofThisPlan);
      return store.transaction(() => {
        // With its findings and with the edits that were paid for and wait for an approval
        const adopted = store.adoptGroupToRevision({ runId: run.runId, fromRevision: begun.planRevision, toRevision: run.planRevision, group: begun, migratePendingEdits: true });
        store.upsertGroup({ ...begun, ...withoutLane });
        return { ...start, begun: adopted };
      });
    };

    const sorted = topologicalSortGroups(groups);
    const treeAt = (sha: string): string => {
      const tree = runGit(["rev-parse", "--verify", `${sha}^{tree}`], wt.workDir);
      if (!tree.ok) throw new RunError("environment", `Cannot read the files of commit ${sha.slice(0, 8)}: ${tree.stderr}`);
      return tree.stdout;
    };
    /**
     * The commit that a group without commits would look at now: where it was before, or `startHead`. In the order of the plan
     * it runs before the groups behind it, so their commits are no reason to run it again: they would make it look out of date
     * as soon as somebody uses it, and pay for a spike once more at every resume. Any commit that is not surely one of theirs,
     * of a person or of a new base, does count.
     */
    const inputCommitOf = (group: GoalGroupSpec, prior: GoalGroupRecord, startHead: string): string => {
      const from = prior.baseSha;
      if (!from || from === startHead || !isIn(wt.workDir, from, startHead)) return startHead;
      const commitsIn = (a: string, b: string) => runGit(["rev-list", `${a}..${b}`], wt.workDir).stdout.split("\n").filter(Boolean);
      const behind = new Set(sorted.slice(sorted.findIndex((g) => g.id === group.id) + 1).map((g) => g.id));
      const isBehind = (g: GoalGroupRecord) => behind.has(g.groupId) || g.groupId.startsWith("__repair_");
      // A killed run can have made one commit more than it saved
      for (const g of store.listGroups(run.runId, run.planRevision)) if (isBehind(g) && g.status !== "completed" && !laneOf(g)) findSavedStep(g.groupId);
      const own = new Set(store.listGroups(run.runId).filter(isBehind).flatMap((g) => {
        const merge = g.integratedSha ? [g.integratedSha] : [];
        // People commit to this folder too, also while a group is built or paused in it. So of the commits up to the head of a
        // `direct-fix` only those count that were written down when it made them, also when its row went on under another plan
        if (g.engine === "direct-fix") return [...ownCommitsOf(g), ...merge];
        if (!g.baseSha) return [];
        // The head of an `sdd-full` goes on only by its own commits. What comes after the last one can be from anybody
        return [...commitsIn(g.baseSha, g.headSha ?? g.baseSha), ...merge];
      }));
      return commitsIn(from, startHead).every((sha) => own.has(sha)) ? from : startHead;
    };

    const reuse = ({ group, groupHash }: Start, key: ReturnType<typeof keyOf>, startHead: string): boolean => {
      // Waiting for an approval or a mutex says when a group runs, not what it builds on
      const reusable = (group.depends_on ?? []).every((d) => d.reason !== "artifact" || reusedGroupIds.has(d.from));
      const prior = reusable ? store.findCompletedGroupByHash(run.runId, groupHash) : null;
      if (prior && isArtifactOnlyEngine(group.engine)) {
        const kept = reuseArtifact(store, run, group, prior, treeAt(inputCommitOf(group, prior, startHead)), s.contained);
        if (!kept.ok) opts.onEvent?.(`[GOAL] The artifact of group '${group.id}' is made again: ${kept.reason}`);
        if (!kept.ok) return false;
      } else if (!prior?.headSha || !checkCandidateAlreadyMerged({ rootDir: wt.workDir, candidateSha: prior.headSha, baseRef: "HEAD" })) return false;
      const replaced = store.getGroup(run.runId, run.planRevision, group.id);
      if (replaced && replaced.status !== "completed") dropLane(replaced);
      reusedGroupIds.add(group.id);
      integrated.add(group.id);
      store.upsertGroup({ ...prior, ...key });
      const made = digestsAt(startHead, edges.filter((e) => e.from === group.id));
      const changed = Object.entries(artifactDigestsOf(prior) ?? {}).filter(([edge, digest]) => made[edge] !== undefined && made[edge] !== digest);
      if (changed.length > 0) opts.onEvent?.(`[GOAL] Changed since '${group.id}' was completed: ${changed.map(([edge]) => edge).join(", ")}. What was built on the older content is made again.`);
      opts.onEvent?.(`[GOAL] Reused completed group '${group.id}' (${groupHash.slice(0, 8)})${isArtifactOnlyEngine(group.engine) ? ": its artifact is unchanged" : " already integrated in HEAD"}.`);
      return true;
    };

    /**
     * Runs a group that only leaves an artifact, on the commit the goal's branch is at. One that is made again after others
     * went on from there looks at what it saw the first time, and not at what they made of it. It has no branch, no records
     * and no folder there: its engine works in a copy of its own, and what it left is in the goal's state folder.
     */
    const makeArtifact = async (start: Start, startHead: string): Promise<GoalCoordinatorResult | null> => {
      const { group, groupHash, begun } = start;
      const previous = store.getGroup(run.runId, run.planRevision, group.id);
      if (previous) dropLane(previous); // The same id can have been a group with a lane in an earlier plan
      const earlier = begun ?? store.findCompletedGroupByHash(run.runId, groupHash);
      const baseSha = earlier ? inputCommitOf(group, earlier, startHead) : startHead;
      const initiativeId = initiativeOf(start);
      const row = store.upsertGroup({
        ...keyOf(start), worktreeDir: null, branchName: null, integratedSha: null, integrationIntentJson: null, artifactDigestsJson: null,
        initiativeId, status: "executing", baseSha, headSha: baseSha, treeSha: null, repairsUsed: 0,
      });
      if (begun && begun.planRevision !== run.planRevision && begun.status !== "completed") store.upsertGroup({ ...begun, ...withoutLane });
      const shared = { ...engineOptions(), group, groupHash, baseSha };
      const res = await (group.engine === "code-node"
        ? runManagedCodeNodeGroup(shared)
        : runManagedPocGroup({
            ...shared, ...inputsOf(group), initiativeId, groupOutcomes: outcomesOf(group),
            // Only an agent reads them, so they are not used up for a command
            steeringNotes: takeSteeringNotes(store, run.runId, [{ id: group.id, groupIds: [group.id] }]).get(group.id),
          })
      ).catch(stopRefused);
      if ("run" in res) return res;
      run = { ...run, spentUsd: res.spentUsd };
      const { artifactSha256: sha256 } = res;
      if (!isFinished(res) || !sha256) {
        const status = res.status === "READY_FOR_VERIFICATION" ? "ENVIRONMENT_FAILURE" : statusAfter(res.status);
        store.upsertGroup({ ...row, status: status === "WAITING_FOR_HUMAN" ? "executing" : "failed" });
        return stop({ status, problemCode: res.problemCode ?? ENGINE_PROBLEMS[res.status], problemDetail: res.reason ?? `Group '${group.id}' halted with ${res.status}.` });
      }
      const made = Object.fromEntries(edges.filter((e) => e.from === group.id).map(({ from, ref }) => [artifactEdgeKey(from, ref), sha256]));
      completeGroup({ ...row, headSha: res.candidateSha, treeSha: res.candidateTreeSha, repairsUsed: 0, artifactDigestsJson: artifactDigestsToJson({ [SELF_ARTIFACT_KEY]: sha256, ...made }) });
      integrated.add(group.id);
      // The very same document again, for example because its file was lost: what was built on it does not have to be paid for once more
      if (previous?.status === "completed" && artifactDigestsOf(previous)?.[SELF_ARTIFACT_KEY] === sha256) reusedGroupIds.add(group.id);
      opts.onEvent?.(`[GOAL] Group '${group.id}' left its artifact (${sha256.slice(0, 8)}). It committed nothing.`);
      return null;
    };

    /** Builds one group in the goal's own worktree. */
    const buildInPlace = async (start: Start, startHead: string): Promise<GoalCoordinatorResult | null> => {
      const { group, groupHash, begun } = start;
      if (isArtifactOnlyEngine(group.engine)) return makeArtifact(start, startHead);
      const initiativeId = initiativeOf(start);
      const baseSha = begun?.baseSha ?? startHead;
      const previous = store.getGroup(run.runId, run.planRevision, group.id);
      if (previous) dropLane(previous); // It was for something else, or the group would go on in it
      const noLane = { worktreeDir: null, branchName: null, integratedSha: null, integrationIntentJson: null };
      let current = store.transaction(() => {
        if (begun && begun.planRevision !== run.planRevision) {
          store.migratePendingEditsForGroup(run.runId, begun.planRevision, run.planRevision, group.id, begun.initiativeId);
          store.upsertGroup({ ...begun, ...withoutLane });
        }
        return store.upsertGroup({ ...keyOf(start), ...noLane, initiativeId, status: "executing", baseSha, headSha: startHead, treeSha: null, repairsUsed: begun?.repairsUsed ?? 0 });
      });
      findSavedStep(group.id);
      const shared = {
        ...engineOptions(),
        ...findingsOf(group.id, initiativeId, startHead),
        initiativeId,
        groupOutcomes: outcomesOf(group),
        approvedOutputPaths: group.output_paths,
        dependencyGuard,
        ...inputsOf(group),
        steeringNotes: takeSteeringNotes(store, run.runId, [{ id: group.id, groupIds: [group.id] }]).get(group.id),
      };

      let res: FactoryEngineRunResult | GoalCoordinatorResult;
      if (group.engine === "direct-fix") {
        res = await runManagedDirectFixGroup({ ...shared, group, groupHash, explicitBaseSha: baseSha }).catch(stopRefused);
      } else {
        // Its head goes on only from commit to commit of its own. After one of somebody else it stays, and what is there since counts as theirs
        const onOwnCommit = (from: string, to: string): void => {
          if (current.headSha === from) current = store.upsertGroup({ ...current, headSha: to });
        };
        seedInitiative(wt, initiativeId, { title: group.title, text: group.objective, message: `seed group ${group.id} (${initiativeId})` }, onOwnCommit);
        res = await runManagedFactoryEngine({
          ...shared,
          onOwnCommit,
          groupId: group.id,
          groupObjective: group.objective,
          initialRepairsUsed: current.repairsUsed,
          onRepairConsumed: (repairsUsed) => {
            current = store.upsertGroup({ ...current, repairsUsed });
          },
        }).catch(stopRefused);
      }
      if ("run" in res) return res;
      run = { ...run, spentUsd: res.spentUsd };

      if (!isFinished(res)) {
        const status = statusAfter(res.status);
        store.upsertGroup({
          ...current,
          status: status === "WAITING_FOR_HUMAN" ? "executing" : "failed",
          headSha: res.candidateSha ?? (group.engine === "sdd-full" ? current.headSha : head()),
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
        artifactDigestsJson: madeAt(group, res.candidateSha),
      });
      integrated.add(group.id);
      return stopIfObserved([{ group, sha: res.candidateSha, repairsUsed: res.repairsUsed }]);
    };
    const stopIfObserved = async (finished: Array<{ group: GoalGroupSpec; sha: string; repairsUsed: number }>): Promise<GoalCoordinatorResult | null> => {
      const halt = await observeFinished(oversight, finished.map((f) => ({ ...f, maxRepairs: maxTaskRepairs })));
      run = { ...run, spentUsd: store.totalCommittedSpendUsd(run.runId) };
      return halt && stopFor([halt]);
    };

    const outcomesOf = (group: GoalGroupSpec) => bundle.spec.expected_outcomes.filter((o) => group.outcome_ids.includes(o.id));

    interface OpenLane extends Start {
      laneDir: string;
      record: GoalGroupRecord;
      baseSha: string;
    }
    /** Writes down where the lane is before it is made, and opens it as its last commit left it. The goal's branch is never merged into it. */
    const openLaneOf = (start: Start, startHead: string): OpenLane => {
      const { group, groupHash, begun } = start;
      const known = start.lane;
      if (!known) {
        const previous = store.getGroup(run.runId, run.planRevision, group.id);
        if (previous) dropLane(previous);
      }
      const lane = known ?? newLane(goalId, run.runId, group.id, groupHash);
      const tip = tipOf(rootDir, lane.branchName);
      if (tip && !known) throw new RunError("merge-refused", `Branch '${lane.branchName}' already exists, and this run did not make it. Rename or delete it, and resume.`);
      const baseSha = (known && begun?.baseSha) || startHead;
      if (tip && !isIn(rootDir, baseSha, tip)) {
        throw new RunError("merge-refused", `Branch '${lane.branchName}' of group '${group.id}' does not contain ${baseSha.slice(0, 8)} any more, where the group began. Put it back with 'git update-ref refs/heads/${lane.branchName} ${begun?.headSha ?? baseSha}', and resume.`);
      }
      const saved = known ? (begun?.headSha ?? baseSha) : null;
      // A killed run can have made one commit more than it saved. Anything else was put there by somebody, and nobody reviewed it
      if (tip && saved && !recoverHead({ store, key: { runId: run.runId, planRevision: run.planRevision, groupId: group.id }, workDir: wt.workDir, tip, trustedSha: saved })) {
        throw new RunError("merge-refused", `Branch '${lane.branchName}' moved from ${saved.slice(0, 8)} to ${tip.slice(0, 8)} while the group was paused, and nobody has reviewed that. Keep what you need of it, put the branch back with 'git update-ref refs/heads/${lane.branchName} ${saved}', and resume.`);
      }
      const headSha = tip ?? (saved && commitExists(rootDir, saved) ? saved : baseSha);
      const record = store.upsertGroup({
        ...keyOf(start), ...lane, initiativeId: initiativeOf(start), status: "executing", baseSha, headSha, treeSha: null, repairsUsed: begun?.repairsUsed ?? 0, integratedSha: null, integrationIntentJson: null,
      });
      governor.assertDiskHeadroom(rootDir);
      const laneDir = openLane(rootDir, lane, headSha);
      const left = quarantineAndResetCoordinatorWorktree(lane.worktreeDir, (tag, content) => store.writeQuarantinePatch(tag, content), `resume-${run.runId}-${group.id}`, lane.branchName);
      if (left.hadDirtyFiles) {
        recovery.quarantinedPatchPath ??= left.quarantinePatchPath;
        opts.onEvent?.(`[RECOVERY] Quarantined ${left.dirtyFiles.length} dirty file(s) of group '${group.id}' -> ${left.quarantinePatchPath}`);
      }
      return { ...start, lane, laneDir, record, baseSha };
    };

    /**
     * Builds groups next to each other. A lane writes only its own group to the database, never `run`. The first one that
     * cannot go on stops the others before their next call; calls that run already go on to their end, so what they cost is
     * known. Returns when all have ended, with why some of them did not finish.
     */
    const runLanes = async (lanes: OpenLane[]): Promise<LaneHalt[]> => {
      const batchAbort = new AbortController();
      const bell = budgetBell();
      // Before the first one starts, so that all of them get a note for the whole goal
      const notes = takeSteeringNotes(store, run.runId, lanes.map(({ group }) => ({ id: group.id, groupIds: [group.id] })));
      let active = lanes.length;
      const runLane = async (lane: OpenLane): Promise<LaneHalt | null> => {
        const { group, groupHash, record, laneDir, baseSha } = lane;
        const { initiativeId } = record;
        /** Leaves the head that the engine has saved: where the branch is now can be the work of somebody else. */
        const pause = (status: "executing" | "failed", treeSha: string | null = null) =>
          store.upsertGroup({ ...(store.getGroup(run.runId, run.planRevision, group.id) ?? record), status, treeSha });
        try {
          if (batchAbort.signal.aborted) throw new RunError("run-interrupted", "Another group stopped before this one began.");
          const res = await runManagedDirectFixGroup({
            ...engineOptions(),
            ...findingsOf(group.id, initiativeId, baseSha),
            workDir: laneDir,
            expectedBranch: lane.lane!.branchName,
            initiativeId,
            groupOutcomes: outcomesOf(group),
            approvedOutputPaths: group.output_paths,
            dependencyGuard,
            ...inputsOf(group),
            steeringNotes: notes.get(group.id),
            group,
            groupHash,
            explicitBaseSha: baseSha,
            trustedHeadSha: record.headSha!,
            maxParallel: maxParallelGroups,
            activeLanes: () => active,
            signal: batchAbort.signal,
            onWaitForBudget: bell.wait,
            onSettled: bell.ring,
            onEvent: (msg) => opts.onEvent?.(`[${group.id}] ${msg}`),
          });
          if (isFinished(res)) {
            store.markGroupExecuted({ ...record, headSha: res.candidateSha, treeSha: res.candidateTreeSha, repairsUsed: res.repairsUsed, artifactDigestsJson: madeAt(group, res.candidateSha) });
            opts.onEvent?.(`[GOAL] Group '${group.id}' is finished on its own branch (${res.candidateSha.slice(0, 8)}).`);
            return null;
          }
          batchAbort.abort();
          const status = statusAfter(res.status);
          pause(status === "WAITING_FOR_HUMAN" ? "executing" : "failed", res.candidateTreeSha);
          return { groupId: group.id, status, problemCode: res.problemCode ?? ENGINE_PROBLEMS[res.status], reason: res.reason ?? `halted with ${res.status}.` };
        } catch (err) {
          batchAbort.abort();
          const halt = haltOfError(group.id, err);
          try {
            pause(halt.problemCode === "run-interrupted" || halt.status === "WAITING_FOR_HUMAN" ? "executing" : "failed");
          } catch {
            // What stopped the lane is the error to report. The next run looks at the branch itself
          }
          return halt;
        } finally {
          active--;
          bell.ring(); // The others have larger shares now
        }
      };
      const settled = await Promise.allSettled(lanes.map(runLane));
      return settled.flatMap((lane, i) => {
        if (lane.status === "rejected") return [haltOfError(lanes[i].group.id, lane.reason)];
        return lane.value ? [lane.value] : [];
      });
    };

    /** Brings an executed group into the goal's branch, with a merge commit of its own. When that cannot be done, nothing is lost: both branches stay as they are. */
    const integrate = async (start: Start): Promise<LaneHalt | null> => {
      const { group } = start;
      let record = store.getGroup(run.runId, run.planRevision, group.id)!;
      const lane = laneOf(record);
      const { headSha, baseSha } = record;
      const refuse = (reason: string): LaneHalt => ({
        groupId: group.id,
        status: "WAITING_FOR_HUMAN",
        problemCode: "merge-refused",
        reason: `it is finished on '${lane?.branchName}', but was not merged into '${wt.branchName}': ${reason} Both branches are as they were.`,
      });
      if (!lane || !headSha || !baseSha) throw new RunError("environment", `The executed group '${group.id}' has no branch in the goal's database.`);
      try {
        assertOnBranch(wt.workDir, wt.branchName);
        assertLaneInPlace(rootDir, lane); // It is removed after the merge
      } catch (err) {
        return refuse(messageOf(err));
      }
      if (runGit(["status", "--porcelain"], wt.workDir).stdout) return refuse(`the goal worktree ${wt.workDir} has uncommitted changes.`);
      const goalHead = head();
      const tip = tipOf(wt.workDir, lane.branchName);
      if (!tip) runGit(["update-ref", `refs/heads/${lane.branchName}`, headSha, ""], wt.workDir); // Somebody deleted it, and git still has the commit
      else if (tip !== headSha) return refuse(`its branch moved from ${headSha.slice(0, 8)} to ${tip.slice(0, 8)}, and nobody has reviewed that. Put it back with 'git update-ref refs/heads/${lane.branchName} ${headSha}', and resume.`);

      const complete = (integratedSha: string, final: Pick<GoalGroupRecord, "groupHash" | "artifactDigestsJson">): LaneHalt | null => {
        const done = completeIntegration(rootDir, store, goalId, { ...record, ...final }, integratedSha);
        run = withSavedCombination();
        depHashes[group.id] = done.groupHash;
        integrated.add(group.id);
        opts.onEvent?.(`[GOAL] Integrated group '${group.id}' into '${wt.branchName}' (${integratedSha.slice(0, 8)}).`);
        try {
          dropLane(done);
          return null;
        } catch (err) {
          return { ...haltOfError(group.id, err), reason: `it is part of '${wt.branchName}', but its own folder is still there: ${messageOf(err)}` };
        }
      };
      // With the artifacts as they are after the merge, so the next run finds the group unchanged
      const finalAt = (sha: string) => ({ groupHash: hashAt(group, sha), artifactDigestsJson: madeAt(group, sha) });
      if (isIn(wt.workDir, headSha, goalHead)) return complete(goalHead, finalAt(goalHead)); // A person merged it

      const scope = { initiativeId: record.initiativeId, outputPaths: group.output_paths ?? [], protectedPaths };
      const message = `goal(${goalId}): integrate group ${group.id}`;
      let merge = mergeGroup({ workDir: wt.workDir, goalHead, baseSha, groupHead: headSha, message, scope });
      if (!merge.ok && merge.conflict && resolvesConflicts(oversight) && record.repairsUsed < maxTaskRepairs) {
        const paused = s.clock.reason();
        if (paused) return { groupId: group.id, status: "PAUSED", problemCode: "run-interrupted", reason: `${paused} It is finished on '${lane.branchName}', and agents have to resolve a conflict when it is merged.` };
        const resolved = await resolveConflictWithAgents(oversight, {
          ...scope, groupId: group.id, tag: `integrate-${group.id}`, oursSha: goalHead, theirsSha: headSha, commitMessage: message, objective: group.objective,
          useRepair: () => {
            record = store.upsertGroup({ ...record, repairsUsed: record.repairsUsed + 1 });
          },
        });
        run = { ...run, spentUsd: store.totalCommittedSpendUsd(run.runId) };
        if (!resolved.ok) {
          const { reason } = refuse(`${merge.detail}. No agent resolved it: ${resolved.reason.replace(/\.$/, "")}. Merge '${lane.branchName}' into '${wt.branchName}' in ${wt.worktreeDir} yourself, commit, and resume.`);
          return { groupId: group.id, status: resolved.status, problemCode: resolved.problemCode, reason };
        }
        const refused = usedMeanwhile(goalHead) ?? (tipOf(wt.workDir, lane.branchName) === headSha ? null : "its branch moved meanwhile, and nobody has reviewed that.");
        if (refused) return refuse(refused);
        // As after a merge that git makes: nothing comes in that the group may not change
        const outside = refusedChanges(changesBetween(wt.workDir, goalHead, resolved.treeSha), scope);
        merge = outside.length > 0 ? { ok: false, outOfScope: true, detail: `the resolved merge has changes that the group may not make: ${some(outside)}` } : resolved;
      }
      if (!merge.ok && merge.outOfScope) return refuse(`${merge.detail}. To have it built again, change the group in plan.yaml and approve the plan.`);
      if (!merge.ok) return refuse(`${merge.detail}. Merge '${lane.branchName}' into '${wt.branchName}' in ${wt.worktreeDir} yourself, commit, and resume.`);
      if (canonicalJson(builtOn(group, merge.commitSha)) !== canonicalJson(builtOn(group, headSha))) {
        return refuse("what the group builds on is not the same any more after the merge.");
      }
      const final = finalAt(merge.commitSha);
      const inTheWay = saveHidden(goalHead, merge.commitSha, group.id, `group '${group.id}'`);
      if (inTheWay) return refuse(inTheWay);
      // Before the branch moves, so a crash in the middle is recognised and the group comes in once
      store.upsertGroup({
        ...record,
        artifactDigestsJson: final.artifactDigestsJson,
        integrationIntentJson: integrationIntentToJson({ oldHeadSha: goalHead, groupHeadSha: headSha, expectedTreeSha: merge.treeSha, groupHash: final.groupHash, createdAt: now().toISOString() }),
      });
      const moved = advanceBranch(wt.workDir, wt.branchName, merge.commitSha, goalHead);
      if (!moved.ok) {
        store.upsertGroup({ ...record, integrationIntentJson: null });
        return refuse(`git did not move the branch: ${moved.detail}. Resume to try again.`);
      }
      return complete(merge.commitSha, final);
    };

    const stopFor = (halts: LaneHalt[]): GoalCoordinatorResult => {
      const { groupId, status, problemCode, reason } = decisiveHalt(halts)!;
      const others = halts.filter((h) => h.groupId !== groupId && h.problemCode !== "run-interrupted");
      return stop({
        status,
        problemCode: status === "PAUSED" ? null : problemCode,
        problemDetail: `Group '${groupId}': ${reason}${others.map((h) => ` Group '${h.groupId}' stopped too (${h.status}): ${h.reason}`).join("")}`,
      });
    };

    for (;;) {
      const elsewhere = strayed();
      if (elsewhere) return elsewhere;
      const startHead = head();
      const refExistsAtBase = (ref: string) => refExistsInCommit(wt.workDir, startHead, ref);
      const starts = nextBatch(sorted, integrated, maxParallelGroups, { allGroups: groups, refExistsAtBase }).map((group) => adopt(startOf(group, startHead)));
      for (const start of starts) depHashes[start.group.id] = start.groupHash;
      // All of them at once: what is finished already needs no lane
      if (starts.filter((start) => reuse(start, keyOf(start), startHead)).length > 0) continue;

      // Before anything else is built on a combination that does not work. One that has worked is tested again at the end
      const combination = pendingCombinationOf(run);
      if (combination && !combination.passedTreeSha) {
        const halted = await testCombination();
        if (halted) return halted;
        // A repair has changed the branch, so the tests have to pass on that
        if (head() !== startHead) continue;
      }
      if (starts.length === 0) break;

      const [first] = starts;
      if (first.lane && first.begun?.status === "executed") {
        const refused = await integrate(first);
        if (refused) return stopFor([refused]);
        continue;
      }
      const paused = pausedByOperator({}, `Next: ${starts.map((start) => `group '${start.group.id}'`).join(", ")}.`);
      if (paused) return paused;
      // A command costs nothing, so it also runs when there is no money left
      const broke = first.group.engine === "code-node" ? null : overBudget();
      if (broke) return broke;

      // What was begun in the goal's own worktree has its commits there, so it goes on there, and alone
      const begunInPlace = starts.findIndex(({ begun, lane }) => begun && begun.status !== "completed" && !lane && begun.headSha !== null);
      const batch = begunInPlace === -1 ? starts : starts.slice(0, Math.max(1, begunInPlace));
      if (batch.length === 1 && !first.lane) {
        const halted = await buildInPlace(first, startHead);
        if (halted) return halted;
        continue;
      }

      // All lanes are open before the first one starts: an error here must not leave one running
      const lanes: OpenLane[] = [];
      for (const start of batch) {
        if (start.begun?.status === "executed") continue;
        try {
          lanes.push(openLaneOf(start, startHead));
        } catch (err) {
          if (err instanceof RunError && err.problem === "merge-refused") return stopFor([haltOfError(start.group.id, err)]);
          throw err;
        }
      }
      if (lanes.length > 1) opts.onEvent?.(`[GOAL] Building ${lanes.length} groups at the same time: ${lanes.map((l) => `'${l.group.id}'`).join(", ")}.`);
      const halts = await runLanes(lanes);
      run = { ...run, spentUsd: store.totalCommittedSpendUsd(run.runId) };
      // In the order of the plan, and none before one that is not finished
      for (const start of batch) {
        if (store.getGroup(run.runId, run.planRevision, start.group.id)?.status !== "executed") break;
        const refused = await integrate(start);
        if (!refused) continue;
        halts.push(refused);
        break;
      }
      if (halts.length > 0) return stopFor(halts);
      const observed = await stopIfObserved(lanes.map(({ group }) => {
        const { headSha, repairsUsed } = store.getGroup(run.runId, run.planRevision, group.id)!;
        return { group, sha: headSha!, repairsUsed };
      }));
      if (observed) return observed;
    }

    // Lanes of plans that are not in force any more, and what a crash left behind after a merge
    for (const group of store.listGroups(run.runId)) dropLane(group);
    return null;
  };

  /** A goal without a plan, as the one group it is. */
  const wholeGoal: GoalGroupSpec = { id: DEFAULT_GROUP_ID, title: bundle.spec.title, engine: "sdd-full", objective: bundle.spec.goal, outcome_ids: bundle.spec.expected_outcomes.map((o) => o.id) };

  /** The candidates that failed their outcomes and were repaired, the oldest first. */
  const repairedCandidates = (): string[] => {
    if (!loadedPlan) return runGit(["log", "--reverse", "--fixed-strings", `--grep=goal(${REPAIR_PENDING}): `, "--format=%P", `${run.baseSha}..HEAD`], wt.workDir).stdout.split("\n").filter(Boolean);
    const ordinalOf = ({ groupId }: GoalGroupRecord) => Number(/^__repair_(\d+)__$/.exec(groupId)?.[1] ?? 0);
    return store.listGroups(run.runId, run.planRevision).filter((g) => ordinalOf(g) > 0 && g.baseSha).sort((a, b) => ordinalOf(a) - ordinalOf(b)).map((g) => g.baseSha!);
  };

  /** Legacy Phase 1 single-group path (no plan.yaml). Null: it is finished. */
  const runWithoutPlan = async (): Promise<GoalCoordinatorResult | null> => {
    // The repair that is due is only known by the status, so a pause says it with its code
    const wasRepairCycle = run.status === "REPAIR_PENDING" || (run.status === "PAUSED" && run.problemCode === "outcome-failed");
    const halted = pausedByOperator(wasRepairCycle ? { problemCode: "outcome-failed" } : {}, wasRepairCycle ? "A repair of failed outcomes is next." : "") ?? overBudget();
    if (halted) return halted;
    const elsewhere = strayed();
    if (elsewhere) return elsewhere;
    seedInitiative(wt, run.initiativeId, { title: bundle.spec.title, text: bundle.spec.goal, message: `seed initiative ${run.initiativeId} for goal ${goalId}` });
    const repairsBefore = run.repairsUsed;
    run = store.upsertRun({ ...run, status: "EXECUTING", problemCode: null, problemDetail: null });
    const { guidance, consume } = guidanceForRepair(oversight, { id: DEFAULT_GROUP_ID, groupIds: [DEFAULT_GROUP_ID] });
    const builderCalls = () => store.listEffects(run.runId).filter((e) => e.metadata.role === "implementer").length;
    const callsBefore = builderCalls();
    const res = await runManagedFactoryEngine({ ...engineOptions(), ...guidance, initiativeId: run.initiativeId, groupId: DEFAULT_GROUP_ID }).catch(stopRefused);
    // When everything was built already no builder has read them, and the next repair needs them
    if (builderCalls() > callsBefore) consume();
    if ("run" in res) return res;
    run = {
      ...run,
      spentUsd: res.spentUsd,
      repairsUsed: wasRepairCycle && res.status === "READY_FOR_VERIFICATION" && res.repairsUsed === repairsBefore ? repairsBefore + 1 : res.repairsUsed,
    };
    if (isFinished(res)) {
      const halt = await observeFinished(oversight, [{ group: wholeGoal, sha: res.candidateSha, repairsUsed: run.repairsUsed, maxRepairs: maxTaskRepairs }]);
      run = { ...run, spentUsd: store.totalCommittedSpendUsd(run.runId) };
      return halt && stop({ status: halt.status, problemCode: halt.problemCode, problemDetail: halt.reason });
    }
    return stop({
      status: statusAfter(res.status),
      problemCode:
        wasRepairCycle && (res.problemCode === "no-change" || res.problemCode === "repair-gave-up") ? "repair-gave-up" : (res.problemCode ?? ENGINE_PROBLEMS[res.status]),
      problemDetail: res.reason ?? `Execution halted with ${res.status}.`,
    });
  };

  /** Whether the observer lets the next repair of failed outcomes begin. */
  const stopBeforeRepair = async (groups: GoalGroupSpec[], candidateSha: string): Promise<GoalCoordinatorResult | null> => {
    const halt = await observeBeforeRepair(oversight, { groups, candidates: [...repairedCandidates(), candidateSha], repairsUsed: run.repairsUsed, maxRepairs: maxTaskRepairs, branchName: wt.branchName });
    run = { ...run, spentUsd: store.totalCommittedSpendUsd(run.runId) };
    return halt && stop({ status: halt.status, problemCode: halt.problemCode, problemDetail: `Group '${halt.groupId}': ${halt.reason}` });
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
    }
    if (loadedPlan && repair && !isAboutCombination(repair)) {
      // Its result is the candidate
    } else if (hasFinishedCandidate(run) && (!loadedPlan || (liveBranch.headSha === run.candidateSha && lostArtifacts().length === 0 && staleResolverGroups().length === 0))) {
      if (liveBranch.headSha !== run.candidateSha) {
        run = store.upsertRun({ ...run, candidateSha: liveBranch.headSha, candidateTreeSha: liveBranch.treeSha, verifiedBaseSha: null });
      }
    } else {
      if (hasFinishedCandidate(run)) {
        // Somebody changed the branch, an artifact is lost, or a resolver snapshot was refreshed since the candidate was built
        const stale = staleResolverGroups();
        const why = liveBranch.headSha !== run.candidateSha
          ? `'${wt.branchName}' moved from ${run.candidateSha!.slice(0, 8)} to ${liveBranch.headSha.slice(0, 8)}.`
          : stale.length > 0
            ? `The resolver snapshot for ${stale.map((id) => `'${id}'`).join(", ")} changed.`
            : `The artifact of ${lostArtifacts().join(", ")} is not what the goal was built on.`;
        opts.onEvent?.(`[GOAL] ${why} Looking at the groups again.`);
        for (const id of stale) {
          const row = store.getGroup(run.runId, run.planRevision, id);
          if (row && row.status === "completed") store.upsertGroup({ ...row, status: "failed" });
        }
        run = store.upsertRun({ ...run, candidateSha: null, candidateTreeSha: null, verifiedBaseSha: null });
      }
      const halted = loadedPlan ? await runGroups(loadedPlan.plan.groups).catch(stopRefused) : await runWithoutPlan();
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

    if (!isSettled(pendingCombinationOf(run), candidateTreeSha, s.contained)) {
      const halted = await testCombination();
      if (halted) return halted;
      if (headOf(wt.workDir) !== candidateSha) continue; // It was repaired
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
      governor,
      recordEvidence: opts.recordEvidence,
      isEscalation: (outcomeId) => run.repairsUsed >= maxTaskRepairs || (loadedPlan !== null && repairOutputPaths(loadedPlan.plan.groups, [outcomeId]).length === 0),
      contained: s.contained,
      onEvent: opts.onEvent,
    });
    lastProofs = verifyRes.proofs;

    if (verifyRes.status === "VERIFIED") {
      const handoff = await tryFinishHandoff(candidateSha, verifyRes.treeSha, verifyRes.proofs);
      if (handoff.done) return handoff.result;
      continue; // The base was refreshed: verify the new candidate
    }

    // It is not verified, whatever an earlier check of the same commit said
    run = { ...run, candidateSha, candidateTreeSha: verifyRes.treeSha, verifiedBaseSha: null };
    recordOutcomeFriction(store, run, "outcome_failure", verifyRes.proofs, { subjectSha: candidateSha });
    if (verifyRes.status === "FAILED" && run.repairsUsed < maxTaskRepairs) {
      const failures = verifyRes.proofs.filter((p) => p.verdict === "FAIL").map((p) => `${p.outcomeId}: ${p.summary}`);
      const ordinal = run.repairsUsed + 1;
      /** Before anybody is asked about the repair and before it is counted. The next run verifies the same candidate again and gets here once more. */
      const pauseBeforeRepair = () => pausedByOperator({}, `Repair ${ordinal}/${maxTaskRepairs} is next: ${failures.join("; ")}`);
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
        const halted = pauseBeforeRepair() ?? await stopBeforeRepair(loadedPlan.plan.groups.filter((g) => !isArtifactOnlyEngine(g.engine) && g.outcome_ids.some((id) => verifyRes.failedOutcomes.includes(id))), candidateSha);
        if (halted) return halted;
        run = { ...run, ...pending };
        // Without the candidate's SHA: the text is part of the group's hash, and commits come and go
        run = startRepair(allowed, `Fix failed independent goal outcome(s):\n${failures.map((f) => `- ${f}`).join("\n")}`, candidateSha);
      } else {
        // Legacy Phase 1 single-group path
        const halted = pauseBeforeRepair() ?? await stopBeforeRepair([wholeGoal], candidateSha);
        if (halted) return halted;
        assertOnBranch(wt.workDir, wt.branchName);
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
        commitCheckpoint(wt.workDir, { stage: REPAIR_PENDING, message: `queue outcome repair #${ordinal}`, expectedBranch: wt.branchName, initiativeId: run.initiativeId });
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

function seedInitiative({ workDir, branchName }: { workDir: string; branchName: string }, id: string, { title, text, message }: { title: string; text: string; message: string }, onOwnCommit?: (from: string, to: string) => void): void {
  if (fs.existsSync(path.join(workDir, ".sdd", "initiatives", id, "context.yaml"))) return;
  initInitiative(workDir, { id, title });
  const { context, contextPath } = loadProject(workDir, { initiativeId: id });
  context.initiative.title = `${title} — ${text.slice(0, 140)}`;
  persistContext(workDir, context, contextPath);
  let before = "";
  const sha = commitCheckpoint(workDir, { stage: "init", message, expectedBranch: branchName, initiativeId: id, beforeCommit: (_tree, from) => void (before = from) });
  if (sha) onOwnCommit?.(before, sha);
}

export function getGoalStatus(rootDir: string, goalId: string): {
  run: GoalRunRecord | null;
  proofs: OutcomeProofRecord[];
  approvals: GoalApprovalRecord[];
  planApprovals: PlanApprovalRecord[];
  groups: GoalGroupRecord[];
  /** How many groups may be built at once: what was asked for, or else what goal.yaml says. */
  maxParallelGroups: number;
  /** All that no agent was told yet, and the newest of the others. */
  steeringNotes: GoalSteeringNoteRecord[];
  /** The newest ones. */
  observerEvents: GoalObserverEventRecord[];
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
    const notes = run ? store.listSteeringNotes(run.runId) : [];
    const recent = new Set(notes.filter((n) => n.consumedAt).slice(-SHOWN_IN_STATUS));
    return {
      run, proofs, approvals, planApprovals, groups, maxParallelGroups: parallelGroupsOf(run, specOnly.spec),
      steeringNotes: notes.filter((n) => !n.consumedAt || recent.has(n)),
      observerEvents: run ? store.listObserverEvents(run.runId).slice(-SHOWN_IN_STATUS) : [],
    };
  } finally {
    store.close();
  }
}
const SHOWN_IN_STATUS = 10;

/**
 * `sdd goal steer`: keeps a note of a person for the agents that build next, of one group or of the whole goal. Its agents
 * only read it; the plan and its approvals stay as they are. While the goal runs somebody else has the lock, so stop it first.
 */
export function steerGoal(opts: { rootDir: string; goalId: string; note: string; groupId?: string; actor?: string }): GoalSteeringNoteRecord {
  const rootDir = path.resolve(opts.rootDir);
  const project = loadProject(rootDir);
  assertGoalExists(rootDir, opts.goalId);
  const store = new GoalStore(rootDir, project.config.project.id, opts.goalId);
  const lock = store.acquireOwnerLock(); // Before goal.yaml is read
  try {
    const refuse = (why: string): never => {
      throw new RunError("settings", `Cannot steer goal '${opts.goalId}': ${why}`);
    };
    const { spec, specSha, verificationPlanSha } = loadGoalBundle(rootDir, opts.goalId);
    const run = store.getRun(spec.id) ?? refuse(`it has no active run yet. Run it first: sdd goal run --id ${spec.id}`);
    if (run.status === "DELIVERED" || run.status === "CANCELLED") refuse(`it is ${run.status} already, so no agent would read the note.`);
    if (run.deliveryPhase === "post_merge_verifying" || run.deliveryPhase === "delivered") refuse("it is merged already, so no agent would read the note.");
    if (opts.groupId !== undefined) {
      const groups = (verificationPlanSha ? loadExecutionPlan(rootDir, spec.id, spec, specSha, verificationPlanSha, planOptionsOf(project)) : null)?.plan.groups.map((g) => g.id);
      if (!groups) refuse("it has no approved plan.yaml, so it has no groups to name with --group. Leave it out.");
      else if (!groups.includes(opts.groupId)) refuse(`its plan has no group '${opts.groupId}'. It has ${groups.map((id) => `'${id}'`).join(", ")}.`);
    }
    return store.addSteeringNote({ goalId: spec.id, runId: run.runId, groupId: opts.groupId, actor: opts.actor?.trim() || (process.env.USER ?? "human"), note: opts.note });
  } finally {
    lock.release();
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
    const loadedPlan = loadExecutionPlan(rootDir, bundle.spec.id, bundle.spec, bundle.specSha, bundle.verificationPlanSha, planOptionsOf(project));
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
  /** For the gates that let a candidate leave. May be less than `policy.approval_ttl_hours`, never more. */
  expiresInHours?: number;
  /** The commit that the person looked at. With another candidate nothing is approved. */
  expectSha?: string;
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
      ? loadExecutionPlan(rootDir, bundle.spec.id, bundle.spec, bundle.specSha, bundle.verificationPlanSha, planOptionsOf(project))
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

    const ttlHours = approvalTtlOf(opts.gateId, bundle.spec.policy?.approval_ttl_hours, opts.expiresInHours);

    // Group oversize escape hatch (`gate_group_oversize`)
    if (opts.gateId === "gate_group_oversize") {
      if (!opts.groupId) {
        throw new RunError("settings", "Approving 'gate_group_oversize' requires --group <group-id>.");
      }
      const group = store.getGroup(run.runId, run.planRevision, opts.groupId);
      if (!group || !group.headSha) {
        throw new RunError("settings", `Group '${opts.groupId}' has no paused checkpoint to approve.`);
      }
      assertExpectedCandidate(opts.expectSha, group.headSha, `group '${opts.groupId}'`);
      return store.recordApproval({
        ...groupOversizeApproval(run, group.groupHash, group.headSha),
        actor: opts.actor,
        notes: opts.notes,
      });
    }

    if (loadedPlan && isModeA(run)) {
      refuseOtherDestination(run, opts);
      return approveModeAGate({ rootDir, store, run, plan: loadedPlan.plan, gateId: opts.gateId, actor: opts.actor, groupId: opts.groupId, notes: opts.notes, ttlHours, expectSha: opts.expectSha, deliveryRunCmd: opts.deliveryRunCmd });
    }
    if (opts.groupId) {
      throw new RunError("settings", `--group does not go with '${opts.gateId}' here: goal '${opts.goalId}' is delivered as a whole (${run.deliveryMode}). Leave it out.`);
    }

    // Post-merge human_signoff outcome approval bound to persisted mergedSha!
    if (opts.gateId.startsWith("outcome:") && run.deliveryPhase === "post_merge_verifying" && run.mergedSha) {
      assertExpectedCandidate(opts.expectSha, run.mergedSha, `goal '${opts.goalId}'`);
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

    if ((opts.gateId === LOCAL_HANDOFF_GATE_ID || opts.gateId === OPEN_PR_GATE_ID) && run.status !== "VERIFIED") {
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
    assertExpectedCandidate(opts.expectSha, run.candidateSha, `goal '${opts.goalId}'`);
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
    const isHandoff = opts.gateId === OPEN_PR_GATE_ID || opts.gateId === LOCAL_HANDOFF_GATE_ID;
    const data = isHandoff ? reconciliationOfGoal(rootDir, run) : null;
    let bindingJson: string | undefined = isHandoff ? handoffBinding(null, data) : undefined;
    if (opts.gateId === OPEN_PR_GATE_ID) {
      if (run.deliveryMode !== "mode_b_pr") {
        throw new RunError("settings", `Goal '${opts.goalId}' is handed over locally and opens no PR. Approve '${LOCAL_HANDOFF_GATE_ID}' instead.`);
      }
      refuseOtherDestination(run, opts);
      const destination = resolveDestination(rootDir, run, run.baseBranch, project.config.factory?.vcs?.provider, opts);
      if (run.prRepo && run.prRepo !== destination.repository) {
        throw new RunError("settings", `Remote '${destination.remote}' pointed to '${run.prRepo}' when the goal was verified, and now to '${destination.repository}'. Run the goal again first.`);
      }
      bindingJson = handoffBinding(destination, data);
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
      ttlHours,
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
 * the provider nothing changes: a squash merge shows nowhere else, and the goal would be delivered twice. With a pull request
 * for each group it is about the one that `groupId` names, and never about the others.
 */
export function reopenGoalDelivery(opts: {
  rootDir: string;
  goalId: string;
  groupId?: string;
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
    if (isModeA(run)) {
      if (opts.deliveryProvider || opts.remote) throw new RunError("settings", `All groups of goal '${spec.id}' go to the same place, so --provider and --remote cannot change it for one of them.`);
      return reopenModeAGroup({ rootDir, store, run, groupId: opts.groupId, deliveryRunCmd: opts.deliveryRunCmd });
    }
    if (opts.groupId) throw new RunError("settings", `--group is for goals with a PR for each group (mode_a_prs), and goal '${spec.id}' is delivered as a whole (${run.deliveryMode}). Leave it out.`);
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
    return store.transaction(() => {
      store.recordFrictionEvent({ goalId: run.goalId, runId: run.runId, eventKind: "goal_reopen", problemCode: run.problemCode, preventableAt: "guard", metadata: { planRevision: run.planRevision, deliveryMode: run.deliveryMode ?? "local_handoff" } });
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
    });
  } finally {
    lock.release();
    store.close();
  }
}
