import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cleanStalePendingDirs, removeScopedPendingDir } from "../qa-evidence.ts";
import { resolveConfinedRepoPath } from "../qa-findings.ts";
import { readRegularFileBounded } from "../sandbox/workspace-stage.ts";
import { type GoalStore, isProcessAliveWithIdentity } from "./store.ts";
import { sha256Text } from "./spec.ts";
import type { EvidenceRecordingRecord, OutcomeProofRecord } from "./types.ts";

/**
 * Recordings of browser checks, and what a crash leaves of them. The table `evidence_recordings` says who records what, so that
 * all groups and processes of a goal share the same limits: see `reserveEvidenceRecording` in store.ts. The order is always
 * reserve, record into the pending folder, write down the finished file (`noteEvidenceArtifact`), move it to its place,
 * promote. So whatever is interrupted, the row says what is left to do.
 */

/** Of one run. */
export const MAX_VIDEOS_PER_RUN = 5;
export const MAX_RUN_EVIDENCE_BYTES = 200 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

/** Of these, what passed may have: the rest stays free for failures, which are worth more to whoever has to repair them. */
export const MAX_PASS_VIDEOS_PER_RUN = 3;
export const MAX_PASS_EVIDENCE_BYTES = 150 * 1024 * 1024;

const PASS_PREFIX = "pass:";
/** Whose recording it is, in place of the fingerprint of a failure. Two outcomes that passed never share one. */
export const passCaptureId = (proofKey: string, candidateSha: string, groupId: string | null | undefined): string =>
  `${PASS_PREFIX}${sha256Text(`pass|${proofKey}|${candidateSha}|${groupId ?? ""}`).slice(0, 32)}`;
export const isPassCapture = (clusterFingerprint: string): boolean => clusterFingerprint.startsWith(PASS_PREFIX);

export const sha256Of = (bytes: Uint8Array): string => crypto.createHash("sha256").update(bytes).digest("hex");

/** The file that a row says was finished, when it is in its place: a regular file inside the evidence folder with exactly that content. */
export function finishedArtifact(
  evidenceRootAbs: string,
  { artifactPath, artifactBytes, sha256 }: Pick<EvidenceRecordingRecord, "artifactPath" | "artifactBytes" | "sha256">,
): { artifactPath: string; artifactBytes: number; sha256: string } | null {
  if (!artifactPath || !sha256 || artifactBytes <= 0 || artifactBytes > MAX_VIDEO_BYTES) return null;
  const rel = path.relative(evidenceRootAbs, artifactPath);
  if (!rel || rel.startsWith(".") || path.isAbsolute(rel) || !resolveConfinedRepoPath(evidenceRootAbs, rel, "evidence").ok) return null;
  const stat = fs.lstatSync(artifactPath, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size !== artifactBytes) return null;
  try {
    return sha256Of(readRegularFileBounded(artifactPath, artifactBytes)) === sha256 ? { artifactPath, artifactBytes, sha256 } : null;
  } catch {
    return null; // It was replaced since, or nobody may read it
  }
}

/** The recording of exactly this proof on exactly this candidate, when its file is still what was recorded. Of any run of the goal. */
export function verifiedPassClip<T extends Pick<EvidenceRecordingRecord, "artifactPath" | "artifactBytes" | "sha256" | "status" | "clusterFingerprint">>(
  recordings: readonly T[],
  evidenceRootAbs: string,
  { proofKey, candidateSha, groupId }: { proofKey: string; candidateSha: string; groupId: string | null | undefined },
): T | null {
  const wanted = passCaptureId(proofKey, candidateSha, groupId);
  return recordings.findLast((row) => row.status === "promoted" && row.clusterFingerprint === wanted && finishedArtifact(evidenceRootAbs, row) !== null) ?? null;
}

/** Whether `--record-evidence always` has nothing left to do for these outcomes: each passed in the current environment AND has its verified recording. */
export function haveVerifiedClips(
  store: GoalStore,
  proofs: OutcomeProofRecord[],
  of: { browserOutcomeIds: string[]; candidateSha: string; groupId: string | null; expectedIsolationIdentity?: string },
): boolean {
  if (of.browserOutcomeIds.length === 0) return true;
  const recordings = store.listEvidenceRecordings({ status: "promoted" });
  const root = path.join(store.stateDir, "evidence");
  return of.browserOutcomeIds.every((id) =>
    proofs.some(
      (p) =>
        p.outcomeId === id &&
        p.verdict === "PASS" &&
        (of.expectedIsolationIdentity === undefined || (p.details.isolationIdentity ?? "host") === of.expectedIsolationIdentity) &&
        verifiedPassClip(recordings, root, { ...of, proofKey: p.proofKey }) !== null,
    ),
  );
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
  // A folder is only made after its row; preserve both active `recording` and `quarantined` rows (non-removed containers may still write there)
  const pendingRoot = path.join(evidenceRoot, ".pending");
  const keepPending = new Set(
    [...store.listEvidenceRecordings({ status: "recording" }), ...store.listEvidenceRecordings({ status: "quarantined" })]
      .map((row) => row.pendingDir)
      .filter((dir): dir is string => Boolean(dir)),
  );
  cleanStalePendingDirs(evidenceRoot, (run, scope) => keepPending.has(path.join(pendingRoot, run, scope)));
  return done;
}
