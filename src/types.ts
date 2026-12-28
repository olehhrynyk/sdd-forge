import type { SandboxConfig } from "./sandbox/runner.ts";

export type GovernanceProfile = "strict" | "balanced" | "fast";
export type GateMode = "human" | "auto" | "disabled";
export type SyncMode = "canonical-primary" | "engine-primary";
export type SpecEngineId = "native-sdd" | "openspec" | "github-speckit" | "kiro";
export type RuntimeId =
  | "claude-code"
  | "codex"
  | "antigravity"
  | "cursor"
  | "copilot"
  | "gemini-cli"
  | "opencode"
  | "zed"
  | "kiro-cli";
/** A model name, or one name per Factory driver (e.g. { "claude-cli": "opus", "codex-cli": "gpt-6.2-sol" }). */
export type ModelChoice = string | Partial<Record<FactoryDriverId, string>>;
export type FactoryMode = "none" | "in-session" | "headless" | "all";
export type FactoryDriverId = "mock" | "claude-cli" | "codex-cli" | "antigravity-cli" | "openhands" | "in-session";
export type FactoryPresetId = "demo" | "prod";
export type AutonomyRung = "investigate" | "draft" | "autopilot" | "full-autopilot";
export type FactoryRunnerId = "local" | "kestra" | "symphony";
export type FactoryRunnerSelection = "local" | "kestra" | "symphony" | "all" | FactoryRunnerId[];
export type ContextGraphProviderId = "none" | "codegraph" | "graphify" | "builtin";
export type VcsProviderId = "disabled" | "local-git" | "github" | "gitlab";

export interface ContextGraphConfig {
  provider: ContextGraphProviderId;
  /** Indexing scope: "data-product" (default, isolated to active product) | "workspace" */
  scope?: "data-product" | "workspace";
  /** Automatically rebuild/refresh graph after Discovery, Spec, and Wave commits (default: true) */
  auto_refresh?: boolean;
  /** Fall back cleanly to bundled zero-dep Data Product Graph MCP when external codegraph/graphify CLI isn't installed (default: true) */
  fallback_to_builtin?: boolean;
  /** Optional custom MCP server command override (e.g. ["npx", "-y", "@colbymchenry/codegraph-mcp"]) */
  mcp_command?: string[];
  /** Optional custom index command override (e.g. ["codegraph", "index", "."]) */
  index_command?: string[];
}
export type VcsTransport = "cli" | "mcp";

export interface VcsConfig {
  provider: VcsProviderId;
  /** Transport mode: "cli" (local git / gh / glab CLI) or "mcp" (JSON-RPC MCP server) */
  transport?: VcsTransport;
  /** Logical MCP server name (default: "sdd_git_pr"; swap to "github" or "gitlab" MCP in prod) */
  mcp_server?: string;
  /** Command + args to spawn stdio MCP server (defaults to bundled scripts/mcp/git-pr-mcp.ts) */
  mcp_command?: string[];
  /** Customizable MCP tool name mapping for external Git/GitHub/GitLab MCP servers */
  mcp_tool_map?: Partial<
    Record<"ensure_pr" | "commit_stage" | "post_comment" | "record_approval" | "merge_pr" | "list_prs", string>
  >;
  /** Base branch to branch from & merge into (defaults to current branch or "main") */
  base_branch?: string;
  /** Branch name prefix for every change/initiative (default: "sdd/") */
  branch_prefix?: string;
  /** Merge strategy on final approval (default: "merge") */
  merge_strategy?: "merge" | "squash" | "ff-only";
  /** Automatically merge PR when gate_6_promote approves & run reaches DONE (default: true) */
  auto_merge_on_approve?: boolean;
  /** Auto-initialize a standalone local git repo in rootDir if none exists (default: true for local-git) */
  auto_init_git?: boolean;
  /** Directory storing local PR YAML/Markdown ledgers (default: ".sdd/prs") */
  prs_dir?: string;
  /** Git remote name for github/gitlab providers (default: "origin") */
  remote?: string;
  /** Landing / merge-queue mode: "direct" (default) | "provider-native" (GitHub Merge Queue `--auto` / GitLab Merge Train) */
  merge_queue?: {
    mode?: "direct" | "provider-native";
    /** Require fresh head-SHA verification attestation before landing (default: true when attestation is stamped) */
    require_attestation?: boolean;
  };
}

