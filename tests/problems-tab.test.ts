import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { INCIDENTS_LEDGER_REL_PATH, recordIncident } from "../src/factory/incidents.ts";
import { renderProblemSummary, summarizeProblems } from "../src/factory/problem-summary.ts";
import type { Problem } from "../src/factory/problems.ts";
import { appendFactoryRunLog } from "../src/factory/reliability.ts";
import { recordTrustOutcome } from "../src/factory/trust-ledger.ts";
import { buildFactoryUiSnapshot, UI_CAPS, type UiProblems } from "../src/factory/ui-model.ts";
import { exportFactoryUiSnapshot } from "../src/factory/ui-server.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

const temp: string[] = [];
afterEach(() => {
  while (temp.length > 0) fs.rmSync(temp.pop()!, { recursive: true, force: true });
});
function starter(): string {
  temp.push(createTempStarterRepo("sdd-problems-tab-"));
  return temp.at(-1)!;
}
const ago = (days: number) => new Date(Date.now() - days * 24 * 60 * 60_000).toISOString();
const problem = (dir: string, days: number, runId: string, what: Problem, sample: string) =>
  recordIncident(dir, { timestamp: ago(days), runId, initiativeId: "orders-7", kind: "event", failureClass: "x", problem: what, sample });

test("has the summary, what each problem means and the latest records", () => {
  const dir = starter();
  for (let i = 0; i < 7; i++) problem(dir, i + 1, `factory-${i}`, { code: "tests-failed", stage: "implementation" }, `payroll.sql line ${i}, ann@example.org`);
  problem(dir, 40, "factory-old", { code: "tests-failed" }, "too old");
  const { problems } = buildFactoryUiSnapshot(dir);
  expect(problems).toHaveLength(1);
  const [{ summary, text, records, command }] = problems;
  expect(summary).toMatchObject({ days: 30, runs: 7, problems: [{ code: "tests-failed", about: "The project's own tests failed.", count: 7, before: 1 }] });
  expect(text).toBe(renderProblemSummary(summarizeProblems(dir, loadProject(dir))));
  expect(command).toContain("factory problems");
  expect(records!["tests-failed"]!.total).toBe(7);
  expect(records!["tests-failed"]!.latest).toHaveLength(UI_CAPS.maxRecordsPerProblem);
  expect(records!["tests-failed"]!.latest[0]).toEqual({ at: expect.any(String), runId: "factory-0", initiativeId: "orders-7", stage: "implementation", text: "payroll.sql line 0, [REDACTED_EMAIL]" });
  expect(text).not.toContain("payroll");
  // Otherwise the page would be drawn anew all the time
  expect(buildFactoryUiSnapshot(dir).problems).toEqual(problems);
});

test("an exported file leaves the texts of the records out", () => {
  const dir = starter();
  problem(dir, 1, "factory-1", { code: "tests-failed" }, "payroll.sql is wrong");
  const { snapshot } = exportFactoryUiSnapshot(dir, "snapshot.html");
  expect(snapshot.problems[0].summary!.problems).toHaveLength(1);
  expect(snapshot.problems[0]).not.toHaveProperty("records");
  const html = fs.readFileSync(path.join(dir, "snapshot.html"), "utf8");
  expect(html).toContain("renderProblemsPanel");
  expect(html).not.toContain("payroll.sql");
  expect(html).not.toContain('src="/modules/');
});

test("a project whose contracts or records cannot be read does not take the page down", () => {
  const dir = starter();
  fs.mkdirSync(path.join(dir, ".sdd/audit"), { recursive: true });
  fs.writeFileSync(path.join(dir, INCIDENTS_LEDGER_REL_PATH), "not json\n{}\n");
  fs.writeFileSync(path.join(dir, "odps.yaml"), "product: [\n");
  expect(buildFactoryUiSnapshot(dir).problems).toHaveLength(1);
});

// --- The panel --------------------------------------------------------------------------------

