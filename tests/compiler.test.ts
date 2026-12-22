import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileProject, setProjectStack, syncProject } from "../src/compiler.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function createTempProjectCopy(): string {
  const tmp = createTempStarterRepo("sdd-test-");
  tempDirs.push(tmp);
  return tmp;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("SDD Compiler & Sync Engine", () => {
  test("compiles canonical .sdd/ into Claude Code, Codex, OpenSpec, GitHub Spec Kit, and Kiro", () => {
    const tmp = createTempProjectCopy();
    const res = compileProject({ rootDir: tmp });

    expect(res.ok).toBe(true);
    expect(res.created.length).toBeGreaterThan(25);

    // Claude Code runtime outputs
    expect(fs.existsSync(path.join(tmp, "CLAUDE.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".claude/commands/sdd-spec.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".claude/skills/sdd-scan/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".claude/hooks/sdd-session-start.sh"))).toBe(true);

    // Codex runtime outputs
    expect(fs.existsSync(path.join(tmp, "AGENTS.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".agents/skills/sdd-reconcile/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".agents/skills/sdd-core/references/codex-tools.md"))).toBe(true);

    // Google Antigravity (agy) runtime outputs
    expect(fs.existsSync(path.join(tmp, "GEMINI.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".agent/skills/sdd-reconcile/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".agent/worker.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".agent/skills/sdd-core/references/antigravity-tools.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".agent/hooks/sdd-session-start.sh"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".agent/hooks/sdd-pre-tool-use.sh"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".agent/hooks.json"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".agent/plugins/sdd/plugin.json"))).toBe(true);
    const agyHooks = JSON.parse(fs.readFileSync(path.join(tmp, ".agent/hooks.json"), "utf8"));
    expect(agyHooks["sdd-guard"].PreToolUse[0].matcher).toBe("write_file|edit_file");

    // OpenSpec outputs
    const openSpecDelta = fs.readFileSync(
      path.join(tmp, "openspec/changes/example-sdd-project/specs/customer-orders/spec.md"),
      "utf8",
    );
    expect(openSpecDelta).toContain("## ADDED Requirements");
    expect(openSpecDelta).toContain("- **GIVEN**");

    // GitHub Spec Kit outputs
    expect(fs.existsSync(path.join(tmp, ".specify/constitution.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, "specs/example-sdd-project/plan.md"))).toBe(true);

    // Kiro outputs (EARS + steering frontmatter + waves)
    const kiroReqs = fs.readFileSync(
      path.join(tmp, ".kiro/specs/example-sdd-project/requirements.md"),
      "utf8",
    );
    expect(kiroReqs).toContain("WHEN ");
    expect(kiroReqs).toContain("THE SYSTEM SHALL");
    const kiroSteering = fs.readFileSync(path.join(tmp, ".kiro/steering/tech.md"), "utf8");
    expect(kiroSteering).toContain("inclusion: always");
  });

  test("compile --check passes when fresh and detects both stale edits and deleted files", () => {
    const tmp = createTempProjectCopy();
    compileProject({ rootDir: tmp });

    const cleanCheck = compileProject({ rootDir: tmp, checkOnly: true });
    expect(cleanCheck.ok).toBe(true);
    expect(cleanCheck.drifted).toHaveLength(0);

    // Tamper with generated files + delete another
    fs.writeFileSync(path.join(tmp, "AGENTS.md"), fs.readFileSync(path.join(tmp, "AGENTS.md"), "utf8").replace("<!-- SDD-FORGE:END", "hand edit\n<!-- SDD-FORGE:END"));
    fs.appendFileSync(path.join(tmp, ".agents/worker.md"), "\n# hand edit\n");
    fs.rmSync(path.join(tmp, ".specify/constitution.md"));

    const driftCheck = compileProject({ rootDir: tmp, checkOnly: true });
    expect(driftCheck.ok).toBe(false);
    expect(driftCheck.drifted).toContainEqual({ path: "AGENTS.md", reason: "stale" });
    expect(driftCheck.drifted).toContainEqual({ path: ".agents/worker.md", reason: "stale" });
    expect(driftCheck.drifted).toContainEqual({ path: ".specify/constitution.md", reason: "missing" });
  });

  test("sync updates .sdd/context.yaml tasks from Spec Engine checkboxes and advances ready frontier", () => {
    const tmp = createTempProjectCopy();
    compileProject({ rootDir: tmp });

    // Mark T-01 complete in OpenSpec tasks.md
    const tasksFile = path.join(tmp, "openspec/changes/example-sdd-project/tasks.md");
    const updatedMd = fs.readFileSync(tasksFile, "utf8").replace("- [ ] T-01:", "- [x] T-01:");
    fs.writeFileSync(tasksFile, updatedMd, "utf8");

    const syncRes = syncProject({ rootDir: tmp, engineId: "openspec" });
    expect(syncRes.updatedTaskIds).toContain("T-01");
    expect(syncRes.updatedTaskIds).toContain("T-02");
    expect(syncRes.doneCount).toBe(1);
    expect(syncRes.readyCount).toBe(1);

    // Reload context.yaml from disk to verify persistence
    const reloaded = loadProject(tmp);
    const byId = new Map(reloaded.context.tasks.map((t) => [t.id, t.status]));
    expect(byId.get("T-01")).toBe("done");
    expect(byId.get("T-02")).toBe("ready");
    expect(byId.get("T-03")).toBe("pending");
  });

  test("toggling Domain Packs from data-engineering to backend-api swaps emitted skills across all runtimes", () => {
    const tmp = createTempProjectCopy();
    const cfgPath = path.join(tmp, ".sdd/config.yaml");
    const cfgRaw = fs.readFileSync(cfgPath, "utf8");
    const swapped = cfgRaw
      .replace('id: "data-engineering"\n    path: "skills/packs/data-engineering/pack.yaml"\n    enabled: true',
               'id: "data-engineering"\n    path: "skills/packs/data-engineering/pack.yaml"\n    enabled: false')
      .replace('id: "backend-api"\n    path: "skills/packs/backend-api/pack.yaml"\n    enabled: false',
               'id: "backend-api"\n    path: "skills/packs/backend-api/pack.yaml"\n    enabled: true');
    fs.writeFileSync(cfgPath, swapped, "utf8");

    const res = compileProject({ rootDir: tmp });
    expect(res.ok).toBe(true);

    // Backend API pack skills emitted for both Claude Code and Codex
    expect(fs.existsSync(path.join(tmp, ".claude/skills/sdd-api-scan/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".claude/skills/sdd-smoke-verify/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".agents/skills/sdd-api-scan/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".agents/skills/sdd-smoke-verify/SKILL.md"))).toBe(true);

    // Disabled data-engineering pack skills NOT emitted
    expect(fs.existsSync(path.join(tmp, ".claude/skills/sdd-scan/SKILL.md"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, ".agents/skills/sdd-reconcile/SKILL.md"))).toBe(false);

    const agentsMd = fs.readFileSync(path.join(tmp, "AGENTS.md"), "utf8");
    expect(agentsMd).toContain("Backend API & Microservices Pack");
    expect(agentsMd).not.toContain("Data Engineering & Data Products Pack");
  });

  test("Kiro adapter groups concurrent diamond DAG branches into parallel waves", () => {
    const tmp = createTempProjectCopy();
    const ctxPath = path.join(tmp, ".sdd/context.yaml");
    const proj = loadProject(tmp);
    proj.context.tasks = [
      { id: "T-01", title: "Root prefactor", slice_type: "prefactor", status: "ready", blocked_by: [], output_paths: ["a.ts"] },
      { id: "T-02", title: "Branch A", slice_type: "vertical_slice", status: "pending", blocked_by: ["T-01"], output_paths: ["b.ts"] },
      { id: "T-03", title: "Branch B", slice_type: "vertical_slice", status: "pending", blocked_by: ["T-01"], output_paths: ["c.ts"] },
      { id: "T-04", title: "Join verify", slice_type: "verification", status: "pending", blocked_by: ["T-02", "T-03"], output_paths: ["d.ts"] },
    ];
    fs.writeFileSync(ctxPath, Bun.YAML.stringify(proj.context, null, 2), "utf8");

    compileProject({ rootDir: tmp });
    const kiroTasks = fs.readFileSync(path.join(tmp, ".kiro/specs/example-sdd-project/tasks.md"), "utf8");
    expect(kiroTasks).toContain("## Wave 1");
    expect(kiroTasks).toContain("## Wave 2");
    expect(kiroTasks).toContain("## Wave 3");
    // Wave 2 should hold both T-02 and T-03 concurrently
    const wave2Block = kiroTasks.split("## Wave 2")[1].split("## Wave 3")[0];
    expect(wave2Block).toContain("T-02:");
    expect(wave2Block).toContain("T-03:");
  });

  test("configurable stack defaults to all and cleanly prunes deselected tools when restricted", () => {
    const tmp = createTempProjectCopy();

    // 1. Default stack: "all" emits Claude Code + Codex + Antigravity + OpenSpec + GitHub Spec Kit + Kiro
    const allRes = compileProject({ rootDir: tmp });
    expect(allRes.selectedRuntimes).toEqual(["claude-code", "codex", "antigravity"]);
    expect(allRes.selectedSpecEngines).toEqual(["openspec", "github-speckit", "kiro"]);
    expect(fs.existsSync(path.join(tmp, "CLAUDE.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, "AGENTS.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, "GEMINI.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".kiro/specs/example-sdd-project/requirements.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".specify/constitution.md"))).toBe(true);

    // 2. Restrict stack to Claude Code + OpenSpec ONLY -> prunes Codex, Antigravity, Spec Kit, and Kiro!
    const claudeOpenSpec = setProjectStack({
      rootDir: tmp,
      runtimes: ["claude-code"],
      specEngines: ["openspec"],
    });
    expect(claudeOpenSpec.selectedRuntimes).toEqual(["claude-code"]);
    expect(claudeOpenSpec.selectedSpecEngines).toEqual(["openspec"]);
    expect(claudeOpenSpec.pruned.length).toBeGreaterThan(20);
    expect(fs.existsSync(path.join(tmp, "CLAUDE.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, "openspec/project.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, ".agents"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, "GEMINI.md"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, ".agent"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, ".kiro"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, ".specify"))).toBe(false);
    expect(compileProject({ rootDir: tmp, checkOnly: true }).ok).toBe(true);

    // 3. Switch stack to Antigravity + OpenSpec ONLY -> emits GEMINI.md + .agent/ and prunes Claude Code + Codex!
    const agyOpenSpec = setProjectStack({
      rootDir: tmp,
      runtimes: ["antigravity"],
      specEngines: ["openspec"],
    });
    expect(agyOpenSpec.selectedRuntimes).toEqual(["antigravity"]);
    expect(fs.existsSync(path.join(tmp, "GEMINI.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".agent/hooks.json"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, "CLAUDE.md"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, "AGENTS.md"))).toBe(false);
    expect(compileProject({ rootDir: tmp, checkOnly: true }).ok).toBe(true);

    // 4. Switch stack to Codex + Kiro ONLY -> prunes Antigravity + OpenSpec!
    const codexKiro = setProjectStack({
      rootDir: tmp,
      runtimes: ["codex"],
      specEngines: ["kiro"],
    });
    expect(codexKiro.selectedRuntimes).toEqual(["codex"]);
    expect(codexKiro.selectedSpecEngines).toEqual(["kiro"]);
    expect(fs.existsSync(path.join(tmp, "AGENTS.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".kiro/specs/example-sdd-project/requirements.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, "CLAUDE.md"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, "GEMINI.md"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, ".agent"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, "openspec"))).toBe(false);
    expect(compileProject({ rootDir: tmp, checkOnly: true }).ok).toBe(true);
  });
});
