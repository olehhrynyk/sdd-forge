import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CoordinatorManagedOptions } from "../../factory/orchestrator.ts";
import { runFactory } from "../../factory/orchestrator.ts";
import { type ProblemCode, RunError } from "../../factory/problems.ts";
import { ResourceGovernor } from "../../factory/resource-governor.ts";
import { INPUTS_THAT_COUNT, RECORD_IS_KEPT_BY_FACTORY, SETTLE_COMPLETELY } from "../../factory/review-rules.ts";
import { captureWorktreeTreeSha } from "../../factory/worktree.ts";
import type { MockWorkerHandler } from "../../factory/drivers/index.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../../factory/types.ts";
import { loadProject } from "../../loader.ts";
import { checkCrossVendorReview, resolveRoleDriver, resolveRoleModel, type RoleFlag } from "../../models.ts";
import { runCommand } from "../../run-command.ts";
import { type MeteredBrief, type SettledAttempt } from "../../spend/meter.ts";
import type { FactoryDriverId, FactoryPresetId } from "../../types.ts";
import { canonicalJson, sha256Text } from "../spec.ts";
import { DEFAULT_GROUP_ID, type GoalStore } from "../store.ts";
import type { GoalOutcomeIntent, GoalSpec, VerificationPlan } from "../types.ts";
import { installWorktreeLocalExcludes } from "./direct-fix.ts";

