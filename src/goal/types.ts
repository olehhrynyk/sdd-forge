import type { ProblemCode } from "../factory/problems.ts";
import type { ToolRunReceipt } from "../run-evidence.ts";

export type GoalStatus =
  | "PREFLIGHT"
  | "PLANNING"
  | "PLAN_GATE"
  | "EXECUTING"
  | "INTEGRATING"
  | "READY_FOR_VERIFICATION"
  | "VERIFYING"
  | "VERIFIED"
  | "HANDED_OFF"
  | "PR_OPEN"
  | "MERGED"
  | "POST_MERGE_VERIFYING"
  | "DELIVERED"
  | "REPAIR_PENDING"
  | "INCONCLUSIVE"
  | "PAUSED"
  | "WAITING_FOR_HUMAN"
  | "PAUSED_VENDOR_LIMIT"
  | "BUDGET_EXCEEDED"
  | "ENVIRONMENT_FAILURE"
  | "UNKNOWN_EFFECT"
  | "FAILED"
  | "CANCELLED";

export type VerificationKind =
  | "command"
  | "test"
  | "qa_browser"
  | "data_reconcile"
  | "metric"
  | "human_signoff";

export type CrossVendorPolicy = "enforce" | "prefer" | "off";
/** When the observer looks at a group: once something fails again (`fast_path`), after any failure, or every time it is asked. */
export type ObserverMode = "fast_path" | "adaptive" | "every_step";

export interface OutcomeMetricConstraint {
  metric: string;
  operator: "<" | "<=" | ">" | ">=" | "==";
  threshold: number;
  unit?: string;
  population?: string;
}

export interface GoalOutcomeIntent {
  id: string;
  description: string;
  verification_kind: VerificationKind;
  assertions?: string[];
  metric?: OutcomeMetricConstraint;
  fixture_constraints?: string[];
  min_tests_executed?: number;
  /** Defaults to true for deterministic repo checks; set false for live mutable external systems. */
  cacheable_by_tree?: boolean;
}

export interface GoalRoleModelOverride {
  driver?: string;
  model?: string;
  effort?: string;
}

export interface GoalPolicyConfig {
  cross_vendor_review?: CrossVendorPolicy;
  allow_same_vendor_review?: boolean;
  max_task_repairs?: number;
  max_base_refreshes?: number;
  max_cost_usd?: number;
  max_wall_minutes?: number;
  /** How many independent `direct-fix` groups may be built at the same time. 1 when left out. Not `factory.max_parallel_workers`. */
  max_parallel_groups?: number;
  /** `fast_path` when left out. */
  observer_mode?: ObserverMode;
  /** Lets an agent resolve merge conflicts, with a review of what it did. False when left out: a person does it. */
  auto_resolve_conflicts?: boolean;
  /** Whether an agent of another vendor is asked when a reviewer blocks the same work twice. Left out: the project decides, and it is on by default. */
  review_tie_breaker?: boolean;
  /**
   * For how many hours an approval counts that lets a candidate leave (`gate_open_pr`, `gate_6_promote`). When nothing was
   * done with it by then, somebody has to approve again. Left out: it counts for as long as the candidate is the same.
   */
  approval_ttl_hours?: number;
  /** `contained`: everything of this goal runs in containers. `host` says nothing when the computer or the project requires them: then it is an error. */
  isolation?: "host" | "contained";
  /** The name of a computer in `remotes.yaml` of this one. Everything of this goal runs in containers there. Never an address. */
  remote_node?: string;
}

/**
 * A question for a system outside of the project. What answers it, where that is and with which credentials is only in
 * `resolvers.yaml` of the computer (`resolver-registry.ts`). Approving the plan lets it be asked.
 */
export interface GoalResolverRequest {
  /** Of an entry in `resolvers.yaml`. */
  id: string;
  /** The name that `resolver_refs` of a group uses. `id` when left out; needed when a goal asks the same resolver twice. */
  ref?: string;
  /** Of an `mcp` resolver: one of its `allowed_tools`. */
  tool?: string;
  /** Of an `http` resolver: below its `base_url`, and one of its `allowed_paths`. */
  path?: string;
  query?: string | Record<string, unknown>;
  /** True when left out: without an answer no group begins. */
  required?: boolean;
}

export interface GoalSpec {
  schema_version: 1;
  id: string;
  title: string;
  goal: string;
  expected_outcomes: GoalOutcomeIntent[];
  inputs?: string[];
  policy?: GoalPolicyConfig;
  role_models?: Record<string, GoalRoleModelOverride>;
  base_branch?: string;
  /** Needs a `plan.yaml`: nobody is asked before its approval. */
  resolvers?: GoalResolverRequest[];
}

