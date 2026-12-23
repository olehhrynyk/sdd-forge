import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_ROLE_ENV, keepDecisions } from "../src/factory/decision-guard.ts";
import { createDriver } from "../src/factory/drivers/index.ts";
import { computeWorkingTreeDiffSha } from "../src/factory/reliability.ts";
import { INPUTS_THAT_COUNT } from "../src/factory/review-rules.ts";
import type { WorkerBrief } from "../src/factory/types.ts";
import { finishFix } from "../src/fix-finish.ts";
import { listOpenFixes, openNotes, startFix } from "../src/fix.ts";
import { approveGate } from "../src/factory/state-machine.ts";
import { loadProject } from "../src/loader.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";
import { TOTAL, git, goodFix, makeRepo, read, removeTempDirs, run, tempDirs, write } from "./helpers/small-fix.ts";

afterEach(removeTempDirs);

describe("When reviewers or agents do not agree", () => {
  let once = false;

  test("a review finding goes back to the implementer, and what it then changes is reviewed again", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    let reviews = 0;
    const { result, briefs } = await run(
      dir,
      id,
      (cwd, brief) => (brief.stage === "fix_cycle" ? write(cwd, "src/round.ts", "export {};\n") : goodFix(cwd)),
      {
        review: (brief) =>
          brief.role === "reviewer_spec" && ++reviews === 1
            ? { ok: false, issues: [{ id: "R-1", axis: "spec", severity: "blocking", description: "Refunds still wrong", evidence: "src/total.ts:2", status: "open" }] }
            : {},
      },
    );
    expect(result.status).toBe("PAUSED_AT_GATE");
    expect(briefs.filter((b) => b.role === "reviewer_spec")[1].inlineContext![0].content).toContain("src/round.ts");
    expect(loadProject(dir, { initiativeId: id }).context.tasks[0].output_paths).toEqual(["src/round.ts", "src/total.ts", "tests/total.test.ts"]);
  }, 30_000);

  test("reviewers judge everything once, and after a repair only their earlier findings and the repair", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    let round = 0;
    const { result, briefs } = await run(
      dir,
      id,
      (cwd, brief) => (brief.stage === "fix_cycle" ? write(cwd, `src/round-${++round}.ts`, "export {};\n") : goodFix(cwd)),
      {
        review: (brief) =>
          brief.role === "reviewer_spec" && round < 2
            ? { ok: false, issues: [{ id: "R-1", axis: "spec", severity: "blocking", description: `Finding of round ${round}`, evidence: "src/total.ts:2", status: "open" }] }
            : {},
      },
    );
    expect(result.status).toBe("PAUSED_AT_GATE");
    for (const role of ["reviewer_standards", "reviewer_spec"]) {
      const [first, second, third] = briefs.filter((b) => b.role === role);
      expect(first.objective).toContain("work out which other inputs take the same path");
      expect(first.inlineContext).toHaveLength(1);
      for (const review of [first, second, third]) expect(review.objective).toContain(INPUTS_THAT_COUNT);
      for (const again of [second, third]) {
        expect(again.objective).toContain("Only two things can block it now");
        expect(again.objective).not.toContain("work out which other inputs take the same path");
      }
      expect(second.inlineContext![2].content).toBe("- [R-1/spec] Finding of round 0 (src/total.ts:2)");
      expect(third.inlineContext![2].content).toBe("- [R-1/spec] Finding of round 0 (src/total.ts:2)\n- [R-1/spec] Finding of round 1 (src/total.ts:2)");
      // What the repair did is the difference between these two
      const [now, before] = third.inlineContext!.map((c) => c.content);
      expect([now.includes("src/round-2.ts"), before.includes("src/round-2.ts"), before.includes("src/round-1.ts")]).toEqual([true, false, true]);
    }
  }, 30_000);

  test("a repair that no reviewer asked for does not shorten the first review", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const { result, briefs } = await run(dir, id, (cwd, brief) => {
      if (brief.stage !== "fix_cycle") write(cwd, "tests/total.test.ts", read(cwd, "tests/total.test.ts").replace("toBe(3)", "toBe(4)"));
      else {
        write(cwd, "tests/total.test.ts", read(cwd, "tests/total.test.ts").replace("toBe(4)", "toBe(3)"));
        goodFix(cwd);
      }
    });
    expect(result).toMatchObject({ status: "PAUSED_AT_GATE", fixCyclesUsed: 1 }); // The tests failed first
    const reviews = briefs.filter((b) => b.role.startsWith("reviewer"));
    expect(reviews).toHaveLength(2);
    for (const review of reviews) expect(review.objective).toContain("work out which other inputs take the same path");
  }, 30_000);

  test("what reviewers noticed without blocking the fix is shown to the person who approves it", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const note = { id: "R-2", axis: "spec" as const, severity: "warning" as const, description: "A price of '1e-2' was already\nread wrong before", evidence: "src/total.ts:2", status: "open" as const };
    await run(dir, id, goodFix, { review: () => ({ issues: [note] }) }); // Both reviewers say the same
    const again = Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "fix", "--id", id, "--driver", "mock", "--yes"], { cwd: dir, env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    expect(again.stdout.toString()).toContain("Reviewers also noticed (does not block the fix):\n- A price of '1e-2' was already read wrong before (src/total.ts:2)\n\n");
  }, 30_000);

  test("a note that a repair settled is gone, and one that still applies stays", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const found = (axis: "spec" | "standards", severity: "blocking" | "warning", description: string) => ({ id: "R", axis, severity, description, evidence: "src/total.ts:2", status: "open" as const });
    let repaired = false;
    let cut = true;
    const work = (cwd: string, brief: WorkerBrief) => {
      if (brief.stage !== "fix_cycle") return goodFix(cwd);
      repaired = true;
      write(cwd, "src/round.ts", "export {};\n");
    };
    const review = (brief: WorkerBrief) => {
      if (brief.role === "reviewer_standards") return { issues: repaired ? [] : [found("standards", "warning", "Name is unclear")] };
      if (!repaired) return { ok: false, issues: [found("spec", "blocking", "Refunds still wrong"), found("spec", "warning", "No test for zero"), found("spec", "warning", "Slow for long lists")] };
      return cut ? { ok: false, failureKind: "timeout" as const, error: "cut off" } : { issues: [found("spec", "warning", "Slow for long lists")] };
    };
    const notes = () => openNotes(loadProject(dir, { initiativeId: id }).context);

    // A review that did not finish says nothing about them
    const first = await run(dir, id, work, { review });
    expect(first.result.status).toBe("ENVIRONMENT_FAILURE");
    expect(notes()).toEqual(["Name is unclear (src/total.ts:2)", "No test for zero (src/total.ts:2)", "Slow for long lists (src/total.ts:2)"]);

    cut = false;
    const second = await run(dir, id, work, { review });
    expect(second.result.status).toBe("PAUSED_AT_GATE");
    expect(notes()).toEqual(["Slow for long lists (src/total.ts:2)"]);

    // Each reviewer is asked about its own, also when the run was started again in between
    for (const { briefs } of [first, second]) {
      const told = (role: string) => briefs.filter((b) => b.role === role).at(-1)!;
      const earlier = (role: string) => told(role).inlineContext!.find((c) => c.label === "Your earlier warnings")!.content;
      expect(earlier("reviewer_spec")).toBe("- No test for zero (src/total.ts:2)\n- Slow for long lists (src/total.ts:2)");
      expect(earlier("reviewer_standards")).toBe("- Name is unclear (src/total.ts:2)");
      expect(told("reviewer_spec").objective).toContain("report it again");
    }
    expect(first.briefs.find((b) => b.role === "reviewer_spec")!.objective).not.toContain("report it again");
  }, 30_000);

  test("after a merge conflict the fix stays open, and approving it again works once the conflict is gone", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    await run(dir, id, goodFix);
    const base = git(dir, "rev-parse", "HEAD").trim();
    write(dir, "src/total.ts", TOTAL.replace("Math.floor", "Math.trunc"));
    git(dir, "commit", "-qam", "someone else");
    const approve = () => {
      approveGate(dir, "gate_6_promote", "Ann", "ok", id);
      return run(dir, id, () => {});
    };
    expect((await approve()).result).toMatchObject({ status: "BLOCKED", blockedReason: expect.stringContaining("Merge conflict") });
    expect(listOpenFixes(dir)).toMatchObject([{ id, stage: "runtime_verify", status: "awaiting_gate" }]);
    expect(loadProject(dir, { initiativeId: id }).context.gates.gate_6_promote.status).toBe("pending");

    git(dir, "reset", "-q", "--hard", base);
    expect((await approve()).result.status).toBe("DONE");
    expect(read(dir, "src/total.ts")).toContain("Math.round");
    expect(listOpenFixes(dir)).toEqual([]);
  }, 30_000);

  test("is found again from a session with another temporary folder, and an approval that could not finish can be repeated", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    await run(dir, id, goodFix);
    approveGate(dir, "gate_6_promote", "Ann", "ok", id); // As if the run had stopped right after this
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-other-tmp-"));
    tempDirs.push(other);
    const approve = Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "fix", "--approve", id, "--driver", "mock", "--yes"], { cwd: dir, env: { ...process.env, TMPDIR: other }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    expect(approve.stderr.toString()).toBe("");
    expect(approve.exitCode).toBe(0);
    expect(read(dir, "src/total.ts")).toContain("Math.round");
  }, 30_000);

  test("an agent that writes into another initiative's state is undone, and only there", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const { result } = await run(dir, id, (cwd, brief) => {
      goodFix(cwd);
      if (brief.stage === "fix_cycle") write(cwd, ".sdd/context.yaml", read(cwd, ".sdd/context.yaml").replace("current: discovery", "current: done"));
    }, {
      review: () => (once ? {} : ((once = true), { ok: false, issues: [{ id: "R-1", axis: "spec", severity: "blocking", description: "x", evidence: "src/total.ts:1", status: "open" }] })),
    });
    expect(result.status).toBe("PAUSED_AT_GATE");
    expect(git(dir, "diff", "--name-only", "HEAD", `sdd/${id}`, "--", ".sdd/context.yaml")).toBe("");
    expect(git(dir, "show", `sdd/${id}:.sdd/audit/${id}.tsv`)).toContain("An agent changed .sdd/context.yaml. Restored.");
  }, 30_000);

  test("a run that used up its repair rounds says so, and goes on from there when it is run again", async () => {
    const dir = makeRepo();
    write(dir, ".sdd/config.yaml", read(dir, ".sdd/config.yaml").replace("max_fix_cycles: 2", "max_fix_cycles: 2\n  max_total_fix_cycles: 1"));
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    let round = 0;
    const work = (cwd: string, brief: WorkerBrief) => (brief.stage === "fix_cycle" ? write(cwd, `src/round-${++round}.ts`, "export {};\n") : goodFix(cwd));
    const review = (brief: WorkerBrief) =>
      brief.role === "reviewer_spec" && round < 2 ? { ok: false, issues: [{ id: "R-1", axis: "spec" as const, severity: "blocking" as const, description: `Finding ${round}`, evidence: "src/total.ts:1", status: "open" as const }] } : {};
    const first = (await run(dir, id, work, { review })).result;
    expect(first.status).toBe("STALLED");
    expect(first.blockedReason).toBe("This run has used up its repair rounds (factory.max_total_fix_cycles: 1), and the review still found: Finding 1. Nothing is lost: to go on from here with new rounds, run it again.");
    const second = await run(dir, id, work, { review });
    expect(second.result.status).toBe("PAUSED_AT_GATE");
    expect(second.briefs[0].stage).toBe("fix_cycle"); // Nothing is done twice
  }, 30_000);

  test("stops when a repair changes nothing and the same finding comes back, although each round commits its record", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const { result, briefs } = await run(dir, id, (cwd, brief) => (brief.stage === "fix_cycle" ? undefined : goodFix(cwd)), {
      detectStalls: true, // As with real agents
      review: (brief) =>
        brief.role === "reviewer_standards"
          ? { ok: false, issues: [{ id: "R-1", axis: "standards", severity: "blocking", description: "Cannot be settled", evidence: ".mcp.json:2", status: "open" }] }
          : {},
    });
    expect(result).toMatchObject({ status: "STALLED", fixCyclesUsed: 1 });
    expect(briefs.filter((b) => b.stage === "fix_cycle")).toHaveLength(1);
  }, 30_000);

  test("what counts as a change is everything except the Factory's own records", () => {
    const dir = makeRepo();
    write(dir, ".sdd/initiatives/x/context.yaml", "a: 1\n");
    write(dir, ".sdd/initiatives/x/spec.md", "one\n");
    const commit = () => (git(dir, "add", "-A"), git(dir, "commit", "-qm", "c"), computeWorkingTreeDiffSha(dir));
    let before = commit();
    write(dir, ".sdd/initiatives/x/context.yaml", "a: 2\n");
    write(dir, ".sdd/audit/x.tsv", "row\n");
    expect(computeWorkingTreeDiffSha(dir)).toBe(before);
    expect(commit()).toBe(before);
    for (const file of ["src/total.ts", "lib/other.ts", ".sdd/initiatives/x/spec.md", ".sdd/specs/shop/plan.md"]) {
      write(dir, file, `// ${file}\n`);
      expect(computeWorkingTreeDiffSha(dir)).not.toBe(before);
      const after = commit();
      expect(after).not.toBe(before);
      before = after;
    }
  }, 30_000);

  test("an agent that closes the record itself does not get past the person who has to approve", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const implement = async (cwd: string, brief: WorkerBrief) => {
      if (brief.stage === "fix_cycle") return finishFix(cwd, { actor: "Ann" });
      goodFix(cwd);
      for (let i = 0; i < 10; i++) write(cwd, `src/extra-${i}.ts`, "export {};\n");
    };
    let reviews = 0;
    const { result } = await run(dir, id, implement, {
      autonomyRung: "full-autopilot",
      review: () =>
        ++reviews === 1
          ? { ok: false, issues: [{ id: "R-1", axis: "standards", severity: "blocking", description: "Too much", evidence: "src/extra-1.ts:1", status: "open" }] }
          : {},
    });
    expect(read(dir, "src/total.ts")).toBe(TOTAL);
    expect(result.status).toBe("PAUSED_AT_GATE");
    const { gates } = loadProject(dir, { initiativeId: id }).context;
    expect([gates.gate_5_review.status, gates.gate_6_promote]).toMatchObject(["approved", { mode: "human", status: "pending" }]);
    expect(git(dir, "show", `sdd/${id}:.sdd/audit/${id}.tsv`)).toContain("An agent changed gate_5_review, gate_6_promote, needs_person. Restored.");
  }, 30_000);

  test("an implementer that changes nothing stops the run before reviews are paid for, and it can be continued", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const first = await run(dir, id, () => {});
    expect(first.result).toMatchObject({ status: "BLOCKED" });
    expect(first.result.blockedReason).toContain("The implementer changed no files. It said: implementer done");
    expect(first.briefs).toHaveLength(1);
    expect((await run(dir, id, goodFix)).result.status).toBe("PAUSED_AT_GATE");
  }, 30_000);
});

