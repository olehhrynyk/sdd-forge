import fs from "node:fs";
import path from "node:path";
import { syncAdrsFromContext } from "../architecture-docs.ts";
import { evaluateStageGate, stageCheckRecord } from "../gatekeeper.ts";
import { isAutonomousActor, type ProtectedChangePolicy, whyApprovalDoesNotCount } from "../guardrails.ts";
import { computeTaskWaves, loadProject, resolveContextRelPath, resolveEffectiveGates, whyPersonMerges } from "../loader.ts";
import type { LoadedProject, SddContext } from "../types.ts";
import { atomicWriteFileSync } from "./concurrency.ts";
import { recordIncident } from "./incidents.ts";
import { approvedChange, isPrIndependentlyMerged, policyOfInitiative, reconciliationOfInitiative, whyDataApprovalDoesNotCount } from "./merge-policy.ts";
import { type FactoryReconcileResult, reconcileCheckOf } from "./reconcile-gate.ts";
import { computeStageArtifactSha, gate6ArtifactSha } from "./reliability.ts";
import { knownStage } from "./problems.ts";
import type { FactoryAction } from "./types.ts";

export function persistContext(rootDir: string, context: SddContext, contextRelPath = ".sdd/context.yaml"): void {
  context.stage.updated_at = new Date().toISOString();
  const fullPath = path.join(rootDir, contextRelPath);
  atomicWriteFileSync(fullPath, Bun.YAML.stringify(context, null, 2));
}

export const KNOWN_GATE_IDS = new Set([
  "gate_1_discovery",
  "gate_2_requirements",
  "gate_3_spec",
  "gate_4_plan",
  "gate_5_review",
  "gate_6_promote",
]);

export type GateDecisionErrorCode = "UNKNOWN_GATE" | "ARTIFACT_DRIFT" | "INVALID_REASON";

export class GateDecisionError extends Error {
  readonly code: GateDecisionErrorCode;
  readonly expectedSha?: string;
  readonly actualSha?: string;

  constructor(
    code: GateDecisionErrorCode,
    message: string,
    details?: { expectedSha?: string; actualSha?: string },
  ) {
    super(message);
    this.name = "GateDecisionError";
    this.code = code;
    this.expectedSha = details?.expectedSha;
    this.actualSha = details?.actualSha;
  }
}

export interface GateDecisionOptions {
  /** Compare-and-swap guard: if provided and current stage artifact SHA differs, throws `GateDecisionError("ARTIFACT_DRIFT")`. */
  expectedArtifactSha?: string;
  /** When true, rejects gate IDs outside `KNOWN_GATE_IDS` instead of creating arbitrary gate entries. */
  strictKnownGate?: boolean;
  /** Optional single approver role to sign (leaves other required approver roles untouched). */
  role?: string;
  /** Where the person started the run, when `rootDir` is a worktree of the Factory. */
  callerRootDir?: string;
}

function gateNeedsHumanPause(
  project: LoadedProject,
  gateId: string,
): { pause: boolean; escalatedBy: string[]; requiredApprovers: string[] } {
  const effective = resolveEffectiveGates(project.config, project.context, project.activePacks);
  const eff = effective[gateId];
  const currentStatus = project.context.gates[gateId]?.status ?? "pending";

  // Explicit human rejection ALWAYS pauses progression regardless of auto/human mode
  if (currentStatus === "rejected") {
    return {
      pause: true,
      escalatedBy: [...(eff?.escalatedBy ?? []), "gate_rejected_by_human"],
      requiredApprovers: eff?.requiredApprovers ?? [],
    };
  }
  if (!eff || eff.mode === "disabled") {
    return { pause: false, escalatedBy: [], requiredApprovers: [] };
  }
  if (eff.mode === "auto") {
    return { pause: false, escalatedBy: eff.escalatedBy, requiredApprovers: eff.requiredApprovers };
  }
  // mode === "human"
  if (currentStatus === "approved" || currentStatus === "skipped") {
    return { pause: false, escalatedBy: eff.escalatedBy, requiredApprovers: eff.requiredApprovers };
  }
  return { pause: true, escalatedBy: eff.escalatedBy, requiredApprovers: eff.requiredApprovers };
}

/**
 * Gate 6 for what only a person can let through: no profile, setting or rung passes it, and neither does an approval that was
 * skipped, given by the Factory itself, or, for a change to protected files, given for another change. With a data
 * reconciliation, every approval is also about its result.
 */