export type StructuredReporterKind = "bun-junit" | "junit-xml" | "json-summary" | "none";

export interface PinnedCheckerBlob {
  /** Repo-relative path to restore into the detached verification worktree. */
  path: string;
  /** Git blob SHA pinned at plan approval (`git hash-object`). */
  blob_sha: string;
}

/** A program that has to run while a check does. It gets a free port of this computer, and `${PORT}` stands for it. */
export interface ServiceHarnessSpec {
  /** Run directly, without a shell, in the checkout that is verified. */
  start_argv: string[];
  /** On this computer only. The service is ready once this answers with 2xx or 3xx. The check gets its origin as `SDD_SERVICE_URL` and full URL as `SDD_SERVICE_READINESS_URL`. */
  readiness_url?: string;
  /** Without a `readiness_url`: the service is ready once it accepts a connection on its port. */
  readiness_tcp_port?: boolean;
  /** The variable the port is in, next to `SDD_SERVICE_PORT`. `PORT` when left out. */
  port_env?: string;
  /** 15000 when left out. */
  ready_timeout_ms?: number;
  /** For the service only. The check has `env_values` of its own. */
  env_values?: Record<string, string>;
}

export interface VerificationBinding {
  outcome_id: string;
  verification_kind: VerificationKind;
  /** Command argv array (executed directly without shell piping so exit codes are never masked). */
  argv?: string[];
  /** Exact test IDs or test file paths that must execute and pass. */
  test_ids?: string[];
  /** Structured reporter kind and relative output file path (avoids stdout tail truncation). */
  reporter?: {
    kind: StructuredReporterKind;
    output_path: string;
  };
  /** Checker files and test configs restored from pinned git blobs before running. */
  pinned_checkers?: PinnedCheckerBlob[];
  /** Explicit non-secret env variable names allowed into verification (or fixed key=value pairs). */
  allow_env?: string[];
  env_values?: Record<string, string>;
  /** Inherited mechanical constraints from GoalOutcomeIntent (must not weaken user intent). */
  assertions?: string[];
  fixture_constraints?: string[];
  min_tests_executed?: number;
  metric?: OutcomeMetricConstraint;
  /** With a `service_harness` nothing is reused unless this is true. */
  cacheable_by_tree?: boolean;
  service_harness?: ServiceHarnessSpec;
  /** True only if human explicitly approved this binding (required when semantic translation is non-mechanical). */
  human_approved?: boolean;
  approved_by?: string;
  approved_at?: string;
}

export interface VerificationPlan {
  schema_version: 1;
  goal_id: string;
  spec_sha: string;
  bindings: VerificationBinding[];
}

export interface LoadedGoalBundle {
  goalDir: string;
  specPath: string;
  verificationPlanPath: string;
  spec: GoalSpec;
  specSha: string;
  verificationPlan: VerificationPlan | null;
  verificationPlanSha: string | null;
}

/**
 * `local_handoff` ends with a verified local branch; `mode_b_pr` publishes one pull request and observes its merge;
 * `mode_a_prs` publishes a pull request for each group, stacked where one group builds on another.
 */
export type GoalDeliveryMode = "local_handoff" | "mode_b_pr" | "mode_a_prs";
/** How far delivery got. Kept apart from `GoalStatus`, so an error during delivery never sends a goal back to building. */
export type GoalDeliveryPhase = "none" | "groups_active" | "pr_open" | "merged" | "post_merge_verifying" | "delivered";
/** Mode A: how far the delivery of one group got. Kept apart from `GoalGroupStatus`, which is about building it. */
export type GoalGroupDeliveryPhase = "none" | "verifying" | "verified_ready" | "publishing" | "pr_open" | "retarget_pending" | "merged";
/** `code-node` runs a command and `poc` one agent, both in a throwaway copy. They leave an artifact and never commit code. */
export type GoalGroupEngine = "sdd-full" | "direct-fix" | "code-node" | "poc";
/** `executed`: finished on a branch of its own, and not yet part of the goal's branch. */
export type GoalGroupStatus = "pending" | "executing" | "executed" | "completed" | "failed";

export interface GoalGroupDependency {
  from: string;
  reason: "artifact" | "approval" | "mutex";
  ref: string;
}

export interface GoalOssProposal {
  package: string;
  ecosystem: "npm" | "pip" | "cargo" | "binary";
  version: string;
  license: string;
  publisher?: string;
  registry_url?: string;
  integrity?: string;
  rationale: string;
}