export interface VerificationAttestation {
  head_sha: string;
  base_sha: string;
  verified_at: string;
  verifier_driver: string;
  verdict: "PASS" | "FAIL";
  undo_tier: "NO_UNDO" | "CLEANUP_UNDO" | "ONE_CLICK_UNDO";
  checks: string[];
}

export interface FactoryConcurrencyConfig {
  /** Isolate all Stages 0-6 of an initiative inside a dedicated git worktree (default: true when initiativeId is set) */
  initiative_worktree?: boolean;
  /** Per-repo cap on actively executing initiatives (released immediately on PAUSED_AT_GATE; default: 2) */
  max_concurrent_initiatives?: number;
  /** Cross-process global cap on simultaneous LLM CLI workers per driver (default: 4) */
  max_global_llm_workers?: number;
  /** Optional Kestra flow concurrency limit emitted when compiling Kestra runner (note: Kestra PAUSED gates hold flow slots) */
  kestra_max_concurrent?: number;
  /** Max wait in ms to acquire a concurrency slot before failing (default: 120000) */
  slot_timeout_ms?: number;
  /** Bounded retries on transient HTTP 429 / 529 / overload responses (default: 3) */
  rate_limit_max_retries?: number;
  /** Initial backoff delay in ms for 429 retries (default: 1500) */
  rate_limit_base_delay_ms?: number;
  /** Max backoff delay cap in ms for 429 retries (default: 30000) */
  rate_limit_max_delay_ms?: number;
}

export interface TrustCalibrationConfig {
  /** Enable closed-loop revert-rate tracking and automatic rung demotion (default: true) */
  enabled?: boolean;
  /** Rolling window of recent merged PR outcomes evaluated for revert rate (default: 20) */
  window_size?: number;
  /** Max tolerated revert/escaped-defect rate before demoting autopilot -> draft (default: 0.05 = 5%) */
  max_revert_rate?: number;
  /** Immediately demote autopilot -> draft on any single NO_UNDO (DDL/PII/ODPS) revert (default: true) */
  demote_on_no_undo_revert?: boolean;
  /** Minimum distinct clean (un-reverted) merges required before unattended autopilot autonomy is unlocked (default: 0) */
  min_clean_merges_for_autonomy?: number;
}

export interface PullRequestComment {
  id: string;
  author: string;
  role: string;
  stage: string;
  verdict: "PASS" | "FAIL" | "INFO" | "APPROVED" | "MERGED";
  body: string;
  issues?: Array<{ id: string; severity: string; description: string; evidence: string }>;
  /** Deterministic idempotency key preventing duplicate comments across crash/resume */
  action_id?: string;
  created_at: string;
}

export interface PullRequestRecord {
  id: string;
  provider: VcsProviderId;
  initiative_id: string;
  title: string;
  branch: string;
  base_branch: string;
  status: "open" | "approved" | "merged" | "closed";
  url?: string;
  created_at: string;
  updated_at: string;
  merged_at?: string | null;
  merge_commit?: string | null;
  approvals: Array<{ gate_id: string; actor: string; approved_at: string; notes?: string; action_id?: string; head_sha?: string; change_sha?: string }>;
  comments: PullRequestComment[];
  /** Idempotency ledger of external VCS actions already committed for this PR */
  completed_action_ids?: string[];
  /** Head/base-bound verification attestation stamped when Stage 5 + Stage 6 pass */
  verification_attestation?: VerificationAttestation;
}

export type SkillScoutHookStage = "post_discovery" | "post_requirements" | "pre_implementation";

