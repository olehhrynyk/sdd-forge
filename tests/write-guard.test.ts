import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setProjectStack } from "../src/compiler.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { startFix } from "../src/fix.ts";
import { onboardProject } from "../src/onboard.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";

const tempDirs: string[] = [];
const savedBin = process.env.SDD_CODEX_BIN;
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  if (savedBin === undefined) delete process.env.SDD_CODEX_BIN;
  else process.env.SDD_CODEX_BIN = savedBin;
});

const write = (dir: string, rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
};
const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), "utf8");
const readJson = (dir: string, rel: string) => JSON.parse(read(dir, rel));
const git = (dir: string, ...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir });

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-guard-"));
  tempDirs.push(dir);
  return dir;
}

/** A repository whose main initiative is still in discovery, so code changes are refused. */
function makeRepo(files: Record<string, string> = {}): string {
  const dir = tempDir();
  for (const [rel, content] of Object.entries({ "src/a.ts": "a\n", ...files })) write(dir, rel, content);
  git(dir, "init", "-q", "-b", "main");
  onboardProject(REPO_ROOT, { target: dir, packs: [], runtimes: ["claude-code", "codex"], factory: { driver: "codex-cli", reviewer_driver: "codex-cli" } });
  write(dir, ".sdd/context.yaml", read(dir, ".sdd/context.yaml").replace("status: not_started", "status: in_progress"));
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

/** Runs the command a tool finds in its settings, the way the tool does: through a shell, in the session's folder. */
function runHook(command: string, cwd: string, payload: object, env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(["sh", "-c", command], { cwd, stdin: Buffer.from(JSON.stringify(payload)), stderr: "pipe", env: { ...process.env, ...env } });
  return { blocked: proc.exitCode === 2, code: proc.exitCode, message: proc.stderr.toString() };
}
const codexCommand = (dir: string): string => readJson(dir, ".codex/hooks.json").hooks.PreToolUse.at(-1).hooks[0].command;
/** The event Codex sends for a file edit, as captured from codex-cli 0.179. */
const codexEdit = (dir: string, patch: string[], cwd = dir, env?: Record<string, string>) =>
  runHook(
    codexCommand(dir),
    cwd,
    { cwd, hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: { command: ["*** Begin Patch", ...patch, "*** End Patch"].join("\n") } },
    env,
  );

describe("Write guard in Codex", () => {
  test("reads every file of a patch: added, changed, moved and deleted", () => {
    const dir = makeRepo();
    expect(codexEdit(dir, ["*** Add File: docs/a.md", "+ok", "*** Update File: README.md", "@@", "-a", "+b"])).toMatchObject({ code: 0, message: "" });
    for (const patch of [
      ["*** Add File: src/new.ts", "+x"],
      ["*** Update File: src/a.ts", "@@", "-a", "+b"],
      ["*** Delete File: src/a.ts"],
      ["*** Update File: docs/a.md", "*** Move to: src/moved.ts", "@@", "-a", "+b"],
      ["*** Add File: docs/first.md", "+ok", "*** Add File: tests/second.test.ts", "+x"],
    ]) {
      expect({ patch, ...codexEdit(dir, patch) }).toMatchObject({ patch, blocked: true, message: expect.stringContaining("during pre-implementation stage discovery") });
    }
  });

  test("judges only what the patch adds, not the text around it", () => {
    const dir = makeRepo();
    const secret = `const key = "sk-${"1234567890abcdefghijklmno"}";`;
    expect(codexEdit(dir, ["*** Update File: docs/a.md", "@@", ` ${secret}`, `-${secret}`, "+removed"]).blocked).toBe(false);
    expect(codexEdit(dir, ["*** Update File: docs/a.md", "@@", `+${secret}`]).message).toContain("Possible hardcoded secret");
    expect(codexEdit(dir, ["*** Add File: .env", "+A=1"]).message).toContain("Refusing to write secret/key file .env");
    // A file that talks about patches is not a patch of the files it mentions
    expect(codexEdit(dir, ["*** Add File: docs/patches.md", "+*** Add File: src/example.ts"]).blocked).toBe(false);
  });

  test("works from any folder, with relative and absolute paths, and through a symlink", () => {
    const dir = makeRepo();
    const src = path.join(dir, "src");
    expect(codexEdit(dir, ["*** Update File: a.ts", "@@", "+b"], src).message).toContain("path src/a.ts during");
    expect(codexEdit(dir, ["*** Add File: ../docs/new/deep.md", "+x"], src).blocked).toBe(false);
    expect(codexEdit(dir, [`*** Add File: ${dir}/src/not/yet/there.ts`, "+x"], src).message).toContain("path src/not/yet/there.ts during");
    const link = path.join(tempDir(), "link");
    fs.symlinkSync(dir, link);
    expect(codexEdit(dir, [`*** Update File: ${link}/src/a.ts`, "@@", "+b"], link).blocked).toBe(true);
    // The command is found from the session's folder; outside the project it stays quiet
    expect(codexEdit(dir, ["*** Add File: src/x.ts", "+x"], tempDir())).toMatchObject({ code: 0, message: "" });
  });

  test("joins a team's own hooks, says that approval is needed, and leaves with the tool", () => {
    const ours = { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "our-check" }] }], Stop: [] } };
    const dir = makeRepo({ ".codex/hooks.json": JSON.stringify(ours) });
    expect(readJson(dir, ".codex/hooks.json").hooks.PreToolUse.map((h: { matcher: string }) => h.matcher)).toEqual(["Bash", "^apply_patch$"]);
    expect(codexEdit(dir, ["*** Add File: src/x.ts", "+x"]).blocked).toBe(true);

    const approval = expect.arrayContaining([expect.stringContaining("approve the write guard in /hooks")]);
    expect(setProjectStack({ rootDir: dir, runtimes: ["claude-code"] }).notices).not.toEqual(approval);
    expect(readJson(dir, ".codex/hooks.json")).toEqual(ours);
    expect(setProjectStack({ rootDir: dir, runtimes: ["claude-code", "codex"] }).notices).toEqual(approval);
    // Codex asks everyone again whenever the command changes, so an unchanged compile must not mention it
    expect(setProjectStack({ rootDir: dir, runtimes: ["claude-code", "codex"] }).notices).not.toEqual(approval);
  });
});

