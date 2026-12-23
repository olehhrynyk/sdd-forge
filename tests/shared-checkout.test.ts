import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rootGuardFiles } from "../scripts/build-root-guard.ts";
import { installGitPreCommitHook } from "../src/commit-hook.ts";
import { compileProject } from "../src/compiler.ts";
import { LocalGitVcsAdapter } from "../src/factory/vcs/index.ts";
import { onboardProject } from "../src/onboard.ts";
import { protectedBranches } from "../src/shared-checkout.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-shared-")));
  tempDirs.push(dir);
  return dir;
}
const write = (dir: string, rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
};
const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), "utf8");
function git(dir: string, args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir, env: { ...process.env, SDD_ALLOW_MAIN: "", ...env } });
  return { ok: proc.exitCode === 0, out: `${proc.stdout}${proc.stderr}`.trim() };
}

function makeRepo(protect = true, baseBranch = "main"): string {
  const dir = tempDir();
  write(dir, "src/a.ts", "a\n");
  write(dir, ".gitignore", "local/\n");
  git(dir, ["init", "-q", "-b", baseBranch]);
  onboardProject(REPO_ROOT, { target: dir, packs: [], runtimes: ["claude-code", "codex"], protect_checkout: protect, factory: { driver: "mock" } });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "init"]);
  return dir;
}
function addWorktree(dir: string, branch: string): string {
  const folder = path.join(tempDir(), "wt");
  expect(git(dir, ["worktree", "add", "-q", "-b", branch, folder]).ok).toBe(true);
  return folder;
}

