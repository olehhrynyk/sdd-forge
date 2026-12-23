import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { approveGate } from "../src/factory/state-machine.ts";
import type { WorkerBrief } from "../src/factory/types.ts";
import { listOpenFixes, startFix } from "../src/fix.ts";
import { evaluateStaticReviewArtifacts } from "../src/gatekeeper.ts";
import { loadProject } from "../src/loader.ts";
import { estimateRemainingCost } from "../src/spend/estimate.ts";
import { validateProjectSchemas } from "../src/typed-validator.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";
import { TOTAL, git, goodFix, makeRepo, read, removeTempDirs, run, write } from "./helpers/small-fix.ts";

afterEach(removeTempDirs);

describe("A small fix through the Factory", () => {
  test("takes four agent calls, starts from the repository's own branch and merges only the change and its record", async () => {
    const dir = makeRepo();
    const { id, title } = startFix(dir, { what: "DATA-42: Totals drop half a cent\n\nSeen in invoice 7.", files: ["src/total.ts"] });
    expect({ id, title }).toEqual({ id: "data-42", title: "DATA-42: Totals drop half a cent" });
    expect(validateProjectSchemas(dir, { schemasDir: path.join(REPO_ROOT, "schemas") }).ok).toBe(true);
    const estimate = estimateRemainingCost(loadProject(dir, { initiativeId: id }), "claude-cli");
    expect(estimate.steps.filter((s) => !s.repair).map((s) => s.role)).toEqual(["implementer", "reviewer_standards", "reviewer_spec", "verifier"]);
    // Live runs of a fix this size cost $0.45 to $0.79
    expect(estimate.likelyUsd).toBeGreaterThan(0.45);
    expect(estimate.likelyUsd).toBeLessThan(0.9);
    expect(estimate.suggestedLimitUsd).toBeGreaterThan(1);

    write(dir, "notes.txt", "mine\n");
    const { result, briefs } = await run(dir, id, goodFix);
    expect(result).toMatchObject({ status: "PAUSED_AT_GATE", pausedGate: { gateId: "gate_6_promote" } });
    expect(briefs.map((b) => b.role).sort()).toEqual(["implementer", "reviewer_spec", "reviewer_standards", "verifier"]);
    expect(result.timeline.some((t) => t.action.startsWith("TEST_RUNNER_GATE") && t.verdict === "PASS")).toBe(true);

    // The implementer works from the person's own words, the reviewers from the change itself
    const [implementer] = briefs;
    const told = implementer.inlineContext![0].content;
    for (const part of ["Totals drop half a cent", "Seen in invoice 7.", "Start looking in: `src/total.ts`"]) expect(told).toContain(part);
    expect(implementer.pointers).toEqual([".sdd/initiatives/data-42/context.yaml"]);
    for (const reviewer of briefs.filter((b) => b.role.startsWith("reviewer"))) {
      expect(reviewer.inlineContext![0].content).toContain("+export const total = (prices: number[]) => Math.round");
    }

    const merged = await runFactoryAfterApproval(dir, id);
    expect(merged).toMatchObject({ status: "DONE", pullRequest: { base_branch: "trunk", status: "merged" } });
    expect(read(dir, "src/total.ts")).toContain("Math.round");
    // Nothing is left for the person to clean up or commit
    expect(git(dir, "status", "--porcelain")).toBe("?? notes.txt\n");
    const mergedFiles = git(dir, "diff", "--name-only", "HEAD~1^1", "HEAD~1").trim().split("\n");
    expect(mergedFiles).toEqual([
      ".sdd/audit/data-42.tsv",
      ".sdd/initiatives/data-42/context.yaml",
      ".sdd/initiatives/data-42/spec.md",
      "src/total.ts",
      "tests/total.test.ts",
    ]);
    expect(loadProject(dir, { initiativeId: id }).context).toMatchObject({
      stage: { current: "done", status: "completed" },
      tasks: [{ status: "done", output_paths: ["src/total.ts", "tests/total.test.ts"] }],
    });
    expect(listOpenFixes(dir)).toEqual([]);
  }, 30_000);

  test("without a VCS provider, the implementer gets the record as text instead of a file it does not have", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const { briefs } = await run(dir, id, goodFix, { vcsProvider: "disabled" });
    expect(briefs[0].pointers).toEqual([]);
    expect(briefs[0].inlineContext?.map((c) => c.label)).toEqual(["Task Spec Slice (T-01)", `.sdd/initiatives/${id}/context.yaml`]);
  }, 30_000);

  test("a fix that grew too large waits for a person even on full autopilot", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const big = (cwd: string) => {
      goodFix(cwd);
      for (let i = 0; i < 10; i++) write(cwd, `src/extra-${i}.ts`, "export {};\n");
    };
    const { result } = await run(dir, id, big, { autonomyRung: "full-autopilot" });
    expect(result.status).toBe("PAUSED_AT_GATE");
    expect(result.pausedGate?.escalatedBy.join()).toContain("larger than a small fix: 12 file(s)");
    expect(read(dir, "src/total.ts")).toBe(TOTAL);
  }, 30_000);

  test("an old TODO in the file is not held against the fix, a new one is", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const sloppy = (cwd: string, brief: WorkerBrief) => {
      if (brief.stage === "fix_cycle") write(cwd, "src/total.ts", read(cwd, "src/total.ts").replace("// TODO: later\n", ""));
      else {
        goodFix(cwd);
        write(cwd, "src/total.ts", `// TODO: later\n${read(cwd, "src/total.ts")}`);
      }
    };
    const { result, briefs } = await run(dir, id, sloppy);
    expect(briefs.map((b) => b.stage)).toEqual(["implementation", "fix_cycle", "validation", "validation", "runtime_verify"]);
    expect(result.status).toBe("PAUSED_AT_GATE");
  }, 30_000);
});