function promotionPause(project: LoadedProject, policy: ProtectedChangePolicy | null, reconciliation: FactoryReconcileResult | null): ReturnType<typeof gateNeedsHumanPause> {
  const usual = gateNeedsHumanPause(project, "gate_6_promote");
  const gate = project.context.gates?.gate_6_promote;
  if (gate?.status === "rejected") return usual;
  const isOwnApproval = gate?.status === "skipped" || (gate?.approvers ?? []).some((a) => a.status === "approved" && isAutonomousActor(a.actor));
  const why = policy?.protected
    ? whyApprovalDoesNotCount(gate, policy)
    : whyPersonMerges(project.context).length > 0 && isOwnApproval ? "its approval was skipped or given by the Factory itself" : null;
  const whyData = reconciliation && whyDataNeedsPerson(project, policy, reconciliation);
  if (whyData && why === null) {
    const reasons = policy?.protected ? policy.reasons : [];
    return { pause: true, escalatedBy: [...new Set([...usual.escalatedBy, ...reasons, ...(gate && gate.status !== "pending" ? [whyData] : [])])], requiredApprovers: usual.requiredApprovers };
  }
  const reasons = policy?.protected ? policy.reasons.filter((reason) => !usual.escalatedBy.some((known) => known.includes(reason))) : [];
  if (why === null) return policy?.protected ? { ...usual, pause: false } : usual;
  return { pause: true, escalatedBy: [...usual.escalatedBy, ...reasons, ...(gate && gate.status !== "pending" ? [why] : [])], requiredApprovers: usual.requiredApprovers };
}

/**
 * Why nobody has let this result of the reconciliation through yet, or null. When the data matches, the Factory may approve
 * where the profile allows that, and any approval still has to be about the data as it is now.
 */
function whyDataNeedsPerson(project: LoadedProject, policy: ProtectedChangePolicy | null, result: FactoryReconcileResult): string | null {
  const gate = project.context.gates?.gate_6_promote;
  const isStamped = gate?.status === "approved" && Boolean(gate.artifact_sha);
  if (result.exitCode === 0 && !isStamped) return null;
  // A run leaves out settings of the person that are not committed. Whoever approves in their own checkout may not know about these
  const changes = [policy?.changeSha, policyOfInitiative(project.rootDir, project).changeSha].filter((sha) => sha !== undefined);
  const now = changes.map((sha) => gate6ArtifactSha(project.rootDir, sha, result));
  if (result.exitCode !== 0) return whyDataApprovalDoesNotCount(gate, now);
  return now.includes(gate!.artifact_sha!) ? null : "the change or its data is another one now than when it was approved";
}

/**
 * Repairs of the same work before a person is asked. When two did not settle it, a third rarely does, and repairs with their
 * repeat reviews are where most of the money goes.
 */
export const DEFAULT_MAX_FIX_CYCLES = 2;

/**
 * Pure deterministic next-action planner for the SDD Agent Factory.
 * Guarantees acyclic progression and bounded Stage 5 <-> Stage 4 fix cycles.
 */