/** A command that only reads. What it prints is the group's artifact. */
export interface CodeNodeSpec {
  /** Run directly, without a shell. */
  argv: string[];
  /** Restored from git before the command runs. */
  pinned_files?: PinnedCheckerBlob[];
  /** Variables that it gets from the caller's environment. None that may hold a secret or that changes what is executed. */
  allow_env?: string[];
  env_values?: Record<string, string>;
  /** 60000 when left out, and 300000 at most. */
  timeout_ms?: number;
  /** `markdown` when left out. `json` has to be valid. */
  artifact_format?: "json" | "markdown";
  /** 65536 when left out, and 262144 at most. */
  max_output_bytes?: number;
}

/** A spike of one agent. Its report is the group's artifact, and its code is thrown away. */
export interface PocSpec {
  /** `markdown` when left out. */
  artifact_format?: "markdown" | "json";
  /** 65536 when left out, and 262144 at most. */
  max_output_bytes?: number;
  /** Where the agent writes the report. `.sdd/poc-report.md` or `.sdd/poc-report.json` when left out. */
  report_path?: string;
}

export interface GoalGroupSpec {
  id: string;
  title: string;
  engine: GoalGroupEngine;
  objective: string;
  output_paths?: string[];
  file_hints?: string[];
  outcome_ids: string[];
  undo_tier?: "NO_UNDO" | "CLEANUP_UNDO" | "ONE_CLICK_UNDO";
  depends_on?: GoalGroupDependency[];
  max_files?: number;
  max_lines?: number;
  /** Always there with the engine `code-node`, and only then. */
  code_node?: CodeNodeSpec;
  /** Only with the engine `poc`. */
  poc?: PocSpec;
  /** Ids of lenses that its agents get in addition to those that its paths match. */
  specialist_lenses?: string[];
  /** Which `resolvers` of goal.yaml its agents get the answers of, by `ref` or `id`. Not with the engine `code-node`. */
  resolver_refs?: string[];
}

export interface GoalExecutionPlan {
  schema_version: 1;
  goal_id: string;
  spec_sha: string;
  verification_plan_sha: string;
  delivery_mode: GoalDeliveryMode;
  /** The goal in the Architect's words, so a person sees what was misunderstood before they approve. */
  intent_restatement?: string;
  /** What the plan takes for granted and what nobody has answered yet. */
  assumptions_and_unknowns?: string[];
  oss_proposals?: GoalOssProposal[];
  /** Outcomes that no group brings about alone. They are verified on the whole goal, after all groups are in. */
  whole_goal_outcome_ids?: string[];
  groups: GoalGroupSpec[];
}

/** A pull request as the provider reports it, without a verdict: another target or head than expected is for the caller to judge. */
export interface ObservedGroupPr {
  id: string;
  url: string;
  state: "open" | "closed" | "merged";
  repository: string;
  /** Another one than `repository` for a pull request from a fork. */
  sourceRepository: string;
  sourceBranch: string;
  headSha: string;
  targetBranch: string;
  targetSha: string | null;
  mergeCommitSha: string | null;
  squashCommitSha: string | null;
  draft: boolean;
}

export interface GroupMergeEvidence {
  prId: string;
  prUrl: string;
  provider: "github" | "gitlab";
  repository: string;
  targetBranch: string;
  sourceBranch: string;
  headSha: string;
  mergeCommitSha: string | null;
  squashCommitSha: string | null;
  /** The commit that is known to be in the target branch. */
  verifiedMergeSha: string;
  observedAt: string;
}

/** Written before a group is pushed and its pull request is opened, so a crash in the middle does not open a second one. */
export interface GroupPublicationIntent {
  attempt: number;
  deliveryBranchName: string;
  candidateSha: string;
  candidateTreeSha: string;
  verifiedBaseSha: string;
  targetBranch: string;
  stackParentGroupId: string | null;
  stackParentHeadSha: string | null;
  draft: boolean;
  provider: "github" | "gitlab";
  repository: string;
  remote: string;
  approvalId: string;
  createdAt: string;
}

/** Written before the candidate of a group is brought onto a new base, so a crash in the middle is counted once. */
export interface GroupRefreshIntent {
  attempt: number;
  oldCandidateSha: string;
  oldVerifiedBaseSha: string;
  newBaseSha: string;
  expectedTreeSha: string;
  parentMergedSha: string | null;
  createdAt: string;
}

/** Written before a published group gets a new head and a new target. `stage` says what the provider has been told already. */
export interface GroupRetargetIntent {
  attempt: number;
  prId: string;
  provider: "github" | "gitlab";
  repository: string;
  remote: string;
  oldTargetBranch: string;
  newTargetBranch: string;
  oldHeadSha: string;
  newHeadSha: string;
  newBaseSha: string;
  parentMergedSha: string | null;
  approvalId: string;
  stage: "prepared" | "head_pushed" | "target_updated" | "confirmed";
  updatedAt: string;
}

