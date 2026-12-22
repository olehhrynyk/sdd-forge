import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CompileConflictError, compileProject, setProjectStack } from "../src/compiler.ts";
import { mergeJsonEntries, removeJsonEntries } from "../src/managed-files.ts";
import { onboardProject } from "../src/onboard.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeRepo(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-managed-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) write(dir, rel, content);
  return dir;
}
const write = (dir: string, rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
};
const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), "utf8");
const readJson = (dir: string, rel: string) => JSON.parse(read(dir, rel));

/** Every file and link below `dir`, so tests can assert "exactly as it was". */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const rel = path.relative(dir, full);
    if (entry.isSymbolicLink()) out[rel] = `-> ${fs.readlinkSync(full)}`;
    else out[rel] = entry.isDirectory() ? "dir" : fs.readFileSync(full, "utf8");
  }
  return out;
}

const onboard = (target: string, extra: Record<string, unknown> = {}, options?: Parameters<typeof onboardProject>[2]) =>
  onboardProject(REPO_ROOT, { target, packs: ["backend-api"], ...extra }, options);

const TEAM_SETUP = {
  "CLAUDE.md": "# Team rules\n\nAlways use pnpm.\n",
  "AGENTS.md": "# Agent rules\n",
  "openspec/project.md": "# Our project\n",
  "ONBOARDING.md": "# How we onboard people\n",
  ".claude/settings.json": JSON.stringify({
    permissions: { deny: ["Bash(rm -rf*)"] },
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "our-guard.sh" }] }] },
  }),
  ".mcp.json": JSON.stringify({ mcpServers: { "our-db": { command: "our-mcp" } } }),
};

