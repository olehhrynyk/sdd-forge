import fs from "node:fs";
import { editedBytes, editedPatch, ignoredInTheWay, type LeftoverPatch, samePatches, some } from "../factory/leftovers.ts";
import { reconciliationOfCandidate } from "../factory/merge-policy.ts";
import { needsChange, RunError, type ProblemCode } from "../factory/problems.ts";
import type { ResourceGovernor } from "../factory/resource-governor.ts";
import { quarantineAndResetCoordinatorWorktree } from "../factory/user-changes.ts";
import { runCommand } from "../run-command.ts";
import { changesBetween, recoverHead } from "./branch-head.ts";
import type { GoalCoordinatorResult, RunGoalOptions } from "./coordinator.ts";
import { discoverGroupPrsByBranch, observeGroupPr, openGroupPr, resolveDeliveryBase, resolveEffectiveRemoteIdentity, retargetGroupPr, type DeliveryRunCmd } from "./delivery.ts";
import { type ArtifactEngineRunResult, isArtifactOnlyEngine, SELF_ARTIFACT_KEY } from "./engines/artifacts.ts";
import { runManagedCodeNodeGroup } from "./engines/code-node.ts";
import { type DirectFixEngineOptions, runManagedDirectFixGroup } from "./engines/direct-fix.ts";
import { type FactoryEngineRunResult, runManagedFactoryEngine, type SettledEngineFinding } from "./engines/factory.ts";
import { runManagedPocGroup } from "./engines/poc.ts";
import { type ResolverSnapshots, snapshotDigestsOf, snapshotsFor } from "./resolvers.ts";
import { artifactInputIdentity, requireArtifactOf, reuseArtifact, savedArtifactOf, upstreamArtifactsOf } from "./group-artifacts.ts";
import { advanceBranch, budgetBell, commitExists, decisiveHalt, haltOfError, isIn, type Lane, type LaneHalt, mergedTreeIn, newDeliveryLane, openLane, projectDirIn, refusedChanges, removeLaneFolder, runGit, tipOf } from "./lanes.ts";
import { guidanceForRepair, observeBeforeRepair, observeFinished, type Oversight, resolveConflictWithAgents, resolvesConflicts, specialistLensesFor, takeSteeringNotes } from "./oversight.ts";
import { artifactEdgeKey, computeGroupHash, type EffectiveOutcomes, nextBatch, resolveModeAGroupExecutionBase, resolveModeAGroupTarget, topologicalSortGroups } from "./plan.ts";
import { recordOutcomeFriction } from "./root-cause.ts";
import type { StopClock } from "./stop-clock.ts";
import {
  artifactDigestsToJson,
  assertExpectedCandidate,
  buildGroupPrApprovalBinding,
  deliveryManifestOf,
  describeExpired,
  type GoalStore,
  groupMergeEvidenceOf,
  groupMergeEvidenceToJson,
  groupPublicationIntentOf,
  groupPublicationIntentToJson,
  groupRefreshIntentOf,
  groupRefreshIntentToJson,
  groupRetargetIntentOf,
  groupRetargetIntentToJson,
  pendingCombinationToJson,
  supersededPrIdsOf,
  supersededPrIdsToJson,
} from "./store.ts";
import type {
  GoalApprovalRecord,
  GoalDeliveryManifest,
  GoalExecutionPlan,
  GoalGroupDeliveryFields,
  GoalGroupDeliveryPhase,
  GoalGroupRecord,
  GoalGroupSpec,
  GoalRunRecord,
  GoalSpec,
  GoalStatus,
  GroupDeliveryProblem,
  ObservedGroupPr,
  OutcomeProofRecord,
  VerificationPlan,
} from "./types.ts";
import { type ContainedExecutionContext, ContainerNotRemovedError, HOST_IDENTITY, isolationIdentityOf } from "../sandbox/contained.ts";
import type { GoalUnattendedSpendGuard } from "./unattended-limits.ts";
import { lacksRecording, provenWhereItRunsNow, verifyCandidateOutcomes } from "./verification.ts";

/**
 * Mode A: a pull request for each group. Every group is built on a branch of its own, verified by itself, published after a
 * person approved exactly that, and observed until it is merged. There is no branch with all of them. The goal is delivered
 * once the base branch has every group and the whole goal was verified there.
 *
 * What costs nothing always comes first, so a goal without money still delivers what is finished. A group that has to wait
 * for a person never stops the others.
 *
 * A group that only leaves an artifact (`code-node`, `poc`) has no branch and no pull request. It is finished once it is
 * completed, and what depends on it is given its artifact.
 */

export const GROUP_PR_GATE_ID = "gate_open_pr";

/** The plan that is in force, as it is in the goal's files. */
export interface ModeAInputs {
  spec: GoalSpec;
  specSha: string;
  verificationPlan: VerificationPlan;
  verificationPlanSha: string;
  plan: GoalExecutionPlan;
  executionPlanSha: string;
}

type Halt = Pick<GoalRunRecord, "status" | "problemCode" | "problemDetail">;

/** The commit a group is built on, and the group whose verified candidate that is. */
interface ExecutionBase {
  baseSha: string;
  stackParentGroupId: string | null;
  stackParentHeadSha: string | null;
}

/** What Mode A gets from the coordinator, which holds the owner lock and has checked `gate_plan`. */
export interface ModeAHost {
  opts: RunGoalOptions;
  rootDir: string;
  goalId: string;
  store: GoalStore;
  governor: ResourceGovernor;
  now: () => Date;
  /** Null when the files are not those that were frozen any more. Then pull requests are observed, and nothing else happens. */
  inputs: ModeAInputs | null;
  /** Why the goal's files are not those the run has. Null when they are. Reads them again. */
  changedFiles: () => string | null;
  dependencyGuard?: DirectFixEngineOptions["dependencyGuard"];
  maxParallelGroups: number;
  abandonedPaidEffects: number;
  /** For a goal that nobody watches. */
  unattendedGuard?: GoalUnattendedSpendGuard;
  /** Where everything of the project runs. Null: on this computer. */
  contained: ContainedExecutionContext | null;
  /** What external resolvers answered in this run. Empty when nobody was asked. */
  resolverSnapshots: ResolverSnapshots;
  /** Whether the operator wants that nothing new begins. */
  clock: StopClock;
  settleCombination: (run: GoalRunRecord, commitSha: string) => Promise<{ run: GoalRunRecord; halt?: Halt }>;
  /** Keeps that the tests of the merged goal failed. */
  recordCombinationFriction: (run: GoalRunRecord, halt: Halt, mergedSha: string) => void;
  seedInitiative: (lane: { workDir: string; branchName: string }, id: string, what: { title: string; text: string; message: string }) => void;
  artifactDigestAt: (workDir: string, commitSha: string, ref: string, outputPaths?: string[]) => string;
  refExistsAt: (workDir: string, commitSha: string, ref: string) => boolean;
  resultOf: (run: GoalRunRecord, proofs: OutcomeProofRecord[], recovery: Pick<GoalCoordinatorResult, "abandonedPaidEffects" | "quarantinedPatchPath">) => GoalCoordinatorResult;
}

const OUTCOME_REPAIR = "OUTCOME_REPAIR";
const OUTCOME_FAILED = "OUTCOME_FAILED";
const OUTCOME_INCONCLUSIVE = "OUTCOME_INCONCLUSIVE";
const isAboutOutcomes = (code: string | null | undefined): boolean => code === OUTCOME_REPAIR || code === OUTCOME_FAILED || code === OUTCOME_INCONCLUSIVE;

const short = (sha: string | null | undefined): string => (sha ?? "").slice(0, 8);
const named = (ids: string[]): string => ids.map((id) => `'${id}'`).join(", ");
const failuresIn = (proofs: OutcomeProofRecord[]): string[] => proofs.filter((p) => p.verdict !== "PASS").map((p) => `${p.outcomeId}: ${p.summary}`);
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A repair of the outcomes of a group is a group of its own in the database, for its calls, its edits and its findings. */
const repairIdOf = (groupId: string, ordinal: number): string => `__repair_${groupId}_${ordinal}__`;
const ownerOf = (rowId: string): string => /^__repair_(.+)_\d+__$/.exec(rowId)?.[1] ?? rowId;

/**
 * The columns that are about building a group. `upsertGroup` leaves the ones it does not get as they are, so a record that
 * was read before a pull request was opened cannot take it away again.
 */
function buildFields(g: GoalGroupRecord): Omit<GoalGroupRecord, "updatedAt" | keyof GoalGroupDeliveryFields> {
  const { runId, planRevision, groupId, groupHash, engine, initiativeId, status, baseSha, headSha, treeSha, repairsUsed } = g;
  return { runId, planRevision, groupId, groupHash, engine, initiativeId, status, baseSha, headSha, treeSha, repairsUsed };
}

const laneOfDelivery = (g: GoalGroupRecord): Lane | null => (g.deliveryBranchName && g.deliveryWorktreeDir ? { branchName: g.deliveryBranchName, worktreeDir: g.deliveryWorktreeDir } : null);

/** What the frozen manifest says of the groups, for when the plan itself cannot be believed any more. */
const groupsOfManifest = (manifest: GoalDeliveryManifest): GoalGroupSpec[] =>
  manifest.groups.map(({ id, outcomeIds, dependsOn, engine = "direct-fix" }) => ({ id, title: id, engine, objective: "", outcome_ids: outcomeIds, depends_on: dependsOn }));

/** Where the pull requests go. Once the first one is on its way that is frozen. */
function destinationOf(run: GoalRunRecord): { provider: "github" | "gitlab"; remote: string; repository: string } {
  const frozen = deliveryManifestOf(run);
  if (frozen) return { provider: frozen.provider, remote: frozen.remote, repository: frozen.repository };
  if (!run.prRepo || !run.prRemote) throw new RunError("environment", `Nobody has saved where the pull requests of goal '${run.goalId}' go. Run it again first.`);
  return { provider: run.prProvider === "gitlab" ? "gitlab" : "github", remote: run.prRemote, repository: run.prRepo };
}

type Publication =
  | { status: "ready"; targetBranch: string; stackParentGroupId: string | null; stackParentHeadSha: string | null; draft: boolean; bindingJson: string; /** In words that go on a sentence. Empty when the data matches. */ openData: string }
  | { status: "waiting"; detail: string };

/**
 * Where the pull request of a verified group goes now, and all that a person approves with it. The coordinator asks this
 * before it publishes or retargets, and `sdd goal approve` when it records the approval, so both mean the same.
 */
function resolvePublication(rootDir: string, run: GoalRunRecord, groups: GoalGroupSpec[], states: Map<string, GoalGroupRecord>, group: GoalGroupRecord): Publication {
  const waiting = (detail: string): Publication => ({ status: "waiting", detail });
  const { candidateSha, verifiedBaseSha, deliveryBranchName } = group;
  const phases: Array<GoalGroupDeliveryPhase | undefined> = ["verified_ready", "publishing", "retarget_pending"];
  if (!phases.includes(group.deliveryPhase) || !candidateSha || !verifiedBaseSha || !deliveryBranchName) return waiting(`it has nothing to publish now (${group.status}, delivery: ${group.deliveryPhase ?? "none"})`);
  const target = resolveModeAGroupTarget({ groups }, group.groupId, states.values(), run.baseBranch);
  if (target.status === "waiting") return waiting(`it waits for ${named(target.waitingOnGroupIds)} (${target.reason})`);

  // Groups that only leave an artifact are never merged. Whether they are completed was looked at above
  const merged = (groups.find((g) => g.id === group.groupId)?.depends_on ?? []).map((d) => states.get(d.from)).filter((g) => g?.deliveryPhase === "merged");
  const { stackParentHeadSha: parentHead, stackParentGroupId: parentId } = target;
  if (parentId) {
    if (group.prId) return waiting(`its PR #${group.prId} is open already`);
    // The branch of the group before it would show what others merged since as if this group took it back
    const absent = merged.filter((g) => !isIn(rootDir, g!.mergedSha, parentHead!)).map((g) => g!.groupId);
    if (absent.length > 0) return waiting(`it waits until '${parentId}' has what ${named(absent)} brought into '${run.baseBranch}', or is merged too`);
    if (!isIn(rootDir, verifiedBaseSha, parentHead!)) return waiting(`it was built on ${short(verifiedBaseSha)}, which is not in the PR of '${parentId}' (${short(parentHead)})`);
  } else if (merged.some((g) => !isIn(rootDir, g!.mergedSha, verifiedBaseSha))) {
    return waiting(`what it is built on was merged, so it has to be brought onto '${run.baseBranch}' and verified there first. Resume the goal`);
  }
  const { provider, repository, remote } = destinationOf(run);
  const { deliveryWorktreeDir: folder } = group;
  const data = reconciliationOfCandidate(rootDir, { candidateRef: candidateSha, ...(folder && fs.existsSync(folder) ? { folder: projectDirIn(rootDir, folder) } : { branch: deliveryBranchName }) });
  return {
    ...target,
    openData: data && data.exitCode !== 0 ? `. The data reconciliation is open (${data.summary}): ${data.openPoints.join("; ")}` : "",
    bindingJson: buildGroupPrApprovalBinding({
      goalId: run.goalId, runId: run.runId, groupId: group.groupId, planRevision: run.planRevision, groupHash: group.groupHash, candidateSha, specSha: run.specSha,
      verificationPlanSha: run.verificationPlanSha ?? "", executionPlanSha: run.executionPlanSha ?? "", verifiedBaseSha, provider, repository, targetBranch: target.targetBranch, remote,
      deliveryBranchName, deliveryAttempt: group.deliveryAttempt ?? 0,
      ...(data ? { dataReconcile: data.evidenceSha } : {}),
    }),
  };
}

const statesOf = (store: GoalStore, run: GoalRunRecord): Map<string, GoalGroupRecord> => new Map(store.listGroups(run.runId, run.planRevision).map((g) => [g.groupId, g]));

/** What an approval of a group is recorded with, and asked for with. */
const approvalOf = (run: GoalRunRecord, group: GoalGroupRecord, gateId: string, bindingJson?: string) => ({
  goalId: run.goalId, runId: run.runId, gateId, groupId: group.groupId, candidateSha: group.candidateSha!, planRevision: run.planRevision, specSha: run.specSha,
  verificationPlanSha: run.verificationPlanSha, executionPlanSha: run.executionPlanSha ?? null, verifiedBaseSha: group.verifiedBaseSha, ...(bindingJson ? { bindingJson } : {}),
});

/** The proofs of every group. Each candidate has files of its own, at least its records, so its tree has only the proofs of that group. */
export const provenGroupOutcomes = (store: GoalStore, run: GoalRunRecord): OutcomeProofRecord[] =>
  store.listGroups(run.runId, run.planRevision).flatMap((g) => (g.candidateTreeSha && run.verificationPlanSha ? store.listProofsForTree(g.candidateTreeSha, run.verificationPlanSha) : []));

/** Why a group does not go on. `approval` and `open` are how it should be; `blocked` needs somebody to put something right. */
interface Note {
  kind: "blocked" | "approval" | "open" | "waiting";
  status: GoalStatus;
  problemCode: ProblemCode | null;
  text: string;
}

/** A group, or the repair of one, whose folder is open. */
interface Job {
  row: GoalGroupRecord;
  spec: GoalGroupSpec;
  /** The group that is delivered: `row` itself, or the one that is repaired. */
  owner: string;
  workDir: string;
  branchName: string;
  headSha: string;
}

/** What a person and the observer have to say to the agents of a job. */
type Guidance = Pick<DirectFixEngineOptions, "steeringNotes" | "observerHint" | "attachedSpecialistLenses">;

/** The base branch cannot be merged into a group, and an agent may resolve that. It costs money, so it waits for its turn. */
interface DueConflict {
  /** The commit of the base branch. */
  onto: string;
  phase: GoalGroupDeliveryPhase;
  detail: string;
}

