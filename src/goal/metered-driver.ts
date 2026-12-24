import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { notInstalled, RunError } from "../factory/problems.ts";
import type { ResourceGovernor, ResourceLeaseHandle } from "../factory/resource-governor.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../factory/types.ts";
import { captureWorktreeTreeSha } from "../factory/worktree.ts";
import { type LimitOrigin, SpendLimit, SpendLimitReached } from "../spend/limit.ts";
import { type MeterContext, meterDriver, type MeteredBrief, type SettledAttempt } from "../spend/meter.ts";
import { canonicalJson, sha256Text } from "./spec.ts";
import { DEFAULT_GROUP_ID, type EffectIntent, type GoalStore, LANE_CAP_SHARE } from "./store.ts";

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
  /** How many heavy slots of this machine may be taken (default: 1). */
  maxParallel?: number;
  /** How many groups are being built now, this one included. Each gets its share of what is left (default: 1). */
  activeLanes?: () => number;
  /** Once it aborts, no further call starts, also none that waits for its turn. Calls that run are not stopped. */
  signal?: AbortSignal;
  /**
   * Resolves when money that running calls had set aside may be free again. Left out: when a call on the same `store`
   * ends, and every second to be sure.
   */
  onWaitForBudget?: (signal?: AbortSignal) => Promise<void>;
  /** Called each time a call is over and what it cost is known. */
  onSettled?: () => void;
}

/** What an engine hands on to the meter when it builds a group next to others. */
export type GoalLaneOptions = Pick<GoalMeteredDriverOptions, "maxParallel" | "activeLanes" | "signal" | "onWaitForBudget" | "onSettled">;

/** Set for a worker that has the heavy slot, so that an SDD run inside it does not wait for a slot of its own. */
const LEASE_ENV = "SDD_HEAVY_LEASE_ID";
const BUDGET_POLL_MS = 1_000;
/**
 * The tools that stop at `maxCostUsd`. They notice it only after the answer that took them there, so next to others a call is
 * told less than is set aside for it (`LANE_CAP_SHARE`). For other tools only what is set aside keeps the run within its limit.
 */
const STOPS_AT_CAP = new Set(["claude-cli"]);

