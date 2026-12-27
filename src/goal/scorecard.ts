import fs from "node:fs";
import path from "node:path";
import { findFrameworkRoot } from "../evolve.ts";
import { addInboxItem } from "../evolve-inbox.ts";
import { atomicWriteFileSync, locateGlobalStateDir } from "../factory/concurrency.ts";
import { RunError } from "../factory/problems.ts";
import { redactSensitiveText } from "../factory/ui-model.ts";
import { isKnownModel, isNewerModel, parseModelId, readCurrentDefaultModels } from "../latest-models.ts";
import { runCommand } from "../run-command.ts";
import { kindOf } from "../spend/meter.ts";
import { discoverGoalIdsReadonly, type GoalStoreRead, type GoalStoreSnapshot, readGoalStoreSnapshot } from "./readonly-store.ts";
import { buildEscalationDossier, currentGroups } from "./root-cause.ts";
import { resolveConfinedNoSymlink } from "./spec.ts";
import { DEFAULT_GROUP_ID } from "./store.ts";
import type { EffectRecord, FailureLayer, GoalDeliveryHistoryRecord, GoalFrictionEventKind, GoalGroupEngine, GoalStatus, PreventableAt, RootCauseCategory } from "./types.ts";

/**
 * What the goals of a project delivered and what that cost, which paid checks and skills do not earn their keep, and what
 * waits for a person. All of it comes from the goals' databases as they are, at no cost: no lock, no upgrade, no folder, no
 * file. Only `queueAblations` and `recordModelBaseline` write, and only somebody who asked for it gets there.
 */

const DAY_MS = 86_400_000;
const round = (n: number): number => Math.round(n * 10_000) / 10_000;
const sum = (values: number[]): number => round(values.reduce((total, n) => total + (Number.isFinite(n) ? n : 0), 0));

/** From `days` ago until now. What has no readable time is outside. */
export function inWindow(days: number, now: Date): (at: string) => boolean {
  const until = now.getTime();
  const from = until - days * DAY_MS;
  return (at) => {
    const time = Date.parse(at);
    return time >= from && time <= until;
  };
}

export interface GoalFacts {
  rootDir: string;
  projectId: string;
  goalId: string;
  read: GoalStoreRead;
}
export type ReadableGoal = GoalFacts & { read: GoalStoreSnapshot };

export const readProjectGoals = (rootDir: string, projectId: string): GoalFacts[] =>
  discoverGoalIdsReadonly(rootDir).map((goalId) => ({ rootDir, projectId, goalId, read: readGoalStoreSnapshot(rootDir, projectId, goalId) }));
export const readableGoals = (goals: GoalFacts[]): ReadableGoal[] => goals.filter((goal): goal is ReadableGoal => goal.read.ok);

/** The framework that `sdd evolve` would improve for somebody in this folder. Null when there is none around it. */
export function presentFrameworkRoot(rootDir: string): string | null {
  const root = findFrameworkRoot(rootDir);
  const has = (rel: string) => fs.existsSync(path.join(root, rel));
  return has("src") && (has("improvements") || has("skills/core")) ? root : null;
}

// --- Which model versions are the defaults ----------------------------------------------------------------------------

export interface ModelBump {
  family: string;
  from: string;
  to: string;
}

/** The models for which somebody last looked at the skills. In the global state folder, because it holds for all projects. */
interface ModelBaseline {
  recordedAt: string;
  models: Record<string, string>;
  /** The newest upgrade that was recorded. Runs from before it say nothing about the models of today. */
  lastBump: { at: string; models: Record<string, string> } | null;
}

const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const isSystemAlias = (dir: string): boolean => {
  if (process.platform !== "darwin" || path.dirname(dir) !== "/") return false;
  const name = dir.slice(1);
  return (name === "tmp" || name === "var" || name === "etc") && fs.readlinkSync(dir) === `private/${name}`;
};

/** Rejects symlinked ancestors and targets before reading or writing `model-ablation-baseline.json`. */
function assertSafeBaselinePath(): string {
  const dir = locateGlobalStateDir();
  const file = path.join(dir, "model-ablation-baseline.json");
  const ancestors: string[] = [];
  for (let cur = dir; ; cur = path.dirname(cur)) {
    ancestors.push(cur);
    if (path.dirname(cur) === cur) break;
  }
  for (const ancestor of ancestors.reverse()) {
    const st = fs.lstatSync(ancestor, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink()) {
      if (isSystemAlias(ancestor)) continue;
      throw new RunError("check-failed", `Refused symlinked ancestor '${ancestor}' for model baseline.`);
    }
    if (!st.isDirectory()) throw new RunError("check-failed", `Expected directory at '${ancestor}' for model baseline.`);
  }
  const target = fs.lstatSync(file, { throwIfNoEntry: false });
  if (target) {
    if (target.isSymbolicLink()) throw new RunError("check-failed", `Refused symlinked model baseline '${file}'.`);
    if (!target.isFile()) throw new RunError("check-failed", `Expected regular file for model baseline '${file}'.`);
  }
  return file;
}

