import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { locateRepoStateDir } from "../factory/concurrency.ts";
import { isProblemCode, RunError, type ProblemCode } from "../factory/problems.ts";
import { isValidHumanActor } from "../guardrails.ts";
import { getProcessStartTime, isProcessAliveWithIdentity, isProcessGroupAlive } from "../process-identity.ts";
import { canonicalJson, isApprovalTtl, MAX_APPROVAL_TTL_HOURS, sha256Text } from "./spec.ts";
import { GOAL_FRICTION_EVENT_KINDS, GOAL_FRICTION_METADATA, PREVENTABLE_AT, ROOT_CAUSE_CATEGORIES } from "./types.ts";
import type {
  EffectClass,
  EffectRecord,
  EffectStatus,
  EvidenceRecordingRecord,
  FindingAttribution,
  GoalActiveRepair,
  GoalApprovalRecord,
  GoalDeliveryHistoryRecord,
  GoalDeliveryManifest,
  GoalDeliveryMode,
  GoalDeliveryPhase,
  GoalFrictionEventKind,
  GoalFrictionEventRecord,
  GoalFrictionMetadata,
  GoalGroupDeliveryFields,
  GoalGroupDeliveryPhase,
  GoalGroupEngine,
  GoalGroupRecord,
  GoalGroupStatus,
  GoalIntegrationIntent,
  GoalObserverEventRecord,
  GoalPendingCombination,
  GoalRefreshIntent,
  GoalRunRecord,
  GoalStatus,
  GoalSteeringNoteRecord,
  GroupMergeEvidence,
  GroupPublicationIntent,
  GroupRefreshIntent,
  GroupRetargetIntent,
  OutcomeProofRecord,
  OwnerLockHandle,
  PendingEditRecord,
  PlanApprovalRecord,
  PostMergeEvidence,
  ProvisionalFindingRecord,
  SettledFindingRecord,
} from "./types.ts";

/** Kept in `PRAGMA user_version`. Version 10 is one column, but a program that does not know it would take an approval that has ended for a good one. */
export const GOAL_DB_VERSION = 10;
/** The group of everything a goal without an execution plan does. */
export const DEFAULT_GROUP_ID = "default";
export const PLAN_GATE_ID = "gate_plan";
/** In `pending_edits`, the checkpoint that the coordinator is about to commit on the branch of a group. No task has this id. */
export const CHECKPOINT_TASK = "__checkpoint__";

/** The columns of a group's delivery in Mode A, by field. Each is only written when a caller names its field. */
const GROUP_DELIVERY_COLUMNS: Record<keyof GoalGroupDeliveryFields, { column: string; type: string }> = {
  deliveryPhase: { column: "delivery_phase", type: "TEXT NOT NULL DEFAULT 'none'" },
  deliveryAttempt: { column: "delivery_attempt", type: "INTEGER NOT NULL DEFAULT 0" },
  deliveryBranchName: { column: "delivery_branch_name", type: "TEXT" },
  deliveryWorktreeDir: { column: "delivery_worktree_dir", type: "TEXT" },
  candidateSha: { column: "candidate_sha", type: "TEXT" },
  candidateTreeSha: { column: "candidate_tree_sha", type: "TEXT" },
  verifiedBaseSha: { column: "verified_base_sha", type: "TEXT" },
  stackParentGroupId: { column: "stack_parent_group_id", type: "TEXT" },
  stackParentHeadSha: { column: "stack_parent_head_sha", type: "TEXT" },
  prId: { column: "pr_id", type: "TEXT" },
  prUrl: { column: "pr_url", type: "TEXT" },
  prHeadSha: { column: "pr_head_sha", type: "TEXT" },
  prBaseBranch: { column: "pr_base_branch", type: "TEXT" },
  prBaseSha: { column: "pr_base_sha", type: "TEXT" },
  mergedSha: { column: "merged_sha", type: "TEXT" },
  mergeEvidenceJson: { column: "merge_evidence_json", type: "TEXT" },
  supersededPrIdsJson: { column: "superseded_pr_ids_json", type: "TEXT" },
  publicationIntentJson: { column: "publication_intent_json", type: "TEXT" },
  refreshIntentJson: { column: "refresh_intent_json", type: "TEXT" },
  retargetIntentJson: { column: "retarget_intent_json", type: "TEXT" },
  baseRefreshesUsed: { column: "base_refreshes_used", type: "INTEGER NOT NULL DEFAULT 0" },
  deliveryProblemCode: { column: "delivery_problem_code", type: "TEXT" },
  deliveryProblemDetail: { column: "delivery_problem_detail", type: "TEXT" },
};
const GROUP_DELIVERY_FIELDS = Object.keys(GROUP_DELIVERY_COLUMNS) as Array<keyof GoalGroupDeliveryFields>;
const NO_DELIVERY: GoalGroupDeliveryFields = { ...Object.fromEntries(GROUP_DELIVERY_FIELDS.map((field) => [field, null])), deliveryPhase: "none", deliveryAttempt: 0, baseRefreshesUsed: 0 };
const VERSION_7_COLUMNS: Record<string, Record<string, string>> = {
  goal_groups: Object.fromEntries(Object.values(GROUP_DELIVERY_COLUMNS).map(({ column, type }) => [column, type])),
  goal_runs: { delivery_manifest_json: "TEXT", post_merge_evidence_json: "TEXT" },
  approvals: { group_id: "TEXT" },
};
const ATTRIBUTION_COLUMNS = { preventable_at: "TEXT", root_cause_fingerprint: "TEXT", root_cause_category: "TEXT" };
const VERSION_9_COLUMNS: Record<string, Record<string, string>> = { settled_findings: ATTRIBUTION_COLUMNS, provisional_findings: ATTRIBUTION_COLUMNS, goal_groups: { own_commits_json: "TEXT" } };
const VERSION_10_COLUMNS: Record<string, Record<string, string>> = { approvals: { expires_at: "TEXT" } };
const LATER_TABLES = ["goal_steering_notes", "goal_observer_events", "goal_friction_events", "evidence_recordings", "goal_delivery_history"];
/** The columns of the delivery fields that `fields` names, with their values. */
const deliveryColumnsIn = (fields: GoalGroupDeliveryFields): Array<{ column: string; value: string | number | null }> =>
  GROUP_DELIVERY_FIELDS.flatMap((field) => {
    const value = fields[field];
    return value === undefined ? [] : [{ column: GROUP_DELIVERY_COLUMNS[field].column, value }];
  });

const textOrNull = (value: unknown): string | null => (value ? String(value) : null);
const numberOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const roundUsd = (usd: number): number => Math.round(usd * 10_000) / 10_000;
const floorToCents = (usd: number): number => Math.floor(usd * 100 + 1e-6) / 100;
const ceilToCents = (usd: number): number => Math.ceil(usd * 100 - 1e-6) / 100;
/** What a tool that goes a little over its limit may be told of the money that is set aside, next to other calls. */
export const LANE_CAP_SHARE = 0.9;
/** How often another coordinator may get the owner lock in between before this one gives up. */
const OWNER_LOCK_TRIES = 5;

/** The same binding gives the same text, however the caller ordered it. */
function canonicalBinding(json: string | null | undefined): string | null {
  if (json === null || json === undefined) return null;
  try {
    return canonicalJson(JSON.parse(json));
  } catch {
    throw new RunError("settings", "The binding of an approval must be JSON.");
  }
}

/**
 * Reads what was written down before a step that a crash can interrupt. Something unreadable is an error and not "nothing
 * was started": the step would be done, and counted, a second time.
 */
function readIntent<T>(json: string | null | undefined, what: string, fields: { [K in keyof T]-?: (value: unknown) => boolean }): T | null {
  if (!json) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    // Reported below
  }
  const valid = typeof value === "object" && value !== null && Object.entries<(v: unknown) => boolean>(fields).every(([field, check]) => check((value as Record<string, unknown>)[field]));
  if (!valid) throw new RunError("environment", `The ${what} in the goal's database cannot be read: ${json.slice(0, 200)}`);
  return value as T;
}
const isText = (value: unknown): boolean => typeof value === "string";
const isTexts = (value: unknown): boolean => Array.isArray(value) && value.every(isText);
const isTextOrNull = (value: unknown): boolean => value === null || isText(value);
const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && Number(value) >= 0;
const isProvider = (value: unknown): boolean => value === "github" || value === "gitlab";
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export const refreshIntentToJson = (intent: GoalRefreshIntent): string => canonicalJson(intent);
export const refreshIntentOf = (run: Pick<GoalRunRecord, "refreshIntentJson">): GoalRefreshIntent | null =>
  readIntent<GoalRefreshIntent>(run.refreshIntentJson, "started base refresh", { oldHeadSha: isText, targetBaseSha: isText, expectedMergeTreeSha: isText, createdAt: isText });

export const integrationIntentToJson = (intent: GoalIntegrationIntent): string => canonicalJson(intent);
export const integrationIntentOf = (group: Pick<GoalGroupRecord, "integrationIntentJson">): GoalIntegrationIntent | null =>
  readIntent<GoalIntegrationIntent>(group.integrationIntentJson, "started integration of a group", {
    oldHeadSha: isText, groupHeadSha: isText, expectedTreeSha: isText, groupHash: (v) => v === undefined || isText(v), createdAt: isText,
  });

export const activeRepairToJson = (repair: GoalActiveRepair): string => canonicalJson(repair);
export const activeRepairOf = (run: Pick<GoalRunRecord, "activeRepairJson">): GoalActiveRepair | null =>
  readIntent<GoalActiveRepair>(run.activeRepairJson, "started repair", {
    repairOrdinal: (v) => Number.isSafeInteger(v) && Number(v) > 0,
    groupId: isText,
    initiativeId: isText,
    groupHash: isText,
    baseSha: isText,
    failureText: isText,
    allowedOutputPaths: (v) => Array.isArray(v) && v.every(isText),
    planRevision: (v) => v === undefined || (Number.isSafeInteger(v) && Number(v) > 0),
    executionPlanSha: (v) => v === undefined || v === null || (isText(v) && v !== ""),
    combinedGroupIds: (v) => v === undefined || (Array.isArray(v) && v.every(isText)),
    createdAt: isText,
  });

export const pendingCombinationToJson = (combination: GoalPendingCombination): string => canonicalJson(combination);
/** Null when no test is owed: nothing was written down, or the mark that `completeIntegratedGroup` leaves, which has no groups. */
export function pendingCombinationOf(run: Pick<GoalRunRecord, "pendingCombinationJson">): GoalPendingCombination | null {
  const combination = readIntent<GoalPendingCombination>(run.pendingCombinationJson, "untested combination of groups", {
    treeSha: isText, outputPaths: isTexts, groupIds: isTexts, passedTreeSha: (v) => v === undefined || v === null || isText(v), passedIsolationIdentity: (v) => v === undefined || isText(v),
    migratedNeedsCheck: (v) => v === undefined || typeof v === "boolean", updatedAt: isText,
  });
  return combination && combination.groupIds.length > 0 ? combination : null;
}

// --- Delivery in Mode A. As above, something unreadable is an error and not "there is nothing" ---

export const deliveryManifestToJson = (manifest: GoalDeliveryManifest): string => canonicalJson(manifest);
export const deliveryManifestOf = (run: Pick<GoalRunRecord, "deliveryManifestJson">): GoalDeliveryManifest | null =>
  readIntent<GoalDeliveryManifest>(run.deliveryManifestJson, "delivery manifest", {
    planRevision: isCount, specSha: isText, verificationPlanSha: isText, executionPlanSha: isText,
    deliveryMode: (v) => v === "local_handoff" || v === "mode_b_pr" || v === "mode_a_prs",
    provider: isProvider, repository: isText, remote: isText, baseBranch: isText, requiredGroupIds: isTexts, wholeGoalOutcomeIds: isTexts,
    groups: (v) => Array.isArray(v) && v.every((g) => isRecord(g) && isText(g.id) && isText(g.groupHash) && isTexts(g.outcomeIds) &&
      Array.isArray(g.dependsOn) && g.dependsOn.every((d) => isRecord(d) && isText(d.from) && isText(d.reason) && isText(d.ref))),
    frozenAt: isText,
  });

export const postMergeEvidenceToJson = (evidence: PostMergeEvidence): string => canonicalJson(evidence);
export const postMergeEvidenceOf = (run: Pick<GoalRunRecord, "postMergeEvidenceJson">): PostMergeEvidence | null =>
  readIntent<PostMergeEvidence>(run.postMergeEvidenceJson, "evidence of the merged goal", {
    mergedSha: isText, baseBranch: isText, remote: isText, groupMergeShas: (v) => isRecord(v) && Object.values(v).every(isText), verifiedAt: isText,
  });

export const groupMergeEvidenceToJson = (evidence: GroupMergeEvidence): string => canonicalJson(evidence);
export const groupMergeEvidenceOf = (group: Pick<GoalGroupRecord, "mergeEvidenceJson">): GroupMergeEvidence | null =>
  readIntent<GroupMergeEvidence>(group.mergeEvidenceJson, "evidence of a merged group", {
    prId: isText, prUrl: isText, provider: isProvider, repository: isText, targetBranch: isText, sourceBranch: isText, headSha: isText,
    mergeCommitSha: isTextOrNull, squashCommitSha: isTextOrNull, verifiedMergeSha: isText, observedAt: isText,
  });

export const groupPublicationIntentToJson = (intent: GroupPublicationIntent): string => canonicalJson(intent);
export const groupPublicationIntentOf = (group: Pick<GoalGroupRecord, "publicationIntentJson">): GroupPublicationIntent | null =>
  readIntent<GroupPublicationIntent>(group.publicationIntentJson, "started publication of a group", {
    attempt: isCount, deliveryBranchName: isText, candidateSha: isText, candidateTreeSha: isText, verifiedBaseSha: isText, targetBranch: isText,
    stackParentGroupId: isTextOrNull, stackParentHeadSha: isTextOrNull, draft: (v) => typeof v === "boolean", provider: isProvider,
    repository: isText, remote: isText, approvalId: isText, createdAt: isText,
  });

/** Not `refreshIntentOf`, which reads the base refresh of the whole goal. */
export const groupRefreshIntentToJson = (intent: GroupRefreshIntent): string => canonicalJson(intent);
export const groupRefreshIntentOf = (group: Pick<GoalGroupRecord, "refreshIntentJson">): GroupRefreshIntent | null =>
  readIntent<GroupRefreshIntent>(group.refreshIntentJson, "started base refresh of a group", {
    attempt: isCount, oldCandidateSha: isText, oldVerifiedBaseSha: isText, newBaseSha: isText, expectedTreeSha: isText, parentMergedSha: isTextOrNull, createdAt: isText,
  });

export const groupRetargetIntentToJson = (intent: GroupRetargetIntent): string => canonicalJson(intent);
export const groupRetargetIntentOf = (group: Pick<GoalGroupRecord, "retargetIntentJson">): GroupRetargetIntent | null =>
  readIntent<GroupRetargetIntent>(group.retargetIntentJson, "started retargeting of a group", {
    attempt: isCount, prId: isText, provider: isProvider, repository: isText, remote: isText, oldTargetBranch: isText, newTargetBranch: isText,
    oldHeadSha: isText, newHeadSha: isText, newBaseSha: isText, parentMergedSha: isTextOrNull, approvalId: isText,
    stage: (v) => v === "prepared" || v === "head_pushed" || v === "target_updated" || v === "confirmed", updatedAt: isText,
  });

export const supersededPrIdsToJson = (prIds: string[]): string => canonicalJson(prIds);
/** The pull requests a group or a run gave up. None when nothing was written down. */
export function supersededPrIdsOf(record: { supersededPrIdsJson?: string | null }): string[] {
  const json = record.supersededPrIdsJson;
  if (!json) return [];
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    // Reported below
  }
  if (Array.isArray(value) && value.every((id): id is string => typeof id === "string")) return value;
  throw new RunError("environment", `The superseded pull requests in the goal's database cannot be read: ${json.slice(0, 200)}`);
}

/** All that an approval to publish one group is about. When any of it changes, the approval no longer counts. */
export interface GroupPrApprovalBinding {
  goalId: string;
  runId: string;
  groupId: string;
  planRevision: number;
  groupHash: string;
  candidateSha: string;
  specSha: string;
  verificationPlanSha: string;
  executionPlanSha: string;
  verifiedBaseSha: string;
  provider: "github" | "gitlab";
  repository: string;
  targetBranch: string;
  remote: string;
  deliveryBranchName: string;
  deliveryAttempt: number;
  /** What the data reconciliation says, for a project with a `reconcile.yaml`. */
  dataReconcile?: string;
}

/** The `bindingJson` for recording and for checking the approval of one group. Other fields that the caller's object has are left out. */
export function buildGroupPrApprovalBinding(fields: GroupPrApprovalBinding): string {
  const {
    goalId, runId, groupId, planRevision, groupHash, candidateSha, specSha, verificationPlanSha, executionPlanSha,
    verifiedBaseSha, provider, repository, targetBranch, remote, deliveryBranchName, deliveryAttempt,
  } = fields;
  const binding: GroupPrApprovalBinding = {
    goalId, runId, groupId, planRevision, groupHash, candidateSha, specSha, verificationPlanSha, executionPlanSha,
    verifiedBaseSha, provider, repository, targetBranch, remote, deliveryBranchName, deliveryAttempt,
  };
  // canonicalJson leaves out what is undefined, so an approval would silently be about less
  const missing = Object.entries(binding).filter(([, value]) => value === undefined || value === null || value === "").map(([field]) => field);
  if (missing.length > 0) throw new RunError("settings", `The approval of a group needs ${missing.join(", ")}.`);
  return canonicalJson(fields.dataReconcile ? { ...binding, dataReconcile: fields.dataReconcile } : binding);
}