interface Node {
  tag: string;
  attrs: Record<string, any>;
  children: Array<Node | string>;
}
/** Runs the panel as the page does, with elements that are plain objects. */
function drawPanel(problems: Array<Partial<UiProblems>>) {
  const panel = { children: [] as Node[], appendChild: (n: Node) => panel.children.push(n) };
  const el = (tag: string, attrs: Node["attrs"], children: Node["children"] = []): Node => ({ tag, attrs: attrs ?? {}, children: children.filter((c) => c !== null && c !== undefined) });
  const selected: unknown[][] = [];
  const window: Record<string, any> = {};
  new Function("window", fs.readFileSync(path.join(REPO_ROOT, "assets/factory-ui/modules/problems.js"), "utf8"))(window);
  const helpers = { el, clear: () => (panel.children = []), copyCmdBox: (cmd: string) => el("code", { text: cmd }), selectProduct: (...args: unknown[]) => selected.push(args) };
  window.SddUiModules.renderProblemsPanel(panel, { problems }, helpers);
  const all = (nodes: Array<Node | string> = panel.children): Node[] => nodes.flatMap((n) => (typeof n === "string" ? [] : [n, ...all(n.children)]));
  const text = (nodes: Array<Node | string> = panel.children): string => nodes.map((n) => (typeof n === "string" ? n : `${n.attrs.text ?? ""} ${text(n.children)}`)).join(" ").replace(/\s+/g, " ");
  const click = (label: string) => all().find((n) => n.tag === "button" && n.attrs.text === label)!.attrs.onClick();
  return { text: () => text(), click, selected };
}

test("the panel shows one project with its trend, and the records only when asked", () => {
  const dir = starter();
  for (const run of ["factory-1", "factory-2"]) problem(dir, 1, run, { code: "tests-failed", stage: "validation" }, "payroll.sql is wrong");
  problem(dir, 40, "factory-0", { code: "tests-failed" }, "old");
  problem(dir, 2, "factory-1", { code: "busy" }, "busy");
  appendFactoryRunLog(dir, { runId: "factory-3", initiativeId: "a", status: "DONE", driver: "mock", steps: 1, fixCycles: 0, tokens: 0, costUsd: 0 });
  for (const pr of ["1", "2"]) recordTrustOutcome(dir, { initiative_id: pr, pr_id: pr, commit_sha: `sha-${pr}`, outcome: "merged" });
  recordTrustOutcome(dir, { initiative_id: "2", pr_id: "2", commit_sha: "sha-2", outcome: "reverted" });

  const page = drawPanel(buildFactoryUiSnapshot(dir).problems);
  expect(page.text()).toContain("The last 30 days, 3 runs");
  expect(page.text()).toMatch(/tests-failed The project's own tests failed\. Show records 2 1 ▲ more validation 2/);
  expect(page.text()).toMatch(/busy .*? 1 0 new –/);
  expect(page.text()).toMatch(/Still there 1 Undone 1/);
  expect(page.text()).toContain("SDD Forge ");
  expect(page.text()).not.toContain("payroll.sql");
  page.click("Show records");
  expect(page.text()).toContain("payroll.sql is wrong");
  page.click("Hide records");
  expect(page.text()).not.toContain("payroll.sql");

  // From an exported file
  const shared = drawPanel(buildFactoryUiSnapshot(dir, { forOthers: true }).problems);
  expect(shared.text()).toContain("only shown in the dashboard on the computer it was made on");
  expect(shared.text()).not.toContain("Show records");
});

test("the panel lists several projects, the ones with most problems first, and opens one", () => {
  const dir = starter();
  const quiet = { ...buildFactoryUiSnapshot(dir).problems[0], projectId: "quiet" };
  problem(dir, 1, "factory-1", { code: "tests-failed" }, "x");
  const loud = { ...buildFactoryUiSnapshot(dir).problems[0], projectId: "loud" };
  const page = drawPanel([quiet, { projectId: "broken", command: "sdd" }, loud]);
  expect(page.text()).toMatch(/loud 1 tests-failed 1 0 .*quiet 0 Nothing recorded 0/);
  expect(page.text()).toContain("broken The settings of this project cannot be read.");
  page.click("loud");
  expect(page.selected).toEqual([["loud", "", { keepTab: true }]]);
  expect(drawPanel([{ projectId: "broken", command: "sdd factory problems" }]).text()).toContain("so there is no summary");
  expect(drawPanel([]).text()).toContain("No project found.");
});