export interface SkillScoutConfig {
  /** Opt-in: false by default. Set true (or pass --scout-skills) to run Skill Scout automatically in Factory. */
  enabled?: boolean;
  /** Lifecycle hook point where Skill Scout runs automatically (default: "post_requirements"). */
  hook_stage?: SkillScoutHookStage;
  /** Maximum number of product-scoped skills to auto-install (default: 3). */
  max_skills?: number;
  /** Curated allowlist of trusted GitHub repos, skills.sh prefixes, or local org catalog directories. */
  allowlist?: string[];
  /** Additional local skill catalog directories (e.g., org-internal mirrors or local skillpacks). */
  catalog_paths?: string[];
  /** Auto-install allowlisted skills; require human proposal approval for non-allowlisted sources (default: true). */
  require_approval_for_unknown?: boolean;
  /** Skip network fetches and search only local catalogs / cached upstream repos. */
  offline?: boolean;
}

export interface ProductSkillLockEntry {
  name: string;
  origin: "scout" | "manual";
  source: string;
  commit?: string;
  sha256: string;
  safety_scan: "pass";
  installed_at: string;
  hook_stage?: SkillScoutHookStage;
  files: string[];
}

export interface ProductSkillsLock {
  version: number;
  updated_at: string;
  skills: Record<string, ProductSkillLockEntry>;
}

export type SelfImproveMode = "propose-only" | "draft-pr";
export type RuleSeverity = "error" | "warn" | "off";

export interface QualityCheckDomainConfig {
  /** Enable or disable this static check suite (defaults to active Domain Pack matching). */
  enabled?: boolean;
  /** Prefer external OSS analyzers (ruff, sqlfluff, semgrep, promptfoo) when installed on PATH (default: true). */
  prefer_external_tools?: boolean;
  /** Per-rule severity overrides: "error" (blocking) | "warn" (non-blocking) | "off" (disabled). */
  rules?: Record<string, RuleSeverity>;
}

export interface InputsHygieneConfig {
  /** Enable mechanical inputs/ hygiene gatekeeper (default: true). */
  enabled?: boolean;
  /** Default maximum bytes per file under inputs/ (default: 1048576 = 1 MB). */
  max_file_bytes?: number;
  /** Optional category-specific byte caps (e.g. samples: 262144, evals: 524288). */
  category_max_bytes?: Record<string, number>;
  /** Disallowed raw binary/archive file extensions under inputs/. */
  blocked_extensions?: string[];
  /** Severity for high-confidence raw PII in inputs/samples/ and inputs/evals/ (default: "error"). */
  pii_mode?: "error" | "warn";
  /** Relative paths under inputs/ explicitly allowed to contain fixture PII (e.g. synthetic redaction tests). */
  allow_pii_paths?: string[];
}

export interface ReviewLensConfig {
  id: string;
  label: string;
  /** Path globs (supports `*`, `**`, exact basenames) that trigger this lens. */
  match_paths: string[];
  /** Concise, falsifiable invariants injected into Spec Slicer & Stage 5 / Wave Review. */
  invariants: string[];
  /** Optional relative checklist markdown paths passed as WorkerBrief pointers. */
  checklists?: string[];
}

export type CommentAllowCategory = "url" | "shebang" | "license" | "pragma" | "doc_block" | "req_link";

export interface CommentPolicyConfig {
  /** Comment discipline mode: "off" (default) | "url_only" (Lauren Tan rule) | "forbid". */
  mode?: "off" | "url_only" | "forbid";
  /** Enforcement severity when mode != "off": "warn" (default) | "error". */
  severity?: "warn" | "error";
  /** Scan scope: "diff" (added lines + new files, default) | "file" (entire output_paths files). */
  scope?: "diff" | "file";
  /** Exempt comment categories (default: ["url", "shebang", "license", "pragma", "doc_block"]). */
  allow?: CommentAllowCategory[];
  /** Optional relative path globs excluded from comment scanning. */
  exclude?: string[];
}

export interface PrSizeBudgetConfig {
  /** Enforcement mode: "off" | "warn" (default) | "error". */
  mode?: "off" | "warn" | "error";
  /** Maximum distinct non-excluded changed files per PR (default: 20). */
  max_changed_files?: number;
  /** Maximum added+deleted non-excluded lines per PR (default: 400). */
  max_changed_lines?: number;
  /** Maximum added+deleted non-excluded lines per individual Stage 4 task (default: 150). */
  per_task_max_lines?: number;
  /** Halve PR/task budgets when diff is classified NO_UNDO or product is trust-demoted (default: true). */
  halve_on_no_undo?: boolean;
  /** Additional glob patterns excluded from diff-size budgeting (never excluded from scope/secret checks). */
  exclude?: string[];
}

