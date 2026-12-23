import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveWorktreesDir } from "../factory/concurrency.ts";
import { RunError, type ProblemCode } from "../factory/problems.ts";
import { ResourceGovernor } from "../factory/resource-governor.ts";
import { persistContext } from "../factory/state-machine.ts";
import { quarantineAndResetCoordinatorWorktree } from "../factory/user-changes.ts";
import type { MockWorkerHandler } from "../factory/drivers/index.ts";
import type { WorkerDriver } from "../factory/types.ts";
import { initInitiative, loadProject } from "../loader.ts";
import type { RoleFlag } from "../models.ts";
import { runCommand } from "../run-command.ts";
import type { FactoryDriverId, FactoryPresetId } from "../types.ts";
import {
  PLAN_GATE_ID,
  promoteArchitectDrafts,
  readArchitectDrafts,
  runArchitectPlanner,
  type ArchitectResult,
  type PromotedPlan,
} from "./architect.ts";
import {
  attemptMergeOnlyBaseRefresh,
  checkCandidateAlreadyMerged,
  observePublishedPr,
  publishFrozenCandidatePr,
  resolveDeliveryBase,
  type DeliveryCommandRunner,
} from "./delivery.ts";
import {
  groupOversizeApproval,
  installWorktreeLocalExcludes,
  runManagedDirectFixGroup,
} from "./engines/direct-fix.ts";
import { commitLocalCheckpoint, freezeCleanCandidate, runManagedFactoryEngine } from "./engines/factory.ts";
import { computeGroupHash, loadExecutionPlan, topologicalSortGroups, type LoadedExecutionPlan } from "./plan.ts";
import { loadGoalBundle, loadGoalSpecOnly, resolveConfinedNoSymlink } from "./spec.ts";
import { DEFAULT_GROUP_ID, GoalStore } from "./store.ts";
import type {
  GoalApprovalRecord,
  GoalDeliveryMode,
  GoalGroupRecord,
  GoalGroupSpec,
  GoalRunRecord,
  OutcomeProofRecord,
  PlanApprovalRecord,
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
  allowSameVendorReview?: boolean;
  noProofCache?: boolean;
  /** When true (default), requires explicit SQLite human approval on candidateSha to reach HANDED_OFF / PR_OPEN. */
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

function parseApprovedManifestFiles(notes: string | null | undefined): string[] {
  if (!notes) return [];
  try {
    const parsed = JSON.parse(notes) as { allowedManifestFiles?: unknown };
    if (Array.isArray(parsed.allowedManifestFiles)) {
      return parsed.allowedManifestFiles.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
    }
  } catch {
    // plain text notes
  }
  return [];
}

function resolveDeliveryProvider(
  projectProvider: string | undefined,
  explicit?: "github" | "gitlab",
): "github" | "gitlab" {
  if (explicit) return explicit;
  if (projectProvider === "gitlab") return "gitlab";
  return "github";
}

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
    if (existing?.deliveryPhase && existing.deliveryPhase !== "none") {
      throw new RunError(
        "settings",
        `Goal '${base.spec.id}' is in delivery phase '${existing.deliveryPhase}' and cannot be replanned.`,
      );
    }
    if (existing) {
      store.reconcileInterruptedPaidEffects(existing.runId);
    }
    const deliveryMode: GoalDeliveryMode = opts.deliveryMode ?? existing?.deliveryMode ?? "local_handoff";
    const baseBranch = resolveDefaultBaseBranch(
      rootDir,
      existing?.baseBranch ?? base.spec.base_branch ?? project.config.factory?.vcs?.base_branch,
    );
    const resolvedBase = resolveBaseForDelivery(rootDir, baseBranch, deliveryMode, {
      remote: opts.remote,
      fetchRemote: opts.fetchRemote,
      runCmd: opts.deliveryRunCmd,
    });
    return await runArchitectPlanner({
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
  } finally {
    lock.release();
    store.close();
  }
}

/**
 * Approves a drafted Architect plan (`gate_plan`): probes proposed checks on `baseSha`, promotes drafts atomically
 * with `goal_runs` + `plan_approvals`, and commits any new `drafts/checkers/` onto the goal branch.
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
    const promoted = await promoteArchitectDrafts({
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
    });
    if (promoted.checkers.length > 0) {
      const governor = opts.governor ?? new ResourceGovernor();
      const wt = ensureGoalWorktree({
        rootDir,
        goalId: promoted.run.goalId,
        baseSha: promoted.run.baseSha,
        existingWorktreeDir: promoted.run.worktreeDir,
        existingBranchName: promoted.run.branchName,
        governor,
      });
      for (const checker of promoted.checkers) {
        const dest = resolveConfinedNoSymlink(wt.workDir, checker.path, "promoted checker");
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, checker.content, "utf8");
      }
      commitLocalCheckpoint(wt.workDir, "plan_checkers", `add ${promoted.checkers.length} approved checker(s)`);
      promoted.run = store.upsertRun({
        ...promoted.run,
        worktreeDir: wt.worktreeDir,
        branchName: wt.branchName,
      });
    }
    return promoted;
  } finally {
    lock.release();
    store.close();
  }
}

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
    const existing = store.getRun(opts.goalId);

    // ------------------------------------------------------------------------
    // 1. Early Delivery-Phase Dispatch (BEFORE plan-change reset, quarantine, budget, or Factory!)
    // ------------------------------------------------------------------------
    if (existing?.deliveryPhase === "delivered") {
      const proofs =
        existing.candidateTreeSha && existing.verificationPlanSha
          ? store.listProofsForTree(existing.candidateTreeSha, existing.verificationPlanSha)
          : [];
      return {
        run: existing,
        proofs,
        approvals: store.listApprovals(existing.goalId),
        planApprovals: store.listPlanApprovals(existing.goalId),
        groups: store.listGroups(existing.runId, existing.planRevision),
        abandonedPaidEffects: 0,
      };
    }

    if (
      existing &&
      (existing.deliveryPhase === "pr_open" ||
        existing.deliveryPhase === "merged" ||
        existing.deliveryPhase === "post_merge_verifying")
    ) {
      const bundle = loadGoalBundle(rootDir, existing.goalId);
      if (!bundle.verificationPlan || !bundle.verificationPlanSha) {
        throw new RunError("settings", `Goal '${existing.goalId}' verification_plan.yaml is missing during active delivery (${existing.deliveryPhase}).`);
      }
      const loadedPlan = loadExecutionPlan(rootDir, bundle.spec.id, bundle.spec, bundle.specSha, bundle.verificationPlanSha);
      const execPlanSha = loadedPlan?.executionPlanSha ?? null;
      if (
        existing.specSha !== bundle.specSha ||
        existing.verificationPlanSha !== bundle.verificationPlanSha ||
        (existing.executionPlanSha ?? null) !== execPlanSha
      ) {
        throw new RunError(
          "settings",
          `Cannot modify goal.yaml, verification_plan.yaml, or plan.yaml while goal '${existing.goalId}' is in active delivery phase '${existing.deliveryPhase}'.`,
        );
      }

      let run = existing;
      const provider = resolveDeliveryProvider(
        (run.prProvider as "github" | "gitlab" | null) ?? project.config.factory?.vcs?.provider,
        opts.deliveryProvider,
      );
      const workDir = run.worktreeDir && fs.existsSync(run.worktreeDir) ? run.worktreeDir : rootDir;

      if (run.deliveryPhase === "pr_open") {
        // Reconcile interrupted publication if crashed after setting deliveryPhase="pr_open" before saving prId
        if (!run.prId) {
          if (!run.candidateSha || !run.branchName || !run.worktreeDir) {
            throw new RunError("environment", `Cannot reconcile interrupted PR publication for '${run.goalId}': missing candidate/branch metadata.`);
          }
          try {
            const pub = publishFrozenCandidatePr({
              workDir: run.worktreeDir,
              branchName: run.branchName,
              candidateSha: run.candidateSha,
              baseBranch: run.baseBranch,
              provider,
              title: `${bundle.spec.title} (${bundle.spec.id})`,
              body: `Goal: ${bundle.spec.goal}\nCandidate: ${run.candidateSha}`,
              remote: opts.remote,
              runCmd: opts.deliveryRunCmd,
            });
            run = store.upsertRun({
              ...run,
              prProvider: provider,
              prId: pub.prId,
              prUrl: pub.prUrl,
              prHeadSha: pub.prHeadSha,
              status: "PR_OPEN",
              problemCode: null,
              problemDetail: `Published PR #${pub.prId} (${pub.prUrl}) for frozen candidate ${pub.prHeadSha.slice(0, 8)}.`,
            });
          } catch (err) {
            run = store.upsertRun({
              ...run,
              status: "ENVIRONMENT_FAILURE",
              deliveryPhase: "pr_open",
              problemCode: "environment",
              problemDetail: `PR publication reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
            });
            return {
              run,
              proofs: run.candidateTreeSha ? store.listProofsForTree(run.candidateTreeSha, bundle.verificationPlanSha) : [],
              approvals: store.listApprovals(bundle.spec.id),
              planApprovals: store.listPlanApprovals(bundle.spec.id),
              groups: store.listGroups(run.runId, run.planRevision),
              abandonedPaidEffects: 0,
            };
          }
        }

        const obs = observePublishedPr({
          workDir,
          provider,
          prId: run.prId!,
          expectedHeadSha: run.prHeadSha ?? run.candidateSha!,
          runCmd: opts.deliveryRunCmd,
        });

        if (obs.state === "open") {
          run = store.upsertRun({
            ...run,
            status: "PR_OPEN",
            deliveryPhase: "pr_open",
            problemCode: null,
            problemDetail: `PR #${run.prId} (${run.prUrl ?? ""}) is open and awaiting merge on head ${(run.prHeadSha ?? "").slice(0, 8)}.`,
          });
          return {
            run,
            proofs: run.candidateTreeSha ? store.listProofsForTree(run.candidateTreeSha, bundle.verificationPlanSha) : [],
            approvals: store.listApprovals(bundle.spec.id),
            planApprovals: store.listPlanApprovals(bundle.spec.id),
            groups: store.listGroups(run.runId, run.planRevision),
            abandonedPaidEffects: 0,
          };
        }

        if (obs.state === "error") {
          // Preserve deliveryPhase="pr_open" so next resume retries observation instead of re-entering Factory!
          run = store.upsertRun({
            ...run,
            status: "ENVIRONMENT_FAILURE",
            deliveryPhase: "pr_open",
            problemCode: "environment",
            problemDetail: `Provider query failed for PR #${run.prId}: ${obs.detail ?? "unknown error"}`,
          });
          return {
            run,
            proofs: run.candidateTreeSha ? store.listProofsForTree(run.candidateTreeSha, bundle.verificationPlanSha) : [],
            approvals: store.listApprovals(bundle.spec.id),
            planApprovals: store.listPlanApprovals(bundle.spec.id),
            groups: store.listGroups(run.runId, run.planRevision),
            abandonedPaidEffects: 0,
          };
        }

        if (obs.state === "head_mismatch" || obs.state === "closed") {
          run = store.upsertRun({
            ...run,
            status: "WAITING_FOR_HUMAN",
            deliveryPhase: "pr_open",
            problemCode: "merge-refused",
            problemDetail:
              obs.state === "head_mismatch"
                ? `PR #${run.prId} head mismatch: ${obs.detail ?? "headRefOid differs from verified candidateSha"}`
                : `PR #${run.prId} was closed without merging verified candidate ${(run.prHeadSha ?? "").slice(0, 8)}.`,
          });
          return {
            run,
            proofs: run.candidateTreeSha ? store.listProofsForTree(run.candidateTreeSha, bundle.verificationPlanSha) : [],
            approvals: store.listApprovals(bundle.spec.id),
            planApprovals: store.listPlanApprovals(bundle.spec.id),
            groups: store.listGroups(run.runId, run.planRevision),
            abandonedPaidEffects: 0,
          };
        }

        // obs.state === "merged" with exact matching headRefOid!
        run = store.upsertRun({
          ...run,
          mergedSha: obs.mergeCommitSha,
          deliveryPhase: "post_merge_verifying",
          status: "POST_MERGE_VERIFYING",
          problemCode: null,
          problemDetail: null,
        });
      }

      // Post-merge verification on persisted mergedSha (supports both merge commits & squash merges!)
      if (run.deliveryPhase === "merged" || run.deliveryPhase === "post_merge_verifying") {
        // Ensure mergedSha is fetched locally if remote
        const mergedTarget = run.mergedSha;
        if (!mergedTarget) {
          throw new RunError("environment", `Goal '${run.goalId}' is in '${run.deliveryPhase}' without a persisted mergedSha.`);
        }
        const hasMergedObj = runGit(["rev-parse", "--verify", "--quiet", `${mergedTarget}^{commit}`], rootDir).ok;
        if (!hasMergedObj) {
          try {
            resolveBaseForDelivery(rootDir, run.baseBranch, run.deliveryMode ?? "mode_b_pr", {
              remote: opts.remote,
              fetchRemote: opts.fetchRemote,
              runCmd: opts.deliveryRunCmd,
            });
          } catch (err) {
            run = store.upsertRun({
              ...run,
              status: "ENVIRONMENT_FAILURE",
              deliveryPhase: "post_merge_verifying",
              problemCode: "environment",
              problemDetail: `Failed to fetch merged commit ${mergedTarget.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
            });
            return {
              run,
              proofs: [],
              approvals: store.listApprovals(bundle.spec.id),
              planApprovals: store.listPlanApprovals(bundle.spec.id),
              groups: store.listGroups(run.runId, run.planRevision),
              abandonedPaidEffects: 0,
            };
          }
        }

        const postVerify = await verifyCandidateOutcomes({
          rootDir,
          store,
          spec: bundle.spec,
          specSha: bundle.specSha,
          plan: bundle.verificationPlan,
          verificationPlanSha: bundle.verificationPlanSha,
          planRevision: run.planRevision,
          candidateSha: mergedTarget,
          runId: run.runId,
          executionPlanSha: execPlanSha,
          priorVerifiedCandidateSha: run.candidateSha,
          priorVerifiedTreeSha: run.candidateTreeSha,
          noProofCache: opts.noProofCache,
          now,
        });

        if (postVerify.status === "VERIFIED") {
          run = store.upsertRun({
            ...run,
            deliveryPhase: "delivered",
            status: "DELIVERED",
            problemCode: null,
            problemDetail: null,
          });
        } else {
          run = store.upsertRun({
            ...run,
            deliveryPhase: "post_merge_verifying",
            status: postVerify.status === "INCONCLUSIVE" ? "INCONCLUSIVE" : "WAITING_FOR_HUMAN",
            problemCode:
              postVerify.status === "INCONCLUSIVE"
                ? "outcome-inconclusive"
                : postVerify.status === "WAITING_FOR_HUMAN"
                  ? "other"
                  : "outcome-failed",
            problemDetail:
              postVerify.status === "WAITING_FOR_HUMAN"
                ? `Post-merge human sign-off required on merged commit ${mergedTarget.slice(0, 8)} for: ${postVerify.awaitingApprovalOutcomes.join(", ")}.`
                : `Post-merge verification ${postVerify.status} on ${mergedTarget.slice(0, 8)}.`,
          });
        }
        return {
          run,
          proofs: postVerify.proofs,
          approvals: store.listApprovals(bundle.spec.id),
          planApprovals: store.listPlanApprovals(bundle.spec.id),
          groups: store.listGroups(run.runId, run.planRevision),
          abandonedPaidEffects: 0,
        };
      }
    }

    // ------------------------------------------------------------------------
    // 2. Load Bundle & Optional Execution Plan Inside the Lock
    // ------------------------------------------------------------------------
    const specOnly = loadGoalSpecOnly(rootDir, opts.goalId);
    const hasVPlan = fs.existsSync(specOnly.verificationPlanPath);
    if (!hasVPlan) {
      const drafts = readArchitectDrafts(store);
      if (drafts && existing) {
        const paused = store.upsertRun({
          ...existing,
          status: "PLAN_GATE",
          problemCode: null,
          problemDetail: `Architect draft awaiting human approval. Run 'sdd goal approve --id ${specOnly.spec.id} --gate gate_plan --actor <name>'.`,
        });
        return {
          run: paused,
          proofs: [],
          approvals: store.listApprovals(specOnly.spec.id),
          planApprovals: store.listPlanApprovals(specOnly.spec.id),
          groups: store.listGroups(paused.runId, paused.planRevision),
          abandonedPaidEffects: 0,
        };
      }
      throw new RunError(
        "settings",
        `Goal '${opts.goalId}' has no approved verification_plan.yaml at ${specOnly.verificationPlanPath}. Bind outcomes first ('sdd goal plan --id ${opts.goalId}').`,
      );
    }

    const bundle = loadGoalBundle(rootDir, opts.goalId);
    if (!bundle.verificationPlan || !bundle.verificationPlanSha) {
      throw new RunError("settings", `Goal '${opts.goalId}' has no valid verification_plan.yaml.`);
    }
    const loadedPlan: LoadedExecutionPlan | null = loadExecutionPlan(
      rootDir,
      bundle.spec.id,
      bundle.spec,
      bundle.specSha,
      bundle.verificationPlanSha,
    );
    const executionPlanSha = loadedPlan?.executionPlanSha ?? null;

    // Reject delivery override conflicting with an approved plan.yaml!
    if (loadedPlan && opts.deliveryMode && opts.deliveryMode !== loadedPlan.plan.delivery_mode) {
      throw new RunError(
        "settings",
        `CLI delivery mode '${opts.deliveryMode}' conflicts with approved plan delivery_mode '${loadedPlan.plan.delivery_mode}'.`,
      );
    }
    const effectiveDeliveryMode: GoalDeliveryMode =
      loadedPlan?.plan.delivery_mode ?? opts.deliveryMode ?? existing?.deliveryMode ?? "local_handoff";

    // Early HANDED_OFF check: if human already merged our exact candidate locally, transition to DELIVERED at $0!
    if (
      existing &&
      existing.status === "HANDED_OFF" &&
      existing.candidateSha &&
      existing.specSha === bundle.specSha &&
      existing.verificationPlanSha === bundle.verificationPlanSha &&
      (existing.executionPlanSha ?? null) === executionPlanSha
    ) {
      const latestBase = resolveBaseForDelivery(rootDir, existing.baseBranch, effectiveDeliveryMode, {
        remote: opts.remote,
        fetchRemote: opts.fetchRemote,
        runCmd: opts.deliveryRunCmd,
      });
      if (checkCandidateAlreadyMerged({ rootDir, candidateSha: existing.candidateSha, baseRef: latestBase.baseRef })) {
        const postVerify = await verifyCandidateOutcomes({
          rootDir,
          store,
          spec: bundle.spec,
          specSha: bundle.specSha,
          plan: bundle.verificationPlan,
          verificationPlanSha: bundle.verificationPlanSha,
          planRevision: existing.planRevision,
          candidateSha: latestBase.baseSha,
          runId: existing.runId,
          executionPlanSha,
          priorVerifiedCandidateSha: existing.candidateSha,
          priorVerifiedTreeSha: existing.candidateTreeSha,
          noProofCache: opts.noProofCache,
          now,
        });
        if (postVerify.status === "VERIFIED") {
          const delivered = store.upsertRun({
            ...existing,
            mergedSha: latestBase.baseSha,
            deliveryPhase: "delivered",
            status: "DELIVERED",
            problemCode: null,
            problemDetail: null,
          });
          return {
            run: delivered,
            proofs: postVerify.proofs,
            approvals: store.listApprovals(bundle.spec.id),
            planApprovals: store.listPlanApprovals(bundle.spec.id),
            groups: store.listGroups(delivered.runId, delivered.planRevision),
            abandonedPaidEffects: 0,
          };
        }
      }
      if (latestBase.baseSha === existing.baseSha) {
        return {
          run: existing,
          proofs: existing.candidateTreeSha ? store.listProofsForTree(existing.candidateTreeSha, bundle.verificationPlanSha) : [],
          approvals: store.listApprovals(bundle.spec.id),
          planApprovals: store.listPlanApprovals(bundle.spec.id),
          groups: store.listGroups(existing.runId, existing.planRevision),
          abandonedPaidEffects: 0,
        };
      }
    }

    const baseBranchName = resolveDefaultBaseBranch(
      rootDir,
      existing?.baseBranch ?? bundle.spec.base_branch ?? project.config.factory?.vcs?.base_branch,
    );
    const resolvedInitialBase = existing
      ? { baseBranch: existing.baseBranch, baseRef: existing.baseBranch, baseSha: existing.baseSha }
      : resolveBaseForDelivery(rootDir, baseBranchName, effectiveDeliveryMode, {
          remote: opts.remote,
          fetchRemote: opts.fetchRemote,
          runCmd: opts.deliveryRunCmd,
        });

    const runId = existing?.runId ?? `goal-${bundle.spec.id}-${crypto.randomBytes(4).toString("hex")}`;
    const initiativeId = existing?.initiativeId ?? `goal-${bundle.spec.id}`;
    const limitUsd = opts.maxCostUsd ?? bundle.spec.policy?.max_cost_usd ?? existing?.limitUsd ?? null;
    const maxTaskRepairs = Math.max(0, bundle.spec.policy?.max_task_repairs ?? 2);
    const maxBaseRefreshes = Math.max(0, opts.maxBaseRefreshes ?? bundle.spec.policy?.max_base_refreshes ?? 0);

    // Advance planRevision & invalidate stale candidate/approvals whenever spec, verification plan, or execution plan changes
    const planChanged =
      existing !== null &&
      (existing.specSha !== bundle.specSha ||
        existing.verificationPlanSha !== bundle.verificationPlanSha ||
        (existing.executionPlanSha ?? null) !== executionPlanSha);

    let run: GoalRunRecord = existing
      ? {
          ...existing,
          specSha: bundle.specSha,
          verificationPlanSha: bundle.verificationPlanSha,
          executionPlanSha,
          deliveryMode: effectiveDeliveryMode,
          planRevision: planChanged ? existing.planRevision + 1 : existing.planRevision,
          candidateSha: planChanged ? null : existing.candidateSha,
          candidateTreeSha: planChanged ? null : existing.candidateTreeSha,
          verifiedBaseSha: planChanged ? null : existing.verifiedBaseSha,
          status: planChanged ? "PREFLIGHT" : existing.status,
          limitUsd,
        }
      : {
          goalId: bundle.spec.id,
          runId,
          specSha: bundle.specSha,
          verificationPlanSha: bundle.verificationPlanSha,
          executionPlanSha,
          deliveryMode: effectiveDeliveryMode,
          deliveryPhase: "none",
          planRevision: 1,
          baseBranch: resolvedInitialBase.baseBranch,
          baseSha: resolvedInitialBase.baseSha,
          candidateSha: null,
          candidateTreeSha: null,
          verifiedBaseSha: null,
          initiativeId,
          worktreeDir: null,
          branchName: null,
          status: "PREFLIGHT",
          repairsUsed: 0,
          baseRefreshesUsed: 0,
          spentUsd: 0,
          limitUsd,
          problemCode: null,
          problemDetail: null,
          createdAt: now().toISOString(),
          updatedAt: now().toISOString(),
        };

    if (!existing || planChanged) {
      run = store.upsertRun(run);
    }

    // Reconcile any interrupted paid LLM effects from a previous crashed process
    const abandoned = store.reconcileInterruptedPaidEffects(run.runId);
    run.spentUsd = store.totalCommittedSpendUsd(run.runId);

    // Enforce PLAN_GATE approval whenever plan.yaml is present (zero executions before human approves!)
    if (loadedPlan) {
      const planApproved = store.hasCurrentPlanApproval({
        goalId: bundle.spec.id,
        runId: run.runId,
        gateId: PLAN_GATE_ID,
        planRevision: run.planRevision,
        specSha: bundle.specSha,
        verificationPlanSha: bundle.verificationPlanSha,
        executionPlanSha: loadedPlan.executionPlanSha,
      });
      if (!planApproved) {
        run = store.upsertRun({
          ...run,
          status: "PLAN_GATE",
          problemCode: null,
          problemDetail: `Execution plan (${loadedPlan.executionPlanSha.slice(0, 12)}) requires human approval before execution. Run 'sdd goal approve --id ${bundle.spec.id} --gate gate_plan --actor <name>'.`,
        });
        return {
          run,
          proofs: [],
          approvals: store.listApprovals(bundle.spec.id),
          planApprovals: store.listPlanApprovals(bundle.spec.id),
          groups: store.listGroups(run.runId, run.planRevision),
          abandonedPaidEffects: abandoned.length,
        };
      }
    }

    // Validate repo & branch ownership BEFORE any destructive crash quarantine/reset
    let quarantinedPatchPath: string | undefined;
    if (run.worktreeDir && run.branchName && fs.existsSync(run.worktreeDir)) {
      assertOwnedGoalWorktree(rootDir, run.worktreeDir, run.branchName);
      const quarantineRes = quarantineAndResetCoordinatorWorktree(
        run.worktreeDir,
        (tag, content) => store.writeQuarantinePatch(tag, content),
        `resume-${run.runId}`,
      );
      if (quarantineRes.hadDirtyFiles) {
        quarantinedPatchPath = quarantineRes.quarantinePatchPath;
        opts.onEvent?.(
          `[RECOVERY] Quarantined ${quarantineRes.dirtyFiles.length} dirty file(s) from interrupted effect -> ${quarantinedPatchPath}`,
        );
      }
    }

    if (run.limitUsd !== null && run.spentUsd >= run.limitUsd) {
      run = store.upsertRun({
        ...run,
        status: "BUDGET_EXCEEDED",
        problemCode: "budget",
        problemDetail: `Committed spend ($${run.spentUsd.toFixed(2)}, including ${abandoned.length} abandoned interrupted call(s)) reached limit $${run.limitUsd.toFixed(2)}.`,
      });
      return {
        run,
        proofs: run.candidateTreeSha ? store.listProofsForTree(run.candidateTreeSha, bundle.verificationPlanSha) : [],
        approvals: store.listApprovals(bundle.spec.id),
        planApprovals: store.listPlanApprovals(bundle.spec.id),
        groups: store.listGroups(run.runId, run.planRevision),
        abandonedPaidEffects: abandoned.length,
        quarantinedPatchPath,
      };
    }

    // Ensure coordinator-owned worktree exists; quarantine & reset any dirty files if just discovered
    const wt = ensureGoalWorktree({
      rootDir,
      goalId: bundle.spec.id,
      baseSha: run.baseSha,
      existingWorktreeDir: run.worktreeDir,
      existingBranchName: run.branchName,
      governor,
    });
    run = store.upsertRun({ ...run, worktreeDir: wt.worktreeDir, branchName: wt.branchName });

    if (!quarantinedPatchPath) {
      assertOwnedGoalWorktree(rootDir, wt.workDir, wt.branchName);
      const quarantineRes = quarantineAndResetCoordinatorWorktree(
        wt.workDir,
        (tag, content) => store.writeQuarantinePatch(tag, content),
        `resume-${run.runId}`,
      );
      if (quarantineRes.hadDirtyFiles) {
        quarantinedPatchPath = quarantineRes.quarantinePatchPath;
        opts.onEvent?.(
          `[RECOVERY] Quarantined ${quarantineRes.dirtyFiles.length} dirty file(s) from interrupted effect -> ${quarantinedPatchPath}`,
        );
      }
    }

    const requireHumanHandoff = opts.requireHumanHandoff ?? true;

    // Resolve dependency guard from approved gate_oss_adoption (blocks unapproved manifests/lockfiles mechanically!)
    let dependencyGuard: { allowDependencyChanges: boolean; allowedManifestFiles: string[] } | undefined;
    if (loadedPlan) {
      const ossApproval = loadedPlan.plan.oss_proposals?.length
        ? store.hasCurrentPlanApproval({
            goalId: bundle.spec.id,
            runId: run.runId,
            gateId: OSS_GATE_ID,
            planRevision: run.planRevision,
            specSha: bundle.specSha,
            verificationPlanSha: bundle.verificationPlanSha,
            executionPlanSha: loadedPlan.executionPlanSha,
          })
        : null;
      const allowedManifestFiles = ossApproval ? parseApprovedManifestFiles(ossApproval.notes) : [];
      dependencyGuard = {
        allowDependencyChanges: false,
        allowedManifestFiles,
      };
    }

    const tryFinishHandoff = async (
      liveHeadSha: string,
      liveTreeSha: string,
      proofs: OutcomeProofRecord[],
    ): Promise<{ done: true; result: GoalCoordinatorResult } | { done: false; refreshedSha: string; refreshedTreeSha: string }> => {
      // Reload goal.yaml + verification_plan.yaml + plan.yaml from disk right before handoff
      const freshBundle = loadGoalBundle(rootDir, bundle.spec.id);
      const freshExecPlan = freshBundle.verificationPlanSha
        ? loadExecutionPlan(rootDir, freshBundle.spec.id, freshBundle.spec, freshBundle.specSha, freshBundle.verificationPlanSha)
        : null;
      if (
        freshBundle.specSha !== bundle.specSha ||
        freshBundle.verificationPlanSha !== bundle.verificationPlanSha ||
        (freshExecPlan?.executionPlanSha ?? null) !== executionPlanSha
      ) {
        run = store.upsertRun({
          ...run,
          specSha: freshBundle.specSha,
          verificationPlanSha: freshBundle.verificationPlanSha,
          executionPlanSha: freshExecPlan?.executionPlanSha ?? null,
          planRevision: run.planRevision + 1,
          candidateSha: null,
          candidateTreeSha: null,
          verifiedBaseSha: null,
          status: "PREFLIGHT",
          problemCode: "merge-refused",
          problemDetail: "goal.yaml, verification_plan.yaml, or plan.yaml changed during verification. Re-verify against the updated plan before handoff.",
        });
        return {
          done: true,
          result: {
            run,
            proofs,
            approvals: store.listApprovals(bundle.spec.id),
            planApprovals: store.listPlanApprovals(bundle.spec.id),
            groups: store.listGroups(run.runId, run.planRevision),
            abandonedPaidEffects: abandoned.length,
            quarantinedPatchPath,
          },
        };
      }

      // Re-verify live branch ownership, cleanliness, base ancestry, and HEAD right before handoff
      const liveCheck = inspectGoalBranch(rootDir, wt.workDir, wt.branchName, run.baseSha);
      if (liveCheck.headSha !== liveHeadSha || liveCheck.treeSha !== liveTreeSha) {
        run = store.upsertRun({
          ...run,
          candidateSha: liveCheck.headSha,
          candidateTreeSha: liveCheck.treeSha,
          verifiedBaseSha: null,
          status: "READY_FOR_VERIFICATION",
          problemCode: "merge-refused",
          problemDetail: `Goal branch '${wt.branchName}' moved from ${liveHeadSha.slice(0, 8)} to ${liveCheck.headSha.slice(0, 8)} during verification. Re-verify required.`,
        });
        return {
          done: true,
          result: {
            run,
            proofs,
            approvals: store.listApprovals(bundle.spec.id),
            planApprovals: store.listPlanApprovals(bundle.spec.id),
            groups: store.listGroups(run.runId, run.planRevision),
            abandonedPaidEffects: abandoned.length,
            quarantinedPatchPath,
          },
        };
      }

      // Delivery-aware base check + own-merge recognition + bounded merge-only base-refresh!
      const latestBase = resolveBaseForDelivery(rootDir, run.baseBranch, effectiveDeliveryMode, {
        remote: opts.remote,
        fetchRemote: opts.fetchRemote,
        runCmd: opts.deliveryRunCmd,
      });

      if (latestBase.baseSha !== run.baseSha) {
        // Check if our own candidate was already merged into base!
        if (checkCandidateAlreadyMerged({ rootDir, candidateSha: liveHeadSha, baseRef: latestBase.baseRef })) {
          const postVerify = await verifyCandidateOutcomes({
            rootDir,
            store,
            spec: bundle.spec,
            specSha: bundle.specSha,
            plan: bundle.verificationPlan!,
            verificationPlanSha: bundle.verificationPlanSha!,
            planRevision: run.planRevision,
            candidateSha: latestBase.baseSha,
            runId: run.runId,
            executionPlanSha,
            priorVerifiedCandidateSha: liveHeadSha,
            priorVerifiedTreeSha: liveTreeSha,
            noProofCache: opts.noProofCache,
            now,
          });
          run = store.upsertRun({
            ...run,
            candidateSha: liveHeadSha,
            candidateTreeSha: liveTreeSha,
            mergedSha: latestBase.baseSha,
            deliveryPhase: postVerify.status === "VERIFIED" ? "delivered" : "post_merge_verifying",
            status: postVerify.status === "VERIFIED" ? "DELIVERED" : "WAITING_FOR_HUMAN",
            problemCode: postVerify.status === "VERIFIED" ? null : "outcome-failed",
            problemDetail: postVerify.status === "VERIFIED" ? null : `Post-merge verification ${postVerify.status}.`,
          });
          return {
            done: true,
            result: {
              run,
              proofs: postVerify.proofs,
              approvals: store.listApprovals(bundle.spec.id),
              planApprovals: store.listPlanApprovals(bundle.spec.id),
              groups: store.listGroups(run.runId, run.planRevision),
              abandonedPaidEffects: abandoned.length,
              quarantinedPatchPath,
            },
          };
        }

        // Bounded merge-only base-refresh (NEVER git rebase!)
        if (run.baseRefreshesUsed < maxBaseRefreshes) {
          const refresh = attemptMergeOnlyBaseRefresh({
            workDir: wt.workDir,
            expectedBranch: wt.branchName,
            targetBaseSha: latestBase.baseSha,
            currentHeadSha: liveHeadSha,
          });
          if (refresh.status === "conflict") {
            run = store.upsertRun({
              ...run,
              baseRefreshesUsed: run.baseRefreshesUsed + 1,
              status: "WAITING_FOR_HUMAN",
              problemCode: "merge-refused",
              problemDetail: `Merge-only base refresh against '${latestBase.baseRef}' (${latestBase.baseSha.slice(0, 8)}) hit a conflict: ${refresh.detail ?? "merge conflict"}.`,
            });
            return {
              done: true,
              result: {
                run,
                proofs,
                approvals: store.listApprovals(bundle.spec.id),
                planApprovals: store.listPlanApprovals(bundle.spec.id),
                groups: store.listGroups(run.runId, run.planRevision),
                abandonedPaidEffects: abandoned.length,
                quarantinedPatchPath,
              },
            };
          }
          if (refresh.status === "merged") {
            run = store.upsertRun({
              ...run,
              baseSha: latestBase.baseSha,
              candidateSha: refresh.headSha,
              candidateTreeSha: refresh.treeSha,
              verifiedBaseSha: null,
              baseRefreshesUsed: run.baseRefreshesUsed + 1,
              status: "READY_FOR_VERIFICATION",
              problemCode: null,
              problemDetail: null,
            });
            opts.onEvent?.(
              `[REFRESH] Merged base ${latestBase.baseSha.slice(0, 8)} cleanly (${run.baseRefreshesUsed}/${maxBaseRefreshes}) -> re-verifying ${refresh.headSha.slice(0, 8)}.`,
            );
            return { done: false, refreshedSha: refresh.headSha, refreshedTreeSha: refresh.treeSha };
          }
        }

        run = store.upsertRun({
          ...run,
          status: "WAITING_FOR_HUMAN",
          problemCode: "merge-refused",
          problemDetail: `Base branch '${run.baseBranch}' moved from ${run.baseSha.slice(0, 8)} to ${latestBase.baseSha.slice(0, 8)} since verification. Refresh and re-verify before handoff.`,
        });
        return {
          done: true,
          result: {
            run,
            proofs,
            approvals: store.listApprovals(bundle.spec.id),
            planApprovals: store.listPlanApprovals(bundle.spec.id),
            groups: store.listGroups(run.runId, run.planRevision),
            abandonedPaidEffects: abandoned.length,
            quarantinedPatchPath,
          },
        };
      }

      // Mode B PR Publication (`gate_open_pr` separate from `gate_6_promote`!)
      if (effectiveDeliveryMode === "mode_b_pr") {
        if (requireHumanHandoff) {
          const openPrApproval = store.hasCurrentApproval({
            goalId: bundle.spec.id,
            runId: run.runId,
            gateId: OPEN_PR_GATE_ID,
            candidateSha: liveHeadSha,
            planRevision: run.planRevision,
            specSha: bundle.specSha,
            verificationPlanSha: bundle.verificationPlanSha!,
            executionPlanSha,
            verifiedBaseSha: run.baseSha,
          });
          if (!openPrApproval) {
            run = store.upsertRun({
              ...run,
              candidateSha: liveHeadSha,
              candidateTreeSha: liveTreeSha,
              verifiedBaseSha: run.baseSha,
              status: "VERIFIED",
              problemCode: null,
              problemDetail: `All ${proofs.length} outcome(s) verified on ${liveHeadSha.slice(0, 8)}. Run 'sdd goal approve --id ${bundle.spec.id} --gate ${OPEN_PR_GATE_ID} --actor <name>' to publish PR.`,
            });
            return {
              done: true,
              result: {
                run,
                proofs,
                approvals: store.listApprovals(bundle.spec.id),
                planApprovals: store.listPlanApprovals(bundle.spec.id),
                groups: store.listGroups(run.runId, run.planRevision),
                abandonedPaidEffects: abandoned.length,
                quarantinedPatchPath,
              },
            };
          }
        }

        const provider = resolveDeliveryProvider(project.config.factory?.vcs?.provider, opts.deliveryProvider);
        // Persist publication intent BEFORE pushing/creating PR so crash recovery reconciles without duplicate PRs!
        run = store.upsertRun({
          ...run,
          candidateSha: liveHeadSha,
          candidateTreeSha: liveTreeSha,
          verifiedBaseSha: run.baseSha,
          deliveryPhase: "pr_open",
          prProvider: provider,
          prHeadSha: liveHeadSha,
        });
        try {
          const pub = publishFrozenCandidatePr({
            workDir: wt.workDir,
            branchName: wt.branchName,
            candidateSha: liveHeadSha,
            baseBranch: run.baseBranch,
            provider,
            title: `${bundle.spec.title} (${bundle.spec.id})`,
            body: `Goal: ${bundle.spec.goal}\nCandidate: ${liveHeadSha}\nVerified Outcomes: ${proofs.map((p) => `${p.outcomeId}=${p.verdict}`).join(", ")}`,
            remote: opts.remote,
            runCmd: opts.deliveryRunCmd,
          });
          run = store.upsertRun({
            ...run,
            prId: pub.prId,
            prUrl: pub.prUrl,
            prHeadSha: pub.prHeadSha,
            deliveryPhase: "pr_open",
            status: "PR_OPEN",
            problemCode: null,
            problemDetail: `Published PR #${pub.prId} (${pub.prUrl}) for frozen candidate ${pub.prHeadSha.slice(0, 8)}.`,
          });
        } catch (err) {
          run = store.upsertRun({
            ...run,
            deliveryPhase: "pr_open",
            status: "ENVIRONMENT_FAILURE",
            problemCode: "environment",
            problemDetail: `Failed to publish PR: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return {
          done: true,
          result: {
            run,
            proofs,
            approvals: store.listApprovals(bundle.spec.id),
            planApprovals: store.listPlanApprovals(bundle.spec.id),
            groups: store.listGroups(run.runId, run.planRevision),
            abandonedPaidEffects: abandoned.length,
            quarantinedPatchPath,
          },
        };
      }

      // Local handoff (`gate_6_promote`)
      if (requireHumanHandoff) {
        const approval = store.hasCurrentApproval({
          goalId: bundle.spec.id,
          runId: run.runId,
          gateId: "gate_6_promote",
          candidateSha: liveHeadSha,
          planRevision: run.planRevision,
          specSha: bundle.specSha,
          verificationPlanSha: bundle.verificationPlanSha!,
          executionPlanSha,
          verifiedBaseSha: run.baseSha,
        });
        if (!approval) {
          run = store.upsertRun({
            ...run,
            candidateSha: liveHeadSha,
            candidateTreeSha: liveTreeSha,
            verifiedBaseSha: run.baseSha,
            status: "VERIFIED",
            problemCode: null,
            problemDetail: `All ${proofs.length} outcome(s) verified on ${liveHeadSha.slice(0, 8)}. Run 'sdd goal approve --id ${bundle.spec.id} --gate gate_6_promote --actor <name>' to hand off.`,
          });
          return {
            done: true,
            result: {
              run,
              proofs,
              approvals: store.listApprovals(bundle.spec.id),
              planApprovals: store.listPlanApprovals(bundle.spec.id),
              groups: store.listGroups(run.runId, run.planRevision),
              abandonedPaidEffects: abandoned.length,
              quarantinedPatchPath,
            },
          };
        }
      }

      run = store.upsertRun({
        ...run,
        candidateSha: liveHeadSha,
        candidateTreeSha: liveTreeSha,
        verifiedBaseSha: run.baseSha,
        status: "HANDED_OFF",
        problemCode: null,
        problemDetail: null,
      });
      return {
        done: true,
        result: {
          run,
          proofs,
          approvals: store.listApprovals(bundle.spec.id),
          planApprovals: store.listPlanApprovals(bundle.spec.id),
          groups: store.listGroups(run.runId, run.planRevision),
          abandonedPaidEffects: abandoned.length,
          quarantinedPatchPath,
        },
      };
    };

    // ------------------------------------------------------------------------
    // 3. Bounded Execution -> Verification -> REPAIR_PENDING / Base-Refresh Loop
    // ------------------------------------------------------------------------
    let lastProofs: OutcomeProofRecord[] = [];
    let pendingOutcomeRepairFailureText: string | null = null;
    const maxLoopIterations = maxTaskRepairs + maxBaseRefreshes + 1;

    for (let cycle = 0; cycle <= maxLoopIterations; cycle++) {
      const liveBranch = inspectGoalBranch(rootDir, wt.workDir, wt.branchName, run.baseSha);
      const isVerifyOnlyResume =
        run.candidateSha !== null &&
        (run.status === "READY_FOR_VERIFICATION" ||
          run.status === "VERIFYING" ||
          run.status === "VERIFIED" ||
          run.status === "INCONCLUSIVE" ||
          run.status === "HANDED_OFF" ||
          (run.status === "WAITING_FOR_HUMAN" && run.problemCode === "other" && (run.problemDetail ?? "").includes("human sign-off")));

      let candidateSha = run.candidateSha;
      let candidateTreeSha = run.candidateTreeSha;

      if (isVerifyOnlyResume) {
        if (liveBranch.headSha !== candidateSha) {
          candidateSha = liveBranch.headSha;
          candidateTreeSha = liveBranch.treeSha;
          run = store.upsertRun({
            ...run,
            candidateSha,
            candidateTreeSha,
            verifiedBaseSha: null,
            status: "READY_FOR_VERIFICATION",
          });
        }
      } else if (loadedPlan && run.status === "REPAIR_PENDING" && pendingOutcomeRepairFailureText) {
        // Whole-goal outcome repair on a planned goal: NEVER reopen finished groups — seed a fresh direct-fix at HEAD!
        const repairOrdinal = run.repairsUsed + 1;
        const repairGroupId = `__repair_${repairOrdinal}__`;
        const repairInitId = `goal-${bundle.spec.id}-repair-${repairOrdinal}`;
        const repairGroupSpec: GoalGroupSpec = {
          id: repairGroupId,
          title: `Outcome repair #${repairOrdinal}`,
          engine: "direct-fix",
          objective: pendingOutcomeRepairFailureText,
          outcome_ids: bundle.spec.expected_outcomes.map((o) => o.id),
        };
        const repairHash = computeGroupHash(repairGroupSpec, {});
        const settledFindings = store.listSettledFindingsForRun(run.runId).map((f) =>
          f.filePath ? `[${f.filePath}] ${f.summary}` : f.summary,
        );
        const collectedFindings: Array<{ summary: string; filePath?: string }> = [];

        run = store.upsertRun({ ...run, status: "EXECUTING", problemCode: null, problemDetail: null });
        const engineRes = await runManagedDirectFixGroup({
          workDir: wt.workDir,
          goalRunId: run.runId,
          initiativeId: repairInitId,
          spec: bundle.spec,
          plan: bundle.verificationPlan,
          planRevision: run.planRevision,
          store,
          governor,
          group: repairGroupSpec,
          groupHash: repairHash,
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
          dependencyGuard,
          settledFindingsContext: settledFindings.length > 0 ? settledFindings : undefined,
          onSettledBlockingFindings: (items) => collectedFindings.push(...items),
          onEvent: opts.onEvent,
        });

        run.repairsUsed = repairOrdinal;
        run.spentUsd = engineRes.spentUsd;

        if (engineRes.status !== "READY_FOR_VERIFICATION" || !engineRes.candidateSha || !engineRes.candidateTreeSha) {
          const statusMap = engineRes.status === "BLOCKED" ? "WAITING_FOR_HUMAN" : engineRes.status;
          const resolvedCode: ProblemCode =
            engineRes.problemCode === "no-change" || engineRes.problemCode === "repair-gave-up"
              ? "repair-gave-up"
              : (engineRes.problemCode ?? "review-blocked");
          run = store.upsertRun({
            ...run,
            status: statusMap,
            problemCode: resolvedCode,
            problemDetail: engineRes.reason ?? `Outcome repair halted with ${engineRes.status}.`,
          });
          return {
            run,
            proofs: lastProofs,
            approvals: store.listApprovals(bundle.spec.id),
            planApprovals: store.listPlanApprovals(bundle.spec.id),
            groups: store.listGroups(run.runId, run.planRevision),
            abandonedPaidEffects: abandoned.length,
            quarantinedPatchPath,
          };
        }

        if (collectedFindings.length > 0) {
          store.recordSettledFindings(
            collectedFindings.map((f) => ({
              runId: run.runId,
              goalId: bundle.spec.id,
              groupId: repairGroupId,
              initiativeId: repairInitId,
              summary: f.summary,
              filePath: f.filePath ?? null,
            })),
          );
        }
        candidateSha = engineRes.candidateSha;
        candidateTreeSha = engineRes.candidateTreeSha;
        pendingOutcomeRepairFailureText = null;
        run = store.upsertRun({
          ...run,
          candidateSha,
          candidateTreeSha,
          status: "READY_FOR_VERIFICATION",
          problemCode: null,
          problemDetail: null,
        });
      } else if (loadedPlan) {
        // Multi-group serial DAG execution on consolidated branch `goal/<id>` (Slices 2, 3, 5)
        const sortedGroups = topologicalSortGroups(loadedPlan.plan.groups);
        const depHashes: Record<string, string> = {};
        const reusedGroupIds = new Set<string>();
        installWorktreeLocalExcludes(wt.workDir);

        run = store.upsertRun({ ...run, status: "EXECUTING", problemCode: null, problemDetail: null });

        for (const group of sortedGroups) {
          const groupHash = computeGroupHash(group, depHashes);
          depHashes[group.id] = groupHash;

          // Selective replan reuse: only reuse if completed with exact groupHash, all upstream deps reused, and integrated in HEAD!
          const allDepsReused = (group.depends_on ?? []).every((d) => reusedGroupIds.has(d.from));
          const priorCompleted = allDepsReused ? store.findCompletedGroupByHash(run.runId, groupHash) : null;
          if (
            priorCompleted?.headSha &&
            checkCandidateAlreadyMerged({ rootDir: wt.workDir, candidateSha: priorCompleted.headSha, baseRef: "HEAD" })
          ) {
            reusedGroupIds.add(group.id);
            store.upsertGroup({
              runId: run.runId,
              planRevision: run.planRevision,
              groupId: group.id,
              groupHash,
              engine: group.engine,
              initiativeId: priorCompleted.initiativeId,
              status: "completed",
              baseSha: priorCompleted.baseSha,
              headSha: priorCompleted.headSha,
              treeSha: priorCompleted.treeSha,
              repairsUsed: priorCompleted.repairsUsed,
            });
            opts.onEvent?.(`[GOAL] Reused completed group '${group.id}' (${groupHash.slice(0, 8)}) already integrated in HEAD.`);
            continue;
          }

          const groupInitId = `goal-${bundle.spec.id}-${group.id}-${groupHash.slice(0, 6)}`;
          const groupOutcomes = bundle.spec.expected_outcomes.filter((o) => group.outcome_ids.includes(o.id));
          const settledFindings = store.listSettledFindingsForRun(run.runId).map((f) =>
            f.filePath ? `[${f.filePath}] ${f.summary}` : f.summary,
          );
          const collectedFindings: Array<{ summary: string; filePath?: string }> = [];
          const groupStartHead = runGit(["rev-parse", "HEAD"], wt.workDir).stdout;

          let engineRes;
          if (group.engine === "direct-fix") {
            engineRes = await runManagedDirectFixGroup({
              workDir: wt.workDir,
              goalRunId: run.runId,
              initiativeId: groupInitId,
              spec: bundle.spec,
              plan: bundle.verificationPlan,
              planRevision: run.planRevision,
              store,
              governor,
              group,
              groupHash,
              groupOutcomes,
              approvedOutputPaths: group.output_paths,
              dependencyGuard,
              settledFindingsContext: settledFindings.length > 0 ? settledFindings : undefined,
              onSettledBlockingFindings: (items) => collectedFindings.push(...items),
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
          } else {
            const initPath = path.join(wt.workDir, ".sdd", "initiatives", groupInitId, "context.yaml");
            if (!fs.existsSync(initPath)) {
              initInitiative(wt.workDir, { id: groupInitId, title: group.title });
              const initProj = loadProject(wt.workDir, { initiativeId: groupInitId });
              initProj.context.initiative.title = `${group.title} — ${group.objective.slice(0, 140)}`;
              persistContext(wt.workDir, initProj.context, initProj.contextPath);
              commitLocalCheckpoint(wt.workDir, "init", `seed group ${group.id} (${groupInitId})`);
            }
            store.upsertGroup({
              runId: run.runId,
              planRevision: run.planRevision,
              groupId: group.id,
              groupHash,
              engine: group.engine,
              initiativeId: groupInitId,
              status: "executing",
              baseSha: groupStartHead,
              headSha: groupStartHead,
              treeSha: null,
              repairsUsed: store.getGroup(run.runId, run.planRevision, group.id)?.repairsUsed ?? 0,
            });
            engineRes = await runManagedFactoryEngine({
              workDir: wt.workDir,
              goalRunId: run.runId,
              initiativeId: groupInitId,
              groupId: group.id,
              spec: bundle.spec,
              plan: bundle.verificationPlan,
              planRevision: run.planRevision,
              store,
              governor,
              groupOutcomes,
              groupObjective: group.objective,
              approvedOutputPaths: group.output_paths,
              dependencyGuard,
              settledFindingsContext: settledFindings.length > 0 ? settledFindings : undefined,
              onSettledBlockingFindings: (items) => collectedFindings.push(...items),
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
          }

          run.spentUsd = engineRes.spentUsd;

          if (engineRes.status !== "READY_FOR_VERIFICATION" || !engineRes.candidateSha || !engineRes.candidateTreeSha) {
            const problemMap: Record<typeof engineRes.status, ProblemCode> = {
              READY_FOR_VERIFICATION: "other",
              WAITING_FOR_HUMAN: "other",
              PAUSED_VENDOR_LIMIT: "vendor-limit",
              BUDGET_EXCEEDED: "budget",
              ENVIRONMENT_FAILURE: "environment",
              BLOCKED: "review-blocked",
            };
            const statusMap = engineRes.status === "BLOCKED" ? "WAITING_FOR_HUMAN" : engineRes.status;
            store.upsertGroup({
              runId: run.runId,
              planRevision: run.planRevision,
              groupId: group.id,
              groupHash,
              engine: group.engine,
              initiativeId: groupInitId,
              status: statusMap === "WAITING_FOR_HUMAN" ? "executing" : "failed",
              baseSha: groupStartHead,
              headSha: engineRes.candidateSha ?? runGit(["rev-parse", "HEAD"], wt.workDir).stdout,
              treeSha: engineRes.candidateTreeSha ?? null,
              repairsUsed: engineRes.repairsUsed,
            });
            run = store.upsertRun({
              ...run,
              status: statusMap,
              problemCode: engineRes.problemCode ?? problemMap[engineRes.status],
              problemDetail: engineRes.reason ?? `Group '${group.id}' halted with ${engineRes.status}.`,
            });
            return {
              run,
              proofs: lastProofs,
              approvals: store.listApprovals(bundle.spec.id),
              planApprovals: store.listPlanApprovals(bundle.spec.id),
              groups: store.listGroups(run.runId, run.planRevision),
              abandonedPaidEffects: abandoned.length,
              quarantinedPatchPath,
            };
          }

          // Group completed cleanly! Persist checkpoint & export genuine settled blocking findings into SQLite (Slice 5)
          store.upsertGroup({
            runId: run.runId,
            planRevision: run.planRevision,
            groupId: group.id,
            groupHash,
            engine: group.engine,
            initiativeId: groupInitId,
            status: "completed",
            baseSha: groupStartHead,
            headSha: engineRes.candidateSha,
            treeSha: engineRes.candidateTreeSha,
            repairsUsed: engineRes.repairsUsed,
          });
          if (collectedFindings.length > 0) {
            store.recordSettledFindings(
              collectedFindings.map((f) => ({
                runId: run.runId,
                goalId: bundle.spec.id,
                groupId: group.id,
                initiativeId: groupInitId,
                summary: f.summary,
                filePath: f.filePath ?? null,
              })),
            );
          }
          reusedGroupIds.add(group.id);
        }

        const frozen = freezeCleanCandidate(wt.workDir);
        candidateSha = frozen.candidateSha;
        candidateTreeSha = frozen.candidateTreeSha;
        const postExecCheck = inspectGoalBranch(rootDir, wt.workDir, wt.branchName, run.baseSha);
        if (postExecCheck.headSha !== candidateSha || postExecCheck.treeSha !== candidateTreeSha) {
          throw new RunError(
            "merge-refused",
            `Candidate SHA drifted after group execution (expected ${candidateSha.slice(0, 8)}, live HEAD is ${postExecCheck.headSha.slice(0, 8)}).`,
          );
        }
        run = store.upsertRun({
          ...run,
          candidateSha,
          candidateTreeSha,
          status: "READY_FOR_VERIFICATION",
          problemCode: null,
          problemDetail: null,
        });
      } else {
        // Legacy Phase 1 single-group path (no plan.yaml)
        const initPath = path.join(wt.workDir, ".sdd", "initiatives", run.initiativeId, "context.yaml");
        if (!fs.existsSync(initPath)) {
          initInitiative(wt.workDir, { id: run.initiativeId, title: bundle.spec.title });
          const initProj = loadProject(wt.workDir, { initiativeId: run.initiativeId });
          initProj.context.initiative.title = `${bundle.spec.title} — ${bundle.spec.goal.slice(0, 140)}`;
          persistContext(wt.workDir, initProj.context, initProj.contextPath);
          commitLocalCheckpoint(wt.workDir, "init", `seed initiative ${run.initiativeId} for goal ${bundle.spec.id}`);
        }

        const wasRepairCycle = run.status === "REPAIR_PENDING";
        const repairsBefore = run.repairsUsed;
        run = store.upsertRun({ ...run, status: "EXECUTING", problemCode: null, problemDetail: null });
        const engineRes = await runManagedFactoryEngine({
          workDir: wt.workDir,
          goalRunId: run.runId,
          initiativeId: run.initiativeId,
          groupId: DEFAULT_GROUP_ID,
          spec: bundle.spec,
          plan: bundle.verificationPlan,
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

        run.repairsUsed =
          wasRepairCycle && engineRes.status === "READY_FOR_VERIFICATION" && engineRes.repairsUsed === repairsBefore
            ? repairsBefore + 1
            : engineRes.repairsUsed;
        run.spentUsd = engineRes.spentUsd;

        if (engineRes.status !== "READY_FOR_VERIFICATION" || !engineRes.candidateSha || !engineRes.candidateTreeSha) {
          const problemMap: Record<typeof engineRes.status, ProblemCode> = {
            READY_FOR_VERIFICATION: "other",
            WAITING_FOR_HUMAN: "other",
            PAUSED_VENDOR_LIMIT: "vendor-limit",
            BUDGET_EXCEEDED: "budget",
            ENVIRONMENT_FAILURE: "environment",
            BLOCKED: "review-blocked",
          };
          const statusMap = engineRes.status === "BLOCKED" ? "WAITING_FOR_HUMAN" : engineRes.status;
          const resolvedProblemCode: ProblemCode =
            wasRepairCycle && (engineRes.problemCode === "no-change" || engineRes.problemCode === "repair-gave-up")
              ? "repair-gave-up"
              : (engineRes.problemCode ?? problemMap[engineRes.status]);
          run = store.upsertRun({
            ...run,
            status: statusMap,
            problemCode: resolvedProblemCode,
            problemDetail: engineRes.reason ?? `Execution halted with ${engineRes.status}.`,
          });
          return {
            run,
            proofs: lastProofs,
            approvals: store.listApprovals(bundle.spec.id),
            planApprovals: store.listPlanApprovals(bundle.spec.id),
            groups: store.listGroups(run.runId, run.planRevision),
            abandonedPaidEffects: abandoned.length,
            quarantinedPatchPath,
          };
        }

        candidateSha = engineRes.candidateSha;
        candidateTreeSha = engineRes.candidateTreeSha;
        const postExecCheck = inspectGoalBranch(rootDir, wt.workDir, wt.branchName, run.baseSha);
        if (postExecCheck.headSha !== candidateSha || postExecCheck.treeSha !== candidateTreeSha) {
          throw new RunError(
            "merge-refused",
            `Candidate SHA drifted after execution (expected ${candidateSha.slice(0, 8)}, live HEAD is ${postExecCheck.headSha.slice(0, 8)}).`,
          );
        }
        run = store.upsertRun({
          ...run,
          candidateSha,
          candidateTreeSha,
          status: "READY_FOR_VERIFICATION",
          problemCode: null,
          problemDetail: null,
        });
      }

      // Independent verification on exact frozen live candidateSha (E7 + Tree-SHA Proof Cache)
      run = store.upsertRun({ ...run, status: "VERIFYING" });
      const verifyRes = await verifyCandidateOutcomes({
        rootDir: wt.workDir,
        store,
        spec: bundle.spec,
        specSha: bundle.specSha,
        plan: bundle.verificationPlan,
        verificationPlanSha: bundle.verificationPlanSha,
        planRevision: run.planRevision,
        candidateSha: candidateSha!,
        runId: run.runId,
        executionPlanSha,
        verifiedBaseSha: run.baseSha,
        noProofCache: opts.noProofCache,
        now,
      });
      lastProofs = verifyRes.proofs;

      if (verifyRes.status === "VERIFIED") {
        const handoff = await tryFinishHandoff(candidateSha!, verifyRes.treeSha, verifyRes.proofs);
        if (handoff.done) return handoff.result;
        // Clean base-refresh occurred -> loop to re-verify refreshed candidateSha!
        continue;
      }

      // Outcome FAILED with repairs left -> REPAIR_PENDING
      if (verifyRes.status === "FAILED" && run.repairsUsed < maxTaskRepairs) {
        const repairOrdinal = run.repairsUsed + 1;
        const failureSummaries = verifyRes.proofs
          .filter((p) => p.verdict === "FAIL")
          .map((p) => `${p.outcomeId}: ${p.summary}`);

        if (loadedPlan) {
          // Planned goals: seed a fresh direct-fix repair at HEAD next iteration (never reopen completed groups!)
          pendingOutcomeRepairFailureText = `Fix failed independent goal outcome(s) on ${candidateSha!.slice(0, 8)}:\n${failureSummaries.map((s) => `- ${s}`).join("\n")}`;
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
                id: `OUTCOME-${p.outcomeId}-R${repairOrdinal}`,
                axis: "runtime" as const,
                severity: "blocking" as const,
                description: `Independent outcome ${p.outcomeId} failed on ${candidateSha!.slice(0, 8)}: ${p.summary}`,
                evidence: p.outcomeId,
                status: "open" as const,
              })),
          ];
          persistContext(wt.workDir, initProj.context, initProj.contextPath);
          commitLocalCheckpoint(wt.workDir, "repair_pending", `queue outcome repair #${repairOrdinal}`);
        }

        run = store.upsertRun({
          ...run,
          candidateSha: null,
          candidateTreeSha: null,
          verifiedBaseSha: null,
          status: "REPAIR_PENDING",
          problemCode: "outcome-failed",
          problemDetail: `Outcome verification failed; starting repair ${repairOrdinal}/${maxTaskRepairs}: ${failureSummaries.join("; ")}`,
        });
        opts.onEvent?.(`[GOAL] ${run.problemDetail}`);
        continue;
      }

      const problemCode: ProblemCode =
        verifyRes.status === "INCONCLUSIVE"
          ? "outcome-inconclusive"
          : verifyRes.status === "WAITING_FOR_HUMAN"
            ? "other"
            : run.repairsUsed >= maxTaskRepairs && maxTaskRepairs > 0
              ? "repair-gave-up"
              : "outcome-failed";

      const detail =
        verifyRes.status === "WAITING_FOR_HUMAN"
          ? `Awaiting human sign-off for outcome(s): ${verifyRes.awaitingApprovalOutcomes.join(", ")}.`
          : verifyRes.status === "INCONCLUSIVE"
            ? `Inconclusive outcome(s): ${verifyRes.inconclusiveOutcomes.join(", ")}.`
            : `Failed outcome(s): ${verifyRes.failedOutcomes.join(", ")} (repairs used: ${run.repairsUsed}/${maxTaskRepairs}).`;

      run = store.upsertRun({
        ...run,
        candidateSha: candidateSha!,
        candidateTreeSha: verifyRes.treeSha,
        status: verifyRes.status === "INCONCLUSIVE" ? "INCONCLUSIVE" : "WAITING_FOR_HUMAN",
        problemCode,
        problemDetail: detail,
      });

      return {
        run,
        proofs: verifyRes.proofs,
        approvals: store.listApprovals(bundle.spec.id),
        planApprovals: store.listPlanApprovals(bundle.spec.id),
        groups: store.listGroups(run.runId, run.planRevision),
        abandonedPaidEffects: abandoned.length,
        quarantinedPatchPath,
      };
    }

    throw new RunError("repair-gave-up", `Goal '${bundle.spec.id}' exhausted repair loop.`);
  } finally {
    lock.release();
    store.close();
  }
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
    const proofs =
      run?.candidateTreeSha && run.verificationPlanSha
        ? store.listProofsForTree(run.candidateTreeSha, run.verificationPlanSha)
        : [];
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
 * `(runId, planRevision, specSha, verificationPlanSha, executionPlanSha)` and explicit manifest files.
 */
export function approveGoalOssAdoption(opts: {
  rootDir: string;
  goalId: string;
  actor: string;
  allowedManifestFiles?: string[];
  notes?: string;
}): PlanApprovalRecord {
  const rootDir = path.resolve(opts.rootDir);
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
 * and a live branch HEAD matching `candidateSha`.
 */
export function approveGoalGate(opts: {
  rootDir: string;
  goalId: string;
  gateId: string;
  actor: string;
  groupId?: string;
  notes?: string;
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
    return store.recordApproval({
      goalId: bundle.spec.id,
      runId: run.runId,
      gateId: opts.gateId,
      actor: opts.actor,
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
