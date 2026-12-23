import fs from "node:fs";
import type { ScopeViolation } from "./scope-guard.ts";
import type { FactoryAction, WorkerBrief, WorkerResult } from "./types.ts";

/**
 * What can go wrong, as codes a person may pass on: they say nothing about the project. A code is set where the problem
 * happens and never guessed from a message. When `other` becomes common, a code is missing.
 */
export const PROBLEMS = {
  "tests-failed": "The project's own tests failed.",
  "check-failed": "A check of SDD Forge failed: a missing part in a document, a leftover, a possible secret.",
  "review-blocked": "A reviewer found something that has to be fixed.",
  "verify-failed": "The last step ran the finished change, and it did not do what it should.",
  "repair-gave-up": "The allowed repair rounds are used up.",
  stalled: "A repair changed nothing, and the same problem came back.",
  "agent-timeout": "An agent was silent or worked for too long.",
  "agent-failed": "An agent's program ended with an error, or its answer could not be read.",
  "no-change": "The agent changed no file.",
  "out-of-scope": "An agent changed files it may not change.",
  "decision-restored": "An agent changed an approval. The Factory put it back.",
  "tasks-collided": "Two tasks of one run changed the same lines.",
  environment: "A login, a tool, the network or the plan's credit was missing.",
  budget: "The limit for cost, tokens or time was reached.",
  settings: "The settings or the input files have to be corrected before an agent is paid.",
  "local-changes": "Uncommitted changes or a branch in a person's own folder were in the way.",
  busy: "Another run held what this one needed.",
  "merge-refused": "The change was approved, but could not be merged.",
  "rejected-by-person": "A person rejected an approval.",
  "merge-undone": "A merged change was undone with git revert.",
  "bug-after-merge": "A person reported that a merged change was wrong.",
  "run-interrupted": "The program ended in the middle of a run: Ctrl+C, killed, or the computer was turned off.",
  "sdd-crashed": "A mistake in SDD Forge itself.",
  "outcome-failed": "One or more required goal outcomes failed independent verification.",
  "outcome-inconclusive": "One or more required goal outcomes were flaky or inconclusive.",
  "unknown-effect": "An external effect from an interrupted run could not be reconciled.",
  "vendor-limit": "Required cross-vendor model or provider is unavailable or rate-limited.",
  "oss-unapproved": "An open-source dependency or tool adoption requires human sign-off.",
  "input-drift": "Input specifications or requirements contradict the observed codebase or environment.",
  other: "Something else.",
} as const;
export type ProblemCode = keyof typeof PROBLEMS;

/**
 * The work itself is the problem, so another run with the same files most likely ends here again and costs as much. The
 * others can pass by themselves (a login, a time limit) or cost nothing to try again (settings, uncommitted changes).
 */
const NEEDS_A_CHANGE = new Set<ProblemCode>(["tests-failed", "check-failed", "review-blocked", "verify-failed", "repair-gave-up", "stalled", "no-change", "out-of-scope", "outcome-failed"]);
export const needsChange = (problem: Problem | null | undefined): boolean => problem != null && NEEDS_A_CHANGE.has(problem.code);

export const STAGES = ["prep", "discovery", "requirements", "specification", "planning", "implementation", "validation", "runtime_verify", "done"] as const;

export type Stage = (typeof STAGES)[number];

export interface Problem {
  code: ProblemCode;
  stage?: Stage;
}

export const isProblemCode = (value: unknown): value is ProblemCode => typeof value === "string" && Object.hasOwn(PROBLEMS, value);
export const isStage = (value: unknown): value is Stage => (STAGES as readonly unknown[]).includes(value);
/** The stage in a project's state is whatever somebody wrote there. */
export const knownStage = (value: unknown): Stage | undefined => (isStage(value) ? value : undefined);

/** Where a run works when it does this. */
export function stageOf(action: FactoryAction): Stage | undefined {
  if (action.kind === "RUN_WAVE_TASKS") return "implementation";
  if (action.kind === "RUN_TWO_AXIS_REVIEW" || action.kind === "RUN_FIX_CYCLE") return "validation";
  return "stage" in action ? knownStage(action.stage) : undefined;
}

/** An error that ends a run and says which problem it is. */
export class RunError extends Error {
  constructor(
    readonly problem: ProblemCode,
    message: string,
  ) {
    super(message);
  }
}

/** Why an agent's work does not count. `saysNo`: what it means when the agent did its job and its verdict is a no. */
export function agentProblem(result: Pick<WorkerResult, "failureKind" | "unreadable" | "outOfTime" | "stoppedAtLimit" | "issues">, saysNo: ProblemCode = "review-blocked"): ProblemCode {
  if (result.outOfTime || result.stoppedAtLimit) return "budget";
  if (result.failureKind === "timeout") return "agent-timeout";
  if (result.unreadable) return "agent-failed";
  if (result.failureKind === "environment") return "environment";
  return result.issues?.some((issue) => issue.severity === "blocking") ? saysNo : "agent-failed";
}

/** The guard for an agent's changes also looks for secrets in files the agent may change. */
export const scopeProblem = (violations: Pick<ScopeViolation, "kind">[]): ProblemCode => (violations.some((v) => v.kind !== "secret_leak") ? "out-of-scope" : "check-failed");

/** What to report when an agent's program is not installed, so that the run ends in an orderly way. Null for any other error. */
export function notInstalled(err: unknown, brief: Pick<WorkerBrief, "cwd">): WorkerResult | null {
  const { code, syscall, path: program, message = "" } = (err ?? {}) as NodeJS.ErrnoException;
  // Also ENOENT: a file that is missing, or the folder to start in
  if (code !== "ENOENT" || !(syscall === "posix_spawn" || message.startsWith("Executable not found")) || !fs.existsSync(brief.cwd)) return null;
  const error = `'${program}' was not found. Install it, or choose another tool.`;
  return { ok: false, summary: error, error, failureKind: "environment", durationMs: 0 };
}