const knownModels = (value: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries((value ?? {}) as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string" && isKnownModel(entry[1]) && parseModelId(entry[1])?.family === entry[0]));

function readBaseline(): ModelBaseline | null {
  try {
    const file = assertSafeBaselinePath();
    const fd = fs.openSync(file, fs.constants.O_RDONLY | NO_FOLLOW);
    let raw: string;
    try {
      if (!fs.fstatSync(fd).isFile()) return null;
      raw = fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    const { recordedAt, models, lastBump } = JSON.parse(raw) as Partial<ModelBaseline>;
    const known = knownModels(models);
    if (Object.keys(known).length === 0) return null;
    return { recordedAt: String(recordedAt), models: known, lastBump: lastBump && Number.isFinite(Date.parse(lastBump.at)) ? { at: new Date(lastBump.at).toISOString(), models: knownModels(lastBump.models) } : null };
  } catch {
    return null; // Nobody recorded one, or it is damaged or symlinked: then nobody can say what changed
  }
}

/** Only upgrades: a lost cache makes a model look older than it is. */
const bumpsSince = (baseline: ModelBaseline | null, models: Record<string, string>): ModelBump[] =>
  Object.entries(baseline?.models ?? {})
    .filter(([family, from]) => models[family] !== undefined && isNewerModel(models[family], from))
    .map(([family, from]) => ({ family, from, to: models[family] }));

/** Remembers the default models of today, so that the next upgrade is noticed. */
export function recordModelBaseline(now: Date = new Date(), models: Record<string, string> = readCurrentDefaultModels()): void {
  const file = assertSafeBaselinePath();
  const before = readBaseline();
  const bumps = bumpsSince(before, models);
  const recordedAt = now.toISOString();
  const baseline: ModelBaseline = {
    recordedAt,
    // Never an older one than was there
    models: { ...models, ...before?.models, ...Object.fromEntries(bumps.map(({ family, to }) => [family, to])) },
    lastBump: bumps.length > 0 ? { at: recordedAt, models: Object.fromEntries(bumps.map(({ family, to }) => [family, to])) } : (before?.lastBump ?? null),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  assertSafeBaselinePath();
  atomicWriteFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`);
}

// --- Deliveries -------------------------------------------------------------------------------------------------------

const ENGINES = ["sdd-full", "direct-fix", "code-node", "poc"] as const satisfies readonly GoalGroupEngine[];
const engineIn = (name: string): GoalGroupEngine | undefined => ENGINES.find((engine) => engine === name);
const isRepairGroup = (groupId: string): boolean => groupId.startsWith("__repair_");
const isRepairStep = (stepId: string): boolean => /^(?:pre_merge_review:)?(?:wave_fix|phase_fix|fix_cycle|verify_fix)(?::|$)/i.test(stepId);
const INTERVENTIONS: ReadonlySet<GoalFrictionEventKind> = new Set(["goal_reopen", "pin_override", "oversize_hit", "plan_edit"]);

/** What a call cost, or what is set aside for it as long as nobody knows. An abandoned one counts in full. */
const costOf = (e: EffectRecord): number => (e.status === "pending" ? e.reservedUsd : e.status === "abandoned" ? e.settledUsd || e.reservedUsd : e.settledUsd);

/** The engine of the group a call was made for, as `GoalStore.spendByEngine` has it. Undefined: planning, and what no group was charged for. */
function engineOf({ groups }: GoalStoreSnapshot, e: EffectRecord): GoalGroupEngine | undefined {
  const ofGroup = groups.filter((g) => g.groupId === e.groupId);
  const group = ofGroup.find((g) => g.planRevision === e.planRevision) ?? ofGroup.toSorted((a, b) => b.planRevision - a.planRevision)[0];
  return group ? engineIn(group.engine) : e.groupId === DEFAULT_GROUP_ID ? "sdd-full" : undefined;
}

interface DeliveredRun {
  goal: ReadableGoal;
  runId: string;
  at: string;
  /** All that the run had cost, also before the window. */
  spentUsd: number;
  engineSpend: Record<string, number>;
  outcomes: string[];
  repairsUsed: number;
  failedAfterMerge: boolean;
  /** The newest model of each family that its calls were made with. Empty when nobody recorded it. */
  models: Record<string, string>;
}

function modelsOf({ run, effects }: GoalStoreSnapshot, runId: string): Record<string, string> {
  const models: Record<string, string> = {};
  if (run?.runId !== runId) return models; // Only the calls of the run in force are in the snapshot
  for (const { metadata } of effects) {
    const { model } = metadata;
    const family = typeof model === "string" && isKnownModel(model) ? parseModelId(model)?.family : undefined;
    if (family && (!models[family] || isNewerModel(String(model), models[family]))) models[family] = String(model);
  }
  return models;
}

/** The newest first. A run that was handed over and delivered later has two rows, and the later one has all that it cost. */
function deliveredRunsOf(goals: ReadableGoal[], isIn: (at: string) => boolean): { runs: DeliveredRun[]; records: number } {
  let records = 0;
  const runs = goals.flatMap((goal) => {
    const rows = goal.read.deliveryHistory.filter((row) => (row.finalStatus === "HANDED_OFF" || row.finalStatus === "DELIVERED") && isIn(row.recordedAt));
    records += rows.length;
    return [...Map.groupBy(rows, (row) => row.runId)].map(([runId, ofRun]): DeliveredRun => {
      const last: GoalDeliveryHistoryRecord = ofRun.at(-1)!;
      return {
        goal, runId, at: last.recordedAt, spentUsd: last.totalSpentUsd, engineSpend: last.engineSpend, outcomes: [...new Set(ofRun.flatMap((row) => row.deliveredOutcomes))],
        repairsUsed: Math.max(...ofRun.map((row) => row.repairsUsed)),
        failedAfterMerge: goal.read.frictionEvents.some((e) => e.eventKind === "post_merge_failure" && e.runId === runId),
        models: modelsOf(goal.read, runId),
      };
    });
  });
  return { runs: runs.sort((a, b) => b.at.localeCompare(a.at)), records };
}

/** Whether a run was made after an upgrade: it was delivered later, or its own calls were made with the new models. */
function isAfterBump(run: DeliveredRun, bump: { at: string | null; models: Record<string, string> }): boolean {
  if (bump.at !== null && run.at >= bump.at) return true;
  const used = Object.entries(run.models).filter(([family]) => bump.models[family] !== undefined);
  return used.length > 0 && used.every(([family, model]) => !isNewerModel(bump.models[family], model));
}

/** How many of the latest deliveries in a row needed no repair and broke nothing, with the models of today. */
function cleanStreakOf(runs: DeliveredRun[], lastFailureAt: string, bump: { at: string | null; models: Record<string, string> } | null): number {
  const models: Record<string, string> = {};
  let streak = 0;
  for (const run of runs) {
    if (run.repairsUsed > 0 || run.failedAfterMerge || run.at <= lastFailureAt || (bump && !isAfterBump(run, bump))) break;
    const entries = Object.entries(run.models);
    // Also without a baseline the calls themselves say when a model changed
    if (entries.some(([family, model]) => models[family] !== undefined && (isNewerModel(models[family], model) || isNewerModel(model, models[family])))) break;
    Object.assign(models, run.models);
    streak++;
  }
  return streak;
}

/** After `n` clean runs in a row the true rate of failures is below `3/n` with 95 % confidence. Without any it can be everything. */
export const upperFailureBound = (cleanStreak: number): number => (cleanStreak > 0 ? Math.min(1, Number((3 / cleanStreak).toFixed(4))) : 1);

// --- What does not earn its keep --------------------------------------------------------------------------------------

export interface LowRoiRole {
  role: string;
  calls: number;
  spendUsd: number;
}
const LOW_ROI = { minUsd: 0.5, minCalls: 3 } as const;

/** Whether a reviewer's call found something, from its own record. Null when the record does not say. */
function foundSomething({ status, metadata }: EffectRecord): boolean | null {
  if (metadata.failureKind === "defect") return true; // It said no
  const { issues } = (metadata.cachedResult ?? {}) as { issues?: unknown };
  if (metadata.cachedResult !== undefined) return Array.isArray(issues) && issues.length > 0;
  return status === "completed" ? null : false;
}

/** Paid checkers that never found anything. Builders and planners are left out: finding defects is not their work. */
function lowRoiRolesOf(goals: ReadableGoal[], isIn: (at: string) => boolean): LowRoiRole[] {
  const roles = new Map<string, LowRoiRole & { caught: boolean }>();
  for (const { read } of goals) {
    const findings = [...read.provisionalFindings, ...read.settledFindings].filter((f) => isIn(f.createdAt));
    for (const e of read.effects) {
      const { role } = e.metadata;
      if (e.effectClass !== "paid_llm" || e.metadata.neverStarted === true || typeof role !== "string" || kindOf(role, "") !== "review" || !isIn(e.updatedAt)) continue;
      const seen = roles.get(role) ?? { role, calls: 0, spendUsd: 0, caught: false };
      seen.calls++;
      seen.spendUsd += costOf(e);
      // Without a record of its own, whatever was found in its group may have been found by it
      seen.caught ||= foundSomething(e) ?? (findings.some((f) => f.runId === e.runId && f.groupId === e.groupId) || (role === "verifier" && read.proofs.some((p) => p.verdict === "FAIL" && isIn(p.verifiedAt))));
      roles.set(role, seen);
    }
  }
  return [...roles.values()]
    .filter((r) => !r.caught && r.calls >= LOW_ROI.minCalls && round(r.spendUsd) >= LOW_ROI.minUsd)
    .map(({ role, calls, spendUsd }) => ({ role, calls, spendUsd: round(spendUsd) }))
    .sort((a, b) => b.spendUsd - a.spendUsd || a.role.localeCompare(b.role));
}

export interface SkillSize {
  skillPath: string;
  bytes: number;
  words: number;
}
const OVERSIZED = { bytes: 12_000, words: 2_000 } as const;
const SKILL_PATH_RE = /^skills\/(?:[\w.-]+\/)+SKILL\.md$/;

/** Every `SKILL.md` of the framework, the heaviest first. Nothing behind a symlink. */
function readSkills(frameworkRoot: string): SkillSize[] {
  const skills: SkillSize[] = [];
  const visit = (folder: string): void => {
    for (const entry of fs.readdirSync(path.join(frameworkRoot, folder), { withFileTypes: true })) {
      const rel = `${folder}/${entry.name}`;
      if (entry.isDirectory()) visit(rel);
      else if (entry.isFile() && SKILL_PATH_RE.test(rel)) {
        const text = fs.readFileSync(path.join(frameworkRoot, rel), "utf8");
        skills.push({ skillPath: rel, bytes: Buffer.byteLength(text), words: text.split(/\s+/).filter(Boolean).length });
      }
    }
  };
  try {
    if (fs.lstatSync(path.join(frameworkRoot, "skills")).isDirectory()) visit("skills");
  } catch {
    // There are none, or not all of them can be read
  }
  return skills.sort((a, b) => b.bytes - a.bytes || a.skillPath.localeCompare(b.skillPath));
}

export interface CodeNodeCandidate {
  pattern: "poc" | "repair";
  rootCauseCategory: RootCauseCategory | "none";
  goals: number;
  occurrences: number;
}

/** What agents are paid for again and again. When it is the same work each time, a command can do it for nothing. */
function codeNodeCandidatesOf(goals: ReadableGoal[], isIn: (at: string) => boolean): CodeNodeCandidate[] {
  const seen = new Map<string, CodeNodeCandidate & { goalKeys: Set<string> }>();
  const add = (goal: ReadableGoal, pattern: CodeNodeCandidate["pattern"], rootCauseCategory: CodeNodeCandidate["rootCauseCategory"], occurrences: number) => {
    const key = `${pattern}:${rootCauseCategory}`;
    const known = seen.get(key) ?? { pattern, rootCauseCategory, goals: 0, occurrences: 0, goalKeys: new Set<string>() };
    known.goalKeys.add(`${goal.rootDir}|${goal.goalId}`);
    known.occurrences += occurrences;
    seen.set(key, known);
  };
  for (const goal of goals) {
    const { effects, frictionEvents, run } = goal.read;
    const groups = currentGroups(goal.read).filter((g) => isIn(g.updatedAt));
    const spikes = groups.filter((g) => g.engine === "poc" && g.status === "completed").length;
    if (spikes > 0) add(goal, "poc", "none", spikes);
    const repairs = new Set([...groups.map((g) => g.groupId), ...effects.filter((e) => isIn(e.updatedAt)).map((e) => e.groupId)].filter(isRepairGroup)).size;
    if (repairs === 0) continue;
    const causes = new Set(frictionEvents.filter((e) => e.runId === run?.runId && e.eventKind === "outcome_failure" && isIn(e.createdAt)).map((e) => e.rootCauseCategory ?? "none"));
    for (const cause of causes.size > 0 ? causes : (["none"] as const)) add(goal, "repair", cause, repairs);
  }
  return [...seen.values()]
    .map(({ goalKeys, ...candidate }) => ({ ...candidate, goals: goalKeys.size }))
    .filter((candidate) => candidate.goals >= 2)
    .sort((a, b) => b.goals - a.goals || b.occurrences - a.occurrences || a.pattern.localeCompare(b.pattern) || a.rootCauseCategory.localeCompare(b.rootCauseCategory));
}

// --- Which skills a better model may not need any more ----------------------------------------------------------------

export interface AblationSuggestion {
  skillPath: string;
  bytes: number;
  command: string;
}
export interface AblationAudit {
  /** `missing`: nobody has recorded the models yet, so no upgrade can be noticed. */
  baseline: "missing" | "current" | "bumped";
  bumps: ModelBump[];
  suggestions: AblationSuggestion[];
}
const MAX_SUGGESTIONS = 5;

/** When each file below `skills/` was last changed, from git. Empty without it: then only the size counts. */
function lastChanges(frameworkRoot: string): Map<string, number> {
  const changed = new Map<string, number>();
  // Inside a Git hook these name the repository of the hook
  const log = runCommand(["git", "log", "--format=@%ct", "--name-only", "--relative", "--", "skills"], { cwd: frameworkRoot, timeout: 10_000, env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
  if (log.exitCode !== 0) return changed;
  let at = 0;
  for (const line of log.stdout.toString().split("\n")) {
    if (line.startsWith("@")) at = Number(line.slice(1));
    else if (line && !changed.has(line)) changed.set(line, at);
  }
  return changed;
}

/** The old and heavy ones first: by its place among the oldest and its place among the heaviest together. */
function suggestAblations(frameworkRoot: string, skills: SkillSize[]): AblationSuggestion[] {
  const changed = lastChanges(frameworkRoot);
  const ageOf = (s: SkillSize) => changed.get(s.skillPath) ?? Number.MAX_SAFE_INTEGER; // Not committed yet, so the newest
  const placeOf = (s: SkillSize) => skills.filter((other) => ageOf(other) < ageOf(s)).length + skills.filter((other) => other.bytes > s.bytes).length;
  return skills
    .map((skill) => ({ skill, place: placeOf(skill) }))
    .sort((a, b) => a.place - b.place || b.skill.bytes - a.skill.bytes || a.skill.skillPath.localeCompare(b.skill.skillPath))
    .slice(0, MAX_SUGGESTIONS)
    .map(({ skill: { skillPath, bytes } }) => ({ skillPath, bytes, command: `sdd evolve ab ${skillPath} --ablate` }));
}

/**
 * Leaves each suggestion in the inbox of `sdd evolve`, once, and then remembers the models. In this order, so that a refused
 * item does not lose the upgrade. Paths, model names and commands are all that gets in there.
 */
export function queueAblations(frameworkRoot: string, { bumps, suggestions }: AblationAudit, now: Date = new Date()): { queued: string[]; alreadyThere: number } {
  resolveConfinedNoSymlink(frameworkRoot, "improvements/inbox", "inbox");
  const results = suggestions.map(({ skillPath, command }) =>
    addInboxItem(frameworkRoot, {
      title: `Ablate ${skillPath}`,
      text: [`- Skill: ${skillPath}`, ...bumps.map(({ from, to }) => `- Model: ${from} -> ${to}`), `- Command: \`${command}\``].join("\n"),
      tags: ["ablation", "model-upgrade"],
    }),
  );
  recordModelBaseline(now);
  return { queued: results.filter((r) => r.created).map((r) => r.item.relPath), alreadyThere: results.filter((r) => !r.created).length };
}

