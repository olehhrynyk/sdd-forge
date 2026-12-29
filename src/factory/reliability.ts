import fs from "node:fs";
import path from "node:path";
import { getModelPricing, sumTokenUsages } from "../cost-tracker.ts";
import { computeInputsFingerprint, diffInputsFiles } from "../inputs-manifest.ts";
import { runCommand } from "../run-command.ts";
import { MAPPING_FILE } from "../reconcile/mapping.ts";
import { resolveSpecialistLenses } from "../specialist-lenses.ts";
import { sliceSpecForTask } from "../spec-slicer.ts";
import { isLive } from "../data-product/product.ts";
import { PRODUCT_FILE, readProduct } from "../data-product/project.ts";
import { personalData, riskTexts } from "../discovery.ts";
import type { AutonomyRung, LoadedProject, SddContext, SddTask } from "../types.ts";
import { lockedAppendLineSync, resolveRepoStateDir } from "./concurrency.ts";
import { evaluateIncidentRecurrence, readIncidents, sanitizeIncidentSample, type IncidentCluster } from "./incidents.ts";
import { evaluateTrustCalibration } from "./trust-ledger.ts";
import { needsChange } from "./problems.ts";
import type { FactoryRunResult, FactoryTimelineEntry } from "./types.ts";
import { commandHint } from "../framework.ts";
import { policyOfInitiative, reconciliationOfInitiative } from "./merge-policy.ts";
import { bindReconciliation, hasReconcileMapping } from "./reconcile-gate.ts";
import { listHeldUserFiles } from "./user-changes.ts";
import { initiativeBranch, isFactoryRecord, projectOnBranch, SETTING_PATHS } from "./worktree.ts";

export type FailureKind = "environment" | "timeout" | "defect";
export type FailureOwnerLayer = "Harness" | "Loop" | "Graph";
export type UndoCostTier = "NO_UNDO" | "CLEANUP_UNDO" | "ONE_CLICK_UNDO";

export interface DiffUndoClassification {
  tier: UndoCostTier;
  changedFiles: string[];
  matchedRules: string[];
  policy: "human_signoff_required" | "green_tests_and_independent_reviewer" | "auto_ship_on_green";
}

export interface PostmortemConstraintDraft {
  relativePath: string;
  upgradeCount: number;
  backlogCount: number;
  minRuns: number;
  yaml: string;
}

export interface LayerAttribution {
  layer: FailureOwnerLayer;
  subsystem: string;
  guidance: string;
}

export interface StartupReconciliationReport {
  orphanedWorktreesCleaned: number;
  invalidatedGates: string[];
  invalidatedReviews: string[];
  invalidatedTasks: string[];
  archivedIssuesCount?: number;
  archivedRejectedCount?: number;
  warnings: string[];
  mutatedContext: boolean;
}

export interface ApprovalEvidencePackage {
  gateId: string;
  stage: string;
  initiativeId: string;
  artifactSha: string;
  relativePath: string;
  requiredApprovers: string[];
  escalatedBy: string[];
  artifacts: string[];
  sourcesAndDecisions: string[];
  checksAndVerdicts: string[];
  caveats: string[];
  markdown: string;
  cliSummary: string;
}

export interface TargetedReturnScope {
  targetFiles: string[];
  preserveVerified: string[];
}

export interface EffectiveAutonomyRung {
  requested: AutonomyRung;
  effective: AutonomyRung;
  steppedDownReason?: string;
}

export interface ChangeCheckResult {
  changed: boolean;
  currentSha: string;
  previousSha: string | null;
  fingerprintPath: string;
}

export interface TokenEfficiencyAudit {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reReadSharePct: number;
  outputSharePct: number;
  topExpensiveSteps: Array<{
    action: string;
    role: string;
    model: string;
    totalTokens: number;
    cacheReadTokens: number;
    costUsd: number;
    suggestion: "SCRIPT" | "SLICE" | "LOWER_EFFORT" | "KEEP";
    reason: string;
  }>;
}

export interface ScheduleHealthAudit {
  loggedRuns: number;
  noChangeCount: number;
  noChangePct: number;
  failedCount: number;
  failedPct: number;
  draftLeftCount: number;
  verdict: "KEEP" | "SLOW_DOWN" | "DELETE_OR_WEBHOOK" | "PAUSE_FAILING";
  reason: string;
}

export interface RunLedgerEntry {
  timestamp: string;
  timestampMs: number;
  runId: string;
  initiative: string;
  status: string;
  driver: string;
  rung: string;
  steps: number;
  fixCycles: number;
  tokens: number;
  costUsd: number;
  usageSource: "cli" | "estimated" | "mixed" | "offline" | "unknown";
  note: string;
}

export interface WindowCohortStats {
  count: number;
  doneCount: number;
  blockedCount: number;
  completionRatePct: number;
  blockedSharePct: number;
  medianTokens: number;
  medianCostUsd: number;
  costPerDoneRunUsd: number | null;
}

export interface EfficiencyWindowMeter {
  status: "compared" | "insufficient_evidence";
  windowSize: number;
  activeRunsAnalyzed: number;
  estimatedSharePct: number;
  reliable: boolean;
  prior?: WindowCohortStats;
  recent?: WindowCohortStats;
  medianTokensDeltaPct?: number | null;
  medianCostDeltaPct?: number | null;
  note: string;
}

export interface FactoryRetroReport {
  runsAnalyzed: number;
  totalSteps: number;
  totalFixCycles: number;
  totalTokens: number;
  totalCostUsd: number;
  acceptedArtifacts: number;
  costPerAcceptedArtifactUsd: number;
  selfRecoveryRate: number;
  timeoutBreakdown: { silence: number; wall: number; other: number };
  tokenEfficiency: TokenEfficiencyAudit;
  scheduleHealth?: ScheduleHealthAudit;
  windowMeter?: EfficiencyWindowMeter;
  failureHotspots: Array<{ key: string; count: number; layer: FailureOwnerLayer; subsystem: string; sample: string }>;
  /** Cross-run structured incident clusters meeting the recurrence threshold (`distinctRuns >= 2`). */
  recurringIncidents?: IncidentCluster[];
  /** Singleton or below-threshold incident clusters held in backlog to prevent overfitting on one-offs. */
  backlogIncidents?: IncidentCluster[];
  layerBreakdown: Array<{ layer: FailureOwnerLayer; count: number; topSubsystem: string }>;
  rejectedApproachCount: number;
  rejectedSamples: Array<{ scope: string; cycle: number; approach: string; reason: string }>;
  driverSummary: Array<{ role: string; calls: number; failures: number; costUsd: number }>;
  recommendations: string[];
}

function sha256Short(parts: string[]): string {
  const hasher = new Bun.CryptoHasher("sha256");
  for (const p of parts) {
    hasher.update(p);
    hasher.update("\n---\n");
  }
  return hasher.digest("hex").slice(0, 16);
}

function readFileSafe(fullPath: string): string {
  try {
    return fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : "";
  } catch {
    return "";
  }
}

function runGit(args: string[], cwd: string): { ok: boolean; stdout: string } {
  try {
    const proc = runCommand(["git", ...args], { cwd });
    return {
      ok: proc.exitCode === 0,
      stdout: new TextDecoder().decode(proc.stdout).trim(),
    };
  } catch {
    return { ok: false, stdout: "" };
  }
}

function collectFilesHash(rootDir: string, relPaths: string[]): string {
  const parts: string[] = [];
  for (const rel of relPaths) {
    const fullDir = path.join(rootDir, rel);
    if (!fs.existsSync(fullDir)) continue;
    if (!fs.statSync(fullDir).isDirectory()) {
      parts.push(`${rel}:${readFileSafe(fullDir)}`);
      continue;
    }
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          const r = path.relative(rootDir, full).replaceAll("\\", "/");
          parts.push(`${r}:${readFileSafe(full)}`);
        }
      }
    };
    walk(fullDir);
  }
  return sha256Short(parts);
}

const hashOfCode = (rootDir: string): string => collectFilesHash(rootDir, ["src", "tests", "scripts"]);

/** What stands for a promotion. Without Git there is no change to name, so the code stands for it. */
export const gate6ArtifactSha = (rootDir: string, changeSha: string | null, reconciliation: Parameters<typeof bindReconciliation>[1]): string =>
  bindReconciliation(changeSha ? changeSha.slice(0, 16) : hashOfCode(rootDir), reconciliation);

/**
 * Computes a deterministic 16-char SHA-256 fingerprint of the authoritative artifact(s)
 * bound to a given SDD stage or gate so post-approval edits automatically invalidate stale verdicts
 * without false invalidations from later stages' unrelated mutations.
 */
export function computeStageArtifactSha(
  rootDir: string,
  project: LoadedProject,
  stageOrGate: string,
  reviewedFiles?: string[],
  opts: { callerRootDir?: string } = {},
): string {
  const norm = stageOrGate.toLowerCase();

  if (norm === "discovery" || norm === "explainer" || norm === "gate_1_discovery") {
    const scanDir = path.join(rootDir, ".sdd/scan-results");
    const scanParts: string[] = [];
    if (fs.existsSync(scanDir)) {
      for (const f of fs.readdirSync(scanDir).sort()) {
        scanParts.push(`${f}:${readFileSafe(path.join(scanDir, f))}`);
      }
    }
    // Scope discovery hash strictly to discovery outputs (exclude open_questions mutated in Stage 1)
    const discoveryCore = {
      entities: project.context.discovery?.entities ?? [],
      seams: project.context.discovery?.seams ?? [],
      risks: project.context.discovery?.risks ?? [],
    };
    return sha256Short([JSON.stringify(discoveryCore), ...scanParts]);
  }

  if (norm === "requirements" || norm === "interviewer" || norm === "gate_2_requirements") {
    const confirmed = (project.context.decisions ?? []).map((d) => ({
      id: d.id,
      topic: d.topic,
      decision: d.decision,
      status: d.status,
    }));
    return sha256Short([JSON.stringify(confirmed)]);
  }

  if (norm === "specification" || norm === "spec" || norm === "gate_3_spec") {
    const specPath = project.context.artifacts?.spec_path
      ? path.join(rootDir, project.context.artifacts.spec_path)
      : "";
    const designPath = project.context.artifacts?.design_path
      ? path.join(rootDir, project.context.artifacts.design_path)
      : "";
    // Scope specification hash strictly to canonical spec.md + design.md
    // (ODPS/ODCS contract files are implemented/updated in Stage 4 and verified by Stage 5/6)
    return sha256Short([
      specPath ? readFileSafe(specPath) : project.specMd ?? "",
      designPath ? readFileSafe(designPath) : project.designMd ?? "",
    ]);
  }

  if (norm === "planning" || norm === "planner" || norm === "gate_4_plan") {
    const tasksPath = project.context.artifacts?.tasks_path
      ? path.join(rootDir, project.context.artifacts.tasks_path)
      : "";
    const taskStruct = (project.context.tasks ?? []).map((t) => ({
      id: t.id,
      seam: t.seam,
      blocked_by: t.blocked_by,
      output_paths: t.output_paths,
      spec_refs: t.spec_refs,
    }));
    return sha256Short([tasksPath ? readFileSafe(tasksPath) : project.tasksMd ?? "", JSON.stringify(taskStruct)]);
  }

  // Wave-scoped reviews: hash ONLY the files belonging to that wave when recorded
  if (norm.startsWith("wave_") && reviewedFiles && reviewedFiles.length > 0) {
    const parts = [...new Set(reviewedFiles)]
      .filter((f) => !f.startsWith(".sdd/audit/"))
      .sort()
      .map((rel) => `${rel}:${readFileSafe(path.join(rootDir, rel))}`);
    return sha256Short(parts);
  }

  // Gate 6 promotion binds directly to the candidate branch/folder change fingerprint (never just caller checkout files),
  // and to what the data reconciliation says when the product has one
  if (norm === "gate_6_promote") {
    const { changeSha } = policyOfInitiative(rootDir, project);
    return gate6ArtifactSha(rootDir, changeSha, reconciliationOfInitiative(rootDir, project, opts.callerRootDir));
  }

  // Code / Validation / Gate 5 / Runtime Verify -> bind to code + contracts tree
  return hashOfCode(rootDir);
}

/**
 * Detects OS/CLI sandbox network or localhost-socket restrictions (e.g., Codex Seatbelt
 * blocking outbound HTTP API fetches or 127.0.0.1 test server binds during Stage 6 verification).
 */
export function isSandboxNetworkError(errorText: string | undefined): boolean {
  const text = String(errorText ?? "");
  return /network and socket restrictions|socket restrictions|network restrictions|Operation not permitted|EPERM\b|nodename nor servname|Temporary failure in name resolution|getaddrinfo failed|sandbox.*(?:network|socket|blocked)|(?:could not|cannot|unable to|failed to)\s+(?:bind|open|listen|create|start)\b[^\n]*(?:port|loopback|localhost|127\.0\.0\.1|socket|listener)|(?:loopback|local\s+tcp)\s+(?:port|listener|socket)/i.test(
    text,
  );
}