class ModeA {
  private readonly rootDir: string;
  private readonly store: GoalStore;
  private readonly groups: GoalGroupSpec[];
  private readonly notes = new Map<string, Note>();
  /** Groups that an engine gave up in this run, and why. The next run tries them again. */
  private readonly stopped = new Map<string, Note>();
  /** Candidates that did not pass in this run, and why. The same check would say the same again. */
  private readonly judged = new Map<string, Note>();
  /** Candidates whose checks ran in this run, so they were recorded as far as that is possible. */
  private readonly recordedFor = new Set<string>();
  private readonly conflicts = new Map<string, DueConflict>();
  /** Something that holds for every group stopped an engine: no money, no login, no disk. */
  private paidWorkIsOver = false;
  /** Set when something could have begun and the operator has stopped it. */
  private paused: string | null = null;
  private inputs: ModeAInputs | null;
  private changed: string | null;
  private remoteBase: string | null = null;
  private quarantinedPatchPath: string | undefined;

  constructor(private readonly host: ModeAHost) {
    this.rootDir = host.rootDir;
    this.store = host.store;
    this.inputs = host.inputs;
    this.changed = host.inputs ? null : host.changedFiles();
    const manifest = deliveryManifestOf(this.run);
    this.groups = topologicalSortGroups(host.inputs?.plan.groups ?? (manifest ? groupsOfManifest(manifest) : []));
  }

  // --- What is saved ---------------------------------------------------------------------------------------------------

  /** Read anew each time: engines and pull requests write to the database in between. */
  private get run(): GoalRunRecord {
    return this.store.getRun(this.host.goalId)!;
  }
  private get states(): Map<string, GoalGroupRecord> {
    return statesOf(this.store, this.run);
  }
  private group(id: string): GoalGroupRecord | undefined {
    const { runId, planRevision } = this.run;
    return this.store.getGroup(runId, planRevision, id) ?? undefined;
  }
  private get oversight(): Oversight {
    const { opts, rootDir, store, governor, unattendedGuard, contained } = this.host;
    return { opts, rootDir, store, governor, unattendedGuard, contained, spec: this.inputs!.spec };
  }
  private protectedPaths(): string[] {
    return this.inputs!.verificationPlan.bindings.flatMap((b) => (b.pinned_checkers ?? []).map((p) => p.path));
  }
  private spec(id: string): GoalGroupSpec {
    return this.groups.find((g) => g.id === id)!;
  }
  /** Changes the delivery of a group that is still as `g` says. Returns it as it is now. */
  private update(g: GoalGroupRecord, patch: GoalGroupDeliveryFields): GoalGroupRecord {
    const expected = { deliveryPhase: g.deliveryPhase, deliveryAttempt: g.deliveryAttempt, candidateSha: g.candidateSha };
    if (!this.store.updateGroupDelivery(g.runId, g.planRevision, g.groupId, patch, expected)) throw new RunError("busy", `The delivery of group '${g.groupId}' was changed by another program.`);
    return this.store.getGroup(g.runId, g.planRevision, g.groupId)!;
  }
  private saveRun(fields: Partial<GoalRunRecord>): GoalRunRecord {
    return this.store.upsertRun({ ...this.run, ...fields });
  }
  private stop(fields: Partial<GoalRunRecord>, proofs?: OutcomeProofRecord[]): GoalCoordinatorResult {
    const run = this.saveRun({ ...fields, spentUsd: this.store.totalCommittedSpendUsd(this.run.runId) });
    return this.result(run, proofs ?? provenGroupOutcomes(this.store, run));
  }
  private result(run: GoalRunRecord, proofs: OutcomeProofRecord[]): GoalCoordinatorResult {
    return this.host.resultOf(run, proofs, { abandonedPaidEffects: this.host.abandonedPaidEffects, quarantinedPatchPath: this.quarantinedPatchPath });
  }
  private event(text: string): void {
    this.host.opts.onEvent?.(`[MODE-A] ${text}`);
  }

  private block(g: GoalGroupRecord, code: GroupDeliveryProblem, detail: string, how: { status?: GoalStatus; problemCode?: ProblemCode; phase?: GoalGroupDeliveryPhase } = {}): void {
    // A repair that has begun needs its text to go on, so nothing about the PR is written over it
    const problem = isAboutOutcomes(g.deliveryProblemCode) && !isAboutOutcomes(code) ? {} : { deliveryProblemCode: code, deliveryProblemDetail: detail };
    this.update(g, { ...problem, ...(how.phase ? { deliveryPhase: how.phase } : {}) });
    this.notes.set(g.groupId, { kind: "blocked", status: how.status ?? "WAITING_FOR_HUMAN", problemCode: how.problemCode ?? "merge-refused", text: detail });
  }
  private wait(g: GoalGroupRecord, kind: "approval" | "open" | "waiting", text: string): void {
    this.notes.set(g.groupId, { kind, status: "WAITING_FOR_HUMAN", problemCode: null, text });
  }

  /** Asked right before a group or a repair begins. Pull requests that are due are still opened and observed: they are finished work. */
  private pauses(ids: string[]): boolean {
    const why = this.host.clock.reason();
    if (why === null) return false;
    this.paused = why;
    for (const id of ids) this.notes.set(id, { kind: "waiting", status: "PAUSED", problemCode: null, text: "it is next, and begins when the goal goes on" });
    return true;
  }

  // --- Git and the provider --------------------------------------------------------------------------------------------

  private get runCmd(): DeliveryRunCmd {
    return this.host.opts.deliveryRunCmd ?? runCommand;
  }
  /** Whatever the provider or the network says no to is a reason to try again later, and no mistake of this program. */
  private outside<T>(work: () => T): T {
    try {
      return work();
    } catch (err) {
      throw err instanceof RunError ? err : new RunError("environment", messageOf(err));
    }
  }
  /** The tip of the base branch on the remote. Fetched once for each round, after verifying the remote still points to the frozen repository. */
  private baseSha(): string {
    if (this.remoteBase === null) {
      this.assertDestination();
      this.remoteBase = this.outside(() => {
        const { remote } = destinationOf(this.run);
        return resolveDeliveryBase(this.rootDir, this.run.baseBranch, "mode_a_prs", { remote, fetchRemote: this.host.opts.fetchRemote, runCmd: this.host.opts.deliveryRunCmd }).baseSha;
      });
    }
    return this.remoteBase;
  }
  private server() {
    const { provider, repository } = destinationOf(this.run);
    return { provider, repository, runCmd: this.host.opts.deliveryRunCmd };
  }
  /** Before anything leaves this computer: a remote can be changed at any time. */
  private assertDestination(): void {
    const { remote, repository } = destinationOf(this.run);
    const now = this.outside(() => resolveEffectiveRemoteIdentity(this.rootDir, remote, this.host.opts.deliveryRunCmd));
    if (now !== repository) throw new RunError("merge-refused", `Remote '${remote}' is '${now}' now, but the PRs of this goal go to '${repository}'. Nothing was pushed.`);
  }
  private remoteTip(branch: string): string | null {
    const { remote } = destinationOf(this.run);
    const listed = this.runCmd(["git", "ls-remote", "--heads", remote, `refs/heads/${branch}`], { cwd: this.rootDir });
    if (listed.exitCode !== 0) throw new RunError("environment", `git ls-remote failed: ${listed.stderr.toString().trim()}`);
    return listed.stdout.toString().split(/\s+/)[0] || null;
  }
  /** Exactly this commit, and never with force: what somebody else pushed there stays. */
  private push(branch: string, sha: string): void {
    this.assertDestination();
    if (this.remoteTip(branch) === sha) return;
    const { remote } = destinationOf(this.run);
    const pushed = this.runCmd(["git", "push", remote, `${sha}:refs/heads/${branch}`], { cwd: this.rootDir });
    if (pushed.exitCode === 0) return;
    const said = pushed.stderr.toString().trim();
    throw new RunError(/\(non-fast-forward\)|\(fetch first\)/.test(said) ? "merge-refused" : "environment", `git push of '${branch}' failed: ${said}`);
  }

  // --- One round after another -------------------------------------------------------------------------------------------

  async deliver(): Promise<GoalCoordinatorResult> {
    try {
      if (this.run.deliveryPhase === "post_merge_verifying") return await this.verifyWholeGoal();
      if (this.inputs) this.adoptEarlierGroups();
      for (;;) {
        await this.freeRound();
        if (this.groups.every((g) => this.isDone(g)) && !this.changed) return await this.finalMergeBarrier();
        if (this.inputs && this.adoptEarlierGroups()) continue; // What builds on an artifact is known again only once that is there
        if (!(await this.paidRound())) return this.stop(this.summary());
      }
    } catch (err) {
      if (err instanceof ContainerNotRemovedError || !(err instanceof RunError)) throw err;
      const { status, problemCode, reason } = haltOfError("", err);
      return this.stop({ status, problemCode, problemDetail: reason });
    }
  }

  /** Nothing in here starts an agent. In the order of the plan, so what builds on a group finds it as it is now. */
  private async freeRound(): Promise<void> {
    this.remoteBase = null;
    this.paused = null;
    this.lookAtFiles();
    for (const group of this.groups) {
      const { id } = group;
      this.notes.delete(id);
      this.conflicts.delete(id);
      if (isArtifactOnlyEngine(group.engine)) {
        await this.lookAtArtifact(group);
        continue;
      }
      try {
        await this.deliverGroup(id);
      } catch (err) {
        if (err instanceof ContainerNotRemovedError || !(err instanceof RunError)) throw err;
        const { status, problemCode, reason } = haltOfError(id, err);
        this.block(this.group(id)!, "DELIVERY_ERROR", reason, { status, problemCode });
      }
      const halt = this.stopped.get(id);
      if (halt && this.group(id)?.deliveryPhase !== "merged") this.notes.set(id, halt); // Also when its PR is open meanwhile
    }
  }

  /** From the first difference on, nothing is built, published or retargeted any more. */
  private lookAtFiles(): boolean {
    this.changed ??= this.host.changedFiles();
    if (this.changed) this.inputs = null;
    return this.changed === null;
  }

  /** Merged, or completed for a group that has nothing to merge. */
  private isDone(group: GoalGroupSpec): boolean {
    const g = this.group(group.id);
    return isArtifactOnlyEngine(group.engine) ? g?.status === "completed" : g?.deliveryPhase === "merged";
  }

  // --- Groups that only leave an artifact ----------------------------------------------------------------------------------

  /** All of it that costs nothing: an artifact that was made before still counts, or a command makes it. A spike that has to run waits for its turn. */
  private async lookAtArtifact(group: GoalGroupSpec): Promise<void> {
    const halt = this.stopped.get(group.id);
    if (halt) this.notes.set(group.id, halt);
    if (halt || !this.inputs) return;
    try {
      const row = this.group(group.id);
      if (row?.status === "completed") {
        if (!(await this.lostArtifact(group, row))) return;
        this.store.upsertGroup({ ...buildFields(row), status: "failed" }); // Nothing may be built on it until it is there again
      }
      const base = this.baseFor(group);
      if ("waiting" in base) return void this.notes.set(group.id, { kind: "waiting", status: "WAITING_FOR_HUMAN", problemCode: null, text: base.waiting });
      if (this.reuseEarlier(group, base.baseSha) || group.engine !== "code-node" || !this.lookAtFiles()) return;
      const stale = this.staleInputOf(group);
      if (stale) return void this.notes.set(group.id, { kind: "waiting", status: "WAITING_FOR_HUMAN", problemCode: null, text: stale.waiting });
      if (this.pauses([group.id])) return;
      this.haltGroups([await this.makeArtifact(group, base)]);
    } catch (err) {
      if (err instanceof ContainerNotRemovedError || !(err instanceof RunError)) throw err;
      this.haltGroups([haltOfError(group.id, err)]);
    }
    const stopped = this.stopped.get(group.id);
    if (stopped) this.notes.set(group.id, stopped);
  }

  private readersOf(id: string): GoalGroupSpec[] {
    return this.groups.filter((g) => (g.depends_on ?? []).some((d) => d.from === id && d.reason === "artifact"));
  }
  /** Whether something was begun with this artifact that is not simply made again. An artifact that was made from it counts once that is used itself, or is all there will be. */
  private isUsed(id: string): boolean {
    return this.readersOf(id).some((reader) => {
      const row = this.group(reader.id);
      if (!isArtifactOnlyEngine(reader.engine)) return Boolean(row?.deliveryBranchName || row?.status === "completed");
      return row?.status === "completed" && (this.readersOf(reader.id).length === 0 || this.isUsed(reader.id));
    });
  }

  /** Why an artifact that is there is not what its group would leave on the base as it is now. `waiting`: nobody can tell yet. Null: it is. */
  private outdated(group: GoalGroupSpec, row: GoalGroupRecord): { again: string } | { waiting: string } | null {
    const artifact = savedArtifactOf(this.store, row);
    if (!artifact.ok) return { again: artifact.reason };
    const { baseTreeSha, inputIdentitySha } = artifact.meta;
    // Another value of an allowed variable can give another result
    if (inputIdentitySha !== artifactInputIdentity(group, row.groupHash, baseTreeSha, this.host.contained)) return { again: "Its environment has changed." };
    const base = this.baseFor(group);
    if ("waiting" in base) return base;
    if (this.treeOf(base.baseSha) !== baseTreeSha) return { again: `It was made from other files than ${short(base.baseSha)} has.` };
    return this.hashAt(group, base.baseSha) === row.groupHash ? null : { again: "What it builds on has changed." };
  }

  /**
   * Asked right before a group is begun, so that it never gets an artifact of files that were replaced since: one that nothing
   * was built on yet has to fit the base branch as it is now, or it is made again first. That can cost money, so an artifact
   * that nobody is about to read is left alone. What is returned says why the group has to wait. Null: it can begin.
   */
  private staleInputOf(group: GoalGroupSpec): { waiting: string; again: boolean } | null {
    const inputs = new Set<string>();
    const add = ({ depends_on }: GoalGroupSpec): void => {
      for (const { from, reason } of depends_on ?? []) {
        if (reason !== "artifact" || inputs.has(from) || !isArtifactOnlyEngine(this.spec(from).engine)) continue;
        inputs.add(from);
        add(this.spec(from));
      }
    };
    add(group);
    for (const input of this.groups.filter((g) => inputs.has(g.id))) {
      const row = this.group(input.id);
      if (row?.status !== "completed" || this.isUsed(input.id)) continue;
      const why = this.outdated(input, row);
      if (!why) continue;
      if ("waiting" in why) return { waiting: `it waits for the artifact of '${input.id}', and ${why.waiting}`, again: false };
      this.event(`The artifact of group '${input.id}' has to be made again before '${group.id}' reads it. ${why.again}`);
      this.store.upsertGroup({ ...buildFields(row), status: "failed" }); // Nothing may be built on it until it is there again
      return { waiting: `it waits for '${input.id}', whose artifact has to be made again`, again: true };
    }
    return null;
  }

  /**
   * Whether the artifact of a completed group has to be made for the groups that depend on it. Not once one of them was begun:
   * then its bytes are those that were used. A command can bring them back when they are gone; a spike would say something else.
   */
  private async lostArtifact(group: GoalGroupSpec, row: GoalGroupRecord): Promise<boolean> {
    const artifact = savedArtifactOf(this.store, row);
    if (!this.isUsed(group.id)) {
      const isFree = group.engine === "code-node" && this.readersOf(group.id).length > 0;
      // A spike is paid for, so whether the base moved is asked when somebody is about to read its report
      const hasItsInputs = artifact.ok && artifact.meta.inputIdentitySha === artifactInputIdentity(group, row.groupHash, artifact.meta.baseTreeSha, this.host.contained);
      const why = isFree || !hasItsInputs ? this.outdated(group, row) : null;
      if (!why || "waiting" in why) return false;
      this.event(`The artifact of group '${group.id}' has to be made again. ${why.again}`);
      return true;
    }
    // What a command or spike produced on this computer, or in another image, must not cross isolation boundaries
    const isFromElsewhere = artifact.ok && (artifact.meta.isolationIdentity ?? HOST_IDENTITY) !== isolationIdentityOf(this.host.contained);
    if (artifact.ok && !isFromElsewhere) return false;
    this.event(`The artifact of group '${group.id}' has to be made again. ${artifact.ok ? "It was made somewhere else than the goal runs now." : artifact.reason}`);
    const refuse = (why: string): never => {
      throw new RunError("check-failed", `Its artifact is not what the groups after it were built on, and ${why}. Put the file back, or plan the goal again.`);
    };
    if (group.engine !== "code-node") return refuse("a proof of concept made in another isolation boundary cannot be reused once downstream groups depend on it");
    if (this.pauses([group.id])) return false; // The next run finds it gone again
    const halt = await this.makeArtifact(group, { baseSha: row.baseSha!, stackParentGroupId: null, stackParentHeadSha: null }, row);
    if (halt) return refuse(`it could not be made again: ${halt.reason.replace(/\.$/, "")}`);
    return false;
  }

