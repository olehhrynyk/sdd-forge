import { type SpendSummary, summarizeSpend } from "./summary.ts";

const usd = (n: number) => `$${n.toFixed(2)}`;
const KIND: Record<string, string> = { first: "first attempts", review: "first reviews", repair: "repairs", "repeat-review": "repeat reviews" };

function table(rows: string[][], numbersFrom: number): string[] {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => `  ${r.map((cell, i) => (i >= numbersFrom ? cell.padStart(widths[i]) : cell.padEnd(widths[i]))).join("  ")}`.trimEnd());
}

export function formatSpend(s: SpendSummary): string {
  const lines = [`Agent spend in this repository, last ${s.days} days, at list prices`, ""];
  if (s.calls === 0) lines.push("  No agent calls recorded yet.");
  else {
    lines.push(
      ...table([...s.bySource.map((b) => [b.source, usd(b.usd), `${b.calls} calls`]), ["total", usd(s.totalUsd), `${s.calls} calls`]], 1),
      "",
      `  Where it goes  ${s.byKind.map((k) => `${KIND[k.kind]} ${k.percent}%`).join(", ")}`,
      ...(s.measuredPercent < 100 ? [`  Measured       ${s.measuredPercent}% of it. The rest are calls that were stopped or said nothing about their usage`] : []),
      "",
      "Most expensive work: calls, and their share of its cost",
      ...table(
        [
          ["", "Work", "Cost", "Limit", "Calls", ...s.byKind.map((k) => KIND[k.kind])],
          ...s.work.slice(0, 8).map((w) => [w.source, w.initiative, usd(w.usd), w.limitUsd ? usd(w.limitUsd) : "-", `${w.calls}`, ...w.byKind.map((k) => (k.calls > 0 ? `${k.calls} (${k.percent}%)` : "-"))]),
        ],
        2,
      ),
    );
  }
  if (s.sessions) {
    lines.push("", "Your own sessions with agents, from the logs of the tools", ...(s.sessions.requests === 0 ? ["  None found."] : table(s.sessions.byTool.map((t) => [t.tool, usd(t.usd), `${t.requests} requests`]), 1)));
  }
  if (s.plans?.length) {
    const window = (minutes: number) => (minutes >= 1440 ? `${Math.round(minutes / 1440)}-day` : `${Math.round(minutes / 60)}-hour`);
    lines.push("", "Your plans", ...s.plans.map((p) => `  ${p.tool.padEnd(11)}  ${p.windows.map((w) => `${Math.round(w.usedPercent)}% of the ${window(w.minutes)} limit used`).join(", ")} (as of ${p.at.slice(0, 16).replace("T", " ")} UTC)`));
  }
  const { accuracy } = s;
  lines.push("", "Were the estimates right?");
  if (accuracy.finished === 0) lines.push("  No finished initiative with an estimate yet.");
  else {
    lines.push(
      `  ${accuracy.inside} of ${accuracy.finished} finished initiatives stayed within the limit the estimate suggested.${accuracy.correction !== 1 ? ` New estimates are multiplied by ${accuracy.correction.toFixed(2)}.` : ""}`,
      ...table([["Work", "Likely", "Limit", "Real"], ...accuracy.checked.map((c) => [c.initiative, usd(c.likelyUsd), usd(c.limitUsd), usd(c.realUsd)])], 1),
    );
  }
  return lines.join("\n");
}

/** `sdd cost` */
export function runCostCommand(rootDir: string, options: { json?: boolean; days?: number; sessions?: boolean }): void {
  const summary = summarizeSpend(rootDir, options);
  console.log(options.json ? JSON.stringify(summary, null, 2) : formatSpend(summary));
}
