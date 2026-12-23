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
import { commitLocalCheckpoint, freezeCleanCandidate, runManagedFactoryEngine } from "./engines/factory.ts";
import { loadGoalBundle, resolveConfinedNoSymlink } from "./spec.ts";
import { GoalStore } from "./store.ts";
import type { GoalApprovalRecord, GoalRunRecord, OutcomeProofRecord } from "./types.ts";
import { verifyCandidateOutcomes } from "./verification.ts";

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
  allowSameVendorReview?: boolean;
  noProofCache?: boolean;
  /** When true (default in Phase 1), requires an explicit SQLite human approval on candidateSha to reach HANDED_OFF. */
  requireHumanHandoff?: boolean;
  governor?: ResourceGovernor;
  now?: () => Date;
  onEvent?: (msg: string) => void;
}

export interface GoalCoordinatorResult {
  run: GoalRunRecord;
  proofs: OutcomeProofRecord[];
  approvals: GoalApprovalRecord[];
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

function resolveBaseBranchAndSha(rootDir: string, preferred?: string): { baseBranch: string; baseSha: string } {
  const branch = preferred || runGit(["branch", "--show-current"], rootDir).stdout || "main";
  const sha = runGit(["rev-parse", "--verify", branch], rootDir);
  if (!sha.ok || !sha.stdout) {
    throw new RunError("environment", `Cannot resolve base branch '${branch}': ${sha.stderr}`);
  }
  return { baseBranch: branch, baseSha: sha.stdout };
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
        `Goal branch '${expectedBranch}' (${frozen.candidateSha.slice(0, 8)}) does not incorporate base commit ${requiredBaseSha.slice(0, 8)}. Rebase and re-verify before handoff.`,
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

/**
 * Primary Phase 1 Goal Coordinator entry point (`sdd goal run` / `sdd goal resume`).
 */
export async function runGoal(opts: RunGoalOptions): Promise<GoalCoordinatorResult> {
  const now = opts.now ?? (() => new Date());
  const rootDir = path.resolve(opts.rootDir);
  const project = loadProject(rootDir);
  const bundle = loadGoalBundle(rootDir, opts.goalId);

  if (!bundle.verificationPlan || !bundle.verificationPlanSha) {
    throw new RunError(
      "settings",
      `Goal '${opts.goalId}' has no approved verification_plan.yaml at ${bundle.verificationPlanPath}. Bind outcomes first ('sdd goal plan --id ${opts.goalId}').`,
    );
  }

  const governor = opts.governor ?? new ResourceGovernor({ onWaiting: opts.onEvent });
  const store = new GoalStore(rootDir, project.config.project.id, bundle.spec.id, now);
  const lock = store.acquireOwnerLock();

  try {
    const existing = store.getRun(bundle.spec.id);
    const { baseBranch, baseSha: currentBaseSha } = resolveBaseBranchAndSha(
      rootDir,
      existing?.baseBranch ?? bundle.spec.base_branch ?? project.config.factory?.vcs?.base_branch,
    );

    const runId = existing?.runId ?? `goal-${bundle.spec.id}-${crypto.randomBytes(4).toString("hex")}`;
    const initiativeId = existing?.initiativeId ?? `goal-${bundle.spec.id}`;
    const limitUsd = opts.maxCostUsd ?? bundle.spec.policy?.max_cost_usd ?? existing?.limitUsd ?? null;
    const maxTaskRepairs = Math.max(0, bundle.spec.policy?.max_task_repairs ?? 2);

    // Advance planRevision & invalidate stale candidate/approvals whenever spec or verification plan changes (Finding #2)
    const planChanged =
      existing !== null &&
      (existing.specSha !== bundle.specSha || existing.verificationPlanSha !== bundle.verificationPlanSha);

    let run: GoalRunRecord = existing
      ? {
          ...existing,
          specSha: bundle.specSha,
          verificationPlanSha: bundle.verificationPlanSha,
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
          planRevision: 1,
          baseBranch,
          baseSha: currentBaseSha,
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

    if (planChanged) {
      run = store.upsertRun(run);
    }

    // Reconcile any interrupted paid LLM effects from a previous crashed process (E6 + Finding #14)
    const abandoned = store.reconcileInterruptedPaidEffects(run.runId);
    run.spentUsd = store.totalCommittedSpendUsd(run.runId);

    // Validate repo & branch ownership BEFORE any destructive crash quarantine/reset (Additional Gap A)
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
        abandonedPaidEffects: abandoned.length,
        quarantinedPatchPath,
      };
    }

    // Ensure coordinator-owned worktree exists; quarantine & reset any dirty files if it was just discovered/reused (E5)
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
      // Re-verify repo & branch ownership immediately before any destructive quarantine/reset (Gap A)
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

    const tryFinishHandoff = (
      liveHeadSha: string,
      liveTreeSha: string,
      proofs: OutcomeProofRecord[],
    ): GoalCoordinatorResult => {
      // Reload goal.yaml + verification_plan.yaml from disk right before handoff so concurrent replans can never slip through (Finding #2)
      const freshBundle = loadGoalBundle(rootDir, bundle.spec.id);
      if (
        freshBundle.specSha !== bundle.specSha ||
        freshBundle.verificationPlanSha !== bundle.verificationPlanSha
      ) {
        run = store.upsertRun({
          ...run,
          specSha: freshBundle.specSha,
          verificationPlanSha: freshBundle.verificationPlanSha,
          planRevision: run.planRevision + 1,
          candidateSha: null,
          candidateTreeSha: null,
          verifiedBaseSha: null,
          status: "PREFLIGHT",
          problemCode: "merge-refused",
          problemDetail: "goal.yaml or verification_plan.yaml changed during verification. Re-verify against the updated plan before handoff.",
        });
        return { run, proofs, approvals: store.listApprovals(bundle.spec.id), abandonedPaidEffects: abandoned.length, quarantinedPatchPath };
      }

      // Re-verify live branch ownership, cleanliness, base ancestry, and HEAD right before handoff (Finding #1)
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
        return { run, proofs, approvals: store.listApprovals(bundle.spec.id), abandonedPaidEffects: abandoned.length, quarantinedPatchPath };
      }

      const latestBase = resolveBaseBranchAndSha(rootDir, run.baseBranch).baseSha;
      if (latestBase !== run.baseSha) {
        run = store.upsertRun({
          ...run,
          status: "WAITING_FOR_HUMAN",
          problemCode: "merge-refused",
          problemDetail: `Base branch '${run.baseBranch}' moved from ${run.baseSha.slice(0, 8)} to ${latestBase.slice(0, 8)} since verification. Rebase and re-verify before handoff.`,
        });
        return { run, proofs, approvals: store.listApprovals(bundle.spec.id), abandonedPaidEffects: abandoned.length, quarantinedPatchPath };
      }

      if (requireHumanHandoff) {
        const approval = store.hasCurrentApproval({
          goalId: bundle.spec.id,
          gateId: "gate_6_promote",
          candidateSha: liveHeadSha,
          planRevision: run.planRevision,
          specSha: bundle.specSha,
          verificationPlanSha: bundle.verificationPlanSha,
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
          return { run, proofs, approvals: store.listApprovals(bundle.spec.id), abandonedPaidEffects: abandoned.length, quarantinedPatchPath };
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
      return { run, proofs, approvals: store.listApprovals(bundle.spec.id), abandonedPaidEffects: abandoned.length, quarantinedPatchPath };
    };

    // Bounded execution -> verification -> REPAIR_PENDING loop (Finding #15)
    let lastProofs: OutcomeProofRecord[] = [];
    for (let cycle = 0; cycle <= maxTaskRepairs; cycle++) {
      // Reconcile live goal branch ownership, cleanliness, and base ancestry before deciding whether we can verify directly (Findings #1, #15)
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
        // Always bind verification to live HEAD (if someone added a commit on the goal branch, re-verify that commit!)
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
      } else {
        // Ensure sharded initiative exists & carries goal context before running Factory (Finding #9)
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

        // Avoid double-charging: Factory's consumeRepair() charges the repair once; only charge here if Factory returned without charging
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
            abandonedPaidEffects: abandoned.length,
            quarantinedPatchPath,
          };
        }

        candidateSha = engineRes.candidateSha;
        candidateTreeSha = engineRes.candidateTreeSha;
        // Recheck live ownership, cleanliness, and base ancestry of the candidate returned by Factory immediately before verification (Finding #1)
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
        noProofCache: opts.noProofCache,
        now,
      });
      lastProofs = verifyRes.proofs;

      if (verifyRes.status === "VERIFIED") {
        return tryFinishHandoff(candidateSha!, verifyRes.treeSha, verifyRes.proofs);
      }

      // If outcomes FAILED and persistent repair budget remains -> transition REPAIR_PENDING and re-enter Factory (Finding #15)
      // Note: do NOT pre-increment repairsUsed here; Factory's consumeRepair() charges the single repair right before running!
      if (verifyRes.status === "FAILED" && run.repairsUsed < maxTaskRepairs) {
        const repairOrdinal = run.repairsUsed + 1;
        const failureSummaries = verifyRes.proofs
          .filter((p) => p.verdict === "FAIL")
          .map((p) => `${p.outcomeId}: ${p.summary}`);

        // Inject failed outcome findings into initiative context so Factory runs a targeted managed fix cycle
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
} {
  const project = loadProject(rootDir);
  const bundle = loadGoalBundle(rootDir, goalId);
  const store = new GoalStore(rootDir, project.config.project.id, bundle.spec.id);
  try {
    const run = store.getRun(bundle.spec.id);
    const proofs =
      run?.candidateTreeSha && bundle.verificationPlanSha
        ? store.listProofsForTree(run.candidateTreeSha, bundle.verificationPlanSha)
        : [];
    const approvals = store.listApprovals(bundle.spec.id);
    return { run, proofs, approvals };
  } finally {
    store.close();
  }
}

/**
 * Records an authoritative SQLite human approval bound to exact `candidateSha`, `planRevision`,
 * `specSha`, and `verificationPlanSha`. Promotion (`gate_6_promote`) strictly requires `status === "VERIFIED"`
 * and a live branch HEAD matching `candidateSha` (Finding #2).
 */
export function approveGoalGate(opts: {
  rootDir: string;
  goalId: string;
  gateId: string;
  actor: string;
  notes?: string;
}): GoalApprovalRecord {
  const rootDir = path.resolve(opts.rootDir);
  const project = loadProject(rootDir);
  const store = new GoalStore(rootDir, project.config.project.id, opts.goalId);
  // Acquire coordinator ownership lock BEFORE loading goal.yaml + verification_plan.yaml to prevent stale approvals (Finding #2)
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
    if (run.specSha !== bundle.specSha || run.verificationPlanSha !== bundle.verificationPlanSha) {
      throw new RunError(
        "settings",
        `Cannot approve '${opts.gateId}' for goal '${opts.goalId}': goal.yaml or verification_plan.yaml changed since last run. Re-run verification first.`,
      );
    }
    if (opts.gateId === "gate_6_promote" && run.status !== "VERIFIED") {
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
    // Fail closed if goal worktree or branch evidence is missing, dirty, or diverged from verified candidateSha (Finding #2)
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
      verificationPlanSha: bundle.verificationPlanSha,
      notes: opts.notes,
    });
  } finally {
    lock.release();
    store.close();
  }
}