// --- The scorecard ----------------------------------------------------------------------------------------------------

export interface GoalScorecard {
  generatedAt: string;
  days: number;
  goals: number;
  unreadableGoals: number;
  /** Runs that were handed over or delivered in the window. A run that was both counts once. */
  deliveredRuns: number;
  /** Rows of `goal_delivery_history` that this is from. */
  deliveryRecords: number;
  /** Each outcome of a goal once. */
  deliveredOutcomes: number;
  /** All that the delivered runs had cost, also before the window. */
  totalDeliveredSpendUsd: number;
  /** What was spent in the window, whatever came of it. */
  totalWindowSpendUsd: number;
  /** Null when nothing was delivered. */
  costPerDeliveredOutcomeUsd: number | null;
  /** A goal was delivered, or may have been, before deliveries were written down. So the numbers above can be too low. */
  legacyHistoryUnavailable: boolean;
  byEngine: Record<GoalGroupEngine, { spendUsd: number; groupsCompleted: number; deliveredRuns: number }>;
  /** The rest of `totalWindowSpendUsd`: planning, and what no group was charged for. */
  overheadSpendUsd: number;
  abandonedOrRetrySpendUsd: number;
  humanInterventionsTotal: number;
  /** Null when nothing was delivered. */
  humanInterventionsPerDeliveredRun: number | null;
  cleanStreak: number;
  upperFailureBound95: number;
  lowRoiRoles: LowRoiRole[];
  oversizedSkills: SkillSize[];
  codeNodeCandidates: CodeNodeCandidate[];
  ablation: AblationAudit;
}

