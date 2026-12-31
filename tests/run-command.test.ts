import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractGitAddedLines } from "../src/comment-check.ts";
import { resolveRepoStateDir } from "../src/factory/concurrency.ts";
import { isGitRepoWithCommit } from "../src/factory/worktree.ts";
import { runCommand } from "../src/run-command.ts";
import { scanStagedSecrets } from "../src/secret-scanner.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";

const temp: string[] = [];
afterEach(() => {
  while (temp.length > 0) fs.rmSync(temp.pop()!, { recursive: true, force: true });
});
function tempDir(): string {
  temp.push(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-run-command-"))));
  return temp.at(-1)!;
}

/** Runs `use` while every pipe loses what a command printed, as Bun does now and then on a busy machine. */
function withLosingPipes<T>(use: () => T): T {
  const run = Bun.spawnSync;
  const spy = spyOn(Bun, "spawnSync").mockImplementation(((command: string[], options: { stdout?: unknown; stderr?: unknown } = {}) => {
    const proc = run(command, options as never) as unknown as Record<string, unknown>;
    const { stdout = "pipe", stderr = "pipe" } = options;
    return { ...proc, exitCode: proc.exitCode, stdout: stdout === "pipe" ? Buffer.from("") : proc.stdout, stderr: stderr === "pipe" ? Buffer.from("") : proc.stderr };
  }) as typeof Bun.spawnSync);
  try {
    return use();
  } finally {
    spy.mockRestore();
  }
}

describe("runCommand", () => {
  test("returns the output, the errors and the exit code", () => {
    const res = runCommand(["sh", "-c", 'printf "out %s" "$NAME"; printf err >&2; exit 3'], { env: { ...process.env, NAME: "x" } });
    expect({ ...res, stdout: res.stdout.toString(), stderr: res.stderr.toString() }).toMatchObject({ exitCode: 3, stdout: "out x", stderr: "err", timedOut: false });
    expect(runCommand(["cat"], { stdin: Buffer.from("from stdin") }).stdout.toString()).toBe("from stdin");
    expect(runCommand(["true"]).stdout).toHaveLength(0);
    expect(runCommand(["pwd"], { cwd: tempDir() }).stdout.toString().trim()).toBe(temp[0]);
    expect(() => runCommand(["sdd-no-such-program"])).toThrow();
  });

  test("stops a command at its time limit, also when a child of it goes on, and keeps what it printed so far", () => {
    const started = performance.now();
    const res = runCommand(["sh", "-c", "echo started; sleep 20 & sleep 20"], { timeout: 300, killSignal: "SIGKILL" });
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(res).toMatchObject({ timedOut: true, signalCode: "SIGKILL" });
    expect(res.exitCode).not.toBe(0);
    expect(res.stdout.toString()).toBe("started\n");
  });

  test("returns large and binary output unchanged", () => {
    const file = path.join(tempDir(), "data");
    const data = Buffer.from(Array.from({ length: 3_000_000 }, (_, i) => (i * 31) % 256));
    fs.writeFileSync(file, data);
    expect(runCommand(["cat", file]).stdout.equals(data)).toBe(true);
  });

  test("leaves no file behind, and works where none can be written", () => {
    const dir = tempDir();
    const before = process.env.TMPDIR;
    try {
      process.env.TMPDIR = dir;
      expect(runCommand(["ls", "-A", dir]).stdout.toString()).toBe("");
      expect(() => runCommand(["sdd-no-such-program"])).toThrow();
      expect(fs.readdirSync(dir)).toEqual([]);
      process.env.TMPDIR = path.join(dir, "missing");
      expect(runCommand(["echo", "still there"]).stdout.toString()).toBe("still there\n");
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
  });
});

describe("An answer that a pipe loses", () => {
  function repo(): string {
    const dir = tempDir();
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir });
    git("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(dir, "a.ts"), "const a = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "start");
    fs.writeFileSync(path.join(dir, "a.ts"), `const a = 1;\nconst key = "${["AKIA", "IOSFODNN7", "ABCDEFG"].join("")}";\n`);
    git("add", "-A");
    return dir;
  }

  test("is never read as 'nothing there'", () => {
    const dir = repo();
    const before = process.env.SDD_SECRET_SCANNER;
    process.env.SDD_SECRET_SCANNER = "builtin";
    try {
      withLosingPipes(() => {
        expect(Bun.spawnSync(["git", "diff", "--cached"], { cwd: dir }).stdout.toString()).toBe(""); // The loss is real here
        expect(isGitRepoWithCommit(dir)).toBe(true); // or the Factory works in the person's own folder
        expect(scanStagedSecrets(dir)).toMatchObject({ ok: false, filesScanned: 1 }); // or a secret gets committed
        expect(extractGitAddedLines(dir, "a.ts")).toEqual({ kind: "lines", lines: new Set([2]) });
        expect(resolveRepoStateDir(dir)).toBe(path.join(dir, ".git/sdd-state"));
      });
    } finally {
      if (before === undefined) delete process.env.SDD_SECRET_SCANNER;
      else process.env.SDD_SECRET_SCANNER = before;
    }
  });

  test("does not make an old contract look as if it was not there", () => {
    const dir = repo();
    const code = `const cp = require("node:child_process"); const real = cp.execFileSync;
      cp.execFileSync = (file, args, options) => { const out = real(file, args, options); return options.stdio[1] === "pipe" ? Buffer.from("") : out; };
      const { readOldVersion } = await import(${JSON.stringify(path.join(REPO_ROOT, "src/data-product/git.ts"))});
      const old = readOldVersion("HEAD", process.cwd()); console.log(require("node:fs").readFileSync(old.path + "/contract.yaml", "utf8")); old.remove();`;
    fs.writeFileSync(path.join(dir, "contract.yaml"), "version: 1");
    for (const args of [["add", "-A"], ["commit", "-qm", "contract"]]) Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir, stdout: "ignore", stderr: "ignore" });
    const res = runCommand([process.execPath, "-e", code], { cwd: dir });
    expect({ err: res.stderr.toString(), out: res.stdout.toString().trim() }).toEqual({ err: "", out: "version: 1" });
  });

  test("does not hide what a linter found", () => {
    const dir = tempDir();
    const tool = (name: string, report: unknown) => fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho '${JSON.stringify(report)}'\nexit 1\n`, { mode: 0o755 });
    tool("ruff", [{ code: "E999", message: "bad", filename: "a.py", location: { row: 1 } }]);
    tool("sqlfluff", [{ filepath: "b.sql", violations: [{ code: "L001", description: "bad", line_no: 1 }] }]);
    tool("semgrep", { results: [{ check_id: "S1", path: "a.py", start: { line: 1 }, extra: { message: "bad", severity: "ERROR" } }] });
    for (const [name, text] of [["a.py", "x = 1\n"], ["b.sql", "select 1\n"], [".semgrep.yml", "rules: []\n"]]) fs.writeFileSync(path.join(dir, name), text);
    // Its own process, because Bun looks for programs in the PATH it was started with
    const code = `const run = Bun.spawnSync;
      Bun.spawnSync = (command, options = {}) => { const { stdout = "pipe" } = options; const proc = run(command, options); return stdout === "pipe" ? { exitCode: proc.exitCode, stdout: Buffer.from(""), stderr: Buffer.from("") } : proc; };
      const { runEtlCheck } = await import(${JSON.stringify(path.join(REPO_ROOT, "src/etl-check.ts"))});
      const { errors, warnings, externalToolsRun } = runEtlCheck(process.cwd(), { files: ["a.py", "b.sql"] });
      console.log(JSON.stringify({ ran: externalToolsRun, found: [...errors, ...warnings].filter((x) => x.engine !== "builtin").map((x) => x.rule).sort() }));`;
    const res = runCommand([process.execPath, "-e", code], { cwd: dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    expect({ err: res.stderr.toString(), ...JSON.parse(res.stdout.toString() || "{}") }).toEqual({ err: "", ran: ["ruff", "sqlfluff", "semgrep"], found: ["ruff:E999", "semgrep:S1", "sqlfluff:L001"] });
  });

  test("cannot happen in new code: output is read through runCommand", () => {
    const pipes: string[] = [];
    for (const file of new Bun.Glob("src/**/*.ts").scanSync(REPO_ROOT)) {
      const source = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
      // Without `stdout` it is a pipe as well
      for (const [call] of source.matchAll(/(?:\bspawnSync|\bexecSync|\bexecFileSync)\([^;]*/g)) if (!/stdout: "(?:ignore|inherit)"/.test(call)) pipes.push(file);
    }
    // `data-product/git.ts` runs without Bun too (writes output to a file). `observe-state.ts` avoids temp files on disabled
    // observer discovery and retries on empty pipe output. `run-command.ts` is runCommand itself. `shared-checkout.ts` is the write guard and asks again.
    expect(pipes.sort()).toEqual(["src/data-product/git.ts", "src/observe-state.ts", "src/run-command.ts", "src/shared-checkout.ts"]);
  });
});
