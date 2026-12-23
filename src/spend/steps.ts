import { readSessions, type SessionStep, type Sessions } from "./sessions.ts";
import { lookupModelPricing } from "./usage.ts";

/**
 * For work in a normal session with an agent: what will the next steps cost? A step is one thing a person asks for, with
 * everything the agent does for it. The agent says how many steps there are and how big, compared to what this person
 * usually asks. The prices come from the logs of past sessions.
 */
export const SIZES = ["small", "medium", "large"] as const;
export type Size = (typeof SIZES)[number];
export type StepPlan = Record<Size, number>;

export interface StepsEstimate {
  plan: StepPlan;
  likelyUsd: number;
  planForUsd: number;
  highUsd: number;
  /** What past steps of each size cost, from the cheapest to the most expensive. */
  sizes: Record<Size, { from: number; middle: number; to: number }>;
  basis: { steps: number; where: "this repository" | "all projects on this machine"; days: number; model?: string; confidence: "low" | "normal" };
}

/** With fewer steps on record, other projects on this machine are taken in. */
const ENOUGH_STEPS = 20;
const DAYS = 60;
const RUNS = 5_000;

const at = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
const cents = (usd: number) => Math.round(usd * 100) / 100;

/** `small=3,large=1` */
export function parseSizes(raw: string): StepPlan {
  const plan: StepPlan = { small: 0, medium: 0, large: 0 };
  for (const part of raw.split(",").map((p) => p.trim()).filter(Boolean)) {
    const [name, count = "1"] = part.split("=").map((s) => s.trim());
    if (!SIZES.includes(name as Size) || !/^\d{1,4}$/.test(count)) throw new Error(`Expected sizes like small=3,medium=1,large=2 and not '${part}'.`);
    plan[name as Size] += Number(count);
  }
  if (SIZES.every((size) => plan[size] === 0)) throw new Error("Name at least one step, for example medium=2.");
  return plan;
}

/** The same step on another model: its prices compared, as all kinds of tokens differ by about the same factor. */
function onModel(step: SessionStep, model: string | undefined): number {
  if (!model || step.model === model) return step.usd;
  return (step.usd * lookupModelPricing(model).pricing.inputPer1M) / (lookupModelPricing(step.model).pricing.inputPer1M || 1);
}

export function estimateSteps(plan: StepPlan, here: SessionStep[], everywhere: () => SessionStep[], options: { model?: string; days?: number } = {}): StepsEstimate {
  const paid = (steps: SessionStep[]) => steps.filter((s) => s.usd > 0);
  const own = paid(here);
  const enough = own.length >= ENOUGH_STEPS;
  const steps = enough ? own : paid(everywhere());
  const sorted = steps.map((s) => onModel(s, options.model)).sort((a, b) => a - b);
  // Small, medium and large are the cheapest, middle and most expensive third of what this person asked for so far
  const third = (i: number) => sorted.slice(Math.floor((i * sorted.length) / 3), Math.floor(((i + 1) * sorted.length) / 3));
  const bySize = Object.fromEntries(SIZES.map((size, i) => [size, third(i)])) as Record<Size, number[]>;
  let state = 1;
  const next = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647; // The same numbers every time
  const totals = Array.from({ length: RUNS }, () =>
    SIZES.reduce((sum, size) => {
      for (let i = 0; i < plan[size]; i++) sum += bySize[size][Math.floor(next() * bySize[size].length)] ?? 0;
      return sum;
    }, 0),
  ).sort((a, b) => a - b);
  return {
    plan,
    likelyUsd: cents(at(totals, 0.5)),
    planForUsd: cents(at(totals, 0.8)),
    highUsd: cents(at(totals, 0.95)),
    sizes: Object.fromEntries(SIZES.map((size) => [size, { from: cents(bySize[size][0] ?? 0), middle: cents(at(bySize[size], 0.5)), to: cents(bySize[size].at(-1) ?? 0) }])) as StepsEstimate["sizes"],
    basis: { steps: steps.length, where: enough ? "this repository" : "all projects on this machine", days: options.days ?? DAYS, ...(options.model ? { model: options.model } : {}), confidence: enough ? "normal" : "low" },
  };
}

export interface SessionNow {
  tool: string;
  model: string;
  usd: number;
  requests: number;
  steps: number;
  /** What the agent reads again with every request: the conversation so far. */
  conversationTokens: number;
  /** The last ten requests on average. */
  perRequestUsd: number;
}