/**
 * Classifies worker failures so harness/environment/timeout failures are cleanly separated
 * from actual code or specification defects (and never trigger pointless code-fix cycles).
 */
export function classifyWorkerFailure(
  errorText: string | undefined,
  exitCode?: number,
  timedOut?: boolean,
): FailureKind {
  if (timedOut || exitCode === 124) return "timeout";
  const text = String(errorText ?? "");
  if (/\btimed?\s*out\b|\[silence_timeout\]|\[wall_timeout\]|ETIMEDOUT|AbortError/i.test(text)) return "timeout";
  if (
    isSandboxNetworkError(text) ||
    /not supported when using|command not found|executable (?:file )?not found|ENOENT|ECONNREFUSED|EACCES|HTTP 401|HTTP 403|HTTP 429|rate limit|insufficient_quota|quota exceeded|usage limit|hit your (?:\S+ )?limit|too many requests|credit balance is too low|authentication failed|invalid api key|not logged in|port_unavailable|OpenHands server error/i.test(
      text,
    )
  ) {
    return "environment";
  }
  return "defect";
}

const RESOLVED_ISSUES = ".sdd/audit/resolved-issues.jsonl";

/**
 * Archives `status: "fixed"` review issues out of `.sdd/context.yaml#issues` into an append-only
 * `.sdd/audit/resolved-issues.jsonl` ledger so `.sdd/context.yaml` stays compact and avoids
 * inflating worker prompt token costs across long multi-wave runs.
 */
export function archiveResolvedIssues(
  rootDir: string,
  project: LoadedProject,
): { archivedCount: number; archivePath: string } {
  const archiveRel = RESOLVED_ISSUES;
  const issues = project.context.issues ?? [];
  const resolved = issues.filter((i) => i.status === "fixed");
  if (resolved.length === 0) {
    return { archivedCount: 0, archivePath: archiveRel };
  }

  const archiveFull = path.join(rootDir, archiveRel);
  fs.mkdirSync(path.dirname(archiveFull), { recursive: true });
  const archivedAt = new Date().toISOString();
  const initiativeId = project.context.initiative?.id ?? "default";
  const lines = resolved.map((iss) =>
    JSON.stringify({
      archived_at: archivedAt,
      initiative_id: initiativeId,
      ...iss,
    }),
  );
  fs.appendFileSync(archiveFull, `${lines.join("\n")}\n`, "utf8");
  project.context.issues = issues.filter((i) => i.status !== "fixed");
  return { archivedCount: resolved.length, archivePath: archiveRel };
}

/** What reviewers of earlier waves found in the code of an initiative and a repair settled: the latest ones, short, without repetitions. */
export function listSettledFindings(rootDir: string, initiativeId: string, max = 10): string[] {
  const texts: string[] = [];
  for (const line of readFileSafe(path.join(rootDir, RESOLVED_ISSUES)).split("\n")) {
    try {
      const { initiative_id, found_in, description, evidence } = JSON.parse(line) as Record<string, unknown>;
      if (initiative_id === initiativeId && found_in && description) texts.push(sanitizeIncidentSample(`${description}${evidence ? ` (${evidence})` : ""}`, 300));
    } catch {
      // An empty or broken line
    }
  }
  return [...new Set(texts)].slice(-max);
}

/**
 * Caps inline `.sdd/context.yaml#rejected_approaches` to the most recent `maxInline` entries,
 * archiving older dead-end records into `.sdd/audit/rejected-approaches.jsonl` so long runs
 * do not carry unbounded history on every worker prompt read.
 */
export function archiveOverflowRejectedApproaches(
  rootDir: string,
  project: LoadedProject,
  maxInline = 10,
): { archivedCount: number; archivePath: string } {
  const archiveRel = ".sdd/audit/rejected-approaches.jsonl";
  const cap = Math.max(1, Math.floor(maxInline));
  const approaches = project.context.rejected_approaches ?? [];
  if (approaches.length <= cap) {
    return { archivedCount: 0, archivePath: archiveRel };
  }
  const overflow = approaches.slice(0, approaches.length - cap);
  const kept = approaches.slice(approaches.length - cap);
  const archiveFull = path.join(rootDir, archiveRel);
  fs.mkdirSync(path.dirname(archiveFull), { recursive: true });
  const archivedAt = new Date().toISOString();
  const initiativeId = project.context.initiative?.id ?? "default";
  const lines = overflow.map((entry) =>
    JSON.stringify({
      archived_at: archivedAt,
      initiative_id: initiativeId,
      ...entry,
    }),
  );
  fs.appendFileSync(archiveFull, `${lines.join("\n")}\n`, "utf8");
  project.context.rejected_approaches = kept;
  return { archivedCount: overflow.length, archivePath: archiveRel };
}

/**
 * Computes a deterministic signature for a set of blocking issues to detect stalled fix loops
 * where consecutive cycles reproduce the exact same defects without progress.
 */
export function computeDefectSignature(
  issues: Array<{ id?: string; axis?: string; severity?: string; description?: string; evidence?: string }>,
): string {
  const normalized = issues
    .filter((i) => !i.severity || i.severity === "blocking")
    .map((i) => {
      const axis = String(i.axis ?? "standards").toLowerCase();
      const ev = String(i.evidence ?? "").split(":")[0].trim().toLowerCase();
      const desc = String(i.description ?? "")
        .toLowerCase()
        // Follows the load of the computer, so the same failure of a test command can come with another number
        .replace(/ --(parallel|max-concurrency)=\d+/g, "")
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .slice(0, 120);
      return `${axis}|${ev}|${desc}`;
    })
    .sort();
  return sha256Short(normalized);
}

/** Files the Factory itself writes and commits in every round: they say nothing about whether the work changed. */
const FACTORY_RECORDS = [".sdd/audit", ".sdd/prs", ".sdd/context.yaml", ".sdd/initiatives/*/context.yaml"];

/**
 * Fingerprint of the project's files, committed or not, to notice that a fix cycle changed nothing.
 * The commit id is no part of it: each cycle commits its own record, so the id is always new.
 */
export function computeWorkingTreeDiffSha(rootDir: string): string {
  const isGit = runGit(["rev-parse", "--is-inside-work-tree"], rootDir).ok;
  if (isGit) {
    const work = ["--", ".", ...FACTORY_RECORDS.map((p) => `:(exclude,glob)${p}`), ...FACTORY_RECORDS.map((p) => `:(exclude,glob)${p}/**`)];
    const committed = [
      ...runGit(["ls-tree", "HEAD"], rootDir).stdout.split("\n").filter((l) => !l.endsWith("\t.sdd")),
      ...runGit(["ls-tree", "-r", "HEAD", ".sdd/"], rootDir).stdout.split("\n").filter((l) => !isFactoryRecord(l.split("\t")[1] ?? "")),
    ].join("\n");
    const againstHead = runGit(["diff", "HEAD", ...work], rootDir);
    const diff = againstHead.ok ? againstHead.stdout : runGit(["diff", ...work], rootDir).stdout; // No commit yet
    const status = runGit(["status", "--porcelain", ...work], rootDir).stdout;
    return sha256Short([committed, status, diff]);
  }
  return collectFilesHash(rootDir, ["src", "tests", "scripts", ".sdd/specs"]);
}

/**
 * Computes targeted return boundaries for Stage 5 fix cycles:
 * identifies the files cited in blocking review evidence AND lists already-verified
 * files/seams from passing tasks that should be preserved untouched.
 */
