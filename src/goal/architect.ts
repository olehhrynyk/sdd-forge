import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectBuiltinContextGraph, renderRankedContextGraphSummary } from "../context-graph.ts";
import { atomicWriteFileSync, resolveWorktreesDir } from "../factory/concurrency.ts";
import { createDriver, type MockWorkerHandler } from "../factory/drivers/index.ts";
import { timeLimits } from "../factory/presets.ts";
import { agentProblem, notInstalled, RunError } from "../factory/problems.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../factory/types.ts";
import { loadProject } from "../loader.ts";
import { type GoalRole, resolveRoleDriver, resolveRoleModel, type RoleFlag } from "../models.ts";
import { runCommand } from "../run-command.ts";
import type { FactoryDriverId, FactoryPresetId } from "../types.ts";
import { createGoalMeteredDriver } from "./metered-driver.ts";
import { computeExecutionPlanSha, loadExecutionPlan, saveExecutionPlan, validateExecutionPlan } from "./plan.ts";
import {
  computeVerificationPlanSha,
  loadGoalBundle,
  loadGoalSpecOnly,
  normalizeSafeRepoRelPath,
  resolveConfinedNoSymlink,
  validateVerificationPlan,
} from "./spec.ts";
import { GoalStore } from "./store.ts";
import type {
  GoalDeliveryMode,
  GoalExecutionPlan,
  GoalOutcomeIntent,
  GoalRunRecord,
  GoalSpec,
  GoalStatus,
  PinnedCheckerBlob,
  PlanApprovalRecord,
  VerificationBinding,
  VerificationPlan,
} from "./types.ts";
import { evaluateMetricConstraint, verifyCandidateOutcomes } from "./verification.ts";

const ARCHITECT: GoalRole = "architect";
export const ARCHITECT_GROUP_ID = "__architect__";
export const PLAN_GATE_ID = "gate_plan";
/** Nothing is built yet. A run in any other status keeps it while a new plan is drafted. */
const PLANNING_STATUSES: readonly GoalStatus[] = ["PREFLIGHT", "PLANNING", "PLAN_GATE"];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function git(args: string[], cwd: string, stdin?: Uint8Array): string {
  const proc = runCommand(["git", ...args], { cwd, ...(stdin ? { stdin } : {}) });
  if (proc.exitCode !== 0) throw new RunError("environment", `git ${args[0]} failed: ${proc.stderr.toString().trim()}`);
  return proc.stdout.toString().trim();
}

// --- A clean checkout of the base commit --------------------------------------------------------------------------

/** `cwd` is the project's own folder in it, which is not the top one when several products share a repository. */
function addDetachedWorktree(rootDir: string, sha: string, label: string): { cwd: string; remove: () => void } {
  const subdir = path.relative(fs.realpathSync(git(["rev-parse", "--show-toplevel"], rootDir)), fs.realpathSync(rootDir));
  const worktree = path.join(resolveWorktreesDir(), `${label}-${crypto.randomBytes(4).toString("hex")}`);
  const remove = () => {
    runCommand(["git", "worktree", "remove", "--force", worktree], { cwd: rootDir });
    fs.rmSync(worktree, { recursive: true, force: true });
  };
  try {
    git(["worktree", "add", "--detach", worktree, sha], rootDir);
    const cwd = subdir ? resolveConfinedNoSymlink(worktree, subdir, "project folder") : fs.realpathSync(worktree);
    fs.mkdirSync(cwd, { recursive: true });
    return { cwd, remove };
  } catch (err) {
    remove();
    throw err;
  }
}

/** What the code at `baseSha` consists of, most relevant first. Reads only that commit and writes nothing into `rootDir`. */
export function buildPinnedGraphSummary(
  rootDir: string,
  baseSha: string,
  queryText: string,
  maxUtf8Bytes = 4096,
): { markdown: string; digest: string; includedNodes: number; totalNodes: number } {
  const base = addDetachedWorktree(rootDir, baseSha, "goal-graph");
  try {
    return renderRankedContextGraphSummary(collectBuiltinContextGraph(base.cwd), queryText, maxUtf8Bytes);
  } finally {
    base.remove();
  }
}

// --- Drafts -------------------------------------------------------------------------------------------------------

export interface ArchitectDraftPaths {
  draftsDir: string;
  planPath: string;
  verificationPlanPath: string;
  checkersDir: string;
  metaPath: string;
}

export interface DraftChecker extends PinnedCheckerBlob {
  content: string;
}

interface ArchitectDraftMeta {
  runId: string;
  baseSha: string;
  specSha: string;
  verificationPlanSha: string;
  executionPlanSha: string;
  contextGraphDigest: string;
  checkers: PinnedCheckerBlob[];
}

export interface ArchitectDrafts {
  paths: ArchitectDraftPaths;
  meta: ArchitectDraftMeta;
  executionPlan: GoalExecutionPlan;
  verificationPlan: VerificationPlan;
  /** Files that do not exist yet. They have to be committed to the goal's branch when the plan is approved. */
  checkers: DraftChecker[];
}