/** The calls that have money set aside in this program, and who waits for one of them to end. */
interface CallsOfStore {
  running: number;
  waiting: Set<() => void>;
}
const callsByStore = new WeakMap<GoalStore, CallsOfStore>();
function callsOf(store: GoalStore): CallsOfStore {
  const calls = callsByStore.get(store) ?? { running: 0, waiting: new Set() };
  callsByStore.set(store, calls);
  return calls;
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
 * answered is replayed; the limit lets a call start or throws `SpendLimitReached`; retries, if any; every try first gets
 * its heavy slot and then its money, which writes it to the goal's database, so a crash can neither hide it nor charge for
 * a try that was only waiting; the meter says what it cost. A limit that the caller put into the brief stays in force too.
 */
export function createGoalMeteredDriver(options: GoalMeteredDriverOptions): WorkerDriver {
  const { driver, store, runId, planRevision, initiativeId, limitUsd, governor, signal } = options;
  const groupId = options.groupId ?? DEFAULT_GROUP_ID;
  const work: MeterContext = { source: "factory", ...options.ledger, initiative: initiativeId };
  const metered = meterDriver(driver, work);
  const calls = callsOf(store);

  /**
   * A fresh one for each call, because other drivers spend from the same run. Its limit is worked out each time it is
   * asked for: what the run has left without the calls that are over, whoever made them. This call's own effects are not
   * subtracted; `SpendLimit` keeps count of them itself. What running calls have set aside is left to `reserveEffect`,
   * which can wait for it. Here it would end the run for money that may come back.
   */
  const limitFor = (effectIds: readonly string[]): SpendLimit => {
    if (limitUsd === null) return new SpendLimit(work);
    const ledgerUsd = new SpendLimit(work).spentUsd;
    return new SpendLimit({
      ...work,
      limit: {
        from: options.limitFrom ?? "--max-cost",
        get usd() {
          const own = effectIds.reduce((sum, id) => sum + store.getEffect(id)!.settledUsd, 0);
          const forInitiative = store.computeSettledLimitForInitiative(runId, initiativeId, limitUsd)!;
          // The same sum from the run's side. It is the lower one when the ledger misses calls that the database has
          return Math.min(forInitiative, limitUsd - store.settledSpendUsd(runId) + own + ledgerUsd);
        },
      },
    });
  };

  const stop = (role: string): SpendLimitReached =>
    new SpendLimitReached(
      `The goal has used $${store.settledSpendUsd(runId).toFixed(2)} of its $${(limitUsd ?? 0).toFixed(2)} limit, and what is left is not enough for the next call (${role}). Stopped before it. Nothing is lost.`,
    );
  const stopWhenAborted = (role: string): void => {
    if (signal?.aborted) throw new RunError("run-interrupted", `The goal was stopped before the next call (${role}). It cost nothing.`);
  };

  /** Ends when a running call may have given money back, or when the goal is stopped. */
  const waitForBudget = async (): Promise<void> => {
    let wake = () => {};
    const woken = new Promise<void>((resolve) => (wake = resolve));
    signal?.addEventListener("abort", wake, { once: true });
    calls.waiting.add(wake);
    const poll = options.onWaitForBudget ? undefined : setTimeout(wake, BUDGET_POLL_MS);
    try {
      await (options.onWaitForBudget ? Promise.race([options.onWaitForBudget(signal), woken]) : woken);
      // An answer that is always ready must not keep the running calls from ending
      await Bun.sleep(0);
    } finally {
      clearTimeout(poll);
      calls.waiting.delete(wake);
      signal?.removeEventListener("abort", wake);
    }
  };

  interface Admitted {
    lease?: ResourceLeaseHandle;
    maxCostUsd?: number;
  }

  /**
   * The slot first, then the money: a try that waits for its slot holds back no money, and one that waits for money holds
   * no slot that a running group needs. `asked` is the brief as the caller gave it.
   */
  const admit = async (limit: SpendLimit, nextIntent: () => EffectIntent, brief: MeteredBrief, asked: MeteredBrief): Promise<Admitted> => {
    const { role, stage } = brief;
    const shares = Math.max(1, brief.sharesLimitWith ?? 1);
    for (;;) {
      stopWhenAborted(role);
      const lease =
        governor && brief.accessMode !== "readonly"
          ? await governor.acquireHeavySlot({ targetDir: brief.cwd, owner: `${initiativeId}:${role}:${brief.taskId ?? stage}`, runId, groupId, maxParallel: options.maxParallel, signal })
          : undefined;
      let granted = false;
      try {
        stopWhenAborted(role);
        // Up to the return nothing else runs, so calls side by side see each other's reservation
        const askedUsd = asked.onAttemptStart ? asked.onAttemptStart() : asked.maxCostUsd;
        const maxCostUsd = least(brief.onAttemptStart?.(), askedUsd);
        const priceUsd = limitUsd === null ? 0 : limit.expensive({ role, stage, driver: driver.id, model: brief.model, effort: brief.effort });
        // The limit does not see what other calls have set aside, so what this one leaves for the ones after it is worked out here
        const shareUsd = limitUsd === null || shares === 1 ? undefined : Math.max(Math.floor(((limitUsd - store.totalCommittedSpendUsd(runId)) / shares) * 100) / 100, Math.ceil(priceUsd * 100) / 100);
        const activeLanes = options.activeLanes?.() ?? 1;
        const stopsAtCap = STOPS_AT_CAP.has(driver.id);
        const askUsd = maxCostUsd === undefined ? 0 : least(maxCostUsd, shareUsd)!;
        const reservation = store.reserveEffect(nextIntent(), {
          limitUsd,
          activeLanes,
          minUsd: stopsAtCap ? Math.min(priceUsd, maxCostUsd ?? 0) : priceUsd,
          // A cap below the expensive case does not make a tool cheaper that does not know caps
          wantUsd: stopsAtCap ? askUsd : Math.max(askUsd, priceUsd),
          // The headroom that `SpendLimit` left in the whole limit is what other calls use, so next to them each call needs its own
          capShare: stopsAtCap ? LANE_CAP_SHARE : 1,
          sharesRun: shares > 1, // Or the others would have to wait until the first one is over
        });
        if (reservation.kind === "granted") {
          granted = true;
          calls.running++;
          return { lease, maxCostUsd: maxCostUsd === undefined ? undefined : Math.min(maxCostUsd, reservation.capUsd) };
        }
        // Without anyone who could give money back, waiting would never end
        const canWait = calls.running > 0 || activeLanes > 1 || options.onWaitForBudget !== undefined;
        if (reservation.kind === "exceeded" || !canWait) throw stop(role);
      } catch (err) {
        if (!granted && err instanceof SpendLimitReached) {
          const { effectId } = store.recordEffectIntent(nextIntent());
          store.settleEffect(effectId, "failed", 0, { error: err.message, neverStarted: true });
        }
        throw err;
      } finally {
        if (!granted) lease?.release();
      }
      await waitForBudget();
    }
  };

  /** Writes one try to the database, before it starts and when it is over. */
  const journaled = (limit: SpendLimit, inputDigest: string, effectIds: string[], asked: MeteredBrief): WorkerDriver => ({
    id: driver.id,
    dispatch: async (brief: MeteredBrief) => {
      const stepId = goalStepId(brief);
      const attemptId = brief.attemptId && !store.getEffect(brief.attemptId) ? brief.attemptId : crypto.randomUUID();
      const nextIntent = (): EffectIntent => ({
        effectId: attemptId,
        runId,
        planRevision,
        groupId,
        initiativeId,
        stepId,
        // Counted when the call may start: others can have started while it waited
        attempt: store.listEffects(runId).filter((e) => e.planRevision === planRevision && e.groupId === groupId && e.stepId === stepId).length + 1,
        inputDigest,
        effectClass: "paid_llm",
        metadata: { ...options.metadata, driver: driver.id, role: brief.role, model: brief.model },
      });
      const { lease, maxCostUsd } = await admit(limit, nextIntent, brief, asked);
      effectIds.push(attemptId);

      let costUsd: number | undefined;
      const watched: MeteredBrief = {
        ...brief,
        effectId: brief.effectId ?? attemptId,
        attemptId,
        maxCostUsd,
        onAttemptStart: undefined, // It was asked when the money was set aside
        ...(lease ? { extraEnv: { ...brief.extraEnv, [LEASE_ENV]: lease.leaseId } } : {}),
        onAttemptSettled: (attempt: SettledAttempt) => {
          costUsd = attempt.costUsd;
          brief.onAttemptSettled?.(attempt);
        },
        onSpawn: (pid) => {
          try {
            lease?.attachWorker?.(pid);
          } finally {
            store.attachEffectPid(attemptId, pid);
          }
          brief.onSpawn?.(pid);
        },
      };
      try {
        const result = await metered.dispatch(watched);
        store.settleEffect(attemptId, result.ok ? "completed" : "failed", costUsd ?? result.usage?.costUsd ?? 0, {
          durationMs: result.durationMs,
          failureKind: result.failureKind,
          ...(brief.accessMode === "readonly" && result.ok ? { cachedResult: withoutUsage(result) } : {}),
        });
        return result;
      } catch (err) {
        // Free when its program is not installed
        store.settleEffect(attemptId, "failed", costUsd ?? (notInstalled(err, brief) ? 0 : (store.getEffect(attemptId)?.reservedUsd ?? 0)), {
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        calls.running--;
        try {
          lease?.release();
        } finally {
          for (const wake of calls.waiting) wake();
          options.onSettled?.();
        }
      }
    },
  });

  return {
    id: driver.id,
    dispatch: async (brief: WorkerBrief) => {
      stopWhenAborted(brief.role);
      const readonly = brief.accessMode === "readonly";
      const inputDigest = readonly ? readonlyCallDigest(brief, driver.id) : editCallDigest(brief, driver.id);
      if (readonly) {
        const cached = store.findCompletedEffect(runId, planRevision, goalStepId(brief), inputDigest, groupId)?.metadata.cachedResult as WorkerResult | undefined;
        if (typeof cached?.ok === "boolean") return withoutUsage(cached);
      }
      if (limitUsd !== null && !(limitUsd - store.settledSpendUsd(runId) > 0)) throw stop(brief.role);
      const effectIds: string[] = [];
      const limit = limitFor(effectIds);
      const attempt = journaled(limit, inputDigest, effectIds, brief);
      return limit.guard(options.withRetries?.(attempt) ?? attempt).dispatch(brief);
    },
  };
}
