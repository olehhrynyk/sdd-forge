import fs from "node:fs";
import path from "node:path";
import type { AutonomyRung, TrustCalibrationConfig } from "../types.ts";
import { lockedAppendLineSync, resolveRepoStateDir } from "./concurrency.ts";
import { recordIncident } from "./incidents.ts";

/** `restored`: a reverted change was brought back, so the revert no longer counts. */
export type TrustOutcomeKind = "merged" | "reverted" | "restored" | "escaped_defect" | "held";

export interface TrustOutcomeEntry {
  timestamp: string;
  initiative_id: string;
  pr_id?: string;
  branch?: string;
  commit_sha?: string | null;
  base_branch?: string;
  /** What a merge brought, shortened. */
  commits?: string[];
  rung?: AutonomyRung | string;
  undo_tier?: "NO_UNDO" | "CLEANUP_UNDO" | "ONE_CLICK_UNDO";
  outcome: TrustOutcomeKind;
  actor?: string;
  note?: string;
}

export interface TrustCalibrationReport {
  enabled: boolean;
  windowSize: number;
  maxRevertRate: number;
  totalEntries: number;
  windowMerges: number;
  windowReverts: number;
  windowEscapedDefects: number;
  windowHeld: number;
  noUndoReverts: number;
  revertRate: number;
  /** Count of distinct un-reverted clean merges recorded in the ledger */
  cleanDistinctMerges: number;
  /** Configured minimum clean merges required before unattended autopilot autonomy (default 0) */
  minCleanMergesForAutonomy: number;
  shouldDemote: boolean;
  demotionReason?: string;
  recentOutcomes: TrustOutcomeEntry[];
}

export const TRUST_LEDGER_REL_PATH = ".sdd/audit/trust-outcomes.jsonl";

/**
 * Appends one outcome event (`merged` | `reverted` | `escaped_defect` | `held`) to
 * `.sdd/audit/trust-outcomes.jsonl` under an advisory file lock.
 */
export function recordTrustOutcome(
  rootDir: string,
  entry: Omit<TrustOutcomeEntry, "timestamp"> & { timestamp?: string },
): TrustOutcomeEntry {
  const full: TrustOutcomeEntry = {
    timestamp: entry.timestamp ?? new Date().toISOString(),
    initiative_id: entry.initiative_id,
    pr_id: entry.pr_id,
    branch: entry.branch,
    commit_sha: entry.commit_sha ?? null,
    base_branch: entry.base_branch,
    commits: entry.commits,
    rung: entry.rung,
    undo_tier: entry.undo_tier,
    outcome: entry.outcome,
    actor: entry.actor,
    note: entry.note,
  };
  const ledgerPath = path.join(rootDir, TRUST_LEDGER_REL_PATH);
  const lockPath = path.join(resolveRepoStateDir(rootDir), "locks", "trust-ledger.lock");
  // First, because the outcome below is what later looks take as done. When that one fails, the next look records this
  // again under the same run id, and it still counts once
  if (full.outcome === "reverted" || full.outcome === "escaped_defect") {
    recordIncident(rootDir, {
      timestamp: full.timestamp,
      runId: `after-merge-${full.commit_sha ?? full.pr_id ?? full.initiative_id}`,
      initiativeId: full.initiative_id,
      kind: "event",
      failureClass: `AFTER_MERGE:${full.outcome}`,
      problem: { code: full.outcome === "reverted" ? "merge-undone" : "bug-after-merge" },
      sample: full.note ?? `${full.pr_id ?? full.initiative_id}`,
    });
  }
  lockedAppendLineSync(ledgerPath, null, JSON.stringify(full), lockPath);
  return full;
}

export function readTrustOutcomes(rootDir: string): TrustOutcomeEntry[] {
  const ledgerPath = path.join(rootDir, TRUST_LEDGER_REL_PATH);
  if (!fs.existsSync(ledgerPath)) return [];
  const entries: TrustOutcomeEntry[] = [];
  for (const line of fs.readFileSync(ledgerPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<TrustOutcomeEntry>;
      if (parsed.outcome && parsed.initiative_id) {
        entries.push({
          timestamp: String(parsed.timestamp ?? ""),
          initiative_id: String(parsed.initiative_id),
          pr_id: parsed.pr_id ? String(parsed.pr_id) : undefined,
          branch: parsed.branch ? String(parsed.branch) : undefined,
          commit_sha: parsed.commit_sha ?? null,
          base_branch: parsed.base_branch ? String(parsed.base_branch) : undefined,
          commits: Array.isArray(parsed.commits) ? parsed.commits.map(String) : undefined,
          rung: parsed.rung,
          undo_tier: parsed.undo_tier,
          outcome: parsed.outcome,
          actor: parsed.actor,
          note: parsed.note,
        });
      }
    } catch {
      // Ignore malformed line
    }
  }
  return entries;
}

/** Without reverts that were taken back. */
export function standingOutcomes(rootDir: string): TrustOutcomeEntry[] {
  const restored = new Set<string>();
  // From the end, where a restored change says that the reverts before it no longer count
  return readTrustOutcomes(rootDir)
    .toReversed()
    .filter((e) => {
      if (e.outcome === "restored" && e.commit_sha) restored.add(e.commit_sha);
      return e.outcome !== "reverted" || !e.commit_sha || !restored.has(e.commit_sha);
    })
    .toReversed();
}