export function extractTargetAndPreservedScope(
  project: LoadedProject,
  blockingIssues: Array<{ evidence?: string; description?: string }>,
): TargetedReturnScope {
  const targetSet = new Set<string>();
  const pathTokenRe =
    /(?:^|[\s([`'",;:])((?:(?:src|tests|scripts|contracts|app|etl|docs|openspec|\.sdd)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)|odps\.yaml)\b/g;

  for (const iss of blockingIssues) {
    const combined = `${iss.evidence ?? ""} ${iss.description ?? ""}`;
    for (const m of combined.matchAll(pathTokenRe)) {
      targetSet.add(m[1]);
    }
  }

  const preserveSet = new Set<string>();
  for (const t of project.context.tasks ?? []) {
    if (t.status !== "done") continue;
    const taskTouchesTarget = (t.output_paths ?? []).some((p) => targetSet.has(p));
    if (!taskTouchesTarget) {
      for (const p of t.output_paths ?? []) {
        if (!p.startsWith(".sdd/audit/")) preserveSet.add(p);
      }
    }
  }

  return {
    targetFiles: [...targetSet].sort(),
    preserveVerified: [...preserveSet].sort(),
  };
}

/**
 * Recovery-as-reconciliation executed on every Factory startup/resume:
 *  1. Cleans orphaned `.sdd/worktrees/*` left behind by crashed/interrupted runs.
 *  2. Checks active git branch vs `context.yaml#pull_request.branch`.
 *  3. Verifies `artifact_sha` on approved gates & passed phase reviews — invalidating
 *     any approval/review whose bound artifact drifted after sign-off.
 */
export function reconcileFactoryStateOnStartup(
  rootDir: string,
  project: LoadedProject,
  opts: { callerRootDir?: string } = {},
): StartupReconciliationReport {
  const report: StartupReconciliationReport = {
    orphanedWorktreesCleaned: 0,
    invalidatedGates: [],
    invalidatedReviews: [],
    invalidatedTasks: [],
    warnings: [],
    mutatedContext: false,
  };

  // 1. Clean orphaned worktrees under .sdd/worktrees/
  //    When running a sharded initiative, only clean worktrees scoped to this initiative
  //    so concurrent initiatives running via Promise.all cannot delete each other's active worktrees.
  const wtRoot = path.join(rootDir, ".sdd/worktrees");
  const isSharded = Boolean(project.contextPath && project.contextPath.includes("/initiatives/"));
  const initSlug = project.context.initiative?.id?.toLowerCase().replace(/[^a-z0-9-]+/g, "-") ?? "";
  if (fs.existsSync(wtRoot)) {
    const entries = fs.readdirSync(wtRoot, { withFileTypes: true }).filter((e) => e.isDirectory());
    for (const entry of entries) {
      if (isSharded && initSlug && !entry.name.toLowerCase().includes(initSlug)) {
        continue;
      }
      const fullWt = path.join(wtRoot, entry.name);
      runGit(["worktree", "remove", "--force", fullWt], rootDir);
      try {
        if (fs.existsSync(fullWt)) fs.rmSync(fullWt, { recursive: true, force: true });
        report.orphanedWorktreesCleaned++;
      } catch {
        report.warnings.push(`Could not remove orphaned worktree ${fullWt}`);
      }
    }
    if (report.orphanedWorktreesCleaned > 0) {
      runGit(["worktree", "prune"], rootDir);
    }
  }

  // 2. Reconcile active git branch vs recorded open PR
  const pr = project.context.pull_request;
  if (pr && pr.status === "open" && runGit(["rev-parse", "--is-inside-work-tree"], rootDir).ok) {
    const curBranch = runGit(["branch", "--show-current"], rootDir).stdout;
    if (curBranch && curBranch !== pr.branch) {
      report.warnings.push(
        `Git branch '${curBranch}' differs from open PR '${pr.id}' branch '${pr.branch}'; VCS adapter will reconcile.`,
      );
    }
  }

  // 3. Verify artifact-hash-bound approvals on gates (only when artifact_sha was stamped!)
  //    Gate 6 only for a product with a `reconcile.yaml`: its data can change after the approval while no file does. For others,
  //    `whyApprovalDoesNotCount` compares the change itself before the merge
  const isMerged = project.context.pull_request?.status === "merged";
  const reconciliation = isMerged || !project.context.gates?.gate_6_promote?.artifact_sha ? null : reconciliationOfInitiative(rootDir, project, opts.callerRootDir);
  const verifiableGates = ["gate_1_discovery", "gate_2_requirements", "gate_3_spec", "gate_4_plan", "gate_5_review", ...(reconciliation ? ["gate_6_promote"] : [])];
  for (const gateId of verifiableGates) {
    const gate = project.context.gates?.[gateId];
    if (!gate || gate.status !== "approved" || !gate.artifact_sha) continue;
    const currentSha = computeStageArtifactSha(rootDir, project, gateId, undefined, opts);
    if (currentSha !== gate.artifact_sha) {
      gate.status = "pending";
      gate.invalidated_reason = `Artifact drifted after approval (approved=${gate.artifact_sha}, current=${currentSha})`;
      report.invalidatedGates.push(gateId);
      report.mutatedContext = true;
    }
  }

  // 4. Verify artifact-hash-bound phase reviews (only when artifact_sha was stamped!)
  for (const [phase, rev] of Object.entries(project.context.phase_reviews ?? {})) {
    if (rev.status !== "pass" || !rev.artifact_sha) continue;
    const currentSha = computeStageArtifactSha(rootDir, project, phase, rev.reviewed_files);
    if (currentSha !== rev.artifact_sha) {
      rev.status = "stale";
      rev.notes = `Invalidated on resume: artifact changed since review (reviewed=${rev.artifact_sha}, current=${currentSha})`;
      report.invalidatedReviews.push(phase);
      report.mutatedContext = true;
    }
  }

  // 4b. Verify inputs/ provenance hash (IMP-001): when inputs_sha was stamped at Discovery and any
  //     file under inputs/ drifted, stale dependent Gate 1/2/3 approvals and phase reviews with exact
  //     changed-file diagnostics while leaving green tasks intact until spec_slice_sha changes.
  const stampedInputsSha = project.context.artifacts?.inputs_sha;
  if (stampedInputsSha) {
    const currentInputs = computeInputsFingerprint(rootDir);
    if (currentInputs.inputsSha !== stampedInputsSha) {
      const diff = diffInputsFiles(project.context.artifacts?.inputs_files, currentInputs.files);
      const diffParts: string[] = [];
      if (diff.added.length > 0) diffParts.push(`added=[${diff.added.join(", ")}]`);
      if (diff.modified.length > 0) diffParts.push(`modified=[${diff.modified.join(", ")}]`);
      if (diff.removed.length > 0) diffParts.push(`removed=[${diff.removed.join(", ")}]`);
      const detail = diffParts.length > 0 ? diffParts.join("; ") : `inputs_sha ${stampedInputsSha} -> ${currentInputs.inputsSha || "empty"}`;
      const reason = `Human inputs/ drifted after approval (${detail})`;

      for (const depGateId of ["gate_1_discovery", "gate_2_requirements", "gate_3_spec"]) {
        const g = project.context.gates?.[depGateId];
        if (!g || g.status !== "approved") continue;
        g.status = "pending";
        g.invalidated_reason = reason;
        if (!report.invalidatedGates.includes(depGateId)) {
          report.invalidatedGates.push(depGateId);
        }
        report.mutatedContext = true;
      }

      for (const depPhase of ["discovery", "requirements", "specification"]) {
        const rev = project.context.phase_reviews?.[depPhase];
        if (!rev || rev.status !== "pass") continue;
        rev.status = "stale";
        rev.notes = `Invalidated on resume: ${reason}`;
        if (!report.invalidatedReviews.includes(depPhase)) {
          report.invalidatedReviews.push(depPhase);
        }
        report.mutatedContext = true;
      }
    }
  }

  // 5. Per-REQ incremental dependency invalidation: if a spec_refs slice changed after a task completed,
  //    invalidate ONLY that task and its transitive blocked_by dependents (preserving unaffected green tasks).
  const invalidatedTasks = invalidateChangedTaskDependencies(project);
  if (invalidatedTasks.length > 0) {
    report.invalidatedTasks.push(...invalidatedTasks);
    report.mutatedContext = true;
  }

  // 6. Keep `.sdd/context.yaml` compact across BLOCKED/resumed runs (not just PASS runs):
  //    archive `status: "fixed"` issues and cap inline `rejected_approaches` at 10 entries.
  const archivedIssues = archiveResolvedIssues(rootDir, project);
  if (archivedIssues.archivedCount > 0) {
    report.archivedIssuesCount = archivedIssues.archivedCount;
    report.mutatedContext = true;
  }
  const archivedRejected = archiveOverflowRejectedApproaches(rootDir, project, 10);
  if (archivedRejected.archivedCount > 0) {
    report.archivedRejectedCount = archivedRejected.archivedCount;
    report.mutatedContext = true;
  }

  return report;
}

/**
 * Computes a deterministic SHA-256 fingerprint of a task's mapped REQ-* spec slice
 * (using `sliceSpecForTask`) so editing REQ-05 only invalidates tasks that reference REQ-05
 * (and their downstream DAG dependents), preserving unaffected completed tasks.
 */
export function computeTaskSpecSliceSha(project: LoadedProject, task: SddTask): string {
  const slice = sliceSpecForTask(project, task);
  return sha256Short([task.id, task.seam ?? "", slice.markdown]);
}

/**
 * Incremental DAG invalidation ("invalidate dependencies, not everything"):
 * Checks every `done` task that has a stamped `spec_slice_sha`. If its spec slice changed,
 * marks that task AND all transitive downstream `blocked_by` dependents back to `ready`/`pending`
 * with `invalidated_reason`, while preserving every unaffected `done` task intact.
 */
export function invalidateChangedTaskDependencies(project: LoadedProject): string[] {
  const tasks = project.context.tasks ?? [];
  if (tasks.length === 0) return [];

  const directStale = new Map<string, string>();
  for (const t of tasks) {
    if (t.status !== "done" || !t.spec_slice_sha) continue;
    const currentSha = computeTaskSpecSliceSha(project, t);
    if (currentSha !== t.spec_slice_sha) {
      directStale.set(t.id, `Referenced spec slice changed (${t.spec_slice_sha} -> ${currentSha})`);
    }
  }
  if (directStale.size === 0) return [];

  // Transitive closure over blocked_by edges
  const allInvalidated = new Map<string, string>(directStale);
  let changed = true;
  while (changed) {
    changed = false;
    for (const t of tasks) {
      if (allInvalidated.has(t.id)) continue;
      const staleDep = (t.blocked_by ?? []).find((dep) => allInvalidated.has(dep));
      if (staleDep && (t.status === "done" || t.status === "in_progress")) {
        allInvalidated.set(t.id, `Upstream dependency '${staleDep}' was invalidated by spec change`);
        changed = true;
      }
    }
  }

  const doneSet = new Set(tasks.filter((t) => t.status === "done" && !allInvalidated.has(t.id)).map((t) => t.id));
  for (const t of tasks) {
    const reason = allInvalidated.get(t.id);
    if (!reason) continue;
    const depsSatisfied = (t.blocked_by ?? []).every((dep) => doneSet.has(dep));
    t.status = depsSatisfied ? "ready" : "pending";
    t.invalidated_reason = reason;
    t.spec_slice_sha = null;
  }

  return [...allInvalidated.keys()];
}

/**
 * Deterministic action ID helper for idempotent external commitments (VCS comments, commits, approvals, merges).
 */
export function makeActionId(parts: Array<string | number | undefined | null>): string {
  return parts
    .filter((p) => p !== undefined && p !== null && String(p).trim() !== "")
    .map((p) => String(p).trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-"))
    .join(":");
}

export function hasCompletedAction(ctx: SddContext, actionId: string): boolean {
  return Boolean(ctx.completed_actions?.[actionId]);
}

export function recordCompletedAction(ctx: SddContext, actionId: string, detail?: string): void {
  ctx.completed_actions = ctx.completed_actions ?? {};
  ctx.completed_actions[actionId] = {
    at: new Date().toISOString(),
    ...(detail ? { detail } : {}),
  };
}

/**
 * Builds and persists a self-contained 4-box Human Approval Evidence Package
 * (Artifact + SHA, Traceable Sources & ADRs, Checks & Cross-Driver Verdicts, Open Caveats)
 * whenever the Factory pauses at a human gate.
 */
export function buildApprovalPackage(
  rootDir: string,
  project: LoadedProject,
  opts: {
    gateId: string;
    stage: string;
    escalatedBy: string[];
    requiredApprovers: string[];
    initiativeId?: string;
    callerRootDir?: string;
  },
): ApprovalEvidencePackage {
  const initId = opts.initiativeId ?? project.context.initiative.id;
  const artifactSha = computeStageArtifactSha(rootDir, project, opts.gateId, undefined, { callerRootDir: opts.callerRootDir });
  const safeGate = opts.gateId.replace(/[^a-zA-Z0-9_-]+/g, "-");
  const suffix = opts.initiativeId ? `-${opts.initiativeId}` : "";
  const relativePath = `.sdd/audit/approval-package-${safeGate}${suffix}.md`;

  // Box 1: Authoritative artifacts bound to this gate
  const artifacts: string[] = [];
  if (opts.stage === "discovery") {
    for (const s of project.context.artifacts?.scan_results ?? []) artifacts.push(s);
    artifacts.push(`.sdd/specs/${initId}/current-state.md`);
  } else if (opts.stage === "requirements") {
    artifacts.push(project.contextPath);
    for (const d of project.context.decisions ?? []) {
      if (d.adr_ref) artifacts.push(d.adr_ref);
    }
  } else if (opts.stage === "specification") {
    if (project.context.artifacts?.spec_path) artifacts.push(project.context.artifacts.spec_path);
    if (project.context.artifacts?.design_path) artifacts.push(project.context.artifacts.design_path);
    if (fs.existsSync(path.join(rootDir, "odps.yaml"))) artifacts.push("odps.yaml");
  } else if (opts.stage === "planning") {
    if (project.context.artifacts?.tasks_path) artifacts.push(project.context.artifacts.tasks_path);
  } else {
    for (const t of project.context.tasks ?? []) {
      for (const p of t.output_paths ?? []) artifacts.push(p);
    }
    if (fs.existsSync(path.join(rootDir, "docs/SOLUTION-ARCHITECTURE.md"))) {
      artifacts.push("docs/SOLUTION-ARCHITECTURE.md");
    }
  }
  const promotes = opts.gateId === "gate_6_promote";
  if (promotes && hasReconcileMapping(rootDir)) artifacts.unshift(MAPPING_FILE);
  const uniqueArtifacts = [...new Set(artifacts)].slice(0, 12);

  // Box 2: Traceable sources, input provenance, decisions & ADRs
  const sourcesAndDecisions: string[] = [];
  const liveInputsFp = computeInputsFingerprint(rootDir);
  if (liveInputsFp.exists) {
    sourcesAndDecisions.push(`Inputs snapshot (\`inputs_sha=${liveInputsFp.inputsSha}\`, ${liveInputsFp.files.length} file(s)):`);
    for (const f of liveInputsFp.files.slice(0, 8)) {
      sourcesAndDecisions.push(`  - \`${f.path}\` (sha=\`${f.sha256}\`, ${f.bytes}B)`);
    }
  }
  for (const s of project.context.artifacts?.scan_results ?? []) {
    sourcesAndDecisions.push(`Scan artifact: \`${s}\``);
  }
  for (const d of project.context.decisions ?? []) {
    const adr = d.adr_ref ? ` (ADR: \`${d.adr_ref}\`)` : "";
    sourcesAndDecisions.push(`${d.id} [${d.status}] ${d.topic}: ${d.decision}${adr}`);
  }
  if (sourcesAndDecisions.length === 0) {
    sourcesAndDecisions.push("No confirmed decisions recorded yet.");
  }

  // Box 3: Checks & cross-driver verdicts already performed
  const checksAndVerdicts: string[] = [];
  for (const [k, v] of Object.entries(project.context.checks ?? {})) {
    if (!v || v.status === "not_run") continue;
    const failCount = v.failures?.length ?? 0;
    checksAndVerdicts.push(
      `Gatekeeper \`${k}\`: **${v.status.toUpperCase()}**${failCount > 0 ? ` (${failCount} failure(s))` : ""}${k === "data_reconcile" && v.result ? `, ${v.result}` : ""}`,
    );
  }
  for (const [phase, rev] of Object.entries(project.context.phase_reviews ?? {})) {
    if (!rev || rev.status === "not_run") continue;
    checksAndVerdicts.push(
      `Phase Review \`${phase}\`: **${rev.status.toUpperCase()}** (${rev.reviewer_driver ?? "default"}/${rev.reviewer_model ?? "default"}${rev.artifact_sha ? `, sha=${rev.artifact_sha}` : ""})`,
    );
  }
  const doubtAudit = project.context.doubt_audit;
  if (doubtAudit && doubtAudit.verdict !== "skipped") {
    checksAndVerdicts.push(
      `Adversarial Critic (\`doubt_driven\`): **${doubtAudit.verdict.toUpperCase()}** (cycle=${doubtAudit.cycle}, triggers=[${doubtAudit.triggers.join(", ")}], blocking=${doubtAudit.blocking_count}, dropped_unverified=${doubtAudit.dropped_unverified_count})`,
    );
  }
  const matchedLenses = resolveSpecialistLenses(uniqueArtifacts, project);
  if (matchedLenses.lenses.length > 0) {
    checksAndVerdicts.push(
      `Specialist Lenses Activated: ${matchedLenses.lenses.map((l) => `\`${l.id}\``).join(", ")}`,
    );
  }
  if (checksAndVerdicts.length === 0) {
    checksAndVerdicts.push("No mechanical checks or cross-driver reviews recorded yet.");
  }

  // Box 4: Open caveats, risks, escalation triggers & unresolved questions
  const caveats: string[] = [];
  if (opts.escalatedBy.length > 0) {
    caveats.push(`Gate escalated by: ${opts.escalatedBy.join(", ")}`);
  }
  // Every one of them, because this is what a person approves. Names, counts and states, never a value
  if (promotes) for (const point of project.context.checks?.data_reconcile?.failures ?? []) caveats.push(`Data Reconciliation: ${point}`);
  const openQs = (project.context.discovery?.open_questions ?? []).filter((q) => q.status === "open");
  for (const q of openQs) {
    caveats.push(`Open Question ${q.id}: ${q.question}`);
  }
  for (const risk of riskTexts(project.context)) caveats.push(`Risk: ${risk}`);
  const openIssues = (project.context.issues ?? []).filter((i) => i.status === "open");
  for (const iss of openIssues) {
    caveats.push(`Open Issue ${String(iss.id ?? "")} [${String(iss.severity ?? "warning")}]: ${String(iss.description ?? "")}`);
  }
  const gateRecord = project.context.gates?.[opts.gateId];
  if (gateRecord?.invalidated_reason) {
    caveats.push(`Prior approval invalidated: ${gateRecord.invalidated_reason}`);
  }
  if (caveats.length === 0) {
    caveats.push("No open caveats, unresolved questions, or blocking issues.");
  }

  const lines: string[] = [
    `# Human Approval Evidence Package — \`${opts.gateId}\``,
    "",
    `| Field | Value |`,
    `|---|---|`,
    `| **Initiative** | \`${initId}\` (${project.context.initiative.title}) |`,
    `| **Stage** | \`${opts.stage}\` |`,
    `| **Artifact Version (SHA)** | \`${artifactSha}\` |`,
    `| **Diff Undo-Cost Tier** | \`${classifyDiffUndoTier(listChangedFilesAgainstBase(rootDir, project.context.pull_request?.base_branch)).tier}\` |`,
    `| **Required Approvers** | ${opts.requiredApprovers.map((a) => `\`${a}\``).join(", ") || "`owner`"} |`,
    `| **Escalation Triggers** | ${opts.escalatedBy.length > 0 ? opts.escalatedBy.join(", ") : "none"} |`,
    `| **Generated At** | \`${new Date().toISOString()}\` |`,
    "",
    "## 1. Artifact Under Review",
    ...(uniqueArtifacts.length > 0 ? uniqueArtifacts.map((a) => `- \`${a}\``) : ["- _No stage artifacts declared yet._"]),
    "",
    "## 2. Traceable Sources, Decisions & ADRs",
    ...sourcesAndDecisions.map((s) => `- ${s}`),
    "",
    "## 3. Checks & Cross-Driver Verdicts Already Performed",
    ...checksAndVerdicts.map((c) => `- ${c}`),
    "",
    "## 4. Open Caveats, Risks & Uncertainties",
    ...caveats.map((c) => `- ${c}`),
    "",
    "## Approve Command",
    "```bash",
    commandHint(`bun run factory resume -- --approve ${opts.gateId} --actor "<your-name>"`),
    "```",
    "",
  ];
  const markdown = lines.join("\n");

  const fullPath = path.join(rootDir, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, markdown, "utf8");

  const cliSummary = [
    `Approval Package: ${relativePath} (sha=${artifactSha})`,
    `  Approvers: ${opts.requiredApprovers.join(", ") || "owner"}${opts.escalatedBy.length > 0 ? ` | Escalated: ${opts.escalatedBy.join(", ")}` : ""}`,
    `  Checks   : ${checksAndVerdicts.length} recorded | Caveats: ${caveats.filter((c) => !c.startsWith("No open caveats")).length}`,
  ].join("\n");

  return {
    gateId: opts.gateId,
    stage: opts.stage,
    initiativeId: initId,
    artifactSha,
    relativePath,
    requiredApprovers: opts.requiredApprovers,
    escalatedBy: opts.escalatedBy,
    artifacts: uniqueArtifacts,
    sourcesAndDecisions,
    checksAndVerdicts,
    caveats,
    markdown,
    cliSummary,
  };
}

/**
 * Maps a failure hotspot/message to the architectural layer that owns it
 * (Harness vs Loop vs Graph) so operators debug the right invariant before touching prompts.
 */
export function classifyFailureLayer(key: string, sample: string): LayerAttribution {
  const text = `${key} ${sample}`.toLowerCase();

  // Graph layer: dependencies, stale artifacts, invalidation, wave ordering, spec traceability
  if (
    /stale|drifted|invalidat|outdated|dependency|blocked_by|wave|premature|projection|openspec|sync|missing req|spec_refs|issue:spec/.test(
      text,
    )
  ) {
    return {
      layer: "Graph",
      subsystem: /stale|drifted|invalidat|outdated|projection/.test(text)
        ? "artifact versioning & invalidation"
        : "dependencies & spec contract",
      guidance: "Tighten Stage 2/3 contract mapping or artifact_sha/spec_slice_sha invalidation.",
    };
  }

  // Loop layer: stalls, retries, circuit breaker, timeouts, fix exhaustion
  if (/stall|circuit breaker|exhausted|max_fix_cycles|fix_cycle|phase_fix|wave_.*_fix|timeout|timed out|budget/.test(text)) {
    return {
      layer: "Loop",
      subsystem: /stall|circuit breaker|exhausted/.test(text) ? "feedback & termination" : "budgets & recovery",
      guidance: "Improve structured defect work orders, add rejected_approaches guard, or narrow task slice.",
    };
  }

  // Harness layer: permissions, scope, PII, secrets, SQL hygiene, tool/env errors, standards
  if (/secret|pii|salt|permission|output_paths|readonly|read-only|auth|401|environment|sql|odps|odcs|issue:standards/.test(text)) {
    return {
      layer: "Harness",
      subsystem: /secret|pii|salt|permission|output_paths|readonly|read-only/.test(text)
        ? "permissions & scope boundaries"
        : "deterministic validation & tools",
      guidance: "Enforce mechanically in gatekeeper/PreToolUse hook or narrow MCP tool interface ($0.00 before LLM).",
    };
  }

  return {
    layer: "Loop",
    subsystem: "evaluation & repair",
    guidance: "Inspect structured review verdict and verify acceptance criteria.",
  };
}

/**
 * Operational Learning Loop (`bun run factory retro`):
 * Reads historical `.sdd/audit/factory-timeline*.json` and `.sdd/context.yaml`
 * to surface recurring failure hotspots with Harness/Loop/Graph layer attribution,
 * cost per accepted artifact, self-recovery rate, and recommendations without auto-mutating rules.
 */
export function buildFactoryRetro(rootDir: string, project: LoadedProject): FactoryRetroReport {
  const auditDir = path.join(rootDir, ".sdd/audit");
  const timelineFiles = fs.existsSync(auditDir)
    ? fs
        .readdirSync(auditDir)
        .filter((f) => /^factory-timeline.*\.json$/.test(f))
        .sort()
    : [];

  let totalSteps = 0;
  let totalFixCycles = 0;
  let totalTokens = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;
  let totalFailureEvents = 0;
  let recoveredFailureEvents = 0;
  const timeoutBreakdown = { silence: 0, wall: 0, other: 0 };

  const hotspots = new Map<string, { count: number; sample: string }>();
  const drivers = new Map<string, { calls: number; failures: number; costUsd: number }>();
  const stepCostList: Array<{
    action: string;
    role: string;
    model: string;
    totalTokens: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    costUsd: number;
    verdict: string;
  }> = [];

  for (const file of timelineFiles) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(auditDir, file), "utf8")) as {
        timeline?: FactoryTimelineEntry[];
      };
      const entries = parsed.timeline ?? [];
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        totalSteps++;
        if (/FIX/i.test(e.action)) totalFixCycles++;
        const stepTot = e.usage?.totalTokens ?? 0;
        // Text the model had not seen before, whether or not it was put into the cache
        const stepIn = (e.usage?.inputTokens ?? 0) + (e.usage?.cacheWriteTokens ?? 0);
        const stepCache = e.usage?.cacheReadTokens ?? 0;
        const stepOut = e.usage?.outputTokens ?? 0;
        const stepCost = e.usage?.costUsd ?? 0;
        totalTokens += stepTot;
        totalInputTokens += stepIn;
        totalCacheReadTokens += stepCache;
        totalOutputTokens += stepOut;
        totalCostUsd += stepCost;

        if (stepTot > 0 || stepCost > 0) {
          stepCostList.push({
            action: e.action,
            role: e.role,
            model: e.model,
            totalTokens: stepTot,
            inputTokens: stepIn,
            cacheReadTokens: stepCache,
            outputTokens: stepOut,
            costUsd: stepCost,
            verdict: e.verdict,
          });
        }

        const dStat = drivers.get(e.role) ?? { calls: 0, failures: 0, costUsd: 0 };
        dStat.calls++;
        if (e.verdict === "FAIL" || e.verdict === "BLOCKED") dStat.failures++;
        dStat.costUsd += stepCost;
        drivers.set(e.role, dStat);

        if (e.verdict === "FAIL" || e.verdict === "BLOCKED") {
          totalFailureEvents++;
          if (e.timeoutKind === "silence" || /\[silence_timeout\]/i.test(e.summary)) {
            timeoutBreakdown.silence++;
          } else if (e.timeoutKind === "wall" || /\[wall_timeout\]/i.test(e.summary)) {
            timeoutBreakdown.wall++;
          } else if (/\btimed?\s*out\b/i.test(e.summary)) {
            timeoutBreakdown.other++;
          }
          // Check if a subsequent step in the same run succeeded after repair
          const laterPassed = entries.slice(i + 1).some((next) => next.verdict === "PASS");
          if (laterPassed) recoveredFailureEvents++;

          const key = `${e.action}:${e.role}`;
          const cur = hotspots.get(key) ?? { count: 0, sample: e.summary.slice(0, 140) };
          cur.count++;
          hotspots.set(key, cur);
        }
      }
    } catch {
      // Skip malformed timeline JSON
    }
  }

  // Also include historical issues from context.yaml
  for (const raw of project.context.issues ?? []) {
    const axis = String(raw.axis ?? "standards");
    const key = `issue:${axis}`;
    const cur = hotspots.get(key) ?? { count: 0, sample: String(raw.description ?? "").slice(0, 140) };
    cur.count++;
    hotspots.set(key, cur);
  }

  const failureHotspots = [...hotspots.entries()]
    .map(([key, v]) => {
      const attr = classifyFailureLayer(key, v.sample);
      return { key, count: v.count, layer: attr.layer, subsystem: attr.subsystem, sample: v.sample };
    })
    .sort((a, b) => b.count - a.count)
    .slice(0, 8);

  const layerCounts = new Map<FailureOwnerLayer, { count: number; subsystems: Map<string, number> }>();
  for (const h of failureHotspots) {
    const entry = layerCounts.get(h.layer) ?? { count: 0, subsystems: new Map() };
    entry.count += h.count;
    entry.subsystems.set(h.subsystem, (entry.subsystems.get(h.subsystem) ?? 0) + h.count);
    layerCounts.set(h.layer, entry);
  }
  const layerBreakdown = [...layerCounts.entries()]
    .map(([layer, v]) => {
      const topSubsystem = [...v.subsystems.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "general";
      return { layer, count: v.count, topSubsystem };
    })
    .sort((a, b) => b.count - a.count);

  const driverSummary = [...drivers.entries()]
    .map(([role, v]) => ({
      role,
      calls: v.calls,
      failures: v.failures,
      costUsd: Math.round(v.costUsd * 10_000) / 10_000,
    }))
    .sort((a, b) => b.costUsd - a.costUsd);

  const doneTasks = (project.context.tasks ?? []).filter((t) => t.status === "done").length;
  const acceptedArtifacts = doneTasks > 0 ? doneTasks : project.context.stage.current === "done" ? 1 : 0;
  const costPerAcceptedArtifactUsd =
    acceptedArtifacts > 0 ? Math.round((totalCostUsd / acceptedArtifacts) * 10_000) / 10_000 : 0;
  const selfRecoveryRate =
    totalFailureEvents > 0 ? Math.round((recoveredFailureEvents / totalFailureEvents) * 100) : 100;

  // Token Efficiency & Uncached-Input Cost Audit (cache reads are ~10x cheaper and signal healthy caching)
  const reReadBase = totalCacheReadTokens > 0 ? totalCacheReadTokens : totalInputTokens;
  const reReadSharePct = totalTokens > 0 ? Math.round((reReadBase / totalTokens) * 1000) / 10 : 0;
  const outputSharePct = totalTokens > 0 ? Math.round((totalOutputTokens / totalTokens) * 1000) / 10 : 0;
  const topExpensiveSteps = stepCostList
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens)
    .slice(0, 3)
    .map((s) => {
      const pricing = getModelPricing(s.model);
      const uncachedInputCost = (s.inputTokens / 1_000_000) * pricing.inputPer1M;
      const cacheReadCost = (s.cacheReadTokens / 1_000_000) * pricing.cacheReadPer1M;
      const outputCost = (s.outputTokens / 1_000_000) * pricing.outputPer1M;
      const modeledCost = uncachedInputCost + cacheReadCost + outputCost;
      const effectiveCost = s.costUsd > 0 ? s.costUsd : modeledCost;
      const uncachedInputCostPct = effectiveCost > 0 ? (uncachedInputCost / effectiveCost) * 100 : 0;
      let suggestion: "SCRIPT" | "SLICE" | "LOWER_EFFORT" | "KEEP" = "KEEP";
      let reason = "Proportionate token & cost profile.";
      if (/REVIEW|VERIFY|DISCOVERY/i.test(s.action) && s.verdict === "FAIL") {
        suggestion = "SCRIPT";
        reason = "Deterministic gatekeeper/lint check can catch recurring failures at $0.00 before LLM review.";
      } else if (uncachedInputCostPct >= 75 && s.inputTokens >= 20_000) {
        suggestion = "SLICE";
        reason = `${Math.round(uncachedInputCostPct)}% of step cost went to uncached input (${s.inputTokens.toLocaleString("en-US")} tok) — tighten task spec slice or output_paths scope.`;
      } else if (/opus/i.test(s.model) && s.costUsd >= 0.15) {
        suggestion = "LOWER_EFFORT";
        reason = "High reasoning-model spend — consider --preset demo or balanced tier for routine passes.";
      }
      return {
        action: s.action,
        role: s.role,
        model: s.model,
        totalTokens: s.totalTokens,
        cacheReadTokens: s.cacheReadTokens,
        costUsd: Math.round(s.costUsd * 10_000) / 10_000,
        suggestion,
        reason,
      };
    });

  const tokenEfficiency: TokenEfficiencyAudit = {
    inputTokens: totalInputTokens,
    cacheReadTokens: totalCacheReadTokens,
    outputTokens: totalOutputTokens,
    reReadSharePct,
    outputSharePct,
    topExpensiveSteps,
  };

  const incidentEntries = readIncidents(rootDir);
  const recurrence = evaluateIncidentRecurrence(incidentEntries, { minRuns: 2 });
  const scheduleHealth = auditFactoryRunLog(rootDir);
  const windowMeter = buildEfficiencyWindowMeter(rootDir);

  const rejected = project.context.rejected_approaches ?? [];
  const recommendations: string[] = [];
  if (totalInputTokens >= 50_000 && totalOutputTokens > 0 && totalInputTokens / (totalInputTokens + totalOutputTokens) >= 0.88) {
    recommendations.push(
      `[Efficiency] High uncached input ratio (${totalInputTokens.toLocaleString("en-US")} uncached in vs ${totalOutputTokens.toLocaleString("en-US")} out) — narrow worker pointers or split oversized task slices.`,
    );
  }
  if (totalFixCycles > 3) {
    recommendations.push(
      `[Loop] High fix-cycle volume (${totalFixCycles} fix steps) — inspect top hotspots and shift recurring checks left into pack safety_rules or gatekeeper.ts.`,
    );
  }
  const specIssueCount = hotspots.get("issue:spec")?.count ?? 0;
  const stdIssueCount = hotspots.get("issue:standards")?.count ?? 0;
  if (specIssueCount >= 3) {
    recommendations.push(
      `[Graph] ${specIssueCount} spec-axis review findings recorded — tighten Stage 2 spec_author acceptance criteria & ODPS/ODCS definitions.`,
    );
  }
  if (stdIssueCount >= 3) {
    recommendations.push(
      `[Harness] ${stdIssueCount} standards-axis review findings recorded — check whether a deterministic lint/gatekeeper rule can catch them at $0.00 before LLM review.`,
    );
  }
  for (const c of recurrence.recurring.slice(0, 3)) {
    recommendations.push(
      `[Harness/Offload] Recurring cross-run defect [fp=${c.fp}] '${c.failureClass}' (${c.distinctRuns} runs, ${c.layer}/${c.subsystem}): evaluate deterministic lint/gatekeeper offload — sample: ${c.sample}`,
    );
  }
  const hasConfiguredCap = Boolean(
    project.config.factory?.budgets?.max_cost_usd || project.config.factory?.budgets?.max_tokens,
  );
  const medianCost = windowMeter?.recent?.medianCostUsd ?? 0;
  if (!hasConfiguredCap && medianCost > 1.0) {
    recommendations.push(
      `[Budget] No factory.budgets.max_cost_usd / max_tokens cap configured while recent median run spend is $${medianCost.toFixed(2)} — configure a cap so 80% wrap-up and hard circuit breaking activate.`,
    );
  }
  if (scheduleHealth && scheduleHealth.verdict !== "KEEP") {
    recommendations.push(`[Schedule] ${scheduleHealth.verdict}: ${scheduleHealth.reason}`);
  }
  if (timeoutBreakdown.silence > 0) {
    recommendations.push(
      `[Harness] ${timeoutBreakdown.silence} silence timeout(s) detected (hung worker with zero output/heartbeat) — inspect MCP servers or CLI auth rather than raising hard wall timeout.`,
    );
  }
  if (timeoutBreakdown.wall > 0) {
    recommendations.push(
      `[Loop] ${timeoutBreakdown.wall} wall timeout(s) hit while workers were still active — split oversized task slices or increase factory.budgets.per_worker_timeout_ms.`,
    );
  }
  if (recommendations.length === 0) {
    recommendations.push("No recurring systemic hotspots detected — current Harness, Loop, and Graph guardrails are healthy.");
  }

  return {
    runsAnalyzed: timelineFiles.length,
    totalSteps,
    totalFixCycles,
    totalTokens,
    totalCostUsd: Math.round(totalCostUsd * 10_000) / 10_000,
    acceptedArtifacts,
    costPerAcceptedArtifactUsd,
    selfRecoveryRate,
    timeoutBreakdown,
    tokenEfficiency,
    scheduleHealth,
    windowMeter,
    failureHotspots,
    recurringIncidents: recurrence.recurring,
    backlogIncidents: recurrence.backlog,
    layerBreakdown,
    rejectedApproachCount: rejected.length,
    rejectedSamples: rejected.slice(-5).map((r) => ({
      scope: r.scope,
      cycle: r.cycle,
      approach: r.approach,
      reason: r.rejection_reason,
    })),
    driverSummary,
    recommendations,
  };
}

