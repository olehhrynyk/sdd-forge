import type { ContainedExecutionContext } from "../sandbox/contained.ts";
import type { SandboxConfig } from "../sandbox/runner.ts";
import type { Problem, ProblemCode } from "./problems.ts";
import type { StdoutSink } from "./watchdog.ts";
import type { AutonomyRung, FactoryDriverId, FactoryMcpPolicyConfig, PullRequestRecord, ReviewIssue, SddTask } from "../types.ts";

export interface OpenQuestionRef {
  id: string;
  topic?: string;
  question: string;
}

export type FactoryAction =
  | { kind: "RUN_STAGE"; stage: "discovery" | "requirements" | "specification" | "planning" | "runtime_verify"; role: string }
  | { kind: "RUN_PHASE_REVIEW"; stage: "discovery" | "requirements" | "specification" | "planning"; role: "stage_reviewer" }
  | { kind: "RUN_ANSWERER"; stage: "requirements"; openQuestions: OpenQuestionRef[]; role: "answerer" }
  | { kind: "PAUSE_FOR_ANSWERS"; stage: "requirements"; openQuestions: OpenQuestionRef[] }
  | { kind: "RUN_WAVE_TASKS"; waveIndex: number; tasks: SddTask[]; role: "implementer" }
  | { kind: "RUN_TWO_AXIS_REVIEW"; cycle: number; roles: ["reviewer_standards", "reviewer_spec"] }
  | { kind: "RUN_FIX_CYCLE"; cycle: number; blockingIssues: Array<Record<string, unknown>>; role: "implementer" }
  | { kind: "PAUSE_FOR_GATE"; gateId: string; stage: string; escalatedBy: string[]; requiredApprovers: string[] }
  | { kind: "BLOCKED"; reason: string; stage: string; problem: ProblemCode }
  | { kind: "DONE" };

export interface WorkerBrief {
  runId: string;
  role: string;
  stage: string;
  model: string;
  /** Someone picked `model` explicitly, so a CLI with its own default model must use it. */
  modelChosen?: boolean;
  effort: string;
  cwd: string;
  workerPreamblePath: string;
  taskId?: string;
  outputPaths?: string[];
  pointers: string[];
  /** Optional read-only inline context blocks (e.g. task-scoped spec slices for isolated worktrees) never written into git worktree diffs */
  inlineContext?: Array<{ label: string; content: string }>;
  objective: string;
  timeoutMs: number;
  /** Opt-in activity-aware silence timeout in ms (IMP-015; 0 or omitted disables silence termination) */
  silenceTimeoutMs?: number;
  /** Grace window in ms between SIGTERM and SIGKILL on timeout (IMP-015; default 3000ms) */
  killGraceMs?: number;
  /** Bounded cursor-tracked unread peer findings from the DeLM context board (IMP-016) */
  boardDigest?: string;
  /** Unified cross-driver MCP tool policy (IMP-017) */
  mcpPolicy?: FactoryMcpPolicyConfig;
  /** Optional throttled callback invoked on real watchdog-observed worker activity (IMP-018) */
  onActivity?: (snap: { lastActivityEpochMs: number; elapsedMs: number }) => void;
  /** Optional callback invoked immediately after worker subprocess spawn with its PID */
  onSpawn?: (pid: number) => void;
  /** More environment variables for the worker process. They never replace the ones that say who it is. */
  extraEnv?: Record<string, string>;
  /** Tool permission level: "edit" (full read/write/bash), "verify" (read + bash, no source edits), "readonly" (read/grep/glob only) */
  accessMode?: "edit" | "verify" | "readonly";
  /** Opt-in read-only web search permission (orthogonal to accessMode; used strictly by Flow 1 Advocate with --web, IMP-008) */
  allowWebSearch?: boolean;
  /** When true, instructs CLI drivers to emit & parse a structured JSON verdict block with issues[] */
  expectStructuredVerdict?: boolean;
  /** Targeted return guard: already-verified files/seams that must be preserved untouched */
  preserveVerified?: string[];
  /** Previously tried approaches that were rejected for this scope (prevents repeating dead ends) */
  rejectedApproaches?: Array<{ cycle: number; approach: string; rejection_reason: string }>;
  /** What reviewers rejected in earlier tasks of this change, so that a later builder does not repeat it */
  settledFindings?: string[];
  /** Opt-in container + egress-filtered worker sandbox configuration (default: host) */
  sandbox?: SandboxConfig;
  /** What was found out about the containers of this run. A driver has to run its tool in one then, or refuse. */
  contained?: ContainedExecutionContext;
  /** What the work began from, for `git diff` in a container. The last commit when left out. */
  baseSha?: string;
  /** The most this call may cost. Tools that can stop themselves are told. */
  maxCostUsd?: number;
  /** Calls started side by side that still have to share what is left of the limit, this one included. */
  sharesLimitWith?: number;
  /** What the call has used so far, for tools that say so while they work. */
  onUsage?: (usage: TokenUsage) => void;
  /** One start of a tool. A repeated call has another one. */
  attemptId?: string;
  /** The repository the work belongs to, when `cwd` is a copy of it. Only for `sdd observe`, on this computer: no agent is told. */
  observeRepoRoot?: string;
  /** Set by `withFactoryObserver`, also as the sign that this call is observed already. */
  stdoutSink?: StdoutSink;
}