export interface ScorecardOptions {
  days: number;
  now?: Date;
  /** Null: there is none, so nothing is said about skills. */
  frameworkRoot: string | null;
  /** Suggests ablations although no model changed. */
  forceAblation?: boolean;
}

export function buildScorecardOf(facts: GoalFacts[], { days, now = new Date(), frameworkRoot, forceAblation = false }: ScorecardOptions): GoalScorecard {
  const isIn = inWindow(days, now);
  const goals = readableGoals(facts);
  const { runs, records } = deliveredRunsOf(goals, isIn);
  const byEngine = Object.fromEntries(ENGINES.map((engine) => [engine, { spendUsd: 0, groupsCompleted: 0, deliveredRuns: 0 }])) as GoalScorecard["byEngine"];
  let overheadUsd = 0;
  let retryUsd = 0;
  const spend = (engine: GoalGroupEngine | undefined, usd: number): void => {
    if (!Number.isFinite(usd)) return;
    if (engine) byEngine[engine].spendUsd += usd;
    else overheadUsd += usd;
  };

  let interventions = 0;
  for (const { read } of goals) {
    const { run, effects } = read;
    for (const e of effects.filter((effect) => isIn(effect.updatedAt))) {
      spend(engineOf(read, e), costOf(e));
      if (e.status === "abandoned" || isRepairGroup(e.groupId) || isRepairStep(e.stepId)) retryUsd += costOf(e);
    }
    // Nobody wrote down its calls
    if (run && effects.length === 0 && !runs.some((r) => r.goal.read === read && r.runId === run.runId) && isIn(run.updatedAt)) spend(undefined, run.spentUsd);
    for (const g of currentGroups(read)) {
      const engine = engineIn(g.engine);
      if (engine && g.status === "completed" && !isRepairGroup(g.groupId) && isIn(g.updatedAt)) byEngine[engine].groupsCompleted++;
    }
    interventions += read.steeringNotes.filter((n) => isIn(n.createdAt)).length + read.frictionEvents.filter((e) => INTERVENTIONS.has(e.eventKind) && isIn(e.createdAt)).length;
  }
  for (const { goal: { read }, runId, spentUsd, engineSpend } of runs) {
    const isInForce = read.run?.runId === runId;
    const engines = new Set(Object.keys(engineSpend).map(engineIn));
    // A command costs nothing, so the money does not name it
    if (isInForce) for (const g of currentGroups(read)) if (g.status === "completed" && !isRepairGroup(g.groupId)) engines.add(engineIn(g.engine));
    for (const engine of engines) if (engine) byEngine[engine].deliveredRuns++;
    if (isInForce && read.effects.length > 0) continue;
    // The calls of an earlier run are not in the snapshot, but what it had cost is
    let rest = spentUsd;
    for (const [name, usd] of Object.entries(engineSpend)) {
      const engine = engineIn(name);
      if (!engine || !Number.isFinite(usd)) continue;
      spend(engine, usd);
      rest -= usd;
    }
    spend(undefined, Math.max(0, rest));
  }
  for (const engine of ENGINES) byEngine[engine].spendUsd = round(byEngine[engine].spendUsd);

  const deliveredOutcomes = new Set(runs.flatMap(({ goal, outcomes }) => outcomes.map((id) => JSON.stringify([goal.rootDir, goal.goalId, id])))).size;
  const totalDeliveredSpendUsd = sum(runs.map((r) => r.spentUsd));
  const lastFailureAt = goals.flatMap(({ read }) => read.frictionEvents).filter((e) => e.eventKind === "post_merge_failure" && Date.parse(e.createdAt) <= now.getTime()).map((e) => e.createdAt).sort().at(-1) ?? "";

  const baseline = readBaseline();
  const bumps = bumpsSince(baseline, readCurrentDefaultModels());
  const cleanStreak = cleanStreakOf(runs, lastFailureAt, bumps.length > 0 ? { at: null, models: Object.fromEntries(bumps.map(({ family, to }) => [family, to])) } : (baseline?.lastBump ?? null));
  const skills = frameworkRoot ? readSkills(frameworkRoot) : [];
  return {
    generatedAt: now.toISOString(),
    days,
    goals: facts.length,
    unreadableGoals: facts.filter(({ read }) => !read.ok && read.reason === "unreadable").length,
    deliveredRuns: runs.length,
    deliveryRecords: records,
    deliveredOutcomes,
    totalDeliveredSpendUsd,
    totalWindowSpendUsd: sum([...ENGINES.map((engine) => byEngine[engine].spendUsd), overheadUsd]),
    costPerDeliveredOutcomeUsd: deliveredOutcomes > 0 ? round(totalDeliveredSpendUsd / deliveredOutcomes) : null,
    legacyHistoryUnavailable: goals.some(({ read }) => read.schemaVersion < 9 || ((read.run?.status === "HANDED_OFF" || read.run?.status === "DELIVERED") && read.deliveryHistory.length === 0)),
    byEngine,
    overheadSpendUsd: round(overheadUsd),
    abandonedOrRetrySpendUsd: round(retryUsd),
    humanInterventionsTotal: interventions,
    humanInterventionsPerDeliveredRun: runs.length > 0 ? round(interventions / runs.length) : null,
    cleanStreak,
    upperFailureBound95: upperFailureBound(cleanStreak),
    lowRoiRoles: lowRoiRolesOf(goals, isIn),
    oversizedSkills: skills.filter((s) => s.bytes > OVERSIZED.bytes || s.words > OVERSIZED.words),
    codeNodeCandidates: codeNodeCandidatesOf(goals, isIn),
    ablation: {
      baseline: !baseline ? "missing" : bumps.length > 0 ? "bumped" : "current",
      bumps,
      suggestions: frameworkRoot && (bumps.length > 0 || forceAblation) ? suggestAblations(frameworkRoot, skills) : [],
    },
  };
}

