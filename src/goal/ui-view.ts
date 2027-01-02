import fs from "node:fs";
import path from "node:path";
import { locateGlobalStateDir, locateRepoStateDir } from "../factory/concurrency.ts";
import { redactSensitiveText, resolveTargetProducts, UI_CAPS } from "../factory/ui-model.ts";
import { loadProject } from "../loader.ts";
import type { ToolRunStatus } from "../run-evidence.ts";
import { type BoardCard, boardFactsOf, nextApprovalExpiry, projectGoal, type SharedBoardCard } from "./board.ts";
import { discoverGoalIdsReadonly, type GoalStoreRead, type GoalStoreSnapshot, readGoalStoreSnapshot, resolveGoalDbPathReadonly } from "./readonly-store.ts";
import { approvalTtlOfGoal, buildEscalationDossier, currentGroups, currentProofs } from "./root-cause.ts";
import { buildScorecardOf, type GoalScorecardSummary, presentFrameworkRoot, readProjectGoals, summarizeScorecard } from "./scorecard.ts";
import { loadGoalSpecOnly, resolveGoalDir } from "./spec.ts";
import { sanitizeSegment } from "./store.ts";
import type { EscalationDossier, FailureLayer, OutcomeProofRecord, PreventableAt, RootCauseCategory } from "./types.ts";

/**
 * The goals of a workspace for `sdd factory ui`, from their databases as they are. Like the dossier it takes no lock, changes
 * no database, and makes no folder and no file. A goal whose database cannot be read is shown with the reason, next to the others.
 */

export interface UiGoalGroup {
  groupId: string;
  engine: string;
  initiativeId: string;
  status: string;
  deliveryPhase: string;
  prId: string | null;
  prUrl: string | null;
  prBaseBranch: string | null;
  repairsUsed: number;
  deliveryProblemCode: string | null;
  deliveryProblemDetail: string | null;
}

export interface UiGoalOutcome {
  outcomeId: string;
  verdict: OutcomeProofRecord["verdict"];
  testsExecuted: number;
  testsFailed: number;
  summary: string;
}

export interface UiGoalDossier {
  clusters: Array<{ category: RootCauseCategory; failureLayer: FailureLayer; preventableAt: PreventableAt; confidence: string; count: number; summary: string }>;
  passedOutcomes: string[];
  remainingOutcomes: string[];
  unverifiedGaps: string[];
  nextActions: string[];
  /** The tests and checks that did not pass, and where to read what they printed. */
  toolRuns: Array<{ kind: string; command: string; status: ToolRunStatus; summary: string; logPath: string | null }>;
}

export interface UiGoalSummary {
  projectId: string;
  projectRelPath: string;
  goalId: string;
  title: string;
  /** That of the run, `NOT_STARTED` without one, or `UNREADABLE`. */
  status: string;
  halted: boolean;
  initiativeId: string;
  deliveryMode: string;
  deliveryPhase: string;
  planRevision: number;
  baseBranch: string;
  candidateSha: string | null;
  spentUsd: number;
  limitUsd: number | null;
  repairsUsed: number;
  problemCode: string | null;
  problemDetail: string | null;
  /** "" without a run. */
  updatedAt: string;
  groups: UiGoalGroup[];
  /** Only proofs of the files as they are now. */
  outcomes: UiGoalOutcome[];
  pendingApprovalsCount: number;
  steeringNotesCount: number;
  observerEventsCount: number;
  recordingsCount: number;
  /** Null when the goal is not halted. */
  dossier: UiGoalDossier | null;
  /** Its cards on the goal board: one, or one for each group that is delivered by itself. In an exported file only what may be given away. */
  board: Array<BoardCard | SharedBoardCard>;
  unreadableReason?: string;
}

const GOAL_UI_CAPS = { maxGoals: 200, maxGroups: 40, maxOutcomes: 60, maxClusters: 5, maxListed: 20, maxDetailChars: 600 } as const;

const { maxGroups, maxOutcomes, maxClusters, maxListed, maxDetailChars } = GOAL_UI_CAPS;
const id = (text: string): string => redactSensitiveText(text, 100);
const textOrNull = (text: string | null | undefined, maxLen: number = maxDetailChars): string | null => (text ? redactSensitiveText(text, maxLen) : null);

