import type { RunFactoryOptions } from "./orchestrator.ts";
import { runFactory } from "./orchestrator.ts";
import type { FactoryRunResult } from "./types.ts";

export interface BatchInitiativeTarget {
  rootDir: string;
  initiativeId?: string;
}

export interface BatchDispatcherOptions
  extends Omit<RunFactoryOptions, "rootDir" | "initiativeId"> {
  /** Max initiatives executing concurrently across this batch (default: 2). */
  maxConcurrentInitiatives?: number;
}

export interface BatchItemOutcome {
  rootDir: string;
  initiativeId?: string;
  status: FactoryRunResult["status"] | "ERROR";
  result?: FactoryRunResult;
  error?: string;
  durationMs: number;
}

export interface FactoryBatchSummary {
  total: number;
  maxConcurrentInitiatives: number;
  peakActiveInitiatives: number;
  counts: Record<string, number>;
  outcomes: BatchItemOutcome[];
}

/**
 * Local zero-dependency multi-PR batch dispatcher (`bun run factory batch`).
 * Queues an arbitrary number of initiatives/PRs, bounds concurrent active executions
 * to `maxConcurrentInitiatives` (releasing slots immediately on `PAUSED_AT_GATE`),
 * and reports a structured summary without external queue infrastructure.
 */
export async function runFactoryBatch(
  targets: BatchInitiativeTarget[],
  opts: BatchDispatcherOptions = {},
): Promise<FactoryBatchSummary> {
  const maxConcurrent = Math.max(1, Math.floor(opts.maxConcurrentInitiatives ?? 2));
  const queue = [...targets];
  const outcomes: BatchItemOutcome[] = new Array(targets.length);
  let nextIdx = 0;
  let active = 0;
  let peakActive = 0;

  const workerLoop = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= queue.length) return;
      const target = queue[idx];
      active++;
      if (active > peakActive) peakActive = active;
      const started = performance.now();
      try {
        opts.onEvent?.(
          `[BATCH] Dispatching ${idx + 1}/${targets.length}: initiative=${target.initiativeId ?? "default"} (active=${active}/${maxConcurrent})`,
        );
        const res = await runFactory({
          ...opts,
          rootDir: target.rootDir,
          initiativeId: target.initiativeId,
          maxConcurrentInitiatives: maxConcurrent,
        });
        outcomes[idx] = {
          rootDir: target.rootDir,
          initiativeId: target.initiativeId,
          status: res.status,
          result: res,
          durationMs: Math.round(performance.now() - started),
        };
      } catch (err) {
        outcomes[idx] = {
          rootDir: target.rootDir,
          initiativeId: target.initiativeId,
          status: "ERROR",
          error: err instanceof Error ? err.message : String(err),
          durationMs: Math.round(performance.now() - started),
        };
      } finally {
        active--;
      }
    }
  };

  const workerCount = Math.min(maxConcurrent, Math.max(1, targets.length));
  await Promise.all(Array.from({ length: workerCount }, () => workerLoop()));

  const counts: Record<string, number> = {};
  for (const o of outcomes) {
    counts[o.status] = (counts[o.status] ?? 0) + 1;
  }

  return {
    total: targets.length,
    maxConcurrentInitiatives: maxConcurrent,
    peakActiveInitiatives: peakActive,
    counts,
    outcomes,
  };
}