describe("Write guard in Claude Code", () => {
  test("still applies after the session changed into a subfolder", () => {
    const dir = makeRepo();
    const command = readJson(dir, ".claude/settings.json").hooks.PreToolUse[0].hooks[0].command;
    const edit = (cwd: string, file: string) => runHook(command, cwd, { cwd, tool_name: "Edit", tool_input: { file_path: file, new_string: "x" } }, { CLAUDE_PROJECT_DIR: dir });
    for (const cwd of [dir, path.join(dir, "src")]) {
      expect(edit(cwd, path.join(dir, "src/a.ts")).message).toContain("path src/a.ts during");
      expect(edit(cwd, path.join(dir, "README.md"))).toMatchObject({ code: 0, message: "" });
    }
  });
});

describe("Write guard inside the Factory", () => {
  test("goes by the task, because the state files in a worker's copy are older than the task", () => {
    const dir = makeRepo();
    const add = (file: string, paths: string[]) => codexEdit(dir, [`*** Add File: ${file}`, "+x"], dir, { SDD_TASK_PATHS: JSON.stringify(paths) });
    expect(add("src/new.ts", []).blocked).toBe(false);
    expect(add("src/new.ts", ["src/new.ts"]).blocked).toBe(false);
    expect(add("src/deep/new.ts", ["src/deep/"]).blocked).toBe(false);
    expect(add("src/new.ts", ["src/other.ts"]).message).toContain("outside active task output_paths (src/other.ts)");
    expect(add(".env", []).blocked).toBe(true);
  });

  test("lets a fix through while the main initiative is still in discovery", async () => {
    const dir = makeRepo();
    // Stands in for Codex: runs the project's hook before it writes, and answers the reviewers' question
    const bin = path.join(tempDir(), "codex");
    fs.writeFileSync(
      bin,
      `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
const isImplementer = args.at(-1).includes("Role: implementer");
let answer = 'ok\\n\`\`\`json\\n{"verdict":"PASS","summary":"fine","issues":[]}\\n\`\`\`';
if (isImplementer) {
  const { command } = JSON.parse(fs.readFileSync(".codex/hooks.json", "utf8")).hooks.PreToolUse[0].hooks[0];
  const payload = { cwd: process.cwd(), tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\\n*** Update File: src/a.ts\\n@@\\n-a\\n+b\\n*** End Patch" } };
  const hook = Bun.spawnSync(["sh", "-c", command], { stdin: Buffer.from(JSON.stringify(payload)), stderr: "pipe" });
  answer = hook.stderr.toString() || "patched";
  if (hook.exitCode === 0) fs.writeFileSync("src/a.ts", "b\\n");
}
fs.writeFileSync(args[args.indexOf("-o") + 1], answer);
`,
      { mode: 0o755 },
    );
    process.env.SDD_CODEX_BIN = bin;
    const { id } = startFix(dir, { what: "Wrong letter" });
    const result = await runFactory({ rootDir: dir, initiativeId: id, driverId: "codex-cli", autonomyRung: "draft", enableBackpressure: false });
    expect(result.blockedReason ?? "").toBe("");
    expect(result).toMatchObject({ status: "PAUSED_AT_GATE", pausedGate: { gateId: "gate_6_promote" } });
  }, 30_000);
});
