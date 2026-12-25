import crypto from "node:crypto";
import { normalizeUsage } from "./usage.ts";
import { notInstalled } from "../factory/problems.ts";
import type { TokenUsage, WorkerBrief, WorkerDriver, WorkerResult } from "../factory/types.ts";
import { type CallKind, isMeasured, keepPlan, readSpend, recordCall, type SpendRow, type SpendSource, starterHistory, usageColumns } from "./ledger.ts";

/** What the calls of one run have in common. */
export interface MeterContext {
  rootDir: string;
  source: SpendSource;
  project: string;
  initiative: string;
}

/** One start of a tool and what it cost, also when it failed. */
export interface SettledAttempt {
  attemptId: string;
  costUsd: number;
}

/**
 * What a brief carries from the spend limit to the meter. A retry loop between the two starts the tool several times for
 * one reservation, and only the meter sees each of them.
 */
export interface MeteredBrief extends WorkerBrief {
  effectId?: string;
  attemptId?: string;
  /** Asked before the tool starts. Throws when there is no money for it, otherwise says how much it may use. */
  onAttemptStart?: () => number | undefined;
  /** Called once for every attempt. */
  onAttemptSettled?: (attempt: SettledAttempt) => void;
}

const REVIEWERS = new Set(["stage_reviewer", "code_reviewer", "reviewer_standards", "reviewer_spec", "adversarial_critic", "tie_breaker", "verifier", "evolve_skeptic"]);

/** The loop a stage belongs to. A review and the repair it asks for name the same one. */
export function loopOf(stage: string): string {
  if (stage === "fix_cycle" || stage.startsWith("validation")) return "final";
  return stage.replace(/^(phase_review|phase_fix|wave_fix):/, "");
}

const isRepair = (stage: string) => stage === "fix_cycle" || /_fix:/.test(stage);

/** The kind of the first such call. A second review of the same work is a repeat review. */
export const kindOf = (role: string, stage: string): CallKind => (REVIEWERS.has(role) ? "review" : isRepair(stage) ? "repair" : "first");

/** Tools that cost money. `mock` and `in-session` do not. */
export const isPaidDriver = (id: string): boolean => id !== "mock" && id !== "in-session";

/** Puts every call of a driver into the ledger, also the ones that fail or are stopped. */
export function meterDriver(raw: WorkerDriver, context: MeterContext): WorkerDriver {
  const { rootDir, ...columns } = context;
  const attempts = attemptCounters(context);
  return {
    id: raw.id,
    async dispatch(brief: MeteredBrief) {
      const maxCostUsd = brief.onAttemptStart?.() ?? brief.maxCostUsd;
      const attemptId = brief.attemptId ?? crypto.randomUUID();
      const started = performance.now();
      let latest: TokenUsage | undefined;
      const watched: MeteredBrief = {
        ...brief,
        attemptId,
        ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
        onUsage: (usage) => {
          latest = usage;
          brief.onUsage?.(usage);
        },
      };
      const loop = loopOf(brief.stage);
      const work = kindOf(brief.role, brief.stage);
      const attempt = attempts.next([brief.runId, brief.role, loop, brief.taskId ?? "", work].join("|"));
      const kind: CallKind = work === "review" && attempt > 1 ? "repeat-review" : work;

      const book = (usage: TokenUsage, seconds: number, outcome: SpendRow["outcome"]) => {
        brief.onAttemptSettled?.({ attemptId, costUsd: usage.costUsd });
        if (!isPaidDriver(raw.id) || (usage.totalTokens === 0 && usage.costUsd === 0)) return;
        recordCall(rootDir, {
          ...columns,
          run: brief.runId,
          stage: brief.stage,
          role: brief.role,
          kind,
          loop,
          attempt,
          ...(brief.taskId ? { task: brief.taskId } : {}),
          driver: raw.id,
          model: usage.model ?? brief.model,
          effort: brief.effort,
          ...usageColumns(usage),
          seconds: Math.round(seconds),
          outcome,
          ...(brief.effectId ? { effectId: brief.effectId } : {}),
          attemptId,
        });
      };

      let result: WorkerResult;
      try {
        result = await raw.dispatch(watched);
      } catch (err) {
        const seconds = (performance.now() - started) / 1000;
        // Without its program no agent has worked
        const usage = latest ?? (isPaidDriver(raw.id) && !notInstalled(err, brief) ? guessUsage(rootDir, raw.id, brief.model, seconds) : undefined);
        if (usage) book(usage, seconds, "error");
        throw err;
      }
      if (result.plan) keepPlan(rootDir, result.plan);
      const seconds = result.durationMs / 1000;
      const reported = result.usage ?? latest;
      const usage = isPaidDriver(raw.id) && reported?.basis === "guessed" ? guessUsage(rootDir, raw.id, brief.model, seconds, reported) : reported;
      if (usage) book(usage, seconds, result.ok ? "pass" : result.failureKind === "defect" ? "fail" : "error");
      return { ...result, usage };
    },
  };
}

/** Attempts are counted for the whole context, because each role can get a driver of its own. */
const counters = new Map<string, Map<string, number>>();
function attemptCounters({ rootDir, project, initiative }: MeterContext) {
  const key = [rootDir, project, initiative].join("|");
  if (!counters.has(key)) counters.set(key, new Map());
  const counts = counters.get(key)!;
  return {
    next(call: string): number {
      const n = (counts.get(call) ?? 0) + 1;
      counts.set(call, n);
      return n;
    },
  };
}

/**
 * A call that says nothing about its usage: what calls to the same tool usually use per second, times its duration.
 * `atLeast` is what is known for certain, such as the length of the prompt.
 */
export function guessUsage(rootDir: string, driver: string, model: string, seconds: number, atLeast?: TokenUsage): TokenUsage {
  const measured = [...readSpend(rootDir), ...starterHistory()].filter((r) => isMeasured(r) && r.seconds >= 3);
  const alike = [
    measured.filter((r) => r.driver === driver && r.model === model),
    measured.filter((r) => r.driver === driver),
    measured,
  ].find((rows) => rows.length >= 5) ?? [];
  const total = alike.reduce((sum, r) => sum + r.seconds, 0);
  const perSecond = (column: "input" | "cache_write" | "cache_write_hour" | "cache_read" | "output") =>
    total > 0 ? alike.reduce((sum, r) => sum + r[column], 0) / total : 0;
  return normalizeUsage(model, {
    inputTokens: Math.max(atLeast?.inputTokens ?? 0, perSecond("input") * seconds),
    cacheWriteTokens: perSecond("cache_write") * seconds,
    cacheWriteHourTokens: perSecond("cache_write_hour") * seconds,
    cacheReadTokens: perSecond("cache_read") * seconds,
    outputTokens: Math.max(atLeast?.outputTokens ?? 0, perSecond("output") * seconds),
    source: "estimated",
    basis: "guessed",
  });
}
