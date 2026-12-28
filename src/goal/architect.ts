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
import { listAvailableSpecialistLenses } from "../specialist-lenses.ts";
import type { FactoryDriverId, FactoryPresetId, LoadedProject } from "../types.ts";
import { createGoalMeteredDriver } from "./metered-driver.ts";
import { fingerprintRootCause } from "./root-cause.ts";
import { computeExecutionPlanSha, type ExecutionPlanOptions, findModeATransitiveArtifactWarnings, loadExecutionPlan, saveExecutionPlan, validateExecutionPlan } from "./plan.ts";
import {
  computeVerificationPlanSha,
  loadGoalBundle,
  loadGoalSpecOnly,
  normalizeSafeRepoRelPath,
  resolveConfinedNoSymlink,
  resolveGoalDir,
  validateVerificationPlan,
  resolverRefOf,
} from "./spec.ts";
import { resolverBindingJson } from "./resolvers.ts";
import { GoalStore, PLAN_GATE_ID } from "./store.ts";
import { readTruthMapInline, TRUTH_MAP, truthMapPointers } from "./truth-map.ts";
import type {
  GoalDeliveryMode,
  GoalExecutionPlan,
  GoalFrictionMetadata,
  GoalGroupSpec,
  GoalOutcomeIntent,
  GoalRunRecord,
  GoalSpec,
  GoalStatus,
  PinnedCheckerBlob,
  PlanApprovalRecord,
  VerificationBinding,
  VerificationPlan,
} from "./types.ts";
import { type ContainedExecutionContext, ContainerNotRemovedError, sandboxConfigOf, SandboxUnavailableError } from "../sandbox/contained.ts";
import type { GoalUnattendedSpendGuard } from "./unattended-limits.ts";
import { evaluateMetricConstraint, verifyCandidateOutcomes } from "./verification.ts";

const ARCHITECT: GoalRole = "architect";
export const ARCHITECT_GROUP_ID = "__architect__";
export { PLAN_GATE_ID };
/** Nothing is built yet. A run in any other status keeps it while a new plan is drafted. */
const PLANNING_STATUSES: readonly GoalStatus[] = ["PREFLIGHT", "PLANNING", "PLAN_GATE"];

/** For everybody who reads or writes a plan of this project: one that names a lens it does not have is refused. */
export const planOptionsOf = (project: LoadedProject): ExecutionPlanOptions => ({ knownSpecialistLensIds: new Set(listAvailableSpecialistLenses(project).map(({ id }) => id)) });

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function git(args: string[], cwd: string, stdin?: Uint8Array): string {
  const proc = runCommand(["git", ...args], { cwd, ...(stdin ? { stdin } : {}) });
  if (proc.exitCode !== 0) throw new RunError("environment", `git ${args[0]} failed: ${proc.stderr.toString().trim()}`);
  return proc.stdout.toString().trim();
}

// --- Reading only what is inside ----------------------------------------------------------------------------------

const CONSTITUTION = ".sdd/constitution.md";