export interface ProjectScorecardOptions extends Omit<ScorecardOptions, "frameworkRoot"> {
  rootDir: string;
  projectId: string;
  /** Found from `rootDir` when left out. */
  frameworkRoot?: string | null;
}
const frameworkOf = ({ rootDir, frameworkRoot }: ProjectScorecardOptions): string | null => (frameworkRoot === undefined ? presentFrameworkRoot(rootDir) : frameworkRoot);

/** The scorecard of all goals of a project. Reads and nothing else. */
export const buildGoalScorecard = (opts: ProjectScorecardOptions): GoalScorecard => buildScorecardOf(readProjectGoals(opts.rootDir, opts.projectId), { ...opts, frameworkRoot: frameworkOf(opts) });

/** What the dashboard has of it: numbers and switches, never text. */
export type GoalScorecardSummary = Pick<
  GoalScorecard,
  "days" | "deliveredRuns" | "deliveredOutcomes" | "costPerDeliveredOutcomeUsd" | "abandonedOrRetrySpendUsd" | "humanInterventionsPerDeliveredRun" | "cleanStreak" | "upperFailureBound95" | "legacyHistoryUnavailable"
> & { lowRoiRolesCount: number; ablationSuggestionsCount: number };

export const summarizeScorecard = (s: GoalScorecard): GoalScorecardSummary => ({
  days: s.days, deliveredRuns: s.deliveredRuns, deliveredOutcomes: s.deliveredOutcomes, costPerDeliveredOutcomeUsd: s.costPerDeliveredOutcomeUsd, abandonedOrRetrySpendUsd: s.abandonedOrRetrySpendUsd,
  humanInterventionsPerDeliveredRun: s.humanInterventionsPerDeliveredRun, cleanStreak: s.cleanStreak, upperFailureBound95: s.upperFailureBound95, legacyHistoryUnavailable: s.legacyHistoryUnavailable,
  lowRoiRolesCount: s.lowRoiRoles.length, ablationSuggestionsCount: s.ablation.suggestions.length,
});

