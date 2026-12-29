/** The answers of `status`, `inventory`, `lineage` and `switchover` as text. Names, counts and moments, never a value of the data. */
import type { Coverage, CoverageState } from "./inventory.ts";
import type { Lineage } from "./lineage.ts";
import { printable } from "./names.ts";
import { count, TITLE } from "./report.ts";
import type { RunStatus } from "./status.ts";
import type { SwitchoverPlan } from "./switchover.ts";

const text = (lines: string[]): string => lines.map(printable).join("\n");
const section = (title: string, items: string[]): string[] => (items.length > 0 ? ["", `## ${title}`, "", ...items] : []);

export type Impact = Map<string, string[]>;

export function renderStatus(status: RunStatus, impact: Impact = new Map()): string {
  return text([
    ...status.groups.flatMap((g) => [
      `- Group ${g.name}: ${g.state}`,
      ...g.because.map((b) => `    - ${b}`),
      ...g.tables.flatMap((t) => [
        `  - ${t.table} -> ${t.to}: ${t.state}${t.run ? `, compared in the run ${t.run} (${t.comparedAt}${t.cutOff ? `, data as of ${t.cutOff}` : ""})` : ""}`,
        ...t.because.map((b) => `    - ${b}`),
        ...(t.state !== "matched" && impact.get(t.table)?.length ? [`    - This also concerns: ${impact.get(t.table)!.join(", ")}.`] : []),
      ]),
    ]),
    ...section("Notes", status.notes.map((n) => `- ${n}`)),
  ]);
}

const ORDER: CoverageState[] = ["different", "not-compared", "outdated", "matched", "out-of-scope"];

export function renderCoverage(coverage: Coverage): string {
  const of = (state: CoverageState) => coverage.objects.filter((o) => o.state === state);
  const line = (o: Coverage["objects"][number]) => `- ${o.object} (${o.kind}): ${o.because}${o.approvedBy ? ` (${o.approvedBy})` : ""}`;
  const byHand = of("matched").filter((o) => o.handChecked);
  return text([
    `${count(coverage.objects.length, "object")} of the source: ${ORDER.map((s) => `${of(s).length} ${s}`).join(", ")}.`,
    ...section("Different", of("different").map(line)),
    ...section("Not compared", of("not-compared").map(line)),
    ...section("Outdated", of("outdated").map(line)),
    ...section("Checked by hand, not tested", byHand.map(line)),
    ...section("Matched", of("matched").filter((o) => !o.handChecked).map((o) => `- ${o.object} (${o.kind})${o.run ? `: run ${o.run}, ${o.comparedAt}` : ""}`)),
    ...section("Left out on purpose", of("out-of-scope").map(line)),
    ...section("Notes", coverage.notes.map((n) => `- ${n}`)),
  ]);
}

export function renderLineage(lineage: Lineage): string {
  const from = (["database", "tool", "ai", "person"] as const).map((p) => `${lineage.edges.filter((e) => e.provenance === p).length} ${p}`).join(", ");
  return text([
    `${count(lineage.edges.length, "edge")}, by where they come from: ${from}.`,
    ...section("Holes", lineage.holes.map((h) => `- ${h.object}: ${h.because}`)),
    ...section("Not in the mapping", lineage.unlistedObjects.map((o) => `- ${o.name}${o.kind ? ` (${o.kind})` : ""}`)),
    ...section("Tables that belong together", lineage.suggestedGroups.map((g) => `- ${g.join(", ")}`)),
    ...section("Order", lineage.migrationOrder.length > 0 ? [lineage.migrationOrder.join(", ")] : []),
    ...section("Cycles", lineage.cycles.map((c) => `- ${c.join(", ")}`)),
    ...section("Notes", lineage.notes.map((n) => `- ${n}`)),
  ]);
}

const MARK = { ready: "ready", "not-ready": "NOT READY", person: "for a person" } as const;

export const renderSwitchover = (plan: SwitchoverPlan): string =>
  text([
    "# The final switch",
    "",
    plan.ready ? "Nothing is missing. A person can decide." : `Not ready: ${plan.steps.filter((s) => s.state === "not-ready").map((s) => `step ${s.step}`).join(", ")}.`,
    "",
    ...plan.steps.flatMap((s) => [`${s.step}. ${s.title}: ${MARK[s.state]}`, ...s.details.map((d) => `   - ${d}`)]),
    ...section("Advice", plan.advice.map((a) => `- ${a}`)),
  ]);

export const title = (state: Coverage["state"]): string => TITLE[state];