describe("Onboarding a repository that already has its own setup", () => {
  test("keeps every team file, adds ours next to it, and stays drift-free", () => {
    const dir = makeRepo(TEAM_SETUP);
    const res = onboard(dir);

    for (const rel of ["CLAUDE.md", "AGENTS.md", "openspec/project.md"]) {
      expect(read(dir, rel).startsWith(TEAM_SETUP[rel as keyof typeof TEAM_SETUP].trimEnd())).toBe(true);
      expect(read(dir, rel)).toContain(`SDD-FORGE:BEGIN ${rel}`);
    }
    const settings = readJson(dir, ".claude/settings.json");
    expect(settings.permissions).toEqual({ deny: ["Bash(rm -rf*)"] });
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe("our-guard.sh");
    expect(JSON.stringify(settings.hooks.PreToolUse)).toContain("sdd-pre-tool-use.sh");
    expect(Object.keys(readJson(dir, ".mcp.json").mcpServers)).toEqual(["our-db", "sdd_context_graph"]);
    expect(read(dir, "ONBOARDING.md")).toBe(TEAM_SETUP["ONBOARDING.md"]);
    expect(res.onboardingGuidePath.endsWith(".sdd/ONBOARDING.md")).toBe(true);

    expect(res.backedUp.sort()).toEqual([".claude/settings.json", ".mcp.json", "AGENTS.md", "CLAUDE.md", "openspec/project.md"]);
    expect(read(dir, `${res.backupDir}/CLAUDE.md`)).toBe(TEAM_SETUP["CLAUDE.md"]);
    expect(read(dir, ".sdd/backup/.gitignore")).toBe("*\n");
    expect(compileProject({ rootDir: dir, checkOnly: true }).drifted).toEqual([]);

    const again = compileProject({ rootDir: dir });
    expect([again.updated, again.backedUp]).toEqual([[], []]);
  });

  test("a dry run writes nothing and reports what would happen", () => {
    const dir = makeRepo(TEAM_SETUP);
    const before = snapshot(dir);
    const res = onboard(dir, {}, { dryRun: true });
    expect(snapshot(dir)).toEqual(before);
    expect(res.dryRun).toBe(true);
    expect(res.compiled.joined).toContain("CLAUDE.md");
    expect(res.scaffolded).toContain(".sdd/config.yaml");
    expect(res.compiled.created.length).toBeGreaterThan(20);

    const missing = path.join(dir, "does-not-exist-yet");
    onboard(missing, {}, { dryRun: true });
    expect(fs.existsSync(missing)).toBe(false);
  });

  test("CLAUDE.md symlinked to AGENTS.md keeps the link, the text and both blocks", () => {
    const dir = makeRepo({ "AGENTS.md": "# Shared rules\n" });
    fs.symlinkSync("AGENTS.md", path.join(dir, "CLAUDE.md"));
    onboard(dir);
    expect(fs.readlinkSync(path.join(dir, "CLAUDE.md"))).toBe("AGENTS.md");
    const text = read(dir, "AGENTS.md");
    expect(text).toContain("# Shared rules");
    expect(text).toContain("SDD-FORGE:BEGIN AGENTS.md");
    expect(text).toContain("SDD-FORGE:BEGIN CLAUDE.md");
    expect(compileProject({ rootDir: dir, checkOnly: true }).drifted).toEqual([]);
  });

  test("anything that cannot be merged stops onboarding before the first write", () => {
    const outside = makeRepo({ "rules.md": "shared across repos\n" });
    const cases: Array<[string, (dir: string) => void, RegExp]> = [
      ["foreign file at a path we need", (d) => write(d, ".claude/commands/sdd-start.md", "ours\n"), /sdd-start\.md: it already exists/],
      ["settings with comments", (d) => write(d, ".claude/settings.json", '{ // note\n "a": 1 }\n'), /settings\.json: it is not plain JSON/],
      ["damaged markers", (d) => write(d, "CLAUDE.md", "<!-- SDD-FORGE:BEGIN CLAUDE.md x -->\ntext\n"), /CLAUDE\.md: its SDD-FORGE/],
      ["link out of the repository", (d) => fs.symlinkSync(path.join(outside, "rules.md"), path.join(d, "CLAUDE.md")), /CLAUDE\.md: it is a link that leads outside/],
    ];
    for (const [, arrange, message] of cases) {
      const dir = makeRepo({ "src/app.ts": "app\n" });
      arrange(dir);
      const before = snapshot(dir);
      expect(() => onboard(dir)).toThrow(message);
      expect(snapshot(dir)).toEqual(before);
    }

    const dir = makeRepo({ ".claude/commands/sdd-start.md": "ours\n", ".claude/settings.json": "{ // note\n}\n" });
    const res = onboard(dir, {}, { replaceExisting: true });
    expect(read(dir, `${res.backupDir}/.claude/commands/sdd-start.md`)).toBe("ours\n");
    expect(read(dir, `${res.backupDir}/.claude/settings.json`)).toContain("// note");

    const linked = makeRepo();
    fs.symlinkSync(path.join(outside, "rules.md"), path.join(linked, "CLAUDE.md"));
    expect(() => onboard(linked, {}, { replaceExisting: true })).toThrow(CompileConflictError);
    expect(read(outside, "rules.md")).toBe("shared across repos\n");
  });

  test("invalid settings and failures halfway leave the repository untouched, so a retry works", () => {
    const dir = makeRepo(TEAM_SETUP);
    const before = snapshot(dir);
    expect(() => onboard(dir, { runtimes: ["windsurf"] })).toThrow(/runtimes: unsupported value 'windsurf'. Available: all, claude-code/);
    expect(() => onboard(dir, { project_type: "generic" })).toThrow(/project_type: unsupported value 'generic'/);
    expect(() => onboard(dir, { governence_profile: "fast" })).toThrow(/unknown setting 'governence_profile'/);
    expect(() => onboard(dir, { factory: { rung: "draft" } })).toThrow(/unknown setting 'factory.rung'/);
    expect(() => onboard(dir, { requirements_file: "nope.md" })).toThrow(/Requirements file not found/);
    expect(snapshot(dir)).toEqual(before);

    // `.codex` is a file, so creating `.codex/hooks/` fails after most files have been written
    write(dir, ".codex", "not a directory\n");
    const withObstacle = snapshot(dir);
    expect(() => onboard(dir)).toThrow();
    expect(snapshot(dir)).toEqual(withObstacle);

    fs.rmSync(path.join(dir, ".codex"));
    expect(onboard(dir).ok).toBe(true);
  });

  test("--force keeps a copy of the project state it resets", () => {
    const dir = makeRepo();
    onboard(dir);
    write(dir, ".sdd/context.yaml", `${read(dir, ".sdd/context.yaml")}# months of decisions\n`);
    write(dir, ".sdd/constitution.md", "# Our constitution\n");
    expect(() => onboard(dir)).toThrow(/already onboarded/);
    const res = onboard(dir, { force: true });
    expect(read(dir, `${res.backupDir}/.sdd/context.yaml`)).toContain("months of decisions");
    expect(read(dir, `${res.backupDir}/.sdd/constitution.md`)).toBe("# Our constitution\n");
  });
});

