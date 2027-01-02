import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findFrameworkRoot, listImprovementSpecs } from "../evolve.ts";
import { type EvolveOutcome, readEvolveOutcomes } from "../spend/paid-run.ts";
import { type SpendSummary, summarizeSpend } from "../spend/summary.ts";
import { discoverProjects, listInitiatives, loadProject } from "../loader.ts";
import { commandHint } from "../framework.ts";
import { shareBoardCard } from "../goal/board.ts";
import type { GoalScorecardSummary } from "../goal/scorecard.ts";
import { collectGoalScorecardReadonly, collectWorkspaceGoalsReadonly, type GoalUiProject, type UiGoalSummary } from "../goal/ui-view.ts";
import { isRunOfProject, parseTestRunnerSummary, readRecentToolRunsReadonly, repoRelativeDir, type ToolRunReceipt } from "../run-evidence.ts";
import { redactSensitiveText } from "../redact.ts";
import type { LoadedProject } from "../types.ts";
import { locateGlobalStateDir } from "./concurrency.ts";
import { listBoardEntries } from "./context-board.ts";
import {
  collectWorkspaceQaAndEvidence,
  type UiEvidenceArtifactEntry,
  type UiQaReportSummary,
} from "./evidence-index.ts";
import { readIncidents } from "./incidents.ts";
import { readLiveRuns, type LiveRunSnapshot } from "./live-state.ts";
import { buildWorkspaceInbox, type InboxItem } from "./operations.ts";
import { isInPeriod, type ProblemCount, type ProblemSummary, renderProblemSummary, summarizeProblems, USUAL_DAYS } from "./problem-summary.ts";
import { type ProblemCode, PROBLEMS } from "./problems.ts";
import { buildFactoryRetro, readRunLedger, type EfficiencyWindowMeter } from "./reliability.ts";
import { listSupervisedRuns, type SupervisedRunRecord } from "./run-supervisor.ts";
import { listPullRequests } from "./vcs/index.ts";

export { redactSecrets, redactSensitiveText } from "../redact.ts";

export const UI_CAPS = {
  maxProducts: 50,
  maxInitiativesPerProduct: 30,
  maxTimelineSteps: 200,
  maxRunsHistory: 40,
  maxBoardEntries: 30,
  maxPrs: 25,
  /** Newest rows always kept per product/initiative, so drill-down never goes empty because another product is busier. */
  maxRowsPerScope: 8,
  maxArenaRuns: 15,
  maxSpecs: 40,
  maxIssues: 30,
  maxQuestions: 20,
  maxRecordsPerProblem: 5,
  maxGoalsPerProduct: 20,
  maxToolRuns: 40,
  maxSummaryChars: 400,
  maxLabelChars: 140,
} as const;

/**
 * Keeps the newest `globalMax` rows plus the newest `UI_CAPS.maxRowsPerScope` rows of every scope.
 * Expects rows ordered oldest to newest and preserves that order.
 */
export function capRowsWithScopeFloor<T>(rows: T[], globalMax: number, scopeOf: (row: T) => string): T[] {
  const globalStart = Math.max(0, rows.length - globalMax);
  const keptPerScope = new Map<string, number>();
  const kept: T[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const scope = scopeOf(rows[i]);
    const count = keptPerScope.get(scope) ?? 0;
    if (i < globalStart && count >= UI_CAPS.maxRowsPerScope) continue;
    keptPerScope.set(scope, count + 1);
    kept.push(rows[i]);
  }
  return kept.reverse();
}

export interface UiReplayStep {
  index: number;
  step: number;
  timestamp: string;
  action: string;
  role: string;
  model: string;
  taskId?: string;
  worktree?: string;
  verdict: string;
  durationMs: number;
  tokens: number;
  costUsd: number;
  cumDurationMs: number;
  cumTokens: number;
  cumCostUsd: number;
  timeoutKind?: "silence" | "wall";
  lastActivityAgoMs?: number;
  summary: string;
}

export interface UiRunTimeline {
  projectId: string;
  projectRelPath: string;
  initiativeId: string;
  runId: string;
  updatedAt: string;
  totalDurationMs: number;
  totalTokens: number;
  totalCostUsd: number;
  steps: UiReplayStep[];
  truncatedSteps: number;
}