export interface TokenUsage {
  /** The exact version that ran, when the tool says so (`claude-sonnet-5-5` for `sonnet`). */
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  /** Text stored in the model's cache by this call. Costs more than plain input. */
  cacheWriteTokens?: number;
  /** The part of `cacheWriteTokens` that is kept for an hour, which costs more still. */
  cacheWriteHourTokens?: number;
  totalTokens: number;
  costUsd: number;
  source: "cli" | "estimated" | "mixed" | "offline";
  /** How far the numbers can be trusted. */
  basis?: UsageBasis;
}

/**
 * `reported`: the tool named the price. `calculated`: its tokens at list price. `partial`: a stopped call, what had arrived
 * until then. `guessed`: the tool said nothing; what such calls usually cost for their duration.
 */
export type UsageBasis = "reported" | "calculated" | "partial" | "guessed";

/** How much of a subscription's limits is used, as the tool last reported it. */
export interface PlanLimit {
  tool: "claude-code" | "codex";
  at: string;
  windows: Array<{ minutes: number; usedPercent: number; resetsAt: string }>;
}

export interface WorkerResult {
  ok: boolean;
  summary: string;
  /** Full untruncated response text (used by structured JSON consumers like the AI Arena). */
  rawOutput?: string;
  durationMs: number;
  commandsRun?: string[];
  usage?: TokenUsage;
  error?: string;
  /** Distinguishes harness/infra failures from real code/spec defects */
  failureKind?: "environment" | "timeout" | "defect";
  /** The tool stopped itself because the call reached `WorkerBrief.maxCostUsd`. */
  stoppedAtLimit?: boolean;
  /** The person's subscription is nearly used up, in words for people. */
  planWarning?: string;
  /** How much of the subscription is used, for tools that say so. */
  plan?: PlanLimit;
  /** It ended normally, but without the verdict it was asked for. */
  unreadable?: boolean;
  /** It was not asked again after a rate limit, because the run has no time left. */
  outOfTime?: boolean;
  /** Distinguishes silent hang kills from hard wall-clock overruns (IMP-015) */
  timeoutKind?: "silence" | "wall";
  /** Milliseconds elapsed since last observed stdout/stderr/heartbeat activity before exit/kill (IMP-015) */
  lastActivityAgoMs?: number;
  /** Optional structured issues emitted by Stage 5 reviewers */
  issues?: ReviewIssue[];
}

export interface WorkerDriver {
  id: FactoryDriverId;
  dispatch(brief: WorkerBrief): Promise<WorkerResult>;
}

export interface FactoryTimelineEntry {
  timestamp: string;
  step: number;
  action: string;
  role: string;
  model: string;
  taskId?: string;
  worktree?: string;
  verdict: "PASS" | "FAIL" | "PAUSED" | "BLOCKED" | "DRY_RUN";
  /** What went wrong. Every `FAIL` and `BLOCKED` has it. */
  problem?: Problem;
  durationMs: number;
  usage?: TokenUsage;
  /** Distinguishes silent hang kills from hard wall-clock overruns (IMP-015) */
  timeoutKind?: "silence" | "wall";
  /** Milliseconds since last observed activity on timeout (IMP-015) */
  lastActivityAgoMs?: number;
  summary: string;
}

export interface FactoryRunResult {
  runId: string;
  status:
    | "DONE"
    | "NO_CHANGE"
    | "PAUSED_AT_GATE"
    | "PAUSED_FOR_ANSWERS"
    | "BLOCKED"
    | "STALLED"
    | "BUDGET_EXCEEDED"
    | "ENVIRONMENT_FAILURE"
    | "DRY_RUN";
  /** Why it stopped without success. Null when a person stopped it. */
  problem?: Problem | null;
  driver: FactoryDriverId;
  autonomyRung?: {
    requested: AutonomyRung;
    effective: AutonomyRung;
    steppedDownReason?: string;
  };
  pausedGate?: {
    gateId: string;
    stage: string;
    escalatedBy: string[];
    requiredApprovers: string[];
    /** Relative path to the self-contained 4-box Human Approval Evidence Package (.sdd/audit/approval-package-<gate>.md) */
    approvalPackagePath?: string;
  };
  openQuestions?: OpenQuestionRef[];
  blockedReason?: string;
  reconciliation?: {
    orphanedWorktreesCleaned: number;
    invalidatedGates: string[];
    invalidatedReviews: string[];
    invalidatedTasks?: string[];
    warnings: string[];
  };
  fixCyclesUsed: number;
  stepsExecuted: number;
  /** Relative path to redacted offline HTML failure replay when STALLED or fix retries exhausted */
  failureReplayPath?: string;
  totalUsage?: TokenUsage;
  pullRequest?: PullRequestRecord;
  /** Optional post-run self-improvement report (when factory.self_improve.enabled or --self-improve is active) */
  selfImprove?: {
    skippedReason?: string;
    winners: Array<{ id: string; title: string; totalScore: number; specPath: string }>;
    arenaLogPath?: string;
    draftPr?: { specId: string; branch: string; prId?: string; prUrl?: string; verified: boolean; error?: string };
  };
  timeline: FactoryTimelineEntry[];
}
