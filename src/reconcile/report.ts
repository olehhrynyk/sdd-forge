/**
 * What a comparison found. The report has names, counts and kinds of differences, never a value of the data,
 * so an agent can read it. The values are in a file of their own.
 */
import type { Sample } from "./rows.ts";
import { printable } from "./names.ts";

/** `outdated`: it matched, and was loaded again or its mapping changed since. */
export type State = "matched" | "outdated" | "different" | "not-compared";
export const STATES: State[] = ["different", "not-compared", "outdated", "matched"];

export interface CheckLine {
  check: string;
  state: State;
  detail: string;
}

export interface TableReport {
  table: string;
  to: string;
  depth: string;
  state: State;
  checks: CheckLine[];
}

export interface Difference {
  /** D1, D2, ... in this report. The values are under the same id in the other file. */
  id: string;
  group: string;
  object: string;
  column?: string;
  /** For the cells of a column, this is what `expected.change` in the mapping takes. */
  kind: string;
  what: string;
  rows?: number;
}

export interface ExpectedReport {
  table: string;
  id: string;
  rows: number;
  of: number;
  atMost?: string;
  because: string;
  approvedBy?: string;
}

export interface Report {
  state: State;
  mapping: { file: string; sha: string };
  comparedAt: string;
  cutOff?: string;
  groups: Array<{ name: string; state: State; tables: TableReport[]; checks: CheckLine[] }>;
  differences: Difference[];
  notCompared: Array<{ object: string; because: string }>;
  outOfScope: Array<{ object: string; because: string; approvedBy: string }>;
  expected: ExpectedReport[];
  notes: string[];
}

export interface Details {
  about: string;
  mapping: string;
  comparedAt: string;
  /** The ids of the differences of each group, also of those without any. */
  groups: Record<string, string[]>;
  differences: Record<string, Sample[]>;
}

export const EXIT_CODE: Record<State, number> = { matched: 0, different: 1, "not-compared": 2, outdated: 2 };

export const worst = (states: State[]): State => STATES.find((s) => states.includes(s)) ?? "matched";

export const count = (n: number, what: string): string => `${n.toLocaleString("en-US")} ${what}${n === 1 ? "" : "s"}`;

export const TITLE: Record<State, string> = {
  matched: "MATCHED: everything was compared, and nothing is different without an approval.",
  different: "DIFFERENT: there are differences without a decision.",
  outdated: "OUTDATED: everything matched once, but data was loaded or the mapping changed since, or an approval is open again.",
  "not-compared": "NOT COMPLETE: no difference without a decision was found, but not everything was compared.",
};

export function renderReport(report: Report): string {
  const lines: string[] = [];
  const section = (title: string, items: string[]) => {
    if (items.length > 0) lines.push("", `## ${title}`, "", ...items);
  };
  const tables = report.groups.flatMap((g) => g.tables);
  lines.push("# Reconciliation", "", TITLE[report.state], "");
  lines.push(`- Tables: ${tables.filter((t) => t.state === "matched").length} of ${tables.length} matched`);
  lines.push(`- Compared: ${report.comparedAt}${report.cutOff ? `, data as of ${report.cutOff}` : ""}`);
  lines.push(`- Mapping: ${report.mapping.file} (${report.mapping.sha})`);

  section(
    "Differences",
    report.differences.map((d) => `- **${d.id}** ${d.object}${d.column ? `.${d.column}` : ""}: ${d.what} [${d.kind}]`),
  );
  section("Not compared", report.notCompared.map((n) => `- ${n.object}: ${n.because}`));
  section(
    "Tables",
    report.groups.flatMap((g) => [
      `- Group ${g.name}: ${g.state}`,
      ...g.tables.flatMap((t) => [`  - ${t.table} -> ${t.to}: ${t.state} (depth: ${t.depth})`, ...t.checks.map((c) => `    - ${c.check}: ${c.state}. ${c.detail}`)]),
      ...g.checks.map((c) => `  - ${c.check}: ${c.state}. ${c.detail}`),
    ]),
  );
  section(
    "Expected differences",
    report.expected.map((e) => `- ${e.table}, ${e.id}: ${count(e.rows, "row")} of ${e.of.toLocaleString("en-US")}${e.atMost ? `, at most ${e.atMost}` : ""}. ${e.because} (${e.approvedBy ?? "not approved"})`),
  );
  section("Left out on purpose", report.outOfScope.map((o) => `- ${o.object}: ${o.because} (${o.approvedBy})`));
  section("Notes", report.notes.map((n) => `- ${n}`));
  return `${lines.map(printable).join("\n")}\n`;
}
