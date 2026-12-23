import type { WorkerResult } from "./types.ts";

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
  "out-of-scope": "An agent changed files that did not belong to its task.",
  environment: "A login, a tool, the network or the plan's credit was missing.",
  budget: "The limit for cost, tokens or time was reached.",
  settings: "The settings or the input files have to be corrected before an agent is paid.",
  "local-changes": "Uncommitted changes of a person were in the way.",
  "merge-refused": "The change was approved, but could not be merged.",
  "rejected-by-person": "A person rejected an approval.",
  other: "Something else.",
} as const;
export type ProblemCode = keyof typeof PROBLEMS;

export const STAGES = ["prep", "discovery", "requirements", "specification", "planning", "implementation", "validation", "runtime_verify", "done"] as const;

export interface Problem {
  code: ProblemCode;
  /** One of `STAGES`. */
  stage?: string;
}

export const isProblemCode = (value: unknown): value is ProblemCode => typeof value === "string" && Object.hasOwn(PROBLEMS, value);
export const isStage = (value: unknown): value is (typeof STAGES)[number] => (STAGES as readonly unknown[]).includes(value);

/** Why an agent's work does not count. `saysNo`: what it means when the agent did its job and its verdict is a no. */
export function agentProblem(result: Pick<WorkerResult, "failureKind" | "unreadable" | "issues">, saysNo: ProblemCode = "review-blocked"): ProblemCode {
  if (result.failureKind === "timeout") return "agent-timeout";
  if (result.unreadable) return "agent-failed";
  if (result.failureKind === "environment") return "environment";
  return result.issues?.some((issue) => issue.severity === "blocking") ? saysNo : "agent-failed";
}