/** What is delivered, and where to. Frozen before the first group is published. */
export interface GoalDeliveryManifest {
  planRevision: number;
  specSha: string;
  verificationPlanSha: string;
  executionPlanSha: string;
  deliveryMode: GoalDeliveryMode;
  provider: "github" | "gitlab";
  repository: string;
  remote: string;
  baseBranch: string;
  requiredGroupIds: string[];
  wholeGoalOutcomeIds: string[];
  /** `engine` is left out in manifests from before there were engines that commit nothing. */
  groups: Array<{ id: string; groupHash: string; outcomeIds: string[]; dependsOn: GoalGroupDependency[]; engine?: GoalGroupEngine }>;
  frozenAt: string;
}

/** The commit of the base branch that has every group, for the verification of the whole goal. */
export interface PostMergeEvidence {
  mergedSha: string;
  baseBranch: string;
  remote: string;
  /** By group id. */
  groupMergeShas: Record<string, string>;
  verifiedAt: string;
}

/** Where the pull request of a group goes, or what it waits for. */
export type ModeAGroupTargetResolution =
  | { status: "ready"; targetBranch: string; stackParentGroupId: string | null; stackParentHeadSha: string | null; draft: boolean }
  | { status: "waiting"; reason: "diamond_wait" | "predecessor_unmerged" | "parent_unpublished" | "parent_not_ready"; waitingOnGroupIds: string[] };

/** The commit a group is built on, or what it waits for. */
export type ModeAGroupExecutionBaseResolution =
  | { status: "ready"; baseSha: string; stackParentGroupId: string | null; stackParentHeadSha: string | null }
  | { status: "waiting"; reason: "diamond_wait" | "predecessor_unmerged" | "parent_not_verified"; waitingOnGroupIds: string[] };

/** Mode A: the delivery of one group. The fields ending in `Json` are read and written with the helpers in store.ts. */
export interface GoalGroupDeliveryFields {
  deliveryPhase?: GoalGroupDeliveryPhase;
  deliveryAttempt?: number;
  deliveryBranchName?: string | null;
  deliveryWorktreeDir?: string | null;
  candidateSha?: string | null;
  candidateTreeSha?: string | null;
  verifiedBaseSha?: string | null;
  /** The group whose branch the pull request goes to. Null: it goes to the base branch. */
  stackParentGroupId?: string | null;
  stackParentHeadSha?: string | null;
  prId?: string | null;
  prUrl?: string | null;
  prHeadSha?: string | null;
  prBaseBranch?: string | null;
  prBaseSha?: string | null;
  mergedSha?: string | null;
  /** A `GroupMergeEvidence`. */
  mergeEvidenceJson?: string | null;
  /** JSON list of the pull requests this group gave up for another one. */
  supersededPrIdsJson?: string | null;
  /** A `GroupPublicationIntent`. */
  publicationIntentJson?: string | null;
  /** A `GroupRefreshIntent`. */
  refreshIntentJson?: string | null;
  /** A `GroupRetargetIntent`. */
  retargetIntentJson?: string | null;
  baseRefreshesUsed?: number;
  deliveryProblemCode?: string | null;
  deliveryProblemDetail?: string | null;
}

export interface GoalGroupRecord extends GoalGroupDeliveryFields {
  runId: string;
  planRevision: number;
  groupId: string;
  /** Digest of the group's definition and of the artifacts it depends on. */
  groupHash: string;
  engine: GoalGroupEngine;
  initiativeId: string;
  status: GoalGroupStatus;
  baseSha: string | null;
  headSha: string | null;
  treeSha: string | null;
  repairsUsed: number;
  /** SHA-256 of the artifacts of this group at `headSha`, by `ref`. Read and written with the helpers in store.ts. */
  artifactDigestsJson?: string | null;
  /** The folder and the branch of a group that is built next to others. */
  worktreeDir?: string | null;
  branchName?: string | null;
  /** The commit on the goal's branch that brought the group in. */
  integratedSha?: string | null;
  /** A `GoalIntegrationIntent`. Read and written with the helpers in store.ts. */
  integrationIntentJson?: string | null;
  /**
   * JSON list of the commits that `direct-fix` surely made for this group: checkpoints, reviewed edits and their merges. Only
   * `recordOwnCommits` in store.ts writes it. What else is between `baseSha` and `headSha` was put there by somebody.
   */
  ownCommitsJson?: string | null;
  updatedAt: string;
}

/** Approval of a plan before anything is built, so there is no candidate commit to bind it to. */
export interface PlanApprovalRecord {
  id: number;
  goalId: string;
  runId: string;
  gateId: string;
  planRevision: number;
  specSha: string;
  verificationPlanSha: string | null;
  executionPlanSha: string;
  /** The base commit of the run when it was approved. Null in approvals from before version 3 of the database. */
  baseSha?: string | null;
  /** The approved verification plan itself, so a later edit of the file can be compared with it. */
  verificationPlanJson?: string | null;
  /** Canonical JSON of what else was approved. For `gate_oss_adoption`: `approvedLockfileHashes`. */
  bindingJson?: string | null;
  actor: string;
  notes: string | null;
  approvedAt: string;
}

