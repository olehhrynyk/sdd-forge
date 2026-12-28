import fs from "node:fs";
import { atomicWriteFileSync } from "../factory/concurrency.ts";
import { LOCKFILES } from "../factory/lockfiles.ts";
import { RunError } from "../factory/problems.ts";
import { foldProtectedPath, IMMUTABLE_GOVERNANCE_TARGETS } from "../factory/scope-guard.ts";
import { isArtifactOnlyEngine, MAX_ARTIFACT_BYTES } from "./engines/artifacts.ts";
import { hasPathSegment, MAX_CODE_NODE_TIMEOUT_MS, validateCodeNodeEnv } from "./engines/code-node.ts";
import { canonicalJson, confinedGoalFile, normalizeSafeRepoRelPath, resolverRefOf, sha256Text } from "./spec.ts";
import { DEFAULT_GROUP_ID } from "./store.ts";
import type {
  CodeNodeSpec,
  GoalDeliveryMode,
  GoalExecutionPlan,
  GoalGroupDependency,
  GoalGroupEngine,
  GoalGroupRecord,
  GoalGroupSpec,
  GoalOssProposal,
  GoalOutcomeIntent,
  GoalSpec,
  ModeAGroupExecutionBaseResolution,
  ModeAGroupTargetResolution,
  PinnedCheckerBlob,
  PocSpec,
  VerificationBinding,
} from "./types.ts";

const DELIVERY_MODES: readonly GoalDeliveryMode[] = ["local_handoff", "mode_b_pr", "mode_a_prs"];
const ENGINES: readonly GoalGroupEngine[] = ["sdd-full", "direct-fix", "code-node", "poc"];
const ARTIFACT_FORMATS: ReadonlyArray<NonNullable<CodeNodeSpec["artifact_format"]>> = ["json", "markdown"];
const REASONS: ReadonlyArray<GoalGroupDependency["reason"]> = ["artifact", "approval", "mutex"];
const ECOSYSTEMS: ReadonlyArray<GoalOssProposal["ecosystem"]> = ["npm", "pip", "cargo", "binary"];
const UNDO_TIERS: ReadonlyArray<NonNullable<GoalGroupSpec["undo_tier"]>> = ["NO_UNDO", "CLEANUP_UNDO", "ONE_CLICK_UNDO"];
/** A group's id becomes part of folder, branch and initiative names. The loader takes no dots or capitals in an initiative. */
const GROUP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const LENS_ID_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export interface ExecutionPlanOptions {
  /** The lenses of the project (`listAvailableSpecialistLenses`). With it, a plan that names another one is refused. */
  knownSpecialistLensIds?: ReadonlySet<string>;
}

export interface LoadedExecutionPlan {
  planPath: string;
  plan: GoalExecutionPlan;
  executionPlanSha: string;
}

const refuse = (message: string): never => {
  throw new RunError("settings", `plan.yaml: ${message}`);
};

function record(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return refuse(`${what} must be an object.`);
  return value as Record<string, unknown>;
}

function text(value: unknown, what: string): string {
  // Not converted: YAML reads `version: 1.10` as the number 1.1
  if (typeof value !== "string" || !value.trim()) return refuse(`${what} must be a non-empty string${typeof value === "number" ? ` (put ${value} in quotes)` : ""}.`);
  return value.trim();
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  return allowed.find((a) => a === value) ?? refuse(`${what} '${String(value)}' is not supported. Use ${allowed.join(" or ")}.`);
}

/** Absent, or `null` as in a YAML key without a value: an empty list. */
function list(value: unknown, what: string): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : refuse(`${what} must be a list.`);
}

const paths = (value: unknown, what: string): string[] => [...new Set(list(value, what).map((p) => normalizeSafeRepoRelPath(text(p, `an entry of ${what}`), what)))];

function positiveInteger(value: unknown, what: string, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return refuse(`${what} must be a positive whole number.`);
  return value <= max ? value : refuse(`${what} must be at most ${max}, not ${value}.`);
}

const isGiven = (value: unknown): boolean => value !== undefined && value !== null;

/** Two ids that differ only in case would share a folder on macOS and Windows. */
const idKey = (id: string): string => id.trim().toLowerCase();

function validateOssProposal(raw: unknown, index: number): GoalOssProposal {
  const what = `oss_proposals[${index}]`;
  const o = record(raw, what);
  const optional = (field: "publisher" | "registry_url" | "integrity") => (o[field] === undefined || o[field] === null ? {} : { [field]: text(o[field], `${what}.${field}`) });
  return {
    package: text(o.package, `${what}.package`),
    ecosystem: oneOf(o.ecosystem, ECOSYSTEMS, `${what}.ecosystem`),
    version: text(o.version, `${what}.version`),
    license: text(o.license, `${what}.license`),
    ...optional("publisher"),
    ...optional("registry_url"),
    ...optional("integrity"),
    rationale: text(o.rationale, `${what}.rationale`),
  };
}

function validateGroupId(raw: unknown): string {
  const id = text(raw, "the id of a group");
  if (idKey(id) === DEFAULT_GROUP_ID || id.startsWith("__")) return refuse(`group id '${id}' is reserved.`);
  return GROUP_ID_RE.test(id) ? id : refuse(`invalid group id '${id}'. Use small letters, digits, '_' or '-'.`);
}