  /** What was made under this plan or an earlier one, for the same files, environment and definition. */
  private reuseEarlier(group: GoalGroupSpec, baseSha: string): boolean {
    const run = this.run;
    const groupHash = this.hashAt(group, baseSha);
    const prior = groupHash ? this.store.findCompletedGroupByHash(run.runId, groupHash) : null;
    if (!prior || !isArtifactOnlyEngine(prior.engine) || !reuseArtifact(this.store, run, group, prior, this.treeOf(baseSha), this.host.contained).ok) return false;
    this.completeArtifact({ ...buildFields(prior), planRevision: run.planRevision }, baseSha, savedArtifactOf(this.store, prior));
    this.event(`The artifact of group '${group.id}' is still what it would leave now.`);
    return true;
  }

  private completeArtifact(row: ReturnType<typeof buildFields>, baseSha: string, artifact: ReturnType<typeof savedArtifactOf>): void {
    if (!artifact.ok) throw new RunError("check-failed", artifact.reason);
    const treeSha = this.treeOf(baseSha);
    this.store.upsertGroup({
      ...row, status: "completed", baseSha, headSha: baseSha, treeSha, repairsUsed: 0, artifactDigestsJson: artifactDigestsToJson({ [SELF_ARTIFACT_KEY]: artifact.meta.sha256 }),
      deliveryPhase: "none", deliveryBranchName: null, deliveryWorktreeDir: null, candidateSha: baseSha, candidateTreeSha: treeSha, verifiedBaseSha: baseSha,
    });
  }

  /** Why what is made on the verified commit of the group before it does not count: its branch, or the group, is somewhere else. Null: it is there. */
  private parentMoved({ stackParentGroupId: id, stackParentHeadSha: headSha }: ExecutionBase): string | null {
    if (!id) return null;
    const { candidateSha, deliveryBranchName: branch } = this.group(id) ?? {};
    const tip = branch ? tipOf(this.rootDir, branch) : null;
    if (tip === headSha && candidateSha === headSha) return null;
    return `the branch '${branch}' of group '${id}' is at ${short(tip) || "no commit"}, and ${short(headSha)} was verified. Put it back with 'git update-ref refs/heads/${branch} ${headSha}', and resume.`;
  }

  /** Runs the group on its base, in a copy that its engine throws away. Why it left nothing, or null. With `expected` it has to leave what that row says. */
  private async makeArtifact(group: GoalGroupSpec, base: ExecutionBase, expected?: GoalGroupRecord): Promise<LaneHalt | null> {
    const run = this.run;
    const { baseSha, stackParentGroupId } = base;
    const { runId, planRevision } = run;
    const { opts, store, governor } = this.host;
    const groupHash = expected?.groupHash ?? this.hashAt(group, baseSha);
    if (!groupHash) throw new RunError("environment", `What group '${group.id}' builds on is not in the goal's database.`);
    const refused = (reason: string): LaneHalt => ({ groupId: group.id, status: "WAITING_FOR_HUMAN", problemCode: "merge-refused", reason });
    const movedBefore = this.parentMoved(base); // Before anybody is paid
    if (movedBefore) return refused(movedBefore);
    // Nothing in the copy may move the branch it was made from. Often only the remote has the base branch
    const expectedBranch = stackParentGroupId ? this.group(stackParentGroupId)!.deliveryBranchName! : tipOf(this.rootDir, run.baseBranch) ? run.baseBranch : undefined;
    const initiativeId = `goal-${run.goalId}-${group.id}-${groupHash.slice(0, 6)}`;
    const row = { runId, planRevision, groupId: group.id, groupHash, engine: group.engine, initiativeId, status: "executing" as const, baseSha, headSha: baseSha, treeSha: null, repairsUsed: 0 };
    if (!expected) store.upsertGroup({ ...row, artifactDigestsJson: null });
    const shared = {
      contained: this.host.contained, workDir: this.rootDir, expectedBranch, goalRunId: runId, planRevision, store, governor, group, groupHash, baseSha, onEvent: (msg: string) => opts.onEvent?.(`[${group.id}] ${msg}`),
    };
    let res: ArtifactEngineRunResult;
    try {
      res = group.engine === "code-node"
        ? await runManagedCodeNodeGroup(shared)
        : await runManagedPocGroup({
            ...shared, unattendedGuard: this.host.unattendedGuard, spec: this.inputs!.spec, initiativeId, groupOutcomes: this.outcomesOf(group), cumulativeLimitUsd: run.limitUsd ?? undefined,
            driverId: opts.driverId, roleDrivers: opts.roleDrivers, roleDriverInstances: opts.roleDriverInstances, mockHandler: opts.mockHandler, preset: opts.preset, model: opts.model, effort: opts.effort, maxWallMs: opts.maxWallMs,
            upstreamArtifacts: upstreamArtifactsOf(store, run, group, this.groups), resolverSnapshots: snapshotsFor([group], this.host.resolverSnapshots), attachedSpecialistLenses: specialistLensesFor(store, run, [group.id]),
            steeringNotes: takeSteeringNotes(store, runId, [{ id: group.id, groupIds: [group.id] }]).get(group.id),
          });
    } catch (err) {
      if (err instanceof ContainerNotRemovedError || !(err instanceof RunError)) throw err;
      return haltOfError(group.id, err);
    }
    if (res.status !== "READY_FOR_VERIFICATION" || !res.artifactSha256) {
      const status: GoalStatus = res.status === "BLOCKED" || res.status === "READY_FOR_VERIFICATION" ? "WAITING_FOR_HUMAN" : res.status;
      if (!expected) store.upsertGroup({ ...row, status: status === "WAITING_FOR_HUMAN" ? "executing" : "failed" });
      return { groupId: group.id, status, problemCode: res.problemCode ?? ENGINE_PROBLEMS[res.status], reason: res.reason ?? `it halted with ${res.status}.` };
    }
    const movedMeanwhile = this.parentMoved(base);
    if (movedMeanwhile) return refused(movedMeanwhile);
    if (expected) {
      const again = savedArtifactOf(store, expected);
      return again.ok ? null : { groupId: group.id, status: "WAITING_FOR_HUMAN", problemCode: "check-failed", reason: again.reason };
    }
    const saved = store.upsertGroup({ ...row, status: "completed", artifactDigestsJson: artifactDigestsToJson({ [SELF_ARTIFACT_KEY]: res.artifactSha256 }) });
    this.completeArtifact(row, baseSha, savedArtifactOf(store, saved));
    this.event(`Group '${group.id}' left its artifact (${short(res.artifactSha256)}). It has no branch and no PR.`);
    return null;
  }

  /** Why the whole goal can be neither verified nor delivered: an artifact is not what was saved when its group was completed. Null: all are. */
  private brokenArtifacts(): Halt | null {
    const broken = this.groups.filter((g) => isArtifactOnlyEngine(g.engine)).flatMap(({ id }) => {
      const artifact = savedArtifactOf(this.store, this.group(id));
      return artifact.ok ? [] : [`'${id}' (${artifact.reason.replace(/\.$/, "")})`];
    });
    if (broken.length === 0) return null;
    const problemDetail = `Every group with a PR was merged, but the artifact of ${broken.join(", ")} is not what its group left, so nobody can tell what the goal was built on. Put the file back, and resume.`;
    return { status: "WAITING_FOR_HUMAN", problemCode: "check-failed", problemDetail };
  }

  private async deliverGroup(id: string): Promise<void> {
    let g = this.group(id);
    if (!g || !g.candidateSha || g.deliveryPhase === "none" || g.deliveryPhase === "merged") return;
    if (g.deliveryProblemCode && !isAboutOutcomes(g.deliveryProblemCode)) {
      g = this.update(g, { deliveryProblemCode: null, deliveryProblemDetail: null }); // Whatever still holds is found again below
    }
    if (g.refreshIntentJson && this.inputs && !this.finishRefresh(g)) return;
    g = this.group(id)!;
    if (g.publicationIntentJson && !this.finishPublication(g)) return;
    g = this.group(id)!;
    if (g.retargetIntentJson && this.inputs && !(await this.finishRetarget(g))) return;
    g = this.group(id)!;
    if (g.prId && !this.observe(g)) return;
    if (!this.inputs) return;

    g = this.group(id)!;
    if (g.deliveryProblemCode !== OUTCOME_REPAIR && this.needsRefresh(g) && !this.refresh(g)) return;
    g = this.group(id)!;
    // Before publishing a PR, verify the group's persisted hash still matches current resolver snapshots & upstream inputs!
    if (!g.prId && (g.deliveryPhase === "verified_ready" || g.deliveryPhase === "verifying") && g.baseSha) {
      const currentHash = this.hashAt(this.spec(id), g.baseSha);
      if (currentHash !== null && currentHash !== g.groupHash) {
        this.event(`Group '${id}' was built on an older resolver snapshot or input; rebuilding before delivery.`);
        this.store.upsertGroup({ ...buildFields(g), status: "failed" });
        this.store.updateGroupDelivery(g.runId, g.planRevision, g.groupId, {
          deliveryPhase: "none",
          deliveryBranchName: null,
          deliveryWorktreeDir: null,
          candidateSha: null,
          candidateTreeSha: null,
          verifiedBaseSha: null,
          deliveryProblemCode: null,
          deliveryProblemDetail: null,
        });
        return;
      }
    }
    if ((g.deliveryPhase === "verified_ready" || g.deliveryPhase === "retarget_pending") && !this.isProvenHere(g)) {
      this.event(`Group '${id}' was verified somewhere else than the goal runs now, so it is verified again.`);
      g = this.update(g, { deliveryPhase: "verifying" });
    } else if ((g.deliveryPhase === "verified_ready" || g.deliveryPhase === "retarget_pending") && this.recordingIsDue(g)) {
      this.event(`Group '${id}' has no recording of every browser check, so it is verified again.`);
      g = this.update(g, { deliveryPhase: "verifying" });
    }
    if (g.deliveryPhase === "verifying" && !(await this.verify(g))) return;
    g = this.group(id)!;
    if (g.deliveryPhase === "verified_ready") this.publish(g);
    else if (g.deliveryPhase === "retarget_pending") await this.retarget(g);
  }

  /** Whether the proofs of its candidate are from where the checks would run now. */
  private isProvenHere(g: GoalGroupRecord): boolean {
    const proofs = g.candidateTreeSha ? this.store.listProofsForTree(g.candidateTreeSha, this.inputs!.verificationPlanSha) : [];
    return provenWhereItRunsNow(proofs, this.inputs!.verificationPlan, this.host.contained, this.spec(g.groupId).outcome_ids);
  }

  /** Once in a run for each candidate: what cannot be recorded, or has no room, must not keep the group from being delivered. */
  private recordingIsDue(g: GoalGroupRecord): boolean {
    const key = `${g.groupId}:${g.candidateSha}`;
    if (this.recordedFor.has(key) || !g.candidateTreeSha) return false;
    const { verificationPlan, verificationPlanSha } = this.inputs!;
    const proofs = this.store.listProofsForTree(g.candidateTreeSha, verificationPlanSha);
    return lacksRecording(this.store, proofs, verificationPlan, this.host.opts.recordEvidence, { candidateSha: g.candidateSha, groupId: g.groupId, outcomeIds: this.spec(g.groupId).outcome_ids, contained: this.host.contained });
  }

  // --- Verification of one group ------------------------------------------------------------------------------------------

  /** Only the group's own outcomes, on its own candidate. True: it passed. */
  private async verify(g: GoalGroupRecord): Promise<boolean> {
    if (g.deliveryProblemCode === OUTCOME_REPAIR) return false; // That costs money, so it waits for its turn
    if (g.deliveryProblemCode === OUTCOME_FAILED) {
      const taken = this.takePersonsCommits(g);
      if (!taken) return false;
      g = taken;
    }
    const key = `${g.groupId}:${g.candidateSha}`;
    const verdict = this.judged.get(key);
    if (verdict) {
      this.notes.set(g.groupId, verdict);
      return false;
    }
    this.recordedFor.add(key);
    const { spec, specSha, verificationPlan, verificationPlanSha, executionPlanSha } = this.inputs!;
    const { opts, now } = this.host;
    const verified = await verifyCandidateOutcomes({
      rootDir: this.rootDir, store: this.store, spec, specSha, plan: verificationPlan, verificationPlanSha, executionPlanSha, planRevision: g.planRevision, runId: g.runId,
      candidateSha: g.candidateSha!, verifiedBaseSha: g.verifiedBaseSha, groupId: g.groupId, outcomeIds: this.spec(g.groupId).outcome_ids, noProofCache: opts.noProofCache, now, governor: this.host.governor,
      recordEvidence: opts.recordEvidence, isEscalation: g.repairsUsed >= this.maxRepairs() || !this.spec(g.groupId).output_paths?.length, contained: this.host.contained, onEvent: opts.onEvent,
    });
    if (verified.status === "VERIFIED") {
      this.update(g, { deliveryPhase: g.prId ? "retarget_pending" : "verified_ready", deliveryProblemCode: null, deliveryProblemDetail: null });
      this.event(`Group '${g.groupId}' is verified at ${short(g.candidateSha)}.`);
      return true;
    }
    recordOutcomeFriction(this.store, this.run, "outcome_failure", verified.proofs, { groupId: g.groupId, subjectSha: g.candidateSha! });
    if (verified.status !== "FAILED" || !this.repairIsDue(g, verified.proofs)) this.explainVerdict(g, verified);
    this.judged.set(key, this.notes.get(g.groupId) ?? { kind: "waiting", status: "WAITING_FOR_HUMAN", problemCode: null, text: "its outcomes failed, and a repair is due" });
    return false;
  }

  private maxRepairs(): number {
    return Math.max(0, this.inputs!.spec.policy?.max_task_repairs ?? 2);
  }

  /** Uses up one repair and saves what it is about, in one step and before anything of it runs. False: none may start. */
  private repairIsDue(g: GoalGroupRecord, proofs: OutcomeProofRecord[]): boolean {
    if (g.repairsUsed >= this.maxRepairs() || !this.spec(g.groupId).output_paths?.length) return false;
    const why = failuresIn(proofs);
    this.store.transaction(() => {
      this.store.upsertGroup({ ...buildFields(g), repairsUsed: g.repairsUsed + 1 });
      // The text is part of the hash of the repair, so it has to stay the same until that ends
      this.update(g, { deliveryProblemCode: OUTCOME_REPAIR, deliveryProblemDetail: `Fix failed independent goal outcome(s):\n${why.map((f) => `- ${f}`).join("\n")}` });
    });
    this.event(`Group '${g.groupId}' failed its outcomes; repair ${g.repairsUsed + 1}/${this.maxRepairs()} is due. ${why.join("; ")}`);
    return true;
  }

  private explainVerdict(g: GoalGroupRecord, verified: Awaited<ReturnType<typeof verifyCandidateOutcomes>>): void {
    if (verified.status === "WAITING_FOR_HUMAN") {
      this.wait(g, "approval", `sign off ${verified.awaitingApprovalOutcomes.map((o) => `'sdd goal approve --id ${this.host.goalId} --gate outcome:${o} --group ${g.groupId} --actor <name>'`).join(" and ")} for ${short(g.candidateSha)}`);
      return;
    }
    const why = failuresIn(verified.proofs);
    if (verified.status === "INCONCLUSIVE") {
      this.block(g, OUTCOME_INCONCLUSIVE, `its outcomes gave no clear verdict on ${short(g.candidateSha)}. ${why.join("; ")}`, { status: "INCONCLUSIVE", problemCode: "outcome-inconclusive" });
      return;
    }
    const maxRepairs = this.maxRepairs();
    const scoped = Boolean(this.spec(g.groupId).output_paths?.length);
    this.block(g, OUTCOME_FAILED, `it failed its outcomes on ${short(g.candidateSha)}, ${scoped ? `and its repairs are used up (${g.repairsUsed}/${maxRepairs})` : "and the plan gives it no output_paths, so no repair may start"}. ${why.join("; ")} Fix it on '${g.deliveryBranchName}' yourself, commit, and resume.`, {
      problemCode: scoped && maxRepairs > 0 ? "repair-gave-up" : "outcome-failed",
    });
  }

