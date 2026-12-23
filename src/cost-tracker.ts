import fs from "node:fs";
import path from "node:path";
import type { TokenUsage } from "./factory/types.ts";
import { computeTaskWaves } from "./loader.ts";
import { type ModelRunOptions, resolveRoleDriver, resolveRoleModel } from "./models.ts";
import type { FactoryDriverId, LoadedProject } from "./types.ts";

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

/** Taken before a project adds its own to the list above. */
const LISTED_HERE = new Set(Object.keys(MODEL_PRICING_PER_1M));
/** A model we list ourselves, not one a project named in `model_policy.pricing`. */
export const isListedModel = (model: string): boolean => LISTED_HERE.has(model);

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

let projectPricing: Record<string, ModelPricing> = {};

/** Applies `model_policy.pricing` to every cost computed in this process from here on. */
export function applyProjectPricing(project: LoadedProject): void {
  projectPricing = Object.fromEntries(
    Object.entries(project.config.model_policy?.pricing ?? {}).map(([model, p]) => [
      model.trim().toLowerCase(),
      price(p.input, p.output, p.cache_read ?? p.input),
    ]),
  );
}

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
export function lookupModelPricing(model: string): { pricing: ModelPricing; known: boolean } {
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

export const getModelPricing = (model: string): ModelPricing => lookupModelPricing(model).pricing;

export function calculateCostUsd(
  model: string,
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; costUsd?: number },
): number {
  if (typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd)) {
    return Math.round(usage.costUsd * 1_000_000) / 1_000_000;
  }
  const p = getModelPricing(model);
  const raw =
    (usage.inputTokens / 1_000_000) * p.inputPer1M +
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
    costUsd?: number;
    source?: TokenUsage["source"];
  },
): TokenUsage {
  const inputTokens = Math.max(0, Math.round(raw.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.round(raw.outputTokens ?? 0));
  const cacheReadTokens = Math.max(0, Math.round(raw.cacheReadTokens ?? 0));
  const totalTokens = inputTokens + outputTokens + cacheReadTokens;
  const costUsd = calculateCostUsd(model, {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    costUsd: raw.costUsd,
  });
  return {
    ...(raw.model ? { model: raw.model } : {}),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    totalTokens,
    costUsd,
    source: raw.source ?? (totalTokens === 0 ? "offline" : "cli"),
  };
}

export function sumTokenUsages(usages: Array<TokenUsage | undefined>): TokenUsage {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let costUsd = 0;
  let hasCli = false;
  let hasEstimated = false;

  for (const u of usages) {
    if (!u) continue;
    inputTokens += u.inputTokens ?? 0;
    outputTokens += u.outputTokens ?? 0;
    cacheReadTokens += u.cacheReadTokens ?? 0;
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
    totalTokens: inputTokens + outputTokens + cacheReadTokens,
    costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
    source: hasCli && hasEstimated ? "mixed" : hasCli ? "cli" : hasEstimated ? "estimated" : "offline",
  };
}

/**
 * Parses token usage & total_cost_usd from `claude -p --output-format json` or Codex JSON output.
 */
export function parseCliUsageFromJson(
  stdout: string,
  model: string,
): { text?: string; usage?: TokenUsage } {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{")) return {};
  try {
    const parsed = JSON.parse(trimmed) as Record<string, any>;
    const text =
      typeof parsed.result === "string"
        ? parsed.result
        : typeof parsed.output === "string"
          ? parsed.output
          : undefined;
    const u = parsed.usage ?? parsed.token_usage;
    if (u && typeof u === "object") {
      const inputTokens = Number(u.input_tokens ?? u.prompt_tokens ?? 0);
      const outputTokens = Number(u.output_tokens ?? u.completion_tokens ?? 0);
      const cacheReadTokens = Number(u.cache_read_input_tokens ?? u.cached_tokens ?? 0);
      const explicitCost =
        typeof parsed.total_cost_usd === "number"
          ? parsed.total_cost_usd
          : typeof parsed.cost_usd === "number"
            ? parsed.cost_usd
            : undefined;
      // Claude Code also uses a small model for side tasks; the one that wrote most did the work
      const ran = Object.entries((parsed.modelUsage ?? {}) as Record<string, { outputTokens?: number }>).sort(([, a], [, b]) => (b.outputTokens ?? 0) - (a.outputTokens ?? 0))[0]?.[0];
      return {
        text,
        usage: normalizeUsage(model, {
          model: ran,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          costUsd: explicitCost,
          source: "cli",
        }),
      };
    }
    return { text };
  } catch {
    return {};
  }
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
      });
      out.usage = out.usage ? sumTokenUsages([out.usage, turn]) : turn;
    }
  }
  return out;
}

