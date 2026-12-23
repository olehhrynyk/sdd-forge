import crypto from "node:crypto";
import { calculateCostUsd, lookupModelPricing, withProjectPricing } from "./usage.ts";
import { type ModelRunOptions, resolveRoleDriver, resolveRoleModel, TOOL_DEFAULT } from "../models.ts";
import type { FactoryDriverId, LoadedProject } from "../types.ts";
import { readAccuracy, saveEstimate } from "./accuracy.ts";
import { isMeasured, readSpend, sameWork, type SpendRow, starterHistory, sumUsd } from "./ledger.ts";
import { isPaidDriver } from "./meter.ts";
import { type PlannedWork, type PlanOptions, planRemainingWork } from "./plan.ts";

/**
 * What the rest of an initiative will cost. Nobody guesses here: the steps come from the Factory's own state machine,
 * the price of a call from calls that were measured, and how often a review fails from reviews that took place. The rest
 * of the run is then played through many times, and the results are the range.
 */
export interface CostEstimate {
  id: string;
  at: string;
  project: string;
  initiative: string;
  stage: string;
  driver: string;
  /** Only `mock` agents, or nothing left to do. */
  free: boolean;
  /** Paid for this initiative before now. */
  spentUsd: number;
  /** For what is left: the middle, what 4 of 5 runs stay below, and what 95 of 100 stay below. */
  likelyUsd: number;
  planForUsd: number;
  highUsd: number;
  calls: { likely: number; high: number };
  /** Shares of the likely cost, in percent. */
  goesTo: { firstAttempts: number; repairs: number; repeatReviews: number };
  steps: EstimatedStep[];
  /** For the whole initiative, `spentUsd` included. */
  suggestedLimitUsd: number;
  basis: {
    measuredCalls: number;
    ownCalls: number;
    /** How much more, or less, earlier initiatives cost than estimated. 1 until there are enough. */
    correction: number;
    confidence: "low" | "normal";
    why: string[];
  };
  /** Models without a known price. */
  guessedPrices: string[];
}

export interface EstimatedStep {
  /** A piece of work. Its reviews and repairs have the same label. */
  label: string;
  role: string;
  repair: boolean;
  driver: string;
  model: string;
  effort: string;
  /** On average, repairs and repeat reviews included. */
  calls: number;
  usd: number;
}

export type EstimateOptions = ModelRunOptions & PlanOptions & { roleDrivers?: Record<string, FactoryDriverId>; ignoreHistory?: (row: SpendRow) => boolean; ignoreAccuracy?: boolean; runs?: number };

const RUNS = 10_000;
/** Fewer calls than this say little about the next one. */
export const ENOUGH_CALLS = 8;
/** An estimate is trusted once this many finished initiatives could be compared with theirs. */
export const ENOUGH_INITIATIVES = 5;
/** Nobody lets a loop go on forever. */
const MOST_REPAIRS = 8;

type Group = "author" | "build" | "repair" | "review" | "verify" | "evolve" | "answer";

function groupOf({ role, kind, source }: Pick<SpendRow, "role" | "kind" | "source">): Group {
  // `evolve ab` asks for short answers, the arena for a look at the whole codebase
  if (role === "evolve_worker" || role === "evolve_judge") return "answer";
  if (source === "evolve" || source === "self-improve") return "evolve";
  if (kind === "repair") return "repair";
  if (role === "verifier") return "verify";
  if (role === "implementer") return "build";
  return kind === "review" || kind === "repeat-review" ? "review" : "author";
}

/** What the call would have cost on another model: the same tokens at its prices. */
export function repriced(row: SpendRow, driver: string, model: string): number {
  if (row.model === model) return row.usd;
  // Claude keeps almost all input in its cache and charges for that; other tools report it as plain input
  const toClaude = driver === "claude-cli" && row.driver !== "claude-cli";
  return calculateCostUsd(model, {
    inputTokens: toClaude ? 0 : row.input,
    cacheWriteTokens: row.cache_write + (toClaude ? row.input : 0),
    cacheWriteHourTokens: row.cache_write_hour + (toClaude ? row.input : 0),
    cacheReadTokens: row.cache_read,
    outputTokens: row.output,
  });
}

export interface CallPrices {
  /** What similar calls cost. */
  usd: number[];
  /** They came from this very project. */
  own: boolean;
  /** Too few or not similar enough to say much. */
  thin: boolean;
}