  /**
   * Of what a person did on the branch of a group that waited for exactly that, the new candidate. It has to go on from the
   * old one, and to stay in the scope of the group. What a failed repair left there is taken back instead. Null: it was refused.
   */
  private takePersonsCommits(g: GoalGroupRecord): GoalGroupRecord | null {
    const { rootDir } = this;
    const tip = tipOf(rootDir, g.deliveryBranchName!);
    if (!tip || tip === g.candidateSha) return g;
    if (this.failedRepairs(g.groupId).some((r) => r.headSha === tip)) {
      this.rewind(g, tip);
      return g;
    }
    const refuse = (why: string): null => {
      this.block(g, "BRANCH_MOVED", `its branch '${g.deliveryBranchName}' moved from ${short(g.candidateSha)} to ${short(tip)}, and ${why}. Put it back with 'git update-ref refs/heads/${g.deliveryBranchName} ${g.candidateSha}', or correct it, and resume.`);
      return null;
    };
    if (!isIn(rootDir, g.candidateSha, tip)) return refuse("does not contain the candidate any more");
    // When they merged the base branch too, the group stands on that commit now
    const before = this.predecessors(g);
    const onBase = before.length > 0 && before.every((p) => p?.deliveryPhase === "merged" && isIn(rootDir, p.mergedSha, tip));
    const verifiedBaseSha = onBase ? runGit(["merge-base", tip, this.baseSha()], rootDir).stdout : g.verifiedBaseSha!;
    const refused = this.outOfScope(g, changesBetween(rootDir, verifiedBaseSha, tip));
    if (refused.length > 0) return refuse(`has changes that the group may not make: ${some(refused)}`);
    this.event(`Group '${g.groupId}' goes on with what a person committed on '${g.deliveryBranchName}' (${short(tip)}).`);
    return this.update(g, {
      candidateSha: tip, candidateTreeSha: this.treeOf(tip), verifiedBaseSha, deliveryPhase: "verifying", deliveryProblemCode: null, deliveryProblemDetail: null,
      ...(onBase && !g.prId ? { stackParentGroupId: null, stackParentHeadSha: null } : {}),
    });
  }

  private treeOf(sha: string): string {
    const tree = runGit(["rev-parse", "--verify", `${sha}^{tree}`], this.rootDir);
    if (!tree.ok) throw new RunError("environment", `Commit ${short(sha)} is not here: ${tree.stderr}`);
    return tree.stdout;
  }
  private repairsOf(groupId: string): GoalGroupRecord[] {
    return this.store.listGroups(this.run.runId).filter((r) => r.groupId !== groupId && ownerOf(r.groupId) === groupId);
  }
  private failedRepairs(groupId: string): GoalGroupRecord[] {
    return this.repairsOf(groupId).filter((r) => r.status !== "completed");
  }

  /** `sdd-full` writes many files of the project's records, and its engine alone knows which. Its changes were reviewed there. */
  private outOfScope(g: GoalGroupRecord, changes: Map<string, string>): string[] {
    const spec = this.spec(g.groupId);
    if (spec.engine === "sdd-full") return [];
    return refusedChanges(changes, {
      initiativeId: g.initiativeId,
      repairInitiativeIds: this.repairsOf(g.groupId).map((r) => r.initiativeId),
      outputPaths: spec.output_paths ?? ["**"],
      protectedPaths: this.protectedPaths(),
      mayChangeNamedDependencyFiles: true,
    });
  }

  // --- A pull request is opened ------------------------------------------------------------------------------------------

  private policyTtlHours(): number | undefined {
    return this.inputs?.spec.policy?.approval_ttl_hours;
  }
  private approved(g: GoalGroupRecord, bindingJson: string): GoalApprovalRecord | null {
    return this.store.hasCurrentApproval({ ...approvalOf(this.run, g, GROUP_PR_GATE_ID, bindingJson), maxTtlHours: this.policyTtlHours() });
  }
  private expired(g: GoalGroupRecord, bindingJson: string): GoalApprovalRecord | null {
    return this.store.expiredApproval({ ...approvalOf(this.run, g, GROUP_PR_GATE_ID, bindingJson), maxTtlHours: this.policyTtlHours() });
  }
  private askForApproval(g: GoalGroupRecord, bindingJson: string, what: string): void {
    const expired = this.expired(g, bindingJson);
    this.wait(g, "approval", `${expired ? `${describeExpired(expired, this.policyTtlHours())} To go on, ` : ""}run 'sdd goal approve --id ${this.host.goalId} --gate ${GROUP_PR_GATE_ID} --group ${g.groupId} --actor <name>' ${what}`);
  }

  /** The manifest, with a hash for every group that depends on the plan alone: most groups are not built yet. */
  private manifest(): GoalDeliveryManifest {
    const { plan, specSha, verificationPlanSha, executionPlanSha } = this.inputs!;
    const run = this.run;
    const hashes: Record<string, string> = {};
    for (const group of this.groups) hashes[group.id] = computeGroupHash(group, hashes, this.effectiveOutcomes());
    return {
      planRevision: run.planRevision, specSha, verificationPlanSha, executionPlanSha, deliveryMode: "mode_a_prs", ...destinationOf(run), baseBranch: run.baseBranch,
      requiredGroupIds: plan.groups.filter((g) => !isArtifactOnlyEngine(g.engine)).map((g) => g.id), // Those that have a pull request
      wholeGoalOutcomeIds: plan.whole_goal_outcome_ids ?? [],
      groups: plan.groups.map((g) => ({ id: g.id, groupHash: hashes[g.id], outcomeIds: g.outcome_ids, dependsOn: g.depends_on ?? [], engine: g.engine })),
      frozenAt: this.host.now().toISOString(),
    };
  }

  private publish(g: GoalGroupRecord): void {
    const run = this.run;
    const at = resolvePublication(this.rootDir, run, this.groups, this.states, g);
    if (at.status === "waiting") return this.wait(g, "waiting", at.detail);
    if (!at.stackParentGroupId && !isIn(this.rootDir, g.verifiedBaseSha, this.baseSha())) {
      // Then the pull request would show commits of others as its own
      return this.block(g, "MERGE_NOT_ON_BASE", `it was built on ${short(g.verifiedBaseSha)}, which is not in '${run.baseBranch}' (${short(this.baseSha())}), so it was not published.`);
    }
    const approval = this.approved(g, at.bindingJson);
    if (!approval) return this.askForApproval(g, at.bindingJson, `to open a ${at.draft ? "draft " : ""}PR of ${short(g.candidateSha)} to '${at.targetBranch}'${at.openData}`);
    if (!this.lookAtFiles()) return;
    this.assertDestination();

    const { provider, repository, remote } = destinationOf(run);
    const { targetBranch, stackParentGroupId, stackParentHeadSha, draft } = at;
    // From here on the plan is frozen, and a crash finds what was about to be opened
    this.store.transaction(() => {
      if (!run.deliveryManifestJson) this.store.freezeDeliveryManifest(run.runId, this.manifest());
      this.saveRun({ deliveryPhase: "groups_active" });
      this.update(g, {
        deliveryPhase: "publishing",
        publicationIntentJson: groupPublicationIntentToJson({
          attempt: g.deliveryAttempt ?? 0, deliveryBranchName: g.deliveryBranchName!, candidateSha: g.candidateSha!, candidateTreeSha: g.candidateTreeSha!, verifiedBaseSha: g.verifiedBaseSha!,
          targetBranch, stackParentGroupId, stackParentHeadSha, draft, provider, repository, remote, approvalId: String(approval.id), createdAt: this.host.now().toISOString(),
        }),
      });
    });
    const publishing = this.group(g.groupId)!;
    if (this.finishPublication(publishing)) this.observe(this.group(g.groupId)!);
  }

