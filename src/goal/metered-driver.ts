import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { notInstalled, RunError } from "../factory/problems.ts";
import { HEAVY_LEASE_ENV, type ResourceGovernor, type ResourceLeaseHandle } from "../factory/resource-governor.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../factory/types.ts";
import { captureWorktreeTreeSha } from "../factory/worktree.ts";
import { withFactoryObserver } from "../observe-factory.ts";
import { type LimitOrigin, SpendLimit, SpendLimitReached } from "../spend/limit.ts";
import { isPaidDriver, type MeterContext, meterDriver, type MeteredBrief, type SettledAttempt } from "../spend/meter.ts";
import { canonicalJson, sha256Text } from "./spec.ts";
import { GlobalStopReached } from "./stop-clock.ts";
import { DEFAULT_GROUP_ID, type EffectIntent, type GoalStore, LANE_CAP_SHARE } from "./store.ts";
import { describeWindowEnd, type GoalUnattendedSpendGuard, type SpendAdmission } from "./unattended-limits.ts";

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
  /** For a goal that nobody watches: every paid call also has to fit into what all such goals may spend in 24 hours. */
  unattendedGuard?: GoalUnattendedSpendGuard;
}

/** What an engine hands on to the meter when it builds a group next to others. */
export type GoalLaneOptions = Pick<GoalMeteredDriverOptions, "maxParallel" | "activeLanes" | "signal" | "onWaitForBudget" | "onSettled" | "unattendedGuard">;

const BUDGET_POLL_MS = 1_000;
/**
 * The tools that stop at `maxCostUsd`. They notice it only after the answer that took them there, so next to others a call is
 * told less than is set aside for it (`LANE_CAP_SHARE`). For other tools only what is set aside keeps the run within its limit.
 */
const STOPS_AT_CAP = new Set(["claude-cli"]);
/** The least that can be set aside for a paid call, and that a tool can be told: they count in cents, and 0 is no limit to them. */
const CENT = 0.01;
/**
 * What an unattended call may use when its goal has no limit and its tool would stop at one: far more than such calls cost,
 * so that it only ends one that got out of hand, but not all that is left, or no other goal could start a call meanwhile.
 */
const uncappedShare = (expensiveUsd: number): number => Math.max(5, 4 * expensiveUsd);
const toCents = (usd: number): number => Math.max(CENT, Math.floor(usd * 100 + 1e-6) / 100);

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
      // An answer that was given on this computer does not count in a container, and neither does one of another image
      ...(brief.contained ? { isolationIdentity: brief.contained.identity } : {}),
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
 * A driver whose calls all count against the limit of a goal run, and with `unattendedGuard` also against that of all goals
 * that nobody watches. From the outside in: a readonly call that was already
 * answered is replayed; the limit lets a call start or throws `SpendLimitReached`; retries, if any; every try first gets
 * its heavy slot and then its money, which writes it to the goal's database, so a crash can neither hide it nor charge for
 * a try that was only waiting; the meter says what it cost. A limit that the caller put into the brief stays in force too.
 */
