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
    expect({ ...res, stdout: res.stdout.toString(), stderr: res.stderr.toString() }).toEqual({ exitCode: 3, stdout: "out x", stderr: "err" });
    expect(runCommand(["cat"], { stdin: Buffer.from("from stdin") }).stdout.toString()).toBe("from stdin");
    expect(runCommand(["true"]).stdout).toHaveLength(0);
    expect(runCommand(["pwd"], { cwd: tempDir() }).stdout.toString().trim()).toBe(temp[0]);
    expect(() => runCommand(["sdd-no-such-program"])).toThrow();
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

describe("An answer of Git that a pipe loses", () => {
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

  test("cannot happen in new code: Git's output is read through runCommand", () => {
    const pipes: string[] = [];
    for (const file of new Bun.Glob("src/**/*.ts").scanSync(REPO_ROOT)) {
      const source = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
      for (const [call] of source.matchAll(/spawnSync\(\s*\["git"[^;]*/g)) if (!/stdout: "(?:ignore|inherit)"|\)\.exitCode/.test(call)) pipes.push(`${file}: ${call.slice(0, 60)}`);
    }
    // The write guard is a script of its own, and asks again
    expect(pipes.map((p) => p.split(":")[0])).toEqual(["src/shared-checkout.ts"]);
  });
});
