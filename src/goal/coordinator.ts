import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveWorktreesDir } from "../factory/concurrency.ts";
import { RunError, type ProblemCode } from "../factory/problems.ts";
import { ResourceGovernor } from "../factory/resource-governor.ts";
import { quarantineAndResetCoordinatorWorktree } from "../factory/user-changes.ts";
import type { MockWorkerHandler } from "../factory/drivers/index.ts";
import type { WorkerDriver } from "../factory/types.ts";
import { initInitiative, loadProject } from "../loader.ts";
import type { RoleFlag } from "../models.ts";
import { runCommand } from "../run-command.ts";
import type { FactoryDriverId, FactoryPresetId } from "../types.ts";
import { runManagedFactoryEngine } from "./engines/factory.ts";
import { loadGoalBundle } from "./spec.ts";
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
  /** Injectable governor for deterministic tests. */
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
      const sub = path.join(wtRoot, relSubdir);
      fs.mkdirSync(sub, { recursive: true });
      return sub;
    }
    return wtRoot;
  };

  if (opts.existingWorktreeDir && opts.existingBranchName && fs.existsSync(opts.existingWorktreeDir)) {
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
 *
 * Enforces:
 * - Exclusive coordinator lock (`GoalStore.acquireOwnerLock()`)
 * - Crash reconciliation of interrupted `paid_llm` effects (charge full reservation -> abandoned, E6)
 * - Quarantine-and-reset of dirty coordinator worktree files on resume (E5)
 * - Frozen `candidateSha` strictly before independent outcome verification (E3, E4, E7)
 * - Exact completion predicate: all `OUT-*` proven on `candidateSha` + `currentBaseSha === verifiedBaseSha` + SQLite approval -> `VERIFIED -> HANDED_OFF`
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

    let run: GoalRunRecord = existing
      ? {
          ...existing,
          specSha: bundle.specSha,
          verificationPlanSha: bundle.verificationPlanSha,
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

    // Reconcile any interrupted paid LLM effects from a previous crashed process (E6)
    const abandoned = store.reconcileInterruptedPaidEffects(run.runId);
    run.spentUsd = store.totalCommittedSpendUsd(run.runId);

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
      };
    }

    // Check if already verified and waiting solely for human handoff approval on the frozen candidate
    const requireHumanHandoff = opts.requireHumanHandoff ?? true;
    const tryFinishHandoff = (candidateSha: string, candidateTreeSha: string, proofs: OutcomeProofRecord[]): GoalCoordinatorResult => {
      const latestBase = resolveBaseBranchAndSha(rootDir, run.baseBranch).baseSha;
      if (latestBase !== run.baseSha) {
        run = store.upsertRun({
          ...run,
          status: "WAITING_FOR_HUMAN",
          problemCode: "merge-refused",
          problemDetail: `Base branch '${run.baseBranch}' moved from ${run.baseSha.slice(0, 8)} to ${latestBase.slice(0, 8)} since verification. Rebase and re-verify before handoff.`,
        });
        return { run, proofs, approvals: store.listApprovals(bundle.spec.id), abandonedPaidEffects: abandoned.length };
      }

      if (requireHumanHandoff) {
        const approval = store.hasCurrentApproval({
          goalId: bundle.spec.id,
          gateId: "gate_6_promote",
          candidateSha,
          planRevision: run.planRevision,
          specSha: bundle.specSha,
          verificationPlanSha: bundle.verificationPlanSha,
        });
        if (!approval) {
          run = store.upsertRun({
            ...run,
            candidateSha,
            candidateTreeSha,
            verifiedBaseSha: run.baseSha,
            status: "VERIFIED",
            problemCode: null,
            problemDetail: `All ${proofs.length} outcome(s) verified on ${candidateSha.slice(0, 8)}. Run 'sdd goal approve --id ${bundle.spec.id} --gate gate_6_promote --actor <name>' to hand off.`,
          });
          return { run, proofs, approvals: store.listApprovals(bundle.spec.id), abandonedPaidEffects: abandoned.length };
        }
      }

      run = store.upsertRun({
        ...run,
        candidateSha,
        candidateTreeSha,
        verifiedBaseSha: run.baseSha,
        status: "HANDED_OFF",
        problemCode: null,
        problemDetail: null,
      });
      return { run, proofs, approvals: store.listApprovals(bundle.spec.id), abandonedPaidEffects: abandoned.length };
    };

    // Ensure coordinator-owned worktree exists; quarantine & reset any dirty files left by a crash (E5)
    const wt = ensureGoalWorktree({
      rootDir,
      goalId: bundle.spec.id,
      baseSha: run.baseSha,
      existingWorktreeDir: run.worktreeDir,
      existingBranchName: run.branchName,
      governor,
    });
    run = store.upsertRun({ ...run, worktreeDir: wt.worktreeDir, branchName: wt.branchName });

    let quarantinedPatchPath: string | undefined;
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

    // If we already have a frozen candidateSha awaiting verification or handoff (e.g. after `sdd goal approve`), verify directly
    let candidateSha = run.candidateSha;
    let candidateTreeSha = run.candidateTreeSha;

    if (!candidateSha || (run.status !== "READY_FOR_VERIFICATION" && run.status !== "VERIFIED" && run.status !== "HANDED_OFF")) {
      // Ensure sharded initiative exists inside the coordinator worktree
      const initPath = path.join(wt.workDir, ".sdd", "initiatives", run.initiativeId, "context.yaml");
      if (!fs.existsSync(initPath)) {
        initInitiative(wt.workDir, { id: run.initiativeId, title: bundle.spec.title });
      }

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
        maxCostUsd: run.limitUsd !== null ? Math.max(0.01, run.limitUsd - run.spentUsd) : undefined,
        maxWallMs: opts.maxWallMs,
        allowSameVendorReview: opts.allowSameVendorReview,
        onEvent: opts.onEvent,
      });

      run.repairsUsed = engineRes.repairsUsed;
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
        const statusMap =
          engineRes.status === "BLOCKED" ? "WAITING_FOR_HUMAN" : engineRes.status;
        run = store.upsertRun({
          ...run,
          status: statusMap,
          problemCode: problemMap[engineRes.status],
          problemDetail: engineRes.reason ?? `Execution halted with ${engineRes.status}.`,
        });
        return {
          run,
          proofs: [],
          approvals: store.listApprovals(bundle.spec.id),
          abandonedPaidEffects: abandoned.length,
          quarantinedPatchPath,
        };
      }

      candidateSha = engineRes.candidateSha;
      candidateTreeSha = engineRes.candidateTreeSha;
      run = store.upsertRun({
        ...run,
        candidateSha,
        candidateTreeSha,
        status: "READY_FOR_VERIFICATION",
        problemCode: null,
        problemDetail: null,
      });
    }

    // Independent verification on exact frozen candidateSha (E7 + Tree-SHA Proof Cache)
    run = store.upsertRun({ ...run, status: "VERIFYING" });
    const verifyRes = await verifyCandidateOutcomes({
      rootDir: wt.workDir,
      store,
      spec: bundle.spec,
      specSha: bundle.specSha,
      plan: bundle.verificationPlan,
      verificationPlanSha: bundle.verificationPlanSha,
      planRevision: run.planRevision,
      candidateSha,
      noProofCache: opts.noProofCache,
      now,
    });

    if (verifyRes.status === "VERIFIED") {
      const done = tryFinishHandoff(candidateSha, verifyRes.treeSha, verifyRes.proofs);
      return { ...done, quarantinedPatchPath };
    }

    const problemCode: ProblemCode =
      verifyRes.status === "INCONCLUSIVE"
        ? "outcome-inconclusive"
        : verifyRes.status === "WAITING_FOR_HUMAN"
          ? "other"
          : "outcome-failed";

    const detail =
      verifyRes.status === "WAITING_FOR_HUMAN"
        ? `Awaiting human sign-off for outcome(s): ${verifyRes.awaitingApprovalOutcomes.join(", ")}.`
        : verifyRes.status === "INCONCLUSIVE"
          ? `Inconclusive outcome(s): ${verifyRes.inconclusiveOutcomes.join(", ")}.`
          : `Failed outcome(s): ${verifyRes.failedOutcomes.join(", ")}.`;

    run = store.upsertRun({
      ...run,
      candidateSha,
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

export function approveGoalGate(opts: {
  rootDir: string;
  goalId: string;
  gateId: string;
  actor: string;
  notes?: string;
}): GoalApprovalRecord {
  const project = loadProject(opts.rootDir);
  const bundle = loadGoalBundle(opts.rootDir, opts.goalId);
  const store = new GoalStore(opts.rootDir, project.config.project.id, bundle.spec.id);
  try {
    const run = store.getRun(bundle.spec.id);
    if (!run || !run.candidateSha) {
      throw new RunError(
        "settings",
        `Cannot approve '${opts.gateId}' for goal '${opts.goalId}': no frozen candidateSha exists yet. Run 'sdd goal run --id ${opts.goalId}' first.`,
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
    store.close();
  }
}