const RUN_LOG_HEADER =
  "timestamp\trun_id\tinitiative\tstatus\tdriver\trung\tsteps\tfix_cycles\ttokens\tcost_usd\tnote\tusage_source\n";

/**
 * Append-only cross-run ledger (`.sdd/audit/factory-runs.tsv`): records every Factory run
 * outcome including `NO_CHANGE`, `PAUSED_AT_GATE` (draft_left), `DONE`, and failures
 * so scheduled/Kestra/CI runs can be audited over time without 20-run history truncation.
 */
export function appendFactoryRunLog(
  rootDir: string,
  entry: {
    runId: string;
    initiativeId: string;
    status: string;
    driver: string;
    rung?: string;
    steps: number;
    fixCycles: number;
    tokens: number;
    costUsd: number;
    usageSource?: "cli" | "estimated" | "mixed" | "offline";
    note?: string;
  },
): string {
  const relPath = ".sdd/audit/factory-runs.tsv";
  const fullPath = path.join(rootDir, relPath);
  const cleanNote = (entry.note ?? "").replace(/[\t\r\n]+/g, " ").trim().slice(0, 120);
  const row = [
    new Date().toISOString(),
    entry.runId,
    entry.initiativeId,
    entry.status,
    entry.driver,
    entry.rung ?? "default",
    String(entry.steps),
    String(entry.fixCycles),
    String(entry.tokens),
    entry.costUsd.toFixed(4),
    cleanNote,
    entry.usageSource ?? "unknown",
  ].join("\t");
  const lockPath = path.join(resolveRepoStateDir(rootDir), "locks", "factory-runs.lock");
  lockedAppendLineSync(fullPath, RUN_LOG_HEADER, row, lockPath);
  return relPath;
}

