import path from "node:path";
import { isProblemCode } from "../factory/problems.ts";
import { writeConfinedFileAtomic } from "../factory/safe-write.ts";
import { isArtifactOnlyEngine } from "./engines/artifacts.ts";
import { passCaptureId, verifiedPassClip } from "./evidence-quota.ts";
import { loadExecutionPlan } from "./plan.ts";
import { discoverGoalIdsReadonly, type GoalStoreRead, type GoalStoreSnapshot, locateRepoStateDirNoTemp, readGoalStoreSnapshot } from "./readonly-store.ts";
import { approvalTtlOfGoal, currentGroups, handoffApprovalState, isHaltedGoal, isRepairRow, type NextStep, nextStepsOf, plannedOutcomes } from "./root-cause.ts";
import { loadGoalBundle } from "./spec.ts";
import { deliveryManifestOf, effectiveExpiryMs, sanitizeSegment } from "./store.ts";
import { type EvidenceRecordingRecord, GROUP_DELIVERY_PROBLEMS, type GoalDeliveryPhase, type GoalGroupDeliveryPhase, type GoalGroupRecord, type GoalGroupStatus, type GoalRunRecord, type GoalStatus, type VerificationKind } from "./types.ts";

/**
 * `sdd goal board`: what waits for a person in the goals of a project, and what goes on by itself. It is a projection of the
 * databases and of the recordings next to them, made anew each time. It decides nothing, and nothing reads it back.
 *
 * A card can be passed on, so it has only words of the lists here and in types.ts, numbers, checked ids, and the address of a
 * pull request. Nothing that an agent, a command or a person wrote gets into it.
 */

export const BOARD_COLUMNS = ["planned", "building", "proving", "needs_you", "merged"] as const;
export type BoardColumn = (typeof BOARD_COLUMNS)[number];
export const BOARD_COLUMN_TITLES: Record<BoardColumn, string> = { planned: "Planned", building: "Building", proving: "Proving", needs_you: "Needs you", merged: "Merged" };
export const DEFAULT_BOARD_DAYS = 7;

/** Where a goal is by its status alone. Every status has to be here, so a new one cannot be forgotten. */
export const COLUMN_OF_GOAL: Record<GoalStatus, BoardColumn | "hidden"> = {
  PREFLIGHT: "planned",
  PLANNING: "planned",
  PLAN_GATE: "needs_you",
  EXECUTING: "building",
  INTEGRATING: "building",
  REPAIR_PENDING: "building",
  READY_FOR_VERIFICATION: "proving",
  VERIFYING: "proving",
  // It is proven, and a person has to let it go. Nobody has merged it
  VERIFIED: "needs_you",
  HANDED_OFF: "needs_you",
  PR_OPEN: "needs_you",
  // Merged, and not yet proven on the base branch
  MERGED: "proving",
  POST_MERGE_VERIFYING: "proving",
  DELIVERED: "merged",
  INCONCLUSIVE: "needs_you",
  PAUSED: "needs_you",
  WAITING_FOR_HUMAN: "needs_you",
  PAUSED_VENDOR_LIMIT: "needs_you",
  BUDGET_EXCEEDED: "needs_you",
  ENVIRONMENT_FAILURE: "needs_you",
  UNKNOWN_EFFECT: "needs_you",
  FAILED: "needs_you",
  CANCELLED: "hidden",
};
/** What the delivery says of a goal whose status does not stop it. Null: the status decides. */
export const COLUMN_OF_DELIVERY: Record<GoalDeliveryPhase, BoardColumn | null> = { none: null, groups_active: null, pr_open: null, merged: "proving", post_merge_verifying: "proving", delivered: "merged" };
/** Mode A. `decision`: with a person when there is something to decide, and else it goes on by itself. Null: how far it is built decides. */
export const COLUMN_OF_GROUP_DELIVERY: Record<GoalGroupDeliveryPhase, BoardColumn | "decision" | null> = {
  none: null, verifying: "proving", verified_ready: "decision", publishing: "proving", pr_open: "needs_you", retarget_pending: "decision", merged: "merged",
};
export const COLUMN_OF_GROUP: Record<GoalGroupStatus, BoardColumn> = { pending: "planned", executing: "building", executed: "building", completed: "proving", failed: "needs_you" };

