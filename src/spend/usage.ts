import { AsyncLocalStorage } from "node:async_hooks";
import type { PlanLimit, TokenUsage, UsageBasis } from "../factory/types.ts";
import type { LoadedProject } from "../types.ts";

export interface ModelPricing {
  inputPer1M: number;
  outputPer1M: number;
  cacheReadPer1M: number;
}

const price = (inputPer1M: number, outputPer1M: number, cacheReadPer1M: number): ModelPricing => ({
  inputPer1M,
  outputPer1M,
  cacheReadPer1M,
});

/**
 * List prices in USD per 1M tokens, standard speed and short context, checked on 2026-12-22. Used for estimates and
 * whenever a CLI does not report its own cost. Projects can add or override entries in `model_policy.pricing`.
 */
export const MODEL_PRICING_PER_1M: Record<string, ModelPricing> = {
  "claude-fable-5-2": price(8, 40, 0.2),
  "claude-opus-5-5": price(4, 20, 0.2),
  "claude-opus-5": price(5, 25, 0.5),
  "claude-opus-4-8": price(5, 25, 0.5),
  "claude-opus-4-7": price(5, 25, 0.5),
  "claude-opus-4-6": price(5, 25, 0.5),
  "claude-sonnet-5-5": price(2, 10, 0.1),
  "claude-sonnet-5": price(2, 10, 0.2),
  "claude-sonnet-4-6": price(3, 15, 0.3),
  "claude-haiku-5-5": price(0.1, 0.5, 0.01),
  "claude-haiku-4-5": price(1, 5, 0.1),
  "gpt-6.3-astra": price(8, 40, 0.4),
  "gpt-6.2-sol": price(2, 10, 0.1),
  "gpt-6.1-terra": price(1, 5, 0.05),
  "gpt-6-luna": price(0.1, 0.5, 0.01),
  "gpt-5.4": price(2.5, 15, 0.25),
  "gpt-5.4-mini": price(0.4, 1.6, 0.04),
  o3: price(2, 8, 0.5),
  "gemini-4-carbon": price(4, 20, 0.2),
  "gemini-4-neon": price(3, 15, 0.15),
  "gemini-4-hydrogen": price(1.5, 7.5, 0.075),
  "gemini-helium": price(1.5, 7.5, 0.075),
  "gemini-3.8-flash": price(1.5, 7.5, 0.15),
  "gemini-3.5-flash-lite": price(0.3, 2.5, 0.03),
  "gemini-3.1-pro": price(2, 12, 0.2),
};

/** A model we list ourselves, not one a project named in `model_policy.pricing`. */
export const isListedModel = (model: string): boolean => Object.hasOwn(MODEL_PRICING_PER_1M, model);

/** What the CLIs' short names point to. */
const MODEL_ALIASES: Record<string, string> = {
  fable: "claude-fable-5-2",
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
};

/** For a model we do not list: the current price in its family is a better guess than a flat rate. */
const FAMILY_GUESS: Array<[RegExp, string]> = [
  [/fable/, "claude-fable-5-2"],
  [/opus/, "claude-opus-5-5"],
  [/sonnet/, "claude-sonnet-5-5"],
  [/haiku/, "claude-haiku-5-5"],
  [/astra/, "gpt-6.3-astra"],
  [/luna|gpt.*mini/, "gpt-6-luna"],
  [/gpt|codex/, "gpt-6.2-sol"],
  [/gemini.*(flash|hydrogen|helium)/, "gemini-helium"],
  [/gemini|antigravity/, "gemini-4-neon"],
];
const UNKNOWN_MODEL_PRICE = price(3, 15, 0.3);

const ZERO_COST_MODELS = new Set(["mock", "deterministic", "human", "dry-run", "offline", ""]);

/** Prices of one project, by model name in lower case. They win over the list above. */
export type ProjectPricing = Readonly<Record<string, ModelPricing>>;

/** Runs of several products can share a process. Each keeps its own prices, also across an `await`. */
const pricingOfThisRun = new AsyncLocalStorage<ProjectPricing>();
/** For code that no run started, such as a callback registered before it. */
let latestPricing: ProjectPricing = {};

export function pricingOf(project: LoadedProject): ProjectPricing {
  return Object.fromEntries(
    Object.entries(project.config.model_policy?.pricing ?? {}).map(([model, p]) => [
      model.trim().toLowerCase(),
      price(p.input, p.output, p.cache_read ?? p.input),
    ]),
  );
}

/**
 * Runs `fn` with `project.config.model_policy.pricing` scoped to its async call tree via
 * `AsyncLocalStorage.run()` (avoids `enterWith()` which triggers a Bun 1.3.14 JSC segfault).
 */
