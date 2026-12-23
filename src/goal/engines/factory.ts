import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CoordinatorManagedOptions } from "../../factory/orchestrator.ts";
import { runFactory } from "../../factory/orchestrator.ts";
import { RunError } from "../../factory/problems.ts";
import { ResourceGovernor } from "../../factory/resource-governor.ts";
import { INPUTS_THAT_COUNT, RECORD_IS_KEPT_BY_FACTORY, SETTLE_COMPLETELY } from "../../factory/review-rules.ts";
import { createDriver, type MockWorkerHandler } from "../../factory/drivers/index.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../../factory/types.ts";
import { loadProject } from "../../loader.ts";
import { checkCrossVendorReview, resolveRoleDriver, resolveRoleModel, type RoleFlag } from "../../models.ts";
import { runCommand } from "../../run-command.ts";
import { type MeteredBrief } from "../../spend/meter.ts";
import type { FactoryDriverId, FactoryPresetId } from "../../types.ts";
import { sha256Text } from "../spec.ts";
import type { GoalStore } from "../store.ts";
import type { GoalSpec, VerificationPlan } from "../types.ts";

export interface FactoryEngineRunOptions {
  /** Coordinator-owned goal worktree directory (where Factory executes). */
  workDir: string;
  goalRunId: string;
  initiativeId: string;
  spec: GoalSpec;
  plan: VerificationPlan;
  planRevision: number;
  store: GoalStore;
  governor: ResourceGovernor;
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
  onEvent?: (msg: string) => void;
}