export interface RoleSpendRow {
  role: string;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  costUsd: number;
  durationMs: number;
}

export interface StageCostEstimate {
  stage: string;
  role: string;
  model: string;
  effort?: string;
  /** True when we have no price for `model` and used one from the same family. */
  priceGuessed?: boolean;
  estInputTokens: number;
  estCacheReadTokens: number;
  estOutputTokens: number;
  estCostUsd: number;
}

export interface ProjectCostReport {
  mode: "live" | "offline-deterministic";
  actual: TokenUsage;
  byRole: RoleSpendRow[];
  budget: {
    tier: string;
    tierMaxTokens: number;
    amendmentMax: number;
    partialRerunMax: number;
    fullRerunMax: number;
    utilizationPercent: number;
  };
  referenceLiveEstimate: {
    fullRunTokens: number;
    fullRunCostUsd: number;
    amendmentTokens: number;
    amendmentCostUsd: number;
    stages: StageCostEstimate[];
  };
}

/**
 * What one agent call uses besides our own prompt: the CLI's instructions and tool descriptions, and the conversation
 * so far, read again at every step. Typical of small live Claude Code and Codex calls measured on 2026-12-22 (about
 * $0.09 to $0.22 each on Sonnet 5.5 and GPT-6.2 Sol). Big tasks need more.
 */
const AGENT_CALL_OVERHEAD = { inputTokens: 45_000, cacheReadTokens: 200_000 };

function estimateAgentCalls(model: string, promptTokens: number, outputTokens: number, calls = 1) {
  const inputTokens = Math.round(promptTokens) + AGENT_CALL_OVERHEAD.inputTokens * calls;
  const cacheReadTokens = AGENT_CALL_OVERHEAD.cacheReadTokens * calls;
  return {
    estInputTokens: inputTokens,
    estCacheReadTokens: cacheReadTokens,
    estOutputTokens: outputTokens,
    estCostUsd: calculateCostUsd(model, { inputTokens, cacheReadTokens, outputTokens }),
  };
}

function estimateCharsAsTokens(filePath: string): number {
  if (!fs.existsSync(filePath)) return 0;
  return Math.ceil(fs.readFileSync(filePath, "utf8").length / 4);
}

/**
 * Produces both Actual Recorded Spend (from Factory timeline / CLI usage) and a transparent
 * Reference Live LLM Cost Estimate sized to the active project's actual files and task count.
 */