describe("Compiling over hand edits", () => {
  const compiled = () => {
    const dir = createTempStarterRepo("sdd-managed-");
    tempDirs.push(dir);
    compileProject({ rootDir: dir });
    return dir;
  };

  test("text outside the managed block survives; edits inside it are drift and are backed up", () => {
    const dir = compiled();
    write(dir, "CLAUDE.md", `# Mine\n\n${read(dir, "CLAUDE.md")}\nAlso mine\n`);
    expect(compileProject({ rootDir: dir, checkOnly: true }).ok).toBe(true);

    write(dir, "CLAUDE.md", read(dir, "CLAUDE.md").replace("<!-- SDD-FORGE:END", "sneaky\n<!-- SDD-FORGE:END"));
    expect(compileProject({ rootDir: dir, checkOnly: true }).drifted).toEqual([{ path: "CLAUDE.md", reason: "stale" }]);
    const res = compileProject({ rootDir: dir });
    expect(read(dir, `${res.backupDir}/CLAUDE.md`)).toContain("sneaky");
    expect(read(dir, "CLAUDE.md")).not.toContain("sneaky");
    expect(read(dir, "CLAUDE.md").startsWith("# Mine\n")).toBe(true);
    expect(read(dir, "CLAUDE.md")).toContain("Also mine");
  });

  test("switching tools removes only our part and keeps a copy of files we generated but someone edited", () => {
    const dir = compiled();
    write(dir, "AGENTS.md", `${read(dir, "AGENTS.md")}\nTeam note\n`);
    write(dir, ".agents/skills/sdd-start/SKILL.md", "customised\n");
    const settings = readJson(dir, ".claude/settings.json");
    write(dir, ".claude/settings.json", JSON.stringify({ ...settings, permissions: { allow: ["Bash(ls)"] } }));
    write(dir, ".sdd/config.yaml", `# why we chose this\n${read(dir, ".sdd/config.yaml")}`);

    const res = setProjectStack({ rootDir: dir, runtimes: ["antigravity"], specEngines: ["openspec"] });
    expect(read(dir, "AGENTS.md").trim()).toBe("Team note");
    expect(readJson(dir, ".claude/settings.json")).toEqual({ permissions: { allow: ["Bash(ls)"] } });
    expect(fs.existsSync(path.join(dir, "CLAUDE.md"))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".agents"))).toBe(false);
    expect(read(dir, `${res.backupDir}/.agents/skills/sdd-start/SKILL.md`)).toBe("customised\n");
    expect(read(dir, `${res.backupDir}/.sdd/config.yaml`)).toContain("# why we chose this");
  });

  test("a stack switch that hits a conflict changes nothing, not even the config", () => {
    const dir = compiled();
    setProjectStack({ rootDir: dir, runtimes: ["codex"] });
    write(dir, ".claude/commands/sdd-start.md", "someone else's\n");
    const before = snapshot(dir);
    expect(() => setProjectStack({ rootDir: dir, runtimes: ["claude-code"] })).toThrow(CompileConflictError);
    expect(snapshot(dir)).toEqual(before);
  });

  test("a team's own skill with the same name as one of ours wins as a whole", () => {
    const dir = createTempStarterRepo("sdd-managed-skill-");
    tempDirs.push(dir);
    write(dir, ".claude/skills/tdd/SKILL.md", "---\nname: tdd\n---\nOur own TDD\n");
    const res = compileProject({ rootDir: dir });
    expect(fs.readdirSync(path.join(dir, ".claude/skills/tdd"))).toEqual(["SKILL.md"]);
    expect(read(dir, ".claude/skills/tdd/SKILL.md")).toContain("Our own TDD");
    expect(res.notices.some((n) => n.includes("Kept your .claude/skills/tdd"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".agents/skills/tdd/SKILL.md"))).toBe(true);
    expect(compileProject({ rootDir: dir, checkOnly: true }).ok).toBe(true);
  });

  test("projects compiled by an older version upgrade cleanly", () => {
    const dir = compiled();
    // Older versions wrote whole files without markers and a manifest without hashes
    const strip = (text: string) => text.replace(/^<!-- SDD-FORGE:.*-->\n/gm, "");
    for (const rel of ["CLAUDE.md", "AGENTS.md", "GEMINI.md"]) write(dir, rel, strip(read(dir, rel)));
    const { hashes: _h, merged: _m, ...legacy } = readJson(dir, ".sdd/.compile-manifest.json");
    write(dir, ".sdd/.compile-manifest.json", JSON.stringify(legacy));
    const settings = { $comment: "GENERATED BY sdd-framework; DO NOT HAND-EDIT", ...readJson(dir, ".claude/settings.json") };
    write(dir, ".claude/settings.json", JSON.stringify({ ...settings, permissions: { allow: ["Bash(ls)"] } }));

    const res = compileProject({ rootDir: dir });
    expect(res.joined).toEqual([]);
    expect(res.backedUp).toEqual([]);
    expect(read(dir, "CLAUDE.md").split("SDD-FORGE:BEGIN").length).toBe(2);
    const { $comment, permissions } = readJson(dir, ".claude/settings.json");
    expect([$comment, permissions]).toEqual([undefined, { allow: ["Bash(ls)"] }]);
    expect(compileProject({ rootDir: dir, checkOnly: true }).ok).toBe(true);
  });
});

