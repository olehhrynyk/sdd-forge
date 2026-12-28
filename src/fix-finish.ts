import path from "node:path";
import { lockedAppendLineSync, resolveRepoStateDir } from "./factory/concurrency.ts";
import { isTestPath } from "./factory/scope-guard.ts";
import { persistContext } from "./factory/state-machine.ts";
import { listOpenFixes, measureFix, recordFixChange, toProjectPath } from "./fix.ts";
import { evaluateStaticReviewArtifacts } from "./gatekeeper.ts";
import { loadProject, normalizeInitiativeId } from "./loader.ts";
import { type ContainedExecutionContext, type ContainmentRequest, preflightContainedPlan, resolveContainedPolicy } from "./sandbox/contained.ts";
import { inContainedRun } from "./sandbox/host-guard.ts";
import { runToolCapability } from "./tools-runner.ts";

export interface FinishedFix {
  id: string;
  title: string;
  ok: boolean;
  files: string[];
  problems: string[];
  notes: string[];
}

export interface FinishFixOptions {
  id?: string;
  files?: string[];
  actor: string;
  /** `--isolation`, `--sandbox`, `--sandbox-runtime`, `--sandbox-image`. */
  containment?: ContainmentRequest;
  /** Left out: what the computer, the project and `containment` ask for is looked up. Null: on this computer. */
  contained?: ContainedExecutionContext | null;
}

/**
 * Checks a fix made by hand and closes its record. Reviewing the commit stays with the team. When the computer, the project or
 * the command line wants containers, its tests run in one or not at all.
 */
export async function finishFix(rootDir: string, options: FinishFixOptions, cwd = rootDir): Promise<FinishedFix> {
  const contained = options.contained !== undefined ? options.contained : containmentOfFix(path.resolve(rootDir), options.containment);
  return inContainedRun(contained !== null, () => finishFixIn(rootDir, { ...options, contained }, cwd));
}

function containmentOfFix(root: string, cli: ContainmentRequest | undefined): ContainedExecutionContext | null {
  const [fix] = listOpenFixes(root);
  if (!fix) return null; // Nothing will run
  return preflightContainedPlan(resolveContainedPolicy({ rootDir: root, project: loadProject(root, { initiativeId: fix.id }).config.factory?.sandbox, cli }), { rootDir: root, labels: { run: fix.id } });
}

async function finishFixIn(rootDir: string, options: FinishFixOptions, cwd: string): Promise<FinishedFix> {
  const root = path.resolve(rootDir);
  const open = listOpenFixes(root);
  const wanted = options.id ? normalizeInitiativeId(options.id) : undefined;
  const found = wanted ? open.filter((f) => f.id === wanted) : open;
  if (found.length !== 1) {
    const list = open.map((f) => `  - ${f.id}: ${f.title}`).join("\n");
    throw new Error(
      open.length === 0 ? "No fix is open." : wanted ? `No open fix '${options.id}'. Open:\n${list}` : `Which fix? Pass --id:\n${list}`,
    );
  }
  const project = loadProject(root, { initiativeId: found[0].id });
  const { context } = project;
  const named = options.files?.map((f) => toProjectPath(root, cwd, f));
  const change = measureFix(root, context, named) ?? { files: named ?? [], deleted: [], lines: 0 };
  const result: FinishedFix = { id: found[0].id, title: context.initiative.title, ok: false, files: [...change.files, ...change.deleted], problems: [], notes: [] };
  if (result.files.length === 0) {
    result.problems.push(named ? "None of the named files changed since this fix was opened." : "Nothing changed since this fix was opened.");
    return result;
  }
  recordFixChange(project, change, { onlyFiles: named });
  if (context.initiative.needs_person) result.notes.push(`This is ${context.initiative.needs_person}. Ask for a careful review.`);
  delete context.initiative.needs_person;
  if (!result.files.some(isTestPath)) result.notes.push("No test was added or changed. Add one, or say in the commit why none was possible.");

  const tests = await runToolCapability(root, "test_runner", { stage: "validation", contained: options.contained });
  if (!tests.ran) result.notes.push(`Tests were not run: ${tests.skippedReason}.`);
  else if (tests.missingBinary) result.problems.push(`The test command '${tests.command}' (.sdd/tools.yaml) is not installed.`);
  else if (!tests.ok) result.problems.push(`'${tests.command}' failed:\n${tests.outputTail.slice(-1500)}`);
  else result.notes.push(`'${tests.command}' passed${options.contained ? " in a container without a network" : ""}.`);

  const checks = evaluateStaticReviewArtifacts(project);
  result.problems.push(...checks.failures);
  result.notes.push(...checks.warnings);

  result.ok = result.problems.length === 0;
  if (result.ok) {
    for (const task of context.tasks) task.status = "done";
    // The four agent calls did not happen, so the record must not claim these gates were passed
    for (const gateId of ["gate_5_review", "gate_6_promote"]) context.gates[gateId] = { ...context.gates[gateId], mode: "disabled", status: "skipped" };
    context.stage = { ...context.stage, current: "done", status: "completed" };
  }
  persistContext(root, context, project.contextPath);
  const verdict = result.ok ? "PASS" : "FAIL";
  const detail = (result.ok ? `Fixed in a session: ${result.files.join(", ")}` : result.problems[0]).replace(/\s+/g, " ").slice(0, 240);
  lockedAppendLineSync(
    path.join(root, context.artifacts!.audit_trail_path!),
    "timestamp\tstage\tactor\tcommand\tverdict\tdetail\n",
    [new Date().toISOString(), "implementation", options.actor, "sdd fix --done", verdict, detail].join("\t"),
    path.join(resolveRepoStateDir(root), "locks", "audit-tsv.lock"),
  );
  return result;
}
