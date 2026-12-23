import path from "node:path";
import { FRAMEWORK_ROOT } from "../framework.ts";
import { runCommand } from "../run-command.ts";
import type { LoadedProject } from "../types.ts";
import { resolveRepoStateDir, withFileLockSync } from "./concurrency.ts";
import { noteIncident } from "./incidents.ts";
import { takeDeadRuns } from "./live-state.ts";
import { isStage, type ProblemCode, RunError, type Stage } from "./problems.ts";
import { readTrustOutcomes, recordTrustOutcome, type TrustOutcomeEntry } from "./trust-ledger.ts";

/**
 * What nobody was there to record: a run whose process ended in the middle, a merge that was undone later, an error that
 * ended everything. None of this may ever fail or change a run.
 */

/** Looks for what happened since the last time. Each thing is found once. */
export function noticeAftermath(rootDir: string, project: Pick<LoadedProject, "config">): void {
  for (const notice of [() => noticeKilledRuns(rootDir, project.config.project.id), () => noticeUndoneMerges(rootDir, project.config.factory?.vcs?.base_branch ?? "main")]) {
    try {
      notice();
    } catch {
      // The next time
    }
  }
}

function noticeKilledRuns(rootDir: string, projectId: string): void {
  for (const run of takeDeadRuns(rootDir, projectId)) {
    // Left behind by a version that did not look for them. Some are months old
    if (!isStage(run.stage)) continue;
    noteIncident(rootDir, {
      timestamp: run.updatedAt,
      runId: run.runId,
      initiativeId: run.initiativeId ?? "default",
      kind: "event",
      failureClass: "RUN_KILLED",
      problem: { code: "run-killed", stage: run.stage },
      sample: `The process ended while it was at '${run.currentStage}'.`,
    });
  }
}

/** Finds merges of the Factory that somebody undid with `git revert`, here or on the server. Undone by hand, nobody can tell. */
function noticeUndoneMerges(rootDir: string, usualBase: string): void {
  const git = (...args: string[]) => {
    const res = runCommand(["git", ...args], { cwd: rootDir });
    return res.exitCode === 0 ? res.stdout.toString().trim() : "";
  };
  const openMerges = () => {
    const outcomes = readTrustOutcomes(rootDir);
    const isSame = (a: TrustOutcomeEntry, b: TrustOutcomeEntry) => (a.commit_sha ? a.commit_sha === b.commit_sha : false) || (Boolean(a.pr_id) && a.pr_id === b.pr_id && a.initiative_id === b.initiative_id);
    const undone = outcomes.filter((o) => o.outcome === "reverted");
    return outcomes.filter((o) => o.outcome === "merged" && o.commit_sha && !undone.some((u) => isSame(o, u)));
  };
  const merges = openMerges();
  if (merges.length === 0) return;

  const bases = new Set(merges.map((m) => m.base_branch ?? usualBase));
  const refs = [...bases].flatMap((b) => [`refs/heads/${b}`, `refs/remotes/origin/${b}`]).filter((ref) => git("rev-parse", "--verify", "--quiet", ref));
  if (refs.length === 0) return;
  const since = Math.min(...merges.map((m) => Date.parse(m.timestamp)).filter(Number.isFinite)) - 24 * 60 * 60_000;
  const log = git("log", `--since=@${Math.floor(since / 1000)}`, "--grep=^This reverts commit", "--format=%H%x00%cI%x00%B%x01", ...refs, "--");
  const reverts = log.split("\x01").flatMap((entry) => {
    const [commit, date, message = ""] = entry.trim().split("\0");
    return commit ? [{ commit, date, targets: [...message.matchAll(/^This reverts commit ([0-9a-f]{7,40})/gm)].map((m) => m[1]) }] : [];
  });
  const isIn = (sha: string, commits: string[]) => commits.some((c) => c.startsWith(sha));
  // Undone and brought back
  const standing = reverts.filter((r) => !reverts.some((other) => other.targets.some((t) => r.commit.startsWith(t))));
  if (standing.length === 0) return;

  // Two commands can look at the same time
  withFileLockSync(path.join(resolveRepoStateDir(rootDir), "locks", "undone-merges.lock"), () => {
    for (const merge of openMerges()) {
      const sha = git("rev-parse", "--verify", "--quiet", `${merge.commit_sha}^{commit}`);
      if (!sha) continue;
      // Whoever undoes it can undo the merge or the commits it brought
      const brought = [sha, ...git("rev-list", `${sha}^1..${sha}`).split("\n").filter(Boolean)];
      const revert = standing.find((r) => r.targets.some((t) => isIn(t, brought)));
      if (!revert) continue;
      const { timestamp: _, actor: __, note: ___, ...same } = merge;
      recordTrustOutcome(rootDir, { ...same, timestamp: revert.date, outcome: "reverted", actor: "git", note: `Reverted by ${revert.commit.slice(0, 7)}` });
    }
  });
}

/** A mistake in SDD Forge itself. Everything else that is thrown has a message for the person who reads it. */
const isCrash = (err: unknown): boolean => !(err instanceof Error) || err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError;

/** Recorded with a run, so that the command line does not count it again. */
const noted = new WeakSet<object>();

/** Records an error that ended a run. */
export function noteRunError(rootDir: string, err: unknown, run: { runId: string; initiativeId: string; stage?: Stage }): void {
  if (err instanceof Error) noted.add(err);
  const code: ProblemCode = err instanceof RunError ? err.problem : isCrash(err) ? "sdd-crashed" : "other";
  noteIncident(rootDir, { runId: run.runId, initiativeId: run.initiativeId, kind: "event", failureClass: "RUN_ERROR", problem: { code, stage: run.stage }, sample: describe(err) });
}

/** Records an error that ended a command, when it is our mistake and not a wrong use. */
export function noteCommandError(rootDir: string, err: unknown, command: string): void {
  if (!isCrash(err) || (err instanceof Error && noted.has(err))) return;
  noteIncident(rootDir, { runId: `command-${Date.now()}`, initiativeId: "default", kind: "event", failureClass: `COMMAND_ERROR:${command}`, problem: { code: "sdd-crashed" }, sample: describe(err) });
}

/** The message, and for a crash the place in our own code. */
function describe(err: unknown): string {
  if (!(err instanceof Error)) return `Thrown: ${typeof err}`;
  const at = isCrash(err) ? /src\/[\w./-]+\.ts:\d+/.exec((err.stack ?? "").replaceAll(FRAMEWORK_ROOT + path.sep, ""))?.[0] : undefined;
  return at ? `${at} ${err.name}: ${err.message}` : err.message;
}
