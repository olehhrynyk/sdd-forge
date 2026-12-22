import type { TokenUsage, WorkerBrief, WorkerDriver } from "../factory/types.ts";
import { type CallPrices, pricedName, pricesOfSimilarCalls, quantile } from "./estimate.ts";
import { appendSpendFile, readSpend, readSpendFile, sameWork, type SpendRow, type SpendSource, starterHistory, sumUsd } from "./ledger.ts";
import { isPaidDriver, kindOf } from "./meter.ts";

/** Where a limit comes from, in words for people. */
export type LimitOrigin = "--max-cost" | "factory.budgets.max_cost_usd" | "improvements/evolve.yaml" | "suggested by the estimate";

export interface ChosenLimit {
  usd: number;
  from: LimitOrigin;
}

const LIMITS = "limits.jsonl";
type KeptLimit = ChosenLimit & { at: string; project: string; initiative: string };

/** The limit this piece of work had so far. It counts all runs, so it has to outlast each of them. */
export function readLimit(rootDir: string, project: string, initiative: string): ChosenLimit | undefined {
  const kept = readSpendFile<KeptLimit>(rootDir, LIMITS).filter((l) => sameWork(l, project, initiative)).at(-1);
  return kept && { usd: kept.usd, from: kept.from };
}

/**
 * The most a piece of work may cost, all its runs together. What a person said wins, then what they said earlier, then
 * the settings. Without any of these it is what the estimate suggests, so no paid run is without a limit.
 */
export function chooseLimit(
  rootDir: string,
  { project, initiative, asked, configured, suggestedUsd }: { project: string; initiative: string; asked?: number; configured?: ChosenLimit; suggestedUsd?: number },
): ChosenLimit | undefined {
  const earlier = readLimit(rootDir, project, initiative);
  const chosen: ChosenLimit | undefined = asked
    ? { usd: asked, from: "--max-cost" }
    : earlier?.from === "--max-cost"
      ? earlier
      : (configured ?? earlier ?? (suggestedUsd ? { usd: suggestedUsd, from: "suggested by the estimate" } : undefined));
  if (chosen && chosen.from !== configured?.from && (chosen.usd !== earlier?.usd || chosen.from !== earlier.from)) {
    appendSpendFile(rootDir, LIMITS, { at: new Date().toISOString(), project, initiative, ...chosen } satisfies KeptLimit);
  }
  return chosen;
}

/** Thrown instead of starting a call that could go over the limit. */
export class SpendLimitReached extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpendLimitReached";
  }
}

/** Claude Code notices that it is over its limit only after the answer that took it there. */
const HEADROOM = 0.9;
/** With few comparable calls, the most expensive of them is not the most expensive there can be. */
const THIN_HISTORY = 1.5;

export interface CallKey {
  role: string;
  stage: string;
  driver: string;
  model: string;
  effort: string;
}

const callId = (call: CallKey) => [call.role, kindOf(call.role, call.stage), call.driver, call.model, call.effort].join("|");

/** Watches over the money of one piece of work while its calls run, also when several run side by side. */
export class SpendLimit {
  /** A call was stopped by its tool because it had used up its share. */
  stoppedACall = false;
  private spent: number;
  private readonly reserved = new Map<symbol, number>();
  private readonly prices = new Map<string, number>();
  private readonly medians = new Map<string, number>();
  private history?: SpendRow[];

  constructor(private readonly work: { rootDir: string; source: SpendSource; project: string; initiative: string; limit?: ChosenLimit; onChange?: (spentUsd: number) => void }) {
    this.spent = sumUsd(readSpend(work.rootDir).filter((r) => sameWork(r, work.project, work.initiative)));
  }

  get limitUsd(): number | undefined {
    return this.work.limit?.usd;
  }

  get spentUsd(): number {
    return Math.round(this.spent * 10_000) / 10_000;
  }

  /** What new calls may still use: the limit without what is spent and without what running calls may spend. */
  get leftUsd(): number {
    if (this.limitUsd === undefined) return Number.POSITIVE_INFINITY;
    return this.limitUsd - this.spent - [...this.reserved.values()].reduce((sum, usd) => sum + usd, 0);
  }