export interface FactoryEngineRunOptions {
  /** Coordinator-owned goal worktree directory (where Factory executes). */
  workDir: string;
  goalRunId: string;
  initiativeId: string;
  /** Group identifier inside the goal plan (defaults to "default" for single-group Phase 1 goals). */
  groupId?: string;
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
  /** Authoritative cumulative goal limit in USD. */
  cumulativeLimitUsd?: number;
  maxWallMs?: number;
  allowSameVendorReview?: boolean;
  /** Phase 2A managed group extensions. */
  groupOutcomes?: GoalOutcomeIntent[];
  groupObjective?: string;
  approvedOutputPaths?: string[];
  dependencyGuard?: CoordinatorManagedOptions["dependencyGuard"];
  settledFindingsContext?: string[];
  onSettledBlockingFindings?: CoordinatorManagedOptions["onSettledBlockingFindings"];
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
  problemCode?: ProblemCode;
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

function buildGoalInlineContext(
  spec: GoalSpec,
  groupOutcomes?: GoalOutcomeIntent[],
  groupObjective?: string,
): { label: string; content: string } {
  const outcomes = groupOutcomes && groupOutcomes.length > 0 ? groupOutcomes : spec.expected_outcomes;
  const lines = [
    `# Goal Contract: ${spec.title} (${spec.id})`,
    "",
    "## Goal",
    spec.goal,
    ...(groupObjective ? ["", "## Current Group Objective", groupObjective] : []),
    "",
    "## Expected Outcomes (Immutable — Verified Independently)",
    ...outcomes.map((o) => {
      const metric = o.metric
        ? ` [metric: ${o.metric.metric} ${o.metric.operator} ${o.metric.threshold}${o.metric.unit ? ` ${o.metric.unit}` : ""}]`
        : "";
      return `- ${o.id} (${o.verification_kind}): ${o.description}${metric}`;
    }),
  ];
  if (spec.inputs && spec.inputs.length > 0) {
    lines.push("", "## Reference Inputs", ...spec.inputs.map((i) => `- ${i}`));
  }
  return { label: `Goal Contract (${spec.id})`, content: lines.join("\n") };
}

function mergeRoleFlags(
  specRoles: GoalSpec["role_models"],
  cliFlag: RoleFlag | undefined,
  field: "model" | "effort",
): RoleFlag | undefined {
  const fromSpec: Record<string, string> = {};
  for (const [role, cfg] of Object.entries(specRoles ?? {})) {
    const val = cfg[field]?.trim();
    if (val) fromSpec[role] = val;
  }
  const mergedRoles = { ...fromSpec, ...(cliFlag?.roles ?? {}) };
  if (Object.keys(mergedRoles).length === 0 && !cliFlag?.all && !cliFlag?.drivers) return cliFlag;
  return {
    ...(cliFlag?.all ? { all: cliFlag.all } : {}),
    ...(cliFlag?.drivers ? { drivers: cliFlag.drivers } : {}),
    ...(Object.keys(mergedRoles).length > 0 ? { roles: mergedRoles } : {}),
  };
}

function computeImmutableReadonlyDigest(brief: WorkerBrief, driverId: string): string {
  let treeSha = "";
  try {
    treeSha = captureWorktreeTreeSha(brief.cwd);
  } catch {
    treeSha = brief.cwd;
  }
  const pointerDigests = (brief.pointers ?? []).map((p) => {
    const abs = path.isAbsolute(p) ? p : path.resolve(brief.cwd, p);
    try {
      const content = fs.readFileSync(abs);
      return [p, new Bun.CryptoHasher("sha256").update(content).digest("hex")];
    } catch {
      return [p, "missing"];
    }
  });
  return sha256Text(
    canonicalJson({
      driverId,
      role: brief.role,
      stage: brief.stage,
      taskId: brief.taskId ?? "",
      model: brief.model,
      effort: brief.effort,
      objective: brief.objective,
      treeSha,
      inlineContext: brief.inlineContext ?? [],
      pointers: pointerDigests,
      boardDigest: brief.boardDigest ?? "",
      outputPaths: brief.outputPaths ?? [],
      expectStructuredVerdict: Boolean(brief.expectStructuredVerdict),
    }),
  );
}

/**
 * Executes coordinator-managed `sdd-full` via `runFactory()` with:
 * - Identical resolved role drivers & models for both preflight cross-vendor check and runtime dispatch (Finding #11)
 * - Goal contract delivered inline to planning/discovery/spec/impl workers (Finding #9)
 * - `preMergeReview` dispatched through the Factory's full wrapped pipeline (`SpendLimit`, meter, backpressure, `modelChosen`, Finding #10)
 * - Authoritative settlement from `meterDriver` into SQLite with shared attemptId (Finding #12)
 * - Immutable-input readonly replay BEFORE reservation/metering + durable pending-edit worktree recovery (Finding #13)
 */
export async function runManagedFactoryEngine(opts: FactoryEngineRunOptions): Promise<FactoryEngineRunResult> {
  const project = loadProject(opts.workDir, { initiativeId: opts.initiativeId });
  const mainDriverId: FactoryDriverId = opts.driverId ?? project.config.factory?.driver ?? "mock";

  // Merge role drivers, models, and efforts from goal.yaml role_models + CLI overrides (Finding #11)
  const goalRoleDrivers: Record<string, FactoryDriverId> = {};
  for (const [role, cfg] of Object.entries(opts.spec.role_models ?? {})) {
    if (cfg.driver) goalRoleDrivers[role] = cfg.driver as FactoryDriverId;
  }
  const effectiveRoleDrivers: Record<string, FactoryDriverId> = {
    ...goalRoleDrivers,
    ...(opts.roleDrivers ?? {}),
  };
  const effectiveRoleDriverInstances: Record<string, WorkerDriver> = {
    ...(opts.roleDriverInstances ?? {}),
  };
  // Align code_reviewer fallback with stage_reviewer BEFORE both preflight and orchestrator dispatch so both use the exact same driver!
  if (!effectiveRoleDriverInstances.code_reviewer && effectiveRoleDriverInstances.stage_reviewer) {
    effectiveRoleDriverInstances.code_reviewer = effectiveRoleDriverInstances.stage_reviewer;
  }
  if (!effectiveRoleDrivers.code_reviewer && effectiveRoleDrivers.stage_reviewer) {
    effectiveRoleDrivers.code_reviewer = effectiveRoleDrivers.stage_reviewer;
  }

  const effectiveModelFlag = mergeRoleFlags(opts.spec.role_models, opts.model, "model");
  const effectiveEffortFlag = mergeRoleFlags(opts.spec.role_models, opts.effort, "effort");

  const workerDriverId =
    effectiveRoleDriverInstances.implementer?.id ??
    resolveRoleDriver(project, "implementer", mainDriverId, effectiveRoleDrivers);
  const reviewerDriverId =
    effectiveRoleDriverInstances.code_reviewer?.id ??
    resolveRoleDriver(project, "code_reviewer", mainDriverId, effectiveRoleDrivers);
  // Pin the exact resolved identities into effectiveRoleDrivers so orchestrator.getDriverForRole() cannot diverge!
  effectiveRoleDrivers.implementer = workerDriverId;
  effectiveRoleDrivers.code_reviewer = reviewerDriverId;

  const modelRun = { preset: opts.preset, model: effectiveModelFlag, effort: effectiveEffortFlag };
  const workerModel = resolveRoleModel(project, "implementer", workerDriverId, modelRun);
  const reviewerModel = resolveRoleModel(project, "code_reviewer", reviewerDriverId, modelRun);
  const allowSameVendor = opts.allowSameVendorReview ?? opts.spec.policy?.allow_same_vendor_review ?? false;

  const crossVendor = checkCrossVendorReview({
    workerDriver: workerDriverId,
    workerModel: workerModel.model,
    reviewerDriver: reviewerDriverId,
    reviewerModel: reviewerModel.model,
    policy: opts.spec.policy?.cross_vendor_review ?? "enforce",
    allowSameVendorReview: allowSameVendor,
  });

  if (!crossVendor.ok) {
    return {
      status: "PAUSED_VENDOR_LIMIT",
      reason: crossVendor.reason ?? "Cross-vendor review policy blocked execution.",
      problemCode: "vendor-limit",
      repairsUsed: opts.store.getRun(opts.spec.id)?.repairsUsed ?? 0,
      spentUsd: opts.store.totalCommittedSpendUsd(opts.goalRunId),
    };
  }
  if (crossVendor.degraded && crossVendor.reason) {
    opts.onEvent?.(`[VENDOR] ${crossVendor.reason}`);
  }

  const groupId = opts.groupId ?? DEFAULT_GROUP_ID;
  installWorktreeLocalExcludes(opts.workDir);

  const maxTaskRepairs = Math.max(0, opts.spec.policy?.max_task_repairs ?? 2);
  let repairsUsed = opts.store.getRun(opts.spec.id)?.repairsUsed ?? 0;

  // Authoritative replan-safe aggregate budget check before starting any Factory call (Slice 1)
  const limit = opts.cumulativeLimitUsd ?? null;
  const factoryMaxCostUsd = opts.store.computeRemainingLimitForInitiative(opts.goalRunId, opts.initiativeId, limit);
  if ((factoryMaxCostUsd !== null && factoryMaxCostUsd <= 0) || (limit !== null && opts.store.totalCommittedSpendUsd(opts.goalRunId) >= limit)) {
    return {
      status: "BUDGET_EXCEEDED",
      problemCode: "budget",
      reason: `Goal budget ($${(limit ?? 0).toFixed(2)}) exhausted before starting group '${groupId}'.`,
      repairsUsed,
      spentUsd: opts.store.totalCommittedSpendUsd(opts.goalRunId),
    };
  }

  // Protect all pinned checker paths across all bindings so workers cannot tamper with them (E8)
  const extraProtectedPaths = [
    ...new Set(opts.plan.bindings.flatMap((b) => (b.pinned_checkers ?? []).map((p) => p.path))),
  ];

  // Replay completed readonly effects BEFORE SpendLimit reservation & metering, bound to full immutable inputs (Finding #13)
  const replayReadonly: NonNullable<CoordinatorManagedOptions["replayReadonly"]> = (brief, drvId) => {
    const stepId = `${brief.stage}:${brief.taskId ?? brief.role}`;
    const inputDigest = computeImmutableReadonlyDigest(brief, drvId);
    const completed = opts.store.findCompletedEffect(opts.goalRunId, opts.planRevision, stepId, inputDigest, groupId);
    const cached = completed?.metadata.cachedResult as WorkerResult | undefined;
    if (cached && typeof cached.ok === "boolean") {
      // Strip usage on replay so orchestrator totals never double-count tokens or spend
      return { ...cached, usage: undefined };
    }
    return null;
  };

  // Wrap metered driver INSIDE backpressure so every attempt records an intent & settles from meterDriver's authoritative costUsd (Finding #12)
  let effectSeq = opts.store.listEffects(opts.goalRunId).length;
  const decorateDriver = (meteredDriver: WorkerDriver): WorkerDriver => ({
    id: meteredDriver.id,
    dispatch: async (brief: WorkerBrief): Promise<WorkerResult> => {
      const metered = brief as MeteredBrief;
      const stepId = `${brief.stage}:${brief.taskId ?? brief.role}`;
      const inputDigest =
        brief.accessMode === "readonly"
          ? computeImmutableReadonlyDigest(brief, meteredDriver.id)
          : sha256Text(
              `${meteredDriver.id}|${brief.role}|${brief.stage}|${brief.taskId ?? ""}|${brief.model}|${brief.effort}|${brief.objective}`,
            ).slice(0, 24);

      const attemptNum = ++effectSeq;
      const attemptId = metered.attemptId ?? crypto.randomUUID();
      const reservedUsd = brief.maxCostUsd ?? 0;

      opts.store.recordEffectIntent({
        effectId: attemptId,
        runId: opts.goalRunId,
        planRevision: opts.planRevision,
        groupId,
        initiativeId: opts.initiativeId,
        stepId,
        attempt: attemptNum,
        inputDigest,
        effectClass: "paid_llm",
        reservedUsd,
        metadata: { driver: meteredDriver.id, role: brief.role, model: brief.model, allowSameVendor },
      });

      const needsHeavySlot = brief.accessMode !== "readonly";
      const lease = needsHeavySlot
        ? await opts.governor.acquireHeavySlot({
            targetDir: opts.workDir,
            owner: `${opts.spec.id}:${brief.role}:${brief.taskId ?? brief.stage}`,
          })
        : null;

      let settledByMeter = false;
      let admittedByLimit = metered.onAttemptStart === undefined;
      let meteredCostUsd = 0;
      const origOnAttemptStart = metered.onAttemptStart;
      const origOnAttemptSettled = metered.onAttemptSettled;
      const wrappedBrief: MeteredBrief = {
        ...metered,
        effectId: metered.effectId ?? attemptId,
        attemptId,
        onAttemptStart: origOnAttemptStart
          ? () => {
              const limit = origOnAttemptStart();
              admittedByLimit = true;
              return limit;
            }
          : undefined,
        onSpawn: (pid: number) => {
          opts.store.attachEffectPid(attemptId, pid);
          brief.onSpawn?.(pid);
        },
        onAttemptSettled: (attempt: SettledAttempt) => {
          settledByMeter = true;
          meteredCostUsd = attempt.costUsd;
          origOnAttemptSettled?.(attempt);
        },
      };

      try {
        const result = await meteredDriver.dispatch(wrappedBrief);
        const settledUsd = settledByMeter ? meteredCostUsd : (result.usage?.costUsd ?? 0);
        opts.store.settleEffect(attemptId, result.ok ? "completed" : "failed", settledUsd, {
          durationMs: result.durationMs,
          failureKind: result.failureKind,
          ...(brief.accessMode === "readonly" && result.ok ? { cachedResult: { ...result, usage: undefined } } : {}),
        });
        return result;
      } catch (err) {
        // If onAttemptStart refused admission before dispatch started, settle at $0.00 instead of charging the reservation (Finding #12)
        const curUsd = settledByMeter ? meteredCostUsd : admittedByLimit ? reservedUsd : 0;
        opts.store.settleEffect(attemptId, "failed", curUsd, {
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        lease?.release();
      }
    },
  });

  // Pre-merge cross-vendor Code Reviewer routed through Factory's FULL wrapped pipeline (Finding #10)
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

    const res = await ctx.dispatchReviewer(reviewBrief);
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
    roleDriverInstances: Object.keys(effectiveRoleDriverInstances).length > 0 ? effectiveRoleDriverInstances : undefined,
    mockHandler: opts.mockHandler,
    preset: opts.preset,
    model: effectiveModelFlag,
    effort: effectiveEffortFlag,
    maxCostUsd: factoryMaxCostUsd ?? undefined,
    maxWallMs: opts.maxWallMs ?? (opts.spec.policy?.max_wall_minutes ? opts.spec.policy.max_wall_minutes * 60_000 : undefined),
    autonomous: true,
    vcsProvider: "disabled",
    initiativeWorktree: false,
    enforceDiffScope: true,
    onEvent: opts.onEvent,
    coordinatorManaged: {
      goalRunId: opts.goalRunId,
      goalContext: buildGoalInlineContext(opts.spec, opts.groupOutcomes, opts.groupObjective),
      extraProtectedPaths,
      ...(opts.approvedOutputPaths ? { approvedOutputPaths: opts.approvedOutputPaths } : {}),
      ...(opts.dependencyGuard ? { dependencyGuard: opts.dependencyGuard } : {}),
      ...(opts.settledFindingsContext ? { settledFindingsContext: opts.settledFindingsContext } : {}),
      ...(opts.onSettledBlockingFindings ? { onSettledBlockingFindings: opts.onSettledBlockingFindings } : {}),
      replayReadonly,
      loadPendingEdit: (key) => {
        const rec = opts.store.getPendingEdit({
          runId: opts.goalRunId,
          planRevision: opts.planRevision,
          groupId,
          taskId: key.taskId,
          stage: key.stage,
          baseSha: key.baseSha,
        });
        if (!rec) return null;
        try {
          const res = JSON.parse(rec.resultJson) as WorkerResult;
          return {
            workDir: rec.workDir,
            branchName: rec.branchName,
            baseSha: rec.baseSha,
            reviewedTreeSha: rec.reviewedTreeSha,
            res,
          };
        } catch {
          return null;
        }
      },
      savePendingEdit: (key, record) => {
        if (!record) {
          opts.store.clearPendingEdit({
            runId: opts.goalRunId,
            planRevision: opts.planRevision,
            groupId,
            taskId: key.taskId,
            stage: key.stage,
            baseSha: key.baseSha,
          });
          return;
        }
        opts.store.savePendingEdit({
          runId: opts.goalRunId,
          planRevision: opts.planRevision,
          groupId,
          taskId: key.taskId,
          stage: key.stage,
          baseSha: record.baseSha,
          workDir: record.workDir,
          branchName: record.branchName,
          reviewedTreeSha: record.reviewedTreeSha,
          resultJson: JSON.stringify(record.res),
        });
      },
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
    return {
      status: "BUDGET_EXCEEDED",
      reason: factoryRes.blockedReason,
      problemCode: factoryRes.problem?.code ?? "budget",
      repairsUsed,
      spentUsd,
    };
  }
  if (factoryRes.status === "ENVIRONMENT_FAILURE") {
    return {
      status: "ENVIRONMENT_FAILURE",
      reason: factoryRes.blockedReason,
      problemCode: factoryRes.problem?.code ?? "environment",
      repairsUsed,
      spentUsd,
    };
  }
  if (factoryRes.status === "PAUSED_AT_GATE" || factoryRes.status === "PAUSED_FOR_ANSWERS") {
    return {
      status: "WAITING_FOR_HUMAN",
      reason: factoryRes.blockedReason ?? `Paused at ${factoryRes.status}`,
      problemCode: factoryRes.problem?.code,
      repairsUsed,
      spentUsd,
    };
  }
  return {
    status: "BLOCKED",
    reason: factoryRes.blockedReason ?? `Factory stopped with status ${factoryRes.status}`,
    problemCode: factoryRes.problem?.code,
    repairsUsed,
    spentUsd,
  };
}
