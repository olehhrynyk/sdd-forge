import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDriver } from "../../factory/drivers/index.ts";
import { type CoordinatorManagedOptions, runFactory } from "../../factory/orchestrator.ts";
import { RunError } from "../../factory/problems.ts";
import { cameToVerdict } from "../../factory/review-convergence.ts";
import { BLOCKER_CALIBRATION, INPUTS_THAT_COUNT, RECORD_IS_KEPT_BY_FACTORY, SETTLE_COMPLETELY } from "../../factory/review-rules.ts";
import { persistContext } from "../../factory/state-machine.ts";
import type { WorkerDriver, WorkerResult } from "../../factory/types.ts";
import { FIX_LOCAL_FILES, startFix } from "../../fix.ts";
import { evaluateProtectedChangePolicy, isValidHumanActor } from "../../guardrails.ts";
import { loadProject, resolveContextRelPath } from "../../loader.ts";
import { checkCrossVendorReview, resolveRoleDriver, resolveRoleModel, type RoleFlag } from "../../models.ts";
import { runCommand } from "../../run-command.ts";
import type { FactoryDriverId } from "../../types.ts";
import { createGoalMeteredDriver, goalStepId, readonlyCallDigest } from "../metered-driver.ts";
import { fingerprintRootCause } from "../root-cause.ts";
import { sha256Text } from "../spec.ts";
import { truthMapPointers } from "../truth-map.ts";
import { BranchHead, commitCheckpoint, WITHOUT_HOOKS } from "../branch-head.ts";
import type { GoalGroupSpec, GoalOutcomeIntent, GoalRunRecord } from "../types.ts";
import { attributed, briefingFor, budgetText, freezeCleanCandidate, type FactoryEngineRunOptions, type FactoryEngineRunResult, injectedFor, laneOptionsOf } from "./factory.ts";