export interface UiRunHistoryEntry {
  projectId: string;
  timestamp: string;
  runId: string;
  initiativeId: string;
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

export interface UiPrSummary {
  projectId: string;
  id: string;
  initiativeId: string;
  branch: string;
  baseBranch: string;
  status: string;
  provider: string;
  undoTier?: string;
  attestationVerdict?: string;
  attestationHeadSha?: string;
  commentCount: number;
}

export interface UiBoardGistSummary {
  projectId: string;
  scope: string;
  id: string;
  type: string;
  anchor?: string;
  author: string;
  count: number;
  body: string;
  evidence?: string;
  createdAt: string;
}

export interface UiSlotSummary {
  pool: string;
  owner: string;
  runId?: string;
  pid: number;
  acquiredAt: string;
}

export interface UiGovernanceItem {
  projectId: string;
  projectRelPath: string;
  initiativeId: string;
  stage: string;
  status: string;
  gates: Array<{ id: string; status: string; approverCount: number; invalidatedReason?: string }>;
  openQuestions: Array<{ id: string; topic: string; question: string }>;
  openIssues: Array<{ id: string; axis: string; severity: string; description: string }>;
  approvalPackages: Array<{ gateId: string; relPath: string }>;
  retroSummary: {
    runsAnalyzed: number;
    totalCostUsd: number;
    selfRecoveryRate: number;
    reReadSharePct: number;
    timeoutBreakdown: { silence: number; wall: number; other: number };
    windowMeter?: EfficiencyWindowMeter;
    offloadCandidates?: string[];
  };
}

export interface UiArenaSummary {
  runFile: string;
  timestamp: string;
  flow: string;
  advocateDriver: string;
  skepticDriver: string;
  candidatesEvaluated: number;
  winnersCount: number;
}

export interface UiSpecSummary {
  id: string;
  title: string;
  bucket: "proposals" | "adopted" | "rejected";
  layer: string;
  arenaScore: number;
}

/** The Spend tab. */
export interface UiSpend {
  running: Array<{
    runId: string;
    kind: "factory" | "evolve";
    projectId: string;
    initiativeId: string;
    title: string;
    phase: string;
    startedAt: string;
    agents: number;
    /** Finished calls and what the running ones have used so far. */
    spentUsd: number;
    limitUsd?: number;
    likelyTotalUsd?: number;
  }>;
  summary: SpendSummary;
  evolve: EvolveOutcome[];
}

/** The Problems tab, by project. */
export interface UiProblems {
  projectId: string;
  /** Prints the same summary in a terminal. */
  command: string;
  summary?: ProblemSummary & { problems: Array<ProblemCount & { about: string }> };
  /** What a person may pass on, as the command prints it. */
  text?: string;
  /** What exactly happened. Can name files, tables and people, so it never gets into an exported file. */
  records?: Partial<Record<ProblemCode, { total: number; latest: Array<{ at: string; runId: string; initiativeId: string; stage?: string; text: string }> }>>;
}

/** A run of tests or checks, from `tool-runs.jsonl`. */
export interface UiToolRunReceipt extends Omit<ToolRunReceipt, "pid"> {
  /** "" when it ran in no project of this workspace, like the tests of the framework. */
  projectId: string;
}

export interface FactoryUiSnapshot {
  schemaVersion: "1.0.0";
  mode: "readonly" | "control";
  generatedAt: string;
  hash: string;
  workspaceName: string;
  caps: typeof UI_CAPS;
  privacyNotice: string;
  overview: {
    products: number;
    initiatives: number;
    activeRuns: number;
    activeWorkers: number;
    staleRuns: number;
    pendingGates: number;
    blockedCount: number;
    totalTokens: number;
    totalCostUsd: number;
    ledgerTokens: number;
    ledgerCostUsd: number;
    ledgerRuns: number;
    estimatedRunSharePct: number;
  };
  inbox: Array<{
    projectId: string;
    projectRelPath: string;
    initiativeId: string;
    title: string;
    bucket: "needs_approval" | "blocked" | "healthy";
    stage: string;
    status: string;
    pendingGateId?: string;
    undoTier?: string;
    openQuestions: number;
    blockingIssues: number;
    tasksDone: number;
    tasksTotal: number;
    latestTokens: number;
    latestCostUsd: number;
    ledgerTokens: number;
    ledgerCostUsd: number;
    ledgerRuns: number;
    estimatedRunSharePct: number;
    recommendedCommand: string;
    summary: string;
  }>;
  activeRuns: LiveRunSnapshot[];
  activeSlots: UiSlotSummary[];
  supervisedRuns: SupervisedRunRecord[];
  timelines: UiRunTimeline[];
  runHistory: UiRunHistoryEntry[];
  prs: UiPrSummary[];
  boardGists: UiBoardGistSummary[];
  governance: UiGovernanceItem[];
  qaReports: UiQaReportSummary[];
  evidence: UiEvidenceArtifactEntry[];
  evolution: {
    arenaRuns: UiArenaSummary[];
    specs: UiSpecSummary[];
  };
  spend: UiSpend;
  problems: UiProblems[];
  /** The one that changed last comes first, and so it is with the runs. */
  goals: UiGoalSummary[];
  /** Of all goals of the projects shown, in numbers. */
  goalScorecard: GoalScorecardSummary;
  toolRuns: UiToolRunReceipt[];
}

function readTimelineFile(
  filePath: string,
  projectId: string,
  projectRelPath: string,
  fallbackInitiativeId: string,
): UiRunTimeline | null {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      runId?: string;
      initiativeId?: string | null;
      updated_at?: string;
      timeline?: Array<{
        timestamp?: string;
        step?: number;
        action?: string;
        role?: string;
        model?: string;
        taskId?: string;
        worktree?: string;
        verdict?: string;
        durationMs?: number;
        usage?: { totalTokens?: number; costUsd?: number };
        timeoutKind?: "silence" | "wall";
        lastActivityAgoMs?: number;
        summary?: string;
      }>;
    };
    const entries = Array.isArray(raw.timeline) ? raw.timeline : [];
    const capped = entries.slice(-UI_CAPS.maxTimelineSteps);
    let cumDurationMs = 0;
    let cumTokens = 0;
    let cumCostUsd = 0;
    const steps: UiReplayStep[] = capped.map((e, i) => {
      const dur = typeof e.durationMs === "number" && Number.isFinite(e.durationMs) ? e.durationMs : 0;
      const tok = typeof e.usage?.totalTokens === "number" && Number.isFinite(e.usage.totalTokens) ? e.usage.totalTokens : 0;
      const cost = typeof e.usage?.costUsd === "number" && Number.isFinite(e.usage.costUsd) ? e.usage.costUsd : 0;
      cumDurationMs += dur;
      cumTokens += tok;
      cumCostUsd = Math.round((cumCostUsd + cost) * 10_000) / 10_000;
      return {
        index: i,
        step: typeof e.step === "number" ? e.step : i + 1,
        timestamp: String(e.timestamp ?? ""),
        action: redactSensitiveText(e.action ?? "STEP", UI_CAPS.maxLabelChars),
        role: redactSensitiveText(e.role ?? "worker", 80),
        model: redactSensitiveText(e.model ?? "unknown", 80),
        ...(e.taskId ? { taskId: redactSensitiveText(e.taskId, 60) } : {}),
        ...(e.worktree ? { worktree: redactSensitiveText(e.worktree, 100) } : {}),
        verdict: redactSensitiveText(e.verdict ?? "UNKNOWN", 24),
        durationMs: dur,
        tokens: tok,
        costUsd: Math.round(cost * 10_000) / 10_000,
        cumDurationMs,
        cumTokens,
        cumCostUsd,
        ...(e.timeoutKind === "silence" || e.timeoutKind === "wall" ? { timeoutKind: e.timeoutKind } : {}),
        ...(typeof e.lastActivityAgoMs === "number" ? { lastActivityAgoMs: e.lastActivityAgoMs } : {}),
        summary: redactSensitiveText(e.summary ?? "", UI_CAPS.maxSummaryChars),
      };
    });
    return {
      projectId,
      projectRelPath,
      initiativeId: redactSensitiveText(raw.initiativeId || fallbackInitiativeId, 80),
      runId: redactSensitiveText(raw.runId || path.basename(filePath, ".json"), 100),
      updatedAt: String(raw.updated_at ?? ""),
      totalDurationMs: cumDurationMs,
      totalTokens: cumTokens,
      totalCostUsd: cumCostUsd,
      steps,
      truncatedSteps: Math.max(0, entries.length - capped.length),
    };
  } catch {
    return null;
  }
}