const NOT_IN_CI = { CI: "", CLAUDE_CODE_REMOTE: "", SDD_FACTORY_ROLE: "", SDD_ALLOW_MAIN: "" };
/** Runs the command from the tool's settings the way the tool does. `project` is where the session was started. */
function edit(project: string, file: string, options: { cwd?: string; tool?: "claude" | "codex"; env?: Record<string, string> } = {}) {
  const cwd = options.cwd ?? project;
  const codex = options.tool === "codex";
  const settings = JSON.parse(read(project, codex ? ".codex/hooks.json" : ".claude/settings.json"));
  const payload = codex
    ? { cwd, tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch` } }
    : { cwd, tool_name: "Write", tool_input: { file_path: file, content: "x" } };
  const proc = Bun.spawnSync(["sh", "-c", settings.hooks.PreToolUse[0].hooks[0].command], {
    cwd,
    stdin: Buffer.from(JSON.stringify(payload)),
    stderr: "pipe",
    env: { ...process.env, ...NOT_IN_CI, CLAUDE_PROJECT_DIR: project, ...options.env },
  });
  return { blocked: proc.exitCode === 2, message: proc.stderr.toString() };
}

describe("The write guard in a shared checkout", () => {
  test("refuses edits there, and allows them in a worktree, wherever the session was started", () => {
    const dir = makeRepo();
    const wt = addWorktree(dir, "feat/x");
    for (const tool of ["claude", "codex"] as const) {
      expect(edit(dir, path.join(dir, "docs/new/a.md"), { tool })).toMatchObject({ blocked: true, message: expect.stringContaining("This checkout is shared") });
      expect(edit(dir, path.join(wt, "src/a.ts"), { tool })).toEqual({ blocked: false, message: "" });
      expect(edit(wt, "src/a.ts", { tool })).toEqual({ blocked: false, message: "" });
      // Out of the worktree, back into the shared checkout
      expect(edit(wt, path.join(dir, "src/a.ts"), { tool }).blocked).toBe(true);
    }
    // Claude Code keeps using the settings of the folder it was started in after it moved to a worktree
    expect(edit(dir, "src/a.ts", { cwd: wt }).blocked).toBe(false);
    git(dir, ["switch", "-qc", "feat/y"]);
    expect(edit(dir, "src/a.ts").blocked).toBe(true);
  });

  test("leaves alone what is not shared: ignored files, other repositories, notes elsewhere", () => {
    const dir = makeRepo();
    const other = tempDir();
    git(other, ["init", "-q"]);
    for (const file of [path.join(dir, "local/notes.md"), path.join(other, "a.md"), path.join(tempDir(), "a.md")]) {
      expect({ file, ...edit(dir, file) }).toEqual({ file, blocked: false, message: "" });
    }
  });

  test("asks Git again when an answer got lost, instead of letting the edit through", () => {
    const dir = makeRepo();
    const preload = path.join(tempDir(), "lose-every-other-answer.ts");
    fs.writeFileSync(preload, `const run = Bun.spawnSync; let calls = 0;
Bun.spawnSync = (...args) => { const proc = run(...args); return calls++ % 2 === 0 ? { ...proc, exitCode: proc.exitCode, stdout: Buffer.from("") } : proc; };`);
    const env = { BUN_OPTIONS: `--preload ${preload}` };
    expect(edit(dir, "src/a.ts", { env }).blocked).toBe(true);
    expect(edit(dir, "local/notes.md", { env })).toEqual({ blocked: false, message: "" });
  });

  test("does not stand in the way of the Factory, CI, cloud sessions, or a person who allows it", () => {
    const dir = makeRepo();
    for (const name of Object.keys(NOT_IN_CI)) expect({ name, ...edit(dir, "docs/a.md", { env: { [name]: "1" } }) }).toMatchObject({ name, blocked: false });
  });

  test("still refuses secrets in a worktree", () => {
    const wt = addWorktree(makeRepo(), "feat/x");
    expect(edit(wt, ".env").message).toContain("Refusing to write secret/key file");
  });

  test("a team that did not ask for it gets neither the guard, the rules nor the check", () => {
    const dir = makeRepo(false);
    expect(edit(dir, "docs/a.md").blocked).toBe(false);
    expect(read(dir, "CLAUDE.md")).not.toContain("Your Own Folder and Branch");
    expect(JSON.parse(read(dir, ".claude/settings.json")).worktree).toBeUndefined();
    expect(installGitPreCommitHook(dir).protects).toEqual([]);
    write(dir, "src/a.ts", "b\n");
    expect(git(dir, ["commit", "-qam", "direct"]).ok).toBe(true);
  });
});

describe("The rules agents read", () => {
  test("name the base branch and commands that exist there", () => {
    const dir = makeRepo(true, "trunk");
    for (const file of ["CLAUDE.md", "AGENTS.md"]) {
      expect(read(dir, file)).toContain("git worktree add -b <branch> ~/.sdd/worktrees/<name> trunk");
      expect(read(dir, file)).toContain("with `sdd pipeline` in the product's folder");
    }
    expect(JSON.parse(read(dir, ".claude/settings.json")).worktree).toEqual({ baseRef: "head" });
  });

  test("every product in this repository has them, and the root has the same guard", () => {
    for (const product of new Bun.Glob("data-products/*/*/.sdd/config.yaml").scanSync({ cwd: REPO_ROOT, dot: true })) {
      const dir = path.join(REPO_ROOT, product, "../..");
      expect({ product, rules: read(dir, "AGENTS.md").includes("with `bun ../../../src/cli.ts pipeline`") }).toEqual({ product, rules: true });
      expect({ product, drifted: compileProject({ rootDir: dir, checkOnly: true }).drifted }).toEqual({ product, drifted: [] });
    }
    for (const [file, content] of Object.entries(rootGuardFiles())) expect({ file, upToDate: read(REPO_ROOT, file) === content }).toEqual({ file, upToDate: true });
    expect(protectedBranches(REPO_ROOT)).toEqual(["main"]);
  });
});

describe("Commits on the base branch", () => {
  test("are refused for everyone, in every folder, unless a person allows it; merges are not", () => {
    const dir = makeRepo();
    // Installed from a worktree, it still has to work in all of them
    const wt = addWorktree(dir, "feat/x");
    expect(installGitPreCommitHook(wt)).toMatchObject({ installed: true, hookPath: path.join(dir, ".git/hooks/pre-commit"), protects: ["main"] });

    write(dir, "src/a.ts", "direct\n");
    expect(git(dir, ["commit", "-qam", "direct"])).toMatchObject({ ok: false, out: expect.stringContaining("'main' only changes by merging") });
    expect(git(dir, ["commit", "-qam", "direct"], { SDD_ALLOW_MAIN: "1" }).ok).toBe(true);

    write(wt, "src/b.ts", "b\n");
    git(wt, ["add", "-A"]);
    expect(git(wt, ["commit", "-qm", "on a branch"]).ok).toBe(true);
    expect(git(dir, ["merge", "-q", "--no-ff", "--no-edit", "feat/x"]).ok).toBe(true);

    write(wt, "src/a.ts", "branch\n");
    git(wt, ["commit", "-qam", "conflict"]);
    expect(git(dir, ["merge", "-q", "--no-edit", "feat/x"]).ok).toBe(false);
    write(dir, "src/a.ts", "both\n");
    git(dir, ["add", "-A"]);
    expect(git(dir, ["commit", "-qm", "resolved"]).ok).toBe(true);
  });

  test("the Factory still merges its pull request and records that, also as one squashed commit", () => {
    for (const merge_strategy of ["merge", "squash"] as const) {
      const dir = makeRepo();
      installGitPreCommitHook(dir);
      const vcs = new LocalGitVcsAdapter({ provider: "local-git", base_branch: "main", merge_strategy });
      const pr = vcs.ensureChangePr({ rootDir: dir, initiativeId: "x", title: "X" });
      write(dir, "src/b.ts", "b\n");
      vcs.commitStage({ rootDir: dir, pr, stage: "code", message: "b" });
      expect(vcs.mergePr({ rootDir: dir, pr, actor: "Ann" }).status).toBe("merged");
      expect(git(dir, ["log", "-1", "--format=%s", "main"]).out).toContain("record merged PR-1");
      expect(git(dir, ["show", "main:src/b.ts"]).out).toBe("b");
      expect(git(dir, ["status", "--porcelain"]).out).toBe("");
    }
  });

  test("the hook goes where the team keeps its hooks, but never into a folder shared with other repositories", () => {
    const dir = makeRepo();
    git(dir, ["config", "core.hooksPath", ".team-hooks"]);
    expect(installGitPreCommitHook(path.join(dir, "src")).hookPath).toBe(path.join(dir, ".team-hooks/pre-commit"));
    const everyones = tempDir();
    git(dir, ["config", "core.hooksPath", everyones]);
    expect(installGitPreCommitHook(dir)).toMatchObject({ installed: false, reason: "core.hooksPath is outside this repository" });
    expect(fs.readdirSync(everyones)).toEqual([]);
  });
});