/** A blocking review finding that was settled in a completed group. */
export interface SettledFindingRecord extends FindingAttribution {
  id: number;
  runId: string;
  goalId: string;
  groupId: string;
  initiativeId: string;
  summary: string;
  filePath: string | null;
  /**
   * The build it was settled in: where its group is in the goal's branch, `integratedSha` or else `headSha` of the group.
   * Null when the group was not completed, and in findings from before the database had this column.
   */
  integratedSha?: string | null;
  createdAt: string;
}

/** A finding of a group that is not finished. Nobody is told about it until its group is completed. */
export interface ProvisionalFindingRecord extends FindingAttribution {
  runId: string;
  planRevision: number;
  groupId: string;
  initiativeId: string;
  filePath: string | null;
  category: string | null;
  summary: string;
  fingerprint: string;
  createdAt: string;
}

/** What a person tells the agents while a goal runs. */
export interface GoalSteeringNoteRecord {
  id: number;
  goalId: string;
  runId: string;
  /** Null: it is for the whole goal. */
  groupId: string | null;
  actor: string;
  note: string;
  createdAt: string;
  consumedAt: string | null;
  /** The group that was told. A note is consumed once, also one for the whole goal. */
  consumedByGroup: string | null;
}

export type ObserverAction = "continue" | "inject_hint" | "escalate_human";

export interface ObserverDecision {
  action: ObserverAction;
  reason: string;
  /** For the next worker. Always there with `inject_hint`. */
  hint?: string;
  /** For a person to read. It changes nothing: another plan needs `gate_plan` like any other. */
  suggestedPlanAdjustment?: string;
  /** Ids of lenses for the next worker. In the database they are in the `hint` column: see `encodeObserverHint`. */
  attachSpecialistLenses?: string[];
  invokedLlm: boolean;
}

export interface GoalObserverEventRecord {
  id: number;
  goalId: string;
  runId: string;
  planRevision: number;
  groupId: string;
  mode: ObserverMode;
  action: ObserverAction;
  reason: string;
  hint: string | null;
  suggestedPlanAdjustment: string | null;
  invokedLlm: boolean;
  createdAt: string;
}

export type EffectClass = "queryable" | "paid_llm";
export type EffectStatus = "pending" | "completed" | "abandoned" | "failed" | "unknown";