/**
 * Unified header-aware reader for `.sdd/audit/factory-runs.tsv` with `run_id` deduplication
 * (keeping the latest row per non-empty `run_id` so legacy duplicate budget-halt rows never double-count).
 */
export function readRunLedger(rootDir: string): RunLedgerEntry[] {
  const fullPath = path.join(rootDir, ".sdd/audit/factory-runs.tsv");
  if (!fs.existsSync(fullPath)) return [];
  const rawLines = fs.readFileSync(fullPath, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (rawLines.length <= 1) return [];

  const header = rawLines[0].split("\t").map((c) => c.trim().toLowerCase());
  const col = (name: string, fallback: number) => {
    const idx = header.indexOf(name);
    return idx >= 0 ? idx : fallback;
  };
  const idxTs = col("timestamp", 0);
  const idxRunId = col("run_id", 1);
  const idxInit = col("initiative", 2);
  const idxStatus = col("status", 3);
  const idxDriver = col("driver", 4);
  const idxRung = col("rung", 5);
  const idxSteps = col("steps", 6);
  const idxFix = col("fix_cycles", 7);
  const idxTokens = col("tokens", 8);
  const idxCost = col("cost_usd", 9);
  const idxNote = col("note", 10);
  const idxSource = header.indexOf("usage_source") >= 0 ? header.indexOf("usage_source") : 11;

  const parsed: RunLedgerEntry[] = [];
  const indexByRunId = new Map<string, number>();

  for (const line of rawLines.slice(1)) {
    if (line.startsWith("timestamp\t")) continue;
    const cols = line.split("\t");
    const ts = (cols[idxTs] ?? "").trim();
    const tsMs = Date.parse(ts);
    const runId = (cols[idxRunId] ?? "").trim();
    const rawSource = (cols[idxSource] ?? "").trim().toLowerCase();
    const usageSource: RunLedgerEntry["usageSource"] =
      rawSource === "cli" || rawSource === "estimated" || rawSource === "mixed" || rawSource === "offline"
        ? rawSource
        : "unknown";
    const num = (v?: string) => {
      const n = Number(v ?? 0);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    };
    const entry: RunLedgerEntry = {
      timestamp: ts,
      timestampMs: Number.isFinite(tsMs) ? tsMs : 0,
      runId,
      initiative: (cols[idxInit] ?? "").trim(),
      status: (cols[idxStatus] ?? "").trim(),
      driver: (cols[idxDriver] ?? "").trim(),
      rung: (cols[idxRung] ?? "").trim() || "default",
      steps: Math.round(num(cols[idxSteps])),
      fixCycles: Math.round(num(cols[idxFix])),
      tokens: Math.round(num(cols[idxTokens])),
      costUsd: num(cols[idxCost]),
      usageSource,
      note: (cols[idxNote] ?? "").trim(),
    };
    if (runId) {
      const existingIdx = indexByRunId.get(runId);
      if (existingIdx !== undefined) {
        parsed[existingIdx] = entry;
      } else {
        indexByRunId.set(runId, parsed.length);
        parsed.push(entry);
      }
    } else {
      parsed.push(entry);
    }
  }
  return parsed;
}

function medianOf(nums: number[]): number {
  if (nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function summarizeCohort(rows: RunLedgerEntry[]): WindowCohortStats {
  const count = rows.length;
  const doneCount = rows.filter((r) => r.status.toUpperCase() === "DONE").length;
  const blockedCount = rows.filter((r) =>
    ["BLOCKED", "STALLED", "BUDGET_EXCEEDED", "ENVIRONMENT_FAILURE", "FAILED"].includes(r.status.toUpperCase()),
  ).length;
  const totalCost = rows.reduce((s, r) => s + r.costUsd, 0);
  return {
    count,
    doneCount,
    blockedCount,
    completionRatePct: count > 0 ? Math.round((doneCount / count) * 1000) / 10 : 0,
    blockedSharePct: count > 0 ? Math.round((blockedCount / count) * 1000) / 10 : 0,
    medianTokens: Math.round(medianOf(rows.map((r) => r.tokens))),
    medianCostUsd: Math.round(medianOf(rows.map((r) => r.costUsd)) * 10_000) / 10_000,
    costPerDoneRunUsd: doneCount > 0 ? Math.round((totalCost / doneCount) * 10_000) / 10_000 : null,
  };
}

/**
 * Descriptive last-N vs. prior-N active-run efficiency meter over `.sdd/audit/factory-runs.tsv`.
 * Excludes `NO_CHANGE` and zero-token rows, reports medians + completion rates + `% estimated` provenance,
 * and marks `reliable: false` when >20% of runs rely on estimated usage. Purely descriptive.
 */
export function buildEfficiencyWindowMeter(
  rootDir: string,
  opts?: { windowSize?: number; initiativeId?: string },
): EfficiencyWindowMeter | undefined {
  const allRows = readRunLedger(rootDir);
  if (allRows.length === 0) return undefined;
  const scoped = opts?.initiativeId ? allRows.filter((r) => r.initiative === opts.initiativeId) : allRows;
  const active = scoped.filter((r) => r.status.toUpperCase() !== "NO_CHANGE" && r.tokens > 0);
  if (active.length === 0) return undefined;

  const requestedN = Math.max(2, Math.floor(opts?.windowSize ?? 5));
  const estimatedCount = active.filter((r) => r.usageSource === "estimated" || r.usageSource === "mixed").length;
  const estimatedSharePct = Math.round((estimatedCount / active.length) * 1000) / 10;
  const reliable = estimatedSharePct <= 20;

  if (active.length < 4) {
    return {
      status: "insufficient_evidence",
      windowSize: Math.min(requestedN, Math.floor(active.length / 2)),
      activeRunsAnalyzed: active.length,
      estimatedSharePct,
      reliable,
      note: `Need at least 4 active LLM runs with tokens > 0 for prior vs. recent window comparison (found ${active.length}).`,
    };
  }

  const n = Math.min(requestedN, Math.floor(active.length / 2));
  const recentRows = active.slice(active.length - n);
  const priorRows = active.slice(active.length - 2 * n, active.length - n);
  const prior = summarizeCohort(priorRows);
  const recent = summarizeCohort(recentRows);

  const pctDelta = (before: number, after: number): number | null =>
    before > 0 ? Math.round(((after - before) / before) * 1000) / 10 : null;
  const medianTokensDeltaPct = pctDelta(prior.medianTokens, recent.medianTokens);
  const medianCostDeltaPct = pctDelta(prior.medianCostUsd, recent.medianCostUsd);

  const reliabilityNote = reliable
    ? ""
    : ` [UNRELIABLE: ${estimatedSharePct}% of active runs used estimated/mixed token counts]`;
  return {
    status: "compared",
    windowSize: n,
    activeRunsAnalyzed: active.length,
    estimatedSharePct,
    reliable,
    prior,
    recent,
    medianTokensDeltaPct,
    medianCostDeltaPct,
    note: `Last ${n} vs prior ${n} active runs: median tokens ${prior.medianTokens.toLocaleString("en-US")} -> ${recent.medianTokens.toLocaleString("en-US")} (${medianTokensDeltaPct !== null ? `${medianTokensDeltaPct >= 0 ? "+" : ""}${medianTokensDeltaPct}%` : "n/a"}), median cost $${prior.medianCostUsd.toFixed(4)} -> $${recent.medianCostUsd.toFixed(4)}, DONE rate ${prior.completionRatePct}% -> ${recent.completionRatePct}%.${reliabilityNote}`,
  };
}

/**
 * Audits `.sdd/audit/factory-runs.tsv` across scheduled & manual runs to compute
 * `NO_CHANGE` share, failure rate, and draft counts, flagging wasteful schedules
 * (`>95% NO_CHANGE -> SLOW_DOWN`, `>=99% NO_CHANGE -> DELETE_OR_WEBHOOK`, `>10% FAIL -> PAUSE_FAILING`).
 */
export function auditFactoryRunLog(rootDir: string): ScheduleHealthAudit | undefined {
  const entries = readRunLedger(rootDir);
  if (entries.length === 0) return undefined;

  let noChangeCount = 0;
  let failedCount = 0;
  let draftLeftCount = 0;

  for (const e of entries) {
    const status = e.status.toUpperCase();
    if (status === "NO_CHANGE") noChangeCount++;
    else if (status === "PAUSED_AT_GATE" || status === "PAUSED_FOR_ANSWERS") draftLeftCount++;
    else if (
      status === "BLOCKED" ||
      status === "STALLED" ||
      status === "BUDGET_EXCEEDED" ||
      status === "ENVIRONMENT_FAILURE" ||
      status === "FAILED"
    ) {
      failedCount++;
    }
  }

  const loggedRuns = entries.length;
  const noChangePct = Math.round((noChangeCount / loggedRuns) * 1000) / 10;
  const failedPct = Math.round((failedCount / loggedRuns) * 1000) / 10;

  let verdict: ScheduleHealthAudit["verdict"] = "KEEP";
  let reason = `${loggedRuns} run(s) logged (${noChangePct}% NO_CHANGE, ${failedPct}% failed, ${draftLeftCount} draft pause(s)).`;

  if (failedPct > 10) {
    verdict = "PAUSE_FAILING";
    reason = `${failedPct}% of runs failed (${failedCount}/${loggedRuns}) — pause scheduled cadence and fix root cause first.`;
  } else if (loggedRuns >= 5 && noChangePct >= 99) {
    verdict = "DELETE_OR_WEBHOOK";
    reason = `${noChangePct}% of runs were NO_CHANGE (${noChangeCount}/${loggedRuns}) — replace polling schedule with an event/webhook trigger or daily cadence.`;
  } else if (loggedRuns >= 5 && noChangePct >= 95) {
    verdict = "SLOW_DOWN";
    reason = `${noChangePct}% of runs were NO_CHANGE (${noChangeCount}/${loggedRuns}) — slow down polling cadence or verify --if-changed is active.`;
  }

  return {
    loggedRuns,
    noChangeCount,
    noChangePct,
    failedCount,
    failedPct,
    draftLeftCount,
    verdict,
    reason,
  };
}

/**
 * Resolves the effective Autonomy Rung priced by cost-to-undo:
 *   - investigate    : read-only discovery/requirements, never edits code or opens PRs
 *   - draft          : finishes every reversible step (code, tests, review, PR, Approval Package) and parks once at gate_6_promote
 *   - autopilot      : auto-merges on green ONLY for non-production/non-PII targets; automatically steps down to `draft`
 *                      when odps.yaml is active/public or PII candidates are present ("step back a rung the moment it's live")
 *   - full-autopilot : explicit throwaway/demo zero-human mode (auto-approves everything including promote/merge)
 */
export function resolveEffectiveAutonomyRung(
  rootDir: string,
  project: LoadedProject,
  requested: AutonomyRung,
  /** Where the outcomes of earlier runs are recorded. A run in a worktree has none of them. */
  ledgerDir = rootDir,
): EffectiveAutonomyRung {
  // Closed-loop outcome-calibrated trust: automatically demote autopilot / full-autopilot -> draft
  // whenever rolling revert / escaped-defect rate exceeds configured threshold (or any NO_UNDO revert occurs).
  if (requested === "autopilot" || requested === "full-autopilot") {
    const trust = evaluateTrustCalibration(ledgerDir, project.config.factory?.trust_calibration);
    if (trust.shouldDemote) {
      return {
        requested,
        effective: "draft",
        steppedDownReason: `Auto-demoted ${requested} -> draft (${trust.demotionReason})`,
      };
    }
  }

  if (requested !== "autopilot") {
    return { requested, effective: requested };
  }

  const reasons: string[] = [];
  const odpsPath = path.join(rootDir, PRODUCT_FILE);
  if (fs.existsSync(odpsPath)) {
    const product = readProduct(odpsPath);
    // A product that cannot be read may be live, so it counts as live.
    if (!product) reasons.push("odps.yaml cannot be read, so the product may be live");
    if (product && isLive(product)) reasons.push(`odps.status=${product.status} (live data product)`);
    if (product?.visibility === "public") reasons.push("odps.visibility=public");
  }

  const pii = personalData(project.context);
  if (pii.found) reasons.push(`pii_candidates=${pii.columns.length || "yes"}`);

  // Separate labeling from authority: inspect actual git diff to price undo cost deterministically
  const changedFiles = listChangedFilesAgainstBase(rootDir, project.context.pull_request?.base_branch);
  const diffClass = classifyDiffUndoTier(changedFiles);
  if (diffClass.tier === "NO_UNDO") {
    reasons.push(`diff_undo_tier=NO_UNDO (${diffClass.matchedRules.slice(0, 3).join(", ")})`);
  }

  // If actual changed files are strictly ONE_CLICK_UNDO (e.g., docs/README typo only) and no NO_UNDO paths touched,
  // allow autopilot to stay autopilot without wasting human sign-off on a docs-only diff.
  if (changedFiles.length > 0 && diffClass.tier === "ONE_CLICK_UNDO") {
    return { requested, effective: "autopilot" };
  }

  if (reasons.length > 0) {
    return {
      requested,
      effective: "draft",
      steppedDownReason: `Stepped down from autopilot -> draft (${[...new Set(reasons)].join(", ")})`,
    };
  }
  return { requested, effective: "autopilot" };
}

/**
 * Lists changed repository files relative to `baseBranch` (committed diff + uncommitted working tree).
 */
export function listChangedFilesAgainstBase(rootDir: string, baseBranch?: string): string[] {
  if (!runGit(["rev-parse", "--is-inside-work-tree"], rootDir).ok) return [];
  const files = new Set<string>();
  const base = baseBranch || "main";
  if (runGit(["rev-parse", "--verify", `refs/heads/${base}`], rootDir).ok) {
    const diff = runGit(["diff", "--name-only", `${base}...HEAD`], rootDir);
    if (diff.ok && diff.stdout) {
      for (const line of diff.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) files.add(trimmed);
      }
    }
  }
  const status = runGit(["status", "--porcelain"], rootDir);
  if (status.ok && status.stdout) {
    for (const line of status.stdout.split(/\r?\n/)) {
      const m = /^..\s+(?:.+ -> )?(.+)$/.exec(line);
      if (m?.[1]) files.add(m[1].trim().replace(/^"|"$/g, ""));
    }
  }
  for (const held of listHeldUserFiles(rootDir)) files.delete(held);
  return [...files].sort();
}

const NO_UNDO_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "migrations/**", regex: /(^|\/)migrations\//i },
  { label: "contracts/odcs/**", regex: /^contracts\/odcs\//i },
  { label: "odps.yaml", regex: /(^|\/)odps\.ya?ml$/i },
  { label: "infra/**", regex: /^infra\//i },
  { label: "schemas/**", regex: /^schemas\//i },
  { label: ".sdd/constitution.md", regex: /^\.sdd\/constitution\.md$/i },
  { label: "*.sql", regex: /\.sql$/i },
  { label: ".env*", regex: /(^|\/)\.env(\.|$)/i },
];

const CLEANUP_UNDO_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "src/**", regex: /^src\//i },
  { label: "scripts/**", regex: /^scripts\//i },
  { label: ".sdd/specs/**", regex: /^\.sdd\/specs\//i },
  { label: ".sdd/config.yaml", regex: /^\.sdd\/config\.ya?ml$/i },
  { label: "package.json", regex: /(^|\/)package\.json$/i },
];

/**
 * Deterministic diff-based undo-cost gate classifier ("gate on the price of undo, never model confidence"):
 *   - NO_UNDO        (migrations, ODPS/ODCS contracts, infra, schemas, SQL DDL) -> human_signoff_required
 *   - CLEANUP_UNDO   (src, scripts, specs, config)                              -> green_tests_and_independent_reviewer
 *   - ONE_CLICK_UNDO (docs, README, markdown, tests-only)                       -> auto_ship_on_green
 */
export function classifyDiffUndoTier(changedFiles: string[]): DiffUndoClassification {
  const noUndoHits: string[] = [];
  const cleanupHits: string[] = [];

  for (const f of changedFiles) {
    const norm = f.replaceAll("\\", "/");
    for (const pat of NO_UNDO_PATTERNS) {
      if (pat.regex.test(norm)) noUndoHits.push(`${norm} [${pat.label}]`);
    }
    for (const pat of CLEANUP_UNDO_PATTERNS) {
      if (pat.regex.test(norm)) cleanupHits.push(`${norm} [${pat.label}]`);
    }
  }

  if (noUndoHits.length > 0) {
    return {
      tier: "NO_UNDO",
      changedFiles,
      matchedRules: [...new Set(noUndoHits)],
      policy: "human_signoff_required",
    };
  }
  if (cleanupHits.length > 0) {
    return {
      tier: "CLEANUP_UNDO",
      changedFiles,
      matchedRules: [...new Set(cleanupHits)],
      policy: "green_tests_and_independent_reviewer",
    };
  }
  return {
    tier: "ONE_CLICK_UNDO",
    changedFiles,
    matchedRules: changedFiles.length > 0 ? ["docs/tests-only diff"] : ["no files changed"],
    policy: "auto_ship_on_green",
  };
}

/**
 * Captures per-file SHA-256 fingerprints for frozen passing nodes (`preserveVerified`)
 * right before a fix worker runs so post-fix mutations to frozen files are mechanically caught.
 */
export function captureFileFingerprints(rootDir: string, relPaths: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const rel of relPaths) {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) continue;
    out.set(rel, sha256Short([readFileSafe(full)]));
  }
  return out;
}

/**
 * Detects any frozen passing file whose on-disk content changed after a fix worker ran.
 */
export function detectFrozenFenceViolations(rootDir: string, beforeHashes: Map<string, string>): string[] {
  const violated: string[] = [];
  for (const [rel, beforeSha] of beforeHashes.entries()) {
    const full = path.join(rootDir, rel);
    const afterSha = fs.existsSync(full) ? sha256Short([readFileSafe(full)]) : "__DELETED__";
    if (afterSha !== beforeSha) {
      violated.push(rel);
    }
  }
  return violated.sort();
}

/**
 * Stage 7 Learning helper (`bun run factory retro --emit-constraints`):
 * Compiles recurring failure hotspots & rejected approaches into a human-reviewable
 * `.sdd/audit/postmortem-constraints.yaml` draft mapped to owning layers & concrete target files.
 * Never auto-mutates constitution, skills, or gatekeeper code.
 */
export function emitPostmortemConstraints(
  rootDir: string,
  project: LoadedProject,
  retro: FactoryRetroReport,
  opts?: { minRuns?: number },
): PostmortemConstraintDraft {
  const minRuns = Math.max(1, Math.floor(opts?.minRuns ?? 2));
  const upgrades: Array<{
    source_hotspot: string;
    fingerprint?: string;
    distinct_runs?: number;
    owning_layer: FailureOwnerLayer;
    subsystem: string;
    suggested_target: string;
    proposed_rule: string;
  }> = [];
  const backlog: Array<{
    source_hotspot: string;
    fingerprint?: string;
    distinct_runs?: number;
    owning_layer: FailureOwnerLayer;
    subsystem: string;
    sample: string;
    reason: string;
  }> = [];

  const incidents = readIncidents(rootDir);
  if (incidents.length > 0) {
    // Primary path: structured cross-run incident recurrence gate (distinct run_ids >= minRuns)
    const recurrence = evaluateIncidentRecurrence(incidents, { minRuns });
    for (const c of recurrence.recurring) {
      const target =
        c.layer === "Harness"
          ? "src/gatekeeper.ts"
          : c.layer === "Graph"
            ? ".sdd/specs (Stage 2 spec_author / ODPS-ODCS)"
            : "tests/ (regression assertion or .sdd/constitution.md)";
      const attr = classifyFailureLayer(c.failureClass, c.sample);
      upgrades.push({
        source_hotspot: `${c.failureClass} (${c.distinctRuns} runs / ${c.totalEvents} events)`,
        fingerprint: c.fp,
        distinct_runs: c.distinctRuns,
        owning_layer: c.layer,
        subsystem: c.subsystem,
        suggested_target: target,
        proposed_rule: `${attr.guidance} Example: ${c.sample}`,
      });
    }
    for (const c of recurrence.backlog) {
      backlog.push({
        source_hotspot: `${c.failureClass} (${c.distinctRuns} run / ${c.totalEvents} events)`,
        fingerprint: c.fp,
        distinct_runs: c.distinctRuns,
        owning_layer: c.layer,
        subsystem: c.subsystem,
        sample: c.sample,
        reason: `Below recurrence threshold (${c.distinctRuns}/${minRuns} distinct runs); retained as diagnostic backlog.`,
      });
    }
  } else {
    // Legacy fallback when no `.sdd/audit/incidents.jsonl` exists yet: still strictly enforce count >= minRuns
    for (const h of retro.failureHotspots) {
      if (h.count < minRuns) {
        backlog.push({
          source_hotspot: `${h.key} (${h.count}x)`,
          owning_layer: h.layer,
          subsystem: h.subsystem,
          sample: h.sample,
          reason: `Single-occurrence hotspot (< ${minRuns}); retained in backlog to avoid overfitting.`,
        });
        continue;
      }
      const target =
        h.layer === "Harness"
          ? "src/gatekeeper.ts"
          : h.layer === "Graph"
            ? ".sdd/specs (Stage 2 spec_author / ODPS-ODCS)"
            : "tests/ (regression assertion or .sdd/constitution.md)";
      const attr = classifyFailureLayer(h.key, h.sample);
      upgrades.push({
        source_hotspot: `${h.key} (${h.count}x)`,
        owning_layer: h.layer,
        subsystem: h.subsystem,
        suggested_target: target,
        proposed_rule: `${attr.guidance} Example: ${h.sample}`,
      });
    }

    for (const r of retro.rejectedSamples) {
      backlog.push({
        source_hotspot: `rejected_approach:${r.scope} (cycle ${r.cycle})`,
        owning_layer: "Loop",
        subsystem: "dead-end prevention",
        sample: `${r.approach} -> ${r.reason}`,
        reason: `Unclustered single-run rejected approach; requires >= ${minRuns} distinct runs in incidents ledger for permanent rule promotion.`,
      });
    }
  }

  if (retro.scheduleHealth && retro.scheduleHealth.verdict !== "KEEP") {
    upgrades.push({
      source_hotspot: `schedule_health:${retro.scheduleHealth.verdict}`,
      owning_layer: "Harness",
      subsystem: "cadence & triggers",
      suggested_target: ".kestra/sdd-factory.yaml",
      proposed_rule: retro.scheduleHealth.reason,
    });
  }

  const doc = {
    generated_at: new Date().toISOString(),
    project_id: project.config.project.id,
    initiative_id: project.context.initiative.id,
    recurrence_min_runs: minRuns,
    note: "Human-reviewable constraint proposals compiled from `bun run factory retro` — NEVER auto-applied.",
    compiled_upgrades: upgrades,
    backlog,
  };
  const yaml = Bun.YAML.stringify(doc, null, 2);
  const relativePath = ".sdd/audit/postmortem-constraints.yaml";
  const fullPath = path.join(rootDir, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, yaml, "utf8");

  return {
    relativePath,
    upgradeCount: upgrades.length,
    backlogCount: backlog.length,
    minRuns,
    yaml,
  };
}

/**
 * Computes a fast $0.00 workspace fingerprint over specs, settings, context, ODPS/ODCS contracts,
 * source/script/test trees, and data file metadata (size+mtime) so scheduled/Kestra/CI runs
 * short-circuit cleanly with NO_CHANGE when nothing moved since the last run.
 *
 * It includes the branch of the initiative and the folder it is checked out in: that is where a person repairs a change
 * that got stuck. Without such a branch the change is made here, on the current commit.
 */
export function computeWorkspaceChangeFingerprint(
  rootDir: string,
  project: LoadedProject,
): string {
  const inputsFp = computeInputsFingerprint(rootDir);
  const parts: string[] = [
    `context:${readFileSafe(path.join(rootDir, project.contextPath))}`,
    `odps:${readFileSafe(path.join(rootDir, "odps.yaml"))}`,
    `inputs:${inputsFp.inputsSha}`,
    `specs:${collectFilesHash(rootDir, [".sdd/specs", "contracts", "src", "scripts", "tests"])}`,
    `steering:${collectFilesHash(rootDir, [...SETTING_PATHS, ".sdd/tickets"])}`,
  ];

  // Include lightweight metadata (size + mtime) for data/ files without reading huge SQLite/Parquet blobs
  const dataDir = path.join(rootDir, "data");
  if (fs.existsSync(dataDir)) {
    const meta: string[] = [];
    for (const f of fs.readdirSync(dataDir).sort()) {
      const full = path.join(dataDir, f);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) meta.push(`${f}:${st.size}:${Math.floor(st.mtimeMs)}`);
      } catch {
        // Skip unreadable
      }
    }
    parts.push(`data:${meta.join(",")}`);
  }

  const branch = initiativeBranch(project.config, project.context.initiative.id);
  const ownHead = runGit(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], rootDir);
  const head = ownHead.ok ? ownHead : runGit(["rev-parse", "HEAD"], rootDir);
  if (head.ok && head.stdout) {
    const folder = projectOnBranch(rootDir, branch) ?? rootDir;
    parts.push(`git_head:${head.stdout}`, `work:${computeWorkingTreeDiffSha(folder)}`);
    // Git shows no difference for a file it does not know yet
    const untracked = runGit(["ls-files", "--others", "--exclude-standard", "-z"], folder).stdout.split("\0");
    parts.push(...untracked.filter((f) => f && !isFactoryRecord(f) && !f.startsWith("data/")).map((f) => `${f}:${readFileSafe(path.join(folder, f))}`));
  }

  return sha256Short(parts);
}