export interface QualityChecksConfig {
  etl?: QualityCheckDomainConfig;
  ai?: QualityCheckDomainConfig;
  test_integrity?: QualityCheckDomainConfig;
  comments?: CommentPolicyConfig;
  pr_size?: PrSizeBudgetConfig;
}

export interface FactoryContextBoardConfig {
  /** Opt-in: false by default. Enables file-backed DeLM shared context board across waves & fix cycles (IMP-016). */
  enabled?: boolean;
  /** Separate sub-flag controlling bounded unread digest injection into WorkerBriefs (defaults to true when enabled). */
  digest_enabled?: boolean;
  /** Opt-in zero-dep stdio JSON-RPC 2.0 MCP server (`scripts/mcp/context-board-mcp.ts`) compiled into `.mcp.json` (default: false). */
  mcp?: boolean;
  /** Maximum unread gists injected per dispatch (default: 12). */
  max_digest_entries?: number;
  /** Maximum UTF-8 bytes of rendered board digest per dispatch (default: 2048). */
  max_digest_bytes?: number;
  /** CLAIM gist TTL in seconds before expiry from live snapshots (default: 3600). */
  claim_ttl_seconds?: number;
}

export interface FactoryMcpPolicyConfig {
  /** Server names explicitly permitted in `readonly` and `verify` access modes (replaces wildcard regex heuristics when set). */
  readonly_servers?: string[];
  /** Per-server explicit allowlist of MCP tool names (emits `mcp__<server>__<tool>` instead of wildcard `*`). */
  allowed_tools?: Record<string, string[]>;
  /** Per-server explicit denylist of MCP tool names blocked from model exposure. */
  denied_tools?: Record<string, string[]>;
}

export interface SelfImproveConfig {
  /** Opt-in: false by default. Runs post-run self-improvement analysis when friction threshold is crossed. */
  enabled?: boolean;
  /** How far automation goes for winning specs: "propose-only" | "draft-pr" (never auto-merges to main). */
  mode?: SelfImproveMode;
  /** Minimum fix cycles on a run before post-run self-improvement triggers (default: 2; clean runs exit at $0.00). */
  min_fix_cycles?: number;
  /** Terminal run statuses that always trigger post-run analysis (default: ["BLOCKED", "STALLED", "ENVIRONMENT_FAILURE"]). */
  trigger_on_statuses?: string[];
  /** Primary driver for the Arena Advocate role (defaults to factory.driver). */
  advocate_driver?: FactoryDriverId;
  /** Cross-vendor driver for the Arena Skeptic role (auto-falls back to advocate if only 1 driver is configured). */
  skeptic_driver?: FactoryDriverId;
  /** Minimum Arena rubric score out of 25 required to publish a proposal (default: 19). */
  min_arena_score?: number;
  /** Maximum proposals emitted per Arena run (default: 2). */
  max_proposals_per_run?: number;
}

