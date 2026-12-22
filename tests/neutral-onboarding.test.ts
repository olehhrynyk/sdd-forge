import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileProject, setProjectStack } from "../src/compiler.ts";
import { loadProject } from "../src/loader.ts";
import { onboardProject } from "../src/onboard.ts";
import { detectBaseBranch, detectDataSignals, detectTestCommand, pickDrivers } from "../src/repo-detect.ts";
import { validateProjectSchemas } from "../src/typed-validator.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeRepo(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-neutral-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}
const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), "utf8");
const exists = (dir: string, rel: string) => fs.existsSync(path.join(dir, rel));
const isDriftFree = (rootDir: string) => compileProject({ rootDir, checkOnly: true }).ok;

describe("Onboarding a repository that is not a data product", () => {
  test("adds no data files, rules or wording unless asked", () => {
    const dir = makeRepo({ "go.mod": "module shop\n" });
    const res = onboardProject(REPO_ROOT, { target: dir });
    expect(res).toMatchObject({ packs: [], dataSignals: [], testCommand: "go test ./...", title: path.basename(dir) });
    expect(exists(dir, "odps.yaml") || exists(dir, "contracts")).toBe(false);
    const { config, skills } = loadProject(dir);
    expect(config.project.type).toBe("software");
    expect(skills.map((s) => s.name)).not.toContain("sdd-scan");
    for (const rel of [".sdd/constitution.md", ".sdd/glossary.md", "inputs/requirements.md", ".claude/worker.md", "ONBOARDING.md"]) {
      expect({ rel, found: read(dir, rel).match(/odps|odcs|warehouse|data product|backfill|partition/i)?.[0] }).toEqual({ rel, found: undefined });
    }
  });

  test("points data teams to the data packs, and one command switches them on and off again", () => {
    const dir = makeRepo({ "dbt_project.yml": "name: shop\n" });
    expect(onboardProject(REPO_ROOT, { target: dir })).toMatchObject({ packs: [], dataSignals: ["dbt_project.yml"] });

    setProjectStack({ rootDir: dir, packs: ["data-engineering"] });
    const on = loadProject(dir);
    expect(on.activePacks.map((p) => p.id)).toEqual(["data-engineering"]);
    expect(on.config.quality_checks?.etl?.enabled).toBe(true);
    expect(exists(dir, ".claude/skills/sdd-scan/SKILL.md")).toBe(true);
    expect(validateProjectSchemas(dir, { schemasDir: path.join(REPO_ROOT, "schemas") }).ok).toBe(true);
    expect(() => setProjectStack({ rootDir: dir, packs: ["data-enginering"] })).toThrow("Unknown domain pack 'data-enginering'");

    setProjectStack({ rootDir: dir, packs: [] });
    expect(loadProject(dir).config.quality_checks?.etl?.enabled).toBe(false);
    expect(exists(dir, ".claude/skills/sdd-scan")).toBe(false);
    expect(isDriftFree(dir)).toBe(true);
  });

  test("finds the test command, or leaves it open rather than guessing", () => {
    const script = (test: string) => JSON.stringify({ scripts: { test } });
    const cases: Array<[Record<string, string>, string | undefined]> = [
      [{ "package.json": script("vitest"), "pnpm-lock.yaml": "" }, "pnpm test"],
      [{ "package.json": script("jest") }, "npm test"],
      [{ "package.json": script('echo "Error: no test specified" && exit 1') }, undefined],
      [{ "pyproject.toml": '[dependency-groups]\ndev = ["pytest"]\n', "uv.lock": "" }, "uv run pytest"],
      [{ Makefile: "test:\n\tgo test\n", "go.mod": "" }, "make test"],
      [{ gradlew: "", "build.gradle": "" }, "./gradlew test"],
      [{ "Shop.sln": "" }, "dotnet test"],
      [{ "README.md": "" }, undefined],
    ];
    for (const [files, command] of cases) expect([Object.keys(files), detectTestCommand(makeRepo(files))]).toEqual([Object.keys(files), command]);

    const dir = makeRepo();
    onboardProject(REPO_ROOT, { target: dir });
    const { command, required } = (Bun.YAML.parse(read(dir, ".sdd/tools.yaml")) as any).capabilities.test_runner;
    expect({ command, required }).toEqual({ command: "", required: false });
  });

  test("uses the CLIs that are installed and the branch the repository really has", () => {
    const having = (...bins: string[]) => pickDrivers((bin) => bins.includes(bin));
    expect(having("claude", "codex")).toEqual({ driver: "claude-cli", reviewer: "codex-cli" });
    expect(having("claude")).toEqual({ driver: "claude-cli", reviewer: "claude-cli" });
    expect(having("codex", "agy")).toEqual({ driver: "codex-cli", reviewer: "antigravity-cli" });

    const dir = makeRepo();
    Bun.spawnSync(["git", "init", "-q", "-b", "develop"], { cwd: dir });
    expect(detectBaseBranch(dir)).toBe("develop");
    onboardProject(REPO_ROOT, { target: dir });
    expect(loadProject(dir).config.factory?.vcs?.base_branch).toBe("develop");
    expect(detectDataSignals(dir)).toEqual([]);
  });
});