export function buildProjectCostReport(
  project: LoadedProject,
  timelineEntries: Array<{
    role: string;
    model: string;
    durationMs: number;
    usage?: TokenUsage;
  }> = [],
): ProjectCostReport {
  applyProjectPricing(project);
  const mainDriver = project.config.factory?.driver ?? "claude-cli";
  const modelFor = (role: string) => resolveRoleModel(project, role, resolveRoleDriver(project, role, mainDriver)).model;
  const roleMap = new Map<string, RoleSpendRow>();
  const usages: Array<TokenUsage | undefined> = [];

  for (const entry of timelineEntries) {
    if (
      !entry.role ||
      entry.role === "human_gate" ||
      entry.role === "autonomous_gate" ||
      entry.role === "human_qa" ||
      entry.role === "orchestrator"
    ) {
      continue;
    }
    const u = entry.usage ?? normalizeUsage("offline", { source: "offline" });
    usages.push(u);
    const key = `${entry.role}::${entry.model}`;
    const existing = roleMap.get(key) ?? {
      role: entry.role,
      model: entry.model,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      durationMs: 0,
    };
    existing.calls += 1;
    existing.inputTokens += u.inputTokens;
    existing.outputTokens += u.outputTokens;
    existing.cacheReadTokens += u.cacheReadTokens ?? 0;
    existing.totalTokens += u.totalTokens;
    existing.costUsd = Math.round((existing.costUsd + u.costUsd) * 1_000_000) / 1_000_000;
    existing.durationMs += entry.durationMs ?? 0;
    roleMap.set(key, existing);
  }

  const actual = sumTokenUsages(usages);
  const mode: ProjectCostReport["mode"] = actual.totalTokens > 0 ? "live" : "offline-deterministic";

  const tb = project.config.governance.token_budget ?? {};
  const amendmentMax = tb.amendment_max ?? 10_000;
  const partialRerunMax = tb.partial_rerun_max ?? 40_000;
  const fullRerunMax = tb.full_rerun_max ?? 270_000;
  const tier = project.context.initiative.change_tier ?? "initial";
  const tierMaxTokens =
    tier === "amendment" || tier === "fix" ? amendmentMax : tier === "partial_rerun" ? partialRerunMax : fullRerunMax;
  const utilizationPercent =
    tierMaxTokens > 0 ? Math.round((actual.totalTokens / tierMaxTokens) * 1000) / 10 : 0;

  // Estimate live LLM footprint from real project artifact sizes (transparent reference estimate)
  const ctxTokens = estimateCharsAsTokens(path.join(project.rootDir, project.contextPath));
  const specTokens = project.context.artifacts?.spec_path
    ? estimateCharsAsTokens(path.join(project.rootDir, project.context.artifacts.spec_path))
    : 800;
  const odpsTokens = estimateCharsAsTokens(path.join(project.rootDir, "odps.yaml"));
  const basePromptTokens = Math.max(1200, ctxTokens + specTokens + odpsTokens + 1500);
  const taskCount = Math.max(1, project.context.tasks?.length ?? 3);

  const stageSpecs: Array<{ stage: string; role: string; inMul: number; outTok: number }> = [
    { stage: "Stage 0b Discovery", role: "explainer", inMul: 1.4, outTok: 1600 },
    { stage: "Stage 1 Requirements", role: "interviewer", inMul: 1.5, outTok: 1800 },
    { stage: "Stage 2 Specification", role: "spec_author", inMul: 1.8, outTok: 2600 },
    { stage: "Stage 3 Planning (DAG)", role: "planner", inMul: 1.5, outTok: 1800 },
    { stage: `Stage 4 Implementation (${taskCount} slices)`, role: "implementer", inMul: 1.2 * taskCount, outTok: 2200 * taskCount },
    { stage: "Stage 5 Review (Standards)", role: "reviewer_standards", inMul: 1.3, outTok: 1200 },
    { stage: "Stage 5 Review (Spec Fidelity)", role: "reviewer_spec", inMul: 1.3, outTok: 1200 },
  ];

  const stages: StageCostEstimate[] = stageSpecs.map((s) => {
    const model = modelFor(s.role);
    const calls = s.role === "implementer" ? taskCount : 1;
    return { stage: s.stage, role: s.role, model, ...estimateAgentCalls(model, basePromptTokens * s.inMul, s.outTok, calls) };
  });

  const fullRunTokens = stages.reduce((acc, s) => acc + s.estInputTokens + s.estCacheReadTokens + s.estOutputTokens, 0);
  const fullRunCostUsd =
    Math.round(stages.reduce((acc, s) => acc + s.estCostUsd, 0) * 10_000) / 10_000;

  // Tier 1 Amendment estimate (1 sliced task + 1 targeted review using REQ-* Spec Slicer)
  const implModel = modelFor("implementer");
  const amendment = estimateAgentCalls(implModel, basePromptTokens * 0.65, 2200);
  const amendmentTokens = amendment.estInputTokens + amendment.estCacheReadTokens + amendment.estOutputTokens;
  const amendmentCostUsd = Math.round(amendment.estCostUsd * 10_000) / 10_000;

  return {
    mode,
    actual,
    byRole: [...roleMap.values()],
    budget: {
      tier,
      tierMaxTokens,
      amendmentMax,
      partialRerunMax,
      fullRerunMax,
      utilizationPercent,
    },
    referenceLiveEstimate: {
      fullRunTokens,
      fullRunCostUsd,
      amendmentTokens,
      amendmentCostUsd,
      stages,
    },
  };
}

export interface CommandCostEstimate {
  driver: string;
  isPaidLlm: boolean;
  currentStage: string;
  remainingTasks: number;
  steps: StageCostEstimate[];
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  budgetLimitTokens: number;
  /** `factory.budgets.enforce_tier_token_budget`: only then does the limit stop a run. */
  budgetEnforced: boolean;
  withinBudget: boolean;
}

const STAGE_ORDER = [
  "prep",
  "discovery",
  "requirements",
  "specification",
  "planning",
  "implementation",
  "validation",
  "runtime_verify",
  "done",
];

/**
 * Estimates remaining LLM tokens & USD spend BEFORE executing a Factory command,
 * counting only stages and vertical-slice tasks not yet completed.
 */
