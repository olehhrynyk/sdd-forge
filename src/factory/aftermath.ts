import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { FRAMEWORK_ROOT } from "../framework.ts";
import { runCommand } from "../run-command.ts";
import type { PullRequestRecord, SddConfig } from "../types.ts";
import { atomicWriteFileSync, resolveRepoStateDir, withFileLockSync } from "./concurrency.ts";
import { noteIncident, recordIncident } from "./incidents.ts";
import { dropDeadRun, listDeadRuns } from "./live-state.ts";
import { isStage, type ProblemCode, RunError, type Stage } from "./problems.ts";
import { readTrustOutcomes, recordTrustOutcome, type TrustOutcomeEntry } from "./trust-ledger.ts";

/**
 * What nobody was there to record: a run whose process ended in the middle, a merge that was undone later, an error that
 * ended everything. None of this may ever fail, delay or change a run.
 */

/** Looks for what happened since the last time. Each thing is found once. */
export function noticeAftermath(rootDir: string, project: { config: Pick<SddConfig, "factory"> }): void {
  for (const notice of [noticeEndedRuns, noticeUndoneMerges]) {
    try {
      // When somebody else is looking right now, they find it
      withFileLockSync(path.join(resolveRepoStateDir(rootDir), "locks", `${notice.name}.lock`), () => notice(rootDir, project.config.factory?.vcs), { timeoutMs: 100 });
    } catch {
      // The next time
    }
  }
}

function noticeEndedRuns(rootDir: string): void {
  for (const run of listDeadRuns(rootDir)) {
    // Without a stage it was left behind by a version that did not look for them, maybe months ago
    if (isStage(run.stage)) {
      recordIncident(rootDir, {
        timestamp: run.updatedAt,
        runId: run.runId,
        initiativeId: run.initiativeId ?? "default",
        kind: "event",
        failureClass: "RUN_INTERRUPTED",
        problem: { code: "run-interrupted", stage: run.stage },
        sample: `The process ended while it was at '${run.currentStage}'.`,
      });
    }
    dropDeadRun(rootDir, run); // Only now: when recording fails, the next one finds it
  }
}

// --- Undone merges ----------------------------------------------------------------------------

type VcsSettings = NonNullable<SddConfig["factory"]>["vcs"];

/** The commits a merge brings, to recognize them when one is undone. Known only while it is being merged. */
export function commitsOf(rootDir: string, pr: Pick<PullRequestRecord, "verification_attestation">): string[] | undefined {
  const { base_sha, head_sha } = pr.verification_attestation ?? {};
  if (!base_sha || !head_sha) return undefined;
  const res = runCommand(["git", "rev-list", "--max-count=200", `${base_sha}..${head_sha}`], { cwd: rootDir });
  return res.exitCode === 0 ? res.stdout.toString().split("\n").filter(Boolean).map((sha) => sha.slice(0, 12)) : undefined;
}

interface Revert {
  commit: string;
  date: string;
  /** `keeps`: when a merge was undone, the parent whose content stayed. */
  targets: { sha: string; keeps?: string }[];
}

/** Exactly what Git, GitHub and GitLab write. Text that only talks about a revert has more on the line. */
const REVERTS = /^This reverts commit ([0-9a-f]{40})(?:\.?$|, reversing\nchanges made to ([0-9a-f]{40})\.?$)/gm;

