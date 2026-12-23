import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { compileProject, setProjectStack } from "../src/compiler.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = createTempStarterRepo("sdd-runners-");
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Pluggable Orchestrator Runners (local | kestra | symphony | all)", () => {
  test("defaults to local runner (no Kestra/Symphony files emitted)", () => {
    const tmp = createTempRepo();
    const res = compileProject({ rootDir: tmp });
    expect(res.selectedFactoryRunners).toEqual(["local"]);
    expect(fs.existsSync(path.join(tmp, ".kestra/sdd-factory.yaml"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, "WORKFLOW.md"))).toBe(false);
  });

  test("switching factory.runner between kestra, symphony, all, and local emits valid artifacts and prunes deselected ones", () => {
    const tmp = createTempRepo();

    // 1. Kestra runner -> valid YAML with Pause gates, Q&A form, LoopUntil, and autonomous branch
    const kestraRes = setProjectStack({ rootDir: tmp, factory: "headless", factoryRunner: "kestra" });
    expect(kestraRes.selectedFactoryRunners).toEqual(["kestra"]);
    const kestraPath = path.join(tmp, ".kestra/sdd-factory.yaml");
    expect(fs.existsSync(kestraPath)).toBe(true);
    expect(fs.existsSync(path.join(tmp, "WORKFLOW.md"))).toBe(false);

    const kestraRaw = fs.readFileSync(kestraPath, "utf8");
    const kestraParsed = Bun.YAML.parse(kestraRaw) as Record<string, any>;
    expect(kestraParsed.id).toBe("sdd-factory-example-sdd-project");
    expect(kestraParsed.namespace).toBe("sdd.example-sdd-project");
    expect(Array.isArray(kestraParsed.inputs)).toBe(true);
    expect(kestraRaw).toContain("io.kestra.plugin.core.flow.Pause");
    expect(kestraRaw).toContain("io.kestra.plugin.core.flow.LoopUntil");
    expect(kestraRaw).toContain("answers_json");
    expect(kestraRaw).toContain("openhands");
    expect(kestraRaw).toContain("openhands_model");
    expect(kestraRaw).toContain("SDD_OPENHANDS_SERVER_URL");
    expect(kestraRaw).toContain("docs --initiative");
    expect(compileProject({ rootDir: tmp, checkOnly: true }).ok).toBe(true);

    // `--preset` wins over the project's own efforts and time limits, so it is only passed on when a person picks one
    const presetInput = (raw: string) => (Bun.YAML.parse(raw) as Record<string, any>).inputs.find((i: { id: string }) => i.id === "preset").defaults;
    expect(kestraParsed.variables.common_flags).toContain("{{ inputs.preset == 'project' ? '' : ('--preset ' ~ inputs.preset) }}");
    expect(presetInput(kestraRaw)).toBe("prod"); // The project has none
    const configPath = path.join(tmp, ".sdd/config.yaml");
    const config = Bun.YAML.parse(fs.readFileSync(configPath, "utf8")) as Record<string, any>;
    config.factory.preset = "demo";
    config.factory.budgets = { max_wall_minutes: 180, per_worker_timeout_ms: 1_200_000 };
    fs.writeFileSync(configPath, Bun.YAML.stringify(config, null, 2), "utf8");
    compileProject({ rootDir: tmp });
    const withPreset = fs.readFileSync(kestraPath, "utf8");
    expect(presetInput(withPreset)).toBe("project");
    expect(withPreset).toContain("timeout: PT200M"); // The run's 180 and one agent more

    // 2. Symphony runner -> valid WORKFLOW.md frontmatter + SDD prompt, and prunes .kestra/
    const symphRes = setProjectStack({ rootDir: tmp, factoryRunner: "symphony" });
    expect(symphRes.selectedFactoryRunners).toEqual(["symphony"]);
    const workflowPath = path.join(tmp, "WORKFLOW.md");
    expect(fs.existsSync(workflowPath)).toBe(true);
    expect(fs.existsSync(kestraPath)).toBe(false);
    expect(symphRes.pruned).toContain(".kestra/sdd-factory.yaml");

    const wfRaw = fs.readFileSync(workflowPath, "utf8");
    const fmMatch = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(wfRaw);
    expect(fmMatch).not.toBeNull();
    const frontmatter = Bun.YAML.parse(fmMatch![1]) as Record<string, any>;
    expect(frontmatter.tracker.project_slug).toBe("example-sdd-project");
    expect(frontmatter.workspace.root).toBe(".sdd/symphony-workspaces");
    expect(frontmatter.agent.max_concurrent_agents).toBeGreaterThan(0);
    expect(fmMatch![2]).toContain("{{ issue.identifier }}");
    expect(fmMatch![2]).toContain("sqlite_readonly_mcp");
    expect(compileProject({ rootDir: tmp, checkOnly: true }).ok).toBe(true);

    // 3. All runners -> emits both .kestra/sdd-factory.yaml and WORKFLOW.md
    const allRes = setProjectStack({ rootDir: tmp, factoryRunner: "all" });
    expect(allRes.selectedFactoryRunners).toEqual(["local", "kestra", "symphony"]);
    expect(fs.existsSync(kestraPath)).toBe(true);
    expect(fs.existsSync(workflowPath)).toBe(true);
    expect(compileProject({ rootDir: tmp, checkOnly: true }).ok).toBe(true);

    // 4. Back to local -> prunes both external runner exports cleanly
    const localRes = setProjectStack({ rootDir: tmp, factoryRunner: "local" });
    expect(localRes.selectedFactoryRunners).toEqual(["local"]);
    expect(fs.existsSync(kestraPath)).toBe(false);
    expect(fs.existsSync(workflowPath)).toBe(false);
    expect(localRes.pruned).toContain(".kestra/sdd-factory.yaml");
    expect(localRes.pruned).toContain("WORKFLOW.md");
    expect(compileProject({ rootDir: tmp, checkOnly: true }).ok).toBe(true);
  });
});