function git(cwd: string, ...args: string[]): string {
  const result = runCommand(["git", ...args], { cwd });
  if (result.exitCode !== 0) throw new RunError("environment", `git ${args[0]} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString().trim();
}

/** Every run appends a line to these, wherever it runs. */
const RUN_LOGS = [".sdd/audit/factory-runs.tsv", ".sdd/spend.tsv", "factory-runs.tsv"];

/**
 * Puts the run logs that git tracks at `baseSha` back as they are there, so that groups built side by side do not conflict
 * over lines that say nothing about the product. A log that git does not track there stays as it is.
 */
export function restoreTrackedRunLogs(workDir: string, baseSha: string): void {
  const tracked = git(workDir, "ls-tree", "--name-only", baseSha, "--", ...RUN_LOGS).split("\n").filter(Boolean);
  if (tracked.length > 0) git(workDir, ...WITHOUT_HOOKS, "checkout", baseSha, "--", ...tracked);
}

export function installWorktreeLocalExcludes(workDir: string): void {
  const gitDir = git(workDir, "rev-parse", "--absolute-git-dir");
  let exclude = path.resolve(fs.realpathSync(workDir), git(workDir, "rev-parse", "--git-path", "info/exclude"));
  // Git routes info/exclude to the common directory in a linked checkout. Use
  // its private Git directory and worktree config instead of hiding siblings' files.
  if (path.dirname(path.dirname(exclude)) !== gitDir) {
    exclude = path.join(gitDir, "info/exclude");
    const configured = runCommand(["git", "config", "--path", "--get", "core.excludesFile"], { cwd: workDir });
    const inherited = configured.stdout.toString().trim() ||
      path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "git/ignore");
    if (!fs.existsSync(exclude) && fs.existsSync(inherited)) {
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      fs.copyFileSync(inherited, exclude);
    }
    if (inherited !== exclude) {
      const enabled = runCommand(["git", "config", "--bool", "--get", "extensions.worktreeConfig"], { cwd: workDir });
      if (enabled.stdout.toString().trim() !== "true") git(workDir, "config", "--local", "extensions.worktreeConfig", "true");
      git(workDir, "config", "--worktree", "core.excludesFile", exclude);
    }
  }

  const prefix = git(workDir, "rev-parse", "--show-prefix");
  const patterns = [...FIX_LOCAL_FILES, ...RUN_LOGS];
  const block = [
    "# sdd-goal-local-exclude-start",
    ...patterns.map((p) => `/${prefix}${p.replace(/\/\*\*$/, "/")}`),
    "# sdd-goal-local-exclude-end",
  ].join("\n");
  const prior = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
  if (prior.includes(block)) return;
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.appendFileSync(exclude, `${prior && !prior.endsWith("\n") ? "\n" : ""}${block}\n`);
}

interface SeedOptions {
  workDir: string;
  initiativeId: string;
  title: string;
  objective: string;
  fileHints?: string[];
  approvedOutputPaths?: string[];
  groupOutcomes: GoalOutcomeIntent[];
  /** Instead of a plain commit. */
  checkpoint?: (stage: string, message: string) => unknown;
}

function requestText(objective: string, outcomes: GoalOutcomeIntent[]): string {
  return [objective, ...outcomes.map((o) => `- ${o.id} (${o.verification_kind}): ${o.description}`)].join("\n");
}

export function seedDirectFixGroupInitiative(opts: SeedOptions): { initiativeId: string; seeded: boolean; startingSha: string } {
  const { workDir, initiativeId, approvedOutputPaths } = opts;
  const contextPath = resolveContextRelPath(initiativeId);
  const seeded = !fs.existsSync(path.join(workDir, contextPath));
  installWorktreeLocalExcludes(workDir);
  if (seeded) {
    startFix(workDir, { id: initiativeId, what: requestText(opts.objective, opts.groupOutcomes), files: opts.fileHints });
    if (approvedOutputPaths?.length) {
      const { context } = loadProject(workDir, { initiativeId });
      context.tasks[0].output_paths = [...approvedOutputPaths];
      persistContext(workDir, context, contextPath);
    }
    if (opts.checkpoint) opts.checkpoint("init", opts.title);
    else commitCheckpoint(workDir, { stage: "init", message: opts.title, initiativeId });
  }
  return { initiativeId, seeded, startingSha: git(workDir, "rev-parse", "HEAD") };
}

export interface DirectFixEngineOptions extends FactoryEngineRunOptions {
  group: GoalGroupSpec;
  groupHash: string;
  groupOutcomes?: GoalOutcomeIntent[];
  approvedOutputPaths?: string[];
  requireApprovedOutputPaths?: boolean;
  /** Original group or outcome-repair base, even if its initiative was already seeded. */
  explicitBaseSha?: string;
  /** For a lane: the commit its branch is at. From there it may go on only by checkpoints and reviewed edits of this engine. */
  trustedHeadSha?: string;
  dependencyGuard?: CoordinatorManagedOptions["dependencyGuard"];
}

/**
 * A person lets a group go on that got larger than a small fix, or that changes what only a person may let through.
 * For this gate the execution plan being approved is just the group, including its artifact inputs.
 */
export function groupOversizeApproval(run: GoalRunRecord, groupHash: string, headSha: string) {
  return {
    goalId: run.goalId, runId: run.runId, gateId: "gate_group_oversize", candidateSha: headSha,
    planRevision: run.planRevision, specSha: run.specSha, verificationPlanSha: run.verificationPlanSha,
    executionPlanSha: groupHash,
  };
}

/** The tools, models and efforts of `roles`, from the command line, goal.yaml and the project. */
export function roleOptions(
  opts: Pick<DirectFixEngineOptions, "driverId" | "spec" | "roleDrivers" | "roleDriverInstances" | "preset" | "model" | "effort">,
  project: ReturnType<typeof loadProject>,
  wanted: string[] = ["implementer", "code_reviewer"],
) {
  const driverId = opts.driverId ?? project.config.factory?.driver ?? "mock";
  const roleDrivers: Record<string, FactoryDriverId> = {};
  const roles = Object.entries(opts.spec.role_models ?? {});
  for (const [role, cfg] of roles) if (cfg.driver) roleDrivers[role] = cfg.driver as FactoryDriverId;
  Object.assign(roleDrivers, opts.roleDrivers);
  const roleDriverInstances = { ...opts.roleDriverInstances };
  if (roleDriverInstances.stage_reviewer) roleDriverInstances.code_reviewer ??= roleDriverInstances.stage_reviewer;
  if (roleDrivers.stage_reviewer) roleDrivers.code_reviewer ??= roleDrivers.stage_reviewer;
  for (const role of wanted) {
    roleDrivers[role] = roleDriverInstances[role]?.id ?? resolveRoleDriver(project, role, driverId, roleDrivers);
  }
  const flag = (key: "model" | "effort", cli?: RoleFlag): RoleFlag => ({
    ...cli, roles: { ...Object.fromEntries(roles.flatMap(([role, cfg]) => cfg[key] ? [[role, cfg[key]]] : [])), ...cli?.roles },
  });
  return {
    driverId, roleDrivers, roleDriverInstances, preset: opts.preset,
    model: flag("model", opts.model), effort: flag("effort", opts.effort),
  };
}

/** Factory supplies a driver that already has a meter. Replace it with the goal's
 * meter around the raw tool so each retry produces one ledger row and one effect. */
function goalDrivers(opts: DirectFixEngineOptions, roles: ReturnType<typeof roleOptions>, project: string, limitUsd: number | null) {
  const { store, goalRunId: runId, planRevision, initiativeId, group: { id: groupId } } = opts;
  const drivers = new Map<FactoryDriverId, WorkerDriver>();
  const prepared = new Set([opts.workDir]);
  const decorateDriver = ({ id }: WorkerDriver): WorkerDriver => {
    const existing = drivers.get(id);
    if (existing) return existing;
    const fallback = createDriver(id, opts.mockHandler);
    const metered = createGoalMeteredDriver({
      driver: {
        id,
        dispatch: (brief) => {
          // A linked task checkout does not inherit its parent's private excludes.
          if (brief.accessMode !== "readonly" && !prepared.has(brief.cwd)) {
            installWorktreeLocalExcludes(brief.cwd);
            prepared.add(brief.cwd);
          }
          return (injectedFor(roles.roleDriverInstances, brief.role, id) ?? fallback).dispatch(brief);
        },
      },
      store, runId, planRevision, groupId, initiativeId, limitUsd, governor: opts.governor,
      ledger: { rootDir: opts.workDir, project, source: "fix" },
      ...laneOptionsOf(opts),
    });
    drivers.set(id, metered);
    return metered;
  };
  const replayReadonly: NonNullable<CoordinatorManagedOptions["replayReadonly"]> = (brief, id) => {
    const cached = store.findCompletedEffect(runId, planRevision, goalStepId(brief), readonlyCallDigest(brief, id), groupId);
    const result = cached?.metadata.cachedResult as WorkerResult | undefined;
    return typeof result?.ok === "boolean" ? { ...result, usage: undefined } : null;
  };
  return { decorateDriver, replayReadonly };
}

export async function runManagedDirectFixGroup(opts: DirectFixEngineOptions): Promise<FactoryEngineRunResult> {
  const { workDir, goalRunId: runId, spec, group, groupHash, initiativeId, planRevision, store } = opts;
  const key = { runId, planRevision, groupId: group.id };
  const run = store.getRun(spec.id);
  if (!run || run.runId !== runId || run.planRevision !== planRevision || group.engine !== "direct-fix") {
    throw new RunError("settings", "Direct fix requires the current goal run, plan revision and a direct-fix group.");
  }
  const previous = store.getGroup(runId, planRevision, group.id);
  if (previous && (previous.groupHash !== groupHash || previous.initiativeId !== initiativeId)) {
    throw new RunError("input-drift", "The group changed without a new plan revision.");
  }
  let repairsUsed = previous?.repairsUsed ?? 0;
  const totals = () => ({ repairsUsed, spentUsd: store.totalCommittedSpendUsd(runId) });
  const limit = opts.cumulativeLimitUsd ?? run.limitUsd ?? spec.policy?.max_cost_usd ?? null;
  // Without what other groups have only set aside: this limit stays the same until the group ends, and most of that comes back
  const remaining = store.computeSettledLimitForInitiative(runId, initiativeId, limit);
  if ((remaining !== null && remaining <= 0) || (limit !== null && store.settledSpendUsd(runId) >= limit)) {
    return { status: "BUDGET_EXCEEDED", problemCode: "budget", reason: "The goal has exhausted its budget.", ...totals() };
  }

  const contextPointers = truthMapPointers(workDir); // Before anything is written: it throws when the file leads outside
  const approvedOutputPaths = opts.approvedOutputPaths ?? group.output_paths;
  const groupOutcomes = opts.groupOutcomes ?? spec.expected_outcomes.filter((o) => group.outcome_ids.includes(o.id));
  const branch = new BranchHead({ store, key, workDir, initiativeId, expectedBranch: opts.expectedBranch, trustedSha: opts.trustedHeadSha });
  branch.current(); // Before anything is written
  seedDirectFixGroupInitiative({
    workDir, initiativeId, title: group.title, objective: group.objective,
    fileHints: group.file_hints, approvedOutputPaths, groupOutcomes, checkpoint: (stage, message) => branch.checkpoint(stage, message),
  });
  const startingSha = branch.current();
  const project = loadProject(workDir, { initiativeId });
  const roles = roleOptions(opts, project);
  const workerDriver = roles.roleDrivers.implementer;
  const reviewerDriver = roles.roleDrivers.code_reviewer;
  const reviewer = resolveRoleModel(project, "code_reviewer", reviewerDriver, roles);
  const check = checkCrossVendorReview({
    workerDriver, reviewerDriver, workerModel: resolveRoleModel(project, "implementer", workerDriver, roles).model,
    reviewerModel: reviewer.model, policy: spec.policy?.cross_vendor_review,
    allowSameVendorReview: opts.allowSameVendorReview ?? spec.policy?.allow_same_vendor_review,
  });
  if (!check.ok) return { status: "PAUSED_VENDOR_LIMIT", problemCode: "vendor-limit", reason: check.reason, ...totals() };
  if (check.degraded && check.reason) opts.onEvent?.(check.reason);

  const baseSha = previous?.baseSha ?? opts.explicitBaseSha ?? startingSha;
  const record = { ...key, groupHash, engine: group.engine, initiativeId, baseSha };
  const checkpoint = (dir: string, stage: string, message: string) => {
    branch.current();
    restoreTrackedRunLogs(dir, baseSha);
    return branch.checkpoint(stage, message);
  };
  const freeze = () => {
    const known = branch.current(); // In a lane, what is frozen has to be what was reviewed
    const frozen = freezeCleanCandidate(workDir);
    if (frozen.candidateSha !== known) throw new RunError("merge-refused", `The branch of group '${group.id}' moved from ${known.slice(0, 8)} to ${frozen.candidateSha.slice(0, 8)} when it was finished. Resume to look at it again.`);
    return frozen;
  };
  const saveProgress = () => {
    store.upsertGroup({ ...record, repairsUsed, status: "executing", headSha: branch.current(), treeSha: null });
    branch.keepOwnCommits();
  };
  saveProgress();
  const currentApproval = store.hasCurrentApproval(groupOversizeApproval(run, groupHash, startingSha));
  const approved = Boolean(currentApproval && isValidHumanActor(currentApproval.actor));
  const budget = { baseSha, maxFiles: group.max_files ?? 8, maxLines: group.max_lines ?? 300 };
  const records = [project.contextPath, `.sdd/initiatives/${initiativeId}/spec.md`, `.sdd/audit/${initiativeId}.tsv`];
  // Factory compares the whole tree, including its own stage timestamps and
  // audit rows. Only compensate for those protected paths, never for worker edits.
  const editBudget = (tree: string) => {
    const rows = git(workDir, "diff", "--numstat", "--no-renames", "--no-ext-diff", "--no-textconv", baseSha, tree, "--", ...records);
    let { maxFiles, maxLines } = budget;
    for (const row of rows.split("\n").filter(Boolean)) {
      const [added, deleted] = row.split("\t");
      maxFiles++;
      maxLines += Number(added) + Number(deleted);
    }
    return { baseSha, maxFiles, maxLines };
  };
  /** Asked of Git, because the state of the fix is a file in the folder where the agents work. */
  const protectedChange = () => evaluateProtectedChangePolicy(workDir, { baseRef: baseSha });
  let approvedEdit = approved && (Boolean(project.context.initiative.needs_person) || protectedChange().protected);
  /** The tree of the edit that waited when this run began, or that this run has saved last. */
  let pendingTreeSha: string | undefined;
  const briefing = briefingFor(opts, project, { outputPaths: approvedOutputPaths, fileHints: [...(group.file_hints ?? []), ...(opts.groupFileHints ?? [])], planned: group.specialist_lenses });
  const maxWallMs = opts.maxWallMs ?? (spec.policy?.max_wall_minutes ? spec.policy.max_wall_minutes * 60_000 : undefined);
  const pinnedCheckers = [...new Set(opts.plan.bindings.flatMap((b) => (b.pinned_checkers ?? []).map((p) => p.path)))];
  const immutableNote = pinnedCheckers.length > 0
    ? `Immutable pinned verification files (DO NOT edit or modify): ${pinnedCheckers.join(", ")}.`
    : "";
  const reviewerBoundaryNote = [
    approvedOutputPaths?.length ? `Allowed implementer output_paths: ${approvedOutputPaths.join(", ")}. Do NOT ask the implementer to modify or create files outside these paths.` : "",
    pinnedCheckers.length > 0 ? `Immutable pinned verification files (NEVER ask the implementer to edit these): ${pinnedCheckers.join(", ")}.` : "",
  ].filter(Boolean).join("\n");
  const managed: CoordinatorManagedOptions = {
    goalRunId: runId,
    goalContext: {
      label: `Goal ${spec.id} / ${group.title}`,
      content: [spec.goal, group.objective, JSON.stringify(groupOutcomes, null, 2), ...(spec.inputs ?? []), ...(immutableNote ? ["", immutableNote] : []), "", budgetText({ ...budget, maxWallMs }), ...(briefing.text ? ["", briefing.text] : [])].join("\n"),
    },
    contextPointers,
    approvedOutputPaths: approvedOutputPaths?.slice(),
    requireApprovedOutputPaths: opts.requireApprovedOutputPaths,
    dependencyGuard: opts.dependencyGuard ?? {},
    cumulativeDiffBudget: budget,
    extraProtectedPaths: [...records, ...pinnedCheckers],
    settledFindingsContext: opts.settledFindingsContext,
    onSettledBlockingFindings: attributed(opts.onSettledBlockingFindings),
    ...goalDrivers(opts, roles, project.config.project.id, limit),
    consumeRepair: () => {
      const max = spec.policy?.max_task_repairs ?? 2;
      const allowed = repairsUsed < max;
      if (allowed) {
        repairsUsed++;
        saveProgress();
      }
      return { allowed, used: repairsUsed, max };
    },
    loadPendingEdit: (edit) => {
      const saved = branch.waitingEdit(edit);
      if (!saved?.originalBase) return null;
      const { res } = JSON.parse(saved.resultJson) as { res: WorkerResult };
      pendingTreeSha = saved.reviewedTreeSha;
      return { ...saved, baseSha: saved.originalBase, res };
    },
    savePendingEdit: (edit, saved) => {
      if (!saved) {
        branch.clearEdit(edit);
        pendingTreeSha = undefined;
        return;
      }
      // Approval may only release the preserved edit. A changed worktree or a
      // subsequent repair goes through the original cumulative limits again.
      approvedEdit = approved && pendingTreeSha === saved.reviewedTreeSha;
      managed.cumulativeDiffBudget = approvedEdit
        ? { baseSha, maxFiles: Number.MAX_SAFE_INTEGER, maxLines: Number.MAX_SAFE_INTEGER }
        : editBudget(saved.reviewedTreeSha);
      pendingTreeSha = saved.reviewedTreeSha;
      branch.saveEdit(edit, { branchName: saved.branchName, workDir: saved.workDir, reviewedTreeSha: saved.reviewedTreeSha, res: saved.res, originalBase: saved.baseSha });
    },
    mergedEditBase: branch.mergedEditBase(),
    beforeEdit: () => void branch.current(),
    beforeMerge: (edit) => branch.beforeMerge(edit),
    afterMerge: (edit) => branch.afterMerge(edit),
    preMergeReview: async (ctx) => {
      const res = await ctx.dispatchReviewer({
        runId, taskId: ctx.taskId, role: "code_reviewer", stage: `pre_merge_review:${ctx.stage}`,
        model: reviewer.model, effort: reviewer.effort, cwd: ctx.workDir, baseSha: ctx.baseSha, outputPaths: ctx.outputPaths,
        accessMode: "readonly", expectStructuredVerdict: true, timeoutMs: 300_000,
        workerPreamblePath: ".sdd/constitution.md", pointers: [...new Set([".sdd/constitution.md", project.contextPath, ...briefing.checklistsFrom(ctx.workDir)])],
        objective: [
          `Review the changes from ${ctx.baseSha} to ${ctx.reviewedTreeSha} in ${ctx.changedFiles.join(", ")}.`,
          ...(reviewerBoundaryNote ? [reviewerBoundaryNote] : []),
          ...(briefing.reviewAddendum ? [briefing.reviewAddendum] : []),
          BLOCKER_CALIBRATION, INPUTS_THAT_COUNT, RECORD_IS_KEPT_BY_FACTORY, SETTLE_COMPLETELY,
        ].join("\n\n"),
      });
      const blockingFindings = (res.issues ?? []).filter((i) => i.severity === "blocking" && i.status === "open")
        .map((i) => `[${i.id}] ${i.description} (${i.evidence})`);
      return { ok: res.ok && !blockingFindings.length, summary: res.error || res.summary, blockingFindings, issues: cameToVerdict(res) ? res.issues : undefined };
    },
    skipPostMergeStageReviews: true,
    allowSameVendorReview: opts.allowSameVendorReview ?? spec.policy?.allow_same_vendor_review,
    onCheckpointCommit: (dir, stage, message) => { checkpoint(dir, stage, message); },
  };
  const result = await runFactory({
    rootDir: workDir, initiativeId, ...roles, mockHandler: opts.mockHandler, contained: opts.contained,
    autonomous: true, vcsProvider: "disabled", initiativeWorktree: false, enforceDiffScope: true,
    maxCostUsd: remaining ?? undefined,
    maxWallMs,
    reviewTieBreaker: opts.reviewTieBreaker ?? spec.policy?.review_tie_breaker,
    onEvent: opts.onEvent, coordinatorManaged: managed,
  });

  const needsPerson = loadProject(workDir, { initiativeId }).context.initiative.needs_person;
  const oversize = result.blockedReason?.startsWith("cumulativeDiffBudget exceeded");
  const policy = protectedChange();
  if (oversize || ((needsPerson || policy.protected) && !approvedEdit)) {
    // The refusal adds an audit row. The edit waits at the clean checkpoint, with its original parent for review and merge.
    checkpoint(workDir, "paused", "await group size approval");
    const frozen = freeze();
    store.transaction(() => {
      store.upsertGroup({ ...record, repairsUsed, status: "executing", headSha: frozen.candidateSha, treeSha: frozen.candidateTreeSha });
      // Here, because every way to build a group goes through here. It is about the edit that waits, or else about the group, so a resume counts nothing twice
      const cause = fingerprintRootCause({ summary: result.blockedReason, problemCode: "oversize" });
      store.recordFrictionEvent({
        goalId: spec.id, runId, groupId: group.id, eventKind: "oversize_hit", problemCode: "out-of-scope",
        rootCauseFingerprint: cause.fingerprint, rootCauseCategory: cause.category, preventableAt: cause.preventableAt, metadata: { planRevision, subjectSha: pendingTreeSha ?? sha256Text(groupHash) },
      });
    });
    return {
      status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope", reason: result.blockedReason ?? needsPerson ?? policy.reasons.join("; and "),
      ...frozen, ...totals(),
    };
  }
  if (result.status === "DONE") {
    const frozen = freeze();
    return { status: "READY_FOR_VERIFICATION", ...frozen, ...totals() };
  }
  const status = result.status === "PAUSED_AT_GATE" || result.status === "PAUSED_FOR_ANSWERS" ? "WAITING_FOR_HUMAN"
    : result.status === "BUDGET_EXCEEDED" || result.status === "ENVIRONMENT_FAILURE" ? result.status : "BLOCKED";
  return { status, reason: result.blockedReason, problemCode: result.problem?.code, ...totals() };
}