export function getRunFingerprintRelPath(initiativeId?: string): string {
  return initiativeId
    ? `.sdd/audit/last-run-fingerprint-${initiativeId}.txt`
    : `.sdd/audit/last-run-fingerprint.txt`;
}

export function checkIfChanged(
  rootDir: string,
  project: LoadedProject,
  initiativeId?: string,
): ChangeCheckResult {
  const fingerprintPath = getRunFingerprintRelPath(initiativeId);
  const fullPath = path.join(rootDir, fingerprintPath);
  const currentSha = computeWorkspaceChangeFingerprint(rootDir, project);
  const previousSha = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8").trim() || null : null;
  return {
    changed: previousSha !== currentSha,
    currentSha,
    previousSha,
    fingerprintPath,
  };
}

/** The last run of an initiative that did something. `NO_CHANGE` only says that a later one was not needed. */
export const lastActiveRun = (rootDir: string, initiativeId: string): RunLedgerEntry | undefined =>
  readRunLedger(rootDir).findLast((r) => r.initiative === initiativeId && r.status !== "NO_CHANGE");

/**
 * For `--if-changed`: records that a run is not needed and says why, before it costs anything. Null when there is
 * something to do. `stopped`: the last run got stuck and still waits for a person, which is no success.
 */
export function skipUnchangedRun(
  rootDir: string,
  project: LoadedProject,
  run: { runId: string; initiativeId?: string; driver: string; rung?: string },
): { message: string; stopped: boolean } | null {
  const check = checkIfChanged(rootDir, project, run.initiativeId);
  if (check.changed) return null;
  const initiativeId = run.initiativeId ?? project.context.initiative.id;
  const last = lastActiveRun(rootDir, initiativeId);
  const stopped = last?.status === "BLOCKED" || last?.status === "STALLED";
  const note = stopped ? `still ${last.status}: ${last.note}` : `fingerprint unchanged (${check.currentSha})`;
  appendFactoryRunLog(rootDir, { ...run, initiativeId, status: "NO_CHANGE", steps: 0, fixCycles: 0, tokens: 0, costUsd: 0, note });
  return {
    stopped,
    message: stopped
      ? `NO_CHANGE: still ${last.status} since ${last.timestamp.slice(0, 16).replace("T", " ")} UTC, and nothing has changed since. No agent was started ($0.00).\n  Reason: ${last.note}\n  Fix it, and the next scheduled run goes on. To try again without a change, run it without --if-changed.`
      : `NO_CHANGE: Workspace fingerprint unchanged (${check.currentSha}) — skipped LLM execution ($0.00).`,
  };
}

