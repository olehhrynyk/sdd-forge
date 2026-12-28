import path from "node:path";
import { resolveWorktreesDir } from "../factory/concurrency.ts";
import { createDriver } from "../factory/drivers/index.ts";
import { notInstalled, RunError } from "../factory/problems.ts";
import type { ResourceGovernor } from "../factory/resource-governor.ts";
import type { WorkerDriver } from "../factory/types.ts";
import { loadProject } from "../loader.ts";
import { checkCrossVendorReview, resolveRoleModel } from "../models.ts";
import { type ContainedExecutionContext, sandboxConfigOf } from "../sandbox/contained.ts";
import { listAvailableSpecialistLenses } from "../specialist-lenses.ts";
import { type ConflictAgentModel, resolveMergeConflict } from "./conflict-resolver.ts";
import type { RunGoalOptions } from "./coordinator.ts";
import { decodeObserverHint } from "./engines/artifacts.ts";
import type { FactoryEngineRunOptions } from "./engines/factory.ts";
import { roleOptions } from "./engines/direct-fix.ts";
import { haltOfError, type LaneHalt, runGit, withDetachedCheckout } from "./lanes.ts";
import { createGoalMeteredDriver } from "./metered-driver.ts";
import { evaluateGroupTrajectory } from "./observer.ts";
import type { GoalStore } from "./store.ts";
import type { GoalGroupSpec, GoalRunRecord, GoalSpec, GoalSteeringNoteRecord, ObserverDecision, ObserverMode, OutcomeProofRecord } from "./types.ts";
import type { GoalUnattendedSpendGuard } from "./unattended-limits.ts";

/**
 * What a goal without a pull request for each group (`coordinator.ts`) and one with them (`mode-a.ts`) share: the notes of a
 * person, the observer, and the agents that resolve a merge conflict. Nothing in here moves a branch or changes a plan, and
 * every error of an agent comes back as the reason to stop.
 */
export interface Oversight {
  opts: RunGoalOptions;
  rootDir: string;
  store: GoalStore;
  governor: ResourceGovernor;
  spec: GoalSpec;
  /** For a goal that nobody watches. */
  unattendedGuard?: GoalUnattendedSpendGuard;
  /** Where the agents run. Null: on this computer. */
  contained: ContainedExecutionContext | null;
}

const runOf = ({ store, spec }: Oversight): GoalRunRecord => store.getRun(spec.id)!;
export const observerModeOf = ({ opts, spec }: Pick<Oversight, "opts" | "spec">): ObserverMode => opts.observerMode ?? spec.policy?.observer_mode ?? "fast_path";
export const resolvesConflicts = ({ opts, spec }: Pick<Oversight, "opts" | "spec">): boolean => opts.autoResolveConflicts ?? spec.policy?.auto_resolve_conflicts ?? false;

// --- Agents that no engine starts -------------------------------------------------------------------------------------

/** Its calls count against the limit of the run. What they are for is kept apart from the group's own work by `initiativeId`. */
function agentFor(o: Oversight, role: string, work: { groupId: string; initiativeId: string }): { driver: WorkerDriver; model: Required<Pick<ConflictAgentModel, "model" | "effort">> & ConflictAgentModel } {
  const { opts, rootDir, store, governor } = o;
  const project = loadProject(rootDir);
  const roles = roleOptions({ ...opts, spec: o.spec }, project, [role]);
  const id = roles.roleDrivers[role];
  const tool = roles.roleDriverInstances[role] ?? createDriver(id, opts.mockHandler);
  const { model, chosen, effort } = resolveRoleModel(project, role, id, roles);
  const { runId, planRevision, limitUsd } = runOf(o);
  const { mcp_policy: mcpPolicy } = project.config.factory ?? {};
  const { contained } = o;
  const driver = createGoalMeteredDriver({
    driver: {
      id,
      dispatch: async (brief) => {
        try {
          // As Factory does it for its own workers
          return await tool.dispatch({ ...brief, ...(mcpPolicy ? { mcpPolicy } : {}) });
        } catch (err) {
          const missing = notInstalled(err, brief);
          throw missing ? new RunError("environment", missing.summary) : err;
        }
      },
    },
    store, runId, planRevision, limitUsd, governor, unattendedGuard: o.unattendedGuard, ...work, ledger: { rootDir, project: project.config.project.id },
  });
  // Around the meter, so that a saved answer is looked up with it
  const placed: WorkerDriver = contained ? { id, dispatch: (brief) => driver.dispatch({ ...brief, contained, sandbox: sandboxConfigOf(contained) }) } : driver;
  return { driver: placed, model: { model, modelChosen: chosen, effort } };
}

// --- Notes of a person ------------------------------------------------------------------------------------------------

