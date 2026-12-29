import { evaluateDoubtDrivenTriggers } from "../factory/reliability.ts";
import { planNextFactoryAction } from "../factory/state-machine.ts";
import type { LoadedProject } from "../types.ts";

/** Something the Factory still has to pay for. */
export type PlannedWork =
  /** Done once. */
  | { kind: "once"; label: string; role: string; calls: number }
  /** Reviewed, and repaired and reviewed again until it passes. */
  | { kind: "loop"; label: string; loop: string; reviewers: string[]; fixer: string; startsWithRepair?: boolean }
  /** Not planned yet, so nobody knows how many tasks there will be. */
  | { kind: "unknown-tasks"; label: string; reviewed: boolean };

export interface PlanOptions {
  reviewEveryPhase?: boolean;
  qaMode?: "direct" | "human" | "agent-then-human";
  autonomyRung?: string;
}

const AUTHOR: Record<string, string> = { discovery: "explainer", requirements: "interviewer", specification: "spec_author", planning: "planner" };
const CHECK: Record<string, string> = { discovery: "explainer", requirements: "interviewer", specification: "spec", planning: "planner" };
const TITLE: Record<string, string> = { discovery: "Discovery", requirements: "Requirements", specification: "Specification", planning: "Plan" };

/**
 * What is left to do, in order. It asks `planNextFactoryAction`, which also drives the real run, and pretends that every
 * step succeeds and every gate is approved. A role that the Factory has can therefore not be missing in an estimate.
 */
export function planRemainingWork(original: LoadedProject, options: PlanOptions = {}): PlannedWork[] {
  const project: LoadedProject = { ...original, context: structuredClone(original.context) };
  const ctx = project.context;
  ctx.checks ??= {} as typeof ctx.checks;
  ctx.gates ??= {};
  ctx.phase_reviews ??= {};
  const { factory } = project.config;
  const small = ctx.initiative.change_tier === "fix";
  const reviewEveryPhase = options.reviewEveryPhase ?? (!small && Boolean(factory?.review_every_phase));
  const qaMode = options.qaMode ?? factory?.qa_mode ?? "direct";
  const maxParallel = Math.max(1, factory?.max_parallel_workers ?? 3);
  const passed = { status: "pass", ran_at: "", failures: [] } as never;
  const work: PlannedWork[] = [];
  let asked = (ctx.decisions ?? []).length > 0;

  for (let guard = 0; guard < 500; guard++) {
    const action = planNextFactoryAction(project, 0, Number.MAX_SAFE_INTEGER, { reviewEveryPhase, qaMode, reconciliation: () => null }); // It pretends that every approval counts
    switch (action.kind) {
      case "PAUSE_FOR_GATE":
        ctx.gates[action.gateId] = { ...ctx.gates[action.gateId], status: "approved" } as never;
        break;
      case "PAUSE_FOR_ANSWERS":
      case "RUN_ANSWERER":
        if (action.kind === "RUN_ANSWERER") work.push({ kind: "once", label: "Answers to open questions", role: "answerer", calls: 1 });
        for (const q of ctx.discovery?.open_questions ?? []) q.status = "resolved";
        ctx.checks.interviewer = passed;
        ctx.stage = { ...ctx.stage, current: "requirements", status: "awaiting_gate" };
        break;
      case "RUN_STAGE": {
        if (action.stage === "runtime_verify") {
          work.push({ kind: "loop", label: "Runtime check", loop: "runtime_verify", reviewers: ["verifier"], fixer: "implementer" });
          ctx.stage = { ...ctx.stage, current: "runtime_verify", status: "awaiting_gate" };
          break;
        }
        if (options.autonomyRung === "investigate" && action.stage !== "discovery" && action.stage !== "requirements") return work;
        work.push({ kind: "once", label: TITLE[action.stage], role: action.role, calls: 1 });
        ctx.stage = { ...ctx.stage, current: action.stage, status: "in_progress" };
        if (action.stage === "requirements" && qaMode !== "direct" && !asked) {
          // The interviewer writes down questions first; someone else answers them
          asked = true;
          ctx.discovery = { ...ctx.discovery, open_questions: [{ id: "OQ", topic: "", question: "", status: "open" }] } as never;
          break;
        }
        ctx.checks[CHECK[action.stage]] = passed;
        if (action.stage === "planning" && (ctx.tasks ?? []).length === 0) {
          if (reviewEveryPhase && ctx.phase_reviews.planning?.status !== "pass") {
            work.push({ kind: "loop", label: "Review: plan", loop: "planning", reviewers: ["stage_reviewer"], fixer: "planner" });
            ctx.phase_reviews.planning = { status: "pass" } as never;
          }
          work.push({ kind: "unknown-tasks", label: "Tasks (number not known yet)", reviewed: reviewEveryPhase });
        }
        break;
      }
      case "RUN_PHASE_REVIEW":
        work.push({ kind: "loop", label: `Review: ${TITLE[action.stage].toLowerCase()}`, loop: action.stage, reviewers: ["stage_reviewer"], fixer: AUTHOR[action.stage] });
        ctx.phase_reviews[action.stage] = { status: "pass" } as never;
        break;
      case "RUN_WAVE_TASKS": {
        const batch = new Set(action.tasks.slice(0, maxParallel).map((t) => t.id));
        for (const task of ctx.tasks ?? []) if (batch.has(task.id)) task.status = "done";
        work.push({ kind: "once", label: `Tasks ${[...batch].join(", ")}`, role: "implementer", calls: batch.size });
        if (reviewEveryPhase) work.push({ kind: "loop", label: `Review: ${[...batch].join(", ")}`, loop: `wave_${action.waveIndex}`, reviewers: ["stage_reviewer"], fixer: "implementer" });
        ctx.stage = { ...ctx.stage, current: "implementation", status: "in_progress" };
        break;
      }
      case "RUN_FIX_CYCLE":
      case "RUN_TWO_AXIS_REVIEW": {
        const files = [...new Set((ctx.tasks ?? []).flatMap((t) => t.output_paths ?? []))];
        // Without a plan nobody can say whether a trigger will match, so count the critic in
        const critic = (ctx.tasks ?? []).length > 0 ? evaluateDoubtDrivenTriggers(project.rootDir, project, files).shouldTrigger : Boolean(project.config.governance?.doubt_driven?.enabled);
        work.push({
          kind: "loop",
          label: "Final review",
          loop: "final",
          reviewers: ["reviewer_standards", "reviewer_spec", ...(critic ? ["adversarial_critic"] : [])],
          fixer: "implementer",
          ...(action.kind === "RUN_FIX_CYCLE" ? { startsWithRepair: true } : {}),
        });
        for (const issue of ctx.issues ?? []) if (issue.status === "open") issue.status = "fixed";
        ctx.stage = { ...ctx.stage, current: "validation", status: "awaiting_gate" };
        break;
      }
      case "BLOCKED":
      case "DONE":
        return work;
    }
  }
  return work;
}