export interface SddConfig {
  version: string;
  project: {
    id: string;
    name: string;
    type: string;
    issue_tracker?: {
      kind: string;
      config?: Record<string, unknown>;
    };
  };
  governance: {
    profile: GovernanceProfile;
    gate_overrides?: Record<string, GateMode>;
    doubt_driven?: {
      enabled: boolean;
      max_cycles?: number;
      triggers?: string[];
    };
    token_budget?: Record<string, number>;
    /** Above this a small fix is not small any more and always needs a person to merge it. Default: 8 files, 300 lines. */
    fix_limits?: { max_files?: number; max_lines?: number };
    /** Agents work in worktrees of their own, and the base branch only changes by merging. Default: false. */
    protect_checkout?: boolean;
    inputs_hygiene?: InputsHygieneConfig;
  };
  domain_packs: Array<{
    id: string;
    path: string;
    enabled?: boolean;
    options?: Record<string, unknown>;
  }>;
  adapters: {
    runtimes: Array<{
      id: RuntimeId;
      enabled?: boolean;
      adapter_spec?: string;
    }>;
    spec_engine: {
      id: SpecEngineId;
      sync_mode: SyncMode;
      adapter_spec?: string;
      emit_also?: SpecEngineId[];
    };
  };
  stack?: {
    runtimes?: "all" | RuntimeId[];
    spec_engines?: "all" | SpecEngineId[];
    factory?: FactoryMode;
    prune_unselected?: boolean;
  };
  factory?: {
    driver?: FactoryDriverId;
    /** Execution preset: "demo" (fast balanced models + low effort + 10m timeout) | "prod" (recommended reasoning models + high effort + 15m timeout) */
    preset?: FactoryPresetId;
    /** Pluggable orchestrator runner target(s): "local" (default Bun orchestrator) | "kestra" | "symphony" | "all" | [...] */
    runner?: FactoryRunnerSelection;
    max_parallel_workers?: number;
    worktree_isolation?: boolean;
    /** Repairs of the same work before a person is asked (default: 2) */
    max_fix_cycles?: number;
    /** Maximum Stage 6 runtime_verify / QA repair retries (default: 2, clamped <= max_fix_cycles) */
    verify_fix_cycles?: number;
    /** Global cumulative fix-cycle circuit breaker across all stages & waves (default: 8) */
    max_total_fix_cycles?: number;
    /** When a reviewer blocks the same work twice, an agent of another vendor says which findings are real (default: true) */
    review_tie_breaker?: boolean;
    /** `mode: docker | podman` runs agents, tests and commands of the project in containers, and never on this computer (default: host; zero Docker required by default) */
    sandbox?: SandboxConfig;
    /** Run an independent stage_reviewer after discovery, requirements, specification, planning, and each implementation wave */
    review_every_phase?: boolean;
    /** Stage 1 Q&A mode: "direct" (legacy single-shot) | "human" (pause for human answers) | "agent-then-human" (2nd agent answers -> Gate 2 human) */
    qa_mode?: "direct" | "human" | "agent-then-human";
    /** Zero-human autonomous mode: auto-approves gates after mechanical gatekeepers & reviews pass, never pauses for human input */
    autonomous?: boolean;
    /** Autonomy rung priced by cost-to-undo: investigate (read-only) | draft (all reversible work, park before promote/merge) | autopilot (auto-merge dev only, steps down to draft on prod/PII) | full-autopilot */
    autonomy_rung?: AutonomyRung;
    /** Files, folders and globs (`*`, `**`). A change to one of them waits for a person at Gate 6 on every rung. Read from the commit a change starts from, so a change cannot switch it off */
    needs_person_paths?: string[];
    /** Optional per-role driver overrides (e.g. { stage_reviewer: "codex-cli", answerer: "codex-cli", implementer: "claude-cli", verifier: "codex-cli" }) */
    role_drivers?: Record<string, FactoryDriverId>;
    /** Optional fallback driver for Stage 6 runtime_verify when primary verifier hits sandbox network/socket restrictions */
    verifier_fallback_driver?: FactoryDriverId;
    /** Opt-in product-scoped Skill Scout (discovers, safety-scans, deduplicates, and SHA-pins tech-stack skills) */
    skill_scout?: SkillScoutConfig;
    /** Opt-in post-run self-improvement & AI Arena configuration (clean runs skip at $0.00; never auto-merges to main) */
    self_improve?: SelfImproveConfig;
    /** Pluggable VCS / Pull Request workflow (change=branch+PR, review=PR comment, approve=PR merge) */
    vcs?: VcsConfig;
    /** Cross-driver mechanical diff-scope & readonly/verify mutation guard (IMP-011; defaults to true for live CLI drivers) */
    enforce_diff_scope?: boolean;
    /** Multi-PR concurrency isolation, cross-process slot leases, and 429 backpressure */
    concurrency?: FactoryConcurrencyConfig;
    /** Closed-loop outcome-calibrated trust & automatic autonomy-rung demotion on reverts */
    trust_calibration?: TrustCalibrationConfig;
    /** Opt-in file-backed DeLM shared context board for inter-wave/fix-cycle peer findings (IMP-016) */
    context_board?: FactoryContextBoardConfig;
    /** Unified, auditable MCP tool allowlist/denylist policy across drivers (IMP-017) */
    mcp_policy?: FactoryMcpPolicyConfig;
    /** Opt-in zero-cost driver binary/flag & MCP preflight before Stage 0 (IMP-017; default: false) */
    preflight_check?: boolean;
    budgets?: {
      /** Time for one run. Without it, `factory.preset` decides. */
      max_wall_minutes?: number;
      /** Time for one agent. Without it, `factory.preset` decides. */
      per_worker_timeout_ms?: number;
      /** Opt-in activity-aware silence timeout in ms (IMP-015; 0 or omitted disables silence kills while keeping SIGKILL escalation) */
      silence_timeout_ms?: number;
      /** The most an initiative may cost, all its runs together. Without it, what the first estimate suggests. */
      max_cost_usd?: number;
      /** How many goal runs that nobody watches may begin in any 24 hours on this computer, all goals together (1 to 10000). */
      unattended_max_runs_24h?: number;
      /** The most that such runs may cost in any 24 hours, all goals together (0 to 100000 US dollars). */
      unattended_max_cost_24h_usd?: number;
      /** Optional cumulative token ceiling across the Factory run (IMP-012) */
      max_tokens?: number;
      /** When true and max_tokens is unset, enforce governance.token_budget for the active change_tier (IMP-012) */
      enforce_tier_token_budget?: boolean;
      /** Soft budget wrap-up warning percentage threshold (default: 80) */
      warn_at_pct?: number;
    };
  };
  /** Pluggable repo/data-product knowledge graph automatically connected to all agents via MCP */
  context_graph?: ContextGraphConfig;
  /** Configurable deterministic quality & safety checks for ETL pipelines, AI Data Products & test integrity */
  quality_checks?: QualityChecksConfig;
  /** Optional custom path-triggered specialist lenses appended to built-in DevOps/Security/Data/QA lenses (IMP-004) */
  review_lenses?: ReviewLensConfig[];
  model_policy?: {
    default_tier?: string;
    /** Model for every role, or one per driver: a short name, an exact version, or `latest:<family>`. */
    model?: ModelChoice;
    /** Effort for every role, or one per driver. */
    effort?: ModelChoice;
    roles?: Record<string, { driver?: FactoryDriverId; tier?: string; effort?: string; model?: ModelChoice }>;
    /** USD per 1M tokens for models we have no price for, or your negotiated rates. */
    pricing?: Record<string, { input: number; output: number; cache_read?: number }>;
  };
}