/** The session that was used last in this repository. Usually the one that asks. */
export function currentSession({ requests, steps }: Sessions): SessionNow | undefined {
  const last = [...requests].sort((a, b) => a.at.localeCompare(b.at)).at(-1);
  if (!last) return undefined;
  const own = requests.filter((r) => r.session === last.session).sort((a, b) => a.at.localeCompare(b.at));
  const recent = own.slice(-10);
  return {
    tool: last.tool,
    model: last.model,
    usd: cents(own.reduce((sum, r) => sum + r.usd, 0)),
    requests: own.length,
    steps: steps.filter((s) => s.session === last.session).length,
    conversationTokens: last.tokens,
    perRequestUsd: Math.round((recent.reduce((sum, r) => sum + r.usd, 0) / recent.length) * 1000) / 1000,
  };
}

const usd = (n: number) => `$${n.toFixed(2)}`;

export function formatStepsEstimate(e: StepsEstimate): string {
  const { basis } = e;
  if (basis.steps === 0) return "No estimate: there are no logs of earlier sessions on this machine. Say so instead of naming a price.";
  return [
    `Estimate for ${SIZES.filter((size) => e.plan[size] > 0).map((size) => `${e.plan[size]} ${size}`).join(", ")} step(s)${basis.model ? ` on ${basis.model}` : ""}, at list prices`,
    `  Likely         ${usd(e.likelyUsd)}`,
    `  Plan for       ${usd(e.planForUsd)}   4 of 5 times it cost less`,
    `  Could reach    ${usd(e.highUsd)}   1 in 20 times it cost more`,
    `  Based on       ${basis.steps} earlier steps in ${basis.where}, last ${basis.days} days`,
    ...SIZES.map((size) => `    ${size.padEnd(7)} ${usd(e.sizes[size].from)} to ${usd(e.sizes[size].to)}, the middle one ${usd(e.sizes[size].middle)}`),
    ...(basis.confidence === "low" ? ["  LOW CONFIDENCE too few steps in this repository to compare with"] : []),
  ].join("\n");
}

export function formatSessionNow(s: SessionNow | undefined): string {
  if (!s) return "No session log found for this repository.";
  return [
    `Latest session in this repository (${s.tool}, ${s.model})`,
    `  Cost so far    ${usd(s.usd)} at list prices, ${s.steps} step(s), ${s.requests} requests`,
    `  Conversation   ${s.conversationTokens.toLocaleString("en-US")} tokens, read again with every request`,
    `  Each request   about $${s.perRequestUsd.toFixed(3)} at the moment. A new session starts small again`,
  ].join("\n");
}

export interface StepsOptions {
  rootDir: string;
  sizes?: string;
  model?: string;
  days?: number;
  json?: boolean;
  cacheFile?: string;
}

/** `sdd cost steps` and the standalone skill. */
export function runStepsCommand(what: "steps" | "now", { rootDir, sizes, model, days = DAYS, json, cacheFile }: StepsOptions): string {
  const since = new Date(Date.now() - days * 86_400_000);
  const here = readSessions(rootDir, since, { cacheFile });
  if (what === "now") {
    const now = currentSession(here);
    return json ? JSON.stringify(now ?? null, null, 2) : formatSessionNow(now);
  }
  const estimate = estimateSteps(parseSizes(sizes ?? "medium=1"), here.steps, () => readSessions(rootDir, since, { everywhere: true, cacheFile }).steps, { model, days });
  return json ? JSON.stringify(estimate, null, 2) : formatStepsEstimate(estimate);
}

/** Every `$1.23` in a text, except those that a command printed. What is left was made up. */
export function pricesWithoutSource(answer: string, commandOutput: string): string[] {
  const amounts = (text: string) => [...text.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)/g)].map((m) => ({ text: m[0], value: Number(m[1].replaceAll(",", "")), digits: m[1].split(".")[1]?.length ?? 0 }));
  const numbers = [...commandOutput.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => Number(m[0].replaceAll(",", "")));
  // `about $14` for 13.84 is fine, `about $10` is not
  return amounts(answer).filter((a) => !numbers.some((n) => Number(n.toFixed(a.digits)) === a.value)).map((a) => a.text);
}