const CANONICAL_UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Parses ONLY canonical UTC ISO-8601 timestamps that round-trip identically. Anything else (empty, negative year, impossible calendar date) is NaN. */
function parseStrictUtcIso(value: string | null | undefined): number {
  if (typeof value !== "string" || !CANONICAL_UTC_ISO_RE.test(value)) return Number.NaN;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return Number.NaN;
  try {
    return new Date(ms).toISOString() === value ? ms : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

/** Effective expiry epoch ms (`null` when unlimited, `NaN` when malformed). Enforces both persisted `expiresAt` and optional `policy.approval_ttl_hours` ceiling against `approvedAt`. */
export function effectiveExpiryMs(
  a: Pick<GoalApprovalRecord, "expiresAt"> & Partial<Pick<GoalApprovalRecord, "approvedAt">>,
  maxTtlHours?: number,
): number | null {
  let limit: number | null = null;
  if (a.expiresAt !== null && a.expiresAt !== undefined) {
    const parsed = parseStrictUtcIso(a.expiresAt);
    if (!Number.isFinite(parsed)) return Number.NaN;
    limit = parsed;
  }
  if (maxTtlHours !== undefined) {
    if (!isApprovalTtl(maxTtlHours)) return Number.NaN;
    const approvedMs = parseStrictUtcIso(a.approvedAt);
    if (!Number.isFinite(approvedMs)) return Number.NaN;
    const ceiling = approvedMs + maxTtlHours * 3_600_000;
    limit = limit === null ? ceiling : Math.min(limit, ceiling);
  }
  return limit;
}

/** Whether an approval has ended. Any malformed non-null timestamp or policy ceiling violation counts as over. */
export const hasExpired = (
  a: Pick<GoalApprovalRecord, "expiresAt"> & Partial<Pick<GoalApprovalRecord, "approvedAt">>,
  now: Date,
  maxTtlHours?: number,
): boolean => {
  const limit = effectiveExpiryMs(a, maxTtlHours);
  if (limit === null) return false;
  return !Number.isFinite(limit) || !(now.getTime() < limit);
};

/** For the person who is asked to approve again. */
export const describeExpired = (a: GoalApprovalRecord, maxTtlHours?: number): string => {
  const limit = effectiveExpiryMs(a, maxTtlHours);
  const until = limit !== null && Number.isFinite(limit) ? new Date(limit).toISOString() : (a.expiresAt ?? "an unreadable expiry");
  return `The approval by ${a.actor} of ${a.approvedAt} counted until ${until}.`;
};

/** What identifies an approval. `hasCurrentApproval` says what each field means. */
export interface ApprovalQuery {
  goalId: string;
  runId: string;
  gateId: string;
  groupId?: string | null;
  candidateSha: string;
  planRevision: number;
  specSha: string;
  verificationPlanSha: string | null;
  executionPlanSha?: string | null;
  verifiedBaseSha?: string | null;
  bindingJson?: string | null;
  /** Optional `policy.approval_ttl_hours` ceiling enforced against `approvedAt` (also for migrated v9 rows with `expiresAt = null`). */
  maxTtlHours?: number;
}

/** `--expect-sha`: refuses an approval when the candidate is not the one that the person looked at any more. Call it before the approval is recorded, with the lock. */
export function assertExpectedCandidate(expectSha: string | undefined, candidateSha: string | null | undefined, what: string): void {
  if (expectSha === undefined || expectSha.toLowerCase() === candidateSha?.toLowerCase()) return;
  throw new RunError("settings", `Nothing was approved: ${what} is at ${candidateSha ?? "no candidate"} now, and not at ${expectSha}, which you looked at. Look at it again: sdd goal board`);
}

/** Null for the whole goal. An empty id is refused: it would turn an approval of one group into one of everything. */
function approvalGroup(groupId: string | null | undefined): string | null {
  if (groupId === undefined || groupId === null) return null;
  if (!groupId.trim()) throw new RunError("settings", "The group of an approval must not be empty.");
  return groupId;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
/** `digests` has the SHA-256 of each artifact by its `ref`. */
export const artifactDigestsToJson = (digests: Record<string, string>): string => canonicalJson(digests);
/** Null when nobody recorded them. Something unreadable is an error: without its digest a changed artifact looks unchanged. */
export function artifactDigestsOf(group: Pick<GoalGroupRecord, "artifactDigestsJson">): Record<string, string> | null {
  const json = group.artifactDigestsJson;
  if (!json) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    // Reported below
  }
  if (typeof value !== "object" || value === null || Array.isArray(value) || !Object.values(value).every((v) => typeof v === "string" && SHA256_RE.test(v))) {
    throw new RunError("environment", `The artifact digests in the goal's database cannot be read: ${json.slice(0, 200)}`);
  }
  return value as Record<string, string>;
}

/** The commits that were surely made for a `direct-fix` group. Of what cannot be read nothing is believed: then a commit counts as somebody else's. */
export const ownCommitsOf = ({ ownCommitsJson }: Pick<GoalGroupRecord, "ownCommitsJson">): string[] => jsonOr<string[]>(ownCommitsJson ?? "[]", [], isTexts);

/** A finding as an engine reports it. The store knows the goal and the initiative when they are left out. */
export interface SettledFindingInput extends FindingAttribution {
  summary: string;
  filePath?: string | null;
  goalId?: string;
  initiativeId?: string;
  /** Kept with a provisional finding only. */
  category?: string | null;
}

/** What a call that is about to start is written down with. */
export interface EffectIntent {
  effectId: string;
  runId: string;
  planRevision: number;
  groupId: string;
  /** Left out by goals without groups: all their money goes to the initiative of the run. */
  initiativeId?: string | null;
  stepId: string;
  attempt: number;
  inputDigest: string;
  effectClass: EffectClass;
  metadata?: Record<string, unknown>;
}

export interface EffectBudget {
  /** The limit of the whole run. Null: there is none. */
  limitUsd: number | null;
  /** How many groups are being built now, this one included. They share what is left. */
  activeLanes: number;
  /** With less the call does not start. */
  minUsd: number;
  wantUsd: number;
  /**
   * The part of what is set aside that the tool is told it may use, for a tool that notices its limit only after it went
   * over it (default: 1). It counts while several groups are being built or another call has money set aside.
   */
  capShare?: number;
  /** Other calls will start next to this one, although its group is the only one. Then `capShare` counts from the first of them on. */
  sharesRun?: boolean;
}

/**
 * `usd` is set aside, and `capUsd` is what the tool may be told. It is never more than `usd`.
 * `wait`: there is enough, but calls that run now may still need it. When one of them ends, ask again.
 * `exceeded`: there is not enough, whatever they leave over.
 */
export type EffectReservation =
  | { kind: "granted"; effectId: string; usd: number; capUsd: number }
  | { kind: "wait" | "exceeded"; settledUsd: number; pendingUsd: number };

export interface EvidenceReservationInput {
  runId: string;
  goalId: string;
  groupId?: string | null;
  clusterFingerprint: string;
  mode: string;
  pendingDir: string;
  /** The most that this recording may have in the end. */
  reserveBytes: number;
  /** Of the run, with those that are under way. */
  maxVideosPerRun: number;
  maxTotalBytes: number;
  /** For the recording of a check that passed: what all of these together may have, within the limits above. */
  passLimits?: { maxVideos: number; maxBytes: number };
  /** This process when left out. */
  pid?: number;
  processStartTime?: string | null;
}
export type EvidenceReservation = { allowed: true; recordingId: string } | { allowed: false; reason: "already_captured" | "video_count_quota" | "bytes_quota" | "pass_video_count_quota" | "pass_bytes_quota" };

/** Which provisional findings of a run. What is left out matches all. */
export interface ProvisionalFindingFilter {
  planRevision?: number;
  groupId?: string;
  initiativeId?: string;
}

export function sanitizeSegment(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "default";
}

/** Where the state of a goal is or would be. Makes nothing. */
export const locateGoalStateDir = (rootDir: string, projectId: string, goalId: string): string =>
  path.join(locateRepoStateDir(rootDir), "goals", sanitizeSegment(projectId), sanitizeSegment(goalId));

export function resolveGoalStateDir(rootDir: string, projectId: string, goalId: string): string {
  const dir = locateGoalStateDir(rootDir, projectId, goalId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function resolveGoalDbPath(rootDir: string, projectId: string, goalId: string): string {
  return path.join(resolveGoalStateDir(rootDir, projectId, goalId), "state.sqlite");
}

export { getProcessStartTime, isProcessAliveWithIdentity, isProcessGroupAlive };

interface OwnerLockPayload {
  ownerId: string;
  host: string;
  pid: number;
  processStartTime: string | null;
  acquiredAt: string;
  heartbeatAt: string;
}

// --- From a row to a record. Also of a database of an earlier version, which lacks later columns (`readonly-store.ts`) ---

/** Only what this version knows. */
const oneOf = <T extends string>(known: readonly T[], value: unknown): T | null => known.find((word) => word === value) ?? null;
const attributionOf = (row: Record<string, unknown>): Required<FindingAttribution> => ({
  preventableAt: oneOf(PREVENTABLE_AT, row.preventable_at),
  rootCauseFingerprint: textOrNull(row.root_cause_fingerprint),
  rootCauseCategory: oneOf(ROOT_CAUSE_CATEGORIES, row.root_cause_category),
});
function jsonOr<T>(json: unknown, otherwise: T, isValid: (value: unknown) => boolean): T {
  try {
    const value: unknown = JSON.parse(String(json));
    return isValid(value) ? (value as T) : otherwise;
  } catch {
    return otherwise;
  }
}

export function mapFrictionEventRow(row: Record<string, unknown>): GoalFrictionEventRecord {
  return {
    id: Number(row.id),
    runId: String(row.run_id),
    goalId: String(row.goal_id),
    groupId: textOrNull(row.group_id),
    eventKind: String(row.event_kind) as GoalFrictionEventKind,
    problemCode: textOrNull(row.problem_code),
    ...attributionOf(row),
    metadata: jsonOr<GoalFrictionMetadata>(row.metadata_json, {}, isRecord),
    createdAt: String(row.created_at),
  };
}

export function mapDeliveryHistoryRow(row: Record<string, unknown>): GoalDeliveryHistoryRecord {
  return {
    id: Number(row.id),
    runId: String(row.run_id),
    goalId: String(row.goal_id),
    planRevision: Number(row.plan_revision),
    deliveryMode: String(row.delivery_mode) as GoalDeliveryMode,
    finalStatus: String(row.final_status) as GoalDeliveryHistoryRecord["finalStatus"],
    candidateSha: textOrNull(row.candidate_sha),
    verifiedBaseSha: textOrNull(row.verified_base_sha),
    verificationPlanSha: textOrNull(row.verification_plan_sha),
    deliveredOutcomes: jsonOr<string[]>(row.delivered_outcomes_json, [], isTexts),
    deliveredOutcomeCount: Number(row.delivered_outcome_count),
    totalSpentUsd: Number(row.total_spent_usd),
    engineSpend: jsonOr<Record<string, number>>(row.engine_spend_json, {}, isRecord),
    repairsUsed: Number(row.repairs_used),
    recordedAt: String(row.recorded_at),
  };
}

export function mapEvidenceRecordingRow(row: Record<string, unknown>): EvidenceRecordingRecord {
  return {
    recordingId: String(row.recording_id),
    runId: String(row.run_id),
    goalId: String(row.goal_id),
    groupId: textOrNull(row.group_id),
    clusterFingerprint: String(row.cluster_fingerprint),
    mode: String(row.mode),
    status: String(row.status),
    pendingDir: textOrNull(row.pending_dir),
    artifactPath: textOrNull(row.artifact_path),
    reservedBytes: Number(row.reserved_bytes),
    artifactBytes: Number(row.artifact_bytes),
    sha256: textOrNull(row.sha256),
    pid: numberOrNull(row.pid),
    processStartTime: textOrNull(row.process_start_time),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapRunRow(row: Record<string, unknown>): GoalRunRecord {
  return {
    goalId: String(row.goal_id),
    runId: String(row.run_id),
    specSha: String(row.spec_sha),
    verificationPlanSha: row.verification_plan_sha ? String(row.verification_plan_sha) : null,
    planRevision: Number(row.plan_revision),
    baseBranch: String(row.base_branch),
    baseSha: String(row.base_sha),
    candidateSha: row.candidate_sha ? String(row.candidate_sha) : null,
    candidateTreeSha: row.candidate_tree_sha ? String(row.candidate_tree_sha) : null,
    verifiedBaseSha: row.verified_base_sha ? String(row.verified_base_sha) : null,
    initiativeId: String(row.initiative_id),
    worktreeDir: row.worktree_dir ? String(row.worktree_dir) : null,
    branchName: row.branch_name ? String(row.branch_name) : null,
    status: String(row.status) as GoalStatus,
    repairsUsed: Number(row.repairs_used),
    baseRefreshesUsed: Number(row.base_refreshes_used),
    spentUsd: Number(row.spent_usd),
    limitUsd: row.limit_usd !== null && row.limit_usd !== undefined ? Number(row.limit_usd) : null,
    problemCode: row.problem_code ? (String(row.problem_code) as ProblemCode) : null,
    problemDetail: row.problem_detail ? String(row.problem_detail) : null,
    executionPlanSha: textOrNull(row.execution_plan_sha),
    deliveryMode: String(row.delivery_mode ?? "local_handoff") as GoalDeliveryMode,
    deliveryPhase: String(row.delivery_phase ?? "none") as GoalDeliveryPhase,
    prProvider: textOrNull(row.pr_provider),
    prRepo: textOrNull(row.pr_repo),
    prId: textOrNull(row.pr_id),
    prUrl: textOrNull(row.pr_url),
    prHeadSha: textOrNull(row.pr_head_sha),
    mergedSha: textOrNull(row.merged_sha),
    explicitBudgetCapUsd: numberOrNull(row.explicit_budget_cap_usd),
    prRemote: textOrNull(row.pr_remote),
    refreshIntentJson: textOrNull(row.refresh_intent_json),
    activeRepairJson: textOrNull(row.active_repair_json),
    hasEverHadPlan: Number(row.has_ever_had_plan) === 1,
    postMergeTreeSha: textOrNull(row.post_merge_tree_sha),
    supersededPrIdsJson: textOrNull(row.superseded_pr_ids_json),
    maxParallelGroups: numberOrNull(row.max_parallel_groups),
    pendingCombinationJson: textOrNull(row.pending_combination_json),
    deliveryManifestJson: textOrNull(row.delivery_manifest_json),
    postMergeEvidenceJson: textOrNull(row.post_merge_evidence_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapEffectRow(row: Record<string, unknown>): EffectRecord {
  let metadata: Record<string, unknown> = {};
  try {
    metadata = JSON.parse(String(row.metadata_json ?? "{}")) as Record<string, unknown>;
  } catch {
    metadata = {};
  }
  return {
    effectId: String(row.effect_id),
    runId: String(row.run_id),
    planRevision: Number(row.plan_revision),
    groupId: String(row.group_id),
    initiativeId: textOrNull(row.initiative_id),
    stepId: String(row.step_id),
    attempt: Number(row.attempt),
    inputDigest: String(row.input_digest),
    effectClass: String(row.effect_class) as EffectClass,
    status: String(row.status) as EffectStatus,
    pid: row.pid !== null && row.pid !== undefined ? Number(row.pid) : null,
    processStartTime: row.process_start_time ? String(row.process_start_time) : null,
    reservedUsd: Number(row.reserved_usd),
    providerCapUsd: numberOrNull(row.provider_cap_usd),
    settledUsd: Number(row.settled_usd),
    metadata,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapProofRow(row: Record<string, unknown>): OutcomeProofRecord {
  let details: Record<string, unknown> = {};
  try {
    details = JSON.parse(String(row.details_json ?? "{}")) as Record<string, unknown>;
  } catch {
    details = {};
  }
  return {
    proofKey: String(row.proof_key),
    outcomeId: String(row.outcome_id),
    candidateSha: String(row.candidate_sha),
    treeSha: String(row.tree_sha),
    checkerBlobsSha: String(row.checker_blobs_sha),
    verificationPlanSha: String(row.verification_plan_sha),
    allowlistedEnvDigest: String(row.allowlisted_env_digest),
    verdict: String(row.verdict) as OutcomeProofRecord["verdict"],
    testsExecuted: Number(row.tests_executed),
    testsPassed: Number(row.tests_passed),
    testsFailed: Number(row.tests_failed),
    testsSkipped: Number(row.tests_skipped),
    metricValue: row.metric_value !== null && row.metric_value !== undefined ? Number(row.metric_value) : null,
    reusedFromCache: Number(row.reused_from_cache) === 1,
    summary: String(row.summary),
    details,
    verifiedAt: String(row.verified_at),
  };
}

export function mapApprovalRow(row: Record<string, unknown>): GoalApprovalRecord {
  return {
    id: Number(row.id),
    goalId: String(row.goal_id),
    runId: String(row.run_id),
    gateId: String(row.gate_id),
    groupId: textOrNull(row.group_id),
    actor: String(row.actor),
    candidateSha: String(row.candidate_sha),
    planRevision: Number(row.plan_revision),
    specSha: String(row.spec_sha),
    verificationPlanSha: textOrNull(row.verification_plan_sha),
    executionPlanSha: textOrNull(row.execution_plan_sha),
    verifiedBaseSha: textOrNull(row.verified_base_sha),
    bindingJson: textOrNull(row.binding_json),
    notes: textOrNull(row.notes),
    approvedAt: String(row.approved_at),
    expiresAt: row.expires_at === null || row.expires_at === undefined ? null : String(row.expires_at),
  };
}

export function mapGroupRow(row: Record<string, unknown>): GoalGroupRecord {
  return {
    runId: String(row.run_id),
    planRevision: Number(row.plan_revision),
    groupId: String(row.group_id),
    groupHash: String(row.group_hash),
    engine: String(row.engine) as GoalGroupEngine,
    initiativeId: String(row.initiative_id),
    status: String(row.status) as GoalGroupStatus,
    baseSha: textOrNull(row.base_sha),
    headSha: textOrNull(row.head_sha),
    treeSha: textOrNull(row.tree_sha),
    repairsUsed: Number(row.repairs_used),
    artifactDigestsJson: textOrNull(row.artifact_digests_json),
    worktreeDir: textOrNull(row.worktree_dir),
    branchName: textOrNull(row.branch_name),
    integratedSha: textOrNull(row.integrated_sha),
    integrationIntentJson: textOrNull(row.integration_intent_json),
    ownCommitsJson: textOrNull(row.own_commits_json),
    deliveryPhase: String(row.delivery_phase ?? "none") as GoalGroupDeliveryPhase,
    deliveryAttempt: Number(row.delivery_attempt ?? 0),
    deliveryBranchName: textOrNull(row.delivery_branch_name),
    deliveryWorktreeDir: textOrNull(row.delivery_worktree_dir),
    candidateSha: textOrNull(row.candidate_sha),
    candidateTreeSha: textOrNull(row.candidate_tree_sha),
    verifiedBaseSha: textOrNull(row.verified_base_sha),
    stackParentGroupId: textOrNull(row.stack_parent_group_id),
    stackParentHeadSha: textOrNull(row.stack_parent_head_sha),
    prId: textOrNull(row.pr_id),
    prUrl: textOrNull(row.pr_url),
    prHeadSha: textOrNull(row.pr_head_sha),
    prBaseBranch: textOrNull(row.pr_base_branch),
    prBaseSha: textOrNull(row.pr_base_sha),
    mergedSha: textOrNull(row.merged_sha),
    mergeEvidenceJson: textOrNull(row.merge_evidence_json),
    supersededPrIdsJson: textOrNull(row.superseded_pr_ids_json),
    publicationIntentJson: textOrNull(row.publication_intent_json),
    refreshIntentJson: textOrNull(row.refresh_intent_json),
    retargetIntentJson: textOrNull(row.retarget_intent_json),
    baseRefreshesUsed: Number(row.base_refreshes_used ?? 0),
    deliveryProblemCode: textOrNull(row.delivery_problem_code),
    deliveryProblemDetail: textOrNull(row.delivery_problem_detail),
    updatedAt: String(row.updated_at),
  };
}

export function mapPlanApprovalRow(row: Record<string, unknown>): PlanApprovalRecord {
  return {
    id: Number(row.id),
    goalId: String(row.goal_id),
    runId: String(row.run_id),
    gateId: String(row.gate_id),
    planRevision: Number(row.plan_revision),
    specSha: String(row.spec_sha),
    verificationPlanSha: textOrNull(row.verification_plan_sha),
    executionPlanSha: String(row.execution_plan_sha),
    baseSha: textOrNull(row.base_sha),
    verificationPlanJson: textOrNull(row.verification_plan_json),
    bindingJson: textOrNull(row.binding_json),
    actor: String(row.actor),
    notes: textOrNull(row.notes),
    approvedAt: String(row.approved_at),
  };
}

export function mapSettledFindingRow(row: Record<string, unknown>): SettledFindingRecord {
  return {
    id: Number(row.id),
    runId: String(row.run_id),
    goalId: String(row.goal_id),
    groupId: String(row.group_id),
    initiativeId: String(row.initiative_id),
    summary: String(row.summary),
    filePath: textOrNull(row.file_path),
    integratedSha: textOrNull(row.integrated_sha),
    ...attributionOf(row),
    createdAt: String(row.created_at),
  };
}

export function mapProvisionalFindingRow(row: Record<string, unknown>): ProvisionalFindingRecord {
  return {
    runId: String(row.run_id),
    planRevision: Number(row.plan_revision),
    groupId: String(row.group_id),
    initiativeId: String(row.initiative_id),
    filePath: textOrNull(row.file_path),
    category: textOrNull(row.category),
    summary: String(row.summary),
    fingerprint: String(row.fingerprint),
    ...attributionOf(row),
    createdAt: String(row.created_at),
  };
}

export function mapSteeringNoteRow(row: Record<string, unknown>): GoalSteeringNoteRecord {
  return {
    id: Number(row.id),
    goalId: String(row.goal_id),
    runId: String(row.run_id),
    groupId: textOrNull(row.group_id),
    actor: String(row.actor),
    note: String(row.note),
    createdAt: String(row.created_at),
    consumedAt: textOrNull(row.consumed_at),
    consumedByGroup: textOrNull(row.consumed_by_group),
  };
}

export function mapObserverEventRow(row: Record<string, unknown>): GoalObserverEventRecord {
  return {
    id: Number(row.id),
    goalId: String(row.goal_id),
    runId: String(row.run_id),
    planRevision: Number(row.plan_revision),
    groupId: String(row.group_id),
    mode: String(row.mode) as GoalObserverEventRecord["mode"],
    action: String(row.action) as GoalObserverEventRecord["action"],
    reason: String(row.reason),
    hint: textOrNull(row.hint),
    suggestedPlanAdjustment: textOrNull(row.suggested_plan_adjustment),
    invokedLlm: Number(row.invoked_llm) === 1,
    createdAt: String(row.created_at),
  };
}

export class GoalStore {
  private readonly db: Database;
  readonly dbPath: string;
  readonly stateDir: string;

  constructor(
    rootDir: string,
    projectId: string,
    goalId: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.stateDir = resolveGoalStateDir(rootDir, projectId, goalId);
    this.dbPath = path.join(this.stateDir, "state.sqlite");
    this.db = new Database(this.dbPath, { create: true });
    try {
      // First, because switching to WAL needs a lock too, and without a timeout it fails at once when another process has it
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.migrate();
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  private schemaVersion(): number {
    return (this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  }

  private columnsOf(table: string): Set<string> {
    return new Set((this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
  }

  /** Brings the database to `GOAL_DB_VERSION`, all of it or nothing. Databases from Phase 1 have the tables and version 0. */
  private migrate(): void {
    // Reading a goal that is up to date must not wait for the process that works on it.
    // Version 6 got its last columns while it was still being developed, so the number alone does not say that they are there
    const hasAll =
      this.schemaVersion() === GOAL_DB_VERSION && this.columnsOf("goal_runs").has("pending_combination_json") &&
      this.columnsOf("settled_findings").has("integrated_sha") && this.columnsOf("effects").has("provider_cap_usd") &&
      [VERSION_7_COLUMNS, VERSION_9_COLUMNS, VERSION_10_COLUMNS].flatMap((columns) => Object.entries(columns)).every(([table, columns]) => {
        const present = this.columnsOf(table);
        return Object.keys(columns).every((column) => present.has(column));
      }) &&
      LATER_TABLES.every((table) => this.columnsOf(table).size > 0);
    if (hasAll && this.runsWithoutCombination().length === 0) return;
    this.db
      .transaction(() => {
        const from = this.schemaVersion(); // Another process may have done it while this one waited for the lock
        if (from > GOAL_DB_VERSION) {
          throw new RunError("settings", `${this.dbPath} was written by a newer version of sdd (schema ${from}, this one knows ${GOAL_DB_VERSION}). Update sdd first.`);
        }
        if (from < 1) this.createBaselineTables();
        if (from < 2) this.upgradeToVersion2();
        if (from < 3) this.upgradeToVersion3();
        if (from < 4) this.upgradeToVersion4();
        if (from < 5) this.addColumns("plan_approvals", { binding_json: "TEXT" });
        this.upgradeToVersion6();
        this.upgradeToVersion7();
        this.upgradeToVersion8();
        this.upgradeToVersion9();
        for (const [table, columns] of Object.entries(VERSION_10_COLUMNS)) this.addColumns(table, columns);
        this.db.exec(`PRAGMA user_version = ${GOAL_DB_VERSION};`);
      })
      .immediate();
  }

  private addColumns(table: string, columns: Record<string, string>): void {
    const present = this.columnsOf(table);
    for (const [name, type] of Object.entries(columns)) {
      if (!present.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type};`);
    }
  }

  private upgradeToVersion9(): void {
    for (const [table, columns] of Object.entries(VERSION_9_COLUMNS)) this.addColumns(table, columns);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS goal_friction_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        goal_id TEXT NOT NULL,
        group_id TEXT,
        event_kind TEXT NOT NULL,
        problem_code TEXT,
        root_cause_fingerprint TEXT,
        root_cause_category TEXT,
        preventable_at TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_friction_goal_kind ON goal_friction_events(goal_id, event_kind, created_at);
      CREATE TABLE IF NOT EXISTS evidence_recordings (
        recording_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        goal_id TEXT NOT NULL,
        group_id TEXT,
        cluster_fingerprint TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        pending_dir TEXT,
        artifact_path TEXT,
        reserved_bytes INTEGER NOT NULL DEFAULT 0,
        artifact_bytes INTEGER NOT NULL DEFAULT 0,
        sha256 TEXT,
        pid INTEGER,
        process_start_time TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_evidence_active_cluster
        ON evidence_recordings(run_id, cluster_fingerprint)
        WHERE status IN ('recording', 'promoted');
      CREATE TABLE IF NOT EXISTS goal_delivery_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        goal_id TEXT NOT NULL,
        plan_revision INTEGER NOT NULL,
        delivery_mode TEXT NOT NULL,
        final_status TEXT NOT NULL,
        candidate_sha TEXT,
        verified_base_sha TEXT,
        verification_plan_sha TEXT,
        delivered_outcomes_json TEXT NOT NULL DEFAULT '[]',
        delivered_outcome_count INTEGER NOT NULL DEFAULT 0,
        total_spent_usd REAL NOT NULL DEFAULT 0,
        engine_spend_json TEXT NOT NULL DEFAULT '{}',
        repairs_used INTEGER NOT NULL DEFAULT 0,
        recorded_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_history_run_status
        ON goal_delivery_history(run_id, final_status, COALESCE(candidate_sha, ''));
    `);
  }

  private upgradeToVersion8(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS goal_steering_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        goal_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        group_id TEXT,
        actor TEXT NOT NULL,
        note TEXT NOT NULL,
        created_at TEXT NOT NULL,
        consumed_at TEXT,
        consumed_by_group TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_steering_run ON goal_steering_notes(run_id, consumed_at, group_id);
      CREATE TABLE IF NOT EXISTS goal_observer_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        goal_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        plan_revision INTEGER NOT NULL,
        group_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        action TEXT NOT NULL,
        reason TEXT NOT NULL,
        hint TEXT,
        suggested_plan_adjustment TEXT,
        invoked_llm INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_observer_run ON goal_observer_events(run_id, plan_revision, group_id);
    `);
  }

  private upgradeToVersion7(): void {
    for (const [table, columns] of Object.entries(VERSION_7_COLUMNS)) this.addColumns(table, columns);
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_group_delivery ON goal_groups(run_id, plan_revision, delivery_phase);
      CREATE INDEX IF NOT EXISTS idx_group_approvals ON approvals(run_id, plan_revision, group_id, gate_id, candidate_sha);
    `);
  }

  private upgradeToVersion6(): void {
    this.addColumns("goal_groups", { worktree_dir: "TEXT", branch_name: "TEXT", integrated_sha: "TEXT", integration_intent_json: "TEXT" });
    this.addColumns("goal_runs", { max_parallel_groups: "INTEGER", pending_combination_json: "TEXT" });
    this.addColumns("settled_findings", { integrated_sha: "TEXT" });
    this.addColumns("effects", { provider_cap_usd: "REAL" });
    this.oweCombinedTests();
  }

  /**
   * Goals that are still going on, with groups that were merged from lanes and without a word about their combination. This
   * version never leaves that: `completeIntegratedGroup` writes at least a mark. So an earlier one merged them, also when
   * the column is there already because yet another one has opened the database since.
   */
  private runsWithoutCombination(): Array<{ goal_id: string; candidate_tree_sha: string | null; group_ids: string }> {
    return this.db
      .query(`
        SELECT r.goal_id, r.candidate_tree_sha, json_group_array(DISTINCT g.group_id) AS group_ids
        FROM goal_runs r JOIN goal_groups g ON g.run_id = r.run_id
        WHERE g.status = 'completed' AND g.integrated_sha IS NOT NULL
          AND r.pending_combination_json IS NULL AND r.status NOT IN ('DELIVERED', 'CANCELLED')
        GROUP BY r.goal_id
      `)
      .all() as Array<{ goal_id: string; candidate_tree_sha: string | null; group_ids: string }>;
  }

  /**
   * Groups could be merged next to each other before it was written down that their combination has to be tested. Nobody
   * can tell any more whether that was done, so every such goal owes the test.
   */
  private oweCombinedTests(): void {
    for (const run of this.runsWithoutCombination()) {
      const owed = pendingCombinationToJson({
        treeSha: run.candidate_tree_sha ?? "migrated",
        outputPaths: [],
        groupIds: (JSON.parse(run.group_ids) as string[]).sort(),
        passedTreeSha: null,
        migratedNeedsCheck: true,
        updatedAt: this.now().toISOString(),
      });
      this.db.query("UPDATE goal_runs SET pending_combination_json = ? WHERE goal_id = ?").run(owed, run.goal_id);
    }
  }

  private upgradeToVersion4(): void {
    this.addColumns("goal_runs", { superseded_pr_ids_json: "TEXT" });
    this.addColumns("goal_groups", { artifact_digests_json: "TEXT" });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS provisional_findings (
        run_id TEXT NOT NULL,
        plan_revision INTEGER NOT NULL,
        group_id TEXT NOT NULL,
        initiative_id TEXT NOT NULL,
        file_path TEXT,
        category TEXT,
        summary TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (run_id, plan_revision, group_id, initiative_id, fingerprint)
      );
    `);
  }

  private upgradeToVersion3(): void {
    this.addColumns("goal_runs", {
      explicit_budget_cap_usd: "REAL",
      pr_remote: "TEXT",
      refresh_intent_json: "TEXT",
      active_repair_json: "TEXT",
      has_ever_had_plan: "INTEGER NOT NULL DEFAULT 0",
      post_merge_tree_sha: "TEXT",
    });
    this.addColumns("approvals", { binding_json: "TEXT" });
    this.addColumns("plan_approvals", { base_sha: "TEXT", verification_plan_json: "TEXT" });
    // Version 2 did not write it down, but these are the traces that a plan or a draft leaves
    this.db.exec(`
      UPDATE goal_runs
      SET has_ever_had_plan = 1
      WHERE execution_plan_sha IS NOT NULL
         OR status = 'PLAN_GATE'
         OR EXISTS (SELECT 1 FROM plan_approvals p WHERE p.goal_id = goal_runs.goal_id)
         OR EXISTS (SELECT 1 FROM goal_groups g WHERE g.run_id = goal_runs.run_id);
    `);
  }

  private upgradeToVersion2(): void {
    this.addColumns("goal_runs", {
      execution_plan_sha: "TEXT",
      delivery_mode: "TEXT NOT NULL DEFAULT 'local_handoff'",
      delivery_phase: "TEXT NOT NULL DEFAULT 'none'",
      pr_provider: "TEXT",
      pr_repo: "TEXT",
      pr_id: "TEXT",
      pr_url: "TEXT",
      pr_head_sha: "TEXT",
      merged_sha: "TEXT",
    });
    this.addColumns("effects", { initiative_id: "TEXT" });
    this.addColumns("approvals", { execution_plan_sha: "TEXT", verified_base_sha: "TEXT" });
    // In Phase 1 a run had one initiative, so its money was spent for that one
    this.db.exec(`
      UPDATE effects
      SET initiative_id = (SELECT initiative_id FROM goal_runs WHERE goal_runs.run_id = effects.run_id)
      WHERE initiative_id IS NULL;
    `);

    // SQLite cannot change a primary key, so the table is built again
    if (!this.columnsOf("pending_edits").has("group_id")) {
      this.db.exec(`
        CREATE TABLE pending_edits_v2 (
          run_id TEXT NOT NULL,
          plan_revision INTEGER NOT NULL,
          group_id TEXT NOT NULL DEFAULT '${DEFAULT_GROUP_ID}',
          task_id TEXT NOT NULL,
          stage TEXT NOT NULL,
          base_sha TEXT NOT NULL,
          work_dir TEXT NOT NULL,
          branch_name TEXT NOT NULL,
          reviewed_tree_sha TEXT NOT NULL,
          result_json TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (run_id, plan_revision, group_id, task_id, stage, base_sha)
        );
        INSERT INTO pending_edits_v2 (
          run_id, plan_revision, group_id, task_id, stage, base_sha,
          work_dir, branch_name, reviewed_tree_sha, result_json, updated_at
        )
        SELECT run_id, plan_revision, '${DEFAULT_GROUP_ID}', task_id, stage, base_sha,
               work_dir, branch_name, reviewed_tree_sha, result_json, updated_at
        FROM pending_edits;
        DROP TABLE pending_edits;
        ALTER TABLE pending_edits_v2 RENAME TO pending_edits;
      `);
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS goal_groups (
        run_id TEXT NOT NULL,
        plan_revision INTEGER NOT NULL,
        group_id TEXT NOT NULL,
        group_hash TEXT NOT NULL,
        engine TEXT NOT NULL,
        initiative_id TEXT NOT NULL,
        status TEXT NOT NULL,
        base_sha TEXT,
        head_sha TEXT,
        tree_sha TEXT,
        repairs_used INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, plan_revision, group_id)
      );

      CREATE TABLE IF NOT EXISTS plan_approvals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        goal_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        gate_id TEXT NOT NULL,
        plan_revision INTEGER NOT NULL,
        spec_sha TEXT NOT NULL,
        verification_plan_sha TEXT,
        execution_plan_sha TEXT NOT NULL,
        actor TEXT NOT NULL,
        notes TEXT,
        approved_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settled_findings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        goal_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        initiative_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        file_path TEXT,
        created_at TEXT NOT NULL
      );
    `);
  }

  /** Version 1: the tables of Phase 1. Later columns come from the upgrades, so new and old databases take the same way. */
  private createBaselineTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS goal_runs (
        goal_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        spec_sha TEXT NOT NULL,
        verification_plan_sha TEXT,
        plan_revision INTEGER NOT NULL DEFAULT 1,
        base_branch TEXT NOT NULL,
        base_sha TEXT NOT NULL,
        candidate_sha TEXT,
        candidate_tree_sha TEXT,
        verified_base_sha TEXT,
        initiative_id TEXT NOT NULL,
        worktree_dir TEXT,
        branch_name TEXT,
        status TEXT NOT NULL,
        repairs_used INTEGER NOT NULL DEFAULT 0,
        base_refreshes_used INTEGER NOT NULL DEFAULT 0,
        spent_usd REAL NOT NULL DEFAULT 0,
        limit_usd REAL,
        problem_code TEXT,
        problem_detail TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS effects (
        effect_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        plan_revision INTEGER NOT NULL,
        group_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        input_digest TEXT NOT NULL,
        effect_class TEXT NOT NULL,
        status TEXT NOT NULL,
        pid INTEGER,
        process_start_time TEXT,
        reserved_usd REAL NOT NULL DEFAULT 0,
        settled_usd REAL NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS proofs (
        proof_key TEXT PRIMARY KEY,
        outcome_id TEXT NOT NULL,
        candidate_sha TEXT NOT NULL,
        tree_sha TEXT NOT NULL,
        checker_blobs_sha TEXT NOT NULL,
        verification_plan_sha TEXT NOT NULL,
        allowlisted_env_digest TEXT NOT NULL,
        verdict TEXT NOT NULL,
        tests_executed INTEGER NOT NULL,
        tests_passed INTEGER NOT NULL,
        tests_failed INTEGER NOT NULL,
        tests_skipped INTEGER NOT NULL,
        metric_value REAL,
        reused_from_cache INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        verified_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS coordinator_lock (
        lock_name TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        host TEXT NOT NULL,
        pid INTEGER NOT NULL,
        process_start_time TEXT,
        acquired_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_edits (
        run_id TEXT NOT NULL,
        plan_revision INTEGER NOT NULL,
        task_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        base_sha TEXT NOT NULL,
        work_dir TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        reviewed_tree_sha TEXT NOT NULL,
        result_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, plan_revision, task_id, stage, base_sha)
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        goal_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        gate_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        candidate_sha TEXT NOT NULL,
        plan_revision INTEGER NOT NULL,
        spec_sha TEXT NOT NULL,
        verification_plan_sha TEXT,
        notes TEXT,
        approved_at TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  /**
   * Acquires an exclusive coordinator ownership lock transactionally inside SQLite (`BEGIN IMMEDIATE`),
   * eliminating partial-write and stale-unlink races (Finding #14). Whether the owner still lives is asked before the
   * transaction, because `ps` can take seconds and nobody else could write meanwhile. Inside it only the owner that was
   * found dead is replaced; when it is another one by then, that one is looked at too.
   */
  acquireOwnerLock(): OwnerLockHandle {
    const ownerId = `coord-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    const host = os.hostname();
    const startTime = getProcessStartTime(process.pid);
    const nowIso = this.now().toISOString();

    const read = () => this.db.query("SELECT * FROM coordinator_lock WHERE lock_name = 'coordinator'").get() as Record<string, unknown> | null;
    const identityOf = (row: Record<string, unknown>) => JSON.stringify([row.owner_id, row.host, row.pid, row.process_start_time]);
    const busy = (row: Record<string, unknown>) =>
      new RunError("busy", `Goal coordinator is already running (pid=${Number(row.pid)}, owner=${String(row.owner_id)}).`);

    for (let tries = 1; ; tries++) {
      const seen = read();
      if (seen && String(seen.host) === host && isProcessAliveWithIdentity(Number(seen.pid), textOrNull(seen.process_start_time))) throw busy(seen);
      const taken = this.transaction(() => {
        const current = read();
        if (current && (!seen || identityOf(current) !== identityOf(seen))) return current;
        this.db
          .query(`
            INSERT INTO coordinator_lock (lock_name, owner_id, host, pid, process_start_time, acquired_at, heartbeat_at)
            VALUES ('coordinator', ?, ?, ?, ?, ?, ?)
            ON CONFLICT(lock_name) DO UPDATE SET
              owner_id = excluded.owner_id,
              host = excluded.host,
              pid = excluded.pid,
              process_start_time = excluded.process_start_time,
              acquired_at = excluded.acquired_at,
              heartbeat_at = excluded.heartbeat_at
          `)
          .run(ownerId, host, process.pid, startTime, nowIso, nowIso);
        return null;
      });
      if (!taken) break;
      if (tries >= OWNER_LOCK_TRIES) throw busy(taken);
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try {
        this.db
          .query("DELETE FROM coordinator_lock WHERE lock_name = 'coordinator' AND owner_id = ?")
          .run(ownerId);
      } catch {
        // db may already be closed
      }
    };

    return { ownerId, lockPath: this.dbPath, release };
  }

  getRun(goalId: string): GoalRunRecord | null {
    const row = this.db
      .query("SELECT * FROM goal_runs WHERE goal_id = ?")
      .get(goalId) as Record<string, unknown> | null;
    return row ? mapRunRow(row) : null;
  }

  /**
   * Fields that are optional and left out keep their value within the same run. `null` clears them. Only `hasEverHadPlan`
   * cannot be cleared, not even by a new run: it is about the goal. A delivery manifest cannot be changed or cleared within
   * its run, so a caller that writes back a run it read before the manifest was frozen does no harm.
   */
  upsertRun(input: GoalRunRecord): GoalRunRecord {
    const updatedAt = this.now().toISOString();
    const stored = this.getRun(input.goalId);
    const kept = stored?.runId === input.runId ? stored : null;
    const keep = <K extends keyof GoalRunRecord>(field: K) => (input[field] !== undefined ? input[field] : kept?.[field]);
    const run = {
      ...input,
      executionPlanSha: keep("executionPlanSha") ?? null,
      deliveryMode: keep("deliveryMode") ?? "local_handoff",
      deliveryPhase: keep("deliveryPhase") ?? "none",
      prProvider: keep("prProvider") ?? null,
      prRepo: keep("prRepo") ?? null,
      prId: keep("prId") ?? null,
      prUrl: keep("prUrl") ?? null,
      prHeadSha: keep("prHeadSha") ?? null,
      mergedSha: keep("mergedSha") ?? null,
      explicitBudgetCapUsd: keep("explicitBudgetCapUsd") ?? null,
      prRemote: keep("prRemote") ?? null,
      refreshIntentJson: keep("refreshIntentJson") ?? null,
      activeRepairJson: keep("activeRepairJson") ?? null,
      hasEverHadPlan: Boolean(stored?.hasEverHadPlan || input.hasEverHadPlan || input.executionPlanSha),
      postMergeTreeSha: keep("postMergeTreeSha") ?? null,
      supersededPrIdsJson: keep("supersededPrIdsJson") ?? null,
      maxParallelGroups: keep("maxParallelGroups") ?? null,
      pendingCombinationJson: keep("pendingCombinationJson") ?? null,
      deliveryManifestJson: kept?.deliveryManifestJson ?? input.deliveryManifestJson ?? null,
      postMergeEvidenceJson: keep("postMergeEvidenceJson") ?? null,
    } satisfies GoalRunRecord;
    this.db
      .query(`
        INSERT INTO goal_runs (
          goal_id, run_id, spec_sha, verification_plan_sha, plan_revision,
          base_branch, base_sha, candidate_sha, candidate_tree_sha, verified_base_sha,
          initiative_id, worktree_dir, branch_name, status, repairs_used,
          base_refreshes_used, spent_usd, limit_usd, problem_code, problem_detail,
          execution_plan_sha, delivery_mode, delivery_phase, pr_provider, pr_repo,
          pr_id, pr_url, pr_head_sha, merged_sha, explicit_budget_cap_usd, pr_remote,
          refresh_intent_json, active_repair_json, has_ever_had_plan, post_merge_tree_sha,
          superseded_pr_ids_json, max_parallel_groups, pending_combination_json,
          delivery_manifest_json, post_merge_evidence_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(goal_id) DO UPDATE SET
          run_id = excluded.run_id,
          spec_sha = excluded.spec_sha,
          verification_plan_sha = excluded.verification_plan_sha,
          plan_revision = excluded.plan_revision,
          base_branch = excluded.base_branch,
          base_sha = excluded.base_sha,
          candidate_sha = excluded.candidate_sha,
          candidate_tree_sha = excluded.candidate_tree_sha,
          verified_base_sha = excluded.verified_base_sha,
          initiative_id = excluded.initiative_id,
          worktree_dir = excluded.worktree_dir,
          branch_name = excluded.branch_name,
          status = excluded.status,
          repairs_used = excluded.repairs_used,
          base_refreshes_used = excluded.base_refreshes_used,
          spent_usd = excluded.spent_usd,
          limit_usd = excluded.limit_usd,
          problem_code = excluded.problem_code,
          problem_detail = excluded.problem_detail,
          execution_plan_sha = excluded.execution_plan_sha,
          delivery_mode = excluded.delivery_mode,
          delivery_phase = excluded.delivery_phase,
          pr_provider = excluded.pr_provider,
          pr_repo = excluded.pr_repo,
          pr_id = excluded.pr_id,
          pr_url = excluded.pr_url,
          pr_head_sha = excluded.pr_head_sha,
          merged_sha = excluded.merged_sha,
          explicit_budget_cap_usd = excluded.explicit_budget_cap_usd,
          pr_remote = excluded.pr_remote,
          refresh_intent_json = excluded.refresh_intent_json,
          active_repair_json = excluded.active_repair_json,
          has_ever_had_plan = excluded.has_ever_had_plan,
          post_merge_tree_sha = excluded.post_merge_tree_sha,
          superseded_pr_ids_json = excluded.superseded_pr_ids_json,
          max_parallel_groups = excluded.max_parallel_groups,
          pending_combination_json = excluded.pending_combination_json,
          delivery_manifest_json = excluded.delivery_manifest_json,
          post_merge_evidence_json = excluded.post_merge_evidence_json,
          updated_at = excluded.updated_at
      `)
      .run(
        run.goalId,
        run.runId,
        run.specSha,
        run.verificationPlanSha,
        run.planRevision,
        run.baseBranch,
        run.baseSha,
        run.candidateSha,
        run.candidateTreeSha,
        run.verifiedBaseSha,
        run.initiativeId,
        run.worktreeDir,
        run.branchName,
        run.status,
        run.repairsUsed,
        run.baseRefreshesUsed,
        run.spentUsd,
        run.limitUsd,
        run.problemCode,
        run.problemDetail,
        run.executionPlanSha,
        run.deliveryMode,
        run.deliveryPhase,
        run.prProvider,
        run.prRepo,
        run.prId,
        run.prUrl,
        run.prHeadSha,
        run.mergedSha,
        run.explicitBudgetCapUsd,
        run.prRemote,
        run.refreshIntentJson,
        run.activeRepairJson,
        run.hasEverHadPlan ? 1 : 0,
        run.postMergeTreeSha,
        run.supersededPrIdsJson,
        run.maxParallelGroups,
        run.pendingCombinationJson,
        run.deliveryManifestJson,
        run.postMergeEvidenceJson,
        run.createdAt,
        updatedAt,
      );
    return { ...run, updatedAt };
  }

  private goalOf(runId: string): string {
    const goalId = this.runColumn(runId, "goal_id");
    if (!goalId) throw new RunError("settings", `There is no run '${runId}' in the goal's database.`);
    return goalId;
  }

  /**
   * Writes down once what a run delivers and where to, and returns what is written down. Freezing the same again does no harm,
   * for example after a crash; `frozenAt` says when and not what, so it is not compared. Anything else is refused: groups may
   * be published already.
   */
  freezeDeliveryManifest(runId: string, manifest: GoalDeliveryManifest): GoalDeliveryManifest {
    return this.transaction(() => {
      const frozen = deliveryManifestOf(this.getRun(this.goalOf(runId))!);
      if (frozen) {
        const what = (m: GoalDeliveryManifest): string => deliveryManifestToJson({ ...m, frozenAt: "" });
        if (what(frozen) === what(manifest)) return frozen;
        throw new RunError("settings", `The delivery manifest of run '${runId}' was frozen at ${frozen.frozenAt} and cannot change any more: groups may be published already.`);
      }
      this.db
        .query("UPDATE goal_runs SET delivery_manifest_json = ?, updated_at = ? WHERE run_id = ?")
        .run(deliveryManifestToJson(manifest), this.now().toISOString(), runId);
      return manifest;
    });
  }

  /**
   * All groups are merged and the whole goal is to be verified at `mergedSha`. That, the evidence and the combined test that
   * is owed are saved in one step, so a crash never leaves a merged goal without the commit to verify.
   */
  recordPostMergeCheckpoint(runId: string, opts: { mergedSha: string; evidence: PostMergeEvidence; pendingCombinationJson: string | null }): void {
    this.transaction(() => {
      this.goalOf(runId);
      this.db
        .query(`
          UPDATE goal_runs
          SET merged_sha = ?, post_merge_evidence_json = ?, delivery_phase = 'post_merge_verifying',
              status = 'POST_MERGE_VERIFYING', pending_combination_json = ?, updated_at = ?
          WHERE run_id = ?
        `)
        .run(opts.mergedSha, postMergeEvidenceToJson(opts.evidence), opts.pendingCombinationJson, this.now().toISOString(), runId);
    });
  }

  recordEffectIntent(input: EffectIntent & { reservedUsd?: number }): EffectRecord {
    return this.getEffect(input.effectId) ?? this.insertEffect(input);
  }

  /**
   * Sets money aside for a call and writes the call down, both or neither, so calls that ask at the same time never get the
   * same dollar. A lane gets no more than its share while others are at work. When nobody else has money set aside, a call
   * that needs more than its share gets it all the same: otherwise it would wait for nothing. With `capShare` the tool is
   * told that part of what is set aside for this very call, however much that is, so that tools which all go a little over
   * their cap still stay within the limit: next to other groups, and next to a call that still runs after its group was the
   * last but one. Only the last cent of a run cannot be divided: it goes to one call as it is. A call that was alone when it
   * started was told all that is set aside for it, so it can end above that: no other call starts until it is over.
   */
  reserveEffect(intent: EffectIntent, budget: EffectBudget): EffectReservation {
    const { limitUsd, minUsd, wantUsd } = budget;
    return this.transaction((): EffectReservation => {
      const goesOver = (budget.capShare ?? 1) < 1;
      const grant = (usd: number, capUsd: number): EffectReservation => {
        this.insertEffect({ ...intent, reservedUsd: usd, providerCapUsd: goesOver ? capUsd : null });
        return { kind: "granted", effectId: intent.effectId, usd, capUsd };
      };
      if (limitUsd === null) return grant(wantUsd, wantUsd);

      const settledUsd = this.settledSpendUsd(intent.runId);
      const pending = this.db
        .query(`
          SELECT COALESCE(SUM(reserved_usd), 0) AS total,
                 COALESCE(SUM(CASE WHEN group_id = ? AND initiative_id IS ? THEN reserved_usd ELSE 0 END), 0) AS lane,
                 COALESCE(MAX(provider_cap_usd > reserved_usd * ? + 1e-9), 0) AS without_headroom
          FROM effects
          WHERE run_id = ? AND status = 'pending'
        `)
        .get(intent.groupId, this.initiativeOf(intent), LANE_CAP_SHARE, intent.runId) as { total: number; lane: number; without_headroom: number };
      const pendingUsd = roundUsd(pending.total);
      const refused = (kind: "wait" | "exceeded"): EffectReservation => ({ kind, settledUsd, pendingUsd });

      const settledLeft = roundUsd(limitUsd - settledUsd);
      if (!(settledLeft > 0) || settledLeft < minUsd) return refused("exceeded");
      if (pending.without_headroom) return refused("wait");
      const lanes = Number(budget.activeLanes) >= 1 ? Math.floor(Number(budget.activeLanes)) : 1;
      const globalFree = Math.max(0, roundUsd(settledLeft - pendingUsd));
      const laneFree = Math.min(globalFree, Math.max(0, settledLeft / lanes - pending.lane));
      const alone = pendingUsd === 0;

      const capShare = lanes > 1 || pendingUsd > 0 || budget.sharesRun ? (budget.capShare ?? 1) : 1;
      // Tools count in cents, and 0 is no limit to them, so the least a tool can be told is a cent
      const leastCapUsd = Math.max(ceilToCents(minUsd), wantUsd > 0 ? 0.01 : 0);
      const askUsd = capShare < 1 ? Math.max(wantUsd, ceilToCents(leastCapUsd / capShare)) : wantUsd;
      /** What is set aside when this much is free, and what the tool is told then. Rounded up it would go over the limit. */
      const offerIn = (roomUsd: number): { usd: number; capUsd: number } => {
        const usd = askUsd <= roomUsd ? askUsd : floorToCents(roomUsd);
        return { usd, capUsd: capShare < 1 ? Math.min(wantUsd, floorToCents(usd * capShare)) : usd };
      };
      const inShare = offerIn(laneFree);
      // Asked of what is left after rounding and headroom: a share that is enough only before them would refuse money that is free
      if (inShare.capUsd >= minUsd && (inShare.capUsd > 0 || wantUsd === 0)) return grant(inShare.usd, inShare.capUsd);
      if (!alone) return refused("wait");
      const { usd, capUsd } = offerIn(globalFree);
      if (usd === 0 && wantUsd > 0) return refused("exceeded");
      return grant(usd, capUsd > 0 ? capUsd : Math.min(wantUsd, usd));
    });
  }

  private initiativeOf(input: Pick<EffectIntent, "runId" | "groupId" | "initiativeId">): string | null {
    return input.initiativeId ?? (input.groupId === DEFAULT_GROUP_ID ? this.runColumn(input.runId, "initiative_id") : null);
  }

  private insertEffect(input: EffectIntent & { reservedUsd?: number; providerCapUsd?: number | null }): EffectRecord {
    const ts = this.now().toISOString();
    const rec: EffectRecord = {
      effectId: input.effectId,
      runId: input.runId,
      planRevision: input.planRevision,
      groupId: input.groupId,
      initiativeId: this.initiativeOf(input),
      stepId: input.stepId,
      attempt: input.attempt,
      inputDigest: input.inputDigest,
      effectClass: input.effectClass,
      status: "pending",
      pid: null,
      processStartTime: null,
      reservedUsd: input.reservedUsd ?? 0,
      providerCapUsd: input.providerCapUsd ?? null,
      settledUsd: 0,
      metadata: input.metadata ?? {},
      createdAt: ts,
      updatedAt: ts,
    };
    this.db
      .query(`
        INSERT INTO effects (
          effect_id, run_id, plan_revision, group_id, initiative_id, step_id, attempt, input_digest,
          effect_class, status, pid, process_start_time, reserved_usd, provider_cap_usd, settled_usd,
          metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        rec.effectId,
        rec.runId,
        rec.planRevision,
        rec.groupId,
        rec.initiativeId ?? null,
        rec.stepId,
        rec.attempt,
        rec.inputDigest,
        rec.effectClass,
        rec.status,
        rec.pid,
        rec.processStartTime,
        rec.reservedUsd,
        rec.providerCapUsd ?? null,
        rec.settledUsd,
        JSON.stringify(rec.metadata),
        rec.createdAt,
        rec.updatedAt,
      );
    return rec;
  }

  private runColumn(runId: string, column: "goal_id" | "initiative_id" | "base_sha"): string | null {
    const row = this.db.query(`SELECT ${column} AS value FROM goal_runs WHERE run_id = ?`).get(runId) as { value: string } | null;
    return row?.value ?? null;
  }

  attachEffectPid(effectId: string, pid: number, processStartTime?: string | null): void {
    const ts = this.now().toISOString();
    const start = processStartTime ?? getProcessStartTime(pid);
    this.db
      .query("UPDATE effects SET pid = ?, process_start_time = ?, updated_at = ? WHERE effect_id = ?")
      .run(pid, start, ts, effectId);
  }

  settleEffect(
    effectId: string,
    status: Exclude<EffectStatus, "pending">,
    settledUsd: number,
    metadataPatch?: Record<string, unknown>,
  ): EffectRecord {
    const existing = this.getEffect(effectId);
    if (!existing) throw new Error(`Effect '${effectId}' not found.`);
    const mergedMeta = metadataPatch ? { ...existing.metadata, ...metadataPatch } : existing.metadata;
    const ts = this.now().toISOString();
    this.db
      .query("UPDATE effects SET status = ?, settled_usd = ?, metadata_json = ?, updated_at = ? WHERE effect_id = ?")
      .run(status, settledUsd, JSON.stringify(mergedMeta), ts, effectId);
    return { ...existing, status, settledUsd, metadata: mergedMeta, updatedAt: ts };
  }

  /** Takes back what was set aside for a call that did not start, because it has to wait for something else. Leaves every other effect alone. */
  dropUnstartedEffect(effectId: string): void {
    this.db.query("DELETE FROM effects WHERE effect_id = ? AND status = 'pending' AND pid IS NULL").run(effectId);
  }

  getEffect(effectId: string): EffectRecord | null {
    const row = this.db
      .query("SELECT * FROM effects WHERE effect_id = ?")
      .get(effectId) as Record<string, unknown> | null;
    return row ? mapEffectRow(row) : null;
  }

  listPendingEffects(runId?: string): EffectRecord[] {
    const rows = (
      runId
        ? this.db.query("SELECT * FROM effects WHERE status = 'pending' AND run_id = ? ORDER BY created_at ASC").all(runId)
        : this.db.query("SELECT * FROM effects WHERE status = 'pending' ORDER BY created_at ASC").all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => mapEffectRow(r));
  }

  listEffects(runId?: string): EffectRecord[] {
    const rows = (
      runId
        ? this.db.query("SELECT * FROM effects WHERE run_id = ? ORDER BY created_at ASC").all(runId)
        : this.db.query("SELECT * FROM effects ORDER BY created_at ASC").all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => mapEffectRow(r));
  }

  /**
   * Total USD charged across all settled/abandoned effects plus pending reservations.
   * Ensures interrupted paid LLM calls are never under-counted on crash recovery (E6).
   */
  totalCommittedSpendUsd(runId: string): number {
    const row = this.db
      .query(`
        SELECT COALESCE(SUM(CASE WHEN status = 'pending' THEN reserved_usd ELSE settled_usd END), 0) AS total
        FROM effects
        WHERE run_id = ?
      `)
      .get(runId) as { total: number } | null;
    return roundUsd(row?.total ?? 0);
  }

  /** What the calls of a run that are over were charged, interrupted ones included. What running calls may still cost is not in it. */
  settledSpendUsd(runId: string): number {
    const row = this.db
      .query("SELECT COALESCE(SUM(settled_usd), 0) AS total FROM effects WHERE run_id = ? AND status != 'pending'")
      .get(runId) as { total: number };
    return roundUsd(row.total);
  }

  /** What an initiative's finished calls cost. Those are the calls that its own spend ledger knows about as well. */
  nonAbandonedSettledSpendForInitiative(runId: string, initiativeId: string): number {
    const row = this.db
      .query(`
        SELECT COALESCE(SUM(settled_usd), 0) AS total
        FROM effects
        WHERE run_id = ? AND initiative_id = ? AND status != 'abandoned' AND status != 'pending'
      `)
      .get(runId, initiativeId) as { total: number } | null;
    return roundUsd(row?.total ?? 0);
  }

  /**
   * The limit to give an initiative, for all its calls together: what the rest of the run has not used. The initiative's
   * own finished calls are not subtracted here, because `SpendLimit` subtracts them from its ledger. A group that is
   * planned again gets a new initiative, so what it spent before counts as the rest of the run.
   * 0 or less means that no call may start; it is not rounded up. Null: the run has no limit.
   */
  computeRemainingLimitForInitiative(runId: string, initiativeId: string, limitUsd: number | null): number | null {
    if (limitUsd === null) return null;
    return roundUsd(limitUsd - (this.totalCommittedSpendUsd(runId) - this.nonAbandonedSettledSpendForInitiative(runId, initiativeId)));
  }

  /**
   * The limit to give an initiative while others are built next to it: the limit without what the calls of the others that
   * are over cost. What their running calls have set aside is not subtracted, because most of it comes back and this limit
   * is not worked out again. `reserveEffect` keeps the run within its limit at every moment. Null: the run has no limit.
   */
  computeSettledLimitForInitiative(runId: string, initiativeId: string, limitUsd: number | null): number | null {
    if (limitUsd === null) return null;
    const others = this.db
      .query("SELECT COALESCE(SUM(settled_usd), 0) AS total FROM effects WHERE run_id = ? AND status != 'pending' AND initiative_id IS NOT ?")
      .get(runId, initiativeId) as { total: number };
    return roundUsd(limitUsd - others.total);
  }

  /**
   * Reconciles pending unqueryable paid LLM effects after a crash (E6):
   * terminates any still-living process group, charges the full worst-case reservation,
   * and marks the effect `abandoned` so resume can safely redispatch within budget.
   */
  reconcileInterruptedPaidEffects(
    runId: string,
    opts?: {
      isAlive?: (pid: number, startTime: string | null) => boolean;
      killPid?: (pid: number) => void;
    },
  ): EffectRecord[] {
    const isAlive = opts?.isAlive ?? isProcessGroupAlive;
    const killPid =
      opts?.killPid ??
      ((pid: number) => {
        if (process.platform !== "win32" && pid > 1) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // fall back to direct pid
          }
        }
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already dead
        }
      });

    // Persistently block resume if any earlier effect was left in unresolved 'unknown' state (Finding #14)
    const unresolved = this.db
      .query("SELECT * FROM effects WHERE run_id = ? AND status = 'unknown' ORDER BY created_at ASC")
      .all(runId) as Record<string, unknown>[];
    if (unresolved.length > 0) {
      const first = mapEffectRow(unresolved[0]);
      if (first.pid && isAlive(first.pid, first.processStartTime)) {
        killPid(first.pid);
      }
      throw new RunError(
        "unknown-effect",
        `Run '${runId}' has ${unresolved.length} unresolved 'unknown' effect(s) (first: ${first.effectId}, pid=${first.pid ?? "none"}). Confirm termination and resolve before resuming.`,
      );
    }

    const abandoned: EffectRecord[] = [];
    for (const effect of this.listPendingEffects(runId)) {
      if (effect.effectClass !== "paid_llm") continue;
      if (effect.pid && isAlive(effect.pid, effect.processStartTime)) {
        killPid(effect.pid);
        // Confirm entire process-group termination before marking abandoned (Finding #14)
        const deadline = Date.now() + 1_500;
        while (Date.now() < deadline && isAlive(effect.pid, effect.processStartTime)) {
          Bun.sleepSync(40);
        }
        if (isAlive(effect.pid, effect.processStartTime)) {
          this.settleEffect(effect.effectId, "unknown", Math.max(effect.settledUsd, effect.reservedUsd), {
            unknownReason: `Process group ${effect.pid} remained alive after termination attempt.`,
          });
          throw new RunError(
            "unknown-effect",
            `Interrupted paid worker process (pid=${effect.pid}, effect=${effect.effectId}) could not be confirmed dead.`,
          );
        }
      }
      const charged = Math.max(effect.settledUsd, effect.reservedUsd);
      abandoned.push(
        this.settleEffect(effect.effectId, "abandoned", charged, {
          abandonedAt: this.now().toISOString(),
          abandonedReason: "interrupted_unqueryable_paid_call",
        }),
      );
    }
    return abandoned;
  }

  getPendingEdit(key: {
    runId: string;
    planRevision: number;
    groupId?: string;
    taskId: string;
    stage: string;
    baseSha: string;
  }): PendingEditRecord | null {
    const row = this.db
      .query(`
        SELECT * FROM pending_edits
        WHERE run_id = ? AND plan_revision = ? AND group_id = ? AND task_id = ? AND stage = ? AND base_sha = ?
      `)
      .get(key.runId, key.planRevision, key.groupId ?? DEFAULT_GROUP_ID, key.taskId, key.stage, key.baseSha) as Record<string, unknown> | null;
    return row ? this.mapPendingEdit(row) : null;
  }

  private mapPendingEdit(row: Record<string, unknown>): PendingEditRecord {
    return {
      runId: String(row.run_id),
      planRevision: Number(row.plan_revision),
      groupId: String(row.group_id),
      taskId: String(row.task_id),
      stage: String(row.stage),
      baseSha: String(row.base_sha),
      workDir: String(row.work_dir),
      branchName: String(row.branch_name),
      reviewedTreeSha: String(row.reviewed_tree_sha),
      resultJson: String(row.result_json),
      updatedAt: String(row.updated_at),
    };
  }

  savePendingEdit(record: Omit<PendingEditRecord, "updatedAt">): void {
    const nowIso = this.now().toISOString();
    this.db
      .query(`
        INSERT INTO pending_edits (
          run_id, plan_revision, group_id, task_id, stage, base_sha,
          work_dir, branch_name, reviewed_tree_sha, result_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, plan_revision, group_id, task_id, stage, base_sha) DO UPDATE SET
          work_dir = excluded.work_dir,
          branch_name = excluded.branch_name,
          reviewed_tree_sha = excluded.reviewed_tree_sha,
          result_json = excluded.result_json,
          updated_at = excluded.updated_at
      `)
      .run(
        record.runId,
        record.planRevision,
        record.groupId ?? DEFAULT_GROUP_ID,
        record.taskId,
        record.stage,
        record.baseSha,
        record.workDir,
        record.branchName,
        record.reviewedTreeSha,
        record.resultJson,
        nowIso,
      );
  }

  clearPendingEdit(key: {
    runId: string;
    planRevision: number;
    groupId?: string;
    taskId: string;
    stage: string;
    baseSha: string;
  }): void {
    this.db
      .query(`
        DELETE FROM pending_edits
        WHERE run_id = ? AND plan_revision = ? AND group_id = ? AND task_id = ? AND stage = ? AND base_sha = ?
      `)
      .run(key.runId, key.planRevision, key.groupId ?? DEFAULT_GROUP_ID, key.taskId, key.stage, key.baseSha);
  }

  /** All edits of a group that are not known to be merged, and the checkpoint that is being made. In the order in which they were added. */
  listPendingEdits(key: { runId: string; planRevision: number; groupId: string }): PendingEditRecord[] {
    const rows = this.db
      .query("SELECT * FROM pending_edits WHERE run_id = ? AND plan_revision = ? AND group_id = ? ORDER BY rowid ASC")
      .all(key.runId, key.planRevision, key.groupId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapPendingEdit(row));
  }

  /**
   * The branch of a group went from `fromSha` to `toSha` by a commit of the coordinator. In one step the group has that
   * head, its edits that wait at the old head wait at the new one, and no checkpoint is being made any more. Merged edits
   * that the commit has in the records are forgotten.
   */
  advanceGroupHead(key: { runId: string; planRevision: number; groupId: string }, fromSha: string, toSha: string): void {
    this.transaction(() => {
      const group = this.getGroup(key.runId, key.planRevision, key.groupId);
      if (group) this.upsertGroup({ ...group, headSha: toSha, treeSha: null }); // A repair gets its row only after its first checkpoint
      const own = [key.runId, key.planRevision, key.groupId] as const;
      this.db.query("DELETE FROM pending_edits WHERE run_id = ? AND plan_revision = ? AND group_id = ? AND (task_id = ? OR (base_sha = ? AND json_extract(result_json, '$.recorded')))").run(...own, CHECKPOINT_TASK, fromSha);
      this.db.query("UPDATE OR REPLACE pending_edits SET base_sha = ? WHERE run_id = ? AND plan_revision = ? AND group_id = ? AND base_sha = ?").run(toSha, ...own, fromSha);
    });
  }

  /** Keeps which commits the engine of a group made itself. False when the group has no row yet: then nothing was written. */
  recordOwnCommits(key: { runId: string; planRevision: number; groupId: string }, shas: string[]): boolean {
    return this.transaction(() => {
      const group = this.getGroup(key.runId, key.planRevision, key.groupId);
      if (!group) return false;
      const own = [...new Set([...ownCommitsOf(group), ...shas])];
      this.db.query("UPDATE goal_groups SET own_commits_json = ? WHERE run_id = ? AND plan_revision = ? AND group_id = ?").run(JSON.stringify(own), key.runId, key.planRevision, key.groupId);
      return true;
    });
  }

  /**
   * Finds a previously completed effect matching logical step + input digest so resume never replays
   * a completed paid call (Finding #13).
   */
  findCompletedEffect(
    runId: string,
    planRevision: number,
    stepId: string,
    inputDigest: string,
    groupId: string = DEFAULT_GROUP_ID,
  ): EffectRecord | null {
    const row = this.db
      .query(`
        SELECT * FROM effects
        WHERE run_id = ? AND plan_revision = ? AND group_id = ? AND step_id = ? AND input_digest = ? AND status = 'completed'
        ORDER BY updated_at DESC
        LIMIT 1
      `)
      .get(runId, planRevision, groupId, stepId, inputDigest) as Record<string, unknown> | null;
    return row ? mapEffectRow(row) : null;
  }

  getCachedProof(proofKey: string): OutcomeProofRecord | null {
    const row = this.db
      .query("SELECT * FROM proofs WHERE proof_key = ?")
      .get(proofKey) as Record<string, unknown> | null;
    return row ? mapProofRow(row) : null;
  }

  saveProof(proof: OutcomeProofRecord): OutcomeProofRecord {
    this.db
      .query(`
        INSERT INTO proofs (
          proof_key, outcome_id, candidate_sha, tree_sha, checker_blobs_sha,
          verification_plan_sha, allowlisted_env_digest, verdict, tests_executed,
          tests_passed, tests_failed, tests_skipped, metric_value, reused_from_cache,
          summary, details_json, verified_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(proof_key) DO UPDATE SET
          candidate_sha = excluded.candidate_sha,
          verdict = excluded.verdict,
          tests_executed = excluded.tests_executed,
          tests_passed = excluded.tests_passed,
          tests_failed = excluded.tests_failed,
          tests_skipped = excluded.tests_skipped,
          metric_value = excluded.metric_value,
          reused_from_cache = excluded.reused_from_cache,
          summary = excluded.summary,
          details_json = excluded.details_json,
          verified_at = excluded.verified_at
      `)
      .run(
        proof.proofKey,
        proof.outcomeId,
        proof.candidateSha,
        proof.treeSha,
        proof.checkerBlobsSha,
        proof.verificationPlanSha,
        proof.allowlistedEnvDigest,
        proof.verdict,
        proof.testsExecuted,
        proof.testsPassed,
        proof.testsFailed,
        proof.testsSkipped,
        proof.metricValue,
        proof.reusedFromCache ? 1 : 0,
        proof.summary,
        JSON.stringify(proof.details),
        proof.verifiedAt,
      );
    return proof;
  }

  listProofsForTree(treeSha: string, verificationPlanSha: string): OutcomeProofRecord[] {
    const rows = this.db
      .query("SELECT * FROM proofs WHERE tree_sha = ? AND verification_plan_sha = ? ORDER BY outcome_id ASC")
      .all(treeSha, verificationPlanSha) as Array<Record<string, unknown>>;
    return rows.map((r) => mapProofRow(r));
  }

  recordApproval(input: {
    goalId: string;
    runId: string;
    gateId: string;
    /** Left out or null: the approval is about the whole goal. */
    groupId?: string | null;
    actor: string;
    candidateSha: string;
    planRevision: number;
    specSha: string;
    verificationPlanSha: string | null;
    executionPlanSha?: string | null;
    verifiedBaseSha?: string | null;
    bindingJson?: string | null;
    notes?: string;
    /** Left out: it has no end. */
    ttlHours?: number;
  }): GoalApprovalRecord {
    const { ttlHours, ...given } = input;
    if (!isValidHumanActor(given.actor)) {
      throw new RunError("settings", "An approval must name a human actor (not blank, null/undefined, or an autonomous actor).");
    }
    if (ttlHours !== undefined && !isApprovalTtl(ttlHours)) throw new RunError("settings", `An approval counts for a whole number of hours from 1 to ${MAX_APPROVAL_TTL_HOURS}, not ${JSON.stringify(ttlHours)}.`);
    const now = this.now();
    const record = {
      ...given,
      groupId: approvalGroup(input.groupId),
      executionPlanSha: input.executionPlanSha ?? null,
      verifiedBaseSha: input.verifiedBaseSha ?? null,
      bindingJson: canonicalBinding(input.bindingJson),
      notes: input.notes ?? null,
      approvedAt: now.toISOString(),
      expiresAt: ttlHours === undefined ? null : new Date(now.getTime() + ttlHours * 3_600_000).toISOString(),
    };
    const res = this.db
      .query(`
        INSERT INTO approvals (
          goal_id, run_id, gate_id, group_id, actor, candidate_sha, plan_revision, spec_sha,
          verification_plan_sha, execution_plan_sha, verified_base_sha, binding_json, notes, approved_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.goalId,
        record.runId,
        record.gateId,
        record.groupId,
        record.actor,
        record.candidateSha,
        record.planRevision,
        record.specSha,
        record.verificationPlanSha,
        record.executionPlanSha,
        record.verifiedBaseSha,
        record.bindingJson,
        record.notes,
        record.approvedAt,
        record.expiresAt,
      );
    return { id: Number(res.lastInsertRowid), ...record };
  }

  /**
   * The newest approval of exactly this candidate in this run. `executionPlanSha` and `verifiedBaseSha` have to match as well
   * when they are given; `null` matches only an approval that was recorded without one. A binding always has to match, also
   * when only one side has it: who approved a pull request to one place did not approve it to every place. The same goes for
   * the group: without `groupId` only an approval of the whole goal counts, and with it only one of that very group. One
   * that has ended does not count, and no older one takes its place: the newest is what the person said last.
   */
  hasCurrentApproval(query: ApprovalQuery): GoalApprovalRecord | null {
    const approval = this.newestApproval(query);
    return approval && isValidHumanActor(approval.actor) && !hasExpired(approval, this.now(), query.maxTtlHours) ? approval : null;
  }

  /** The approval that `hasCurrentApproval` would give if it had not ended. Null: it still counts, or there never was one. */
  expiredApproval(query: ApprovalQuery): GoalApprovalRecord | null {
    const approval = this.newestApproval(query);
    return approval && hasExpired(approval, this.now(), query.maxTtlHours) ? approval : null;
  }

  private newestApproval(query: ApprovalQuery): GoalApprovalRecord | null {
    const bound: Array<[column: string, value: string | number | null | undefined]> = [
      ["goal_id", query.goalId],
      ["gate_id", query.gateId],
      ["group_id", approvalGroup(query.groupId)], // Never left out: null matches only approvals without a group
      ["candidate_sha", query.candidateSha],
      ["plan_revision", query.planRevision],
      ["spec_sha", query.specSha],
      ["verification_plan_sha", query.verificationPlanSha],
      ["run_id", query.runId ?? null], // Matches nothing when a caller without types leaves it out
      ["execution_plan_sha", query.executionPlanSha],
      ["verified_base_sha", query.verifiedBaseSha],
      ["binding_json", canonicalBinding(query.bindingJson)],
    ];
    const given = bound.flatMap(([column, value]) => (value === undefined ? [] : [{ column, value }]));
    const row = this.db
      .query(`SELECT * FROM approvals WHERE ${given.map((g) => `${g.column} IS ?`).join(" AND ")} ORDER BY id DESC LIMIT 1`)
      .get(...given.map((g) => g.value)) as Record<string, unknown> | null;
    return row ? mapApprovalRow(row) : null;
  }

  /** The history, to show it. With `groupId` only that of one group, or with null that of the whole goal. Ask `hasCurrentApproval` whether something is approved. */
  listApprovals(goalId: string, filter: { groupId?: string | null } = {}): GoalApprovalRecord[] {
    const rows = this.db
      .query("SELECT * FROM approvals WHERE goal_id = ? ORDER BY id ASC")
      .all(goalId) as Array<Record<string, unknown>>;
    const approvals = rows.map((row) => mapApprovalRow(row));
    if (filter.groupId === undefined) return approvals;
    const groupId = approvalGroup(filter.groupId);
    return approvals.filter((a) => a.groupId === groupId);
  }

  /**
   * Fields that are optional and left out keep their value, `null` clears them. Artifact digests are kept only while the
   * group's hash and head are the same: they are about the files at that commit. Columns of the delivery that the caller does
   * not name are not written at all. But a whole record that was read earlier names them all, so change a delivery with
   * `updateGroupDelivery`, and write back only a record that was just read.
   */
  upsertGroup(input: Omit<GoalGroupRecord, "updatedAt">): GoalGroupRecord {
    const stored = this.getGroup(input.runId, input.planRevision, input.groupId);
    const keep = (field: "artifactDigestsJson" | "worktreeDir" | "branchName" | "integratedSha" | "integrationIntentJson", from = stored) =>
      (input[field] !== undefined ? input[field] : from?.[field]) ?? null;
    const group = {
      ...input,
      artifactDigestsJson: keep("artifactDigestsJson", stored?.groupHash === input.groupHash && stored.headSha === input.headSha ? stored : null),
      worktreeDir: keep("worktreeDir"),
      branchName: keep("branchName"),
      integratedSha: keep("integratedSha"),
      integrationIntentJson: keep("integrationIntentJson"),
    };
    const updatedAt = this.now().toISOString();
    const delivery = deliveryColumnsIn(input);
    this.db
      .query(`
        INSERT INTO goal_groups (
          run_id, plan_revision, group_id, group_hash, engine, initiative_id,
          status, base_sha, head_sha, tree_sha, repairs_used, artifact_digests_json,
          worktree_dir, branch_name, integrated_sha, integration_intent_json, updated_at${delivery.map((d) => `, ${d.column}`).join("")}
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${", ?".repeat(delivery.length)})
        ON CONFLICT(run_id, plan_revision, group_id) DO UPDATE SET
          group_hash = excluded.group_hash,
          engine = excluded.engine,
          initiative_id = excluded.initiative_id,
          status = excluded.status,
          base_sha = excluded.base_sha,
          head_sha = excluded.head_sha,
          tree_sha = excluded.tree_sha,
          repairs_used = excluded.repairs_used,
          artifact_digests_json = excluded.artifact_digests_json,
          worktree_dir = excluded.worktree_dir,
          branch_name = excluded.branch_name,
          integrated_sha = excluded.integrated_sha,
          integration_intent_json = excluded.integration_intent_json,
          updated_at = excluded.updated_at${delivery.map((d) => `, ${d.column} = excluded.${d.column}`).join("")}
      `)
      .run(
        group.runId,
        group.planRevision,
        group.groupId,
        group.groupHash,
        group.engine,
        group.initiativeId,
        group.status,
        group.baseSha,
        group.headSha,
        group.treeSha,
        group.repairsUsed,
        group.artifactDigestsJson,
        group.worktreeDir,
        group.branchName,
        group.integratedSha,
        group.integrationIntentJson,
        updatedAt,
        ...delivery.map((d) => d.value),
      );
    return this.getGroup(input.runId, input.planRevision, input.groupId)!;
  }

  /**
   * Changes only the delivery fields that `patch` names, and only while the group still is as `expect` says; null there means
   * that it has no candidate. False when it is not, or when there is no such group: then nothing was written.
   */
  updateGroupDelivery(
    runId: string,
    planRevision: number,
    groupId: string,
    patch: GoalGroupDeliveryFields,
    expect: { deliveryPhase?: GoalGroupDeliveryPhase; deliveryAttempt?: number; candidateSha?: string | null } = {},
  ): boolean {
    return this.transaction(() => {
      const group = this.getGroup(runId, planRevision, groupId);
      if (!group) return false;
      if (expect.deliveryPhase !== undefined && group.deliveryPhase !== expect.deliveryPhase) return false;
      if (expect.deliveryAttempt !== undefined && group.deliveryAttempt !== expect.deliveryAttempt) return false;
      if (expect.candidateSha !== undefined && group.candidateSha !== expect.candidateSha) return false;
      const changes = [...deliveryColumnsIn(patch), { column: "updated_at", value: this.now().toISOString() }];
      this.db
        .query(`UPDATE goal_groups SET ${changes.map((c) => `${c.column} = ?`).join(", ")} WHERE run_id = ? AND plan_revision = ? AND group_id = ?`)
        .run(...changes.map((c) => c.value), runId, planRevision, groupId);
      return true;
    });
  }

  /**
   * A group that is still the same goes on under another revision of the plan: its row, its provisional findings and its
   * edits that wait to be merged move there together, so work that was paid for is not paid for again. What `group` leaves
   * out is taken from its row at `fromRevision`. That row itself stays as it is; who gives its lane away as well does
   * both in one `transaction`.
   */
  adoptGroupToRevision(opts: {
    runId: string;
    fromRevision: number;
    toRevision: number;
    group: Omit<GoalGroupRecord, "updatedAt">;
    /** Default: true. */
    migratePendingEdits?: boolean;
  }): GoalGroupRecord {
    const { runId, fromRevision, toRevision, group } = opts;
    return this.transaction(() => {
      const from = this.getGroup(runId, fromRevision, group.groupId);
      // Null and not undefined, or `upsertGroup` would keep what an earlier try left at `toRevision`
      const keep = (field: "artifactDigestsJson" | "worktreeDir" | "branchName" | "integratedSha" | "integrationIntentJson", source = from) =>
        (group[field] !== undefined ? group[field] : source?.[field]) ?? null;
      const adopted = this.upsertGroup({
        // Its pull request is still the same one. Without a row to take it from, what an earlier try left is cleared
        ...(from ?? NO_DELIVERY),
        ...group,
        runId,
        planRevision: toRevision,
        artifactDigestsJson: keep("artifactDigestsJson", from?.groupHash === group.groupHash && from.headSha === group.headSha ? from : null),
        worktreeDir: keep("worktreeDir"),
        branchName: keep("branchName"),
        integratedSha: keep("integratedSha"),
        integrationIntentJson: keep("integrationIntentJson"),
      });
      this.moveProvisionalFindings(runId, fromRevision, toRevision, group.groupId, group.initiativeId);
      if (opts.migratePendingEdits !== false) this.movePendingEdits(runId, fromRevision, toRevision, group.groupId);
      return adopted;
    });
  }

  /** Only what `adoptGroupToRevision` moves with a group, without the group itself. */
  migratePendingEditsForGroup(runId: string, fromRevision: number, toRevision: number, groupId: string, initiativeId: string): void {
    this.transaction(() => {
      this.moveProvisionalFindings(runId, fromRevision, toRevision, groupId, initiativeId);
      this.movePendingEdits(runId, fromRevision, toRevision, groupId);
    });
  }

  private moveProvisionalFindings(runId: string, fromRevision: number, toRevision: number, groupId: string, initiativeId: string): void {
    this.db
      .query("UPDATE OR REPLACE provisional_findings SET plan_revision = ? WHERE run_id = ? AND plan_revision = ? AND group_id = ? AND initiative_id = ?")
      .run(toRevision, runId, fromRevision, groupId, initiativeId);
  }

  /** An edit that is at `toRevision` already is of an earlier try, and the moved one takes its place. */
  private movePendingEdits(runId: string, fromRevision: number, toRevision: number, groupId: string): void {
    this.db
      .query("UPDATE OR REPLACE pending_edits SET plan_revision = ? WHERE run_id = ? AND plan_revision = ? AND group_id = ?")
      .run(toRevision, runId, fromRevision, groupId);
  }

  /**
   * The group is finished at `headSha`, on its own branch. Its findings stay provisional: the goal's branch does not have
   * the code they are about.
   */
  markGroupExecuted(group: Omit<GoalGroupRecord, "updatedAt" | "status" | "headSha"> & { headSha: string }): GoalGroupRecord {
    return this.upsertGroup({ ...group, status: "executed" });
  }

  /**
   * The group is part of the goal's branch since `integratedSha`. That, the end of its integration intent and its findings
   * are saved together. See `completeGroupWithFindings`. A run of which nothing is known about a combination gets a mark
   * without groups: nothing is owed, and that was looked at (see `runsWithoutCombination`).
   */
  completeIntegratedGroup(group: Omit<GoalGroupRecord, "updatedAt">, integratedSha: string, opts: { planRevision?: number; initiativeId?: string } = {}): GoalGroupRecord {
    const nothingOwed = pendingCombinationToJson({ treeSha: "", outputPaths: [], groupIds: [], passedTreeSha: null, updatedAt: this.now().toISOString() });
    return this.transaction(() => {
      this.db.query("UPDATE goal_runs SET pending_combination_json = ? WHERE run_id = ? AND pending_combination_json IS NULL").run(nothingOwed, group.runId);
      return this.completeGroupWithFindings({ ...group, integratedSha, integrationIntentJson: null }, [], opts);
    });
  }

  getGroup(runId: string, planRevision: number, groupId: string): GoalGroupRecord | null {
    const row = this.db
      .query("SELECT * FROM goal_groups WHERE run_id = ? AND plan_revision = ? AND group_id = ?")
      .get(runId, planRevision, groupId) as Record<string, unknown> | null;
    return row ? mapGroupRow(row) : null;
  }

  /** In the order in which they were added. Without a revision: those of all revisions. */
  listGroups(runId: string, planRevision?: number): GoalGroupRecord[] {
    const rows = (
      planRevision === undefined
        ? this.db.query("SELECT * FROM goal_groups WHERE run_id = ? ORDER BY plan_revision ASC, rowid ASC").all(runId)
        : this.db.query("SELECT * FROM goal_groups WHERE run_id = ? AND plan_revision = ? ORDER BY rowid ASC").all(runId, planRevision)
    ) as Array<Record<string, unknown>>;
    return rows.map((row) => mapGroupRow(row));
  }

  /**
   * The newest completed group with this hash, from any revision of the plan. Whether its commit is still part of the
   * branch is for the caller to check.
   */
  findCompletedGroupByHash(runId: string, groupHash: string): GoalGroupRecord | null {
    const row = this.db
      .query(`
        SELECT * FROM goal_groups
        WHERE run_id = ? AND group_hash = ? AND status = 'completed'
        ORDER BY plan_revision DESC, updated_at DESC, rowid DESC
        LIMIT 1
      `)
      .get(runId, groupHash) as Record<string, unknown> | null;
    return row ? mapGroupRow(row) : null;
  }

  /** Without a `baseSha` it is the one the run has now. */
  recordPlanApproval(input: Omit<PlanApprovalRecord, "id" | "approvedAt" | "notes"> & { notes?: string | null }): PlanApprovalRecord {
    const record = {
      ...input,
      baseSha: input.baseSha ?? this.runColumn(input.runId, "base_sha"),
      verificationPlanJson: input.verificationPlanJson ?? null,
      bindingJson: canonicalBinding(input.bindingJson),
      notes: input.notes ?? null,
      approvedAt: this.now().toISOString(),
    };
    const res = this.db
      .query(`
        INSERT INTO plan_approvals (
          goal_id, run_id, gate_id, plan_revision, spec_sha, verification_plan_sha,
          execution_plan_sha, base_sha, verification_plan_json, binding_json, actor, notes, approved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.goalId,
        record.runId,
        record.gateId,
        record.planRevision,
        record.specSha,
        record.verificationPlanSha,
        record.executionPlanSha,
        record.baseSha,
        record.verificationPlanJson,
        record.bindingJson,
        record.actor,
        record.notes,
        record.approvedAt,
      );
    return { id: Number(res.lastInsertRowid), ...record };
  }

  /** The newest approval of exactly this plan in this run. */
  hasCurrentPlanApproval(
    query: Pick<PlanApprovalRecord, "goalId" | "runId" | "gateId" | "planRevision" | "specSha" | "verificationPlanSha" | "executionPlanSha">,
  ): PlanApprovalRecord | null {
    const row = this.db
      .query(`
        SELECT * FROM plan_approvals
        WHERE goal_id = ? AND run_id = ? AND gate_id = ? AND plan_revision = ?
          AND spec_sha = ? AND verification_plan_sha IS ? AND execution_plan_sha = ?
        ORDER BY id DESC
        LIMIT 1
      `)
      .get(
        query.goalId,
        query.runId,
        query.gateId,
        query.planRevision,
        query.specSha,
        query.verificationPlanSha,
        query.executionPlanSha,
      ) as Record<string, unknown> | null;
    return row ? mapPlanApprovalRow(row) : null;
  }

  /**
   * The newest `gate_plan` approval of a plan with these hashes on this base, from any revision. Who puts an approved
   * plan.yaml back has not made a new plan, so nobody has to approve it again.
   */
  findPlanApprovalByHashes(
    runId: string,
    query: { goalSpecSha: string; verificationPlanSha: string; executionPlanSha: string; baseSha: string },
  ): PlanApprovalRecord | null {
    const row = this.db
      .query(`
        SELECT * FROM plan_approvals
        WHERE run_id = ? AND gate_id = ? AND spec_sha = ? AND verification_plan_sha = ? AND execution_plan_sha = ? AND base_sha = ?
        ORDER BY id DESC
        LIMIT 1
      `)
      .get(runId, PLAN_GATE_ID, query.goalSpecSha, query.verificationPlanSha, query.executionPlanSha, query.baseSha) as Record<string, unknown> | null;
    return row ? mapPlanApprovalRow(row) : null;
  }

  /**
   * A revision that no group and no approval of this run has yet. Putting an approved plan back also takes up its old
   * revision again, so one more than the current revision can be taken already.
   */
  nextPlanRevision(runId: string): number {
    const row = this.db
      .query(`
        SELECT MAX(revision) AS last FROM (
          SELECT plan_revision AS revision FROM goal_runs WHERE run_id = ?1
          UNION ALL SELECT plan_revision FROM goal_groups WHERE run_id = ?1
          UNION ALL SELECT plan_revision FROM plan_approvals WHERE run_id = ?1
        )
      `)
      .get(runId) as { last: number | null } | null;
    return (row?.last ?? 0) + 1;
  }

  /** The newest `gate_plan` approval of a run, whatever is in the files now. */
  latestPlanApproval(runId: string): PlanApprovalRecord | null {
    const row = this.db
      .query("SELECT * FROM plan_approvals WHERE run_id = ? AND gate_id = ? ORDER BY id DESC LIMIT 1")
      .get(runId, PLAN_GATE_ID) as Record<string, unknown> | null;
    return row ? mapPlanApprovalRow(row) : null;
  }

  listPlanApprovals(goalId: string): PlanApprovalRecord[] {
    const rows = this.db
      .query("SELECT * FROM plan_approvals WHERE goal_id = ? ORDER BY id ASC")
      .all(goalId) as Array<Record<string, unknown>>;
    return rows.map((row) => mapPlanApprovalRow(row));
  }

  /**
   * All or none. A finding is the same when its run, group, initiative, build, file and text are, so it does no harm to
   * record it again after a crash. A group that is built again in the same initiative has another `integratedSha`.
   */
  recordSettledFindings(findings: Array<Omit<SettledFindingRecord, "id" | "createdAt" | "filePath"> & { filePath?: string | null }>): void {
    const createdAt = this.now().toISOString();
    this.db
      .transaction(() => {
        for (const f of findings) {
          const filePath = f.filePath ?? null;
          const integratedSha = f.integratedSha ?? null;
          const preventableAt = f.preventableAt ?? null;
          const rootCauseFingerprint = f.rootCauseFingerprint ?? null;
          const rootCauseCategory = f.rootCauseCategory ?? null;
          const res = this.db
            .query(`
              INSERT INTO settled_findings (
                run_id, goal_id, group_id, initiative_id, summary, file_path, integrated_sha, preventable_at, root_cause_fingerprint, root_cause_category, created_at
              )
              SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
              WHERE NOT EXISTS (
                SELECT 1 FROM settled_findings
                WHERE run_id = ? AND group_id = ? AND initiative_id = ? AND summary = ? AND file_path IS ? AND integrated_sha IS ?
              )
            `)
            .run(
              f.runId, f.goalId, f.groupId, f.initiativeId, f.summary, filePath, integratedSha, preventableAt, rootCauseFingerprint, rootCauseCategory, createdAt,
              f.runId, f.groupId, f.initiativeId, f.summary, filePath, integratedSha,
            );
          if (res.changes === 0 && (preventableAt !== null || rootCauseFingerprint !== null || rootCauseCategory !== null)) {
            this.db
              .query(`
                UPDATE settled_findings
                SET
                  preventable_at = COALESCE(preventable_at, ?),
                  root_cause_fingerprint = COALESCE(root_cause_fingerprint, ?),
                  root_cause_category = COALESCE(root_cause_category, ?)
                WHERE run_id = ? AND group_id = ? AND initiative_id = ? AND summary = ? AND file_path IS ? AND integrated_sha IS ?
              `)
              .run(preventableAt, rootCauseFingerprint, rootCauseCategory, f.runId, f.groupId, f.initiativeId, f.summary, filePath, integratedSha);
          }
        }
      })
      .immediate();
  }

  /** Records findings that every later builder is told about, also when their group never ends. See `appendProvisionalFindings`. */
  appendSettledFindings(runId: string, groupId: string, findings: SettledFindingInput[]): void {
    if (findings.length === 0) return;
    const goalId = this.runColumn(runId, "goal_id");
    if (!goalId) throw new RunError("settings", `There is no run '${runId}' to record findings for.`);
    const group = this.db
      .query("SELECT initiative_id FROM goal_groups WHERE run_id = ? AND group_id = ? ORDER BY plan_revision DESC LIMIT 1")
      .get(runId, groupId) as { initiative_id: string } | null;
    const initiativeId = group?.initiative_id ?? this.runColumn(runId, "initiative_id")!;
    this.recordSettledFindings(findings.map(({ goalId: ofGoal, initiativeId: ofInitiative, summary, filePath, preventableAt, rootCauseFingerprint, rootCauseCategory }) => (
      { runId, groupId, goalId: ofGoal ?? goalId, initiativeId: ofInitiative ?? initiativeId, summary, filePath, preventableAt, rootCauseFingerprint, rootCauseCategory }
    )));
  }

  /** Records findings while their group is still being worked on: a pause does not lose them, and no other group sees them. */
  appendProvisionalFindings(runId: string, planRevision: number, groupId: string, initiativeId: string, findings: SettledFindingInput[]): void {
    if (findings.length === 0) return;
    if (!this.runColumn(runId, "goal_id")) throw new RunError("settings", `There is no run '${runId}' to record findings for.`);
    const createdAt = this.now().toISOString();
    this.transaction(() => {
      for (const { summary, filePath = null, category = null, preventableAt = null, rootCauseFingerprint = null, rootCauseCategory = null } of findings) {
        this.db
          .query(`
            INSERT INTO provisional_findings (
              run_id, plan_revision, group_id, initiative_id, file_path, category, summary, fingerprint, preventable_at, root_cause_fingerprint, root_cause_category, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(run_id, plan_revision, group_id, initiative_id, fingerprint) DO UPDATE SET
              preventable_at = COALESCE(provisional_findings.preventable_at, excluded.preventable_at),
              root_cause_fingerprint = COALESCE(provisional_findings.root_cause_fingerprint, excluded.root_cause_fingerprint),
              root_cause_category = COALESCE(provisional_findings.root_cause_category, excluded.root_cause_category)
          `)
          .run(
            runId, planRevision, groupId, initiativeId, filePath, category, summary, sha256Text(canonicalJson({ filePath, category, summary })),
            preventableAt, rootCauseFingerprint, rootCauseCategory, createdAt,
          );
      }
    });
  }

  private runFilter(runId: string, filter: ProvisionalFindingFilter): { where: string; values: Array<string | number> } {
    const columns: Array<[column: string, value: string | number | undefined]> = [
      ["run_id", runId],
      ["plan_revision", filter.planRevision],
      ["group_id", filter.groupId],
      ["initiative_id", filter.initiativeId],
    ];
    const given = columns.flatMap(([column, value]) => (value === undefined ? [] : [{ column, value }]));
    return { where: given.map((g) => `${g.column} = ?`).join(" AND "), values: given.map((g) => g.value) };
  }

  /** In the order in which they were recorded. */
  listProvisionalFindings(runId: string, filter: ProvisionalFindingFilter = {}): ProvisionalFindingRecord[] {
    const { where, values } = this.runFilter(runId, filter);
    const rows = this.db.query(`SELECT * FROM provisional_findings WHERE ${where} ORDER BY rowid ASC`).all(...values) as Array<Record<string, unknown>>;
    return rows.map(mapProvisionalFindingRow);
  }

  clearProvisionalFindings(runId: string, filter: ProvisionalFindingFilter = {}): void {
    const { where, values } = this.runFilter(runId, filter);
    this.db.query(`DELETE FROM provisional_findings WHERE ${where}`).run(...values);
  }

  /**
   * Marks a group as completed together with what was settled in it: a crash leaves both or neither. Its provisional
   * findings become settled ones. Without `opts` those are the ones of the group's own revision and initiative; what an
   * earlier try under another revision or initiative left behind stays provisional. All of them get the commit that this
   * build has in the goal's branch, for `listSettledFindingsByBuildShas`.
   */
  completeGroupWithFindings(
    group: Omit<GoalGroupRecord, "updatedAt">,
    findings: SettledFindingInput[],
    opts: { planRevision?: number; initiativeId?: string } = {},
  ): GoalGroupRecord {
    const { runId, groupId } = group;
    const own = { groupId, planRevision: opts.planRevision ?? group.planRevision, initiativeId: opts.initiativeId ?? group.initiativeId };
    return this.transaction(() => {
      const completed = this.upsertGroup({ ...group, status: "completed" });
      const rawSettled: SettledFindingInput[] = [...this.listProvisionalFindings(runId, own), ...findings];
      // Merge duplicate (filePath, summary) entries before promotion so an earlier unattributed row never suppresses a later attributed duplicate
      const mergedByKey = new Map<string, SettledFindingInput>();
      for (const item of rawSettled) {
        const dedupeKey = canonicalJson({ filePath: item.filePath ?? null, summary: item.summary });
        const prev = mergedByKey.get(dedupeKey);
        if (!prev) {
          mergedByKey.set(dedupeKey, { ...item });
        } else {
          mergedByKey.set(dedupeKey, {
            ...prev,
            goalId: prev.goalId ?? item.goalId,
            initiativeId: prev.initiativeId ?? item.initiativeId,
            preventableAt: prev.preventableAt ?? item.preventableAt,
            rootCauseFingerprint: prev.rootCauseFingerprint ?? item.rootCauseFingerprint,
            rootCauseCategory: prev.rootCauseCategory ?? item.rootCauseCategory,
          });
        }
      }
      const settled = [...mergedByKey.values()];
      if (settled.length > 0) {
        const runGoalId = this.runColumn(runId, "goal_id");
        const integratedSha = completed.integratedSha ?? completed.headSha;
        this.recordSettledFindings(
          settled.map(({ goalId = runGoalId, initiativeId = group.initiativeId, summary, filePath, preventableAt, rootCauseFingerprint, rootCauseCategory }) => {
            if (!goalId) throw new RunError("settings", `There is no run '${runId}' to record findings for.`);
            return { runId, goalId, groupId, initiativeId, summary, filePath, integratedSha, preventableAt, rootCauseFingerprint, rootCauseCategory };
          }),
        );
      }
      this.clearProvisionalFindings(runId, own);
      return completed;
    });
  }

  /** Only what completed groups settled, and what `appendSettledFindings` recorded. Provisional findings are never in it. */
  listSettledFindingsForRun(runId: string): SettledFindingRecord[] {
    return this.settledFindings(runId);
  }

  /** The same, of these groups only: a group that is built next to others is told what is settled in the code it starts from. */
  listSettledFindingsForGroups(runId: string, groupIds: Iterable<string>): SettledFindingRecord[] {
    return this.settledFindings(runId, "group_id IN (SELECT value FROM json_each(?))", JSON.stringify([...groupIds]));
  }

  /**
   * The same, of these initiatives of groups. A group that is planned again gets a new one. A group that is only built
   * again keeps it, so to know what is settled in some code, ask `listSettledFindingsByBuildShas`.
   */
  listSettledFindingsForInitiatives(runId: string, sources: Iterable<{ groupId: string; initiativeId: string }>): SettledFindingRecord[] {
    return this.settledFindings(
      runId,
      "(group_id, initiative_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))",
      JSON.stringify([...sources].map((s) => [s.groupId, s.initiativeId])),
    );
  }

  /**
   * What was settled in exactly these builds, whichever groups or repairs they are of: `integratedSha` of a completed group,
   * or its `headSha` when it was built in the goal's own branch. What a build settled that the branch was taken back from is
   * not in it, also when the same group was built again since. The same words about the same file are there once.
   */
  listSettledFindingsByBuildShas(runId: string, buildShas: Iterable<string>): SettledFindingRecord[] {
    return this.settledFindingsOnce("file_path, summary", runId, "integrated_sha IN (SELECT value FROM json_each(?))", JSON.stringify([...buildShas]));
  }

  /** What several builds of a group settled in the same words is there once. */
  private settledFindings(runId: string, where = "TRUE", ...values: string[]): SettledFindingRecord[] {
    return this.settledFindingsOnce("group_id, summary, file_path", runId, where, ...values);
  }

  /** In the order in which they were recorded, and of those that are the same in `columns` the first. */
  private settledFindingsOnce(columns: string, runId: string, where: string, ...values: string[]): SettledFindingRecord[] {
    const rows = this.db
      .query(`
        SELECT * FROM settled_findings
        WHERE id IN (SELECT MIN(id) FROM settled_findings WHERE run_id = ? AND ${where} GROUP BY ${columns})
        ORDER BY id ASC
      `)
      .all(runId, ...values) as Array<Record<string, unknown>>;
    return rows.map((row) => mapSettledFindingRow(row));
  }

  /** Without a `groupId` the note is for the whole goal. An empty one is refused: a note for one group would reach all. */
  addSteeringNote(input: { goalId: string; runId: string; groupId?: string | null; actor: string; note: string; now?: () => Date }): GoalSteeringNoteRecord {
    const text = (value: string, what: string): string => {
      const trimmed = value.trim();
      if (!trimmed) throw new RunError("settings", `The ${what} of a steering note must not be empty.`);
      return trimmed;
    };
    const record = {
      goalId: input.goalId,
      runId: input.runId,
      groupId: input.groupId === undefined || input.groupId === null ? null : text(input.groupId, "group"),
      actor: text(input.actor, "actor"),
      note: text(input.note, "text"),
      createdAt: (input.now ?? this.now)().toISOString(),
    };
    const res = this.db
      .query("INSERT INTO goal_steering_notes (goal_id, run_id, group_id, actor, note, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(record.goalId, record.runId, record.groupId, record.actor, record.note, record.createdAt);
    return { id: Number(res.lastInsertRowid), ...record, consumedAt: null, consumedByGroup: null };
  }

  /** The oldest first. With `groupId` those for that group and for the whole goal, with null only the latter, and without it all. */
  listSteeringNotes(runId: string, opts: { groupId?: string | null; onlyUnconsumed?: boolean } = {}): GoalSteeringNoteRecord[] {
    const { groupId, onlyUnconsumed } = opts;
    const rows = this.db
      .query(`
        SELECT * FROM goal_steering_notes
        WHERE run_id = ? ${groupId === undefined ? "" : "AND (group_id = ? OR group_id IS NULL)"} ${onlyUnconsumed ? "AND consumed_at IS NULL" : ""}
        ORDER BY id ASC
      `)
      .all(runId, ...(groupId === undefined ? [] : [groupId])) as Array<Record<string, unknown>>;
    return rows.map(mapSteeringNoteRow);
  }

  /** How many of these notes this call consumed. One that was consumed before keeps its time and its group. */
  consumeSteeringNotes(runId: string, noteIds: number[], consumedByGroup: string, now: () => Date = this.now): number {
    if (!consumedByGroup.trim()) throw new RunError("settings", "The group that consumes steering notes must not be empty.");
    const consumedAt = now().toISOString();
    return this.transaction(() =>
      this.db
        .query("UPDATE goal_steering_notes SET consumed_at = ?, consumed_by_group = ? WHERE run_id = ? AND consumed_at IS NULL AND id IN (SELECT value FROM json_each(?))")
        .run(consumedAt, consumedByGroup, runId, JSON.stringify(noteIds)).changes,
    );
  }

  recordObserverEvent(
    input: Omit<GoalObserverEventRecord, "id" | "createdAt" | "hint" | "suggestedPlanAdjustment"> & { hint?: string | null; suggestedPlanAdjustment?: string | null; now?: () => Date },
  ): GoalObserverEventRecord {
    const { now = this.now, ...event } = input;
    const record = { ...event, hint: event.hint ?? null, suggestedPlanAdjustment: event.suggestedPlanAdjustment ?? null, createdAt: now().toISOString() };
    const res = this.db
      .query(`
        INSERT INTO goal_observer_events (
          goal_id, run_id, plan_revision, group_id, mode, action, reason, hint, suggested_plan_adjustment, invoked_llm, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.goalId, record.runId, record.planRevision, record.groupId, record.mode, record.action, record.reason,
        record.hint, record.suggestedPlanAdjustment, record.invokedLlm ? 1 : 0, record.createdAt,
      );
    return { id: Number(res.lastInsertRowid), ...record };
  }

  /** The oldest first. */
  listObserverEvents(runId: string, opts: { planRevision?: number; groupId?: string } = {}): GoalObserverEventRecord[] {
    const { where, values } = this.runFilter(runId, { planRevision: opts.planRevision, groupId: opts.groupId });
    const rows = this.db.query(`SELECT * FROM goal_observer_events WHERE ${where} ORDER BY id ASC`).all(...values) as Array<Record<string, unknown>>;
    return rows.map(mapObserverEventRow);
  }

  /**
   * Keeps what a person had to correct or what failed. Only what `GOAL_FRICTION_METADATA` names is taken, so no text of a
   * project gets into it. With a `subjectSha` the same event is kept once: looking at the same commit again is no new trouble.
   */
  recordFrictionEvent(input: {
    runId: string;
    goalId: string;
    groupId?: string | null;
    eventKind: GoalFrictionEventKind;
    problemCode?: string | null;
    metadata?: GoalFrictionMetadata;
  } & FindingAttribution): GoalFrictionEventRecord {
    const refuse = (what: string): never => {
      throw new RunError("settings", `A friction event cannot be kept: ${what}.`);
    };
    const { runId, goalId, groupId = null, eventKind, problemCode = null, preventableAt = null, rootCauseFingerprint = null, rootCauseCategory = null } = input;
    if (!GOAL_FRICTION_EVENT_KINDS.includes(eventKind)) refuse(`its kind is none of ${GOAL_FRICTION_EVENT_KINDS.join(", ")}`);
    // The codes of a group's delivery (`PR_CLOSED`) are no `ProblemCode`
    if (problemCode !== null && !isProblemCode(problemCode) && !/^[A-Z][A-Z_]{1,39}$/.test(problemCode)) refuse("its problem code is unknown");
    if (preventableAt !== null && !PREVENTABLE_AT.includes(preventableAt)) refuse("nobody knows where it could be prevented");
    if (rootCauseCategory !== null && !ROOT_CAUSE_CATEGORIES.includes(rootCauseCategory)) refuse("its category is unknown");
    if (rootCauseFingerprint !== null && !/^[0-9a-f]{16}$/.test(rootCauseFingerprint)) refuse("its fingerprint is not one");
    const metadata = Object.fromEntries(Object.entries(input.metadata ?? {}).filter(([, value]) => value !== undefined)) as GoalFrictionMetadata;
    for (const [name, value] of Object.entries(metadata)) {
      const allowed = Object.hasOwn(GOAL_FRICTION_METADATA, name) ? GOAL_FRICTION_METADATA[name as keyof typeof GOAL_FRICTION_METADATA] : refuse("its metadata has an unknown field");
      const isValid =
        allowed === "flag" ? typeof value === "boolean"
        : allowed === "count" ? isCount(value)
        : allowed === "sha" ? typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)
        : (allowed as readonly unknown[]).includes(value);
      if (!isValid) refuse(`'${name}' of its metadata has a value that is not allowed`);
    }
    const metadataJson = canonicalJson(metadata);
    return this.transaction(() => {
      if (metadata.subjectSha) {
        const known = this.db
          .query(`
            SELECT * FROM goal_friction_events
            WHERE run_id = ? AND goal_id = ? AND group_id IS ? AND event_kind = ? AND problem_code IS ? AND root_cause_fingerprint IS ? AND metadata_json = ?
          `)
          .get(runId, goalId, groupId, eventKind, problemCode, rootCauseFingerprint, metadataJson) as Record<string, unknown> | null;
        if (known) return mapFrictionEventRow(known);
      }
      const row = this.db
        .query(`
          INSERT INTO goal_friction_events (
            run_id, goal_id, group_id, event_kind, problem_code, root_cause_fingerprint, root_cause_category, preventable_at, metadata_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          RETURNING *
        `)
        .get(runId, goalId, groupId, eventKind, problemCode, rootCauseFingerprint, rootCauseCategory, preventableAt, metadataJson, this.now().toISOString()) as Record<string, unknown>;
      return mapFrictionEventRow(row);
    });
  }

  /** The oldest first, of all runs of the goal. */
  listFrictionEvents(opts: { goalId?: string; runId?: string; eventKind?: GoalFrictionEventKind } = {}): GoalFrictionEventRecord[] {
    const rows = this.db
      .query("SELECT * FROM goal_friction_events WHERE goal_id = COALESCE(?, goal_id) AND run_id = COALESCE(?, run_id) AND event_kind = COALESCE(?, event_kind) ORDER BY id ASC")
      .all(opts.goalId ?? null, opts.runId ?? null, opts.eventKind ?? null) as Array<Record<string, unknown>>;
    return rows.map(mapFrictionEventRow);
  }

  /** What was spent on each engine: that of the group a call was made for. Together it is what `totalCommittedSpendUsd` says. */
  spendByEngine(runId: string): Record<string, number> {
    const rows = this.db
      .query(`
        SELECT COALESCE(
                 (SELECT g.engine FROM goal_groups g WHERE g.run_id = e.run_id AND g.group_id = e.group_id AND g.plan_revision = e.plan_revision),
                 (SELECT g.engine FROM goal_groups g WHERE g.run_id = e.run_id AND g.group_id = e.group_id ORDER BY g.plan_revision DESC LIMIT 1),
                 CASE e.group_id WHEN '${DEFAULT_GROUP_ID}' THEN 'sdd-full' WHEN '__architect__' THEN 'architect' ELSE 'other' END
               ) AS engine,
               SUM(CASE WHEN e.status = 'pending' THEN e.reserved_usd ELSE e.settled_usd END) AS usd
        FROM effects e
        WHERE e.run_id = ?
        GROUP BY 1
        HAVING usd > 0
        ORDER BY 1
      `)
      .all(runId) as Array<{ engine: string; usd: number }>;
    return Object.fromEntries(rows.map(({ engine, usd }) => [engine, roundUsd(usd)]));
  }

  /** Once for each run, final status and candidate; what is there already stays as it is. True: this call wrote it. */
  recordDeliveryHistory(input: Omit<GoalDeliveryHistoryRecord, "id" | "recordedAt" | "deliveredOutcomeCount">): boolean {
    const deliveredOutcomes = [...new Set(input.deliveredOutcomes)].sort();
    return this.db
      .query(`
        INSERT INTO goal_delivery_history (
          run_id, goal_id, plan_revision, delivery_mode, final_status, candidate_sha, verified_base_sha, verification_plan_sha,
          delivered_outcomes_json, delivered_outcome_count, total_spent_usd, engine_spend_json, repairs_used, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT DO NOTHING
      `)
      .run(
        input.runId, input.goalId, input.planRevision, input.deliveryMode, input.finalStatus, input.candidateSha, input.verifiedBaseSha, input.verificationPlanSha,
        JSON.stringify(deliveredOutcomes), deliveredOutcomes.length, input.totalSpentUsd, canonicalJson(input.engineSpend), input.repairsUsed, this.now().toISOString(),
      ).changes > 0;
  }

  /** The oldest first. */
  listDeliveryHistory(goalId?: string): GoalDeliveryHistoryRecord[] {
    const rows = this.db.query("SELECT * FROM goal_delivery_history WHERE goal_id = COALESCE(?, goal_id) ORDER BY id ASC").all(goalId ?? null) as Array<Record<string, unknown>>;
    return rows.map(mapDeliveryHistoryRow);
  }

  /** Saves a run as handed over or delivered together with what it had cost and proven: a crash leaves both or neither. */
  finishRun(run: GoalRunRecord & { status: GoalDeliveryHistoryRecord["finalStatus"] }, proofs: OutcomeProofRecord[]): GoalRunRecord {
    return this.transaction(() => {
      const saved = this.upsertRun(run);
      const { goalId, runId, planRevision } = saved;
      const deliveryMode = saved.deliveryMode ?? "local_handoff";
      this.recordDeliveryHistory({
        goalId, runId, planRevision, deliveryMode, finalStatus: run.status,
        // With a pull request for each group there is no candidate of the whole goal, only the commit that has all of them
        candidateSha: saved.candidateSha ?? saved.mergedSha ?? null, verifiedBaseSha: saved.verifiedBaseSha, verificationPlanSha: saved.verificationPlanSha,
        deliveredOutcomes: proofs.filter((p) => p.verdict === "PASS").map((p) => p.outcomeId),
        totalSpentUsd: this.totalCommittedSpendUsd(runId), engineSpend: this.spendByEngine(runId),
        // There the repairs are counted with the groups
        repairsUsed: saved.repairsUsed + (deliveryMode === "mode_a_prs" ? this.listGroups(runId, planRevision).reduce((sum, g) => sum + g.repairsUsed, 0) : 0),
      });
      return saved;
    });
  }

  /**
   * Sets aside the room for one recording and writes down who makes it, both or neither. In one `BEGIN IMMEDIATE`, so groups
   * and processes that ask at the same time get at most one recording for each run and cluster, and never more than the
   * limits together. The unique index of the table says the same once more. Call it before the pending folder is made.
   */
  reserveEvidenceRecording(input: EvidenceReservationInput & { recordingId?: string }): EvidenceReservation {
    const { runId, goalId, groupId = null, clusterFingerprint, mode, pendingDir, reserveBytes, maxVideosPerRun, maxTotalBytes, passLimits, pid = process.pid } = input;
    if (![reserveBytes, maxVideosPerRun, maxTotalBytes, ...(passLimits ? [passLimits.maxVideos, passLimits.maxBytes] : [])].every(isCount) || reserveBytes === 0) throw new RunError("settings", "The limits of recordings are whole numbers of 0 or more, and a recording needs some room.");
    const processStartTime = input.processStartTime === undefined ? getProcessStartTime(pid) : input.processStartTime; // `ps` can take seconds, so not in the transaction
    return this.transaction((): EvidenceReservation => {
      const { taken, used, bytes, pass_used: passUsed, pass_bytes: passBytes } = this.db
        .query(`
          SELECT COALESCE(SUM(cluster_fingerprint = ?), 0) AS taken, COUNT(*) AS used,
                 COALESCE(SUM(CASE WHEN status = 'promoted' THEN artifact_bytes ELSE reserved_bytes END), 0) AS bytes,
                 COALESCE(SUM(cluster_fingerprint LIKE 'pass:%'), 0) AS pass_used,
                 COALESCE(SUM(CASE WHEN cluster_fingerprint NOT LIKE 'pass:%' THEN 0 WHEN status = 'promoted' THEN artifact_bytes ELSE reserved_bytes END), 0) AS pass_bytes
          FROM evidence_recordings
          WHERE run_id = ? AND status IN ('recording', 'promoted', 'quarantined')
        `)
        .get(clusterFingerprint, runId) as { taken: number; used: number; bytes: number; pass_used: number; pass_bytes: number };
      if (taken > 0) return { allowed: false, reason: "already_captured" };
      if (passLimits && passUsed >= passLimits.maxVideos) return { allowed: false, reason: "pass_video_count_quota" };
      if (passLimits && passBytes + reserveBytes > passLimits.maxBytes) return { allowed: false, reason: "pass_bytes_quota" };
      if (used >= maxVideosPerRun) return { allowed: false, reason: "video_count_quota" };
      if (bytes + reserveBytes > maxTotalBytes) return { allowed: false, reason: "bytes_quota" };
      const recordingId = input.recordingId ?? crypto.randomUUID();
      const at = this.now().toISOString();
      this.db
        .query(`
          INSERT INTO evidence_recordings (
            recording_id, run_id, goal_id, group_id, cluster_fingerprint, mode, status, pending_dir, reserved_bytes, artifact_bytes, pid, process_start_time, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'recording', ?, ?, 0, ?, ?, ?, ?)
        `)
        .run(recordingId, runId, goalId, groupId, clusterFingerprint, mode, pendingDir, reserveBytes, pid, processStartTime, at, at);
      return { allowed: true, recordingId };
    });
  }

  /** Before the finished file is moved to its place: which file that is. After a crash in between, `reconcileStaleRecordings` knows it by that. */
  noteEvidenceArtifact(input: { recordingId: string; artifactPath: string; artifactBytes: number; sha256: string }): void {
    this.settleRecording(input.recordingId, "artifact_path = ?, artifact_bytes = ?, sha256 = ?", [input.artifactPath, input.artifactBytes, input.sha256], input.artifactBytes);
  }

  /** The file is in its place. From now on its real size counts, and it stays the only recording of its cluster. */
  promoteEvidenceRecording(input: { recordingId: string; artifactPath: string; artifactBytes: number; sha256: string }): void {
    this.settleRecording(input.recordingId, "status = 'promoted', artifact_path = ?, artifact_bytes = ?, sha256 = ?, reserved_bytes = 0", [input.artifactPath, input.artifactBytes, input.sha256], input.artifactBytes);
  }

  /** Reconciler variant: promotes atomically only if still in `recording`, returning false if another reconciler already settled it. */
  tryPromoteEvidenceRecording(input: { recordingId: string; artifactPath: string; artifactBytes: number; sha256: string }): boolean {
    if (!isCount(input.artifactBytes) || input.artifactBytes === 0) return false;
    return this.transaction(() => {
      const { changes } = this.db
        .query(
          "UPDATE evidence_recordings SET status = 'promoted', artifact_path = ?, artifact_bytes = ?, sha256 = ?, reserved_bytes = 0, updated_at = ? WHERE recording_id = ? AND status = 'recording' AND reserved_bytes >= ?",
        )
        .run(input.artifactPath, input.artifactBytes, input.sha256, this.now().toISOString(), input.recordingId, input.artifactBytes);
      return changes > 0;
    });
  }

  private settleRecording(recordingId: string, change: string, values: Array<string | number>, artifactBytes: number): void {
    if (!isCount(artifactBytes) || artifactBytes === 0) throw new RunError("environment", `Recording '${recordingId}' has no content.`);
    const { changes } = this.db
      .query(`UPDATE evidence_recordings SET ${change}, updated_at = ? WHERE recording_id = ? AND status = 'recording' AND reserved_bytes >= ?`)
      .run(...values, this.now().toISOString(), recordingId, artifactBytes);
    if (changes === 0) throw new RunError("environment", `Recording '${recordingId}' is not under way any more, or is larger than the room that was set aside for it.`);
  }

  /** Marks a recording quarantined when its container could not be removed; keeps reserved_bytes and pending_dir protected from cleanup. */
  quarantineEvidenceRecording(recordingId: string): boolean {
    return this.db
      .query("UPDATE evidence_recordings SET status = 'quarantined', updated_at = ? WHERE recording_id = ? AND status = 'recording'")
      .run(this.now().toISOString(), recordingId).changes > 0;
  }

  /** Gives its room and its cluster back. One that is finished stays: false. */
  failEvidenceRecording({ recordingId, status }: { recordingId: string; status: "failed" | "abandoned" }): boolean {
    return this.db
      .query("UPDATE evidence_recordings SET status = ?, reserved_bytes = 0, artifact_path = NULL, artifact_bytes = 0, sha256 = NULL, updated_at = ? WHERE recording_id = ? AND status = 'recording'")
      .run(status, this.now().toISOString(), recordingId).changes > 0;
  }

  /** For a finished recording whose file is gone or is not what was recorded. Its room and its place are free again. The caller has looked. */
  giveUpLostRecording(recordingId: string): boolean {
    return this.db
      .query("UPDATE evidence_recordings SET status = 'abandoned', reserved_bytes = 0, artifact_path = NULL, artifact_bytes = 0, sha256 = NULL, updated_at = ? WHERE recording_id = ? AND status = 'promoted'")
      .run(this.now().toISOString(), recordingId).changes > 0;
  }

  /** The oldest first. */
  listEvidenceRecordings(filter: { runId?: string; status?: string } = {}): EvidenceRecordingRecord[] {
    const rows = this.db
      .query("SELECT * FROM evidence_recordings WHERE run_id = COALESCE(?, run_id) AND status = COALESCE(?, status) ORDER BY rowid ASC")
      .all(filter.runId ?? null, filter.status ?? null) as Array<Record<string, unknown>>;
    return rows.map(mapEvidenceRecordingRow);
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  writeQuarantinePatch(tag: string, patchContent: string | Uint8Array): string {
    const dir = path.join(this.stateDir, "quarantine");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${sanitizeSegment(tag)}-${Date.now()}.patch`);
    // As a whole or not at all. Bytes, because a patch can have lines that are not UTF-8
    fs.writeFileSync(`${file}.tmp`, patchContent);
    fs.renameSync(`${file}.tmp`, file);
    return file;
  }
}