/** One finding of a reviewer. Not an interface, so that it also fits the untyped records of `context.issues`. */
export type ReviewIssue = {
  id: string;
  axis: "standards" | "spec" | "doubt" | "runtime";
  severity: "blocking" | "warning" | "judgment";
  description: string;
  evidence: string;
  status: "open" | "fixed" | "waived";
};

export interface SddTask {
  id: string;
  title: string;
  slice_type: "vertical_slice" | "prefactor" | "verification" | "infra";
  seam?: string;
  status: "pending" | "ready" | "in_progress" | "done" | "invalidated";
  blocked_by: string[];
  output_paths: string[];
  /** Optional review-visible waiver rationale when a cohesive vertical slice legitimately exceeds per_task_max_lines */
  size_exception?: string;
  acceptance_criteria?: string[];
  spec_refs?: string[];
  /** SHA-256 fingerprint of this task's REQ-* spec slice at the time it was completed */
  spec_slice_sha?: string | null;
  /** Populated when incremental dependency invalidation marks this task stale */
  invalidated_reason?: string | null;
}

export interface SddGate {
  mode: GateMode;
  status: string;
  escalated_by?: string | null;
  /** SHA-256 / git HEAD hash of the artifact at the moment this gate was approved */
  artifact_sha?: string | null;
  /** Only `gate_6_promote`: the commit and the change that was approved. An approval of another change does not count where one is needed */
  head_sha?: string | null;
  change_sha?: string | null;
  /** Populated automatically when startup reconciliation detects the artifact drifted after approval */
  invalidated_reason?: string | null;
  approvers?: Array<{
    role: string;
    actor?: string | null;
    status: string;
    signed_at?: string | null;
    notes?: string | null;
  }>;
}

