import { type CheckedEstimate, readAccuracy } from "./accuracy.ts";
import type { PlanLimit } from "../factory/types.ts";
import { type CallKind, readPlan, readSpend, type SpendRow, type SpendSource, sumUsd } from "./ledger.ts";
import { readLimit } from "./limit.ts";
import { readSessions } from "./sessions.ts";

/** What the first attempt took, and what came after it. `percent` is the share of the cost. */
export type KindSplit = Array<{ kind: CallKind; usd: number; calls: number; percent: number }>;

export interface SpendSummary {
  days: number;
  /** Everything that agents were started for, without sessions. */
  totalUsd: number;
  calls: number;
  /** Share of the cost that is measured, in percent. The rest was calculated from what a stopped call left behind, or guessed. */
  measuredPercent: number;
  bySource: Array<{ source: SpendSource; usd: number; calls: number }>;
  byKind: KindSplit;
  byModel: Array<{ model: string; usd: number; calls: number }>;
  work: Array<{ source: SpendSource; project: string; initiative: string; usd: number; calls: number; byKind: KindSplit; lastAt: string; limitUsd?: number }>;
  accuracy: { checked: CheckedEstimate[]; finished: number; inside: number; correction: number };
  /** Sessions of people with their agents, from the logs of the tools. */
  sessions?: { usd: number; tokens: number; requests: number; byTool: Array<{ tool: string; usd: number; requests: number }> };
  /** How much of the person's subscriptions is used. */
  plans?: PlanLimit[];
}

function grouped<K extends string>(rows: SpendRow[], key: (row: SpendRow) => K): Array<[K, SpendRow[]]> {
  const groups = new Map<K, SpendRow[]>();
  for (const row of rows) groups.set(key(row), [...(groups.get(key(row)) ?? []), row]);
  return [...groups].sort(([, a], [, b]) => sumUsd(b) - sumUsd(a));
}

const percentOf = (part: number, total: number) => (total > 0 ? Math.round((part / total) * 100) : 0);

function splitByKind(rows: SpendRow[]): KindSplit {
  return (["first", "review", "repair", "repeat-review"] as const).map((kind) => {
    const some = rows.filter((r) => r.kind === kind);
    return { kind, usd: sumUsd(some), calls: some.length, percent: percentOf(sumUsd(some), sumUsd(rows)) };
  });
}

export function summarizeSpend(rootDir: string, options: { days?: number; sessions?: boolean; sessionsMaxAgeMs?: number; now?: number } = {}): SpendSummary {
  const days = options.days && options.days > 0 ? options.days : 30;
  const since = new Date((options.now ?? Date.now()) - days * 86_400_000);
  const rows = readSpend(rootDir).filter((r) => r.at >= since.toISOString());
  const totalUsd = sumUsd(rows);
  const accuracy = readAccuracy(rootDir);
  const summary: SpendSummary = {
    days,
    totalUsd,
    calls: rows.length,
    measuredPercent: percentOf(sumUsd(rows.filter((r) => r.basis === "reported" || r.basis === "calculated")), totalUsd),
    bySource: grouped(rows, (r) => r.source).map(([source, some]) => ({ source, usd: sumUsd(some), calls: some.length })),
    byKind: splitByKind(rows),
    byModel: grouped(rows, (r) => r.model).map(([model, some]) => ({ model, usd: sumUsd(some), calls: some.length })),
    work: grouped(rows, (r) => `${r.source}|${r.project}|${r.initiative}`).map(([, some]) => {
      const { source, project, initiative } = some[0];
      return {
        source,
        project,
        initiative,
        usd: sumUsd(some),
        calls: some.length,
        byKind: splitByKind(some),
        lastAt: some.map((r) => r.at).sort().at(-1)!,
        ...(readLimit(rootDir, project, initiative) ? { limitUsd: readLimit(rootDir, project, initiative)!.usd } : {}),
      };
    }),
    accuracy: { ...accuracy, checked: accuracy.checked.slice(-10) },
  };
  if (options.sessions !== false) {
    const { requests: found, plan } = readSessions(rootDir, since, { maxAgeMs: options.sessionsMaxAgeMs });
    const sum = (some: typeof found, key: "usd" | "tokens") => some.reduce((total, r) => total + r[key], 0);
    summary.sessions = {
      usd: Math.round(sum(found, "usd") * 100) / 100,
      tokens: sum(found, "tokens"),
      requests: found.length,
      byTool: [...new Set(found.map((r) => r.tool))].map((tool) => {
        const some = found.filter((r) => r.tool === tool);
        return { tool, usd: Math.round(sum(some, "usd") * 100) / 100, requests: some.length };
      }),
    };
    // A window that is over says nothing about the current one
    const current = (p: PlanLimit) => ({ ...p, windows: p.windows.filter((w) => Date.parse(w.resetsAt) > (options.now ?? Date.now())) });
    summary.plans = [readPlan(rootDir), plan].flatMap((p) => (p ? [current(p)] : [])).filter((p) => p.windows.length > 0);
  }
  return summary;
}
