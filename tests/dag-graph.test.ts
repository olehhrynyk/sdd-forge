import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildExecutionDag, writeExecutionDag } from "../src/dag-graph.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = createTempStarterRepo("sdd-dag-test-");
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Opt-In Execution DAG (--dag) of Agents, Tasks, Skills & Gates", () => {
  test("default CLI status command does NOT generate any execution DAG files", () => {
    const dir = createTempRepo();
    const proc = Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "status", "--root", dir], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    expect(fs.existsSync(path.join(dir, ".sdd/audit/execution-dag.md"))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".sdd/audit/execution-dag.html"))).toBe(false);
  });

  test("passing --dag generates Mermaid Markdown & self-contained HTML DAG with agents, tasks, skills, and gates", () => {
    const dir = createTempRepo();
    const proc = Bun.spawnSync(
      [process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "status", "--dag", "--root", dir],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);

    const mdPath = path.join(dir, ".sdd/audit/execution-dag.md");
    const htmlPath = path.join(dir, ".sdd/audit/execution-dag.html");
    expect(fs.existsSync(mdPath)).toBe(true);
    expect(fs.existsSync(htmlPath)).toBe(true);

    const md = fs.readFileSync(mdPath, "utf8");
    const html = fs.readFileSync(htmlPath, "utf8");

    // Mermaid graph structure
    expect(md).toContain("```mermaid");
    expect(md).toContain("flowchart LR");
    // Agents & models
    expect(md).toContain("AG_explainer");
    expect(md).toContain("AG_implementer");
    expect(md).toContain("AG_reviewer_standards");
    expect(md).toContain("AG_reviewer_spec");
    // Core + Domain Pack + Upstream skills
    expect(md).toContain("sdd-explainer");
    expect(md).toContain("sdd-planner");
    expect(md).toContain("sdd-reconcile");
    expect(md).toContain("tdd");
    expect(md).toContain("grilling");
    // Task dependency edges
    expect(md).toContain("TK_T_01 -->");
    expect(md).toContain("TK_T_02");
    expect(md).toContain("TK_T_03");
    // HTML contains offline wave board + mermaid source
    expect(html).toContain("Task Execution Waves");
    expect(html).toContain("flowchart LR");
  });

  test("buildExecutionDag accurately captures executed agents & skills from factory timeline and audit log", () => {
    const dir = createTempRepo();
    fs.mkdirSync(path.join(dir, ".sdd/audit"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".sdd/audit/factory-timeline.json"),
      JSON.stringify({
        runId: "factory-test",
        timeline: [
          {
            step: 1,
            action: "WAVE_1_TASK",
            role: "implementer",
            model: "claude-sonnet-4-6",
            taskId: "T-01",
            verdict: "PASS",
            durationMs: 12,
            summary: "ok",
          },
          {
            step: 2,
            action: "REVIEW_STANDARDS(cycle=1)",
            role: "reviewer_standards",
            model: "claude-sonnet-4-6",
            verdict: "PASS",
            durationMs: 8,
            summary: "ok",
          },
        ],
      }),
      "utf8",
    );

    const project = loadProject(dir);
    const dag = buildExecutionDag(project);
    expect(dag.summary.agentsExecuted).toBeGreaterThanOrEqual(5);
    expect(dag.summary.skillsExecuted).toBeGreaterThanOrEqual(4);
    expect(dag.nodes.find((n) => n.id === "AG_reviewer_standards")?.status).toBe("executed");

    const written = writeExecutionDag(project, "reports/custom-dag");
    expect(written.mdPath).toBe("reports/custom-dag.md");
    expect(written.htmlPath).toBe("reports/custom-dag.html");
    expect(fs.existsSync(path.join(dir, "reports/custom-dag.md"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "reports/custom-dag.html"))).toBe(true);
  });
});