export function withProjectPricing<T>(project: LoadedProject, fn: () => T): T {
  const pricing = pricingOf(project);
  latestPricing = pricing;
  return pricingOfThisRun.run(pricing, fn);
}

/** Applies `model_policy.pricing` as the fallback pricing for callers not wrapped in `withProjectPricing`. */
export function applyProjectPricing(project: LoadedProject): void {
  latestPricing = pricingOf(project);
}

const currentPricing = (): ProjectPricing => pricingOfThisRun.getStore() ?? latestPricing;

/** `us.anthropic.claude-opus-5-5-v1:0`, `anthropic/claude-opus-5-5`, `claude-opus-5-5-20261001[1m]` -> `claude-opus-5-5` */
function bareModelName(model: string): string {
  return model
    .replace(/^.*\//, "")
    .replace(/^(?:[a-z-]+\.)?anthropic\./, "")
    .replace(/\[.*\]$/, "")
    .replace(/@.*$/, "")
    .replace(/-v\d+(?::\d+)?$/, "")
    .replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2}|latest|preview|low|medium|high|xhigh)$/, "");
}

/** `known: false` means the numbers are a guess from the same model family. */
export function lookupModelPricing(model: string, projectPricing: ProjectPricing = currentPricing()): { pricing: ModelPricing; known: boolean } {
  const name = model.trim().toLowerCase();
  const bare = bareModelName(name);
  const own = projectPricing[name] ?? projectPricing[bare];
  if (own) return { pricing: own, known: true };
  if (ZERO_COST_MODELS.has(name) || /^(ollama|local|vllm)\//.test(name)) return { pricing: price(0, 0, 0), known: true };
  const listed = MODEL_PRICING_PER_1M[MODEL_ALIASES[bare] ?? bare];
  if (listed) return { pricing: listed, known: true };
  const family = FAMILY_GUESS.find(([re]) => re.test(name));
  return { pricing: family ? MODEL_PRICING_PER_1M[family[1]] : UNKNOWN_MODEL_PRICE, known: false };
}

export const getModelPricing = (model: string, projectPricing?: ProjectPricing): ModelPricing => lookupModelPricing(model, projectPricing).pricing;

/** Storing text in Claude's cache costs 1.25 times the input price, or twice when it is kept for an hour. */
const CLAUDE_CACHE_WRITE = { minutes: 1.25, hour: 2 };
const isClaudeModel = (model: string) => /claude|^(opus|sonnet|haiku|fable)\b/i.test(model.trim());

export function calculateCostUsd(
  model: string,
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    cacheWriteHourTokens?: number;
    costUsd?: number;
  },
  projectPricing?: ProjectPricing,
): number {
  if (typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd)) {
    return Math.round(usage.costUsd * 1_000_000) / 1_000_000;
  }
  const p = getModelPricing(model, projectPricing);
  const writes = usage.cacheWriteTokens ?? 0;
  const forAnHour = Math.min(writes, usage.cacheWriteHourTokens ?? 0);
  const factor = isClaudeModel(model) ? CLAUDE_CACHE_WRITE : { minutes: 1, hour: 1 };
  const raw =
    ((usage.inputTokens + (writes - forAnHour) * factor.minutes + forAnHour * factor.hour) / 1_000_000) * p.inputPer1M +
    (usage.outputTokens / 1_000_000) * p.outputPer1M +
    ((usage.cacheReadTokens ?? 0) / 1_000_000) * p.cacheReadPer1M;
  return Math.round(raw * 1_000_000) / 1_000_000;
}

