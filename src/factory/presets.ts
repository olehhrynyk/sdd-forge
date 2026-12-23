import type { FactoryPresetId, SddConfig } from "../types.ts";

export interface FactoryPresetSpec {
  id: FactoryPresetId;
  label: string;
  description: string;
  maxWallMinutes: number;
  perWorkerTimeoutMs: number;
  defaultTier: string;
  defaultEffort: string;
  roles: Record<string, { tier: string; effort: string }>;
}

/**
 * Built-in execution presets balancing speed/cost (demo) vs maximum depth (prod).
 * Both presets enforce 100% identical deterministic gatekeepers, SQL/ODPS/ODCS checks, and zero-PII guardrails.
 */
export const FACTORY_PRESETS: Record<FactoryPresetId, FactoryPresetSpec> = {
  demo: {
    id: "demo",
    label: "Demo (Fast & Cost-Optimized)",
    description: "Balanced models (Sonnet / GPT-6.2 Sol) with low reasoning effort and 10-minute worker timeout for fast live demos.",
    maxWallMinutes: 60,
    perWorkerTimeoutMs: 600_000,
    defaultTier: "balanced",
    defaultEffort: "low",
    roles: {
      explainer: { tier: "balanced", effort: "low" },
      interviewer: { tier: "balanced", effort: "low" },
      answerer: { tier: "balanced", effort: "low" },
      spec_author: { tier: "balanced", effort: "low" },
      planner: { tier: "balanced", effort: "low" },
      implementer: { tier: "balanced", effort: "low" },
      stage_reviewer: { tier: "balanced", effort: "low" },
      reviewer_standards: { tier: "balanced", effort: "low" },
      reviewer_spec: { tier: "balanced", effort: "low" },
      adversarial_critic: { tier: "balanced", effort: "low" },
      verifier: { tier: "balanced", effort: "low" },
    },
  },
  prod: {
    id: "prod",
    label: "Production (Recommended Rigor)",
    description: "Reasoning-tier models (Opus / GPT-6.2 Sol) with high reasoning effort and 15-minute worker timeout for production delivery.",
    maxWallMinutes: 120,
    perWorkerTimeoutMs: 900_000,
    defaultTier: "balanced",
    defaultEffort: "medium",
    roles: {
      explainer: { tier: "balanced", effort: "medium" },
      interviewer: { tier: "reasoning", effort: "high" },
      answerer: { tier: "reasoning", effort: "high" },
      spec_author: { tier: "reasoning", effort: "high" },
      planner: { tier: "reasoning", effort: "high" },
      implementer: { tier: "balanced", effort: "medium" },
      stage_reviewer: { tier: "reasoning", effort: "high" },
      reviewer_standards: { tier: "balanced", effort: "high" },
      reviewer_spec: { tier: "reasoning", effort: "high" },
      adversarial_critic: { tier: "reasoning", effort: "high" },
      verifier: { tier: "balanced", effort: "medium" },
    },
  },
};

export function getFactoryPreset(preset?: FactoryPresetId): FactoryPresetSpec | null {
  if (!preset) return null;
  return FACTORY_PRESETS[preset] ?? null;
}

/**
 * How long one agent and a whole run may work. What is asked for this run wins, then `--preset`, the project's own value
 * and its preset.
 */
export function timeLimits(
  factory: SddConfig["factory"],
  run: { agentMs?: number; runMs?: number; preset?: FactoryPresetId } = {},
): { agentMs: number; runMs: number } {
  const asked = getFactoryPreset(run.preset);
  const preset = getFactoryPreset(factory?.preset) ?? FACTORY_PRESETS.demo;
  const own = factory?.budgets;
  return {
    agentMs: run.agentMs ?? asked?.perWorkerTimeoutMs ?? own?.per_worker_timeout_ms ?? preset.perWorkerTimeoutMs,
    runMs: run.runMs ?? (asked?.maxWallMinutes ?? own?.max_wall_minutes ?? preset.maxWallMinutes) * 60_000,
  };
}

/** `onboard` used to write 10 minutes for an agent and 60 for a run into every project, also where the preset gives more. */
export function shorterThanPreset(factory: SddConfig["factory"]): string[] {
  const preset = getFactoryPreset(factory?.preset);
  if (!preset) return [];
  const [now, withPreset] = [timeLimits(factory), timeLimits({ preset: preset.id })];
  const say = (what: string, ms: number, presetMs: number, setting: string) => {
    const minutes = (value: number) => Number((value / 60_000).toFixed(1));
    return ms < presetMs
      ? [`${what} is stopped after ${minutes(ms)} min, as factory.budgets.${setting} says. The preset ${preset.id} gives it ${minutes(presetMs)}: remove that line from .sdd/config.yaml if you did not choose it.`]
      : [];
  };
  return [...say("An agent", now.agentMs, withPreset.agentMs, "per_worker_timeout_ms"), ...say("A run", now.runMs, withPreset.runMs, "max_wall_minutes")];
}