/** Who is told: `id` is the row that is built, and `groupIds` the groups it is about. A repair has a row of its own. */
export interface NoteReader {
  id: string;
  groupIds: string[];
}

const readersOf = (note: GoalSteeringNoteRecord): string[] => note.consumedByGroup?.split(",") ?? [];
const isFor = (note: GoalSteeringNoteRecord, { groupIds }: NoteReader): boolean => note.groupId === null || groupIds.includes(note.groupId);

/**
 * The notes for everything that is about to be built at the same time. All readers get a note for the whole goal, because it
 * is looked up for all of them before `consume` marks it. Work that goes on after a pause or a crash is told again what it
 * was told before: its first agent may never have started.
 */
function lookUpNotes(store: GoalStore, runId: string, readers: NoteReader[]): { texts: Map<string, string[]>; consume: () => void } {
  const notes = store.listSteeringNotes(runId);
  const told = (note: GoalSteeringNoteRecord) => readers.filter((reader) => (note.consumedAt === null ? isFor(note, reader) : readersOf(note).includes(reader.id))).map(({ id }) => id);
  const texts = new Map(readers.map(({ id }) => [id, notes.filter((note) => told(note).includes(id)).map((note) => `${note.note} (${note.actor})`)]));
  const consume = () =>
    store.transaction(() => {
      for (const note of notes) {
        const by = note.consumedAt === null ? told(note) : [];
        if (by.length > 0) store.consumeSteeringNotes(runId, [note.id], by.join(","));
      }
    });
  return { texts, consume };
}

/** Looks the notes up and marks them as consumed, for work that begins right after this. */
export function takeSteeringNotes(store: GoalStore, runId: string, readers: NoteReader[]): Map<string, string[]> {
  const { texts, consume } = lookUpNotes(store, runId, readers);
  consume();
  return texts;
}

/** What the last look of the observer at these groups had to say to whoever builds next. Kept in the database, so a crash does not lose it. */
function hintFor(store: GoalStore, { runId, planRevision }: GoalRunRecord, groupIds: string[]): string | undefined {
  const hints = groupIds.flatMap((groupId) => {
    const last = store.listObserverEvents(runId, { planRevision, groupId }).at(-1);
    const { hint } = decodeObserverHint(last?.action === "inject_hint" ? last.hint : null);
    return hint ? [groupIds.length > 1 ? `About group '${groupId}': ${hint}` : hint] : [];
  });
  return hints.length > 0 ? hints.join("\n") : undefined;
}

/** Every lens that the observer has attached to these groups under this plan. Unlike a hint, a later look does not take one away. */
export function specialistLensesFor(store: GoalStore, { runId, planRevision }: Pick<GoalRunRecord, "runId" | "planRevision">, groupIds: string[]): string[] {
  const events = groupIds.flatMap((groupId) => store.listObserverEvents(runId, { planRevision, groupId }));
  return [...new Set(events.flatMap(({ action, hint }) => (action === "inject_hint" ? decodeObserverHint(hint).lenses : [])))];
}

/** For the agents that repair the outcomes of these groups. `consume` is for the caller, once an agent has got it. */
export function guidanceForRepair(o: Oversight, reader: NoteReader): { guidance: Pick<FactoryEngineRunOptions, "steeringNotes" | "observerHint" | "attachedSpecialistLenses">; consume: () => void } {
  const run = runOf(o);
  const { texts, consume } = lookUpNotes(o.store, run.runId, [reader]);
  return { guidance: { steeringNotes: texts.get(reader.id), observerHint: hintFor(o.store, run, reader.groupIds), attachedSpecialistLenses: specialistLensesFor(o.store, run, reader.groupIds) }, consume };
}

// --- The observer -----------------------------------------------------------------------------------------------------

const MAX_OUTPUT_CHARS = 600;

/** One failure for each candidate whose outcomes failed, the oldest first. What failed before the group passed is over. */
function failureHistory({ store, rootDir }: Oversight, verificationPlanSha: string, outcomeIds: string[], candidates: string[]): string[] {
  const textOf = ({ outcomeId, summary, details }: OutcomeProofRecord): string => {
    // Every check has a checkout with a name of its own
    const said = String(details.stderrTail || details.stdoutTail || "").trim().replace(/\bverify-\S+?-[0-9a-f]{8}\b/g, "<checkout>").slice(-MAX_OUTPUT_CHARS);
    return [`${outcomeId}: ${summary}`, said].filter(Boolean).join("\n");
  };
  const history: string[] = [];
  // A repair that gave up leaves the candidate as it was, and the same candidate can only fail in the same way
  for (const sha of candidates.filter((candidate, i) => candidate !== candidates[i - 1])) {
    const tree = runGit(["rev-parse", "--verify", "--quiet", `${sha}^{tree}`], rootDir).stdout;
    const proofs = tree ? store.listProofsForTree(tree, verificationPlanSha).filter((p) => outcomeIds.includes(p.outcomeId)) : [];
    const failed = proofs.filter((p) => p.verdict === "FAIL");
    if (failed.length > 0) history.push(failed.map(textOf).join("\n"));
    else if (proofs.length > 0 && proofs.every((p) => p.verdict === "PASS")) history.length = 0;
  }
  return history;
}

