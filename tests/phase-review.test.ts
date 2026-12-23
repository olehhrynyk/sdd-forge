import { afterEach, describe, expect, test } from "bun:test";
import { INPUTS_THAT_COUNT } from "../src/factory/review-rules.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import { initInitiative, loadProject } from "../src/loader.ts";
import type { SddContext } from "../src/types.ts";
import { makeRepo, read, removeTempDirs, run, write } from "./helpers/small-fix.ts";

afterEach(removeTempDirs);

const ID = "shop-7";
const COMMAND = "sdd check --stage explainer";
const PASSED = "PASS: Stage 'explainer' gatekeeper verified.";

/** An initiative whose discovery is written. The recorded check is older than what it says. */
function makeDiscovery(seams = [{ name: "total" }]): { dir: string; edit: (cwd: string, change: (state: SddContext) => void) => void } {
  const dir = makeRepo();
  const { contextPath } = initInitiative(dir, { id: ID, title: "Rounding" });
  const edit = (cwd: string, change: (state: SddContext) => void) => {
    const state = Bun.YAML.parse(read(cwd, contextPath)) as SddContext;
    change(state);
    write(cwd, contextPath, Bun.YAML.stringify(state, null, 2));
  };
  edit(dir, (state) => {
    state.stage = { current: "discovery", status: "in_progress" };
    state.discovery = { entities: [{ name: "Total" }], seams, risks: [], open_questions: [] };
    state.checks.explainer = { status: "pass", ran_at: "2026-01-01T00:00:00.000Z" };
  });
  return { dir, edit };
}

const rejected = (id: string): Partial<WorkerResult> => ({
  ok: false,
  issues: [{ id, axis: "standards", severity: "blocking", description: `Finding ${id}`, evidence: "context.yaml:1", status: "open" }],
});
/** Runs until the next stage starts. Reviews and repairs of discovery are up to the test. */
const review = (dir: string, act: (brief: WorkerBrief) => Partial<WorkerResult>) =>
  run(dir, ID, () => {}, { reviewEveryPhase: true, other: (brief) => (/^phase_(review|fix):discovery$/.test(brief.stage) ? act(brief) : { ok: false, error: "stop here" }) });
/** Kept in the folder of the run until the change is merged. */
const auditOf = (briefs: WorkerBrief[]) => read(briefs[0].cwd, `.sdd/audit/${ID}.tsv`);
const steps = (briefs: WorkerBrief[]) => briefs.map((b) => b.stage.split(":")[0]).filter((s) => s.startsWith("phase_"));

describe("The review of a phase", () => {
  test("comes after a check by the Factory, also after a repair, and the reviewer gets to see it", async () => {
    const { dir } = makeDiscovery();
    let reviews = 0;
    const { briefs } = await review(dir, (brief) => (brief.role === "stage_reviewer" && ++reviews === 1 ? rejected("REV-1") : {}));
    expect(steps(briefs)).toEqual(["phase_review", "phase_fix", "phase_review"]);
    for (const { inlineContext, objective } of briefs.filter((b) => b.role === "stage_reviewer")) {
      expect(inlineContext).toEqual([{ label: "Checks the Factory ran right before this review", content: `${COMMAND}\n${PASSED}` }]);
      expect(objective).toContain(INPUTS_THAT_COUNT);
    }

    const { checks } = loadProject(dir, { initiativeId: ID }).context;
    expect(checks.explainer).toMatchObject({ status: "pass", command: COMMAND, result: PASSED });
    expect(Date.parse(checks.explainer.ran_at!)).toBeGreaterThan(Date.parse("2026-02-01"));
    const rows = auditOf(briefs).trim().split("\n").map((row) => row.split("\t"));
    expect(rows.filter((r) => /check|phase-/.test(r[3])).map((r) => [r[2].split(":")[1], r[3], r[4]])).toEqual([
      ["gatekeeper", COMMAND, "PASS"],
      ["stage_reviewer", "sdd-factory:phase-review-discovery", "FAIL"],
      ["explainer", "sdd-factory:phase-fix-discovery", "PASS"],
      ["gatekeeper", COMMAND, "PASS"],
      ["stage_reviewer", "sdd-factory:phase-review-discovery", "PASS"],
    ]);
  }, 30_000);

  test("is not paid for when a repair breaks the check: the author gets that back first", async () => {
    const { dir, edit } = makeDiscovery();
    let repairs = 0;
    let reviews = 0;
    const { briefs } = await review(dir, (brief) => {
      if (brief.role === "stage_reviewer") return ++reviews === 1 ? rejected("REV-1") : {};
      repairs++;
      edit(brief.cwd, (state) => (state.discovery!.seams = repairs === 1 ? [] : [{ name: "total" }]));
      return {};
    });
    expect(steps(briefs)).toEqual(["phase_review", "phase_fix", "phase_fix", "phase_review"]);
    const [first, second, third, last] = briefs;
    expect([first.role, second.objective.includes("Finding REV-1"), third.objective.includes("discovery.seams is empty")]).toEqual(["stage_reviewer", true, true]);
    // What the reviewer found is still what the second review is about
    expect(last.objective).toContain("[REV-1] Finding REV-1");
    const audit = auditOf(briefs);
    expect(audit).toMatch(/factory:gatekeeper\tsdd check --stage explainer\tFAIL\tFAIL: Stage 'explainer' gatekeeper failed \(1 failure\(s\)\): discovery\.seams is empty/);
    expect(audit.match(/phase-review-discovery/g)).toHaveLength(2);
  }, 30_000);

  test("is a full one when only the check has rejected the work so far", async () => {
    const { dir, edit } = makeDiscovery([]);
    const { briefs } = await review(dir, (brief) => {
      if (brief.role !== "stage_reviewer") edit(brief.cwd, (state) => (state.discovery!.seams = [{ name: "total" }]));
      return {};
    });
    expect(steps(briefs)).toEqual(["phase_fix", "phase_review"]);
    expect(briefs[1].objective).toStartWith("Independently audit");
  }, 30_000);
});