/** Merges since a time, and how many of them were undone. One that was recorded twice, once without its commit or under another initiative, is one. */
export function countMerges(outcomes: TrustOutcomeEntry[], isIn: (time: string) => boolean): { merges: number; undone: number } {
  const namesOf = (o: TrustOutcomeEntry) => [...(o.commit_sha ? [`commit ${o.commit_sha}`] : []), ...(o.pr_id ? [`pr ${o.pr_id}`] : []), ...(!o.commit_sha && !o.pr_id ? [`initiative ${o.initiative_id}`] : [])];
  const found = new Map<string, { undone: boolean; recent: boolean }>();
  for (const o of outcomes) {
    if (o.outcome !== "merged") continue;
    const names = namesOf(o);
    const merge = names.map((n) => found.get(n)).find(Boolean) ?? { undone: false, recent: false };
    merge.recent ||= isIn(o.timestamp);
    for (const name of names) found.set(name, merge);
  }
  for (const o of outcomes) if (o.outcome === "reverted") for (const name of namesOf(o)) if (found.has(name)) found.get(name)!.undone = true;
  const recent = [...new Set(found.values())].filter((m) => m.recent);
  return { merges: recent.length, undone: recent.filter((m) => m.undone).length };
}

/**
 * Evaluates rolling revert & escaped-defect rate over the most recent `windowSize` landed/reverted
 * outcomes. Triggers automatic demotion of `autopilot` / `full-autopilot` -> `draft` whenever:
 * 1. Any `NO_UNDO` (DDL/PII/ODPS) revert occurred in the window (when `demote_on_no_undo_revert !== false`), OR
 * 2. `(windowReverts + windowEscapedDefects) / denominator > maxRevertRate` (default 5%).
 */
export function evaluateTrustCalibration(
  rootDir: string,
  cfg?: TrustCalibrationConfig,
): TrustCalibrationReport {
  const enabled = cfg?.enabled ?? true;
  const windowSize = Math.max(1, cfg?.window_size ?? 20);
  const maxRevertRate = cfg?.max_revert_rate ?? 0.05;
  const demoteOnNoUndo = cfg?.demote_on_no_undo_revert ?? true;
  const minCleanMergesForAutonomy = Math.max(0, Math.floor(cfg?.min_clean_merges_for_autonomy ?? 0));

  const all = standingOutcomes(rootDir);
  const landedOrBad = all.filter(
    (e) => e.outcome === "merged" || e.outcome === "reverted" || e.outcome === "escaped_defect",
  );
  const window = landedOrBad.slice(-windowSize);
  const recentOutcomes = all.slice(-Math.min(10, windowSize));

  // Count distinct clean merges (discounting any PR/initiative that later suffered a revert or escaped defect)
  const taintedKeys = new Set<string>();
  const mergedKeys = new Set<string>();
  for (const e of all) {
    const key = e.pr_id || e.initiative_id;
    if (e.outcome === "reverted" || e.outcome === "escaped_defect") {
      taintedKeys.add(key);
    } else if (e.outcome === "merged") {
      mergedKeys.add(key);
    }
  }
  let cleanDistinctMerges = 0;
  for (const k of mergedKeys) {
    if (!taintedKeys.has(k)) cleanDistinctMerges++;
  }

  const windowMerges = window.filter((e) => e.outcome === "merged").length;
  const windowReverts = window.filter((e) => e.outcome === "reverted").length;
  const windowEscapedDefects = window.filter((e) => e.outcome === "escaped_defect").length;
  const windowHeld = all.slice(-windowSize).filter((e) => e.outcome === "held").length;
  const noUndoReverts = window.filter(
    (e) => (e.outcome === "reverted" || e.outcome === "escaped_defect") && e.undo_tier === "NO_UNDO",
  ).length;

  const badCount = windowReverts + windowEscapedDefects;
  const denom = Math.max(1, windowMerges + badCount);
  const revertRate = badCount === 0 ? 0 : Number((badCount / denom).toFixed(4));

  let shouldDemote = false;
  let demotionReason: string | undefined;

  if (enabled && badCount > 0) {
    if (demoteOnNoUndo && noUndoReverts > 0) {
      shouldDemote = true;
      demotionReason = `trust_demotion: ${noUndoReverts} NO_UNDO (DDL/PII/ODPS) revert/escaped defect recorded in last ${window.length} outcome(s)`;
    } else if (revertRate > maxRevertRate) {
      shouldDemote = true;
      demotionReason = `trust_demotion: rolling revert/escaped-defect rate ${(revertRate * 100).toFixed(1)}% (${badCount}/${denom}) exceeds threshold ${(maxRevertRate * 100).toFixed(1)}%`;
    }
  }

  if (enabled && !shouldDemote && minCleanMergesForAutonomy > 0 && cleanDistinctMerges < minCleanMergesForAutonomy) {
    shouldDemote = true;
    demotionReason = `trust_hold: ${cleanDistinctMerges}/${minCleanMergesForAutonomy} distinct clean un-reverted merge(s) recorded (prove it before unattended autonomy)`;
  }

  return {
    enabled,
    windowSize,
    maxRevertRate,
    totalEntries: all.length,
    windowMerges,
    windowReverts,
    windowEscapedDefects,
    windowHeld,
    noUndoReverts,
    revertRate,
    cleanDistinctMerges,
    minCleanMergesForAutonomy,
    shouldDemote,
    demotionReason,
    recentOutcomes,
  };
}