export interface EffectRecord {
  effectId: string;
  runId: string;
  planRevision: number;
  groupId: string;
  /** The initiative the money was spent for. A replanned group gets a new one. Null when nobody recorded it. */
  initiativeId?: string | null;
  stepId: string;
  attempt: number;
  inputDigest: string;
  effectClass: EffectClass;
  status: EffectStatus;
  pid: number | null;
  processStartTime: string | null;
  reservedUsd: number;
  /** What a tool that can go a little over its limit was told. Null for the others, and when nobody recorded it. */
  providerCapUsd?: number | null;
  settledUsd: number;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface PendingEditRecord {
  runId: string;
  planRevision: number;
  /** `default` when the goal has no groups. */
  groupId?: string;
  taskId: string;
  stage: string;
  baseSha: string;
  workDir: string;
  branchName: string;
  reviewedTreeSha: string;
  resultJson: string;
  updatedAt: string;
}

/** Written before a base refresh touches git, so a crash in the middle is counted once. */
export interface GoalRefreshIntent {
  oldHeadSha: string;
  targetBaseSha: string;
  expectedMergeTreeSha: string;
  createdAt: string;
}

/** Written before an executed group is brought into the goal's branch, so a crash in the middle brings it in once. */
export interface GoalIntegrationIntent {
  oldHeadSha: string;
  groupHeadSha: string;
  expectedTreeSha: string;
  /** The hash the group has once it is part of the goal's branch. */
  groupHash?: string;
  createdAt: string;
}

/** Written before a repair starts. Resuming takes this one up again instead of using up another. */
export interface GoalActiveRepair {
  repairOrdinal: number;
  groupId: string;
  initiativeId: string;
  groupHash: string;
  baseSha: string;
  failureText: string;
  allowedOutputPaths: string[];
  /** The plan the repair was started for. Left out in repairs from before version 4 of the database. */
  planRevision?: number;
  /** Null for a goal without an execution plan. */
  executionPlanSha?: string | null;
  /** The groups whose combination failed the project's tests. After such a repair the other groups go on. Left out: it is about outcomes. */
  combinedGroupIds?: string[];
  createdAt: string;
}

/**
 * Groups that were built without seeing each other and are now on the goal's branch together. Kept until the project's
 * tests have passed on exactly this tree, so neither a crash nor a new plan revision lets the goal go on without them.
 */
export interface GoalPendingCombination {
  /** The tree (or candidate commit) that needs a passing combined test. */
  treeSha: string;
  /** What these groups may change, taken together. */
  outputPaths: string[];
  groupIds: string[];
  /** The same as `treeSha` once the combined test has passed on it. */
  passedTreeSha?: string | null;
  /** Where it has passed: the digest of the container. Left out: on this computer. */
  passedIsolationIdentity?: string;
  /** Made by an upgrade of the database, for groups that came together before this was written down. `outputPaths` is empty then. */
  migratedNeedsCheck?: boolean;
  updatedAt: string;
}

export interface GoalRunRecord {
  goalId: string;
  runId: string;
  specSha: string;
  verificationPlanSha: string | null;
  planRevision: number;
  baseBranch: string;
  baseSha: string;
  candidateSha: string | null;
  candidateTreeSha: string | null;
  verifiedBaseSha: string | null;
  initiativeId: string;
  worktreeDir: string | null;
  branchName: string | null;
  status: GoalStatus;
  repairsUsed: number;
  baseRefreshesUsed: number;
  spentUsd: number;
  limitUsd: number | null;
  problemCode: ProblemCode | null;
  problemDetail: string | null;
  executionPlanSha?: string | null;
  deliveryMode?: GoalDeliveryMode;
  deliveryPhase?: GoalDeliveryPhase;
  prProvider?: string | null;
  prRepo?: string | null;
  prId?: string | null;
  prUrl?: string | null;
  prHeadSha?: string | null;
  mergedSha?: string | null;
  /** What a person set with `--max-cost`. It wins over goal.yaml, also when the goal is resumed. */
  explicitBudgetCapUsd?: number | null;
  /** The git remote the pull request goes to. */
  prRemote?: string | null;
  /** A `GoalRefreshIntent`. Read and written with the helpers in store.ts. */
  refreshIntentJson?: string | null;
  /** A `GoalActiveRepair`. Read and written with the helpers in store.ts. */
  activeRepairJson?: string | null;
  /** Once true it stays true: without its plan.yaml such a goal must not run as one without a plan. */
  hasEverHadPlan?: boolean;
  /** The tree that was verified after the merge. It differs from the candidate's when the merge changed something. */
  postMergeTreeSha?: string | null;
  /** JSON list of the pull requests this run gave up for another one. */
  supersededPrIdsJson?: string | null;
  /** What was set with `--max-parallel`. It wins over goal.yaml, also when the goal is resumed. */
  maxParallelGroups?: number | null;
  /** A `GoalPendingCombination`. Read and written with the helpers in store.ts. */
  pendingCombinationJson?: string | null;
  /** A `GoalDeliveryManifest`. Once a run has one it keeps it: see `freezeDeliveryManifest` in store.ts. */
  deliveryManifestJson?: string | null;
  /** A `PostMergeEvidence`. Read and written with the helpers in store.ts. */
  postMergeEvidenceJson?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OutcomeProofRecord {
  proofKey: string;
  outcomeId: string;
  candidateSha: string;
  treeSha: string;
  checkerBlobsSha: string;
  verificationPlanSha: string;
  allowlistedEnvDigest: string;
  verdict: "PASS" | "FAIL" | "INCONCLUSIVE";
  testsExecuted: number;
  testsPassed: number;
  testsFailed: number;
  testsSkipped: number;
  metricValue: number | null;
  reusedFromCache: boolean;
  summary: string;
  details: Record<string, unknown>;
  verifiedAt: string;
}

export interface GoalApprovalRecord {
  id: number;
  goalId: string;
  runId: string;
  gateId: string;
  /** The one group it is about. Null: it is about the whole goal, and never about a single group. */
  groupId?: string | null;
  actor: string;
  candidateSha: string;
  planRevision: number;
  specSha: string;
  verificationPlanSha: string | null;
  executionPlanSha?: string | null;
  verifiedBaseSha?: string | null;
  /** Canonical JSON of what else was approved, for example where a pull request goes. */
  bindingJson?: string | null;
  notes: string | null;
  approvedAt: string;
  /** From then on it does not count any more. Null: it has no end. */
  expiresAt?: string | null;
}

// --- Root causes and what a goal had to be helped with ----------------------------------------------------------------

export const ROOT_CAUSE_CATEGORIES = ["http", "compiler", "runtime", "environment", "assertion"] as const;
export type RootCauseCategory = (typeof ROOT_CAUSE_CATEGORIES)[number];

/** Where a failure would have been noticed first, so what to improve there. */
export const PREVENTABLE_AT = ["plan", "spec", "guard", "checker", "skill", "runtime"] as const;
export type PreventableAt = (typeof PREVENTABLE_AT)[number];

/** `exact`: a diagnostic says what is wrong, so the same one is the same cause. `suspected_related`: the text could be about anything. */
export type RootCauseConfidence = "exact" | "suspected_related";

/**
 * Which part of the machinery a failure is about. `harness`: tools, logins, the sandbox, money. `loop`: repairs or reviews that
 * get nowhere. `graph`: the plan and its groups. `state`: a branch, a checkpoint or an artifact is not what was saved.
 * `verification`: the work was checked, and did not pass.
 */
export const FAILURE_LAYERS = ["harness", "loop", "graph", "state", "verification"] as const;
export type FailureLayer = (typeof FAILURE_LAYERS)[number];

export interface RootCauseFingerprint {
  /** 16 hexadecimal digits, from the category and the signature. */
  fingerprint: string;
  category: RootCauseCategory;
  /** What the failure says without what differs from run to run, and without secrets. */
  normalizedSignature: string;
  confidence: RootCauseConfidence;
  preventableAt: PreventableAt;
  failureLayer: FailureLayer;
}

export interface RootCauseCluster {
  /** Different for every cluster of a list. */
  id: string;
  fingerprint: string;
  category: RootCauseCategory;
  preventableAt: PreventableAt;
  failureLayer: FailureLayer;
  confidence: RootCauseConfidence;
  count: number;
  /** What failed with it, each once. */
  sources: string[];
  sampleSummary: string;
  /** Clusters that may have the same cause. Only a guess, so they are not merged. */
  relatedClusterIds: string[];
}

/** The part of a finding that says how it could have been prevented. Null in findings from before version 9 of the database. */
export interface FindingAttribution {
  preventableAt?: PreventableAt | null;
  rootCauseFingerprint?: string | null;
  rootCauseCategory?: RootCauseCategory | null;
}

/** `deliveryProblemCode` of a group in Mode A. The first three hold until its outcomes pass, the others are looked at again in every round. */
export const GROUP_DELIVERY_PROBLEMS = [
  "OUTCOME_REPAIR", "OUTCOME_FAILED", "OUTCOME_INCONCLUSIVE", "PR_CLOSED", "PR_MISSING", "PR_AMBIGUOUS", "PR_HEAD_DIVERGED", "PR_TARGET_MISMATCH",
  "MERGED_INTO_WRONG_TARGET", "MERGE_NOT_ON_BASE", "PARENT_REOPENED", "RETARGET_UNCONFIRMED", "BASE_REFRESH_LIMIT", "MERGE_CONFLICT", "DELTA_VIOLATION",
  "BRANCH_MOVED", "DELIVERY_ERROR",
] as const;
export type GroupDeliveryProblem = (typeof GROUP_DELIVERY_PROBLEMS)[number];

export const GOAL_FRICTION_EVENT_KINDS = [
  "gate_plan_rejection", "pin_override", "plan_edit", "goal_reopen", "oversize_hit", "outcome_failure", "post_merge_failure",
] as const;
/** What a person had to correct, or what failed although the plan was approved. */
export type GoalFrictionEventKind = (typeof GOAL_FRICTION_EVENT_KINDS)[number];

/** All that may be kept with a friction event: numbers, switches, one of these words, or the hash of what it is about. Never text of somebody. */
export const GOAL_FRICTION_METADATA = {
  reason: ["baseline_broken", "baseline_vacuous", "pin_changed", "baseline_acknowledged", "pin_update_allowed", "outcomes", "combined_tests"],
  deliveryMode: ["local_handoff", "mode_b_pr", "mode_a_prs"],
  verdict: ["FAIL", "INCONCLUSIVE"],
  planChange: ["edited", "restored"],
  specChanged: "flag",
  verificationPlanChanged: "flag",
  executionPlanChanged: "flag",
  planRevision: "count",
  deliveryAttempt: "count",
  outcomeCount: "count",
  /** The commit, tree or plan that it is about. The same event about the same one is written down once, however often somebody resumes. */
  subjectSha: "sha",
} as const satisfies Record<string, readonly string[] | "flag" | "count" | "sha">;
export type GoalFrictionMetadata = {
  [K in keyof typeof GOAL_FRICTION_METADATA]?: (typeof GOAL_FRICTION_METADATA)[K] extends readonly (infer Word)[] ? Word : { flag: boolean; count: number; sha: string }[Extract<(typeof GOAL_FRICTION_METADATA)[K], string>];
};

export interface GoalFrictionEventRecord extends FindingAttribution {
  id: number;
  runId: string;
  goalId: string;
  groupId: string | null;
  eventKind: GoalFrictionEventKind;
  problemCode: string | null;
  metadata: GoalFrictionMetadata;
  createdAt: string;
}

/** What a run had cost and proven when it was handed over or delivered. Never changed afterwards. */
export interface GoalDeliveryHistoryRecord {
  id: number;
  runId: string;
  goalId: string;
  planRevision: number;
  deliveryMode: GoalDeliveryMode;
  finalStatus: "HANDED_OFF" | "DELIVERED";
  candidateSha: string | null;
  verifiedBaseSha: string | null;
  verificationPlanSha: string | null;
  /** Ids of the outcomes that were proven. */
  deliveredOutcomes: string[];
  deliveredOutcomeCount: number;
  totalSpentUsd: number;
  /** By engine. `architect` is planning, and `other` what no group was charged for. */
  engineSpend: Record<string, number>;
  repairsUsed: number;
  recordedAt: string;
}

export const RECORD_EVIDENCE_MODES = ["off", "on_ui_failure", "on_escalation", "always"] as const;
/**
 * When a browser check is run once more to record it: never, after every failure, only when the failure goes to a person, or
 * always, so that what passed has a recording too. Only the operator decides that (`--record-evidence`), never goal.yaml or verification_plan.yaml.
 */
export type RecordEvidenceMode = (typeof RECORD_EVIDENCE_MODES)[number];

/** A recording of a browser check. See `evidence-quota.ts`. */
export interface EvidenceRecordingRecord {
  recordingId: string;
  runId: string;
  goalId: string;
  groupId: string | null;
  clusterFingerprint: string;
  mode: string;
  /** `recording`, `promoted`, `quarantined`, `failed` or `abandoned`. One that is `recording`, `promoted` or `quarantined` is the only such one of its run and cluster. */
  status: string;
  pendingDir: string | null;
  /** While it is `recording`: where the finished file is about to be moved to. */
  artifactPath: string | null;
  reservedBytes: number;
  artifactBytes: number;
  sha256: string | null;
  pid: number | null;
  processStartTime: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EscalationDossierGroup {
  groupId: string;
  engine: GoalGroupEngine;
  status: GoalGroupStatus;
  deliveryPhase: GoalGroupDeliveryPhase;
  candidateSha: string | null;
  branchName: string | null;
  prId: string | null;
  prUrl: string | null;
  /** SHA-256 of what a group without commits left. */
  artifactSha256: string | null;
  repairsUsed: number;
  problemCode: string | null;
  problemDetail: string | null;
}

/** All that a person needs to decide how a halted goal goes on. Without secrets, and read without changing anything. */
export interface EscalationDossier {
  goalId: string;
  /** `not_started`: there is no run. `unreadable`: `error` says why the database cannot be read. */
  state: "ok" | "not_started" | "unreadable";
  error: string | null;
  schemaVersion: number | null;
  run: {
    runId: string;
    status: GoalStatus;
    halted: boolean;
    planRevision: number;
    deliveryMode: GoalDeliveryMode;
    deliveryPhase: GoalDeliveryPhase;
    spentUsd: number;
    limitUsd: number | null;
    repairsUsed: number;
    candidateSha: string | null;
    prUrl: string | null;
    problemCode: ProblemCode | null;
    problemDetail: string | null;
    updatedAt: string;
  } | null;
  /** Certain ones first, then the most frequent. */
  rootCauses: RootCauseCluster[];
  /** Proven on the files as they are now. */
  passedOutcomes: string[];
  /** All the others. */
  remainingOutcomes: string[];
  /** Of these, the ones that no check has a verdict on, and why: `OUT-A: NOT_RUN`. Nobody may take them for passed or for failed. */
  unverifiedGaps: string[];
  /** Repairs that were used up before it stopped, of the goal and of its groups. */
  priorAttempts: number;
  groups: EscalationDossierGroup[];
  /** The newest last. */
  observerDecisions: Array<{ groupId: string; action: ObserverAction; reason: string; hint: string | null; lenses: string[]; suggestedPlanAdjustment: string | null; createdAt: string }>;
  steeringNotes: Array<{ id: number; groupId: string | null; actor: string; note: string; consumedByGroup: string | null; createdAt: string }>;
  /** Tests and checks that ran for it, from `tool-runs.jsonl`: first those that did not pass, and of these the newest. `logPath` has what they printed. */
  toolRuns: Array<Pick<ToolRunReceipt, "receiptId" | "kind" | "command" | "status" | "exitCode" | "durationMs" | "summary" | "summaryMissing" | "logPath" | "startedAt">>;
  nextCommands: string[];
}

export interface OwnerLockHandle {
  ownerId: string;
  lockPath: string;
  release: () => void;
}