/** The most similar measured calls: same project, role, model and effort, or else step by step something more general. */
export function pricesOfSimilarCalls(
  history: SpendRow[],
  call: { source: SpendRow["source"]; project: string; role: string; kind: SpendRow["kind"]; driver: string; model: string; effort: string },
): CallPrices {
  const group = groupOf(call);
  const measured = history.filter((r) => isMeasured(r) && r.usd > 0 && isPaidDriver(r.driver));
  const sameGroup = measured.filter((r) => groupOf(r) === group);
  const sameRole = sameGroup.filter((r) => r.role === call.role);
  const sameModel = sameRole.filter((r) => r.model === call.model && r.effort === call.effort);
  const steps = [
    sameModel.filter((r) => r.project === call.project),
    sameModel,
    sameRole.filter((r) => r.driver === call.driver),
    sameGroup.filter((r) => r.driver === call.driver),
    sameGroup,
    ...(group === "evolve" ? [] : [measured.filter((r) => r.source !== "evolve" && r.source !== "self-improve")]),
  ];
  const enough = steps.findIndex((rows) => rows.length >= ENOUGH_CALLS);
  const chosen = enough >= 0 ? enough : steps.findIndex((rows) => rows.length > 0);
  const rows = steps[chosen] ?? [];
  return { usd: rows.map((r) => repriced(r, call.driver, call.model)), own: chosen === 0, thin: enough < 0 || chosen >= 3 };
}

export interface FailureRates {
  /** The first review of a piece of work. */
  first: number;
  /** A review after a repair. */
  repeat: number;
  /** The check of the running product at the end. */
  verify: number;
}

/** This many reviews of a more general kind count as much as what is known about the special case. */
const PRIOR_WEIGHT = 4;

/**
 * How often a review sends the work back. Starts from all reviews and moves towards reviews of the same size of change,
 * then of this very project, the more of these there are.
 */
export function failureRates(history: SpendRow[], project: string, small = false): FailureRates {
  const rounds = new Map<string, { row: SpendRow; failed: boolean }>();
  for (const r of history) {
    if ((r.kind !== "review" && r.kind !== "repeat-review") || r.outcome === "error" || r.planted || groupOf(r) === "evolve") continue;
    // Several reviewers look at the same work side by side: one that rejects it is enough
    const key = [r.project, r.initiative, r.run, r.loop, r.attempt].join("|");
    rounds.set(key, { row: r, failed: (rounds.get(key)?.failed ?? false) || r.outcome === "fail" });
  }
  const rate = (wanted: (row: SpendRow) => boolean) => {
    const all = [...rounds.values()].filter(({ row }) => wanted(row));
    const alike = all.filter(({ row }) => (row.source === "fix") === small);
    return [all, alike, alike.filter(({ row }) => row.project === project)].reduce(
      (general, some) => (some.filter((r) => r.failed).length + PRIOR_WEIGHT * general) / (some.length + PRIOR_WEIGHT),
      0.5,
    );
  };
  const isVerify = (row: SpendRow) => row.role === "verifier";
  return {
    first: rate((row) => !isVerify(row) && row.attempt === 1),
    repeat: rate((row) => !isVerify(row) && row.attempt > 1),
    verify: rate(isVerify),
  };
}

/** Sizes of plans so far, as [tasks, waves]. With no plan yet, the next one is assumed to be one of these. */
function pastPlans(history: SpendRow[]): Array<[number, number]> {
  const plans = new Map<string, { tasks: Set<string>; waves: Set<string> }>();
  for (const r of history) {
    if (r.source !== "factory") continue;
    const key = `${r.project}|${r.initiative}`;
    const plan = plans.get(key) ?? { tasks: new Set(), waves: new Set() };
    if (r.task && r.kind === "first") plan.tasks.add(r.task);
    if (r.loop.startsWith("wave_")) plan.waves.add(r.loop);
    plans.set(key, plan);
  }
  const own = [...plans.values()].filter((p) => p.tasks.size > 0).map(({ tasks, waves }): [number, number] => [tasks.size, Math.max(1, waves.size)]);
  // Plans from before there was a ledger: the products in this repository, and a small feature
  const known: Array<[number, number]> = [[8, 6], [4, 3], [2, 2]];
  return own.length >= ENOUGH_INITIATIVES ? own : [...known, ...own];
}