describe("What an agent of the Factory may not decide", () => {
  const gate = (mode: string, status: string) => ({ mode, status, escalated_by: null, approvers: [] });
  const edit = (change: (state: any) => void) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-gates-"));
    tempDirs.push(dir);
    const state = {
      initiative: { id: "x", change_tier: "fix", base_commit: "abc", needs_person: "large" },
      gates: { gate_3_spec: gate("human", "pending"), gate_4_plan: gate("auto", "pending"), gate_5_review: gate("human", "approved") },
      checks: {},
    };
    write(dir, "context.yaml", Bun.YAML.stringify(state));
    const putBack = keepDecisions(path.join(dir, "context.yaml"));
    const edited = structuredClone(state) as any;
    change(edited);
    write(dir, "context.yaml", Bun.YAML.stringify(edited));
    return { restored: putBack(), before: state as any, after: Bun.YAML.parse(read(dir, "context.yaml")) as any };
  };

  test("removing a person is undone, whichever way it is done", () => {
    for (const change of [
      (s: any) => (s.gates.gate_3_spec = gate("human", "approved")),
      (s: any) => (s.gates.gate_3_spec = gate("disabled", "skipped")),
      (s: any) => (s.gates.gate_3_spec.mode = "auto"),
      (s: any) => delete s.gates.gate_3_spec,
      (s: any) => (s.gates.gate_6_promote = gate("disabled", "skipped")),
      (s: any) => delete s.initiative.needs_person,
      (s: any) => (s.initiative.base_commit = "def"), // Reviewers would see an empty change
    ]) {
      const { restored, before, after } = edit(change);
      expect(restored).toHaveLength(1);
      expect(after).toEqual(before);
    }
  });

  test("asking for a person and ordinary notes are kept", () => {
    const { restored, after } = edit((s) => {
      s.gates.gate_4_plan = gate("human", "pending");
      s.checks.explainer = { status: "pass" };
    });
    expect(restored).toEqual([]);
    expect([after.gates.gate_4_plan.mode, after.checks.explainer.status]).toEqual(["human", "pass"]);
  });

  test("real agents are started with their role, whichever CLI runs them", async () => {
    const dir = makeRepo();
    const bin = path.join(dir, "agent.sh");
    fs.writeFileSync(bin, `#!/bin/sh\necho "$SDD_FACTORY_ROLE" >> "${dir}/roles.txt"\n`, { mode: 0o755 });
    const names = { "claude-cli": "SDD_CLAUDE_BIN", "codex-cli": "SDD_CODEX_BIN", "antigravity-cli": "SDD_ANTIGRAVITY_BIN" } as const;
    for (const [id, name] of Object.entries(names)) {
      const old = process.env[name];
      process.env[name] = bin;
      try {
        await createDriver(id as keyof typeof names).dispatch({ runId: "r", role: `role-${id}`, stage: "fix_cycle", model: "m", effort: "low", cwd: dir, workerPreamblePath: "x", pointers: [], objective: "x", timeoutMs: 10_000 });
      } finally {
        if (old === undefined) delete process.env[name];
        else process.env[name] = old;
      }
    }
    expect(read(dir, "roles.txt").trim().split("\n")).toEqual(["role-claude-cli", "role-codex-cli", "role-antigravity-cli"]);
  }, 30_000);

  test("the commands that decide are refused", () => {
    const dir = makeRepo();
    const { id, contextPath } = startFix(dir, { what: "Totals drop half a cent" });
    goodFix(dir);
    const before = read(dir, contextPath);
    const sdd = (role: string | undefined, ...args: string[]) =>
      Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), ...args], { cwd: dir, env: { ...process.env, [AGENT_ROLE_ENV]: role }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    for (const args of [["fix", "--done"], ["fix", "--approve", id, "--yes"], ["factory", "resume", "--approve", "gate_6_promote", "--yes"], ["pr", "merge", "PR-1"]]) {
      const proc = sdd("implementer", ...args);
      expect(proc.exitCode).toBe(1);
      expect(proc.stderr.toString()).toContain("the Factory started you as its implementer");
    }
    expect(read(dir, contextPath)).toBe(before);
    expect(sdd("implementer", "factory", "status").exitCode).toBe(0);
    expect(sdd(undefined, "fix", "--done").exitCode).toBe(0);
  }, 30_000);
});
