import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildCritiqueDossier,
  checkProtectedInvariantTouch,
  countEvalCases,
  evaluateSubtractivePitchContract,
  formatCritiqueDossierMarkdown,
  isSubtractiveChangeKind,
  pitchPathUnion,
  resolveVerificationProfileCommand,
  type EvolutionChangeKind,
  type VerificationProfileId,
} from "./evolve-critique.ts";
import { sumTokenUsages } from "./cost-tracker.ts";
import {
  checkFixLadderDiff,
  describeFixLadder,
  evaluateFixLadderContract,
  fixLadderLevel,
  type FixLadderContract,
  type FixLadderLevel,
  type FixLadderLevelId,
  LADDER_HEADING,
  missingDeletionTargets,
  parseSpecFixLadderContract,
  type SkillDeletionTarget,
  toFixLadderLevel,
  withApprovedHeader,
} from "./evolve-ladder.ts";
import { checkoutCommit, withTempDir } from "./evolve-mirrors.ts";
import {
  type Attempt,
  type BranchFile,
  claimBriefs,
  type EvolveWorktree,
  filesOnBranches,
  findEvolveBranch,
  git,
  hasCommits,
  ideaBranch,
  newImprovementId,
  newRunId,
  openSnapshot,
  PRIVATE_BRIEF,
  runBranch as branchForRun,
  startAttempt,
  uncommittedFiles,
  withIdeaLock,
} from "./evolve-branches.ts";
import { describeEvolveModel, type EvolveModel, type EvolveSettings, loadEvolveSettings, resolveEvolveModel } from "./evolve-models.ts";
import { MODEL_ENV } from "./models.ts";
import { archivePrivateNote, listInboxFolder, listInboxItems, readInboxFile } from "./evolve-inbox.ts";
import { createDriver, type MockWorkerHandler } from "./factory/drivers/index.ts";
import { evaluateIncidentRecurrence, readIncidents } from "./factory/incidents.ts";
import { buildFactoryRetro, type FactoryRetroReport } from "./factory/reliability.ts";
import type { FactoryRunResult, FactoryTimelineEntry, TokenUsage, WorkerBrief, WorkerDriver, WorkerResult } from "./factory/types.ts";
import { createVcsAdapter, type VcsAdapter } from "./factory/vcs/index.ts";
import { loadProject } from "./loader.ts";
import { resolveConfinedNoSymlink } from "./goal/spec.ts";
import { checkAntiGuardrailWeakening, type GuardrailCheckResult } from "./guardrails.ts";
import { INBOX, isPrivateInboxPath, PRIVATE_INBOX } from "./private-inbox.ts";
import { detectPrivateNoteLeaks, detectPrivateNoteLeaksIn, type PrivateNote, rememberPrivateNote, sanitizePrivateInboxNote, scrubPrivateNoteLeaks } from "./private-notes.ts";
import { runCommand } from "./run-command.ts";
import { type CallKey, SpendLimitReached } from "./spend/limit.ts";
import { PaidRun, recordEvolveOutcome } from "./spend/paid-run.ts";
import type { FactoryDriverId, LoadedProject, PullRequestRecord, SelfImproveConfig, VcsProviderId } from "./types.ts";

export interface ArenaRubricScores {
  real_impact: number;
  novelty_vs_codebase: number;
  simplicity_fit: number;
  pillar_alignment: number;
  evidence_strength: number;
}

export interface ArenaCandidatePitch {
  title: string;
  slug: string;
  /** Which Advocate driver pitched this candidate in multi-Advocate panel runs */
  proposed_by?: string;
  /** Evolution kind: default "add", or subtractive "simplify" | "replace" | "deprecate" under `--critique` (IMP-014) */
  change_kind?: EvolutionChangeKind;
  /** Optional earlier IMP-XXX spec superseded by this replacement/simplification */
  supersedes?: string;
  /** Concrete target paths evaluated by subtractive critique mode */
  target_paths?: string[];
  /** Expected net line/complexity/skill-token reduction */
  expected_reduction?: string;
  /** Explicit behavioral/safety invariants preserved by the subtractive edit */
  preserved_invariants?: string[];
  /** Concrete rollback or fallback path if a simplification regresses */
  rollback_path?: string;
  /** Fixed built-in verification profile ID ("full" | "evolve" | "evals" | "compiler") */
  verification_profile?: VerificationProfileId;
  /** How hard the fix is, from 1 (remove or constrain) to 5 (constitution). Required: `evaluateFixLadderContract` */
  fix_level?: FixLadderLevel | FixLadderLevelId;
  /** Why each harder level cannot work, by level number or id */
  why_higher_levels_cannot_work?: Record<string, string>;
  /** What goes out of the skills when a prompt gets new text */
  skill_deletion_targets?: SkillDeletionTarget[];
  /** With `change_kind: "deprecate"`: no prompt gets new text */
  zero_additions?: boolean;
  scope: "framework" | "product_bug";
  layer: "Harness" | "Loop" | "Graph";
  problem: string;
  evidence: string;
  sources: string[];
  design: string;
  files_to_touch: string[];
  acceptance_criteria: string[];
  test_plan: string[];
  doc_updates: string[];
  scores: ArenaRubricScores;
}

export interface ArenaSkepticReview {
  candidate_slug: string;
  veto: boolean;
  veto_reason?: "already_implemented" | "product_specific_bug" | "excessive_complexity" | "violates_pillars" | "low_evidence" | "ladder_violation";
  critique: string;
  scores: ArenaRubricScores;
}

export interface ScoredArenaCandidate {
  pitch: ArenaCandidatePitch;
  skeptic: ArenaSkepticReview;
  blendedScores: ArenaRubricScores;
  totalScore: number;
  passed: boolean;
  rejectReasons: string[];
}

export interface FrictionEvaluation {
  shouldTrigger: boolean;
  reasons: string[];
  status: string;
  fixCycles: number;
  sandboxFallbacks: number;
  recurringHotspots: Array<{ key: string; count: number; layer: string; sample: string; fp?: string }>;
  /** Fingerprints of recurring cross-run incidents backing this evaluation (used for IMP provenance & outcome tracking). */
  sourceFingerprints: string[];
}

export interface ImprovementSpecSummary {
  id: string;
  slug: string;
  title: string;
  bucket: "proposals" | "adopted" | "rejected";
  status: string;
  origin: string;
  layer: string;
  arenaScore: number;
  filePath: string;
  createdAt?: string;
  /** Set when the spec is only on this branch, not in the checkout. */
  branch?: string;
  rejectedReason?: string;
  changeKind?: EvolutionChangeKind;
  supersedes?: string;
  verificationProfile?: VerificationProfileId;
  targetPaths?: string[];
  touchesProtectedInvariants?: boolean;
  fixLevel?: FixLadderLevel;
  adoptedAt?: string;
  mergeSha?: string;
  sourceFingerprints?: string[];
  successMetric?: {
    kind: "fingerprint_recurrence" | "retro_metric";
    key?: string;
    direction?: "down" | "up";
    min_runs?: number;
  };
}

export interface EvolutionRunResult {
  flow: "external-scout" | "post-run";
  skippedReason?: "recursion_guard" | "clean_run" | "disabled";
  friction?: FrictionEvaluation;
  advocateDriver: FactoryDriverId;
  skepticDriver: FactoryDriverId;
  candidatesEvaluated: number;
  winners: Array<{
    id: string;
    slug: string;
    title: string;
    totalScore: number;
    specPath: string;
    /** Where the proposal is. Unset without Git, when it is in the checkout. */
    branch?: string;
  }>;
  rejected: Array<{
    slug: string;
    title: string;
    totalScore: number;
    reasons: string[];
  }>;
  /** On the winners' branches, or on `runBranch` when nothing won. */
  arenaLogPath?: string;
  runBranch?: string;
  /** What the arena's agents used. Excludes implementing a winner. */
  usage?: TokenUsage;
  draftPr?: {
    specId: string;
    branch: string;
    prId?: string;
    prUrl?: string;
    verified: boolean;
    error?: string;
  };
}

export { checkAntiGuardrailWeakening, type GuardrailCheckResult };

export interface ApplySpecResult {
  ok: boolean;
  specId: string;
  branch: string;
  commitSha?: string;
  pr?: PullRequestRecord;
  guardrailCheck: GuardrailCheckResult;
  verificationPassed: boolean;
  reviewerPassed: boolean;
  summary: string;
  error?: string;
  /** Holds the work when it did not pass. */
  attemptBranch?: string;
}

/** Rules for every agent that evolve starts. */
const EVOLVE_WORKER_GUIDE = "improvements/worker.md";

export interface CuratedSourceEntry {
  id: string;
  kind: "github" | "github_releases" | "rss" | "url" | "local";
  repo?: string;
  url?: string;
  path?: string;
  focus?: string;
  max_items?: number;
  ttl_seconds?: number;
  enabled?: boolean;
}

export interface ParsedFeedEntry {
  title: string;
  date?: string;
  link?: string;
  summary: string;
}

export interface EtagCacheFetchResult {
  ok: boolean;
  body: string;
  fromCache: boolean;
  status?: number;
  error?: string;
}

export function findFrameworkRoot(startDir: string): string {
  let cur = path.resolve(startDir);
  for (let depth = 0; depth <= 6; depth++) {
    if (
      fs.existsSync(path.join(cur, "src")) &&
      (fs.existsSync(path.join(cur, "improvements")) || fs.existsSync(path.join(cur, "skills/core")))
    ) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(startDir);
}

function slugify(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function clampScore(val: unknown): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(5, Math.round(n * 10) / 10));
}

/**
 * Deterministic Rubric Judge (Role 3 of the Adversarial Arena).
 * Conservatively weights Skeptic (60%) vs Advocate (40%) to filter hype & bloat.
 */
export function scoreArenaCandidate(
  pitch: ArenaCandidatePitch,
  skeptic: ArenaSkepticReview,
  opts?: { minScore?: number; requireFrameworkScope?: boolean; critiqueMode?: boolean; frameworkRoot?: string },
): ScoredArenaCandidate {
  const minScore = opts?.minScore ?? 19;
  const requireFrameworkScope = opts?.requireFrameworkScope ?? true;

  const blend = (a: number, s: number) => Math.round((clampScore(a) * 0.4 + clampScore(s) * 0.6) * 10) / 10;
  const blendedScores: ArenaRubricScores = {
    real_impact: blend(pitch.scores.real_impact, skeptic.scores.real_impact),
    novelty_vs_codebase: blend(pitch.scores.novelty_vs_codebase, skeptic.scores.novelty_vs_codebase),
    simplicity_fit: blend(pitch.scores.simplicity_fit, skeptic.scores.simplicity_fit),
    pillar_alignment: blend(pitch.scores.pillar_alignment, skeptic.scores.pillar_alignment),
    evidence_strength: blend(pitch.scores.evidence_strength, skeptic.scores.evidence_strength),
  };

  const totalScore =
    Math.round(
      (blendedScores.real_impact +
        blendedScores.novelty_vs_codebase +
        blendedScores.simplicity_fit +
        blendedScores.pillar_alignment +
        blendedScores.evidence_strength) *
        10,
    ) / 10;

  const rejectReasons: string[] = [];
  if (opts?.critiqueMode) {
    const subCheck = evaluateSubtractivePitchContract(pitch);
    if (!subCheck.ok) {
      rejectReasons.push(...subCheck.reasons);
    }
  }
  rejectReasons.push(...evaluateFixLadderContract(pitch, { frameworkRoot: opts?.frameworkRoot }).reasons);
  if (requireFrameworkScope && pitch.scope === "product_bug") {
    rejectReasons.push("Classified as one-off Data Product bug (not a systemic framework improvement)");
  }
  if (skeptic.veto) {
    rejectReasons.push(`Skeptic veto [${skeptic.veto_reason ?? "rejected"}]: ${skeptic.critique}`);
  }
  if (totalScore < minScore) {
    rejectReasons.push(`Arena score ${totalScore}/25 below threshold ${minScore}/25`);
  }
  if (blendedScores.novelty_vs_codebase < 3) {
    rejectReasons.push(`Novelty score ${blendedScores.novelty_vs_codebase}/5 below minimum 3/5 (likely overlaps existing codebase)`);
  }
  if (blendedScores.pillar_alignment < 3) {
    rejectReasons.push(`Pillar alignment ${blendedScores.pillar_alignment}/5 below minimum 3/5`);
  }

  return {
    pitch,
    skeptic,
    blendedScores,
    totalScore,
    passed: rejectReasons.length === 0,
    rejectReasons,
  };
}

function parseFrontmatterBlock(content: string): Record<string, unknown> {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  try {
    return (Bun.YAML.parse(m[1]) as Record<string, unknown>) ?? {};
  } catch {
    return {};
  }
}

type SpecBucket = ImprovementSpecSummary["bucket"];
const SPEC_BUCKETS: SpecBucket[] = ["proposals", "adopted", "rejected"];

function summarizeSpec(filePath: string, bucket: SpecBucket, raw: string): ImprovementSpecSummary {
  const file = path.posix.basename(filePath);
  const fm = parseFrontmatterBlock(raw);
  const idMatch = file.match(/^(IMP-[0-9a-f]+)-/i);
  const rawTargetPaths = Array.isArray(fm.target_paths) ? fm.target_paths.map(String) : undefined;
  return {
    id: String(fm.id ?? idMatch?.[1] ?? file.replace(/\.md$/, "")),
    slug: String(fm.slug ?? file.replace(/^IMP-[0-9a-f]+-/i, "").replace(/\.md$/, "")),
    title: String(fm.title ?? file.replace(/\.md$/, "")),
    bucket,
    status: String(fm.status ?? bucket),
    origin: String(fm.origin ?? "unknown"),
    layer: String(fm.layer ?? "Loop"),
    arenaScore: Number(fm.arena_score ?? 0),
    filePath,
    createdAt: fm.created_at ? String(fm.created_at) : undefined,
    rejectedReason: fm.rejected_reason ? String(fm.rejected_reason) : undefined,
    changeKind: fm.change_kind ? (String(fm.change_kind) as EvolutionChangeKind) : undefined,
    supersedes: fm.supersedes ? String(fm.supersedes) : undefined,
    verificationProfile: fm.verification_profile ? (String(fm.verification_profile) as VerificationProfileId) : undefined,
    targetPaths: rawTargetPaths,
    touchesProtectedInvariants:
      typeof fm.touches_protected_invariants === "boolean"
        ? fm.touches_protected_invariants
        : rawTargetPaths
          ? checkProtectedInvariantTouch(rawTargetPaths).touchesProtected
          : undefined,
    fixLevel: toFixLadderLevel(fm.fix_level) ?? undefined,
    adoptedAt: fm.adopted_at ? String(fm.adopted_at) : undefined,
    mergeSha: fm.merge_sha ? String(fm.merge_sha) : undefined,
    sourceFingerprints: Array.isArray(fm.source_fingerprints) ? fm.source_fingerprints.map(String) : undefined,
    successMetric:
      fm.success_metric && typeof fm.success_metric === "object"
        ? {
            kind:
              String((fm.success_metric as Record<string, unknown>).kind) === "retro_metric"
                ? "retro_metric"
                : "fingerprint_recurrence",
            key: (fm.success_metric as Record<string, unknown>).key
              ? String((fm.success_metric as Record<string, unknown>).key)
              : undefined,
            direction:
              String((fm.success_metric as Record<string, unknown>).direction) === "up" ? "up" : "down",
            min_runs:
              typeof (fm.success_metric as Record<string, unknown>).min_runs === "number"
                ? Number((fm.success_metric as Record<string, unknown>).min_runs)
                : undefined,
          }
        : undefined,
  };
}