/** Drafts are in the goal's state folder, outside the repository: nothing in `.sdd/goals/` changes before an approval. */
export function draftPaths(store: GoalStore): ArchitectDraftPaths {
  const draftsDir = path.join(store.stateDir, "drafts");
  return {
    draftsDir,
    planPath: path.join(draftsDir, "plan.yaml"),
    verificationPlanPath: path.join(draftsDir, "verification_plan.yaml"),
    checkersDir: path.join(draftsDir, "checkers"),
    metaPath: path.join(draftsDir, "meta.json"),
  };
}

export function clearArchitectDrafts(store: GoalStore): void {
  fs.rmSync(draftPaths(store).draftsDir, { recursive: true, force: true });
}

function saveArchitectDrafts(store: GoalStore, drafts: Omit<ArchitectDrafts, "paths">): ArchitectDrafts {
  const paths = draftPaths(store);
  clearArchitectDrafts(store);
  fs.mkdirSync(paths.checkersDir, { recursive: true });
  for (const checker of drafts.checkers) {
    atomicWriteFileSync(resolveConfinedNoSymlink(paths.checkersDir, checker.path, "drafts/checkers"), checker.content);
  }
  atomicWriteFileSync(paths.verificationPlanPath, Bun.YAML.stringify(drafts.verificationPlan, null, 2));
  atomicWriteFileSync(paths.planPath, Bun.YAML.stringify(drafts.executionPlan, null, 2));
  // Last, because drafts without it are the leftovers of a crash
  atomicWriteFileSync(paths.metaPath, JSON.stringify(drafts.meta, null, 2));
  return { paths, ...drafts };
}

const blobShaOf = (content: Buffer): string => crypto.createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");

/**
 * The complete drafts, or null when there are none. They are exactly what was validated when they were written: what
 * somebody changed since then is refused, because a person approves what they were shown.
 */
export function readArchitectDrafts(store: GoalStore): ArchitectDrafts | null {
  const paths = draftPaths(store);
  if (!fs.existsSync(paths.metaPath)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(paths.metaPath, "utf8")) as ArchitectDraftMeta;
    const executionPlan = Bun.YAML.parse(fs.readFileSync(paths.planPath, "utf8")) as GoalExecutionPlan;
    const verificationPlan = Bun.YAML.parse(fs.readFileSync(paths.verificationPlanPath, "utf8")) as VerificationPlan;
    if (computeExecutionPlanSha(executionPlan) !== meta.executionPlanSha) throw new Error("plan.yaml was changed");
    if (computeVerificationPlanSha(verificationPlan) !== meta.verificationPlanSha) throw new Error("verification_plan.yaml was changed");
    const checkers = meta.checkers.map((pin): DraftChecker => {
      const content = fs.readFileSync(resolveConfinedNoSymlink(paths.checkersDir, pin.path, "drafts/checkers"));
      if (blobShaOf(content) !== pin.blob_sha) throw new Error(`checkers/${pin.path} was changed`);
      return { ...pin, content: content.toString("utf8") };
    });
    return { paths, meta, executionPlan, verificationPlan, checkers };
  } catch (err) {
    throw new RunError("settings", `The drafts in ${paths.draftsDir} cannot be used: ${messageOf(err)}. Plan the goal again.`);
  }
}

// --- What the Architect answers -----------------------------------------------------------------------------------

interface ArchitectAnswer {
  executionPlan: Record<string, unknown>;
  verificationBindings: unknown[];
  checkers: unknown[];
}

const parsedOrNull = (parse: (text: string) => unknown, text: string): unknown => {
  try {
    return parse(text);
  } catch {
    return null;
  }
};