function readRunHistoryTsv(projectRoot: string, projectId: string): UiRunHistoryEntry[] {
  // Uncapped on purpose: all-time spend totals need every row. The emitted payload is capped in buildFactoryUiSnapshot.
  return readRunLedger(projectRoot).map((e) => ({
    projectId,
    timestamp: redactSensitiveText(e.timestamp, 40),
    runId: redactSensitiveText(e.runId, 100),
    initiativeId: redactSensitiveText(e.initiative, 80),
    status: redactSensitiveText(e.status, 40),
    driver: redactSensitiveText(e.driver, 40),
    rung: redactSensitiveText(e.rung, 30),
    steps: e.steps,
    fixCycles: e.fixCycles,
    tokens: e.tokens,
    costUsd: Math.round(e.costUsd * 10_000) / 10_000,
    usageSource: e.usageSource,
    note: redactSensitiveText(e.note, UI_CAPS.maxSummaryChars),
  }));
}

function readGlobalSlotLeases(): UiSlotSummary[] {
  const slotsRoot = path.join(locateGlobalStateDir(), "slots");
  if (!fs.existsSync(slotsRoot)) return [];
  const out: UiSlotSummary[] = [];
  try {
    for (const pool of fs.readdirSync(slotsRoot).sort()) {
      const poolDir = path.join(slotsRoot, pool);
      if (!fs.statSync(poolDir).isDirectory()) continue;
      for (const file of fs.readdirSync(poolDir).filter((f) => f.endsWith(".json")).sort()) {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(poolDir, file), "utf8")) as {
            owner?: string;
            runId?: string;
            pid?: number;
            acquiredAt?: string;
          };
          if (typeof parsed.pid !== "number") continue;
          out.push({
            pool: redactSensitiveText(pool, 60),
            owner: redactSensitiveText(parsed.owner ?? "worker", 100),
            ...(parsed.runId ? { runId: redactSensitiveText(parsed.runId, 100) } : {}),
            pid: parsed.pid,
            acquiredAt: String(parsed.acquiredAt ?? ""),
          });
        } catch {
          // Ignore transient slot lease
        }
      }
    }
  } catch {
    // Ignore unreadable global state dir
  }
  return out.slice(0, 64);
}