export interface DoubtDrivenTriggerResult {
  enabled: boolean;
  shouldTrigger: boolean;
  matchedTriggers: string[];
  maxCycles: number;
}

const CANONICAL_TRIGGER_ALIASES: Record<string, string> = {
  pii_detected: "pii_detected",
  pii: "pii_detected",
  schema_migration: "schema_migration",
  migration: "schema_migration",
  irreversible_operation: "irreversible_operation",
  irreversible_change: "irreversible_operation",
  no_undo_diff: "irreversible_operation",
  auth_boundary_changed: "auth_boundary_changed",
  auth_boundary: "auth_boundary_changed",
  cross_boundary_contract: "cross_boundary_contract",
  breaking_contract_change: "cross_boundary_contract",
};

const PII_SURFACE_FILE_RE = /\.(?:sql|py|ts|js|yaml|yml|odcs\.yaml)$/i;
const MIGRATION_FILE_RE = /(?:^|\/)(?:migrations?|alembic|ddl)\/|\.sql$/i;
const AUTH_FILE_RE = /(?:^|\/)(?:auth|rbac|oauth|jwt|crypto|middleware|security)(?:\/|[^/]*\.)/i;
const CONTRACT_FILE_RE = /(?:^|\/)(?:odps\.yaml|contracts\/|openapi\.(?:yaml|json)|proto\/)/i;

/**
 * Pure deterministic evaluator for `governance.doubt_driven` triggers (IMP-003).
 * Canonicalizes trigger aliases and scopes `pii_detected` to changed PII-bearing surfaces
 * so low-risk docs/UI edits do not pay unnecessary critic invocations.
 */