describe("Merging entries into shared JSON", () => {
  const file = ".mcp.json";
  const ours = (args: string[]) => ({ mcpServers: { graph: { command: "graph", args } } });

  test("updates our entry, never blends it with a same-named one, and removes exactly what was added", () => {
    const team = { mcpServers: { db: { command: "db" } }, other: true };
    const first = mergeJsonEntries(file, team, ours(["v1"]), {});
    expect(first.merged).toEqual({ mcpServers: { db: { command: "db" }, graph: { command: "graph", args: ["v1"] } }, other: true });

    const second = mergeJsonEntries(file, first.merged, ours(["v2"]), first.added);
    expect(second.merged.mcpServers).toEqual({ db: { command: "db" }, graph: { command: "graph", args: ["v2"] } });
    expect(removeJsonEntries(file, second.merged, second.added)).toEqual(team);
    expect(removeJsonEntries(file, ours(["v2"]), second.added)).toBeNull();

    const clash = mergeJsonEntries(file, { mcpServers: { graph: { command: "theirs" } } }, ours(["v1"]), {});
    expect(clash.merged).toEqual({ mcpServers: { graph: { command: "theirs" } } });
    expect(clash.clashes).toEqual(["mcpServers.graph"]);
    expect(clash.added).toEqual({});
  });
});
