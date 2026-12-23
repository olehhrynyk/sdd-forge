import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { notInstalled } from "../factory/problems.ts";
import type { ResourceGovernor } from "../factory/resource-governor.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../factory/types.ts";
import { captureWorktreeTreeSha } from "../factory/worktree.ts";
import { type LimitOrigin, SpendLimit, SpendLimitReached } from "../spend/limit.ts";
import { type MeterContext, meterDriver, type MeteredBrief, type SettledAttempt } from "../spend/meter.ts";
import { canonicalJson, sha256Text } from "./spec.ts";
import { DEFAULT_GROUP_ID, type GoalStore } from "./store.ts";

export interface GoalMeteredDriverOptions {
  /** The tool itself, without a meter or a limit. */
  driver: WorkerDriver;
  store: GoalStore;
  runId: string;
  planRevision: number;
  /** `default` for a goal without groups. `__architect__` and `__repair_<n>__` are reserved for the coordinator. */
  groupId?: string;
  /** What the money is spent for, in the spend ledger and in the goal's database. */
  initiativeId: string;
  /** The limit of the whole goal run. Null: there is none. */
  limitUsd: number | null;
  limitFrom?: LimitOrigin;
  /** Where the spend ledger is and what it calls this work. */
  ledger: Pick<MeterContext, "rootDir" | "project"> & { source?: MeterContext["source"] };
  /** With it, every call that is not readonly waits for the heavy slot of this machine. */
  governor?: Pick<ResourceGovernor, "acquireHeavySlot">;
  /** Tries a call again, for example after a rate limit. Every try is an effect of its own and has to fit into the limit. */
  withRetries?: (attempt: WorkerDriver) => WorkerDriver;
  /** Kept with every effect. */
  metadata?: Record<string, unknown>;
}

export const goalStepId = (brief: Pick<WorkerBrief, "stage" | "taskId" | "role">): string => `${brief.stage}:${brief.taskId ?? brief.role}`;

/** Everything a readonly call can see. Only a call with the same digest may get its answer. */
export function readonlyCallDigest(brief: WorkerBrief, driverId: string): string {
  let treeSha: string;
  try {
    treeSha = captureWorktreeTreeSha(brief.cwd);
  } catch {
    treeSha = `unknown:${crypto.randomUUID()}`; // Nobody can say whether the files are still the same, so nothing matches
  }
  const pointers = brief.pointers.map((pointer) => {
    try {
      return [pointer, crypto.createHash("sha256").update(fs.readFileSync(path.resolve(brief.cwd, pointer))).digest("hex")];
    } catch {
      return [pointer, "missing"];
    }
  });
  return sha256Text(
    canonicalJson({
      driverId,
      role: brief.role,
      stage: brief.stage,
      taskId: brief.taskId ?? "",
      model: brief.model,
      effort: brief.effort,
      objective: brief.objective,
      treeSha,
      pointers,
      inlineContext: brief.inlineContext ?? [],
      boardDigest: brief.boardDigest ?? "",
      outputPaths: brief.outputPaths ?? [],
      expectStructuredVerdict: Boolean(brief.expectStructuredVerdict),
      allowWebSearch: Boolean(brief.allowWebSearch),
      preserveVerified: brief.preserveVerified ?? [],
      rejectedApproaches: brief.rejectedApproaches ?? [],
      settledFindings: brief.settledFindings ?? [],
    }),
  );
}

const editCallDigest = (brief: WorkerBrief, driverId: string): string =>
  sha256Text([driverId, brief.role, brief.stage, brief.taskId ?? "", brief.model, brief.effort, brief.objective].join("|")).slice(0, 24);

/** The answer costs nothing the second time, so whoever adds up usage must not see it again. */
const withoutUsage = ({ usage: _usage, ...result }: WorkerResult): WorkerResult => result;

const least = (...limits: Array<number | undefined>): number | undefined => {
  const given = limits.filter((usd): usd is number => usd !== undefined);
  return given.length > 0 ? Math.min(...given) : undefined;
};

/**
 * A driver whose calls all count against the limit of a goal run. From the outside in: a readonly call that was already
 * answered is replayed; the limit lets a call start or throws `SpendLimitReached`; retries, if any; every try is written
 * to the goal's database before it starts, so a crash cannot hide it; the meter says what it cost. A limit that the caller
 * put into the brief stays in force as well.
 */