export interface FactoryEngineRunResult {
  status:
    | "READY_FOR_VERIFICATION"
    | "WAITING_FOR_HUMAN"
    | "PAUSED_VENDOR_LIMIT"
    | "BUDGET_EXCEEDED"
    | "ENVIRONMENT_FAILURE"
    | "BLOCKED";
  candidateSha?: string;
  candidateTreeSha?: string;
  reason?: string;
  repairsUsed: number;
  spentUsd: number;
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
 * Commits any clean coordinator checkpoint inside the goal worktree (never pushes or merges PRs).
 * Fails loudly on git commit refusal (E3).
 */
export function commitLocalCheckpoint(workDir: string, stage: string, message: string): string | null {
  const status = runGit(["status", "--porcelain"], workDir);
  if (!status.ok) throw new RunError("environment", `git status failed in ${workDir}: ${status.stderr}`);
  if (!status.stdout) return null;

  const add = runGit(["add", "-A"], workDir);
  if (!add.ok) throw new RunError("environment", `git add failed in ${workDir}: ${add.stderr}`);
  const staged = runGit(["diff", "--cached", "--quiet"], workDir);
  if (staged.ok) return null;

  const cleanMsg = message.replace(/[\r\n]+/g, " ").trim().slice(0, 120);
  const commit = runGit(
    ["-c", "user.name=SDD Goal Coordinator", "-c", "user.email=sdd-goal@local", "commit", "-m", `goal(${stage}): ${cleanMsg}`],
    workDir,
  );
  if (!commit.ok) {
    runGit(["reset"], workDir);
    throw new RunError("check-failed", `Local checkpoint commit failed in stage '${stage}': ${commit.stderr || commit.stdout}`);
  }
  return runGit(["rev-parse", "HEAD"], workDir).stdout || null;
}

/**
 * Freezes the candidate commit BEFORE verification (E3).
 * Fails unless every prior commit succeeded and the working tree is completely clean.
 */
export function freezeCleanCandidate(workDir: string): { candidateSha: string; candidateTreeSha: string } {
  const status = runGit(["status", "--porcelain"], workDir);
  if (!status.ok) throw new RunError("environment", `git status failed before freeze: ${status.stderr}`);
  if (status.stdout) {
    throw new RunError(
      "check-failed",
      `Cannot freeze candidateSha: working tree has uncommitted changes:\n${status.stdout.slice(0, 500)}`,
    );
  }
  const head = runGit(["rev-parse", "HEAD"], workDir);
  const tree = runGit(["rev-parse", "HEAD^{tree}"], workDir);
  if (!head.ok || !head.stdout || !tree.ok || !tree.stdout) {
    throw new RunError("environment", `Cannot resolve HEAD/tree SHA in ${workDir}: ${head.stderr || tree.stderr}`);
  }
  return { candidateSha: head.stdout, candidateTreeSha: tree.stdout };
}

/**
 * Executes coordinator-managed `sdd-full` via `runFactory()` with:
 * - Pre-flight canonical cross-vendor check (worker != code_reviewer, default `enforce`, E11)
 * - `decorateDriver` inside `limitDriver` for durable `paid_llm` WAL intents, PID tracking, and host heavy-slot admission (E6, E9, E10)
 * - Mandatory pre-merge cross-vendor Code Reviewer on every `runManagedEdit()` tree (E1, E2, E8)
 * - Deferred delivery: Factory Gate 6 / `DONE` maps to `READY_FOR_VERIFICATION` with frozen `candidateSha` (E3, E4)
 */
export async function runManagedFactoryEngine(opts: FactoryEngineRunOptions): Promise<FactoryEngineRunResult> {
  const project = loadProject(opts.workDir, { initiativeId: opts.initiativeId });
  const mainDriverId: FactoryDriverId = opts.driverId ?? project.config.factory?.driver ?? "mock";

  // Merge role drivers from goal.yaml role_models + explicit CLI overrides
  const goalRoleDrivers: Record<string, FactoryDriverId> = {};
  for (const [role, cfg] of Object.entries(opts.spec.role_models ?? {})) {
    if (cfg.driver) goalRoleDrivers[role] = cfg.driver as FactoryDriverId;
  }
  const effectiveRoleDrivers: Record<string, FactoryDriverId> = {
    ...goalRoleDrivers,
    ...(opts.roleDrivers ?? {}),
  };

  const workerDriverId = resolveRoleDriver(project, "implementer", mainDriverId, effectiveRoleDrivers);
  const reviewerDriverId = resolveRoleDriver(
    project,
    "code_reviewer",
    resolveRoleDriver(project, "stage_reviewer", mainDriverId, effectiveRoleDrivers),
    effectiveRoleDrivers,
  );
  const modelRun = { preset: opts.preset, model: opts.model, effort: opts.effort };
  const workerModel = resolveRoleModel(project, "implementer", workerDriverId, modelRun);
  const reviewerModel = resolveRoleModel(project, "code_reviewer", reviewerDriverId, modelRun);

  const crossVendor = checkCrossVendorReview({
    workerDriver: workerDriverId,
    workerModel: workerModel.model,
    reviewerDriver: reviewerDriverId,
    reviewerModel: reviewerModel.model,
    policy: opts.spec.policy?.cross_vendor_review ?? "enforce",
    allowSameVendorReview: opts.allowSameVendorReview ?? opts.spec.policy?.allow_same_vendor_review ?? false,
  });

  if (!crossVendor.ok) {
    return {
      status: "PAUSED_VENDOR_LIMIT",
      reason: crossVendor.reason ?? "Cross-vendor review policy blocked execution.",
      repairsUsed: opts.store.getRun(opts.spec.id)?.repairsUsed ?? 0,
      spentUsd: opts.store.totalCommittedSpendUsd(opts.goalRunId),
    };
  }
  if (crossVendor.degraded && crossVendor.reason) {
    opts.onEvent?.(`[VENDOR] ${crossVendor.reason}`);
  }

  const maxTaskRepairs = Math.max(0, opts.spec.policy?.max_task_repairs ?? 2);
  let repairsUsed = opts.store.getRun(opts.spec.id)?.repairsUsed ?? 0;

  // Collect all pinned checker paths across all bindings so workers cannot tamper with them (E8)
  const extraProtectedPaths = [
    ...new Set(opts.plan.bindings.flatMap((b) => (b.pinned_checkers ?? []).map((p) => p.path))),
  ];

  // Track durable effect intents & host heavy-slot serialization per attempt inside limitDriver (E6, E9, E10)
  let effectSeq = 0;
  const decorateDriver = (raw: WorkerDriver): WorkerDriver => ({
    id: raw.id,
    dispatch: async (brief: WorkerBrief): Promise<WorkerResult> => {
      const metered = brief as MeteredBrief;
      const attemptNum = ++effectSeq;
      const inputDigest = sha256Text(
        `${brief.role}|${brief.stage}|${brief.taskId ?? ""}|${brief.model}|${brief.objective.slice(0, 200)}`,
      ).slice(0, 16);
      const effectId =
        metered.attemptId ??
        `eff-${opts.goalRunId}-${opts.planRevision}-${brief.role}-${attemptNum}-${crypto.randomBytes(3).toString("hex")}`;
      const reservedUsd = brief.maxCostUsd ?? 0;

      opts.store.recordEffectIntent({
        effectId,
        runId: opts.goalRunId,
        planRevision: opts.planRevision,
        groupId: "default",
        stepId: `${brief.stage}:${brief.taskId ?? brief.role}`,
        attempt: attemptNum,
        inputDigest,
        effectClass: "paid_llm",
        reservedUsd,
        metadata: { driver: raw.id, role: brief.role, model: brief.model },
      });

      const needsHeavySlot = brief.accessMode !== "readonly";
      const lease = needsHeavySlot
        ? await opts.governor.acquireHeavySlot({
            targetDir: opts.workDir,
            owner: `${opts.spec.id}:${brief.role}:${brief.taskId ?? brief.stage}`,
          })
        : null;

      try {
        const result = await raw.dispatch({
          ...brief,
          onSpawn: (pid: number) => {
            opts.store.attachEffectPid(effectId, pid);
            brief.onSpawn?.(pid);
          },
        });
        const settledUsd = result.usage?.costUsd ?? 0;
        opts.store.settleEffect(effectId, result.ok ? "completed" : "failed", settledUsd, {
          durationMs: result.durationMs,
          failureKind: result.failureKind,
        });
        return result;
      } catch (err) {
        opts.store.settleEffect(effectId, "failed", reservedUsd, {
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        lease?.release();
      }
    },
  });

  // Pre-merge cross-vendor Code Reviewer invoked on every runManagedEdit() candidate tree (E1, E2)
  const rawReviewerDriver =
    opts.roleDriverInstances?.code_reviewer ??
    opts.roleDriverInstances?.stage_reviewer ??
    createDriver(reviewerDriverId, opts.mockHandler);
  const decoratedReviewer = decorateDriver(rawReviewerDriver);

  const preMergeReview: NonNullable<CoordinatorManagedOptions["preMergeReview"]> = async (ctx) => {
    const diffRes = runGit(["diff", "--stat", ctx.baseSha, ctx.reviewedTreeSha], ctx.workDir);
    const reviewBrief: WorkerBrief = {
      runId: opts.goalRunId,
      role: "code_reviewer",
      stage: `pre_merge_review:${ctx.stage}`,
      model: reviewerModel.model,
      effort: reviewerModel.effort,
      cwd: ctx.workDir,
      workerPreamblePath: ".sdd/constitution.md",
      taskId: ctx.taskId,
      outputPaths: ctx.outputPaths,
      pointers: [".sdd/constitution.md", `.sdd/goals/${opts.spec.id}/goal.yaml`],
      accessMode: "readonly",
      expectStructuredVerdict: true,
      timeoutMs: 300_000,
      objective: [
        `Pre-merge cross-vendor code review for task ${ctx.taskId} (${ctx.stage}) on immutable tree ${ctx.reviewedTreeSha.slice(0, 12)}.`,
        `Changed files: ${ctx.changedFiles.join(", ") || "(none)"}.`,
        diffRes.stdout ? `Diff stat:\n${diffRes.stdout}` : "",
        INPUTS_THAT_COUNT,
        RECORD_IS_KEPT_BY_FACTORY,
        SETTLE_COMPLETELY,
      ]
        .filter(Boolean)
        .join("\n\n"),
    };

    const res = await decoratedReviewer.dispatch(reviewBrief);
    const blocking = (res.issues ?? []).filter((i) => i.severity === "blocking" && i.status !== "fixed" && i.status !== "waived");
    if (!res.ok || blocking.length > 0) {
      return {
        ok: false,
        summary: res.summary || res.error || "Pre-merge code review blocked merge.",
        blockingFindings:
          blocking.length > 0
            ? blocking.map((b) => `[${b.id}] ${b.description} (${b.evidence})`)
            : [res.error || res.summary || "Pre-merge review returned non-ok verdict."],
      };
    }
    return { ok: true, summary: res.summary || "Pre-merge code review PASS." };
  };

  const consumeRepair: NonNullable<CoordinatorManagedOptions["consumeRepair"]> = () => {
    const allowed = repairsUsed < maxTaskRepairs;
    if (allowed) {
      repairsUsed++;
      const cur = opts.store.getRun(opts.spec.id);
      if (cur) opts.store.upsertRun({ ...cur, repairsUsed });
    }
    return { allowed, used: repairsUsed, max: maxTaskRepairs };
  };

  const factoryRes = await runFactory({
    rootDir: opts.workDir,
    initiativeId: opts.initiativeId,
    driverId: mainDriverId,
    roleDrivers: effectiveRoleDrivers,
    roleDriverInstances: opts.roleDriverInstances,
    mockHandler: opts.mockHandler,
    preset: opts.preset,
    model: opts.model,
    effort: opts.effort,
    maxCostUsd: opts.maxCostUsd ?? opts.spec.policy?.max_cost_usd,
    maxWallMs: opts.maxWallMs ?? (opts.spec.policy?.max_wall_minutes ? opts.spec.policy.max_wall_minutes * 60_000 : undefined),
    autonomous: true,
    vcsProvider: "disabled",
    initiativeWorktree: false,
    enforceDiffScope: true,
    onEvent: opts.onEvent,
    coordinatorManaged: {
      goalRunId: opts.goalRunId,
      extraProtectedPaths,
      decorateDriver,
      preMergeReview,
      consumeRepair,
      onCheckpointCommit: (dir, stage, msg) => {
        commitLocalCheckpoint(dir, stage, msg);
      },
    },
  });

  const spentUsd = opts.store.totalCommittedSpendUsd(opts.goalRunId);

  if (factoryRes.status === "DONE") {
    // Commit any final clean state, then freeze candidateSha strictly before verification (E3, E4)
    commitLocalCheckpoint(opts.workDir, "freeze", `freeze candidate for ${opts.spec.id}`);
    const frozen = freezeCleanCandidate(opts.workDir);
    return {
      status: "READY_FOR_VERIFICATION",
      candidateSha: frozen.candidateSha,
      candidateTreeSha: frozen.candidateTreeSha,
      repairsUsed,
      spentUsd,
    };
  }

  if (factoryRes.status === "BUDGET_EXCEEDED") {
    return { status: "BUDGET_EXCEEDED", reason: factoryRes.blockedReason, repairsUsed, spentUsd };
  }
  if (factoryRes.status === "ENVIRONMENT_FAILURE") {
    return { status: "ENVIRONMENT_FAILURE", reason: factoryRes.blockedReason, repairsUsed, spentUsd };
  }
  if (factoryRes.status === "PAUSED_AT_GATE" || factoryRes.status === "PAUSED_FOR_ANSWERS") {
    return { status: "WAITING_FOR_HUMAN", reason: factoryRes.blockedReason ?? `Paused at ${factoryRes.status}`, repairsUsed, spentUsd };
  }
  return {
    status: "BLOCKED",
    reason: factoryRes.blockedReason ?? `Factory stopped with status ${factoryRes.status}`,
    repairsUsed,
    spentUsd,
  };
}