  /**
   * Opens the pull request that was about to be opened, or finds the one that a run opened before it was killed. The first
   * try and every later one go the same way: the provider is always asked first. True: the group has one, or may be published anew.
   */
  private finishPublication(g: GoalGroupRecord): boolean {
    const intent = groupPublicationIntentOf(g)!;
    const { deliveryBranchName: sourceBranch, candidateSha, targetBranch } = intent;
    const superseded = supersededPrIdsOf(g);
    const found = this.outside(() => discoverGroupPrsByBranch(this.rootDir, { ...this.server(), sourceBranch }))
      .filter((pr) => pr.sourceRepository === intent.repository && pr.sourceBranch === sourceBranch && !superseded.includes(pr.id));
    if (found.length > 1) {
      this.block(g, "PR_AMBIGUOUS", `branch '${sourceBranch}' has more than one PR (${found.map((pr) => `#${pr.id} ${pr.state}`).join(", ")}), and nobody can tell which one is the group's. Close them, and run 'sdd goal reopen ${this.host.goalId} --group ${g.groupId}'.`);
      return false;
    }
    let pr: { id: string; url: string };
    if (found.length === 1) {
      [pr] = found;
      this.event(`Found PR #${pr.id} of group '${g.groupId}', which an interrupted run opened.`);
    } else {
      if (!this.lookAtFiles()) {
        this.wait(g, "waiting", "its PR was not opened yet");
        return false;
      }
      const at = resolvePublication(this.rootDir, this.run, this.groups, this.states, g);
      const isSame = at.status === "ready" && at.targetBranch === targetBranch && candidateSha === g.candidateSha;
      const isProven = this.isProvenHere(g);
      const needsRecording = this.recordingIsDue(g);
      if (!isSame || !isProven || needsRecording || !this.approved(g, at.bindingJson)) {
        if (isSame && isProven && !needsRecording && this.expired(g, at.bindingJson) && this.remoteTip(sourceBranch) === candidateSha) {
          // Head was already pushed; preserve the publication intent and ask for a fresh approval before opening the PR
          this.askForApproval(g, at.bindingJson, `to finish opening PR for group '${g.groupId}' to '${targetBranch}'`);
          return false;
        }
        this.update(g, { deliveryPhase: "verified_ready", publicationIntentJson: null }); // What was approved is not what would be opened now
        return true;
      }
      this.push(sourceBranch, candidateSha);
      // Revalidate live approval immediately before opening the PR in case it expired during push
      if (!this.approved(g, at.bindingJson)) {
        this.askForApproval(g, at.bindingJson, `to finish opening PR for group '${g.groupId}' to '${targetBranch}'`);
        return false;
      }
      pr = this.outside(() => openGroupPr(this.rootDir, { ...this.server(), remote: intent.remote, sourceBranch, targetBranch, draft: at.draft, ...this.textOfPr(g, at.stackParentGroupId) }));
      this.event(`Opened ${at.draft ? "draft " : ""}PR #${pr.id} of group '${g.groupId}' to '${targetBranch}': ${pr.url}`);
    }
    this.update(g, {
      deliveryPhase: "pr_open", publicationIntentJson: null, prId: pr.id, prUrl: pr.url, prHeadSha: candidateSha, prBaseBranch: targetBranch, prBaseSha: intent.verifiedBaseSha,
      stackParentGroupId: intent.stackParentGroupId, stackParentHeadSha: intent.stackParentHeadSha,
    });
    return true;
  }

  private textOfPr(g: GoalGroupRecord, parentId: string | null): { title: string; body: string } {
    const { spec } = this.inputs!;
    const group = this.spec(g.groupId);
    const lines = [
      `Goal: ${spec.goal}`,
      `Group: ${group.objective}`,
      `Candidate: ${g.candidateSha}`,
      `Verified on: ${g.verifiedBaseSha}`,
      `Verified outcomes: ${group.outcome_ids.join(", ")}`,
      ...(parentId ? [`Stacked on group '${parentId}'. It stays a draft until that one is merged.`] : []),
    ];
    return { title: `${group.title} (${spec.id}/${group.id})`, body: lines.join("\n") };
  }

  // --- A pull request is observed ------------------------------------------------------------------------------------------

  /** Asks the provider and writes down what it says. True: the pull request is open and as this program left it, or was sent on by the provider. */
  private observe(g: GoalGroupRecord, seen?: ObservedGroupPr): boolean {
    const run = this.run;
    const reopen = `'sdd goal reopen ${run.goalId} --group ${g.groupId}'`;
    const pr = seen ?? this.outside(() => observeGroupPr(this.rootDir, { ...this.server(), prId: g.prId! }));
    const it = `PR #${g.prId} (${g.prUrl})`;
    if (!pr) {
      this.block(g, "PR_MISSING", `the provider does not know ${it}, or does not show it to you. If it is gone: ${reopen}.`);
      return false;
    }
    if (pr.state === "merged") {
      this.recordMerge(g, pr);
      return false;
    }
    if (pr.state === "closed") {
      this.block(g, "PR_CLOSED", `${it} was closed without a merge. To open another one: ${reopen}.`);
      return false;
    }
    const intent = this.inputs ? null : groupRetargetIntentOf(g); // Else it was finished before this
    if (pr.headSha !== g.prHeadSha && pr.headSha !== intent?.newHeadSha) {
      this.block(g, "PR_HEAD_DIVERGED", `${it} is at ${short(pr.headSha)}, and ${short(g.prHeadSha)} was verified and approved. Put its branch '${g.deliveryBranchName}' back, or close it and run ${reopen}.`);
      return false;
    }
    const parent = g.stackParentGroupId ? this.group(g.stackParentGroupId) : undefined;
    const parentIsMerged = parent?.deliveryPhase === "merged";
    if (pr.targetBranch !== g.prBaseBranch && pr.targetBranch !== intent?.newTargetBranch) {
      if (!(parentIsMerged && pr.targetBranch === run.baseBranch)) {
        this.block(g, "PR_TARGET_MISMATCH", `${it} goes to '${pr.targetBranch}', and '${g.prBaseBranch}' was approved. Send it back there, or close it and run ${reopen}.`);
        return false;
      }
      // Providers do that when the branch of the group before it is deleted. Nobody has approved it, so it is verified and asked for
      if (g.deliveryPhase === "pr_open") {
        this.update(g, { deliveryPhase: "retarget_pending" });
        this.event(`The provider sent PR #${pr.id} of group '${g.groupId}' to '${run.baseBranch}'. It needs a new approval.`);
      }
    }
    if (parent && !parentIsMerged && g.prBaseBranch !== parent.deliveryBranchName) {
      this.block(g, "PARENT_REOPENED", `${it} goes to '${g.prBaseBranch}', a branch that group '${parent.groupId}' gave up for '${parent.deliveryBranchName}'. It waits until that group is merged, and is sent to '${run.baseBranch}' then.`);
      return false;
    }
    this.wait(g, "open", `${it} to '${pr.targetBranch}' is open${pr.draft ? " as a draft" : ""}`);
    return true;
  }

  /** The provider's word is not enough: a group counts as merged once git shows its merge in the base branch. */
  private recordMerge(g: GoalGroupRecord, pr: ObservedGroupPr): void {
    const { baseBranch } = this.run;
    const { provider, repository } = destinationOf(this.run);
    if (pr.targetBranch !== baseBranch) {
      return this.block(g, "MERGED_INTO_WRONG_TARGET", `PR #${pr.id} (${pr.url}) was merged into '${pr.targetBranch}' and not into '${baseBranch}'. A person has to sort that out: nothing is published again.`);
    }
    const verifiedMergeSha = pr.mergeCommitSha ?? pr.squashCommitSha ?? pr.headSha;
    if (!isIn(this.rootDir, verifiedMergeSha, this.baseSha())) {
      return this.block(g, "MERGE_NOT_ON_BASE", `the provider says that PR #${pr.id} (${pr.url}) is merged, but '${baseBranch}' (${short(this.baseSha())}) does not have ${short(verifiedMergeSha)}. Resume to look again.`);
    }
    if (pr.headSha !== g.prHeadSha && pr.headSha !== g.candidateSha) this.event(`PR #${pr.id} of group '${g.groupId}' was merged at ${short(pr.headSha)}, and not at the approved ${short(g.prHeadSha)}. The check of the whole goal decides.`);
    this.update(g, {
      deliveryPhase: "merged",
      mergedSha: verifiedMergeSha,
      mergeEvidenceJson: groupMergeEvidenceToJson({
        provider, repository, prId: pr.id, prUrl: pr.url, targetBranch: pr.targetBranch, sourceBranch: pr.sourceBranch, headSha: pr.headSha, mergeCommitSha: pr.mergeCommitSha, squashCommitSha: pr.squashCommitSha,
        verifiedMergeSha, observedAt: this.host.now().toISOString(),
      }),
      publicationIntentJson: null, refreshIntentJson: null, retargetIntentJson: null, deliveryProblemCode: null, deliveryProblemDetail: null,
    });
    this.notes.delete(g.groupId);
    this.event(`Group '${g.groupId}' is merged into '${baseBranch}' (${short(verifiedMergeSha)}).`);
  }

  // --- What a group was built on is merged ----------------------------------------------------------------------------------

  /** Only those with a pull request. The others never bring anything into the base branch. */
  private predecessors(g: GoalGroupRecord): Array<GoalGroupRecord | undefined> {
    return [...new Set((this.spec(g.groupId).depends_on ?? []).map((d) => d.from))].filter((id) => !isArtifactOnlyEngine(this.spec(id).engine)).map((id) => this.group(id));
  }
  private mergedPredecessors(g: GoalGroupRecord): GoalGroupRecord[] {
    return this.predecessors(g).filter((p): p is GoalGroupRecord => p?.deliveryPhase === "merged");
  }
  /** All it builds on is in the base branch, but the group itself still stands on the branch of the group before it. */
  private needsRefresh(g: GoalGroupRecord): boolean {
    const before = this.predecessors(g);
    return before.length > 0 && before.every((p) => p?.deliveryPhase === "merged") && before.some((p) => !isIn(this.rootDir, p!.mergedSha, g.verifiedBaseSha!));
  }

  /**
   * Brings the group onto the base branch with a merge commit, never with a rebase, so its pull request only ever goes
   * forward. True: it stands there now and has to be verified again.
   */
  private refresh(known: GoalGroupRecord): boolean {
    const { rootDir } = this;
    const run = this.run;
    const phase = known.prId ? "retarget_pending" : known.deliveryPhase!;
    const taken = this.takePersonsCommits(known);
    if (!taken) return false;
    const g = taken;
    if (!this.needsRefresh(g)) return true;
    const onto = this.baseSha();
    const absent = this.mergedPredecessors(g).filter((p) => !isIn(rootDir, p.mergedSha, onto));
    const stay = (code: GroupDeliveryProblem, detail: string): false => {
      this.block(g, code, detail, { phase });
      return false;
    };
    if (absent.length > 0) return stay("MERGE_NOT_ON_BASE", `'${run.baseBranch}' (${short(onto)}) does not have what ${named(absent.map((p) => p.groupId))} brought there any more.`);
    // One is what every group that is stacked needs, so without a setting that much is allowed
    const maxRefreshes = Math.max(0, this.host.opts.maxBaseRefreshes ?? this.inputs!.spec.policy?.max_base_refreshes ?? 1);
    if ((g.baseRefreshesUsed ?? 0) >= maxRefreshes) {
      return stay("BASE_REFRESH_LIMIT", `what it is built on was merged, and its base refreshes are used up (${g.baseRefreshesUsed}/${maxRefreshes}). Allow another one with --max-base-refreshes, or merge '${run.baseBranch}' into '${g.deliveryBranchName}' yourself, and resume.`);
    }

    // From the commit it was verified on, and not from where the branches parted: a squash merge has the same changes in another
    // commit, and what the base branch took back since has to stay taken back
    const probe = runGit(["merge-tree", "--write-tree", "-X", "no-renames", `--merge-base=${g.verifiedBaseSha}`, g.candidateSha!, onto], rootDir);
    const treeSha = mergedTreeIn(probe.stdout);
    if (!probe.ok || !treeSha) {
      const said = [probe.stderr, probe.stdout.split(/\r?\n/).slice(1).join("\n").trim()].filter(Boolean).join("\n").slice(0, 1_000);
      const detail = `'${run.baseBranch}' (${short(onto)}) cannot be merged into it: ${said || "git merge-tree returned no tree"}.`;
      const mayResolve = treeSha !== null && resolvesConflicts(this.oversight) && g.repairsUsed < this.maxRepairs() && Boolean(this.spec(g.groupId).output_paths?.length);
      if (mayResolve) this.conflicts.set(g.groupId, { onto, phase, detail });
      return stay("MERGE_CONFLICT", `${detail} Merge it into '${g.deliveryBranchName}' yourself, commit, and resume.`);
    }
    const refused = this.deltaProblem(g, onto, treeSha);
    if (refused) return stay("DELTA_VIOLATION", refused);

    const commit = runGit([
      "-c", "user.name=SDD Goal Coordinator", "-c", "user.email=sdd-goal@local",
      "commit-tree", treeSha, "-p", g.candidateSha!, "-p", onto, "-m", `goal(refresh): bring group ${g.groupId} onto ${run.baseBranch} (${short(onto)})`,
    ], rootDir);
    if (!commit.ok) throw new RunError("environment", `git commit-tree failed: ${commit.stderr}`);
    return this.takeRefresh(g, onto, phase, { commitSha: commit.stdout, treeSha });
  }

  /** Why the group must not become what it would be on the base branch. Null when it would be what was reviewed. */
  private deltaProblem(g: GoalGroupRecord, onto: string, treeSha: string): string | null {
    const { rootDir } = this;
    const on = `on '${this.run.baseBranch}' (${short(onto)}) it would`;
    const reviewed = changesBetween(rootDir, g.verifiedBaseSha!, g.candidateSha!);
    const now = changesBetween(rootDir, onto, treeSha);
    const crept = [...now.keys()].filter((file) => !reviewed.has(file)).map((file) => `'${file}'`);
    if (crept.length > 0) return `${on} change files that were not in its reviewed changes: ${some(crept)}. Nothing was merged.`;
    const refused = this.outOfScope(g, now);
    return refused.length > 0 ? `${on} have changes that the group may not make: ${some(refused)}. Nothing was merged.` : null;
  }

  /** Moves the branch of the group to its merge with the base branch, which nobody has yet. */
  private takeRefresh(g: GoalGroupRecord, onto: string, phase: GoalGroupDeliveryPhase, { commitSha, treeSha }: { commitSha: string; treeSha: string }): boolean {
    const { workDir } = this.openLaneAt(g, g.candidateSha!);
    this.quarantineBeforeAdvance(g, workDir, g.candidateSha!, commitSha, "refresh");
    // Before git is touched, so a crash after the merge is recognised and counted once
    const begun = this.update(g, {
      deliveryPhase: phase,
      refreshIntentJson: groupRefreshIntentToJson({
        attempt: g.deliveryAttempt ?? 0, oldCandidateSha: g.candidateSha!, oldVerifiedBaseSha: g.verifiedBaseSha!, newBaseSha: onto, expectedTreeSha: treeSha,
        parentMergedSha: (g.stackParentGroupId && this.group(g.stackParentGroupId)?.mergedSha) || null, createdAt: this.host.now().toISOString(),
      }),
    });
    const moved = advanceBranch(workDir, g.deliveryBranchName!, commitSha, g.candidateSha!);
    if (!moved.ok) {
      this.update(begun, { refreshIntentJson: null });
      throw new RunError("merge-refused", `git did not move '${g.deliveryBranchName}': ${moved.detail}. Resume to try again.`);
    }
    return this.finishRefresh(begun);
  }

  /** Lets agents resolve what git could not merge in `refresh`. Then the group goes on as after any other refresh: it is verified and approved again. */
  private async resolveRefresh(id: string): Promise<LaneHalt | null> {
    const { onto, phase, detail } = this.conflicts.get(id)!;
    const { baseBranch } = this.run;
    const known = this.group(id)!;
    const spec = this.spec(id);
    const stopped = (why: Pick<LaneHalt, "status" | "problemCode" | "reason">): LaneHalt => ({
      ...why, groupId: id, reason: `${detail} No agent resolved it: ${why.reason.replace(/\.$/, "")}. Merge it into '${known.deliveryBranchName}' yourself, commit, and resume.`,
    });
    const resolved = await resolveConflictWithAgents(this.oversight, {
      groupId: id, initiativeId: known.initiativeId, tag: `refresh-${id}`, oursSha: known.candidateSha!, theirsSha: onto, mergeBaseSha: known.verifiedBaseSha!, outputPaths: spec.output_paths ?? [], protectedPaths: this.protectedPaths(),
      commitMessage: `goal(refresh): bring group ${id} onto ${baseBranch} (${short(onto)}) with resolved conflicts`,
      objective: `What others brought into '${baseBranch}' meanwhile. The branch it goes into has the work of one group: ${spec.objective}`,
      useRepair: () => void this.store.upsertGroup({ ...buildFields(this.group(id)!), repairsUsed: known.repairsUsed + 1 }),
    });
    if (!resolved.ok) return stopped(resolved);
    try {
      const g = this.group(id)!;
      const refused = this.deltaProblem(g, onto, resolved.treeSha);
      if (refused) return stopped({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused", reason: refused });
      this.takeRefresh(g, onto, phase, resolved); // When it did not get there, it says why with the group
      return null;
    } catch (err) {
      if (err instanceof ContainerNotRemovedError || !(err instanceof RunError)) throw err;
      return haltOfError(id, err);
    }
  }

  /** What became of a refresh, by where the branch is now. */
  private finishRefresh(g: GoalGroupRecord): boolean {
    const { rootDir } = this;
    const { oldCandidateSha, newBaseSha, expectedTreeSha } = groupRefreshIntentOf(g)!;
    const tip = tipOf(rootDir, g.deliveryBranchName!);
    if (tip === oldCandidateSha) {
      this.update(g, { refreshIntentJson: null });
      return true;
    }
    if (!tip || runGit(["show", "-s", "--format=%P", tip], rootDir).stdout !== `${oldCandidateSha} ${newBaseSha}` || this.treeOf(tip) !== expectedTreeSha) {
      this.block(g, "BRANCH_MOVED", `'${this.run.baseBranch}' was being merged into '${g.deliveryBranchName}', which is at ${short(tip)} now: neither where it was (${short(oldCandidateSha)}) nor that merge. Put it back with 'git update-ref refs/heads/${g.deliveryBranchName} ${oldCandidateSha}', and resume.`);
      return false;
    }
    this.update(g, {
      candidateSha: tip, candidateTreeSha: expectedTreeSha, verifiedBaseSha: newBaseSha, baseRefreshesUsed: (g.baseRefreshesUsed ?? 0) + 1, refreshIntentJson: null, deliveryPhase: "verifying",
      deliveryProblemCode: null, deliveryProblemDetail: null,
      ...(g.prId ? {} : { stackParentGroupId: null, stackParentHeadSha: null }), // Nothing was published there, so there is nothing to send on
    });
    this.event(`Brought group '${g.groupId}' onto '${this.run.baseBranch}' (${short(newBaseSha)}): ${short(oldCandidateSha)} -> ${short(tip)}.`);
    return true;
  }

  // --- A pull request goes to the base branch ---------------------------------------------------------------------------------

  private async retarget(g: GoalGroupRecord): Promise<void> {
    const run = this.run;
    const at = resolvePublication(this.rootDir, run, this.groups, this.states, g);
    if (at.status === "waiting") return this.wait(g, "waiting", at.detail);
    const approval = this.approved(g, at.bindingJson);
    if (!approval) return this.askForApproval(g, at.bindingJson, `to send PR #${g.prId} at ${short(g.candidateSha)} to '${at.targetBranch}'`);
    if (!this.lookAtFiles()) return;
    this.assertDestination();
    const { provider, repository, remote } = destinationOf(run);
    const begun = this.update(g, {
      retargetIntentJson: groupRetargetIntentToJson({
        attempt: g.deliveryAttempt ?? 0, prId: g.prId!, provider, repository, remote, oldTargetBranch: g.prBaseBranch!, newTargetBranch: at.targetBranch, oldHeadSha: g.prHeadSha!, newHeadSha: g.candidateSha!,
        newBaseSha: g.verifiedBaseSha!, parentMergedSha: (g.stackParentGroupId && this.group(g.stackParentGroupId)?.mergedSha) || null, approvalId: String(approval.id), stage: "prepared",
        updatedAt: this.host.now().toISOString(),
      }),
    });
    if (await this.finishRetarget(begun)) this.observe(this.group(g.groupId)!);
  }

  /**
   * Pushes the new head, sends the pull request to its new target and marks it as ready, whatever of that is still to do. Every
   * step looks first at what is so, never at what was planned, so it goes on after a crash at any point. True: all of it is
   * done, or nothing was begun.
   */
  private async finishRetarget(g: GoalGroupRecord): Promise<boolean> {
    let intent = groupRetargetIntentOf(g)!;
    const { oldHeadSha, newHeadSha, oldTargetBranch, newTargetBranch, prId } = intent;
    const branch = g.deliveryBranchName!;
    const reach = (stage: typeof intent.stage) => {
      if (intent.stage === stage) return;
      intent = { ...intent, stage, updatedAt: this.host.now().toISOString() };
      this.update(g, { retargetIntentJson: groupRetargetIntentToJson(intent) });
    };
    for (let tries = 0; ; tries++) {
      const pr = this.outside(() => observeGroupPr(this.rootDir, { ...this.server(), prId }));
      if (!pr || pr.state !== "open") return this.observe(g, pr ?? undefined);
      const stop = (code: GroupDeliveryProblem, detail: string, how = {}): false => {
        this.block(g, code, `PR #${prId} (${g.prUrl}) was being sent to '${newTargetBranch}', and ${detail}`, how);
        return false;
      };
      if (pr.headSha !== oldHeadSha && pr.headSha !== newHeadSha) return stop("PR_HEAD_DIVERGED", `is at ${short(pr.headSha)} now: neither ${short(oldHeadSha)} nor ${short(newHeadSha)}. Put its branch back, and resume.`);
      if (pr.targetBranch !== oldTargetBranch && pr.targetBranch !== newTargetBranch) return stop("PR_TARGET_MISMATCH", `goes to '${pr.targetBranch}' now. Send it to '${newTargetBranch}', and resume.`);
      if (pr.headSha === newHeadSha && pr.targetBranch === newTargetBranch && !pr.draft) break;
      if (tries > 3) {
        return stop("RETARGET_UNCONFIRMED", "the provider does not show that yet. Resume to look again.", { status: "ENVIRONMENT_FAILURE", problemCode: "environment" });
      }
      if (tries > 1) {
        await Bun.sleep(1_000); // Providers need a moment after a push
      }
      if (!this.isProvenHere(g) || this.recordingIsDue(g)) {
        if (pr.headSha !== newHeadSha) {
          this.update(g, { retargetIntentJson: null });
          return true;
        }
        g = this.update(g, { deliveryPhase: "verifying" });
        if (!(await this.verify(g))) return false;
        g = this.group(g.groupId)!;
      }
      const checkRetargetApproval = (): { status: "ok"; bindingJson: string } | { status: "expired" } | { status: "changed" } => {
        const at = resolvePublication(this.rootDir, this.run, this.groups, this.states, g);
        const isSame = at.status === "ready" && at.targetBranch === newTargetBranch && newHeadSha === g.candidateSha;
        if (isSame && this.expired(g, at.bindingJson)) {
          // The intent stays: without it, the head that was pushed already would look like somebody else's
          this.askForApproval(g, at.bindingJson, `to finish sending PR #${prId} at ${short(newHeadSha)} to '${newTargetBranch}'`);
          return { status: "expired" };
        }
        if (!isSame || !this.approved(g, at.bindingJson)) {
          this.update(g, { retargetIntentJson: null });
          return { status: "changed" }; // Asked for again
        }
        return { status: "ok", bindingJson: at.bindingJson };
      };
      const beforePush = checkRetargetApproval();
      if (beforePush.status === "expired") return false;
      if (beforePush.status === "changed") return true;
      const pushed = this.remoteTip(branch);
      if (pushed !== newHeadSha) {
        if (pushed !== oldHeadSha) return stop("PR_HEAD_DIVERGED", `its branch '${branch}' is at ${short(pushed) || "nothing"} on the remote. Put it back, and resume.`);
        // Re-check immediately before pushing after remoteTip lookup
        const rightBeforePush = checkRetargetApproval();
        if (rightBeforePush.status === "expired") return false;
        if (rightBeforePush.status === "changed") return true;
        this.push(branch, newHeadSha);
      }
      if (intent.stage === "prepared") reach("head_pushed");
      if (pr.targetBranch !== newTargetBranch || pr.draft) {
        class RetargetApprovalLost extends Error {
          constructor(readonly outcome: "expired" | "changed") {
            super(outcome);
          }
        }
        try {
          retargetGroupPr(this.rootDir, {
            ...this.server(),
            remote: intent.remote,
            prId,
            newTargetBranch: pr.targetBranch === newTargetBranch ? undefined : newTargetBranch,
            markReady: pr.draft,
            beforeMutate: () => {
              const live = checkRetargetApproval();
              if (live.status !== "ok") throw new RetargetApprovalLost(live.status);
            },
          });
        } catch (err) {
          if (err instanceof RetargetApprovalLost) return err.outcome === "changed";
          throw err instanceof RunError ? err : new RunError("environment", messageOf(err));
        }
      }
      reach("target_updated");
    }
    reach("confirmed");
    this.update(g, {
      deliveryPhase: "pr_open", prHeadSha: newHeadSha, prBaseBranch: newTargetBranch, prBaseSha: intent.newBaseSha, stackParentGroupId: null, stackParentHeadSha: null, retargetIntentJson: null,
    });
    this.event(`PR #${prId} of group '${g.groupId}' goes to '${newTargetBranch}' at ${short(newHeadSha)} now.`);
    return true;
  }

  // --- Groups are built -----------------------------------------------------------------------------------------------------

  private effectiveOutcomes(): EffectiveOutcomes {
    const { spec, verificationPlan } = this.inputs!;
    return Object.fromEntries(spec.expected_outcomes.map((intent) => [intent.id, { intent, binding: verificationPlan.bindings.find((b) => b.outcome_id === intent.id) }]));
  }
  private outcomesOf(group: GoalGroupSpec) {
    return this.inputs!.spec.expected_outcomes.filter((o) => group.outcome_ids.includes(o.id));
  }
  /** With what is in the artifacts it builds on. Null when a group it needs was not begun, or has left nothing that can be trusted, so nobody can tell. */
  private hashAt(group: GoalGroupSpec, baseSha: string): string | null {
    const artifacts = (group.depends_on ?? []).filter((d) => d.reason === "artifact");
    const before = artifacts.map(({ from }) => [from, this.group(from)?.groupHash] as const);
    const known = before.filter((entry): entry is readonly [string, string] => entry[1] !== undefined);
    if (known.length < before.length) return null;
    if (artifacts.some(({ from }) => isArtifactOnlyEngine(this.spec(from).engine) && !savedArtifactOf(this.store, this.group(from)).ok)) return null;
    return computeGroupHash(group, Object.fromEntries(known), this.effectiveOutcomes(), this.digestsAt(artifacts, baseSha), snapshotDigestsOf(this.host.resolverSnapshots));
  }
  private digestsAt(edges: Array<{ from: string; ref: string }>, sha: string): Record<string, string> {
    const digestOf = (from: string, ref: string) =>
      isArtifactOnlyEngine(this.spec(from).engine) ? requireArtifactOf(this.store, this.run, from).meta.sha256 : this.host.artifactDigestAt(this.rootDir, sha, ref, this.spec(from).output_paths);
    return Object.fromEntries(edges.map(({ from, ref }) => [artifactEdgeKey(from, ref), digestOf(from, ref)]));
  }

  /**
   * After another plan was approved, a group that is still the same goes on under it, with its branch, its edits and its
   * findings. It is verified again: what the checks are can be new. Before the first pull request only; then the plan is frozen.
   * True: there was one.
   */
  private adoptEarlierGroups(): boolean {
    const run = this.run;
    if (run.deliveryManifestJson) return false;
    let adopted = false;
    for (const group of this.groups) {
      if (isArtifactOnlyEngine(group.engine) || this.group(group.id)?.deliveryBranchName) continue; // Artifacts are looked at when their group is ready
      const earlier = this.store.listGroups(run.runId).filter((g) => g.groupId === group.id && g.planRevision !== run.planRevision && g.deliveryBranchName && g.baseSha && commitExists(this.rootDir, g.baseSha));
      const same = earlier.findLast((g) => this.hashAt(group, g.baseSha!) === g.groupHash);
      if (!same) continue;
      const { runId, planRevision: fromRevision, groupId } = same;
      const patch = same.candidateSha ? { deliveryPhase: "verifying" as const, deliveryProblemCode: null, deliveryProblemDetail: null } : {};
      this.store.transaction(() => {
        this.store.adoptGroupToRevision({ runId, fromRevision, toRevision: run.planRevision, group: { ...same, ...patch } });
        // Its branch belongs to the new row alone, also when the earlier plan comes back
        this.store.updateGroupDelivery(runId, fromRevision, groupId, { deliveryPhase: "none", deliveryBranchName: null, deliveryWorktreeDir: null, candidateSha: null, candidateTreeSha: null, verifiedBaseSha: null });
        this.store.upsertGroup({ ...buildFields(same), status: "failed" });
      });
      this.event(`Group '${groupId}' is the same as before the plan changed, and goes on.`);
      adopted = true;
    }
    return adopted;
  }

  /** What a group would be built on now, or why it has to wait. */
  private baseFor(group: GoalGroupSpec): ExecutionBase | { waiting: string } {
    const { states } = this;
    const base = resolveModeAGroupExecutionBase({ groups: this.groups }, group.id, states.values(), this.baseSha());
    if (base.status === "waiting") return { waiting: `it waits for ${named(base.waitingOnGroupIds)} (${base.reason})` };
    const absent = [...new Set((group.depends_on ?? []).map((d) => d.from))].filter((id) => {
      const before = states.get(id);
      return before?.deliveryPhase === "merged" && !isIn(this.rootDir, before.mergedSha, base.baseSha);
    });
    if (absent.length === 0) return base;
    return { waiting: base.stackParentGroupId ? `it waits until '${base.stackParentGroupId}' has what ${named(absent)} brought into '${this.run.baseBranch}', or is merged too` : `'${this.run.baseBranch}' does not have what ${named(absent)} brought there` };
  }

  /** Opens the folder of a group with its branch at `trustedSha`, or one saved step after it. Anything else was put there by somebody, and nobody reviewed it. */
  private openLaneAt(g: GoalGroupRecord, trustedSha: string | null, key = g): { workDir: string; headSha: string } {
    const { rootDir, store, host } = this;
    const lane = laneOfDelivery(g);
    if (!lane) throw new RunError("environment", `Group '${g.groupId}' has no branch in the goal's database.`);
    const { branchName } = lane;
    const tip = tipOf(rootDir, branchName);
    const from = key.baseSha!;
    if (tip && !isIn(rootDir, from, tip)) throw new RunError("merge-refused", `Branch '${branchName}' does not contain ${short(from)} any more, where the work on it began. Put it back with 'git update-ref refs/heads/${branchName} ${trustedSha ?? from}', and resume.`);
    if (tip && !recoverHead({ store, key, workDir: rootDir, tip, trustedSha: trustedSha ?? undefined })) {
      throw new RunError("merge-refused", `Branch '${branchName}' moved from ${short(trustedSha)} to ${short(tip)}, and nobody has reviewed that. Keep what you need of it, put the branch back with 'git update-ref refs/heads/${branchName} ${trustedSha}', and resume.`);
    }
    const headSha = tip ?? (trustedSha && commitExists(rootDir, trustedSha) ? trustedSha : from);
    host.governor.assertDiskHeadroom(rootDir);
    const workDir = openLane(rootDir, lane, headSha);
    const left = quarantineAndResetCoordinatorWorktree(lane.worktreeDir, (tag, content) => store.writeQuarantinePatch(tag, content), `resume-${g.runId}-${g.groupId}`, branchName);
    if (left.hadDirtyFiles) {
      this.quarantinedPatchPath ??= left.quarantinePatchPath;
      this.event(`Quarantined ${left.dirtyFiles.length} file(s) that were left in the folder of group '${g.groupId}' -> ${left.quarantinePatchPath}`);
    }
    return { workDir, headSha };
  }

  /** Saves ignored or assume-unchanged files in `workDir` that `reset --hard` to `toSha` would otherwise overwrite. */
  private quarantineBeforeAdvance(g: GoalGroupRecord, workDir: string, fromSha: string, toSha: string, tagPrefix: string): void {
    const touched = new Set(changesBetween(workDir, fromSha, toSha).keys());
    const lookForHidden = (): LeftoverPatch[] =>
      [ignoredInTheWay(workDir, fromSha, toSha), editedPatch(workDir, fromSha, editedBytes(workDir, fromSha, touched))].filter((left) => left !== null);
    const hidden = lookForHidden();
    for (const { kind, files, patch } of hidden) {
      const saved = this.store.writeQuarantinePatch(`${tagPrefix}-${kind}-${g.groupId}`, patch);
      this.quarantinedPatchPath ??= saved;
      this.event(`Quarantined ${files.length} file(s) that git ${kind === "ignored" ? "ignores" : "takes for unchanged"} and that '${tagPrefix}' for group '${g.groupId}' overwrites: ${files.join(", ")} -> ${saved}`);
    }
    if (hidden.length > 0 && (runGit(["status", "--porcelain"], workDir).stdout || !samePatches(hidden, lookForHidden()))) {
      throw new RunError("merge-refused", `somebody changed files in ${workDir} while what was there was being saved.`);
    }
  }

  /** Takes the branch back to the candidate, from what a repair left there that gave up. */
  private rewind(g: GoalGroupRecord, tip: string): void {
    const { workDir } = this.openLaneAt(g, tip);
    this.quarantineBeforeAdvance(g, workDir, tip, g.candidateSha!, "rewind");
    const moved = advanceBranch(workDir, g.deliveryBranchName!, g.candidateSha!, tip);
    if (!moved.ok) throw new RunError("merge-refused", `git did not move '${g.deliveryBranchName}': ${moved.detail}. Resume to try again.`);
  }

  /** Writes down what the group is built on and where, and opens its folder there. */
  private begin(group: GoalGroupSpec): Job {
    const run = this.run;
    let row = this.group(group.id);
    if (!row?.deliveryBranchName) {
      const base = this.baseFor(group);
      if ("waiting" in base) throw new RunError("merge-refused", base.waiting);
      const groupHash = this.hashAt(group, base.baseSha);
      if (!groupHash) throw new RunError("environment", `What group '${group.id}' builds on is not in the goal's database.`);
      const lane = newDeliveryLane(run.goalId, run.runId, group.id, groupHash);
      if (tipOf(this.rootDir, lane.branchName)) throw new RunError("merge-refused", `Branch '${lane.branchName}' already exists, and this run did not make it. Rename or delete it, and resume.`);
      row = this.store.upsertGroup({
        runId: run.runId, planRevision: run.planRevision, groupId: group.id, groupHash, engine: group.engine, initiativeId: `goal-${run.goalId}-${group.id}-${groupHash.slice(0, 6)}`,
        status: "executing", baseSha: base.baseSha, headSha: base.baseSha, treeSha: null, repairsUsed: 0,
        deliveryPhase: "none", deliveryAttempt: 0, deliveryBranchName: lane.branchName, deliveryWorktreeDir: lane.worktreeDir,
        stackParentGroupId: base.stackParentGroupId, stackParentHeadSha: base.stackParentHeadSha,
      });
    }
    // `sdd-full` commits its own checkpoints without a note of each, so only where it began is known
    const { workDir, headSha } = this.openLaneAt(row, group.engine === "direct-fix" ? row.headSha : null);
    row = this.store.upsertGroup({ ...buildFields(this.group(group.id)!), status: "executing", headSha });
    return { row, spec: group, owner: group.id, workDir, branchName: row.deliveryBranchName!, headSha };
  }

  /** Takes up the repair that is saved with the group. Until it ends it stays the same one, whatever interrupts it. */
  private beginRepair(g: GoalGroupRecord): Job {
    const owner = this.spec(g.groupId);
    const id = repairIdOf(g.groupId, g.repairsUsed);
    const spec: GoalGroupSpec = {
      id, title: `Outcome repair #${g.repairsUsed} of ${owner.title}`, engine: "direct-fix", objective: g.deliveryProblemDetail ?? "", output_paths: owner.output_paths, outcome_ids: owner.outcome_ids,
    };
    let row = this.group(id);
    if (!row) {
      const tip = tipOf(this.rootDir, g.deliveryBranchName!);
      if (tip && this.failedRepairs(g.groupId).some((r) => r.headSha === tip)) this.rewind(g, tip);
      row = this.store.upsertGroup({
        runId: g.runId, planRevision: g.planRevision, groupId: id, groupHash: computeGroupHash(spec, {}, this.effectiveOutcomes()), engine: "direct-fix", initiativeId: `${g.initiativeId}-repair-${g.repairsUsed}`,
        status: "executing", baseSha: g.candidateSha!, headSha: g.candidateSha!, treeSha: null, repairsUsed: 0,
      });
    }
    const { workDir, headSha } = this.openLaneAt(g, row.headSha, row);
    row = this.store.upsertGroup({ ...buildFields(this.group(id)!), status: "executing", headSha });
    return { row, spec, owner: g.groupId, workDir, branchName: g.deliveryBranchName!, headSha };
  }

  /** What was settled in the code the builder starts from: in the groups before this one, and in earlier repairs of it. */
  private findingsFor({ row, owner }: Job) {
    const { runId, planRevision, groupId, initiativeId } = row;
    const inCode = new Set<string>();
    const add = (id: string): void => {
      if (inCode.has(id)) return;
      inCode.add(id);
      for (const { from } of this.spec(id).depends_on ?? []) add(from);
    };
    add(owner);
    // By the branch of its group: after a squash merge the base branch has the code of a build and not its commit
    const builds = this.store.listGroups(runId).filter((b) => b.status === "completed" && b.groupId !== groupId && inCode.has(ownerOf(b.groupId)) && isIn(this.rootDir, b.headSha, this.group(ownerOf(b.groupId))?.candidateSha ?? ""));
    const settled = this.store.listSettledFindingsByBuildShas(runId, builds.map((b) => b.headSha!)).map((f) => (f.filePath ? `[${f.filePath}] ${f.summary}` : f.summary));
    return {
      settledFindingsContext: settled.length > 0 ? settled : undefined,
      onSettledBlockingFindings: (items: SettledEngineFinding[]) => this.store.appendProvisionalFindings(runId, planRevision, groupId, initiativeId, items),
    };
  }

  private overBudget(): Note | null {
    const { runId, limitUsd } = this.run;
    const spentUsd = this.store.totalCommittedSpendUsd(runId);
    if (limitUsd === null || spentUsd < limitUsd) return null;
    return { kind: "blocked", status: "BUDGET_EXCEEDED", problemCode: "budget", text: `it needs an agent, and committed spend ($${spentUsd.toFixed(2)}, including ${this.host.abandonedPaidEffects} abandoned interrupted call(s)) reached limit $${limitUsd.toFixed(2)}. To allow more: --max-cost <usd>.` };
  }

  /** Builds what can be built now. False: nothing can, or nothing may. */
  private async paidRound(): Promise<boolean> {
    if (this.paidWorkIsOver || !this.inputs) return false;
    const free = this.groups.filter((g) => !this.stopped.has(g.id));
    const broken = free.map((g) => this.group(g.id)).find((g) => g?.deliveryProblemCode === OUTCOME_REPAIR);
    let isAnyMadeAgain = false;
    const ready = free.filter((group) => {
      const g = this.group(group.id);
      if (g?.status === "completed") return false;
      if (g?.deliveryBranchName) return true;
      const base = this.baseFor(group);
      const stale = "waiting" in base ? { waiting: base.waiting, again: false } : this.staleInputOf(group);
      if (stale) this.notes.set(group.id, { kind: "waiting", status: "WAITING_FOR_HUMAN", problemCode: null, text: stale.waiting });
      isAnyMadeAgain ||= stale?.again ?? false;
      return !stale;
    });
    if (isAnyMadeAgain) return true; // First the next free round: a command can bring it back for nothing
    // A command costs nothing, so it is no reason to ask for money. It ran already when it could
    const paid = ready.filter((g) => g.engine !== "code-node");
    const conflicted = free.map((g) => g.id).find((id) => this.conflicts.has(id));
    if (!conflicted && !broken && paid.length === 0) return false;
    const next = [...new Set([...(conflicted ? [conflicted] : []), ...(broken ? [broken.groupId] : []), ...paid.map((g) => g.id)])];
    if (this.pauses(next)) return false;
    const over = this.overBudget();
    if (over) {
      for (const id of next) this.notes.set(id, over);
      return false;
    }
    if (!this.lookAtFiles()) return false;
    this.saveRun({ status: "EXECUTING", problemCode: null, problemDetail: null });

    const halts: LaneHalt[] = [];
    const jobs: Job[] = [];
    /** Set when something else than building took this round, or stopped it. */
    let only = conflicted ? await this.resolveRefresh(conflicted) : broken ? await this.observeRepair(broken) : null;
    // Only the groups that are ready count, so one that waits for a merge does not hold up those behind it
    const others = new Set(this.groups.filter((g) => !paid.includes(g)).map((g) => g.id));
    const refExistsAtBase = (ref: string) => this.host.refExistsAt(this.rootDir, this.baseSha(), ref);
    const batch = conflicted || broken ? [] : nextBatch(paid, others, this.host.maxParallelGroups, { allGroups: this.groups, refExistsAtBase });
    const spike = batch.find((g) => g.engine === "poc"); // Alone: nothing is built next to it
    if (spike) only = await this.runSpike(spike);
    if (only) halts.push(only);
    const open = (id: string, work: () => Job) => {
      try {
        jobs.push(work());
      } catch (err) {
        if (err instanceof ContainerNotRemovedError || !(err instanceof RunError)) throw err;
        halts.push(haltOfError(id, err));
      }
    };
    if (conflicted || only || spike) {
      // Nothing is built in this round
    } else if (broken) open(broken.groupId, () => this.beginRepair(broken));
    else {
      for (const group of batch) open(group.id, () => this.begin(group));
    }
    if (jobs.length > 1) this.event(`Building ${jobs.length} groups at the same time: ${named(jobs.map((j) => j.owner))}.`);
    const guidance = this.guidanceFor(jobs);
    halts.push(...(await this.buildAll(jobs, guidance)));
    const finished = jobs.filter((job) => job.row.groupId === job.owner && !halts.some((h) => h.groupId === job.owner));
    const observed = await observeFinished(this.oversight, finished.map(({ owner, spec: group }) => {
      const { candidateSha, repairsUsed } = this.group(owner)!;
      return { group, sha: candidateSha!, repairsUsed, maxRepairs: this.maxRepairs() };
    }));
    if (observed) halts.push(observed);
    this.haltGroups(halts);
    this.saveRun({ spentUsd: this.store.totalCommittedSpendUsd(this.run.runId) });
    return true;
  }

  private haltGroups(halts: Array<LaneHalt | null>): void {
    for (const halt of halts.filter((h) => h !== null)) {
      this.stopped.set(halt.groupId, { kind: "blocked", status: halt.status, problemCode: halt.problemCode, text: halt.reason });
      // What a person has to look at is about one group. Without money, a login or a disk no other one gets further either
      if (halt.status !== "WAITING_FOR_HUMAN") this.paidWorkIsOver = true;
    }
  }

  private async runSpike(group: GoalGroupSpec): Promise<LaneHalt | null> {
    try {
      const base = this.baseFor(group);
      if ("waiting" in base) throw new RunError("merge-refused", base.waiting);
      return await this.makeArtifact(group, base);
    } catch (err) {
      if (err instanceof ContainerNotRemovedError || !(err instanceof RunError)) throw err;
      return haltOfError(group.id, err);
    }
  }

  /**
   * Whether the observer lets the repair that is due begin. When it does not, the repair is not counted, and the group waits
   * for a person like one without repairs. A repair that has begun is not looked at again.
   */
  private async observeRepair(g: GoalGroupRecord): Promise<LaneHalt | null> {
    if (this.group(repairIdOf(g.groupId, g.repairsUsed))) return null;
    const ordinalOf = (r: GoalGroupRecord) => Number(/_(\d+)__$/.exec(r.groupId)![1]);
    const repaired = this.repairsOf(g.groupId).filter((r) => r.planRevision === g.planRevision && r.baseSha).sort((a, b) => ordinalOf(a) - ordinalOf(b));
    const halt = await observeBeforeRepair(this.oversight, {
      groups: [this.spec(g.groupId)], candidates: [...repaired.map((r) => r.baseSha!), g.candidateSha!], repairsUsed: g.repairsUsed - 1, maxRepairs: this.maxRepairs(), branchName: g.deliveryBranchName!,
    });
    if (halt?.status === "WAITING_FOR_HUMAN") {
      this.store.transaction(() => {
        this.store.upsertGroup({ ...buildFields(g), repairsUsed: g.repairsUsed - 1 });
        this.update(g, { deliveryProblemCode: OUTCOME_FAILED, deliveryProblemDetail: halt.reason });
      });
    }
    return halt;
  }

  /** Looked up for all jobs before the first one starts, so that each of them gets a note for the whole goal. */
  private guidanceFor(jobs: Job[]): Map<Job, Guidance> {
    const readerOf = ({ row, owner }: Job) => ({ id: row.groupId, groupIds: [owner] });
    const isRepair = ({ row, owner }: Job) => row.groupId !== owner;
    const notes = takeSteeringNotes(this.store, this.run.runId, jobs.filter((job) => !isRepair(job)).map(readerOf));
    return new Map(jobs.map((job) => {
      if (!isRepair(job)) return [job, { steeringNotes: notes.get(job.row.groupId), attachedSpecialistLenses: specialistLensesFor(this.store, this.run, [job.owner]) }];
      const { guidance, consume } = guidanceForRepair(this.oversight, readerOf(job));
      consume();
      return [job, guidance];
    }));
  }

  /** Returns when all have ended, with why some of them did not finish. */
  private async buildAll(jobs: Job[], guidance: Map<Job, Guidance>): Promise<LaneHalt[]> {
    const abort = new AbortController();
    const bell = budgetBell();
    let active = jobs.length;
    const settled = await Promise.allSettled(jobs.map(async (job) => {
      try {
        const halt = await this.build(job, {
          ...guidance.get(job),
          maxParallel: jobs.length > 1 ? this.host.maxParallelGroups : undefined, activeLanes: () => active, signal: abort.signal, onWaitForBudget: bell.wait, onSettled: bell.ring,
        });
        if (halt && halt.status !== "WAITING_FOR_HUMAN") abort.abort();
        return halt;
      } catch (err) {
        abort.abort();
        throw err;
      } finally {
        active--;
        bell.ring(); // The others have larger shares now
      }
    }));
    const broken = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
    if (broken) throw broken.reason;
    return settled.flatMap((s) => (s.status === "fulfilled" && s.value ? [s.value] : []));
  }

  /** A repair goes on without an artifact that is gone: the group was built, and this is only to read. */
  private upstreamFor({ row, owner }: Job) {
    const spec = this.spec(owner);
    const isLost = (from: string) => isArtifactOnlyEngine(this.spec(from).engine) && !savedArtifactOf(this.store, this.group(from)).ok;
    const depends_on = row.groupId === owner ? spec.depends_on : spec.depends_on?.filter((d) => !isLost(d.from));
    return upstreamArtifactsOf(this.store, this.run, { ...spec, depends_on }, this.groups);
  }

  private async build(job: Job, lane: Guidance & Pick<DirectFixEngineOptions, "maxParallel" | "activeLanes" | "signal" | "onWaitForBudget" | "onSettled">): Promise<LaneHalt | null> {
    const { row, spec, owner, workDir, branchName } = job;
    const { opts, store, governor, dependencyGuard } = this.host;
    const { spec: goal, verificationPlan } = this.inputs!;
    const { runId, planRevision, groupId, initiativeId } = row;
    const isRepair = groupId !== owner;
    const planned = this.spec(owner); // The definition of a repair does not name lenses and what it builds on
    const saved = () => buildFields(store.getGroup(runId, planRevision, groupId)!);
    const common = {
      ...lane, contained: this.host.contained, unattendedGuard: this.host.unattendedGuard, upstreamArtifacts: this.upstreamFor(job), resolverSnapshots: snapshotsFor([planned], this.host.resolverSnapshots), groupFileHints: planned.file_hints,
      attachedSpecialistLenses: [...new Set([...(planned.specialist_lenses ?? []), ...(lane.attachedSpecialistLenses ?? [])])],
      ...this.findingsFor(job), workDir, expectedBranch: branchName, goalRunId: runId, spec: goal, plan: verificationPlan, planRevision, store, governor, initiativeId, dependencyGuard,
      groupOutcomes: this.outcomesOf(spec), approvedOutputPaths: spec.output_paths, cumulativeLimitUsd: this.run.limitUsd ?? undefined,
      driverId: opts.driverId, roleDrivers: opts.roleDrivers, roleDriverInstances: opts.roleDriverInstances, mockHandler: opts.mockHandler, preset: opts.preset, model: opts.model, effort: opts.effort,
      maxWallMs: opts.maxWallMs, allowSameVendorReview: opts.allowSameVendorReview, reviewTieBreaker: opts.reviewTieBreaker, onEvent: (msg: string) => opts.onEvent?.(`[${owner}] ${msg}`),
    };
    let res: FactoryEngineRunResult;
    try {
      if (spec.engine === "direct-fix") {
        res = await runManagedDirectFixGroup({ ...common, group: spec, groupHash: row.groupHash, explicitBaseSha: row.baseSha!, trustedHeadSha: job.headSha, requireApprovedOutputPaths: isRepair });
      } else {
        this.host.seedInitiative({ workDir, branchName }, initiativeId, { title: spec.title, text: spec.objective, message: `seed group ${groupId} (${initiativeId})` });
        res = await runManagedFactoryEngine({
          ...common, groupId, groupObjective: spec.objective, initialRepairsUsed: row.repairsUsed,
          onRepairConsumed: (repairsUsed) => void store.upsertGroup({ ...saved(), repairsUsed }),
        });
      }
    } catch (err) {
      if (err instanceof ContainerNotRemovedError || !(err instanceof RunError)) throw err;
      return haltOfError(owner, err); // The row says how far it got, and the next run goes on there
    }

    const { candidateSha, candidateTreeSha, repairsUsed } = res;
    if (res.status !== "READY_FOR_VERIFICATION" || !candidateSha || !candidateTreeSha) {
      const status: GoalStatus = res.status === "BLOCKED" || res.status === "READY_FOR_VERIFICATION" ? "WAITING_FOR_HUMAN" : res.status;
      const problemCode = isRepair && res.problemCode === "no-change" ? "repair-gave-up" : (res.problemCode ?? ENGINE_PROBLEMS[res.status]);
      const reason = res.reason ?? `it halted with ${res.status}.`;
      // A verdict on the work ends a repair: trying the same one again would pay for repairs that nobody counts
      const ended = isRepair && res.status === "BLOCKED" && needsChange({ code: problemCode });
      store.transaction(() => {
        store.upsertGroup({ ...saved(), status: ended || status !== "WAITING_FOR_HUMAN" ? "failed" : "executing", repairsUsed: isRepair ? repairsUsed : Math.max(repairsUsed, saved().repairsUsed) });
        if (ended) this.update(this.group(owner)!, { deliveryProblemCode: OUTCOME_FAILED, deliveryProblemDetail: reason });
      });
      return { groupId: owner, status, problemCode, reason: isRepair ? `its repair stopped: ${reason}` : reason };
    }

    const before = this.group(owner)!;
    const baseSha = isRepair ? before.verifiedBaseSha! : row.baseSha!;
    const refused = this.outOfScope(before, changesBetween(this.rootDir, baseSha, candidateSha));
    if (refused.length > 0) return { groupId: owner, status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope", reason: `it is finished on '${branchName}', but has changes that the group may not make: ${some(refused)}. Change the group in plan.yaml and approve the plan.` };
    const made = this.groups.flatMap((g) => (g.depends_on ?? []).filter((d) => d.reason === "artifact" && d.from === groupId));
    store.transaction(() => {
      store.completeGroupWithFindings({ ...saved(), status: "completed", headSha: candidateSha, treeSha: candidateTreeSha, repairsUsed, artifactDigestsJson: isRepair ? null : artifactDigestsToJson(this.digestsAt(made, candidateSha)) }, [], { planRevision, initiativeId });
      this.update(this.group(owner)!, { deliveryPhase: "verifying", candidateSha, candidateTreeSha, verifiedBaseSha: baseSha, deliveryProblemCode: null, deliveryProblemDetail: null });
    });
    this.event(`Group '${owner}' is ${isRepair ? "repaired" : "finished"} on '${branchName}' (${short(candidateSha)}).`);
    return null;
  }

  // --- All groups are merged -------------------------------------------------------------------------------------------------

  /** Whether git shows every group in this commit of the base branch. The ones that are missing. */
  private missingIn(sha: string): string[] {
    return this.required().filter((g) => !groupMergeEvidenceOf(g) || !isIn(this.rootDir, g.mergedSha, sha)).map((g) => g.groupId);
  }
  private required(): GoalGroupRecord[] {
    const ids = deliveryManifestOf(this.run)?.requiredGroupIds ?? this.groups.filter((g) => !isArtifactOnlyEngine(g.engine)).map((g) => g.id);
    return ids.map((id) => {
      const g = this.group(id);
      if (!g) throw new RunError("environment", `Group '${id}' has to be delivered and is not in the goal's database.`);
      return g;
    });
  }

  private async finalMergeBarrier(): Promise<GoalCoordinatorResult> {
    this.remoteBase = null;
    const tip = this.baseSha();
    const missing = this.missingIn(tip);
    if (missing.length > 0) {
      const problemDetail = `Every group was merged, but '${this.run.baseBranch}' (${short(tip)}) does not have the merge of ${named(missing)}. Somebody took it back. Bring it there again, and resume.`;
      return this.stop({ status: "WAITING_FOR_HUMAN", problemCode: "merge-refused", problemDetail });
    }
    const broken = this.brokenArtifacts();
    if (broken) return this.stop(broken);
    this.saveCheckpoint(tip);
    return this.verifyWholeGoal();
  }

  /** The commit to verify, and that the project's own tests are owed on it: nobody has seen exactly these files together. */
  private saveCheckpoint(mergedSha: string): void {
    const { runId, baseBranch } = this.run;
    const groups = this.required();
    const now = this.host.now().toISOString();
    this.store.recordPostMergeCheckpoint(runId, {
      mergedSha,
      evidence: { mergedSha, baseBranch, remote: destinationOf(this.run).remote, groupMergeShas: Object.fromEntries(groups.map((g) => [g.groupId, g.mergedSha!])), verifiedAt: now },
      pendingCombinationJson: pendingCombinationToJson({
        treeSha: this.treeOf(mergedSha), outputPaths: [...new Set(this.groups.flatMap((g) => g.output_paths ?? []))].sort(), groupIds: groups.map((g) => g.groupId).sort(), passedTreeSha: null, updatedAt: now,
      }),
    });
  }

  /** Every outcome and the project's tests on the merged commit. Whatever the verdict is, no group is ever built again. */
  private async verifyWholeGoal(): Promise<GoalCoordinatorResult> {
    if (!this.inputs) return this.stop(this.summary());
    const { rootDir } = this;
    // This can be days after the last group was merged: a person had to sign off
    const broken = this.brokenArtifacts();
    if (broken) return this.stop(broken);
    let run = this.run;
    if (run.mergedSha && !commitExists(rootDir, run.mergedSha)) this.baseSha(); // Fetches it
    // What failed there can only be put right by another commit on the base branch
    if (run.mergedSha && run.problemCode && FAILED_ON_BASE.includes(run.problemCode)) {
      const tip = this.baseSha();
      if (tip !== run.mergedSha && isIn(rootDir, run.mergedSha, tip) && this.missingIn(tip).length === 0) {
        this.event(`'${run.baseBranch}' went on from ${short(run.mergedSha)} to ${short(tip)}. Verifying the whole goal there.`);
        this.saveCheckpoint(tip);
        run = this.run;
      }
    }
    const { mergedSha } = run;
    if (!mergedSha || !commitExists(rootDir, mergedSha)) throw new RunError("environment", `The merged commit ${short(mergedSha) || "of the goal"} is not here, and '${run.baseBranch}' does not have it.`);

    const { spec, specSha, verificationPlan, verificationPlanSha, executionPlanSha } = this.inputs;
    const verified = await verifyCandidateOutcomes({
      rootDir, store: this.store, spec, specSha, plan: verificationPlan, verificationPlanSha, executionPlanSha, planRevision: run.planRevision, candidateSha: mergedSha, runId: run.runId, groupId: null,
      noProofCache: this.host.opts.noProofCache, now: this.host.now, governor: this.host.governor,
      recordEvidence: this.host.opts.recordEvidence, isEscalation: true, contained: this.host.contained, onEvent: this.host.opts.onEvent, // No group is built any more, so a person has to look
    });
    const stay = (halt: Halt) => this.stop({ deliveryPhase: "post_merge_verifying", postMergeTreeSha: verified.treeSha, ...halt }, verified.proofs);
    const waiting = (problemCode: ProblemCode, problemDetail: string) => stay({ status: "WAITING_FOR_HUMAN", problemCode, problemDetail });
    if (verified.status === "WAITING_FOR_HUMAN") {
      return waiting("other", `Every group is merged. The whole goal needs a sign-off of its own on ${short(mergedSha)}: ${verified.awaitingApprovalOutcomes.map((o) => `'sdd goal approve --id ${run.goalId} --gate outcome:${o} --actor <name>'`).join(", ")}.`);
    }
    if (verified.status !== "VERIFIED") {
      recordOutcomeFriction(this.store, run, "post_merge_failure", verified.proofs, { subjectSha: mergedSha });
      const why = failuresIn(verified.proofs).join("; ");
      return waiting(verified.status === "INCONCLUSIVE" ? "outcome-inconclusive" : "outcome-failed", `Every group is merged, but the whole goal is ${verified.status} on ${short(mergedSha)} of '${run.baseBranch}'. ${why} Fix it on '${run.baseBranch}', and resume.`);
    }
    const combination = await this.host.settleCombination(run, mergedSha);
    if (combination.halt) {
      this.host.recordCombinationFriction(run, combination.halt, mergedSha);
      return stay(combination.halt);
    }

    this.remoteBase = null;
    const tip = this.baseSha();
    if (tip !== mergedSha && (!isIn(rootDir, mergedSha, tip) || this.missingIn(tip).length > 0)) {
      return waiting("merge-refused", `The whole goal was verified on ${short(mergedSha)}, but '${run.baseBranch}' (${short(tip)}) does not have all of it any more. Bring it there again, and resume.`);
    }
    const brokenMeanwhile = this.brokenArtifacts();
    if (brokenMeanwhile) return stay(brokenMeanwhile);
    for (const g of this.store.listGroups(run.runId)) if (g.deliveryWorktreeDir) removeLaneFolder(rootDir, g.deliveryWorktreeDir);
    const { runId } = run;
    const delivered = this.store.finishRun({
      ...this.run, deliveryPhase: "delivered", status: "DELIVERED", postMergeTreeSha: verified.treeSha, pendingCombinationJson: null, problemCode: null, problemDetail: null, spentUsd: this.store.totalCommittedSpendUsd(runId),
    }, verified.proofs);
    return this.result(delivered, verified.proofs);
  }

  // --- What the run ends with ---------------------------------------------------------------------------------------------------

  private summary(): Halt {
    const lines = this.groups.flatMap(({ id }) => {
      const g = this.group(id);
      const note = this.notes.get(id);
      const done = g?.deliveryPhase === "merged" ? "merged" : g?.status === "completed" && isArtifactOnlyEngine(g.engine) ? "its artifact is ready" : null;
      return [`Group '${id}': ${note?.text ?? done ?? "it waits for its turn"}`];
    });
    const problemDetail = lines.map((line) => (line.endsWith(".") ? line : `${line}.`)).join(" ") || null;
    if (this.changed) {
      const frozen = this.run.deliveryManifestJson !== null;
      const why = frozen
        ? `${this.changed} The plan is frozen since the first PR was published, so nothing is built, published or retargeted until the files are back as they were. PRs are still observed.`
        : `${this.changed} Run the goal again, to have the new plan approved.`;
      return { status: "WAITING_FOR_HUMAN", problemCode: "settings", problemDetail: [why, problemDetail].filter(Boolean).join(" ") };
    }
    if (this.paused) return { status: "PAUSED", problemCode: null, problemDetail: [this.paused, problemDetail].filter(Boolean).join(" ") };
    const notes = [...this.notes].map(([groupId, note]) => ({ groupId, ...note }));
    const worst = decisiveHalt(notes.filter((n) => n.kind === "blocked").map((n) => ({ groupId: n.groupId, status: n.status, problemCode: n.problemCode ?? "other", reason: n.text })));
    if (worst?.status === "PAUSED") return { status: worst.status, problemCode: null, problemDetail: [worst.reason, problemDetail].join(" ") };
    if (worst) return { status: worst.status, problemCode: worst.problemCode, problemDetail };
    const isWaiting = notes.some((n) => n.kind === "approval") || !notes.some((n) => n.kind === "open");
    return { status: isWaiting ? "WAITING_FOR_HUMAN" : "PR_OPEN", problemCode: null, problemDetail };
  }
}

const FAILED_ON_BASE: ProblemCode[] = ["outcome-failed", "outcome-inconclusive", "tests-failed", "check-failed"];

const ENGINE_PROBLEMS: Record<FactoryEngineRunResult["status"], ProblemCode> = {
  READY_FOR_VERIFICATION: "other",
  WAITING_FOR_HUMAN: "other",
  PAUSED_VENDOR_LIMIT: "vendor-limit",
  BUDGET_EXCEEDED: "budget",
  ENVIRONMENT_FAILURE: "environment",
  BLOCKED: "review-blocked",
};

/** Takes the goal as far as it gets without a person. The caller holds the owner lock. */
export const runModeAGoal = (host: ModeAHost): Promise<GoalCoordinatorResult> => new ModeA(host).deliver();

// --- What a person decides about one group -----------------------------------------------------------------------------------

function requireGroup(store: GoalStore, run: GoalRunRecord, groups: Array<{ id: string }>, groupId: string | undefined, what: string): GoalGroupRecord {
  const ids = named(groups.map((g) => g.id));
  if (!groupId) throw new RunError("settings", `${what} of goal '${run.goalId}' is about one group, because each has a PR of its own. Name it with --group: ${ids}.`);
  if (!groups.some((g) => g.id === groupId)) throw new RunError("settings", `Goal '${run.goalId}' has no group '${groupId}'. It has ${ids}.`);
  const group = store.getGroup(run.runId, run.planRevision, groupId);
  if (!group) throw new RunError("settings", `Group '${groupId}' was not built yet.`);
  return group;
}

/** `gate_open_pr` and `outcome:<id>` of a goal with a pull request for each group. The caller holds the owner lock and has compared the goal's files with the run. */
export function approveModeAGate(opts: {
  rootDir: string; store: GoalStore; run: GoalRunRecord; plan: GoalExecutionPlan; gateId: string; actor: string; groupId?: string; notes?: string; ttlHours?: number; expectSha?: string; deliveryRunCmd?: DeliveryRunCmd;
}): GoalApprovalRecord {
  const { rootDir, store, run, plan, gateId, actor, groupId, notes, ttlHours, expectSha } = opts;
  if (gateId.startsWith("outcome:")) {
    const outcomeId = gateId.slice("outcome:".length);
    if (!groupId) {
      if (run.deliveryPhase !== "post_merge_verifying" || !run.mergedSha) {
        throw new RunError("settings", `The whole goal can be signed off once every group is merged, and not in '${run.deliveryPhase}'. To sign off one group, name it with --group.`);
      }
      assertExpectedCandidate(expectSha, run.mergedSha, `goal '${run.goalId}'`);
      // As `verifyWholeGoal` asks for it: nothing that was said about a group counts here
      return store.recordApproval({
        goalId: run.goalId, runId: run.runId, gateId, groupId: null, actor, candidateSha: run.mergedSha, planRevision: run.planRevision, specSha: run.specSha,
        verificationPlanSha: run.verificationPlanSha, executionPlanSha: run.executionPlanSha, notes,
      });
    }
    const group = requireGroup(store, run, plan.groups, groupId, `'${gateId}'`);
    if (!plan.groups.find((g) => g.id === groupId)?.outcome_ids.includes(outcomeId)) throw new RunError("settings", `Outcome '${outcomeId}' is none of group '${groupId}'.`);
    if (group.deliveryPhase === "merged" || !group.candidateSha || !group.verifiedBaseSha) throw new RunError("settings", `Group '${groupId}' has no candidate to sign off (${group.status}, delivery: ${group.deliveryPhase}).`);
    assertExpectedCandidate(expectSha, group.candidateSha, `group '${groupId}'`);
    return store.recordApproval({ ...approvalOf(run, group, gateId), actor, notes });
  }
  if (gateId !== GROUP_PR_GATE_ID) throw new RunError("settings", `Goal '${run.goalId}' opens a PR for each group, so '${gateId}' does nothing there. Approve '${GROUP_PR_GATE_ID}' with --group.`);

  const group = requireGroup(store, run, plan.groups, groupId, `'${gateId}'`);
  assertExpectedCandidate(expectSha, group.candidateSha, `group '${group.groupId}'`);
  const at = resolvePublication(rootDir, run, plan.groups, statesOf(store, run), group);
  if (at.status === "waiting") throw new RunError("settings", `Cannot approve '${gateId}' for group '${group.groupId}': ${at.detail}.`);
  const { remote, repository } = destinationOf(run);
  let now: string;
  try {
    now = resolveEffectiveRemoteIdentity(rootDir, remote, opts.deliveryRunCmd);
  } catch (err) {
    throw new RunError("environment", messageOf(err));
  }
  if (now !== repository) throw new RunError("settings", `Remote '${remote}' is '${now}' now, but the PRs of this goal go to '${repository}'.`);
  return store.recordApproval({ ...approvalOf(run, group, gateId, at.bindingJson), actor, notes, ttlHours });
}

/**
 * The way out when the pull request of one group is closed: the group goes back to its verified candidate and gets another
 * branch, so the next one is never taken for the old one. All other groups stay as they are. The caller holds the owner lock.
 */
export function reopenModeAGroup(opts: { rootDir: string; store: GoalStore; run: GoalRunRecord; groupId?: string; deliveryRunCmd?: DeliveryRunCmd }): GoalRunRecord {
  const { rootDir, store, run, deliveryRunCmd: runCmd } = opts;
  const manifest = deliveryManifestOf(run);
  if (!manifest) throw new RunError("settings", `Goal '${run.goalId}' has not published a PR yet, so there is nothing to reopen.`);
  const group = requireGroup(store, run, manifest.groups, opts.groupId, "Reopening the delivery");
  const { groupId } = group;
  const resume = `Resume the goal: sdd goal resume ${run.goalId}`;
  if (group.deliveryPhase === "merged") throw new RunError("settings", `Group '${groupId}' is merged (${short(group.mergedSha)}), so its delivery cannot be reopened.`);
  if (!group.prId && !group.publicationIntentJson) throw new RunError("settings", `Group '${groupId}' has no PR, so there is nothing to reopen.`);
  if (group.refreshIntentJson) throw new RunError("settings", `Group '${groupId}' was being brought onto '${run.baseBranch}'. ${resume}, and reopen it after that.`);

  // Nobody may have looked since it was merged, and an interrupted run can have opened one that is not saved
  const { provider, repository } = manifest;
  const known = supersededPrIdsOf(group);
  let prs: ObservedGroupPr[];
  try {
    const own = group.prId ? observeGroupPr(rootDir, { provider, repository, prId: group.prId, runCmd }) : null;
    // Also when there is none: GitLab says the same to who may not see it, and this throws then
    const others = discoverGroupPrsByBranch(rootDir, { provider, repository, sourceBranch: group.deliveryBranchName!, runCmd });
    prs = [...(own ? [own] : []), ...others.filter((pr) => pr.sourceRepository === repository && pr.id !== group.prId && !known.includes(pr.id))];
  } catch (err) {
    throw new RunError("environment", `Cannot tell what became of the PR of group '${groupId}', so nothing was changed: ${messageOf(err)}`);
  }
  const merged = prs.find((pr) => pr.state === "merged");
  if (merged) throw new RunError("settings", `PR #${merged.id} (${merged.url}) is merged into '${merged.targetBranch}'. ${resume}`);
  const open = prs.filter((pr) => pr.state === "open");
  if (open.length > 0) throw new RunError("settings", `PR ${open.map((pr) => `#${pr.id} (${pr.url})`).join(", ")} is still open. Close it first, or it could be merged next to the new one.`);

  const deliveryAttempt = (group.deliveryAttempt ?? 0) + 1;
  const lane = newDeliveryLane(run.goalId, run.runId, groupId, group.groupHash, deliveryAttempt);
  const tip = tipOf(rootDir, lane.branchName);
  if (tip && tip !== group.candidateSha) throw new RunError("merge-refused", `Branch '${lane.branchName}' already exists at ${short(tip)}. Rename or delete it, and try again.`);
  const made = tip ? { ok: true, stderr: "" } : runGit(["update-ref", `refs/heads/${lane.branchName}`, group.candidateSha!, ""], rootDir);
  if (!made.ok) throw new RunError("environment", `git did not make the branch '${lane.branchName}': ${made.stderr}`);
  if (group.deliveryWorktreeDir) removeLaneFolder(rootDir, group.deliveryWorktreeDir);

  const gaveUp = [...(group.prId ? [group.prId] : []), ...prs.map((pr) => pr.id)];
  return store.transaction(() => {
    store.updateGroupDelivery(run.runId, run.planRevision, groupId, {
      supersededPrIdsJson: supersededPrIdsToJson([...new Set([...known, ...gaveUp])]),
      deliveryAttempt, deliveryBranchName: lane.branchName, deliveryWorktreeDir: lane.worktreeDir,
      deliveryPhase: group.deliveryPhase === "verifying" ? "verifying" : "verified_ready", // Only what was verified may be published
      prId: null, prUrl: null, prHeadSha: null, prBaseBranch: null, prBaseSha: null, publicationIntentJson: null, retargetIntentJson: null,
      ...(group.deliveryPhase === "verifying" ? {} : { deliveryProblemCode: null, deliveryProblemDetail: null }),
    });
    for (const child of store.listGroups(run.runId, run.planRevision)) {
      if (child.deliveryPhase === "merged" || child.deliveryProblemCode === OUTCOME_REPAIR || !child.prId || child.prBaseBranch !== group.deliveryBranchName) continue;
      store.updateGroupDelivery(run.runId, run.planRevision, child.groupId, {
        deliveryProblemCode: "PARENT_REOPENED", deliveryProblemDetail: `PR #${child.prId} goes to '${group.deliveryBranchName}', which group '${groupId}' gave up. It waits until that group is merged.`,
      });
    }
    store.recordFrictionEvent({
      goalId: run.goalId, runId: run.runId, groupId, eventKind: "goal_reopen", problemCode: group.deliveryProblemCode, preventableAt: "guard", metadata: { planRevision: run.planRevision, deliveryMode: "mode_a_prs", deliveryAttempt },
    });
    return store.upsertRun({
      ...store.getRun(run.goalId)!,
      status: "WAITING_FOR_HUMAN",
      problemCode: null,
      problemDetail: `Group '${groupId}' is reopened${gaveUp.length > 0 ? ` (before: PR ${[...new Set(gaveUp)].map((id) => `#${id}`).join(", ")})` : ""} and goes to a new branch '${lane.branchName}'. It needs a new approval: 'sdd goal approve --id ${run.goalId} --gate ${GROUP_PR_GATE_ID} --group ${groupId} --actor <name>'. Then resume the goal.`,
    });
  });
}