/**
 * Lists all improvement specs: those in this checkout, and those on evolve branches that are not merged yet
 * (`branch` is set). On a branch an idea counts as a proposal even when it is implemented: only a merge adopts it.
 */
export function listImprovementSpecs(frameworkRoot: string): ImprovementSpecSummary[] {
  const out: ImprovementSpecSummary[] = [];
  for (const bucket of SPEC_BUCKETS) {
    const dir = path.join(frameworkRoot, "improvements", bucket);
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".md"))) {
      out.push(summarizeSpec(`improvements/${bucket}/${file}`, bucket, fs.readFileSync(path.join(dir, file), "utf8")));
    }
  }
  const known = new Set(out.map((s) => path.posix.basename(s.filePath)));
  // An idea that started from another one has that one's proposal on its branch too: prefer the idea's own branch
  const isOwn = (f: BranchFile) => f.branch.startsWith(ideaBranch(path.posix.basename(f.filePath).split("-").slice(0, 2).join("-"), ""));
  const onBranches = SPEC_BUCKETS.flatMap((bucket) => filesOnBranches(frameworkRoot, `improvements/${bucket}`)).sort(
    (a, b) => Number(isOwn(b)) - Number(isOwn(a)),
  );
  for (const file of onBranches) {
    const name = path.posix.basename(file.filePath);
    if (!name.endsWith(".md") || known.has(name)) continue;
    known.add(name);
    const implemented = file.filePath.startsWith("improvements/adopted/");
    out.push({
      ...summarizeSpec(file.filePath, "proposals", file.read()),
      status: implemented ? "implemented" : "proposed",
      branch: file.branch,
    });
  }
  return out.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id));
}

export function findImprovementSpec(frameworkRoot: string, idOrSlug: string): ImprovementSpecSummary | null {
  const needle = idOrSlug.trim().toLowerCase();
  const all = listImprovementSpecs(frameworkRoot);
  return (
    all.find((s) => s.id.toLowerCase() === needle) ??
    all.find((s) => s.slug.toLowerCase() === needle) ??
    all.find((s) => path.basename(s.filePath, ".md").toLowerCase() === needle) ??
    null
  );
}

export function readImprovementSpec(frameworkRoot: string, idOrSlug: string): { summary: ImprovementSpecSummary; content: string } | null {
  const summary = findImprovementSpec(frameworkRoot, idOrSlug);
  if (!summary) return null;
  if (summary.branch) {
    const file = filesOnBranches(frameworkRoot, path.posix.dirname(summary.filePath)).find(
      (f) => f.branch === summary.branch && f.filePath === summary.filePath,
    );
    return file ? { summary, content: file.read() } : null;
  }
  return { summary, content: fs.readFileSync(path.join(frameworkRoot, summary.filePath), "utf8") };
}

/** Records the rejection in this checkout, so that later runs see it. An idea's own branch stays until someone deletes it. */
export function rejectImprovementSpec(frameworkRoot: string, idOrSlug: string, reason: string): ImprovementSpecSummary {
  const spec = readImprovementSpec(frameworkRoot, idOrSlug);
  if (!spec) {
    throw new Error(`Improvement spec '${idOrSlug}' not found under improvements/ or on an evolve branch.`);
  }
  const found = spec.summary;
  const srcFull = path.join(frameworkRoot, found.filePath);
  const updated = spec.content.replace(/^status:\s*.*$/m, "status: rejected").replace(/^---\r?\n/, `---\nrejected_reason: ${JSON.stringify(reason)}\n`);
  const rejDir = path.join(frameworkRoot, "improvements/rejected");
  fs.mkdirSync(rejDir, { recursive: true });
  const destFull = path.join(rejDir, path.basename(srcFull));
  fs.writeFileSync(destFull, updated, "utf8");
  if (srcFull !== destFull && fs.existsSync(srcFull)) {
    fs.rmSync(srcFull);
  }
  return {
    ...found,
    bucket: "rejected",
    status: "rejected",
    filePath: path.relative(frameworkRoot, destFull).replaceAll(path.sep, "/"),
    rejectedReason: reason,
  };
}

/**
 * Builds a compact capability inventory of the current SDD Forge codebase plus adopted/rejected specs
 * so the Arena Advocate & Skeptic never re-propose already-implemented or previously rejected features.
 */
export function buildCodebaseInventory(frameworkRoot: string): string {
  const listDirFiles = (rel: string): string[] => {
    const full = path.join(frameworkRoot, rel);
    if (!fs.existsSync(full)) return [];
    const out: string[] = [];
    const walk = (cur: string, depth: number) => {
      if (depth > 2) return;
      for (const e of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (e.name.startsWith(".")) continue;
        const p = path.join(cur, e.name);
        if (e.isDirectory()) walk(p, depth + 1);
        else out.push(path.relative(frameworkRoot, p).replaceAll(path.sep, "/"));
      }
    };
    walk(full, 0);
    return out;
  };

  const srcFiles = listDirFiles("src");
  const coreSkills = fs.existsSync(path.join(frameworkRoot, "skills/core"))
    ? fs.readdirSync(path.join(frameworkRoot, "skills/core")).sort()
    : [];
  const packs = fs.existsSync(path.join(frameworkRoot, "skills/packs"))
    ? fs.readdirSync(path.join(frameworkRoot, "skills/packs")).sort()
    : [];
  const runtimes = listDirFiles("adapters/runtimes");
  const specs = listImprovementSpecs(frameworkRoot);

  return [
    `## Current SDD Forge Codebase Inventory`,
    `- Core TypeScript modules (zero external npm deps): ${srcFiles.join(", ") || "(none)"}`,
    `- Core skills: ${coreSkills.join(", ") || "(none)"}`,
    `- Domain packs: ${packs.join(", ") || "(none)"}`,
    `- Runtime adapters: ${runtimes.join(", ") || "(none)"}`,
    `- Already adopted specs (DO NOT re-propose): ${specs.filter((s) => s.bucket === "adopted").map((s) => `${s.id}:${s.title}`).join("; ") || "none"}`,
    `- Active proposals (DO NOT duplicate): ${specs.filter((s) => s.bucket === "proposals").map((s) => `${s.id}:${s.title}`).join("; ") || "none"}`,
    `- Previously rejected specs (DO NOT re-propose unless radically new evidence): ${specs.filter((s) => s.bucket === "rejected").map((s) => `${s.id}:${s.title} (${s.rejectedReason ?? "rejected"})`).join("; ") || "none"}`,
  ].join("\n");
}

/**
 * $0.00 Deterministic Friction Gate for Flow 2 (Post-Run Self-Improvement).
 * Returns `shouldTrigger: false` for healthy runs so zero LLM calls are made.
 */
export function evaluateRunFriction(
  projectRoot: string,
  project: LoadedProject,
  runResult?: FactoryRunResult,
  cfg?: SelfImproveConfig,
): FrictionEvaluation {
  const minFixCycles = cfg?.min_fix_cycles ?? 2;
  const triggerStatuses = new Set(cfg?.trigger_on_statuses ?? ["BLOCKED", "STALLED", "ENVIRONMENT_FAILURE"]);

  let status = runResult?.status ?? "UNKNOWN";
  let fixCycles = runResult?.fixCyclesUsed ?? 0;
  let timeline: FactoryTimelineEntry[] = runResult?.timeline ?? [];

  if (!runResult) {
    const timelinePath = path.join(projectRoot, ".sdd/audit/factory-timeline.json");
    if (fs.existsSync(timelinePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(timelinePath, "utf8")) as { timeline?: FactoryTimelineEntry[] };
        timeline = parsed.timeline ?? [];
      } catch {
        timeline = [];
      }
    }
    const runsTsv = path.join(projectRoot, ".sdd/audit/factory-runs.tsv");
    if (fs.existsSync(runsTsv)) {
      const rawLines = fs.readFileSync(runsTsv, "utf8").trim().split(/\r?\n/).filter(Boolean);
      if (rawLines.length > 1) {
        const headerCols = rawLines[0].split("\t").map((h) => h.trim().toLowerCase());
        const idxInitiative = headerCols.indexOf("initiative") >= 0 ? headerCols.indexOf("initiative") : 2;
        const idxStatus = headerCols.indexOf("status") >= 0 ? headerCols.indexOf("status") : 3;
        const idxFixCycles = headerCols.indexOf("fix_cycles") >= 0 ? headerCols.indexOf("fix_cycles") : 7;
        // Skipped runs say nothing about how the last one went
        const dataLines = rawLines.slice(1).filter((line) => line.split("\t")[idxStatus] !== "NO_CHANGE");
        const initiativeId = project.context.initiative.id;
        // Prefer latest row for the active initiative; fall back to most recent row
        const matchingRows = initiativeId
          ? dataLines.filter((line) => line.split("\t")[idxInitiative] === initiativeId)
          : [];
        const selectedLine = matchingRows.length > 0 ? matchingRows[matchingRows.length - 1] : dataLines[dataLines.length - 1];
        const cols = (selectedLine ?? "").split("\t");
        if (cols[idxStatus]) status = cols[idxStatus];
        if (cols[idxFixCycles] !== undefined && cols[idxFixCycles] !== "") {
          const parsedFixCycles = Number(cols[idxFixCycles]);
          if (Number.isFinite(parsedFixCycles) && parsedFixCycles >= 0) {
            fixCycles = Math.max(fixCycles, parsedFixCycles);
          }
        }
      }
    }
    if (fixCycles === 0) {
      fixCycles = timeline.filter((t) => /FIX/i.test(t.action)).length;
    }
  }

  const sandboxFallbacks = timeline.filter((t) => t.action.includes("sandbox_fallback")).length;
  const retro: FactoryRetroReport = buildFactoryRetro(projectRoot, project);
  const incidents = readIncidents(projectRoot);
  let recurringHotspots: Array<{ key: string; count: number; layer: string; sample: string; fp?: string }>;
  let sourceFingerprints: string[] = [];

  if (incidents.length > 0) {
    const rec = evaluateIncidentRecurrence(incidents, { minRuns: 2, limit: 5 });
    recurringHotspots = rec.recurring.map((c) => ({
      key: c.failureClass,
      count: c.distinctRuns,
      layer: c.layer,
      sample: c.sample,
      fp: c.fp,
    }));
    sourceFingerprints = rec.recurring.map((c) => c.fp);
  } else {
    recurringHotspots = (retro.failureHotspots ?? [])
      .filter((h) => h.count >= 2)
      .slice(0, 5)
      .map((h) => ({ key: h.key, count: h.count, layer: h.layer, sample: h.sample }));
  }

  const reasons: string[] = [];
  if (triggerStatuses.has(status)) {
    reasons.push(`Run ended with friction status '${status}'`);
  }
  if (fixCycles >= minFixCycles) {
    reasons.push(`Fix cycles (${fixCycles}) met or exceeded threshold (${minFixCycles})`);
  }
  if (sandboxFallbacks > 0) {
    reasons.push(`Stage 6 hit ${sandboxFallbacks} sandbox network/socket fallback(s)`);
  }
  if (recurringHotspots.length > 0 && (fixCycles > 0 || triggerStatuses.has(status))) {
    reasons.push(
      `Recurring multi-run incident(s): ${recurringHotspots.map((h) => `${h.key} (${h.count} runs)`).join(", ")}`,
    );
  }

  return {
    shouldTrigger: reasons.length > 0,
    reasons,
    status,
    fixCycles,
    sandboxFallbacks,
    recurringHotspots,
    sourceFingerprints,
  };
}

/**
 * Loads curated external sources (`improvements/sources.yaml`) and user-dropped notes (`improvements/inbox/`).
 */
const DEFAULT_FEED_TTL_SECONDS = 3600;
const MAX_AGGREGATE_EVIDENCE_CHARS = 24_000;

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n >= 32 && n <= 126 ? String.fromCharCode(n) : " ";
    });
}