const usd = (n: number | null): string => (n === null ? "unknown" : `$${n.toFixed(2)}`);
const LEGACY_NOTE = "Some goals were run before deliveries were written down. What they delivered is not counted.";

export function renderGoalScorecard(s: GoalScorecard): string {
  const section = (title: string, lines: string[]): string[] => (lines.length > 0 ? ["", title, ...lines.map((line) => `  ${line}`)] : []);
  const { ablation } = s;
  return [
    `Goal scorecard, last ${s.days} day(s), ${s.goals} goal(s)${s.unreadableGoals > 0 ? `, ${s.unreadableGoals} of them unreadable` : ""}`,
    `  cost per delivered outcome: ${s.costPerDeliveredOutcomeUsd === null ? "nothing was delivered" : `${usd(s.costPerDeliveredOutcomeUsd)} (${s.deliveredOutcomes} outcome(s) in ${s.deliveredRuns} run(s) for ${usd(s.totalDeliveredSpendUsd)})`}`,
    `  spent in this time: ${usd(s.totalWindowSpendUsd)}, of it on abandoned calls and repairs: ${usd(s.abandonedOrRetrySpendUsd)}`,
    `  corrections by a person: ${s.humanInterventionsTotal}${s.humanInterventionsPerDeliveredRun === null ? "" : ` (${s.humanInterventionsPerDeliveredRun.toFixed(2)} for each delivered run)`}`,
    `  clean deliveries in a row: ${s.cleanStreak}${s.cleanStreak > 0 ? `, so with 95% confidence at most ${(s.upperFailureBound95 * 100).toFixed(1)}% fail` : ""}`,
    ...(s.legacyHistoryUnavailable ? [`  ${LEGACY_NOTE}`] : []),
    ...section("By engine", [
      ...ENGINES.filter((engine) => Object.values(s.byEngine[engine]).some((n) => n > 0)).map((engine) => `${engine}: ${usd(s.byEngine[engine].spendUsd)}, ${s.byEngine[engine].groupsCompleted} group(s) completed, in ${s.byEngine[engine].deliveredRuns} delivered run(s)`),
      ...(s.overheadSpendUsd > 0 ? [`planning and other: ${usd(s.overheadSpendUsd)}`] : []),
    ]),
    ...section("Paid checkers that found nothing", s.lowRoiRoles.map((r) => `${r.role}: ${usd(r.spendUsd)} in ${r.calls} calls`)),
    ...section("Skills that are too long", s.oversizedSkills.map((k) => `${k.skillPath}: ${k.bytes} bytes, ${k.words} words, paid for in every call that loads it`)),
    ...section("Repeated agent work that a 'code-node' may do for nothing", s.codeNodeCandidates.map((c) => `${c.pattern}${c.rootCauseCategory === "none" ? "" : ` (${c.rootCauseCategory})`}: ${c.occurrences}x in ${c.goals} goals`)),
    ...section("Default models that changed", ablation.bumps.map((b) => `${b.from} -> ${b.to}`)),
    ...section("Skills to try without", ablation.suggestions.map((a) => a.command)),
    ...(ablation.baseline === "missing" ? ["", "No default models are recorded yet. 'sdd goal scorecard --queue-ablations' does that, and then an upgrade is noticed."] : []),
  ].join("\n");
}

