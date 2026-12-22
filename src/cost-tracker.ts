import fs from "node:fs";
import path from "node:path";
import { getFactoryPreset } from "./factory/presets.ts";
import type { TokenUsage } from "./factory/types.ts";
import type { FactoryPresetId, LoadedProject } from "./types.ts";

export interface ModelPricing {
  inputPer1M: number;
  outputPer1M: number;
  cacheReadPer1M: number;
}

/**
 * Reference USD pricing per 1M tokens (used when CLI does not emit total_cost_usd directly,
 * and for transparent live-run budget estimates).
 */
export const MODEL_PRICING_PER_1M: Record<string, ModelPricing> = {
  "claude-opus-4-6": { inputPer1M: 15.0, outputPer1M: 75.0, cacheReadPer1M: 1.5 },
  "claude-sonnet-4-6": { inputPer1M: 3.0, outputPer1M: 15.0, cacheReadPer1M: 0.3 },
  "claude-haiku-4-5": { inputPer1M: 0.8, outputPer1M: 4.0, cacheReadPer1M: 0.08 },
  "gpt-5.4": { inputPer1M: 2.5, outputPer1M: 15.0, cacheReadPer1M: 0.25 },
  "gpt-5.4-mini": { inputPer1M: 0.4, outputPer1M: 1.6, cacheReadPer1M: 0.04 },
  "o3": { inputPer1M: 2.0, outputPer1M: 8.0, cacheReadPer1M: 0.5 },
  "gemini-2.5-pro": { inputPer1M: 1.25, outputPer1M: 10.0, cacheReadPer1M: 0.31 },
  "gemini-2.5-flash": { inputPer1M: 0.15, outputPer1M: 0.6, cacheReadPer1M: 0.04 },
};

const ZERO_COST_MODELS = new Set(["mock", "deterministic", "human", "dry-run", "offline", ""]);