export function planNextFactoryAction(
  project: LoadedProject,
  fixCyclesUsed = 0,
  maxFixCycles = project.config.factory?.max_fix_cycles ?? DEFAULT_MAX_FIX_CYCLES,
  overrides?: {
    reviewEveryPhase?: boolean;
    qaMode?: "direct" | "human" | "agent-then-human";
    autonomous?: boolean;
    /** Looks at the change that would be merged. Asked only when nothing but the merge is left. */
    protectedChange?: () => ProtectedChangePolicy | null;
    /** What the data reconciliation says now. Asked at the same time. Left out: it is looked at here. */
    reconciliation?: () => FactoryReconcileResult | null;
    /** Independently verified VCS merge state (never trusts context.pull_request.status alone). */
    isMerged?: () => boolean;
  },
): FactoryAction {
  const ctx = project.context;
  const stage = ctx.stage.current;
  const reviewEveryPhase =
    overrides?.reviewEveryPhase ?? (ctx.initiative.change_tier !== "fix" && Boolean(project.config.factory?.review_every_phase));
  const autonomous = overrides?.autonomous ?? Boolean(project.config.factory?.autonomous);
  const rawQaMode = overrides?.qaMode ?? project.config.factory?.qa_mode ?? "direct";
  const qaMode = autonomous && rawQaMode === "human" ? "agent-then-human" : rawQaMode;

  const reconciliation = overrides?.reconciliation ?? (() => reconciliationOfInitiative(project.rootDir, project));
  const isMerged = overrides?.isMerged ?? (() => isPrIndependentlyMerged(project.rootDir, ctx.pull_request));
  const promotion = (alreadyMerged = false): FactoryAction => {
    const data = alreadyMerged ? null : reconciliation();
    // Judged by what the data says now, whatever is written in the state
    const judged = data ? { ...project, context: { ...ctx, checks: { ...ctx.checks, data_reconcile: reconcileCheckOf(data) } } } : project;
    const g6 = alreadyMerged ? null : promotionPause(judged, overrides?.protectedChange?.() ?? null, data);
    return g6?.pause
      ? { kind: "PAUSE_FOR_GATE", gateId: "gate_6_promote", stage: "runtime_verify", escalatedBy: g6.escalatedBy, requiredApprovers: g6.requiredApprovers }
      : { kind: "DONE" };
  };
  if (stage === "done" || ctx.stage.status === "completed") {
    // Finished is what an agent could write there too. As long as VCS has not independently confirmed a merge,
    // a protected change still waits for a person, and so does one whose data does not match
    if (isMerged()) return { kind: "DONE" };
    return overrides?.protectedChange?.()?.protected || reconciliation() ? promotion() : { kind: "DONE" };
  }

  /** A stage starts over without a passed check. While its review is being settled, a repair that broke the check goes back there. */
  const needsAuthor = (check: string, reviewed: string) =>
    ctx.checks?.[check]?.status !== "pass" &&
    !(reviewEveryPhase && ctx.checks?.[check]?.status === "fail" && ctx.phase_reviews?.[reviewed]?.status === "fail");

  // Stage 0: Discovery (+ optional Cross-Driver Phase Review & Gate 1)
  if (stage === "prep" || stage === "discovery") {
    if (needsAuthor("explainer", "discovery")) {
      return { kind: "RUN_STAGE", stage: "discovery", role: "explainer" };
    }
    if (reviewEveryPhase && ctx.phase_reviews?.discovery?.status !== "pass") {
      return { kind: "RUN_PHASE_REVIEW", stage: "discovery", role: "stage_reviewer" };
    }
    if (reviewEveryPhase || "gate_1_discovery" in (ctx.gates ?? {})) {
      const g1 = gateNeedsHumanPause(project, "gate_1_discovery");
      if (g1.pause) {
        return {
          kind: "PAUSE_FOR_GATE",
          gateId: "gate_1_discovery",
          stage: "discovery",
          escalatedBy: g1.escalatedBy,
          requiredApprovers: g1.requiredApprovers,
        };
      }
    }
    // Ready to move to requirements
    const openQs = (ctx.discovery?.open_questions ?? [])
      .filter((q) => q.status === "open")
      .map((q) => ({ id: q.id, topic: q.topic, question: q.question }));
    if (qaMode === "human" && openQs.length > 0) {
      return { kind: "PAUSE_FOR_ANSWERS", stage: "requirements", openQuestions: openQs };
    }
    if (qaMode === "agent-then-human" && openQs.length > 0) {
      return { kind: "RUN_ANSWERER", stage: "requirements", openQuestions: openQs, role: "answerer" };
    }
    return { kind: "RUN_STAGE", stage: "requirements", role: "interviewer" };
  }

  // Stage 1: Requirements (Two-Step Q&A Loop + Optional Phase Review + Gate 2)
  if (stage === "requirements") {
    const openQs = (ctx.discovery?.open_questions ?? [])
      .filter((q) => q.status === "open")
      .map((q) => ({ id: q.id, topic: q.topic, question: q.question }));

    if (qaMode === "human" && openQs.length > 0) {
      return { kind: "PAUSE_FOR_ANSWERS", stage: "requirements", openQuestions: openQs };
    }
    if (qaMode === "agent-then-human" && openQs.length > 0) {
      return { kind: "RUN_ANSWERER", stage: "requirements", openQuestions: openQs, role: "answerer" };
    }
    if (needsAuthor("interviewer", "requirements")) {
      return { kind: "RUN_STAGE", stage: "requirements", role: "interviewer" };
    }
    if (reviewEveryPhase && ctx.phase_reviews?.requirements?.status !== "pass") {
      return { kind: "RUN_PHASE_REVIEW", stage: "requirements", role: "stage_reviewer" };
    }
    const g2 = gateNeedsHumanPause(project, "gate_2_requirements");
    if (g2.pause) {
      return {
        kind: "PAUSE_FOR_GATE",
        gateId: "gate_2_requirements",
        stage: "requirements",
        escalatedBy: g2.escalatedBy,
        requiredApprovers: g2.requiredApprovers,
      };
    }
    return { kind: "RUN_STAGE", stage: "specification", role: "spec_author" };
  }

  // Stage 2: Specification (+ Optional Phase Review + Gate 3)
  if (stage === "specification") {
    if (needsAuthor("spec", "specification")) {
      return { kind: "RUN_STAGE", stage: "specification", role: "spec_author" };
    }
    if (reviewEveryPhase && ctx.phase_reviews?.specification?.status !== "pass") {
      return { kind: "RUN_PHASE_REVIEW", stage: "specification", role: "stage_reviewer" };
    }
    const g3 = gateNeedsHumanPause(project, "gate_3_spec");
    if (g3.pause) {
      return {
        kind: "PAUSE_FOR_GATE",
        gateId: "gate_3_spec",
        stage: "specification",
        escalatedBy: g3.escalatedBy,
        requiredApprovers: g3.requiredApprovers,
      };
    }
    return { kind: "RUN_STAGE", stage: "planning", role: "planner" };
  }

  // Stage 3: Planning (+ Optional Phase Review + Gate 4)
  if (stage === "planning") {
    if (needsAuthor("planner", "planning")) {
      return { kind: "RUN_STAGE", stage: "planning", role: "planner" };
    }
    if (reviewEveryPhase && ctx.phase_reviews?.planning?.status !== "pass") {
      return { kind: "RUN_PHASE_REVIEW", stage: "planning", role: "stage_reviewer" };
    }
    const g4 = gateNeedsHumanPause(project, "gate_4_plan");
    if (g4.pause) {
      return {
        kind: "PAUSE_FOR_GATE",
        gateId: "gate_4_plan",
        stage: "planning",
        escalatedBy: g4.escalatedBy,
        requiredApprovers: g4.requiredApprovers,
      };
    }
    // Fall through to Stage 4 ready wave computation
    const dag = computeTaskWaves(ctx.tasks ?? []);
    if (!dag.valid) {
      return { kind: "BLOCKED", stage: "planning", problem: "check-failed", reason: `Invalid task DAG: ${dag.errors.join("; ")}` };
    }
    const doneIds = new Set((ctx.tasks ?? []).filter((t) => t.status === "done").map((t) => t.id));
    const readyWave = (ctx.tasks ?? []).filter(
      (t) => t.status !== "done" && (t.blocked_by ?? []).every((dep) => doneIds.has(dep)),
    );
    if (readyWave.length > 0) {
      return { kind: "RUN_WAVE_TASKS", waveIndex: 1, tasks: readyWave, role: "implementer" };
    }
    return { kind: "RUN_TWO_AXIS_REVIEW", cycle: fixCyclesUsed + 1, roles: ["reviewer_standards", "reviewer_spec"] };
  }

  // Stage 4: Implementation (DAG Wave Fan-Out)
  if (stage === "implementation") {
    const g3 = gateNeedsHumanPause(project, "gate_3_spec");
    if (g3.pause) {
      return {
        kind: "PAUSE_FOR_GATE",
        gateId: "gate_3_spec",
        stage: "specification",
        escalatedBy: g3.escalatedBy,
        requiredApprovers: g3.requiredApprovers,
      };
    }
    const g4 = gateNeedsHumanPause(project, "gate_4_plan");
    if (g4.pause) {
      return {
        kind: "PAUSE_FOR_GATE",
        gateId: "gate_4_plan",
        stage: "planning",
        escalatedBy: g4.escalatedBy,
        requiredApprovers: g4.requiredApprovers,
      };
    }

    const dag = computeTaskWaves(ctx.tasks ?? []);
    if (!dag.valid) {
      return { kind: "BLOCKED", stage: "implementation", problem: "check-failed", reason: `Invalid task DAG: ${dag.errors.join("; ")}` };
    }

    const doneIds = new Set((ctx.tasks ?? []).filter((t) => t.status === "done").map((t) => t.id));
    const remaining = (ctx.tasks ?? []).filter((t) => t.status !== "done");
    if (remaining.length > 0) {
      const readyWave = remaining.filter((t) => (t.blocked_by ?? []).every((dep) => doneIds.has(dep)));
      if (readyWave.length === 0) {
        return { kind: "BLOCKED", stage: "implementation", problem: "check-failed", reason: "No ready tasks left in DAG frontier." };
      }
      // Compute wave number for observability
      const waveIdx =
        dag.waves.findIndex((w) => w.some((wt) => readyWave.some((rt) => rt.id === wt.id))) + 1 || 1;
      return { kind: "RUN_WAVE_TASKS", waveIndex: waveIdx, tasks: readyWave, role: "implementer" };
    }

    return { kind: "RUN_TWO_AXIS_REVIEW", cycle: fixCyclesUsed + 1, roles: ["reviewer_standards", "reviewer_spec"] };
  }

  // Stage 5: Validation (Parallel 2-Axis Review + Bounded Fix Loop + Gate 5)
  if (stage === "validation") {
    const openBlocking = (ctx.issues ?? []).filter((i) => i.severity === "blocking" && i.status === "open");
    if (openBlocking.length > 0) {
      if (fixCyclesUsed >= maxFixCycles) {
        return {
          kind: "BLOCKED",
          stage: "validation",
          problem: "repair-gave-up",
          reason: `Circuit breaker tripped: ${openBlocking.length} blocking issue(s) remain after ${fixCyclesUsed}/${maxFixCycles} fix cycle(s): ${openBlocking.map((i) => i.description).join("; ").slice(0, 400)}`,
        };
      }
      return {
        kind: "RUN_FIX_CYCLE",
        cycle: fixCyclesUsed + 1,
        blockingIssues: openBlocking,
        role: "implementer",
      };
    }

    if (ctx.stage.status !== "awaiting_gate" && ctx.stage.status !== "approved") {
      return { kind: "RUN_TWO_AXIS_REVIEW", cycle: fixCyclesUsed + 1, roles: ["reviewer_standards", "reviewer_spec"] };
    }

    const g5 = gateNeedsHumanPause(project, "gate_5_review");
    if (g5.pause) {
      return {
        kind: "PAUSE_FOR_GATE",
        gateId: "gate_5_review",
        stage: "validation",
        escalatedBy: g5.escalatedBy,
        requiredApprovers: g5.requiredApprovers,
      };
    }
    return { kind: "RUN_STAGE", stage: "runtime_verify", role: "verifier" };
  }

  // Stage 6: Runtime Verification & Gate 6 Promotion
  if (stage === "runtime_verify") {
    if (ctx.stage.status !== "awaiting_gate" && ctx.stage.status !== "approved") {
      return { kind: "RUN_STAGE", stage: "runtime_verify", role: "verifier" };
    }
    return promotion();
  }

  return { kind: "BLOCKED", stage, problem: "other", reason: `Unknown SDD stage '${stage}'` };
}