export function createGoalMeteredDriver(options: GoalMeteredDriverOptions): WorkerDriver {
  const { driver, store, runId, planRevision, initiativeId, limitUsd, governor, signal, unattendedGuard } = options;
  const groupId = options.groupId ?? DEFAULT_GROUP_ID;
  const work: MeterContext = { source: "factory", ...options.ledger, initiative: initiativeId };
  // The agent may work in a throwaway copy. What it is observed for belongs to the repository of the goal
  const observed = withFactoryObserver(driver);
  const metered = meterDriver({ id: driver.id, dispatch: (brief) => observed.dispatch({ ...brief, observeRepoRoot: brief.observeRepoRoot ?? options.ledger.rootDir }) }, work);
  /** Only what costs money is counted there. The operator's stop is for every call. */
  const sharedGuard = isPaidDriver(driver.id) ? unattendedGuard : undefined;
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
  const stopWhenOperatorSays = (role: string): void => {
    const stopped = unattendedGuard?.stopReason();
    if (stopped) throw new GlobalStopReached(`${stopped} Stopped before the next call (${role}). What was finished is saved.`);
  };

  /** Ends when a running call may have given money back, or when the goal is stopped. `ofOthers`: the call can be one of another program, which wakes nobody here. */
  const waitForBudget = async (ofOthers: boolean): Promise<void> => {
    let wake = () => {};
    const woken = new Promise<void>((resolve) => (wake = resolve));
    signal?.addEventListener("abort", wake, { once: true });
    calls.waiting.add(wake);
    const poll = options.onWaitForBudget && !ofOthers ? undefined : setTimeout(wake, BUDGET_POLL_MS);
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
    /** What all unattended goals together have set aside for it. */
    shared?: Extract<SpendAdmission, { kind: "granted" }>;
  }

  /**
   * Also sets the money aside in what all unattended goals share, after the goal's own limit let the call through. Null: it
   * has to wait for calls that run now. Whenever it does not start, nothing stays set aside for it.
   */
  const admitShared = (guard: GoalUnattendedSpendGuard, effectId: string, role: string, minUsd: number, wantUsd: number): NonNullable<Admitted["shared"]> | null => {
    let answer: SpendAdmission;
    try {
      answer = guard.reserveSpend({ runId, localEffectId: effectId, minUsd, wantUsd });
    } catch (err) {
      store.dropUnstartedEffect(effectId);
      throw err;
    }
    if (answer.kind === "granted") return answer;
    if (answer.kind === "wait") {
      store.dropUnstartedEffect(effectId); // Its next try is written down again, with the same id
      return null;
    }
    const refusal = answer.kind === "stop"
      ? new GlobalStopReached(`${answer.reason} Stopped before the next call (${role}). What was finished is saved.`)
      : new SpendLimitReached(`All unattended goals together have used $${answer.usedUsd.toFixed(2)} of the $${answer.limitUsd.toFixed(2)} they may spend in 24 hours, and what is left is not enough for the next call (${role}).${describeWindowEnd(answer.nextWindowAt)} Stopped before it. Nothing is lost.`);
    store.settleEffect(effectId, "failed", 0, { error: refusal.message, neverStarted: true });
    throw refusal;
  };

  /**
   * The slot first, then the money: a try that waits for its slot holds back no money, and one that waits for money holds
   * no slot that a running group needs. `asked` is the brief as the caller gave it.
   */
  let sharedSettlementFailure: Error | null = null;
  const admit = async (limit: SpendLimit, nextIntent: () => EffectIntent, brief: MeteredBrief, asked: MeteredBrief): Promise<Admitted> => {
    const { role, stage } = brief;
    const shares = Math.max(1, brief.sharesLimitWith ?? 1);
    for (;;) {
      if (sharedSettlementFailure) {
        throw new RunError("environment", `Unattended spend settlement failed earlier; refusing further paid calls: ${sharedSettlementFailure.message}`);
      }
      stopWhenAborted(role);
      const lease =
        governor && brief.accessMode !== "readonly"
          ? await governor.acquireHeavySlot({ targetDir: brief.cwd, owner: `${initiativeId}:${role}:${brief.taskId ?? stage}`, runId, groupId, maxParallel: options.maxParallel, signal })
          : undefined;
      let granted = false;
      let ofOthers = false;
      try {
        stopWhenAborted(role);
        stopWhenOperatorSays(role);
        // Up to the return nothing else runs, so calls side by side see each other's reservation
        const askedUsd = asked.onAttemptStart ? asked.onAttemptStart() : asked.maxCostUsd;
        const maxCostUsd = least(brief.onAttemptStart?.(), askedUsd);
        const priceUsd = limitUsd === null && !sharedGuard ? 0 : limit.expensive({ role, stage, driver: driver.id, model: brief.model, effort: brief.effort });
        // The limit does not see what other calls have set aside, so what this one leaves for the ones after it is worked out here
        const shareUsd = limitUsd === null || shares === 1 ? undefined : Math.max(Math.floor(((limitUsd - store.totalCommittedSpendUsd(runId)) / shares) * 100) / 100, Math.ceil(priceUsd * 100) / 100);
        const activeLanes = options.activeLanes?.() ?? 1;
        const stopsAtCap = STOPS_AT_CAP.has(driver.id);
        // Without a limit of the goal nothing would be set aside for an unattended call, and a crash would hide what it cost
        const askUsd = maxCostUsd === undefined ? (sharedGuard ? Math.max(priceUsd, CENT) : 0) : least(maxCostUsd, shareUsd)!;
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
          const ownCapUsd = maxCostUsd === undefined ? undefined : Math.min(maxCostUsd, reservation.capUsd);
          const leastUsd = Math.max(priceUsd, CENT);
          // As much as the goal has set aside: a tool goes a little over what it is told
          const wantUsd = ownCapUsd !== undefined ? reservation.usd : stopsAtCap ? uncappedShare(priceUsd) : leastUsd;
          const shared = sharedGuard && admitShared(sharedGuard, reservation.effectId, role, leastUsd, wantUsd);
          if (shared !== null) {
            granted = true;
            calls.running++;
            return { lease, shared, maxCostUsd: shared ? toCents(least(ownCapUsd, shared.capUsd)!) : ownCapUsd };
          }
          ofOthers = true;
        } else {
          // Without anyone who could give money back, waiting would never end
          const canWait = calls.running > 0 || activeLanes > 1 || options.onWaitForBudget !== undefined;
          if (reservation.kind === "exceeded" || !canWait) throw stop(role);
        }
      } catch (err) {
        if (!granted && err instanceof SpendLimitReached) {
          const { effectId } = store.recordEffectIntent(nextIntent());
          store.settleEffect(effectId, "failed", 0, { error: err.message, neverStarted: true });
        }
        throw err;
      } finally {
        if (!granted) lease?.release();
      }
      await waitForBudget(ofOthers);
    }
  };

  /** Settles shared unattended spend; if persistent failure occurs, poisons further admissions so the run fails closed instead of stalling. */
  const settleShared = (shared: NonNullable<Admitted["shared"]>, end: { status: "completed" | "failed"; usd: number } | undefined): Error | null => {
    if (!sharedGuard) return null;
    try {
      sharedGuard.settleSpend(shared.globalEffectId, end?.status ?? "failed", end?.usd ?? shared.capUsd);
      return null;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      sharedSettlementFailure = error;
      for (const wake of calls.waiting) wake();
      return error;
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
      const { lease, maxCostUsd, shared } = await admit(limit, nextIntent, brief, asked);
      // Recheck global STOP immediately before dispatch so a microtask/concurrent STOP never dispatches a paid call
      const stopNow = sharedGuard?.stopReason();
      if (stopNow) {
        try {
          store.settleEffect(attemptId, "failed", 0, { error: stopNow, neverStarted: true });
          if (shared) settleShared(shared, { status: "failed", usd: 0 });
        } finally {
          calls.running = Math.max(0, calls.running - 1);
          try {
            lease?.release();
          } finally {
            for (const wake of calls.waiting) wake();
            options.onSettled?.();
          }
        }
        throw new GlobalStopReached(stopNow);
      }
      effectIds.push(attemptId);

      let costUsd: number | undefined;
      /** Unknown until the call is over in one of the ways below: then it is charged with all that was set aside. */
      let sharedEnd: { status: "completed" | "failed"; usd: number } | undefined;
      let sharedSettled = false;
      const watched: MeteredBrief = {
        ...brief,
        effectId: brief.effectId ?? attemptId,
        attemptId,
        maxCostUsd,
        onAttemptStart: undefined, // It was asked when the money was set aside
        ...(lease ? { extraEnv: { ...brief.extraEnv, [HEAVY_LEASE_ENV]: lease.leaseId } } : {}),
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
        const knownUsd = costUsd ?? result.usage?.costUsd;
        // A tool that worked and does not say what it used was not free. One that could not be reached was
        if (shared) sharedEnd = { status: result.ok ? "completed" : "failed", usd: knownUsd ?? (result.failureKind === "environment" ? 0 : shared.capUsd) };
        store.settleEffect(attemptId, result.ok ? "completed" : "failed", costUsd ?? result.usage?.costUsd ?? 0, {
          durationMs: result.durationMs,
          failureKind: result.failureKind,
          ...(brief.accessMode === "readonly" && result.ok ? { cachedResult: withoutUsage(result) } : {}),
        });
        if (shared) {
          sharedSettled = true;
          const settleErr = settleShared(shared, sharedEnd);
          if (settleErr) throw new RunError("environment", `Paid call settled locally, but unattended spend settlement failed: ${settleErr.message}`);
        }
        return result;
      } catch (err) {
        if (shared && !sharedSettled) sharedEnd ??= { status: "failed", usd: costUsd ?? (notInstalled(err, brief) ? 0 : shared.capUsd) };
        if (!sharedSettled) {
          // Free when its program is not installed
          store.settleEffect(attemptId, "failed", costUsd ?? (notInstalled(err, brief) ? 0 : (store.getEffect(attemptId)?.reservedUsd ?? 0)), {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        throw err;
      } finally {
        calls.running--;
        try {
          lease?.release();
        } finally {
          // The goal's own database first, so a crash in between is settled with what that says
          if (shared && !sharedSettled) settleShared(shared, sharedEnd);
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