function describeDossier({ rootCauses, passedOutcomes, remainingOutcomes, unverifiedGaps, nextCommands, toolRuns }: EscalationDossier): UiGoalDossier {
  return {
    clusters: rootCauses.slice(0, maxClusters).map((c) => ({ category: c.category, failureLayer: c.failureLayer, preventableAt: c.preventableAt, confidence: c.confidence, count: c.count, summary: redactSensitiveText(c.sampleSummary, 300) })),
    passedOutcomes: passedOutcomes.slice(0, maxListed),
    remainingOutcomes: remainingOutcomes.slice(0, maxListed),
    unverifiedGaps: unverifiedGaps.slice(0, maxListed),
    nextActions: nextCommands.slice(0, maxListed),
    toolRuns: toolRuns.filter((r) => r.status !== "pass" && r.status !== "running").map(({ kind, command, status, summary, logPath }) => ({ kind, command, status, summary, logPath })),
  };
}

type Identity = Pick<UiGoalSummary, "projectId" | "projectRelPath" | "goalId" | "title">;
const withoutRun = (identity: Identity, status: "NOT_STARTED" | "UNREADABLE", board: BoardCard[]): UiGoalSummary => ({
  ...identity, status, halted: false, initiativeId: "", deliveryMode: "", deliveryPhase: "none", planRevision: 0, baseBranch: "", candidateSha: null, spentUsd: 0, limitUsd: null, repairsUsed: 0, problemCode: null, problemDetail: null,
  updatedAt: "", groups: [], outcomes: [], pendingApprovalsCount: 0, steeringNotesCount: 0, observerEventsCount: 0, recordingsCount: 0, dossier: null, board,
});

function summarize(identity: Identity, snapshot: GoalStoreSnapshot, dossier: EscalationDossier, board: BoardCard[]): UiGoalSummary {
  const { run } = snapshot;
  if (!run || !dossier.run) return withoutRun(identity, "NOT_STARTED", board);
  return {
    ...identity,
    status: run.status,
    halted: dossier.run.halted,
    initiativeId: id(run.initiativeId),
    deliveryMode: dossier.run.deliveryMode,
    deliveryPhase: dossier.run.deliveryPhase,
    planRevision: run.planRevision,
    baseBranch: id(run.baseBranch),
    candidateSha: dossier.run.candidateSha?.slice(0, 8) ?? null,
    spentUsd: dossier.run.spentUsd,
    limitUsd: run.limitUsd,
    repairsUsed: run.repairsUsed,
    problemCode: run.problemCode,
    problemDetail: textOrNull(run.problemDetail),
    updatedAt: run.updatedAt,
    groups: currentGroups(snapshot).slice(0, maxGroups).map((g) => ({
      groupId: id(g.groupId), engine: g.engine, initiativeId: id(g.initiativeId), status: g.status, deliveryPhase: g.deliveryPhase ?? "none", prId: textOrNull(g.prId, 60), prUrl: textOrNull(g.prUrl, 300), prBaseBranch: textOrNull(g.prBaseBranch, 100), repairsUsed: g.repairsUsed,
      deliveryProblemCode: textOrNull(g.deliveryProblemCode, 60), deliveryProblemDetail: textOrNull(g.deliveryProblemDetail),
    })),
    outcomes: currentProofs(snapshot).filter((p) => p.isCurrent).slice(0, maxOutcomes).map(({ proof }) => ({
      outcomeId: id(proof.outcomeId), verdict: proof.verdict, testsExecuted: proof.testsExecuted, testsFailed: proof.testsFailed, summary: redactSensitiveText(proof.summary, 300),
    })),
    // The dossier knows what is approved already
    pendingApprovalsCount: dossier.nextCommands.filter((command) => command.startsWith("sdd goal approve ")).length,
    steeringNotesCount: snapshot.steeringNotes.length,
    observerEventsCount: snapshot.observerEvents.length,
    recordingsCount: snapshot.evidenceRecordings.filter((r) => r.status === "promoted").length,
    dossier: dossier.run.halted ? describeDossier(dossier) : null,
    board,
  };
}