/**
 * Records a human gate approval in `.sdd/context.yaml` so `sdd factory resume` can advance.
 * Supports compare-and-swap (`options.expectedArtifactSha`) to prevent approving drifted artifacts.
 */
export function approveGate(
  rootDir: string,
  gateId: string,
  actor = "human-approver",
  notes = "Approved via sdd factory resume",
  initiativeId?: string,
  options?: GateDecisionOptions,
): SddContext {
  if (options?.strictKnownGate && !KNOWN_GATE_IDS.has(gateId)) {
    throw new GateDecisionError("UNKNOWN_GATE", `Unknown gate '${gateId}'.`);
  }
  const project = loadProject(rootDir, { initiativeId });
  const ctx = project.context;
  const now = new Date().toISOString();
  // Compute gate_6_promote candidate policy ONCE so the checked expectedArtifactSha and recorded change_sha bind to the exact same candidate state
  const gate6Policy = gateId === "gate_6_promote" ? policyOfInitiative(rootDir, project) : null;
  const gate6Data = gate6Policy ? reconciliationOfInitiative(rootDir, project, options?.callerRootDir) : null;
  if (gateId === "gate_6_promote" && isAutonomousActor(actor) && (gate6Policy?.protected || (gate6Data && gate6Data.exitCode !== 0))) {
    throw new GateDecisionError(
      "INVALID_REASON",
      `Autonomous actor '${actor}' cannot approve gate_6_promote while human sign-off is required (${gate6Data && gate6Data.exitCode !== 0 ? `data reconciliation ${gate6Data.summary}` : "protected change"}).`,
    );
  }
  const currentSha = gate6Policy
    ? gate6ArtifactSha(rootDir, gate6Policy.changeSha, gate6Data)
    : computeStageArtifactSha(rootDir, project, gateId);

  if (options?.expectedArtifactSha && options.expectedArtifactSha.trim() !== currentSha) {
    throw new GateDecisionError(
      "ARTIFACT_DRIFT",
      `Artifact SHA drifted before approval for '${gateId}' (expected=${options.expectedArtifactSha}, actual=${currentSha}). Refresh and review updated diff before approving.`,
      { expectedSha: options.expectedArtifactSha, actualSha: currentSha },
    );
  }

  if (!ctx.gates[gateId]) {
    ctx.gates[gateId] = { mode: "human", status: "pending", escalated_by: null, approvers: [] };
  }
  const previousArtifactSha = ctx.gates[gateId].artifact_sha;
  let boundTargetChanged = Boolean(previousArtifactSha && previousArtifactSha !== currentSha);
  if (gate6Policy) {
    const change = approvedChange(gate6Policy);
    if (ctx.gates[gateId].change_sha && ctx.gates[gateId].change_sha !== change.change_sha) {
      boundTargetChanged = true;
    }
    Object.assign(ctx.gates[gateId], change);
  }
  // Reset prior signatures whenever the bound artifact or change drifted (e.g. new reconciliation discrepancies)
  if (boundTargetChanged && ctx.gates[gateId].approvers) {
    ctx.gates[gateId].approvers = ctx.gates[gateId].approvers.map(({ role }) => ({ role, status: "pending" }));
  }
  /** The person who approves now takes the place of the Factory, but not of another person. */
  const signerOf = (before: string | null | undefined): string => (before && (isAutonomousActor(actor) || !isAutonomousActor(before)) ? before : actor);

  if (options?.role) {
    const role = options.role.trim();
    ctx.gates[gateId].approvers = ctx.gates[gateId].approvers ?? [];
    const existing = ctx.gates[gateId].approvers!.find((a) => a.role === role);
    if (existing) {
      existing.status = "approved";
      existing.actor = actor;
      existing.signed_at = now;
      existing.notes = notes;
    } else {
      ctx.gates[gateId].approvers!.push({ role, actor, status: "approved", signed_at: now, notes });
    }
    const allSigned = ctx.gates[gateId].approvers!.every((a) => a.status === "approved");
    ctx.gates[gateId].status = allSigned ? "approved" : "pending";
  } else {
    ctx.gates[gateId].status = "approved";
    if (ctx.gates[gateId].approvers && ctx.gates[gateId].approvers!.length > 0) {
      for (const a of ctx.gates[gateId].approvers!) {
        a.status = "approved";
        a.actor = signerOf(a.actor);
        a.signed_at = a.signed_at ?? now;
        a.notes = a.notes ?? notes;
      }
    } else {
      ctx.gates[gateId].approvers = [{ role: "approver", actor, status: "approved", signed_at: now, notes }];
    }
  }

  ctx.gates[gateId].artifact_sha = currentSha;
  ctx.gates[gateId].invalidated_reason = null;
  if (ctx.stage.status === "blocked") {
    ctx.stage.status = "awaiting_gate";
  }

  persistContext(rootDir, ctx, resolveContextRelPath(initiativeId));
  return ctx;
}