/** The same numbers every time, so that two people looking at the same state see the same estimate. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export const quantile = (sorted: number[], q: number): number => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]);

/** 13.27 -> 13.5: a limit is something people have to remember and type. */
export const roundedLimit = (usd: number): number => {
  const step = usd < 2 ? 0.1 : usd < 20 ? 0.5 : usd < 100 ? 1 : 10;
  return Math.round(Math.max(step, Math.ceil(usd / step) * step) * 100) / 100;
};

interface Simulated {
  totals: number[];
  calls: number[];
  shares: CostEstimate["goesTo"];
  byStep: Map<string, { calls: number; usd: number }>;
}

/** Plays the remaining work through `RUNS` times. */
export function simulate(
  work: PlannedWork[],
  draw: { price: (role: string, kind: SpendRow["kind"], next: () => number) => number; rates: FailureRates; plans: Array<[number, number]>; criticRounds: number },
  runs = RUNS,
): Simulated {
  const next = random(20261222);
  const totals: number[] = [];
  const calls: number[] = [];
  const sums = { first: 0, repair: 0, repeat: 0 };
  const byStep: Simulated["byStep"] = new Map();
  for (let run = 0; run < runs; run++) {
    let usd = 0;
    let count = 0;
    const pay = (label: string, role: string, kind: SpendRow["kind"]) => {
      const cost = draw.price(role, kind, next);
      usd += cost;
      count++;
      sums[kind === "repair" ? "repair" : kind === "repeat-review" ? "repeat" : "first"] += cost;
      const key = [label, role, kind === "repair" ? "repair" : ""].join("|");
      const step = byStep.get(key) ?? { calls: 0, usd: 0 };
      step.calls++;
      step.usd += cost;
      byStep.set(key, step);
    };
    const loop = (label: string, reviewers: string[], fixer: string, startsWithRepair = false) => {
      if (startsWithRepair) pay(label, fixer, "repair");
      for (let round = 1; round <= MOST_REPAIRS + 1; round++) {
        for (const reviewer of reviewers) {
          if (reviewer === "adversarial_critic" && round > draw.criticRounds) continue;
          pay(label, reviewer, round === 1 ? "review" : "repeat-review");
        }
        const fails = reviewers[0] === "verifier" ? draw.rates.verify : round === 1 && !startsWithRepair ? draw.rates.first : draw.rates.repeat;
        if (round > MOST_REPAIRS || next() >= fails) return;
        pay(label, fixer, "repair");
      }
    };
    for (const item of work) {
      if (item.kind === "once") for (let i = 0; i < item.calls; i++) pay(item.label, item.role, "first");
      else if (item.kind === "loop") loop(item.label, item.reviewers, item.fixer, item.startsWithRepair);
      else {
        const [tasks, waves] = draw.plans[Math.floor(next() * draw.plans.length)];
        for (let i = 0; i < tasks; i++) pay(item.label, "implementer", "first");
        if (item.reviewed) for (let i = 0; i < waves; i++) loop(item.label, ["stage_reviewer"], "implementer");
      }
    }
    totals.push(usd);
    calls.push(count);
  }
  totals.sort((a, b) => a - b);
  calls.sort((a, b) => a - b);
  for (const step of byStep.values()) {
    step.calls /= runs;
    step.usd /= runs;
  }
  const all = sums.first + sums.repair + sums.repeat || 1;
  const percent = (part: number) => Math.round((part / all) * 100);
  return { totals, calls, shares: { firstAttempts: percent(sums.first), repairs: percent(sums.repair), repeatReviews: percent(sums.repeat) }, byStep };
}

const cents = (usd: number) => Math.round(usd * 10_000) / 10_000;

/** A draw from measured prices. With only a few of them, the next call may well be cheaper or dearer than any of these. */
export function drawPrice({ usd }: CallPrices, next: () => number): number {
  if (usd.length === 0) return 0;
  const price = usd[Math.floor(next() * usd.length)];
  if (usd.length >= ENOUGH_CALLS) return price;
  const normal = Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
  return price * Math.exp(0.7 * (1 - usd.length / ENOUGH_CALLS) * normal);
}

export function estimateRemainingCost(project: LoadedProject, mainDriver: FactoryDriverId, options: EstimateOptions = {}): CostEstimate {
  return withProjectPricing(project, () => estimateRemainingCostInner(project, mainDriver, options));
}