function validatePinnedFiles(raw: unknown, what: string): PinnedCheckerBlob[] {
  const pinned = list(raw, what).map((item): PinnedCheckerBlob => {
    const entry = record(item, `an entry of ${what}`);
    const file = normalizeSafeRepoRelPath(text(entry.path, `path of an entry of ${what}`), what);
    if (hasPathSegment(file, [".git", ".sdd"])) return refuse(`${what} cannot have '${file}': nothing in .git/ or .sdd/ can be replaced.`);
    if (isDependencyFile(file)) return refuse(`${what} cannot have the dependency file '${file}'.`);
    const sha = text(entry.blob_sha, `blob_sha of '${file}' in ${what}`).toLowerCase();
    return /^[0-9a-f]{40}$/.test(sha) ? { path: file, blob_sha: sha } : refuse(`blob_sha '${sha}' of '${file}' in ${what} is not a git blob SHA (40 hex digits).`);
  });
  const twice = pinned.find((p, i) => pinned.findIndex((q) => foldProtectedPath(q.path) === foldProtectedPath(p.path)) !== i);
  return twice ? refuse(`${what} names '${twice.path}' twice.`) : pinned;
}

const artifactFormat = (raw: unknown, what: string) => (isGiven(raw) ? { artifact_format: oneOf(raw, ARTIFACT_FORMATS, `artifact_format of ${what}`) } : {});
function maxOutputBytes(raw: unknown, what: string): { max_output_bytes?: number } {
  const bytes = positiveInteger(raw, `max_output_bytes of ${what}`, MAX_ARTIFACT_BYTES);
  return bytes === undefined ? {} : { max_output_bytes: bytes };
}

