import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cleanStalePendingDirs, removeScopedPendingDir } from "../qa-evidence.ts";
import { resolveConfinedRepoPath } from "../qa-findings.ts";
import { type GoalStore, isProcessAliveWithIdentity } from "./store.ts";
import type { EvidenceRecordingRecord } from "./types.ts";

/**
 * Recordings of failures, and what a crash leaves of them. The table `evidence_recordings` says who records what, so that
 * all groups and processes of a goal share the same limits: see `reserveEvidenceRecording` in store.ts. The order is always
 * reserve, record into the pending folder, write down the finished file (`noteEvidenceArtifact`), move it to its place,
 * promote. So whatever is interrupted, the row says what is left to do.
 */

/** Of one run. */
export const MAX_VIDEOS_PER_RUN = 5;
export const MAX_RUN_EVIDENCE_BYTES = 200 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

export const sha256Of = (bytes: Uint8Array): string => crypto.createHash("sha256").update(bytes).digest("hex");

/** The file that a row says was finished, when it is in its place: a regular file inside the evidence folder with exactly that content. */
function finishedArtifact(evidenceRootAbs: string, { artifactPath, artifactBytes, sha256 }: EvidenceRecordingRecord): { artifactPath: string; artifactBytes: number; sha256: string } | null {
  if (!artifactPath || !sha256 || artifactBytes <= 0) return null;
  const rel = path.relative(evidenceRootAbs, artifactPath);
  if (!rel || rel.startsWith(".") || path.isAbsolute(rel) || !resolveConfinedRepoPath(evidenceRootAbs, rel, "evidence").ok) return null;
  const stat = fs.lstatSync(artifactPath, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size !== artifactBytes || sha256Of(fs.readFileSync(artifactPath)) !== sha256) return null;
  return { artifactPath, artifactBytes, sha256 };
}

export interface ReconciledRecordings {
  /** Ids of recordings whose file was in its place already when they were interrupted. */
  promoted: string[];
  abandoned: string[];
}

/**
 * Settles recordings whose process is gone. One that had moved its file to its place counts as made, or the same failure
 * would be recorded twice. Of the others the pending folder goes, and their room and their cluster are free again. What a
 * process that lives is recording is never touched.
 */
export function reconcileStaleRecordings(opts: {
  store: GoalStore;
  evidenceRootAbs: string;
  /** Left out: all runs of the goal. */
  runId?: string;
  isProcessAlive?: (pid: number, processStartTime: string | null) => boolean;
}): ReconciledRecordings {
  const { store, runId, isProcessAlive = isProcessAliveWithIdentity } = opts;
  const evidenceRoot = path.resolve(opts.evidenceRootAbs);
  const reportRoot = path.dirname(evidenceRoot);
  const done: ReconciledRecordings = { promoted: [], abandoned: [] };
  const removePending = (dir: string | null): void => {
    try {
      if (dir) removeScopedPendingDir(reportRoot, dir);
    } catch {
      // The row names something that is no pending folder of ours, so nothing is deleted
    }
  };
  for (const row of store.listEvidenceRecordings({ runId, status: "recording" })) {
    if (row.pid !== null && isProcessAlive(row.pid, row.processStartTime)) continue;
    const { recordingId } = row;
    const artifact = finishedArtifact(evidenceRoot, row);
    // Win transactional ownership FIRST (`status = 'recording'` -> `'promoted'`/`'abandoned'`) before touching `row.pendingDir`
    // so a second concurrent reconciler can never delete a replacement recording's files!
    if (artifact) {
      if (store.tryPromoteEvidenceRecording({ recordingId, ...artifact })) {
        removePending(row.pendingDir);
        done.promoted.push(recordingId);
      }
    } else if (store.failEvidenceRecording({ recordingId, status: "abandoned" })) {
      removePending(row.pendingDir);
      done.abandoned.push(recordingId);
    }
  }
  // A folder is only made after its row, so one without a row under way belongs to nobody any more
  const pendingRoot = path.join(evidenceRoot, ".pending");
  cleanStalePendingDirs(evidenceRoot, (run, scope) => store.listEvidenceRecordings({ status: "recording" }).some((row) => row.pendingDir === path.join(pendingRoot, run, scope)));
  return done;
}
