import fs from "node:fs";
import { addInboxItem, listInboxItems } from "../evolve-inbox.ts";
import { type FixLadderLevel, fixLadderLevel } from "../evolve-ladder.ts";
import { isProblemCode, type ProblemCode } from "../factory/problems.ts";
import { scanContentForSecrets } from "../secret-scanner.ts";
import type { GoalStoreSnapshot } from "./readonly-store.ts";
import { isHaltedGoal } from "./root-cause.ts";
import { inWindow, presentFrameworkRoot, readableGoals, readProjectGoals } from "./scorecard.ts";
import { resolveConfinedNoSymlink } from "./spec.ts";
import { PLAN_GATE_ID } from "./store.ts";
import {
  GOAL_FRICTION_EVENT_KINDS, GROUP_DELIVERY_PROBLEMS, type GoalFrictionEventRecord, type GroupDeliveryProblem, PREVENTABLE_AT, type PreventableAt, ROOT_CAUSE_CATEGORIES, type RootCauseCategory,
} from "./types.ts";

/**
 * Finds what people had to correct again and again in the goals of a project, and proposes to `sdd evolve` where to prevent
 * it. No agent is asked, so it costs nothing.
 *
 * The databases hold text of agents and of the project: summaries, notes, problem details, paths. A proposal is read by an
 * agent that changes the framework, so none of that text may get into it. That holds by construction: a `Signal` only has words
 * of the lists below, and what is written is made of these words, of numbers and of the paths in `RULES`.
 */

/** The events of `goal_friction_events`, and what the other tables say. */
export const SIGNAL_KINDS = [...GOAL_FRICTION_EVENT_KINDS, "plan_reapproved", "run_halted", "group_blocked", "review_finding"] as const;
export type SignalKind = (typeof SIGNAL_KINDS)[number];
type Code = ProblemCode | GroupDeliveryProblem | "none";

/** What kind of trouble it was. Two signals with the same words are the same pattern. */
export interface FrictionPattern {
  eventKind: SignalKind;
  problemCode: Code;
  rootCauseCategory: RootCauseCategory | "none";
  preventableAt: PreventableAt | "none";
}
interface Signal extends FrictionPattern {
  /** What it happened to. Only compared and counted, never written. */
  goal: string;
  run: string;
  /** The commit, plan or attempt. The same trouble with the same one is one occurrence, however often somebody resumed. */
  subject: string;
}

export interface FrictionCandidate extends FrictionPattern {
  occurrences: number;
  affectedGoals: number;
  affectedRuns: number;
  action: FrictionAction;
  mappedTarget: string;
  fixLevel: Rule["fixLevel"];
  title: string;
  body: string;
}
export interface FrictionMiningResult {
  candidates: FrictionCandidate[];
  /** Files in `improvements/inbox/` that this call made. */
  written: string[];
  /** There was nothing to propose, so nothing was written. */
  silentNoOp: boolean;
}

// --- Reading the words ------------------------------------------------------------------------------------------------

const wordOf = <T extends string>(known: readonly T[], value: unknown): T | "none" | null => (value === null || value === undefined ? "none" : (known.find((word) => word === value) ?? null));
const codeOf = (value: unknown): Code | null => (isProblemCode(value) ? value : wordOf(GROUP_DELIVERY_PROBLEMS, value));

/** Null when one of the words is on no list. Then nobody can tell what it is about, and it may be somebody's text. */
function patternOf(raw: { [K in keyof FrictionPattern]: unknown }): FrictionPattern | null {
  const eventKind = SIGNAL_KINDS.find((kind) => kind === raw.eventKind);
  const problemCode = codeOf(raw.problemCode);
  const rootCauseCategory = wordOf(ROOT_CAUSE_CATEGORIES, raw.rootCauseCategory);
  const preventableAt = wordOf(PREVENTABLE_AT, raw.preventableAt);
  return eventKind && problemCode && rootCauseCategory && preventableAt ? { eventKind, problemCode, rootCauseCategory, preventableAt } : null;
}

