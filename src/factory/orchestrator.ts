import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { generateSolutionArchitectureDoc, syncAdrsFromContext } from "../architecture-docs.ts";
import { buildCommentPolicyPromptNote, runCommentPolicyCheck } from "../comment-check.ts";
import { compileProject } from "../compiler.ts";
import { type ProtectedChangePolicy } from "../guardrails.ts";
import { refreshContextGraph } from "../context-graph.ts";
import { sumTokenUsages, withProjectPricing } from "../cost-tracker.ts";
import { runPostRunSelfImprove } from "../evolve.ts";
import { FIX_LOCAL_FILES, type FixReview, fixDiff, fixReviewTask, isFix, measureFix, openNotes, recordFixChange } from "../fix.ts";
import { evaluateStageGate, evaluateStaticReviewArtifacts, type GatekeeperStage, stageCheckRecord } from "../gatekeeper.ts";
import { checkInputsHygiene } from "../inputs-hygiene.ts";
import { computeInputsFingerprint } from "../inputs-manifest.ts";
import { loadProject, resolveEffectiveGates, whyPersonMerges } from "../loader.ts";
import { checkCrossVendorReview, configuredRoleDriver, configuredRoleDrivers, findModelProblems, lookUpLatest, type RoleFlag, resolveRoleDriver, resolveRoleModel, TOOL_DEFAULT } from "../models.ts";
import { withFactoryObserver } from "../observe-factory.ts";
import { captureFactoryFailureReplay } from "../qa-evidence.ts";
import { runCommand } from "../run-command.ts";
import { assertContainedDriver, type ContainedExecutionContext, type ContainmentRequest, ContainerNotRemovedError, describeContained, enforcementTierOf, preflightContainedPlan, resolveContainedPolicy, sandboxConfigOf, SandboxUnavailableError } from "../sandbox/contained.ts";
import { inContainedRun } from "../sandbox/host-guard.ts";
import type { SandboxConfig } from "../sandbox/runner.ts";
import { TRUTH_MAP } from "../goal/truth-map.ts";
import { runSkillScout } from "../skill-scout.ts";
import { resolveSpecialistLenses } from "../specialist-lenses.ts";
import { markFinished } from "../spend/accuracy.ts";
import { estimateRemainingCost, rememberEstimate } from "../spend/estimate.ts";
import { chooseLimit, type CallKey, SpendLimit, SpendLimitReached } from "../spend/limit.ts";
import { isPaidDriver, type MeterContext, type MeteredBrief, meterDriver } from "../spend/meter.ts";
import { sliceSpecForTask, writeTaskSpecSlice } from "../spec-slicer.ts";
import { FRAMEWORK_ROOT } from "../framework.ts";
import { isFrameworkSelfRun, trustedTools, whySelfRunIsRefused } from "../self-run.ts";
import { type AffectedRun, findToolCommand, runToolCapability } from "../tools-runner.ts";
import type {
  AutonomyRung,
  FactoryDriverId,
  FactoryPresetId,
  LoadedProject,
  PullRequestRecord,
  ReviewIssue,
  SddContext,
  SddTask,
  SkillScoutHookStage,
  VcsProviderId,
  VcsTransport,
} from "../types.ts";
import {
  getUnreadBoardSnapshot,
  postBoardGist,
  setBoardActiveRunId,
} from "./context-board.ts";
import { HEAVY_LEASE_ENV, ResourceGovernor } from "./resource-governor.ts";
import { runFactoryDoctor, type McpToolsLister, type ProbeCommandRunner } from "./harness-check.ts";
import { LiveRunTracker } from "./live-state.ts";
import { createDriver, type MockWorkerHandler } from "./drivers/index.ts";
import {
  acquireConcurrencySlot,
  atomicWriteFileSync,
  dispatchWithBackpressure,
  lockedAppendLineSync,
  resolveGlobalStateDir,
  resolveRepoStateDir,
  type ConcurrencySlotHandle,
} from "./concurrency.ts";
import { commitsOf, noteRunError, noticeAftermath } from "./aftermath.ts";
import { keepDecisions, keepOtherInitiatives } from "./decision-guard.ts";
import { isSameRecord, readInside, statInside } from "./leftovers.ts";
import { withoutLocalPaths } from "./local-paths.ts";
import { shorterThanPreset, timeLimits } from "./presets.ts";
import { clearPauseFlag, isPauseRequested } from "./run-supervisor.ts";
import { LOCKFILES } from "./lockfiles.ts";
import { baseOf, isPrIndependentlyMerged, policyOfFolder, reconciliationOfInitiative } from "./merge-policy.ts";
import { type FactoryReconcileResult, reconcileCheckOf } from "./reconcile-gate.ts";
import { noteIncident, recordIncident, recordRunProblems, sanitizeIncidentSample } from "./incidents.ts";
import { agentProblem, knownStage, notInstalled, type ProblemCode, RunError, scopeProblem, type Stage, stageOf } from "./problems.ts";
import {
  appendFactoryRunLog,
  archiveResolvedIssues,
  buildApprovalPackage,
  captureFileFingerprints,
  classifyDiffUndoTier,
  classifyFailureLayer,
  classifyWorkerFailure,
  computeDefectSignature,
  computeStageArtifactSha,
  computeTaskSpecSliceSha,
  computeWorkingTreeDiffSha,
  detectFrozenFenceViolations,
  evaluateDoubtDrivenTriggers,
  evaluateRunBudget,
  extractTargetAndPreservedScope,
  filterEvidenceOnlyDoubtIssues,
  isSandboxNetworkError,
  listChangedFilesAgainstBase,
  listSettledFindings,
  makeActionId,
  reconcileFactoryStateOnStartup,
  rememberRun,
  resolveEffectiveAutonomyRung,
  resolveEffectiveTokenBudgetLimit,
  skipUnchangedRun,
} from "./reliability.ts";
import {
  auditWorktreeDiffScope,
  buildPrSizePromptNote,
  captureWorkspaceMutationSnapshot,
  detectPreImplementationMutations,
  detectUnauthorizedMutations,
  evaluatePrSizeBudget,
  measureGitDiffBudget,
  PRE_IMPLEMENTATION_STAGES,
  type WorkspaceMutationSnapshot,
  type DiffFileChange,
  type ScopeViolation,
  normalizeScopePath,
  matchesAllowedOutputPath,
} from "./scope-guard.ts";
import { clearHeldUserFiles, hasFactoryChanges, holdBackUserFiles, listHeldProjectFiles, listUncommittedUserFiles } from "./user-changes.ts";
import { approveGate, DEFAULT_MAX_FIX_CYCLES, persistContext, planNextFactoryAction } from "./state-machine.ts";
import { evaluateTrustCalibration, recordTrustOutcome } from "./trust-ledger.ts";
import { cameToVerdict, classifyReviewConvergence, runReviewTieBreaker } from "./review-convergence.ts";
import { BLOCKER_CALIBRATION, INPUTS_THAT_COUNT, REPAIR_IT_ELSEWHERE, SETTLE_COMPLETELY } from "./review-rules.ts";
import type { FactoryRunResult, FactoryTimelineEntry, TokenUsage, WorkerBrief, WorkerDriver, WorkerResult } from "./types.ts";
import { createVcsAdapter, stampVerificationAttestation, type VcsAdapter } from "./vcs/index.ts";
import {
  acquireInitiativeWorktree,
  affectedSince,
  captureWorktreeTreeSha,
  cleanupTaskWorktree,
  createTaskWorktree,
  currentBranch,
  isGitRepoWithCommit,
  listWorktreeChangesFromBase,
  mergeTaskWorktree,
  prepareWorktree,
  projectOnBranch,
  releaseInitiativeWorktree,
  rememberFiles,
  slugifyBranchPart,
  syncInitiativeStateToRoot,
  type InitiativeWorktree,
  type TaskWorktree,
} from "./worktree.ts";

export interface ManagedPreMergeReviewContext {
  goalContext?: CoordinatorManagedOptions["goalContext"];
  taskId: string;
  stage: string;
  workDir: string;
  baseSha: string;
  reviewedTreeSha: string;
  changedFiles: string[];
  outputPaths: string[];
  /** Dispatches a reviewer brief through the Factory's full wrapped pipeline (SpendLimit, meter, backpressure, modelChosen). */
  dispatchReviewer: (brief: WorkerBrief) => Promise<WorkerResult>;
}

export interface ManagedPreMergeReviewResult {
  ok: boolean;
  summary: string;
  blockingFindings?: string[];
  /**
   * The findings themselves, when the reviewer came to a verdict. Then a repeat review that finds new things in untouched
   * files, or asks for what is out of scope, does not stop the merge. Left out: all `blockingFindings` count.
   */
  issues?: ReviewIssue[];
}

/** For a caller that owns the worktree, the budget and the delivery: the Goal Coordinator. */
export interface CoordinatorManagedOptions {
  /** Stable caller-owned goalRunId (never overwritten by Date.now()). */
  goalRunId: string;
  /** Inline goal contract delivered to planning/discovery/spec/implementation workers (Finding #9). */
  goalContext?: { label: string; content: string };
  /** Files of the worktree that every worker is pointed to besides its own. The caller has checked where they lead. */
  contextPointers?: string[];
  /** Group scope survives task output discovery and applies to every repair. */
  approvedOutputPaths?: string[];
  requireApprovedOutputPaths?: boolean;
  dependencyGuard?: {
    allowedManifestFiles?: string[];
    allowedManifestPaths?: string[];
    allowDependencyChanges?: boolean;
    approvedProposals?: Array<{ packageName: string; version: string; ecosystem?: string; manifestPath?: string }>;
    /** SHA-256 of the exact lockfile a person reviewed, by its path. The only way in for a lockfile that has no parser here. */
    approvedLockfileHashes?: Record<string, string>;
  };
  /** The group's original base, even after earlier tasks have merged. */
  cumulativeDiffBudget?: { baseSha: string; maxFiles: number; maxLines: number };
  /** Snapshot from completed groups, for implementers only. */
  settledFindingsContext?: string[];
  /** Report settled blockers as each reviewed task lands, even if a later task pauses. */
  onSettledBlockingFindings?: (findings: Array<{ summary: string; filePath?: string }>) => void;
  /** Extra protected paths (e.g., pinned checker blobs) blocked in every managed edit. */
  extraProtectedPaths?: string[];
  /** Replays an already-completed readonly call BEFORE SpendLimit reservation and metering (Finding #13). */
  replayReadonly?: (brief: WorkerBrief, driverId: FactoryDriverId) => WorkerResult | null;
  /** Loads a durable completed-but-unmerged edit worktree after crash so paid implementation is not redispatched. */
  loadPendingEdit?: (key: { taskId: string; stage: string; baseSha: string }) => {
    workDir: string;
    branchName: string;
    baseSha: string;
    reviewedTreeSha: string;
    res: WorkerResult;
    /** An earlier run was killed right after it had merged the edit: this is the merge, and nothing is built or merged again. */
    mergedSha?: string;
  } | null;
  /** Persists or clears a completed-but-unmerged edit worktree around pre-merge review and merge. */
  savePendingEdit?: (
    key: { taskId: string; stage: string; baseSha: string },
    record: { workDir: string; branchName: string; baseSha: string; reviewedTreeSha: string; res: WorkerResult } | null,
  ) => void;
  /** Where an edit began that was merged by a run that was killed then. The change is measured from there, or it would look empty. */
  mergedEditBase?: string;
  /** Before an edit starts from the current commit. Throws when somebody else moved the branch. */
  beforeEdit?: () => void;
  /** The edit has passed its review and is about to be merged. Writes that down, and throws when somebody else moved the branch. */
  beforeMerge?: (key: { taskId: string; stage: string; baseSha: string }) => void;
  /** Right after the merge and before anything else. Throws when it is not exactly the reviewed edit; the edit is kept then. */
  afterMerge?: (key: { taskId: string; stage: string; baseSha: string }) => void;
  /** Wraps the metered driver INSIDE backpressure so it sees every attempt and receives authoritative meter settlement (Finding #12). */
  decorateDriver?: (metered: WorkerDriver) => WorkerDriver;
  /** Mandatory pre-merge cross-vendor Code Reviewer invoked on every managed edit tree BEFORE mergeTaskWorktree (E1, E2). */
  preMergeReview?: (ctx: ManagedPreMergeReviewContext) => Promise<ManagedPreMergeReviewResult>;
  /**
   * For a small fix that `preMergeReview` has passed: once the tests pass too, it is done. The final reviews and the runtime
   * verification would look at the same change again, right before the caller proves its outcomes itself.
   */
  skipPostMergeStageReviews?: boolean;
  /** The person allowed a reviewer of the same vendor. That also goes for who settles a dispute with it. */
  allowSameVendorReview?: boolean;
  /** Persistent repair allowance callback (shared across code reviews, waves, Stage 5, verify). Called once per repair, right before it starts. */
  consumeRepair?: (ctx: { taskId: string; stage: string; reason: string }) => { allowed: boolean; used: number; max: number };
  /**
   * Optional local checkpoint commit callback (must fail loudly on git commit error; never pushes or merges PRs).
   * Between steps it is called only when there is something to commit. The last call of a finished run has the stage
   * `ready_for_verification` and always comes; nothing is written to the worktree after it.
   */
  onCheckpointCommit?: (rootDir: string, stage: string, message: string) => void;
}

type DependencyGuard = NonNullable<CoordinatorManagedOptions["dependencyGuard"]>;
type Proposal = NonNullable<DependencyGuard["approvedProposals"]>[number];
const REQUIREMENTS = /(?:^|\/)(?:requirements(?:-[^/]*)?\.txt|requirements\/(?:[^/]+\/)*[^/]+\.txt)$/i;
const OTHER_MANIFEST = /^(?:pyproject\.toml|Cargo\.toml|go\.mod|Gemfile|Pipfile|setup\.py)$/i;

function dependencyObject(value: unknown, section: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${section} object.`);
  return value as Record<string, unknown>;
}

const NPM_SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

/** Whether a dependency section changed. Throws unless every change is an approved package at its approved version. */
function validateDirectDependencies(before: unknown, after: unknown, section: string, proposals: Proposal[]): boolean {
  const prior = dependencyObject(before === undefined ? {} : before, section);
  const current = dependencyObject(after === undefined ? {} : after, section);
  let updated = false;
  for (const name of new Set([...Object.keys(prior), ...Object.keys(current)])) {
    if (!Object.hasOwn(current, name)) throw new Error(`Removal of '${name}' from ${section} is forbidden.`);
    const version = current[name];
    if (Object.hasOwn(prior, name) && isDeepStrictEqual(prior[name], version)) continue;
    if (typeof version !== "string" || !proposals.some((p) => p.packageName === name && p.version === version)) {
      throw new Error(`Unapproved ${section} entry '${name}@${version}'.`);
    }
    updated = true;
  }
  return updated;
}

function validatePackageDelta(before: string, after: string, proposals: Proposal[]): void {
  const old = dependencyObject(JSON.parse(before), "package.json");
  const next = dependencyObject(JSON.parse(after), "package.json");
  let changed = false;
  for (const key of new Set([...Object.keys(old), ...Object.keys(next)])) {
    const a = Object.hasOwn(old, key) ? old[key] : undefined;
    const b = Object.hasOwn(next, key) ? next[key] : undefined;
    if (isDeepStrictEqual(a, b)) continue;
    if (!NPM_SECTIONS.includes(key)) {
      if (key === "scripts" && b && typeof b === "object") {
        const prior = a === undefined ? {} : dependencyObject(a, key);
        const scripts = dependencyObject(b, key);
        const script = Object.keys(scripts).find((name) => !Object.hasOwn(prior, name) || !isDeepStrictEqual(prior[name], scripts[name]));
        if (script) throw new Error(`Unapproved change to 'scripts.${script}'.`);
      }
      throw new Error(`Unapproved change to field '${key}'.`);
    }
    if (!validateDirectDependencies(a, b, key, proposals)) throw new Error(`No approved change in '${key}'.`);
    changed = true;
  }
  if (!changed) throw new Error("No approved dependency delta.");
}

type LockEntry = Record<string, unknown>;
/** Packages by their place on disk, for example `node_modules/a/node_modules/b`. The project itself has the key "". */
type LockEntries = Map<string, LockEntry>;

const NPM_REGISTRY = "https://registry.npmjs.org";
const NPM_LOCK_PATH = /^node_modules\/(?:@[a-z0-9_~-][\w.~-]*\/)?[a-z0-9_~-][\w.~-]*(?:\/node_modules\/(?:@[a-z0-9_~-][\w.~-]*\/)?[a-z0-9_~-][\w.~-]*)*$/i;
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i;
const RANGE_PART = /^(?:[~^]|[<>]=?|=)?(?:v?(?:\d+|[x*])(?:\.(?:\d+|[x*])){0,2}(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?)?$|^-$/i;
/** npm derives these from the rest of the tree, so they change without a change to the package. */
const PLACEMENT_FLAGS = ["dev", "optional", "devOptional", "peer", "extraneous"];

const own = (object: LockEntry, key: string): unknown => (Object.hasOwn(object, key) ? object[key] : undefined);

function lockedName(file: string, entry: LockEntry): unknown {
  const marker = "node_modules/";
  return own(entry, "name") ?? file.slice(file.lastIndexOf(marker) + marker.length);
}

/** Whether `entry` is what `name: spec` asks for. `Bun.semver` accepts every version for a spec it cannot read, such as a URL or a tag. */
function satisfiesSpec(file: string, entry: LockEntry, name: string, spec: unknown): boolean {
  const version = own(entry, "version");
  if (typeof spec !== "string" || typeof version !== "string" || !EXACT_VERSION.test(version)) return false;
  const alias = /^npm:((?:@[^@/]+\/)?[^@/]+)(?:@(.*))?$/.exec(spec);
  const range = alias ? alias[2] ?? "*" : spec;
  return lockedName(file, entry) === (alias?.[1] ?? name) &&
    range.split(/\s+|\|\|/).every((part) => RANGE_PART.test(part)) && Bun.semver.satisfies(version, range);
}

/** Where Node finds `name` when the package at `from` loads it. */
function resolveLocked(entries: LockEntries, from: string, name: string): string | undefined {
  for (let dir = from; ; dir = dir.slice(0, Math.max(0, dir.lastIndexOf("/node_modules/")))) {
    const file = `${dir ? `${dir}/` : ""}node_modules/${name}`;
    if (entries.has(file)) return file;
    if (!dir) return undefined;
  }
}

function lockedDependencies(entry: LockEntry, sections = NPM_SECTIONS): Array<[string, unknown]> {
  return sections.flatMap((section) => Object.entries(dependencyObject(own(entry, section) ?? {}, section)));
}

/**
 * The registry that serves this tarball: the URL without `/<name>/-/<name>-<version>.tgz`. The path has to name the locked
 * package, because the same registry serves every other package as well.
 */
function tarballRegistry(file: string, entry: LockEntry): string | undefined {
  const { resolved, version } = entry;
  const name = lockedName(file, entry);
  if (typeof resolved !== "string" || typeof name !== "string" || !/^https:\/\/[^\s\\]+$/.test(resolved) || !URL.canParse(resolved)) return undefined;
  const url = new URL(resolved);
  const suffix = `/${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
  const tarball = url.pathname.replace(/%2f/gi, "/").replace(/%40/g, "@");
  if (url.username || url.password || url.search || url.hash || !tarball.endsWith(suffix)) return undefined;
  return url.origin + tarball.slice(0, -suffix.length);
}

function lockEntries(value: unknown): LockEntries {
  return new Map(Object.entries(dependencyObject(value ?? {}, "packages")).map(([file, entry]) => [file, dependencyObject(entry, file)]));
}

/** The nested `dependencies` of lockfile version 1, and of version 2 for old clients, in the form of `packages`. */
function legacyLockEntries(value: unknown, parent = "", entries: LockEntries = new Map()): LockEntries {
  for (const [key, child] of Object.entries(dependencyObject(value ?? {}, "dependencies"))) {
    const { dependencies, requires, ...entry } = dependencyObject(child, key);
    const file = `${parent ? `${parent}/` : ""}node_modules/${key}`;
    const alias = /^npm:(.+)@([^@]+)$/.exec(String(entry.version));
    entries.set(file, { ...entry, ...(alias ? { name: alias[1], version: alias[2] } : {}), dependencies: dependencyObject(requires ?? {}, "requires") });
    legacyLockEntries(dependencies, file, entries);
  }
  return entries;
}

function validateLockEntries(old: LockEntries, next: LockEntries, root: LockEntry, proposals: Proposal[]): void {
  // Everything the approved packages need, found the way Node finds it and only at a version they ask for
  const approved = new Set<string>();
  for (const [file, entry] of next) {
    if (proposals.some((p) => file.endsWith(`node_modules/${p.packageName}`) && satisfiesSpec(file, entry, p.packageName, p.version))) approved.add(file);
  }
  for (const file of approved) { // Grows while it is read
    for (const [name, spec] of lockedDependencies(next.get(file)!, ["dependencies", "optionalDependencies", "peerDependencies"])) {
      const needed = resolveLocked(next, file, name);
      if (needed && satisfiesSpec(needed, next.get(needed)!, name, spec)) approved.add(needed);
    }
  }
  for (const [name, spec] of lockedDependencies(root)) {
    const entry = next.get(`node_modules/${name}`);
    if (entry && proposals.some((p) => p.packageName === name && p.version === spec) && !satisfiesSpec(`node_modules/${name}`, entry, name, spec)) {
      throw new Error(`'${name}' is locked at '${own(entry, "version")}', not at the approved '${spec}'.`);
    }
  }

  const registries = new Set([NPM_REGISTRY, ...[...old].map(([file, entry]) => tarballRegistry(file, entry))]);
  for (const [file, entry] of next) {
    const before = old.get(file);
    if (file === "" || isDeepStrictEqual(before, entry)) continue;
    const id = `${file}@${own(entry, "version")}`;
    if (!NPM_LOCK_PATH.test(file) || own(entry, "link")) throw new Error(`Unapproved local package '${file}'.`);
    if (!approved.has(file)) throw new Error(`Unapproved package '${id}': no approved package needs it.`);
    if (Object.hasOwn(entry, "resolved")) {
      const registry = tarballRegistry(file, entry);
      if (!registry || !registries.has(registry)) throw new Error(`Unapproved download location of '${id}'.`);
    }
    const missing = lockedDependencies(entry, ["dependencies"]).find(([name]) => !resolveLocked(next, file, name));
    if (missing) throw new Error(`'${missing[0]}', which '${id}' needs, is not locked.`);
    if (Object.hasOwn(entry, "integrity") && typeof entry.integrity !== "string") throw new Error(`Invalid integrity of '${id}'.`);
    if (before && before.version === entry.version) {
      const key = [...new Set([...Object.keys(before), ...Object.keys(entry)])]
        .find((k) => !PLACEMENT_FLAGS.includes(k) && !isDeepStrictEqual(own(before, k), own(entry, k)));
      if (key) throw new Error(`Unapproved change to '${key}' of '${id}'. A published version does not change.`);
    }
  }
  // An update may drop what nothing needs any more. Dropping more would let the next install choose a version
  for (const [file, entry] of new Map(next).set("", root)) {
    for (const [name] of lockedDependencies(entry)) {
      if (resolveLocked(old, file, name) && !resolveLocked(next, file, name)) throw new Error(`Removal of '${name}', which '${file || "the project"}' needs.`);
    }
  }
}

/** An approved manifest does not vouch for its lockfile, which decides what is downloaded: each change to it needs a reason of its own. */
function validatePackageLock(before: string | undefined, after: string, manifestText: string, proposals: Proposal[]): void {
  const old = dependencyObject(JSON.parse(before ?? "{}"), "lockfile");
  const next = dependencyObject(JSON.parse(after), "lockfile");
  const manifest = dependencyObject(JSON.parse(manifestText), "package.json");
  if (![1, 2, 3].includes(next.lockfileVersion as number)) throw new Error("Unsupported lockfileVersion.");
  if (isDeepStrictEqual(old, next)) throw new Error("No approved dependency delta.");
  for (const key of ["packages", "dependencies"]) {
    if (!Object.hasOwn(next, key) && (Object.hasOwn(old, key) || (key === "packages" && next.lockfileVersion !== 1))) {
      throw new Error(`Missing '${key}' in the lockfile.`);
    }
  }
  // A new lockfile may repeat what the approved package.json says about the project, and nothing else
  const sameMetadata = (expected: LockEntry, actual: LockEntry, sections: string[]) => {
    for (const key of new Set([...(before === undefined ? [] : Object.keys(expected)), ...Object.keys(actual)])) {
      if (!sections.includes(key) && !isDeepStrictEqual(own(expected, key), own(actual, key))) {
        throw new Error(`Unapproved change to lockfile field '${key}'.`);
      }
    }
  };
  // npm takes the name of the folder when package.json has none, so any name is fine then
  sameMetadata(before === undefined ? { name: next.name, ...manifest, lockfileVersion: next.lockfileVersion, requires: true } : old, next, ["packages", "dependencies"]);

  const packages = lockEntries(own(next, "packages"));
  const oldPackages = lockEntries(own(old, "packages"));
  if (Object.hasOwn(next, "packages")) {
    const root = packages.get("");
    if (!root) throw new Error("Missing the project itself in the lockfile.");
    const oldRoot = oldPackages.get("") ?? {};
    sameMetadata(before === undefined ? { name: root.name, ...manifest } : oldRoot, root, NPM_SECTIONS);
    for (const section of NPM_SECTIONS) validateDirectDependencies(own(oldRoot, section), own(root, section), section, proposals);
    validateLockEntries(oldPackages, packages, root, proposals);
  }

  const legacy = legacyLockEntries(own(next, "dependencies"));
  const oldLegacy = legacyLockEntries(own(old, "dependencies"));
  if (!Object.hasOwn(next, "packages")) return validateLockEntries(oldLegacy, legacy, manifest, proposals);
  // Old clients read this copy, so it has to say the same as `packages`
  for (const [file, entry] of legacy) {
    if (isDeepStrictEqual(oldLegacy.get(file), entry)) continue;
    const same = packages.get(file);
    const declared = new Map(same && lockedDependencies(same));
    if (!same || ["name", "version", "resolved", "integrity"].some((key) => own(same, key) !== own(entry, key)) ||
        lockedDependencies(entry).some(([name, spec]) => declared.get(name) !== spec)) {
      throw new Error(`'${file}' in 'dependencies' differs from 'packages'.`);
    }
  }
  for (const file of oldLegacy.keys()) {
    if (!legacy.has(file) && packages.has(file)) throw new Error(`Removal of '${file}' from 'dependencies' alone.`);
  }
}

const pipName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-");

function requirements(text: string): Map<string, string> {
  const entries = new Map<string, string>();
  // Pip can interpret other line separators or an encoding cookie before stripping comments.
  if (/[\v\f\x1c-\x1e\x85\u2028\u2029]/.test(text) || /^\s*#.*coding[:=]/m.test(text)) {
    throw new Error("Unsupported requirements encoding or line separator.");
  }
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    // Existing bare requirements and ranges may stay untouched. Never accept options,
    // direct references, continuations, markers or ambiguous duplicate entries.
    const requirement = line.replace(/[ \t]+#.*$/, "");
    const entry = /^([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)((?:==|!=|>=?|<=?|~=)[a-z0-9][a-z0-9.!+_*-]*)?$/i.exec(requirement);
    if (!entry) throw new Error("Unsafe requirement. Only package==version changes are supported.");
    const name = pipName(entry[1]);
    if (entries.has(name)) throw new Error(`Duplicate requirement '${name}'.`);
    entries.set(name, entry[2] ?? "");
  }
  return entries;
}

function validateRequirementsDelta(before: string, after: string, proposals: Proposal[]): void {
  const old = requirements(before);
  const next = requirements(after);
  let changed = false;
  for (const name of old.keys()) if (!next.has(name)) throw new Error(`Removal of '${name}' is forbidden.`);
  for (const [name, specifier] of next) {
    if (old.get(name) === specifier) continue;
    if (!specifier.startsWith("==") || specifier.includes("*") ||
        !proposals.some((p) => pipName(p.packageName) === name && "==" + p.version === specifier)) {
      throw new Error(`Unapproved requirement '${name}${specifier}'.`);
    }
    changed = true;
  }
  if (!changed) throw new Error("No approved dependency delta.");
}

function dependencyBlob(cwd: string, ref: string, file: string): Buffer {
  const result = runCommand(["git", "cat-file", "blob", `${ref}:${file}`], { cwd });
  if (result.exitCode !== 0) throw new Error(`Cannot read '${file}' from ${ref}.`);
  return result.stdout;
}

const manifestBlob = (cwd: string, ref: string, file: string): string =>
  new TextDecoder("utf-8", { fatal: true }).decode(dependencyBlob(cwd, ref, file));

function dependencyViolations(wt: TaskWorktree & { isolated: true }, tree: string, changes: DiffFileChange[], guard: DependencyGuard) {
  const violations: ScopeViolation[] = [];
  const refuse = (file: string, reason: string) => violations.push({
    kind: "out_of_scope", path: file, detail: `dependencyGuard: '${file}': ${reason}`,
  });
  const { approvedProposals, approvedLockfileHashes } = guard;
  if (!approvedProposals && guard.allowDependencyChanges) return violations;
  const paths = guard.allowedManifestPaths ?? guard.allowedManifestFiles;
  const validated = new Set<string>();
  const locks: DiffFileChange[] = [];
  const explain = (file: string, err: unknown) =>
    refuse(file, err instanceof SyntaxError ? `Invalid JSON in ${path.posix.basename(file)}.` : err instanceof Error ? err.message : String(err));
  const approvedFor = (manifest: string, ecosystem: string) => (approvedProposals ?? []).filter((p) =>
    (p.manifestPath === undefined || p.manifestPath === manifest) && (p.ecosystem === undefined || p.ecosystem === ecosystem));
  for (const change of changes) {
    const file = path.relative(wt.worktreeRoot, path.join(wt.workDir, change.path)).replaceAll(path.sep, "/");
    const name = path.posix.basename(file).toLowerCase();
    const lock = LOCKFILES.get(name);
    const ecosystem = name === "package.json" ? "npm" : REQUIREMENTS.test(file) ? "pip" : undefined;
    if (!lock && !ecosystem && !OTHER_MANIFEST.test(name)) continue;
    if ((!paths && !approvedProposals) || (paths && !paths.includes(file))) {
      refuse(file, "Unapproved dependency file.");
      continue;
    }
    // Older callers authorize exact paths. Proposal-aware callers must also prove a delta.
    if (!approvedProposals && !(lock && approvedLockfileHashes)) continue;
    try {
      if (change.kind === "deleted") throw new Error("Deleting dependency files is forbidden.");
      const entry = runCommand(["git", "--literal-pathspecs", "ls-tree", "-z", tree, "--", file], { cwd: wt.worktreeRoot });
      if (entry.exitCode !== 0 || !entry.stdout.toString().startsWith("100644 blob ")) {
        throw new Error("Expected a regular, non-executable dependency file.");
      }
      if (lock) {
        locks.push({ ...change, path: file });
        continue;
      }
      if (!ecosystem) throw new Error("No safe parser for this manifest. Review it separately.");
      const proposals = approvedFor(file, ecosystem);
      const before = change.kind === "added" ? (ecosystem === "npm" ? "{}" : "") : manifestBlob(wt.worktreeRoot, wt.baseSha, file);
      const after = manifestBlob(wt.worktreeRoot, tree, file);
      if (ecosystem === "npm") validatePackageDelta(before, after, proposals);
      else validateRequirementsDelta(before, after, proposals);
      validated.add(`${ecosystem}:${path.posix.dirname(file)}`);
    } catch (err) {
      explain(file, err);
    }
  }
  for (const { path: file, kind } of locks) {
    const name = path.posix.basename(file).toLowerCase();
    const ecosystem = LOCKFILES.get(name)!;
    try {
      const sha256 = crypto.createHash("sha256").update(dependencyBlob(wt.worktreeRoot, tree, file)).digest("hex");
      if (approvedLockfileHashes && Object.hasOwn(approvedLockfileHashes, file) && approvedLockfileHashes[file] === sha256) continue;
      const dir = path.posix.dirname(file);
      if (!validated.has(`${ecosystem}:${dir}`)) {
        throw new Error("Lockfile requires an approved manifest change in the same directory and ecosystem.");
      }
      if (name !== "package-lock.json" && name !== "npm-shrinkwrap.json") {
        throw new Error(`No safe parser for this lockfile. A person has to review it and approve its SHA-256 (${sha256}).`);
      }
      const manifest = path.posix.join(dir, "package.json");
      validatePackageLock(
        kind === "added" ? undefined : manifestBlob(wt.worktreeRoot, wt.baseSha, file),
        manifestBlob(wt.worktreeRoot, tree, file),
        manifestBlob(wt.worktreeRoot, tree, manifest),
        approvedFor(manifest, ecosystem),
      );
    } catch (err) {
      explain(file, err);
    }
  }
  return violations;
}

/** The goal engine also uses blockingFindings for transport failures. Prefer the actual verdict when dispatched here. */
function reviewFindings(result: WorkerResult | undefined, blocking: string[], files: string[]): Array<{ summary: string; filePath?: string }> {
  if (result && (result.error || result.failureKind === "environment" || result.failureKind === "timeout" ||
    result.unreadable || result.outOfTime || result.stoppedAtLimit || result.timeoutKind)) return [];
  const issues = result
    ? (result.issues ?? []).filter((i) => i.severity === "blocking" && i.status === "open")
    : blocking
        .filter((text) => classifyWorkerFailure(text) === "defect" && !/^(?:reviewer|review|environment) (?:error|failure)\b/i.test(text))
        .map((description) => ({ description, evidence: "" }));
  return issues.flatMap(({ description, evidence }) => {
    const summary = sanitizeIncidentSample(description, 300);
    if (!summary) return [];
    const paths = files.length === 1 ? files : files.filter((file) => evidence.includes(file) || description.includes(file));
    return paths.length ? paths.map((filePath) => ({ summary, filePath })) : [{ summary }];
  });
}

/** Compare two immutable objects. The working directory and its index can both differ from the reviewed tree. */
function cumulativeDiffProblem(cwd: string, tree: string, budget: NonNullable<CoordinatorManagedOptions["cumulativeDiffBudget"]>): string | null {
  const { baseSha, maxFiles, maxLines } = budget;
  const unavailable = "cumulativeDiffBudget: could not measure the cumulative diff before merge";
  if (!/^[0-9a-f]{7,64}$/i.test(baseSha) || ![maxFiles, maxLines].every(Number.isSafeInteger)) return `${unavailable} (invalid base SHA or limits).`;
  const result = runCommand(["git", "diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", baseSha, tree, "--"], { cwd });
  if (result.exitCode !== 0) return `${unavailable}: ${result.stderr.toString().trim()}`;
  const records = result.stdout.toString().split("\0");
  if (records.pop() !== "") return `${unavailable} (incomplete git output).`;
  let lines = 0;
  for (const row of records) {
    const counts = /^(\d+)\t(\d+)\t/.exec(row);
    if (!counts) return `${unavailable} (binary file or invalid numstat).`;
    lines += Number(counts[1]) + Number(counts[2]);
  }
  return records.length > maxFiles || lines > maxLines
    ? `cumulativeDiffBudget exceeded before merge: ${records.length} files, ${lines} lines (limits: ${maxFiles} files, ${maxLines} lines).`
    : null;
}

export interface RunFactoryOptions {
  rootDir: string;
  /** Optional sharded initiative ID (loads .sdd/initiatives/<id>/context.yaml for conflict-free parallel runs) */
  initiativeId?: string;
  driverId?: FactoryDriverId;
  driver?: WorkerDriver;
  /** Optional per-role driver overrides (e.g., { stage_reviewer: "codex-cli", answerer: "codex-cli" }) */
  roleDrivers?: Record<string, FactoryDriverId>;
  /** Optional injected custom driver instances by role (useful in tests & multi-provider setups) */
  roleDriverInstances?: Record<string, WorkerDriver>;
  /** Run independent stage_reviewer after discovery/requirements/spec/planning and each implementation wave */
  reviewEveryPhase?: boolean;
  /** Stage 1 Q&A mode override: "direct" | "human" | "agent-then-human" */
  qaMode?: "direct" | "human" | "agent-then-human";
  /** Zero-human autonomous mode: auto-approves gates after mechanical gatekeepers & reviews pass */
  autonomous?: boolean;
  /** Pluggable VCS provider override ("disabled" | "local-git" | "github" | "gitlab") */
  vcsProvider?: VcsProviderId;
  /** Pluggable VCS transport override ("cli" | "mcp") */
  vcsTransport?: VcsTransport;
  /** Optional injected VCS adapter instance */
  vcsAdapter?: VcsAdapter;
  /** Where the framework that runs this is. For tests; it is where this file is. */
  frameworkRoot?: string;
  mockHandler?: MockWorkerHandler;
  dryRun?: boolean;
  /** Verify deterministic stage gatekeepers after each worker (default: true) */
  enforceStageGatekeepers?: boolean;
  /** Verify task output_paths on disk during Stage 4 code check (default: true) */
  verifyOutputFilesOnDisk?: boolean;
  /** Maximum orchestrator loop iterations as an extra safety guard (default: 30) */
  maxSteps?: number;
  /** Execution preset override: "demo" (fast balanced/low-effort + 10m timeout) | "prod" (reasoning/high-effort + 15m timeout) */
  preset?: FactoryPresetId;
  /** Models chosen for this run (`--model`) */
  model?: RoleFlag;
  /** `--effort` */
  effort?: RoleFlag;
  /** Optional explicit per-worker timeout override in milliseconds */
  workerTimeoutMs?: number;
  /** Opt-in activity-aware silence timeout override in milliseconds (IMP-015; 0 disables silence termination) */
  silenceTimeoutMs?: number;
  /** Opt-in zero-cost driver & MCP preflight gate before Stage 0 (IMP-017) */
  preflightCheck?: boolean;
  /** Optional injectable probe runner for deterministic preflight tests (IMP-017) */
  preflightProbeRunner?: ProbeCommandRunner;
  /** Optional injectable MCP lister for deterministic preflight tests (IMP-017) */
  preflightMcpLister?: McpToolsLister;
  /** Detect stalled fix loops (identical blocking signature + unchanged diff). Defaults to true for live LLM drivers, false for mock. */
  detectStalls?: boolean;
  /** Time for this run in milliseconds. Without it, see `timeLimits`. */
  maxWallMs?: number;
  /** Optional cumulative USD cost ceiling override (IMP-012) */
  maxCostUsd?: number;
  /** Optional cumulative token ceiling override (IMP-012) */
  maxTokens?: number;
  /** When true and maxTokens is unset, enforce governance.token_budget for active change_tier (IMP-012) */
  enforceTierTokenBudget?: boolean;
  /** Soft budget wrap-up warning percentage threshold (default: 80) */
  budgetWarnAtPct?: number;
  /** Cross-driver mechanical diff-scope & readonly/verify mutation guard (IMP-011; defaults to true for live CLI drivers) */
  enforceDiffScope?: boolean;
  /** Run in a worktree of its own (default: true for a named initiative, and for every run that opens a branch) */
  initiativeWorktree?: boolean;
  /** Override per-repo concurrent initiative slot cap */
  maxConcurrentInitiatives?: number;
  /** Override cross-process global LLM worker slot cap per driver */
  maxGlobalLlmWorkers?: number;
  /** Enable 429/529 backpressure & cooldown wrapper even under mock driver (always active for live drivers) */
  enableBackpressure?: boolean;
  /** Override 429 retry backoff base delay in ms (useful for fast deterministic tests) */
  rateLimitBaseDelayMs?: number;
  /** Branch to start from and merge into, instead of `factory.vcs.base_branch` */
  baseBranch?: string;
  /** Run as the execution engine of a coordinator: serial, in its worktree, without branches, pull requests or a merge */
  coordinatorManaged?: CoordinatorManagedOptions;
  /** Internal: original caller rootDir when executing inside an isolated initiative worktree */
  _callerRootDir?: string;
  /** @internal Settings the person changed without committing them */
  _localSettings?: string[];
  /** @internal Other uncommitted files the run took along. They become part of the change */
  _takenAlong?: string[];
  /** Internal: per-run live telemetry tracker (IMP-018) */
  _liveTracker?: LiveRunTracker;
  /** Internal: pre-assigned runId shared between runFactory() and runFactoryCore() */
  _runId?: string;
  /** Set when an agent was stopped in the middle of its work because its share of the limit was used up. */
  _money?: { usedUp?: string };
  /** Autonomy rung priced by cost-to-undo: investigate | draft | autopilot | full-autopilot */
  autonomyRung?: AutonomyRung;
  /** Pre-flight $0.00 change check: exit immediately with NO_CHANGE if workspace fingerprint matches last run */
  ifChanged?: boolean;
  /** Opt-in: enable Skill Scout automatically at the configured hook stage (default: post_requirements) */
  scoutSkills?: boolean;
  /** Optional override for Skill Scout hook stage ("post_discovery" | "post_requirements" | "pre_implementation") */
  skillScoutHook?: SkillScoutHookStage;
  /** Opt-in: trigger post-run self-improvement Arena if friction threshold is crossed (clean runs skip at $0.00) */
  selfImprove?: boolean;
  /** The same as `containment`, for callers that have the settings of a project: `mode`, `runtime` and `image` count. */
  sandbox?: SandboxConfig;
  /** `--isolation`, `--sandbox`, `--sandbox-runtime`, `--sandbox-image`. They can only make stricter what the computer and the project require. */
  containment?: ContainmentRequest;
  /** What a coordinator has found out about the containers of this run already. Null: it runs on this computer. Left out: it is found out here. */
  contained?: ContainedExecutionContext | null;
  /** Execute `.sdd/tools.yaml#capabilities.test_runner` pre-review gate even under mock driver (always on for live drivers) */
  runTestGate?: boolean;
  /** Enable/disable `governance.doubt_driven` adversarial_critic dispatch explicitly (defaults to config for live drivers) */
  runDoubtCritic?: boolean;
  /** `--review-tie-breaker`. Wins over `factory.review_tie_breaker`; on when both are left out. */
  reviewTieBreaker?: boolean;
  /** Optional live progress callback invoked as each worker starts/finishes */
  onEvent?: (message: string) => void;
  /**
   * Shares this computer with other SDD runs. Left out: one of its own, which holds back agents only when they are real, so
   * that a run with stand-ins does not depend on how busy the computer is.
   */
  governor?: ResourceGovernor;
}

/** Tests at once, at most, on a computer that has room for them. */
const MAX_TEST_CONCURRENCY = 4;

function sanitizeTsvCell(value: string, maxLen = 240): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, maxLen);
}