export interface SddContext {
  schema_version: string;
  initiative: {
    id: string;
    title: string;
    change_tier: "initial" | "amendment" | "partial_rerun" | "full_rerun" | "fix";
    /** Why a person must approve the merge whatever the autonomy rung, e.g. a small fix that grew large. */
    needs_person?: string | null;
    /** Commit a small fix started from, so its change can be told apart from what was there before. */
    base_commit?: string | null;
    active_module?: string | null;
    capability_map_path?: string | null;
  };
  stage: {
    current: string;
    status: string;
    updated_at?: string;
  };
  artifacts?: {
    scan_results?: string[];
    spec_path?: string | null;
    design_path?: string | null;
    tasks_path?: string | null;
    audit_trail_path?: string | null;
    /** Deterministic 16-char SHA-256 digest of inputs/** captured at Discovery completion */
    inputs_sha?: string | null;
    /** Compact per-file provenance map of inputs/** for exact drift diagnostics & Approval Box 2 */
    inputs_files?: Array<{ path: string; sha256: string; bytes: number }>;
  };
  discovery?: {
    /** A line of text or an object. Read what they say through `src/discovery.ts`. */
    entities?: Array<string | Record<string, unknown>>;
    seams?: Array<string | Record<string, unknown>>;
    risks?: Array<string | Record<string, unknown>>;
    /** Not asked for, but some agents write their findings here instead of at the entity. */
    pii_candidates?: unknown;
    open_questions?: Array<{
      id: string;
      topic?: string;
      question: string;
      priority?: string | number;
      options?: string[];
      recommended?: string;
      depends_on?: string[];
      status: string;
      source_pack?: string;
    }>;
  };
  decisions: Array<{
    id: string;
    topic: string;
    decision: string;
    rationale?: string;
    status: string;
    confirmed_by?: string | null;
    confirmed_at?: string | null;
    adr_ref?: string | null;
  }>;
  spec_versions?: Array<{
    version: string;
    change_tier: string;
    summary: string;
    affected_tasks?: string[];
    timestamp?: string;
  }>;
  gates: Record<string, SddGate>;
  checks: Record<string, { status: string; ran_at?: string | null; command?: string; result?: string; failures?: string[]; artifact_sha?: string | null }>;
  /** Independent cross-driver/fresh-context phase review records (when review_every_phase is enabled) */
  phase_reviews?: Record<
    string,
    {
      status: "pass" | "fail" | "not_run" | "stale";
      reviewer_driver?: string;
      reviewer_model?: string;
      reviewed_at?: string | null;
      artifact_sha?: string | null;
      reviewed_files?: string[];
      notes?: string;
    }
  >;
  /** Scoped ledger of already-tried & rejected fix approaches (pruned once scope passes) */
  rejected_approaches?: Array<{
    scope: string;
    cycle: number;
    approach: string;
    rejection_reason: string;
    recorded_at: string;
  }>;
  /** Active or merged Pull Request bound to this change/initiative */
  pull_request?: {
    id: string;
    provider: VcsProviderId;
    branch: string;
    base_branch: string;
    status: "open" | "approved" | "merged" | "closed";
    url?: string;
    merge_commit?: string | null;
  };
  /** Idempotency ledger of committed external actions (prevents duplicate side effects on crash/resume) */
  completed_actions?: Record<string, { at: string; detail?: string }>;
  /** Opt-in Skill Scout execution state so completed hook stages are idempotent across resumes */
  skill_scout?: {
    completed_hooks?: string[];
    installed?: string[];
    proposal_path?: string | null;
    last_run_at?: string;
  };
  /** Persisted Stage 5 doubt-driven adversarial_critic audit metadata (IMP-003) */
  doubt_audit?: {
    verdict: "pass" | "fail" | "skipped";
    cycle: number;
    driver?: string;
    model?: string;
    triggers: string[];
    dropped_unverified_count: number;
    blocking_count: number;
    ran_at: string;
  };
  tasks: SddTask[];
  issues?: Array<Record<string, unknown>>;
}