/** The runs of all state folders of the workspace, each once: products of one repository share a folder. */
function readToolRuns(workspaceRoot: string, projects: GoalUiProject[], onlyTheirs: boolean): UiToolRunReceipt[] {
  const found = new Map<string, UiToolRunReceipt>();
  for (const { rootDir, projectId } of [...projects, ...(onlyTheirs ? [] : [{ rootDir: workspaceRoot, projectId: "" }])]) {
    const runs = readRecentToolRunsReadonly(rootDir, { limit: UI_CAPS.maxToolRuns * 5 });
    if (runs.length === 0) continue;
    const folder = repoRelativeDir(rootDir);
    let kept = 0;
    for (const { pid: _pid, ...run } of runs) {
      if (kept >= UI_CAPS.maxToolRuns) break;
      if (found.get(run.receiptId)?.projectId || (projectId && !isRunOfProject(run.cwd, folder))) continue;
      kept++;
      found.set(run.receiptId, {
        ...run, projectId: redactSensitiveText(projectId, 80), kind: redactSensitiveText(run.kind, 80), command: redactSensitiveText(run.command, 240), cwd: redactSensitiveText(run.cwd, 160), goalId: run.goalId && redactSensitiveText(run.goalId, 100),
        summary: redactSensitiveText(run.summary, 300), logPath: run.logPath && redactSensitiveText(run.logPath, 500), outputTail: redactSensitiveText(run.outputTail),
      });
    }
  }
  return [...found.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, UI_CAPS.maxToolRuns);
}

/** What of a goal may be given away: how far it is, but no text about what went wrong, and no address or file. */
const goalForOthers = ({ unreadableReason: _reason, ...goal }: UiGoalSummary): UiGoalSummary => ({
  ...goal,
  problemDetail: null,
  groups: goal.groups.map((g) => ({ ...g, prUrl: null, deliveryProblemDetail: null })),
  outcomes: goal.outcomes.map((o) => ({ ...o, summary: "" })),
  dossier: null,
  board: goal.board.map((card) => ("proof" in card ? shareBoardCard(card) : card)),
});
/** Of the command only the name of a known test runner, because its arguments can name files and people. */
const toolRunForOthers = (run: UiToolRunReceipt): UiToolRunReceipt => ({
  ...run, command: parseTestRunnerSummary(run.command, "").recognizedRunner ? "test runner" : "", cwd: "", summary: "", logPath: null, outputTail: "",
});

export function resolveTargetProducts(workspaceRoot: string): Array<{ rootDir: string; relPath: string }> {
  const discovered = discoverProjects(workspaceRoot);
  if (discovered.length > 0) {
    return discovered.slice(0, UI_CAPS.maxProducts).map((d) => ({
      rootDir: path.resolve(workspaceRoot, d.relPath),
      relPath: d.relPath,
    }));
  }
  if (fs.existsSync(path.join(workspaceRoot, ".sdd/config.yaml"))) {
    return [{ rootDir: workspaceRoot, relPath: "." }];
  }
  return [];
}