describe("Tools that share AGENTS.md", () => {
  test("Cursor, Copilot, Gemini CLI, OpenCode, Zed and Kiro CLI work from one copy, next to Codex or without it", () => {
    const shared = ["cursor", "copilot", "gemini-cli", "opencode", "zed", "kiro-cli"] as const;
    const dir = makeRepo({
      ".cursor/mcp.json": JSON.stringify({ mcpServers: { ours: { command: "ours" } } }),
      ".gemini/settings.json": JSON.stringify({ theme: "Ours" }),
    });
    onboardProject(REPO_ROOT, { target: dir, runtimes: [...shared] });
    const agents = read(dir, "AGENTS.md");
    expect(agents).toContain("(Cursor, GitHub Copilot, Gemini CLI, OpenCode, Zed, Kiro CLI)");
    expect(agents).toContain("- Cursor, GitHub Copilot, Zed, Kiro CLI: `/sdd-start`");
    expect(agents).toContain("- Gemini CLI, OpenCode: `Follow .agents/skills/sdd-start/SKILL.md`");
    expect(agents).not.toContain("Role Model Policy"); // the model is what the person picked in the tool
    expect(exists(dir, ".agents/skills/sdd-start/SKILL.md")).toBe(true);
    expect(exists(dir, ".claude") || exists(dir, "CLAUDE.md") || exists(dir, ".codex")).toBe(false);

    const servers = (rel: string) => Object.keys(JSON.parse(read(dir, rel)).mcpServers);
    expect(servers(".mcp.json")).toEqual(["sdd_context_graph"]);
    expect(servers(".cursor/mcp.json")).toEqual(["ours", "sdd_context_graph"]);
    expect(servers(".kiro/settings/mcp.json")).toEqual(["sdd_context_graph"]);
    expect(JSON.parse(read(dir, ".gemini/settings.json"))).toMatchObject({ theme: "Ours", context: { fileName: ["AGENTS.md", "GEMINI.md"] } });
    expect(isDriftFree(dir)).toBe(true);

    // Codex joins later without a second copy; the others leave without taking the team's settings along
    setProjectStack({ rootDir: dir, runtimes: ["zed", "codex"] });
    expect(read(dir, "AGENTS.md")).toContain("- Zed: `/sdd-start`\n- OpenAI Codex: `$sdd-start`");
    expect(exists(dir, ".agents/skills/sdd-core/references/codex-tools.md")).toBe(true);
    expect(servers(".cursor/mcp.json")).toEqual(["ours"]);
    expect(JSON.parse(read(dir, ".gemini/settings.json"))).toEqual({ theme: "Ours" });
    expect(isDriftFree(dir)).toBe(true);
  });

  test("a tool can be added to a project that was onboarded without it", () => {
    const dir = makeRepo();
    onboardProject(REPO_ROOT, { target: dir, runtimes: ["claude-code"] });
    expect(() => setProjectStack({ rootDir: dir, runtimes: ["windsurf" as never] })).toThrow(/'windsurf'.*SDD Forge supports: .*cursor/s);
    expect(setProjectStack({ rootDir: dir, runtimes: ["claude-code", "cursor"] }).selectedRuntimes).toEqual(["claude-code", "cursor"]);
    expect(loadProject(dir).config.adapters.runtimes.find((r) => r.id === "cursor")).toEqual({
      id: "cursor",
      enabled: true,
      adapter_spec: "@sdd/adapters/runtimes/cursor.yaml",
    });
    expect(validateProjectSchemas(dir, { schemasDir: path.join(REPO_ROOT, "schemas") }).ok).toBe(true);
  });
});