function appendAudit(rootDir: string, auditRel: string | null | undefined, stage: string, actor: string, cmd: string, verdict: string, detail: string) {
  if (!auditRel) return;
  const full = path.join(rootDir, auditRel);
  const row = [
    new Date().toISOString(),
    sanitizeTsvCell(stage, 60),
    sanitizeTsvCell(actor, 80),
    sanitizeTsvCell(cmd, 120),
    sanitizeTsvCell(verdict, 20),
    sanitizeTsvCell(detail, 240),
  ].join("\t");
  const lockPath = path.join(resolveRepoStateDir(rootDir), "locks", "audit-tsv.lock");
  lockedAppendLineSync(full, "timestamp\tstage\tactor\tcommand\tverdict\tdetail\n", row, lockPath);
}

function saveFactoryTimeline(
  rootDir: string,
  runId: string,
  timeline: FactoryTimelineEntry[],
  initiativeId?: string,
) {
  const dir = path.join(rootDir, ".sdd/audit");
  const fileName = initiativeId ? `factory-timeline-${initiativeId}.json` : "factory-timeline.json";
  const totalUsage = sumTokenUsages(timeline.map((t) => t.usage));
  atomicWriteFileSync(
    path.join(dir, fileName),
    JSON.stringify(
      {
        runId,
        initiativeId: initiativeId ?? null,
        updated_at: new Date().toISOString(),
        totalUsage,
        timeline,
      },
      null,
      2,
    ) + "\n",
  );
}

function headCommit(rootDir: string): string | null {
  const proc = runCommand(["git", "rev-parse", "HEAD"], { cwd: rootDir });
  return proc.exitCode === 0 ? proc.stdout.toString().trim() : null;
}

function resolveWorkerPreamble(rootDir: string): string {
  if (fs.existsSync(path.join(rootDir, ".claude/worker.md"))) return ".claude/worker.md";
  if (fs.existsSync(path.join(rootDir, ".agents/worker.md"))) return ".agents/worker.md";
  if (fs.existsSync(path.join(rootDir, ".agent/worker.md"))) return ".agent/worker.md";
  return ".sdd/constitution.md";
}

function stageToCheckKey(stage: string): GatekeeperStage | null {
  switch (stage) {
    case "discovery":
      return "explainer";
    case "requirements":
      return "interviewer";
    case "specification":
      return "spec";
    case "planning":
      return "planner";
    default:
      return null;
  }
}

export function clampFiniteInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/** Where a run works, found out before anything else of it begins. */
function containmentOfRun(options: RunFactoryOptions, callerRoot: string): ContainedExecutionContext | null {
  if (options.contained !== undefined) return options.contained;
  if (options.dryRun) return null; // It starts nothing
  let project: LoadedProject;
  try {
    project = loadProject(callerRoot, options.initiativeId ? { initiativeId: options.initiativeId } : undefined);
  } catch {
    return null; // The run says itself what is wrong with the project, and starts nothing before that
  }
  const { sandbox } = options;
  const { factory } = project.config;
  const policy = resolveContainedPolicy({ rootDir: callerRoot, project: factory?.sandbox, cli: options.containment ?? (sandbox && { sandbox: sandbox.mode, sandboxRuntime: sandbox.runtime, sandboxImage: sandbox.image }) });
  if (policy.tier === "host") return null;
  const provider = options.vcsProvider ?? factory?.vcs?.provider ?? "disabled";
  if (!options.coordinatorManaged && !options.vcsAdapter && provider !== "disabled" && (options.vcsTransport ?? factory?.vcs?.transport) === "mcp") {
    throw new RunError("settings", "factory.vcs.transport is 'mcp', which starts a program of the project on this computer. A contained run does not do that. Set it to 'cli'.");
  }
  const main = options.driverId ?? factory?.driver ?? "mock";
  const byRole = { ...(main === "mock" ? {} : configuredRoleDrivers(project.config)), ...options.roleDrivers };
  const drivers = [
    ...(options.driver ? [] : [main]), ...Object.entries(byRole).flatMap(([role, id]) => (options.roleDriverInstances?.[role] ? [] : [id])),
    ...(factory?.verifier_fallback_driver ? [factory.verifier_fallback_driver] : []),
  ];
  return preflightContainedPlan(policy, { rootDir: callerRoot, drivers: [...new Set(drivers)], labels: { run: project.context.initiative.id } });
}

export async function runFactory(options: RunFactoryOptions): Promise<FactoryRunResult> {
  let contained: ContainedExecutionContext | null;
  const refused = (err: RunError): FactoryRunResult => {
    options.onEvent?.(`[CONTAINED] ${err.message}`);
    return {
      runId: options.coordinatorManaged?.goalRunId ?? `factory-${Date.now()}`, status: err.problem === "environment" ? "ENVIRONMENT_FAILURE" : "BLOCKED", problem: { code: err.problem }, driver: options.driverId ?? options.driver?.id ?? "mock",
      blockedReason: err.message, fixCyclesUsed: 0, stepsExecuted: 0, timeline: [],
    };
  };
  try {
    contained = containmentOfRun(options, path.resolve(options.rootDir));
  } catch (err) {
    if (!(err instanceof RunError)) throw err;
    return refused(err);
  }
  if (contained && options.contained === undefined) options.onEvent?.(`[CONTAINED] ${describeContained(contained)}`);
  try {
    return await inContainedRun(contained !== null, () => runFactoryIn({ ...options, contained }));
  } catch (err) {
    // A coordinator says itself what that means for its goal
    if (options.coordinatorManaged || !(err instanceof SandboxUnavailableError || err instanceof ContainerNotRemovedError)) throw err;
    return refused(err);
  }
}