/**
 * Records an explicit human gate rejection in `.sdd/context.yaml`, blocking progression
 * until artifacts are updated and re-approved.
 */
export function rejectGate(
  rootDir: string,
  gateId: string,
  actor = "human-approver",
  reason = "",
  initiativeId?: string,
  options?: GateDecisionOptions,
): SddContext {
  if (options?.strictKnownGate && !KNOWN_GATE_IDS.has(gateId)) {
    throw new GateDecisionError("UNKNOWN_GATE", `Unknown gate '${gateId}'.`);
  }
  const cleanReason = reason.trim();
  if (!cleanReason) {
    throw new GateDecisionError("INVALID_REASON", `Gate rejection for '${gateId}' requires a non-empty reason.`);
  }
  const project = loadProject(rootDir, { initiativeId });
  const ctx = project.context;
  const now = new Date().toISOString();
  const currentSha = computeStageArtifactSha(rootDir, project, gateId, undefined, { callerRootDir: options?.callerRootDir });

  if (options?.expectedArtifactSha && options.expectedArtifactSha.trim() !== currentSha) {
    throw new GateDecisionError(
      "ARTIFACT_DRIFT",
      `Artifact SHA drifted before rejection for '${gateId}' (expected=${options.expectedArtifactSha}, actual=${currentSha}).`,
      { expectedSha: options.expectedArtifactSha, actualSha: currentSha },
    );
  }

  if (!ctx.gates[gateId]) {
    ctx.gates[gateId] = { mode: "human", status: "rejected", escalated_by: null, approvers: [] };
  }
  ctx.gates[gateId].status = "rejected";
  ctx.gates[gateId].artifact_sha = currentSha;
  ctx.gates[gateId].invalidated_reason = `Rejected by ${actor}: ${cleanReason}`;
  ctx.gates[gateId].approvers = ctx.gates[gateId].approvers ?? [];
  const role = options?.role?.trim() || "approver";
  const existing = ctx.gates[gateId].approvers!.find((a) => a.role === role);
  if (existing) {
    existing.status = "rejected";
    existing.actor = actor;
    existing.signed_at = now;
    existing.notes = cleanReason;
  } else {
    ctx.gates[gateId].approvers!.push({ role, actor, status: "rejected", signed_at: now, notes: cleanReason });
  }
  ctx.stage.status = "blocked";

  persistContext(rootDir, ctx, resolveContextRelPath(initiativeId));
  try {
    recordIncident(rootDir, {
      runId: `gate-reject-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      initiativeId: ctx.initiative.id,
      kind: "gate_rejection",
      problem: { code: "rejected-by-person", stage: knownStage(ctx.stage.current) },
      failureClass: `gate_rejection:${gateId}`,
      layer: "Harness",
      subsystem: "human-gate-review",
      sample: cleanReason,
    });
  } catch {
    // Never block human gate rejection on auxiliary incident logging
  }
  return ctx;
}

/**
 * Records human (or external) answers to open_questions in `.sdd/context.yaml`,
 * appending each answer as a confirmed decision and marking the question resolved.
 */
export function recordHumanAnswers(
  rootDir: string,
  answersByQuestionId: Record<string, string>,
  options?: { actor?: string; initiativeId?: string },
): {
  resolvedIds: string[];
  remainingOpen: number;
  interviewerGateOk: boolean;
  interviewerFailures: string[];
  context: SddContext;
} {
  const actor = options?.actor ?? "human";
  const project = loadProject(rootDir, { initiativeId: options?.initiativeId });
  const ctx = project.context;
  const now = new Date().toISOString();
  const resolvedIds: string[] = [];

  ctx.decisions = ctx.decisions ?? [];
  let nextDecisionNum = ctx.decisions.length + 1;

  for (const q of ctx.discovery?.open_questions ?? []) {
    const answer = answersByQuestionId[q.id];
    if (!answer || !answer.trim()) continue;
    q.status = "resolved";
    const decId = `D-${String(nextDecisionNum++).padStart(2, "0")}`;
    ctx.decisions.push({
      id: decId,
      topic: q.topic ?? "general",
      decision: answer.trim(),
      rationale: `Answered ${q.id}: ${q.question}`,
      status: "confirmed",
      confirmed_by: actor,
      confirmed_at: now,
      adr_ref: null,
    });
    resolvedIds.push(q.id);
  }

  const remainingOpen = (ctx.discovery?.open_questions ?? []).filter((q) => q.status === "open").length;
  ctx.stage.current = "requirements";

  let interviewerGateOk = false;
  let interviewerFailures: string[] = [];
  if (remainingOpen === 0) {
    const check = evaluateStageGate(project, "interviewer", { verifyOutputFilesOnDisk: false });
    interviewerGateOk = check.ok;
    interviewerFailures = check.failures;
    ctx.checks = ctx.checks ?? {};
    ctx.checks.interviewer = stageCheckRecord(check, { verifyOutputFilesOnDisk: false });
    ctx.stage.status = check.ok ? "awaiting_gate" : "check_failed";
  } else {
    ctx.stage.status = "awaiting_answers";
  }

  if (resolvedIds.length > 0) {
    try {
      syncAdrsFromContext(project, { backfillContextRefs: true });
    } catch {
      // Non-blocking ADR sync when recording human answers
    }
  }
  persistContext(rootDir, ctx, resolveContextRelPath(options?.initiativeId));

  return { resolvedIds, remainingOpen, interviewerGateOk, interviewerFailures, context: ctx };
}