export function estimateRemainingRunCost(
  project: LoadedProject,
  driverId: FactoryDriverId,
  run: ModelRunOptions & { roleDrivers?: Record<string, FactoryDriverId> } = {},
): CommandCostEstimate {
  applyProjectPricing(project);
  const isPaid = (id: FactoryDriverId) => id !== "mock" && id !== "in-session";
  const currentStage = project.context.stage?.current ?? "discovery";
  const stageIdx = Math.max(0, STAGE_ORDER.indexOf(currentStage));

  const ctxTokens = estimateCharsAsTokens(path.join(project.rootDir, project.contextPath));
  const specTokens = project.context.artifacts?.spec_path
    ? estimateCharsAsTokens(path.join(project.rootDir, project.context.artifacts.spec_path))
    : 800;
  const odpsTokens = estimateCharsAsTokens(path.join(project.rootDir, "odps.yaml"));
  const basePromptTokens = Math.max(1200, ctxTokens + specTokens + odpsTokens + 1500);

  const remainingTasks = (project.context.tasks ?? []).filter((t) => t.status !== "done").length;
  const plannedTaskCount = remainingTasks > 0 ? remainingTasks : Math.max(1, project.context.tasks?.length || 3);

  const steps: StageCostEstimate[] = [];
  const pushStep = (stage: string, role: string, inMul: number, outTok: number, calls = 1) => {
    const roleDriver = resolveRoleDriver(project, role, driverId, run.roleDrivers);
    const paid = isPaid(roleDriver);
    const { model, effort } = paid ? resolveRoleModel(project, role, roleDriver, run) : { model: roleDriver, effort: undefined };
    const estimate = paid
      ? estimateAgentCalls(model, basePromptTokens * inMul, outTok, calls)
      : { estInputTokens: 0, estCacheReadTokens: 0, estOutputTokens: 0, estCostUsd: 0 };
    const priceGuessed = paid && !lookupModelPricing(model).known;
    steps.push({ stage, role, model, ...(effort ? { effort } : {}), ...(priceGuessed ? { priceGuessed } : {}), ...estimate });
  };

  if (stageIdx <= STAGE_ORDER.indexOf("discovery") && project.context.checks?.explainer?.status !== "pass") {
    pushStep("Stage 0b Discovery", "explainer", 1.4, 1600);
  }
  if (stageIdx <= STAGE_ORDER.indexOf("requirements") && project.context.checks?.interviewer?.status !== "pass") {
    pushStep("Stage 1 Requirements", "interviewer", 1.5, 1800);
  }
  const { factory } = project.config;
  if (stageIdx <= STAGE_ORDER.indexOf("requirements") && project.context.checks?.interviewer?.status !== "pass" && factory?.qa_mode === "agent-then-human") {
    pushStep("Stage 1 Answers", "answerer", 1.2, 1200);
  }
  if (stageIdx <= STAGE_ORDER.indexOf("specification") && project.context.checks?.spec?.status !== "pass") {
    pushStep("Stage 2 Specification", "spec_author", 1.8, 2600);
  }
  if (stageIdx <= STAGE_ORDER.indexOf("planning") && project.context.checks?.planner?.status !== "pass") {
    pushStep("Stage 3 Planning (DAG)", "planner", 1.5, 1800);
  }
  if (stageIdx <= STAGE_ORDER.indexOf("implementation") && (remainingTasks > 0 || stageIdx < STAGE_ORDER.indexOf("implementation"))) {
    // Spec slicer reduces per-task input prompt size (~0.85x base per task)
    const sliceFactor = 0.85 * plannedTaskCount;
    pushStep(`Stage 4 Implementation (${plannedTaskCount} task(s))`, "implementer", sliceFactor, 2200 * plannedTaskCount, plannedTaskCount);
  }
  if (factory?.review_every_phase && project.context.initiative.change_tier !== "fix") {
    const phases = ["discovery", "requirements", "specification", "planning"].filter(
      (phase) => stageIdx <= STAGE_ORDER.indexOf(phase) && project.context.phase_reviews?.[phase]?.status !== "pass",
    ).length;
    // Tasks that wait for each other are reviewed one wave after the other. Before there is a plan, assume two waves
    const plan = project.context.tasks ?? [];
    const waves =
      stageIdx > STAGE_ORDER.indexOf("implementation") ? 0 : plan.length === 0 ? 2 : computeTaskWaves(plan).waves.filter((w) => w.some((t) => t.status !== "done")).length;
    if (phases + waves > 0) pushStep(`Reviews in between (${phases + waves})`, "stage_reviewer", 1.3 * (phases + waves), 1200 * (phases + waves), phases + waves);
  }
  if (stageIdx <= STAGE_ORDER.indexOf("validation") && !(currentStage === "validation" && project.context.stage.status === "awaiting_gate")) {
    pushStep("Stage 5 Review (Standards)", "reviewer_standards", 1.3, 1200);
    pushStep("Stage 5 Review (Spec Fidelity)", "reviewer_spec", 1.3, 1200);
  }
  if (stageIdx <= STAGE_ORDER.indexOf("runtime_verify") && !(currentStage === "runtime_verify" && project.context.stage.status === "awaiting_gate")) {
    pushStep("Stage 6 Runtime Verify", "verifier", 0.9, 900);
  }

  const totalInputTokens = steps.reduce((s, x) => s + x.estInputTokens, 0);
  const totalOutputTokens = steps.reduce((s, x) => s + x.estOutputTokens, 0);
  const totalTokens = totalInputTokens + totalOutputTokens + steps.reduce((s, x) => s + x.estCacheReadTokens, 0);
  const estimatedCostUsd =
    Math.round(steps.reduce((s, x) => s + x.estCostUsd, 0) * 10_000) / 10_000;

  const tb = project.config.governance.token_budget ?? {};
  const tier = project.context.initiative.change_tier ?? "initial";
  const budgetLimitTokens =
    tier === "amendment" || tier === "fix"
      ? (tb.amendment_max ?? 10_000)
      : tier === "partial_rerun"
        ? (tb.partial_rerun_max ?? 40_000)
        : (tb.full_rerun_max ?? 270_000);

  return {
    driver: driverId,
    isPaidLlm: steps.length > 0 ? steps.some((s) => s.estInputTokens > 0) : isPaid(driverId),
    currentStage,
    remainingTasks,
    steps,
    totalInputTokens,
    totalOutputTokens,
    totalTokens,
    estimatedCostUsd,
    budgetLimitTokens,
    budgetEnforced: Boolean(project.config.factory?.budgets?.enforce_tier_token_budget),
    withinBudget: totalTokens <= budgetLimitTokens,
  };
}