async function runFactoryIn(options: RunFactoryOptions): Promise<FactoryRunResult> {
  const callerRoot = path.resolve(options.rootDir);
  const managed = options.coordinatorManaged;
  const loadOpts = options.initiativeId ? { initiativeId: options.initiativeId } : undefined;
  let preProj: LoadedProject | null = null;
  try {
    preProj = loadProject(callerRoot, loadOpts);
  } catch {
    preProj = null;
  }

  const refusal = whySelfRunIsRefused(callerRoot, { baseBranch: options.baseBranch, frameworkRoot: options.frameworkRoot });
  if (refusal) {
    options.onEvent?.(`[SELF-RUN] ${refusal}`);
    return {
      runId: managed?.goalRunId ?? `factory-${Date.now()}`, status: "BLOCKED", problem: { code: "settings", stage: knownStage(preProj?.context.stage.current) },
      driver: options.driverId ?? preProj?.config.factory?.driver ?? "mock", blockedReason: refusal, fixCyclesUsed: 0, stepsExecuted: 0, timeline: [],
    };
  }

  const concCfg = preProj?.config.factory?.concurrency;
  const maxConcurrentInitiatives =
    options.maxConcurrentInitiatives ?? concCfg?.max_concurrent_initiatives;
  // A run that opens a branch would switch the folder it runs in, under everyone else who works there
  const provider = options.vcsAdapter?.id ?? options.vcsProvider ?? preProj?.config.factory?.vcs?.provider ?? "disabled";
  const opensBranch = provider !== "disabled" && (options.autonomyRung ?? preProj?.config.factory?.autonomy_rung) !== "investigate";
  const ownBranch = () => `${preProj?.config.factory?.vcs?.branch_prefix ?? "sdd/"}${slugifyBranchPart(preProj?.context.initiative.id ?? "")}`;
  const wantsInitWorktree = () =>
    !managed &&
    !options.dryRun &&
    (Boolean(options.initiativeId) || (opensBranch && currentBranch(callerRoot) !== ownBranch())) &&
    (options.initiativeWorktree ?? concCfg?.initiative_worktree ?? true) &&
    (preProj?.config.factory?.worktree_isolation ?? true) &&
    isGitRepoWithCommit(callerRoot);

  let repoSlot: ConcurrencySlotHandle | null = null;
  let initWt: InitiativeWorktree | null = null;
  let liveTracker: LiveRunTracker | null = null;
  let result!: FactoryRunResult;
  const money: RunFactoryOptions["_money"] = {};
  let setupProblem: string | null = null;
  const runId = managed?.goalRunId ?? (options.initiativeId ? `factory-${options.initiativeId}-${Date.now()}` : `factory-${Date.now()}`);

  // Before anything is set up: a folder, a slot, an agent
  if (options.ifChanged && !options.dryRun && preProj) {
    const driver = options.driverId ?? preProj.config.factory?.driver ?? "mock";
    const rung = options.autonomyRung ?? preProj.config.factory?.autonomy_rung;
    const skipped = skipUnchangedRun(callerRoot, preProj, { runId, initiativeId: options.initiativeId, driver, rung });
    if (skipped) {
      options.onEvent?.(skipped.message);
      return { runId, status: "NO_CHANGE", driver, ...(skipped.stopped ? { blockedReason: skipped.message } : {}), fixCyclesUsed: 0, stepsExecuted: 0, timeline: [] };
    }
  }

  const blockedBeforeStart = (blockedReason: string): FactoryRunResult => ({
    runId,
    status: "BLOCKED",
    problem: { code: "environment", stage: knownStage(preProj?.context.stage.current) },
    driver: options.driverId ?? preProj?.config.factory?.driver ?? "mock",
    blockedReason,
    fixCyclesUsed: 0,
    stepsExecuted: 0,
    timeline: [],
  });

  try {
    if (!options.dryRun && preProj) {
      noticeAftermath(callerRoot, preProj);
      liveTracker = new LiveRunTracker(callerRoot, {
        runId,
        projectId: preProj.config.project.id,
        initiativeId: options.initiativeId ?? preProj.context.initiative.id,
        driver: options.driverId ?? preProj.config.factory?.driver ?? "mock",
        currentStage: preProj.context.stage.current,
        stage: knownStage(preProj.context.stage.current),
      });
    }
    // Acquire cross-process per-repo active initiative slot (released immediately on return, including PAUSED_AT_GATE)
    if (!options.dryRun && typeof maxConcurrentInitiatives === "number" && maxConcurrentInitiatives > 0) {
      const slotPool = path.join(resolveRepoStateDir(callerRoot), "slots", "initiatives");
      repoSlot = await acquireConcurrencySlot(slotPool, maxConcurrentInitiatives, {
        owner: `initiative:${options.initiativeId ?? "default"}`,
        timeoutMs: concCfg?.slot_timeout_ms ?? 120_000,
      });
    }

    // Acquire whole-run initiative git worktree when sharded initiative + git repo + worktree_isolation
    if (preProj && wantsInitWorktree()) {
      const { initiative, pull_request: openPr } = preProj.context;
      const initiativeId = options.initiativeId ?? initiative.id;
      const prsDir = preProj.config.factory?.vcs?.prs_dir ?? ".sdd/prs";
      initWt = await acquireInitiativeWorktree({
        rootDir: callerRoot,
        initiativeId,
        runId: `init-${initiativeId}-${Date.now()}`,
        baseBranch: options.baseBranch ?? preProj.config.factory?.vcs?.base_branch ?? "main",
        branchPrefix: preProj.config.factory?.vcs?.branch_prefix ?? "sdd/",
        contextRelPath: preProj.contextPath,
        recordFiles: openPr?.id ? [`${prsDir}/${openPr.id}.yaml`, `${prsDir}/${openPr.id}.md`] : [],
        enableWorktrees: true,
        leaseTimeoutMs: concCfg?.slot_timeout_ms ?? 5_000,
        takeAlong: isFix(preProj.context) ? "nothing" : options.initiativeId ? "requirements" : "everything",
      });
      if (initWt.isolated) {
        options.onEvent?.(
          `[ISOLATION] Executing initiative '${initiativeId}' inside isolated worktree '${initWt.workDir}' (branch=${initWt.branchName})`,
        );
        const { requirements, settings } = initWt.uncommitted ?? { requirements: [], settings: [] };
        if (requirements.length > 0) options.onEvent?.(`[VCS] Using your uncommitted ${requirements.join(", ")}. It becomes part of this change.`);
        if (settings.length > 0) options.onEvent?.(`[VCS] Your uncommitted ${settings.join(", ")} applies to this run. Committing it is up to you.`);
        if (initWt.isNew) {
          setupProblem = await prepareWorktree(callerRoot, initWt.workDir, options.onEvent, {
            contained: options.contained,
            baseRef: initWt.baseBranch,
            selfRunRoot: isFrameworkSelfRun(callerRoot, options.frameworkRoot) ? path.resolve(options.frameworkRoot ?? FRAMEWORK_ROOT) : undefined,
          });
        }
      }
    }

    const startCore = () =>
      runFactoryCore({
        ...options,
        // Resolved in the person's checkout: inside the worktree, "the current branch" is the initiative's own
        baseBranch: initWt?.isolated ? initWt.baseBranch : options.baseBranch,
        rootDir: initWt?.isolated ? initWt.workDir : callerRoot,
        _callerRootDir: callerRoot,
        _localSettings: initWt?.uncommitted?.settings,
        _takenAlong: initWt?.uncommitted?.requirements,
        _liveTracker: liveTracker ?? undefined,
        _runId: runId,
        _money: money,
      });
    const run = setupProblem
      ? Promise.resolve(blockedBeforeStart(setupProblem))
      : preProj
        ? withProjectPricing(preProj, startCore)
        : startCore();
    result = await run.catch((err) => {
      if (err instanceof RunStopped) return err.result;
      throw err;
    });
    // The step failed, but only for lack of money
    if (money.usedUp && (result.status === "BLOCKED" || result.status === "ENVIRONMENT_FAILURE")) {
      result = { ...result, status: "BUDGET_EXCEEDED", problem: { code: "budget", stage: result.problem?.stage }, blockedReason: `${money.usedUp} It stopped in the middle of: ${result.blockedReason}` };
    }

    // Centralized failure replay capture on STALLED or fix-exhausted BLOCKED (runs BEFORE worktree cleanup; non-fatal)
    if (!options.dryRun && (result.status === "STALLED" || (result.status === "BLOCKED" && result.fixCyclesUsed > 0))) {
      try {
        const evidenceRoot = initWt?.isolated ? initWt.workDir : callerRoot;
        const replayRel = captureFactoryFailureReplay({
          rootDir: evidenceRoot,
          runId: result.runId,
          status: result.status,
          blockedReason: result.blockedReason,
          fixCyclesUsed: result.fixCyclesUsed,
          timeline: result.timeline,
        });
        if (replayRel) {
          result.failureReplayPath = replayRel;
          options.onEvent?.(`[EVIDENCE] Captured redacted failure replay -> ${replayRel}`);
        }
      } catch {
        // Capture failures must never alter the Factory verdict
      }
    }
  } catch (err) {
    if (!options.dryRun && preProj) noteRunError(callerRoot, err, { runId, initiativeId: options.initiativeId ?? preProj.context.initiative.id, stage: liveTracker?.stage ?? knownStage(preProj.context.stage.current) });
    throw err;
  } finally {
    liveTracker?.finalize();
    if (initWt && preProj) {
      // A merged change brought its record along; a newer copy would only leave the person with a file to commit
      const recordIsMerged =
        result?.status === "DONE" &&
        Bun.spawnSync(["git", "ls-files", "--error-unmatch", preProj.contextPath], { cwd: callerRoot, stdout: "ignore", stderr: "ignore" }).exitCode === 0;
      try {
        syncInitiativeStateToRoot(callerRoot, initWt, preProj.contextPath, { onlyUncommitted: recordIsMerged });
      } catch {
        // Best-effort mirror back to callerRoot
      }
      releaseInitiativeWorktree(callerRoot, initWt, {
        removeWorktree: result?.status === "DONE" || setupProblem !== null,
      });
    }
    repoSlot?.release();
  }

  if (!options.dryRun) {
    if (result.status === "DONE" && preProj) markFinished(callerRoot, preProj.config.project.id, preProj.context.initiative.id);
    try {
      const rootDir = callerRoot;
      const initId =
        options.initiativeId ??
        loadProject(rootDir, options.initiativeId ? { initiativeId: options.initiativeId } : undefined).context.initiative.id;
      const note =
        result.status === "PAUSED_AT_GATE" && result.pausedGate
          ? `paused at ${result.pausedGate.gateId}`
          : result.blockedReason ?? `completed ${result.stepsExecuted} step(s)`;
      appendFactoryRunLog(rootDir, {
        runId: result.runId,
        initiativeId: initId,
        status: result.status,
        driver: result.driver,
        rung: result.autonomyRung?.effective,
        steps: result.stepsExecuted,
        fixCycles: result.fixCyclesUsed,
        tokens: result.totalUsage?.totalTokens ?? 0,
        costUsd: result.totalUsage?.costUsd ?? 0,
        usageSource: result.totalUsage?.source,
        note,
      });
      recordRunProblems(rootDir, { initiativeId: initId, result, classify: classifyFailureLayer });
      rememberRun(rootDir, loadProject(rootDir, loadOpts), result, options.initiativeId);
    } catch {
      // Never fail a completed Factory run because of auxiliary run-log I/O
    }

    // Optional Flow 2: Post-Run Self-Improvement Arena (off by default; clean runs exit at $0.00; recursion-guarded)
    if (!managed && process.env.SDD_SELF_IMPROVE_DEPTH !== "1") {
      try {
        const rootDir = path.resolve(options.rootDir);
        const postProj = loadProject(rootDir, options.initiativeId ? { initiativeId: options.initiativeId } : undefined);
        const siEnabled = options.selfImprove ?? Boolean(postProj.config.factory?.self_improve?.enabled);
        if (siEnabled && options.contained) {
          options.onEvent?.("[SELF-IMPROVE] Skipped: its agents work on this computer, and this run is contained. Start it yourself: sdd evolve from-run");
        } else if (siEnabled) {
          const siRes = await runPostRunSelfImprove({
            projectRoot: rootDir,
            initiativeId: options.initiativeId,
            runResult: result,
            driverId: options.driverId,
            advocateDriver: options.driver,
            skepticDriver: options.roleDriverInstances?.stage_reviewer,
            mockHandler: options.mockHandler,
            onEvent: options.onEvent,
          });
          result.selfImprove = {
            skippedReason: siRes.skippedReason,
            winners: siRes.winners.map(({ id, title, totalScore, specPath }) => ({ id, title, totalScore, specPath })),
            arenaLogPath: siRes.arenaLogPath,
            draftPr: siRes.draftPr,
          };
        }
      } catch (err) {
        options.onEvent?.(
          `[SELF-IMPROVE] Warning: post-run self-improvement failed safely: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    // After the run log above: a candidate is frozen only when its worktree is clean
    if (result.status === "DONE") managed?.onCheckpointCommit?.(callerRoot, "ready_for_verification", `ready for verification (${runId})`);
    else if (result.status === "PAUSED_AT_GATE" || result.status === "PAUSED_FOR_ANSWERS") {
      managed?.onCheckpointCommit?.(callerRoot, "paused", `waiting for a person${result.pausedGate ? ` at ${result.pausedGate.gateId}` : ""} (${runId})`);
    }
  }
  return result;
}

/** The whole check of the framework takes minutes, and much longer while other sessions test too. */
const FULL_CHECK_TIMEOUT_MS = 30 * 60_000;

const AUTHOR_OF_STAGE: Record<string, string> = { discovery: "explainer", requirements: "interviewer", specification: "spec_author", planning: "planner" };

/** Carries the result of a run out of wherever its next call would have started. */
class RunStopped extends Error {
  constructor(readonly result: FactoryRunResult) {
    super(result.blockedReason);
  }
}

async function runFactoryCore(options: RunFactoryOptions): Promise<FactoryRunResult> {
  const rootDir = path.resolve(options.rootDir);
  const callerRootDir = path.resolve(options._callerRootDir ?? rootDir);
  const managed = options.coordinatorManaged;
  const approvedPaths = managed?.requireApprovedOutputPaths
    ? (managed.approvedOutputPaths ?? []).filter((file) => normalizeScopePath(file))
    : managed?.approvedOutputPaths?.length ? [...managed.approvedOutputPaths] : undefined;
  const dependencyGuard = managed?.dependencyGuard && structuredClone(managed.dependencyGuard);
  const groupFindings = managed?.settledFindingsContext?.slice() ?? [];
  const withGoal = (brief: WorkerBrief): WorkerBrief => {
    const extraBlocks: Array<{ label: string; content: string }> = [];
    const goal = managed?.goalContext;
    if (goal && !brief.inlineContext?.some((c) => c.label === goal.label && c.content === goal.content)) {
      extraBlocks.push(goal);
    }
    const effectivePaths = brief.outputPaths?.length ? brief.outputPaths : approvedPaths;
    const pinnedPaths = (managed?.extraProtectedPaths ?? []).filter((p) => !p.startsWith(".sdd/initiatives/") && !p.startsWith(".sdd/audit/"));
    if (managed && (effectivePaths?.length || pinnedPaths.length)) {
      const label = "Scope & Immutability Contract";
      if (!brief.inlineContext?.some((c) => c.label === label)) {
        const rules = [
          effectivePaths?.length
            ? (brief.accessMode === "readonly"
                ? `The implementer may ONLY modify files in output_paths (${effectivePaths.join(", ")}). Do NOT request edits or new test files outside these paths.`
                : `ONLY edit or create files matching output_paths (${effectivePaths.join(", ")}). Do NOT create new test files or edit files outside these paths.`)
            : "",
          pinnedPaths.length
            ? (brief.accessMode === "readonly"
                ? `Immutable pinned verification files (NEVER ask the implementer to edit these): ${pinnedPaths.join(", ")}.`
                : `Immutable pinned verification files (NEVER edit or modify these): ${pinnedPaths.join(", ")}.`)
            : "",
        ].filter(Boolean);
        if (rules.length > 0) extraBlocks.push({ label, content: rules.join("\n") });
      }
    }
    if (extraBlocks.length === 0 && effectivePaths === brief.outputPaths) return brief;
    return {
      ...brief,
      ...(effectivePaths?.length ? { outputPaths: [...effectivePaths] } : {}),
      ...(extraBlocks.length > 0 ? { inlineContext: [...(brief.inlineContext ?? []), ...extraBlocks] } : {}),
    };
  };
  const initiativeId = options.initiativeId;
  const loadOpts = initiativeId ? { initiativeId } : undefined;
  const initialProject = loadProject(rootDir, loadOpts);
  const contextPath = initialProject.contextPath;
  const driverId: FactoryDriverId = options.driver?.id ?? options.driverId ?? initialProject.config.factory?.driver ?? "mock";
  const defaultDriver: WorkerDriver = options.driver ?? createDriver(driverId, options.mockHandler);
  const driverCache = new Map<FactoryDriverId, WorkerDriver>([[driverId, defaultDriver]]);
  const concCfg = initialProject.config.factory?.concurrency;
  const maxGlobalLlmWorkers = options.maxGlobalLlmWorkers ?? concCfg?.max_global_llm_workers;
  const useBackpressure =
    options.enableBackpressure ??
    (driverId !== "mock" && !options.driver);
  const coreStartedAt = performance.now();
  const { agentMs: workerTimeoutMs, runMs: maxWallMs } = timeLimits(initialProject.config.factory, { agentMs: options.workerTimeoutMs, runMs: options.maxWallMs, preset: options.preset });
  const silenceTimeoutMs =
    options.silenceTimeoutMs ?? initialProject.config.factory?.budgets?.silence_timeout_ms ?? 0;
  const mcpPolicy = initialProject.config.factory?.mcp_policy;
  const boardCfg = initialProject.config.factory?.context_board;
  const contextBoardEnabled = Boolean(boardCfg?.enabled);
  const contextBoardDigestEnabled = contextBoardEnabled && boardCfg?.digest_enabled !== false;
  const boardScope = initiativeId ?? initialProject.context.initiative.id ?? "repo";

  const liveTracker = options._liveTracker;
  let workerSeq = 0;
  const spendContext: MeterContext = {
    rootDir: callerRootDir,
    source: isFix(initialProject.context) ? "fix" : "factory",
    project: initialProject.config.project.id,
    initiative: initialProject.context.initiative.id,
  };
  const modelRun = { preset: options.preset, model: options.model, effort: options.effort, roleDrivers: options.roleDrivers };
  const estimateOptions = { ...modelRun, reviewEveryPhase: options.reviewEveryPhase, qaMode: options.qaMode, autonomyRung: options.autonomyRung };
  // An injected driver is a test, or someone who brings their own limit
  const paid = !options.dryRun && isPaidDriver(driverId) && !options.driver;
  const estimate = paid ? estimateRemainingCost(initialProject, driverId, estimateOptions) : undefined;
  if (estimate) rememberEstimate(callerRootDir, estimate);
  const configuredUsd = initialProject.config.factory?.budgets?.max_cost_usd;
  const chosenLimit = options.dryRun
    ? undefined
    : chooseLimit(callerRootDir, {
        ...spendContext,
        asked: options.maxCostUsd,
        configured: configuredUsd ? { usd: configuredUsd, from: "factory.budgets.max_cost_usd" } : undefined,
        suggestedUsd: estimate?.suggestedLimitUsd,
      });
  const spendLimit = new SpendLimit({
    ...spendContext,
    limit: chosenLimit,
    onChange: (spentUsd) => liveTracker?.setSpend({ ...liveSpend, spentUsd }),
  });
  const earlierUsd = spendLimit.spentUsd;
  let liveSpend = { limitUsd: chosenLimit?.usd, likelyTotalUsd: estimate && estimate.spentUsd + estimate.likelyUsd };
  liveTracker?.setSpend({ ...liveSpend, spentUsd: earlierUsd });
  if (chosenLimit && paid) options.onEvent?.(`[SPEND] Limit: $${chosenLimit.usd.toFixed(2)} for all runs of this initiative (${chosenLimit.from}). Spent so far: $${earlierUsd.toFixed(2)}.`);
  let warnedAbout = 0;
  /** After every step more is known: how many tasks there are, and what they cost in this project. */
  const forecast = (current: LoadedProject) => {
    if (!paid) return;
    const rest = estimateRemainingCost(current, driverId, { ...estimateOptions, runs: 2_000 });
    const total = Math.round((spendLimit.spentUsd + rest.likelyUsd) * 100) / 100;
    liveSpend = { ...liveSpend, likelyTotalUsd: total };
    liveTracker?.setSpend({ ...liveSpend, spentUsd: spendLimit.spentUsd });
    if (chosenLimit && total > chosenLimit.usd && total > warnedAbout * 1.2) {
      warnedAbout = total;
      options.onEvent?.(`[SPEND] Now likely to cost $${total.toFixed(2)}, more than the limit of $${chosenLimit.usd.toFixed(2)}. The run stops there and asks.`);
    }
  };

  const contained = options.contained ?? null;
  const effectiveSandbox = contained ? sandboxConfigOf(contained) : undefined;
  /** For every agent, whoever asks for it and however its driver came here. The outermost layer, so that a saved answer is looked up with it as well. */
  const withContainment = (brief: WorkerBrief): WorkerBrief => (contained ? { ...brief, sandbox: effectiveSandbox, contained } : brief);
  let workingStage: Stage | undefined;
  /** Where the edits of `runManagedEdit` are made. */
  const managedEditDirs = new Set<string>();
  /** The outermost layer, so a saved answer is looked up with the same pointers it was given for. */
  const wrapDriver = (given: WorkerDriver): WorkerDriver => {
    const raw = withFactoryObserver(given); // Also one that somebody else made
    const inner = managed ? withRecordGuard(withReplay(raw)) : withReplay(raw);
    const shared = managed?.contextPointers ?? [];
    return { id: inner.id, dispatch: (brief) => inner.dispatch(withContainment({ ...brief, observeRepoRoot: brief.observeRepoRoot ?? callerRootDir, ...(shared.length === 0 ? {} : { pointers: [...new Set([...brief.pointers, ...shared])] }) })) };
  };
  const withReplay = (raw: WorkerDriver): WorkerDriver => {
    const full = withinSpendLimit(withChosenModel(raw, withDecisionsKept(limitDriver(raw))));
    if (!managed?.replayReadonly) return full;
    return {
      id: full.id,
      dispatch: async (brief) => {
        if (brief.accessMode === "readonly") {
          // Resolve board digest ONCE before replay lookup so lookup & dispatch use the exact same enriched brief (Finding #13)
          let readyBrief = brief;
          if (contextBoardDigestEnabled && !readyBrief.boardDigest) {
            const readerId = `${readyBrief.role}:${readyBrief.stage}${readyBrief.taskId ? `:${readyBrief.taskId}` : ""}`;
            const snap = getUnreadBoardSnapshot(rootDir, boardScope, readerId, {
              maxEntries: boardCfg?.max_digest_entries,
              maxBytes: boardCfg?.max_digest_bytes,
              claimTtlSeconds: boardCfg?.claim_ttl_seconds,
            });
            if (snap.rendered) readyBrief = { ...readyBrief, boardDigest: snap.rendered };
          }
          const replayed = managed.replayReadonly!(readyBrief, raw.id);
          if (replayed) return replayed;
          return full.dispatch(readyBrief);
        }
        return full.dispatch(brief);
      },
    };
  };
  let planWarned = false;
  /** Every call goes through here, so none can start without asking for its money first. */
  const withinSpendLimit = (inner: WorkerDriver): WorkerDriver => ({
    id: inner.id,
    dispatch: async (brief) => {
      try {
        const result = await spendLimit.guard(inner).dispatch(brief);
        if (result.planWarning && !planWarned) {
          planWarned = true;
          options.onEvent?.(`[SPEND] ${result.planWarning}`);
        }
        if (result.stoppedAtLimit && options._money) options._money.usedUp = spendLimit.explain("another try");
        return result;
      } catch (err) {
        // Without the tie-breaker the run can go on: then what the reviewer said counts
        if (err instanceof SpendLimitReached && brief.role !== "tie_breaker") throw new RunStopped(stopForMoney(err.message));
        throw err;
      }
    },
  });
  const withDecisionsKept = (inner: WorkerDriver): WorkerDriver => ({
    id: inner.id,
    dispatch: async (brief) => {
      const putBack = keepDecisions(path.join(brief.cwd, contextPath));
      // In the person's own checkout another run may be writing them
      const putOthersBack = path.resolve(brief.cwd) === callerRootDir ? () => [] : keepOtherInitiatives(brief.cwd, contextPath);
      try {
        return withoutLocalPaths(await inner.dispatch(brief), [brief.cwd, callerRootDir, ...(contained ? ["/work"] : [])]);
      } finally {
        const changed = [...putBack(), ...putOthersBack()];
        if (changed.length > 0) {
          const note = `An agent changed ${changed.join(", ")}. Restored.`;
          options.onEvent?.(`[GATE-GUARD] ${brief.role}: ${note}`);
          appendAudit(rootDir, initialProject.context.artifacts?.audit_trail_path, brief.stage, `factory:${brief.role}`, "sdd-factory:gate-guard", "FAIL", note);
          noteIncident(callerRootDir, { runId, initiativeId: initialProject.context.initiative.id, kind: "event", failureClass: `GATE_GUARD:${brief.role}`, problem: { code: "decision-restored", stage: workingStage }, sample: note });
        }
      }
    },
  });
  /** The state and the spec of the initiative. */
  const recordFiles = [...new Set([contextPath, `${path.posix.dirname(contextPath)}/spec.md`, ...(initialProject.context.artifacts?.spec_path ? [initialProject.context.artifacts.spec_path] : [])])];
  /** Only under a coordinator: nobody else works in its folder. With the real path, because a symlink to the same bytes is a change too. */
  const readRecords = (files = recordFiles): Map<string, string> =>
    new Map((managed ? files : []).map((file) => {
      const full = path.join(rootDir, file);
      if (!fs.existsSync(full)) return [file, "missing"];
      return [file, `${fs.realpathSync(full)} ${crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`];
    }));
  /**
   * Records of which the index has another version than the last commit and the disk. The files say nothing about that one,
   * and `git status` can be told to (`--assume-unchanged`), but it is what a commit would take.
   */
  const stagedApart = (files: string[]): string[] => {
    if (!managed || files.length === 0) return [];
    const entriesOf = (...args: string[]) => runCommand(["git", "--literal-pathspecs", ...args, "--", ...files], { cwd: rootDir }).stdout.toString().split("\0").filter(Boolean).map((entry) => {
      const [info, file] = [entry.slice(0, entry.indexOf("\t")).split(" "), entry.slice(entry.indexOf("\t") + 1)];
      return { file, mode: info[0], sha: info.find((part) => /^[0-9a-f]{40,64}$/.test(part))!, stage: info[2] };
    });
    const [index, head] = [entriesOf("ls-files", "--stage", "-z"), entriesOf("ls-tree", "-z", "HEAD")];
    return files.filter((file) => {
      const [staged, ...more] = index.filter((entry) => entry.file === file);
      const committed = head.find((entry) => entry.file === file);
      const onDisk = statInside(rootDir, file)?.isFile() ? readInside(rootDir, file) : null;
      if (!staged) return committed !== undefined && onDisk !== null;
      if (more.length > 0 || staged.stage !== "0") return true; // The sides of a conflict
      if (staged.mode === committed?.mode && staged.sha === committed.sha) return false;
      return !staged.mode.startsWith("100") || !isSameRecord(runCommand(["git", "cat-file", "blob", staged.sha], { cwd: rootDir }).stdout, onDisk);
    });
  };
  /** To be asked before the Factory writes or commits anything itself, or the change of somebody else goes along with that. */
  const assertRecords = (before: Map<string, string>) => {
    const now = readRecords([...before.keys()]);
    const apart = new Set(stagedApart([...before.keys()]));
    const changed = [...before].filter(([file, content]) => now.get(file) !== content || apart.has(file)).map(([file]) => `'${file}'`);
    if (changed.length === 0) return;
    throw new RunError("merge-refused", `The records ${changed.join(" and ")} in ${rootDir} were changed by somebody else while the group was built, and nobody has reviewed that, so they were not committed. Resume to go on without the change; it is kept as a patch.`);
  };
  /** Does something that takes a while and that has no reason to write `files`. `callerLooks`: at what is there when it is done. */
  const withRecordsKept = async <T>(work: () => Promise<T>, files = recordFiles, callerLooks = false): Promise<T> => {
    const before = readRecords(files);
    try {
      const result = await work();
      if (!callerLooks) assertRecords(before);
      return result;
    } catch (err) {
      if (err instanceof RunStopped) assertRecords(before); // The run ends in good order then, and may be committed
      throw err;
    }
  };
  /** The records that an agent may not change: all of them, unless it works in the coordinator's own folder to write them. */
  const recordsToKeep = ({ cwd, accessMode }: WorkerBrief): string[] => {
    if (path.resolve(cwd) !== rootDir || accessMode === "readonly" || accessMode === "verify") return recordFiles;
    return workingStage && PRE_IMPLEMENTATION_STAGES.has(workingStage) ? [] : recordFiles.filter((file) => file !== contextPath);
  };
  const withRecordGuard = (inner: WorkerDriver): WorkerDriver => ({
    id: inner.id,
    // An edit in a folder of its own is paid for and has to be saved first, so `runManagedEdit` looks after that
    dispatch: (brief) => withRecordsKept(() => inner.dispatch(brief), recordsToKeep(brief), managedEditDirs.has(brief.cwd) && brief.accessMode !== "readonly"),
  });
  /** What is shown is what runs: every tool is told its model, unless the setting says it should use its own. */
  const withChosenModel = (raw: WorkerDriver, limited: WorkerDriver): WorkerDriver => ({
    id: raw.id,
    dispatch: (brief) => {
      return limited.dispatch({ ...brief, modelChosen: brief.model !== TOOL_DEFAULT });
    },
  });
  let ownGovernor: ResourceGovernor | undefined;
  /** Made when it is first asked, because it writes to the folder that all runs share. */
  const governorOf = (): ResourceGovernor => options.governor ?? (ownGovernor ??= new ResourceGovernor({ onWaiting: options.onEvent, enforcementTier: enforcementTierOf(contained) }));
  const testConcurrency = () => governorOf().recommendedConcurrency(rootDir, MAX_TEST_CONCURRENCY);
  /** Whether agents of this driver wait for room on the computer. Under a coordinator its own driver already sees to that. */
  const isGoverned = (id: FactoryDriverId): boolean =>
    !managed && !options.dryRun && (options.governor !== undefined || (id !== "mock" && !options.driver));
  const limitDriver = (unmetered: WorkerDriver): WorkerDriver => {
    const metered = meterDriver(unmetered, spendContext);
    const decorated = managed?.decorateDriver ? managed.decorateDriver(metered) : metered;
    const raw: WorkerDriver = managed?.decorateDriver
      ? {
          id: decorated.id,
          dispatch: (brief: MeteredBrief) => {
            const withAttempt: MeteredBrief = {
              ...brief,
              attemptId: brief.attemptId ?? crypto.randomUUID(),
            };
            return decorated.dispatch(withAttempt);
          },
        }
      : decorated;
    const needSlot = typeof maxGlobalLlmWorkers === "number" && maxGlobalLlmWorkers > 0;
    const needBp = useBackpressure && (raw.id !== "mock" || Boolean(options.enableBackpressure));
    const needBriefEnrich = silenceTimeoutMs > 0 || Boolean(mcpPolicy) || contextBoardDigestEnabled || Boolean(liveTracker);
    const governed = isGoverned(raw.id);
    if (!needSlot && !needBp && !needBriefEnrich && !governed) return raw;
    return {
      id: raw.id,
      async dispatch(brief: WorkerBrief) {
        workerSeq++;
        const workerKey = `${brief.role}:${brief.stage}${brief.taskId ? `:${brief.taskId}` : ""}#${workerSeq}`;
        let enrichedBrief = brief;
        if (needBriefEnrich) {
          let boardDigest = brief.boardDigest;
          if (contextBoardDigestEnabled && !boardDigest) {
            const readerId = `${brief.role}:${brief.stage}${brief.taskId ? `:${brief.taskId}` : ""}`;
            const snap = getUnreadBoardSnapshot(rootDir, boardScope, readerId, {
              maxEntries: boardCfg?.max_digest_entries,
              maxBytes: boardCfg?.max_digest_bytes,
              claimTtlSeconds: boardCfg?.claim_ttl_seconds,
            });
            if (snap.rendered) boardDigest = snap.rendered;
          }
          const origOnActivity = brief.onActivity;
          enrichedBrief = {
            ...brief,
            ...(silenceTimeoutMs > 0 && brief.silenceTimeoutMs === undefined ? { silenceTimeoutMs } : {}),
            ...(mcpPolicy && !brief.mcpPolicy ? { mcpPolicy } : {}),
            ...(boardDigest ? { boardDigest } : {}),
            ...(liveTracker
              ? {
                  onActivity: (snap: { lastActivityEpochMs: number; elapsedMs: number }) => {
                    liveTracker.recordWorkerActivity(workerKey, snap.lastActivityEpochMs);
                    origOnActivity?.(snap);
                  },
                  onUsage: (usage: TokenUsage) => {
                    liveTracker.recordWorkerUsage(workerKey, usage.costUsd, usage.totalTokens);
                    brief.onUsage?.(usage);
                  },
                }
              : {}),
          };
        }
        const runOnce = async (enrichedBrief: WorkerBrief) => {
          liveTracker?.registerWorker({
            workerKey,
            step: step || 1,
            action: enrichedBrief.stage,
            role: enrichedBrief.role,
            model: enrichedBrief.model,
            driver: raw.id,
            taskId: enrichedBrief.taskId,
            worktree: enrichedBrief.cwd !== rootDir ? path.basename(enrichedBrief.cwd) : undefined,
            timeoutMs: enrichedBrief.timeoutMs,
            silenceTimeoutMs: enrichedBrief.silenceTimeoutMs,
          });
          try {
            if (!needSlot) return await raw.dispatch(enrichedBrief);
            const poolDir = path.join(resolveGlobalStateDir(), "slots", `driver-${raw.id}`);
            const slot = await acquireConcurrencySlot(poolDir, maxGlobalLlmWorkers!, {
              owner: `${enrichedBrief.role}:${enrichedBrief.stage}`,
              runId: enrichedBrief.runId,
              timeoutMs: concCfg?.slot_timeout_ms ?? 120_000,
            });
            try {
              return await raw.dispatch(enrichedBrief);
            } finally {
              slot.release();
            }
          } catch (err) {
            const missing = notInstalled(err, enrichedBrief);
            if (!missing) throw err;
            return missing;
          } finally {
            liveTracker?.unregisterWorker(workerKey);
          }
        };
        // Agents that only read are light. The slot is the outer one, so who waits for it keeps no agent of this tool from working
        const execOnce = () =>
          !governed || enrichedBrief.accessMode === "readonly"
            ? runOnce(enrichedBrief)
            : governorOf().withHeavySlot(
                { targetDir: enrichedBrief.cwd, owner: workerKey, runId: enrichedBrief.runId, maxParallel },
                (lease) =>
                  runOnce({
                    ...enrichedBrief,
                    extraEnv: { ...enrichedBrief.extraEnv, [HEAVY_LEASE_ENV]: lease.leaseId },
                    onSpawn: (pid) => {
                      lease.attachWorker?.(pid);
                      enrichedBrief.onSpawn?.(pid);
                    },
                  }),
              );
        if (!needBp) return execOnce();
        return dispatchWithBackpressure(execOnce, enrichedBrief, {
          stateDir: resolveGlobalStateDir(),
          driverId: raw.id,
          maxRetries: concCfg?.rate_limit_max_retries ?? 3,
          baseDelayMs: options.rateLimitBaseDelayMs ?? concCfg?.rate_limit_base_delay_ms ?? 1500,
          maxDelayMs: concCfg?.rate_limit_max_delay_ms ?? 30_000,
          remainingWallMs: () => Math.max(0, maxWallMs - (performance.now() - coreStartedAt)),
          onEvent: options.onEvent,
        });
      },
    };
  };
  const wrappedCache = new Map<FactoryDriverId, WorkerDriver>();
  const mergedRoleDrivers: Record<string, FactoryDriverId> =
    driverId === "mock"
      ? { ...(options.roleDrivers ?? {}) }
      : {
          ...configuredRoleDrivers(initialProject.config),
          ...(options.roleDrivers ?? {}),
        };
  const roleModel = (p: LoadedProject, role: string, drvId?: FactoryDriverId) =>
    resolveRoleModel(p, role, drvId, { preset: options.preset, model: options.model, effort: options.effort });
  const getDriverById = (targetId: FactoryDriverId): WorkerDriver => {
    if (!driverCache.has(targetId)) {
      if (contained) assertContainedDriver(targetId);
      driverCache.set(targetId, createDriver(targetId, options.mockHandler));
    }
    if (!wrappedCache.has(targetId)) {
      wrappedCache.set(targetId, wrapDriver(driverCache.get(targetId)!));
    }
    return wrappedCache.get(targetId)!;
  };
  const getDriverForRole = (role: string): { driver: WorkerDriver; driverId: FactoryDriverId } => {
    if (options.roleDriverInstances?.[role]) {
      const inst = options.roleDriverInstances[role];
      return { driver: wrapDriver(inst), driverId: inst.id };
    }
    const targetId = resolveRoleDriver(initialProject, role, driverId, options.roleDrivers);
    return { driver: getDriverById(targetId), driverId: targetId };
  };
  const smallFix = isFix(initialProject.context);
  // A small fix is reviewed once, as a whole
  const reviewEveryPhase =
    options.reviewEveryPhase ?? (!smallFix && Boolean(initialProject.config.factory?.review_every_phase));
  const autonomous = options.autonomous ?? Boolean(initialProject.config.factory?.autonomous);
  const rawQaMode = options.qaMode ?? initialProject.config.factory?.qa_mode ?? "direct";
  const qaMode = autonomous && rawQaMode === "human" ? "agent-then-human" : rawQaMode;
  const maxParallel = managed ? 1 : clampFiniteInt(initialProject.config.factory?.max_parallel_workers, 3, 1, 16);
  const useWorktrees = managed !== undefined || (initialProject.config.factory?.worktree_isolation ?? true);
  const maxFixCycles = clampFiniteInt(initialProject.config.factory?.max_fix_cycles, DEFAULT_MAX_FIX_CYCLES, 1, 10);
  const verifyFixCyclesLimit = clampFiniteInt(
    initialProject.config.factory?.verify_fix_cycles,
    Math.min(2, maxFixCycles),
    0,
    maxFixCycles,
  );
  const maxTotalFixCycles = clampFiniteInt(
    initialProject.config.factory?.max_total_fix_cycles,
    Math.max(8, maxFixCycles * 2),
    1,
    50,
  );
  const enforceGates = options.enforceStageGatekeepers ?? true;
  const verifyDisk = options.verifyOutputFilesOnDisk ?? true;
  /** Tests run before every review, except in a demo and when the person switched the checks off. */
  const hasLiveRoleDriver =
    driverId !== "mock" ||
    Object.values(options.roleDrivers ?? {}).some((d) => Boolean(d) && d !== "mock") ||
    Object.values(options.roleDriverInstances ?? {}).some((inst) => Boolean(inst) && inst.id !== "mock") ||
    Object.values(initialProject.config.factory?.role_drivers ?? {}).some((d) => Boolean(d) && d !== "mock");
  const runsTestGate =
    !options.dryRun && verifyDisk && (options.runTestGate === true || (enforceGates && hasLiveRoleDriver && !options.driver));
  const maxSteps = clampFiniteInt(options.maxSteps, 60, 1, 200);

  const runId = managed?.goalRunId ?? options._runId ?? (initiativeId ? `factory-${initiativeId}-${Date.now()}` : `factory-${Date.now()}`);
  if (!options.dryRun && driverId !== "mock" && driverId !== "in-session" && !options.driver) {
    const problems = findModelProblems(initialProject, driverId, modelRun);
    if (problems.length > 0) {
      return { runId, status: "BLOCKED", problem: { code: "settings", stage: knownStage(initialProject.context.stage.current) }, driver: driverId, blockedReason: `The model settings need fixing before an agent is paid:\n${problems.map((p) => `  - ${p}`).join("\n")}`, fixCyclesUsed: 0, stepsExecuted: 0, timeline: [] };
    }
    for (const warning of await lookUpLatest(initialProject, driverId, modelRun)) options.onEvent?.(`[MODELS] ${warning}`);
  }
  // Somebody who asks for a time or a preset for this run knows what they want
  if (options.workerTimeoutMs === undefined && options.maxWallMs === undefined && !options.preset) {
    for (const note of shorterThanPreset(initialProject.config.factory)) options.onEvent?.(`[TIME] ${note}`);
  }
  const requestedRung = options.autonomyRung ?? initialProject.config.factory?.autonomy_rung;
  const rungInfo = requestedRung ? resolveEffectiveAutonomyRung(rootDir, initialProject, requestedRung, callerRootDir) : undefined;
  if (rungInfo?.steppedDownReason) {
    options.onEvent?.(`[RUNG] ${rungInfo.steppedDownReason}`);
  }

  // IMP-017: Opt-in zero-cost driver binary/flag & MCP preflight before Stage 0
  const runPreflight = options.preflightCheck ?? Boolean(initialProject.config.factory?.preflight_check);
  if (runPreflight && !options.dryRun) {
    const overrideDrivers: Array<FactoryDriverId | undefined> = [
      driverId,
      ...Object.values(mergedRoleDrivers),
    ];
    const doctor = runFactoryDoctor(rootDir, initialProject, {
      driverOverrides: overrideDrivers,
      probeRunner: options.preflightProbeRunner,
      mcpLister: options.preflightMcpLister,
      contained,
    });
    for (const w of doctor.warnings) {
      options.onEvent?.(`[PREFLIGHT] WARN ${w}`);
    }
    if (!doctor.ok) {
      const failSummary = doctor.failures.join("; ");
      options.onEvent?.(`[PREFLIGHT] FAIL ${failSummary}`);
      return {
        runId,
        status: "ENVIRONMENT_FAILURE",
        problem: { code: "environment", stage: knownStage(initialProject.context.stage.current) },
        driver: driverId,
        autonomyRung: rungInfo,
        blockedReason: `Preflight harness check failed ($0.00 spent): ${failSummary}`,
        fixCyclesUsed: 0,
        stepsExecuted: 0,
        timeline: [],
      };
    }
  }

  // IMP-016: Register active generation runId on opt-in file-backed DeLM context board
  if (contextBoardEnabled && !options.dryRun) {
    setBoardActiveRunId(rootDir, boardScope, runId);
  }

  const effectiveAutonomous =
    rungInfo?.effective === "autopilot" || rungInfo?.effective === "full-autopilot"
      ? true
      : rungInfo?.effective === "investigate" || rungInfo?.effective === "draft"
        ? false
        : autonomous;
  let activePr: PullRequestRecord | null = null;
  const selfRunRoot = isFrameworkSelfRun(rootDir, options.frameworkRoot) ? path.resolve(options.frameworkRoot ?? FRAMEWORK_ROOT) : undefined;
  /** What decides whether the change is good. Looked up every time, because an agent can change the file between two checks. */
  const toolsForChecks = () => trustedTools(rootDir, { baseRef: baseOf(rootDir, loadProject(rootDir, loadOpts), activePr?.base_branch ?? options.baseBranch), callerRootDir, selfRunRoot });
  const runTestCommand = (capabilityId: string, opts: NonNullable<Parameters<typeof runToolCapability>[2]>) => {
    const trusted = toolsForChecks();
    if (trusted) options.onEvent?.(`[TESTS] '${capabilityId}' comes from ${trusted.from}.`);
    return runToolCapability(rootDir, capabilityId, { ...opts, ...(trusted ? { manifest: trusted.manifest } : {}) });
  };
  const noTests = runsTestGate ? findToolCommand(rootDir, "test_runner", "validation", selfRunRoot ? toolsForChecks()?.manifest : undefined).skippedReason : undefined;
  if (noTests && !["runtime_verify", "done"].includes(initialProject.context.stage.current)) {
    options.onEvent?.(`[TESTS] No tests will run before the reviews: ${noTests}. Until that is fixed, a person has to approve the merge.`);
  }
  const effectiveQaMode =
    (effectiveAutonomous || rungInfo?.effective === "draft") && rawQaMode === "human"
      ? "agent-then-human"
      : rawQaMode;

  const timeline: FactoryTimelineEntry[] = [];
  let fixCyclesUsed = 0;
  let stage5FixCyclesUsed = 0;
  /** The files before the repairs of this stage that no test has looked at yet. Null without any. */
  let beforeStage5Fix: ReturnType<typeof rememberFiles> = null;
  /** Not the same as "after the first cycle": failed tests cause a repair before any reviewer has looked. */
  let lastFixReview = null as FixReview | null;
  const phaseFixCyclesByStage: Record<string, number> = {};
  const lastPhaseBlockingByStage: Record<string, Array<{ id: string; description: string; evidence: string }>> = {};
  let step = 0;

  const collectTicketPointers = (): string[] => {
    const pointers: string[] = [];
    if (fs.existsSync(path.join(rootDir, ".sdd/inputs-manifest.md"))) {
      pointers.push(".sdd/inputs-manifest.md");
    }
    const dirs = ["inputs", ".sdd/tickets"];
    for (const relDir of dirs) {
      const fullDir = path.join(rootDir, relDir);
      if (!fs.existsSync(fullDir)) continue;
      try {
        for (const f of fs
          .readdirSync(fullDir)
          .filter((x) => x.endsWith(".md") && x.toLowerCase() !== "readme.md")
          .sort()) {
          pointers.push(`${relDir}/${f}`);
        }
      } catch {
        // ignore unreadable dir
      }
    }
    return pointers.slice(0, 8);
  };

  const draftRungPolicyNote =
    effectiveAutonomous || rungInfo?.effective === "draft"
      ? ` Autonomy Policy: Active rung is '${rungInfo?.effective ?? "autonomous"}' (prerequisite Gates 1-5 may carry authorized 'autonomous:factory' approvals; human sign-off is enforced at Gate 6). Audit technical, schema, PII, and contract compliance strictly, and do NOT reject solely because a Gate 1-5 approval actor is 'autonomous:factory'.`
      : "";

  const maybeArchiveResolvedIssues = (proj: LoadedProject) => {
    if (options.dryRun) return;
    const archived = archiveResolvedIssues(rootDir, proj);
    if (archived.archivedCount > 0) {
      options.onEvent?.(`[ARCHIVE] Archived ${archived.archivedCount} resolved issue(s) to ${archived.archivePath}`);
    }
  };

  /** Checks a stage and writes down what was run and what came out, in the state and in the audit trail. */
  const runStageCheck = (proj: LoadedProject, checkKey: GatekeeperStage) => {
    const check = evaluateStageGate(proj, checkKey, { verifyOutputFilesOnDisk: verifyDisk });
    const record = stageCheckRecord(check, { verifyOutputFilesOnDisk: verifyDisk });
    proj.context.checks[checkKey] = record;
    appendAudit(rootDir, proj.context.artifacts?.audit_trail_path, proj.context.stage.current, "factory:gatekeeper", record.command!, check.ok ? "PASS" : "FAIL", record.result!);
    return check;
  };

  let lastCompile: string | null = null;
  const maybeCompileProjections = (stageName: string) => {
    if (
      options.dryRun ||
      smallFix ||
      (stageName !== "start" && stageName !== "specification" && stageName !== "planning" && !stageName.startsWith("wave_"))
    ) {
      return;
    }
    try {
      const compiled = compileProject({ rootDir, initiativeId });
      options.onEvent?.(
        `[COMPILE] Synced projections after ${stageName} (${compiled.updated.length} updated, ${compiled.created.length} created).`,
      );
      if (stageName === "start") return;
      lastCompile = `Compiled ${compiled.totalFiles} files (${compiled.created.length} created, ${compiled.updated.length} updated). All are up to date.`;
      appendAudit(rootDir, initialProject.context.artifacts?.audit_trail_path, stageName, "factory:compiler", "sdd compile", "PASS", lastCompile);
    } catch {
      // Ignore in minimal mock fixtures lacking full adapter paths
    }
  };

  // Pluggable VCS / PR layer: every change is a branch + PR, every review is a PR comment, every final approve merges the PR
  // Under autonomy rung "investigate", never mutate git branches or open PRs.
  const vcsConfig = {
    ...(initialProject.config.factory?.vcs ?? { provider: "disabled" as VcsProviderId }),
    ...(options.vcsProvider ? { provider: options.vcsProvider } : {}),
    ...(options.vcsTransport ? { transport: options.vcsTransport } : {}),
    ...(options.baseBranch ? { base_branch: options.baseBranch } : {}),
    // A coordinator has the branch checked out itself, and keeps pull requests and approvals outside the tree
    ...(managed || rungInfo?.effective === "investigate" ? { provider: "disabled" as VcsProviderId } : {}),
  };
  const vcs: VcsAdapter = (managed ? undefined : options.vcsAdapter) ?? createVcsAdapter(vcsConfig);
  /** The project where the change will be merged, when this run works elsewhere. Git will not merge over someone's changes there. */
  const landing = rootDir !== callerRootDir && vcs.id === "local-git" ? projectOnBranch(rootDir, vcsConfig.base_branch ?? "main") : undefined;

  const syncPrPointer = (pr: PullRequestRecord | null) => {
    if (!pr || options.dryRun) return;
    const p = loadProject(rootDir, loadOpts);
    p.context.pull_request = {
      id: pr.id,
      provider: pr.provider,
      branch: pr.branch,
      base_branch: pr.base_branch,
      status: pr.status,
      url: pr.url,
      merge_commit: pr.merge_commit ?? null,
    };
    persistContext(rootDir, p.context, contextPath);
  };

  if (managed && !options.dryRun) {
    if (!isGitRepoWithCommit(rootDir)) {
      return {
        runId,
        status: "BLOCKED",
        problem: { code: "environment", stage: knownStage(initialProject.context.stage.current) },
        driver: driverId,
        blockedReason: `A coordinator-managed run needs a git worktree with a commit, and ${path.basename(rootDir)} is none.`,
        fixCyclesUsed: 0,
        stepsExecuted: 0,
        timeline: [],
      };
    }
    // Nobody else works in the coordinator's worktree
    clearHeldUserFiles(rootDir);
  } else if (!options.dryRun) {
    const outputPaths = (initialProject.context.tasks ?? []).flatMap((t) => t.output_paths ?? []);
    const { held, partiallyStaged } = holdBackUserFiles(rootDir, outputPaths, [...(smallFix ? FIX_LOCAL_FILES : []), ...(options._localSettings ?? [])]);
    if (rungInfo?.effective !== "investigate" && partiallyStaged.length > 0) {
      return {
        runId,
        status: "BLOCKED",
        problem: { code: "local-changes", stage: knownStage(initialProject.context.stage.current) },
        driver: driverId,
        autonomyRung: rungInfo,
        blockedReason: `Partly staged changes would be lost by Factory commits and merges: ${partiallyStaged.join(", ")}. Commit, stash or fully stage them, then run again.`,
        fixCyclesUsed: 0,
        stepsExecuted: 0,
        timeline: [],
      };
    }
    if (smallFix && held.length > 0 && !useWorktrees) {
      return {
        runId,
        status: "BLOCKED",
        problem: { code: "local-changes", stage: knownStage(initialProject.context.stage.current) },
        driver: driverId,
        autonomyRung: rungInfo,
        blockedReason: `You have uncommitted changes (${held.slice(0, 8).join(", ")}) and factory.worktree_isolation is off, so this fix could overwrite them. Commit or stash them first.`,
        fixCyclesUsed: 0,
        stepsExecuted: 0,
        timeline: [],
      };
    }
    const mine = [...held, ...(landing ? listUncommittedUserFiles(landing) : [])];
    if (mine.length > 0) {
      const shown = mine.slice(0, 8).join(", ") + (mine.length > 8 ? ` and ${mine.length - 8} more` : "");
      options.onEvent?.(`[VCS] Leaving ${mine.length} uncommitted file(s) of yours alone: ${shown}. Commit them first if workers need them.`);
    }
  }

  if (!options.dryRun && vcs.id !== "disabled") {
    activePr = vcs.ensureChangePr({
      rootDir,
      initiativeId: initialProject.context.initiative.id,
      title: initialProject.context.initiative.title,
    });
    if (activePr) {
      syncPrPointer(activePr);
      options.onEvent?.(
        `[VCS] ${activePr.id} (${activePr.provider}) active on branch '${activePr.branch}' -> '${activePr.base_branch}'`,
      );
      appendAudit(
        rootDir,
        initialProject.context.artifacts?.audit_trail_path,
        "vcs",
        `vcs:${activePr.provider}`,
        `sdd-vcs:open-pr`,
        "PASS",
        `${activePr.id} ${activePr.branch} -> ${activePr.base_branch}`,
      );
      // A commit of their own, so that merging later can tell that nothing in the person's folder is lost
      if (options._takenAlong?.length) vcs.commitStage({ rootDir, pr: activePr, stage: "inputs", message: "take along uncommitted files" });
    }
  }

  if (!options.dryRun) {
    const p = loadProject(rootDir, loadOpts);
    const before = JSON.stringify(p.context);
    if (p.context.stage.status === "not_started") p.context.stage.status = "in_progress";
    // The write guard inside workers reads gate modes from here
    for (const [gateId, { mode }] of Object.entries(resolveEffectiveGates(p.config, p.context, p.activePacks))) {
      if (p.context.gates[gateId]) p.context.gates[gateId].mode = mode;
    }
    if (smallFix && p.context.tasks.every((t) => t.status !== "done")) p.context.initiative.base_commit = managed?.mergedEditBase ?? headCommit(rootDir);
    if (JSON.stringify(p.context) !== before) persistContext(rootDir, p.context, contextPath);
  }
  const ownerRole = initialProject.activePacks.some((p) => p.id === "data-engineering" || p.id === "open-data-product")
    ? "data_product_owner"
    : "owner";
  /** Brings a small fix's record in line with what its workers changed so far. */
  const updateFixRecord = (p: LoadedProject) => {
    const change = smallFix && !options.dryRun ? measureFix(rootDir, p.context) : null;
    if (!change) return null;
    recordFixChange(p, change, { callerRootDir, localSettings: options._localSettings });
    for (const task of p.context.tasks) {
      if (task.status === "done") task.spec_slice_sha = computeTaskSpecSliceSha(p, task);
    }
    return change;
  };

  const graphCfg = initialProject.config.context_graph;
  let graphNoticeGiven = false;
  const maybeRefreshGraph = (trigger: string) => {
    if (options.dryRun || !graphCfg || graphCfg.provider === "none" || graphCfg.auto_refresh === false) return;
    const g = refreshContextGraph(rootDir, graphCfg);
    if (g.ran) {
      options.onEvent?.(`[GRAPH] Refreshed (${g.effective}) after ${trigger}: ${g.detail}`);
    } else if (g.skippedWhenContained && !graphNoticeGiven) {
      graphNoticeGiven = true;
      options.onEvent?.(`[GRAPH] WARN ${g.detail}`);
    }
  };
  // The overview of the requirements has to describe the ones this run starts from
  if (initialProject.context.stage.current === "discovery") maybeCompileProjections("start");
  maybeRefreshGraph("startup");

  // Recovery-as-reconciliation on startup: clean orphaned worktrees, verify branch/PR, invalidate drifted approvals/reviews/tasks
  const recProj = options.dryRun ? null : loadProject(rootDir, loadOpts);
  const reconciliation = recProj
    ? reconcileFactoryStateOnStartup(rootDir, recProj, { callerRootDir })
    : {
        orphanedWorktreesCleaned: 0,
        invalidatedGates: [],
        invalidatedReviews: [],
        invalidatedTasks: [],
        warnings: [],
        mutatedContext: false,
      };
  if (recProj && reconciliation.mutatedContext) {
    persistContext(rootDir, recProj.context, contextPath);
  }
  if (
    reconciliation.orphanedWorktreesCleaned > 0 ||
    reconciliation.invalidatedGates.length > 0 ||
    reconciliation.invalidatedReviews.length > 0 ||
    reconciliation.invalidatedTasks.length > 0
  ) {
    options.onEvent?.(
      `[RECONCILE] Startup reconciliation: cleaned_worktrees=${reconciliation.orphanedWorktreesCleaned}, invalidated_gates=[${reconciliation.invalidatedGates.join(",")}], invalidated_reviews=[${reconciliation.invalidatedReviews.join(",")}], invalidated_tasks=[${reconciliation.invalidatedTasks.join(",")}]`,
    );
  }
  const reconciliationSummary =
    reconciliation.orphanedWorktreesCleaned > 0 ||
    reconciliation.invalidatedGates.length > 0 ||
    reconciliation.invalidatedReviews.length > 0 ||
    reconciliation.invalidatedTasks.length > 0 ||
    reconciliation.warnings.length > 0
      ? {
          orphanedWorktreesCleaned: reconciliation.orphanedWorktreesCleaned,
          invalidatedGates: reconciliation.invalidatedGates,
          invalidatedReviews: reconciliation.invalidatedReviews,
          invalidatedTasks: reconciliation.invalidatedTasks,
          warnings: reconciliation.warnings,
        }
      : undefined;

  const runStartedAt = performance.now();
  const cfgBudgets = initialProject.config.factory?.budgets;
  const maxCostUsd = spendLimit.limitUsd;
  const tokenBudgetResolved = resolveEffectiveTokenBudgetLimit(initialProject, {
    maxTokens: options.maxTokens,
    enforceTierTokenBudget: options.enforceTierTokenBudget,
  });
  const maxTokens = tokenBudgetResolved.maxTokens;
  const budgetWarnAtPct = options.budgetWarnAtPct ?? cfgBudgets?.warn_at_pct ?? 80;
  const enforceDiffScope =
    managed !== undefined ||
    (options.enforceDiffScope ??
      initialProject.config.factory?.enforce_diff_scope ??
      (driverId !== "mock" && !options.driver));
  let budgetWarnEmitted = false;
  let budgetWrapUpSuffix = "";

  const checkRunBudget = (checkpointLabel: string, activeProject: LoadedProject): FactoryRunResult | null => {
    if (options.dryRun) return null;
    const spending = {
      timeline,
      elapsedMs: performance.now() - runStartedAt,
      maxWallMs,
      earlierUsd,
      maxTokens,
      warnAtPct: budgetWarnAtPct,
      checkpointLabel,
    };
    let evalRes = evaluateRunBudget({ ...spending, maxCostUsd });
    // Money is checked where it is spent (`withinSpendLimit`). What is left may be free, such as the merge
    if (evalRes.metric === "cost_usd" && evalRes.exceeded) evalRes = evaluateRunBudget(spending);
    if (evalRes.exceeded) {
      persistContext(rootDir, activeProject.context, contextPath);
      saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
      const reason = evalRes.reason ?? `Exceeded configured Factory budget before ${checkpointLabel}.`;
      options.onEvent?.(`[BUDGET-EXCEEDED] ${reason}`);
      appendAudit(
        rootDir,
        activeProject.context.artifacts?.audit_trail_path,
        activeProject.context.stage.current,
        "factory:budget-breaker",
        `sdd-factory:budget-${evalRes.metric ?? "limit"}`,
        "FAIL",
        reason,
      );
      // Outer runFactory wrapper appends the single terminal factory-runs.tsv row per runId
      return {
        runId,
        status: "BUDGET_EXCEEDED",
        problem: { code: "budget", stage: knownStage(activeProject.context.stage.current) },
        driver: driverId,
        blockedReason: reason,
        reconciliation: reconciliationSummary,
        fixCyclesUsed,
        stepsExecuted: step,
        totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
        pullRequest: activePr ?? undefined,
        timeline,
      };
    }
    if (evalRes.warnThresholdReached && !budgetWarnEmitted && evalRes.wrapUpNote) {
      budgetWarnEmitted = true;
      budgetWrapUpSuffix = `\n${evalRes.wrapUpNote}`;
      options.onEvent?.(evalRes.wrapUpNote);
      appendAudit(
        rootDir,
        activeProject.context.artifacts?.audit_trail_path,
        activeProject.context.stage.current,
        "factory:budget-breaker",
        "sdd-factory:budget-warn",
        "WARN",
        evalRes.wrapUpNote,
      );
    }
    return null;
  };

  /** The next call could go over the limit. What is on disk is complete, so resuming goes on from here. */
  const stopForMoney = (reason: string): FactoryRunResult => {
    saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
    options.onEvent?.(`[BUDGET-EXCEEDED] ${reason}`);
    appendAudit(rootDir, initialProject.context.artifacts?.audit_trail_path, initialProject.context.stage.current, "factory:spend-limit", "sdd-factory:budget-cost_usd", "FAIL", reason);
    return {
      runId,
      status: "BUDGET_EXCEEDED",
      problem: { code: "budget", stage: workingStage ?? knownStage(initialProject.context.stage.current) },
      driver: driverId,
      blockedReason: reason,
      reconciliation: reconciliationSummary,
      fixCyclesUsed,
      stepsExecuted: step,
      totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
      pullRequest: activePr ?? undefined,
      timeline,
    };
  };

  const enforceReadonlyOrVerifyGuard = (
    stageLabel: string,
    roleLabel: string,
    accessMode: "readonly" | "verify",
    beforeSnap: WorkspaceMutationSnapshot | null,
    activeProject: LoadedProject,
    /** Where the agent worked. The state can still name the stage before. */
    stage: Stage,
  ): FactoryRunResult | null => {
    if (!enforceDiffScope || !beforeSnap) return null;
    const mut = detectUnauthorizedMutations(rootDir, beforeSnap, accessMode);
    if (mut.ok) return null;
    const detail = mut.violations.map((v) => v.detail).join("; ");
    const revertNote =
      mut.revertedPaths.length > 0 ? ` (reverted tracked file(s): ${mut.revertedPaths.join(", ")})` : "";
    const msg = `Unauthorized ${accessMode} mutation by ${roleLabel} during ${stageLabel}: ${detail}${revertNote}`;
    options.onEvent?.(`[SCOPE-GUARD] ${msg}`);
    activeProject.context.issues = activeProject.context.issues ?? [];
    activeProject.context.issues.push({
      id: `SCOPE-${accessMode.toUpperCase()}-${step}`,
      axis: "standards",
      severity: "blocking",
      description: msg,
      evidence: mut.violations.map((v) => v.path).join(", "),
      status: "open",
    });
    persistContext(rootDir, activeProject.context, contextPath);
    appendAudit(
      rootDir,
      activeProject.context.artifacts?.audit_trail_path,
      activeProject.context.stage.current,
      `factory:scope-guard:${roleLabel}`,
      `sdd-factory:scope-${accessMode}`,
      "FAIL",
      msg,
    );
    timeline.push({
      timestamp: new Date().toISOString(),
      step,
      action: `SCOPE_GUARD(${stageLabel})`,
      role: roleLabel,
      model: "deterministic-harness",
      verdict: "FAIL",
      problem: { code: "out-of-scope", stage },
      durationMs: 0,
      summary: msg,
    });
    saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
    return {
      runId,
      status: "BLOCKED",
      problem: { code: "out-of-scope", stage },
      driver: driverId,
      blockedReason: msg,
      reconciliation: reconciliationSummary,
      fixCyclesUsed,
      stepsExecuted: step,
      totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
      pullRequest: activePr ?? undefined,
      timeline,
    };
  };

  const enforcePreImplementationFence = (
    stageLabel: string,
    roleLabel: string,
    beforeSnap: WorkspaceMutationSnapshot | null,
    activeProject: LoadedProject,
  ): FactoryRunResult | null => {
    if (!enforceDiffScope || !beforeSnap) return null;
    const mut = detectPreImplementationMutations(rootDir, beforeSnap, stageLabel, {
      quarantineTag: `${runId}-${stageLabel}-step-${step}`,
    });
    if (mut.ok) return null;
    const detail = mut.violations.map((v) => v.detail).join("; ");
    const revertNote =
      mut.revertedPaths.length > 0 ? ` (reverted tracked: ${mut.revertedPaths.join(", ")})` : "";
    const quarantineNote =
      mut.quarantinedPaths.length > 0
        ? ` (quarantined untracked to: ${mut.quarantinedPaths.map((q) => q.quarantinedTo).join(", ")})`
        : "";
    const msg = `Pre-implementation write fence blocked ${roleLabel} during '${stageLabel}': ${detail}${revertNote}${quarantineNote}`;
    options.onEvent?.(`[SCOPE-GUARD] ${msg}`);
    activeProject.context.issues = activeProject.context.issues ?? [];
    activeProject.context.issues.push({
      id: `SCOPE-PREIMPL-${step}`,
      axis: "standards",
      severity: "blocking",
      description: msg,
      evidence: mut.violations.map((v) => v.path).join(", "),
      status: "open",
    });
    persistContext(rootDir, activeProject.context, contextPath);
    appendAudit(
      rootDir,
      activeProject.context.artifacts?.audit_trail_path,
      activeProject.context.stage.current,
      `factory:scope-guard:${roleLabel}`,
      `sdd-factory:scope-preimpl-${stageLabel}`,
      "FAIL",
      msg,
    );
    timeline.push({
      timestamp: new Date().toISOString(),
      step,
      action: `SCOPE_GUARD_PREIMPL(${stageLabel})`,
      role: roleLabel,
      model: "deterministic-harness",
      verdict: "FAIL",
      problem: { code: "out-of-scope", stage: knownStage(stageLabel) },
      durationMs: 0,
      summary: msg,
    });
    saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
    return {
      runId,
      status: "BLOCKED",
      problem: { code: "out-of-scope", stage: knownStage(stageLabel) },
      driver: driverId,
      blockedReason: msg,
      reconciliation: reconciliationSummary,
      fixCyclesUsed,
      stepsExecuted: step,
      totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
      pullRequest: activePr ?? undefined,
      timeline,
    };
  };

  /** The person decides whether another round is worth its price. */
  const anotherRound = (reviewers: string[], fixer: string): string => {
    const usual = (role: string, stage: string) => {
      const id = resolveRoleDriver(initialProject, role, driverId, options.roleDrivers);
      return spendLimit.usual({ role, stage, driver: id, ...roleModel(initialProject, role, id) });
    };
    const usd = usual(fixer, "fix_cycle") + reviewers.reduce((sum, role) => sum + usual(role, "validation"), 0);
    return usd > 0 ? ` Another round of repair and review usually costs $${usd.toFixed(2)}. To pay for it, resume the run; to change more yourself first, edit the files and then resume.` : "";
  };

  /** Side by side, or one after the other where only one worker may run at a time. */
  const bothOf = async <T>(first: () => Promise<T>, second: () => Promise<T>): Promise<[T, T]> =>
    managed ? [await first(), await second()] : Promise.all([first(), second()]);

  /** What an isolated worker is told to read. What was never committed is not in its folder: it gets the text instead. */
  const handOver = (workDir: string, brief: Pick<WorkerBrief, "pointers" | "inlineContext">) => {
    const missing = brief.pointers.filter((p) => !fs.existsSync(path.join(workDir, p)) && fs.existsSync(path.join(rootDir, p)));
    return {
      pointers: brief.pointers.filter((p) => !missing.includes(p)),
      inlineContext: [...(brief.inlineContext ?? []), ...missing.map((p) => ({ label: p, content: fs.readFileSync(path.join(rootDir, p), "utf8") }))],
    };
  };

  /** What the comment policy and the size limit say about an edit that is about to be merged. */
  const policyProblems = (
    workDir: string,
    changed: string[],
    { label, tasks, baseRef }: { label: string; tasks: SddTask[]; baseRef?: string },
  ): Array<{ path: string; detail: string }> => {
    if (changed.length === 0) return [];
    const { comments, pr_size: size } = initialProject.config.quality_checks ?? {};
    const problems: Array<{ path: string; detail: string }> = [];
    if (comments?.mode && comments.mode !== "off") {
      const report = runCommentPolicyCheck(workDir, changed, comments);
      for (const w of report.warnings) options.onEvent?.(`[COMMENT-WARN] ${w.file}:${w.line} ${w.message}`);
      for (const e of report.errors) problems.push({ path: e.file, detail: `Comment policy (${e.file}:${e.line}): ${e.message}` });
    }
    if (size && size.mode !== "off") {
      const diff = measureGitDiffBudget(workDir, { baseRef, exclude: size.exclude, onlyPaths: baseRef ? undefined : changed });
      const verdict = evaluatePrSizeBudget(diff, size, {
        perTask: true,
        taskId: label,
        undoTier: diff.available ? classifyDiffUndoTier(diff.files.map((f) => f.path)).tier : undefined,
        trustDemoted: evaluateTrustCalibration(rootDir, initialProject.config.factory?.trust_calibration).shouldDemote,
        taskWaivers: tasks.flatMap((t) => (t.size_exception?.trim() ? [{ taskId: t.id, reason: t.size_exception.trim() }] : [])),
      });
      for (const w of verdict.warnings) options.onEvent?.(`[PR-SIZE-WARN] ${w}`);
      for (const e of verdict.errors) problems.push({ path: tasks[0]?.output_paths?.[0] ?? label, detail: e });
    }
    return problems;
  };

  /** Lets the coordinator commit what is on disk, so that a crash loses at most the step it happens in. */
  const checkpoint = () => {
    if (options.dryRun || !managed?.onCheckpointCommit || !hasFactoryChanges(rootDir)) return;
    managed.onCheckpointCommit(rootDir, workingStage ?? "start", timeline.at(-1)?.action ?? "start");
  };

  /** Files a repair of the whole change may touch. Without declared paths that is the project, as it was for the task. */
  const repairPaths = (proj: LoadedProject, cited: string[]): string[] => {
    const tasks = proj.context.tasks ?? [];
    if (smallFix || tasks.some((t) => !t.output_paths?.length)) return [];
    // A reviewer cites the spec as evidence. That does not allow a repair to rewrite it
    return [...new Set([...tasks.flatMap((t) => t.output_paths ?? []), ...cited.filter((f) => !f.startsWith(".sdd/"))])];
  };

  interface ManagedEdit {
    taskId: string;
    /** What the coordinator is told: `implementation`, `wave_fix:<wave>`, `fix_cycle` or `verify_fix`. */
    stage: string;
    at: Stage;
    /** The name in the timeline. */
    action: string;
    driver: WorkerDriver;
    /** Written for the coordinator's worktree. It is moved to the edit's own. */
    brief: WorkerBrief;
    /** The brief's stage when a refused edit is repaired, if it is another one. */
    repairStage?: string;
    outputPaths: string[];
    tasks: SddTask[];
    /** Verified files this edit has to leave alone. */
    frozen?: ReadonlyMap<string, string>;
  }

  /** Ends the run at an edit that was not merged. `spent`: its last call, when the timeline does not have it yet. */
  const haltEdit = (edit: ManagedEdit, code: ProblemCode, reason: string, spent?: WorkerResult): FactoryRunResult => {
    timeline.push({
      timestamp: new Date().toISOString(),
      step,
      action: edit.action,
      role: edit.brief.role,
      model: edit.brief.model,
      taskId: edit.taskId,
      verdict: "FAIL",
      problem: { code, stage: edit.at },
      durationMs: spent?.durationMs ?? 0,
      usage: spent?.usage,
      summary: reason,
    });
    appendAudit(rootDir, initialProject.context.artifacts?.audit_trail_path, edit.at, `factory:managed-edit:${edit.taskId}`, `sdd-factory:${edit.stage}`, "FAIL", reason);
    saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
    return {
      runId,
      status: "BLOCKED",
      problem: { code, stage: edit.at },
      driver: edit.driver.id,
      blockedReason: reason,
      reconciliation: reconciliationSummary,
      fixCyclesUsed,
      stepsExecuted: step,
      totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
      timeline,
    };
  };

  /** Asks the coordinator for one repair. Its allowance outlasts this run. Returns why there is none left. */
  const refusedRepair = (edit: Pick<ManagedEdit, "taskId" | "stage">, reason: string): string | null => {
    const grant = managed?.consumeRepair?.({ taskId: edit.taskId, stage: edit.stage, reason });
    return grant && !grant.allowed ? `The goal has used up its repairs (${grant.used}/${grant.max}).` : null;
  };

  /** What earlier reviews of the same work saw and said. */
  interface ReviewedBefore {
    cycle: number;
    /** Reviews in a row that ended with something blocking. */
    refusals: number;
    blocking: ReviewIssue[];
    treeSha?: string;
  }
  const seenBy = (before: ReviewedBefore | null, treeSha: string | undefined, blocking: ReviewIssue[]): ReviewedBefore => ({
    cycle: (before?.cycle ?? 0) + 1,
    refusals: blocking.length > 0 ? (before?.refusals ?? 0) + 1 : 0,
    blocking: [...(before?.blocking ?? []), ...blocking],
    treeSha,
  });

  interface SettledReview {
    /** What still has to be repaired. */
    blocking: ReviewIssue[];
    /** What is only a warning now, for a person to see. */
    notes: Array<ReviewIssue & { downgraded_because: string }>;
  }
  /** Without the notes that are about to be written again. */
  const withoutRepeated = (issues: Array<Record<string, unknown>>, notes: SettledReview["notes"]) =>
    issues.filter((i) => !(i.downgraded_because && notes.some((note) => note.description === i.description && note.evidence === i.evidence)));

  const tieBreakerEnabled = options.reviewTieBreaker ?? initialProject.config.factory?.review_tie_breaker ?? true;
  /** An agent of another vendor than all `reviewers`. Only from the tools that this project uses anyway: nobody else gets to see its code. */
  const tieBreakerFor = (reviewers: string[]) => {
    const resolved = (role: string) => {
      const { driver, driverId: id } = getDriverForRole(role);
      return { driver, id, ...roleModel(initialProject, role, id) };
    };
    const disputing = reviewers.map(resolved);
    return ["tie_breaker", "implementer", "verifier", "stage_reviewer"].map(resolved).find((candidate) =>
      disputing.every((reviewer) => checkCrossVendorReview({
        workerDriver: candidate.id, workerModel: candidate.model, reviewerDriver: reviewer.id, reviewerModel: reviewer.model,
        allowSameVendorReview: managed?.allowSameVendorReview,
      }).ok));
  };

  /**
   * Decides which findings of a review still stop the work, so that it does not go back and forth without end. First by rules,
   * which cost nothing; after the second refusal in a row an agent of another vendor is asked about the rest, once.
   */
  const settleReview = async (review: {
    issues: ReviewIssue[];
    before: ReviewedBefore | null;
    /** The roles that found them. */
    reviewers: string[];
    at: Stage;
    label: string;
    taskId?: string;
    cwd: string;
    /** Since the review before. */
    changed: string[];
    allowedOutputPaths?: string[];
    protectedPaths: string[];
    diff: () => string;
  }): Promise<SettledReview> => {
    const [cycle, refusals] = [(review.before?.cycle ?? 0) + 1, (review.before?.refusals ?? 0) + 1];
    const notes: SettledReview["notes"] = [];
    const log = (actor: string, verdict: string, message: string) => {
      options.onEvent?.(message);
      appendAudit(rootDir, initialProject.context.artifacts?.audit_trail_path, review.at, `factory:${actor}`, `sdd-factory:review-cycle-${cycle}`, verdict, message);
    };
    const converged = classifyReviewConvergence({
      cycle, issues: review.issues, priorBlockingIssues: review.before?.blocking ?? [], changedSinceLastReview: review.changed,
      allowedOutputPaths: review.allowedOutputPaths, protectedPaths: review.protectedPaths,
    });
    for (const { issue, reason } of converged.downgradedToWarning) {
      notes.push({ ...issue, downgraded_because: reason });
      log("review-convergence", "WARN", `[CONVERGENCE] Downgraded [${issue.id}] to warning (${review.label}): ${reason}. ${issue.description}`);
    }
    for (const print of converged.repeatedFingerprints) log("review-convergence", "INFO", `[CONVERGENCE] The reviewer repeats a finding in cycle ${cycle} (${review.label}): ${print}`);
    if (!tieBreakerEnabled || refusals < 2 || converged.blocking.length === 0) return { blocking: converged.blocking, notes };

    const judge = tieBreakerFor(review.reviewers);
    const brief: Pick<WorkerBrief, "pointers" | "inlineContext"> = {
      pointers: [".sdd/constitution.md", TRUTH_MAP, ...recordFiles].filter((file) => fs.existsSync(path.join(rootDir, file))),
    };
    const tie = await runReviewTieBreaker({
      cycle: refusals, blocking: converged.blocking, driver: judge?.driver ?? null, diff: review.diff(), repeatedFingerprints: converged.repeatedFingerprints,
      brief: withGoal({
        runId, role: "tie_breaker", stage: `tie_breaker:${review.at}`, taskId: review.taskId, model: judge?.model ?? "", effort: judge?.effort ?? "", cwd: review.cwd,
        workerPreamblePath: ".sdd/constitution.md", ...handOver(review.cwd, brief), objective: "", accessMode: "readonly", timeoutMs: Math.min(workerTimeoutMs, 300_000),
      }),
    });
    for (const { issue, reason } of tie.downgraded) {
      notes.push({ ...issue, downgraded_because: `tie-breaker: ${reason}` });
      log("tie-breaker", "WARN", `[TIE-BREAKER] Downgraded [${issue.id}] to warning: ${reason}`);
    }
    if (tie.problem) log("tie-breaker", "SKIPPED", `[TIE-BREAKER] Everything keeps blocking (${review.label}): ${tie.problem}`);
    if (tie.result && judge) {
      const passed = tie.blocking.length === 0;
      timeline.push({
        timestamp: new Date().toISOString(),
        step,
        action: `TIE_BREAKER(${review.label})`,
        role: "tie_breaker",
        model: judge.model,
        taskId: review.taskId,
        verdict: passed ? "PASS" : "FAIL",
        problem: passed ? undefined : { code: tie.result.ok ? "review-blocked" : agentProblem(tie.result), stage: review.at },
        durationMs: tie.result.durationMs,
        usage: tie.result.usage,
        summary: tie.problem ?? `${tie.downgraded.length} finding(s) are nits, ${tie.blocking.length} still block.`,
      });
    }
    return { blocking: tie.blocking, notes };
  };

  /** Whether the folder of an unmerged edit still has exactly what the worker left there. */
  const isIntact = (saved: { workDir: string; reviewedTreeSha: string }): boolean =>
    fs.existsSync(saved.workDir) && captureWorktreeTreeSha(saved.workDir) === saved.reviewedTreeSha;

  /**
   * One code edit under a coordinator. It is made in a worktree of its own, checked and reviewed there, and only the tree
   * that passed is merged. What a reviewer refuses goes back to the worker in the same worktree, as long as repairs are
   * allowed. `halt` is set when the run has to end; without it, a failed `res` is the caller's to report.
   */
  const runManagedEdit = async (edit: ManagedEdit): Promise<{ res: WorkerResult; wt: TaskWorktree; commitSha?: string; halt?: FactoryRunResult }> => {
    checkpoint();
    managed?.beforeEdit?.();
    const headProc = runCommand(["git", "rev-parse", "HEAD"], { cwd: rootDir });
    const currentHeadSha = headProc.exitCode === 0 ? new TextDecoder().decode(headProc.stdout).trim() : "";
    const pendingKey = currentHeadSha ? { taskId: edit.taskId, stage: edit.stage, baseSha: currentHeadSha } : null;
    const recoveredPending = pendingKey ? managed?.loadPendingEdit?.(pendingKey) ?? null : null;
    const alreadyMerged = recoveredPending?.mergedSha;
    const canReusePending = recoveredPending !== null && (alreadyMerged !== undefined || isIntact(recoveredPending));

    // Reuse a durable completed-but-unmerged edit worktree after crash instead of redispatching a paid worker
    const wt: TaskWorktree = canReusePending
      ? (() => {
          const cwd = fs.existsSync(recoveredPending.workDir) ? recoveredPending.workDir : rootDir; // Of a merged edit it can be gone
          const topP = runCommand(["git", "rev-parse", "--show-toplevel"], { cwd });
          const treeP = runCommand(["git", "rev-parse", `${recoveredPending.baseSha}^{tree}`], { cwd });
          return {
            taskId: edit.taskId,
            workDir: recoveredPending.workDir,
            worktreeRoot: topP.exitCode === 0 && cwd !== rootDir ? new TextDecoder().decode(topP.stdout).trim() : recoveredPending.workDir,
            branchName: recoveredPending.branchName,
            baseSha: recoveredPending.baseSha,
            baseTreeSha: treeP.exitCode === 0 ? new TextDecoder().decode(treeP.stdout).trim() : recoveredPending.baseSha,
            isolated: true as const,
          };
        })()
      : { ...createTaskWorktree(rootDir, runId, `${edit.taskId}-${crypto.randomUUID().slice(0, 8)}`, true), taskId: edit.taskId };
    if (!wt.isolated) throw new RunError("environment", `No worktree could be made for ${edit.taskId}.`);
    const effectivePendingKey = { taskId: edit.taskId, stage: edit.stage, baseSha: wt.baseSha };
    const issuePrefix = `PREMERGE:${edit.taskId}:`;
    const isOpen = (iss: Record<string, unknown>) => String(iss.id).startsWith(issuePrefix) && iss.severity === "blocking" && iss.status === "open";
    const protectedPaths = [...(managed?.extraProtectedPaths ?? []), ...recordFiles];
    managedEditDirs.add(wt.workDir);
    let records = readRecords();
    /** After the Factory has written them itself. */
    const ownWrite = (context: LoadedProject["context"]) => {
      persistContext(rootDir, context, contextPath);
      records = readRecords();
    };
    /** What the reviewer had found in earlier attempts is settled by the edit that was merged. */
    const settleFindings = () => {
      const proj = loadProject(rootDir, loadOpts);
      const settled = (proj.context.issues ?? []).filter(isOpen);
      for (const iss of settled) iss.status = "fixed";
      if (settled.length > 0) ownWrite(proj.context);
      return settled;
    };
    let keep = false;
    try {
      if (recoveredPending && alreadyMerged) {
        options.onEvent?.(`[RECOVERY] The reviewed edit of ${edit.taskId} was already merged (${alreadyMerged.slice(0, 8)}) when the run was interrupted.`);
        // The findings themselves were lost with the process. Their text is still in the issues
        const findings = settleFindings().flatMap((iss) => reviewFindings(undefined, [String(iss.description)], String(iss.evidence ?? "").split(", ").filter(Boolean)));
        if (findings.length > 0) managed?.onSettledBlockingFindings?.(findings);
        managed?.savePendingEdit?.(effectivePendingKey, null);
        return { res: recoveredPending.res, wt, commitSha: alreadyMerged };
      }
      if (!canReusePending) {
        const setup = await prepareWorktree(rootDir, wt.workDir, undefined, {
          contained,
          baseRef: baseOf(rootDir, loadProject(rootDir, loadOpts), activePr?.base_branch ?? options.baseBranch),
          selfRunRoot,
        });
        if (setup) options.onEvent?.(`[ISOLATION] ${setup}`);
      }
      const outputPaths = approvedPaths ?? edit.outputPaths;
      const brief = withGoal({
        ...edit.brief,
        ...handOver(wt.workDir, edit.brief),
        cwd: wt.workDir,
        outputPaths: outputPaths.length > 0 ? [...outputPaths] : undefined,
        // Wave briefs already include these. Repairs after wave, Stage 5 and runtime checks start fresh.
        ...(edit.brief.role === "implementer" && groupFindings.length && !edit.brief.settledFindings
          ? { settledFindings: [...groupFindings] } : {}),
      });
      const resolved = new Map<string, { summary: string; filePath?: string }>();
      // Left open by a run that ended there
      let findings = (loadProject(rootDir, loadOpts).context.issues ?? []).filter(isOpen).map((iss) => String(iss.description));
      let refusedTree: string | undefined;
      let reviewed: ReviewedBefore | null = null;

      for (let repairs = 0; ; repairs++) {
        keep = false;
        const where = refusedTree
          ? "A reviewer refused your change before it was merged. It is still in your folder as you left it."
          : "A reviewer refused an earlier attempt, which is not in your folder.";
        const res =
          repairs === 0 && canReusePending
            ? recoveredPending.res
            : await edit.driver.dispatch(
                findings.length === 0
                  ? brief
                  : {
                      ...brief,
                      stage: (refusedTree && edit.repairStage) || brief.stage,
                      objective: `${where} ${SETTLE_COMPLETELY}${outputPaths.length > 0 ? ` ONLY modify files within outputPaths (${outputPaths.join(", ")}); do NOT create or modify any other file (including new test files outside outputPaths).` : ""}\n${findings.map((f, i) => `${i + 1}. ${f}`).join("\n")}\n\nThe task was: ${brief.objective}`,
                    },
              );
        if (!res.ok) {
          assertRecords(records);
          return { res, wt };
        }
        keep = true;

        const reviewedTreeSha = captureWorktreeTreeSha(wt.workDir);
        // Persist completed edit worktree + reviewed tree BEFORE review/merge so a crash here resumes without re-paying
        managed?.savePendingEdit?.(effectivePendingKey, {
          workDir: wt.workDir,
          branchName: wt.branchName,
          baseSha: wt.baseSha,
          reviewedTreeSha,
          res,
        });
        assertRecords(records); // It is paid for and saved, so now it may be refused
        const changes = listWorktreeChangesFromBase(wt.workDir, wt.baseSha, reviewedTreeSha);
        const audit = auditWorktreeDiffScope(wt.workDir, outputPaths, {
          precomputedChanges: changes, extraProtectedPaths: protectedPaths, allowAuditLogs: !approvedPaths,
        });
        if (approvedPaths?.length === 0 && changes.length) {
          audit.violations.push({
            kind: "out_of_scope", path: changes[0].path,
            detail: `No approvedOutputPaths were provided. Cannot edit '${changes[0].path}'.`,
          });
        }
        if (dependencyGuard) {
          audit.violations.push(...dependencyViolations(wt, reviewedTreeSha, changes, dependencyGuard));
        }
        const { changedFiles } = audit;
        // Notes in the audit trail alone are no change either
        if ((changedFiles.length === 0 && !audit.violations.length) || reviewedTreeSha === refusedTree) {
          keep = false;
          managed?.savePendingEdit?.(effectivePendingKey, null);
          return { res, wt, halt: haltEdit(edit, "no-change", `The ${brief.role} changed no files. It said: ${res.summary}`, res) };
        }
        const problems = audit.violations.length === 0
          ? policyProblems(wt.workDir, changedFiles.filter((c) => c.kind !== "deleted").map((c) => c.path), { label: edit.taskId, tasks: edit.tasks, baseRef: wt.baseSha })
          : audit.violations;
        if (problems.length > 0) {
          keep = false;
          managed?.savePendingEdit?.(effectivePendingKey, null);
          const reason = `Diff-scope/policy violation on ${edit.taskId} (blocked before merge): ${problems.map((p) => p.detail).join("; ")}`;
          options.onEvent?.(`[SCOPE-GUARD] ${reason}`);
          const proj = loadProject(rootDir, loadOpts);
          proj.context.issues = [
            ...(proj.context.issues ?? []),
            { id: `SCOPE-${edit.taskId}`, axis: "standards", severity: "blocking", description: reason, evidence: problems.map((p) => p.path).join(", "), status: "open" },
          ];
          ownWrite(proj.context);
          return { res, wt, halt: haltEdit(edit, scopeProblem(audit.violations), reason, res) };
        }

        if (managed?.cumulativeDiffBudget) {
          const problem = cumulativeDiffProblem(wt.worktreeRoot, reviewedTreeSha, managed.cumulativeDiffBudget);
          // Keep the paid edit pending so a human can approve a larger budget without another build.
          if (problem) return { res, wt, halt: haltEdit(edit, "out-of-scope", problem, res) };
        }

        const frozen = changes.filter((c) => edit.frozen?.has(c.path)).map((c) => c.path);
        let refusal: { code: ProblemCode; findings: string[] } | null = null;
        if (frozen.length > 0) {
          refusal = { code: "out-of-scope", findings: [`It changed files that were already verified and have nothing to do with the findings. Put them back: ${frozen.join(", ")}`] };
        } else if (managed?.preMergeReview) {
          options.onEvent?.(`[START] step ${step} PRE_MERGE_REVIEW(${edit.taskId}, ${edit.stage}) of ${changes.length} file(s)...`);
          const started = performance.now();
          let reviewerResult: WorkerResult | undefined;
          const review = await managed.preMergeReview({
            taskId: edit.taskId,
            stage: edit.stage,
            workDir: wt.workDir,
            baseSha: wt.baseSha,
            reviewedTreeSha,
            changedFiles: changes.map((c) => c.path),
            outputPaths: [...outputPaths],
            goalContext: managed.goalContext,
            dispatchReviewer: async (reviewBrief) => {
              reviewerResult = await getDriverForRole("code_reviewer").driver.dispatch(withGoal(reviewBrief));
              return reviewerResult;
            },
          });
          let blocking = review.blockingFindings ?? [];
          let passed = review.ok && blocking.length === 0;
          const found = (review.issues ?? []).filter((i) => i.severity === "blocking" && i.status === "open");
          const settled: SettledReview | null = passed || found.length === 0 ? null : await settleReview({
            issues: found, before: reviewed, reviewers: ["code_reviewer"], at: edit.at, label: `${edit.taskId}, ${edit.stage}`, taskId: edit.taskId, cwd: wt.workDir,
            changed: reviewed?.treeSha ? listWorktreeChangesFromBase(wt.workDir, reviewed.treeSha, reviewedTreeSha).map((c) => c.path) : [],
            allowedOutputPaths: outputPaths, protectedPaths,
            diff: () => runCommand(["git", "diff", "--no-ext-diff", "--no-textconv", wt.baseSha, reviewedTreeSha], { cwd: wt.worktreeRoot }).stdout.toString(),
          });
          if (settled && settled.notes.length > 0) {
            blocking = settled.blocking.map((i) => `[${i.id}] ${i.description} (${i.evidence})`);
            passed = blocking.length === 0;
            if (reviewerResult) reviewerResult = { ...reviewerResult, issues: settled.blocking };
          }
          if (passed || settled) reviewed = seenBy(reviewed, reviewedTreeSha, settled?.blocking ?? []); // Otherwise there was no verdict
          // The reviewer reads files, and what is merged is the tree. A process the worker left behind can make them differ
          const reviewedFiles = new Set(changes.map((c) => c.path));
          const moved = listWorktreeChangesFromBase(wt.workDir, reviewedTreeSha).filter((c) => reviewedFiles.has(c.path));
          if (moved.length > 0) {
            return { res, wt, halt: haltEdit(edit, "out-of-scope", `${edit.taskId} was not merged, because files changed during its review: ${moved.map((c) => c.path).join(", ")}`, res) };
          }
          if (settled && settled.notes.length > 0) {
            assertRecords(records);
            const proj = loadProject(rootDir, loadOpts);
            const notes = settled.notes.map((note, i) => ({ ...note, id: `${issuePrefix}${repairs + 1}.W${i + 1}` }));
            proj.context.issues = [...withoutRepeated(proj.context.issues ?? [], notes), ...notes];
            ownWrite(proj.context);
          }
          if (!passed) {
            refusal = { code: "review-blocked", findings: blocking.length > 0 ? blocking : [review.summary] };
            if (managed.onSettledBlockingFindings) {
              for (const finding of reviewFindings(reviewerResult, blocking, [...reviewedFiles])) {
                resolved.set(JSON.stringify(finding), finding);
              }
            }
          } else {
            timeline.push({
              timestamp: new Date().toISOString(),
              step,
              action: `PRE_MERGE_REVIEW(${edit.taskId})`,
              role: "code_reviewer",
              model: "coordinator",
              taskId: edit.taskId,
              verdict: "PASS",
              durationMs: Math.round(performance.now() - started),
              summary: settled ? `Passed without ${settled.notes.length} finding(s) that are only warnings now. ${review.summary}` : review.summary,
            });
          }
        }

        assertRecords(records);
        if (!refusal) {
          // With nothing uncommitted here, merging does not need the stash that all worktrees share
          checkpoint();
          managed?.beforeMerge?.(effectivePendingKey);
          const { merged, commitSha } = mergeTaskWorktree(rootDir, wt, { expectedTreeSha: reviewedTreeSha });
          managed?.afterMerge?.(effectivePendingKey);
          assertRecords(records); // Hooks of the project ran
          keep = false;
          managed?.savePendingEdit?.(effectivePendingKey, null);
          settleFindings();
          if (merged && resolved.size) managed?.onSettledBlockingFindings?.([...resolved.values()]);
          return { res, wt, commitSha };
        }

        findings = refusal.findings;
        refusedTree = reviewedTreeSha;
        const reason = findings.join("; ");
        options.onEvent?.(`[PRE-MERGE] ${edit.taskId} was refused and is not merged: ${reason}`);
        appendAudit(rootDir, initialProject.context.artifacts?.audit_trail_path, edit.at, `factory:pre-merge:${edit.taskId}`, `sdd-factory:${edit.stage}`, "FAIL", reason);
        timeline.push({
          timestamp: new Date().toISOString(),
          step,
          action: edit.action,
          role: brief.role,
          model: brief.model,
          taskId: edit.taskId,
          worktree: wt.branchName,
          verdict: "FAIL",
          problem: { code: refusal.code, stage: edit.at },
          durationMs: res.durationMs,
          usage: res.usage,
          summary: `Refused before the merge: ${reason}`,
        });
        const proj = loadProject(rootDir, loadOpts);
        for (const iss of (proj.context.issues ?? []).filter(isOpen)) iss.status = "fixed"; // Replaced by what the latest review says
        proj.context.issues = [
          ...(proj.context.issues ?? []),
          ...findings.map((description, i) => ({
            id: `${issuePrefix}${repairs + 1}.${i + 1}`,
            axis: "standards",
            severity: "blocking",
            description,
            evidence: changes.map((c) => c.path).join(", "),
            status: "open",
          })),
        ];
        ownWrite(proj.context);

        const overBudget = checkRunBudget(`the repair of ${edit.taskId}`, proj);
        if (overBudget) return { res, wt, halt: overBudget };
        const noneLeft =
          repairs >= maxFixCycles || fixCyclesUsed >= maxTotalFixCycles
            ? `This run has used up its repair rounds (${repairs} here, ${fixCyclesUsed} in all).`
            : refusedRepair(edit, reason);
        if (noneLeft) return { res, wt, halt: haltEdit(edit, "repair-gave-up", `${noneLeft} ${edit.taskId} is not merged. Its reviewer still found: ${reason.slice(0, 400)}`) };
        fixCyclesUsed++;
      }
    } finally {
      if (keep) options.onEvent?.(`[ISOLATION] Preserved unmerged task ${edit.taskId} in ${wt.workDir}.`);
      else cleanupTaskWorktree(rootDir, wt);
    }
  };

  /** A repair of merged code. Recovers an already-completed pending edit before charging a new repair (Gap B / #15). */
  const runManagedRepair = async ({ reason, ...edit }: ManagedEdit & { reason: string }): Promise<{ halt: FactoryRunResult } | { halt?: undefined; res: WorkerResult }> => {
    let hasReusablePending = false;
    if (managed?.loadPendingEdit) {
      const headProc = runCommand(["git", "rev-parse", "HEAD"], { cwd: rootDir });
      const headSha = headProc.exitCode === 0 ? new TextDecoder().decode(headProc.stdout).trim() : "";
      if (headSha) {
        const saved = managed.loadPendingEdit({ taskId: edit.taskId, stage: edit.stage, baseSha: headSha });
        hasReusablePending = saved !== null && (saved.mergedSha !== undefined || isIntact(saved));
      }
    }
    if (!hasReusablePending) {
      const noneLeft = refusedRepair(edit, reason);
      if (noneLeft) return { halt: haltEdit(edit, "repair-gave-up", `${noneLeft} Still open: ${reason.slice(0, 400)}`) };
    }
    const { res, halt } = await runManagedEdit(edit);
    return halt ? { halt } : { res };
  };

  const enableStallDetection = options.detectStalls ?? driverId !== "mock";
  let prevStage5DefectSig: string | null = null;
  let prevStage5DiffSha: string | null = null;
  let lastStage5FixSummary = "";
  let stage5Reviewed: ReviewedBefore | null = null;
  let verifyFixCyclesUsed = 0;
  let prevVerifyDefectSig: string | null = null;
  let prevVerifyDiffSha: string | null = null;

  /**
   * Ends a small fix whose every edit was reviewed before its merge, once its tests pass. False when something still needs
   * the final reviews: an open finding, a gate that a person decides, or a change for which the project wants a critic.
   */
  const finishReviewedFix = (): boolean => {
    const project = loadProject(rootDir, loadOpts);
    const { context } = project;
    const changedFiles = [...new Set(context.tasks.flatMap((t) => t.output_paths ?? []))];
    const wantsCritic = (options.runDoubtCritic ?? (driverId !== "mock" && !options.driver)) && evaluateDoubtDrivenTriggers(rootDir, project, changedFiles).shouldTrigger;
    const approves = effectiveAutonomous || rungInfo?.effective === "draft";
    if (wantsCritic || !approves || context.gates.gate_5_review?.status === "rejected") return false;
    if (!evaluateStageGate(project, "review", { verifyOutputFilesOnDisk: false }).ok) return false;

    maybeArchiveResolvedIssues(project);
    context.stage = { ...context.stage, current: "validation", status: "awaiting_gate" };
    persistContext(rootDir, context, contextPath);
    const why = `Every edit passed its review before the merge${runsTestGate ? ", and the tests pass" : ""}. The coordinator proves the outcomes next.`;
    const approved = approveGate(rootDir, "gate_5_review", "factory:pre_merge_review", why, initiativeId);
    approved.stage = { ...approved.stage, current: "runtime_verify", status: "awaiting_gate" };
    persistContext(rootDir, approved, contextPath);
    options.onEvent?.(`[REVIEW] ${why}`);
    appendAudit(rootDir, context.artifacts?.audit_trail_path, "validation", "factory:pre_merge_review", "sdd-factory:gate_5_review", "PASS", why);
    timeline.push({ timestamp: new Date().toISOString(), step, action: "REVIEWED_BEFORE_MERGE", role: "coordinator", model: "deterministic", verdict: "PASS", durationMs: 0, summary: why });
    return true;
  };

  /**
   * On the framework itself, everything is checked once more before a person is asked or the run is done: repairs after the last
   * tests are in it, nothing is remembered from earlier, and the commands come from the shared checkout. Null when
   * exactly this change has passed.
   */
  const checkEverything = async (project: LoadedProject, policy: ProtectedChangePolicy): Promise<FactoryRunResult | "repair" | null> => {
    const passed = project.context.checks?.final_verification;
    if (passed?.status === "pass" && passed.artifact_sha && passed.artifact_sha === policy.changeSha) return null;
    const { manifest } = toolsForChecks() ?? { manifest: null };
    const commands = ["test_runner", ...(manifest?.capabilities?.full_check ? ["full_check"] : [])];
    const startedAt = Date.now();
    options.onEvent?.(`[SELF-RUN] Checking everything once more, with ${commands.join(" and ")} of the shared checkout...`);
    let failure: string | null = null;
    let isEnvironment = false;
    for (const command of commands) {
      const res = await withRecordsKept(() => runTestCommand(command, { stage: "validation", contained, timeoutMs: FULL_CHECK_TIMEOUT_MS, maxConcurrency: testConcurrency(), noCache: true }));
      if (res.ran && res.ok) continue;
      isEnvironment = !res.ran || res.missingBinary;
      failure = res.ran ? `'${res.command}' failed (exit ${res.exitCode}): ${res.outputTail.slice(-600)}` : `'${command}' did not run: ${res.skippedReason ?? "no reason given"}`;
      break;
    }
    if (!failure && protectedChangeOf(loadProject(rootDir, loadOpts)).changeSha !== policy.changeSha) failure = "The check itself changed files that Git does not ignore, so what passed is not what would be merged.";
    const checked = loadProject(rootDir, loadOpts);
    checked.context.checks = {
      ...checked.context.checks,
      final_verification: { status: failure ? "fail" : "pass", ran_at: new Date().toISOString(), command: commands.join(" && "), failures: failure ? [failure] : [], artifact_sha: policy.changeSha },
    };
    const summary = failure ?? `Everything passed for exactly this change (${commands.join(", ")})`;
    timeline.push({
      timestamp: new Date().toISOString(),
      step,
      action: "FULL_CHECK",
      role: "gatekeeper:test_runner",
      model: "deterministic",
      verdict: failure ? "FAIL" : "PASS",
      problem: failure ? { code: isEnvironment ? "environment" : "tests-failed", stage: "runtime_verify" } : undefined,
      durationMs: Date.now() - startedAt,
      summary: summary.slice(0, 300),
    });
    if (failure && !isEnvironment) {
      // A repair like any other, with the tests and the reviews after it
      checked.context.stage = { ...checked.context.stage, current: "validation", status: "in_progress" };
      checked.context.issues = [...(checked.context.issues ?? []), { id: `GATE-FULL-${stage5FixCyclesUsed + 1}`, axis: "standards", severity: "blocking", description: "The full check before the approval failed", evidence: failure.slice(-500), status: "open" }];
    }
    persistContext(rootDir, checked.context, contextPath);
    appendAudit(rootDir, checked.context.artifacts?.audit_trail_path, "runtime_verify", "gatekeeper:full_check", commands.join(" && "), failure ? "FAIL" : "PASS", summary);
    if (!failure) return null;
    options.onEvent?.(`[SELF-RUN] ${failure}`);
    if (!isEnvironment) return "repair";
    saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
    return {
      runId,
      status: "ENVIRONMENT_FAILURE",
      problem: { code: "environment", stage: "runtime_verify" },
      driver: driverId,
      blockedReason: `The full check of the framework has to pass before a person is asked, and it could not run. ${failure}`,
      fixCyclesUsed,
      stepsExecuted: step,
      totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
      pullRequest: activePr ?? undefined,
      timeline,
    };
  };
  const protectedChangeOf = (project: LoadedProject): ProtectedChangePolicy =>
    policyOfFolder(rootDir, project, { baseBranch: activePr?.base_branch ?? options.baseBranch, callerRootDir, localSettings: options._localSettings });

  /**
   * Writes down what the data reconciliation says at the promotion: in the state, for the gate and its approval package, and in
   * the audit trail. False when it was there already. Names, counts and states only.
   */
  const recordReconciliation = (project: LoadedProject, result: FactoryReconcileResult | null): boolean => {
    const { context } = project;
    const before = context.checks?.data_reconcile;
    if (!result && !before) return false;
    // It was there when somebody looked before, so nobody has compared the data of this change
    const check = result ? reconcileCheckOf(result) : { ...before!, status: "fail", ran_at: new Date().toISOString(), result: "error: reconcile.yaml is gone", failures: ["reconcile.yaml was there before and is gone"], artifact_sha: null };
    const says = ({ status, result: text, failures, artifact_sha }: SddContext["checks"][string]) => JSON.stringify([status, text, failures, artifact_sha]);
    if (before && says(before) === says(check)) return false;
    context.checks = { ...context.checks, data_reconcile: check };
    persistContext(rootDir, context, contextPath);
    const passed = check.status === "pass";
    const summary = `${check.result}${passed ? "" : `. Open: ${check.failures!.join("; ")}`}`;
    options.onEvent?.(`[RECONCILE-DATA] ${summary}`);
    appendAudit(rootDir, context.artifacts?.audit_trail_path, "runtime_verify", "factory:data-reconcile", "sdd-factory:data-reconcile", passed ? "PASS" : "FAIL", summary);
    timeline.push({
      timestamp: new Date().toISOString(),
      step,
      action: "DATA_RECONCILE",
      role: "gatekeeper:data_reconcile",
      model: "deterministic",
      verdict: passed ? "PASS" : "FAIL",
      problem: passed ? undefined : { code: "check-failed", stage: "runtime_verify" },
      durationMs: 0,
      summary: summary.slice(0, 300),
    });
    return true;
  };

  while (step < maxSteps) {
    checkpoint();
    // Cooperative pause checkpoint requested from Control Plane UI (`POST /api/runs/pause`)
    if (!options.dryRun && isPauseRequested(rootDir, initiativeId)) {
      clearPauseFlag(rootDir, initiativeId);
      saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
      options.onEvent?.(`[PAUSE] Cooperative pause requested via Control Plane UI before step ${step + 1}.`);
      return {
        runId,
        status: "BLOCKED",
        problem: null,
        driver: driverId,
        blockedReason: "Paused cooperatively via Control Plane UI (resume with `sdd factory resume` or UI Resume button).",
        reconciliation: reconciliationSummary,
        fixCyclesUsed,
        stepsExecuted: step,
        totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
        pullRequest: activePr ?? undefined,
        timeline,
      };
    }

    const project = loadProject(rootDir, loadOpts);
    forecast(project);
    if (step > 0) {
      const budgetHalt = checkRunBudget(`step ${step + 1}`, project);
      if (budgetHalt) return budgetHalt;
    }
    // Of the change as it is now, whatever the state says about it: an agent can write there
    let policy = null as ProtectedChangePolicy | null;
    const protectedChange = () => (options.dryRun ? null : (policy ??= protectedChangeOf(project)));
    let data: FactoryReconcileResult | null | undefined;
    const reconciliation = () => (data === undefined ? (data = reconciliationOfInitiative(rootDir, project, callerRootDir)) : data);
    const isMerged = () => isPrIndependentlyMerged(rootDir, (activePr as PullRequestRecord | null) ?? project.context.pull_request);
    const nextAction = () =>
      planNextFactoryAction(project, stage5FixCyclesUsed, maxFixCycles, {
        reviewEveryPhase,
        qaMode: effectiveQaMode,
        autonomous: effectiveAutonomous,
        protectedChange,
        reconciliation,
        isMerged,
      });
    let action = nextAction();
    // Every way to a promotion comes past here: stage 6, a repair that was reviewed before, a run that goes on, and a coordinator
    const isPromotion = action.kind === "DONE" || (action.kind === "PAUSE_FOR_GATE" && action.gateId === "gate_6_promote");
    if (isPromotion && !options.dryRun && !isMerged() && recordReconciliation(project, reconciliation())) {
      policy = null; // It may be about files that were just written
      action = nextAction();
    }

    // Autonomy Rung "investigate": read-only discovery & requirements only — stop cleanly before specification/coding/PRs
    if (
      rungInfo?.effective === "investigate" &&
      ((action.kind === "RUN_STAGE" && action.stage !== "discovery" && action.stage !== "requirements") ||
        (action.kind === "RUN_PHASE_REVIEW" && action.stage !== "discovery" && action.stage !== "requirements") ||
        action.kind === "RUN_WAVE_TASKS" ||
        action.kind === "RUN_TWO_AXIS_REVIEW" ||
        action.kind === "RUN_FIX_CYCLE" ||
        action.kind === "DONE")
    ) {
      action = {
        kind: "PAUSE_FOR_GATE",
        gateId: "gate_2_requirements",
        stage: "requirements",
        escalatedBy: ["autonomy_rung=investigate (read-only boundary)"],
        requiredApprovers: [ownerRole],
      };
    }

    // Autonomy Rung "draft": finish every reversible step and park cleanly ONCE right before irreversible promote/merge
    if (
      rungInfo?.effective === "draft" &&
      action.kind === "DONE" &&
      project.context.gates?.gate_6_promote?.status !== "approved"
    ) {
      action = {
        kind: "PAUSE_FOR_GATE",
        gateId: "gate_6_promote",
        stage: "runtime_verify",
        escalatedBy: [
          rungInfo.steppedDownReason ?? "autonomy_rung=draft (reversible work complete; human approval required before promote/merge)",
        ],
        requiredApprovers: [ownerRole],
      };
    }

    const isAtPromotion = action.kind === "DONE" || (action.kind === "PAUSE_FOR_GATE" && action.gateId === "gate_6_promote" && project.context.gates?.gate_6_promote?.status !== "rejected");
    if (selfRunRoot && isAtPromotion && !options.dryRun && !isMerged()) {
      const unfinished = await checkEverything(project, protectedChange()!);
      if (unfinished === "repair") continue;
      if (unfinished) return unfinished;
      project.context = loadProject(rootDir, loadOpts).context;
    }

    // Promotion comes after the coordinator has proven the outcomes: no approval, no pull request and no merge here
    if (managed && (action.kind === "DONE" || (action.kind === "PAUSE_FOR_GATE" && action.gateId === "gate_6_promote"))) {
      const forPerson = [...new Set([...whyPersonMerges(project.context), ...(protectedChange()?.reasons ?? [])])];
      timeline.push({
        timestamp: new Date().toISOString(),
        step,
        action: "READY_FOR_VERIFICATION",
        role: "coordinator",
        model: "deterministic",
        verdict: "PASS",
        durationMs: 0,
        summary: `All stages are complete. Promotion is left to the coordinator.${forPerson.length > 0 ? ` A person has to approve it: ${forPerson.join("; ")}.` : ""}`,
      });
      if (!options.dryRun) saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
      return {
        runId,
        status: "DONE",
        driver: driverId,
        autonomyRung: rungInfo,
        reconciliation: reconciliationSummary,
        fixCyclesUsed,
        stepsExecuted: step,
        totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
        timeline,
      };
    }

    // Opt-in Skill Scout Hook: runs once per configured hook stage (post_discovery | post_requirements | pre_implementation)
    const skillScoutCfg = project.config.factory?.skill_scout;
    const skillScoutEnabled = !managed && (options.scoutSkills ?? Boolean(skillScoutCfg?.enabled));
    if (skillScoutEnabled && !options.dryRun) {
      const targetHook: SkillScoutHookStage =
        options.skillScoutHook ?? skillScoutCfg?.hook_stage ?? "post_requirements";
      const matchingHook: SkillScoutHookStage | null =
        action.kind === "RUN_STAGE" && action.stage === "requirements"
          ? "post_discovery"
          : action.kind === "RUN_STAGE" && action.stage === "specification"
            ? "post_requirements"
            : action.kind === "RUN_WAVE_TASKS"
              ? "pre_implementation"
              : null;
      const doneHooks = project.context.skill_scout?.completed_hooks ?? [];
      if (matchingHook && matchingHook === targetHook && !doneHooks.includes(matchingHook)) {
        const scoutStart = Date.now();
        options.onEvent?.(
          `[SKILL-SCOUT] Running opt-in Skill Scout at '${matchingHook}' (max_skills=${skillScoutCfg?.max_skills ?? 3})...`,
        );
        const scoutRes = await runSkillScout(rootDir, project, {
          apply: true,
          hookStage: matchingHook,
          scoutConfig: skillScoutCfg,
          initiativeId,
        });
        const prevInstalled = project.context.skill_scout?.installed ?? [];
        project.context.skill_scout = {
          completed_hooks: [...new Set([...doneHooks, matchingHook])],
          installed: [...new Set([...prevInstalled, ...scoutRes.installed.map((i) => i.name)])],
          proposal_path: scoutRes.proposalPath ?? project.context.skill_scout?.proposal_path ?? null,
          last_run_at: new Date().toISOString(),
        };
        persistContext(rootDir, project.context, contextPath);

        const scoutSummary =
          scoutRes.installed.length > 0
            ? `Installed ${scoutRes.installed.length} product skill(s): ${scoutRes.installed.map((i) => i.name).join(", ")}`
            : scoutRes.pendingApproval.length > 0
              ? `No allowlisted auto-installs; proposed ${scoutRes.pendingApproval.length} skill(s) for human review at ${scoutRes.proposalPath}`
              : `No additional product skills needed (signals=[${scoutRes.detectedSignals.join(", ")}], overlaps_skipped=${scoutRes.skippedOverlap.length}, blocked_unsafe=${scoutRes.blockedUnsafe.length})`;
        options.onEvent?.(`[SKILL-SCOUT] ${scoutSummary}`);
        if (scoutRes.blockedUnsafe.length > 0) {
          options.onEvent?.(
            `[SKILL-SCOUT] Blocked ${scoutRes.blockedUnsafe.length} unsafe candidate(s): ${scoutRes.blockedUnsafe.map((b) => b.name).join(", ")}`,
          );
        }
        timeline.push({
          timestamp: new Date().toISOString(),
          step,
          action: `SKILL_SCOUT(${matchingHook})`,
          role: "skill_scout",
          model: "deterministic",
          verdict: "PASS",
          durationMs: Date.now() - scoutStart,
          summary: scoutSummary,
        });
        if (activePr && scoutRes.installed.length > 0) {
          vcs.commitStage({
            rootDir,
            pr: activePr,
            stage: `skill-scout-${matchingHook}`,
            message: `installed ${scoutRes.installed.length} product skill(s): ${scoutRes.installed.map((i) => i.name).join(", ")}`,
          });
        }
        continue;
      }
    }

    if (action.kind === "DONE") {
      if (!options.dryRun) {
        project.context.stage.current = "done";
        project.context.stage.status = "completed";
        persistContext(rootDir, project.context, contextPath);

        // Automatically sync ADRs (.sdd/adr/*.md) and refresh Final As-Built docs/SOLUTION-ARCHITECTURE.md.
        // A small fix does not change the architecture.
        if (!smallFix) try {
          const archDocs = generateSolutionArchitectureDoc(project, { backfillContextRefs: true });
          if (archDocs.adrSync.updatedDecisionRefs > 0) {
            persistContext(rootDir, project.context, contextPath);
          }
          options.onEvent?.(
            `[DOCS] Generated ${archDocs.relativeDocPath} + ${archDocs.adrSync.records.length} ADR(s) (${archDocs.adrSync.created.length} new)`,
          );
          appendAudit(
            rootDir,
            project.context.artifacts?.audit_trail_path,
            "done",
            "factory:docs",
            "sdd-docs:generate",
            "PASS",
            `Generated ${archDocs.relativeDocPath} and synced ${archDocs.adrSync.records.length} ADR(s)`,
          );
          timeline.push({
            timestamp: new Date().toISOString(),
            step,
            action: "GENERATE_ARCHITECTURE_DOCS",
            role: "docs_generator",
            model: "deterministic",
            verdict: "PASS",
            durationMs: 0,
            summary: `Generated ${archDocs.relativeDocPath} + ${archDocs.adrSync.records.length} ADR(s) in .sdd/adr/`,
          });
          if (activePr) {
            vcs.commitStage({
              rootDir,
              pr: activePr,
              stage: "docs",
              message: `generated ${archDocs.relativeDocPath} and synced ${archDocs.adrSync.records.length} ADR(s)`,
            });
          }
        } catch (err) {
          options.onEvent?.(
            `[DOCS] Warning: failed to generate architecture docs: ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        saveFactoryTimeline(rootDir, runId, timeline, initiativeId);

        if (activePr && vcs.config.auto_merge_on_approve !== false && activePr.status !== "merged") {
          step++;
          const mergeActor =
            project.context.gates?.gate_6_promote?.approvers?.[0]?.actor ??
            (autonomous ? "autonomous:factory" : "sdd-approver");
          const changedForUndo = listChangedFilesAgainstBase(rootDir, activePr.base_branch);
          const undoClass = classifyDiffUndoTier(changedForUndo);

          // On the base branch this is true, and the last chance to say so in a commit is before the merge
          syncPrPointer({ ...activePr, status: "merged" });
          // Stamp head/base-bound verification attestation before landing (commit any pending finalized artifacts first)
          vcs.commitStage({ rootDir, pr: activePr, stage: "finalize", message: `finalize ${activePr.id} before attestation` });
          const headProc = runCommand(["git", "rev-parse", activePr.branch], { cwd: rootDir });
          const baseProc = runCommand(["git", "rev-parse", activePr.base_branch], { cwd: rootDir });
          const headSha = headProc.exitCode === 0 ? new TextDecoder().decode(headProc.stdout).trim() : "";
          const baseSha = baseProc.exitCode === 0 ? new TextDecoder().decode(baseProc.stdout).trim() : "";
          const passedChecks = Object.entries(project.context.checks ?? {})
            .filter(([, c]) => c?.status === "pass")
            .map(([k]) => k);
          if (headSha && baseSha) {
            activePr = stampVerificationAttestation(
              rootDir,
              activePr,
              {
                head_sha: headSha,
                base_sha: baseSha,
                verified_at: new Date().toISOString(),
                verifier_driver: getDriverForRole("verifier").driverId,
                verdict: "PASS",
                undo_tier: undoClass.tier,
                checks: passedChecks,
              },
              vcs.config,
            );
          }

          try {
            activePr = vcs.mergePr({
              rootDir,
              pr: activePr,
              actor: mergeActor,
              notes: "Merged after all SDD gates, reviews, and Stage 6 verification passed",
              actionId: makeActionId(["vcs-merge", project.context.initiative.id, activePr.id]),
              callerRootDir,
            });
          } catch (mergeErr) {
            const msg = mergeErr instanceof Error ? mergeErr.message : String(mergeErr);
            options.onEvent?.(`[VCS] Merge blocked for ${activePr.id}: ${msg}`);
            // It was recorded as finished to be merged that way. Back to waiting, so that a person can approve it again
            const waiting = loadProject(rootDir, loadOpts);
            waiting.context.stage = { ...waiting.context.stage, current: "runtime_verify", status: "awaiting_gate" };
            const gate = waiting.context.gates.gate_6_promote;
            if (gate) waiting.context.gates.gate_6_promote = { ...gate, status: "pending", approvers: [] };
            persistContext(rootDir, waiting.context, contextPath);
            syncPrPointer(activePr);
            appendAudit(rootDir, waiting.context.artifacts?.audit_trail_path, "runtime_verify", `vcs:${activePr.provider}`, "sdd-vcs:merge-pr", "FAIL", msg);
            saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
            return {
              runId,
              status: "BLOCKED",
              problem: { code: "merge-refused", stage: "runtime_verify" },
              driver: driverId,
              autonomyRung: rungInfo,
              blockedReason: msg,
              reconciliation: reconciliationSummary,
              fixCyclesUsed,
              stepsExecuted: step,
              totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
              pullRequest: activePr ?? undefined,
              timeline,
            };
          }
          const merged = activePr.status === "merged";
          const onServer = /^https?:/.test(activePr.url ?? "");
          if (smallFix && merged) {
            // Its record was merged with it; touching it again would leave the person with a file to commit
            const leftovers = [`.sdd/audit/approval-package-gate_6_promote-${initiativeId}.md`];
            // The request on the server is the record of the merge
            if (onServer) leftovers.push(...["yaml", "md"].map((ext) => path.join(vcs.config.prs_dir ?? ".sdd/prs", `${activePr!.id}.${ext}`)));
            for (const dir of new Set([rootDir, callerRootDir])) for (const file of leftovers) fs.rmSync(path.join(dir, file), { force: true });
          } else syncPrPointer(activePr);
          try {
            if (merged) recordTrustOutcome(callerRootDir, {
              initiative_id: project.context.initiative.id,
              pr_id: activePr.id,
              branch: activePr.branch,
              commit_sha: activePr.merge_commit ?? null,
              base_branch: activePr.base_branch,
              commits: commitsOf(rootDir, activePr),
              rung: rungInfo?.effective ?? (effectiveAutonomous ? "full-autopilot" : "default"),
              undo_tier: undoClass.tier,
              outcome: "merged",
              actor: mergeActor,
              note: `Merged ${activePr.branch} -> ${activePr.base_branch}`,
            });
          } catch {
            // Non-blocking trust ledger write
          }
          options.onEvent?.(
            merged
              ? `[VCS] Merged ${onServer ? activePr.url : activePr.id}: '${activePr.branch}' -> '${activePr.base_branch}'${activePr.merge_commit ? ` @ ${activePr.merge_commit}` : ""}`
              : `[VCS] ${activePr.url} is accepted and merges by itself when its checks have passed.`,
          );
          if (merged && activePr.merge_commit && Bun.spawnSync(["git", "merge-base", "--is-ancestor", activePr.merge_commit, activePr.base_branch], { cwd: callerRootDir, stdout: "ignore", stderr: "ignore" }).exitCode !== 0) {
            options.onEvent?.(`[VCS] Your local '${activePr.base_branch}' does not have it yet, because it has changes of its own. Run: git pull`);
          }
          appendAudit(
            rootDir,
            project.context.artifacts?.audit_trail_path,
            "done",
            `vcs:${activePr.provider}`,
            `sdd-vcs:merge-pr`,
            "PASS",
            `${merged ? "Merged" : "Waiting for checks:"} ${activePr.id} (${activePr.branch} -> ${activePr.base_branch}${activePr.merge_commit ? ` @ ${activePr.merge_commit}` : ""})`,
          );
          timeline.push({
            timestamp: new Date().toISOString(),
            step,
            action: `MERGE_PR(${activePr.id})`,
            role: `vcs[${activePr.provider}]`,
            model: "deterministic",
            verdict: "PASS",
            durationMs: 0,
            summary: merged
              ? `Merged ${activePr.branch} into ${activePr.base_branch}${activePr.merge_commit ? ` (${activePr.merge_commit})` : ""}`
              : `${activePr.url} merges by itself when its checks have passed`,
          });
          saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
          vcs.commitStage({ rootDir, pr: activePr, stage: "done", message: `persist final state after merging ${activePr.id}` });
        }
      }
      return {
        runId,
        status: "DONE",
        driver: driverId,
        autonomyRung: rungInfo,
        reconciliation: reconciliationSummary,
        fixCyclesUsed,
        stepsExecuted: step,
        totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
        pullRequest: activePr ?? undefined,
        timeline,
      };
    }

    if (action.kind === "PAUSE_FOR_GATE") {
      // Explicit human rejection ALWAYS takes precedence over autonomous/draft auto-approval
      const rejectedByHuman = action.escalatedBy.includes("gate_rejected_by_human");
      const needsPerson = action.gateId === "gate_6_promote" && (whyPersonMerges(project.context).length > 0 || Boolean(protectedChange()?.protected));
      const canAutoApproveGate =
        !rejectedByHuman &&
        !needsPerson &&
        (effectiveAutonomous ||
          (rungInfo?.effective === "draft" && action.gateId !== "gate_6_promote"));
      if (canAutoApproveGate && !options.dryRun) {
        step++;
        approveGate(
          rootDir,
          action.gateId,
          "autonomous:factory",
          `Auto-approved in zero-human autonomous mode after mechanical gatekeepers & reviews passed`,
          initiativeId,
          { callerRootDir },
        );
        if (activePr) {
          activePr = vcs.recordApproval({
            rootDir,
            pr: activePr,
            gateId: action.gateId,
            actor: "autonomous:factory",
            notes: "Auto-approved in zero-human autonomous mode",
            actionId: makeActionId([
              "vcs-approve",
              project.context.initiative.id,
              action.gateId,
              computeStageArtifactSha(rootDir, project, action.gateId, undefined, { callerRootDir }),
            ]),
          });
          syncPrPointer(activePr);
        }
        const escNote = action.escalatedBy.length > 0 ? ` [${action.escalatedBy.join(", ")}]` : "";
        options.onEvent?.(`[AUTO-GATE] step ${step} AUTO_APPROVE_GATE(${action.gateId})${escNote}`);
        appendAudit(
          rootDir,
          project.context.artifacts?.audit_trail_path,
          action.stage,
          "autonomous:factory",
          `sdd-factory:auto-approve-${action.gateId}`,
          "PASS",
          `Autonomous mode auto-approved ${action.gateId}${escNote}`,
        );
        timeline.push({
          timestamp: new Date().toISOString(),
          step,
          action: `AUTO_APPROVE_GATE(${action.gateId})`,
          role: "autonomous_gate",
          model: "deterministic",
          verdict: "PASS",
          durationMs: 0,
          summary: `Auto-approved ${action.gateId} in autonomous mode${escNote}`,
        });
        continue;
      }

      timeline.push({
        timestamp: new Date().toISOString(),
        step: step + 1,
        action: `PAUSE_FOR_GATE(${action.gateId})`,
        role: "human_gate",
        model: "human",
        verdict: "PAUSED",
        durationMs: 0,
        summary: `Awaiting human approval for ${action.gateId}${action.escalatedBy.length > 0 ? ` [${action.escalatedBy.join(", ")}]` : ""}`,
      });
      let approvalPackagePath: string | undefined;
      const outdated = action.gateId === "gate_6_promote" ? project.context.gates.gate_6_promote : undefined;
      if (outdated && (outdated.status === "approved" || outdated.status === "skipped")) {
        // It does not count for this change. Left there, nobody could approve again
        const why = action.escalatedBy.at(-1) ?? "it is for another change";
        project.context.gates.gate_6_promote = { ...outdated, status: "pending", approvers: [], head_sha: null, change_sha: null, invalidated_reason: `Earlier approval does not count: ${why}` };
        options.onEvent?.(`[GATE] The earlier approval of ${action.gateId} does not count: ${why}.`);
      }
      if (!options.dryRun) {
        const pkg = buildApprovalPackage(rootDir, project, {
          gateId: action.gateId,
          stage: action.stage,
          escalatedBy: action.escalatedBy,
          requiredApprovers: action.requiredApprovers,
          initiativeId,
          callerRootDir,
        });
        approvalPackagePath = pkg.relativePath;
        options.onEvent?.(`[APPROVAL-PKG] ${pkg.cliSummary}`);

        project.context.stage.current = action.stage;
        project.context.stage.status = "awaiting_gate";
        persistContext(rootDir, project.context, contextPath);
        saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
        if (activePr) {
          const pkgActionId = makeActionId(["vcs-approval-pkg", project.context.initiative.id, action.gateId, pkg.artifactSha]);
          activePr = vcs.postComment({
            rootDir,
            pr: activePr,
            actionId: pkgActionId,
            comment: {
              author: "sdd-factory",
              role: "gate_package",
              stage: action.gateId,
              verdict: "INFO",
              body: `Human Approval Evidence Package ready at \`${pkg.relativePath}\` (artifact_sha=\`${pkg.artifactSha}\`). Required approvers: ${action.requiredApprovers.join(", ") || "owner"}. Checks: ${pkg.checksAndVerdicts.length}; Caveats: ${pkg.caveats.filter((c) => !c.startsWith("No open caveats")).length}.`,
            },
          });
          vcs.commitStage({
            rootDir,
            pr: activePr,
            stage: action.stage,
            message: `awaiting approval at ${action.gateId}`,
            actionId: makeActionId(["vcs-commit-gate", project.context.initiative.id, action.gateId, pkg.artifactSha]),
          });
        }
        if (action.gateId === "gate_6_promote") {
          try {
            const heldTier = classifyDiffUndoTier(
              listChangedFilesAgainstBase(rootDir, activePr?.base_branch),
            ).tier;
            recordTrustOutcome(callerRootDir, {
              initiative_id: project.context.initiative.id,
              pr_id: activePr?.id,
              branch: activePr?.branch,
              rung: rungInfo?.effective,
              undo_tier: heldTier,
              outcome: "held",
              note: `Awaiting human sign-off at ${action.gateId}`,
            });
          } catch {
            // Non-blocking trust ledger write
          }
        }
      }
      return {
        runId,
        status: "PAUSED_AT_GATE",
        driver: driverId,
        autonomyRung: rungInfo,
        pausedGate: {
          gateId: action.gateId,
          stage: action.stage,
          escalatedBy: action.escalatedBy,
          requiredApprovers: action.requiredApprovers,
          approvalPackagePath,
        },
        fixCyclesUsed,
        stepsExecuted: step,
        totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
        pullRequest: activePr ?? undefined,
        timeline,
      };
    }

    if (action.kind === "PAUSE_FOR_ANSWERS") {
      timeline.push({
        timestamp: new Date().toISOString(),
        step: step + 1,
        action: `PAUSE_FOR_ANSWERS(${action.openQuestions.length})`,
        role: "human_qa",
        model: "human",
        verdict: "PAUSED",
        durationMs: 0,
        summary: `Awaiting human answers to ${action.openQuestions.length} open question(s): ${action.openQuestions.map((q) => q.id).join(", ")}`,
      });
      if (!options.dryRun) {
        project.context.stage.current = "requirements";
        project.context.stage.status = "awaiting_answers";
        persistContext(rootDir, project.context, contextPath);
        saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
      }
      return {
        runId,
        status: "PAUSED_FOR_ANSWERS",
        driver: driverId,
        openQuestions: action.openQuestions,
        fixCyclesUsed,
        stepsExecuted: step,
        totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
        timeline,
      };
    }

    if (action.kind === "BLOCKED") {
      timeline.push({
        timestamp: new Date().toISOString(),
        step: step + 1,
        action: `BLOCKED(${action.stage})`,
        role: "orchestrator",
        model: "deterministic",
        verdict: "BLOCKED",
        problem: { code: action.problem, stage: knownStage(action.stage) },
        durationMs: 0,
        summary: action.reason,
      });
      if (!options.dryRun) {
        project.context.stage.status = "blocked";
        persistContext(rootDir, project.context, contextPath);
        saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
      }
      return {
        runId,
        status: "BLOCKED",
        problem: { code: action.problem, stage: knownStage(action.stage) },
        driver: driverId,
        blockedReason: action.stage === "validation" ? `${action.reason}${anotherRound(["reviewer_standards", "reviewer_spec"], "implementer")}` : action.reason,
        fixCyclesUsed,
        stepsExecuted: step,
        timeline,
      };
    }

    step++;
    workingStage = stageOf(action);
    options._liveTracker?.enterStage(workingStage);
    const preamble = resolveWorkerPreamble(rootDir);

    if (options.dryRun) {
      const desc =
        action.kind === "RUN_WAVE_TASKS"
          ? `Wave ${action.waveIndex}: [${action.tasks.map((t) => t.id).join(", ")}] (max_parallel=${maxParallel}, worktrees=${useWorktrees})`
          : action.kind === "RUN_TWO_AXIS_REVIEW"
            ? `Parallel 2-axis review (cycle ${action.cycle}): Standards || Spec Fidelity`
            : action.kind === "RUN_FIX_CYCLE"
              ? `Fix cycle ${action.cycle}/${maxFixCycles} for ${action.blockingIssues.length} blocking issue(s)`
              : `Run stage ${action.stage} via role ${action.role}`;
      timeline.push({
        timestamp: new Date().toISOString(),
        step,
        action: action.kind,
        role: "role" in action ? action.role : action.roles.join("+"),
        model: "dry-run",
        verdict: "DRY_RUN",
        durationMs: 0,
        summary: desc,
      });
      return {
        runId,
        status: "DRY_RUN",
        driver: driverId,
        fixCyclesUsed,
        stepsExecuted: step,
        timeline,
      };
    }

    // --- Execute RUN_PHASE_REVIEW (Independent / Cross-Driver Review After Any Phase) ---
    if (action.kind === "RUN_PHASE_REVIEW") {
      const { driver: revDriver, driverId: revDriverId } = getDriverForRole("stage_reviewer");
      const { model, effort } = roleModel(project, "stage_reviewer", revDriverId);
      const priorPhaseCycles = phaseFixCyclesByStage[action.stage] ?? 0;
      const priorPhaseBlocking = lastPhaseBlockingByStage[action.stage] ?? [];
      const phaseReviewObjective =
        priorPhaseCycles > 0 && priorPhaseBlocking.length > 0
          ? `CONVERGENT RE-REVIEW (Cycle ${priorPhaseCycles + 1}) for stage '${action.stage}': Verify ONLY that the prior blocking finding(s) (${priorPhaseBlocking.map((b) => `[${b.id}] ${b.description}`).join("; ")}) are resolved and check for direct regressions introduced by the fix. Do NOT introduce net-new unrelated scope or wishlist findings. ${INPUTS_THAT_COUNT}${draftRungPolicyNote}`
          : `Independently audit the outputs of SDD stage '${action.stage}' for accuracy, completeness, PII safety, and constitution compliance. Report any blocking gaps in a single exhaustive pass or confirm PASS. ${INPUTS_THAT_COUNT}${draftRungPolicyNote}`;
      // Right before each review, so it never judges by a check from before the last repair
      const checkKey = enforceGates ? stageToCheckKey(action.stage) : null;
      const check = checkKey ? runStageCheck(project, checkKey) : null;
      if (check) persistContext(rootDir, project.context, contextPath);
      const checkFailed = check !== null && !check.ok;
      const checkRecord = checkKey ? project.context.checks[checkKey] : null;
      const reviewedBy = checkFailed ? "gatekeeper" : `stage_reviewer[${revDriverId}]`;
      options.onEvent?.(
        checkFailed ? `[CHECK] '${checkRecord!.command}' found ${check.failures.length} problem(s) in '${action.stage}': no review yet.` : `[START] step ${step} PHASE_REVIEW(${action.stage}${priorPhaseCycles > 0 ? `, re-review cycle ${priorPhaseCycles + 1}` : ""}) via stage_reviewer/${model} (driver=${revDriverId})...`,
      );
      const brief: WorkerBrief = {
        runId,
        role: "stage_reviewer",
        stage: `phase_review:${action.stage}`,
        model,
        effort,
        cwd: rootDir,
        workerPreamblePath: preamble,
        pointers: [
          ".sdd/config.yaml",
          contextPath,
          ".sdd/constitution.md",
          ...collectTicketPointers(),
          ...(project.context.artifacts?.spec_path ? [project.context.artifacts.spec_path] : []),
          ...(project.context.artifacts?.scan_results ?? []),
        ],
        inlineContext: checkRecord
          ? [{ label: "Checks the Factory ran right before this review", content: [checkRecord.command, checkRecord.result, ...(lastCompile ? ["sdd compile", lastCompile] : [])].join("\n") }]
          : undefined,
        objective: `${phaseReviewObjective}${budgetWrapUpSuffix}`,
        timeoutMs: workerTimeoutMs,
        accessMode: "readonly",
        expectStructuredVerdict: true,
      };

      const phaseReviewBefore = enforceDiffScope ? captureWorkspaceMutationSnapshot(rootDir) : null;
      // A failed check is a finding like any other, but free
      const res: WorkerResult = checkFailed
        ? {
            ok: false,
            summary: checkRecord!.result!,
            durationMs: 0,
            issues: check.failures.map((failure, i) => ({ id: `CHECK-${i + 1}`, axis: "standards", severity: "blocking", description: failure, evidence: checkRecord!.command!, status: "open" })),
          }
        : await revDriver.dispatch(brief);
      const reloaded = loadProject(rootDir, loadOpts);
      const phaseReviewGuard = enforceReadonlyOrVerifyGuard(
        `phase_review:${action.stage}`,
        `stage_reviewer[${revDriverId}]`,
        "readonly",
        phaseReviewBefore,
        reloaded,
        action.stage,
      );
      if (phaseReviewGuard) return phaseReviewGuard;
      reloaded.context.phase_reviews = reloaded.context.phase_reviews ?? {};
      const blocking = (res.issues ?? []).filter((i) => i.severity === "blocking");
      if (!res.ok && blocking.length === 0 && (res.failureKind === "environment" || res.failureKind === "timeout")) {
        const reason = `The review of '${action.stage}' could not take place (${revDriverId}): ${res.error ?? res.summary}`;
        timeline.push({ timestamp: new Date().toISOString(), step, action: `PHASE_REVIEW(${action.stage})`, role: `stage_reviewer[${revDriverId}]`, model, verdict: "FAIL", problem: { code: agentProblem(res), stage: action.stage }, durationMs: res.durationMs, usage: res.usage, summary: reason });
        saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
        return {
          runId,
          status: "ENVIRONMENT_FAILURE",
          problem: { code: agentProblem(res), stage: action.stage },
          driver: revDriverId,
          blockedReason: `${reason}\nNothing is lost: once that is settled, run it again to go on from here.`,
          reconciliation: reconciliationSummary,
          fixCyclesUsed,
          stepsExecuted: step,
          totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
          pullRequest: activePr ?? undefined,
          timeline,
        };
      }

      if (!res.ok || blocking.length > 0) {
        const findingSummary = res.error ?? blocking.map((b) => `[${b.id}] ${b.description} (${b.evidence})`).join("; ") ?? res.summary;
        reloaded.context.phase_reviews[action.stage] = {
          status: "fail",
          ...(checkFailed ? { reviewer_driver: "gatekeeper" } : { reviewer_driver: revDriverId, reviewer_model: model }),
          reviewed_at: new Date().toISOString(),
          notes: findingSummary.slice(0, 500),
        };
        reloaded.context.issues = [...(reloaded.context.issues ?? []), ...blocking];
        persistContext(rootDir, reloaded.context, contextPath);
        if (!checkFailed) {
          appendAudit(
            rootDir,
            reloaded.context.artifacts?.audit_trail_path,
            action.stage,
            `factory:stage_reviewer:${revDriverId}`,
            `sdd-factory:phase-review-${action.stage}`,
            "FAIL",
            findingSummary,
          );
        }
        timeline.push({
          timestamp: new Date().toISOString(),
          step,
          action: checkFailed ? `CHECK_STAGE(${checkKey})` : `PHASE_REVIEW(${action.stage})`,
          role: reviewedBy,
          model: checkFailed ? "deterministic" : model,
          verdict: "FAIL",
          problem: { code: checkFailed ? "check-failed" : agentProblem(res), stage: action.stage },
          durationMs: res.durationMs,
          usage: res.usage,
          summary: res.error ?? res.summary,
        });
        if (activePr) {
          activePr = vcs.postComment({
            rootDir,
            pr: activePr,
            comment: {
              author: reviewedBy,
              role: checkFailed ? "gatekeeper" : "stage_reviewer",
              stage: `phase_review:${action.stage}`,
              verdict: "FAIL",
              body: res.error ?? res.summary,
              issues: blocking.map((b) => ({
                id: b.id,
                severity: b.severity,
                description: b.description,
                evidence: b.evidence,
              })),
            },
          });
        }

        // If reviewer completed cleanly with actionable findings and per-stage fix budget remains, bounce back to owning author role!
        const stageFixUsed = phaseFixCyclesByStage[action.stage] ?? 0;
        const canFix = !res.error && blocking.length > 0 && stageFixUsed < maxFixCycles;
        if (!canFix) {
          saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
          return {
            runId,
            status: "BLOCKED",
            problem: { code: !res.error && blocking.length > 0 ? "repair-gave-up" : agentProblem(res), stage: action.stage },
            driver: revDriverId,
            blockedReason: `${checkFailed ? `The check of '${action.stage}'` : `Phase review for '${action.stage}' (${revDriverId}/${model})`} rejected: ${findingSummary}${stageFixUsed >= maxFixCycles ? `.${anotherRound(["stage_reviewer"], AUTHOR_OF_STAGE[action.stage] ?? "explainer")}` : ""}`,
            fixCyclesUsed,
            stepsExecuted: step,
            totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
            timeline,
          };
        }

        const nextStageCycle = stageFixUsed + 1;
        phaseFixCyclesByStage[action.stage] = nextStageCycle;
        // Only what a reviewer found: with nothing in here, the next review is still a full one
        if (!checkFailed) {
          lastPhaseBlockingByStage[action.stage] = blocking.map((b) => ({
            id: b.id,
            description: b.description,
            evidence: b.evidence,
          }));
        }
        fixCyclesUsed++;
        step++;
        const authorRole = AUTHOR_OF_STAGE[action.stage] ?? "explainer";
        const { driver: authorDriver, driverId: authorDriverId } = getDriverForRole(authorRole);
        const authorModel = roleModel(reloaded, authorRole, authorDriverId);
        const numberedFindings = blocking
          .map((b, i) => `${i + 1}. [${b.id}] ${b.description} (evidence: ${b.evidence})`)
          .join("\n");

        options.onEvent?.(
          `[START] step ${step} PHASE_FIX(${action.stage}, cycle ${nextStageCycle}/${maxFixCycles}) via ${authorRole}/${authorModel.model} (driver=${authorDriverId})...`,
        );
        const fixRes = await authorDriver.dispatch({
          runId,
          role: authorRole,
          stage: `phase_fix:${action.stage}`,
          model: authorModel.model,
          effort: authorModel.effort,
          cwd: rootDir,
          workerPreamblePath: preamble,
          pointers: [
            ".sdd/config.yaml",
            contextPath,
            ".sdd/constitution.md",
            ...(reloaded.context.artifacts?.spec_path ? [reloaded.context.artifacts.spec_path] : []),
            ...(reloaded.context.artifacts?.scan_results ?? []),
          ],
          objective: `Address ALL blocking findings raised by ${checkFailed ? "the Factory's own check" : `independent reviewer (${revDriverId})`} for stage '${action.stage}' in canonical .sdd/ files (compiled projections like openspec/ will be auto-recompiled right after you finish):\n${numberedFindings}`,
          timeoutMs: workerTimeoutMs,
          accessMode: "edit",
        });

        const afterFix = loadProject(rootDir, loadOpts);
        timeline.push({
          timestamp: new Date().toISOString(),
          step,
          action: `PHASE_FIX(${action.stage},cycle=${nextStageCycle}/${maxFixCycles})`,
          role: `${authorRole}[${authorDriverId}]`,
          model: authorModel.model,
          verdict: fixRes.ok ? "PASS" : "FAIL",
          problem: fixRes.ok ? undefined : { code: agentProblem(fixRes), stage: action.stage },
          durationMs: fixRes.durationMs,
          usage: fixRes.usage,
          summary: fixRes.error ?? fixRes.summary,
        });
        appendAudit(
          rootDir,
          afterFix.context.artifacts?.audit_trail_path,
          action.stage,
          `factory:${authorRole}:${authorDriverId}`,
          `sdd-factory:phase-fix-${action.stage}`,
          fixRes.ok ? "PASS" : "FAIL",
          fixRes.error ?? fixRes.summary,
        );

        if (!fixRes.ok) {
          saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
          return {
            runId,
            status: "BLOCKED",
            problem: { code: agentProblem(fixRes), stage: action.stage },
            driver: authorDriverId,
            blockedReason: `Phase fix (${authorRole}) for '${action.stage}' failed: ${fixRes.error ?? fixRes.summary}`,
            fixCyclesUsed,
            stepsExecuted: step,
            totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
            timeline,
          };
        }

        // Mark blocking review findings fixed so the next iteration re-runs PHASE_REVIEW cleanly
        for (const iss of afterFix.context.issues ?? []) {
          if (iss.severity === "blocking" && iss.status === "open") {
            iss.status = "fixed";
          }
        }
        persistContext(rootDir, afterFix.context, contextPath);
        maybeCompileProjections(action.stage);
        if (activePr) {
          vcs.commitStage({
            rootDir,
            pr: activePr,
            stage: `phase-fix-${action.stage}`,
            message: `${authorRole} addressed ${action.stage} review findings (cycle ${nextStageCycle})`,
          });
        }
        continue;
      }

      reloaded.context.phase_reviews[action.stage] = {
        status: "pass",
        reviewer_driver: revDriverId,
        reviewer_model: model,
        reviewed_at: new Date().toISOString(),
        artifact_sha: computeStageArtifactSha(rootDir, reloaded, action.stage),
        notes: res.summary.slice(0, 300),
      };
      delete lastPhaseBlockingByStage[action.stage];
      maybeArchiveResolvedIssues(reloaded);
      persistContext(rootDir, reloaded.context, contextPath);
      if (activePr) {
        activePr = vcs.postComment({
          rootDir,
          pr: activePr,
          comment: {
            author: `stage_reviewer[${revDriverId}]`,
            role: "stage_reviewer",
            stage: `phase_review:${action.stage}`,
            verdict: "PASS",
            body: res.summary,
          },
        });
      }
      appendAudit(
        rootDir,
        reloaded.context.artifacts?.audit_trail_path,
        action.stage,
        `factory:stage_reviewer:${revDriverId}`,
        `sdd-factory:phase-review-${action.stage}`,
        "PASS",
        res.summary.slice(0, 200),
      );
      timeline.push({
        timestamp: new Date().toISOString(),
        step,
        action: `PHASE_REVIEW(${action.stage})`,
        role: `stage_reviewer[${revDriverId}]`,
        model,
        verdict: "PASS",
        durationMs: res.durationMs,
        usage: res.usage,
        summary: res.summary,
      });
      continue;
    }

    // --- Execute RUN_ANSWERER (2nd Agent / Cross-Driver Answering Interviewer Questions -> Gate 2 Human) ---
    if (action.kind === "RUN_ANSWERER") {
      const { driver: ansDriver, driverId: ansDriverId } = getDriverForRole("answerer");
      const { model, effort } = roleModel(project, "answerer", ansDriverId);
      options.onEvent?.(
        `[START] step ${step} ANSWER_QUESTIONS(${action.openQuestions.length}) via answerer/${model} (driver=${ansDriverId})...`,
      );
      const qList = action.openQuestions
        .map((q) => `- ${q.id} [${q.topic ?? "general"}]: ${q.question}`)
        .join("\n");
      const brief: WorkerBrief = {
        runId,
        role: "answerer",
        stage: "requirements_answer",
        model,
        effort,
        cwd: rootDir,
        workerPreamblePath: preamble,
        pointers: [
          ".sdd/config.yaml",
          contextPath,
          ".sdd/constitution.md",
          ".sdd/glossary.md",
          ...collectTicketPointers(),
        ],
        objective: `Act as Product/Engineering Answerer. Propose concrete, constitution-compliant answers for these open questions in ${contextPath} (mark each question status: resolved and record decisions with confirmed_by: 'answerer:${ansDriverId} (pending Gate 2 human ratification)'):\n${qList}`,
        timeoutMs: workerTimeoutMs,
      };

      const res = await ansDriver.dispatch(brief);
      const reloaded = loadProject(rootDir, loadOpts);
      if (!res.ok) {
        timeline.push({
          timestamp: new Date().toISOString(),
          step,
          action: `RUN_ANSWERER(${action.openQuestions.length})`,
          role: `answerer[${ansDriverId}]`,
          model,
          verdict: "FAIL",
          problem: { code: agentProblem(res), stage: "requirements" },
          durationMs: res.durationMs,
          usage: res.usage,
          summary: res.error ?? res.summary,
        });
        saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
        return {
          runId,
          status: "BLOCKED",
          problem: { code: agentProblem(res), stage: "requirements" },
          driver: ansDriverId,
          blockedReason: `Answerer agent (${ansDriverId}) failed: ${res.error ?? res.summary}`,
          fixCyclesUsed,
          stepsExecuted: step,
          totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
          timeline,
        };
      }

      if (enforceGates) {
        const intCheck = runStageCheck(reloaded, "interviewer");
        if (!intCheck.ok) {
          reloaded.context.stage.current = "requirements";
          reloaded.context.stage.status = "check_failed";
          persistContext(rootDir, reloaded.context, contextPath);
          return {
            runId,
            status: "BLOCKED",
            problem: { code: "check-failed", stage: "requirements" },
            driver: ansDriverId,
            blockedReason: `After answerer (${ansDriverId}), interviewer gatekeeper failed: ${intCheck.failures.join("; ")}`,
            fixCyclesUsed,
            stepsExecuted: step,
            totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
            timeline,
          };
        }
      } else {
        reloaded.context.checks.interviewer = { status: "pass", ran_at: new Date().toISOString(), failures: [] };
      }

      reloaded.context.stage.current = "requirements";
      reloaded.context.stage.status = "awaiting_gate";
      try {
        const adrRes = syncAdrsFromContext(reloaded, { backfillContextRefs: true });
        if (adrRes.created.length > 0 || adrRes.updatedDecisionRefs > 0) {
          options.onEvent?.(
            `[DOCS] Synced ${adrRes.records.length} ADR(s) (${adrRes.created.length} new) in .sdd/adr/ after Stage 1 Q&A`,
          );
        }
      } catch {
        // Non-blocking ADR sync
      }
      persistContext(rootDir, reloaded.context, contextPath);
      appendAudit(
        rootDir,
        reloaded.context.artifacts?.audit_trail_path,
        "requirements",
        `factory:answerer:${ansDriverId}`,
        "sdd-factory:answer-questions",
        "PASS",
        res.summary.slice(0, 200),
      );
      timeline.push({
        timestamp: new Date().toISOString(),
        step,
        action: `RUN_ANSWERER(${action.openQuestions.length})`,
        role: `answerer[${ansDriverId}]`,
        model,
        verdict: "PASS",
        durationMs: res.durationMs,
        usage: res.usage,
        summary: res.summary,
      });
      continue;
    }

    // --- Execute RUN_STAGE ---
    if (action.kind === "RUN_STAGE") {
      // Fail fast at $0.00 before Stage 0 Discovery if inputs/ violates mechanical hygiene (IMP-002)
      if (action.stage === "discovery" && !options.dryRun) {
        const hygiene = checkInputsHygiene(rootDir, project.config.governance?.inputs_hygiene);
        if (!hygiene.ok) {
          const summary = hygiene.errors.map((e) => `[${e.rule}] ${e.file}${e.line ? `:${e.line}` : ""}: ${e.message}`).join("; ");
          options.onEvent?.(`[BLOCKED] Mechanical inputs/ hygiene gatekeeper failed at $0.00 before Discovery: ${summary}`);
          timeline.push({
            timestamp: new Date().toISOString(),
            step,
            action: "CHECK_INPUTS_HYGIENE",
            role: "gatekeeper",
            model: "deterministic",
            verdict: "FAIL",
            problem: { code: "settings", stage: "discovery" },
            durationMs: 0,
            summary,
          });
          appendAudit(
            rootDir,
            project.context.artifacts?.audit_trail_path,
            "discovery",
            "gatekeeper:inputs",
            "sdd-check:inputs",
            "FAIL",
            summary.slice(0, 240),
          );
          saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
          return {
            runId,
            status: "BLOCKED",
            problem: { code: "settings", stage: "discovery" },
            driver: driverId,
            blockedReason: `Inputs hygiene gatekeeper blocked Discovery: ${summary}`,
            reconciliation: reconciliationSummary,
            fixCyclesUsed,
            stepsExecuted: step,
            totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
            timeline,
          };
        }
      }

      let { driver: stageDriver, driverId: stageDriverId } = getDriverForRole(action.role);
      let { model, effort } = roleModel(project, action.role, stageDriverId);
      const isTwoStepQuestionGen =
        action.stage === "requirements" &&
        qaMode !== "direct" &&
        (project.context.decisions ?? []).length === 0;
      const includeTickets =
        action.stage === "discovery" ||
        action.stage === "requirements" ||
        action.stage === "specification" ||
        action.stage === "planning";
      options.onEvent?.(
        `[START] step ${step} RUN_STAGE(${action.stage}) via ${action.role}/${model} (driver=${stageDriverId}, timeout=${Math.round(workerTimeoutMs / 1000)}s)...`,
      );
      const brief: WorkerBrief = {
        runId,
        role: action.role,
        stage: action.stage,
        model,
        effort,
        cwd: rootDir,
        workerPreamblePath: preamble,
        pointers: [
          ".sdd/config.yaml",
          contextPath,
          ".sdd/constitution.md",
          ".sdd/glossary.md",
          ...(includeTickets ? collectTicketPointers() : []),
          ...(project.context.artifacts?.spec_path ? [project.context.artifacts.spec_path] : []),
        ],
        ...(managed?.goalContext ? { inlineContext: [managed.goalContext] } : {}),
        objective: `${
          isTwoStepQuestionGen
            ? `Generate concise, prioritized open_questions[] (with concrete options & recommended defaults) for all mandatory pack topics in ${contextPath}#discovery.open_questions (status: open). Do NOT auto-confirm decisions — pause so human or answerer agent can answer them.`
            : action.stage === "discovery" && fs.existsSync(path.join(rootDir, ".mcp.json"))
              ? `Execute SDD stage 'discovery' cleanly using configured read-only MCP warehouse tools (e.g. sqlite_readonly_mcp: sqlite_list_tables, sqlite_describe_table, sqlite_read_aggregates) where available without reading raw PII values, and persist updates to ${contextPath}.`
              : action.stage === "runtime_verify"
                ? smallFix
                  ? `Act as an independent runtime verifier of a small fix. Run the test suite, then confirm by running the code that every REQ-* line in ${project.context.artifacts?.spec_path} holds. Do not edit production source files. Report the commands you ran and what you saw.`
                  : `Act as an independent runtime verifier. Run tests, data pipeline, reconciliation, and contract checks without editing production source files, and report observed pass/fail evidence.`
                : `Execute SDD stage '${action.stage}' cleanly and persist updates to ${contextPath}.`
        }${budgetWrapUpSuffix}`,
        timeoutMs: workerTimeoutMs,
        accessMode: action.stage === "runtime_verify" ? "verify" : "edit",
        expectStructuredVerdict: action.stage === "runtime_verify",
      };

      const runtimeVerifyBefore =
        enforceDiffScope && action.stage === "runtime_verify" ? captureWorkspaceMutationSnapshot(rootDir) : null;
      const preImplBefore =
        enforceDiffScope && PRE_IMPLEMENTATION_STAGES.has(action.stage)
          ? captureWorkspaceMutationSnapshot(rootDir)
          : null;
      let res: Awaited<ReturnType<typeof stageDriver.dispatch>>;
      try {
        res = await stageDriver.dispatch(brief);
      } catch (dispatchErr) {
        if (preImplBefore) {
          const preImplGuardOnErr = enforcePreImplementationFence(
            action.stage,
            `${action.role}[${stageDriverId}]`,
            preImplBefore,
            loadProject(rootDir, loadOpts),
          );
          if (preImplGuardOnErr) return preImplGuardOnErr;
        }
        throw dispatchErr;
      }

      // Stage 6 runtime_verify sandbox network/socket fallback:
      // If the verifier driver fails due to sandbox network/localhost socket restrictions (e.g., Codex Seatbelt),
      // automatically retry once with `verifier_fallback_driver` (or primary driver when different) and record audit evidence.
      if (!res.ok && action.stage === "runtime_verify") {
        const failureText = [res.error, res.summary, res.rawOutput].filter(Boolean).join("\n");
        const fallbackDriverId =
          project.config.factory?.verifier_fallback_driver ??
          (driverId !== stageDriverId ? driverId : undefined);
        if (isSandboxNetworkError(failureText) && fallbackDriverId && fallbackDriverId !== stageDriverId) {
          const primaryDriverId = stageDriverId;
          const primarySummary = (res.error ?? res.summary ?? "sandbox network restriction").slice(0, 240);
          timeline.push({
            timestamp: new Date().toISOString(),
            step,
            action: `RUN_STAGE(runtime_verify:sandbox_fallback)`,
            role: `${action.role}[${primaryDriverId}]`,
            model,
            verdict: "FAIL",
            problem: { code: "environment", stage: "runtime_verify" },
            durationMs: res.durationMs,
            usage: res.usage,
            summary: `Sandbox network/socket restriction on ${primaryDriverId}; falling back to ${fallbackDriverId}: ${primarySummary}`,
          });
          appendAudit(
            rootDir,
            project.context.artifacts?.audit_trail_path,
            "runtime_verify",
            `factory:verifier:${primaryDriverId}`,
            "sdd-factory:verifier-fallback",
            "FAIL",
            `Sandbox network/socket restriction on ${primaryDriverId}; retrying with ${fallbackDriverId}: ${primarySummary}`,
          );
          stageDriverId = fallbackDriverId;
          stageDriver = getDriverById(fallbackDriverId);
          ({ model, effort } = roleModel(project, action.role, fallbackDriverId));
          options.onEvent?.(
            `[VERIFY-FALLBACK] Verifier '${primaryDriverId}' hit sandbox network/socket restriction; retrying Stage 6 runtime_verify via '${fallbackDriverId}'/${model}...`,
          );
          res = await stageDriver.dispatch({
            ...brief,
            model,
            effort,
            objective: `${brief.objective} (Note: primary verifier '${primaryDriverId}' was blocked by sandbox network/socket restrictions; execute live network/loopback runtime verification in this fallback session without editing production source files.)`,
          });
        }
      }

      const reloaded = loadProject(rootDir, loadOpts);
      if (preImplBefore) {
        const preImplGuard = enforcePreImplementationFence(
          action.stage,
          `${action.role}[${stageDriverId}]`,
          preImplBefore,
          reloaded,
        );
        if (preImplGuard) return preImplGuard;
      }
      if (action.stage === "runtime_verify") {
        const verifyGuard = enforceReadonlyOrVerifyGuard(
          "runtime_verify",
          `${action.role}[${stageDriverId}]`,
          "verify",
          runtimeVerifyBefore,
          reloaded,
          "runtime_verify",
        );
        if (verifyGuard) return verifyGuard;
      }
      const checkKey = stageToCheckKey(action.stage);

      // Stamp deterministic inputs/ provenance snapshot at Discovery completion (IMP-001)
      if (res.ok && action.stage === "discovery") {
        const inputsFp = computeInputsFingerprint(rootDir);
        if (inputsFp.exists) {
          reloaded.context.artifacts = reloaded.context.artifacts ?? {};
          reloaded.context.artifacts.inputs_sha = inputsFp.inputsSha;
          reloaded.context.artifacts.inputs_files = inputsFp.files;
          persistContext(rootDir, reloaded.context, contextPath);
        }
      }

      if (!res.ok) {
        const failSummary = res.error ?? res.summary;
        timeline.push({
          timestamp: new Date().toISOString(),
          step,
          action: `RUN_STAGE(${action.stage})`,
          role: action.role,
          model,
          verdict: "FAIL",
          problem: { code: agentProblem(res, "verify-failed"), stage: action.stage },
          durationMs: res.durationMs,
          usage: res.usage,
          summary: failSummary,
        });
        const isEnvFailure = res.failureKind === "environment" || res.failureKind === "timeout";

        // Bounded Stage 6 runtime_verify / QA repair loop with stall detection & global fix-cycle cap
        if (action.stage === "runtime_verify" && !isEnvFailure && verifyFixCyclesLimit > 0) {
          const curSig = computeDefectSignature([
            { id: "VERIFY-FAIL", axis: "spec", severity: "blocking", description: failSummary, evidence: "runtime_verify" },
          ]);
          const curDiff = computeWorkingTreeDiffSha(rootDir);
          if (
            enableStallDetection &&
            verifyFixCyclesUsed > 0 &&
            prevVerifyDefectSig === curSig &&
            prevVerifyDiffSha === curDiff
          ) {
            saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
            return {
              runId,
              status: "STALLED",
              problem: { code: "stalled", stage: "runtime_verify" },
              driver: stageDriverId,
              blockedReason: `Stage 6 runtime_verify stalled after fix cycle ${verifyFixCyclesUsed}: identical failure and zero diff change.`,
              reconciliation: reconciliationSummary,
              fixCyclesUsed,
              stepsExecuted: step,
              totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
              pullRequest: activePr ?? undefined,
              timeline,
            };
          }
          prevVerifyDefectSig = curSig;
          prevVerifyDiffSha = curDiff;

          if (verifyFixCyclesUsed < verifyFixCyclesLimit && fixCyclesUsed < maxTotalFixCycles) {
            verifyFixCyclesUsed++;
            fixCyclesUsed++;
            options.onEvent?.(
              `[VERIFY-FIX] Stage 6 runtime_verify failed; dispatching bounded repair cycle ${verifyFixCyclesUsed}/${verifyFixCyclesLimit} (global ${fixCyclesUsed}/${maxTotalFixCycles})...`,
            );
            const { driver: fixDriver, driverId: fixDriverId } = getDriverForRole("implementer");
            const { model: fixModel, effort: fixEffort } = roleModel(reloaded, "implementer", fixDriverId);
            const verifyFixBrief: WorkerBrief = {
              runId,
              role: "implementer",
              stage: "fix_cycle",
              model: fixModel,
              effort: fixEffort,
              cwd: rootDir,
              workerPreamblePath: preamble,
              pointers: [
                contextPath,
                ...(reloaded.context.artifacts?.spec_path ? [reloaded.context.artifacts.spec_path] : []),
                ...(reloaded.context.artifacts?.design_path ? [reloaded.context.artifacts.design_path] : []),
              ],
              objective: `Fix Stage 6 runtime verification / QA failure (verify cycle ${verifyFixCyclesUsed}/${verifyFixCyclesLimit}) and confirm tests pass. ${SETTLE_COMPLETELY}\n${failSummary}`,
              timeoutMs: workerTimeoutMs,
            };
            const verifyFixEdit = managed && await runManagedRepair({
              taskId: "verify-fix",
              stage: "verify_fix",
              at: "runtime_verify",
              action: `RUN_FIX_CYCLE(runtime_verify:${verifyFixCyclesUsed})`,
              driver: fixDriver,
              brief: verifyFixBrief,
              outputPaths: repairPaths(reloaded, []),
              tasks: reloaded.context.tasks ?? [],
              reason: failSummary,
            });
            if (verifyFixEdit?.halt) return verifyFixEdit.halt;
            const fixRes = verifyFixEdit ? verifyFixEdit.res : await fixDriver.dispatch(verifyFixBrief);
            timeline.push({
              timestamp: new Date().toISOString(),
              step,
              action: `RUN_FIX_CYCLE(runtime_verify:${verifyFixCyclesUsed})`,
              role: "implementer",
              model: fixModel,
              verdict: fixRes.ok ? "PASS" : "FAIL",
              problem: fixRes.ok ? undefined : { code: agentProblem(fixRes), stage: "runtime_verify" },
              durationMs: fixRes.durationMs,
              usage: fixRes.usage,
              summary: fixRes.ok ? fixRes.summary : (fixRes.error ?? fixRes.summary),
            });
            if (fixRes.ok) {
              const afterVerifyFix = loadProject(rootDir, loadOpts);
              if (updateFixRecord(afterVerifyFix)) persistContext(rootDir, afterVerifyFix.context, contextPath);
              continue;
            }
          } else {
            saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
            return {
              runId,
              status: "STALLED",
              problem: { code: "repair-gave-up", stage: "runtime_verify" },
              driver: stageDriverId,
              blockedReason: `Stage 6 runtime_verify exhausted retry cap (verify=${verifyFixCyclesUsed}/${verifyFixCyclesLimit}, totalFixCycles=${fixCyclesUsed}/${maxTotalFixCycles}): ${failSummary}`,
              reconciliation: reconciliationSummary,
              fixCyclesUsed,
              stepsExecuted: step,
              totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
              pullRequest: activePr ?? undefined,
              timeline,
            };
          }
        }

        saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
        return {
          runId,
          status: isEnvFailure ? "ENVIRONMENT_FAILURE" : "BLOCKED",
          problem: { code: agentProblem(res, "verify-failed"), stage: action.stage },
          driver: stageDriverId,
          blockedReason: `${isEnvFailure ? `[${res.failureKind}] ` : ""}Worker '${action.role}' failed in stage '${action.stage}': ${failSummary}`,
          reconciliation: reconciliationSummary,
          fixCyclesUsed,
          stepsExecuted: step,
          totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
          timeline,
        };
      }

      // In two-step Q&A mode, if interviewer generated open_questions[], advance directly to answering step
      const generatedOpenQs = (reloaded.context.discovery?.open_questions ?? []).filter((q) => q.status === "open");
      if (isTwoStepQuestionGen && generatedOpenQs.length > 0) {
        reloaded.context.stage.current = "requirements";
        reloaded.context.stage.status = "awaiting_answers";
        persistContext(rootDir, reloaded.context, contextPath);
        timeline.push({
          timestamp: new Date().toISOString(),
          step,
          action: `RUN_STAGE(requirements:questions)`,
          role: action.role,
          model,
          verdict: "PASS",
          durationMs: res.durationMs,
          usage: res.usage,
          summary: `Generated ${generatedOpenQs.length} open question(s) for ${qaMode === "human" ? "human" : "answerer agent"}`,
        });
        continue;
      }

      // Run deterministic gatekeeper check if applicable
      if (enforceGates && checkKey) {
        const gateCheck = runStageCheck(reloaded, checkKey);
        if (!gateCheck.ok) {
          reloaded.context.stage.current = action.stage;
          reloaded.context.stage.status = "check_failed";
          persistContext(rootDir, reloaded.context, contextPath);
          timeline.push(
            {
              timestamp: new Date().toISOString(),
              step,
              action: `RUN_STAGE(${action.stage})`,
              role: action.role,
              model,
              verdict: "PASS",
              durationMs: res.durationMs,
              usage: res.usage,
              summary: res.summary,
            },
            {
              timestamp: new Date().toISOString(),
              step,
              action: `CHECK_STAGE(${checkKey})`,
              role: "gatekeeper",
              model: "deterministic",
              verdict: "FAIL",
              problem: { code: "check-failed", stage: action.stage },
              durationMs: 0,
              summary: gateCheck.failures.join("; "),
            },
          );
          saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
          return {
            runId,
            status: "BLOCKED",
            problem: { code: "check-failed", stage: action.stage },
            driver: driverId,
            blockedReason: `Stage '${checkKey}' gatekeeper failed: ${gateCheck.failures.join("; ")}`,
            fixCyclesUsed,
            stepsExecuted: step,
            totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
            timeline,
          };
        }
      } else if (checkKey) {
        reloaded.context.checks[checkKey] = { status: "pass", ran_at: new Date().toISOString(), failures: [] };
      }

      reloaded.context.stage.current = action.stage;
      reloaded.context.stage.status = action.stage === "runtime_verify" ? "awaiting_gate" : "in_progress";
      persistContext(rootDir, reloaded.context, contextPath);
      appendAudit(
        rootDir,
        reloaded.context.artifacts?.audit_trail_path,
        action.stage,
        `factory:${action.role}`,
        `sdd-factory:${action.stage}`,
        "PASS",
        res.summary,
      );
      timeline.push({
        timestamp: new Date().toISOString(),
        step,
        action: `RUN_STAGE(${action.stage})`,
        role: action.role,
        model,
        verdict: "PASS",
        durationMs: res.durationMs,
        usage: res.usage,
        summary: res.summary,
      });
      if (activePr) {
        if (action.stage === "runtime_verify") {
          activePr = vcs.postComment({
            rootDir,
            pr: activePr,
            comment: {
              author: `${action.role}[${stageDriverId}]`,
              role: action.role,
              stage: "runtime_verify",
              verdict: "PASS",
              body: res.summary,
            },
          });
        }
        vcs.commitStage({
          rootDir,
          pr: activePr,
          stage: action.stage,
          message: `completed ${action.stage} via ${action.role}`,
        });
      }
      if (action.stage === "requirements") {
        try {
          const adrRes = syncAdrsFromContext(reloaded, { backfillContextRefs: true });
          if (adrRes.updatedDecisionRefs > 0) {
            persistContext(rootDir, reloaded.context, contextPath);
          }
          if (adrRes.created.length > 0) {
            options.onEvent?.(
              `[DOCS] Synced ${adrRes.records.length} ADR(s) (${adrRes.created.length} new) in .sdd/adr/ after Stage 1 requirements`,
            );
            if (activePr) {
              vcs.commitStage({
                rootDir,
                pr: activePr,
                stage: "requirements-adrs",
                message: `synced ${adrRes.records.length} ADR(s) in .sdd/adr/`,
              });
            }
          }
        } catch {
          // Non-blocking ADR sync
        }
      }
      if (action.stage === "specification") {
        try {
          const archDraft = generateSolutionArchitectureDoc(reloaded, { backfillContextRefs: true });
          if (archDraft.adrSync.updatedDecisionRefs > 0) {
            persistContext(rootDir, reloaded.context, contextPath);
          }
          options.onEvent?.(
            `[DOCS] Generated Draft (As-Designed) ${archDraft.relativeDocPath} + ${archDraft.adrSync.records.length} ADR(s) before Gate 3`,
          );
          if (activePr) {
            vcs.commitStage({
              rootDir,
              pr: activePr,
              stage: "specification-docs",
              message: `generated Draft (As-Designed) ${archDraft.relativeDocPath} and synced ADRs`,
            });
          }
        } catch {
          // Non-blocking draft arch doc sync
        }
      }
      if (action.stage === "specification" || action.stage === "planning") {
        maybeCompileProjections(action.stage);
      }
      if (action.stage === "discovery" || action.stage === "specification") {
        maybeRefreshGraph(action.stage);
      }
      continue;
    }

    // --- Execute RUN_WAVE_TASKS (Parallel DAG Wave Fan-Out with Isolated Git Worktrees) ---
    if (action.kind === "RUN_WAVE_TASKS") {
      const { driver: implDriver, driverId: implDriverId } = getDriverForRole("implementer");
      const { model, effort } = roleModel(project, "implementer", implDriverId);
      const taskCall: CallKey = { role: "implementer", stage: "implementation", driver: implDriverId, model, effort };
      const wanted = Math.min(maxParallel, action.tasks.length);
      const dynamicParallel = isGoverned(implDriverId) ? governorOf().recommendedConcurrency(rootDir, wanted) : wanted;
      if (dynamicParallel < wanted) options.onEvent?.(`[RESOURCES] ${dynamicParallel} task(s) at a time instead of ${wanted}: this computer is short of processor time, memory or disk space.`);
      const affordable = spendLimit.howManyFit(taskCall, dynamicParallel);
      if (affordable === 0) return stopForMoney(spendLimit.explain(`task ${action.tasks[0]?.id}`, [taskCall]));
      if (affordable < dynamicParallel) options.onEvent?.(`[SPEND] ${affordable} task(s) at a time: more could go over the limit of $${maxCostUsd?.toFixed(2)}.`);
      const batch = action.tasks.slice(0, affordable);
      // A worker writing to a file with someone's uncommitted edits would mix the two beyond separating
      const heldFiles = [...listHeldProjectFiles(rootDir), ...(landing ? listUncommittedUserFiles(landing) : [])];
      const overlap = batch.flatMap((t) =>
        heldFiles.filter((f) => matchesAllowedOutputPath(f, t.output_paths ?? [])).map((f) => `${f} (${t.id})`),
      );
      if (overlap.length > 0) {
        const reason = `You have uncommitted changes in files the next tasks will write: ${overlap.join(", ")}. Commit or stash them, then resume.`;
        timeline.push({
          timestamp: new Date().toISOString(),
          step,
          action: `WAVE_${action.waveIndex}_UNCOMMITTED_CHECK`,
          role: "gatekeeper",
          model: "deterministic",
          verdict: "BLOCKED",
          problem: { code: "local-changes", stage: "implementation" },
          durationMs: 0,
          summary: reason,
        });
        saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
        return {
          runId,
          status: "BLOCKED",
          problem: { code: "local-changes", stage: "implementation" },
          driver: implDriverId,
          blockedReason: reason,
          reconciliation: reconciliationSummary,
          fixCyclesUsed,
          stepsExecuted: step,
          totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
          pullRequest: activePr ?? undefined,
          timeline,
        };
      }

      // Pre-validate & build task-scoped spec slices BEFORE creating worktrees or dispatching workers
      const specHasReqIds = /\bREQ-\d+\b/.test(project.specMd);
      const earlierWaves = smallFix ? [] : listSettledFindings(rootDir, project.context.initiative.id);
      const settledFindings = [...new Set([...groupFindings, ...earlierWaves])];
      if (settledFindings.length > 0) options.onEvent?.(`[LESSONS] The builders of wave ${action.waveIndex} are told ${settledFindings.length} finding(s) from earlier reviews.`);
      const prebuiltSlices = new Map<string, ReturnType<typeof writeTaskSpecSlice>>();
      for (const task of batch) {
        const hasSpec = Boolean(project.specMd.trim() && (task.spec_refs ?? []).length > 0);
        if (!hasSpec) continue;
        const previewSlice = sliceSpecForTask(project, task);
        if (specHasReqIds && previewSlice.missingReqIds.length > 0) {
          const reason = `Task ${task.id} references unknown/missing spec_refs [${previewSlice.missingReqIds.join(", ")}] not found in spec.md — refusing to dispatch implementer with incomplete spec slice.`;
          timeline.push({
            timestamp: new Date().toISOString(),
            step,
            action: `WAVE_${action.waveIndex}_SLICE_CHECK(${task.id})`,
            role: "gatekeeper",
            model: "deterministic",
            verdict: "BLOCKED",
            problem: { code: "check-failed", stage: "implementation" },
            durationMs: 0,
            summary: reason,
          });
          saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
          return {
            runId,
            status: "BLOCKED",
            problem: { code: "check-failed", stage: "implementation" },
            driver: implDriverId,
            blockedReason: reason,
            reconciliation: reconciliationSummary,
            fixCyclesUsed,
            stepsExecuted: step,
            totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
            pullRequest: activePr ?? undefined,
            timeline,
          };
        }
        prebuiltSlices.set(task.id, writeTaskSpecSlice(rootDir, runId, task, project));
      }

      options.onEvent?.(
        `[START] step ${step} WAVE_${action.waveIndex} [${batch.map((t) => t.id).join(", ")}] via implementer/${model} (driver=${implDriverId})...`,
      );
      // Workers get a copy of the last commit, so the state and spec they are told to read have to be in it
      if (project.context.stage.current !== "implementation") {
        project.context.stage = { ...project.context.stage, current: "implementation", status: "in_progress" };
        persistContext(rootDir, project.context, contextPath);
      }
      if (activePr) {
        vcs.commitStage({
          rootDir,
          pr: activePr,
          stage: `wave-${action.waveIndex}-start`,
          message: `starting wave ${action.waveIndex} tasks [${batch.map((t) => t.id).join(", ")}]`,
        });
      }
      const beforeWave = runsTestGate && reviewEveryPhase ? rememberFiles(rootDir) : null;
      const worktrees: TaskWorktree[] = [];
      const unmerged = new Set<TaskWorktree>();
      try {
        for (const task of managed ? [] : batch) worktrees.push(createTaskWorktree(rootDir, runId, task.id, useWorktrees));
        // All workers start from the same checkout. A filesystem baseline lets the existing guard
        // scan committed content for secrets, protected files and test deletions even after HEAD moves.
        const waveBefore = enforceDiffScope && !managed ? captureWorkspaceMutationSnapshot(worktrees[0].workDir) : undefined;
        const waveBaseRef = baseOf(rootDir, loadProject(rootDir, loadOpts), activePr?.base_branch ?? options.baseBranch);
        const prepared = await Promise.allSettled(
          worktrees.map((w) => (w.isolated ? prepareWorktree(rootDir, w.workDir, undefined, { contained, baseRef: waveBaseRef, selfRunRoot }) : null)),
        );
        for (const setup of prepared) {
          if (setup.status === "rejected") throw setup.reason;
          if (setup.value) options.onEvent?.(`[ISOLATION] ${setup.value}`);
        }

        const settled = await Promise.allSettled(
          batch.map(async (task, idx) => {
            // Under a coordinator `runManagedEdit` makes the worktree, and moves the brief there
            const wt = worktrees.at(idx);
            const isolated = wt?.isolated ?? true;
            // Deliver task-scoped REQ-* spec slice cleanly to both shared and isolated worktrees:
            // - Shared checkout (!wt.isolated): pass slice file pointer + inline context
            // - Isolated worktree (wt.isolated): deliver slice inline in WorkerBrief (never dangling parent path, never untracked in wt.workDir where `git add -A` would commit it)
            const sliceInfo = prebuiltSlices.get(task.id) ?? null;
            const hasMatchedSlice = Boolean(sliceInfo && sliceInfo.slice.matchedReqIds.length > 0);
            const wantedPointers = hasMatchedSlice
              ? isolated
                ? [contextPath]
                : [contextPath, sliceInfo!.relativePath]
              : [
                  contextPath,
                  ...(project.context.artifacts?.spec_path ? [project.context.artifacts.spec_path] : []),
                  ...(project.context.artifacts?.design_path ? [project.context.artifacts.design_path] : []),
                ];
            const { pointers, inlineContext } = handOver(wt?.workDir ?? rootDir, {
              pointers: wantedPointers,
              inlineContext: hasMatchedSlice ? [{ label: `Task Spec Slice (${task.id})`, content: sliceInfo!.slice.markdown }] : [],
            });
            const commentPolicyPromptNote = buildCommentPolicyPromptNote(project.config.quality_checks?.comments);
            const prSizePromptNote = buildPrSizePromptNote(project.config.quality_checks?.pr_size);
            const brief: WorkerBrief = {
              runId,
              role: "implementer",
              stage: "implementation",
              model,
              effort,
              cwd: wt?.workDir ?? rootDir,
              workerPreamblePath: preamble,
              taskId: task.id,
              outputPaths: task.output_paths,
              pointers,
              inlineContext,
              objective: `${
                smallFix
                  ? (managed?.approvedOutputPaths?.length
                      ? `Make this small fix strictly within the allowed output_paths (${managed.approvedOutputPaths.join(", ")}): make the smallest change that satisfies the goal outcomes, then run the existing test suite. Do NOT create or edit any file outside output_paths (including new test files or immutable pinned checkers). Change nothing else: no refactoring, renaming or reformatting around it. If it cannot be done within output_paths, stop and say why.`
                      : "Make this small fix: reproduce the problem with a failing test, make it pass with the smallest change, then run the whole test suite. Change nothing else: no refactoring, renaming or reformatting around it. If it cannot be done as a small change, stop and say why.")
                  : `Implement vertical slice ${task.id} (${task.title}) at seam '${task.seam ?? "public"}' using upstream tdd + deslop.`
              }${commentPolicyPromptNote}${prSizePromptNote}${budgetWrapUpSuffix}`,
              timeoutMs: workerTimeoutMs,
              sharesLimitWith: batch.length - idx,
              settledFindings,
            };
            if (!wt) {
              const edit = await runManagedEdit({
                taskId: task.id,
                stage: "implementation",
                at: "implementation",
                action: `WAVE_${action.waveIndex}_TASK`,
                driver: implDriver,
                brief,
                repairStage: `wave_fix:wave_${action.waveIndex}`,
                outputPaths: task.output_paths ?? [],
                tasks: [task],
              });
              return { task, ...edit };
            }
            const res = await implDriver.dispatch(brief);
            if (wt.isolated && res.ok) unmerged.add(wt);
            return { task, wt, res, commitSha: undefined, halt: undefined };
          }),
        );
        // Propagate dispatch errors (including budget stops) only once siblings have stopped writing.
        const results = settled.map((result) => {
          if (result.status === "rejected") throw result.reason;
          return result.value;
        });
        const halted = results.find((r) => r.halt)?.halt;
        if (halted) return halted;

        const reloaded = loadProject(rootDir, loadOpts);
        reloaded.context.stage.current = "implementation";
        const sharedBatchAllowedPaths = [...new Set(batch.flatMap((t) => t.output_paths ?? []))];

        // Accounting invariant: if ANY worker in the parallel batch failed, record usage for ALL
        // completed workers in the batch before returning BLOCKED so paid sibling spend is never dropped.
        const firstFailed = results.find((r) => !r.res.ok);
        if (firstFailed) {
          for (const { task, wt, res } of results) {
            if (!res.ok && contextBoardEnabled) {
              postBoardGist(rootDir, boardScope, {
                type: "FAIL",
                anchor: task.output_paths?.[0] ?? task.id,
                body: `Task ${task.id} failed: ${(res.error ?? res.summary).replace(/\s+/g, " ").slice(0, 90)}`,
                author: `implementer:${task.id}`,
                runId,
              });
            }
            timeline.push({
              timestamp: new Date().toISOString(),
              step,
              action: `WAVE_${action.waveIndex}_TASK`,
              role: "implementer",
              model,
              taskId: task.id,
              worktree: wt.isolated ? wt.branchName : "shared",
              verdict: res.ok ? "PASS" : "FAIL",
              problem: res.ok ? undefined : { code: agentProblem(res), stage: "implementation" },
              durationMs: res.durationMs,
              usage: res.usage,
              timeoutKind: res.timeoutKind,
              lastActivityAgoMs: res.lastActivityAgoMs,
              summary: res.ok ? res.summary : (res.error ?? res.summary),
            });
          }
          saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
          return {
            runId,
            status: "BLOCKED",
            problem: { code: agentProblem(firstFailed.res), stage: "implementation" },
            driver: driverId,
            blockedReason: `Task ${firstFailed.task.id} failed: ${firstFailed.res.error ?? firstFailed.res.summary}`,
            fixCyclesUsed,
            stepsExecuted: step,
            totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
            timeline,
          };
        }

        for (const { task, wt, res, commitSha } of results) {
          // `runManagedEdit` has audited, reviewed and merged it already
          const treeSha = wt.isolated && !managed ? captureWorktreeTreeSha(wt.workDir) : undefined;
          // IMP-011: Cross-driver mechanical diff-scope audit BEFORE merging isolated worktree into parent branch
          if (enforceDiffScope && !managed && (!wt.isolated || treeSha !== wt.baseTreeSha)) {
            const allowedForAudit = wt.isolated ? (task.output_paths ?? []) : sharedBatchAllowedPaths;
            const scopeAudit = auditWorktreeDiffScope(wt.workDir, allowedForAudit, { beforeSnapshot: waveBefore });
            if (wt.isolated) {
              // Git also sees paths outside the project, symlinks and mode changes. Only the
              // base-to-candidate diff will merge, so discard ignored build output from the walk.
              const changes = listWorktreeChangesFromBase(wt.workDir, wt.baseSha, treeSha);
              const paths = new Set(changes.map((c) => c.path));
              scopeAudit.violations = scopeAudit.violations.filter((v) => paths.has(v.path));
              const scanned = new Set(scopeAudit.changedFiles.map((c) => c.path));
              for (const change of changes) {
                if (scanned.has(change.path)) continue;
                if (change.path.startsWith("../") || (allowedForAudit.length > 0 && !matchesAllowedOutputPath(change.path, allowedForAudit))) {
                  scopeAudit.violations.push({
                    kind: "out_of_scope",
                    path: change.path,
                    detail: `Worker ${change.kind} '${change.path}' outside the task's allowed paths.`,
                  });
                }
              }
              scopeAudit.changedFiles = changes;
              scopeAudit.ok = scopeAudit.violations.length === 0;
            }
            const policyBlockers: Array<{ path: string; detail: string }> = [];
            if (scopeAudit.ok) {
              const changedRelPaths = scopeAudit.changedFiles.filter((c) => c.kind !== "deleted").map((c) => c.path);
              policyBlockers.push(...policyProblems(wt.workDir, changedRelPaths, { label: task.id, tasks: [task], baseRef: wt.baseSha }));
            }
            if (!scopeAudit.ok || policyBlockers.length > 0) {
              unmerged.delete(wt);
              const allViolations = [
                ...scopeAudit.violations.map((v) => ({ path: v.path, detail: v.detail })),
                ...policyBlockers,
              ];
              const scopeDetail = allViolations.map((v) => v.detail).join("; ");
              const scopeProblemCode = scopeProblem(scopeAudit.violations); // The comment policy and the size limit are checks
              const scopeMsg = `Diff-scope/policy violation on task ${task.id} (blocked before merge): ${scopeDetail}`;
              options.onEvent?.(`[SCOPE-GUARD] ${scopeMsg}`);
              reloaded.context.issues = reloaded.context.issues ?? [];
              reloaded.context.issues.push({
                id: `SCOPE-${task.id}`,
                axis: "standards",
                severity: "blocking",
                description: scopeMsg,
                evidence: allViolations.map((v) => v.path).join(", "),
                status: "open",
              });
              persistContext(rootDir, reloaded.context, contextPath);
              appendAudit(
                rootDir,
                reloaded.context.artifacts?.audit_trail_path,
                "implementation",
                `factory:scope-guard:${task.id}`,
                `sdd-factory:wave-${action.waveIndex}-scope`,
                "FAIL",
                scopeMsg,
              );
              timeline.push({
                timestamp: new Date().toISOString(),
                step,
                action: `WAVE_${action.waveIndex}_TASK`,
                role: "implementer",
                model,
                taskId: task.id,
                worktree: wt.isolated ? wt.branchName : "shared",
                verdict: "FAIL",
                problem: { code: scopeProblemCode, stage: "implementation" },
                durationMs: res.durationMs,
                usage: res.usage,
                summary: scopeMsg,
              });
              saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
              return {
                runId,
                status: "BLOCKED",
                problem: { code: scopeProblemCode, stage: "implementation" },
                driver: implDriverId,
                blockedReason: scopeMsg,
                reconciliation: reconciliationSummary,
                fixCyclesUsed,
                stepsExecuted: step,
                totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
                pullRequest: activePr ?? undefined,
                timeline,
              };
            }
          }

          // Merge isolated worktree sequentially into parent branch
          const merged: ReturnType<typeof mergeTaskWorktree> = managed
            ? { merged: true, commitSha }
            : mergeTaskWorktree(rootDir, wt, { expectedTreeSha: treeSha });
          unmerged.delete(wt);
          if (merged.emptyDiff && (verifyDisk || Boolean(options.coordinatorManaged) || implDriverId !== "mock")) {
            const problem = { code: "no-change", stage: "implementation" } as const;
            const reason = `The implementer changed no files. It said: ${res.summary}`;
            timeline.push({
              timestamp: new Date().toISOString(), step, action: `WAVE_${action.waveIndex}_TASK`,
              role: "implementer", model, taskId: task.id, worktree: wt.isolated ? wt.branchName : "shared",
              verdict: "FAIL", problem, durationMs: res.durationMs, usage: res.usage, summary: reason,
            });
            persistContext(rootDir, reloaded.context, contextPath);
            saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
            return {
              runId, status: "BLOCKED", problem, driver: implDriverId, blockedReason: reason,
              reconciliation: reconciliationSummary, fixCyclesUsed, stepsExecuted: step,
              totalUsage: sumTokenUsages(timeline.map((t) => t.usage)), pullRequest: activePr ?? undefined, timeline,
            };
          }
          if (contextBoardEnabled) {
            const filesList = (task.output_paths ?? []).slice(0, 3).join(", ");
            const bodyText = `Wave ${action.waveIndex} ${task.id} (${task.title})${filesList ? ` [${filesList}]` : ""}: ${res.summary}`
              .replace(/\s+/g, " ")
              .slice(0, 295);
            postBoardGist(rootDir, boardScope, {
              type: "PATCH_SUMMARY",
              anchor: task.output_paths?.[0] ?? task.id,
              body: bodyText,
              evidence: merged.commitSha
                ? `merged@${merged.commitSha}`
                : `wave-${action.waveIndex}-task-${task.id}-pass`,
              author: `implementer:${task.id}`,
              runId,
            });
          }
          if (!reviewEveryPhase) {
            const targetTask = reloaded.context.tasks.find((t) => t.id === task.id);
            if (targetTask) {
              targetTask.status = "done";
              targetTask.spec_slice_sha = computeTaskSpecSliceSha(reloaded, targetTask);
              targetTask.invalidated_reason = null;
            }
          }

          timeline.push({
            timestamp: new Date().toISOString(),
            step,
            action: `WAVE_${action.waveIndex}_TASK`,
            role: "implementer",
            model,
            taskId: task.id,
            worktree: wt.isolated ? `${wt.branchName}${merged.commitSha ? `@${merged.commitSha}` : ""}` : "shared",
            verdict: "PASS",
            durationMs: res.durationMs,
            usage: res.usage,
            summary: res.summary,
          });
          appendAudit(
            rootDir,
            reloaded.context.artifacts?.audit_trail_path,
            "implementation",
            `factory:implementer:${task.id}`,
            `sdd-factory:wave-${action.waveIndex}`,
            "PASS",
            res.summary,
          );
        }

        const fixChange = updateFixRecord(reloaded);
        if (fixChange && fixChange.files.length + fixChange.deleted.length === 0) {
          for (const t of reloaded.context.tasks) t.status = "ready";
          persistContext(rootDir, reloaded.context, contextPath);
          saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
          return {
            runId,
            status: "BLOCKED",
            problem: { code: "no-change", stage: "implementation" },
            driver: implDriverId,
            blockedReason: `The implementer changed no files. It said: ${results[0].res.summary}`,
            reconciliation: reconciliationSummary,
            fixCyclesUsed,
            stepsExecuted: step,
            totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
            pullRequest: activePr ?? undefined,
            timeline,
          };
        }
        if (reloaded.context.initiative.needs_person) {
          options.onEvent?.(`[FIX] This change is ${reloaded.context.initiative.needs_person}. A person has to approve the merge.`);
        }

        // Optional per-wave independent read-only review (under --review-phases) with bounded per-wave fix loop
        if (reviewEveryPhase) {
          const { driver: waveRevDriver, driverId: waveRevDriverId } = getDriverForRole("stage_reviewer");
          const waveRevModel = roleModel(reloaded, "stage_reviewer", waveRevDriverId);
          const waveKey = `wave_${action.waveIndex}`;
          let waveFixCycles = 0;
          let waveClean = false;
          let prevWaveDefectSig: string | null = null;
          let prevWaveDiffSha: string | null = null;
          let lastWaveFixSummary = "";
          let lastWaveBlocking: Array<{ id: string; description: string; evidence: string }> = [];

          while (!waveClean) {
            const waveRevBudgetHalt = checkRunBudget(`WAVE_${action.waveIndex}_REVIEW`, reloaded);
            if (waveRevBudgetHalt) return waveRevBudgetHalt;
            const liveBatchTasks = batch.map((t) => reloaded.context.tasks.find((x) => x.id === t.id) ?? t);
            const waveReviewedFiles = [...new Set(liveBatchTasks.flatMap((t) => t.output_paths ?? []))];
            const waveLenses = resolveSpecialistLenses(waveReviewedFiles, reloaded);
            const waveTaskIds = batch.map((t) => t.id).join(", ");
            reloaded.context.phase_reviews = reloaded.context.phase_reviews ?? {};

            let waveBlocking: NonNullable<WorkerResult["issues"]> = [];
            let waveRevRes: Awaited<ReturnType<typeof waveRevDriver.dispatch>> | null = null;
            let skippedReviewForTestFailure = false;

            // Slice B: $0.00 mechanical test_runner pre-gate before paid per-wave LLM review/re-review
            if (runsTestGate) {
              const waveTestRes = await withRecordsKept(() => runTestCommand("test_runner", {
                stage: "implementation",
                contained,
                timeoutMs: Math.min(workerTimeoutMs, 180_000),
                affected: affectedSince(rootDir, beforeWave), // Only a quick look: all tests run before the final reviews
                maxConcurrency: testConcurrency(),
              }));
              if (waveTestRes.ran) {
                const ranAt = new Date().toISOString();
                reloaded.context.checks = reloaded.context.checks ?? {};
                if (waveTestRes.missingBinary) {
                  reloaded.context.checks.test_runner = {
                    status: "fail",
                    ran_at: ranAt,
                    failures: [`Missing test_runner binary for command '${waveTestRes.command}' (exit ${waveTestRes.exitCode})`],
                  };
                  persistContext(rootDir, reloaded.context, contextPath);
                  timeline.push({
                    timestamp: ranAt,
                    step,
                    action: `WAVE_${action.waveIndex}_TEST_GATE`,
                    role: "gatekeeper:test_runner",
                    model: "deterministic",
                    verdict: "FAIL",
                    problem: { code: "environment", stage: "implementation" },
                    durationMs: waveTestRes.durationMs,
                    summary: `Missing test_runner binary: ${waveTestRes.command}`,
                  });
                  saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
                  return {
                    runId,
                    status: "ENVIRONMENT_FAILURE",
                    problem: { code: "environment", stage: "implementation" },
                    driver: driverId,
                    blockedReason: `Configured .sdd/tools.yaml test_runner binary not found for '${waveTestRes.command}' (exit ${waveTestRes.exitCode}).`,
                    reconciliation: reconciliationSummary,
                    fixCyclesUsed,
                    stepsExecuted: step,
                    totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
                    pullRequest: activePr ?? undefined,
                    timeline,
                  };
                }
                if (!waveTestRes.ok) {
                  skippedReviewForTestFailure = true;
                  const failDetail = `Command '${waveTestRes.command}' failed (exit ${waveTestRes.exitCode}): ${waveTestRes.outputTail.slice(0, 600)}`;
                  reloaded.context.checks.test_runner = {
                    status: "fail",
                    ran_at: ranAt,
                    failures: [failDetail],
                  };
                  waveBlocking = [
                    {
                      id: `GATE-WAVE-TEST-${action.waveIndex}-${waveFixCycles + 1}`,
                      axis: "standards",
                      severity: "blocking",
                      description: `Mechanical test_runner pre-wave gate failed (exit ${waveTestRes.exitCode}): ${waveTestRes.command}`,
                      evidence: waveTestRes.outputTail.slice(0, 500) || `command='${waveTestRes.command}' exit=${waveTestRes.exitCode}`,
                      status: "open",
                    },
                  ];
                  timeline.push({
                    timestamp: ranAt,
                    step,
                    action: `WAVE_${action.waveIndex}_TEST_GATE`,
                    role: "gatekeeper:test_runner",
                    model: "deterministic",
                    verdict: "FAIL",
                    problem: { code: "tests-failed", stage: "implementation" },
                    durationMs: waveTestRes.durationMs,
                    summary: failDetail.slice(0, 300),
                  });
                  appendAudit(
                    rootDir,
                    reloaded.context.artifacts?.audit_trail_path,
                    "implementation",
                    "gatekeeper:test_runner",
                    `sdd-factory:wave-${action.waveIndex}-test-gate`,
                    "FAIL",
                    failDetail.slice(0, 200),
                  );
                  options.onEvent?.(
                    `[WAVE-TEST-GATE] Wave ${action.waveIndex} test_runner FAILED (exit ${waveTestRes.exitCode}) — skipping paid wave LLM reviewer ($0.00) and routing to WAVE_FIX.`,
                  );
                } else {
                  reloaded.context.checks.test_runner = {
                    status: "pass",
                    ran_at: ranAt,
                    failures: [],
                  };
                  timeline.push({
                    timestamp: ranAt,
                    step,
                    action: `WAVE_${action.waveIndex}_TEST_GATE`,
                    role: "gatekeeper:test_runner",
                    model: "deterministic",
                    verdict: "PASS",
                    durationMs: waveTestRes.durationMs,
                    summary: `Passed '${waveTestRes.command}' in ${waveTestRes.durationMs}ms`,
                  });
                }
              }
            }

            if (!skippedReviewForTestFailure) {
              const isWaveReReview = waveFixCycles > 0 && lastWaveBlocking.length > 0;
              const waveReviewObjective = isWaveReReview
                ? `CONVERGENT RE-REVIEW (Cycle ${waveFixCycles + 1}) of Wave ${action.waveIndex} tasks [${waveTaskIds}]. Verify ONLY that the previously raised blocking findings are resolved and caused no direct regressions — do NOT introduce new wishlist or net-new scope findings. ${INPUTS_THAT_COUNT} Previously raised blocking findings:\n${lastWaveBlocking.map((b) => `- [${b.id}] ${b.description}${b.evidence ? ` (${b.evidence})` : ""}`).join("\n")}${draftRungPolicyNote}${budgetWrapUpSuffix}`
                : `Independently audit Wave ${action.waveIndex} tasks [${waveTaskIds}] for seam integrity, SQL/data-model hygiene, PII safety, and spec fidelity before Wave ${action.waveIndex + 1} begins. Perform an EXHAUSTIVE single-pass audit and report EVERY blocking defect in one complete list so the fix cycle converges cleanly. ${INPUTS_THAT_COUNT}${waveLenses.reviewObjectiveAddendum}${draftRungPolicyNote}${budgetWrapUpSuffix}`;

              options.onEvent?.(
                `[START] step ${step} WAVE_${action.waveIndex}_REVIEW via stage_reviewer/${waveRevModel.model} (driver=${waveRevDriverId})...`,
              );
              const waveRevBefore = enforceDiffScope ? captureWorkspaceMutationSnapshot(rootDir) : null;
              waveRevRes = await waveRevDriver.dispatch({
                runId,
                role: "stage_reviewer",
                stage: `phase_review:${waveKey}`,
                model: waveRevModel.model,
                effort: waveRevModel.effort,
                cwd: rootDir,
                workerPreamblePath: preamble,
                pointers: [
                  ".sdd/constitution.md",
                  contextPath,
                  ...waveLenses.checklistPointers,
                  ...waveReviewedFiles,
                ],
                objective: waveReviewObjective,
                timeoutMs: workerTimeoutMs,
                accessMode: "readonly",
                expectStructuredVerdict: true,
              });
              const waveRevGuard = enforceReadonlyOrVerifyGuard(
                `wave_review:${waveKey}`,
                `stage_reviewer[${waveRevDriverId}]`,
                "readonly",
                waveRevBefore,
                reloaded,
                "implementation",
              );
              if (waveRevGuard) return waveRevGuard;
              waveBlocking = (waveRevRes.issues ?? []).filter((i) => i.severity === "blocking");

              if (!waveRevRes.ok && (waveRevRes.failureKind === "environment" || waveRevRes.failureKind === "timeout" || waveBlocking.length === 0)) {
                timeline.push({
                  timestamp: new Date().toISOString(),
                  step,
                  action: `WAVE_${action.waveIndex}_REVIEW`,
                  role: `stage_reviewer[${waveRevDriverId}]`,
                  model: waveRevModel.model,
                  verdict: "FAIL",
                  problem: { code: agentProblem(waveRevRes), stage: "implementation" },
                  durationMs: waveRevRes.durationMs,
                  usage: waveRevRes.usage,
                  timeoutKind: waveRevRes.timeoutKind,
                  lastActivityAgoMs: waveRevRes.lastActivityAgoMs,
                  summary: waveRevRes.error ?? waveRevRes.summary,
                });
                persistContext(rootDir, reloaded.context, contextPath);
                saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
                const isEnv = waveRevRes.failureKind === "environment" || waveRevRes.failureKind === "timeout";
                return {
                  runId,
                  status: isEnv ? "ENVIRONMENT_FAILURE" : "BLOCKED",
                  problem: { code: agentProblem(waveRevRes), stage: "implementation" },
                  driver: waveRevDriverId,
                  blockedReason: `[${waveRevRes.failureKind ?? "invalid_review"}] Wave ${action.waveIndex} reviewer (${waveRevDriverId}) failed without actionable blocking issues: ${waveRevRes.error ?? waveRevRes.summary}`,
                  reconciliation: reconciliationSummary,
                  fixCyclesUsed,
                  stepsExecuted: step,
                  totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
                  timeline,
                };
              }

              if (waveRevRes.ok && waveBlocking.length === 0) {
                reloaded.context.phase_reviews[waveKey] = {
                  status: "pass",
                  reviewer_driver: waveRevDriverId,
                  reviewer_model: waveRevModel.model,
                  reviewed_at: new Date().toISOString(),
                  artifact_sha: computeStageArtifactSha(rootDir, reloaded, waveKey, waveReviewedFiles),
                  reviewed_files: waveReviewedFiles,
                  notes: waveRevRes.summary.slice(0, 300),
                };
                // Prune resolved rejected_approaches for this wave and archive resolved issues so context stays compact
                if (reloaded.context.rejected_approaches?.length) {
                  reloaded.context.rejected_approaches = reloaded.context.rejected_approaches.filter(
                    (r) => r.scope !== waveKey,
                  );
                }
                maybeArchiveResolvedIssues(reloaded);
                lastWaveBlocking = [];
                timeline.push({
                  timestamp: new Date().toISOString(),
                  step,
                  action: `WAVE_${action.waveIndex}_REVIEW`,
                  role: `stage_reviewer[${waveRevDriverId}]`,
                  model: waveRevModel.model,
                  verdict: "PASS",
                  durationMs: waveRevRes.durationMs,
                  usage: waveRevRes.usage,
                  summary: waveRevRes.summary,
                });
                if (activePr) {
                  activePr = vcs.postComment({
                    rootDir,
                    pr: activePr,
                    actionId: makeActionId([
                      "vcs-wave-review-pass",
                      reloaded.context.initiative.id,
                      waveKey,
                      reloaded.context.phase_reviews[waveKey].artifact_sha,
                    ]),
                    comment: {
                      author: `stage_reviewer[${waveRevDriverId}]`,
                      role: "stage_reviewer",
                      stage: `wave_${action.waveIndex}_review`,
                      verdict: "PASS",
                      body: waveRevRes.summary,
                    },
                  });
                }
                waveClean = true;
                for (const t of batch) {
                  const targetTask = reloaded.context.tasks.find((x) => x.id === t.id);
                  if (targetTask) {
                    targetTask.status = "done";
                    targetTask.spec_slice_sha = computeTaskSpecSliceSha(reloaded, targetTask);
                    targetTask.invalidated_reason = null;
                  }
                }
                break;
              }
            }

            lastWaveBlocking = waveBlocking.map((b) => ({
              id: b.id,
              description: b.description,
              evidence: b.evidence,
            }));

            // Record rejected approach if a prior wave fix failed to clear review/test gate
            if (waveFixCycles > 0 && lastWaveFixSummary) {
              const rejectionReason = (waveBlocking.map((b) => b.description).join("; ") || waveRevRes?.summary || "wave gate failed").slice(0, 220);
              reloaded.context.rejected_approaches = reloaded.context.rejected_approaches ?? [];
              reloaded.context.rejected_approaches.push({
                scope: waveKey,
                cycle: waveFixCycles,
                approach: lastWaveFixSummary.slice(0, 220),
                rejection_reason: rejectionReason,
                recorded_at: new Date().toISOString(),
              });
              try {
                recordIncident(rootDir, {
                  runId,
                  initiativeId: reloaded.context.initiative.id,
                  kind: "rejected_approach",
                  failureClass: `rejected_approach:${waveKey}`,
                  problem: { code: skippedReviewForTestFailure ? "tests-failed" : "review-blocked", stage: "implementation" },
                  layer: "Loop",
                  subsystem: "dead-end prevention",
                  sample: rejectionReason,
                });
              } catch {
                // Non-blocking audit append
              }
            }

            // Record blocking issues and check stall / fix-cycle budget
            // `found_in` marks what a reviewer said about code, for the builders of later waves
            const recorded = skippedReviewForTestFailure ? waveBlocking : waveBlocking.map((b) => ({ ...b, found_in: waveKey }));
            reloaded.context.issues = [...(reloaded.context.issues ?? []), ...recorded];
            reloaded.context.phase_reviews[waveKey] = {
              status: "fail",
              reviewer_driver: skippedReviewForTestFailure ? "gatekeeper:test_runner" : waveRevDriverId,
              reviewer_model: skippedReviewForTestFailure ? "deterministic" : waveRevModel.model,
              reviewed_at: new Date().toISOString(),
              notes: waveRevRes?.error ?? waveBlocking.map((b) => b.description).join("; ") ?? waveRevRes?.summary ?? "wave check failed",
            };
            if (!skippedReviewForTestFailure && waveRevRes) {
              timeline.push({
                timestamp: new Date().toISOString(),
                step,
                action: `WAVE_${action.waveIndex}_REVIEW`,
                role: `stage_reviewer[${waveRevDriverId}]`,
                model: waveRevModel.model,
                verdict: "FAIL",
                problem: { code: agentProblem(waveRevRes), stage: "implementation" },
                durationMs: waveRevRes.durationMs,
                usage: waveRevRes.usage,
                summary: waveRevRes.error ?? waveRevRes.summary,
              });
              if (activePr) {
                activePr = vcs.postComment({
                  rootDir,
                  pr: activePr,
                  comment: {
                    author: `stage_reviewer[${waveRevDriverId}]`,
                    role: "stage_reviewer",
                    stage: `wave_${action.waveIndex}_review`,
                    verdict: "FAIL",
                    body: waveRevRes.error ?? waveRevRes.summary,
                    issues: waveBlocking.map((b) => ({
                      id: b.id,
                      severity: b.severity,
                      description: b.description,
                      evidence: b.evidence,
                    })),
                  },
                });
              }
            }

            const curWaveSig = computeDefectSignature(waveBlocking);
            const curWaveDiff = computeWorkingTreeDiffSha(rootDir);
            if (
              enableStallDetection &&
              waveFixCycles > 0 &&
              prevWaveDefectSig === curWaveSig &&
              prevWaveDiffSha === curWaveDiff
            ) {
              persistContext(rootDir, reloaded.context, contextPath);
              saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
              return {
                runId,
                status: "STALLED",
                problem: { code: "stalled", stage: "implementation" },
                driver: waveRevDriverId,
                blockedReason: `Wave ${action.waveIndex} stalled after fix cycle ${waveFixCycles}: identical blocking findings and zero diff change.`,
                reconciliation: reconciliationSummary,
                fixCyclesUsed,
                stepsExecuted: step,
                totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
                timeline,
              };
            }
            prevWaveDefectSig = curWaveSig;
            prevWaveDiffSha = curWaveDiff;

            if (waveFixCycles >= maxFixCycles) {
              persistContext(rootDir, reloaded.context, contextPath);
              saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
              return {
                runId,
                status: "BLOCKED",
                problem: { code: "repair-gave-up", stage: "implementation" },
                driver: waveRevDriverId,
                blockedReason: `Wave ${action.waveIndex} review (${waveRevDriverId}) failed and exhausted max_fix_cycles (${waveFixCycles}/${maxFixCycles}): ${waveBlocking.map((b) => b.description).join("; ").slice(0, 400)}.${anotherRound(["stage_reviewer"], "implementer")}`,
                reconciliation: reconciliationSummary,
                fixCyclesUsed,
                stepsExecuted: step,
                totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
                timeline,
              };
            }

            waveFixCycles++;
            fixCyclesUsed++;
            persistContext(rootDir, reloaded.context, contextPath);
            options.onEvent?.(
              `[START] step ${step} WAVE_${action.waveIndex}_FIX (cycle ${waveFixCycles}/${maxFixCycles}) via implementer/${model} (driver=${implDriverId})...`,
            );
            const waveRejected = (reloaded.context.rejected_approaches ?? [])
              .filter((r) => r.scope === waveKey)
              .map(({ cycle, approach, rejection_reason }) => ({ cycle, approach, rejection_reason }));
            // Shared-root-cause escape hatch: union reviewer-cited evidence paths into WAVE_FIX outputPaths
            // (excluding immutable governance files) so cross-task fixes do not hit an output_paths catch-22.
            const immutableGov = new Set([".sdd/config.yaml", ".sdd/constitution.md", ".sdd/truth-map.md"]);
            const citedFiles = extractTargetAndPreservedScope(
              reloaded,
              waveBlocking.map((b) => ({ evidence: b.evidence, description: b.description })),
            ).targetFiles.filter((f) => !immutableGov.has(f) && !(managed && f.startsWith(".sdd/")));
            const extraCrossTaskFiles = citedFiles.filter((f) => !waveReviewedFiles.includes(f));
            const expandedOutPaths = [...new Set([...waveReviewedFiles, ...extraCrossTaskFiles])];
            if (extraCrossTaskFiles.length > 0) {
              const expansionMsg = `Expanded ${waveKey} fix output_paths with reviewer-cited shared-root-cause file(s): ${extraCrossTaskFiles.join(", ")}`;
              options.onEvent?.(`[WAVE-FIX] ${expansionMsg}`);
              appendAudit(
                rootDir,
                reloaded.context.artifacts?.audit_trail_path,
                "implementation",
                `factory:wave-fix:${waveKey}`,
                "sdd-factory:wave-fix-scope-escape",
                "PASS",
                expansionMsg,
              );
            }
            const waveFixBudgetHalt = checkRunBudget(`WAVE_${action.waveIndex}_FIX`, reloaded);
            if (waveFixBudgetHalt) return waveFixBudgetHalt;
            const waveFixBefore = enforceDiffScope && !managed ? captureWorkspaceMutationSnapshot(rootDir) : null;
            const waveFixBrief: WorkerBrief = {
              runId,
              role: "implementer",
              stage: `wave_fix:${waveKey}`,
              model,
              effort,
              cwd: rootDir,
              workerPreamblePath: preamble,
              pointers: [contextPath, ...expandedOutPaths],
              outputPaths: expandedOutPaths,
              objective: `Repair the ${waveBlocking.length} blocking finding(s) below in Wave ${action.waveIndex} and verify that all tests pass. ${SETTLE_COMPLETELY} ${REPAIR_IT_ELSEWHERE}${extraCrossTaskFiles.length > 0 ? ` Cross-task shared-root-cause escape hatch enabled for reviewer-cited file(s): ${extraCrossTaskFiles.join(", ")}.` : ""}\n${waveBlocking.map((b, i) => `${i + 1}. [${b.id}] ${b.description}${b.evidence ? ` (evidence: ${b.evidence})` : ""}`).join("\n")}${budgetWrapUpSuffix}`,
              timeoutMs: workerTimeoutMs,
              accessMode: "edit",
              rejectedApproaches: waveRejected.length > 0 ? waveRejected : undefined,
            };
            const waveFixEdit = managed && await runManagedRepair({
              taskId: `wave-${action.waveIndex}-fix`,
              stage: `wave_fix:${waveKey}`,
              at: "implementation",
              action: `WAVE_${action.waveIndex}_FIX(${waveFixCycles}/${maxFixCycles})`,
              driver: implDriver,
              brief: waveFixBrief,
              outputPaths: liveBatchTasks.every((t) => t.output_paths?.length) ? expandedOutPaths : [],
              tasks: liveBatchTasks,
              reason: waveBlocking.map((b) => b.description).join("; "),
            });
            if (waveFixEdit?.halt) return waveFixEdit.halt;
            const fixRes = waveFixEdit ? waveFixEdit.res : await implDriver.dispatch(waveFixBrief);
            lastWaveFixSummary = fixRes.summary;
            timeline.push({
              timestamp: new Date().toISOString(),
              step,
              action: `WAVE_${action.waveIndex}_FIX(${waveFixCycles}/${maxFixCycles})`,
              role: "implementer",
              model,
              verdict: fixRes.ok ? "PASS" : "FAIL",
              problem: fixRes.ok ? undefined : { code: agentProblem(fixRes), stage: "implementation" },
              durationMs: fixRes.durationMs,
              usage: fixRes.usage,
              summary: fixRes.summary,
            });
            if (enforceDiffScope && waveFixBefore) {
              const waveFixAudit = auditWorktreeDiffScope(rootDir, expandedOutPaths, {
                beforeSnapshot: waveFixBefore,
              });
              if (!waveFixAudit.ok) {
                const detail = waveFixAudit.violations.map((v) => v.detail).join("; ");
                const scopeMsg = `Diff-scope violation during WAVE_${action.waveIndex}_FIX: ${detail}`;
                options.onEvent?.(`[SCOPE-GUARD] ${scopeMsg}`);
                reloaded.context.issues = reloaded.context.issues ?? [];
                reloaded.context.issues.push({
                  id: `SCOPE-WAVE-${action.waveIndex}-FIX-${waveFixCycles}`,
                  axis: "standards",
                  severity: "blocking",
                  description: scopeMsg,
                  evidence: waveFixAudit.violations.map((v) => v.path).join(", "),
                  status: "open",
                });
                persistContext(rootDir, reloaded.context, contextPath);
                appendAudit(
                  rootDir,
                  reloaded.context.artifacts?.audit_trail_path,
                  "implementation",
                  `factory:scope-guard:wave-fix:${waveKey}`,
                  `sdd-factory:wave-${action.waveIndex}-fix-scope`,
                  "FAIL",
                  scopeMsg,
                );
                saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
                return {
                  runId,
                  status: "BLOCKED",
                  problem: { code: scopeProblem(waveFixAudit.violations), stage: "implementation" },
                  driver: implDriverId,
                  blockedReason: scopeMsg,
                  reconciliation: reconciliationSummary,
                  fixCyclesUsed,
                  stepsExecuted: step,
                  totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
                  pullRequest: activePr ?? undefined,
                  timeline,
                };
              }
            }
            if (!fixRes.ok) {
              persistContext(rootDir, reloaded.context, contextPath);
              saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
              const isEnvFix = fixRes.failureKind === "environment" || fixRes.failureKind === "timeout";
              return {
                runId,
                status: isEnvFix ? "ENVIRONMENT_FAILURE" : "BLOCKED",
                problem: { code: agentProblem(fixRes), stage: "implementation" },
                driver: implDriverId,
                blockedReason: `Wave ${action.waveIndex} fix worker failed: ${fixRes.error ?? fixRes.summary}`,
                reconciliation: reconciliationSummary,
                fixCyclesUsed,
                stepsExecuted: step,
                totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
                timeline,
              };
            }
            const afterWaveFix = loadProject(rootDir, loadOpts);
            for (const iss of afterWaveFix.context.issues ?? []) {
              if (iss.severity === "blocking" && iss.status === "open") {
                iss.status = "fixed";
              }
            }
            persistContext(rootDir, afterWaveFix.context, contextPath);
            if (managed?.onSettledBlockingFindings && waveRevRes) {
              const findings = reviewFindings(waveRevRes, [], waveReviewedFiles);
              if (findings.length) managed.onSettledBlockingFindings(findings);
            }
            reloaded.context = afterWaveFix.context;
            if (activePr) {
              vcs.commitStage({
                rootDir,
                pr: activePr,
                stage: `wave-${action.waveIndex}-fix-${waveFixCycles}`,
                message: `implementer addressed wave ${action.waveIndex} review findings (cycle ${waveFixCycles})`,
              });
            }
          }
        }

        // Check if all tasks are now done -> run Stage 4 code gatekeeper
        const allDone = reloaded.context.tasks.every((t) => t.status === "done");
        if (allDone && enforceGates) {
          const codeCheck = runStageCheck(reloaded, "code");
          if (!codeCheck.ok) {
            persistContext(rootDir, reloaded.context, contextPath);
            return {
              runId,
              status: "BLOCKED",
              problem: { code: "check-failed", stage: "implementation" },
              driver: driverId,
              blockedReason: `Stage 'code' gatekeeper failed: ${codeCheck.failures.join("; ")}`,
              fixCyclesUsed,
              stepsExecuted: step,
              timeline,
            };
          }
        } else if (allDone) {
          reloaded.context.checks.code = { status: "pass", ran_at: new Date().toISOString(), failures: [] };
        }

        persistContext(rootDir, reloaded.context, contextPath);
        maybeCompileProjections(`wave_${action.waveIndex}`);
        if (activePr) {
          vcs.commitStage({
            rootDir,
            pr: activePr,
            stage: `wave-${action.waveIndex}`,
            message: `completed wave ${action.waveIndex} tasks [${batch.map((t) => t.id).join(", ")}]`,
          });
        }
        maybeRefreshGraph(`wave_${action.waveIndex}`);
      } finally {
        for (const wt of worktrees) {
          if (unmerged.has(wt)) options.onEvent?.(`[ISOLATION] Preserved unmerged task ${wt.taskId} in ${wt.workDir}.`);
          else cleanupTaskWorktree(rootDir, wt);
        }
      }
      continue;
    }

    // --- Execute RUN_TWO_AXIS_REVIEW (Mechanical test_runner pre-gate + Parallel Standards || Spec Fidelity + Triggered adversarial_critic) ---
    if (action.kind === "RUN_TWO_AXIS_REVIEW") {
      // IMP-005: Mechanical `.sdd/tools.yaml#capabilities.test_runner` pre-review gate ($0.00 LLM cost on broken merges/fixes)
      let testsPassed = !runsTestGate;
      if (runsTestGate) {
        const repaired = affectedSince(rootDir, beforeStage5Fix);
        const runTests = (affected?: AffectedRun, allowCache = false) => withRecordsKept(() => runTestCommand("test_runner", {
          stage: "validation",
          contained,
          timeoutMs: selfRunRoot ? FULL_CHECK_TIMEOUT_MS : Math.min(workerTimeoutMs, 180_000),
          affected,
          maxConcurrency: testConcurrency(),
          resumeCheckpoint: allowCache,
          noCache: !allowCache,
        }));
        // After a repair, first run affected tests with checkpoint for 2s fail-fast.
        // Before accepting any repaired tree into reviews or gate 5, ALWAYS force an uncached full run so glob-based regression tests cannot be skipped!
        const quickRes = repaired?.changedFiles.length ? await runTests(repaired, true) : null;
        const testGateRes = quickRes && !quickRes.ok ? quickRes : await runTests(undefined, false);
        beforeStage5Fix = null;
        testsPassed = testGateRes.ran && testGateRes.ok;
        if (testGateRes.ran) {
          const reloadedPre = loadProject(rootDir, loadOpts);
          reloadedPre.context.checks = reloadedPre.context.checks ?? {};
          const ranAt = new Date().toISOString();

          if (testGateRes.missingBinary) {
            reloadedPre.context.checks.test_runner = {
              status: "fail",
              ran_at: ranAt,
              failures: [`Missing test_runner binary for command '${testGateRes.command}' (exit ${testGateRes.exitCode})`],
            };
            persistContext(rootDir, reloadedPre.context, contextPath);
            timeline.push({
              timestamp: ranAt,
              step,
              action: `TEST_RUNNER_GATE(cycle=${action.cycle})`,
              role: "gatekeeper:test_runner",
              model: "deterministic",
              verdict: "FAIL",
              problem: { code: "environment", stage: "validation" },
              durationMs: testGateRes.durationMs,
              summary: `Missing test_runner binary: ${testGateRes.command}`,
            });
            saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
            return {
              runId,
              status: "ENVIRONMENT_FAILURE",
              problem: { code: "environment", stage: "validation" },
              driver: driverId,
              blockedReason: `Configured .sdd/tools.yaml test_runner binary not found for '${testGateRes.command}' (exit ${testGateRes.exitCode}).`,
              reconciliation: reconciliationSummary,
              fixCyclesUsed,
              stepsExecuted: step,
              totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
              pullRequest: activePr ?? undefined,
              timeline,
            };
          }

          if (!testGateRes.ok) {
            const failDetail = `Command '${testGateRes.command}' failed (exit ${testGateRes.exitCode}): ${testGateRes.outputTail.slice(0, 600)}`;
            reloadedPre.context.checks.test_runner = {
              status: "fail",
              ran_at: ranAt,
              failures: [failDetail],
            };
            // Explicit Skeptic refinement: transition stage to validation/in_progress so planNextFactoryAction routes to RUN_FIX_CYCLE
            reloadedPre.context.stage.current = "validation";
            reloadedPre.context.stage.status = "in_progress";
            reloadedPre.context.issues = reloadedPre.context.issues ?? [];
            reloadedPre.context.issues.push({
              id: `GATE-TEST-${action.cycle}`,
              axis: "standards",
              severity: "blocking",
              description: `Mechanical test_runner pre-review gate failed (exit ${testGateRes.exitCode}): ${testGateRes.command}`,
              evidence: testGateRes.outputTail.slice(0, 500) || `command='${testGateRes.command}' exit=${testGateRes.exitCode}`,
              status: "open",
            });
            persistContext(rootDir, reloadedPre.context, contextPath);
            timeline.push({
              timestamp: ranAt,
              step,
              action: `TEST_RUNNER_GATE(cycle=${action.cycle})`,
              role: "gatekeeper:test_runner",
              model: "deterministic",
              verdict: "FAIL",
              problem: { code: "tests-failed", stage: "validation" },
              durationMs: testGateRes.durationMs,
              summary: failDetail.slice(0, 300),
            });
            appendAudit(
              rootDir,
              reloadedPre.context.artifacts?.audit_trail_path,
              "validation",
              "gatekeeper:test_runner",
              `sdd-factory:test-gate-cycle-${action.cycle}`,
              "FAIL",
              failDetail.slice(0, 200),
            );
            options.onEvent?.(
              `[TEST-GATE] Pre-review test_runner FAILED (exit ${testGateRes.exitCode}) — short-circuiting Stage 5 LLM reviewers ($0.00) and routing to RUN_FIX_CYCLE.`,
            );
            const openPre = reloadedPre.context.issues.filter((i) => i.severity === "blocking" && i.status === "open");
            const curSig = computeDefectSignature(
              openPre.map((b) => ({
                axis: String(b.axis ?? "standards"),
                severity: String(b.severity ?? "blocking"),
                description: String(b.description ?? ""),
                evidence: String(b.evidence ?? ""),
              })),
            );
            const curDiff = computeWorkingTreeDiffSha(rootDir);
            if (
              enableStallDetection &&
              stage5FixCyclesUsed > 0 &&
              prevStage5DefectSig === curSig &&
              prevStage5DiffSha === curDiff
            ) {
              saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
              return {
                runId,
                status: "STALLED",
                problem: { code: "stalled", stage: "validation" },
                driver: driverId,
                blockedReason: `Stage 5 test_runner gate stalled after fix cycle ${stage5FixCyclesUsed}: identical test failures and zero diff change.`,
                reconciliation: reconciliationSummary,
                fixCyclesUsed,
                stepsExecuted: step,
                totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
                pullRequest: activePr ?? undefined,
                timeline,
              };
            }
            prevStage5DefectSig = curSig;
            prevStage5DiffSha = curDiff;
            continue;
          }

          reloadedPre.context.checks.test_runner = {
            status: "pass",
            ran_at: ranAt,
            failures: [],
          };
          persistContext(rootDir, reloadedPre.context, contextPath);
          timeline.push({
            timestamp: ranAt,
            step,
            action: `TEST_RUNNER_GATE(cycle=${action.cycle})`,
            role: "gatekeeper:test_runner",
            model: "deterministic",
            verdict: "PASS",
            durationMs: testGateRes.durationMs,
            summary: `Passed '${testGateRes.command}' in ${testGateRes.durationMs}ms`,
          });
          appendAudit(
            rootDir,
            reloadedPre.context.artifacts?.audit_trail_path,
            "validation",
            "gatekeeper:test_runner",
            `sdd-factory:test-gate-cycle-${action.cycle}`,
            "PASS",
            `Passed '${testGateRes.command}' (${testGateRes.durationMs}ms)`,
          );
        } else {
          // Nothing failed, but nothing was checked either: `whyPersonMerges` reads this
          const reason = testGateRes.skippedReason!;
          const untested = loadProject(rootDir, loadOpts);
          untested.context.checks = { ...untested.context.checks, test_runner: { status: "not_run", ran_at: new Date().toISOString(), failures: [reason] } };
          persistContext(rootDir, untested.context, contextPath);
          appendAudit(rootDir, untested.context.artifacts?.audit_trail_path, "validation", "gatekeeper:test_runner", `sdd-factory:test-gate-cycle-${action.cycle}`, "SKIPPED", reason);
        }
      }

      // Slice B: $0.00 deterministic static review pre-gate (anti-slop, secrets, SQL/ETL/AI, test integrity,
      // comment policy, PR size budget, ODPS/ODCS) BEFORE paying for Stage 5 LLM reviewers + critic.
      let staticPreGatePassedDiffSha: string | null = null;
      if (!options.dryRun && enforceGates && verifyDisk) {
        const reloadedStatic = loadProject(rootDir, loadOpts);
        const staticRes = evaluateStaticReviewArtifacts(reloadedStatic);
        const ranAt = new Date().toISOString();
        if (staticRes.failures.length > 0) {
          reloadedStatic.context.stage.current = "validation";
          reloadedStatic.context.stage.status = "in_progress";
          reloadedStatic.context.issues = reloadedStatic.context.issues ?? [];
          for (let i = 0; i < staticRes.failures.length; i++) {
            reloadedStatic.context.issues.push({
              id: `GATE-STATIC-${action.cycle}-${i + 1}`,
              axis: "standards",
              severity: "blocking",
              description: staticRes.failures[i],
              evidence: "sdd check --stage review (pre-review static gate)",
              status: "open",
            });
          }
          persistContext(rootDir, reloadedStatic.context, contextPath);
          timeline.push({
            timestamp: ranAt,
            step,
            action: `STATIC_REVIEW_GATE(cycle=${action.cycle})`,
            role: "gatekeeper:static",
            model: "deterministic",
            verdict: "FAIL",
            problem: { code: "check-failed", stage: "validation" },
            durationMs: 0,
            summary: `${staticRes.failures.length} static violation(s): ${staticRes.failures[0].slice(0, 200)}`,
          });
          appendAudit(
            rootDir,
            reloadedStatic.context.artifacts?.audit_trail_path,
            "validation",
            "gatekeeper:static",
            `sdd-factory:static-gate-cycle-${action.cycle}`,
            "FAIL",
            staticRes.failures.slice(0, 3).join("; ").slice(0, 220),
          );
          options.onEvent?.(
            `[STATIC-GATE] Pre-review static gatekeeper found ${staticRes.failures.length} violation(s) — short-circuiting Stage 5 LLM reviewers ($0.00) and routing to RUN_FIX_CYCLE.`,
          );
          const openStatic = reloadedStatic.context.issues.filter(
            (i) => i.severity === "blocking" && i.status === "open",
          );
          const curSig = computeDefectSignature(
            openStatic.map((b) => ({
              axis: String(b.axis ?? "standards"),
              severity: String(b.severity ?? "blocking"),
              description: String(b.description ?? ""),
              evidence: String(b.evidence ?? ""),
            })),
          );
          const curDiff = computeWorkingTreeDiffSha(rootDir);
          if (
            enableStallDetection &&
            stage5FixCyclesUsed > 0 &&
            prevStage5DefectSig === curSig &&
            prevStage5DiffSha === curDiff
          ) {
            saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
            return {
              runId,
              status: "STALLED",
              problem: { code: "stalled", stage: "validation" },
              driver: driverId,
              blockedReason: `Stage 5 static review gate stalled after fix cycle ${stage5FixCyclesUsed}: identical violations and zero diff change.`,
              reconciliation: reconciliationSummary,
              fixCyclesUsed,
              stepsExecuted: step,
              totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
              pullRequest: activePr ?? undefined,
              timeline,
            };
          }
          prevStage5DefectSig = curSig;
          prevStage5DiffSha = curDiff;
          continue;
        }
        staticPreGatePassedDiffSha = computeWorkingTreeDiffSha(rootDir);
      }

      if (smallFix && testsPassed && managed?.skipPostMergeStageReviews && managed.preMergeReview && !options.dryRun && finishReviewedFix()) continue;

      const { driver: stdDriver, driverId: stdDriverId } = getDriverForRole("reviewer_standards");
      const { driver: specDriver, driverId: specDriverId } = getDriverForRole("reviewer_spec");
      const [stdModel, specModel] = [
        roleModel(project, "reviewer_standards", stdDriverId),
        roleModel(project, "reviewer_spec", specDriverId),
      ];
      const stage5ChangedFiles = [
        ...new Set((project.context.tasks ?? []).flatMap((t) => t.output_paths ?? [])),
      ];
      const stage5Lenses = resolveSpecialistLenses(stage5ChangedFiles, project);
      options.onEvent?.(
        `[START] step ${step} TWO_AXIS_REVIEW (cycle ${action.cycle}): reviewer_standards/${stdModel.model} (${stdDriverId}) || reviewer_spec/${specModel.model} (${specDriverId})...`,
      );

      const reviewedDiff = smallFix ? fixDiff(rootDir, project.context) : "";
      const [stdFixReview, specFixReview] = (["standards", "spec"] as const).map((axis) =>
        smallFix ? fixReviewTask(stage5ChangedFiles, reviewedDiff, lastFixReview, openNotes(project.context, axis)) : null,
      );
      const cycleGuidance =
        action.cycle === 1
          ? `Perform an EXHAUSTIVE single-pass audit across ALL src/, tests/, and scripts/ files and report EVERY blocking defect in one complete list (do not hold findings back for later cycles). ${INPUTS_THAT_COUNT}`
          : `Re-verify that all previously raised blocking findings are completely resolved across the entire repo (src/, tests/, scripts/) and check ONLY for regressions or incomplete fixes — do not expand scope with unrelated new nits. ${INPUTS_THAT_COUNT}`;

      const reviewCalls: CallKey[] = [
        { role: "reviewer_standards", stage: "validation", driver: stdDriverId, model: stdModel.model, effort: stdModel.effort },
        { role: "reviewer_spec", stage: "validation", driver: specDriverId, model: specModel.model, effort: specModel.effort },
      ];
      if (!spendLimit.fits(reviewCalls)) return stopForMoney(spendLimit.explain("the final review", reviewCalls));
      const twoAxisBefore = enforceDiffScope ? captureWorkspaceMutationSnapshot(rootDir) : null;
      const [stdRes, specRes] = await bothOf(
        () => stdDriver.dispatch({
          runId,
          role: "reviewer_standards",
          stage: "validation",
          sharesLimitWith: 2,
          model: stdModel.model,
          effort: stdModel.effort,
          cwd: rootDir,
          workerPreamblePath: preamble,
          pointers: [".sdd/constitution.md", contextPath, ...stage5Lenses.checklistPointers],
          inlineContext: stdFixReview?.shown,
          objective: `Axis A (Standards, cycle ${action.cycle}): audit implementation against constitution, Domain Pack checklists, SQL/data-model hygiene, and anti-slop rules.${stage5Lenses.reviewObjectiveAddendum} ${stdFixReview?.objective ?? cycleGuidance}\n\n${BLOCKER_CALIBRATION}${budgetWrapUpSuffix}`,
          timeoutMs: workerTimeoutMs,
          accessMode: "readonly",
          expectStructuredVerdict: true,
        }),
        () => specDriver.dispatch({
          runId,
          role: "reviewer_spec",
          stage: "validation",
          model: specModel.model,
          effort: specModel.effort,
          cwd: rootDir,
          workerPreamblePath: preamble,
          pointers: [
            contextPath,
            ...(project.context.artifacts?.spec_path ? [project.context.artifacts.spec_path] : []),
          ],
          inlineContext: specFixReview?.shown,
          objective: `Axis B (Spec Fidelity, cycle ${action.cycle}): audit implementation strictly against spec REQ-* lines and confirmed decisions. ${specFixReview?.objective ?? cycleGuidance}\n\n${BLOCKER_CALIBRATION}${budgetWrapUpSuffix}`,
          timeoutMs: workerTimeoutMs,
          accessMode: "readonly",
          expectStructuredVerdict: true,
        }),
      );

      const reloaded = loadProject(rootDir, loadOpts);
      const twoAxisGuard = enforceReadonlyOrVerifyGuard(
        `two_axis_review:cycle-${action.cycle}`,
        `reviewer_standards+reviewer_spec`,
        "readonly",
        twoAxisBefore,
        reloaded,
        "validation",
      );
      if (twoAxisGuard) return twoAxisGuard;
      reloaded.context.stage.current = "validation";
      reloaded.context.issues = reloaded.context.issues ?? [];

      // The two reviewers were asked to repeat those that still apply
      const earlierNotes = smallFix
        ? reloaded.context.issues.filter((i) => i.status === "open" && i.severity !== "blocking" && (i.axis === "standards" || i.axis === "spec"))
        : [];
      const newIssues = [...(stdRes.issues ?? []), ...(specRes.issues ?? [])];
      reloaded.context.issues.push(...newIssues);

      // Accounting invariant: record both completed Stage 5 reviewers ONCE right after dispatch
      // so the follow-on adversarial_critic budget check and any early exit see accurate spend.
      const stdHasBlocking = (stdRes.issues ?? []).some((i) => i.severity === "blocking");
      const specHasBlocking = (specRes.issues ?? []).some((i) => i.severity === "blocking");
      timeline.push(
        {
          timestamp: new Date().toISOString(),
          step,
          action: `REVIEW_STANDARDS(cycle=${action.cycle})`,
          role: "reviewer_standards",
          model: stdModel.model,
          verdict: stdRes.ok && !stdHasBlocking ? "PASS" : "FAIL",
          problem: stdRes.ok && !stdHasBlocking ? undefined : { code: agentProblem(stdRes), stage: "validation" },
          durationMs: stdRes.durationMs,
          usage: stdRes.usage,
          timeoutKind: stdRes.timeoutKind,
          lastActivityAgoMs: stdRes.lastActivityAgoMs,
          summary: stdRes.error ?? stdRes.summary,
        },
        {
          timestamp: new Date().toISOString(),
          step,
          action: `REVIEW_SPEC(cycle=${action.cycle})`,
          role: "reviewer_spec",
          model: specModel.model,
          verdict: specRes.ok && !specHasBlocking ? "PASS" : "FAIL",
          problem: specRes.ok && !specHasBlocking ? undefined : { code: agentProblem(specRes), stage: "validation" },
          durationMs: specRes.durationMs,
          usage: specRes.usage,
          timeoutKind: specRes.timeoutKind,
          lastActivityAgoMs: specRes.lastActivityAgoMs,
          summary: specRes.error ?? specRes.summary,
        },
      );

      // Fail-closed review contract: if either Stage 5 reviewer failed without producing blocking defects
      // (e.g. malformed/missing structured verdict, timeout, transport error), NEVER advance to awaiting_gate.
      const stdHarnessFail = !stdRes.ok && !stdHasBlocking;
      const specHarnessFail = !specRes.ok && !specHasBlocking;
      if (stdHarnessFail || specHarnessFail) {
        reloaded.context.stage.status = "in_progress";
        persistContext(rootDir, reloaded.context, contextPath);
        saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
        const failParts: string[] = [];
        if (stdHarnessFail) failParts.push(`reviewer_standards: ${stdRes.error ?? stdRes.summary}`);
        if (specHarnessFail) failParts.push(`reviewer_spec: ${specRes.error ?? specRes.summary}`);
        const isEnvFailure =
          (stdHarnessFail && (stdRes.failureKind === "environment" || stdRes.failureKind === "timeout")) ||
          (specHarnessFail && (specRes.failureKind === "environment" || specRes.failureKind === "timeout"));
        return {
          runId,
          status: isEnvFailure ? "ENVIRONMENT_FAILURE" : "BLOCKED",
          problem: { code: agentProblem(stdHarnessFail ? stdRes : specRes), stage: "validation" },
          driver: stdHarnessFail ? stdDriverId : specDriverId,
          blockedReason: `Stage 5 two-axis review failed closed without a valid PASS/FAIL verdict: ${failParts.join(" | ")}`,
          reconciliation: reconciliationSummary,
          fixCyclesUsed,
          stepsExecuted: step,
          totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
          pullRequest: activePr ?? undefined,
          timeline,
        };
      }

      for (const note of earlierNotes) note.status = "fixed";

      const found = [stdRes, specRes].filter(cameToVerdict).flatMap((res) => res.issues ?? []).filter((i) => i.severity === "blocking" && i.status === "open");
      const stillBlocking = new Set<unknown>(newIssues.filter((i) => i.severity === "blocking"));
      if (found.length > 0) {
        const before = enforceDiffScope && stage5Reviewed ? captureWorkspaceMutationSnapshot(rootDir) : null;
        const lastTree = stage5Reviewed?.treeSha;
        const settled = await settleReview({
          issues: found, before: stage5Reviewed, at: "validation", label: "final review", cwd: rootDir,
          reviewers: [...(stdHasBlocking ? ["reviewer_standards"] : []), ...(specHasBlocking ? ["reviewer_spec"] : [])],
          changed: affectedSince(rootDir, lastTree ? { commitSha: "", treeSha: lastTree } : null)?.changedFiles ?? [],
          allowedOutputPaths: approvedPaths, protectedPaths: [...(managed?.extraProtectedPaths ?? []), ...recordFiles],
          // The reviewers of a larger change read the files. What they dispute after a repair is mostly the repair
          diff: () => reviewedDiff || (lastTree ? runCommand(["git", "diff", "--no-ext-diff", "--no-textconv", "--relative", lastTree, "--"], { cwd: rootDir }).stdout.toString() : ""),
        });
        const guard = enforceReadonlyOrVerifyGuard(`tie_breaker:cycle-${action.cycle}`, "tie_breaker", "readonly", before, reloaded, "validation");
        if (guard) return guard;
        const takenBack = new Set<unknown>(found.filter((i) => !settled.blocking.includes(i)));
        for (const i of takenBack) stillBlocking.delete(i);
        reloaded.context.issues = [...withoutRepeated(reloaded.context.issues.filter((i) => !takenBack.has(i)), settled.notes), ...settled.notes];
        stage5Reviewed = seenBy(stage5Reviewed, rememberFiles(rootDir)?.treeSha, settled.blocking);
      } else {
        stage5Reviewed = seenBy(stage5Reviewed, rememberFiles(rootDir)?.treeSha, []);
      }

      // IMP-003: Triggered Evidence-Only `adversarial_critic` (`governance.doubt_driven`)
      let criticHarnessFailureReason: string | null = null;
      let criticFailureKind: "environment" | "timeout" | "defect" | undefined;
      let criticProblem: ProblemCode = "agent-failed";
      let criticFailedDriverId: FactoryDriverId | undefined;
      const allowDoubtDispatch =
        options.runDoubtCritic ?? (driverId !== "mock" && !options.driver);
      const doubtEval = evaluateDoubtDrivenTriggers(rootDir, reloaded, stage5ChangedFiles);
      if (allowDoubtDispatch && doubtEval.shouldTrigger && action.cycle <= doubtEval.maxCycles) {
        const criticBudgetHalt = checkRunBudget("ADVERSARIAL_CRITIC", reloaded);
        if (criticBudgetHalt) return criticBudgetHalt;
        const criticRoleExists = Boolean(
          options.roleDriverInstances?.adversarial_critic ||
            options.roleDrivers?.adversarial_critic ||
            configuredRoleDriver(project.config, "adversarial_critic"),
        );
        const { driver: criticDriver, driverId: criticDriverId } = criticRoleExists
          ? getDriverForRole("adversarial_critic")
          : getDriverForRole("stage_reviewer");
        const criticModel = roleModel(reloaded, "adversarial_critic", criticDriverId);
        options.onEvent?.(
          `[START] step ${step} ADVERSARIAL_CRITIC (cycle ${action.cycle}/${doubtEval.maxCycles}, triggers=[${doubtEval.matchedTriggers.join(", ")}]) via ${criticDriverId}/${criticModel.model}...`,
        );
        const criticBefore = enforceDiffScope ? captureWorkspaceMutationSnapshot(rootDir) : null;
        const criticRes = await criticDriver.dispatch({
          runId,
          role: "adversarial_critic",
          stage: "validation:doubt_driven",
          model: criticModel.model,
          effort: criticModel.effort,
          cwd: rootDir,
          workerPreamblePath: preamble,
          pointers: [
            ".sdd/constitution.md",
            contextPath,
            ...stage5Lenses.checklistPointers,
            ...stage5ChangedFiles.slice(0, 12),
          ],
          objective: `Adversarial Evidence-Only Critic (doubt_driven cycle ${action.cycle}/${doubtEval.maxCycles}; triggers=[${doubtEval.matchedTriggers.join(", ")}]). Do NOT trust author summaries; verify concrete security, PII, migration, and contract risks directly against files and read-only commands. Every blocking issue MUST cite concrete file:line or command/output evidence — unverified speculation will be mechanically dropped.${budgetWrapUpSuffix}`,
          timeoutMs: workerTimeoutMs,
          accessMode: "verify",
          expectStructuredVerdict: true,
        });
        const criticGuard = enforceReadonlyOrVerifyGuard(
          `adversarial_critic:cycle-${action.cycle}`,
          `adversarial_critic[${criticDriverId}]`,
          "verify",
          criticBefore,
          reloaded,
          "validation",
        );
        if (criticGuard) return criticGuard;

        const rawCriticIssues = (criticRes.issues ?? []).map((iss) => ({ ...iss, axis: "doubt" as const }));
        const { verified: verifiedDoubt, droppedUnverifiedCount } = filterEvidenceOnlyDoubtIssues(rawCriticIssues);
        for (const iss of verifiedDoubt) {
          reloaded.context.issues.push(iss);
        }
        const doubtBlockingCount = verifiedDoubt.filter((i) => i.severity === "blocking").length;
        const doubtPassed = criticRes.ok && doubtBlockingCount === 0;
        if (!criticRes.ok && doubtBlockingCount === 0) {
          criticHarnessFailureReason = `adversarial_critic (${criticDriverId}) failed closed without blocking evidence: ${criticRes.error ?? criticRes.summary}`;
          criticFailureKind = criticRes.failureKind;
          criticProblem = agentProblem({ ...criticRes, issues: [] });
          criticFailedDriverId = criticDriverId;
        }
        const criticRanAt = new Date().toISOString();

        reloaded.context.doubt_audit = {
          verdict: doubtPassed ? "pass" : "fail",
          cycle: action.cycle,
          driver: criticDriverId,
          model: criticModel.model,
          triggers: doubtEval.matchedTriggers,
          dropped_unverified_count: droppedUnverifiedCount,
          blocking_count: doubtBlockingCount,
          ran_at: criticRanAt,
        };
        timeline.push({
          timestamp: criticRanAt,
          step,
          action: `ADVERSARIAL_CRITIC(cycle=${action.cycle})`,
          role: `adversarial_critic[${criticDriverId}]`,
          model: criticModel.model,
          verdict: doubtPassed ? "PASS" : "FAIL",
          problem: doubtPassed ? undefined : { code: doubtBlockingCount > 0 ? "review-blocked" : criticProblem, stage: "validation" },
          durationMs: criticRes.durationMs,
          usage: criticRes.usage,
          summary: `${criticRes.summary} (triggers=[${doubtEval.matchedTriggers.join(",")}], verified_blocking=${doubtBlockingCount}, dropped_unverified=${droppedUnverifiedCount})`,
        });
        appendAudit(
          rootDir,
          reloaded.context.artifacts?.audit_trail_path,
          "validation",
          `factory:adversarial_critic:${criticDriverId}`,
          `sdd-factory:doubt-cycle-${action.cycle}`,
          doubtPassed ? "PASS" : "FAIL",
          `triggers=[${doubtEval.matchedTriggers.join(",")}] blocking=${doubtBlockingCount} dropped_unverified=${droppedUnverifiedCount}`,
        );
        if (activePr) {
          activePr = vcs.postComment({
            rootDir,
            pr: activePr,
            comment: {
              author: `adversarial_critic[${criticDriverId}]`,
              role: "adversarial_critic",
              stage: `validation:doubt-cycle-${action.cycle}`,
              verdict: doubtPassed ? "PASS" : "FAIL",
              body: `${criticRes.summary}\nTriggers: ${doubtEval.matchedTriggers.join(", ")} | Verified blocking: ${doubtBlockingCount} | Dropped unverified: ${droppedUnverifiedCount}`,
              issues: verifiedDoubt
                .filter((i) => i.severity === "blocking")
                .map((b) => ({
                  id: b.id,
                  severity: b.severity,
                  description: b.description,
                  evidence: b.evidence,
                })),
            },
          });
        }
      }

      // Re-run deterministic review gatekeeper only if pre-review static gate didn't already verify this exact working tree snapshot
      if (enforceGates) {
        const alreadyVerifiedStatic =
          staticPreGatePassedDiffSha !== null && staticPreGatePassedDiffSha === computeWorkingTreeDiffSha(rootDir);
        const revGate = evaluateStageGate(reloaded, "review", {
          verifyOutputFilesOnDisk: verifyDisk && !alreadyVerifiedStatic,
        });
        for (const failMsg of revGate.failures) {
          if (!failMsg.includes("unresolved blocking issue")) {
            reloaded.context.issues.push({
              id: `GATE-REV-${reloaded.context.issues.length + 1}`,
              axis: "standards",
              severity: "blocking",
              description: failMsg,
              evidence: "sdd check --stage review",
              status: "open",
            });
          }
        }
      }

      const openBlocking = reloaded.context.issues.filter((i) => i.severity === "blocking" && i.status === "open");
      if (smallFix) lastFixReview = { diff: reviewedDiff, findings: [...(lastFixReview?.findings ?? []), ...openBlocking] };
      if (criticHarnessFailureReason && openBlocking.length === 0) {
        reloaded.context.stage.status = "in_progress";
        persistContext(rootDir, reloaded.context, contextPath);
        saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
        return {
          runId,
          status:
            criticFailureKind === "environment" || criticFailureKind === "timeout"
              ? "ENVIRONMENT_FAILURE"
              : "BLOCKED",
          problem: { code: criticProblem, stage: "validation" },
          driver: criticFailedDriverId ?? driverId,
          blockedReason: criticHarnessFailureReason,
          reconciliation: reconciliationSummary,
          fixCyclesUsed,
          stepsExecuted: step,
          totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
          pullRequest: activePr ?? undefined,
          timeline,
        };
      }
      if (openBlocking.length === 0) {
        // Prune resolved rejected approaches for validation scope and archive resolved issues once clean
        if (reloaded.context.rejected_approaches?.length) {
          reloaded.context.rejected_approaches = reloaded.context.rejected_approaches.filter(
            (r) => r.scope !== "validation",
          );
        }
        maybeArchiveResolvedIssues(reloaded);
        prevStage5DefectSig = null;
        prevStage5DiffSha = null;
      } else if (stage5FixCyclesUsed > 0 && lastStage5FixSummary) {
        const rejectionReason = openBlocking
          .map((b) => String(b.description ?? ""))
          .join("; ")
          .slice(0, 220);
        reloaded.context.rejected_approaches = reloaded.context.rejected_approaches ?? [];
        reloaded.context.rejected_approaches.push({
          scope: "validation",
          cycle: stage5FixCyclesUsed,
          approach: lastStage5FixSummary.slice(0, 220),
          rejection_reason: rejectionReason,
          recorded_at: new Date().toISOString(),
        });
        try {
          recordIncident(rootDir, {
            runId,
            initiativeId: reloaded.context.initiative.id,
            kind: "rejected_approach",
            failureClass: "rejected_approach:validation",
            problem: { code: "review-blocked", stage: "validation" },
            layer: "Loop",
            subsystem: "dead-end prevention",
            sample: rejectionReason,
          });
        } catch {
          // Non-blocking audit append
        }
      }
      reloaded.context.stage.status = openBlocking.length > 0 ? "in_progress" : "awaiting_gate";
      persistContext(rootDir, reloaded.context, contextPath);

      appendAudit(
        rootDir,
        reloaded.context.artifacts?.audit_trail_path,
        "validation",
        "factory:two-axis-review",
        `sdd-factory:review-cycle-${action.cycle}`,
        openBlocking.length === 0 ? "PASS" : "FAIL",
        `blocking_issues=${openBlocking.length}`,
      );
      if (activePr) {
        // A reviewer without a verdict has ended the run above, so only findings can speak against the change here
        const stdBlocking = (stdRes.issues ?? []).filter((i) => stillBlocking.has(i));
        const specBlocking = (specRes.issues ?? []).filter((i) => stillBlocking.has(i));
        activePr = vcs.postComment({
          rootDir,
          pr: activePr,
          comment: {
            author: `reviewer_standards[${stdDriverId}]`,
            role: "reviewer_standards",
            stage: `validation:cycle-${action.cycle}`,
            verdict: stdBlocking.length === 0 ? "PASS" : "FAIL",
            body: stdRes.summary,
            issues: stdBlocking.map((b) => ({
              id: b.id,
              severity: b.severity,
              description: b.description,
              evidence: b.evidence,
            })),
          },
        });
        activePr = vcs.postComment({
          rootDir,
          pr: activePr,
          comment: {
            author: `reviewer_spec[${specDriverId}]`,
            role: "reviewer_spec",
            stage: `validation:cycle-${action.cycle}`,
            verdict: specBlocking.length === 0 ? "PASS" : "FAIL",
            body: specRes.summary,
            issues: specBlocking.map((b) => ({
              id: b.id,
              severity: b.severity,
              description: b.description,
              evidence: b.evidence,
            })),
          },
        });
      }
      if (openBlocking.length > 0) {
        const curSig = computeDefectSignature(
          openBlocking.map((b) => ({
            axis: String(b.axis ?? "standards"),
            severity: String(b.severity ?? "blocking"),
            description: String(b.description ?? ""),
            evidence: String(b.evidence ?? ""),
          })),
        );
        const curDiff = computeWorkingTreeDiffSha(rootDir);
        if (
          enableStallDetection &&
          stage5FixCyclesUsed > 0 &&
          prevStage5DefectSig === curSig &&
          prevStage5DiffSha === curDiff
        ) {
          saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
          return {
            runId,
            status: "STALLED",
            problem: { code: "stalled", stage: "validation" },
            driver: stdDriverId,
            blockedReason: `Stage 5 review stalled after fix cycle ${stage5FixCyclesUsed}: identical blocking findings and zero diff change.`,
            reconciliation: reconciliationSummary,
            fixCyclesUsed,
            stepsExecuted: step,
            totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
            pullRequest: activePr ?? undefined,
            timeline,
          };
        }
        prevStage5DefectSig = curSig;
        prevStage5DiffSha = curDiff;
      }
      continue;
    }

    // --- Execute RUN_FIX_CYCLE (Bounded Stage 5 -> Stage 4 Fix Loop with Targeted Returns) ---
    if (action.kind === "RUN_FIX_CYCLE") {
      if (fixCyclesUsed >= maxTotalFixCycles) {
        saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
        return {
          runId,
          status: "STALLED",
          problem: { code: "repair-gave-up", stage: "validation" },
          driver: driverId,
          blockedReason: `This run has used up its repair rounds (factory.max_total_fix_cycles: ${maxTotalFixCycles}), and the review still found: ${action.blockingIssues.map((i) => i.description).join("; ").slice(0, 400)}. Nothing is lost: to go on from here with new rounds, run it again.`,
          reconciliation: reconciliationSummary,
          fixCyclesUsed,
          stepsExecuted: step,
          totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
          pullRequest: activePr ?? undefined,
          timeline,
        };
      }
      fixCyclesUsed++;
      stage5FixCyclesUsed++;
      const { driver: fixDriver, driverId: fixDriverId } = getDriverForRole("implementer");
      const { model, effort } = roleModel(project, "implementer", fixDriverId);
      const numberedIssues = action.blockingIssues
        .map((iss, idx) => `${idx + 1}. [${iss.id}/${iss.axis}] ${iss.description}${iss.evidence ? ` (evidence: ${iss.evidence})` : ""}`)
        .join("\n");
      const scope = extractTargetAndPreservedScope(
        project,
        action.blockingIssues.map((iss) => ({
          evidence: String(iss.evidence ?? ""),
          description: String(iss.description ?? ""),
        })),
      );
      // Failed tests name themselves, not the code they test. In a small fix that code is all there is, so nothing is frozen
      if (smallFix) scope.preserveVerified = [];
      const priorRejected = (project.context.rejected_approaches ?? [])
        .filter((r) => r.scope === "validation")
        .map(({ cycle, approach, rejection_reason }) => ({ cycle, approach, rejection_reason }));
      // Snapshot frozen passing node files before fix worker runs so out-of-scope edits are mechanically caught
      const frozenBefore =
        scope.targetFiles.length > 0 && scope.preserveVerified.length > 0
          ? captureFileFingerprints(rootDir, scope.preserveVerified)
          : new Map<string, string>();
      const fixBrief: WorkerBrief = {
        runId,
        role: "implementer",
        stage: "fix_cycle",
        model,
        effort,
        cwd: rootDir,
        workerPreamblePath: preamble,
        pointers: [contextPath, ...scope.targetFiles],
        objective: `Fix ALL ${action.blockingIssues.length} blocking review issue(s) (cycle ${action.cycle}/${maxFixCycles}) ${smallFix ? "with the smallest change that settles them" : `across EVERY matching file ${managed ? "you may change" : "in src/, tests/, and scripts/"} (not only the single example file cited in evidence)`}, preserve already-verified seams, run deslop, and verify all tests pass. ${SETTLE_COMPLETELY}\n${numberedIssues}${budgetWrapUpSuffix}`,
        timeoutMs: workerTimeoutMs,
        preserveVerified: scope.preserveVerified.length > 0 ? scope.preserveVerified : undefined,
        rejectedApproaches: priorRejected.length > 0 ? priorRejected : undefined,
      };
      if (runsTestGate) beforeStage5Fix ??= rememberFiles(rootDir);
      const fixEdit = managed && await runManagedRepair({
        taskId: "review-fix",
        stage: "fix_cycle",
        at: "validation",
        action: `FIX_CYCLE(${action.cycle}/${maxFixCycles})`,
        driver: fixDriver,
        brief: fixBrief,
        outputPaths: repairPaths(project, scope.targetFiles),
        tasks: project.context.tasks ?? [],
        frozen: frozenBefore,
        reason: action.blockingIssues.map((iss) => String(iss.description ?? "")).join("; "),
      });
      if (fixEdit?.halt) return fixEdit.halt;
      const res = fixEdit ? fixEdit.res : await fixDriver.dispatch(fixBrief);
      lastStage5FixSummary = res.summary;

      if (!res.ok && (res.failureKind === "environment" || res.failureKind === "timeout")) {
        timeline.push({
          timestamp: new Date().toISOString(),
          step,
          action: `FIX_CYCLE(${action.cycle})`,
          role: "implementer",
          model,
          verdict: "FAIL",
          problem: { code: agentProblem(res), stage: "validation" },
          durationMs: res.durationMs,
          usage: res.usage,
          timeoutKind: res.timeoutKind,
          lastActivityAgoMs: res.lastActivityAgoMs,
          summary: res.error ?? res.summary,
        });
        saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
        return {
          runId,
          status: "ENVIRONMENT_FAILURE",
          problem: { code: agentProblem(res), stage: "validation" },
          driver: fixDriverId,
          blockedReason: `[${res.failureKind}] Stage 5 fix worker failed: ${res.error ?? res.summary}`,
          reconciliation: reconciliationSummary,
          fixCyclesUsed,
          stepsExecuted: step,
          totalUsage: sumTokenUsages(timeline.map((t) => t.usage)),
          pullRequest: activePr ?? undefined,
          timeline,
        };
      }

      const fenceViolations = detectFrozenFenceViolations(rootDir, frozenBefore);
      const reloaded = loadProject(rootDir, loadOpts);
      if (fenceViolations.length > 0) {
        const fenceMsg = `Frozen node fence violation: Stage 5 fix modified already-verified file(s) outside target scope: ${fenceViolations.join(", ")}`;
        options.onEvent?.(`[FENCE] ${fenceMsg}`);
        reloaded.context.issues = reloaded.context.issues ?? [];
        reloaded.context.issues.push({
          id: `FENCE-${action.cycle}`,
          axis: "standards",
          severity: "blocking",
          description: fenceMsg,
          evidence: fenceViolations.join(", "),
          status: "open",
        });
        reloaded.context.rejected_approaches = reloaded.context.rejected_approaches ?? [];
        reloaded.context.rejected_approaches.push({
          scope: "validation",
          cycle: action.cycle,
          approach: (res.summary || "fix cycle").slice(0, 220),
          rejection_reason: fenceMsg.slice(0, 220),
          recorded_at: new Date().toISOString(),
        });
      } else if (res.ok) {
        for (const iss of reloaded.context.issues ?? []) {
          if (iss.severity === "blocking" && iss.status === "open") {
            iss.status = "fixed";
          }
        }
      }
      updateFixRecord(reloaded);
      // Next iteration will re-run RUN_TWO_AXIS_REVIEW to verify fixes
      reloaded.context.stage.current = "validation";
      reloaded.context.stage.status = "in_progress";
      persistContext(rootDir, reloaded.context, contextPath);
      if (managed?.onSettledBlockingFindings && res.ok && !fenceViolations.length) {
        const findings = action.blockingIssues.flatMap((issue) => {
          const summary = sanitizeIncidentSample(String(issue.description ?? ""), 300);
          return summary && !String(issue.id).startsWith("GATE-") ? [{ summary }] : [];
        });
        if (findings.length) managed.onSettledBlockingFindings(findings);
      }
      if (activePr) {
        vcs.commitStage({
          rootDir,
          pr: activePr,
          stage: `fix-cycle-${action.cycle}`,
          message: `addressed ${action.blockingIssues.length} blocking review issue(s)`,
        });
      }

      timeline.push({
        timestamp: new Date().toISOString(),
        step,
        action: `FIX_CYCLE(${action.cycle}/${maxFixCycles})`,
        role: "implementer",
        model,
        verdict: res.ok && fenceViolations.length === 0 ? "PASS" : "FAIL",
        problem: res.ok && fenceViolations.length === 0 ? undefined : { code: fenceViolations.length > 0 ? "out-of-scope" : agentProblem(res), stage: "validation" },
        durationMs: res.durationMs,
        usage: res.usage,
        summary: fenceViolations.length > 0 ? `FENCE VIOLATION (${fenceViolations.join(", ")}): ${res.summary}` : res.summary,
      });
      continue;
    }
  }

  saveFactoryTimeline(rootDir, runId, timeline, initiativeId);
  return {
    runId,
    status: "BLOCKED",
    problem: { code: "other", stage: knownStage(loadProject(rootDir, loadOpts).context.stage.current) },
    driver: driverId,
    blockedReason: `Reached maxSteps (${maxSteps}) safety bound without completing.`,
    fixCyclesUsed,
    stepsExecuted: step,
    timeline,
  };
}
