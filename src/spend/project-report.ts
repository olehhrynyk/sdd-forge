import { normalizeUsage, sumTokenUsages, withProjectPricing } from "./usage.ts";
import type { TokenUsage } from "../factory/types.ts";
import type { LoadedProject } from "../types.ts";
import { estimateRemainingCost } from "./estimate.ts";
import { isMeasured, starterHistory } from "./ledger.ts";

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
  estCacheReadTokens: number;
  estOutputTokens: number;
  estCostUsd: number;
}

export interface ProjectCostReport {
  mode: "live" | "offline-deterministic";
  actual: TokenUsage;
  byRole: RoleSpendRow[];
  /** For information. What stops a run is a limit in dollars, see `src/spend/limit.ts`. */
  budget: {
    tier: string;
    tierMaxTokens: number;
    amendmentMax: number;
    partialRerunMax: number;
    fullRerunMax: number;
    utilizationPercent: number;
  };
  /** What a full run and a one-task change of a project like this usually cost. */
  referenceLiveEstimate: {
    fullRunTokens: number;
    fullRunCostUsd: number;
    amendmentTokens: number;
    amendmentCostUsd: number;
    stages: StageCostEstimate[];
  };
}

const NOT_AGENTS = new Set(["human_gate", "autonomous_gate", "human_qa", "orchestrator"]);

/**
 * For reports that are committed: only looks at the project itself and at the history that ships with the framework, so
 * it comes out the same on every machine.
 */
function referenceEstimate(project: LoadedProject, tier: string, tasks: LoadedProject["context"]["tasks"], stage: string) {
  const context = {
    ...project.context,
    initiative: { ...project.context.initiative, id: "reference", change_tier: tier },
    stage: { current: stage, status: "in_progress" },
    checks: {},
    phase_reviews: {},
    issues: [],
    decisions: [],
    tasks: (tasks ?? []).map((t) => ({ ...t, status: "ready" })),
  } as unknown as LoadedProject["context"];
  const shipped = new Set(starterHistory().map((r) => r.id));
  const driver = project.config.factory?.driver;
  const estimate = estimateRemainingCost({ ...project, context }, driver && driver !== "mock" && driver !== "in-session" ? driver : "claude-cli", {
    ignoreEnv: true,
    ignoreHistory: (row) => !shipped.has(row.id),
    ignoreAccuracy: true,
  });
  const measured = starterHistory().filter((r) => isMeasured(r) && r.source !== "evolve");
  const stages = estimate.steps.map((s): StageCostEstimate => {
    const alike = measured.filter((r) => r.driver === s.driver);
    const rows = alike.length > 0 ? alike : measured;
    const tokens = (column: "input" | "cache_write" | "cache_read" | "output") => Math.round((rows.reduce((sum, r) => sum + r[column], 0) / rows.length) * s.calls);
    return {
      stage: s.repair ? `${s.label} (repairs)` : s.label,
      role: s.role,
      model: s.model,
      estInputTokens: tokens("input") + tokens("cache_write"),
      estCacheReadTokens: tokens("cache_read"),
      estOutputTokens: tokens("output"),
      estCostUsd: s.usd,
    };
  });
  return { usd: estimate.likelyUsd, tokens: stages.reduce((sum, s) => sum + s.estInputTokens + s.estCacheReadTokens + s.estOutputTokens, 0), stages };
}

/** What a project has cost by role, and what a project like it usually costs. */
export function buildProjectCostReport(
  project: LoadedProject,
  timelineEntries: Array<{ role: string; model: string; durationMs: number; usage?: TokenUsage }> = [],
): ProjectCostReport {
  return withProjectPricing(project, () => buildProjectCostReportInner(project, timelineEntries));
}

function buildProjectCostReportInner(
  project: LoadedProject,
  timelineEntries: Array<{ role: string; model: string; durationMs: number; usage?: TokenUsage }> = [],
): ProjectCostReport {
  const roles = new Map<string, RoleSpendRow>();
  const usages: TokenUsage[] = [];
  for (const entry of timelineEntries) {
    if (!entry.role || NOT_AGENTS.has(entry.role)) continue;
    const u = entry.usage ?? normalizeUsage("offline", { source: "offline" });
    usages.push(u);
    const key = `${entry.role}::${entry.model}`;
    const row = roles.get(key) ?? { role: entry.role, model: entry.model, calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, costUsd: 0, durationMs: 0 };
    row.calls += 1;
    row.inputTokens += u.inputTokens;
    row.outputTokens += u.outputTokens;
    row.cacheReadTokens += u.cacheReadTokens ?? 0;
    row.totalTokens += u.totalTokens;
    row.costUsd = Math.round((row.costUsd + u.costUsd) * 1_000_000) / 1_000_000;
    row.durationMs += entry.durationMs ?? 0;
    roles.set(key, row);
  }
  const actual = sumTokenUsages(usages);

  const limits = project.config.governance.token_budget ?? {};
  const amendmentMax = limits.amendment_max ?? 10_000;
  const partialRerunMax = limits.partial_rerun_max ?? 40_000;
  const fullRerunMax = limits.full_rerun_max ?? 270_000;
  const tier = project.context.initiative.change_tier ?? "initial";
  const tierMaxTokens = tier === "amendment" || tier === "fix" ? amendmentMax : tier === "partial_rerun" ? partialRerunMax : fullRerunMax;

  const full = referenceEstimate(project, "initial", project.context.tasks, "discovery");
  const oneTask = [{ id: "T-01", title: "One task", slice_type: "vertical_slice", status: "ready", blocked_by: [] }] as unknown as LoadedProject["context"]["tasks"];
  const amendment = referenceEstimate(project, "fix", oneTask, "implementation");
  return {
    mode: actual.totalTokens > 0 ? "live" : "offline-deterministic",
    actual,
    byRole: [...roles.values()],
    budget: {
      tier,
      tierMaxTokens,
      amendmentMax,
      partialRerunMax,
      fullRerunMax,
      utilizationPercent: tierMaxTokens > 0 ? Math.round((actual.totalTokens / tierMaxTokens) * 1000) / 10 : 0,
    },
    referenceLiveEstimate: {
      fullRunTokens: full.tokens,
      fullRunCostUsd: full.usd,
      amendmentTokens: amendment.tokens,
      amendmentCostUsd: amendment.usd,
      stages: full.stages,
    },
  };
}