// --- The digest of a shift --------------------------------------------------------------------------------------------

export interface DigestDecision {
  goalId: string;
  status: GoalStatus | "UNREADABLE";
  /** False: it is not stuck and only waits for an approval or for somebody to go on. */
  halted: boolean;
  problemCode: string | null;
  /** Of the most important cause. Null when nothing failed. */
  failureLayer: FailureLayer | null;
  preventableAt: PreventableAt | null;
  repairsUsed: number;
  nextCommand: string;
  since: string;
}
export interface DigestPullRequest {
  goalId: string;
  /** Null: the pull request is for the whole goal. */
  groupId: string | null;
  phase: "pr_open" | "retarget_pending";
  prId: string | null;
  prUrl: string | null;
  repairsUsed: number;
  problemCode: string | null;
}
export interface ShiftDigest {
  generatedAt: string;
  days: number;
  /** What is stuck now, however long ago it stopped. */
  decisions: DigestDecision[];
  openPrs: DigestPullRequest[];
  delivered: Pick<GoalScorecard, "deliveredRuns" | "deliveredOutcomes" | "totalDeliveredSpendUsd" | "totalWindowSpendUsd" | "costPerDeliveredOutcomeUsd" | "legacyHistoryUnavailable">;
}

/** What a person who comes back has to look at, the most urgent first. From the databases only: no agent is asked. */
export function buildShiftDigest(opts: ProjectScorecardOptions): ShiftDigest {
  const facts = readProjectGoals(opts.rootDir, opts.projectId);
  const decisions: DigestDecision[] = [];
  const openPrs: DigestPullRequest[] = [];
  for (const { rootDir, projectId, goalId, read } of facts) {
    const dossier = buildEscalationDossier({ rootDir, projectId, goalId, snapshot: read });
    const look = `sdd goal dossier ${goalId}`;
    const none = { problemCode: null, failureLayer: null, preventableAt: null, repairsUsed: 0, since: "" };
    if (dossier.state === "unreadable") decisions.push({ ...none, goalId, status: "UNREADABLE", halted: true, nextCommand: look });
    const { run } = dossier;
    if (!run || !read.ok) continue;
    const halted = run.halted || run.status === "UNKNOWN_EFFECT";
    if (halted || dossier.nextCommands.length > 0) {
      const [cause] = dossier.rootCauses;
      decisions.push({
        goalId, status: run.status, halted, problemCode: run.problemCode, failureLayer: cause?.failureLayer ?? null, preventableAt: cause?.preventableAt ?? null,
        repairsUsed: dossier.priorAttempts, nextCommand: dossier.nextCommands[0] ?? look, since: run.updatedAt,
      });
    }
    if (run.deliveryMode === "mode_a_prs") {
      for (const g of dossier.groups) {
        if (g.deliveryPhase !== "pr_open" && g.deliveryPhase !== "retarget_pending") continue;
        openPrs.push({ goalId, groupId: g.groupId, phase: g.deliveryPhase, prId: g.prId, prUrl: g.prUrl, repairsUsed: g.repairsUsed, problemCode: g.problemCode });
      }
    } else if (run.deliveryPhase === "pr_open") {
      openPrs.push({ goalId, groupId: null, phase: "pr_open", prId: read.run?.prId ? redactSensitiveText(read.run.prId, 60) : null, prUrl: run.prUrl, repairsUsed: run.repairsUsed, problemCode: run.problemCode });
    }
  }
  const needsAttention = (pr: DigestPullRequest): number => Number(pr.problemCode !== null) * 2 + Number(pr.phase === "retarget_pending");
  // Nothing about skills or models is in the digest, so no framework is looked for
  const { deliveredRuns, deliveredOutcomes, totalDeliveredSpendUsd, totalWindowSpendUsd, costPerDeliveredOutcomeUsd, legacyHistoryUnavailable, generatedAt } = buildScorecardOf(facts, { ...opts, frameworkRoot: null });
  return {
    generatedAt,
    days: opts.days,
    decisions: decisions.sort((a, b) => Number(b.halted) - Number(a.halted) || a.since.localeCompare(b.since) || a.goalId.localeCompare(b.goalId)),
    openPrs: openPrs.sort((a, b) => needsAttention(b) - needsAttention(a) || b.repairsUsed - a.repairsUsed || a.goalId.localeCompare(b.goalId) || (a.groupId ?? "").localeCompare(b.groupId ?? "")),
    delivered: { deliveredRuns, deliveredOutcomes, totalDeliveredSpendUsd, totalWindowSpendUsd, costPerDeliveredOutcomeUsd, legacyHistoryUnavailable },
  };
}

