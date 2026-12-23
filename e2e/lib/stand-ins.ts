/** What stand-in agents do at the stages of a full initiative: the least that a real one has to deliver there. */
import fs from "node:fs";
import path from "node:path";
import type { SddContext, SddTask } from "../../src/types.ts";
import { discount } from "./feature.ts";

const SPEC = `# Discount on invoices

## Requirements

- **REQ-01** \`total(lines, discountPercent)\` takes the percentage off the sum of the positive lines; refund lines are subtracted in full.
- **REQ-02** Half a cent is rounded up.
- **REQ-03** A percentage below 0 or above 100 throws a \`RangeError\`.
- **REQ-04** \`total(lines)\` without a discount is unchanged.

## Assumptions

- Fractions of a percent are allowed.

## Public Testing Seams

- \`discounted(cents, percent)\` and \`total(lines, discountPercent)\`
`;

const task = (id: string, title: string, seam: string, files: string[], refs: string[], after: string[]): SddTask => ({
  id, title, seam, slice_type: "vertical_slice", status: "pending", blocked_by: after, output_paths: files, acceptance_criteria: ["Its tests pass"], spec_refs: refs,
});

/** The state file an agent is told to use. */
export const stateFile = (prompt: string) => /\S*\.sdd\/(?:initiatives\/[^/\s]+\/)?context\.yaml/.exec(prompt)![0];

function editState(prompt: string, change: (state: SddContext) => void): SddContext {
  const file = stateFile(prompt);
  const state = Bun.YAML.parse(fs.readFileSync(file, "utf8")) as SddContext;
  change(state);
  fs.writeFileSync(file, Bun.YAML.stringify(state, null, 2));
  return state;
}

/** Plays a planning role, or returns null when it is not one. */
export function playPlanningRole(role: string, prompt: string): string | null {
  if (role === "explainer") {
    const brief = fs.existsSync("inputs/requirements.md") ? fs.readFileSync("inputs/requirements.md", "utf8") : "";
    // A real agent would now make something up
    if (!brief.includes("discount on invoices")) throw new Error("inputs/requirements.md does not hold the requirements");
    editState(prompt, (s) => {
      s.discovery = { ...s.discovery, entities: [{ name: "Invoice", file: "src/invoice.ts" }], seams: [{ name: "total(lines)", file: "src/invoice.ts" }], risks: [], open_questions: [] };
    });
    return "Mapped the invoice code.";
  }
  if (role === "interviewer") {
    editState(prompt, (s) => {
      if (/open_questions/.test(prompt)) s.discovery!.open_questions = [{ id: "Q-01", topic: "scope", question: "Are fractions of a percent allowed?", status: "open" }];
    });
    return "One question is open.";
  }
  if (role === "answerer") {
    editState(prompt, (s) => {
      for (const q of s.discovery!.open_questions!) q.status = "resolved";
      s.decisions.push({ id: "D-01", topic: "scope", decision: "Fractions of a percent are allowed.", rationale: "The brief says so.", status: "confirmed", confirmed_by: "answerer" });
    });
    return "Answered from the brief.";
  }
  if (role === "spec_author") {
    const { artifacts } = editState(prompt, () => {});
    for (const [file, text] of [[artifacts!.spec_path!, SPEC], [artifacts!.design_path!, "# Design\n\nA pure function, called by `total`.\n"]]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
    return "Wrote the spec.";
  }
  if (role === "planner") {
    editState(prompt, (s) => {
      s.tasks = [
        task("T-01", "Discount rule", "discounted(cents, percent)", ["src/discount.ts", "tests/discount.test.ts"], ["REQ-02", "REQ-03"], []),
        task("T-02", "Discount on the total", "total(lines, discountPercent)", ["src/invoice.ts", "tests/invoice.test.ts"], ["REQ-01", "REQ-04"], ["T-01"]),
      ];
    });
    return "Two tasks, one after the other.";
  }
  return null;
}

/** The files one task of the plan above is about. A careless implementer forgets the limits of the percentage, in the tests too. */
export function filesOfTask(prompt: string, careless: boolean): Record<string, string> {
  const names = /T-02/.test(prompt.split("Context Pointers")[0]) ? ["src/invoice.ts", "tests/invoice.test.ts"] : ["src/discount.ts", "tests/discount.test.ts"];
  const forget = (code: string) => code.split("\n").filter((line) => !/RangeError/.test(line)).join("\n");
  return Object.fromEntries(names.map((name) => [name, careless ? forget(discount.good[name]) : discount.good[name]]));
}