export interface DomainPackManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  packDir: string;
  applies_to?: {
    project_types?: string[];
    file_markers?: string[];
  };
  required_capabilities?: string[];
  stage_hooks?: {
    prep?: { skill?: string; optional?: boolean; outputs?: string };
    discovery?: { extract?: string[] };
    requirements?: { mandatory_topics?: string[] };
    specification?: { required_sections?: string[] };
    implementation?: { safety_rules?: string[] };
    validation?: { checklists?: string[]; review_lenses?: ReviewLensConfig[] };
    runtime_verify?: { skill?: string; checks?: string[] };
  };
  gate_escalations?: Array<{
    condition: string;
    gate: string;
    force_mode: GateMode;
    add_approvers?: Array<{ role: string; scope: string }>;
  }>;
}

export interface RuntimeAdapterSpec {
  id: RuntimeId;
  name: string;
  version: string;
  discovery: {
    instruction_file: string;
    skills_dir: string;
    commands_dir?: string | null;
    plugin_manifest?: string;
    hooks_config?: string;
    /** The tool's own file for MCP servers (`mcpServers`), when it does not read the shared `.mcp.json`. */
    mcp_config?: string;
    /** Other settings this tool needs, written to `mcp_config`. */
    settings?: Record<string, unknown>;
  };
  invocation: {
    user_stage_format: string;
    command_wrapper_template?: string;
    steering_pointer?: string;
    respects_disable_model_invocation?: boolean;
  };
  tool_map: Record<string, unknown>;
  model_tiers: Record<string, { model?: string; models?: string[]; effort_field: string; default_effort: string }>;
  hooks?: {
    supported?: string[];
    generated_scripts?: Record<string, string>;
  };
  degradation?: Record<string, string>;
  obligations: {
    generated_header: string;
    ci_check_command?: string;
  };
}

export interface SpecEngineAdapterSpec {
  id: SpecEngineId;
  name: string;
  version: string;
  layout: Record<string, unknown>;
  format_rules?: Record<string, unknown>;
  command_map?: Record<string, string>;
  sync?: Record<string, unknown>;
  change_tiers?: Record<string, string>;
}

export interface CompanionFile {
  relativePath: string;
  content: string;
  executable?: boolean;
}

export interface LoadedSkill {
  name: string;
  description: string;
  disableModelInvocation: boolean;
  source: "core" | string; // "core", pack id, or "upstream:<repo>"
  canonicalPath: string;
  rawContent: string;
  body: string;
  companionFiles?: CompanionFile[];
  upstreamMeta?: {
    sourceId: string;
    repo: string;
    commit: string;
    stageBinding?: string;
  };
}

export interface UpstreamAssetInfo {
  sourceId: string;
  repo: string;
  commit: string;
  skills: Array<{ name: string; stageBinding?: string }>;
  files: Array<{ targetPath: string; fullPath: string; executable?: boolean }>;
}

export interface EmittedFile {
  relativePath: string;
  content: string;
  executable?: boolean;
  owner: string;
}

export interface LoadedProject {
  /** The project uses a framework installed elsewhere (`@sdd/...` paths), so its generated files must be self-contained. */
  usesInstalledFramework: boolean;
  rootDir: string;
  /** Relative path to active context file ('.sdd/context.yaml' or '.sdd/initiatives/<id>/context.yaml') */
  contextPath: string;
  /** Optional sharded initiative ID when using multi-initiative layout */
  initiativeId?: string;
  config: SddConfig;
  context: SddContext;
  constitution: string;
  glossary: string;
  specMd: string;
  designMd: string;
  tasksMd: string;
  activePacks: DomainPackManifest[];
  skills: LoadedSkill[];
  upstreamSources: UpstreamAssetInfo[];
  runtimeAdapters: RuntimeAdapterSpec[];
  specEngineAdapters: Map<SpecEngineId, SpecEngineAdapterSpec>;
}