const GOAL_BADGES: Record<GoalStatus, string> = {
  PREFLIGHT: "not started", PLANNING: "planning", PLAN_GATE: "plan waits for approval", EXECUTING: "building", INTEGRATING: "putting groups together", REPAIR_PENDING: "repair is next",
  READY_FOR_VERIFICATION: "check is next", VERIFYING: "being checked", VERIFIED: "proven, waits for approval", HANDED_OFF: "handed off locally — ready to merge", PR_OPEN: "pull request is open",
  MERGED: "merged, check of the base branch is next", POST_MERGE_VERIFYING: "merged, base branch is being checked", DELIVERED: "delivered", INCONCLUSIVE: "no clear verdict", PAUSED: "paused",
  WAITING_FOR_HUMAN: "waits for you", PAUSED_VENDOR_LIMIT: "limit of the AI provider", BUDGET_EXCEEDED: "budget is used up", ENVIRONMENT_FAILURE: "problem with this computer or a service",
  UNKNOWN_EFFECT: "nobody knows whether a paid call ended", FAILED: "failed", CANCELLED: "cancelled",
};
const GROUP_BADGES: Record<Exclude<GoalGroupDeliveryPhase, "none">, string> = {
  verifying: "being checked", verified_ready: "proven", publishing: "pull request is being opened", pr_open: "pull request is open", retarget_pending: "pull request needs a new target", merged: "merged",
};
const GROUP_STATUS_BADGES: Record<GoalGroupStatus, string> = { pending: "not started", executing: "building", executed: "built", completed: "built, check is next", failed: "failed" };

/** What stops a whole goal, whatever its groups do. */
const ALWAYS_ABOUT_THE_GOAL: ReadonlySet<GoalStatus> = new Set(["PLAN_GATE", "PAUSED", "PAUSED_VENDOR_LIMIT", "BUDGET_EXCEEDED", "ENVIRONMENT_FAILURE", "UNKNOWN_EFFECT"]);

export interface BoardProof {
  passed: number;
  total: number;
  /** The candidate that it is about. */
  sha: string | null;
  browserTotal: number;
  clipsVerified: number;
  /** From the state folder of the goal. */
  clipRefs: string[];
  pass2Disagreed: boolean;
}
export interface BoardCard {
  id: string;
  goalId: string;
  /** Null: it is about the whole goal. */
  groupId: string | null;
  column: BoardColumn;
  status: string;
  badge: string;
  proof: BoardProof;
  risks: string[];
  question: string | null;
  /** What to run for a yes. */
  yesCommand: string | null;
  prRef: { id: string; url: string | null } | null;
  /** "" without a run. */
  updatedAt: string;
}
/** What of a card may be given to others. */
export interface SharedBoardCard {
  id: string;
  column: BoardColumn;
  badge: string;
  passedCount: number;
  totalCount: number;
  clipsVerified: number;
  browserTotal: number;
  riskCount: number;
}
export const shareBoardCard = ({ id, column, badge, proof, risks }: BoardCard): SharedBoardCard => ({
  id, column, badge, passedCount: proof.passed, totalCount: proof.total, clipsVerified: proof.clipsVerified, browserTotal: proof.browserTotal, riskCount: risks.length,
});

/** All that the projection of one goal needs. Whoever calls it has read the files. */
export interface GoalBoardFacts {
  goalId: string;
  read: GoalStoreRead;
  /** What the goal has to prove, and how. */
  outcomes: Array<{ id: string; kind: VerificationKind | null }>;
  /** The outcomes of each group. Null: nobody can tell, because the plan changed or cannot be read. */
  groupOutcomes: ReadonlyMap<string, readonly string[]> | null;
  maxTtlHours?: number;
  /** The recording of this proof, from the state folder, when its file is still what was recorded. */
  clipOf: (of: { proofKey: string; candidateSha: string; groupId: string | null }) => string | null;
}
export interface GoalBoardProjection {
  cards: BoardCard[];
  cancelled: number;
  /** Merged before the window of `days`. */
  olderMerged: number;
}

