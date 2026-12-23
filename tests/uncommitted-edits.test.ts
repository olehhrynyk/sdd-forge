import { afterEach, describe, expect, test } from "bun:test";
import { approveGate } from "../src/factory/state-machine.ts";
import { startFix } from "../src/fix.ts";
import { initInitiative, loadProject } from "../src/loader.ts";
import { git, goodFix, makeRepo, read, removeTempDirs, run, TOTAL, write } from "./helpers/small-fix.ts";

test("a phase review that could not take place is no rejection, and the run goes on with it later", async () => {
  const dir = makeRepo();
  const { contextPath } = initInitiative(dir, { id: "shop-7", title: "Rounding" });
  const { context } = loadProject(dir, { initiativeId: "shop-7" });
  context.stage = { current: "discovery", status: "in_progress" };
  context.discovery = { entities: [{ name: "Total" }], seams: [{ name: "total" }], risks: [], open_questions: [] };
  context.checks.explainer = { status: "pass" };
  write(dir, contextPath, Bun.YAML.stringify(context, null, 2));
  let limited = true;
  const work = () =>
    run(dir, "shop-7", () => {}, {
      reviewEveryPhase: true,
      other: (brief) => (brief.stage !== "phase_review:discovery" ? { ok: false, error: "stop here" } : limited ? { ok: false, error: "You've hit your usage limit", failureKind: "environment" } : {}),
    });
  const first = (await work()).result;
  expect(first.status).toBe("ENVIRONMENT_FAILURE");
  expect(first.blockedReason).toStartWith("The review of 'discovery' could not take place (mock): You've hit your usage limit");
  expect(loadProject(dir, { initiativeId: "shop-7" }).context.phase_reviews?.discovery).toBeUndefined();
  limited = false;
  const second = await work();
  expect(second.briefs.map((b) => b.stage).slice(0, 2)).toEqual(["phase_review:discovery", "requirements"]);
}, 30_000);

describe("Edits that count without being committed", () => {
  afterEach(removeTempDirs);

  test("a changed setting applies to the run, and stays the person's own change", async () => {
    const dir = makeRepo();
    const settings = read(dir, ".sdd/config.yaml").replace("max_fix_cycles: 2", "max_fix_cycles: 1");
    write(dir, ".sdd/config.yaml", settings);
    write(dir, "inputs/later.md", "# Something else\n");
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    let calls = 0;
    const { result } = await run(dir, id, (cwd, brief) => (brief.stage === "fix_cycle" ? write(cwd, `src/try-${++calls}.ts`, "export {};\n") : goodFix(cwd)), {
      review: () => ({ ok: false, issues: [{ id: "R-1", axis: "spec", severity: "blocking", description: "No", evidence: "src/total.ts:1", status: "open" }] }),
    });
    expect(result.fixCyclesUsed).toBe(1);
    expect(read(dir, ".sdd/config.yaml")).toBe(settings);
    // Neither belongs to this fix
    const changed = git(dir, "diff", "--name-only", "HEAD", `sdd/${id}`).split("\n");
    expect(changed.filter((f) => /config\.yaml|inputs\//.test(f))).toEqual([]);
    expect(changed).toContain("src/total.ts");
  }, 30_000);

  test("requirements become part of the change, and survive a merge that does not happen", async () => {
    const dir = makeRepo();
    const { contextPath } = initInitiative(dir, { id: "shop-7", title: "Rounding" });
    const { context } = loadProject(dir, { initiativeId: "shop-7" });
    context.stage = { current: "implementation", status: "in_progress" };
    for (const gate of Object.values(context.gates)) gate.status = "approved";
    context.gates.gate_6_promote.status = "pending";
    context.tasks = [{ id: "T-01", title: "Round", seam: "total", slice_type: "vertical_slice", status: "pending", blocked_by: [], output_paths: ["src/total.ts", "tests/total.test.ts"], acceptance_criteria: ["x"], spec_refs: ["REQ-01"] }];
    write(dir, contextPath, Bun.YAML.stringify(context, null, 2));
    write(dir, "inputs/requirements.md", "# Round half a cent up\n");
    write(dir, "inputs/приклад.md", "# Example\n");
    const seen: string[] = [];
    const work = () => run(dir, "shop-7", (cwd) => (seen.push(read(cwd, "inputs/requirements.md"), read(cwd, "inputs/приклад.md")), goodFix(cwd)), { reviewEveryPhase: false });
    expect((await work()).result.status).toBe("PAUSED_AT_GATE");
    expect(seen).toEqual(["# Round half a cent up\n", "# Example\n"]);

    const base = git(dir, "rev-parse", "HEAD").trim();
    write(dir, "src/total.ts", TOTAL.replace("Math.floor", "Math.trunc"));
    git(dir, "commit", "-qm", "someone else", "--", "src/total.ts");
    approveGate(dir, "gate_6_promote", "Ann", "ok", "shop-7");
    expect((await work()).result.status).toBe("BLOCKED");
    expect([read(dir, "inputs/requirements.md"), read(dir, "inputs/приклад.md")]).toEqual(["# Round half a cent up\n", "# Example\n"]);

    git(dir, "reset", "-q", "--soft", base);
    git(dir, "checkout", "-q", base, "--", "src/total.ts");
    approveGate(dir, "gate_6_promote", "Ann", "ok", "shop-7");
    expect((await work()).result.status).toBe("DONE");
    expect(git(dir, "show", "HEAD:inputs/requirements.md")).toBe("# Round half a cent up\n");
    expect(git(dir, "status", "--porcelain")).toBe("");
  }, 60_000);
});