export function evaluateDoubtDrivenTriggers(
  rootDir: string,
  project: LoadedProject,
  changedFiles: string[],
): DoubtDrivenTriggerResult {
  const cfg = project.config.governance?.doubt_driven;
  const maxCycles = Math.max(1, cfg?.max_cycles ?? 2);
  if (!cfg?.enabled) {
    return { enabled: false, shouldTrigger: false, matchedTriggers: [], maxCycles };
  }

  const configuredCanonical = new Set(
    (cfg.triggers ?? ["pii_detected", "schema_migration", "irreversible_operation"]).map(
      (t) => CANONICAL_TRIGGER_ALIASES[t.trim().toLowerCase()] ?? t.trim().toLowerCase(),
    ),
  );
  const normFiles = [...new Set(changedFiles.map((f) => f.replaceAll("\\", "/").replace(/^\.\//, "")).filter(Boolean))];
  if (normFiles.length === 0) {
    return { enabled: true, shouldTrigger: false, matchedTriggers: [], maxCycles };
  }

  const matched: string[] = [];

  if (configuredCanonical.has("pii_detected")) {
    const pii = personalData(project.context);
    const piiCols = pii.columns.map((name) => name.toLowerCase());
    const hasPiiSurfaceChange = normFiles.some((f) => {
      if (!PII_SURFACE_FILE_RE.test(f)) return false;
      if (f.startsWith("docs/") || f.endsWith(".md")) return false;
      const full = path.join(rootDir, f);
      if (piiCols.length > 0 && fs.existsSync(full)) {
        try {
          const text = fs.readFileSync(full, "utf8").toLowerCase();
          return piiCols.some((c) => text.includes(c));
        } catch {
          return true;
        }
      }
      return pii.found;
    });
    if (hasPiiSurfaceChange) {
      matched.push("pii_detected");
    }
  }

  if (configuredCanonical.has("schema_migration") && normFiles.some((f) => MIGRATION_FILE_RE.test(f))) {
    matched.push("schema_migration");
  }

  if (configuredCanonical.has("irreversible_operation")) {
    const undo = classifyDiffUndoTier(normFiles);
    if (undo.tier === "NO_UNDO") {
      matched.push("irreversible_operation");
    }
  }

  if (configuredCanonical.has("auth_boundary_changed") && normFiles.some((f) => AUTH_FILE_RE.test(f))) {
    matched.push("auth_boundary_changed");
  }

  if (configuredCanonical.has("cross_boundary_contract") && normFiles.some((f) => CONTRACT_FILE_RE.test(f))) {
    matched.push("cross_boundary_contract");
  }

  return {
    enabled: true,
    shouldTrigger: matched.length > 0,
    matchedTriggers: matched,
    maxCycles,
  };
}

export interface DoubtEvidenceFilterResult<T extends { severity?: string; evidence?: string }> {
  verified: T[];
  droppedUnverifiedCount: number;
}

const CONCRETE_EVIDENCE_RE =
  /(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+|odps\.yaml|:[0-9]+\b|\bline\s+\d+\b|\b(?:bun|pytest|node|python|ruff|sql|exit\s+code|FAIL|ERROR|AssertionError|TypeError)\b)/i;

/**
 * Mechanical evidence-only filter for Stage 5 `adversarial_critic` (`interrogate` rule, IMP-003).
 * Rejects empty evidence, `parseStructuredVerdict()`'s synthetic `"reviewer-output"` placeholder,
 * and speculative claims lacking concrete file/line or command/output evidence.
 */
export function filterEvidenceOnlyDoubtIssues<T extends { severity?: string; evidence?: string }>(
  issues: T[],
): DoubtEvidenceFilterResult<T> {
  const verified: T[] = [];
  let droppedUnverifiedCount = 0;

  for (const iss of issues) {
    const ev = (iss.evidence ?? "").trim();
    const isPlaceholder =
      !ev ||
      /^reviewer-output$/i.test(ev) ||
      /^(?:none|n\/a|tbd|speculative|unknown|-)$/i.test(ev);
    if (isPlaceholder || !CONCRETE_EVIDENCE_RE.test(ev)) {
      droppedUnverifiedCount++;
      continue;
    }
    verified.push(iss);
  }

  return { verified, droppedUnverifiedCount };
}

export function saveRunFingerprint(rootDir: string, sha: string, initiativeId?: string): string {
  const fingerprintPath = getRunFingerprintRelPath(initiativeId);
  const fullPath = path.join(rootDir, fingerprintPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, `${sha}\n`, "utf8");
  return fingerprintPath;
}

/** Keeps what the next `--if-changed` compares with. A stop that can pass by itself leaves nothing, so the next run tries again. */
export function rememberRun(rootDir: string, project: LoadedProject, result: Pick<FactoryRunResult, "status" | "problem">, initiativeId?: string): void {
  if (result.status === "DONE" || result.status === "PAUSED_AT_GATE" || needsChange(result.problem)) {
    saveRunFingerprint(rootDir, computeWorkspaceChangeFingerprint(rootDir, project), initiativeId);
  } else fs.rmSync(path.join(rootDir, getRunFingerprintRelPath(initiativeId)), { force: true });
}

export interface RunBudgetEvaluation {
  exceeded: boolean;
  metric?: "wall_time" | "cost_usd" | "tokens";
  used: number;
  limit?: number;
  utilizationPct: number;
  warnThresholdReached: boolean;
  spentUsd: number;
  spentTokens: number;
  elapsedMs: number;
  reason?: string;
  wrapUpNote?: string;
}

/**
 * Resolves the effective cumulative token limit from explicit CLI/option overrides,
 * `factory.budgets.max_tokens`, or (when `enforce_tier_token_budget` is true) the
 * active `context.initiative.change_tier` ceiling under `governance.token_budget`.
 */
export function resolveEffectiveTokenBudgetLimit(
  project: LoadedProject,
  opts?: { maxTokens?: number; enforceTierTokenBudget?: boolean },
): { maxTokens?: number; source?: string } {
  if (typeof opts?.maxTokens === "number" && Number.isFinite(opts.maxTokens) && opts.maxTokens > 0) {
    return { maxTokens: Math.floor(opts.maxTokens), source: "cli_override" };
  }
  const cfgBudgets = project.config.factory?.budgets;
  if (typeof cfgBudgets?.max_tokens === "number" && Number.isFinite(cfgBudgets.max_tokens) && cfgBudgets.max_tokens > 0) {
    return { maxTokens: Math.floor(cfgBudgets.max_tokens), source: "factory.budgets.max_tokens" };
  }
  const enforceTier = opts?.enforceTierTokenBudget ?? Boolean(cfgBudgets?.enforce_tier_token_budget);
  if (enforceTier) {
    const tier = project.context.initiative?.change_tier ?? "full_rerun";
    const tb = project.config.governance?.token_budget;
    const limit =
      tier === "amendment" || tier === "fix"
        ? tb?.amendment_max
        : tier === "partial_rerun"
          ? tb?.partial_rerun_max
          : tb?.full_rerun_max;
    if (typeof limit === "number" && Number.isFinite(limit) && limit > 0) {
      return { maxTokens: Math.floor(limit), source: `governance.token_budget.${tier}` };
    }
  }
  return {};
}

/**
 * Pure deterministic Factory budget evaluator (IMP-012): evaluates cumulative USD cost,
 * cumulative tokens, and wall-clock elapsed time against configured ceilings, plus
 * soft wrap-up threshold (`warnAtPct`, default 80%).
 */
export function evaluateRunBudget(params: {
  timeline: FactoryTimelineEntry[];
  elapsedMs: number;
  maxWallMs: number;
  maxCostUsd?: number;
  /** Paid for the same initiative before this run. Counts towards `maxCostUsd`. */
  earlierUsd?: number;
  maxTokens?: number;
  warnAtPct?: number;
  checkpointLabel?: string;
}): RunBudgetEvaluation {
  const usage = sumTokenUsages(params.timeline.map((t) => t.usage));
  const spentUsd = Number(((usage?.costUsd ?? 0) + (params.earlierUsd ?? 0)).toFixed(6));
  const spentTokens = usage?.totalTokens ?? 0;
  const elapsedMs = Math.max(0, params.elapsedMs);
  const warnAtPct =
    typeof params.warnAtPct === "number" && Number.isFinite(params.warnAtPct)
      ? Math.min(99, Math.max(1, params.warnAtPct))
      : 80;
  const where = params.checkpointLabel ? ` before ${params.checkpointLabel}` : "";

  const ratios: Array<{ metric: "wall_time" | "cost_usd" | "tokens"; pct: number; used: number; limit: number }> = [];
  if (typeof params.maxCostUsd === "number" && Number.isFinite(params.maxCostUsd) && params.maxCostUsd > 0) {
    ratios.push({
      metric: "cost_usd",
      pct: (spentUsd / params.maxCostUsd) * 100,
      used: spentUsd,
      limit: params.maxCostUsd,
    });
  }
  if (typeof params.maxTokens === "number" && Number.isFinite(params.maxTokens) && params.maxTokens > 0) {
    ratios.push({
      metric: "tokens",
      pct: (spentTokens / params.maxTokens) * 100,
      used: spentTokens,
      limit: params.maxTokens,
    });
  }
  if (Number.isFinite(params.maxWallMs) && params.maxWallMs > 0) {
    ratios.push({
      metric: "wall_time",
      pct: (elapsedMs / params.maxWallMs) * 100,
      used: Math.round(elapsedMs / 1000),
      limit: Math.round(params.maxWallMs / 1000),
    });
  }

  // Evaluate hard breaches in highest-priority order: USD cost -> tokens -> wall time
  if (
    typeof params.maxCostUsd === "number" &&
    Number.isFinite(params.maxCostUsd) &&
    params.maxCostUsd > 0 &&
    spentUsd >= params.maxCostUsd
  ) {
    return {
      exceeded: true,
      metric: "cost_usd",
      used: spentUsd,
      limit: params.maxCostUsd,
      utilizationPct: Number(((spentUsd / params.maxCostUsd) * 100).toFixed(1)),
      warnThresholdReached: true,
      spentUsd,
      spentTokens,
      elapsedMs,
      reason: `Spent $${spentUsd.toFixed(2)} of the $${params.maxCostUsd.toFixed(2)} limit for this initiative${where}. Nothing is lost: resume with a higher --max-cost to go on.`,
    };
  }

  if (
    typeof params.maxTokens === "number" &&
    Number.isFinite(params.maxTokens) &&
    params.maxTokens > 0 &&
    spentTokens >= params.maxTokens
  ) {
    return {
      exceeded: true,
      metric: "tokens",
      used: spentTokens,
      limit: params.maxTokens,
      utilizationPct: Number(((spentTokens / params.maxTokens) * 100).toFixed(1)),
      warnThresholdReached: true,
      spentUsd,
      spentTokens,
      elapsedMs,
      reason: `Exceeded cumulative token budget (${spentTokens.toLocaleString()} / ${params.maxTokens.toLocaleString()} tokens)${where} ($${spentUsd.toFixed(4)} USD spent). Resume with a higher --max-tokens cap.`,
    };
  }

  if (Number.isFinite(params.maxWallMs) && params.maxWallMs > 0 && elapsedMs > params.maxWallMs) {
    const usedSec = Math.round(elapsedMs / 1000);
    const limitSec = Math.round(params.maxWallMs / 1000);
    return {
      exceeded: true,
      metric: "wall_time",
      used: usedSec,
      limit: limitSec,
      utilizationPct: Number(((elapsedMs / params.maxWallMs) * 100).toFixed(1)),
      warnThresholdReached: true,
      spentUsd,
      spentTokens,
      elapsedMs,
      reason: `Exceeded wall-time budget (${usedSec}s / ${limitSec}s)${where} (${spentTokens.toLocaleString()} tokens, $${spentUsd.toFixed(4)} USD).`,
    };
  }

  // Find highest utilization metric for soft wrap-up warning
  const highest = ratios.sort((a, b) => b.pct - a.pct)[0];
  const utilizationPct = highest ? Number(highest.pct.toFixed(1)) : 0;
  const warnThresholdReached = Boolean(highest && highest.pct >= warnAtPct);

  let wrapUpNote: string | undefined;
  if (warnThresholdReached && highest) {
    const capSummary =
      highest.metric === "cost_usd"
        ? `$${spentUsd.toFixed(4)}/$${highest.limit.toFixed(4)} USD`
        : highest.metric === "tokens"
          ? `${spentTokens.toLocaleString()}/${highest.limit.toLocaleString()} tokens`
          : `${highest.used}s/${highest.limit}s wall-time`;
    wrapUpNote = `[BUDGET-WARN] Factory run reached ${utilizationPct}% of configured ${highest.metric} budget (${capSummary}) — prioritize convergence, avoid redundant file re-reads, and complete current task cleanly.`;
  }

  return {
    exceeded: false,
    metric: highest?.metric,
    used: highest?.used ?? 0,
    limit: highest?.limit,
    utilizationPct,
    warnThresholdReached,
    spentUsd,
    spentTokens,
    elapsedMs,
    wrapUpNote,
  };
}