const subjectOf = ({ metadata, groupId }: GoalFrictionEventRecord): string => (typeof metadata.subjectSha === "string" ? metadata.subjectSha : JSON.stringify([metadata.planRevision ?? 0, metadata.deliveryAttempt ?? 0, groupId]));

function signalsOf(goal: string, { run, groups, frictionEvents, planApprovals, provisionalFindings }: GoalStoreSnapshot, isIn: (at: string) => boolean): Signal[] {
  const signals: Signal[] = [];
  const add = (at: string, runId: string, subject: string, raw: Partial<Record<keyof FrictionPattern, unknown>> & { eventKind: unknown }) => {
    const pattern = isIn(at) ? patternOf({ problemCode: null, rootCauseCategory: null, preventableAt: null, ...raw }) : null;
    if (pattern) signals.push({ ...pattern, goal, run: JSON.stringify([goal, runId]), subject });
  };
  for (const e of frictionEvents) add(e.createdAt, e.runId, subjectOf(e), e);

  // Every plan after the first one that a person had to approve for the same run
  const approved = new Map<string, Set<string>>();
  for (const a of planApprovals.filter((approval) => approval.gateId === PLAN_GATE_ID)) {
    const plans = approved.get(a.runId) ?? new Set();
    if (plans.size > 0 && !plans.has(a.executionPlanSha)) add(a.approvedAt, a.runId, a.executionPlanSha, { eventKind: "plan_reapproved", preventableAt: "plan" });
    approved.set(a.runId, plans.add(a.executionPlanSha));
  }
  if (!run) return signals;
  if (isHaltedGoal(run.status) && run.problemCode && !frictionEvents.some((e) => e.runId === run.runId && e.problemCode === run.problemCode)) {
    add(run.updatedAt, run.runId, "run", { eventKind: "run_halted", problemCode: run.problemCode });
  }
  for (const g of groups.filter((group) => group.planRevision === run.planRevision && group.deliveryProblemCode && group.deliveryPhase !== "merged")) {
    add(g.updatedAt, run.runId, "run", { eventKind: "group_blocked", problemCode: g.deliveryProblemCode });
  }
  // Nobody kept which commit it was found in, so all of one run are one occurrence
  for (const f of provisionalFindings) add(f.createdAt, f.runId, "run", { eventKind: "review_finding", problemCode: "review-blocked", rootCauseCategory: f.rootCauseCategory, preventableAt: f.preventableAt });
  return signals;
}

// --- What to do about it ----------------------------------------------------------------------------------------------

/** What passes by itself or is somebody's decision. No change of the framework prevents it. */
const TRANSIENT: ReadonlySet<Code> = new Set<Code>([
  "environment", "vendor-limit", "budget", "agent-timeout", "agent-failed", "busy", "run-interrupted", "local-changes", "unknown-effect", "rejected-by-person", "DELIVERY_ERROR", "PARENT_REOPENED",
]);

const ACTIONS = {
  "check-plan-earlier": "Check it when the plan is drafted, before a person has to look at it.",
  "size-groups-in-plan": "Refuse or split a group that is too large when the plan is drafted.",
  "check-pins-earlier": "Check pinned checkers and the baseline before a person has to override them.",
  "guard-delivery": "Check it before a pull request is published or changed.",
  "guard-scope": "Refuse the change where it is made.",
  "tighten-verification": "Let the verification notice it before the outcome counts as delivered.",
  "tighten-review-rules": "Say in the rules of the reviewers when this ends a review.",
  "extend-skill": "Say it in the skill in one line, and take out another line.",
  "check-service-start": "Check the service before the outcomes are verified against it.",
  "check-dependencies-earlier": "Name the dependency in the plan, before it is installed.",
} as const;
export type FrictionAction = keyof typeof ACTIONS;

