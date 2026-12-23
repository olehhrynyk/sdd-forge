import { LiveRunTracker } from "../factory/live-state.ts";
import type { WorkerBrief, WorkerDriver } from "../factory/types.ts";
import { drawPrice, pricedName, pricesOfSimilarCalls, quantile, roundedLimit } from "./estimate.ts";
import { appendSpendFile, FRAMEWORK_PROJECT, readSpend, readSpendFile, type SpendSource, starterHistory } from "./ledger.ts";
import { type CallKey, type ChosenLimit, chooseLimit, SpendLimit } from "./limit.ts";
import { isPaidDriver, kindOf, meterDriver } from "./meter.ts";

/** How an `evolve` run ended, for the UI. What it cost is in the ledger. */
export interface EvolveOutcome {
  at: string;
  run: string;
  kind: "scout" | "post-run" | "build" | "compare";
  title: string;
  models: string[];
  result: string;
  usd: number;
  limitUsd?: number;
}

const OUTCOMES = "evolve-runs.jsonl";
export const recordEvolveOutcome = (rootDir: string, outcome: Omit<EvolveOutcome, "at">): void => appendSpendFile(rootDir, OUTCOMES, { at: new Date().toISOString(), ...outcome });
export const readEvolveOutcomes = (rootDir: string): EvolveOutcome[] => readSpendFile<EvolveOutcome>(rootDir, OUTCOMES);

export interface CallsEstimate {
  likelyUsd: number;
  planForUsd: number;
  suggestedLimitUsd: number;
  /** Too few comparable calls: the limit leaves twice the room. */
  thin: boolean;
}

/** What a fixed list of calls will cost. */
export function estimateCalls(rootDir: string, source: SpendSource, calls: CallKey[], runs = 5_000): CallsEstimate {
  const history = [...readSpend(rootDir), ...starterHistory()];
  const paid = calls.filter((call) => isPaidDriver(call.driver));
  const prices = paid.map((call) => pricesOfSimilarCalls(history, { ...call, source, project: FRAMEWORK_PROJECT, kind: kindOf(call.role, call.stage), model: pricedName(call.model) }));
  let state = 1;
  const next = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647; // The same numbers every time
  const totals = Array.from({ length: runs }, () => prices.reduce((sum, p) => sum + drawPrice(p, next), 0)).sort((a, b) => a - b);
  const thin = prices.some((p) => p.thin);
  const planForUsd = quantile(totals, 0.8);
  return { likelyUsd: quantile(totals, 0.5), planForUsd, suggestedLimitUsd: paid.length > 0 ? roundedLimit(planForUsd * (thin ? 2 : 1)) : 0, thin };
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/**
 * Agent work outside of the Factory: estimated before it starts, every call in the ledger, within a limit, and visible in
 * the UI while it runs. Declare it with `using`, so that it disappears from the UI however the work ends.
 */
export class PaidRun {
  readonly limit: SpendLimit;
  readonly chosen?: ChosenLimit;
  private readonly live: LiveRunTracker;
  private readonly spentBefore: number;
  private phase = "";
  private seq = 0;

  constructor(
    private readonly work: {
      rootDir: string;
      source: SpendSource;
      /** An idea, or one run of the arena. The limit counts everything spent on it. */
      initiative: string;
      runId: string;
      title: string;
      calls: CallKey[];
      asked?: number;
      configuredUsd?: number;
      onEvent?: (message: string) => void;
    },
  ) {
    const { rootDir, source, initiative, runId, title, calls } = work;
    const estimate = estimateCalls(rootDir, source, calls);
    const paid = estimate.suggestedLimitUsd > 0;
    const spentBefore = new SpendLimit({ rootDir, source, project: FRAMEWORK_PROJECT, initiative }).spentUsd;
    this.spentBefore = spentBefore;
    this.chosen = paid
      ? chooseLimit(rootDir, {
          project: FRAMEWORK_PROJECT,
          initiative,
          asked: work.asked,
          configured: work.configuredUsd ? { usd: work.configuredUsd, from: "improvements/evolve.yaml" } : undefined,
          suggestedUsd: roundedLimit(spentBefore + estimate.suggestedLimitUsd),
        })
      : undefined;
    this.live = new LiveRunTracker(rootDir, { runId, projectId: FRAMEWORK_PROJECT, initiativeId: initiative, driver: [...new Set(calls.map((c) => c.driver))].join(" + "), kind: "evolve", title });
    const likelyTotalUsd = Math.round((spentBefore + estimate.likelyUsd) * 100) / 100;
    const show = (spentUsd: number) => this.live.setSpend({ spentUsd, limitUsd: this.chosen?.usd, likelyTotalUsd: Math.max(likelyTotalUsd, spentUsd) });
    this.limit = new SpendLimit({ rootDir, source, project: FRAMEWORK_PROJECT, initiative, limit: this.chosen, onChange: show });
    show(spentBefore);
    if (this.chosen) {
      work.onEvent?.(
        `[SPEND] Likely ${usd(estimate.likelyUsd)}, plan for ${usd(estimate.planForUsd)}${estimate.thin ? " (LOW CONFIDENCE: few comparable calls so far)" : ""}. Limit: ${usd(this.chosen.usd)} (${this.chosen.from})${spentBefore > 0 ? `, ${usd(spentBefore)} of it spent before` : ""}.`,
      );
    }
  }

  /** What this run has cost so far, without earlier ones on the same idea. */
  get runUsd(): number {
    return Math.round((this.limit.spentUsd - this.spentBefore) * 10_000) / 10_000;
  }

  /** What people see while it runs: `advocates`, `skeptic`, `review`. */
  enter(phase: string): void {
    this.phase = phase;
    this.live.setStage(phase);
  }

  /** `keepFor` names calls that must still be affordable afterwards. Without the skeptic, a pitch is worth nothing. */
  agent(driver: WorkerDriver, keepFor: CallKey[] = []): WorkerDriver {
    const { rootDir, source, initiative } = this.work;
    const metered = meterDriver(driver, { rootDir, source, project: FRAMEWORK_PROJECT, initiative });
    const shown: WorkerDriver = {
      id: driver.id,
      dispatch: async (brief: WorkerBrief) => {
        const workerKey = `${brief.role}#${++this.seq}`;
        this.live.registerWorker({ workerKey, step: this.seq, action: this.phase || brief.stage, role: brief.role, model: brief.model, driver: driver.id, timeoutMs: brief.timeoutMs });
        try {
          return await metered.dispatch({
            ...brief,
            onActivity: (snap) => {
              this.live.recordWorkerActivity(workerKey, snap.lastActivityEpochMs);
              brief.onActivity?.(snap);
            },
            onUsage: (usage) => {
              this.live.recordWorkerUsage(workerKey, usage.costUsd, usage.totalTokens);
              brief.onUsage?.(usage);
            },
          });
        } finally {
          this.live.unregisterWorker(workerKey);
        }
      },
    };
    return this.limit.guard(shown, keepFor);
  }

  [Symbol.dispose](): void {
    this.live.finalize();
  }
}