function stripHtmlAndScripts(raw: string): string {
  const unescaped = decodeXmlEntities(raw);
  return decodeXmlEntities(
    unescaped
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Frames external fetched text strictly as untrusted data with bounded length (IMP-010).
 * Defense-in-depth: neutralizes closing delimiter collisions without overclaiming prompt-injection immunity.
 */
export function wrapUntrustedEvidence(sourceId: string, text: string, maxChars = 3500): string {
  const cleaned = text
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, " ")
    .replace(/<\/?untrusted_external_evidence[^>]*>/gi, "[redacted-tag]")
    .trim()
    .slice(0, maxChars);
  return `<untrusted_external_evidence source=${JSON.stringify(sourceId)}>\n${cleaned}\n</untrusted_external_evidence>`;
}

/**
 * Fixture-driven zero-dep Atom (`<entry>`) and RSS 2.0 (`<item>`) parser (IMP-010).
 */
export function parseFeedEntries(xml: string, maxItems = 5): ParsedFeedEntry[] {
  const cap = Math.max(1, Math.min(20, maxItems));
  const out: ParsedFeedEntry[] = [];
  const tagText = (block: string, tag: string): string => {
    const m = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
    return m ? stripHtmlAndScripts(m[1]) : "";
  };

  // Prefer Atom <entry> blocks, else RSS 2.0 <item> blocks
  const atomBlocks = [...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)].map((m) => m[1]);
  const rssBlocks = atomBlocks.length === 0 ? [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map((m) => m[1]) : [];
  const blocks = atomBlocks.length > 0 ? atomBlocks : rssBlocks;

  for (const block of blocks.slice(0, cap)) {
    const title = tagText(block, "title");
    const date = tagText(block, "updated") || tagText(block, "published") || tagText(block, "pubDate") || undefined;
    let link = tagText(block, "link");
    if (!link) {
      const hrefMatch = block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
      if (hrefMatch) link = decodeXmlEntities(hrefMatch[1]).trim();
    }
    const rawSummary = tagText(block, "summary") || tagText(block, "content") || tagText(block, "description");
    if (!title && !rawSummary) continue;
    out.push({
      title: (title || "(untitled)").slice(0, 180),
      date: date ? date.slice(0, 40) : undefined,
      link: link || undefined,
      summary: rawSummary.slice(0, 500),
    });
  }
  return out;
}

/**
 * Zero-dep HTTP fetch with atomic `.sdd/cache/` ETag + TTL caching and graceful offline fallback (IMP-010).
 */
export async function fetchWithEtagCache(
  cacheDir: string,
  url: string,
  opts?: {
    offline?: boolean;
    ttlSeconds?: number;
    headers?: Record<string, string>;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<EtagCacheFetchResult> {
  const key = crypto.createHash("sha256").update(url).digest("hex");
  const cachePath = path.join(cacheDir, `${key}.json`);
  const ttlMs = Math.max(0, (opts?.ttlSeconds ?? DEFAULT_FEED_TTL_SECONDS) * 1000);

  let cached: { etag?: string; body: string; fetchedAt: number } | null = null;
  if (fs.existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8")) as { etag?: string; body?: string; fetchedAt?: number };
      if (typeof parsed.body === "string" && typeof parsed.fetchedAt === "number") {
        cached = { etag: parsed.etag, body: parsed.body, fetchedAt: parsed.fetchedAt };
      }
    } catch {
      cached = null;
    }
  }

  // Offline mode: zero network requests, return cached body if present
  if (opts?.offline) {
    return cached
      ? { ok: true, body: cached.body, fromCache: true, status: 200 }
      : { ok: false, body: "", fromCache: false, error: "offline (no cached entry)" };
  }

  // Fresh TTL hit: zero network requests
  if (cached && ttlMs > 0 && Date.now() - cached.fetchedAt < ttlMs) {
    return { ok: true, body: cached.body, fromCache: true, status: 200 };
  }

  const writeAtomic = (entry: { etag?: string; body: string; fetchedAt: number }) => {
    fs.mkdirSync(cacheDir, { recursive: true });
    const tmpPath = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(entry), "utf8");
    fs.renameSync(tmpPath, cachePath);
  };

  const doFetch = opts?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? 8000);
  try {
    const reqHeaders: Record<string, string> = {
      "User-Agent": "sdd-forge-evolve",
      ...(opts?.headers ?? {}),
    };
    if (cached?.etag) {
      reqHeaders["If-None-Match"] = cached.etag;
    }
    const resp = await doFetch(url, { headers: reqHeaders, signal: controller.signal });
    if (resp.status === 304 && cached) {
      const refreshed = { ...cached, fetchedAt: Date.now() };
      writeAtomic(refreshed);
      return { ok: true, body: cached.body, fromCache: true, status: 304 };
    }
    if (resp.ok) {
      const body = await resp.text();
      const etag = resp.headers.get("etag") ?? undefined;
      writeAtomic({ etag, body, fetchedAt: Date.now() });
      return { ok: true, body, fromCache: false, status: resp.status };
    }
    if (cached) {
      return { ok: true, body: cached.body, fromCache: true, status: resp.status };
    }
    return { ok: false, body: "", fromCache: false, status: resp.status, error: `HTTP ${resp.status}` };
  } catch (err) {
    if (cached) {
      return { ok: true, body: cached.body, fromCache: true };
    }
    return { ok: false, body: "", fromCache: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

interface InboxEvidence {
  /** Where it is, or `Private feedback note #1`. */
  file: string;
  content: string;
  /** Complete file buffer for public items so validation and branch commits operate on the exact same content. */
  fullContent?: string;
  isPrivate: boolean;
}

/** Everything in here is for this process only: neither a prompt, nor a log, nor a branch may get it. */
interface PrivateNotes {
  /** What no public text may repeat. */
  notes: PrivateNote[];
  /** The files of the notes that the agents hear about. */
  used: string[];
}

/** What the inbox has to say. Of the private notes only the problem, without names. */
function readInboxEvidence(frameworkRoot: string, skipBriefs?: ReadonlyMap<string, string>, onEvent?: (msg: string) => void): { inboxItems: InboxEvidence[]; privateNotes: PrivateNotes } {
  const read = (folder: string) =>
    listInboxFolder(frameworkRoot, folder)
      .map((name) => ({ name, raw: readInboxFile(path.join(frameworkRoot, folder, name)) }))
      .filter(({ raw }) => !["archived", "processed"].includes(String(parseFrontmatterBlock(raw).status ?? "pending").toLowerCase()));
  const inboxItems: InboxEvidence[] = read(INBOX)
    .filter(({ name }) => !skipBriefs?.has(name))
    .map(({ name, raw }) => ({ file: `${INBOX}/${name}`, content: raw.slice(0, 8000), fullContent: raw, isPrivate: false }));

  const files = read(PRIVATE_INBOX);
  const isPublicFile = (file: string) => !path.isAbsolute(file) && !file.split("/").includes("..") && !isPrivateInboxPath(file) && fs.existsSync(path.join(frameworkRoot, file));
  const notes = files.map(({ name, raw }) => rememberPrivateNote(name, raw, isPublicFile));
  const used: string[] = [];
  files.forEach(({ name, raw }, i) => {
    if (skipBriefs?.has(`${PRIVATE_BRIEF}${name}`)) return;
    const { text, omitted } = sanitizePrivateInboxNote(raw, notes);
    if (text === null) {
      onEvent?.(`[EVOLVE] Private note ${i + 1} of ${files.length} is not used: ${omitted}.`);
      return;
    }
    used.push(name);
    inboxItems.push({ file: `Private feedback note #${used.length}`, content: text.slice(0, 8000), isPrivate: true });
  });
  return { inboxItems, privateNotes: { notes, used } };
}

/** The files of `sources.yaml` are sent as they are, so none of them may be a private note. */
function isPrivateNoteFile(frameworkRoot: string, file: string): boolean {
  if (isPrivateInboxPath(file)) return true;
  if (!fs.existsSync(file)) return false;
  const real = fs.realpathSync.native(file);
  const folder = path.join(frameworkRoot, PRIVATE_INBOX);
  return isPrivateInboxPath(real) || (fs.existsSync(folder) && real.startsWith(fs.realpathSync.native(folder) + path.sep));
}

/**
 * Gathers external evidence from `improvements/inbox/` (skipping archived/processed items), its private folder and
 * `improvements/sources.yaml` (`github`, `github_releases`, `rss`, `url`, `local`) with
 * atomic ETag/TTL caching, untrusted-data framing, and a bounded aggregate character budget.
 */
export async function gatherExternalEvidence(
  frameworkRoot: string,
  opts?: {
    sourcesPath?: string;
    offline?: boolean;
    web?: boolean;
    fetchImpl?: typeof fetch;
    maxTotalChars?: number;
    /** File names in the inbox to leave out, those of private notes with `PRIVATE_BRIEF` in front. */
    skipBriefs?: ReadonlyMap<string, string>;
    onEvent?: (msg: string) => void;
  },
): Promise<{
  inboxItems: InboxEvidence[];
  privateNotes: PrivateNotes;
  sourceDigests: Array<{ id: string; ref: string; focus: string; excerpt: string }>;
  webSearchRequested: boolean;
}> {
  const { inboxItems, privateNotes } = readInboxEvidence(frameworkRoot, opts?.skipBriefs, opts?.onEvent);

  const sourcesFile = opts?.sourcesPath
    ? path.resolve(frameworkRoot, opts.sourcesPath)
    : path.join(frameworkRoot, "improvements/sources.yaml");
  const sourceDigests: Array<{ id: string; ref: string; focus: string; excerpt: string }> = [];
  const cacheDir = path.join(frameworkRoot, ".sdd/cache/evolve-feeds");
  const maxTotalChars = opts?.maxTotalChars ?? MAX_AGGREGATE_EVIDENCE_CHARS;
  let usedChars = inboxItems.reduce((sum, i) => sum + i.content.length, 0);

  const pushDigest = (id: string, ref: string, focus: string, rawExcerpt: string, untrusted: boolean) => {
    const remaining = Math.max(200, maxTotalChars - usedChars);
    if (usedChars >= maxTotalChars) return;
    const formatted = untrusted
      ? wrapUntrustedEvidence(id, rawExcerpt, Math.min(3500, remaining))
      : rawExcerpt.slice(0, Math.min(4000, remaining));
    usedChars += formatted.length;
    sourceDigests.push({ id, ref, focus, excerpt: formatted });
  };

  if (fs.existsSync(sourcesFile)) {
    const parsed = Bun.YAML.parse(fs.readFileSync(sourcesFile, "utf8")) as { sources?: CuratedSourceEntry[] };
    const ghToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    const ghHeaders: Record<string, string> = {
      Accept: "application/vnd.github+json",
      ...(ghToken ? { Authorization: `Bearer ${ghToken}` } : {}),
    };

    for (const src of parsed?.sources ?? []) {
      if (src.enabled === false) continue;
      if (src.kind === "local" && src.path) {
        const localFull = path.resolve(frameworkRoot, src.path);
        if (isPrivateNoteFile(frameworkRoot, localFull)) throw new Error(`The source '${src.id}' in sources.yaml is a private note, and sources are sent to the models as they are. Notes in ${PRIVATE_INBOX}/ are read without that.`);
        const excerpt = fs.existsSync(localFull) ? fs.readFileSync(localFull, "utf8").slice(0, 4000) : "(local file missing)";
        pushDigest(src.id, src.path, src.focus ?? "", excerpt, false);
        continue;
      }
      if (src.kind === "github" && src.repo) {
        const url = `https://raw.githubusercontent.com/${src.repo}/HEAD/README.md`;
        const fetched = await fetchWithEtagCache(cacheDir, url, {
          offline: opts?.offline,
          ttlSeconds: src.ttl_seconds,
          headers: ghHeaders,
          fetchImpl: opts?.fetchImpl,
        });
        if (fetched.ok && fetched.body.trim()) {
          pushDigest(src.id, `github:${src.repo}`, src.focus ?? "", fetched.body, true);
        } else {
          pushDigest(src.id, `github:${src.repo}`, src.focus ?? "", `(curated GitHub repo: https://github.com/${src.repo})`, false);
        }
        continue;
      }
      if (src.kind === "github_releases" && src.repo) {
        const url = `https://github.com/${src.repo}/releases.atom`;
        const fetched = await fetchWithEtagCache(cacheDir, url, {
          offline: opts?.offline,
          ttlSeconds: src.ttl_seconds,
          headers: { Accept: "application/atom+xml, application/xml" },
          fetchImpl: opts?.fetchImpl,
        });
        if (fetched.ok && fetched.body.trim()) {
          const entries = parseFeedEntries(fetched.body, src.max_items ?? 5);
          const rendered =
            entries.length > 0
              ? entries
                  .map((e) => `- ${e.title}${e.date ? ` (${e.date})` : ""}${e.link ? ` [${e.link}]` : ""}: ${e.summary}`)
                  .join("\n")
              : "(no release entries found in Atom feed)";
          pushDigest(src.id, `github_releases:${src.repo}`, src.focus ?? "", rendered, true);
        } else {
          pushDigest(src.id, `github_releases:${src.repo}`, src.focus ?? "", `(GitHub releases feed unavailable: ${url})`, false);
        }
        continue;
      }
      if (src.kind === "rss" && src.url) {
        const fetched = await fetchWithEtagCache(cacheDir, src.url, {
          offline: opts?.offline,
          ttlSeconds: src.ttl_seconds,
          headers: { Accept: "application/rss+xml, application/atom+xml, application/xml" },
          fetchImpl: opts?.fetchImpl,
        });
        if (fetched.ok && fetched.body.trim()) {
          const entries = parseFeedEntries(fetched.body, src.max_items ?? 5);
          const rendered =
            entries.length > 0
              ? entries
                  .map((e) => `- ${e.title}${e.date ? ` (${e.date})` : ""}${e.link ? ` [${e.link}]` : ""}: ${e.summary}`)
                  .join("\n")
              : "(no feed items parsed)";
          pushDigest(src.id, `rss:${src.url}`, src.focus ?? "", rendered, true);
        } else {
          pushDigest(src.id, `rss:${src.url}`, src.focus ?? "", `(RSS/Atom feed unavailable: ${src.url})`, false);
        }
        continue;
      }
      if (src.kind === "url" && src.url) {
        pushDigest(src.id, src.url, src.focus ?? "", `(curated reference URL: ${src.url})`, false);
      }
    }
  }

  return {
    inboxItems,
    privateNotes,
    sourceDigests,
    webSearchRequested: Boolean(opts?.web),
  };
}

function extractBalancedJsonSlice(raw: string, start: number): { slice: string; end: number } | null {
  const open = raw[start];
  if (open !== "{" && open !== "[") return null;
  const stack: string[] = [open === "{" ? "}" : "]"];
  let inString = false;
  let escaped = false;

  for (let i = start + 1; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      stack.push("}");
    } else if (ch === "[") {
      stack.push("]");
    } else if (ch === "}" || ch === "]") {
      const expected = stack.pop();
      if (ch !== expected) return null;
      if (stack.length === 0) {
        return { slice: raw.slice(start, i + 1), end: i + 1 };
      }
    }
  }
  return null;
}

/**
 * Extracts a JSON object or array from an LLM response without being truncated by
 * nested triple backticks (e.g. ```json inside a candidate's markdown string field).
 */
export function extractJsonPayload<T>(raw: string): T | null {
  const parseFromFences = (pattern: RegExp): T | null => {
    let lastValid: T | null = null;
    let skipUntil = -1;
    for (const m of raw.matchAll(pattern)) {
      const idx = m.index ?? 0;
      if (idx < skipUntil) continue;
      const afterFence = idx + m[0].length;
      const rest = raw.slice(afterFence);
      const relStart = rest.search(/[{[]/);
      if (relStart === -1) continue;
      const absStart = afterFence + relStart;
      const balanced = extractBalancedJsonSlice(raw, absStart);
      if (!balanced) continue;
      try {
        lastValid = JSON.parse(balanced.slice) as T;
        skipUntil = balanced.end;
      } catch {
        // Keep scanning subsequent fences
      }
    }
    return lastValid;
  };

  // 1. Prefer explicit ```json fenced blocks (handles nested ``` inside JSON string values)
  const fromJsonFence = parseFromFences(/```json[ \t]*\r?\n?/gi);
  if (fromJsonFence !== null) return fromJsonFence;

  // 2. Fall back to generic ``` fenced blocks
  const fromAnyFence = parseFromFences(/```[ \t]*\r?\n/g);
  if (fromAnyFence !== null) return fromAnyFence;

  // 3. Fall back to unfenced balanced JSON in raw output (prefer the largest valid payload)
  let best: { value: T; length: number } | null = null;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "{" || ch === "[") {
      const balanced = extractBalancedJsonSlice(raw, i);
      if (balanced) {
        try {
          const parsed = JSON.parse(balanced.slice) as T;
          if (!best || balanced.slice.length >= best.length) {
            best = { value: parsed, length: balanced.slice.length };
          }
          i = balanced.end;
          continue;
        } catch {
          // Continue scanning inside this region
        }
      }
    }
    i++;
  }
  return best ? best.value : null;
}

/** Text of an agent as one YAML value, so that it cannot add lines, and with them keys, to a header. */
function yamlText(value: unknown): string {
  return JSON.stringify(typeof value === "string" ? value : String(value ?? "")).replace(/[\u007f-\u009f\u2028\u2029\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
/** Without quotes where YAML reads the same text either way. */
const yamlWord = (value: string): string => (/^[a-z][\w-]*$/i.test(value) && !/^(?:true|false|null|yes|no|on|off|y|n)$/i.test(value) ? value : yamlText(value));
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

function renderFixLadderSection({ fixLevel, whyHigherLevelsCannotWork, skillDeletionTargets }: FixLadderContract): string {
  const { id, label } = fixLadderLevel(fixLevel);
  const why = Object.entries(whyHigherLevelsCannotWork).map(([level, text]) => `- **Why not level ${level}:** ${oneLine(text)}`);
  const targets = skillDeletionTargets.map((t) => `- **Goes out of** \`${t.path}\`: ${JSON.stringify(t.target)}`);
  return [
    LADDER_HEADING,
    `- **Level:** ${fixLevel} of 5, ${label} (\`${id}\`)`,
    ...why,
    ...targets,
    fixLevel < 4 ? "- No text may be added to a skill or a prompt template." : "- No more lines and no more words may come into skills and prompt templates than go out.",
  ].join("\n");
}

function writeImprovementSpecFile(
  frameworkRoot: string,
  id: string,
  flow: "external-scout" | "post-run",
  scored: ScoredArenaCandidate,
  advocateDriver: string,
  skepticDriver: string,
  extra?: { sourceFingerprints?: string[]; privateNotes?: readonly PrivateNote[] },
): string {
  const slug = slugify(scored.pitch.slug || scored.pitch.title);
  const relPath = `improvements/proposals/${id}-${slug}.md`;
  assertNothingPrivate({ scored, relPath }, extra?.privateNotes);
  const full = path.join(frameworkRoot, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });

  const b = scored.blendedScores;
  const changeKind: EvolutionChangeKind = scored.pitch.change_kind ?? "add";
  const targetPaths = pitchPathUnion(scored.pitch);
  const protectedTouch = checkProtectedInvariantTouch(targetPaths);
  const ladder = evaluateFixLadderContract(scored.pitch);
  if (!ladder.contract) throw new Error(`${id} has no valid fix ladder contract: ${ladder.reasons.join("; ")}`);
  const { fixLevel, whyHigherLevelsCannotWork, skillDeletionTargets } = ladder.contract;
  const yamlList = (items: string[]) => `[${items.map(yamlText).join(", ")}]`;
  const extraFrontmatterLines: string[] = [`change_kind: ${yamlWord(changeKind)}`];
  if (scored.pitch.supersedes) {
    extraFrontmatterLines.push(`supersedes: ${yamlText(scored.pitch.supersedes)}`);
  }
  if (scored.pitch.verification_profile) {
    extraFrontmatterLines.push(`verification_profile: ${yamlWord(String(scored.pitch.verification_profile))}`);
  }
  extraFrontmatterLines.push(`target_paths: ${yamlList(targetPaths)}`);
  if (isSubtractiveChangeKind(changeKind)) {
    extraFrontmatterLines.push(`touches_protected_invariants: ${protectedTouch.touchesProtected}`);
  }
  extraFrontmatterLines.push(
    `fix_level: ${fixLevel}`,
    `why_higher_levels_cannot_work: {${Object.entries(whyHigherLevelsCannotWork).map(([level, text]) => `${yamlText(level)}: ${yamlText(text)}`).join(", ")}}`,
    `skill_deletion_targets: [${skillDeletionTargets.map((t) => `{"path": ${yamlText(t.path)}, "target": ${yamlText(t.target)}}`).join(", ")}]`,
  );
  if (scored.pitch.zero_additions === true) extraFrontmatterLines.push("zero_additions: true");
  if (extra?.sourceFingerprints && extra.sourceFingerprints.length > 0) {
    extraFrontmatterLines.push(`source_fingerprints: ${yamlList(extra.sourceFingerprints)}`);
  }

  const subtractiveSection = isSubtractiveChangeKind(changeKind)
    ? `\n### Subtractive Evolution & Safety Contract (IMP-014)\n- **Change Kind:** \`${changeKind}\`${scored.pitch.supersedes ? ` (supersedes \`${scored.pitch.supersedes}\`)` : ""}\n- **Expected Net Reduction:** ${scored.pitch.expected_reduction ?? "TBD"}\n- **Verification Profile (Before & After):** \`${scored.pitch.verification_profile ?? "full"}\`\n- **Touches Protected Safety Invariants:** ${protectedTouch.touchesProtected ? `**YES** ([${protectedTouch.matchedCategories.join(", ")}] on ${protectedTouch.matchedPaths.map((p) => `\`${p}\``).join(", ")}) — automatic \`scout --apply\` refused; explicit \`evolve apply ${id}\` required.` : "No"}\n- **Rollback / Fallback Path:** ${scored.pitch.rollback_path ?? "Revert branch commit cleanly"}\n- **Preserved Invariants:**\n${(scored.pitch.preserved_invariants ?? []).map((inv) => `  - ${inv}`).join("\n") || "  - Existing tests and evals remain green"}\n`
    : "";

  const content = `---
id: ${yamlWord(id)}
slug: ${yamlWord(slug)}
title: ${yamlText(scored.pitch.title)}
origin: ${flow}
layer: ${yamlWord(String(scored.pitch.layer))}
status: proposed
${extraFrontmatterLines.join("\n")}
arena_score: ${scored.totalScore}
max_score: 25
advocate_driver: ${yamlWord(advocateDriver)}
skeptic_driver: ${yamlWord(skepticDriver)}
created_at: ${yamlText(new Date().toISOString())}
---

# ${id}: ${oneLine(scored.pitch.title)}

> **Standalone Downloadable SDD Forge Improvement Spec** — apply selectively with \`bun run evolve apply ${id}\` or reject with \`bun run evolve reject ${id} -- --reason "..."\`.

## 1. Problem & Evidence
${scored.pitch.problem}

**Evidence:**
${scored.pitch.evidence}

**Sources / References:**
${(scored.pitch.sources ?? []).map((s) => `- ${s}`).join("\n") || "- Internal run telemetry"}

## 2. Adversarial AI Arena Scorecard (**${scored.totalScore} / 25 — PASSED**)
- **Advocate (${advocateDriver}) vs. Skeptic (${skepticDriver})**
- **Skeptic Critique:** ${scored.skeptic.critique}
- **Skeptic Veto:** No

| Rubric Axis | Advocate | Skeptic | Blended (40/60) |
|---|---:|---:|---:|
| Real Impact | ${scored.pitch.scores.real_impact}/5 | ${scored.skeptic.scores.real_impact}/5 | **${b.real_impact}/5** |
| Novelty vs. Codebase | ${scored.pitch.scores.novelty_vs_codebase}/5 | ${scored.skeptic.scores.novelty_vs_codebase}/5 | **${b.novelty_vs_codebase}/5** |
| Simplicity / Zero-Dep Fit | ${scored.pitch.scores.simplicity_fit}/5 | ${scored.skeptic.scores.simplicity_fit}/5 | **${b.simplicity_fit}/5** |
| Alignment with 7 Pillars | ${scored.pitch.scores.pillar_alignment}/5 | ${scored.skeptic.scores.pillar_alignment}/5 | **${b.pillar_alignment}/5** |
| Evidence Strength | ${scored.pitch.scores.evidence_strength}/5 | ${scored.skeptic.scores.evidence_strength}/5 | **${b.evidence_strength}/5** |
| **Total** | | | **${scored.totalScore}/25** |

## 3. Architecture & Design
${scored.pitch.design}
${subtractiveSection}
${renderFixLadderSection(ladder.contract)}

### Target Files & Seams
${targetPaths.map((f) => `- \`${f}\``).join("\n") || "- TBD during implementation"}

## 4. Acceptance Criteria
${(scored.pitch.acceptance_criteria ?? []).map((c) => `- [ ] ${c}`).join("\n") || "- [ ] Passes all existing and new tests"}

## 5. Verification & Test Plan
${(scored.pitch.test_plan ?? []).map((t) => `- ${t}`).join("\n") || "- Add unit tests under `tests/` and pass `bun run check:all && bun run secrets:check`"}

## 6. Documentation Updates
${(scored.pitch.doc_updates ?? []).map((d) => `- ${d}`).join("\n") || "- Update `docs/guides/developer-customization.md` and `README.md`"}
`;
  // The fields were looked at above. Here only what they make together: our own words can be somebody's name
  if (detectPrivateNoteLeaks(content, extra?.privateNotes ?? [], ["folder", "quote"]).length > 0) throw new Error(PRIVATE_LEAK_REFUSAL);
  fs.writeFileSync(full, content, "utf8");
  return relPath;
}

const PRIVATE_LEAK_REFUSAL = `Not written: it repeats a note in ${PRIVATE_INBOX}/, and it would become public.`;

/** The arena rejects such an idea, so this never happens. If it does all the same, nothing gets out. */
function assertNothingPrivate(value: unknown, notes: readonly PrivateNote[] = []): void {
  if (detectPrivateNoteLeaksIn(value, notes).length > 0) throw new Error(PRIVATE_LEAK_REFUSAL);
}

/** `title: "..."` in the header of an inbox brief, or its first heading. */
const briefTitle = (content: string): string | undefined => (/^title:\s*"?(.+?)"?\s*$/m.exec(content) ?? /^#\s+(.+)$/m.exec(content))?.[1];

/** Looks up each driver's model once. A driver passed in as an object (tests) never triggers a lookup. */
/** The model of each driver, said aloud before anything is paid. */
export async function pickModels(
  settings: EvolveSettings,
  drivers: Array<{ id: FactoryDriverId; lookUp: boolean }>,
  onEvent?: (msg: string) => void,
): Promise<Map<FactoryDriverId, EvolveModel>> {
  const picked = new Map<FactoryDriverId, EvolveModel>();
  await Promise.all(
    [...new Map(drivers.map((d) => [d.id, d])).values()].map(async ({ id, lookUp }) => {
      const model = await resolveEvolveModel(settings, id, { lookUp });
      picked.set(id, model);
      if (model.warning) onEvent?.(`[EVOLVE] Warning: ${model.warning}`);
      onEvent?.(`[EVOLVE] Model: ${describeEvolveModel(id, model)}`);
    }),
  );
  return picked;
}

const PRIVATE_NOTE_RULES = `- "Private feedback note #<n>" is what a team told us in confidence, and your answer becomes public. Say in general terms of the framework what is wrong. Never quote such a note, never name it, a team, a person, a file or a folder from it as evidence or source, and do not look for the note itself.`;
const LADDER_JSON_FIELDS = `"fix_level": 1|2|3|4|5, "why_higher_levels_cannot_work": { "1": "..." }, "skill_deletion_targets": [ { "path", "target" } ], "zero_additions"?: true`;
const ADVOCATE_LADDER_RULES = `- Fix ladder: prefer what code enforces over text that an agent may forget. Use the lowest number that works:
${describeFixLadder()}
  Set fix_level to it. For every lower number, say in why_higher_levels_cannot_work, by number, concretely why it cannot work; "n/a" is refused.
  Every path in target_paths and files_to_touch counts: text in a skill or a prompt template is level 4 at least, a constitution is level 5.
- Zero-sum skill budget: what adds text to a skill or a prompt template (always at level 4) names in skill_deletion_targets what goes out: the path of a file under skills/ (not skills/upstream/) and the exact text as it is there now, not from its header or a comment. No more lines and no more words may come in than go out. Only change_kind "deprecate" with "zero_additions": true may leave it empty.
- Never target skills/upstream/, skills of data products, or generated files such as .claude/ and .agents/.`;

/**
 * Runs the 3-Role Adversarial AI Arena (Advocate -> Cross-Vendor Skeptic -> Deterministic Rubric Judge).
 */
export async function runAdversarialArena(opts: {
  frameworkRoot: string;
  flow: "external-scout" | "post-run";
  evidenceContext: string;
  advocateDriverId: FactoryDriverId;
  /** Optional multi-Advocate panel (runs all Advocates in parallel before handing the pool to the Skeptic). */
  advocateDriverIds?: FactoryDriverId[];
  skepticDriverId: FactoryDriverId;
  advocateDriver?: WorkerDriver;
  skepticDriver?: WorkerDriver;
  mockHandler?: MockWorkerHandler;
  minScore?: number;
  maxProposals?: number;
  /** Models, effort and time limit. Defaults to `improvements/evolve.yaml`. */
  settings?: EvolveSettings;
  /** Opt-in read-only web search permission; mechanically allowed ONLY for Role 1 Advocate in external-scout flow (IMP-008) */
  allowWebSearch?: boolean;
  /** Opt-in subtractive critique & harness-shedding mode (`evolve scout --critique`, IMP-014) */
  critique?: boolean;
  /** What the run is about, for the UI: the titles of the public briefs. */
  title?: string;
  /** What must not appear in anything this writes. */
  privateNotes?: readonly PrivateNote[];
  /** `--max-cost` */
  maxCostUsd?: number;
  onEvent?: (msg: string) => void;
}): Promise<{
  scored: ScoredArenaCandidate[];
  winners: ScoredArenaCandidate[];
  rejected: ScoredArenaCandidate[];
  arenaLogPath: string;
  usage: TokenUsage;
  run: { id: string; title: string; models: string[]; limitUsd?: number };
}> {
  const minScore = opts.minScore ?? 19;
  const maxProposals = opts.maxProposals ?? 2;
  const settings = opts.settings ?? loadEvolveSettings(opts.frameworkRoot);
  const { timeoutMs } = settings;
  const privateNotes = opts.privateNotes ?? [];
  const withoutPrivate = <T>(value: T): T => scrubPrivateNoteLeaks(value, privateNotes);
  const effectiveAllowWebSearch = Boolean(opts.allowWebSearch && opts.flow === "external-scout");
  const inventory = buildCodebaseInventory(opts.frameworkRoot);
  const advocateIds: FactoryDriverId[] =
    opts.advocateDriverIds && opts.advocateDriverIds.length > 0
      ? [...new Set(opts.advocateDriverIds)]
      : [opts.advocateDriverId];
  const advocates: Array<{ id: FactoryDriverId; driver: WorkerDriver }> =
    opts.advocateDriver && advocateIds.length === 1
      ? [{ id: opts.advocateDriver.id, driver: opts.advocateDriver }]
      : advocateIds.map((id) => ({
          id,
          driver: opts.advocateDriver && opts.advocateDriver.id === id ? opts.advocateDriver : createDriver(id, opts.mockHandler),
        }));
  const skeptic = opts.skepticDriver ?? createDriver(opts.skepticDriverId, opts.mockHandler);
  const runId = `arena-${Date.now()}`;
  const perAdvocateCap = advocates.length > 1 ? 3 : 5;
  const models = await pickModels(
    settings,
    [
      ...advocates.map((a) => ({ id: a.id, lookUp: a.driver !== opts.advocateDriver })),
      { id: skeptic.id, lookUp: skeptic !== opts.skepticDriver },
    ],
    opts.onEvent,
  );
  const agentsUsed: Array<{ role: string; driver: FactoryDriverId; model: string; effort: string; usage?: TokenUsage }> = [];
  const callOf = (role: string, id: FactoryDriverId): CallKey => ({ role, stage: `evolve:${opts.flow}`, driver: id, ...models.get(id)! });
  const skepticCall = callOf("evolve_skeptic", skeptic.id);
  const title = withoutPrivate(opts.title ?? (opts.flow === "post-run" ? "Analysis of a Factory run" : "Scout"));
  using paidRun = new PaidRun({
    rootDir: opts.frameworkRoot,
    source: opts.flow === "post-run" ? "self-improve" : "evolve",
    initiative: runId,
    runId,
    title,
    calls: [...advocates.map((a) => callOf("evolve_advocate", a.id)), skepticCall],
    asked: opts.maxCostUsd,
    configuredUsd: settings.maxCostUsd,
    onEvent: opts.onEvent,
  });
  paidRun.enter("advocates");
  opts.onEvent?.(
    `[ARENA] Role 1 (Advocate panel via ${advocates.map((a) => a.id).join(" + ")}): synthesizing concrete improvement candidates in parallel...`,
  );

  const advocateResults = await Promise.all(
    advocates.map(async (adv, index) => {
      const advocateBrief: WorkerBrief = {
        runId,
        role: "evolve_advocate",
        stage: `evolve:${opts.flow}:advocate:${adv.id}`,
        model: models.get(adv.id)!.model,
        modelChosen: true,
        effort: models.get(adv.id)!.effort,
        cwd: opts.frameworkRoot,
        workerPreamblePath: EVOLVE_WORKER_GUIDE,
        pointers: ["improvements/README.md", "improvements/sources.yaml"],
        accessMode: "readonly",
        allowWebSearch: effectiveAllowWebSearch,
        timeoutMs,
        sharesLimitWith: advocates.length - index,
        objective: opts.critique
          ? `You are Role 1 (Subtractive Critique Advocate via ${adv.id}) in SDD Forge's Adversarial Improvement Arena (flow=${opts.flow}, mode=critique).
Audit the current SDD Forge implementation, skills, runtime adapters, and cost model to propose AT MOST ${perAdvocateCap} high-impact **subtractive** improvements ("simplify", "replace", or "deprecate") that shed obsolete scaffolding, simplify over-engineered code, or modernize outdated skills/flags.
STRICT RULES:
- Emit ONLY change_kind in ["simplify", "replace", "deprecate"] (never net-new feature additions).
- You MAY supersede an earlier adopted IMP-XXX spec if concrete evidence proves a simpler/modern replacement is strictly better (set "supersedes": "IMP-XXX").
- NEVER claim something is stale from file age alone; cite concrete file:line, symbol, CLI flag, or capability evidence.
- NEVER duplicate \`upstream sync\` or \`factory garden\` (Data Product hygiene).
- Maintain zero external npm dependencies in framework core and preserve all hard safety invariants (secret scanning, PII hygiene, scope walls, test integrity, trust/NO_UNDO controls, eval coverage).
- Choose verification_profile strictly from ["full", "evolve", "evals", "compiler"] (no arbitrary shell commands).
${ADVOCATE_LADDER_RULES}
${PRIVATE_NOTE_RULES}
- Return ONLY a fenced \`\`\`json\`\`\` block with {"candidates": [ { "title", "slug", "change_kind": "simplify"|"replace"|"deprecate", "supersedes"?, "target_paths": [], "expected_reduction", "preserved_invariants": [], "rollback_path", "verification_profile": "full"|"evolve"|"evals"|"compiler", ${LADDER_JSON_FIELDS}, "scope": "framework", "layer", "problem", "evidence", "sources": [], "design", "files_to_touch": [], "acceptance_criteria": [], "test_plan": [], "doc_updates": [], "scores": { "real_impact": 0-5, "novelty_vs_codebase": 0-5, "simplicity_fit": 0-5, "pillar_alignment": 0-5, "evidence_strength": 0-5 } } ]}.

${inventory}

${opts.evidenceContext}`
          : `You are Role 1 (Advocate via ${adv.id}) in SDD Forge's Adversarial Improvement Arena (flow=${opts.flow}).
Propose AT MOST ${perAdvocateCap} high-impact, genuinely beneficial improvements to SDD Forge.
STRICT RULES:
- Never re-propose capabilities already listed in the Codebase Inventory or adopted/active/rejected lists.
- Maintain zero external npm dependencies in framework core.
- For post-run flow, set scope="product_bug" for one-off Data Product bugs and scope="framework" ONLY for systemic Harness/Loop/Graph framework improvements.
${ADVOCATE_LADDER_RULES}
${PRIVATE_NOTE_RULES}
- Return ONLY a fenced \`\`\`json\`\`\` block with {"candidates": [ { "title", "slug", ${LADDER_JSON_FIELDS}, "scope", "layer", "problem", "evidence", "sources": [], "design", "files_to_touch": [], "acceptance_criteria": [], "test_plan": [], "doc_updates": [], "scores": { "real_impact": 0-5, "novelty_vs_codebase": 0-5, "simplicity_fit": 0-5, "pillar_alignment": 0-5, "evidence_strength": 0-5 } } ]}.

${inventory}

${opts.evidenceContext}`,
      };
      const advRes = await paidRun.agent(adv.driver, [skepticCall]).dispatch(advocateBrief);
      agentsUsed.push({ role: "advocate", driver: adv.id, model: advocateBrief.model, effort: advocateBrief.effort, usage: advRes.usage });
      if (!advRes.ok) {
        opts.onEvent?.(`[ARENA] Advocate (${adv.id}) failed: ${advRes.error ?? advRes.summary}`);
      }
      const advText = advRes.rawOutput ?? advRes.summary;
      const advParsed = extractJsonPayload<{ candidates?: ArenaCandidatePitch[] } | ArenaCandidatePitch[]>(advText);
      const pitched: ArenaCandidatePitch[] = (
        Array.isArray(advParsed)
          ? advParsed
          : Array.isArray(advParsed?.candidates)
            ? advParsed.candidates
            : []
      ).map((c) => ({ ...c, proposed_by: adv.id }));
      if (advRes.ok && pitched.length === 0) {
        opts.onEvent?.(`[ARENA] Advocate (${adv.id}) returned no parseable JSON candidates (preview: ${withoutPrivate(advText.slice(0, 200))})`);
      } else if (pitched.length > 0) {
        opts.onEvent?.(`[ARENA] Advocate (${adv.id}) pitched ${pitched.length} candidate(s).`);
      }
      return pitched;
    }),
  );

  // Merge candidates across all Advocates while ensuring collision-free slugs for Skeptic matching
  const seenSlugs = new Set<string>();
  const candidates: ArenaCandidatePitch[] = [];
  for (const list of advocateResults) {
    for (const pitch of list) {
      const baseSlug = slugify(pitch.slug || pitch.title);
      let finalSlug = baseSlug;
      if (seenSlugs.has(finalSlug)) {
        finalSlug = slugify(`${pitch.proposed_by ?? "adv"}-${baseSlug}`);
      }
      seenSlugs.add(finalSlug);
      candidates.push({ ...pitch, slug: finalSlug });
    }
  }

  let skepticReviews: ArenaSkepticReview[] = [];
  if (candidates.length > 0) {
    opts.onEvent?.(
      `[ARENA] Role 2 (Skeptic via ${skeptic.id}): challenging ${candidates.length} candidate(s) for hype, overlap, complexity & pillar fit...`,
    );
    const skepticBrief: WorkerBrief = {
      runId,
      role: "evolve_skeptic",
      stage: `evolve:${opts.flow}:skeptic`,
      model: models.get(skeptic.id)!.model,
      modelChosen: true,
      effort: models.get(skeptic.id)!.effort,
      cwd: opts.frameworkRoot,
      workerPreamblePath: EVOLVE_WORKER_GUIDE,
      pointers: ["improvements/README.md"],
      accessMode: "readonly",
      allowWebSearch: false,
      timeoutMs,
      objective: `You are Role 2 (Adversarial Skeptic) in SDD Forge's Improvement Arena (flow=${opts.flow}${opts.critique ? ", mode=critique" : ""}).${opts.flow === "post-run" ? "\nDO NOT search the internet; evaluate strictly from the current run telemetry and Codebase Inventory." : ""}
Challenge every candidate ruthlessly against the Codebase Inventory.
Veto (veto=true) any candidate that:
1. Duplicates an existing feature or adopted/rejected spec${opts.critique ? " (unless explicitly superseding it with superior evidence), or merely duplicates `upstream sync` / `factory garden`" : ""} (veto_reason="already_implemented"),
2. Is a one-off Data Product bug rather than a systemic framework gap (veto_reason="product_specific_bug"),
3. Adds disproportionate complexity, weakens safety invariants (secrets, PII, scope walls, NO_UNDO, evals), or adds external npm deps (veto_reason="excessive_complexity" | "violates_pillars"),
4. Lacks concrete evidence, relies on file age alone, or omits preserved_invariants/rollback_path in critique mode (veto_reason="low_evidence"),
5. Sits lower on the fix ladder than it has to (veto_reason="ladder_violation"): a harder level would work, why_higher_levels_cannot_work does not hold, or skill_deletion_targets names text that agents still need.
The fix ladder, hardest first:
${describeFixLadder()}
${PRIVATE_NOTE_RULES}
Return ONLY a fenced \`\`\`json\`\`\` block: {"reviews": [ { "candidate_slug", "veto": boolean, "veto_reason"?, "critique", "scores": { "real_impact": 0-5, "novelty_vs_codebase": 0-5, "simplicity_fit": 0-5, "pillar_alignment": 0-5, "evidence_strength": 0-5 } } ]}.

${inventory}

## Advocate Candidates to Challenge
\`\`\`json
${JSON.stringify(withoutPrivate(candidates), null, 2)}
\`\`\``,
    };

    paidRun.enter("skeptic");
    const skRes = await paidRun
      .agent(skeptic)
      .dispatch(skepticBrief)
      // The pitches are paid for and stay in the log
      .catch((err): WorkerResult => {
        if (err instanceof SpendLimitReached) return { ok: false, summary: "", durationMs: 0, error: err.message };
        throw err;
      });
    agentsUsed.push({ role: "skeptic", driver: skeptic.id, model: skepticBrief.model, effort: skepticBrief.effort, usage: skRes.usage });
    if (!skRes.ok) {
      opts.onEvent?.(`[ARENA] Skeptic (${skeptic.id}) failed: ${skRes.error ?? skRes.summary}`);
    }
    const skText = skRes.rawOutput ?? skRes.summary;
    const skParsed = extractJsonPayload<{ reviews?: ArenaSkepticReview[] } | ArenaSkepticReview[]>(skText);
    skepticReviews = Array.isArray(skParsed)
      ? skParsed
      : Array.isArray(skParsed?.reviews)
        ? skParsed.reviews
        : [];
    if (skRes.ok && skepticReviews.length === 0) {
      opts.onEvent?.(`[ARENA] Skeptic (${skeptic.id}) returned no parseable JSON reviews (preview: ${withoutPrivate(skText.slice(0, 200))})`);
    }
  }

  // Role 3: Deterministic Rubric Judge
  const reviewBySlug = new Map(skepticReviews.map((r) => [slugify(r.candidate_slug), r]));
  const scored: ScoredArenaCandidate[] = candidates.map((pitch) => {
    const slug = slugify(pitch.slug || pitch.title);
    const matchedReview: ArenaSkepticReview = reviewBySlug.get(slug) ?? {
      candidate_slug: slug,
      veto: true,
      veto_reason: "low_evidence",
      critique: "Skeptic did not return a structured review for this candidate; failing closed.",
      scores: {
        real_impact: 0,
        novelty_vs_codebase: 0,
        simplicity_fit: 0,
        pillar_alignment: 0,
        evidence_strength: 0,
      },
    };
    const judged = scoreArenaCandidate(pitch, matchedReview, {
      minScore,
      requireFrameworkScope: true,
      critiqueMode: Boolean(opts.critique),
      frameworkRoot: opts.frameworkRoot,
    });
    const leaks = detectPrivateNoteLeaksIn({ pitch, review: matchedReview }, privateNotes);
    if (leaks.length === 0) return judged;
    // From here on without it: the log, the terminal and the answer of this run are all read by others
    return withoutPrivate({ ...judged, passed: false, rejectReasons: [`private_note_leak: it repeats a private feedback note (${leaks.join(", ")})`, ...judged.rejectReasons] });
  });

  scored.sort((a, b) => b.totalScore - a.totalScore);
  const winners = scored.filter((s) => s.passed).slice(0, maxProposals);
  const rejected = scored.filter((s) => !winners.includes(s));

  const usage = sumTokenUsages(agentsUsed.map((a) => a.usage));

  // Persist Arena audit JSON
  const arenaDir = path.join(opts.frameworkRoot, "improvements/arena-runs");
  fs.mkdirSync(arenaDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const arenaLogRel = `improvements/arena-runs/arena-${opts.flow}-${stamp}-${crypto.randomBytes(2).toString("hex")}.json`;
  fs.writeFileSync(
    path.join(opts.frameworkRoot, arenaLogRel),
    JSON.stringify(
      withoutPrivate({
        runId,
        flow: opts.flow,
        timestamp: new Date().toISOString(),
        advocateDriver: advocates.map((a) => a.id).join("+"),
        advocateDrivers: advocates.map((a) => a.id),
        skepticDriver: skeptic.id,
        title,
        agents: agentsUsed,
        costUsd: usage.costUsd,
        limitUsd: paidRun.chosen?.usd,
        webSearchEnabled: effectiveAllowWebSearch,
        minScore,
        candidatesEvaluated: scored.length,
        winnersCount: winners.length,
        scored,
      }),
      null,
      2,
    ) + "\n",
    "utf8",
  );

  return { scored, winners, rejected, arenaLogPath: arenaLogRel, usage, run: { id: runId, title, models: agentsUsed.map((a) => a.model), limitUsd: paidRun.chosen?.usd } };
}