  /** The expensive case: 95 of 100 calls like this cost less. */
  expensive(call: CallKey): number {
    if (!isPaidDriver(call.driver)) return 0;
    const kind = kindOf(call.role, call.stage);
    const key = callId(call);
    if (!this.prices.has(key)) {
      this.history ??= [...readSpend(this.work.rootDir), ...starterHistory()];
      const similar: CallPrices = pricesOfSimilarCalls(this.history, { ...call, project: this.work.project, source: this.work.source, kind, model: pricedName(call.model) });
      const sorted = [...similar.usd].sort((a, b) => a - b);
      const highest = quantile(sorted, 0.95);
      this.medians.set(key, quantile(sorted, 0.5));
      this.prices.set(key, similar.thin ? highest * THIN_HISTORY : highest);
    }
    return this.prices.get(key)!;
  }

  /** What such calls usually cost. 0 when nothing is known or nothing is paid. */
  usual(call: CallKey): number {
    this.expensive(call);
    return this.medians.get(callId(call)) ?? 0;
  }

  /** How many calls like this could start side by side. */
  howManyFit(call: CallKey, atMost: number): number {
    const price = this.expensive(call);
    return price === 0 || this.limitUsd === undefined ? (this.leftUsd > 0 ? atMost : 0) : Math.min(atMost, Math.max(0, Math.floor(this.leftUsd / price)));
  }

  fits(calls: CallKey[]): boolean {
    return this.leftUsd > 0 && calls.reduce((sum, call) => sum + this.expensive(call), 0) <= this.leftUsd;
  }

  /** Why the next call does not start, and what to do about it. */
  explain(next: string, calls: CallKey[] = []): string {
    const price = calls.reduce((sum, call) => sum + this.expensive(call), 0);
    const needs = price > 0 ? `, and ${next} can cost up to $${price.toFixed(2)}` : `. Stopped before ${next}`;
    return `Spent $${this.spentUsd.toFixed(2)} of the $${(this.limitUsd ?? 0).toFixed(2)} limit (${this.work.limit?.from})${needs}. Nothing is lost.`;
  }

  /**
   * Lets a driver start a call only when its expensive case fits, and tells it how much it may use. The money for the calls
   * in `keepFor` is not touched.
   */
  guard(driver: WorkerDriver, keepFor: CallKey[] = []): WorkerDriver {
    return {
      id: driver.id,
      // Up to the first `await` nothing else runs, so calls that start side by side see each other's reservation
      dispatch: async (brief: WorkerBrief) => {
        const call: CallKey = { role: brief.role, stage: brief.stage, driver: driver.id, model: brief.model, effort: brief.effort };
        if (this.limitUsd === undefined) return this.track(driver, brief, 0);
        if (!this.fits([call, ...keepFor])) throw new SpendLimitReached(this.explain(`the next call (${[call, ...keepFor].map((c) => c.role).join(", then ")})`, [call, ...keepFor]));
        const kept = keepFor.reduce((sum, c) => sum + this.expensive(c), 0);
        const share = (this.leftUsd - kept) / Math.max(1, brief.sharesLimitWith ?? 1);
        return this.track(driver, isPaidDriver(driver.id) ? { ...brief, maxCostUsd: Math.max(0.01, Math.floor(share * HEADROOM * 100 + 1e-6) / 100) } : brief, share);
      },
    };
  }

  private async track(driver: WorkerDriver, brief: WorkerBrief, reservedUsd: number) {
    const lease = Symbol(brief.role);
    this.reserved.set(lease, reservedUsd);
    let used: TokenUsage | undefined;
    try {
      const result = await driver.dispatch({
        ...brief,
        onUsage: (usage) => {
          used = usage;
          brief.onUsage?.(usage);
        },
      });
      used = result.usage ?? used;
      if (result.stoppedAtLimit) this.stoppedACall = true;
      return result;
    } finally {
      this.reserved.delete(lease);
      this.spent += used?.costUsd ?? 0;
      this.work.onChange?.(this.spentUsd);
    }
  }
}