export function formatCostEstimateSummary(est: CommandCostEstimate, projectId: string): string {
  const fmtUsd = (n: number) => `$${n.toFixed(2)}`;
  const lines = [
    `=== Pre-Flight Cost Estimate (${projectId}) ===`,
    `Driver       : ${est.driver} (${est.isPaidLlm ? "LIVE PAID LLM" : "OFFLINE / $0.00"})`,
    `Current Stage: ${est.currentStage} | Remaining Tasks: ${est.remainingTasks}`,
  ];
  if (est.steps.length === 0) {
    lines.push(`Remaining    : 0 LLM steps (awaiting gate approval or already done)`);
  } else {
    lines.push(`Planned Steps (${est.steps.length}):`);
    for (const s of est.steps) {
      const tok = (s.estInputTokens + s.estCacheReadTokens + s.estOutputTokens).toLocaleString("en-US");
      lines.push(`  - ${s.stage.padEnd(34)} | ${s.role.padEnd(18)} | ${(s.effort ? `${s.model} (${s.effort})` : s.model).padEnd(25)} | ~${tok.padStart(7)} tok | ${fmtUsd(s.estCostUsd)}`);
    }
  }
  const guessed = [...new Set(est.steps.filter((s) => s.priceGuessed).map((s) => s.model))];
  if (guessed.length > 0) {
    lines.push(
      `Price unknown : ${guessed.join(", ")} (using a similar model's price; set model_policy.pricing in .sdd/config.yaml)`,
    );
  }
  lines.push(`Estimated Total : ~${est.totalTokens.toLocaleString("en-US")} tokens, most of them cached | ~${fmtUsd(est.estimatedCostUsd)}`);
  if (est.isPaidLlm && est.steps.length > 0) {
    lines.push("Not a limit     : review findings and large tasks cost more. --max-cost <usd> sets a limit.");
  }
  if (est.budgetEnforced) {
    const status = est.withinBudget ? "WITHIN BUDGET" : "EXCEEDS TIER BUDGET";
    lines.push(`Token Budget    : ${est.budgetLimitTokens.toLocaleString("en-US")} max [${status}]`);
  }
  return lines.join("\n");
}