interface Rule {
  kinds: readonly SignalKind[];
  /** Left out: any. The same with the next two. */
  codes?: readonly Code[];
  preventableAt?: readonly FrictionPattern["preventableAt"][];
  categories?: readonly FrictionPattern["rootCauseCategory"][];
  action: FrictionAction;
  target: string;
  /** Where on the fix ladder of `sdd evolve` this is. Never 5: no count of failures is a reason to change a constitution. */
  fixLevel: Exclude<FixLadderLevel, 5>;
}
const FAILURES = ["outcome_failure", "post_merge_failure", "review_finding"] as const;
const SKILL_FOR_CODE = "skills/core/sdd-code/SKILL.md";

/** The first one that fits. What fits none is dropped. */
const RULES: readonly Rule[] = [
  { kinds: ["gate_plan_rejection"], action: "check-plan-earlier", target: "src/goal/architect.ts", fixLevel: 2 },
  { kinds: ["pin_override"], action: "check-pins-earlier", target: "src/goal/architect.ts", fixLevel: 2 },
  { kinds: ["plan_edit", "plan_reapproved"], action: "check-plan-earlier", target: "src/goal/plan.ts", fixLevel: 2 },
  { kinds: ["oversize_hit"], action: "size-groups-in-plan", target: "src/goal/plan.ts", fixLevel: 1 },
  { kinds: ["goal_reopen"], codes: [...GROUP_DELIVERY_PROBLEMS], action: "guard-delivery", target: "src/goal/mode-a.ts", fixLevel: 2 },
  { kinds: ["goal_reopen"], action: "guard-delivery", target: "src/goal/delivery.ts", fixLevel: 2 },
  { kinds: ["group_blocked"], codes: ["MERGE_CONFLICT"], action: "guard-delivery", target: "src/goal/conflict-resolver.ts", fixLevel: 2 },
  { kinds: ["group_blocked"], codes: ["OUTCOME_REPAIR", "OUTCOME_FAILED", "OUTCOME_INCONCLUSIVE"], action: "tighten-verification", target: "src/goal/verification.ts", fixLevel: 3 },
  { kinds: ["group_blocked"], action: "guard-delivery", target: "src/goal/mode-a.ts", fixLevel: 2 },
  { kinds: ["run_halted"], codes: ["out-of-scope"], action: "guard-scope", target: "src/factory/scope-guard.ts", fixLevel: 2 },
  { kinds: ["run_halted"], codes: ["decision-restored"], action: "guard-scope", target: "src/factory/decision-guard.ts", fixLevel: 2 },
  { kinds: ["run_halted"], codes: ["tasks-collided", "input-drift"], action: "check-plan-earlier", target: "src/goal/plan.ts", fixLevel: 2 },
  { kinds: ["run_halted"], codes: ["oss-unapproved"], action: "check-dependencies-earlier", target: "src/goal/architect.ts", fixLevel: 1 },
  { kinds: ["run_halted"], codes: ["merge-refused"], action: "guard-delivery", target: "src/goal/delivery.ts", fixLevel: 2 },
  { kinds: ["run_halted"], codes: ["repair-gave-up", "review-blocked", "stalled"], action: "tighten-review-rules", target: "src/factory/review-rules.ts", fixLevel: 3 },
  { kinds: ["run_halted"], codes: ["no-change", "tests-failed"], action: "extend-skill", target: SKILL_FOR_CODE, fixLevel: 4 },
  { kinds: ["run_halted"], codes: ["check-failed", "verify-failed", "outcome-failed", "outcome-inconclusive"], action: "tighten-verification", target: "src/goal/verification.ts", fixLevel: 3 },
  { kinds: FAILURES, preventableAt: ["plan"], action: "check-plan-earlier", target: "src/goal/plan.ts", fixLevel: 2 },
  { kinds: FAILURES, preventableAt: ["spec"], action: "extend-skill", target: "skills/core/sdd-spec/SKILL.md", fixLevel: 4 },
  { kinds: FAILURES, preventableAt: ["checker"], action: "tighten-verification", target: "src/goal/verification.ts", fixLevel: 3 },
  { kinds: ["outcome_failure", "post_merge_failure"], categories: ["http"], action: "check-service-start", target: "src/goal/service-harness.ts", fixLevel: 2 },
  { kinds: FAILURES, preventableAt: ["guard", "skill", "runtime"], action: "extend-skill", target: SKILL_FOR_CODE, fixLevel: 4 },
];

