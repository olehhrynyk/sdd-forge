import fs from "node:fs";
import path from "node:path";
import { locateGlobalStateDir } from "../factory/concurrency.ts";
import { loadProject } from "../loader.ts";
import { digestOfFile, RESOLVERS_FILE } from "../sandbox/operator-registry.ts";
import { PLAN_GATE_ID, planOptionsOf } from "./architect.ts";
import { loadExecutionPlan } from "./plan.ts";
import { formatResolvers } from "./plan-report.ts";
import { resolveGoalDbPathReadonly } from "./readonly-store.ts";
import { assertResolverProgram, readResolverRegistry, type ResolverEntry } from "./resolver-registry.ts";
import { askForOperator, type AskOptions, type ResolverAnswer, resolverApprovalProblem } from "./resolvers.ts";
import { loadGoalBundle, loadGoalSpecOnly } from "./spec.ts";
import { GoalStore } from "./store.ts";
import type { GoalGroupSpec } from "./types.ts";

/** `sdd goal resolvers` and `sdd goal resolve`: what a person sees of the external resolvers of this computer. */

// --- What this computer has ------------------------------------------------------------------------------------------------------

export interface ListedResolver {
  id: string;
  kind: ResolverEntry["kind"];
  version: string;
  access: "read_only";
  tenant: string | null;
  authScope: string | null;
  /** The names of the variables, and whether each is set. Never a value. */
  authEnv: Array<{ name: string; isSet: boolean }>;
  target: string;
  /** Tools, or methods and paths. */
  allows: string[];
  maxResponseBytes: number;
  timeoutMs: number;
  problem: string | null;
}
export interface ListedResolvers {
  file: string;
  exists: boolean;
  resolvers: ListedResolver[];
}

function problemOf(entry: ResolverEntry, rootDir: string): string | null {
  try {
    if (entry.kind !== "http") {
      assertResolverProgram(entry, rootDir);
      if (entry.executableSha256 && digestOfFile(entry.executable) !== entry.executableSha256) return `'${entry.executable}' does not have the SHA-256 of executable_sha256.`;
    }
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Only reads: it makes no file and no folder, and starts and asks nobody. Throws when the file is wrong. */
export function listResolvers(rootDir: string, env: Record<string, string | undefined> = process.env): ListedResolvers {
  const file = path.join(locateGlobalStateDir(), RESOLVERS_FILE);
  const registry = readResolverRegistry(rootDir);
  return {
    file, exists: fs.existsSync(file),
    resolvers: [...registry.values()].map((entry) => ({
      id: entry.id, kind: entry.kind, version: entry.version, access: entry.access, tenant: entry.tenant ?? null, authScope: entry.authScope ?? null,
      authEnv: entry.authEnv.map((name) => ({ name, isSet: Boolean(env[name]) })),
      target: entry.kind === "http" ? entry.baseUrl : [entry.executable, ...entry.args].join(" "),
      allows: entry.kind === "http" ? [...entry.allowedMethods, ...entry.allowedPaths] : entry.allowedTools,
      maxResponseBytes: entry.maxResponseBytes, timeoutMs: entry.timeoutMs, problem: problemOf(entry, rootDir),
    })),
  };
}

export function renderResolvers({ file, exists, resolvers }: ListedResolvers): string {
  if (resolvers.length === 0) return `This computer has no external resolvers (${exists ? "none" : "there is no file"} ${exists ? "in " : ""}${file}).`;
  return [
    `External resolvers of this computer (${file}). All of them only read:`,
    ...resolvers.flatMap((r) => [
      `  ${r.id} [${r.kind}] version ${r.version}, tenant ${r.tenant ?? "none"}, scope ${r.authScope ?? "none"}`,
      `    asks: ${r.target}`,
      ...(r.allows.length > 0 ? [`    allows: ${r.allows.join(", ")}`] : []),
      `    credentials: ${r.authEnv.map(({ name, isSet }) => `${name}${isSet ? "" : " (NOT SET)"}`).join(", ") || "none"}; at most ${r.maxResponseBytes} bytes in ${r.timeoutMs} ms`,
      ...(r.problem ? [`    PROBLEM: ${r.problem}`] : []),
    ]),
  ].join("\n");
}

// --- What a goal asks -----------------------------------------------------------------------------------------------------------

/** The groups of plan.yaml, or none when there is no plan that can be read. Then nobody can tell who would get an answer. */
function groupsOf(rootDir: string, goalId: string): GoalGroupSpec[] {
  try {
    const { spec, specSha, verificationPlanSha } = loadGoalBundle(rootDir, goalId);
    return (verificationPlanSha && loadExecutionPlan(rootDir, spec.id, spec, specSha, verificationPlanSha, planOptionsOf(loadProject(rootDir)))?.plan.groups) || [];
  } catch {
    return [];
  }
}

/**
 * Asks the resolvers of a goal for a person who wants to see what they say. A run whose plan was approved with exactly these
 * resolvers gets the new answers, and what was built on other ones is built again. Without such a run nothing is kept.
 * `dryRun` asks nobody and keeps nothing.
 */
export async function resolveForOperator(opts: AskOptions & { goalId: string; resolver?: string; dryRun?: boolean }): Promise<ResolverAnswer[]> {
  const { rootDir, goalId } = opts;
  const { spec } = loadGoalSpecOnly(rootDir, goalId);
  const groups = groupsOf(rootDir, goalId);
  const project = loadProject(rootDir);
  // A goal that was never run has no state, and looking at its resolvers makes none
  if (opts.dryRun || !fs.existsSync(resolveGoalDbPathReadonly(rootDir, project.config.project.id, goalId))) return askForOperator(spec, groups, { ...opts, saveFor: null });
  const store = new GoalStore(rootDir, project.config.project.id, goalId);
  try {
    const lock = store.acquireOwnerLock(); // While the goal runs its answers must not change
    try {
      const run = store.getRun(goalId);
      const { specSha, verificationPlanSha } = loadGoalBundle(rootDir, goalId);
      const isSame = run !== null && run.specSha === specSha && run.verificationPlanSha === verificationPlanSha && Boolean(run.executionPlanSha);
      const approval = isSame
        ? store.hasCurrentPlanApproval({ goalId, runId: run.runId, gateId: PLAN_GATE_ID, planRevision: run.planRevision, specSha: run.specSha, verificationPlanSha: run.verificationPlanSha, executionPlanSha: run.executionPlanSha! })
        : null;
      const mayKeep = approval !== null && resolverApprovalProblem(spec, approval, rootDir) === null;
      return await askForOperator(spec, groups, { ...opts, saveFor: mayKeep ? { stateDir: store.stateDir, runId: run!.runId } : null });
    } finally {
      lock.release();
    }
  } finally {
    store.close();
  }
}

export function renderResolverAnswers(answers: ResolverAnswer[], dryRun = false): string {
  return answers.flatMap((answer) => [
    ...formatResolvers([answer]),
    ...(answer.status === "ok" ? [`    answer (${Buffer.byteLength(answer.content!, "utf8")} bytes, ${answer.savedForRun ? "kept for the current run" : "not kept: no run has a plan that was approved with these resolvers"}):`, ...answer.content!.split("\n").map((line) => `    | ${line}`)] : []),
    ...(answer.status === "failed" ? [`    FAILED: ${answer.error}`] : []),
    ...(answer.status === "not_asked" ? [`    ${dryRun ? "not asked (--dry-run)" : "not asked"}`] : []),
  ]).join("\n");
}