/** Finds merges of the Factory that somebody undid with `git revert`, here or on the server, and those that came back. */
function noticeUndoneMerges(rootDir: string, vcs: VcsSettings): void {
  const outcomes = readTrustOutcomes(rootDir);
  const merges = new Map(outcomes.flatMap((o) => (o.outcome === "merged" && o.commit_sha ? [[o.commit_sha, o] as const] : [])));
  if (merges.size === 0) return;
  const git = (...args: string[]) => {
    const res = runCommand(["git", ...args], { cwd: rootDir });
    return res.exitCode === 0 ? res.stdout.toString().trim() : "";
  };

  const byBase = Map.groupBy(merges.values(), (m) => m.base_branch ?? vcs?.base_branch ?? "main");
  const tips = new Map([...byBase.keys()].map((base) => [base, [`refs/heads/${base}`, `refs/remotes/${vcs?.remote ?? "origin"}/${base}`].map((ref) => git("rev-parse", "--verify", "--quiet", ref)).filter(Boolean)]));
  // Most of the time nothing has changed since the last look
  const memory = path.join(resolveRepoStateDir(rootDir), "undone-merges", `${fingerprint(path.resolve(rootDir))}.json`);
  const seen = fingerprint(JSON.stringify([[...tips], outcomes.length]));
  if (fs.existsSync(memory) && fs.readFileSync(memory, "utf8") === seen) return;

  for (const [base, own] of byBase) {
    if (tips.get(base)!.length === 0) continue;
    const since = Math.min(...own.map((m) => Date.parse(m.timestamp)).filter(Number.isFinite)) - 24 * 60 * 60_000;
    // Oldest first
    const log = git("log", "--reverse", "--topo-order", `--since=@${Math.floor(since / 1000)}`, "--grep=^This reverts commit", "--format=%H%x00%cI%x00%B%x01", ...tips.get(base)!, "--");
    const reverts = log.split("\x01").flatMap((entry): Revert[] => {
      const [commit, date, message = ""] = entry.trim().split("\0");
      const targets = [...message.replaceAll("\r", "").matchAll(REVERTS)].map(([, sha, keeps]) => ({ sha, keeps }));
      return targets.length > 0 ? [{ commit, date, targets }] : [];
    });
    for (const [merge, { undone, by }] of whatHappened(reverts, own, (sha) => git("rev-parse", "--verify", "--quiet", `${sha}^1`))) {
      const known = outcomes.findLast((o) => (o.outcome === "reverted" || o.outcome === "restored") && isSame(o, merge));
      const note = `${undone ? "Reverted" : "Brought back"} by ${by.commit.slice(0, 7)}`;
      const { commits: _, ...same } = merge;
      if (undone && known?.outcome !== "reverted") recordTrustOutcome(rootDir, { ...same, timestamp: by.date, outcome: "reverted", actor: "git", note });
      // Only what was found here: a person who reported it had a reason
      if (!undone && known?.outcome === "reverted" && known.actor === "git") recordTrustOutcome(rootDir, { ...same, timestamp: by.date, outcome: "restored", actor: "git", note });
    }
  }
  fs.mkdirSync(path.dirname(memory), { recursive: true });
  atomicWriteFileSync(memory, seen);
}

/** Follows the reverts in their order: undone, brought back, undone again. Only merges that a revert is about are in the result. */
function whatHappened(reverts: Revert[], merges: TrustOutcomeEntry[], firstParent: (sha: string) => string): Map<TrustOutcomeEntry, { undone: boolean; by: Revert }> {
  const byCommit = new Map(reverts.map((r) => [r.commit, r]));
  const state = new Map<TrustOutcomeEntry, { undone: boolean; by: Revert }>();
  const apply = ({ sha, keeps }: Revert["targets"][number], undone: boolean, by: Revert) => {
    const earlier = byCommit.get(sha);
    // A revert of a revert brings the change back
    if (earlier) return earlier.targets.forEach((target) => apply(target, !undone, by));
    const merge = merges.find((m) => sha.startsWith(m.commit_sha!)) ?? merges.find((m) => m.commits?.some((c) => sha.startsWith(c)));
    // `git revert -m 2` keeps the change and removes what the base branch had
    if (merge && (!keeps || keeps === firstParent(sha))) state.set(merge, { undone, by });
  };
  for (const revert of reverts) for (const target of revert.targets) apply(target, true, revert);
  return state;
}

const isSame = (a: TrustOutcomeEntry, b: TrustOutcomeEntry): boolean => (a.commit_sha ? a.commit_sha === b.commit_sha : Boolean(a.pr_id) && a.pr_id === b.pr_id && a.initiative_id === b.initiative_id);
const fingerprint = (text: string): string => crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);

// --- Errors -----------------------------------------------------------------------------------

/** A mistake in SDD Forge itself, also when it does not handle a wrong setting. Other errors have a message for the person who reads it. */
const isCrash = (err: unknown): boolean => !(err instanceof Error) || err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError;

/** Recorded with a run, so that the command line does not count it again. */
const noted = new Set<unknown>();

/** Records an error that ended a run. */
export function noteRunError(rootDir: string, err: unknown, run: { runId: string; initiativeId: string; stage?: Stage }): void {
  noted.add(err);
  const code: ProblemCode = err instanceof RunError ? err.problem : isCrash(err) ? "sdd-crashed" : "other";
  noteIncident(rootDir, { runId: run.runId, initiativeId: run.initiativeId, kind: "event", failureClass: "RUN_ERROR", problem: { code, stage: run.stage }, sample: describe(err) });
}

/** Records an error that ended a command, when it is our mistake and not a wrong use. */
export function noteCommandError(rootDir: string, err: unknown, command: string): void {
  if (!isCrash(err) || noted.has(err)) return;
  noteIncident(rootDir, { runId: `command-${Date.now()}`, initiativeId: "default", kind: "event", failureClass: `COMMAND_ERROR:${command}`, problem: { code: "sdd-crashed" }, sample: describe(err) });
}

/** The message, and for a crash the place in our own code. */
function describe(err: unknown): string {
  if (!(err instanceof Error)) return `Thrown: ${typeof err}`;
  const at = isCrash(err) ? /src\/[\w./-]+\.ts:\d+/.exec((err.stack ?? "").replaceAll(FRAMEWORK_ROOT + path.sep, ""))?.[0] : undefined;
  return at ? `${at} ${err.name}: ${err.message}` : err.message;
}