interface ApplyOptions {
  frameworkRoot: string;
  specId: string;
  driverId?: FactoryDriverId;
  skepticDriverId?: FactoryDriverId;
  driver?: WorkerDriver;
  skepticDriver?: WorkerDriver;
  vcsProvider?: VcsProviderId;
  vcsAdapter?: VcsAdapter;
  verificationCommand?: string[];
  allowGuardrailEdit?: boolean;
  /** Start from the last attempt that did not pass, instead of from the proposal. */
  continueLast?: boolean;
  /** Models, effort and time limit. Defaults to `improvements/evolve.yaml`. */
  settings?: EvolveSettings;
  /** `--max-cost`, for everything that is spent on building this idea. */
  maxCostUsd?: number;
  onEvent?: (msg: string) => void;
}

/** Long enough for most changes, and below the 128 KiB that Linux allows for one command-line argument. */
const MAX_REVIEW_DIFF_CHARS = 60_000;

/**
 * Implements an improvement spec on the idea's own branch: implementer, guardrail check, review by another model,
 * verification command, then a pull request from that branch. Never merges, and never changes the person's checkout.
 * Work that does not pass is kept on `<branch>-attempt-<n>`.
 */
export async function applyImprovementSpec(opts: ApplyOptions): Promise<ApplySpecResult> {
  const fwRoot = path.resolve(opts.frameworkRoot);
  if (!hasCommits(fwRoot)) {
    throw new Error(`Cannot apply ${opts.specId}: ${fwRoot} is not a git repository with an initial commit.`);
  }
  const spec = readImprovementSpec(fwRoot, opts.specId);
  if (!spec) {
    throw new Error(`Improvement spec '${opts.specId}' not found under improvements/ or on an evolve branch.`);
  }
  const { summary } = spec;
  if (summary.status === "implemented" && !opts.continueLast) {
    throw new Error(`${summary.id} is already implemented on '${summary.branch}'. Merge that branch, or add --continue to work on it further.`);
  }
  return withIdeaLock(fwRoot, summary.id, () => implementIdea(fwRoot, spec, opts));
}