/** Approving the plan runs this command, so nothing in it is corrected silently. */
function validateCodeNode(raw: unknown, group: string): CodeNodeSpec {
  const what = `code_node of ${group}`;
  const node = record(raw, what);
  const argv = list(node.argv, `argv of ${what}`).map((arg): string => {
    if (typeof arg !== "string") return refuse(`argv of ${what} must have only strings${typeof arg === "number" ? ` (put ${arg} in quotes)` : ""}.`);
    return arg.includes("\0") ? refuse(`argv of ${what} has a null character.`) : arg;
  });
  if (!argv[0]?.trim()) refuse(`argv of ${what} must begin with the program to run.`);
  const pinned = validatePinnedFiles(node.pinned_files, `pinned_files of ${what}`);
  const allowEnv = [...new Set(list(node.allow_env, `allow_env of ${what}`).map((name) => text(name, `an entry of allow_env of ${what}`)))];
  const envValues = isGiven(node.env_values) ? (record(node.env_values, `env_values of ${what}`) as Record<string, string>) : {};
  try {
    validateCodeNodeEnv(allowEnv, envValues);
  } catch (err) {
    refuse(`${what}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const timeoutMs = positiveInteger(node.timeout_ms, `timeout_ms of ${what}`, MAX_CODE_NODE_TIMEOUT_MS);
  return {
    argv,
    ...(pinned.length > 0 ? { pinned_files: pinned } : {}),
    ...(allowEnv.length > 0 ? { allow_env: allowEnv } : {}),
    ...(Object.keys(envValues).length > 0 ? { env_values: { ...envValues } } : {}),
    ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
    ...artifactFormat(node.artifact_format, what),
    ...maxOutputBytes(node.max_output_bytes, what),
  };
}

function validatePoc(raw: unknown, group: string): PocSpec {
  const what = `poc of ${group}`;
  const poc = record(raw, what);
  const reportPath = isGiven(poc.report_path) ? normalizeSafeRepoRelPath(text(poc.report_path, `report_path of ${what}`), `report_path of ${what}`) : undefined;
  if (reportPath && hasPathSegment(reportPath, [".git"])) refuse(`report_path of ${what} cannot be in .git/.`);
  return { ...artifactFormat(poc.artifact_format, what), ...maxOutputBytes(poc.max_output_bytes, what), ...(reportPath ? { report_path: reportPath } : {}) };
}

function validateLenses(raw: unknown, group: string, known?: ReadonlySet<string>): string[] {
  const what = `specialist_lenses of ${group}`;
  const ids = list(raw, what).map((entry) => text(entry, `an entry of ${what}`));
  for (const [i, id] of ids.entries()) {
    if (!LENS_ID_RE.test(id)) refuse(`${what} has the invalid id '${id}'. Use small letters, digits, '_' or '-'.`);
    if (ids.indexOf(id) !== i) refuse(`${what} names '${id}' twice.`);
    if (known && !known.has(id)) refuse(`${what} names '${id}', which this project does not have. It has: ${[...known].sort().join(", ") || "none"}.`);
  }
  return ids;
}

/** The answers that the agents of a group get. Whoever is not asked for in goal.yaml, which a person wrote, is not asked. */
function validateResolverRefs(raw: unknown, group: string, engine: GoalGroupEngine, spec: GoalSpec): string[] {
  const what = `resolver_refs of ${group}`;
  const refs = list(raw, what).map((entry) => text(entry, `an entry of ${what}`));
  const known = (spec.resolvers ?? []).map(resolverRefOf);
  for (const [i, ref] of refs.entries()) {
    if (refs.indexOf(ref) !== i) refuse(`${what} names '${ref}' twice.`);
    if (!known.includes(ref)) refuse(`${what} names '${ref}', which is not in resolvers of goal.yaml. There: ${known.join(", ") || "none"}.`);
  }
  if (refs.length > 0 && engine === "code-node") refuse(`${group} has the engine 'code-node'. Its command gets no answers of resolvers, so it must not have resolver_refs.`);
  return refs;
}

/** What only some engines have. */
function validateEngineFields(g: Record<string, unknown>, engine: GoalGroupEngine, outputPaths: string[], what: string): Pick<GoalGroupSpec, "code_node" | "poc"> {
  if (isArtifactOnlyEngine(engine) && outputPaths.length > 0) refuse(`engine '${engine}' never commits code and must not specify output_paths (${what}).`);
  if (engine !== "code-node" && isGiven(g.code_node)) refuse(`${what} has a code_node, but its engine is '${engine}' and not 'code-node'.`);
  if (engine !== "poc" && isGiven(g.poc)) refuse(`${what} has a poc, but its engine is '${engine}' and not 'poc'.`);
  if (engine === "code-node") return { code_node: isGiven(g.code_node) ? validateCodeNode(g.code_node, what) : refuse(`${what} has the engine 'code-node', so it needs a code_node.`) };
  const poc = isGiven(g.poc) ? validatePoc(g.poc, what) : {};
  return Object.keys(poc).length > 0 ? { poc } : {};
}

/**
 * Checks an execution plan and returns it with the known fields only. So nothing a model writes about approvals
 * (`human_approved`, `approved_by`, `approved_at`), wherever it puts it, gets into the hashed plan: approvals are rows in
 * the goal's database.
 */
export function validateExecutionPlan(raw: unknown, spec: GoalSpec, specSha: string, verificationPlanSha: string, opts: ExecutionPlanOptions = {}): GoalExecutionPlan {
  const obj = record(raw, "the plan");
  if (obj.schema_version !== 1) refuse(`schema_version must be 1, not '${String(obj.schema_version)}'.`);
  if (obj.goal_id !== spec.id) refuse(`goal_id '${String(obj.goal_id)}' does not match goal '${spec.id}'.`);
  if (obj.spec_sha !== specSha) refuse(`the plan is stale: spec_sha '${String(obj.spec_sha)}' is not the current '${specSha}'. Plan again.`);
  if (obj.verification_plan_sha !== verificationPlanSha) {
    refuse(`the plan is stale: verification_plan_sha '${String(obj.verification_plan_sha)}' is not the current '${verificationPlanSha}'. Plan again.`);
  }
  const deliveryMode = oneOf(obj.delivery_mode, DELIVERY_MODES, "delivery_mode");

  const rawGroups = list(obj.groups, "groups").map((g, i) => record(g, `groups[${i}]`));
  if (rawGroups.length === 0) refuse("groups must have at least one group.");
  const ids = new Map<string, string>();
  for (const { id: rawId } of rawGroups) {
    const id = validateGroupId(rawId);
    if (ids.has(idKey(id))) refuse(`duplicate group id '${id}'.`);
    ids.set(idKey(id), id);
  }

  const outcomeIds = new Set(spec.expected_outcomes.map((o) => o.id));
  const groups = rawGroups.map((g): GoalGroupSpec => {
    const id = ids.get(idKey(String(g.id)))!;
    const what = `group '${id}'`;
    const engine = oneOf(g.engine, ENGINES, `engine of ${what}`);
    const outputPaths = paths(g.output_paths, `output_paths of ${what}`);
    const fileHints = paths(g.file_hints, `file_hints of ${what}`);
    const maxFiles = positiveInteger(g.max_files, `max_files of ${what}`);
    const maxLines = positiveInteger(g.max_lines, `max_lines of ${what}`);
    const covered = [...new Set(list(g.outcome_ids, `outcome_ids of ${what}`).map((o) => text(o, `an entry of outcome_ids of ${what}`)))];
    for (const outcome of covered) if (!outcomeIds.has(outcome)) refuse(`${what} names outcome '${outcome}', which goal.yaml does not have.`);
    const engineFields = validateEngineFields(g, engine, outputPaths, what);
    const lenses = validateLenses(g.specialist_lenses, what, opts.knownSpecialistLensIds);
    const resolverRefs = validateResolverRefs(g.resolver_refs, what, engine, spec);
    if (deliveryMode === "mode_a_prs" && covered.length === 0 && !isArtifactOnlyEngine(engine)) refuse(`${what} has no outcome_ids. With delivery_mode mode_a_prs every group has a pull request of its own, so each needs an outcome that proves it.`);
    const dependsOn = list(g.depends_on, `depends_on of ${what}`).map((rawDep): GoalGroupDependency => {
      const dep = record(rawDep, `an entry of depends_on of ${what}`);
      const from = text(dep.from, `depends_on.from of ${what}`);
      const known = ids.get(idKey(from)) ?? refuse(`${what} depends on group '${from}', which does not exist.`);
      if (known === id) refuse(`${what} depends on itself.`);
      return { from: known, reason: oneOf(dep.reason, REASONS, `depends_on.reason of ${what}`), ref: text(dep.ref, `depends_on.ref of ${what}`) };
    });
    return {
      id,
      title: text(g.title, `title of ${what}`),
      engine,
      objective: text(g.objective, `objective of ${what}`),
      ...(outputPaths.length > 0 ? { output_paths: outputPaths } : {}),
      ...(fileHints.length > 0 ? { file_hints: fileHints } : {}),
      outcome_ids: covered,
      ...(g.undo_tier === undefined || g.undo_tier === null ? {} : { undo_tier: oneOf(g.undo_tier, UNDO_TIERS, `undo_tier of ${what}`) }),
      ...(dependsOn.length > 0 ? { depends_on: dependsOn } : {}),
      ...(maxFiles !== undefined ? { max_files: maxFiles } : {}),
      ...(maxLines !== undefined ? { max_lines: maxLines } : {}),
      ...engineFields,
      ...(lenses.length > 0 ? { specialist_lenses: lenses } : {}),
      ...(resolverRefs.length > 0 ? { resolver_refs: resolverRefs } : {}),
    };
  });
  if (deliveryMode !== "local_handoff" && groups.every((g) => isArtifactOnlyEngine(g.engine))) {
    refuse(`delivery_mode '${deliveryMode}' requires at least one code-producing group ('direct-fix' or 'sdd-full'); use 'local_handoff' for artifact-only goals.`);
  }

  topologicalSortGroups(groups);
  const wholeGoal = list(obj.whole_goal_outcome_ids, "whole_goal_outcome_ids").map((o) => text(o, "an entry of whole_goal_outcome_ids"));
  for (const [i, outcome] of wholeGoal.entries()) {
    if (!outcomeIds.has(outcome)) refuse(`whole_goal_outcome_ids names outcome '${outcome}', which goal.yaml does not have.`);
    if (wholeGoal.indexOf(outcome) !== i) refuse(`whole_goal_outcome_ids names outcome '${outcome}' twice.`);
  }
  const covered = new Set([...groups.flatMap((g) => g.outcome_ids), ...wholeGoal]);
  const missing = [...outcomeIds].filter((id) => !covered.has(id));
  if (missing.length > 0) refuse(`no group covers outcome ${missing.map((id) => `'${id}'`).join(", ")}.`);

  const intent = isGiven(obj.intent_restatement) ? text(obj.intent_restatement, "intent_restatement") : undefined;
  const assumptions = list(obj.assumptions_and_unknowns, "assumptions_and_unknowns").map((a) => text(a, "an entry of assumptions_and_unknowns"));
  const proposals = list(obj.oss_proposals, "oss_proposals").map(validateOssProposal);
  return {
    schema_version: 1,
    goal_id: spec.id,
    spec_sha: specSha,
    verification_plan_sha: verificationPlanSha,
    delivery_mode: deliveryMode,
    ...(intent !== undefined ? { intent_restatement: intent } : {}),
    ...(assumptions.length > 0 ? { assumptions_and_unknowns: assumptions } : {}),
    ...(proposals.length > 0 ? { oss_proposals: proposals } : {}),
    ...(wholeGoal.length > 0 ? { whole_goal_outcome_ids: wholeGoal } : {}),
    groups,
  };
}

/** Every group after those it depends on. Of the groups that could be next, the one that comes first in the plan is. */
export function topologicalSortGroups(groups: GoalGroupSpec[]): GoalGroupSpec[] {
  const sorted: GoalGroupSpec[] = [];
  const done = new Set<string>();
  const waiting = [...groups];
  while (waiting.length > 0) {
    const next = waiting.findIndex((g) => (g.depends_on ?? []).every((d) => done.has(d.from)));
    if (next === -1) return refuse(`the groups depend on each other in a cycle: ${waiting.map((g) => `'${g.id}'`).join(", ")}.`);
    const [group] = waiting.splice(next, 1);
    done.add(group.id);
    sorted.push(group);
  }
  return sorted;
}

const PROTECTED_NAMES = ["package.json", "pyproject.toml", "cargo.toml", "go.mod", "gemfile", "pipfile", "setup.py", "requirements*.txt", ...LOCKFILES.keys()];

/**
 * An output path in the one spelling that is compared: macOS and Windows take `src/A.ts` and `src/a.ts`, and both Unicode
 * forms of an accent, for the same file. Empty for the top of the project and for what is not inside it.
 */
function comparablePattern(raw: string): string {
  const slashed = raw.trim().replaceAll("\\", "/");
  const parts = slashed.split("/").filter((part) => part !== "" && part !== ".");
  if (slashed.startsWith("/") || parts.includes("..")) return "";
  return foldProtectedPath(parts.join("/"));
}

/** The part before the first wildcard. */
const beforeWildcard = (pattern: string): string => pattern.split(/[*?]/, 1)[0];

/**
 * Can the segment name a protected file? Each row tracks the matching prefixes of the protected name.
 * Either side may have a star (as in requirements*.txt). Allow '?' to be empty too, so package?.json
 * stays on the safe side. Bounded by the length of the protected name even for many wildcards.
 */
function wildcardSegmentMatches(segment: string, protectedName: string): boolean {
  if (!/[*?]/.test(segment) && !protectedName.includes("*")) return segment === protectedName;
  const matches = Array<boolean>(protectedName.length + 1).fill(false);
  matches[0] = true;
  for (let j = 1; j <= protectedName.length; j++) matches[j] = matches[j - 1] && protectedName[j - 1] === "*";
  for (const ch of segment) {
    let diagonal = matches[0];
    matches[0] = matches[0] && (ch === "*" || ch === "?");
    for (let j = 1; j <= protectedName.length; j++) {
      const above = matches[j];
      const target = protectedName[j - 1];
      if (ch === "*" || target === "*") matches[j] = above || matches[j - 1];
      else matches[j] = ch === "?" ? diagonal || above : diagonal && ch === target;
      diagonal = above;
    }
  }
  return matches[protectedName.length];
}

/** Whether this very file is a manifest or a lockfile, whatever `output_paths` let it through. */
export function isDependencyFile(file: string): boolean {
  const parts = comparablePattern(file).split("/");
  const name = parts.pop()!;
  return PROTECTED_NAMES.some((target) => wildcardSegmentMatches(name, target)) || (parts.includes("requirements") && name.endsWith(".txt"));
}

const GOVERNANCE_TARGETS = IMMUTABLE_GOVERNANCE_TARGETS.map((target) => target.split("/"));

/** Can the pattern name a file that no agent may change, one in such a folder, or a folder that has one? */
function mayNameGovernance(parts: string[]): boolean {
  return GOVERNANCE_TARGETS.some((target) => {
    for (const [i, name] of target.entries()) {
      if (i >= parts.length || parts[i] === "**") return true;
      if (!wildcardSegmentMatches(parts[i], name)) return false;
    }
    return true;
  });
}

/**
 * True for an output path that can clash with any other: one that can be anywhere or that nobody can compare, the records
 * in `.sdd/`, what no agent may change (`.claude/`, `.mcp.json`), and manifests and lockfiles, because installing packages
 * changes more than the file that is named.
 */
export function isParallelUnsafePattern(pattern: string): boolean {
  const p = comparablePattern(pattern);
  if (beforeWildcard(p) === "" || /[{}[\]!]/.test(p)) return true;
  const parts = p.split("/");
  // The scope guard lets ** consume slashes even in the middle of a segment.
  if (parts.some((part) => part.includes("**") && part !== "**") || mayNameGovernance(parts)) return true;
  const name = parts.pop()!;
  if (parts.some((part) => wildcardSegmentMatches(part, ".sdd"))) return true;
  if (parts.some((part) => wildcardSegmentMatches(part, "requirements")) && wildcardSegmentMatches(name, "*.txt")) return true;
  // Only a literal directory prefix bounds a whole-directory scope. Integration must check each actual file.
  if (name === "*" || name === "**") return parts.some((part) => /[*?]/.test(part));
  return wildcardSegmentMatches(name, ".sdd") || PROTECTED_NAMES.some((target) => wildcardSegmentMatches(name, target));
}

/** False only when it is certain that no file matches both lists. A list without entries can be anything. */
export function outputPathsMayOverlap(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0 || [...a, ...b].some(isParallelUnsafePattern)) return true;
  const others = b.map(comparablePattern);
  return a.map(comparablePattern).some((p) =>
    others.some((q) => {
      const [start, otherStart] = [beforeWildcard(p), beforeWildcard(q)];
      // A path without a wildcard is a file or a whole folder, so `src/a` has nothing to do with `src/ab`
      if (start === p && otherStart === q) return p === q || p.startsWith(`${q}/`) || q.startsWith(`${p}/`);
      return start.startsWith(otherStart) || otherStart.startsWith(start);
    }),
  );
}

/** Whether a group may be built next to another one at all. An `sdd-full` group never is: all of them write the same generated files. */
export function isGroupParallelEligible(group: GoalGroupSpec): boolean {
  return (
    group.engine === "direct-fix" &&
    group.undo_tier !== "NO_UNDO" &&
    !group.id.startsWith("__repair_") &&
    !!group.output_paths?.length &&
    !group.output_paths.some(isParallelUnsafePattern)
  );
}

/**
 * What a group reads of the groups before it. Null when that is unknown. An absent ref names the producer's
 * outputs, but creating that path would switch the digest to the new file or directory.
 */
function readPathsOf(group: GoalGroupSpec, allGroups: GoalGroupSpec[], refExistsAtBase?: (ref: string) => boolean): string[] | null {
  const reads: string[] = [];
  for (const { from, reason, ref } of group.depends_on ?? []) {
    if (reason !== "artifact") continue;
    const producer = allGroups.find((g) => g.id === from);
    if (producer && isArtifactOnlyEngine(producer.engine)) continue; // It is in the goal's state folder, where no group writes
    const made = producer?.output_paths ?? [];
    if (refExistsAtBase) {
      if (refExistsAtBase(ref)) reads.push(ref);
      else if (made.length === 0) return null;
      else {
        reads.push(...made);
        try {
          reads.push(normalizeSafeRepoRelPath(ref, "artifact"));
        } catch {
          // As in artifactObjectAt, an invalid path can only name the producer's outputs.
        }
      }
      continue;
    }
    // Callers without a base tree retain the plan-only estimate.
    const looksLikePath = /[./]/.test(ref) && !/\s/.test(ref);
    if (!looksLikePath && made.length === 0) return null;
    const isPath = looksLikePath && (made.length === 0 || made.some((p) => !isParallelUnsafePattern(p) && outputPathsMayOverlap([ref], [p])));
    reads.push(ref, ...(isPath ? [] : made));
  }
  return reads;
}

/**
 * The groups to build next, at the same time: the first ones in `sorted` that are not in `integrated`, without leaving one
 * out, so the history keeps the order of the plan. Only one group when there is any doubt that they are independent.
 */
export function nextBatch(
  sorted: GoalGroupSpec[],
  integrated: ReadonlySet<string>,
  maxParallel: number,
  opts: { allGroups?: GoalGroupSpec[]; repairGroupIds?: ReadonlySet<string>; refExistsAtBase?: (ref: string) => boolean } = {},
): GoalGroupSpec[] {
  const [first, ...rest] = sorted.filter((g) => !integrated.has(g.id));
  if (!first) return [];
  const batch = [first];
  const eligible = (g: GoalGroupSpec): boolean => isGroupParallelEligible(g) && !opts.repairGroupIds?.has(g.id);
  if (!eligible(first)) return batch;

  const allGroups = opts.allGroups ?? sorted;
  // Resolving a ref can invoke git. Resolve each reader once for this batch base.
  const readsByGroup = new Map<GoalGroupSpec, string[] | null>();
  const mayChangeWhatIsRead = (writer: GoalGroupSpec, reader: GoalGroupSpec): boolean => {
    let reads = readsByGroup.get(reader);
    if (reads === undefined) {
      reads = readPathsOf(reader, allGroups, opts.refExistsAtBase);
      readsByGroup.set(reader, reads);
    }
    return reads === null || (reads.length > 0 && outputPathsMayOverlap(writer.output_paths ?? [], reads));
  };
  const clash = (a: GoalGroupSpec, b: GoalGroupSpec): boolean =>
    outputPathsMayOverlap(a.output_paths ?? [], b.output_paths ?? []) || mayChangeWhatIsRead(a, b) || mayChangeWhatIsRead(b, a);
  for (const next of rest) {
    // What is integrated has everything it depends on, so this covers indirect dependencies too
    const ready = (next.depends_on ?? []).every((d) => integrated.has(d.from));
    if (!(batch.length + 1 <= maxParallel) || !eligible(next) || !ready || batch.some((g) => clash(g, next))) break;
    batch.push(next);
  }
  return batch;
}

/** What the Mode A resolvers need to know of a group. A `GoalGroupRecord` of the plan's revision has it. */
export type ModeAGroupState = Pick<GoalGroupRecord, "groupId" | "deliveryPhase" | "deliveryBranchName" | "candidateSha" | "prHeadSha"> & { status?: GoalGroupRecord["status"] };

type StackResolution =
  | { kind: "base" }
  | { kind: "stacked"; parentId: string; parent: ModeAGroupState | undefined }
  | { kind: "waiting"; reason: "diamond_wait" | "predecessor_unmerged"; waitingOnGroupIds: string[] };

/**
 * What a group stands on: the base branch when everything it depends on is merged, or else the one unmerged group whose
 * branch has all the unmerged artifacts it needs. It waits when no single branch has them (a diamond), and for an unmerged
 * mutex or approval, which no branch can stand in for. A group without a state counts as not started. One that only leaves
 * an artifact never has a branch or a pull request, so nothing is stacked on it: what depends on it waits until it is completed.
 */
function resolveStack(plan: Pick<GoalExecutionPlan, "groups">, groupId: string, groupStates: Iterable<ModeAGroupState>): StackResolution {
  const specs = new Map(plan.groups.map((g) => [g.id, g]));
  const states = new Map([...groupStates].map((s) => [s.groupId, s]));
  const group = specs.get(groupId) ?? refuse(`there is no group '${groupId}'.`);
  const hasBranch = (id: string): boolean => !isArtifactOnlyEngine(specs.get(id)?.engine ?? "sdd-full");
  const unmerged = (group.depends_on ?? []).filter((d) => (hasBranch(d.from) ? states.get(d.from)?.deliveryPhase !== "merged" : states.get(d.from)?.status !== "completed"));
  if (unmerged.length === 0) return { kind: "base" };
  const idsOf = (deps: GoalGroupDependency[]): string[] => [...new Set(deps.map((d) => d.from))].sort();
  const blocking = idsOf(unmerged.filter((d) => d.reason !== "artifact" || !hasBranch(d.from)));
  if (blocking.length > 0) return { kind: "waiting", reason: "predecessor_unmerged", waitingOnGroupIds: blocking };

  const ancestorsOf = (id: string, seen = new Set<string>()): Set<string> => {
    for (const { from } of specs.get(id)?.depends_on ?? []) {
      // What an artifact was made from is not in the branch of the group that reads the artifact
      if (seen.has(from) || !hasBranch(from)) continue;
      seen.add(from);
      ancestorsOf(from, seen);
    }
    return seen;
  };
  const parents = idsOf(unmerged);
  const ancestors = parents.map((id) => ancestorsOf(id));
  // Those that no other one builds on. With exactly one, all the others are its ancestors
  const deepest = parents.filter((id) => !ancestors.some((a) => a.has(id)));
  if (deepest.length > 1) return { kind: "waiting", reason: "diamond_wait", waitingOnGroupIds: deepest };
  return { kind: "stacked", parentId: deepest[0], parent: states.get(deepest[0]) };
}

/**
 * The branch that the pull request of a group goes to. On top of an unmerged group it is a draft.
 *
 * It looks at the groups only. Whether the commit of the group before also has what other groups merged into the base
 * since is a question for git.
 */
export function resolveModeAGroupTarget(
  plan: Pick<GoalExecutionPlan, "groups">,
  groupId: string,
  groupStates: Iterable<ModeAGroupState>,
  baseBranch: string,
): ModeAGroupTargetResolution {
  const stack = resolveStack(plan, groupId, groupStates);
  if (stack.kind === "base") return { status: "ready", targetBranch: baseBranch, stackParentGroupId: null, stackParentHeadSha: null, draft: false };
  if (stack.kind === "waiting") return { status: "waiting", reason: stack.reason, waitingOnGroupIds: stack.waitingOnGroupIds };
  const { parentId, parent } = stack;
  const headSha = parent?.prHeadSha || parent?.candidateSha;
  if ((parent?.deliveryPhase === "pr_open" || parent?.deliveryPhase === "retarget_pending") && parent.deliveryBranchName && headSha) {
    return { status: "ready", targetBranch: parent.deliveryBranchName, stackParentGroupId: parentId, stackParentHeadSha: headSha, draft: true };
  }
  return { status: "waiting", reason: "parent_unpublished", waitingOnGroupIds: [parentId] };
}

const VERIFIED_PHASES: ReadonlyArray<GoalGroupRecord["deliveryPhase"]> = ["verified_ready", "publishing", "pr_open", "retarget_pending", "merged"];

/** The commit a group is built on: the base branch, or the verified candidate of the group it is stacked on. See `resolveModeAGroupTarget`. */
export function resolveModeAGroupExecutionBase(
  plan: Pick<GoalExecutionPlan, "groups">,
  groupId: string,
  groupStates: Iterable<ModeAGroupState>,
  remoteBaseSha: string,
): ModeAGroupExecutionBaseResolution {
  const stack = resolveStack(plan, groupId, groupStates);
  if (stack.kind === "base") return { status: "ready", baseSha: remoteBaseSha, stackParentGroupId: null, stackParentHeadSha: null };
  if (stack.kind === "waiting") return { status: "waiting", reason: stack.reason, waitingOnGroupIds: stack.waitingOnGroupIds };
  const { parentId, parent } = stack;
  if (parent?.candidateSha && VERIFIED_PHASES.includes(parent.deliveryPhase)) {
    return { status: "ready", baseSha: parent.candidateSha, stackParentGroupId: parentId, stackParentHeadSha: parent.candidateSha };
  }
  return { status: "waiting", reason: "parent_not_verified", waitingOnGroupIds: [parentId] };
}

/**
 * Mode A: groups that read an artifact that was made from the unmerged code of a group they do not name. The group that made
 * the artifact commits nothing, so its reader is built on the base branch, without that code. That can be what is wanted,
 * so it is something to tell a person and the Architect, and no reason to refuse the plan.
 */
export function findModeATransitiveArtifactWarnings(plan: Pick<GoalExecutionPlan, "delivery_mode" | "groups">): string[] {
  if (plan.delivery_mode !== "mode_a_prs") return [];
  const specs = new Map(plan.groups.map((g) => [g.id, g]));
  const commits = (id: string): boolean => specs.has(id) && !isArtifactOnlyEngine(specs.get(id)!.engine);
  const depsOf = (id: string) => (specs.get(id)?.depends_on ?? []).filter((d) => specs.has(d.from));
  /** The groups whose code a group has: those it names, and what these have. */
  const codeOf = (id: string, seen = new Set<string>()): Set<string> => {
    for (const { from } of depsOf(id)) {
      if (!commits(from) || seen.has(from)) continue;
      seen.add(from);
      codeOf(from, seen);
    }
    return seen;
  };
  /** The groups on whose unmerged branch an artifact was made, also through artifacts that it was made from. After a mutex or an approval they are merged. */
  const madeOn = (id: string, seen = new Set<string>()): string[] =>
    depsOf(id).flatMap(({ from, reason }) => {
      if (commits(from)) return reason === "artifact" ? [from] : [];
      if (seen.has(from)) return [];
      seen.add(from);
      return madeOn(from, seen);
    });
  return plan.groups.filter((g) => commits(g.id)).flatMap((reader) => {
    const known = codeOf(reader.id);
    const producers = [...new Set(depsOf(reader.id).map((d) => d.from).filter((id) => !commits(id)))];
    return producers.flatMap((producer) => {
      const missing = [...new Set(madeOn(producer))].filter((id) => id !== reader.id && !known.has(id));
      return missing.map((id) => `Group '${reader.id}' gets the artifact of '${producer}', which was made from the code of '${id}'. But '${producer}' commits no code, so '${reader.id}' is built without the code of '${id}' as long as that is not merged. If it needs that code, list '${id}' in its depends_on too.`);
    });
  });
}

export const computeExecutionPlanSha = (plan: GoalExecutionPlan): string => sha256Text(canonicalJson(plan));

/** What an outcome means now: what the goal asks for and how it is proven. */
export type EffectiveOutcomes = Record<string, { intent: GoalOutcomeIntent; binding?: VerificationBinding }>;

/** How `computeGroupHash` finds the digest of an artifact. A group id has no ':', so two edges never share a key. */
export const artifactEdgeKey = (from: string, ref: string): string => `${from}:${ref}`;

/** What `validateExecutionPlan` let through, with lists in one order that are sets. Undefined fields are not hashed, so groups without them keep their hash. */
function engineIdentity({ code_node: node, poc, specialist_lenses: lenses }: GoalGroupSpec) {
  return {
    code_node: node && {
      ...node,
      pinned_files: node.pinned_files?.toSorted((a, b) => (a.path < b.path ? -1 : 1)),
      allow_env: node.allow_env?.toSorted(),
    },
    poc: poc && Object.keys(poc).length > 0 ? poc : undefined,
    specialist_lenses: lenses?.length ? lenses.toSorted() : undefined,
  };
}

/**
 * Digest of what a group is asked to do, of the artifacts it builds on and, with `effectiveOutcomes`, of what its outcomes
 * mean. `artifactDigests` says by `artifactEdgeKey` what is in those artifacts now: the group before can be the same while a
 * later commit changed its file. An artifact without a digest is hashed as before. `snapshotDigests` says by `resolver_refs`
 * what the resolvers have answered, so a group is not finished any more when that has changed. `depHashes` has the hashes of the groups before it, so work them out in topological order. Waiting for an approval
 * or a mutex says when a group runs, not what it does.
 */
export function computeGroupHash(
  group: GoalGroupSpec,
  depHashes: Record<string, string>,
  effectiveOutcomes?: EffectiveOutcomes,
  artifactDigests: Record<string, string> = {},
  snapshotDigests: Record<string, string> = {},
): string {
  const artifacts = (group.depends_on ?? [])
    .filter((d) => d.reason === "artifact")
    .map(({ from, ref }) => {
      if (!Object.hasOwn(depHashes, from)) throw new Error(`The hash of group '${from}' is needed for the hash of '${group.id}'.`);
      const edge = artifactEdgeKey(from, ref);
      const digest = Object.hasOwn(artifactDigests, edge) ? artifactDigests[edge] : undefined;
      return canonicalJson({ type: "artifact", group: from, ref, predecessorHash: depHashes[from], digest });
    });
  const outcomes = effectiveOutcomes && [...new Set(group.outcome_ids)].sort().map((id) => {
    if (!Object.hasOwn(effectiveOutcomes, id)) throw new Error(`The definition of outcome '${id}' is needed for the hash of '${group.id}'.`);
    const { intent, binding } = effectiveOutcomes[id];
    if (!binding) return { id, intent };
    // Who approved a check, and when, does not change what has to be built
    const { human_approved: _approved, approved_by: _by, approved_at: _at, ...check } = binding;
    return { id, intent, binding: check };
  });
  return sha256Text(
    canonicalJson({
      id: group.id,
      title: group.title,
      engine: group.engine,
      objective: group.objective,
      // Sets: another order is not another group, and doing it again costs money
      output_paths: [...(group.output_paths ?? [])].sort(),
      file_hints: [...(group.file_hints ?? [])].sort(),
      outcome_ids: [...group.outcome_ids].sort(),
      max_files: group.max_files,
      max_lines: group.max_lines,
      artifacts: [...new Set(artifacts)].sort(),
      outcomes,
      resolver_snapshots: group.resolver_refs?.length ? group.resolver_refs.toSorted().map((ref) => ({ ref, digest: Object.hasOwn(snapshotDigests, ref) ? snapshotDigests[ref] : undefined })) : undefined,
      ...engineIdentity(group),
    }),
  );
}

/** Null for a goal without an execution plan. */
export function loadExecutionPlan(rootDir: string, goalId: string, spec: GoalSpec, specSha: string, verificationPlanSha: string, opts?: ExecutionPlanOptions): LoadedExecutionPlan | null {
  const planPath = confinedGoalFile(rootDir, goalId, "plan.yaml");
  if (!fs.existsSync(planPath)) return null;
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(fs.readFileSync(planPath, "utf8"));
  } catch (err) {
    return refuse(`cannot be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  const plan = validateExecutionPlan(raw, spec, specSha, verificationPlanSha, opts);
  return { planPath, plan, executionPlanSha: computeExecutionPlanSha(plan) };
}

export function saveExecutionPlan(
  rootDir: string,
  goalId: string,
  plan: GoalExecutionPlan,
  spec: GoalSpec,
  specSha: string,
  verificationPlanSha: string,
  opts?: ExecutionPlanOptions,
): LoadedExecutionPlan {
  const planPath = confinedGoalFile(rootDir, goalId, "plan.yaml");
  const valid = validateExecutionPlan(plan, spec, specSha, verificationPlanSha, opts);
  atomicWriteFileSync(planPath, Bun.YAML.stringify(valid, null, 2));
  return { planPath, plan: valid, executionPlanSha: computeExecutionPlanSha(valid) };
}