function estimateRemainingCostInner(project: LoadedProject, mainDriver: FactoryDriverId, options: EstimateOptions = {}): CostEstimate {
  const { id } = project.config.project;
  const initiative = project.context.initiative.id;
  const own = readSpend(project.rootDir);
  const history = [...own, ...starterHistory()].filter((r) => !options.ignoreHistory?.(r));
  const work = planRemainingWork(project, options);
  const small = project.context.initiative.change_tier === "fix";
  const accuracy = options.ignoreAccuracy ? { finished: 0, correction: 1 } : readAccuracy(project.rootDir);

  const runsOn = new Map<string, { driver: FactoryDriverId; model: string; effort: string }>();
  const on = (role: string) => {
    if (!runsOn.has(role)) {
      const driver = resolveRoleDriver(project, role, mainDriver, options.roleDrivers);
      const paid = isPaidDriver(driver);
      const { model, effort } = paid ? resolveRoleModel(project, role, driver, options) : { model: driver, effort: "" };
      // The tool uses the model of its own settings, which we do not see. Its usual one is the best guess
      const priced = model === TOOL_DEFAULT ? resolveRoleModel({ ...project, config: { ...project.config, model_policy: undefined } }, role, driver, { ignoreEnv: true }).model : model;
      runsOn.set(role, { driver, model: priced, effort });
    }
    return runsOn.get(role)!;
  };
  const similar = new Map<string, CallPrices>();
  const pricesFor = (role: string, kind: SpendRow["kind"]) => {
    const key = `${role}|${kind}`;
    if (!similar.has(key)) {
      const { driver, model, effort } = on(role);
      similar.set(key, isPaidDriver(driver) ? pricesOfSimilarCalls(history, { source: small ? "fix" : "factory", project: id, role, kind, driver, model: pricedName(model), effort }) : { usd: [0], own: false, thin: false });
    }
    return similar.get(key)!;
  };

  const rates = failureRates(history, id, small);
  const result = simulate(work, {
    price: (role, kind, next) => {
      const prices = pricesFor(role, kind);
      return on(role).driver === "mock" || on(role).driver === "in-session" ? 0 : drawPrice(prices, next);
    },
    rates,
    plans: pastPlans(history),
    criticRounds: Math.max(1, project.config.governance?.doubt_driven?.max_cycles ?? 2),
  }, options.runs);

  const correction = accuracy.correction;
  const at = (q: number) => cents(quantile(result.totals, q) * correction);
  const paidRoles = [...runsOn.values()].filter((r) => isPaidDriver(r.driver));
  const free = paidRoles.length === 0 || result.totals.at(-1) === 0;
  const spentUsd = sumUsd(own.filter((r) => sameWork(r, id, initiative)));
  const thin = [...similar.entries()].filter(([, p]) => p.thin).map(([key]) => key.split("|")[0]);
  const why = [
    ...(accuracy.finished < ENOUGH_INITIATIVES ? [accuracy.finished === 0 ? "no finished initiative to compare estimates with yet" : `only ${accuracy.finished} finished initiative${accuracy.finished === 1 ? "" : "s"} to compare estimates with`] : []),
    ...(work.some((w) => w.kind === "unknown-tasks") ? ["the number of tasks is not known before the plan"] : []),
    ...(thin.length > 0 ? [`few comparable calls for ${listed([...new Set(thin)])}`] : []),
  ];
  const confidence = accuracy.finished < ENOUGH_INITIATIVES ? "low" : "normal";
  const planForUsd = at(0.8);
  const order = work.map((w) => w.label);
  return {
    id: `est-${crypto.randomBytes(4).toString("hex")}`,
    at: new Date().toISOString(),
    project: id,
    initiative,
    stage: project.context.stage?.current ?? "discovery",
    driver: mainDriver,
    free,
    spentUsd,
    likelyUsd: at(0.5),
    planForUsd,
    highUsd: at(0.95),
    calls: { likely: quantile(result.calls, 0.5), high: quantile(result.calls, 0.95) },
    goesTo: result.shares,
    steps: [...result.byStep]
      .map(([key, { calls, usd }]) => {
        const [label, role, repair] = key.split("|");
        return { label, role, repair: repair !== "", ...on(role), calls: Math.round(calls * 10) / 10, usd: cents(usd * correction) };
      })
      .sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label)),
    suggestedLimitUsd: free ? 0 : roundedLimit(spentUsd + planForUsd * (confidence === "low" ? 2 : 1)),
    basis: { measuredCalls: history.filter(isMeasured).length, ownCalls: own.filter((r) => isMeasured(r) && r.project === id).length, correction, confidence, why },
    guessedPrices: [...new Set(paidRoles.filter((r) => !lookupModelPricing(r.model).known).map((r) => r.model))],
  };
}