interface Look {
  group: GoalGroupSpec;
  /** The commit it is about. An agent sees exactly that one, in a checkout of its own. */
  sha: string;
  failures: string[];
  repairsUsed: number;
  maxRepairs: number;
}

/** What the observer decided. Throws what its driver throws. An agent is made ready only once it is really asked. */
function askObserver(o: Oversight, { group, sha, failures, repairsUsed, maxRepairs }: Look): Promise<ObserverDecision> {
  const { store, spec, rootDir } = o;
  const { runId, planRevision } = runOf(o);
  return evaluateGroupTrajectory({
    store, goalId: spec.id, runId, planRevision, group, mode: observerModeOf(o), repairsUsed, maxRepairs, failureHistory: failures, workDir: rootDir,
    availableSpecialistLenses: listAvailableSpecialistLenses(loadProject(rootDir)),
    driver: {
      dispatch: (brief) => {
        const { driver, model } = agentFor(o, "observer", { groupId: group.id, initiativeId: `goal-${spec.id}-observer` });
        return withDetachedCheckout(rootDir, runId, "__observer__", sha, (cwd) => driver.dispatch({ ...brief, ...model, cwd }));
      },
    },
  });
}

/** Tells the person what the observer decided. The reason to stop, when it is one. */
function actOn(o: Oversight, { group }: Look, decision: ObserverDecision, problemCode: LaneHalt["problemCode"], goOn: string): LaneHalt | null {
  const { action, reason, hint, suggestedPlanAdjustment: adjustment, attachSpecialistLenses: lenses, invokedLlm } = decision;
  const say = (text: string) => o.opts.onEvent?.(`[GOAL] ${text}`);
  if (action === "inject_hint") say(`The observer has a hint for the next repair of group '${group.id}': ${hint}${lenses ? ` It attached the lenses ${lenses.join(", ")}.` : ""}`);
  else if (action === "continue" && invokedLlm) say(`The observer lets group '${group.id}' go on: ${reason}`);
  if (action !== "escalate_human") return null;
  say(`The observer stopped group '${group.id}': ${reason}`);
  const end = /[.!?]$/.test(reason) ? "" : ".";
  return {
    groupId: group.id, status: "WAITING_FOR_HUMAN", problemCode,
    reason: `${reason}${end}${adjustment ? ` The observer suggests to change the plan (nothing was changed): ${adjustment}` : ""} ${goOn}`,
  };
}

/** Whether a person has said something about these groups that no agent knows yet. */
const hasNewNotes = (store: GoalStore, runId: string, groupIds: string[]): boolean =>
  store.listSteeringNotes(runId, { onlyUnconsumed: true }).some((note) => isFor(note, { id: "", groupIds }));

/**
 * Asked before a repair of failed outcomes is counted or paid for. Why it must not start, or null. A person who has just said
 * what to do next has looked at the failures already, so then nobody else is asked, and the same failure is no reason to stop.
 */
export async function observeBeforeRepair(o: Oversight, look: {
  groups: GoalGroupSpec[];
  /** Every candidate of these groups that was repaired, the oldest first, and the one that failed now. */
  candidates: string[];
  repairsUsed: number;
  maxRepairs: number;
  /** Where a person can put it right themselves. */
  branchName: string;
}): Promise<LaneHalt | null> {
  const { store, spec, opts } = o;
  const { groups, candidates, repairsUsed, maxRepairs, branchName } = look;
  const { runId, verificationPlanSha } = runOf(o);
  if (hasNewNotes(store, runId, groups.map((g) => g.id))) {
    opts.onEvent?.("[GOAL] There is a new note of a person for this repair, so the observer was not asked.");
    return null;
  }
  const goOn = `No repair was started (used: ${repairsUsed}/${maxRepairs}). Say what to do with 'sdd goal steer ${spec.id} --note "<guidance>"', or fix it on '${branchName}' yourself and commit, and resume.`;
  for (const group of groups) {
    const failures = failureHistory(o, verificationPlanSha ?? "", group.outcome_ids, candidates);
    const at: Look = { group, sha: candidates.at(-1)!, failures, repairsUsed, maxRepairs };
    try {
      const halt = actOn(o, at, await askObserver(o, at), "outcome-failed", goOn);
      if (halt) return halt;
    } catch (err) {
      const halt = haltOfError(group.id, err);
      return { ...halt, reason: `Its outcomes failed, and the observer could not be asked before the next repair: ${halt.reason}` };
    }
  }
  return null;
}