export function createGoalMeteredDriver(options: GoalMeteredDriverOptions): WorkerDriver {
  const { driver, store, runId, planRevision, initiativeId, limitUsd, governor } = options;
  const groupId = options.groupId ?? DEFAULT_GROUP_ID;
  const work: MeterContext = { source: "factory", ...options.ledger, initiative: initiativeId };
  const metered = meterDriver(driver, work);

  /**
   * A fresh one for each call, because other drivers spend from the same run. Its limit is worked out each time it is
   * asked for: what the database says is left of the run, whoever spends it. This call's own effects are not subtracted;
   * `SpendLimit` keeps count of them itself.
   */
  const limitFor = (effectIds: readonly string[]): SpendLimit => {
    if (limitUsd === null) return new SpendLimit(work);
    const ledgerUsd = new SpendLimit(work).spentUsd;
    return new SpendLimit({
      ...work,
      limit: {
        from: options.limitFrom ?? "--max-cost",
        get usd() {
          const own = effectIds.map((id) => store.getEffect(id)!);
          const reserved = own.reduce((sum, e) => sum + (e.status === "pending" ? e.reservedUsd : 0), 0);
          const settled = own.reduce((sum, e) => sum + (e.status === "pending" ? 0 : e.settledUsd), 0);
          const forInitiative = store.computeRemainingLimitForInitiative(runId, initiativeId, limitUsd)! + reserved;
          // The same sum from the run's side. It is the lower one when the ledger misses calls that the database has
          const forRun = limitUsd - store.totalCommittedSpendUsd(runId) + reserved + settled + ledgerUsd;
          return Math.min(forInitiative, forRun);
        },
      },
    });
  };

  const leftOfRun = (): number => (limitUsd === null ? Number.POSITIVE_INFINITY : limitUsd - store.totalCommittedSpendUsd(runId));
  const stop = (role: string): SpendLimitReached =>
    new SpendLimitReached(
      `The goal has used $${store.totalCommittedSpendUsd(runId).toFixed(2)} of its $${(limitUsd ?? 0).toFixed(2)} limit, with what running calls may still cost. Stopped before the next call (${role}). Nothing is lost.`,
    );

  /**
   * What one try may use. `SpendLimit` answered before the try waited for its turn, and it also reads the ledger, which can
   * miss calls. So the database is asked again right before the tool starts: nothing goes over what it says is left.
   */
  const withinRun = (maxCostUsd: number | undefined, role: string, attemptId: string): number | undefined => {
    const own = store.getEffect(attemptId);
    const leftUsd = leftOfRun() + (own?.status === "pending" ? own.reservedUsd : 0);
    if (!(leftUsd > 0)) throw stop(role);
    if (maxCostUsd === undefined || maxCostUsd <= leftUsd) return maxCostUsd;
    const cents = Math.floor(leftUsd * 100 + 1e-6) / 100; // Tools count in cents, and 0 is no limit to them
    if (cents < 0.01) throw stop(role);
    return cents;
  };

  /** Writes one try to the database, before it starts and when it is over. `asked` is the brief as the caller gave it. */
  const journaled = (inputDigest: string, effectIds: string[], asked: MeteredBrief): WorkerDriver => ({
    id: driver.id,
    dispatch: async (brief: MeteredBrief) => {
      // Up to the first `await` nothing else runs, so calls side by side see each other's reservation
      const stepId = goalStepId(brief);
      const attemptId = brief.attemptId && !store.getEffect(brief.attemptId) ? brief.attemptId : crypto.randomUUID();
      const earlier = store.listEffects(runId).filter((e) => e.planRevision === planRevision && e.groupId === groupId && e.stepId === stepId);
      store.recordEffectIntent({
        effectId: attemptId,
        runId,
        planRevision,
        groupId,
        initiativeId,
        stepId,
        attempt: earlier.length + 1,
        inputDigest,
        effectClass: "paid_llm",
        reservedUsd: Math.min(brief.maxCostUsd ?? 0, Math.max(0, leftOfRun())),
        metadata: { ...options.metadata, driver: driver.id, role: brief.role, model: brief.model },
      });
      effectIds.push(attemptId);

      let started = false;
      let costUsd: number | undefined;
      let lease: { release: () => void } | undefined;
      const watched: MeteredBrief = {
        ...brief,
        effectId: brief.effectId ?? attemptId,
        attemptId,
        onAttemptStart: () => {
          const askedUsd = asked.onAttemptStart ? asked.onAttemptStart() : asked.maxCostUsd;
          const maxCostUsd = withinRun(least(brief.onAttemptStart?.(), askedUsd), brief.role, attemptId);
          if (maxCostUsd !== undefined) store.setEffectReservation(attemptId, maxCostUsd);
          started = true;
          return maxCostUsd;
        },
        onAttemptSettled: (attempt: SettledAttempt) => {
          costUsd = attempt.costUsd;
          brief.onAttemptSettled?.(attempt);
        },
        onSpawn: (pid) => {
          store.attachEffectPid(attemptId, pid);
          brief.onSpawn?.(pid);
        },
      };
      try {
        if (governor && brief.accessMode !== "readonly") {
          lease = await governor.acquireHeavySlot({ targetDir: brief.cwd, owner: `${initiativeId}:${brief.role}:${brief.taskId ?? brief.stage}` });
        }
        const result = await metered.dispatch(watched);
        store.settleEffect(attemptId, result.ok ? "completed" : "failed", costUsd ?? result.usage?.costUsd ?? 0, {
          durationMs: result.durationMs,
          failureKind: result.failureKind,
          ...(brief.accessMode === "readonly" && result.ok ? { cachedResult: withoutUsage(result) } : {}),
        });
        return result;
      } catch (err) {
        // Free when the limit refused it, when there was no slot for it, or when its program is not installed
        const free = !started || notInstalled(err, brief) !== null;
        store.settleEffect(attemptId, "failed", costUsd ?? (free ? 0 : (store.getEffect(attemptId)?.reservedUsd ?? 0)), {
          error: err instanceof Error ? err.message : String(err),
          ...(started ? {} : { neverStarted: true }),
        });
        throw err;
      } finally {
        lease?.release();
      }
    },
  });

  return {
    id: driver.id,
    dispatch: async (brief: WorkerBrief) => {
      const readonly = brief.accessMode === "readonly";
      const inputDigest = readonly ? readonlyCallDigest(brief, driver.id) : editCallDigest(brief, driver.id);
      if (readonly) {
        const cached = store.findCompletedEffect(runId, planRevision, goalStepId(brief), inputDigest, groupId)?.metadata.cachedResult as WorkerResult | undefined;
        if (typeof cached?.ok === "boolean") return withoutUsage(cached);
      }
      if (!(leftOfRun() > 0)) throw stop(brief.role);
      const effectIds: string[] = [];
      const attempt = journaled(inputDigest, effectIds, brief);
      return limitFor(effectIds).guard(options.withRetries?.(attempt) ?? attempt).dispatch(brief);
    },
  };
}