/** `sonnet` and `claude-sonnet-5-5` are the same model. The ledger has the exact name. */
const SHORT_NAMES: Record<string, string> = { fable: "claude-fable-5-2", opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5" };
export const pricedName = (model: string): string => SHORT_NAMES[model] ?? model;

/** Keeps an estimate, to compare it with what the initiative really cost once it is finished. */
export function rememberEstimate(rootDir: string, estimate: CostEstimate): void {
  if (!estimate.free) saveEstimate(rootDir, estimate);
}

const usd = (n: number) => `$${n.toFixed(2)}`;
const listed = (names: string[]) => (names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more roles` : names.join(", "));

export function formatEstimate(e: CostEstimate, limit?: { usd: number; from: string }): string {
  if (e.free) {
    return [`Cost estimate: ${e.initiative}`, e.steps.length === 0 ? "  Nothing left to pay for." : `  $0.00, no paid agent (driver: ${e.driver})`, ...(e.spentUsd > 0 ? [`  Spent so far   ${usd(e.spentUsd)}`] : [])].join("\n");
  }
  const sum = (steps: EstimatedStep[], key: "calls" | "usd") => steps.reduce((total, s) => total + s[key], 0);
  const rows = [...new Set(e.steps.map((s) => s.label))].map((label) => {
    const steps = e.steps.filter((s) => s.label === label);
    return [
      label,
      [...new Set(steps.map((s) => `${s.model}${s.effort ? ` (${s.effort})` : ""}`))].join(" + "),
      sum(steps.filter((s) => !s.repair), "calls").toFixed(1),
      sum(steps.filter((s) => s.repair), "calls").toFixed(1),
      usd(sum(steps, "usd")),
    ];
  });
  const table = [["On average", "Models", "Calls", "Repairs", "Cost"], ...rows];
  const widths = table[0].map((_, i) => Math.max(...table.map((r) => r[i].length)));
  const { basis } = e;
  return [
    `Cost estimate: ${e.initiative}, from ${e.stage} to done`,
    ...table.map((r) => `  ${r.map((cell, i) => (i >= 2 ? cell.padStart(widths[i]) : cell.padEnd(widths[i]))).join("  ")}`.trimEnd()),
    "",
    `  Likely         ${usd(e.likelyUsd)}   about ${e.calls.likely} agent calls`,
    `  Plan for       ${usd(e.planForUsd)}   4 of 5 runs like this cost less`,
    `  Where it goes  first attempts ${e.goesTo.firstAttempts}%, repairs ${e.goesTo.repairs}%, repeat reviews ${e.goesTo.repeatReviews}%`,
    ...(e.spentUsd > 0 ? [`  Spent so far   ${usd(e.spentUsd)}`] : []),
    `  Based on       ${basis.measuredCalls} measured calls, ${basis.ownCalls} from this project${basis.correction !== 1 ? `; corrected by ${basis.correction.toFixed(2)}, as earlier estimates were ${basis.correction > 1 ? "too low" : "too high"}` : ""}`,
    ...(basis.confidence === "low" ? [`  LOW CONFIDENCE ${basis.why.join("; ")}`] : basis.why.length > 0 ? [`  Note           ${basis.why.join("; ")}`] : []),
    ...(e.guessedPrices.length > 0 ? [`  Price unknown  ${e.guessedPrices.join(", ")} (using a similar model's price; set model_policy.pricing in .sdd/config.yaml)`] : []),
    ...(limit ? [`  Limit          ${usd(limit.usd)} for the whole initiative (${limit.from}). Stops there and asks`] : []),
    ...(limit && e.spentUsd + e.planForUsd > limit.usd ? [`                 It may not be enough. To set another one: --max-cost ${e.suggestedLimitUsd}`] : []),
  ].join("\n");
}