/** Null when there is no such file. A symlink anywhere in its path below `base` is refused, so nothing outside is read. */
function readConfined(base: string, relPath: string, label: string): string | null {
  const file = resolveConfinedNoSymlink(base, relPath, label);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

/** The files a plan is made from and those it becomes, refused when one of them is behind a symlink. */
function confinedGoalFiles(rootDir: string, goalId: string): { planPath: string; verificationPlanPath: string } {
  const goalDir = resolveGoalDir(rootDir, goalId);
  const files = ["goal.yaml", "verification_plan.yaml", "plan.yaml"].map((name) => path.join(goalDir, name));
  for (const relPath of [CONSTITUTION, TRUTH_MAP, ...files.map((file) => path.relative(rootDir, file))]) resolveConfinedNoSymlink(rootDir, relPath, "planning input");
  return { verificationPlanPath: files[1], planPath: files[2] };
}

/** `inputs` of a goal can be a link or a sentence. The Architect can open those that are files. */
function confineReferenceInputs(base: string, inputs: string[] = []): void {
  for (const input of inputs) {
    let relPath: string;
    try {
      relPath = normalizeSafeRepoRelPath(input, "goal input");
    } catch {
      continue; // Not a path inside the project
    }
    resolveConfinedNoSymlink(base, relPath, "goal input");
  }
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
  const read = (file: string): string => {
    const content = readConfined(store.stateDir, path.relative(store.stateDir, file), "drafts");
    if (content === null) throw new Error(`${path.basename(file)} is missing`);
    return content;
  };
  if (!fs.lstatSync(paths.metaPath, { throwIfNoEntry: false })) return null;
  try {
    const meta = JSON.parse(read(paths.metaPath)) as ArchitectDraftMeta;
    const executionPlan = Bun.YAML.parse(read(paths.planPath)) as GoalExecutionPlan;
    const verificationPlan = Bun.YAML.parse(read(paths.verificationPlanPath)) as VerificationPlan;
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

/** Manifests and lockfiles of package managers. Their changes are approved in `gate_oss_adoption`, never as part of a check. */
const DEPENDENCY_FILE =
  /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml|pyproject\.toml|poetry\.lock|uv\.lock|pipfile(?:\.lock)?|setup\.py|requirements(?:-[^/]*)?\.txt|requirements\/(?:[^/]+\/)*[^/]+\.txt|cargo\.(?:toml|lock)|go\.(?:mod|sum)|gemfile(?:\.lock)?)$/i;

/**
 * The blob of the regular file with exactly this path in a commit, or null when there is no such file. Without
 * `--literal-pathspecs` git takes a path like `:(top)scan.ts` for another file, and a person would approve the wrong name.
 */
function blobAt(rootDir: string, commitSha: string, relPath: string): string | null {
  const listed = git(["--literal-pathspecs", "ls-tree", "-z", commitSha, "--", relPath], rootDir);
  const [, blobSha, returnedPath] = /^100(?:644|755) blob ([0-9a-f]+)\t([^\0]*)\0$/.exec(listed) ?? [];
  return blobSha && returnedPath === relPath ? blobSha : null;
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
    if (DEPENDENCY_FILE.test(rel)) throw new RunError("settings", `The dependency file '${rel}' cannot be a new checker. Propose what you need in 'oss_proposals'.`);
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

/**
 * A pinned dependency file is restored before the check runs, so one that is not the file of the base commit would be a
 * dependency change that `gate_oss_adoption` never sees.
 */
function refuseDependencyPins(rootDir: string, baseSha: string, plan: VerificationPlan): void {
  const pins = plan.bindings.flatMap((b) => b.pinned_checkers ?? []);
  const changed = pins.find((p) => DEPENDENCY_FILE.test(p.path) && blobAt(rootDir, baseSha, p.path) !== p.blob_sha);
  if (changed) throw new RunError("settings", `The pinned dependency file '${changed.path}' is not the one of the base commit. A check cannot change dependencies; propose them in 'oss_proposals'.`);
}

/**
 * The groups of an answer with the real blobs of what their code-nodes pin: files of the base commit, or new ones in
 * `checkers`. A blob that the Architect names itself has to be that one. Whatever else is wrong with a group is for
 * `validateExecutionPlan`, which also refuses manifests and everything in `.git/` and `.sdd/`.
 */
function resolveCodeNodePins(rootDir: string, baseSha: string, groups: unknown, checkers: DraftChecker[]): { groups: unknown; pinned: Set<string> } {
  const pinned = new Set<string>();
  if (!Array.isArray(groups)) return { groups, pinned };
  const what = "code_node.pinned_files";
  const pin = (raw: unknown): PinnedCheckerBlob => {
    const entry = isRecord(raw) ? raw : { path: raw };
    if (typeof entry.path !== "string") throw new RunError("settings", `Every entry of '${what}' needs a path.`);
    const file = normalizeSafeRepoRelPath(entry.path, what);
    const blobSha = checkers.find((c) => c.path === file)?.blob_sha ?? blobAt(rootDir, baseSha, file);
    if (!blobSha) throw new RunError("settings", `The file '${file}' in '${what}' is neither a file of the base commit nor in 'checkers'.`);
    const named = entry.blob_sha;
    if (named !== undefined && named !== null && String(named).toLowerCase() !== blobSha) {
      throw new RunError("settings", `The file '${file}' in '${what}' has the blob ${blobSha}, not '${String(named)}'. Name only its path.`);
    }
    pinned.add(file);
    return { path: file, blob_sha: blobSha };
  };
  const resolved = groups.map((group: unknown) =>
    isRecord(group) && isRecord(group.code_node) && Array.isArray(group.code_node.pinned_files)
      ? { ...group, code_node: { ...group.code_node, pinned_files: group.code_node.pinned_files.map(pin) } }
      : group,
  );
  return { groups: resolved, pinned };
}

/**
 * Before a plan is approved: every file that a code-node pins has to be in git, and to be the one of a commit that the goal
 * builds on or a new checker of the draft. Otherwise the person approves a command without knowing what it runs.
 */
function assertCodeNodePins(rootDir: string, run: GoalRunRecord, plan: GoalExecutionPlan, checkers: DraftChecker[] = []): void {
  // The scripts of a plan that was approved before are only on the goal's branch
  const branch = run.branchName && runCommand(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${run.branchName}^{commit}`], { cwd: rootDir }).stdout.toString().trim();
  const commits = [run.baseSha, ...(branch ? [branch] : [])];
  for (const group of plan.groups) {
    for (const { path: file, blob_sha: blobSha } of group.code_node?.pinned_files ?? []) {
      const refuse = (why: string): never => {
        throw new RunError("settings", `Not approved: the file '${file}' that group '${group.id}' pins ${why}.`);
      };
      const type = runCommand(["git", "cat-file", "-t", blobSha], { cwd: rootDir });
      if (type.exitCode !== 0 || type.stdout.toString().trim() !== "blob") refuse(`is not in git (blob ${blobSha})`);
      const isDrafted = checkers.some((c) => c.path === file && c.blob_sha === blobSha);
      if (!isDrafted && !commits.some((sha) => blobAt(rootDir, sha, file) === blobSha)) refuse(`is another one than was committed (blob ${blobSha})`);
    }
  }
}

type PinnedBinding = { outcomeId: string; pins: PinnedCheckerBlob[]; testIds: string[]; raw: Record<string, unknown> };

/** What a verification plan pins, by path. Not validated: it may belong to an older goal.yaml. */
function bindingsOf(plan: unknown, where: string): PinnedBinding[] {
  if (!isRecord(plan) || !Array.isArray(plan.bindings)) throw new RunError("settings", `Cannot read the bindings in ${where}. Correct or remove that file first.`);
  return plan.bindings.filter(isRecord).map((raw) => ({
    outcomeId: String(raw.outcome_id),
    pins: (Array.isArray(raw.pinned_checkers) ? raw.pinned_checkers : []).filter(isRecord).map((p) => ({ path: String(p.path), blob_sha: String(p.blob_sha) })),
    testIds: (Array.isArray(raw.test_ids) ? raw.test_ids : []).map(String),
    raw,
  }));
}

/** What the plan that is in force pins. */
function bindingsInForce(rootDir: string, verificationPlanPath: string): PinnedBinding[] {
  const content = readConfined(rootDir, path.relative(rootDir, verificationPlanPath), "planning input");
  return content === null ? [] : bindingsOf(parsedOrNull(Bun.YAML.parse, content), verificationPlanPath);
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
  inForce: PinnedBinding[];
  planOptions: ExecutionPlanOptions;
}

/** What is worth another look in an answer, also in one that was refused for something else. */
function warningsAbout(text: string, deliveryMode: GoalDeliveryMode): string[] {
  try {
    return findModeATransitiveArtifactWarnings({ delivery_mode: deliveryMode, groups: parseArchitectAnswer(text).executionPlan.groups as GoalGroupSpec[] });
  } catch {
    return []; // It cannot be read, and that is what it was refused for
  }
}

function draftFromAnswer(text: string, { rootDir, baseSha, spec, specSha, deliveryMode, inForce, planOptions }: PlanningBase) {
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
  refuseDependencyPins(rootDir, baseSha, verificationPlan);
  const pinned = new Set(verificationPlan.bindings.flatMap((b) => (b.pinned_checkers ?? []).map((p) => p.path)));
  const nodes = resolveCodeNodePins(rootDir, baseSha, answer.executionPlan.groups, checkers);
  const loose = checkers.filter((c) => !pinned.has(c.path) && !nodes.pinned.has(c.path));
  if (loose.length > 0) throw new RunError("settings", `No binding pins the new checker ${loose.map((c) => `'${c.path}'`).join(", ")}, so anyone could change it.`);

  const verificationPlanSha = computeVerificationPlanSha(verificationPlan);
  const executionPlan = validateExecutionPlan(
    { ...answer.executionPlan, groups: nodes.groups, schema_version: 1, goal_id: spec.id, spec_sha: specSha, verification_plan_sha: verificationPlanSha, delivery_mode: deliveryMode },
    spec,
    specSha,
    verificationPlanSha,
    planOptions,
  );
  for (const checker of checkers) pinned.add(checker.path); // Also those that only a code-node pins
  const pinnedInScope = executionPlan.groups.flatMap((g) => (g.output_paths ?? []).filter((p) => pinned.has(p)).map((p) => `'${p}' in group '${g.id}'`));
  if (pinnedInScope.length > 0) {
    throw new RunError("settings", `Pinned checker files are immutable after gate_plan and must not be listed in group output_paths: ${pinnedInScope.join(", ")}.`);
  }
  return { checkers, verificationPlan, verificationPlanSha, executionPlan, executionPlanSha: computeExecutionPlanSha(executionPlan) };
}

// --- The Architect ------------------------------------------------------------------------------------------------

const MODE_A_RULES = `
Delivery ("mode_a_prs"): every group becomes a pull request of its own. So here the rule of one group does not hold:
- Make one group for each part that can be reviewed, verified and merged by itself. A group is verified alone, on top of the groups it depends on, before its pull request opens.
- Give every group that changes code at least one entry in "outcome_ids", and only outcomes that hold as soon as this group and those it depends on are in.
- Put an outcome that needs several independent groups together into "executionPlan.whole_goal_outcome_ids". It is verified after all of them are merged.
- "depends_on" decides the order of the pull requests. With "artifact" a group is stacked on the pull request of the group before it. With "approval" or "mutex", and when it needs the artifacts of several independent groups, it waits until those are merged. So prefer a chain or independent groups.
- "code-node" and "poc" groups get no pull request and need no "outcome_ids". A group that depends on one waits until it is completed, and gets its artifact but no code. So when a group needs a "code-node" or "poc" that itself ran on the unmerged pull request of another group, and it needs the commits of that group too, list BOTH in "depends_on".
- New shared checkers in ".sdd/checkers/" belong to a prerequisite group of their own: name them in its "output_paths", and let every group that uses them depend on it with reason "artifact". That group writes them; "checkers" below takes no path in ".sdd/".
`;

const architectObjective = (fix: { max_files: number; max_lines: number }, deliveryMode: GoalDeliveryMode, maxParallelGroups: number, lenses: Array<{ id: string; label: string }>, resolverRefs: string[] = []): string => `Plan how the goal in the Goal Contract is reached and how every expected outcome is proven. You plan only: change no file and run nothing. A person reads your plan, and the commands in it, before anything of it runs.

What you understood ("executionPlan"). The person reads this first, to catch a misunderstanding before they approve:
- "intent_restatement": 1 to 3 sentences in your own words: which problem is solved, for whom, and what is different afterwards.
- "assumptions_and_unknowns": a list of short sentences: every assumption the plan depends on, and every open question that the user has not answered. Do not guess silently.

Groups of work ("executionPlan.groups"):
- ${maxParallelGroups > 1 && deliveryMode !== "mode_a_prs" ? `policy.max_parallel_groups is ${maxParallelGroups}: when the goal naturally splits into independent parts with disjoint "output_paths", split them into parallel "direct-fix" groups (with any dependent wiring group after them via "depends_on"). Otherwise use ONE group.` : `Use ONE group. Split only when parts need different engines, or when one part has to be finished and checked before another can start; say why in the objective of the later group.`} Each group "id" has small letters, digits, "_" and "-" only.
- "engine": "direct-fix" for a small change whose files you can name (at most ${fix.max_files} files and ${fix.max_lines} lines; list them in "output_paths"), otherwise "sdd-full". Two more engines never commit code and take no "output_paths". They leave one document, which a group gets as read-only evidence when it has {"from": "<their id>", "reason": "artifact"} in "depends_on":
  - "code-node" runs one deterministic command that only reads, without any agent and at no cost, for facts that a script can extract or count. What it prints is the document. It needs "code_node": {"argv": ["bun", "scripts/scan.ts"], "pinned_files": ["scripts/scan.ts"], "allow_env": ["NAME"], "env_values": {"NAME": "value"}, "artifact_format": "json" | "markdown"}; only "argv" is required. The command runs without a shell in a throwaway copy of the code, must change no file there, and gets no secrets. Write a new script into "checkers" and list its path in "pinned_files".
  - "poc" lets one agent find out in a disposable scratch copy whether something is feasible. Its code is never merged; only its report is kept. Use it only when the plan depends on an open question that reading the code cannot answer. Optional: "poc": {"artifact_format": "json" | "markdown", "report_path": "..."}.
- NEVER put any "pinned_checkers" path in a group's "output_paths": pinned checkers are immutable verification contracts installed at plan approval, and workers are forbidden from editing them. List only the production files (and any non-pinned test files) the worker should edit.
- "outcome_ids": which outcomes the group brings about. Every outcome of the contract must be in at least one group, or in "executionPlan.whole_goal_outcome_ids": a list, without duplicates, of outcomes that only several groups together bring about.
- "depends_on": [{"from": "<group id>", "reason": "artifact" | "approval" | "mutex", "ref": "<what exactly>"}]. No cycles.
${lenses.length > 0 ? `- "specialist_lenses": optional, a list of ids. The group's builder and its reviewer get the rules of these lenses even when no path matches them. Use one only when the group is really about that subject. There are only these: ${lenses.map(({ id, label }) => `"${id}" (${label})`).join(", ")}.
` : ""}${resolverRefs.length > 0 ? `- "resolver_refs": optional, a list of names from "resolvers" of the Goal Contract: ${resolverRefs.map((ref) => `"${ref}"`).join(", ")}. The agents of the group get what these external systems answer, as read-only evidence. Name one in every group that needs it, or nobody asks it. Not for "code-node". You do not get the answers yourself.
` : ""}- "file_hints": files worth reading first. Optional per group: "max_files", "max_lines", "undo_tier" ("NO_UNDO", "CLEANUP_UNDO" or "ONE_CLICK_UNDO").
- A new dependency or tool goes into "executionPlan.oss_proposals" with "package", "ecosystem" ("npm", "pip", "cargo" or "binary"), "version" (in quotes), "license", "rationale" and, if known, "publisher", "registry_url" and "integrity".
${deliveryMode === "mode_a_prs" ? MODE_A_RULES : ""}
Proof of the outcomes ("verificationBindings"), exactly one per outcome:
- "verification_kind" is the one in the contract. Thresholds, assertions, fixtures and test counts may be stricter than in the contract, never weaker.
- "argv" is one command as a list, run without a shell. An outcome of kind "human_signoff" has none.
- When an outcome tests a live local HTTP/TCP server, attach "service_harness": {"start_argv": ["bun", "src/server.ts"], "readiness_url": "http://127.0.0.1:\${PORT}/health"} (or "readiness_tcp_port": true) instead of spawning the server on a hardcoded port inside the checker script. The harness allocates a free ephemeral port, waits for readiness, injects PORT, SDD_SERVICE_PORT, SDD_SERVICE_URL (base origin like http://127.0.0.1:<port>), SDD_SERVICE_READINESS_URL, and SDD_TRUTH_MAP_PATH (if .sdd/truth-map.md exists), and tears down the entire process group afterward. Use "\${PORT}" in "readiness_url" (never a fixed port number).
- Kinds "test", "qa_browser", "metric" and "data_reconcile" need a "reporter" ({"kind": "bun-junit" | "junit-xml" | "json-summary", "output_path": "..."}) and "pinned_checkers": the paths of the files that decide the verdict. Name exact "test_ids" where you can.
- Use a check that exists when it proves the outcome. Otherwise write one into "checkers" as {"path", "content"}, at a path that does not exist yet, and ALWAYS list that path in "pinned_checkers" on the binding that runs it (including for "command" bindings). A manifest or lockfile, such as package.json, is never a checker.
- Every check is first run on the code as it is now. There it has to run and FAIL AN ASSERTION: one that passes proves nothing, and one that cannot start is refused. So import a module that does not exist yet inside the test, with "await import(...)", not at the top of the file.

Leave out ids of the goal, hashes, the delivery mode and approvals; they are filled in for you.

End with a single fenced json block:
\`\`\`json
{"executionPlan":{"intent_restatement":"...","assumptions_and_unknowns":["Assumed: ...","Open: ..."],"groups":[{"id":"main","title":"...","engine":"sdd-full","objective":"...","output_paths":["src/..."],"file_hints":["src/..."],"outcome_ids":["OUT-1"]}]},"verificationBindings":[{"outcome_id":"OUT-1","verification_kind":"test","argv":["bun","test","tests/new.test.ts","--reporter=junit","--reporter-outfile=out/new.xml"],"test_ids":["does the new thing"],"reporter":{"kind":"bun-junit","output_path":"out/new.xml"},"pinned_checkers":["tests/new.test.ts"]}],"checkers":[{"path":"tests/new.test.ts","content":"..."}]}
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
  /** For planning that nobody watches. */
  unattendedGuard?: GoalUnattendedSpendGuard;
  /** Where the Architect runs. Null: on this computer. */
  contained?: ContainedExecutionContext | null;
  onEvent?: (msg: string) => void;
}

export interface ArchitectResult {
  run: GoalRunRecord;
  drafts: ArchitectDrafts;
}

function ensurePlanningRun(opts: RunArchitectOptions, spec: GoalSpec, specSha: string): GoalRunRecord {
  const { store, baseSha, baseBranch } = opts;
  const existing = store.getRun(spec.id);
  const explicitBudgetCapUsd = opts.maxCostUsd ?? existing?.explicitBudgetCapUsd ?? null;
  // Without a person's own limit, goal.yaml may lower the limit of a run that has started, but not raise it unnoticed
  const known = [existing?.limitUsd, spec.policy?.max_cost_usd].filter((usd): usd is number => typeof usd === "number");
  const limitUsd = explicitBudgetCapUsd ?? (known.length > 0 ? Math.min(...known) : null);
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
      explicitBudgetCapUsd,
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
    explicitBudgetCapUsd,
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
  const { verificationPlanPath } = confinedGoalFiles(rootDir, opts.goalId); // Before anything of it is read
  const { spec, specSha } = loadGoalSpecOnly(rootDir, opts.goalId);
  const project = loadProject(rootDir);
  const lenses = listAvailableSpecialistLenses(project);
  const planOptions = planOptionsOf(project);
  const inForce = bindingsInForce(rootDir, verificationPlanPath);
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
    unattendedGuard: opts.unattendedGuard,
    metadata: { contextGraphDigest: graph.digest },
  });

  // It reads the commit the plan is for, not what happens to lie around in the person's folder
  const base = addDetachedWorktree(rootDir, run.baseSha, `goal-architect-${spec.id}`);
  try {
    // The commit can have symlinks that the person's folder does not have
    const constitution = readConfined(base.cwd, CONSTITUTION, "planning input");
    const truthMap = readTruthMapInline(base.cwd);
    const pointers = [CONSTITUTION, ...truthMapPointers(base.cwd)];
    confineReferenceInputs(base.cwd, spec.inputs);
    const context = [
      { label: "Goal Contract (goal.yaml, cannot be changed)", content: Bun.YAML.stringify(spec, null, 2) },
      { label: "Constitution", content: constitution ?? "" },
      { label: `Product truth map (${TRUTH_MAP}: what exists in the product, and which source wins)`, content: truthMap },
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
        workerPreamblePath: CONSTITUTION,
        pointers,
        inlineContext: refused ? [...context, refused] : context,
        objective: architectObjective({ max_files: 8, max_lines: 300, ...project.config.governance.fix_limits }, opts.deliveryMode ?? "local_handoff", spec.policy?.max_parallel_groups ?? 1, lenses, (spec.resolvers ?? []).map(resolverRefOf)), // Same defaults as `sdd fix`
        timeoutMs: opts.timeoutMs ?? timeLimits(project.config.factory, { preset: opts.preset }).agentMs,
        accessMode: "readonly",
        mcpPolicy: project.config.factory?.mcp_policy,
        ...(opts.contained ? { contained: opts.contained, sandbox: sandboxConfigOf(opts.contained) } : opts.contained === null ? {} : { sandbox: project.config.factory?.sandbox }),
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
          planOptions,
        });
        for (const warning of findModeATransitiveArtifactWarnings(executionPlan)) opts.onEvent?.(`[ARCHITECT] Look at this before you approve: ${warning}`);
        const drafts = saveArchitectDrafts(store, {
          meta: { runId: run.runId, baseSha: run.baseSha, specSha, ...shas, contextGraphDigest: graph.digest, checkers: checkers.map(({ content: _content, ...pin }) => pin) },
          executionPlan,
          verificationPlan,
          checkers,
        });
        run = store.upsertRun({
          ...run,
          spentUsd: store.totalCommittedSpendUsd(run.runId),
          hasEverHadPlan: true,
          ...(run.status === "PLANNING" ? { status: "PLAN_GATE" as const, problemCode: null, problemDetail: null } : {}),
        });
        return { run, drafts };
      } catch (err) {
        if (!(err instanceof RunError) || err.problem !== "settings") throw err;
        opts.onEvent?.(`[ARCHITECT] The plan cannot be used: ${err.message}`);
        if (paid >= maxAttempts) throw new RunError("agent-failed", `The Architect gave no usable plan. The last problem: ${err.message}`);
        // The number keeps two attempts with the same problem apart, or the second would get the answer of the first
        const warnings = warningsAbout(text, opts.deliveryMode ?? "local_handoff").map((warning) => `\n- ${warning}`).join("");
        refused = { label: `Your answer ${attempt} was refused. Correct it and answer in full again`, content: `Problem: ${err.message}${warnings && `\n\nThat is no reason to refuse it, but check it too:${warnings}`}\n\nYour answer was:\n${text}` };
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
  /** Where the checks run. An agent wrote them. Null and left out: on this computer. */
  contained?: ContainedExecutionContext | null;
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
      runId: "baseline-probe", // Of the database that is only for the probe
      candidateSha: opts.baseSha,
      noProofCache: true,
      timeoutMs: opts.timeoutMs,
      contained: opts.contained,
    });
    proof = verified.proofs[0];
  } catch (err) {
    // Says nothing about the check
    if (err instanceof SandboxUnavailableError || err instanceof ContainerNotRemovedError) throw err;
    return { outcomeId, classification: "broken_baseline", detail: messageOf(err) };
  }
  if (proof.verdict === "PASS") return { outcomeId, classification: "vacuous_already_green", detail: proof.summary };

  const [service] = binding.service_harness?.start_argv ?? [];
  if (proof.details.serviceFailed === true && proof.verdict === "FAIL" && service) {
    // It ended or could not be started, which is what a service does that nobody has built yet. But no code brings a missing tool
    const missingTool = !service.includes("/") && (opts.contained ? /executable file not found|\b(?:126|127)\b/.test(proof.summary) : !Bun.which(service));
    return { outcomeId, classification: missingTool ? "broken_baseline" : "red_as_expected", detail: proof.summary };
  }
  const exitCode = Number(proof.details.exitCode);
  const metric = binding.metric ?? opts.spec.expected_outcomes.find((o) => o.id === outcomeId)?.metric;
  const missed = metric !== undefined && proof.metricValue !== null && !evaluateMetricConstraint(metric, proof.metricValue);
  const reported = binding.reporter !== undefined && binding.reporter.kind !== "none";
  // Another test that fails says nothing about the ones that have to prove the outcome
  const reasons = Array.isArray(proof.details.reasons) ? proof.details.reasons.map(String) : [];
  const notRun = (binding.test_ids ?? []).filter((id) => !reported || reasons.some((r) => r.startsWith(`Required test ID '${id}' did not execute`)));
  const ran = notRun.length === 0 && (!reported || proof.testsExecuted > 0);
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

export interface ApprovePlanOptions {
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
  /**
   * Refuse a draft that drops or changes a checker or a test id of the verification_plan.yaml that is there now. What was
   * approved last is always compared, for a draft and for a plan written by hand.
   */
  requirePreserveExistingPins?: boolean;
  /** The person wants those changes. */
  allowPinUpdate?: boolean;
  timeoutMs?: number;
  /** Where the checks of the plan are tried out. Null and left out: on this computer. */
  contained?: ContainedExecutionContext | null;
}

export interface PromoteDraftsOptions extends ApprovePlanOptions {
  /**
   * Puts the new checkers on the goal's branch. It runs before anything is approved: when it throws, the drafts are still
   * there, nothing is recorded, and approving again tries once more. So it has to cope with checkers it already installed.
   */
  installCheckers?: (checkers: Array<{ relPath: string; content: string }>) => void | Promise<void>;
}

export interface PromotedPlan {
  run: GoalRunRecord;
  approval: PlanApprovalRecord;
  executionPlan: GoalExecutionPlan;
  verificationPlan: VerificationPlan;
  /** New files for the goal's branch. The caller commits them, unless it gave `installCheckers`. */
  checkers: DraftChecker[];
  /** Null when it was skipped. */
  baseline: BaselineProbeReport | null;
}

function changedPins(inForce: PinnedBinding[], draft: VerificationPlan): string[] {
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

/** A plan that passed every check of `gate_plan` and only has to be recorded. */
interface CheckedPlan {
  spec: GoalSpec;
  specSha: string;
  verificationPlan: VerificationPlan;
  verificationPlanSha: string;
  executionPlan: GoalExecutionPlan;
  executionPlanSha: string;
}

/** What has to be true before either kind of plan can be approved. */
function openGate(opts: ApprovePlanOptions) {
  const rootDir = path.resolve(opts.rootDir);
  const actor = opts.actor.trim();
  if (!actor) throw new RunError("settings", "An approval needs the name of the person who gives it.");
  const files = confinedGoalFiles(rootDir, opts.goalId);
  const { spec, specSha } = loadGoalSpecOnly(rootDir, opts.goalId);
  const run = opts.store.getRun(spec.id);
  if (run?.deliveryPhase && run.deliveryPhase !== "none") {
    throw new RunError("settings", `Goal '${spec.id}' is being delivered (${run.deliveryPhase}), so its plan cannot change.`);
  }
  // Before any check runs: a question that this computer cannot ask is no plan to approve
  return { rootDir, actor, files, spec, specSha, run, planOptions: planOptionsOf(loadProject(rootDir)), resolverBinding: resolverBindingJson(spec, rootDir) };
}

/** Keeps that a person changed the files of a plan by hand: `after` is what they made of `before`. */
export function recordPlanEdit(store: GoalStore, before: GoalRunRecord, after: Pick<GoalRunRecord, "specSha" | "verificationPlanSha" | "executionPlanSha" | "planRevision">, planChange: GoalFrictionMetadata["planChange"]): void {
  if (before.verificationPlanSha === null && !before.executionPlanSha) return; // The first plan is no correction
  const differs = (field: "specSha" | "verificationPlanSha" | "executionPlanSha") => (before[field] ?? null) !== (after[field] ?? null);
  store.recordFrictionEvent({
    goalId: before.goalId, runId: before.runId, eventKind: "plan_edit", problemCode: before.problemCode, preventableAt: "plan",
    metadata: { planChange, planRevision: after.planRevision, specChanged: differs("specSha"), verificationPlanChanged: differs("verificationPlanSha"), executionPlanChanged: differs("executionPlanSha") },
  });
}

/** `gate_plan` refused a plan, or a person let one through that it would have refused. */
function recordGateFriction(store: GoalStore, run: GoalRunRecord, plan: CheckedPlan, eventKind: "gate_plan_rejection" | "pin_override", reason: GoalFrictionMetadata["reason"], detail: string, outcomeCount?: number): void {
  const isAboutPins = reason === "pin_changed" || reason === "pin_update_allowed";
  const cause = fingerprintRootCause({ summary: detail, problemCode: isAboutPins ? "pin" : null });
  store.recordFrictionEvent({
    goalId: run.goalId, runId: run.runId, eventKind, problemCode: reason === "baseline_broken" ? "outcome-inconclusive" : "settings",
    // A check that proves nothing, or a pin that moved, is a matter of the checker, whatever its output says
    rootCauseFingerprint: cause.fingerprint, rootCauseCategory: cause.category, preventableAt: "checker",
    metadata: { reason, outcomeCount, subjectSha: plan.executionPlanSha },
  });
}

/** What a person let through. It is kept with the approval, and not when that fails. */
type Override = { reason: "baseline_acknowledged" | "pin_update_allowed"; detail: string; outcomeCount?: number };

/** Refuses a plan that drops or changes a pin. When a person allowed that, it says what they allowed, or null when there was nothing. */
function checkPins(opts: ApprovePlanOptions, run: GoalRunRecord, plan: CheckedPlan, before: () => PinnedBinding[]): Override | null {
  try {
    assertPinsKept(before(), plan.verificationPlan);
    return null;
  } catch (err) {
    // Also when nobody can tell what was pinned before
    if (opts.allowPinUpdate) return { reason: "pin_update_allowed", detail: messageOf(err) };
    if (!(err instanceof RunError)) throw err;
    recordGateFriction(opts.store, run, plan, "gate_plan_rejection", "pin_changed", err.message);
    throw err;
  }
}

function assertPinsKept(before: PinnedBinding[], verificationPlan: VerificationPlan): void {
  const changed = [...new Set(changedPins(before, verificationPlan))];
  if (changed.length > 0) throw new RunError("settings", `The plan drops or changes what is pinned now: ${changed.join("; ")}. Allow the update explicitly (--allow-pin-update) if you want it.`);
}

async function probeForApproval(opts: ApprovePlanOptions, rootDir: string, plan: CheckedPlan, run: GoalRunRecord): Promise<BaselineProbeReport | null> {
  const { spec, specSha, verificationPlan } = plan;
  const { baseSha } = run;
  if (opts.skipBaselineProbe) {
    const automated = verificationPlan.bindings.filter((b) => b.verification_kind !== "human_signoff").map((b) => b.outcome_id);
    if (automated.length > 0) throw new RunError("settings", `The baseline probe can be skipped only when people judge every outcome, but ${automated.join(", ")} has a command.`);
    return null;
  }
  const baseline = await probeDraftBaselineOnBase({ rootDir, spec, specSha, verificationPlan, baseSha, ackBaselinePass: opts.ackBaselinePass, timeoutMs: opts.timeoutMs, contained: opts.contained });
  const explain = (classification: BaselineClass) => baseline.results.filter((r) => r.classification === classification).map((r) => `${r.outcomeId}: ${r.detail}`).join("; ");
  if (baseline.brokenOutcomes.length > 0) {
    recordGateFriction(opts.store, run, plan, "gate_plan_rejection", "baseline_broken", explain("broken_baseline"), baseline.brokenOutcomes.length);
    throw new RunError("outcome-inconclusive", `Not approved: checks that give no verdict on the code as it is now (broken baseline). ${explain("broken_baseline")}`);
  }
  if (!baseline.ok) {
    recordGateFriction(opts.store, run, plan, "gate_plan_rejection", "baseline_vacuous", explain("vacuous_already_green"), baseline.vacuousOutcomes.length);
    throw new RunError("settings", `Not approved: checks that already pass before the work, so they prove nothing. ${explain("vacuous_already_green")}. Acknowledge this explicitly (--ack-baseline-pass) if it is what you want.`);
  }
  return baseline;
}

/**
 * Records in one transaction which plan the run has and who approved it. `writeFiles` puts the plan where the next run
 * reads it; either way it has to be there afterwards.
 */
function recordApprovedPlan(
  opts: ApprovePlanOptions,
  { rootDir, actor, planOptions, resolverBinding }: { rootDir: string; actor: string; planOptions: ExecutionPlanOptions; resolverBinding: string | null },
  plan: CheckedPlan,
  planned: GoalRunRecord,
  baseline: BaselineProbeReport | null,
  pins: Override | null,
  /** Left out: a person wrote the plan, and it is in its place already. */
  writeFiles?: () => void,
): { run: GoalRunRecord; approval: PlanApprovalRecord } {
  const { store } = opts;
  const { spec, specSha, verificationPlanSha, executionPlanSha } = plan;
  const acknowledged = baseline?.vacuousOutcomes.length ? `Already green before the work, acknowledged: ${baseline.vacuousOutcomes.join(", ")}.` : undefined;
  const notes = [opts.notes?.trim(), acknowledged].filter(Boolean).join(" ") || null;
  return store.transaction(() => {
    const current = store.getRun(spec.id);
    if (current?.runId !== planned.runId || current.baseSha !== planned.baseSha) throw new RunError("settings", `The run of goal '${spec.id}' changed during the approval. Approve again.`);
    writeFiles?.();
    // As the next run will read them
    confinedGoalFiles(rootDir, spec.id);
    const bundle = loadGoalBundle(rootDir, spec.id);
    const loaded = loadExecutionPlan(rootDir, spec.id, bundle.spec, bundle.specSha, bundle.verificationPlanSha ?? "", planOptions);
    if (bundle.specSha !== specSha || bundle.verificationPlanSha !== verificationPlanSha || loaded?.executionPlanSha !== executionPlanSha) {
      throw new RunError("settings", `The files in ${bundle.goalDir} changed during the approval. Approve again.`);
    }

    const unplanned = current.verificationPlanSha === null && !current.executionPlanSha;
    const changed = current.specSha !== specSha || current.verificationPlanSha !== verificationPlanSha || current.executionPlanSha !== executionPlanSha;
    const run = store.upsertRun({
      ...current,
      specSha,
      verificationPlanSha,
      executionPlanSha,
      hasEverHadPlan: true,
      deliveryMode: plan.executionPlan.delivery_mode,
      planRevision: changed && !unplanned ? store.nextPlanRevision(current.runId) : current.planRevision,
      ...(changed ? { candidateSha: null, candidateTreeSha: null, verifiedBaseSha: null } : {}),
      // A repair that was started for the plan before must not go on with what that plan allowed
      ...(changed || PLANNING_STATUSES.includes(current.status) ? { status: "PREFLIGHT" as const, activeRepairJson: null, problemCode: null, problemDetail: null } : {}),
    });
    if (!writeFiles && changed) recordPlanEdit(store, current, run, "edited");
    const vacuous = baseline?.vacuousOutcomes ?? [];
    const overrides: Override[] = [...(pins ? [pins] : []), ...(vacuous.length > 0 ? [{ reason: "baseline_acknowledged" as const, detail: "checks that already pass before the work", outcomeCount: vacuous.length }] : [])];
    for (const { reason, detail, outcomeCount } of overrides) recordGateFriction(store, run, plan, "pin_override", reason, detail, outcomeCount);
    const approval = store.recordPlanApproval({
      goalId: spec.id,
      runId: run.runId,
      gateId: PLAN_GATE_ID,
      planRevision: run.planRevision,
      specSha,
      verificationPlanSha,
      executionPlanSha,
      baseSha: run.baseSha,
      verificationPlanJson: JSON.stringify(plan.verificationPlan),
      bindingJson: resolverBinding,
      actor,
      notes,
    });
    return { run, approval };
  });
}

/**
 * Approves the drafted plan (`gate_plan`): probes its checks, installs its new checkers, puts it into `.sdd/goals/<id>/`,
 * and records in one transaction which plan the run has and who approved it. The next run then finds nothing changed. The
 * drafts are removed last. So whatever fails or crashes before the approval leaves them, nothing is built without one, and
 * approving again finishes the job. The caller holds the goal's owner lock.
 */
export async function promoteArchitectDrafts(opts: PromoteDraftsOptions): Promise<PromotedPlan> {
  const { store } = opts;
  const gate = openGate(opts);
  const { rootDir, files, spec, specSha, run: planned, planOptions } = gate;

  const drafts = readArchitectDrafts(store);
  if (!drafts || !planned) throw new RunError("settings", `Goal '${spec.id}' has no drafted plan to approve. Plan it first.`);
  if (drafts.meta.runId !== planned.runId || drafts.meta.baseSha !== planned.baseSha) {
    throw new RunError("settings", `The drafted plan is for run ${drafts.meta.runId} on ${drafts.meta.baseSha.slice(0, 8)}, not for ${planned.runId} on ${planned.baseSha.slice(0, 8)}. Plan again.`);
  }
  const verificationPlan = validateVerificationPlan(drafts.verificationPlan, spec, specSha);
  const verificationPlanSha = computeVerificationPlanSha(verificationPlan);
  const executionPlan = validateExecutionPlan(drafts.executionPlan, spec, specSha, verificationPlanSha, planOptions);
  const plan: CheckedPlan = { spec, specSha, verificationPlan, verificationPlanSha, executionPlan, executionPlanSha: computeExecutionPlanSha(executionPlan) };

  refuseDependencyPins(rootDir, planned.baseSha, verificationPlan);
  assertCodeNodePins(rootDir, planned, executionPlan, drafts.checkers);
  const pins = checkPins(opts, planned, plan, () => {
    // The file alone does not say what was approved: anyone can delete or change it
    const live = opts.requirePreserveExistingPins ? bindingsInForce(rootDir, files.verificationPlanPath) : [];
    return [...live, ...bindingsApproved(opts, rootDir, planned, verificationPlanSha, files.verificationPlanPath)];
  });
  const baseline = await probeForApproval(opts, rootDir, plan, planned);

  if (drafts.checkers.length > 0) await opts.installCheckers?.(drafts.checkers.map(({ path: relPath, content }) => ({ relPath, content })));

  confinedGoalFiles(rootDir, spec.id); // The commands of the plan have run since it was checked
  const recorded = restoringOnError([files.verificationPlanPath, files.planPath], () =>
    recordApprovedPlan(opts, gate, plan, planned, baseline, pins, () => {
      atomicWriteFileSync(files.verificationPlanPath, Bun.YAML.stringify(verificationPlan, null, 2));
      saveExecutionPlan(rootDir, spec.id, executionPlan, spec, specSha, verificationPlanSha, planOptions);
    }),
  );
  clearArchitectDrafts(store);
  return { ...recorded, executionPlan, verificationPlan, checkers: drafts.checkers, baseline };
}

/**
 * What was pinned before the files or the draft at hand: in the plan that was approved last, or else in the commit the run
 * starts from.
 */
function bindingsApproved({ store }: ApprovePlanOptions, rootDir: string, run: GoalRunRecord, verificationPlanSha: string, verificationPlanPath: string): PinnedBinding[] {
  const approved = store.latestPlanApproval(run.runId);
  if (approved) {
    if (approved.verificationPlanSha === verificationPlanSha) return [];
    if (!approved.verificationPlanJson) {
      throw new RunError("settings", "The verification plan changed, and the approval before it does not say what was pinned. Allow the update explicitly (--allow-pin-update) if you want it.");
    }
    return bindingsOf(JSON.parse(approved.verificationPlanJson), "the plan that was approved last");
  }
  const relPath = path.relative(rootDir, verificationPlanPath);
  const committed = runCommand(["git", "show", `${run.baseSha}:./${relPath}`], { cwd: rootDir });
  return committed.exitCode === 0 ? bindingsOf(parsedOrNull(Bun.YAML.parse, committed.stdout.toString()), `${relPath} of ${run.baseSha.slice(0, 8)}`) : [];
}

/**
 * Approves (`gate_plan`) the plan.yaml that a person wrote or changed in `.sdd/goals/<id>/`, with the same checks as for a
 * draft of the Architect. The files stay as the person wrote them. The caller holds the goal's owner lock.
 */
export async function approveManualExecutionPlan(opts: ApprovePlanOptions): Promise<PromotedPlan> {
  const gate = openGate(opts);
  const { rootDir, files, spec, specSha, run: planned, planOptions } = gate;
  if (readArchitectDrafts(opts.store)) throw new RunError("settings", `Goal '${spec.id}' has a drafted plan. Approve or discard that one first.`);
  if (!planned) throw new RunError("settings", `Goal '${spec.id}' has no run yet, so nobody knows which code the plan is for. Run it first; it stops at this gate.`);
  const { verificationPlan, verificationPlanSha } = loadGoalBundle(rootDir, spec.id);
  if (!verificationPlan || !verificationPlanSha) throw new RunError("settings", `Goal '${spec.id}' has no verification_plan.yaml, so nothing says how its outcomes are proven.`);
  const loaded = loadExecutionPlan(rootDir, spec.id, spec, specSha, verificationPlanSha, planOptions);
  if (!loaded) throw new RunError("settings", `Goal '${spec.id}' has neither a drafted plan nor a plan.yaml to approve.`);
  const plan: CheckedPlan = { spec, specSha, verificationPlan, verificationPlanSha, executionPlan: loaded.plan, executionPlanSha: loaded.executionPlanSha };
  assertCodeNodePins(rootDir, planned, loaded.plan);

  const pins = checkPins(opts, planned, plan, () => bindingsApproved(opts, rootDir, planned, verificationPlanSha, files.verificationPlanPath));
  const baseline = await probeForApproval(opts, rootDir, plan, planned);
  return { ...recordApprovedPlan(opts, gate, plan, planned, baseline, pins), executionPlan: loaded.plan, verificationPlan, checkers: [], baseline };
}

/** `gate_plan` for whatever waits there: the Architect's draft, or without one the plan.yaml of a person. */
export const approveExecutionPlan = (opts: PromoteDraftsOptions): Promise<PromotedPlan> =>
  readArchitectDrafts(opts.store) ? promoteArchitectDrafts(opts) : approveManualExecutionPlan(opts);