export function renderShiftDigest({ days, decisions, openPrs, delivered }: ShiftDigest): string {
  const lines = (items: string[]): string[] => (items.length > 0 ? items.map((item) => `  ${item}`) : ["  none"]);
  return [
    `1. Needs a decision (${decisions.length})`,
    ...lines(decisions.flatMap((d) => [
      `${d.goalId} [${d.status}]${d.problemCode ? ` ${d.problemCode}` : ""}${d.failureLayer ? `, layer: ${d.failureLayer}, preventable at: ${d.preventableAt}` : ""}${d.repairsUsed > 0 ? `, repairs: ${d.repairsUsed}` : ""}`,
      `  next: ${d.nextCommand}`,
    ])),
    "",
    `2. Open pull requests (${openPrs.length})`,
    ...lines(openPrs.map((pr) => `${pr.goalId}${pr.groupId ? ` / ${pr.groupId}` : ""}: ${pr.prId ? `#${pr.prId.replace(/^#/, "")}` : "no number yet"}${pr.prUrl ? ` ${pr.prUrl}` : ""}${pr.problemCode ? `, ${pr.problemCode}` : ""}${pr.phase === "retarget_pending" ? ", waits for its new target" : ""}, repairs: ${pr.repairsUsed}`)),
    "",
    `3. Delivered in the last ${days} day(s)`,
    `  ${delivered.deliveredOutcomes} outcome(s) in ${delivered.deliveredRuns} run(s), ${usd(delivered.totalDeliveredSpendUsd)}${delivered.costPerDeliveredOutcomeUsd === null ? "" : `, ${usd(delivered.costPerDeliveredOutcomeUsd)} for each outcome`}. Spent in this time: ${usd(delivered.totalWindowSpendUsd)}`,
    ...(delivered.legacyHistoryUnavailable ? [`  ${LEGACY_NOTE}`] : []),
  ].join("\n");
}