const fits = <T>(allowed: readonly T[] | undefined, value: T): boolean => allowed === undefined || allowed.includes(value);
const ruleFor = (p: FrictionPattern): Rule | undefined => RULES.find((r) => r.kinds.includes(p.eventKind) && fits(r.codes, p.problemCode) && fits(r.preventableAt, p.preventableAt) && fits(r.categories, p.rootCauseCategory));

function isFrameworkFile(frameworkRoot: string, target: string): boolean {
  try {
    return fs.statSync(resolveConfinedNoSymlink(frameworkRoot, target, "target of a proposal")).isFile();
  } catch {
    return false; // It is gone or was renamed, or it leads out of the framework
  }
}

/** All three have to hold. */
export interface AcceptanceCheck {
  /** The trouble has a lasting reason, and does not pass by itself. */
  mattersIn6Months: boolean;
  /** There is one definite thing to do about it. */
  changesNextRun: boolean;
  /** The guard, checker or skill that would do it, when it is there. */
  mappedTarget: string | null;
}
export function checkAcceptance(pattern: FrictionPattern, frameworkRoot: string): AcceptanceCheck & { action: FrictionAction | null } {
  const rule = ruleFor(pattern);
  return {
    mattersIn6Months: !TRANSIENT.has(pattern.problemCode) && pattern.rootCauseCategory !== "environment",
    changesNextRun: rule !== undefined,
    mappedTarget: rule && isFrameworkFile(frameworkRoot, rule.target) ? rule.target : null,
    action: rule?.action ?? null,
  };
}

// --- The proposals ----------------------------------------------------------------------------------------------------

const MIN_OCCURRENCES = 2;
const TAG = "friction-miner";

function ladderNote(level: Rule["fixLevel"]): string[] {
  const { id } = fixLadderLevel(level);
  return [
    `- Fix ladder: level ${level} of 5, ${id}.${level > 1 ? " Say of every harder level why it cannot work, or use it." : ""}`,
    ...(level === 4 ? ["- Zero-sum: name the text that goes out of a skill in skill_deletion_targets. No more lines and no more words may come in than go out."] : []),
  ];
}

function describe(p: FrictionPattern, counts: Pick<FrictionCandidate, "occurrences" | "affectedGoals" | "affectedRuns">, { action, target, fixLevel }: Rule): Pick<FrictionCandidate, "title" | "body"> {
  return {
    title: `Recurring friction in goals: ${p.eventKind}, ${p.problemCode}, ${p.rootCauseCategory}, ${p.preventableAt}`,
    body: [
      "Counted in the databases of goals. Text of a project was left out on purpose.",
      "",
      `- Event: ${p.eventKind}`,
      `- Problem code: ${p.problemCode}`,
      `- Root cause: ${p.rootCauseCategory}`,
      `- Preventable at: ${p.preventableAt}`,
      `- Occurrences: ${counts.occurrences}, in ${counts.affectedRuns} run(s) of ${counts.affectedGoals} goal(s)`,
      `- Where to change something: \`${target}\``,
      `- What: ${ACTIONS[action]}`,
      ...ladderNote(fixLevel),
    ].join("\n"),
  };
}

function refuseSecrets({ title, body }: FrictionCandidate): void {
  const [found] = scanContentForSecrets(`improvements/inbox/(${TAG})`, `${title}\n${body}`);
  if (found) throw new Error(`Nothing was written: a proposal looks as if it had a secret in it (${found.rule}).`);
}