/** The Problems tab of one project. Without a summary when its settings cannot be read. */
function readProblems(rootDir: string, project: LoadedProject, days: number, now: number): Pick<UiProblems, "summary" | "text" | "records"> {
  try {
    const summary = summarizeProblems(rootDir, project, { days, now });
    const recent = readIncidents(rootDir).filter((i) => isInPeriod(i.timestamp, days, now));
    return {
      summary: { ...summary, problems: summary.problems.map((p) => ({ ...p, about: PROBLEMS[p.code] })) },
      text: renderProblemSummary(summary),
      records: Object.fromEntries(
        [...Map.groupBy(recent, (i) => i.code)].map(([code, list]) => [
          code,
          {
            total: list.length,
            latest: list
              .toSorted((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
              .slice(0, UI_CAPS.maxRecordsPerProblem)
              .map((i) => ({
                at: new Date(i.timestamp).toISOString(),
                runId: redactSensitiveText(i.run_id, 120),
                initiativeId: redactSensitiveText(i.initiative_id, 80),
                ...(i.stage ? { stage: i.stage } : {}),
                text: redactSensitiveText(i.sample, 200),
              })),
          },
        ]),
      ),
    };
  } catch {
    return {};
  }
}

/**
 * Pure, allowlisted, bounded, redacted read model for `factory ui` and `--export` (IMP-019).
 * Never exposes `.env*`, `process.env`, arbitrary paths, raw worker output, or unbounded markdown.
 * `forOthers`: for a file that may be given away. It leaves out what a person's own sessions cost, and the texts of problems,
 * goals and test runs.
 */
export function buildFactoryUiSnapshot(
  workspaceRoot: string,
  opts?: { projectFilter?: string; initiativeFilter?: string; nowMs?: number; controlEnabled?: boolean; forOthers?: boolean },
): FactoryUiSnapshot {
  const absRoot = path.resolve(workspaceRoot);
  const projectFilter = opts?.projectFilter?.trim().toLowerCase() || "";
  const initiativeFilter = opts?.initiativeFilter?.trim().toLowerCase() || "";

  const rawInbox = buildWorkspaceInbox(absRoot);
  const allRawInboxItems: InboxItem[] = [...rawInbox.actionRequired, ...rawInbox.healthy];
  const taskCountsMap = new Map<string, { title: string; done: number; total: number }>();

  const taskCountsMapTitle = (initiativeId?: string) => [...taskCountsMap].find(([key]) => key.endsWith(`::${initiativeId}`))?.[1].title ?? "";
  const products = resolveTargetProducts(absRoot);
  const activeRuns: LiveRunSnapshot[] = [];
  const seenRunIds = new Set<string>();
  const timelines: UiRunTimeline[] = [];
  const runHistory: UiRunHistoryEntry[] = [];
  const prs: UiPrSummary[] = [];
  const boardGists: UiBoardGistSummary[] = [];
  const governance: UiGovernanceItem[] = [];
  const problems: UiProblems[] = [];
  const goalProjects: GoalUiProject[] = [];

  for (const prod of products) {
    let loaded;
    try {
      loaded = loadProject(prod.rootDir);
    } catch {
      continue;
    }
    const projectId = redactSensitiveText(loaded.config.project.id, 80);
    if (projectFilter && projectId.toLowerCase() !== projectFilter && prod.relPath.toLowerCase() !== projectFilter) {
      continue;
    }

    goalProjects.push({ ...prod, projectId: loaded.config.project.id });

    const { records, ...found } = readProblems(prod.rootDir, loaded, USUAL_DAYS, opts?.nowMs ?? Date.now());
    problems.push({
      projectId,
      command: commandHint(`bun src/cli.ts factory problems${prod.relPath === "." ? "" : ` --root ${redactSensitiveText(prod.relPath, 160)}`}`),
      ...found,
      ...(records && !opts?.forOthers ? { records } : {}),
    });

    // Live in-flight runs (IMP-018)
    for (const lr of readLiveRuns(prod.rootDir, { includeStale: true, nowMs: opts?.nowMs })) {
      if (seenRunIds.has(lr.runId)) continue;
      // Products of one repository share the folder of these files. An `evolve` run belongs to none of them
      if (projectFilter && lr.kind !== "evolve" && lr.projectId !== loaded.config.project.id) continue;
      if (initiativeFilter && (lr.initiativeId ?? "").toLowerCase() !== initiativeFilter) continue;
      seenRunIds.add(lr.runId);
      activeRuns.push(lr);
    }

    // Timelines in .sdd/audit/
    const auditDir = path.join(prod.rootDir, ".sdd/audit");
    if (fs.existsSync(auditDir)) {
      const tFiles = fs
        .readdirSync(auditDir)
        .filter((f) => /^factory-timeline.*\.json$/.test(f))
        .sort();
      for (const tf of tFiles) {
        const initGuess =
          tf === "factory-timeline.json"
            ? loaded.context.initiative.id
            : tf.replace(/^factory-timeline-/, "").replace(/\.json$/, "");
        if (initiativeFilter && initGuess.toLowerCase() !== initiativeFilter) continue;
        const parsed = readTimelineFile(path.join(auditDir, tf), projectId, prod.relPath, initGuess);
        if (parsed) timelines.push(parsed);
      }
    }

    // Historical runs TSV
    for (const h of readRunHistoryTsv(prod.rootDir, projectId)) {
      if (initiativeFilter && h.initiativeId.toLowerCase() !== initiativeFilter) continue;
      runHistory.push(h);
    }

    // Pull requests (metadata only — never raw diff/comment dumps)
    const newestPrs = listPullRequests(prod.rootDir, loaded.config.factory?.vcs?.prs_dir)
      .sort((x, y) => x.id.localeCompare(y.id, "en", { numeric: true }))
      .slice(-UI_CAPS.maxPrs);
    for (const pr of newestPrs) {
      if (initiativeFilter && (pr.initiative_id ?? "").toLowerCase() !== initiativeFilter) continue;
      prs.push({
        projectId,
        id: redactSensitiveText(pr.id, 40),
        initiativeId: redactSensitiveText(pr.initiative_id ?? loaded.context.initiative.id, 80),
        branch: redactSensitiveText(pr.branch, 100),
        baseBranch: redactSensitiveText(pr.base_branch, 60),
        status: redactSensitiveText(pr.status, 30),
        provider: redactSensitiveText(pr.provider, 30),
        ...(pr.verification_attestation?.undo_tier ? { undoTier: pr.verification_attestation.undo_tier } : {}),
        ...(pr.verification_attestation?.verdict ? { attestationVerdict: pr.verification_attestation.verdict } : {}),
        ...(pr.verification_attestation?.head_sha ? { attestationHeadSha: pr.verification_attestation.head_sha.slice(0, 12) } : {}),
        commentCount: Array.isArray(pr.comments) ? pr.comments.length : 0,
      });
    }

    // Governance & DeLM Context Board across default + sharded initiatives
    const inits = listInitiatives(prod.rootDir).slice(0, UI_CAPS.maxInitiativesPerProduct);
    const initTargets = inits.length > 0 ? inits : [{ id: loaded.context.initiative.id, sharded: false }];
    const retro = buildFactoryRetro(prod.rootDir, loaded);

    for (const initMeta of initTargets) {
      if (initiativeFilter && initMeta.id.toLowerCase() !== initiativeFilter) continue;
      let initProj = loaded;
      if (initMeta.sharded) {
        try {
          initProj = loadProject(prod.rootDir, { initiativeId: initMeta.id });
        } catch {
          continue;
        }
      }
      const tasksList = initProj.context.tasks ?? [];
      taskCountsMap.set(`${prod.relPath}::${initMeta.id}`, {
        title: initProj.context.initiative.title || initProj.config.project.name || initProj.config.project.id,
        done: tasksList.filter((t) => t.status === "done").length,
        total: tasksList.length,
      });

      const gates = Object.entries(initProj.context.gates ?? {}).map(([id, g]) => ({
        id: redactSensitiveText(id, 60),
        status: redactSensitiveText(g?.status ?? "pending", 30),
        approverCount: Array.isArray(g?.approvers) ? g.approvers.length : 0,
        ...(g?.invalidated_reason ? { invalidatedReason: redactSensitiveText(g.invalidated_reason, 160) } : {}),
      }));
      const openQuestions = (initProj.context.discovery?.open_questions ?? [])
        .filter((q) => q && q.status !== "resolved" && q.status !== "answered")
        .slice(0, UI_CAPS.maxQuestions)
        .map((q) => ({
          id: redactSensitiveText(q.id, 40),
          topic: redactSensitiveText(q.topic ?? "general", 60),
          question: redactSensitiveText(q.question, 220),
        }));
      const openIssues = (initProj.context.issues ?? [])
        .filter((i) => i && i.status !== "fixed" && i.status !== "waived")
        .slice(0, UI_CAPS.maxIssues)
        .map((i) => ({
          id: redactSensitiveText(i.id, 40),
          axis: redactSensitiveText(i.axis ?? "standards", 30),
          severity: redactSensitiveText(i.severity ?? "warning", 20),
          description: redactSensitiveText(i.description, 220),
        }));
      const approvalPackages: Array<{ gateId: string; relPath: string }> = [];
      if (fs.existsSync(auditDir)) {
        for (const af of fs.readdirSync(auditDir).filter((f) => /^approval-package-.*\.md$/.test(f)).sort()) {
          const gateId = af.replace(/^approval-package-/, "").replace(/\.md$/, "");
          approvalPackages.push({
            gateId: redactSensitiveText(gateId, 60),
            relPath: redactSensitiveText(path.posix.join(prod.relPath === "." ? "" : prod.relPath, ".sdd/audit", af), 200),
          });
        }
      }
      governance.push({
        projectId,
        projectRelPath: prod.relPath,
        initiativeId: redactSensitiveText(initMeta.id, 80),
        stage: redactSensitiveText(initProj.context.stage.current, 40),
        status: redactSensitiveText(initProj.context.stage.status, 40),
        gates,
        openQuestions,
        openIssues,
        approvalPackages,
        retroSummary: {
          runsAnalyzed: retro.runsAnalyzed,
          totalCostUsd: retro.totalCostUsd,
          selfRecoveryRate: retro.selfRecoveryRate,
          reReadSharePct: retro.tokenEfficiency.reReadSharePct,
          timeoutBreakdown: retro.timeoutBreakdown,
          ...(retro.windowMeter
            ? {
                windowMeter: {
                  ...retro.windowMeter,
                  note: redactSensitiveText(retro.windowMeter.note, 260),
                },
              }
            : {}),
          offloadCandidates: retro.recommendations
            .filter((r) => r.startsWith("[Harness/Offload]") || r.startsWith("[Budget]"))
            .slice(0, 4)
            .map((r) => redactSensitiveText(r, 240)),
        },
      });

      // Bounded DeLM Shared Context Board gists (IMP-016)
      for (const entry of listBoardEntries(prod.rootDir, initMeta.id).slice(-UI_CAPS.maxBoardEntries)) {
        boardGists.push({
          projectId,
          scope: redactSensitiveText(initMeta.id, 80),
          id: entry.id,
          type: entry.type,
          ...(entry.anchor ? { anchor: redactSensitiveText(entry.anchor, 100) } : {}),
          author: redactSensitiveText(entry.author, 80),
          count: entry.count,
          body: redactSensitiveText(entry.body, 300),
          ...(entry.evidence ? { evidence: redactSensitiveText(entry.evidence, 180) } : {}),
          createdAt: entry.createdAt,
        });
      }
    }
  }

  // Arena runs & downloadable specs (framework-level, metadata only)
  const fwRoot = findFrameworkRoot(absRoot);
  const arenaRuns: UiArenaSummary[] = [];
  const arenaDir = path.join(fwRoot, "improvements/arena-runs");
  if (fs.existsSync(arenaDir)) {
    for (const f of fs.readdirSync(arenaDir).filter((x) => x.endsWith(".json")).sort().slice(-UI_CAPS.maxArenaRuns)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(arenaDir, f), "utf8")) as {
          timestamp?: string;
          flow?: string;
          advocateDriver?: string;
          skepticDriver?: string;
          candidatesEvaluated?: number;
          winnersCount?: number;
        };
        arenaRuns.push({
          runFile: redactSensitiveText(f, 120),
          timestamp: String(parsed.timestamp ?? ""),
          flow: redactSensitiveText(parsed.flow ?? "external-scout", 40),
          advocateDriver: redactSensitiveText(parsed.advocateDriver ?? "", 80),
          skepticDriver: redactSensitiveText(parsed.skepticDriver ?? "", 60),
          candidatesEvaluated: Number(parsed.candidatesEvaluated) || 0,
          winnersCount: Number(parsed.winnersCount) || 0,
        });
      } catch {
        // Ignore malformed arena log
      }
    }
  }
  const specs: UiSpecSummary[] = listImprovementSpecs(fwRoot)
    .slice(-UI_CAPS.maxSpecs)
    .map((s) => ({
      id: s.id,
      title: redactSensitiveText(s.title, UI_CAPS.maxLabelChars),
      bucket: s.bucket,
      layer: redactSensitiveText(s.layer, 40),
      arenaScore: s.arenaScore,
    }));

  const inbox = allRawInboxItems
    .filter((it) => {
      if (projectFilter && it.projectId.toLowerCase() !== projectFilter && it.projectRelPath.toLowerCase() !== projectFilter) {
        return false;
      }
      if (initiativeFilter && it.initiativeId.toLowerCase() !== initiativeFilter) {
        return false;
      }
      return true;
    })
    .slice(0, UI_CAPS.maxProducts * 4)
    .map((it) => {
      const meta = taskCountsMap.get(`${it.projectRelPath}::${it.initiativeId}`);
      const bucket: "needs_approval" | "blocked" | "healthy" =
        it.urgency === "HEALTHY" ? "healthy" : it.pendingGateId ? "needs_approval" : "blocked";
      const safeProjectId = redactSensitiveText(it.projectId, 80);
      const safeInitId = redactSensitiveText(it.initiativeId, 80);
      const safeRelPath = redactSensitiveText(it.projectRelPath, 160);
      const matchedTimeline = timelines.find(
        (t) =>
          (t.projectRelPath === safeRelPath || t.projectId === safeProjectId) &&
          t.initiativeId === safeInitId,
      );
      const matchedLedgerRuns = runHistory.filter(
        (r) =>
          r.projectId === safeProjectId &&
          r.initiativeId === safeInitId &&
          r.status.toUpperCase() !== "NO_CHANGE" &&
          r.tokens > 0,
      );
      const itemLedgerTokens = matchedLedgerRuns.reduce((sum, r) => sum + r.tokens, 0);
      const itemLedgerCostUsd =
        Math.round(matchedLedgerRuns.reduce((sum, r) => sum + r.costUsd, 0) * 10_000) / 10_000;
      const itemEstCount = matchedLedgerRuns.filter(
        (r) => r.usageSource === "estimated" || r.usageSource === "mixed",
      ).length;
      const itemEstPct =
        matchedLedgerRuns.length > 0 ? Math.round((itemEstCount / matchedLedgerRuns.length) * 1000) / 10 : 0;
      return {
        projectId: safeProjectId,
        projectRelPath: safeRelPath,
        initiativeId: safeInitId,
        title: redactSensitiveText(meta?.title ?? it.projectId, UI_CAPS.maxLabelChars),
        bucket,
        stage: redactSensitiveText(it.stage, 40),
        status: redactSensitiveText(it.stageStatus, 40),
        ...(it.pendingGateId ? { pendingGateId: redactSensitiveText(it.pendingGateId, 60) } : {}),
        ...(it.undoTier ? { undoTier: redactSensitiveText(it.undoTier, 30) } : {}),
        openQuestions: it.openQuestionCount,
        blockingIssues: it.openBlockingIssues,
        tasksDone: meta?.done ?? 0,
        tasksTotal: meta?.total ?? 0,
        latestTokens: matchedTimeline?.totalTokens ?? 0,
        latestCostUsd: matchedTimeline?.totalCostUsd ?? 0,
        ledgerTokens: itemLedgerTokens,
        ledgerCostUsd: itemLedgerCostUsd,
        ledgerRuns: matchedLedgerRuns.length,
        estimatedRunSharePct: itemEstPct,
        recommendedCommand: redactSensitiveText(it.recommendedCommand ?? "", 240),
        summary: redactSensitiveText(it.reason, UI_CAPS.maxSummaryChars),
      };
    });

  const nonStaleRuns = activeRuns.filter((r) => !r.stale);
  const activeWorkersCount = nonStaleRuns.reduce((sum, r) => sum + Object.keys(r.activeWorkers).length, 0);
  const totalTokens = timelines.reduce((sum, t) => sum + t.totalTokens, 0);
  const totalCostUsd = Math.round(timelines.reduce((sum, t) => sum + t.totalCostUsd, 0) * 10_000) / 10_000;
  const activeLedgerRuns = runHistory.filter((r) => r.status.toUpperCase() !== "NO_CHANGE" && r.tokens > 0);
  const ledgerTokens = activeLedgerRuns.reduce((sum, r) => sum + r.tokens, 0);
  const ledgerCostUsd = Math.round(activeLedgerRuns.reduce((sum, r) => sum + r.costUsd, 0) * 10_000) / 10_000;
  const estimatedLedgerRuns = activeLedgerRuns.filter(
    (r) => r.usageSource === "estimated" || r.usageSource === "mixed",
  ).length;
  const estimatedRunSharePct =
    activeLedgerRuns.length > 0 ? Math.round((estimatedLedgerRuns / activeLedgerRuns.length) * 1000) / 10 : 0;

  const summary = summarizeSpend(absRoot, { now: opts?.nowMs, sessions: !opts?.forOthers, sessionsMaxAgeMs: 60_000 });
  const ofFilter = (project: string, initiative: string) => (!projectFilter || project.toLowerCase() === projectFilter) && (!initiativeFilter || initiative.toLowerCase() === initiativeFilter);
  const spend: UiSpend = {
    running: nonStaleRuns.map((r) => ({
      runId: redactSensitiveText(r.runId, 120),
      kind: r.kind ?? "factory",
      projectId: redactSensitiveText(r.projectId, 80),
      initiativeId: redactSensitiveText(r.initiativeId ?? "", 80),
      title: redactSensitiveText(r.title ?? taskCountsMapTitle(r.initiativeId), UI_CAPS.maxLabelChars),
      phase: redactSensitiveText(r.currentStage, 60),
      startedAt: r.startedAt,
      agents: Object.keys(r.activeWorkers).length,
      spentUsd: Math.round(((r.spend?.spentUsd ?? 0) + Object.values(r.activeWorkers).reduce((sum, w) => sum + (w.costUsd ?? 0), 0)) * 100) / 100,
      ...(r.spend?.limitUsd ? { limitUsd: r.spend.limitUsd } : {}),
      ...(r.spend?.likelyTotalUsd ? { likelyTotalUsd: r.spend.likelyTotalUsd } : {}),
    })),
    summary: {
      ...summary,
      work: summary.work.filter((w) => ofFilter(w.project, w.initiative)).slice(0, 12).map((w) => ({ ...w, project: redactSensitiveText(w.project, 80), initiative: redactSensitiveText(w.initiative, 80) })),
      accuracy: { ...summary.accuracy, checked: summary.accuracy.checked.filter((c) => ofFilter(c.project, c.initiative)) },
    },
    evolve: readEvolveOutcomes(absRoot)
      .slice(-15)
      .map((e) => ({ ...e, title: redactSensitiveText(e.title, UI_CAPS.maxLabelChars), result: redactSensitiveText(e.result, 200) })),
  };

  const goals = collectWorkspaceGoalsReadonly(absRoot, { projects: goalProjects, initiativeFilter, nowMs: opts?.nowMs });
  const goalScorecard = collectGoalScorecardReadonly(absRoot, goalProjects, opts?.nowMs ?? Date.now());
  const toolRuns = readToolRuns(absRoot, goalProjects, Boolean(projectFilter));

  const qaAndEvidence = collectWorkspaceQaAndEvidence(absRoot, opts?.projectFilter);
  const supervisedRuns = listSupervisedRuns(absRoot);
  const uiMode: "readonly" | "control" = opts?.controlEnabled ? "control" : "readonly";

  const corePayload = {
    schemaVersion: "1.0.0" as const,
    mode: uiMode,
    workspaceName: redactSensitiveText(path.basename(absRoot), 80),
    caps: UI_CAPS,
    privacyNotice:
      uiMode === "control"
        ? "Interactive local Control Plane (loopback-only, operator --control enabled): secret patterns and raw emails are redacted, gate approvals enforce compare-and-swap SHA checks, and actions are audited to .sdd/audit/ui-actions.jsonl."
        : "Read-only sanitized projection: secret patterns and raw emails are redacted, .env/process.env are excluded, and field/record counts are bounded. Review before sharing exported HTML snapshots externally.",
    overview: {
      products: products.length,
      initiatives: inbox.length,
      activeRuns: nonStaleRuns.length,
      activeWorkers: activeWorkersCount,
      staleRuns: activeRuns.length - nonStaleRuns.length,
      pendingGates: inbox.filter((i) => i.bucket === "needs_approval").length,
      blockedCount: inbox.filter((i) => i.bucket === "blocked").length,
      totalTokens,
      totalCostUsd,
      ledgerTokens,
      ledgerCostUsd,
      ledgerRuns: activeLedgerRuns.length,
      estimatedRunSharePct,
    },
    inbox,
    activeRuns,
    activeSlots: readGlobalSlotLeases(),
    supervisedRuns,
    timelines: timelines.slice(-UI_CAPS.maxProducts),
    runHistory: capRowsWithScopeFloor(
      runHistory.slice().sort((a, b) => (Date.parse(a.timestamp) || 0) - (Date.parse(b.timestamp) || 0)),
      UI_CAPS.maxRunsHistory,
      (r) => `${r.projectId}::${r.initiativeId}`,
    ),
    prs: capRowsWithScopeFloor(prs, UI_CAPS.maxPrs, (p) => `${p.projectId}::${p.initiativeId}`),
    boardGists: capRowsWithScopeFloor(boardGists, UI_CAPS.maxBoardEntries, (g) => `${g.projectId}::${g.scope}`),
    governance: governance.slice(0, UI_CAPS.maxProducts * 2),
    qaReports: qaAndEvidence.qaReports,
    evidence: qaAndEvidence.evidence,
    evolution: {
      arenaRuns,
      specs,
    },
    spend,
    problems,
    goals: opts?.forOthers ? goals.map(goalForOthers) : goals,
    goalScorecard,
    toolRuns: opts?.forOthers ? toolRuns.map(toolRunForOthers) : toolRuns,
  };

  const hash = crypto.createHash("sha256").update(JSON.stringify(corePayload)).digest("hex").slice(0, 24);
  return {
    ...corePayload,
    generatedAt: new Date(opts?.nowMs ?? Date.now()).toISOString(),
    hash,
  };
}