export function normalizeUsage(
  model: string,
  raw: {
    model?: string;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    cacheWriteHourTokens?: number;
    costUsd?: number;
    source?: TokenUsage["source"];
    basis?: UsageBasis;
  },
): TokenUsage {
  const inputTokens = Math.max(0, Math.round(raw.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.round(raw.outputTokens ?? 0));
  const cacheReadTokens = Math.max(0, Math.round(raw.cacheReadTokens ?? 0));
  const cacheWriteTokens = Math.max(0, Math.round(raw.cacheWriteTokens ?? 0));
  const cacheWriteHourTokens = Math.min(cacheWriteTokens, Math.max(0, Math.round(raw.cacheWriteHourTokens ?? 0)));
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  // The exact version that ran is a better guide to the price than the short name it was started with
  const costUsd = calculateCostUsd(raw.model ?? model, {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWriteHourTokens,
    costUsd: raw.costUsd,
  });
  return {
    ...(raw.model ? { model: raw.model } : {}),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(cacheWriteHourTokens > 0 ? { cacheWriteHourTokens } : {}),
    totalTokens,
    costUsd,
    source: raw.source ?? (totalTokens === 0 ? "offline" : "cli"),
    ...(raw.basis ? { basis: raw.basis } : {}),
  };
}

export function sumTokenUsages(usages: Array<TokenUsage | undefined>): TokenUsage {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let cacheWriteHourTokens = 0;
  let costUsd = 0;
  let hasCli = false;
  let hasEstimated = false;

  for (const u of usages) {
    if (!u) continue;
    inputTokens += u.inputTokens ?? 0;
    outputTokens += u.outputTokens ?? 0;
    cacheReadTokens += u.cacheReadTokens ?? 0;
    cacheWriteTokens += u.cacheWriteTokens ?? 0;
    cacheWriteHourTokens += u.cacheWriteHourTokens ?? 0;
    costUsd += u.costUsd ?? 0;
    if (u.source === "cli") hasCli = true;
    else if (u.source === "estimated") hasEstimated = true;
    else if (u.source === "mixed") {
      hasCli = true;
      hasEstimated = true;
    }
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(cacheWriteHourTokens > 0 ? { cacheWriteHourTokens } : {}),
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
    costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
    source: hasCli && hasEstimated ? "mixed" : hasCli ? "cli" : hasEstimated ? "estimated" : "offline",
  };
}

type Json = Record<string, any>;

const parseObject = (text: string): Json | undefined => {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Reads what `claude -p --output-format stream-json` prints, one line at a time, so a call that is stopped halfway still
 * tells what it used. The final `result` line has the exact total; also understands `--output-format json`, which is
 * only that line.
 */
export class ClaudeOutput {
  private readonly responses = new Map<string, { usage: Json; model?: string; chars: number }>();
  private result?: Json;
  private lastText?: string;
  private planInfo?: Json;
  /** False when the tool printed something else, such as a plain error message. */
  isJson = false;

  constructor(private readonly model: string) {}

  /** Returns true when the line changed what is known about usage. */
  push(line: string): boolean {
    if (!line.startsWith("{")) return false;
    const event = parseObject(line);
    if (!event) return false;
    this.isJson = true;
    if (event.type === "assistant" && event.message?.usage) {
      const { id, usage, model, content } = event.message as Json;
      // One response can arrive as several messages with the same id and the same usage
      const seen = this.responses.get(String(id)) ?? { usage, model, chars: 0 };
      for (const block of Array.isArray(content) ? content : []) {
        seen.chars += String(block.text ?? block.thinking ?? (block.input ? JSON.stringify(block.input) : "")).length;
        if (typeof block.text === "string" && block.text.trim()) this.lastText = block.text;
      }
      this.responses.set(String(id), seen);
      return true;
    }
    if (event.type === "rate_limit_event") {
      this.planInfo = { ...event.rate_limit_info, at: new Date().toISOString() };
      return false;
    }
    if (event.type === "result" || "result" in event || "total_cost_usd" in event || "usage" in event || "output" in event) {
      this.result = event;
      return true;
    }
    return false;
  }

  get text(): string | undefined {
    const { result, output } = this.result ?? {};
    return typeof result === "string" ? result : typeof output === "string" ? output : this.lastText;
  }

  /** How much of the person's subscription is used. Not there with an API key. */
  get plan(): PlanLimit | undefined {
    const { five_hour, seven_day } = (this.planInfo?.unifiedWindows ?? {}) as Record<string, Json | undefined>;
    const windows = [{ minutes: 300, window: five_hour }, { minutes: 10_080, window: seven_day }].flatMap(({ minutes, window }) =>
      typeof window?.utilization === "number" && typeof window.resetsAt === "number"
        ? [{ minutes, usedPercent: Math.round(window.utilization * 1000) / 10, resetsAt: new Date(window.resetsAt * 1000).toISOString() }]
        : [],
    );
    return windows.length > 0 ? { tool: "claude-code", at: this.planInfo?.at, windows } : undefined;
  }

  /** Set when the subscription is close to its limit. */
  get planWarning(): string | undefined {
    if (this.planInfo?.status !== "allowed_warning") return undefined;
    const fullest = this.plan?.windows.sort((a, b) => b.usedPercent - a.usedPercent)[0];
    const details = fullest ? ` (${Math.round(fullest.usedPercent)}% used, resets ${fullest.resetsAt.slice(0, 16).replace("T", " ")} UTC)` : "";
    return `Your Claude plan is close to its limit${details}. When it is used up, the run stops and can be resumed.`;
  }

  /** The call ended because it reached `--max-budget-usd`. */
  get stoppedAtLimit(): boolean {
    return this.result?.subtype === "error_max_budget_usd";
  }

  get usage(): TokenUsage | undefined {
    return this.finalUsage() ?? this.partialUsage();
  }

  private finalUsage(): TokenUsage | undefined {
    const usage = (this.result?.usage ?? this.result?.token_usage) as Json | undefined;
    if (!this.result || !usage) return undefined;
    const cost = [this.result.total_cost_usd, this.result.cost_usd].find((v) => typeof v === "number");
    // `usage` leaves out subagents and side tasks, `modelUsage` has everything
    const models = Object.entries((this.result.modelUsage ?? {}) as Record<string, Json>);
    const sum = (key: string) => models.reduce((total, [, m]) => total + Number(m[key] ?? 0), 0);
    // The one that wrote most did the work
    const ran = models.sort(([, a], [, b]) => (b.outputTokens ?? 0) - (a.outputTokens ?? 0))[0]?.[0];
    const known = models.length > 0 && sum("inputTokens") + sum("cacheReadInputTokens") + sum("outputTokens") > 0;
    return normalizeUsage(this.model, {
      model: ran,
      inputTokens: known ? sum("inputTokens") : Number(usage.input_tokens ?? usage.prompt_tokens ?? 0),
      outputTokens: known ? sum("outputTokens") : Number(usage.output_tokens ?? usage.completion_tokens ?? 0),
      cacheReadTokens: known ? sum("cacheReadInputTokens") : Number(usage.cache_read_input_tokens ?? usage.cached_tokens ?? 0),
      cacheWriteTokens: known ? sum("cacheCreationInputTokens") : Number(usage.cache_creation_input_tokens ?? 0),
      cacheWriteHourTokens: known
        ? sum("cacheCreationEphemeral1hInputTokens")
        : Number(usage.cache_creation?.ephemeral_1h_input_tokens ?? 0),
      costUsd: cost,
      source: "cli",
      basis: cost === undefined ? "calculated" : "reported",
    });
  }

  private partialUsage(): TokenUsage | undefined {
    if (this.responses.size === 0) return undefined;
    const total = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWriteHourTokens: 0 };
    let model: string | undefined;
    for (const { usage, model: ran, chars } of this.responses.values()) {
      model ??= ran;
      total.inputTokens += Number(usage.input_tokens ?? 0);
      total.cacheReadTokens += Number(usage.cache_read_input_tokens ?? 0);
      total.cacheWriteTokens += Number(usage.cache_creation_input_tokens ?? 0);
      total.cacheWriteHourTokens += Number(usage.cache_creation?.ephemeral_1h_input_tokens ?? 0);
      // The output count in these messages is from before the answer was written
      total.outputTokens += Math.max(Number(usage.output_tokens ?? 0), Math.ceil(chars / 4));
    }
    return normalizeUsage(this.model, { model, ...total, source: "estimated", basis: "partial" });
  }
}

/** Reads the finished output of `claude -p` or another tool that answers in the same format. */
export function parseCliUsageFromJson(stdout: string, model: string): { text?: string; usage?: TokenUsage } {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{")) return {};
  const output = new ClaudeOutput(model);
  const whole = parseObject(trimmed);
  for (const line of whole ? [JSON.stringify(whole)] : trimmed.split("\n")) output.push(line);
  return { text: output.text, usage: output.usage };
}

/** Reads what `codex exec --json` reports: one JSON event per line. */
export function parseCodexEvents(stdout: string, model: string): { text?: string; usage?: TokenUsage; error?: string } {
  const out: { text?: string; usage?: TokenUsage; error?: string } = {};
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    let event: Record<string, any>;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === "item.completed" && event.item?.type === "agent_message") out.text = String(event.item.text ?? "");
    if (event.type === "error" || event.type === "turn.failed") out.error = String(event.error?.message ?? event.message ?? "") || out.error;
    if (event.type === "turn.completed" && event.usage) {
      const cached = Number(event.usage.cached_input_tokens ?? 0);
      const turn = normalizeUsage(model, {
        inputTokens: Number(event.usage.input_tokens ?? 0) - cached, // Codex counts cached tokens as input too
        outputTokens: Number(event.usage.output_tokens ?? 0),
        cacheReadTokens: cached,
        source: "cli",
        basis: "calculated",
      });
      out.usage = out.usage ? sumTokenUsages([out.usage, turn]) : turn;
    }
  }
  return out;
}
