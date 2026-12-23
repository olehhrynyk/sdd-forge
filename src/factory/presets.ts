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

/** How long one agent may work: `--timeout`, `--preset`, the project's own value, then its preset. */
export function agentTimeoutMs(factory: SddConfig["factory"], run: { timeoutMs?: number; preset?: FactoryPresetId } = {}): number {
  return (
    run.timeoutMs ??
    getFactoryPreset(run.preset)?.perWorkerTimeoutMs ??
    factory?.budgets?.per_worker_timeout_ms ??
    getFactoryPreset(factory?.preset)?.perWorkerTimeoutMs ??
    FACTORY_PRESETS.demo.perWorkerTimeoutMs
  );
}
