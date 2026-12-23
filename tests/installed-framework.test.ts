import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileProject } from "../src/compiler.ts";
import { toInstalledCommands, toInstalledText } from "../src/framework.ts";
import { loadProject, resolveActiveProjectRoot } from "../src/loader.ts";
import { onboardProject } from "../src/onboard.ts";
import { validateProjectSchemas } from "../src/typed-validator.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";

let base: string;
let installed: string;
let repo: string;
let clone: string;
let env: Record<string, string>;

/** Runs a command the way a user would: no access to this checkout, only what an install put on PATH. */
function run(cwd: string, command: string[], extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawnSync(command, { cwd, env: { ...env, ...extraEnv }, stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
}
const sdd = (cwd: string, ...args: string[]) => run(cwd, ["sdd", ...args]);

function filesOf(dir: string): Array<{ rel: string; text: string }> {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && !path.relative(dir, e.parentPath).split(path.sep).includes(".git"))
    .map((e) => path.join(e.parentPath, e.name))
    .map((full) => ({ rel: path.relative(dir, full), text: fs.readFileSync(full, "utf8") }));
}

beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-installed-"));
  // A copy at another location stands in for a global install; the checkout itself must not be needed
  installed = path.join(base, "lib/sdd-forge");
  for (const entry of ["src", "skills", "adapters", "schemas", "templates", "assets", "scripts", "package.json", ".sdd/upstream.yaml"]) {
    fs.cpSync(path.join(REPO_ROOT, entry), path.join(installed, entry), { recursive: true });
  }
  const bin = path.join(base, "bin");
  fs.mkdirSync(bin);
  fs.symlinkSync(path.join(installed, "src/cli.ts"), path.join(bin, "sdd"));
  fs.symlinkSync(process.execPath, path.join(bin, "bun"));
  env = {
    PATH: [bin, "/usr/bin", "/bin"].join(path.delimiter),
    HOME: path.join(base, "home"),
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  fs.mkdirSync(env.HOME);

  repo = path.join(base, "shop");
  fs.mkdirSync(path.join(repo, "src/deep"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src/deep/a.ts"), "export {};\n");
  fs.writeFileSync(path.join(repo, "README.md"), "Build the docs with `bun run docs`.\n");
  run(repo, ["git", "init", "-q", "-b", "main"]);
  const onboarded = sdd(repo, "onboard", "--packs", "data-engineering,open-data-product,ai-data-product,backend-api");
  if (onboarded.code !== 0) throw new Error(onboarded.out);
  run(repo, ["git", "add", "-A"]);
  run(repo, ["git", "commit", "-qm", "add sdd"]);

  // The teammate has their own install, somewhere else
  clone = path.join(base, "elsewhere/clone");
  run(base, ["git", "clone", "-q", repo, clone]);
  fs.renameSync(installed, path.join(base, "lib/moved"));
  fs.rmSync(path.join(bin, "sdd"));
  fs.symlinkSync(path.join(base, "lib/moved/src/cli.ts"), path.join(bin, "sdd"));
}, 60_000);

afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe("A repository onboarded with an installed `sdd`", () => {
  test("commits nothing that is specific to one machine or to the framework checkout", () => {
    const files = filesOf(clone);
    expect(files.length).toBeGreaterThan(100);
    const offending = (pattern: RegExp) => files.filter((f) => pattern.test(f.text)).map((f) => f.rel);
    expect(files.filter((f) => f.text.includes(base) || f.text.includes(REPO_ROOT)).map((f) => f.rel)).toEqual([]);
    expect(offending(/bun src\/cli\.ts|bun skills\/|bun scripts\//)).toEqual([]);
    // The team's own script of the same name is not ours to rewrite
    expect(offending(/bun run [a-z]/)).toEqual(["README.md"]);
    expect(files.some((f) => f.rel === "package.json")).toBe(false);
  });

  test("every framework file and skill the instructions mention exists in the repository", () => {
    const missing = new Set<string>();
    for (const { rel, text } of filesOf(clone)) {
      if (!/\.(md|yaml)$/.test(rel)) continue;
      const mentioned = text.matchAll(
        /(?<![\w@/.-])((?:\.sdd\/(?:packs|references)|\.(?:claude|agents|agent)\/skills|skills|adapters|schemas|templates|scripts)\/[\w./-]+\.(?:md|ts|mjs|yaml|json))/g,
      );
      for (const [, target] of mentioned) {
        const near = [clone, path.dirname(path.join(clone, rel)), path.dirname(path.dirname(path.join(clone, rel)))];
        if (!near.some((dir) => fs.existsSync(path.join(dir, target)))) missing.add(`${rel} -> ${target}`);
      }
    }
    expect([...missing]).toEqual([]);
    for (const skill of ["tdd", "deslop", "code-review", "grilling", "interrogate"]) {
      expect(fs.existsSync(path.join(clone, `.claude/skills/${skill}/SKILL.md`))).toBe(true);
    }
  });

  test("works for a teammate, from any folder inside the repository", () => {
    const deep = path.join(clone, "src/deep");
    expect(sdd(deep, "compile", "--check").out).toStartWith("PASS");
    expect(sdd(deep, "check", "--stage", "inputs").code).toBe(0);
    expect(sdd(deep, "odps", "validate", "../../odps.yaml").out).toStartWith("PASS: Valid Bitol ODPS");
    expect(sdd(deep, "status").out).toContain("shop");
    expect(sdd(deep, "--version").out.trim()).toBe(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version);
    expect(sdd(clone, "help").out).toContain("sdd onboard");
    expect(sdd(clone, "help").out).not.toContain("bun src/cli.ts");

    const outside = sdd(base, "status");
    expect(outside.code).toBe(1);
    expect(outside.out).toContain("Set one up with `sdd onboard --target .`");
  }, 30_000);

  test("its MCP server starts from the committed .mcp.json", () => {
    const { command, args } = JSON.parse(fs.readFileSync(path.join(clone, ".mcp.json"), "utf8")).mcpServers.sdd_context_graph;
    expect([command, ...args]).toEqual(["sdd", "mcp", "context-graph", "--root", "."]);
    const messages = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ];
    const proc = Bun.spawnSync([command, ...args], {
      cwd: clone,
      env,
      stdin: Buffer.from(messages.map((m) => `${JSON.stringify(m)}\n`).join("")),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.stdout.toString()).toContain("graph_impact_radius");
    expect(sdd(clone, "mcp", "nope").code).toBe(1);
  }, 60_000);

  test("Factory workers can call `sdd` even when it is not installed globally", () => {
    const seen = path.join(base, "worker.txt");
    const fakeClaude = path.join(base, "fake-claude");
    const reply = JSON.stringify({ type: "result", result: "done", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
    fs.writeFileSync(fakeClaude, `#!/bin/sh\nsdd check --stage inputs > '${seen}' 2>&1\necho '${reply}'\n`, { mode: 0o755 });
    const noGlobal = path.join(base, "only-bun");
    fs.mkdirSync(noGlobal);
    fs.symlinkSync(process.execPath, path.join(noGlobal, "bun"));
    run(clone, ["bun", path.join(base, "lib/moved/src/cli.ts"), "factory", "run", "--driver", "claude-cli", "--yes"], {
      PATH: [noGlobal, "/usr/bin", "/bin"].join(path.delimiter),
      SDD_CLAUDE_BIN: fakeClaude,
    });
    expect(fs.readFileSync(seen, "utf8")).toContain("PASS: Stage 'inputs'");
  }, 30_000);
});

describe("Projects inside the framework monorepo", () => {
  test("keep relative paths and checkout commands", () => {
    const product = path.join(REPO_ROOT, "data-products/examples/retail-sales-starter");
    const project = loadProject(product);
    expect(project.usesInstalledFramework).toBe(false);
    expect(compileProject({ rootDir: product, checkOnly: true }).drifted).toEqual([]);
    expect(fs.readFileSync(path.join(product, ".claude/commands/sdd-check.md"), "utf8")).toContain("../../../skills/core/sdd-check/SKILL.md");
  });
});

describe("Resolving projects and text", () => {
  test("the nearest project above the current folder wins, and an unknown pack path explains the fix", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-resolve-"));
    try {
      onboardProject(REPO_ROOT, { target: dir, name: "x", packs: ["backend-api"] });
      const nested = path.join(dir, "a/b");
      fs.mkdirSync(nested, { recursive: true });
      expect(resolveActiveProjectRoot({ cwd: nested, envRoot: "" }).rootDir).toBe(dir);
      expect(validateProjectSchemas(dir).ok).toBe(true);

      const cfg = path.join(dir, ".sdd/config.yaml");
      fs.writeFileSync(cfg, fs.readFileSync(cfg, "utf8").replace("@sdd/skills/packs/backend-api", "/gone/skills/packs/backend-api"));
      expect(() => loadProject(dir)).toThrow(/'backend-api' not found at '\/gone\/.*written as '@sdd\/skills\/packs\/backend-api\/pack.yaml'/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rewrites our commands and leaves everything else alone", () => {
    expect(toInstalledCommands("Run `bun src/cli.ts check --stage spec` then `bun run compile`.")).toBe(
      "Run `sdd check --stage spec` then `sdd compile`.",
    );
    expect(toInstalledCommands("bun run factory run -- --driver x")).toBe("sdd factory run --driver x");
    expect(toInstalledCommands("bun run ui -- --open")).toBe("sdd factory ui --open");
    expect(toInstalledCommands("bun run compile:check")).toBe("sdd compile --check");
    expect(toInstalledCommands("bun run storybook; bun test; bun run test")).toBe("bun run storybook; bun test; bun run test");
    expect(toInstalledText("See `skills/upstream/pstack/deslop/SKILL.md` and `skills/packs/x/checklists/y.md`", ".agents/skills")).toBe(
      "See `.agents/skills/deslop/SKILL.md` and `.sdd/packs/x/checklists/y.md`",
    );
  });
});
