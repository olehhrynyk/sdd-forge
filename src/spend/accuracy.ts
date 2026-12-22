import type { CostEstimate } from "./estimate.ts";
import { appendSpendFile, readSpend, readSpendFile, sameWork, sumUsd } from "./ledger.ts";

/** An estimate as it was made, reduced to what is needed to check it later. */
interface KeptEstimate {
  id: string;
  at: string;
  project: string;
  initiative: string;
  stage: string;
  spentUsd: number;
  likelyUsd: number;
  planForUsd: number;
  highUsd: number;
  limitUsd: number;
  /** What the estimate had been multiplied with. */
  correction: number;
}

export interface FinishedWork {
  project: string;
  initiative: string;
  finishedAt: string;
}

export interface CheckedEstimate {
  project: string;
  initiative: string;
  at: string;
  stage: string;
  likelyUsd: number;
  highUsd: number;
  /** The highest number the estimate gave: what people were told to plan for as a limit, spending before it taken off. */
  limitUsd: number;
  realUsd: number;
  /** The real cost was not above the suggested limit. */
  inside: boolean;
}

export interface Accuracy {
  checked: CheckedEstimate[];
  /** Finished initiatives with an estimate. */
  finished: number;
  inside: number;
  /** Multiply new estimates with this. */
  correction: number;
}

const ESTIMATES = "estimates.jsonl";
const FINISHED = "finished.jsonl";
/** With fewer, one odd initiative would bend every estimate after it. */
const ENOUGH_TO_CORRECT = 3;
const LAST = 10;

export function saveEstimate(rootDir: string, e: CostEstimate): void {
  const kept: KeptEstimate = {
    id: e.id,
    at: e.at,
    project: e.project,
    initiative: e.initiative,
    stage: e.stage,
    spentUsd: e.spentUsd,
    likelyUsd: e.likelyUsd,
    planForUsd: e.planForUsd,
    highUsd: e.highUsd,
    limitUsd: e.suggestedLimitUsd,
    correction: e.basis.correction,
  };
  appendSpendFile(rootDir, ESTIMATES, kept);
}

/** An initiative is done: its first estimate can now be checked. */
export function markFinished(rootDir: string, project: string, initiative: string): void {
  if (readSpendFile<FinishedWork>(rootDir, FINISHED).some((f) => sameWork(f, project, initiative))) return;
  appendSpendFile(rootDir, FINISHED, { project, initiative, finishedAt: new Date().toISOString() } satisfies FinishedWork);
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** Compares the first estimate of every finished initiative with what it cost from then on. */
export function readAccuracy(rootDir: string): Accuracy {
  const estimates = readSpendFile<KeptEstimate>(rootDir, ESTIMATES);
  const spend = readSpend(rootDir);
  const uncorrected: number[] = [];
  const checked = readSpendFile<FinishedWork>(rootDir, FINISHED).flatMap(({ project, initiative, finishedAt }): CheckedEstimate[] => {
    const first = estimates.find((e) => sameWork(e, project, initiative));
    const calls = spend.filter((r) => sameWork(r, project, initiative) && r.at <= finishedAt);
    if (!first || calls.length === 0 || first.likelyUsd <= 0) return [];
    const realUsd = Math.max(0, Math.round((sumUsd(calls) - first.spentUsd) * 10_000) / 10_000);
    const limitUsd = Math.round((first.limitUsd - first.spentUsd) * 100) / 100;
    uncorrected.push(realUsd / (first.likelyUsd / first.correction));
    return [{ project, initiative, at: first.at, stage: first.stage, likelyUsd: first.likelyUsd, highUsd: first.highUsd, limitUsd, realUsd, inside: realUsd <= limitUsd }];
  });
  const recent = uncorrected.slice(-LAST);
  const correction = recent.length < ENOUGH_TO_CORRECT ? 1 : Math.round(Math.min(4, Math.max(0.5, median(recent))) * 100) / 100;
  return { checked, finished: checked.length, inside: checked.filter((c) => c.inside).length, correction };
}