/**
 * The checks compare with the commit in the checkout. When that already has an earlier attempt that did not pass, they
 * would not see what the attempt changed.
 */
function refuseBaseWithAttempts(root: string, branch: string, baseSha: string): void {
  const merged = git(["for-each-ref", "--format=%(refname:short)", `--merged=${baseSha}`, `refs/heads/${branch}-attempt-*`], root);
  if (!merged.ok) throw new Error(`Git: ${merged.stderr}`);
  const [attempt] = merged.stdout.split("\n").filter(Boolean);
  if (attempt) throw new Error(`Your checkout already has the work of '${attempt}', so the checks would not see it. Switch to a commit without it, or run apply without --continue.`);
}

function writeFileConfinedAtomic(root: string, relPath: string, content: string, label: string): void {
  const target = resolveConfinedNoSymlink(root, relPath, label);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  resolveConfinedNoSymlink(root, relPath, label);
  const tmp = path.join(path.dirname(target), `.sdd-write-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  try {
    if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Refused symlink at '${relPath}' (${label}).`);
    }
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * The proposal as nobody who implements it has touched it. The files of a new attempt come from committed, accepted work.
 * One that continues starts with what an implementer left, so the proposal is put back there without ever following symlinks.
 */
function approvedProposal(attempt: Attempt, { summary, content }: { summary: ImprovementSpecSummary; content: string }, baseSha: string, onEvent?: (msg: string) => void): string {
  const parentRel = path.posix.dirname(summary.filePath);
  if (parentRel && parentRel !== ".") resolveConfinedNoSymlink(attempt.dir, parentRel, "proposal directory");
  if (attempt.earlierReason === undefined) {
    const file = resolveConfinedNoSymlink(attempt.dir, summary.filePath, "proposal");
    const text = fs.readFileSync(file, "utf8");
    if (!summary.branch && text.trim() !== content.trim()) onEvent?.(`[EVOLVE] Your uncommitted changes of ${summary.filePath} are not included.`);
    return text;
  }
  const committed = summary.branch ? null : git(["show", `${baseSha}:./${summary.filePath}`], attempt.dir);
  const text = committed?.ok ? `${committed.stdout}\n` : content;
  const rawFile = path.join(attempt.dir, summary.filePath);
  if (fs.lstatSync(rawFile, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(rawFile);
  writeFileConfinedAtomic(attempt.dir, summary.filePath, text, "proposal");
  return text;
}

async function implementIdea(
  fwRoot: string,
  { summary, content }: { summary: ImprovementSpecSummary; content: string },
  opts: ApplyOptions,
): Promise<ApplySpecResult> {
  const branch = ideaBranch(summary.id, slugify(summary.slug)); // Not summary.branch: an idea built on this one has its proposal too
  const baseSha = git(["rev-parse", "HEAD"], fwRoot).stdout;
  const baseBranch = git(["branch", "--show-current"], fwRoot).stdout || "main";
  if (opts.continueLast) refuseBaseWithAttempts(fwRoot, branch, baseSha);
  const attempt = startAttempt(fwRoot, branch, baseSha, {
    continueLast: opts.continueLast,
    proposal: { filePath: summary.filePath, content },
    onEvent: opts.onEvent,
  });

  let keepFolder = false;
  const setAside = (reason: string): string | undefined => {
    try {
      return attempt.setAside(reason) ?? undefined;
    } catch (err) {
      keepFolder = true;
      opts.onEvent?.(`[EVOLVE] The unfinished work stays in ${attempt.dir}. ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  };

  const prevDepth = process.env.SDD_SELF_IMPROVE_DEPTH;
  process.env.SDD_SELF_IMPROVE_DEPTH = "1";
  try {
    let res: ApplySpecResult;
    try {
      const approved = approvedProposal(attempt, { summary, content }, baseSha, opts.onEvent);
      res = await implementAndCheck(attempt, { summary, content: approved }, branch, baseSha, opts);
      if (!res.ok) return { ...res, attemptBranch: setAside([res.summary, res.error].filter(Boolean).join("\n\n")) };
      // On this branch the idea is done; for everyone else it is once the branch is merged
      const adoptedRel = path.posix.join("improvements/adopted", path.posix.basename(summary.filePath));
      const proposed = resolveConfinedNoSymlink(attempt.dir, summary.filePath, "proposal");
      const proposedStat = fs.lstatSync(proposed, { throwIfNoEntry: false });
      if (proposedStat?.isFile()) {
        const text = withApprovedHeader(fs.readFileSync(proposed, "utf8"), approved, "adopted");
        writeFileConfinedAtomic(attempt.dir, adoptedRel, text, "adopted proposal");
        fs.rmSync(proposed);
      } else {
        // Still reject a symlink sitting at the destination even if the proposal was already moved
        resolveConfinedNoSymlink(attempt.dir, adoptedRel, "adopted proposal");
      }
      // Revalidate the FINAL staged tree AFTER adoption before committing so nothing can slip in during adoption
      const ladder = parseSpecFixLadderContract(approved);
      const baselineEvalCount = withTempDir((tmp) => countEvalCases(checkoutCommit(attempt.dir, baseSha, ["evals"], tmp)));
      git(["add", "-A", "--intent-to-add"], attempt.dir);
      const postAdoptGuard = checkAntiGuardrailWeakening(attempt.dir, baseSha, { allowGuardrailEdit: opts.allowGuardrailEdit, baselineEvalCount });
      const postAdoptLadder = checkFixLadderDiff(attempt.dir, baseSha, ladder, {
        approvedSpec: { filePath: adoptedRel, content: withApprovedHeader(approved, approved, "adopted") },
      });
      const postViolations = [...postAdoptGuard.violations, ...postAdoptLadder.violations];
      if (postViolations.length > 0) {
        const reason = postViolations.join("; ");
        return {
          ...res,
          ok: false,
          guardrailCheck: { ok: false, violations: postViolations },
          summary: "Blocked by the guardrail and fix ladder checks after adoption",
          error: reason,
          attemptBranch: setAside(reason),
        };
      }
      res.commitSha = attempt.commit(`feat(evolve): implement ${summary.id} (${summary.slug})`) ?? undefined;
      attempt.accept();
    } catch (err) {
      setAside(err instanceof Error ? err.message : String(err));
      throw err;
    }

    const vcsProvider: VcsProviderId = opts.vcsProvider ?? "local-git";
    const done = `Implemented ${summary.id} on branch '${branch}'${res.commitSha ? ` (@${res.commitSha})` : ""}`;
    if (vcsProvider === "disabled") return { ...res, summary: `${done}. Review and merge it.` };
    try {
      const vcs =
        opts.vcsAdapter ??
        createVcsAdapter({
          provider: vcsProvider,
          base_branch: baseBranch,
          branch_prefix: "sdd/",
          auto_merge_on_approve: false,
          prs_dir: ".sdd/prs",
        });
      const pr = vcs.ensureChangePr({
        rootDir: attempt.dir,
        initiativeId: branch.slice("sdd/".length), // The adapter puts the prefix back: the request must come from this branch
        title: `[DRAFT] ${summary.id}: ${summary.title}`,
      });
      if (pr) {
        vcs.postComment({
          rootDir: attempt.dir,
          pr,
          comment: {
            author: "evolve",
            role: "stage_reviewer",
            stage: `evolve:${summary.id}`,
            verdict: "PASS",
            body: `Arena score ${summary.arenaScore}/25. Guardrail check, review and verification passed. A person reviews and merges this.`,
          },
        });
        vcs.commitStage({ rootDir: attempt.dir, pr, stage: "evolve", message: `record ${pr.id}` });
      }
      return { ...res, pr: pr ?? undefined, summary: `${done} and opened ${pr?.id ?? "no pull request"}. Review and merge it.` };
    } catch (err) {
      return {
        ...res,
        ok: false,
        summary: done,
        error: `${done}, but the pull request could not be opened: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  } finally {
    if (prevDepth === undefined) delete process.env.SDD_SELF_IMPROVE_DEPTH;
    else process.env.SDD_SELF_IMPROVE_DEPTH = prevDepth;
    if (!keepFolder) attempt.remove();
  }
}

/** What the implementer is told about the ladder. */
function ladderRules(contract: FixLadderContract | null): string {
  const compile = "- After a change to skills/ or adapters/, run `bun src/cli.ts compile --root <product>` for every folder data-products/<domain>/<name>. Never edit generated files such as .claude/ or .agents/ by hand.";
  const fixed = "- Do not change the header or the fix ladder section of the proposal.";
  if (!contract || contract.fixLevel < 4) {
    const level = contract ? `This is approved for level ${contract.fixLevel} of 5 (${fixLadderLevel(contract.fixLevel).id})` : "This proposal has no fix ladder contract";
    return [`- ${level}: do not add text to skills/**/*.md, adapters/runtimes/, adapters/spec-engines/ or improvements/worker.md, and do not touch a constitution.`, compile, fixed].join("\n");
  }
  return [
    `- This is approved for level ${contract.fixLevel} of 5 (${fixLadderLevel(contract.fixLevel).id}).${contract.fixLevel < 5 ? " Do not touch a constitution." : ""}`,
    "- Zero-sum skill budget: skills and prompt templates may not get more lines or more words than you take out of them. Headers, comments and separators earn nothing.",
    ...contract.skillDeletionTargets.map((t) => `- If you add text to one, delete this from ${t.path}: ${JSON.stringify(t.target)}`),
    compile,
    fixed,
  ].join("\n");
}

/** Implementer, guardrail check, review and verification inside the attempt's folder. Commits nothing. */
async function implementAndCheck(
  attempt: Attempt,
  /** `content` is the approved proposal, which the implementer cannot change. */
  { summary, content }: { summary: ImprovementSpecSummary; content: string },
  branch: string,
  baseSha: string,
  opts: ApplyOptions,
): Promise<ApplySpecResult> {
  let paidRun: PaidRun | undefined;
  const result = (over: Partial<ApplySpecResult>): ApplySpecResult => {
    const usd = paidRun?.runUsd ?? 0;
    if (usd > 0) {
      const outcome = over.ok ? "Built, pull request ready" : `Stopped: ${(over.error ?? over.summary ?? "").replace(/\s+/g, " ").slice(0, 140)}`;
      recordEvolveOutcome(attempt.dir, { run: runId, kind: "build", title: `${summary.id}: ${summary.title}`, models: [...models.values()].map((m) => m.model), result: outcome, usd, limitUsd: paidRun?.chosen?.usd });
    }
    return {
      ok: false,
      specId: summary.id,
      branch,
      guardrailCheck: { ok: true, violations: [] },
      verificationPassed: false,
      reviewerPassed: false,
      summary: "",
      ...over,
    };
  };
  const cwd = attempt.dir;
  const ladder = parseSpecFixLadderContract(content);
  const ladderProblems = ladder.kind === "invalid" ? ladder.reasons : ladder.kind === "contract" ? missingDeletionTargets(cwd, baseSha, ladder.contract) : [];
  if (ladderProblems.length > 0) {
    return result({ guardrailCheck: { ok: false, violations: ladderProblems }, summary: `Refused ${summary.id}: its fix ladder contract is not valid`, error: ladderProblems.join("; ") });
  }
  const implDriver = opts.driver ?? createDriver(opts.driverId ?? "mock");
  const revDriver = opts.skepticDriver ?? createDriver(opts.skepticDriverId ?? implDriver.id);
  const settings = opts.settings ?? loadEvolveSettings(path.resolve(opts.frameworkRoot));
  const { timeoutMs } = settings;
  const models = await pickModels(
    settings,
    [
      { id: implDriver.id, lookUp: !opts.driver },
      { id: revDriver.id, lookUp: !opts.skepticDriver },
    ],
    opts.onEvent,
  );
  const runId = `evolve-apply-${summary.id}-${Date.now()}`;
  const callOf = (role: string, id: FactoryDriverId): CallKey => ({ role, stage: "evolve_apply", driver: id, ...models.get(id)! });
  const reviewCall = callOf("stage_reviewer", revDriver.id);
  using building = new PaidRun({
    rootDir: cwd,
    source: "evolve",
    initiative: summary.id,
    runId,
    title: `Build: ${summary.title}`,
    calls: [callOf("implementer", implDriver.id), reviewCall],
    asked: opts.maxCostUsd,
    configuredUsd: settings.maxCostUsd,
    onEvent: opts.onEvent,
  });
  paidRun = building;
  const verifyCmd =
    opts.verificationCommand ??
    resolveVerificationProfileCommand(summary.verificationProfile) ??
    ["bash", "-lc", "bun run check:all && bun run secrets:check"];
  const verify = () => {
    // These are for the agents. The framework's own test suite fails when it sees another model or the recursion guard
    const env = { ...process.env };
    for (const name of [...Object.values(MODEL_ENV).flat(), "SDD_SELF_IMPROVE_DEPTH"]) delete env[name];
    const proc = runCommand(verifyCmd, { cwd, env });
    return { ok: proc.exitCode === 0, output: `${proc.stdout}\n${proc.stderr}`.trim().slice(-1500) };
  };
  // Of the base commit: an attempt that is continued may have lost some already
  const baselineEvalCount = withTempDir((tmp) => countEvalCases(checkoutCommit(cwd, baseSha, ["evals"], tmp)));
  const checkEdits = (): GuardrailCheckResult => {
    git(["add", "-A", "--intent-to-add"], cwd); // New files show up in the diffs
    const guardrails = checkAntiGuardrailWeakening(cwd, baseSha, { allowGuardrailEdit: opts.allowGuardrailEdit, baselineEvalCount });
    const onLadder = checkFixLadderDiff(cwd, baseSha, ladder, { approvedSpec: { filePath: summary.filePath, content } });
    return { ok: guardrails.ok && onLadder.ok, violations: [...guardrails.violations, ...onLadder.violations] };
  };

  // IMP-014: For subtractive specs (simplify/replace/deprecate), verify untouched baseline BEFORE editing
  if (isSubtractiveChangeKind(summary.changeKind) && !attempt.earlierReason) {
    opts.onEvent?.(`[EVOLVE] Checking that everything passes before ${summary.id} is applied (${verifyCmd.join(" ")})...`);
    const baseline = verify();
    if (!baseline.ok) {
      return result({ summary: `Baseline verification failed before subtractive apply of ${summary.id}`, error: baseline.output });
    }
  }

  opts.onEvent?.(`[EVOLVE] Implementing ${summary.id} for branch '${branch}' via ${implDriver.id}...`);
  building.enter("implement");
  /** Not enough money left for a call is a result like any other: what is there is kept, and can be continued. */
  const orStopped = (err: unknown): WorkerResult => {
    if (err instanceof SpendLimitReached) return { ok: false, summary: "Stopped before its limit", durationMs: 0, error: `${err.message} To go on, add --continue --max-cost <usd>.` };
    throw err;
  };
  const implRes = await building.agent(implDriver, [reviewCall]).dispatch({
    runId,
    role: "implementer",
    stage: `evolve_apply:${summary.id}`,
    model: models.get(implDriver.id)!.model,
    modelChosen: true,
    effort: models.get(implDriver.id)!.effort,
    cwd,
    workerPreamblePath: EVOLVE_WORKER_GUIDE,
    pointers: [summary.filePath],
    accessMode: "edit",
    timeoutMs,
    objective: `Implement SDD Forge improvement spec ${summary.id} (${summary.title}) cleanly with unit tests and documentation updates.
Rules:
- Work only inside the current folder. It is a separate Git worktree; other agents work in other folders of this repository.
- Do not commit, switch branches or push. Leave your changes uncommitted.
- Zero external npm dependencies in framework core.
- Do NOT delete or weaken existing tests, evals, secret scanner rules, or .sdd/constitution.md.
${ladderRules(ladder.kind === "contract" ? ladder.contract : null)}
${attempt.earlierReason ? `- An earlier attempt is already in this folder. Continue from it. It did not pass because:\n${attempt.earlierReason}\n` : ""}- Full Spec:\n\n${content}`,
  }).catch(orStopped);
  if (!implRes.ok) {
    return result({ summary: implRes.summary, error: implRes.error ?? `Implementer failed on ${summary.id}` });
  }
  if (!attempt.earlierReason && !attempt.hasWork()) {
    return result({ summary: `The implementer changed nothing for ${summary.id}`, error: implRes.summary });
  }

  const guardrailCheck = checkEdits();
  if (!guardrailCheck.ok) {
    return result({ guardrailCheck, summary: "Blocked by the guardrail and fix ladder checks", error: guardrailCheck.violations.join("; ") });
  }

  opts.onEvent?.(`[EVOLVE] Running cross-vendor review of ${summary.id} via ${revDriver.id}...`);
  // Exclude only proposal/audit/inbox buckets so edits to `improvements/worker.md` are ALWAYS visible to the reviewer!
  const reviewExcludes = [
    ":(exclude)improvements/proposals",
    ":(exclude)improvements/adopted",
    ":(exclude)improvements/rejected",
    ":(exclude)improvements/arena-runs",
    ":(exclude)improvements/inbox",
  ];
  const diff = git(["diff", baseSha, "--", ".", ...reviewExcludes], cwd).stdout;
  // Supply the TRUSTED base-commit worker preamble (never the implementer's mutable `improvements/worker.md`!)
  const baseWorkerProc = runCommand(["git", "show", `${baseSha}:./${EVOLVE_WORKER_GUIDE}`], { cwd });
  const basePreambleDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-evolve-rev-preamble-")));
  const basePreamblePath = path.join(basePreambleDir, "worker.md");
  const baseWorkerText = baseWorkerProc.exitCode === 0 ? baseWorkerProc.stdout.toString("utf8") : "";
  fs.writeFileSync(basePreamblePath, baseWorkerText, { encoding: "utf8", mode: 0o444 });
  building.enter("review");
  let revRes: WorkerResult;
  try {
    revRes = await building.agent(revDriver).dispatch({
      runId,
      role: "stage_reviewer",
      stage: `evolve_review:${summary.id}`,
      model: models.get(revDriver.id)!.model,
      modelChosen: true,
      effort: models.get(revDriver.id)!.effort,
      cwd,
      workerPreamblePath: basePreamblePath,
      pointers: [summary.filePath],
      // A read-only Claude has no shell to ask Git with
      inlineContext: [
        ...(baseWorkerText ? [{ label: "Trusted base worker preamble (improvements/worker.md at base)", content: baseWorkerText }] : []),
        { label: "Changed files", content: git(["diff", "--stat=160", baseSha, "--", ".", ...reviewExcludes], cwd).stdout },
        {
          label: diff.length > MAX_REVIEW_DIFF_CHARS ? "Diff (cut off; read the changed files for the rest)" : "Diff",
          content: diff.slice(0, MAX_REVIEW_DIFF_CHARS),
        },
      ],
      accessMode: "readonly",
      expectStructuredVerdict: true,
      timeoutMs,
      objective: `Review the implementation of ${summary.id} (${summary.title}). Verify spec fidelity, zero external deps, test coverage, and zero guardrail weakening.`,
    }).catch(orStopped);
  } finally {
    fs.rmSync(basePreambleDir, { recursive: true, force: true });
  }
  const blockingRevIssues = (revRes.issues ?? []).filter((i) => i.severity === "blocking");
  if (!revRes.ok || blockingRevIssues.length > 0) {
    return result({
      guardrailCheck,
      summary: revRes.summary,
      error: `Cross-vendor reviewer blocked ${summary.id}: ${blockingRevIssues.map((i) => i.description).join("; ") || revRes.error || revRes.summary}`,
    });
  }

  building.enter("verify");
  opts.onEvent?.(`[EVOLVE] Running verification gate: ${verifyCmd.join(" ")}...`);
  const verification = verify();
  if (!verification.ok) {
    return result({ guardrailCheck, reviewerPassed: true, summary: `Verification gate failed for ${summary.id}`, error: verification.output });
  }
  // Reviewer and verification ran programs in this folder, and what is in it now is what gets committed
  const finalCheck = checkEdits();
  if (!finalCheck.ok) {
    return result({ guardrailCheck: finalCheck, reviewerPassed: true, verificationPassed: true, summary: "Blocked by the guardrail and fix ladder checks after the verification", error: finalCheck.violations.join("; ") });
  }
  return result({ ok: true, guardrailCheck: finalCheck, reviewerPassed: true, verificationPassed: true });
}

type ArenaResult = Awaited<ReturnType<typeof runAdversarialArena>>;

function recordArenaOutcome(fwRoot: string, kind: "scout" | "post-run", { run, scored, usage }: ArenaResult, winners: Array<{ id: string }>): void {
  if (usage.costUsd === 0) return;
  const result = winners.length > 0 ? `Proposed ${winners.map((w) => w.id).join(", ")}` : scored.length > 0 ? `Nothing won (${scored.length} idea${scored.length === 1 ? "" : "s"})` : "No ideas";
  recordEvolveOutcome(fwRoot, { run: run.id, kind, title: run.title, models: run.models, result, usd: usage.costUsd, limitUsd: run.limitUsd });
}

/**
 * Runs the arena on a snapshot of the last commit and saves what came out on branches: one per winning idea, with the
 * brief, the arena log and the proposal, or one with the log when nothing won. The person's checkout stays as it is.
 * Without Git there is nothing to isolate with, so the files go straight to `improvements/`.
 */
async function runArenaOnBranches(opts: {
  fwRoot: string;
  flow: "external-scout" | "post-run";
  /** Continue from an earlier run or idea, so the agents see its files. */
  from?: string;
  /** Public ones only: they are committed on the branches. */
  briefs?: Array<{ fileName: string; content: string }>;
  arena: (frameworkRoot: string) => Promise<ArenaResult>;
  skepticDriverId: FactoryDriverId;
  advocateDriverId: FactoryDriverId;
  sourceFingerprints?: string[];
  /** Checked against everything that gets onto a branch, its name and its commits included. */
  privateNotes?: readonly PrivateNote[];
  onEvent?: (msg: string) => void;
}): Promise<{ arena: ArenaResult; winners: EvolutionRunResult["winners"]; runBranch?: string }> {
  const { fwRoot, flow } = opts;
  const taken = listImprovementSpecs(fwRoot).map((s) => s.id);
  const ideas = (arena: ArenaResult) =>
    arena.winners.map((scored) => {
      const id = newImprovementId(taken);
      taken.push(id);
      const slug = slugify(scored.pitch.slug || scored.pitch.title);
      const write = (root: string) =>
        writeImprovementSpecFile(root, id, flow, scored, scored.pitch.proposed_by ?? opts.advocateDriverId, opts.skepticDriverId, {
          sourceFingerprints: opts.sourceFingerprints,
          privateNotes: opts.privateNotes,
        });
      return { id, slug, title: scored.pitch.title, totalScore: scored.totalScore, write };
    });

  if (!hasCommits(fwRoot)) {
    if (opts.from) throw new Error(`--from needs a Git repository.`);
    const arena = await opts.arena(fwRoot);
    return { arena, winners: ideas(arena).map(({ write, ...idea }) => ({ ...idea, specPath: write(fwRoot) })) };
  }

  const from = opts.from ? findEvolveBranch(fwRoot, opts.from) : null;
  if (opts.from && !from) throw new Error(`No evolve branch for '${opts.from}'. See \`evolve list\`.`);
  const left = uncommittedFiles(fwRoot);
  if (left.length > 0) {
    opts.onEvent?.(`[EVOLVE] Agents work from your last commit. Not included: ${left.length} uncommitted file(s), such as ${left[0]}.`);
  }

  const snapshot = openSnapshot(fwRoot, from ?? undefined);
  let keepFolder = false;
  try {
    const arena = await opts.arena(snapshot.dir);
    if (arena.scored.length === 0) return { arena: { ...arena, arenaLogPath: "" }, winners: [] };

    const put = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(snapshot.dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(snapshot.dir, rel), text);
    };
    keepFolder = true; // Until everything is saved: this run has already been paid for
    const log = fs.readFileSync(path.join(snapshot.dir, arena.arenaLogPath), "utf8");
    const winners = ideas(arena).map(({ write, ...idea }) => {
      const branch = ideaBranch(idea.id, idea.slug);
      assertNothingPrivate({ idea, log: JSON.parse(log) as unknown }, opts.privateNotes);
      snapshot.startBranch(branch, snapshot.at);
      put(arena.arenaLogPath, log);
      for (const brief of opts.briefs ?? []) {
        fs.rmSync(path.join(snapshot.dir, "improvements/inbox", brief.fileName), { force: true });
        put(`improvements/inbox/archive/${brief.fileName}`, brief.content);
      }
      const specPath = write(snapshot.dir);
      snapshot.commit(`docs(evolve): propose ${idea.id} (${idea.slug})`);
      return { ...idea, specPath, branch };
    });
    let unsuccessful: string | undefined;
    if (winners.length === 0) {
      unsuccessful = branchForRun(newRunId());
      snapshot.startBranch(unsuccessful, snapshot.at);
      put(arena.arenaLogPath, log);
      for (const brief of opts.briefs ?? []) put(`improvements/inbox/${brief.fileName}`, brief.content);
      snapshot.commit("docs(evolve): arena run without a winner");
    }
    keepFolder = false;
    return { arena, winners, runBranch: unsuccessful };
  } catch (err) {
    if (keepFolder) opts.onEvent?.(`[EVOLVE] The results could not be saved on a branch. They stay in ${snapshot.dir}.`);
    throw err;
  } finally {
    if (!keepFolder) snapshot.remove();
  }
}

/**
 * Flow 1: On-Demand External Innovation Scout & Adversarial AI Arena.
 */
export async function runEvolutionScout(opts: {
  frameworkRoot: string;
  driverId?: FactoryDriverId;
  driverIds?: FactoryDriverId[];
  skepticDriverId?: FactoryDriverId;
  advocateDriver?: WorkerDriver;
  skepticDriver?: WorkerDriver;
  mockHandler?: MockWorkerHandler;
  sourcesPath?: string;
  web?: boolean;
  offline?: boolean;
  /** Opt-in subtractive critique & harness-shedding mode (IMP-014) */
  critique?: boolean;
  minScore?: number;
  maxProposals?: number;
  settings?: EvolveSettings;
  /** Continue from an earlier run or idea (`IMP-7f3a9c2`, a run id or a branch), so the agents see its files. */
  from?: string;
  applyTop?: boolean;
  /** `--max-cost`, for the whole command, `--apply` included. */
  maxCostUsd?: number;
  vcsProvider?: VcsProviderId;
  verificationCommand?: string[];
  onEvent?: (msg: string) => void;
}): Promise<EvolutionRunResult> {
  const fwRoot = findFrameworkRoot(opts.frameworkRoot);
  if (opts.web && opts.offline) {
    throw new Error("Conflicting flags: --web and --offline cannot be combined on `evolve scout`.");
  }
  const advocateDriverIds: FactoryDriverId[] =
    opts.driverIds && opts.driverIds.length > 0
      ? opts.driverIds
      : [opts.advocateDriver?.id ?? opts.driverId ?? "claude-cli"];
  const advocateDriverId = advocateDriverIds[0];
  const skepticDriverId = opts.skepticDriver?.id ?? opts.skepticDriverId ?? advocateDriverId;

  const settings = opts.settings ?? loadEvolveSettings(fwRoot); // The person's own settings, committed or not
  const claims = hasCommits(fwRoot) ? await claimBriefs(fwRoot, listInboxItems(fwRoot).map((i) => `${i.isPrivate ? PRIVATE_BRIEF : ""}${i.filename}`)) : null;
  try {
    for (const [file, reason] of claims?.skipped ?? []) opts.onEvent?.(`[EVOLVE] Skipping ${file.startsWith(PRIVATE_BRIEF) ? "a private note" : `the brief ${file}`}: ${reason}.`);
    return await scoutUnclaimed(fwRoot, { ...opts, settings }, advocateDriverIds, skepticDriverId, claims?.skipped);
  } finally {
    claims?.release();
  }
}

async function scoutUnclaimed(
  fwRoot: string,
  opts: Parameters<typeof runEvolutionScout>[0] & { settings: EvolveSettings },
  advocateDriverIds: FactoryDriverId[],
  skepticDriverId: FactoryDriverId,
  skipBriefs?: ReadonlyMap<string, string>,
): Promise<EvolutionRunResult> {
  const advocateDriverId = advocateDriverIds[0];
  opts.onEvent?.(`[EVOLVE] Gathering curated sources (${opts.sourcesPath ?? "improvements/sources.yaml"}) & improvements/inbox/...`);
  const external = await gatherExternalEvidence(fwRoot, {
    sourcesPath: opts.sourcesPath,
    offline: opts.offline,
    web: opts.web,
    skipBriefs,
    onEvent: opts.onEvent,
  });
  const { notes: privateNotes, used: usedNotes } = external.privateNotes;
  // Without a commit there is no folder of their own for the agents, and in this one they could read the notes
  if (privateNotes.length > 0 && !hasCommits(fwRoot)) throw new Error(`There are notes in ${PRIVATE_INBOX}/, so this needs a Git repository with a commit: only then do the agents work in a folder without them.`);
  const publicItems = external.inboxItems.filter((item) => !item.isPrivate);
  // They are committed as they are, so validate the complete buffer (never a truncated slice) and commit that exact buffer
  const repeating = publicItems.find((item) => detectPrivateNoteLeaks(item.fullContent ?? item.content, privateNotes, ["folder", "quote"]).length > 0);
  if (repeating) throw new Error(`${repeating.file} repeats a note in ${PRIVATE_INBOX}/, and a run would make it public. Describe the problem in your own words there.`);

  const evidenceLines = (root: string) => [
    `## Flow 1 External Evidence`,
    `- Mode: ${opts.critique ? "SUBTRACTIVE CRITIQUE (simplify / replace / deprecate obsolete scaffolding or outdated skills)" : "INNOVATION SCOUT"}`,
    `- Live Web Search Requested: ${external.webSearchRequested ? "YES (search current agentic engineering best practices, poteto/noodle, Anthropic/OpenAI/DeepMind posts)" : "NO (use curated sources & inbox only)"}`,
    ``,
    ...(opts.critique ? [formatCritiqueDossierMarkdown(buildCritiqueDossier(root)), ``] : []),
    `### Inbox Drops (${external.inboxItems.length})`,
    ...external.inboxItems.map((i) => `#### ${i.file}\n${i.content}`),
    ``,
    `### Curated Sources (${external.sourceDigests.length})`,
    ...external.sourceDigests.map((s) => `#### ${s.id} (${s.ref}) — Focus: ${s.focus}\n${s.excerpt}`),
  ];

  const { arena, winners, runBranch } = await runArenaOnBranches({
    fwRoot,
    flow: "external-scout",
    from: opts.from,
    briefs: publicItems.map((item) => ({
      fileName: path.posix.basename(item.file),
      content: item.fullContent ?? item.content,
    })),
    privateNotes,
    advocateDriverId,
    skepticDriverId,
    onEvent: opts.onEvent,
    arena: (frameworkRoot) =>
      runAdversarialArena({
        frameworkRoot,
        flow: "external-scout",
        evidenceContext: evidenceLines(frameworkRoot).join("\n"),
        advocateDriverId,
        advocateDriverIds,
        skepticDriverId,
        advocateDriver: opts.advocateDriver,
        skepticDriver: opts.skepticDriver,
        mockHandler: opts.mockHandler,
        minScore: opts.minScore ?? 19,
        maxProposals: opts.maxProposals ?? 2,
        settings: opts.settings,
        allowWebSearch: Boolean(opts.web),
        critique: Boolean(opts.critique),
        title:
          publicItems.map((i) => briefTitle(i.content) ?? path.posix.basename(i.file)).join("; ") ||
          (usedNotes.length > 0 ? "Private feedback review" : opts.critique ? "Critique of the framework" : "Curated sources"),
        privateNotes,
        maxCostUsd: opts.maxCostUsd,
        onEvent: opts.onEvent,
      }),
  });

  recordArenaOutcome(fwRoot, "scout", arena, winners);
  // As the public ones, which are in the archive on the branch of the idea
  if (winners.length > 0) for (const file of usedNotes) archivePrivateNote(fwRoot, file);

  let draftPr: EvolutionRunResult["draftPr"];
  if (opts.applyTop && winners.length > 0) {
    const top = winners[0];
    const topWinnerPitch = arena.winners[0]?.pitch;
    const protectedCheck = checkProtectedInvariantTouch(pitchPathUnion(topWinnerPitch ?? {}));
    if ((opts.critique || isSubtractiveChangeKind(topWinnerPitch?.change_kind)) && protectedCheck.touchesProtected) {
      const refusalMsg = `Refused automatic scout --apply for subtractive spec ${top.id}: touches protected safety invariant(s) [${protectedCheck.matchedCategories.join(", ")}] on [${protectedCheck.matchedPaths.join(", ")}]. Review ${top.specPath} and run \`bun run evolve apply ${top.id}\` explicitly.`;
      opts.onEvent?.(`[EVOLVE] ${refusalMsg}`);
      draftPr = {
        specId: top.id,
        branch: "",
        verified: false,
        error: refusalMsg,
      };
    } else {
      const applyRes = await applyImprovementSpec({
        frameworkRoot: fwRoot,
        specId: top.id,
        driverId: advocateDriverId,
        skepticDriverId,
        driver: opts.advocateDriver,
        skepticDriver: opts.skepticDriver,
        vcsProvider: opts.vcsProvider,
        verificationCommand: opts.verificationCommand,
        settings: opts.settings,
        ...(opts.maxCostUsd ? { maxCostUsd: Math.max(0.01, opts.maxCostUsd - arena.usage.costUsd) } : {}),
        onEvent: opts.onEvent,
      });
      draftPr = {
        specId: top.id,
        branch: applyRes.branch,
        prId: applyRes.pr?.id,
        prUrl: applyRes.pr?.url,
        verified: applyRes.ok,
        error: applyRes.error,
      };
    }
  }

  return {
    flow: "external-scout",
    advocateDriver: advocateDriverId,
    skepticDriver: skepticDriverId,
    candidatesEvaluated: arena.scored.length,
    winners,
    rejected: arena.rejected.map((r) => ({
      slug: slugify(r.pitch.slug || r.pitch.title),
      title: r.pitch.title,
      totalScore: r.totalScore,
      reasons: r.rejectReasons,
    })),
    arenaLogPath: arena.arenaLogPath || undefined,
    runBranch,
    usage: arena.usage,
    draftPr,
  };
}

/**
 * Flow 2: Post-Run Self-Improvement Loop (NO internet search — analyzes current run telemetry only).
 * Skips healthy runs at $0.00 and enforces a hard anti-recursion guard (`SDD_SELF_IMPROVE_DEPTH=1`).
 */
export async function runPostRunSelfImprove(opts: {
  projectRoot: string;
  frameworkRoot?: string;
  initiativeId?: string;
  runResult?: FactoryRunResult;
  config?: SelfImproveConfig;
  driverId?: FactoryDriverId;
  skepticDriverId?: FactoryDriverId;
  advocateDriver?: WorkerDriver;
  skepticDriver?: WorkerDriver;
  mockHandler?: MockWorkerHandler;
  apply?: boolean;
  settings?: EvolveSettings;
  maxCostUsd?: number;
  vcsProvider?: VcsProviderId;
  verificationCommand?: string[];
  onEvent?: (msg: string) => void;
}): Promise<EvolutionRunResult> {
  const fwRoot = findFrameworkRoot(opts.frameworkRoot ?? opts.projectRoot);
  const project = loadProject(opts.projectRoot, opts.initiativeId ? { initiativeId: opts.initiativeId } : undefined);
  const cfg: SelfImproveConfig = {
    ...(project.config.factory?.self_improve ?? {}),
    ...(opts.config ?? {}),
  };
  const advocateDriverId = opts.advocateDriver?.id ?? opts.driverId ?? cfg.advocate_driver ?? project.config.factory?.driver ?? "mock";
  const skepticDriverId =
    opts.skepticDriver?.id ?? opts.skepticDriverId ?? cfg.skeptic_driver ?? advocateDriverId;

  // Hard anti-recursion guard
  if (process.env.SDD_SELF_IMPROVE_DEPTH === "1") {
    return {
      flow: "post-run",
      skippedReason: "recursion_guard",
      advocateDriver: advocateDriverId,
      skepticDriver: skepticDriverId,
      candidatesEvaluated: 0,
      winners: [],
      rejected: [],
    };
  }

  // $0.00 Deterministic Friction Gate
  const friction = evaluateRunFriction(opts.projectRoot, project, opts.runResult, cfg);
  if (!friction.shouldTrigger) {
    opts.onEvent?.(
      `[SELF-IMPROVE] Clean run (status=${friction.status}, fixCycles=${friction.fixCycles}) — skipped post-run Arena ($0.00).`,
    );
    return {
      flow: "post-run",
      skippedReason: "clean_run",
      friction,
      advocateDriver: advocateDriverId,
      skepticDriver: skepticDriverId,
      candidatesEvaluated: 0,
      winners: [],
      rejected: [],
    };
  }

  opts.onEvent?.(
    `[SELF-IMPROVE] Friction detected (${friction.reasons.join("; ")}) — launching post-run AI Arena (no internet search)...`,
  );

  // Assemble run-only telemetry context (NO internet fetch!)
  const retro = buildFactoryRetro(opts.projectRoot, project);
  const openIssues = (project.context.issues ?? []).slice(-12);
  const rejectedApproaches = (project.context.rejected_approaches ?? []).slice(-8);
  const failedSteps = (opts.runResult?.timeline ?? []).filter((t) => t.verdict === "FAIL" || t.verdict === "BLOCKED");
  const telemetryContext = [
    `## Flow 2 Post-Run Telemetry ONLY (DO NOT search the internet)`,
    `- Project: ${project.config.project.id} (${opts.projectRoot})`,
    `- Trigger Reasons: ${friction.reasons.join("; ")}`,
    `- Status: ${friction.status} | Fix Cycles: ${friction.fixCycles} | Sandbox Fallbacks: ${friction.sandboxFallbacks}`,
    `- Blocked Reason: ${opts.runResult?.blockedReason ?? "(none)"}`,
    `- Failed Timeline Steps: ${JSON.stringify(failedSteps.slice(-10), null, 2)}`,
    `- Recurring Hotspots (Factory Retro): ${JSON.stringify((retro.failureHotspots ?? []).slice(0, 6), null, 2)}`,
    `- Recent Issues: ${JSON.stringify(openIssues, null, 2)}`,
    `- Rejected Approaches: ${JSON.stringify(rejectedApproaches, null, 2)}`,
    ``,
    `CRITICAL CLASSIFICATION RULE: Separate one-off Data Product bugs (scope="product_bug") from systemic SDD Forge Harness/Loop/Graph framework improvements (scope="framework"). Only systemic framework improvements may pass.`,
  ].join("\n");

  const { arena, winners, runBranch } = await runArenaOnBranches({
    fwRoot,
    flow: "post-run",
    advocateDriverId,
    skepticDriverId,
    sourceFingerprints: friction.sourceFingerprints,
    onEvent: opts.onEvent,
    arena: (frameworkRoot) =>
      runAdversarialArena({
        frameworkRoot,
        flow: "post-run",
        evidenceContext: telemetryContext,
        advocateDriverId,
        skepticDriverId,
        advocateDriver: opts.advocateDriver,
        skepticDriver: opts.skepticDriver,
        mockHandler: opts.mockHandler,
        minScore: cfg.min_arena_score ?? 19,
        maxProposals: cfg.max_proposals_per_run ?? 2,
        settings: opts.settings ?? loadEvolveSettings(fwRoot),
        title: `Analysis of ${project.config.project.id}, run ${opts.runResult?.runId ?? "last"}`,
        maxCostUsd: opts.maxCostUsd,
        onEvent: opts.onEvent,
      }),
  });

  recordArenaOutcome(fwRoot, "post-run", arena, winners);

  let draftPr: EvolutionRunResult["draftPr"];
  const shouldApply = opts.apply ?? cfg.mode === "draft-pr";
  if (shouldApply && winners.length > 0) {
    const top = winners[0];
    const applyRes = await applyImprovementSpec({
      frameworkRoot: fwRoot,
      specId: top.id,
      driverId: advocateDriverId,
      skepticDriverId,
      driver: opts.advocateDriver,
      skepticDriver: opts.skepticDriver,
      vcsProvider: opts.vcsProvider,
      verificationCommand: opts.verificationCommand,
      settings: opts.settings,
      onEvent: opts.onEvent,
    });
    draftPr = {
      specId: top.id,
      branch: applyRes.branch,
      prId: applyRes.pr?.id,
      prUrl: applyRes.pr?.url,
      verified: applyRes.ok,
      error: applyRes.error,
    };
  }

  return {
    flow: "post-run",
    friction,
    advocateDriver: advocateDriverId,
    skepticDriver: skepticDriverId,
    candidatesEvaluated: arena.scored.length,
    winners,
    rejected: arena.rejected.map((r) => ({
      slug: slugify(r.pitch.slug || r.pitch.title),
      title: r.pitch.title,
      totalScore: r.totalScore,
      reasons: r.rejectReasons,
    })),
    arenaLogPath: arena.arenaLogPath || undefined,
    runBranch,
    usage: arena.usage,
    draftPr,
  };
}