/** The last fenced block that is an answer, or an answer without a fence. */
function parseArchitectAnswer(text: string): ArchitectAnswer {
  // A fence begins at the start of a line, so one inside the content of a checker, which is escaped or indented, is not one
  const fenced = [...text.matchAll(/^```[^\n`]*\n([\s\S]*?)\n```[ \t]*\r?$/gm)].map((m) => m[1]).reverse();
  for (const candidate of [...fenced, text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1), text]) {
    const answer = parsedOrNull(JSON.parse, candidate) ?? parsedOrNull(Bun.YAML.parse, candidate);
    if (!isRecord(answer) || !isRecord(answer.executionPlan) || !Array.isArray(answer.verificationBindings)) continue;
    const checkers = answer.checkers ?? [];
    if (!Array.isArray(checkers)) throw new RunError("settings", "'checkers' must be a list.");
    return { executionPlan: answer.executionPlan, verificationBindings: answer.verificationBindings, checkers };
  }
  throw new RunError("settings", "The answer has no JSON or YAML object with 'executionPlan' and 'verificationBindings'.");
}

/** The blob of a regular file in a commit, or null when there is no such file. */
function blobAt(rootDir: string, commitSha: string, relPath: string): string | null {
  const [, blobSha] = git(["ls-tree", "-z", commitSha, "--", relPath], rootDir).match(/^100(?:644|755) blob ([0-9a-f]+)\t/) ?? [];
  return blobSha ?? null;
}

function newCheckers(rootDir: string, baseSha: string, raw: unknown[]): DraftChecker[] {
  const checkers: DraftChecker[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.path !== "string" || typeof item.content !== "string" || !item.content) {
      throw new RunError("settings", "Every entry of 'checkers' needs a 'path' and a 'content'.");
    }
    const rel = normalizeSafeRepoRelPath(item.path, "checkers.path");
    const segments = rel.toLowerCase().split("/");
    if (segments.includes(".git") || segments[0] === ".sdd") throw new RunError("settings", `A checker cannot be at '${rel}'.`);
    const clash = checkers.find((c) => `${c.path.toLowerCase()}/`.startsWith(`${segments.join("/")}/`) || `${segments.join("/")}/`.startsWith(`${c.path.toLowerCase()}/`));
    if (clash) throw new RunError("settings", `The checkers '${clash.path}' and '${rel}' cannot both exist.`);
    const blobSha = git(["hash-object", "-w", "--stdin"], rootDir, Buffer.from(item.content, "utf8")).toLowerCase();
    const existing = blobAt(rootDir, baseSha, rel);
    if (existing && existing !== blobSha) {
      throw new RunError("settings", `The checker '${rel}' would replace a file that exists. Use another path for a new checker.`);
    }
    checkers.push({ path: rel, blob_sha: blobSha, content: item.content });
  }
  return checkers;
}

/** What the plan that is in force pins, by path. Not validated: it may belong to an older goal.yaml. */
function bindingsInForce(verificationPlanPath: string): Array<{ outcomeId: string; pins: PinnedCheckerBlob[]; testIds: string[]; raw: Record<string, unknown> }> {
  if (!fs.existsSync(verificationPlanPath)) return [];
  const plan = parsedOrNull(Bun.YAML.parse, fs.readFileSync(verificationPlanPath, "utf8"));
  if (!isRecord(plan) || !Array.isArray(plan.bindings)) throw new RunError("settings", `Cannot read the bindings in ${verificationPlanPath}. Correct or remove that file first.`);
  return plan.bindings.filter(isRecord).map((raw) => ({
    outcomeId: String(raw.outcome_id),
    pins: (Array.isArray(raw.pinned_checkers) ? raw.pinned_checkers : []).filter(isRecord).map((p) => ({ path: String(p.path), blob_sha: String(p.blob_sha) })),
    testIds: (Array.isArray(raw.test_ids) ? raw.test_ids : []).map(String),
    raw,
  }));
}

/**
 * A binding as it goes into the plan: without approvals; with the constraints of the outcome where the Architect left them
 * out; and with the real blobs of its checkers, because an agent that can only read cannot know them.
 */
function completeBinding(raw: unknown, intents: Map<string, GoalOutcomeIntent>, pin: (relPath: string) => PinnedCheckerBlob): unknown {
  if (!isRecord(raw)) return raw;
  const { human_approved: _approved, approved_by: _by, approved_at: _at, pinned_checkers: pins, ...binding } = raw;
  const { min_tests_executed, metric, assertions, fixture_constraints, cacheable_by_tree } = intents.get(String(binding.outcome_id).trim()) ?? {};
  const inherited = Object.entries({ min_tests_executed, metric, assertions, fixture_constraints, cacheable_by_tree }).filter(([, value]) => value !== undefined);
  return {
    ...Object.fromEntries(inherited),
    ...binding,
    ...(Array.isArray(pins) ? { pinned_checkers: pins.map((p: unknown) => pin(String(isRecord(p) ? p.path : p))) } : {}),
  };
}

interface PlanningBase {
  rootDir: string;
  baseSha: string;
  spec: GoalSpec;
  specSha: string;
  deliveryMode: GoalDeliveryMode;
  inForce: ReturnType<typeof bindingsInForce>;
}

function draftFromAnswer(text: string, { rootDir, baseSha, spec, specSha, deliveryMode, inForce }: PlanningBase) {
  const answer = parseArchitectAnswer(text);
  const checkers = newCheckers(rootDir, baseSha, answer.checkers);
  const pin = (rawPath: string): PinnedCheckerBlob => {
    const rel = normalizeSafeRepoRelPath(rawPath, "pinned_checkers.path");
    const blobSha =
      checkers.find((c) => c.path === rel)?.blob_sha ??
      blobAt(rootDir, baseSha, rel) ??
      inForce.flatMap((b) => b.pins).find((p) => p.path === rel)?.blob_sha; // Added by an earlier plan, so only on the goal's branch
    if (!blobSha) throw new RunError("settings", `The pinned checker '${rel}' is neither a file of the base commit nor in 'checkers'.`);
    return { path: rel, blob_sha: blobSha };
  };
  const intents = new Map(spec.expected_outcomes.map((o) => [o.id, o]));
  const bindings = answer.verificationBindings.map((b) => completeBinding(b, intents, pin));
  const verificationPlan = validateVerificationPlan({ schema_version: 1, goal_id: spec.id, spec_sha: specSha, bindings }, spec, specSha);
  const pinned = new Set(verificationPlan.bindings.flatMap((b) => (b.pinned_checkers ?? []).map((p) => p.path)));
  const loose = checkers.filter((c) => !pinned.has(c.path));
  if (loose.length > 0) throw new RunError("settings", `No binding pins the new checker ${loose.map((c) => `'${c.path}'`).join(", ")}, so anyone could change it.`);

  const verificationPlanSha = computeVerificationPlanSha(verificationPlan);
  const executionPlan = validateExecutionPlan(
    { ...answer.executionPlan, schema_version: 1, goal_id: spec.id, spec_sha: specSha, verification_plan_sha: verificationPlanSha, delivery_mode: deliveryMode },
    spec,
    specSha,
    verificationPlanSha,
  );
  return { checkers, verificationPlan, verificationPlanSha, executionPlan, executionPlanSha: computeExecutionPlanSha(executionPlan) };
}

// --- The Architect ------------------------------------------------------------------------------------------------

const architectObjective = (fix: { max_files: number; max_lines: number }): string => `Plan how the goal in the Goal Contract is reached and how every expected outcome is proven. You plan only: change no file and run nothing. A person reads your plan, and the commands in it, before anything of it runs.

Groups of work ("executionPlan.groups"):
- Use ONE group. Split only when parts need different engines, or when one part has to be finished and checked before another can start; say why in the objective of the later group.
- "engine": "direct-fix" for a small change whose files you can name (at most ${fix.max_files} files and ${fix.max_lines} lines; list them in "output_paths"), otherwise "sdd-full". There are no other engines.
- "outcome_ids": which outcomes the group brings about. Every outcome of the contract must be in at least one group.
- "depends_on": [{"from": "<group id>", "reason": "artifact" | "approval" | "mutex", "ref": "<what exactly>"}]. No cycles.
- "file_hints": files worth reading first. Optional per group: "max_files", "max_lines", "undo_tier" ("NO_UNDO", "CLEANUP_UNDO" or "ONE_CLICK_UNDO").
- A new dependency or tool goes into "executionPlan.oss_proposals" with "package", "ecosystem" ("npm", "pip", "cargo" or "binary"), "version" (in quotes), "license", "rationale" and, if known, "publisher", "registry_url" and "integrity".

Proof of the outcomes ("verificationBindings"), exactly one per outcome:
- "verification_kind" is the one in the contract. Thresholds, assertions, fixtures and test counts may be stricter than in the contract, never weaker.
- "argv" is one command as a list, run without a shell. An outcome of kind "human_signoff" has none.
- Kinds "test", "qa_browser", "metric" and "data_reconcile" need a "reporter" ({"kind": "bun-junit" | "junit-xml" | "json-summary", "output_path": "..."}) and "pinned_checkers": the paths of the files that decide the verdict. Name exact "test_ids" where you can.
- Use a check that exists when it proves the outcome. Otherwise write one into "checkers" as {"path", "content"}, at a path that does not exist yet, and pin it.
- Every check is first run on the code as it is now. There it has to run and FAIL AN ASSERTION: one that passes proves nothing, and one that cannot start is refused. So import a module that does not exist yet inside the test, with "await import(...)", not at the top of the file.

Leave out ids of the goal, hashes, the delivery mode and approvals; they are filled in for you.

End with a single fenced json block:
\`\`\`json
{"executionPlan":{"groups":[{"id":"main","title":"...","engine":"sdd-full","objective":"...","output_paths":["src/..."],"file_hints":["src/..."],"outcome_ids":["OUT-1"]}]},"verificationBindings":[{"outcome_id":"OUT-1","verification_kind":"test","argv":["bun","test","tests/new.test.ts","--reporter=junit","--reporter-outfile=out/new.xml"],"test_ids":["does the new thing"],"reporter":{"kind":"bun-junit","output_path":"out/new.xml"},"pinned_checkers":["tests/new.test.ts"]}],"checkers":[{"path":"tests/new.test.ts","content":"..."}]}
\`\`\``;

export interface RunArchitectOptions {
  rootDir: string;
  goalId: string;
  store: GoalStore;
  /** The commit to plan on. A run that has already built something keeps its own. */
  baseSha: string;
  baseBranch: string;
  /** The tool itself. Left out: the one the settings name for the `architect` role. */
  driver?: WorkerDriver;
  driverId?: FactoryDriverId;
  roleDrivers?: Record<string, FactoryDriverId>;
  mockHandler?: MockWorkerHandler;
  preset?: FactoryPresetId;
  model?: RoleFlag;
  effort?: RoleFlag;
  maxCostUsd?: number;
  /** A person's choice, not the Architect's. */
  deliveryMode?: GoalDeliveryMode;
  timeoutMs?: number;
  /** How many answers may be paid for in one go when the ones before cannot be used. */
  maxAttempts?: number;
  withRetries?: (attempt: WorkerDriver) => WorkerDriver;
  now?: () => Date;
  onEvent?: (msg: string) => void;
}

export interface ArchitectResult {
  run: GoalRunRecord;
  drafts: ArchitectDrafts;
}

function ensurePlanningRun(opts: RunArchitectOptions, spec: GoalSpec, specSha: string): GoalRunRecord {
  const { store, baseSha, baseBranch } = opts;
  const existing = store.getRun(spec.id);
  const limitUsd = opts.maxCostUsd ?? spec.policy?.max_cost_usd ?? existing?.limitUsd ?? null;
  if (existing) {
    if (existing.deliveryPhase && existing.deliveryPhase !== "none") {
      throw new RunError("settings", `Goal '${spec.id}' is being delivered (${existing.deliveryPhase}), so it cannot be planned again.`);
    }
    const built = existing.worktreeDir !== null || existing.candidateSha !== null;
    return store.upsertRun({
      ...existing,
      ...(built ? {} : { baseSha, baseBranch }),
      ...(PLANNING_STATUSES.includes(existing.status) ? { status: "PLANNING" as const } : {}),
      limitUsd,
    });
  }
  const at = (opts.now ?? (() => new Date()))().toISOString();
  return store.upsertRun({
    goalId: spec.id,
    runId: `goal-${spec.id}-${crypto.randomBytes(4).toString("hex")}`,
    specSha,
    verificationPlanSha: null,
    planRevision: 1,
    baseBranch,
    baseSha,
    candidateSha: null,
    candidateTreeSha: null,
    verifiedBaseSha: null,
    initiativeId: `goal-${spec.id}`,
    worktreeDir: null,
    branchName: null,
    status: "PLANNING",
    repairsUsed: 0,
    baseRefreshesUsed: 0,
    spentUsd: 0,
    limitUsd,
    problemCode: null,
    problemDetail: null,
    createdAt: at,
    updatedAt: at,
  });
}

/** goal.yaml may name a tool, model and effort for a role; the command line wins when it names the role too. */
const withGoalSetting = (flag: RoleFlag | undefined, value: string | undefined): RoleFlag | undefined =>
  value?.trim() ? { ...flag, roles: { [ARCHITECT]: value.trim(), ...flag?.roles } } : flag;

/**
 * Asks the Architect for a plan and keeps it as a draft for `gate_plan`. Nothing in `.sdd/goals/` changes and no command
 * from the plan is run. An answer that was already paid for is used again; one that cannot be used is asked for again,
 * with the reason. The caller holds the goal's owner lock and has settled the paid calls of an interrupted run.
 */
export async function runArchitectPlanner(opts: RunArchitectOptions): Promise<ArchitectResult> {
  const { store } = opts;
  const rootDir = path.resolve(opts.rootDir);
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 2);
  const { spec, specSha, verificationPlanPath } = loadGoalSpecOnly(rootDir, opts.goalId);
  const project = loadProject(rootDir);
  const inForce = bindingsInForce(verificationPlanPath);
  let run = ensurePlanningRun(opts, spec, specSha);

  const own = spec.role_models?.[ARCHITECT];
  const mainDriverId = opts.driverId ?? project.config.factory?.driver ?? "mock";
  const goalDrivers = own?.driver ? { [ARCHITECT]: own.driver as FactoryDriverId } : {};
  const driver = opts.driver ?? createDriver(resolveRoleDriver(project, ARCHITECT, mainDriverId, { ...goalDrivers, ...opts.roleDrivers }), opts.mockHandler);
  const model = resolveRoleModel(project, ARCHITECT, driver.id, {
    preset: opts.preset,
    model: withGoalSetting(opts.model, own?.model),
    effort: withGoalSetting(opts.effort, own?.effort),
  });

  const terms = [spec.title, spec.goal, ...spec.expected_outcomes.map((o) => o.description), ...(spec.inputs ?? [])].join("\n");
  const graph = buildPinnedGraphSummary(rootDir, run.baseSha, terms);
  const metered = createGoalMeteredDriver({
    driver,
    store,
    runId: run.runId,
    planRevision: run.planRevision,
    groupId: ARCHITECT_GROUP_ID,
    initiativeId: `goal-${spec.id}-architect`,
    limitUsd: run.limitUsd,
    ledger: { rootDir, project: project.config.project.id },
    withRetries: opts.withRetries,
    metadata: { contextGraphDigest: graph.digest },
  });

  // It reads the commit the plan is for, not what happens to lie around in the person's folder
  const base = addDetachedWorktree(rootDir, run.baseSha, `goal-architect-${spec.id}`);
  try {
    const constitutionPath = path.join(base.cwd, ".sdd/constitution.md");
    const context = [
      { label: "Goal Contract (goal.yaml, cannot be changed)", content: Bun.YAML.stringify(spec, null, 2) },
      { label: "Constitution", content: fs.existsSync(constitutionPath) ? fs.readFileSync(constitutionPath, "utf8") : "" },
      { label: "What the code consists of, most relevant first", content: graph.markdown },
      {
        label: "Checks that are approved now (keep their pinned_checkers and test_ids unless they are wrong)",
        content: inForce.length > 0 ? Bun.YAML.stringify(inForce.map((b) => b.raw), null, 2) : "",
      },
    ].filter((block) => block.content.trim());

    let refused: { label: string; content: string } | undefined;
    for (let attempt = 1, paid = 0; ; attempt++) {
      const brief: WorkerBrief = {
        runId: run.runId,
        role: ARCHITECT,
        stage: "planning",
        model: model.model,
        modelChosen: model.chosen,
        effort: model.effort,
        cwd: base.cwd,
        workerPreamblePath: ".sdd/constitution.md",
        pointers: [".sdd/constitution.md"],
        inlineContext: refused ? [...context, refused] : context,
        objective: architectObjective({ max_files: 8, max_lines: 300, ...project.config.governance.fix_limits }), // Same defaults as `sdd fix`
        timeoutMs: opts.timeoutMs ?? timeLimits(project.config.factory, { preset: opts.preset }).agentMs,
        accessMode: "readonly",
        mcpPolicy: project.config.factory?.mcp_policy,
        sandbox: project.config.factory?.sandbox,
      };
      const callsBefore = store.listEffects(run.runId).length;
      const result = await metered.dispatch(brief).catch((err: unknown): WorkerResult => {
        const missing = notInstalled(err, brief);
        if (!missing) throw err;
        return missing;
      });
      if (store.listEffects(run.runId).length > callsBefore) paid++; // Otherwise it is the answer of an earlier run
      if (!result.ok) throw new RunError(agentProblem(result, "agent-failed"), `The Architect did not finish: ${result.error ?? result.summary}`);

      const text = result.rawOutput ?? result.summary;
      try {
        const { executionPlan, verificationPlan, checkers, ...shas } = draftFromAnswer(text, {
          rootDir,
          baseSha: run.baseSha,
          spec,
          specSha,
          deliveryMode: opts.deliveryMode ?? "local_handoff",
          inForce,
        });
        const drafts = saveArchitectDrafts(store, {
          meta: { runId: run.runId, baseSha: run.baseSha, specSha, ...shas, contextGraphDigest: graph.digest, checkers: checkers.map(({ content: _content, ...pin }) => pin) },
          executionPlan,
          verificationPlan,
          checkers,
        });
        run = store.upsertRun({
          ...run,
          spentUsd: store.totalCommittedSpendUsd(run.runId),
          ...(run.status === "PLANNING" ? { status: "PLAN_GATE" as const, problemCode: null, problemDetail: null } : {}),
        });
        return { run, drafts };
      } catch (err) {
        if (!(err instanceof RunError) || err.problem !== "settings") throw err;
        opts.onEvent?.(`[ARCHITECT] The plan cannot be used: ${err.message}`);
        if (paid >= maxAttempts) throw new RunError("agent-failed", `The Architect gave no usable plan. The last problem: ${err.message}`);
        // The number keeps two attempts with the same problem apart, or the second would get the answer of the first
        refused = { label: `Your answer ${attempt} was refused. Correct it and answer in full again`, content: `Problem: ${err.message}\n\nYour answer was:\n${text}` };
      }
    }
  } finally {
    base.remove();
  }
}

// --- gate_plan ----------------------------------------------------------------------------------------------------

export type BaselineClass = "red_as_expected" | "vacuous_already_green" | "broken_baseline";

export interface BaselineProbeResult {
  outcomeId: string;
  classification: BaselineClass;
  detail: string;
}

export interface BaselineProbeReport {
  ok: boolean;
  results: BaselineProbeResult[];
  /** They pass before anything is built, so they do not prove that something was. */
  vacuousOutcomes: string[];
  /** They did not get as far as a verdict. */
  brokenOutcomes: string[];
}

export interface BaselineProbeOptions {
  rootDir: string;
  spec: GoalSpec;
  specSha: string;
  verificationPlan: VerificationPlan;
  baseSha: string;
  ackBaselinePass?: boolean;
  timeoutMs?: number;
}

/** Not a verdict of the checker: it could not be started (126, 127) or was killed by a signal (128 + its number). */
const diedWithoutVerdict = (exitCode: number): boolean => exitCode === 126 || exitCode === 127 || (exitCode > 128 && exitCode < 160);

async function probeBinding(opts: BaselineProbeOptions, binding: VerificationBinding, store: GoalStore): Promise<BaselineProbeResult> {
  const outcomeId = binding.outcome_id;
  const verificationPlanSha = computeVerificationPlanSha(opts.verificationPlan);
  let proof;
  try {
    const verified = await verifyCandidateOutcomes({
      rootDir: opts.rootDir,
      store,
      spec: opts.spec,
      specSha: opts.specSha,
      plan: { ...opts.verificationPlan, bindings: [binding] },
      verificationPlanSha,
      planRevision: 0,
      candidateSha: opts.baseSha,
      noProofCache: true,
      timeoutMs: opts.timeoutMs,
    });
    proof = verified.proofs[0];
  } catch (err) {
    return { outcomeId, classification: "broken_baseline", detail: messageOf(err) };
  }
  if (proof.verdict === "PASS") return { outcomeId, classification: "vacuous_already_green", detail: proof.summary };

  const exitCode = Number(proof.details.exitCode);
  const metric = binding.metric ?? opts.spec.expected_outcomes.find((o) => o.id === outcomeId)?.metric;
  const missed = metric !== undefined && proof.metricValue !== null && !evaluateMetricConstraint(metric, proof.metricValue);
  const reported = binding.reporter !== undefined && binding.reporter.kind !== "none";
  const ran = reported ? proof.testsExecuted > 0 : true;
  // None of it is true when tests are only skipped or missing: then nothing was found to be wrong with the code
  const failed = exitCode !== 0 || proof.testsFailed > 0 || missed;
  const red = proof.verdict === "FAIL" && ran && failed && !diedWithoutVerdict(exitCode);
  return { outcomeId, classification: red ? "red_as_expected" : "broken_baseline", detail: proof.summary };
}

/**
 * Runs every automated check of a draft on the code as it is before the work. A check should fail there. This runs commands
 * that a model wrote, so call it only after a person has seen them. The goal's own proofs are not touched.
 */
export async function probeDraftBaselineOnBase(opts: BaselineProbeOptions): Promise<BaselineProbeReport> {
  git(["rev-parse", "--verify", "--quiet", `${opts.baseSha}^{commit}`], opts.rootDir);
  const results: BaselineProbeResult[] = [];
  // A database of its own. Where it ends up depends on SDD_STATE_DIR, so its folder there is removed as well
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-baseline-"));
  let scratch: GoalStore | undefined;
  try {
    scratch = new GoalStore(scratchDir, path.basename(scratchDir), opts.spec.id);
    for (const binding of opts.verificationPlan.bindings) {
      if (binding.verification_kind !== "human_signoff") results.push(await probeBinding(opts, binding, scratch));
    }
  } finally {
    scratch?.close();
    if (scratch) fs.rmSync(path.dirname(scratch.stateDir), { recursive: true, force: true });
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
  const those = (classification: BaselineClass) => results.filter((r) => r.classification === classification).map((r) => r.outcomeId);
  const vacuousOutcomes = those("vacuous_already_green");
  const brokenOutcomes = those("broken_baseline");
  return { ok: brokenOutcomes.length === 0 && (vacuousOutcomes.length === 0 || opts.ackBaselinePass === true), results, vacuousOutcomes, brokenOutcomes };
}

export interface PromoteDraftsOptions {
  rootDir: string;
  goalId: string;
  store: GoalStore;
  /** The person who approves. */
  actor: string;
  notes?: string;
  /** The person knows that some checks already pass and wants them anyway. */
  ackBaselinePass?: boolean;
  /** Only for a plan in which people judge every outcome. */
  skipBaselineProbe?: boolean;
  /** Refuse a draft that drops or changes a checker or a test id of the plan in force. */
  requirePreserveExistingPins?: boolean;
  /** The person wants those changes. */
  allowPinUpdate?: boolean;
  timeoutMs?: number;
}

export interface PromotedPlan {
  run: GoalRunRecord;
  approval: PlanApprovalRecord;
  executionPlan: GoalExecutionPlan;
  verificationPlan: VerificationPlan;
  /** New files to commit to the goal's branch. */
  checkers: DraftChecker[];
  /** Null when it was skipped. */
  baseline: BaselineProbeReport | null;
}

function changedPins(inForce: ReturnType<typeof bindingsInForce>, draft: VerificationPlan): string[] {
  return inForce.flatMap(({ outcomeId, pins, testIds }) => {
    const binding = draft.bindings.find((b) => b.outcome_id === outcomeId);
    if (!binding) return []; // The person took the outcome out of goal.yaml
    return [
      ...pins.filter((p) => !binding.pinned_checkers?.some((d) => d.path === p.path && d.blob_sha === p.blob_sha.toLowerCase())).map((p) => `${outcomeId}: checker '${p.path}'`),
      ...testIds.filter((id) => !binding.test_ids?.includes(id)).map((id) => `${outcomeId}: test '${id}'`),
    ];
  });
}

/** Puts files back as they were when `work` fails. */
function restoringOnError<T>(files: string[], work: () => T): T {
  const before = files.map((file) => [file, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null] as const);
  try {
    return work();
  } catch (err) {
    for (const [file, content] of before) {
      if (content === null) fs.rmSync(file, { force: true });
      else atomicWriteFileSync(file, content);
    }
    throw err;
  }
}

/**
 * Approves the drafted plan (`gate_plan`): probes its checks, puts it into `.sdd/goals/<id>/` and records in one transaction
 * which plan the run has and who approved it. The next run then finds nothing changed. A crash in between leaves files
 * without an approval, so nothing is built, and approving again finishes the job. The caller holds the goal's owner lock.
 */
export async function promoteArchitectDrafts(opts: PromoteDraftsOptions): Promise<PromotedPlan> {
  const { store } = opts;
  const rootDir = path.resolve(opts.rootDir);
  const actor = opts.actor.trim();
  if (!actor) throw new RunError("settings", "An approval needs the name of the person who gives it.");
  const { spec, specSha, verificationPlanPath } = loadGoalSpecOnly(rootDir, opts.goalId);

  const drafts = readArchitectDrafts(store);
  const planned = store.getRun(spec.id);
  if (!drafts || !planned) throw new RunError("settings", `Goal '${spec.id}' has no drafted plan to approve. Plan it first.`);
  if (planned.deliveryPhase && planned.deliveryPhase !== "none") {
    throw new RunError("settings", `Goal '${spec.id}' is being delivered (${planned.deliveryPhase}), so its plan cannot change.`);
  }
  if (drafts.meta.runId !== planned.runId || drafts.meta.baseSha !== planned.baseSha) {
    throw new RunError("settings", `The drafted plan is for run ${drafts.meta.runId} on ${drafts.meta.baseSha.slice(0, 8)}, not for ${planned.runId} on ${planned.baseSha.slice(0, 8)}. Plan again.`);
  }
  const verificationPlan = validateVerificationPlan(drafts.verificationPlan, spec, specSha);
  const verificationPlanSha = computeVerificationPlanSha(verificationPlan);
  const executionPlan = validateExecutionPlan(drafts.executionPlan, spec, specSha, verificationPlanSha);
  const executionPlanSha = computeExecutionPlanSha(executionPlan);

  if (opts.requirePreserveExistingPins && !opts.allowPinUpdate) {
    const changed = changedPins(bindingsInForce(verificationPlanPath), verificationPlan);
    if (changed.length > 0) throw new RunError("settings", `The drafted plan drops or changes what is pinned now: ${changed.join("; ")}. Allow the update explicitly if you want it.`);
  }

  let baseline: BaselineProbeReport | null = null;
  if (opts.skipBaselineProbe) {
    const automated = verificationPlan.bindings.filter((b) => b.verification_kind !== "human_signoff").map((b) => b.outcome_id);
    if (automated.length > 0) throw new RunError("settings", `The baseline probe can be skipped only when people judge every outcome, but ${automated.join(", ")} has a command.`);
  } else {
    baseline = await probeDraftBaselineOnBase({ rootDir, spec, specSha, verificationPlan, baseSha: planned.baseSha, ackBaselinePass: opts.ackBaselinePass, timeoutMs: opts.timeoutMs });
    const explain = (classification: BaselineClass) => baseline!.results.filter((r) => r.classification === classification).map((r) => `${r.outcomeId}: ${r.detail}`).join("; ");
    if (baseline.brokenOutcomes.length > 0) {
      throw new RunError("outcome-inconclusive", `Not approved: checks that give no verdict on the code as it is now (broken baseline). ${explain("broken_baseline")}`);
    }
    if (!baseline.ok) {
      throw new RunError("settings", `Not approved: checks that already pass before the work, so they prove nothing. ${explain("vacuous_already_green")}. Acknowledge this explicitly (--ack-baseline-pass) if it is what you want.`);
    }
  }
  const acknowledged = baseline?.vacuousOutcomes.length ? `Already green before the work, acknowledged: ${baseline.vacuousOutcomes.join(", ")}.` : undefined;
  const notes = [opts.notes?.trim(), acknowledged].filter(Boolean).join(" ") || null;

  // The store has no transaction over several of its calls to offer, so this borrows its connection
  const { run, approval } = restoringOnError([verificationPlanPath, path.join(path.dirname(verificationPlanPath), "plan.yaml")], () =>
    store["db"]
      .transaction(() => {
        const current = store.getRun(spec.id)!;
        atomicWriteFileSync(verificationPlanPath, Bun.YAML.stringify(verificationPlan, null, 2));
        saveExecutionPlan(rootDir, spec.id, executionPlan, spec, specSha, verificationPlanSha);
        // As the next run will read them
        const bundle = loadGoalBundle(rootDir, spec.id);
        const loaded = loadExecutionPlan(rootDir, spec.id, bundle.spec, bundle.specSha, bundle.verificationPlanSha ?? "");
        if (bundle.specSha !== specSha || bundle.verificationPlanSha !== verificationPlanSha || loaded?.executionPlanSha !== executionPlanSha) {
          throw new RunError("settings", `The files in ${path.dirname(verificationPlanPath)} changed during the approval. Approve again.`);
        }

        const unplanned = current.verificationPlanSha === null && !current.executionPlanSha;
        const changed = current.specSha !== specSha || current.verificationPlanSha !== verificationPlanSha || current.executionPlanSha !== executionPlanSha;
        const updated = store.upsertRun({
          ...current,
          specSha,
          verificationPlanSha,
          executionPlanSha,
          deliveryMode: executionPlan.delivery_mode,
          planRevision: changed && !unplanned ? current.planRevision + 1 : current.planRevision,
          ...(changed ? { candidateSha: null, candidateTreeSha: null, verifiedBaseSha: null } : {}),
          ...(changed || PLANNING_STATUSES.includes(current.status) ? { status: "PREFLIGHT" as const, problemCode: null, problemDetail: null } : {}),
        });
        const recorded = store.recordPlanApproval({
          goalId: spec.id,
          runId: updated.runId,
          gateId: PLAN_GATE_ID,
          planRevision: updated.planRevision,
          specSha,
          verificationPlanSha,
          executionPlanSha,
          actor,
          notes,
        });
        return { run: updated, approval: recorded };
      })
      .immediate(),
  );
  clearArchitectDrafts(store);
  return { run, approval, executionPlan, verificationPlan, checkers: drafts.checkers, baseline };
}