const stampOf = (file: string): string => {
  const st = fs.statSync(file, { throwIfNoEntry: false });
  return st ? `${st.size}:${st.mtimeMs}:${st.ino}` : "-";
};
/** The dashboard asks every second or two, and most goals have ended long ago. By the path of the database. */
const known = new Map<string, { stamp: string; summary: UiGoalSummary; validUntilMs: number; clips: string[]; clipStamp: string }>();
const MAX_KNOWN = 1_000;
/** Merged work leaves the board after some days, so what is known is looked at again now and then. */
const MERGED_WINDOW_MOVES_MS = 3_600_000;

function readGoal(project: { rootDir: string; relPath: string; projectId: string }, goalId: string, dbPath: string, nowMs: number): UiGoalSummary {
  const { rootDir, projectId } = project;
  const folder = resolveGoalDir(rootDir, goalId);
  const files = [dbPath, `${dbPath}-wal`, path.join(folder, "goal.yaml"), path.join(folder, "verification_plan.yaml"), path.join(locateToolRuns(dbPath), "tool-runs.jsonl")];
  const stamp = [project.relPath, projectId, ...files.map(stampOf)].join("|");
  const before = known.get(dbPath);
  // An approval ends without any file changing, and a recording can be deleted without the database knowing
  if (before?.stamp === stamp && nowMs < before.validUntilMs && before.clips.map(stampOf).join("|") === before.clipStamp) return before.summary;

  let title = goalId;
  try {
    title = loadGoalSpecOnly(rootDir, goalId).spec.title || goalId;
  } catch {
    // Its goal.yaml is being edited. The run does not need it any more
  }
  const identity: Identity = { projectId: id(projectId), projectRelPath: redactSensitiveText(project.relPath, 160), goalId: id(goalId), title: redactSensitiveText(title, 140) };
  const now = new Date(nowMs);
  const boardOf = (read: GoalStoreRead): BoardCard[] => projectGoal(boardFactsOf({ rootDir, projectId, goalId, read }), { now }).cards;
  const unreadable = (reason: string): UiGoalSummary => ({ ...withoutRun(identity, "UNREADABLE", boardOf({ ok: false, reason: "unreadable", error: reason })), unreadableReason: redactSensitiveText(reason, 300) });
  try {
    const snapshot: GoalStoreRead = readGoalStoreSnapshot(rootDir, projectId, goalId);
    if (!snapshot.ok) return snapshot.reason === "not_found" ? withoutRun(identity, "NOT_STARTED", boardOf(snapshot)) : unreadable(snapshot.error ?? "unknown error");
    const clips = snapshot.evidenceRecordings.flatMap((r) => (r.status === "promoted" && r.artifactPath ? [r.artifactPath] : []));
    const clipStamp = clips.map(stampOf).join("|"); // Before they are read
    const dossier = buildEscalationDossier({ rootDir, projectId, goalId, snapshot, now });
    const summary = summarize(identity, snapshot, dossier, boardOf(snapshot));
    // What still runs can end without any file changing, when its program is killed
    if (!dossier.toolRuns.some((r) => r.status === "running")) {
      if (known.size >= MAX_KNOWN) known.clear();
      known.set(dbPath, { stamp, summary, clips, clipStamp, validUntilMs: Math.min(nextApprovalExpiry(snapshot, now, approvalTtlOfGoal(rootDir, goalId)), nowMs + MERGED_WINDOW_MOVES_MS) });
    }
    return summary;
  } catch (err) {
    return unreadable(err instanceof Error ? err.message : String(err));
  }
}
/** `<state folder>/goals/<project>/<goal>/state.sqlite` */
const locateToolRuns = (dbPath: string): string => path.resolve(dbPath, "../../../..");

export interface GoalUiProject {
  rootDir: string;
  relPath: string;
  /** As it is in the configuration, because the state folder is named after it. */
  projectId: string;
}

/** All projects of the workspace whose settings can be read. */
function projectsOf(workspaceRoot: string): GoalUiProject[] {
  return resolveTargetProducts(path.resolve(workspaceRoot)).flatMap((product) => {
    try {
      return [{ ...product, projectId: loadProject(product.rootDir).config.project.id }];
    } catch {
      return [];
    }
  });
}