// --- What may be on a card ----------------------------------------------------------------------------------------------------

const ID_RE = /^[A-Za-z0-9][\w.-]{0,99}$/;
const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const UNREADABLE_ID = "unreadable-id";
const safeId = (id: string): string => (ID_RE.test(id) ? id : UNREADABLE_ID);
const safeSha = (sha: string | null | undefined): string | null => (sha && SHA_RE.test(sha) ? sha : null);
const safeTime = (at: string): string => (Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : "");

/** Only https, and nothing in it that could be a login. */
function safePrUrl(raw: string | null | undefined): string | null {
  try {
    const url = new URL(raw ?? "");
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && /^\/[\w./~-]{1,300}$/.test(url.pathname) ? url.href : null;
  } catch {
    return null;
  }
}
const prRefOf = (id: string | null | undefined, url: string | null | undefined): BoardCard["prRef"] => (id && /^#?\d{1,12}$/.test(id) ? { id: id.replace(/^#/, ""), url: safePrUrl(url) } : null);

/** A command as it stands there, or null when one of its words is not surely an id. */
function commandOf(step: NextStep | undefined): string | null {
  if (!step) return null;
  const isPlain = (step.groupId === undefined || ID_RE.test(step.groupId) || /^__repair_[\w.-]{1,100}__$/.test(step.groupId)) && (step.gate === undefined || /^(?:gate_[a-z0-9_]{1,40}|outcome:[A-Za-z0-9][\w.-]{0,99})$/.test(step.gate));
  return isPlain ? `${step.command}${safeSha(step.sha) ? ` --expect-sha ${step.sha}` : ""}` : null;
}

/** An error of SQLite can have a path in it, so only what kind of error it is gets on the board. */
function whyUnreadable(error: string | undefined): string {
  if (/newer version/.test(error ?? "")) return "its database was written by a newer version of sdd";
  if (/-shm|-wal/.test(error ?? "")) return "its database has changes that only the next resume can take over";
  if (/stable read-only snapshot|locked|busy/i.test(error ?? "")) return "its database is being written to, so look again";
  return "its database cannot be read";
}

const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`;

// --- One goal -----------------------------------------------------------------------------------------------------------------

const noProof = (sha: string | null = null, total = 0, browserTotal = 0): BoardProof => ({ passed: 0, total, sha, browserTotal, clipsVerified: 0, clipRefs: [], pass2Disagreed: false });

interface Proven {
  proof: BoardProof;
  risks: string[];
}
/** What is proven of these outcomes on exactly this tree. Only on that one: a proof of other files says nothing about these. */
function proofOf(facts: GoalBoardFacts, snapshot: GoalStoreSnapshot, outcomeIds: readonly string[] | null, at: { treeSha: string | null | undefined; sha: string | null | undefined; groupId: string | null }): Proven {
  const { run, proofs } = snapshot;
  const kinds = new Map(facts.outcomes.map(({ id, kind }) => [id, kind]));
  const sha = safeSha(at.sha);
  const ids = outcomeIds ?? [];
  const browser = ids.filter((id) => kinds.get(id) === "qa_browser");
  const proof = noProof(sha, ids.length, browser.length);
  if (!at.treeSha) return { proof, risks: [] };

  const newest = new Map<string, (typeof proofs)[number]>();
  for (const p of [...proofs].sort((a, b) => a.verifiedAt.localeCompare(b.verifiedAt))) {
    if (p.treeSha === at.treeSha && p.verificationPlanSha === run?.verificationPlanSha && ids.includes(p.outcomeId)) newest.set(p.outcomeId, p);
  }
  const verdicts = { FAIL: 0, INCONCLUSIVE: 0 };
  let disagreed = 0;
  for (const p of newest.values()) {
    if (p.verdict === "PASS") proof.passed++;
    else verdicts[p.verdict]++;
    const evidence = p.details.evidence as { pass2Disagreed?: unknown } | undefined;
    if (evidence?.pass2Disagreed === true) disagreed++;
    const clip = p.verdict === "PASS" && sha && browser.includes(p.outcomeId) ? facts.clipOf({ proofKey: p.proofKey, candidateSha: sha, groupId: at.groupId }) : null;
    if (clip) proof.clipRefs.push(clip);
  }
  proof.clipsVerified = proof.clipRefs.length;
  proof.pass2Disagreed = disagreed > 0;
  const missing = ids.length - newest.size;
  const withoutClip = browser.length - proof.clipsVerified;
  return {
    proof,
    risks: [
      ...(verdicts.FAIL > 0 ? [`${count(verdicts.FAIL, "outcome")} failed`] : []),
      ...(verdicts.INCONCLUSIVE > 0 ? [`${count(verdicts.INCONCLUSIVE, "outcome")} without a clear verdict`] : []),
      ...(missing > 0 ? [`${count(missing, "outcome")} not proven on this candidate`] : []),
      ...(disagreed > 0 ? [`Pass 2 disagreed on ${count(disagreed, "outcome")}: it ended in another way while it was recorded`] : []),
      ...(withoutClip > 0 ? [`no UI clip for ${withoutClip} of ${count(browser.length, "browser outcome")}`] : []),
    ],
  };
}

const problemRisk = (code: string | null | undefined): string[] => (!code ? [] : [`problem: ${isProblemCode(code) || (GROUP_DELIVERY_PROBLEMS as readonly string[]).includes(code) ? code : "unknown"}`]);

/** It goes on by itself, once somebody resumes the goal. */
const APPROVED_BADGE = "approved, goes on with the next resume";
const APPROVAL_IS_OVER = "its approval is over, so somebody has to approve it again";
/** A repair is a group of its own in the database, and here it is its group. */
const ownerOf = (groupId: string | undefined): string | undefined => (groupId === undefined ? undefined : (/^__repair_(.+)_\d+__$/.exec(groupId)?.[1] ?? groupId));

/** What is under way has no proof yet, and that is no risk. */
const risksFor = (column: BoardColumn, risks: string[]): string[] => (column === "planned" || column === "building" ? [] : risks);

function goalColumn(run: GoalRunRecord): BoardColumn | "hidden" {
  const byStatus: BoardColumn | "hidden" | undefined = COLUMN_OF_GOAL[run.status];
  if (byStatus === "hidden") return "hidden";
  if (run.status === "DELIVERED" || run.deliveryPhase === "delivered") return "merged";
  // Also after the merge: who has to decide something comes first
  if (byStatus === undefined || (byStatus === "needs_you" && !["VERIFIED", "HANDED_OFF", "PR_OPEN"].includes(run.status))) return "needs_you";
  return COLUMN_OF_DELIVERY[run.deliveryPhase ?? "none"] ?? byStatus;
}

const QUESTION_WITHOUT_GATE: Partial<Record<GoalStatus, string>> = {
  HANDED_OFF: "Merge the branch of the goal?",
  PR_OPEN: "Merge the pull request? Then resume.",
  PAUSED: "Go on?",
  BUDGET_EXCEEDED: "Spend more on it?",
  PAUSED_VENDOR_LIMIT: "Go on, once the limit is over?",
  ENVIRONMENT_FAILURE: "Go on, once it is put right?",
  UNKNOWN_EFFECT: "Did the paid call end? See the dossier.",
};

function goalCard(facts: GoalBoardFacts, snapshot: GoalStoreSnapshot, run: GoalRunRecord, column: BoardColumn, steps: NextStep[], now: Date): BoardCard {
  const goalId = safeId(facts.goalId);
  const isMerged = Boolean(run.postMergeTreeSha);
  const { proof, risks } = proofOf(facts, snapshot, facts.outcomes.map((o) => o.id), { treeSha: run.postMergeTreeSha ?? run.candidateTreeSha, sha: isMerged ? run.mergedSha : run.candidateSha, groupId: null });
  const approval = run.status === "VERIFIED" ? handoffApprovalState(snapshot, null, now, facts.maxTtlHours) : "none";
  const ofGoal = steps.filter((step) => (step.groupId === undefined || step.gate === "gate_group_oversize") && !(step.gate && approval === "current"));
  const step = column === "needs_you" ? (ofGoal.find((s) => s.gate) ?? ofGoal[0]) : undefined;
  const isKnown = Object.hasOwn(COLUMN_OF_GOAL, run.status);
  const more = ofGoal.filter((s) => s.gate).length - 1;
  return {
    id: goalId, goalId, groupId: null, column, status: isKnown ? run.status : "UNKNOWN", badge: isKnown ? GOAL_BADGES[run.status] : "unknown status", proof,
    risks: [...problemRisk(run.problemCode), ...(approval === "expired" ? [APPROVAL_IS_OVER] : []), ...risksFor(column, risks), ...(column === "needs_you" && more > 0 ? [`${count(more, "more approval")} after this one`] : [])],
    question: column === "needs_you" ? (approval === "current" ? "It is approved. Go on?" : (step?.question ?? QUESTION_WITHOUT_GATE[run.status] ?? "What should happen next?")) : null,
    // A merge is done where the branch is, so there is no command for it
    yesCommand: column !== "needs_you" || run.status === "HANDED_OFF" ? null : run.status === "PR_OPEN" ? `sdd goal resume ${goalId}` : (commandOf(step) ?? `sdd goal dossier ${goalId}`),
    prRef: prRefOf(run.prId, run.prUrl), updatedAt: safeTime(run.updatedAt),
  };
}

function groupCard(facts: GoalBoardFacts, snapshot: GoalStoreSnapshot, run: GoalRunRecord, g: GoalGroupRecord, groups: GoalGroupRecord[], steps: NextStep[], now: Date): BoardCard {
  const phase = g.deliveryPhase ?? "none";
  const ofGroup = steps.filter((s) => ownerOf(s.groupId) === g.groupId);
  const step = ofGroup.find((s) => s.gate) ?? ofGroup[0];
  const code = phase === "merged" ? null : g.deliveryProblemCode;
  const approval = (phase === "verified_ready" || phase === "publishing") && !code ? handoffApprovalState(snapshot, g, now, facts.maxTtlHours) : "none";
  const hasExpired = approval === "expired";
  const parent = g.stackParentGroupId ? groups.find((other) => other.groupId === g.stackParentGroupId) : undefined;
  const waitsForParent = parent !== undefined && parent.deliveryPhase !== "merged";

  const column = ((): BoardColumn => {
    if (phase === "merged") return "merged";
    if (code === "OUTCOME_REPAIR") return "building";
    if (code === "PARENT_REOPENED") return "proving";
    if (code || g.status === "failed") return "needs_you";
    const byPhase: BoardColumn | "decision" | null | undefined = COLUMN_OF_GROUP_DELIVERY[phase];
    if (byPhase === "decision") return step ? "needs_you" : "proving";
    // A sign-off, its size, or a pull request whose approval was over before it was opened. Else it is being opened now
    if (step?.gate && (phase !== "publishing" || hasExpired)) return "needs_you";
    if (phase === "pr_open" && waitsForParent) return "proving";
    return byPhase ?? COLUMN_OF_GROUP[g.status] ?? "needs_you";
  })();

  const assigned = facts.groupOutcomes?.get(g.groupId) ?? null;
  const { proof, risks } = proofOf(facts, snapshot, assigned, { treeSha: g.candidateTreeSha, sha: g.candidateSha, groupId: g.groupId });
  const goalId = safeId(facts.goalId);
  const groupId = safeId(g.groupId);
  const isOpenPr = column === "needs_you" && phase === "pr_open" && !code;
  return {
    id: `${goalId}/${groupId}`, goalId, groupId, column,
    status: phase !== "none" ? (Object.hasOwn(GROUP_BADGES, phase) ? phase : "unknown") : Object.hasOwn(GROUP_STATUS_BADGES, g.status) ? g.status : "unknown",
    badge: approval === "current" && isHaltedGoal(run.status) ? APPROVED_BADGE : phase === "pr_open" && waitsForParent ? "pull request waits for the group before it" : phase === "none" ? (GROUP_STATUS_BADGES[g.status] ?? "unknown status") : (GROUP_BADGES[phase] ?? "unknown status"),
    proof,
    risks: [
      ...problemRisk(code),
      ...(hasExpired ? [APPROVAL_IS_OVER] : []),
      ...(assigned ? [] : ["nobody can tell which outcomes it has: the plan changed or cannot be read"]),
      ...risksFor(column, risks),
    ],
    question: column !== "needs_you" ? null : isOpenPr ? "Merge the pull request? Then resume." : (step?.question ?? "What should happen next?"),
    yesCommand: column !== "needs_you" ? null : isOpenPr ? `sdd goal resume ${goalId}` : (commandOf(step) ?? `sdd goal dossier ${goalId}`),
    prRef: prRefOf(g.prId, g.prUrl), updatedAt: safeTime(g.updatedAt),
  };
}

/** The cards of one goal. Pure: the same facts and the same time give the same cards. */
export function projectGoal(facts: GoalBoardFacts, opts: { now: Date; days?: number }): GoalBoardProjection {
  const { now, days = DEFAULT_BOARD_DAYS } = opts;
  const { read } = facts;
  const goalId = safeId(facts.goalId);
  const plain = (over: Partial<BoardCard>): GoalBoardProjection => ({
    cards: [{ id: goalId, goalId, groupId: null, column: "planned", status: "NOT_STARTED", badge: "not started", proof: noProof(), risks: [], question: null, yesCommand: null, prRef: null, updatedAt: "", ...over }], cancelled: 0, olderMerged: 0,
  });
  if (!read.ok && read.reason === "unreadable") {
    return plain({ column: "needs_you", status: "UNREADABLE", badge: "cannot be read", risks: [whyUnreadable(read.error)], question: "Why can its database not be read?", yesCommand: `sdd goal dossier ${goalId}` });
  }
  if (!read.ok || !read.run) return plain({});

  const { run } = read;
  const ofGoal = goalColumn(run);
  if (ofGoal === "hidden") return { cards: [], cancelled: 1, olderMerged: 0 };
  const steps = nextStepsOf(read, now, facts.maxTtlHours);
  const groups = currentGroups(read).filter((g) => !isRepairRow(g) && !isArtifactOnlyEngine(g.engine));
  // Until the first pull request the goal does not say that its groups are delivered one by one, and yet the first approval is about one of them
  const isByGroup = groups.length > 0 && (run.deliveryPhase === "groups_active" || (run.deliveryMode === "mode_a_prs" && (run.deliveryPhase ?? "none") === "none" && groups.some((g) => (g.deliveryPhase ?? "none") !== "none")));
  const cards = isByGroup ? groups.map((g) => groupCard(facts, read, run, g, groups, steps, now)) : [];
  const isAboutAGroup = cards.some((card) => card.column === "needs_you") || (!run.problemCode && cards.some((card) => card.badge === APPROVED_BADGE));
  const isAboutTheGoal = ofGoal === "needs_you" && (ALWAYS_ABOUT_THE_GOAL.has(run.status) || !Object.hasOwn(COLUMN_OF_GOAL, run.status) || !isAboutAGroup);
  if (!isByGroup || isAboutTheGoal) cards.unshift(goalCard(facts, read, run, ofGoal, steps, now));

  const since = now.getTime() - days * 86_400_000;
  const isOld = (card: BoardCard): boolean => card.column === "merged" && Date.parse(card.updatedAt) < since;
  return { cards: cards.filter((card) => !isOld(card)), cancelled: 0, olderMerged: cards.filter(isOld).length };
}

/** When the next approval of a goal ends, in milliseconds. Until then the time alone changes none of its cards. */
export function nextApprovalExpiry(snapshot: GoalStoreSnapshot, now: Date, maxTtlHours?: number): number {
  const ends = snapshot.approvals.map((a) => effectiveExpiryMs(a, maxTtlHours)).filter((ms): ms is number => ms !== null && Number.isFinite(ms) && ms > now.getTime());
  return Math.min(Infinity, ...ends);
}

// --- Reading the facts --------------------------------------------------------------------------------------------------------

/** From the manifest that was frozen at the first pull request, or else from plan.yaml as long as it is the plan of the run. */
function outcomesOfGroups(rootDir: string, run: GoalRunRecord): Map<string, string[]> | null {
  try {
    const manifest = deliveryManifestOf(run);
    if (manifest && manifest.planRevision === run.planRevision) return new Map(manifest.groups.map((g) => [g.id, g.outcomeIds]));
    const { spec, specSha, verificationPlanSha } = loadGoalBundle(rootDir, run.goalId);
    const loaded = verificationPlanSha ? loadExecutionPlan(rootDir, run.goalId, spec, specSha, verificationPlanSha) : null;
    return loaded && loaded.executionPlanSha === run.executionPlanSha ? new Map(loaded.plan.groups.map((g) => [g.id, g.outcome_ids])) : null;
  } catch {
    return null;
  }
}

/** Looks a recording up in the database, and then at its file. */
export function clipFinder(recordings: EvidenceRecordingRecord[], stateDir: string): GoalBoardFacts["clipOf"] {
  const found = new Map<string, string | null>();
  return (of) => {
    const key = passCaptureId(of.proofKey, of.candidateSha, of.groupId);
    const known = found.get(key);
    if (known !== undefined) return known;
    const clip = verifiedPassClip(recordings, path.join(stateDir, "evidence"), of);
    const ref = clip?.artifactPath ? path.relative(stateDir, clip.artifactPath).replaceAll("\\", "/") : null;
    found.set(key, ref && /^evidence\/[\w./-]{1,400}$/.test(ref) ? ref : null);
    return found.get(key)!;
  };
}

/** All that `projectGoal` needs of a goal whose database was read already. Makes no file. */
export function boardFactsOf({
  rootDir,
  projectId,
  goalId,
  read,
  repoStateDir,
}: {
  rootDir: string;
  projectId: string;
  goalId: string;
  read: GoalStoreRead;
  repoStateDir?: string;
}): GoalBoardFacts {
  if (!read.ok || !read.run) return { goalId, read, outcomes: [], groupOutcomes: null, clipOf: () => null };
  const goalStateDir = path.join(repoStateDir ?? locateRepoStateDirNoTemp(rootDir), "goals", sanitizeSegment(projectId), sanitizeSegment(goalId));
  return {
    goalId, read, outcomes: plannedOutcomes(read, rootDir), groupOutcomes: outcomesOfGroups(rootDir, read.run), maxTtlHours: approvalTtlOfGoal(rootDir, goalId),
    clipOf: clipFinder(read.evidenceRecordings, goalStateDir),
  };
}

export interface GoalBoard {
  generatedAt: string;
  days: number;
  goals: number;
  /** What needs somebody first, and in a column the longest wait first. */
  cards: BoardCard[];
  cancelled: number;
  olderMerged: number;
}

/** The board of all goals of a project. Takes no lock, makes no file, and opens no database for writing. */
export function buildGoalBoard({ rootDir, projectId, days = DEFAULT_BOARD_DAYS, now = new Date() }: { rootDir: string; projectId: string; days?: number; now?: Date }): GoalBoard {
  const goalIds = discoverGoalIdsReadonly(rootDir);
  const repoStateDir = locateRepoStateDirNoTemp(rootDir);
  const goals = goalIds.map((goalId) =>
    projectGoal(boardFactsOf({ rootDir, projectId, goalId, repoStateDir, read: readGoalStoreSnapshot(rootDir, projectId, goalId, { noTempCopy: true, repoStateDir }) }), { now, days }),
  );
  const order = ["needs_you", "proving", "building", "planned", "merged"] satisfies BoardColumn[];
  return {
    generatedAt: now.toISOString(), days, goals: goalIds.length,
    cards: goals.flatMap((goal) => goal.cards).sort((a, b) => order.indexOf(a.column) - order.indexOf(b.column) || a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id)),
    cancelled: goals.reduce((sum, goal) => sum + goal.cancelled, 0), olderMerged: goals.reduce((sum, goal) => sum + goal.olderMerged, 0),
  };
}

// --- As text ------------------------------------------------------------------------------------------------------------------

/** How every generated board begins, so that `--write` knows its own file. */
export const BOARD_MARKER = "<!-- GENERATED BY sdd goal board";
const HEADER = `${BOARD_MARKER} (read-only projection; SQLite + .sdd/ remain the source of truth) -->`;

const describeProof = ({ passed, total, sha, browserTotal, clipsVerified }: BoardProof): string =>
  [total > 0 ? `proven: ${passed} of ${total}` : "", browserTotal > 0 ? `clip: ${clipsVerified} of ${browserTotal}` : "", sha ? `candidate: \`${sha.slice(0, 12)}\`` : ""].filter(Boolean).join(", ");
