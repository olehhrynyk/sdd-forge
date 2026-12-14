import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileProject, setProjectStack } from "../src/compiler.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { approveGate } from "../src/factory/state-machine.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function createTempRepoCopy(initGit = false): string {
  const tmp = createTempStarterRepo("sdd-factory-test-");
  tempDirs.push(tmp);
  if (initGit) {
    Bun.spawnSync(["git", "init", "-q"], { cwd: tmp });
    Bun.spawnSync(["git", "add", "-A"], { cwd: tmp });
    Bun.spawnSync(
      ["git", "-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-q", "-m", "initial"],
      { cwd: tmp },
    );
  }
  return tmp;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Optional Pluggable Agent Factory Layer", () => {
  test("stack.factory defaults to 'none' (pure SDD), compiles factory skills when opted-in, and prunes cleanly when disabled", () => {
    const tmp = createTempRepoCopy();

    // 1. Default stack.factory: "none" -> pure SDD (no factory skills emitted)
    const pureSdd = compileProject({ rootDir: tmp });
    expect(pureSdd.selectedFactory).toBe("none");
    expect(fs.existsSync(path.join(tmp, ".claude/skills/sdd-factory/SKILL.md"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, ".claude/skills/implement-spec/SKILL.md"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, ".agents/skills/implement-spec/SKILL.md"))).toBe(false);

    // 2. Opt in to "in-session" -> emits sdd-factory + upstream implement-spec
    const withFactory = setProjectStack({ rootDir: tmp, factory: "in-session" });
    expect(withFactory.selectedFactory).toBe("in-session");
    expect(fs.existsSync(path.join(tmp, ".claude/skills/sdd-factory/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".claude/commands/sdd-factory.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".claude/skills/implement-spec/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".agents/skills/implement-spec/SKILL.md"))).toBe(true);
    expect(compileProject({ rootDir: tmp, checkOnly: true }).ok).toBe(true);

    // 3. Switch back to "none" -> cleanly prunes all factory skills
    const backToPure = setProjectStack({ rootDir: tmp, factory: "none" });
    expect(backToPure.pruned.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(tmp, ".claude/skills/sdd-factory"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, ".claude/skills/implement-spec"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, ".agents/skills/implement-spec"))).toBe(false);
    expect(compileProject({ rootDir: tmp, checkOnly: true }).ok).toBe(true);
  });

  test("full lifecycle pauses at active human gates (including PII escalation), resumes cleanly, and handles bounded review->fix loop", async () => {
    const tmp = createTempRepoCopy();
    setProjectStack({ rootDir: tmp, factory: "all" });

    // Start from planning with Gate 4 pending
    const dry = await runFactory({ rootDir: tmp, dryRun: true });
    expect(dry.status).toBe("PAUSED_AT_GATE");
    expect(dry.pausedGate?.gateId).toBe("gate_4_plan");

    // Approve Gate 4 -> runs Stage 4 waves -> Stage 5 review fails on Cycle 1 -> Fix Worker fixes -> Cycle 2 PASS -> pauses at Gate 5!
    approveGate(tmp, "gate_4_plan", "tech-lead");

    let reviewCalls = 0;
    const run1 = await runFactory({
      rootDir: tmp,
      enforceStageGatekeepers: false,
      mockHandler: async (brief) => {
        if (brief.role === "reviewer_standards") {
          reviewCalls++;
          if (reviewCalls === 1) {
            return {
              ok: false,
              durationMs: 2,
              summary: "Found 1 blocking anti-slop issue on cycle 1",
              issues: [
                {
                  id: "ISS-1",
                  axis: "standards",
                  severity: "blocking",
                  description: "Missing NULLIF guard on denominator",
                  evidence: "models/marts/mart.sql:42",
                  status: "open",
                },
              ],
            };
          }
        }
        return { ok: true, durationMs: 2, summary: `Completed ${brief.stage}` };
      },
    });

    expect(run1.status).toBe("PAUSED_AT_GATE");
    expect(run1.pausedGate?.gateId).toBe("gate_5_review");
    expect(run1.fixCyclesUsed).toBe(1);
    expect(reviewCalls).toBe(2);

    // Approve Gate 5 -> runs Stage 6 -> pauses at Gate 6 (escalated by PII!)
    approveGate(tmp, "gate_5_review", "tech-lead");
    const run2 = await runFactory({ rootDir: tmp, enforceStageGatekeepers: false });
    expect(run2.status).toBe("PAUSED_AT_GATE");
    expect(run2.pausedGate?.gateId).toBe("gate_6_promote");
    expect(run2.pausedGate?.escalatedBy.some((e) => e.includes("pii_candidates"))).toBe(true);

    // Approve Gate 6 -> DONE
    approveGate(tmp, "gate_6_promote", "tech-lead");
    const run3 = await runFactory({ rootDir: tmp, enforceStageGatekeepers: false });
    expect(run3.status).toBe("DONE");
    expect(loadProject(tmp).context.stage.current).toBe("done");
  });

  test("parallel diamond DAG executes Wave 2 concurrently in isolated git worktrees, merges cleanly, and tears down branches", async () => {
    const tmp = createTempRepoCopy(true);
    setProjectStack({ rootDir: tmp, factory: "headless" });

    // Configure diamond DAG (T-01 -> [T-02, T-03] in Wave 2 -> T-04) + fast profile with no PII
    const proj = loadProject(tmp);
    proj.config.governance.profile = "fast";
    fs.writeFileSync(path.join(tmp, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");

    proj.context.discovery = { entities: [{ name: "public.calendar" }], seams: [{ name: "cal" }], risks: [], open_questions: [] };
    proj.context.stage.current = "implementation";
    proj.context.gates.gate_3_spec.status = "approved";
    proj.context.gates.gate_4_plan.status = "approved";
    proj.context.tasks = [
      { id: "T-01", title: "Root", slice_type: "prefactor", seam: "s1", status: "ready", blocked_by: [], output_paths: ["out/t1.txt"], acceptance_criteria: ["ok"], spec_refs: ["REQ-01"] },
      { id: "T-02", title: "Wave2-A", slice_type: "vertical_slice", seam: "s2", status: "pending", blocked_by: ["T-01"], output_paths: ["out/t2.txt"], acceptance_criteria: ["ok"], spec_refs: ["REQ-02"] },
      { id: "T-03", title: "Wave2-B", slice_type: "vertical_slice", seam: "s3", status: "pending", blocked_by: ["T-01"], output_paths: ["out/t3.txt"], acceptance_criteria: ["ok"], spec_refs: ["REQ-03"] },
      { id: "T-04", title: "Join", slice_type: "verification", seam: "s4", status: "pending", blocked_by: ["T-02", "T-03"], output_paths: ["out/t4.txt"], acceptance_criteria: ["ok"], spec_refs: ["REQ-04"] },
    ];
    fs.writeFileSync(path.join(tmp, ".sdd/context.yaml"), Bun.YAML.stringify(proj.context, null, 2), "utf8");

    // Commit updated config/context so git working tree is clean for worktrees
    Bun.spawnSync(["git", "add", "-A"], { cwd: tmp });
    Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-q", "-m", "prep"], { cwd: tmp });

    const seenWorkDirs = new Map<string, string>();
    const res = await runFactory({
      rootDir: tmp,
      enforceStageGatekeepers: false,
      mockHandler: async (brief) => {
        if (brief.taskId && brief.outputPaths?.[0]) {
          seenWorkDirs.set(brief.taskId, brief.cwd);
          const target = path.join(brief.cwd, brief.outputPaths[0]);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, `built by ${brief.taskId}\n`, "utf8");
        }
        return { ok: true, durationMs: 2, summary: `built ${brief.taskId ?? brief.stage}` };
      },
    });

    expect(res.status).toBe("DONE");
    // T-02 and T-03 ran in distinct isolated git worktree directories (not root tmp!)
    expect(seenWorkDirs.get("T-02")).not.toBe(tmp);
    expect(seenWorkDirs.get("T-03")).not.toBe(tmp);
    expect(seenWorkDirs.get("T-02")).not.toBe(seenWorkDirs.get("T-03"));
    // All 4 outputs merged cleanly back into main repo checkout!
    for (const f of ["out/t1.txt", "out/t2.txt", "out/t3.txt", "out/t4.txt"]) {
      expect(fs.existsSync(path.join(tmp, f))).toBe(true);
    }
    // Verify temporary worktrees were cleaned up
    const wtList = new TextDecoder().decode(Bun.spawnSync(["git", "worktree", "list"], { cwd: tmp }).stdout);
    expect(wtList.trim().split("\n").length).toBe(1);
  });

  test("circuit breaker halts cleanly as BLOCKED when review defects exceed max_fix_cycles", async () => {
    const tmp = createTempRepoCopy();
    const proj = loadProject(tmp);
    proj.config.factory = { driver: "mock", max_fix_cycles: 2, worktree_isolation: false };
    fs.writeFileSync(path.join(tmp, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");

    proj.context.stage.current = "validation";
    proj.context.stage.status = "in_progress";
    proj.context.tasks.forEach((t) => (t.status = "done"));
    fs.writeFileSync(path.join(tmp, ".sdd/context.yaml"), Bun.YAML.stringify(proj.context, null, 2), "utf8");

    const res = await runFactory({
      rootDir: tmp,
      enforceStageGatekeepers: false,
      mockHandler: async (brief) => {
        if (brief.role === "reviewer_standards") {
          return {
            ok: false,
            durationMs: 1,
            summary: "Persistent blocking defect",
            issues: [
              {
                id: `PERSIST-${Date.now()}`,
                axis: "standards",
                severity: "blocking",
                description: "Persistent PII leak",
                evidence: "test",
                status: "open",
              },
            ],
          };
        }
        return { ok: true, durationMs: 1, summary: "Attempted fix" };
      },
    });

    expect(res.status).toBe("BLOCKED");
    expect(res.fixCyclesUsed).toBe(2);
    expect(res.blockedReason).toContain("Circuit breaker tripped");
  });
});