/** The goals of each project, the one that changed last first. `projects` is for a caller who has loaded them already. */
export function collectWorkspaceGoalsReadonly(workspaceRoot: string, opts: { projects?: GoalUiProject[]; initiativeFilter?: string; nowMs?: number } = {}): UiGoalSummary[] {
  const wanted = opts.initiativeFilter?.toLowerCase();
  const all = (opts.projects ?? projectsOf(workspaceRoot)).flatMap((project) =>
    newestGoals(project).flatMap(({ goalId, dbPath }) => {
      const goal = readGoal(project, goalId, dbPath, opts.nowMs ?? Date.now());
      return !wanted || [goal, ...goal.groups].some((of) => of.initiativeId.toLowerCase() === wanted) ? [goal] : [];
    }),
  );
  return all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, GOAL_UI_CAPS.maxGoals);
}

function newestGoals({ rootDir, projectId }: GoalUiProject): Array<{ goalId: string; dbPath: string }> {
  const changedAt = (dbPath: string) => Math.max(0, ...[dbPath, `${dbPath}-wal`].map((file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0));
  const goalIds = discoverGoalIdsReadonly(rootDir);
  if (goalIds.length === 0) return [];
  // Asks git only once where the state folder is
  const folder = path.resolve(resolveGoalDbPathReadonly(rootDir, projectId, goalIds[0]), "../..");
  return goalIds
    .map((goalId) => ({ goalId, dbPath: path.join(folder, sanitizeSegment(goalId), "state.sqlite") }))
    .map((goal) => ({ ...goal, at: changedAt(goal.dbPath) }))
    .sort((a, b) => b.at - a.at)
    .slice(0, UI_CAPS.maxGoalsPerProduct);
}

const SCORECARD_DAYS = 30;
const SCORECARD_FRESH_MS = 600_000;
let lastScorecard: { stamp: string; summary: GoalScorecardSummary } | undefined;

/** The scorecard of all these projects together, in numbers. Made again when a database or the default models changed, and every ten minutes, because its window moves. */
export function collectGoalScorecardReadonly(workspaceRoot: string, projects: GoalUiProject[], nowMs: number): GoalScorecardSummary {
  const databases = projects.flatMap(({ rootDir, projectId }) => {
    const goalIds = discoverGoalIdsReadonly(rootDir);
    if (goalIds.length === 0) return [];
    const folder = path.resolve(resolveGoalDbPathReadonly(rootDir, projectId, goalIds[0]), "../..");
    return goalIds.map((goalId) => path.join(folder, sanitizeSegment(goalId), "state.sqlite"));
  });
  const files = [...databases.flatMap((dbPath) => [dbPath, `${dbPath}-wal`]), ...["latest-models.json", "model-ablation-baseline.json"].map((name) => path.join(locateGlobalStateDir(), name))];
  const stamp = [path.resolve(workspaceRoot), Math.floor(nowMs / SCORECARD_FRESH_MS), ...files.map((file) => `${file}=${stampOf(file)}`)].join("|");
  if (lastScorecard?.stamp === stamp) return lastScorecard.summary;
  const summary = summarizeScorecard(buildScorecardOf(projects.flatMap((p) => readProjectGoals(p.rootDir, p.projectId)), { days: SCORECARD_DAYS, now: new Date(nowMs), frameworkRoot: presentFrameworkRoot(path.resolve(workspaceRoot)) }));
  lastScorecard = { stamp, summary };
  return summary;
}

/** The databases and receipts below these state folders by size and time, so that a change is noticed without reading them. */
export function fingerprintGoalState(stateDirs: Iterable<string>): string {
  const foldersIn = (dir: string): string[] => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name)).sort();
    } catch {
      return [];
    }
  };
  return [...new Set(stateDirs)].flatMap((stateDir) => [
    path.join(stateDir, "tool-runs.jsonl"),
    ...foldersIn(path.join(stateDir, "goals")).flatMap(foldersIn).flatMap((goal) => [path.join(goal, "state.sqlite"), path.join(goal, "state.sqlite-wal")]),
  ]).map((file) => `${file}=${stampOf(file)}`).join("\n");
}

export const stateDirsOf = (workspaceRoot: string): string[] => [...new Set([path.resolve(workspaceRoot), ...resolveTargetProducts(path.resolve(workspaceRoot)).map((p) => p.rootDir)].map(locateRepoStateDir))];