export function getModelPricing(model: string): ModelPricing {
  const norm = model.trim().toLowerCase();
  if (ZERO_COST_MODELS.has(norm) || norm.startsWith("ollama/") || norm.startsWith("local/") || norm.startsWith("vllm/")) {
    return { inputPer1M: 0, outputPer1M: 0, cacheReadPer1M: 0 };
  }
  const stripped = norm.includes("/") ? norm.slice(norm.indexOf("/") + 1) : norm;
  if (MODEL_PRICING_PER_1M[stripped]) return MODEL_PRICING_PER_1M[stripped];
  if (MODEL_PRICING_PER_1M[norm]) return MODEL_PRICING_PER_1M[norm];
  for (const [key, pricing] of Object.entries(MODEL_PRICING_PER_1M)) {
    if (stripped.includes(key) || norm.includes(key)) return pricing;
  }
  if (norm.includes("opus")) return MODEL_PRICING_PER_1M["claude-opus-4-6"];
  if (norm.includes("sonnet")) return MODEL_PRICING_PER_1M["claude-sonnet-4-6"];
  if (norm.includes("haiku")) return MODEL_PRICING_PER_1M["claude-haiku-4-5"];
  if (norm.includes("gpt-5")) return MODEL_PRICING_PER_1M["gpt-5.4"];
  if (norm.includes("gemini-2.5-flash")) return MODEL_PRICING_PER_1M["gemini-2.5-flash"];
  if (norm.includes("gemini") || norm.includes("antigravity")) return MODEL_PRICING_PER_1M["gemini-2.5-pro"];
  // Conservative default balanced-tier rate
  return { inputPer1M: 3.0, outputPer1M: 15.0, cacheReadPer1M: 0.3 };
}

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
      return {
        text,
        usage: normalizeUsage(model, {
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
  estInputTokens: number;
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

function resolveRoleModel(project: LoadedProject, role: string): string {
  const policy = project.config.model_policy?.roles?.[role];
  const tier = policy?.tier ?? project.config.model_policy?.default_tier ?? "balanced";
  const primaryRuntime = project.runtimeAdapters[0];
  const resolved = primaryRuntime?.model_tiers?.[tier];
  return resolved?.models ? resolved.models[0] : resolved?.model ?? "claude-sonnet-4-6";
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
    tier === "amendment" ? amendmentMax : tier === "partial_rerun" ? partialRerunMax : fullRerunMax;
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
    const model = resolveRoleModel(project, s.role);
    const estInputTokens = Math.round(basePromptTokens * s.inMul);
    const estOutputTokens = s.outTok;
    const estCostUsd = calculateCostUsd(model, { inputTokens: estInputTokens, outputTokens: estOutputTokens });
    return { stage: s.stage, role: s.role, model, estInputTokens, estOutputTokens, estCostUsd };
  });

  const fullRunTokens = stages.reduce((acc, s) => acc + s.estInputTokens + s.estOutputTokens, 0);
  const fullRunCostUsd =
    Math.round(stages.reduce((acc, s) => acc + s.estCostUsd, 0) * 10_000) / 10_000;

  // Tier 1 Amendment estimate (1 sliced task + 1 targeted review using REQ-* Spec Slicer)
  const implModel = resolveRoleModel(project, "implementer");
  const amendInput = Math.round(basePromptTokens * 0.65);
  const amendOutput = 2200;
  const amendmentTokens = amendInput + amendOutput;
  const amendmentCostUsd =
    Math.round(calculateCostUsd(implModel, { inputTokens: amendInput, outputTokens: amendOutput }) * 10_000) / 10_000;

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

function resolveDriverModel(
  project: LoadedProject,
  role: string,
  driverId: string,
  presetOverride?: FactoryPresetId,
): string {
  if (driverId === "mock" || driverId === "in-session") return driverId;
  if (driverId === "openhands") {
    const envModel = process.env.SDD_OPENHANDS_MODEL?.trim() || process.env.LLM_MODEL?.trim();
    if (envModel) return envModel;
  }
  if (driverId === "antigravity-cli") {
    const envModel = process.env.SDD_ANTIGRAVITY_MODEL?.trim();
    if (envModel) return envModel;
  }
  const presetSpec = getFactoryPreset(presetOverride ?? project.config.factory?.preset);
  const policy = project.config.model_policy?.roles?.[role];
  const tier =
    presetSpec?.roles?.[role]?.tier ??
    policy?.tier ??
    presetSpec?.defaultTier ??
    project.config.model_policy?.default_tier ??
    "balanced";
  const preferredRuntimeId =
    driverId === "codex-cli"
      ? "codex"
      : driverId === "antigravity-cli"
        ? "antigravity"
        : "claude-code";
  const matchedRuntime = project.runtimeAdapters.find((r) => r.id === preferredRuntimeId);
  const runtime =
    matchedRuntime ?? (driverId === "antigravity-cli" ? undefined : project.runtimeAdapters[0]);
  const resolved = runtime?.model_tiers?.[tier];
  if (resolved?.models && resolved.models.length > 0) return resolved.models[0];
  if (resolved?.model) return resolved.model;
  if (driverId === "antigravity-cli") return tier === "fast" ? "gemini-2.5-flash" : "gemini-2.5-pro";
  return driverId === "codex-cli" ? "gpt-5.4" : "claude-sonnet-4-6";
}

/**
 * Estimates remaining LLM tokens & USD spend BEFORE executing a Factory command,
 * counting only stages and vertical-slice tasks not yet completed.
 */
export function estimateRemainingRunCost(
  project: LoadedProject,
  driverId: string,
  presetOverride?: FactoryPresetId,
): CommandCostEstimate {
  const isPaidLlm =
    driverId === "claude-cli" ||
    driverId === "codex-cli" ||
    driverId === "antigravity-cli" ||
    driverId === "openhands";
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
  const pushStep = (stage: string, role: string, inMul: number, outTok: number) => {
    const model = resolveDriverModel(project, role, driverId, presetOverride);
    const estInputTokens = isPaidLlm ? Math.round(basePromptTokens * inMul) : 0;
    const estOutputTokens = isPaidLlm ? outTok : 0;
    const estCostUsd = isPaidLlm
      ? calculateCostUsd(model, { inputTokens: estInputTokens, outputTokens: estOutputTokens })
      : 0;
    steps.push({ stage, role, model, estInputTokens, estOutputTokens, estCostUsd });
  };

  if (stageIdx <= STAGE_ORDER.indexOf("discovery") && project.context.checks?.explainer?.status !== "pass") {
    pushStep("Stage 0b Discovery", "explainer", 1.4, 1600);
  }
  if (stageIdx <= STAGE_ORDER.indexOf("requirements") && project.context.checks?.interviewer?.status !== "pass") {
    pushStep("Stage 1 Requirements", "interviewer", 1.5, 1800);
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
    pushStep(`Stage 4 Implementation (${plannedTaskCount} task(s))`, "implementer", sliceFactor, 2200 * plannedTaskCount);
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
  const totalTokens = totalInputTokens + totalOutputTokens;
  const estimatedCostUsd =
    Math.round(steps.reduce((s, x) => s + x.estCostUsd, 0) * 10_000) / 10_000;

  const tb = project.config.governance.token_budget ?? {};
  const tier = project.context.initiative.change_tier ?? "initial";
  const budgetLimitTokens =
    tier === "amendment"
      ? (tb.amendment_max ?? 10_000)
      : tier === "partial_rerun"
        ? (tb.partial_rerun_max ?? 40_000)
        : (tb.full_rerun_max ?? 270_000);

  return {
    driver: driverId,
    isPaidLlm,
    currentStage,
    remainingTasks,
    steps,
    totalInputTokens,
    totalOutputTokens,
    totalTokens,
    estimatedCostUsd,
    budgetLimitTokens,
    withinBudget: totalTokens <= budgetLimitTokens,
  };
}

export function formatCostEstimateSummary(est: CommandCostEstimate, projectId: string): string {
  const fmtUsd = (n: number) => (n === 0 ? "$0.00" : `$${n.toFixed(4)}`);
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
      const tok = (s.estInputTokens + s.estOutputTokens).toLocaleString("en-US");
      lines.push(`  - ${s.stage.padEnd(34)} | ${s.role.padEnd(18)} | ${s.model.padEnd(18)} | ~${tok.padStart(7)} tok | ${fmtUsd(s.estCostUsd)}`);
    }
  }
  const budgetStatus = est.withinBudget ? "WITHIN BUDGET" : "EXCEEDS TIER BUDGET";
  lines.push(
    `Estimated Total : ~${est.totalTokens.toLocaleString("en-US")} tokens (in=${est.totalInputTokens.toLocaleString("en-US")}, out=${est.totalOutputTokens.toLocaleString("en-US")}) | ~${fmtUsd(est.estimatedCostUsd)}`,
    `Token Budget    : ${est.budgetLimitTokens.toLocaleString("en-US")} max [${budgetStatus}]`,
  );
  return lines.join("\n");
}