export interface MineOptions {
  rootDir: string;
  projectId: string;
  days: number;
  now?: Date;
  /** Found from `rootDir` when left out. Without one there is nothing that could be changed. */
  frameworkRoot?: string | null;
  /** Puts the proposals into `improvements/inbox/`. Without it nothing is written. */
  writeInbox?: boolean;
}

export function mineGoalFriction(opts: MineOptions): FrictionMiningResult {
  const { rootDir, projectId, days, now = new Date(), writeInbox = false } = opts;
  const nothing: FrictionMiningResult = { candidates: [], written: [], silentNoOp: true };
  const frameworkRoot = opts.frameworkRoot === undefined ? presentFrameworkRoot(rootDir) : opts.frameworkRoot;
  if (!frameworkRoot) return nothing;

  const isIn = inWindow(days, now);
  const signals = readableGoals(readProjectGoals(rootDir, projectId)).flatMap(({ goalId, read }) => signalsOf(goalId, read, isIn));
  const candidates = [...Map.groupBy(signals, (s) => [s.eventKind, s.problemCode, s.rootCauseCategory, s.preventableAt].join("|")).values()].flatMap((same): FrictionCandidate[] => {
    const occurrences = new Set(same.map((s) => JSON.stringify([s.run, s.subject]))).size;
    if (occurrences < MIN_OCCURRENCES) return [];
    const { eventKind, problemCode, rootCauseCategory, preventableAt } = same[0];
    const pattern = { eventKind, problemCode, rootCauseCategory, preventableAt };
    const { mattersIn6Months, mappedTarget } = checkAcceptance(pattern, frameworkRoot);
    const rule = ruleFor(pattern);
    if (!mattersIn6Months || !mappedTarget || !rule) return [];
    const counts = { occurrences, affectedGoals: new Set(same.map((s) => s.goal)).size, affectedRuns: new Set(same.map((s) => s.run)).size };
    return [{ ...pattern, ...counts, action: rule.action, mappedTarget, fixLevel: rule.fixLevel, ...describe(pattern, counts, rule) }];
  });
  if (candidates.length === 0) return nothing;
  candidates.sort((a, b) => b.occurrences - a.occurrences || a.title.localeCompare(b.title));
  if (!writeInbox) return { candidates, written: [], silentNoOp: false };

  candidates.forEach(refuseSecrets); // All of them before the first one is written
  resolveConfinedNoSymlink(frameworkRoot, "improvements/inbox", "inbox");
  // With other counts it is another text, and yet the same proposal as long as nobody has dealt with it
  const waiting = new Set(listInboxItems(frameworkRoot).filter((item) => item.tags.includes(TAG)).map((item) => item.title));
  const written = candidates.filter((c) => !waiting.has(c.title)).flatMap(({ title, body, eventKind, preventableAt }) => {
    const { created, item } = addInboxItem(frameworkRoot, { title, text: body, tags: [TAG, eventKind, preventableAt] });
    return created ? [item.relPath] : [];
  });
  return { candidates, written, silentNoOp: false };
}

/** Empty when there is nothing to say. */
export function renderFrictionMining({ candidates, written, silentNoOp }: FrictionMiningResult, writeInbox: boolean): string {
  if (silentNoOp) return "";
  return [
    `Recurring friction in goals (${candidates.length}):`,
    ...candidates.flatMap((c) => [`  ${c.occurrences}x ${c.eventKind}, ${c.problemCode}, ${c.rootCauseCategory}, preventable at: ${c.preventableAt}`, `    ${c.mappedTarget}: ${ACTIONS[c.action]} (fix ladder: level ${c.fixLevel})`]),
    ...(writeInbox ? [`Written to the inbox: ${written.length}. Already there: ${candidates.length - written.length}.`, ...written.map((file) => `  ${file}`)] : ["Nothing was written. To put them into improvements/inbox/: sdd goal mine --write-inbox"]),
  ].join("\n");
}