test("a full initiative, too, only answers for the findings its branch added", () => {
  const dir = makeRepo();
  const project = loadProject(dir);
  project.context.tasks = [{ id: "T-01", title: "x", slice_type: "vertical_slice", status: "done", blocked_by: [], output_paths: ["src/total.ts"] }];
  project.context.pull_request = { id: "PR-1", provider: "local-git", branch: "sdd/x", base_branch: "trunk", status: "open" };
  const findings = () => evaluateStaticReviewArtifacts(project).failures.filter((f) => f.includes("TODO"));
  expect(findings()).toHaveLength(1); // On the base branch itself there is no "before"

  git(dir, "checkout", "-qb", "sdd/x");
  goodFix(dir);
  git(dir, "commit", "-qam", "x");
  expect(findings()).toEqual([]);
  write(dir, "src/total.ts", `// TODO: later\n${read(dir, "src/total.ts")}`);
  expect(findings()).toHaveLength(1);
});

async function runFactoryAfterApproval(dir: string, id: string) {
  approveGate(dir, "gate_6_promote", "Ann", undefined, id);
  return (await run(dir, id, () => {})).result;
}

describe("What the agents are told about a small fix", () => {
  test("a fault someone describes is not mistaken for the wanted behaviour, and it reaches every agent in full", async () => {
    const dir = makeRepo();
    const what = 'A title with two spaces has two dashes.\n\n"Big  Sale" gives "big--sale".';
    const { id } = startFix(dir, { what, files: ["src/total.ts"] });
    const { briefs } = await run(dir, id, goodFix);
    const rule = "If it describes a fault, that is what happens today and must no longer happen";
    const text = '  > A title with two spaces has two dashes.\n  > "Big  Sale" gives "big--sale".\n  Start looking in: `src/total.ts`';
    const [implementer, ...reviewers] = briefs.filter((b) => b.role !== "verifier");
    for (const part of [rule, text]) {
      expect(implementer.inlineContext!.map((c) => c.content).join("\n")).toContain(part);
      expect(git(dir, "show", `sdd/${id}:.sdd/initiatives/${id}/spec.md`)).toContain(part);
    }
    expect(reviewers).toHaveLength(2);
    for (const reviewer of reviewers) expect(reviewer.objective).toContain("which other inputs take the same path");
  }, 30_000);
});