/** With `every_step` also a group that is finished is looked at. It needs no other agent now, so without money it just goes on. */
export async function observeFinished(o: Oversight, finished: Array<Pick<Look, "group" | "sha" | "repairsUsed" | "maxRepairs">>): Promise<LaneHalt | null> {
  if (observerModeOf(o) !== "every_step") return null;
  const { runId, planRevision } = runOf(o);
  for (const group of finished) {
    // A person has resumed since then, so they want it to go on
    if (o.store.listObserverEvents(runId, { planRevision, groupId: group.group.id }).at(-1)?.action === "escalate_human") continue;
    const at: Look = { ...group, failures: [] };
    try {
      const halt = actOn(o, at, await askObserver(o, at), "stalled", "The group is finished and kept. Resume to go on with it as it is.");
      if (halt) return halt;
    } catch (err) {
      const halt = haltOfError(group.group.id, err);
      if (halt.status !== "BUDGET_EXCEEDED") return { ...halt, reason: `it is finished, but the observer could not be asked: ${halt.reason}` };
      o.opts.onEvent?.(`[GOAL] The observer did not look at group '${group.group.id}': ${halt.reason}`);
    }
  }
  return null;
}

// --- Merge conflicts --------------------------------------------------------------------------------------------------

export type ResolvedConflict = { ok: true; commitSha: string; treeSha: string } | ({ ok: false } & Omit<LaneHalt, "groupId">);

/**
 * Lets an agent resolve one merge conflict and an agent of another vendor review that. The merge commit has both parents, and
 * no branch has it yet. Otherwise why not: nothing was changed then. `useRepair` is called right before the first agent is
 * asked, and has to write down that a repair is used.
 */
export async function resolveConflictWithAgents(o: Oversight, work: {
  groupId: string;
  initiativeId: string;
  tag: string;
  oursSha: string;
  theirsSha: string;
  mergeBaseSha?: string;
  commitMessage: string;
  outputPaths: string[];
  protectedPaths: string[];
  objective: string;
  useRepair: () => void;
}): Promise<ResolvedConflict> {
  const { opts, rootDir, spec } = o;
  const { groupId, initiativeId, outputPaths, useRepair, ...merge } = work;
  const refuse = (reason: string): ResolvedConflict => ({ ok: false, status: "WAITING_FOR_HUMAN", problemCode: "merge-refused", reason });
  try {
    const resolver = agentFor(o, "implementer", { groupId, initiativeId });
    const reviewer = agentFor(o, "code_reviewer", { groupId, initiativeId });
    const allowSameVendorReview = opts.allowSameVendorReview ?? spec.policy?.allow_same_vendor_review;
    // Also when the project does not insist on it elsewhere: nobody but this reviewer sees what the agent made of the two sides
    const vendors = checkCrossVendorReview({
      workerDriver: resolver.driver.id, workerModel: resolver.model.model, reviewerDriver: reviewer.driver.id, reviewerModel: reviewer.model.model, policy: "enforce", allowSameVendorReview,
    });
    if (!vendors.ok) return refuse(vendors.reason ?? "Another vendor has to review a resolved conflict.");
    const { workerVendor: resolverVendor, reviewerVendor } = vendors;
    let isCounted = false;
    const resolved = await resolveMergeConflict({
      ...merge, rootDir, worktreesBaseDir: path.join(resolveWorktreesDir(), "goal-conflicts"), runId: runOf(o).runId, allowedOutputPaths: outputPaths, initiativeId,
      resolverDriver: {
        id: resolver.driver.id,
        dispatch: (brief) => {
          if (!isCounted) useRepair();
          isCounted = true;
          return resolver.driver.dispatch(brief);
        },
      },
      reviewerDriver: reviewer.driver,
      // Pin the exact models checkCrossVendorReview verified so drivers like antigravity-cli cannot silently fall back to a same-vendor saved default
      resolver: { ...resolver.model, modelChosen: true },
      reviewer: { ...reviewer.model, modelChosen: true },
      resolverVendor,
      reviewerVendor,
      // Without a real agent there is no vendor to compare
      allowSameVendorReview: allowSameVendorReview || (resolverVendor === "mock" && reviewerVendor === "mock"),
      onEvent: (msg) => opts.onEvent?.(`[GOAL] ${msg}`),
    });
    return resolved.ok ? { ok: true, commitSha: resolved.commitSha, treeSha: resolved.treeSha } : refuse(resolved.reason);
  } catch (err) {
    const { status, problemCode, reason } = haltOfError(groupId, err);
    // Whatever else went wrong: the conflict is still there, and a person can resolve it
    return status === "FAILED" ? refuse(reason) : { ok: false, status, problemCode, reason };
  }
}