const describePr = (pr: BoardCard["prRef"]): string => (!pr ? "" : pr.url ? `[PR #${pr.id}](${pr.url})` : `PR #${pr.id}`);

export function renderGoalBoard(board: GoalBoard): string {
  const inColumn = (column: BoardColumn) => board.cards.filter((card) => card.column === column);
  const waiting = inColumn("needs_you");
  const others = BOARD_COLUMNS.filter((column) => column !== "needs_you");
  return [
    HEADER,
    "# Goal board",
    "",
    `${board.generatedAt} — ${BOARD_COLUMNS.map((column) => `${BOARD_COLUMN_TITLES[column]}: ${inColumn(column).length}`).join(" | ")}`,
    "",
    `## ${BOARD_COLUMN_TITLES.needs_you} (${waiting.length})`,
    "",
    ...(waiting.length === 0 ? ["Nothing waits for you."] : []),
    ...waiting.flatMap((card) => [
      `### ${card.id}: ${card.badge}`,
      "",
      ...(card.question ? [`**${card.question}**`, ""] : []),
      ...[describeProof(card.proof), describePr(card.prRef)].filter(Boolean).map((line) => `- ${line}`),
      ...card.proof.clipRefs.map((clip) => `- recording: \`${clip}\``),
      ...card.risks.map((risk) => `- risk: ${risk}`),
      ...(card.yesCommand ? [`- yes: \`${card.yesCommand}\``] : []),
      "",
    ]),
    ...others.flatMap((column) => {
      const cards = inColumn(column);
      return ["", `## ${BOARD_COLUMN_TITLES[column]} (${cards.length})`, "", ...(cards.length === 0 ? ["None."] : cards.map((card) => `- ${[`${card.id}: ${card.badge}`, describeProof(card.proof), describePr(card.prRef), ...card.risks.map((risk) => `risk: ${risk}`)].filter(Boolean).join("; ")}`))];
    }),
    "",
    `Merged: of the last ${board.days} day(s)${board.olderMerged > 0 ? `, ${board.olderMerged} older not shown` : ""}. Cancelled: ${board.cancelled}, not shown.`,
  ].join("\n").replace(/\n{3,}/g, "\n\n");
}

/** `--write`: for a person, so no agent of the Factory may do it, and no file of somebody else is replaced. */
export const writeGoalBoard = (rootDir: string, relPath: string, board: GoalBoard, env?: Record<string, string | undefined>): string =>
  writeConfinedFileAtomic({ rootDir, relPath, content: `${renderGoalBoard(board)}\n`, label: "--write", forbidAgent: true, ownMarker: BOARD_MARKER, env });
