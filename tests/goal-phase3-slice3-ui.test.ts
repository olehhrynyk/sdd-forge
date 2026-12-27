import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runBunTestsWithCheckpoint } from "../src/affected-tests.ts";
import { renderProblemSummary, summarizeProblems } from "../src/factory/problem-summary.ts";
import { buildFactoryUiSnapshot, UI_CAPS } from "../src/factory/ui-model.ts";
import { exportFactoryUiSnapshot, startFactoryUiServer } from "../src/factory/ui-server.ts";
import { resolveGoalDbPathReadonly } from "../src/goal/readonly-store.ts";
import { buildEscalationDossier, renderEscalationDossier, summarizeEscalation } from "../src/goal/root-cause.ts";
import { initGoalScaffold } from "../src/goal/spec.ts";
import { GoalStore } from "../src/goal/store.ts";
import type { GoalGroupRecord, GoalRunRecord, OutcomeProofRecord } from "../src/goal/types.ts";
import { collectWorkspaceGoalsReadonly } from "../src/goal/ui-view.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { BoundedText, parseTestRunnerSummary, readRecentToolRunsReadonly, startToolRun, TOOL_RUN_CAPS } from "../src/run-evidence.ts";
import { runArgvAllowlisted, runToolCapability } from "../src/tools-runner.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/** What is kept of every test run, and the goals in `sdd factory ui`. */

const GOAL = "g";
const RUN = "goal-g-1";
const NOW = "2026-12-01T00:00:00.000Z";
const SECRET = "S3cr3tValue";
const sha = (digit: string) => digit.repeat(40);
const isRoot = process.getuid?.() === 0;

let template: string;
let sandbox: string;
let dir: string;
const before = { SDD_STATE_DIR: process.env.SDD_STATE_DIR, SDD_GLOBAL_STATE_DIR: process.env.SDD_GLOBAL_STATE_DIR };

const git = (...args: string[]): string => {
  const proc = runCommand(["git", "-c", "user.name=t", "-c", "user.email=t@local", ...args], { cwd: dir });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
};
const write = (rel: string, content: string, root = dir) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};

beforeAll(() => {
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-3-slice3-template-"));
  git("init", "-q", "-b", "main");
  for (const [key, value] of [["gc.auto", "0"], ["maintenance.auto", "false"]]) git("config", key, value);
  git("add", "-A");
  git("commit", "-qm", "init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-3-slice3-")));
  dir = path.join(sandbox, "project");
  fs.cpSync(template, dir, { recursive: true });
  delete process.env.SDD_STATE_DIR;
  process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
});
afterEach(() => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const stateDir = () => path.join(dir, ".git/sdd-state");
const receiptsFile = () => path.join(stateDir(), "tool-runs.jsonl");
const lines = (): Array<Record<string, unknown>> => fs.readFileSync(receiptsFile(), "utf8").trim().split("\n").map((line) => JSON.parse(line));
const filesIn = (folder: string): string[] => (fs.existsSync(folder) ? (fs.readdirSync(folder, { recursive: true }) as string[]).sort() : []);
/** The project with this program as a capability. */
const withTool = (source: string, capability = "test_runner") => {
  write("tool.ts", source);
  write(".sdd/tools.yaml", JSON.stringify({ capabilities: { [capability]: { kind: "cli", command: "bun tool.ts" } } }));
};
const withCommand = (command: string) => write(".sdd/tools.yaml", JSON.stringify({ capabilities: { test_runner: { kind: "cli", command } } }));
/** Prints, starts a process that keeps the pipe open for longer than it lives, and goes on as told. */
const withSleeper = (then: string) => `
console.log("printed before");
console.error("and an error");
Bun.spawn(["sleep", "20"], { stdin: "ignore", stdout: "inherit", stderr: "inherit" }).unref();
${then}`;

// --- Output -----------------------------------------------------------------------------------------------------------

describe("What a command printed is never lost", () => {
  test("when the time is up, also while something else holds its pipe", async () => {
    withTool(withSleeper("await Bun.sleep(20_000);"));
    const started = performance.now();
    const run = await runToolCapability(dir, "test_runner", { timeoutMs: 700 });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(run).toMatchObject({ ok: false, timedOut: true, exitCode: 124, summaryMissing: false });
    for (const said of ["Timed out after 700ms", "printed before", "and an error"]) expect(run.outputTail).toContain(said);
    expect(fs.readFileSync(run.logPath!, "utf8")).toContain("printed before\n");
    expect(readRecentToolRunsReadonly(dir)).toMatchObject([{ receiptId: run.receiptId!, status: "timeout", exitCode: 124, logPath: run.logPath!, outputTail: expect.stringContaining("printed before") }]);
  });

  test("when it ends and leaves a process behind that holds its pipe", async () => {
    withTool(withSleeper("process.exit(3);"));
    const run = await runToolCapability(dir, "test_runner");
    expect(run).toMatchObject({ ok: false, timedOut: false, exitCode: 3 });
    expect(run.outputTail).toContain("printed before");
    expect(run.outputTail).toContain("and an error");
    // It ends long before the limit, and what it left behind holds the pipe until after the limit
    const argv = await runArgvAllowlisted(dir, ["bun", "tool.ts"], { timeoutMs: 1_500 });
    expect(argv).toMatchObject({ timedOut: false, exitCode: 3, stdout: "printed before\n", stderr: "and an error\n" });
    expect(readRecentToolRunsReadonly(dir)).toHaveLength(1); // The second one was not told where to keep it
  });

  test("a long output keeps its beginning and its end, in whole lines", async () => {
    const text = new BoundedText(400);
    for (let i = 0; i < 1_000; i++) text.append(`line ${i} password=${SECRET}\n`);
    const kept = text.toString().split("\n");
    expect(kept[0]).toBe(`line 0 password=${SECRET}`);
    expect(kept.at(-2)).toBe(`line 999 password=${SECRET}`);
    expect(kept.filter((line) => line && !/^line \d+ password=S3cr3tValue$/.test(line))).toEqual([expect.stringMatching(/^\[\.\.\. \d+ characters left out \.\.\.\]$/)]);

    withTool('for (let i = 0; i < 60_000; i++) console.log(`row ${i} of the output`); console.log("the end äöü");');
    const run = await runToolCapability(dir, "test_runner");
    expect(run.outputTail).toEndWith("the end äöü");
    const log = fs.readFileSync(run.logPath!);
    expect(log.length).toBeLessThanOrEqual(TOOL_RUN_CAPS.logBytes);
    expect(log.toString()).toStartWith("row 0 of the output\n");
    expect(log.toString()).toEndWith("the end äöü\n");
  });

  test("the log can be read while the run goes on", async () => {
    withTool('console.log("first line"); await Bun.sleep(1_500);');
    const run = runToolCapability(dir, "test_runner");
    const seen = async () => {
      const [receipt] = readRecentToolRunsReadonly(dir);
      return receipt?.logPath && fs.readFileSync(receipt.logPath, "utf8").includes("first line") ? receipt : null;
    };
    let live = await seen();
    for (let i = 0; !live && i < 140; i++) {
      await Bun.sleep(10);
      live = await seen();
    }
    expect(live).toMatchObject({ status: "running", finishedAt: null, exitCode: null });
    expect(await run).toMatchObject({ ok: true });
    expect(readRecentToolRunsReadonly(dir)).toMatchObject([{ status: "pass" }]);
  });
});

// --- Receipts ---------------------------------------------------------------------------------------------------------

describe("Receipts of runs", () => {
  test("one line before it starts and one when it has ended, without secrets", async () => {
    const url = `https://bob:${SECRET}@host/x`;
    withTool(`import fs from "node:fs";
fs.copyFileSync(${JSON.stringify(receiptsFile())}, "seen.jsonl");
console.log("Authorization: Bearer ${SECRET}");
process.stdout.write("password="); await Bun.sleep(30); console.error("in between"); await Bun.sleep(30); console.log("${SECRET}");
console.log("-----BEGIN RSA PRIVATE" + " KEY-----\\n${SECRET}\\n");
console.log("${url}");`);
    write(".sdd/tools.yaml", JSON.stringify({ capabilities: { lint: { kind: "cli", command: `bun tool.ts --token ${SECRET}` } } }));
    const run = await runToolCapability(dir, "lint");
    expect(run.ok).toBe(true);
    const seen = fs.readFileSync(path.join(dir, "seen.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(seen).toEqual([expect.objectContaining({ receiptId: run.receiptId, phase: "started", kind: "lint", cwd: ".", pid: process.pid, startedAt: expect.any(String) })]);
    expect(lines()).toEqual([seen[0], expect.objectContaining({ receiptId: run.receiptId, phase: "finished", status: "pass", exitCode: 0, summaryMissing: false, logPath: run.logPath, durationMs: expect.any(Number), finishedAt: expect.any(String) })]);
    const log = fs.readFileSync(run.logPath!, "utf8");
    expect(log).toContain("in between");
    for (const text of [log, fs.readFileSync(receiptsFile(), "utf8")]) expect(text).not.toContain(SECRET);
    expect(git("status", "--short", "--", ".sdd/.runtime")).toBe("");
  });

  test("a missing program, a run in a folder of the repository, and a goal", async () => {
    write("data/x/.keep", "");
    expect(await runArgvAllowlisted(path.join(dir, "data/x"), ["no-such-program-xyz", "a b"], { rootDir: dir, goalId: GOAL })).toMatchObject({ ok: false, exitCode: 127, missingBinary: true, receiptId: expect.any(String) });
    expect(readRecentToolRunsReadonly(dir)).toMatchObject([{ kind: "verification", status: "missing_binary", cwd: "data/x", goalId: GOAL, command: "no-such-program-xyz 'a b'" }]);
    await runArgvAllowlisted(dir, ["true"], { rootDir: dir, recordEvidence: false });
    expect(readRecentToolRunsReadonly(dir)).toHaveLength(1);
    withCommand("no-such-program-xyz");
    expect(await runToolCapability(dir, "test_runner")).toMatchObject({ ok: false, missingBinary: true });
    expect(readRecentToolRunsReadonly(dir)[0]).toMatchObject({ kind: "test_runner", status: "missing_binary" });
  });

  test("without a second line it runs, or it crashed when its program is gone", async () => {
    expect(readRecentToolRunsReadonly(dir)).toEqual([]);
    expect(fs.existsSync(stateDir())).toBe(false); // Looking makes nothing
    const gone = Bun.spawn(["true"]);
    await gone.exited;
    const started = (n: number, pid: number, startedAt = new Date().toISOString()) => JSON.stringify({ receiptId: `tr-a${n}-0000000${n}`, phase: "started", kind: "test_runner", command: "bun test", cwd: ".", startedAt, pid, host: os.hostname() });
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(receiptsFile(), [started(1, gone.pid), started(2, process.pid), started(3, process.pid, "2020-01-01T00:00:00.000Z"), "{ cut off", '{"receiptId":"../../etc/passwd","phase":"started"}'].join("\n"));
    const statuses = () => Object.fromEntries(readRecentToolRunsReadonly(dir).map((r) => [r.receiptId.slice(3, 5), r.status]));
    // The third one is from before this program began, so its number was given to another one since
    expect(statuses()).toEqual({ a1: "crashed", a2: "running", a3: "crashed" });
    expect(filesIn(stateDir())).toEqual(["tool-runs.jsonl"]);
    // The line that was cut off does not take the next one with it
    startToolRun(dir, { kind: "lint", command: "x" }).finish({ status: "pass", exitCode: 0 });
    expect(readRecentToolRunsReadonly(dir, { limit: 1 })).toMatchObject([{ kind: "lint", status: "pass" }]);
    expect(readRecentToolRunsReadonly(dir)).toHaveLength(4);
  });

  test("a killed program leaves its receipt and its log", async () => {
    write("runner.ts", `import { runToolCapability } from ${JSON.stringify(path.join(REPO_ROOT, "src/tools-runner.ts"))};\nawait runToolCapability(process.cwd(), "test_runner");`);
    withTool('console.log("got this far"); await Bun.sleep(8_000);');
    const proc = Bun.spawn(["bun", "runner.ts"], { cwd: dir, stdout: "ignore", stderr: "ignore" });
    const log = () => readRecentToolRunsReadonly(dir)[0]?.logPath;
    while (!log() || !fs.readFileSync(log()!, "utf8").includes("got this far")) await Bun.sleep(20);
    expect(readRecentToolRunsReadonly(dir)[0].status).toBe("running");
    proc.kill("SIGKILL");
    await proc.exited;
    expect(readRecentToolRunsReadonly(dir)[0]).toMatchObject({ status: "crashed", finishedAt: null });
  }, 30_000);

  test("old logs and receipts go, and the ones that still run stay", () => {
    const first = startToolRun(dir, { kind: "lint", command: "still running" });
    for (let i = 0; i < 60; i++) startToolRun(dir, { kind: "lint", command: `run ${i}` }).finish({ status: "pass", exitCode: 0 });
    expect(filesIn(path.join(stateDir(), "tool-logs"))).toHaveLength(TOOL_RUN_CAPS.logs);
    const [newest] = readRecentToolRunsReadonly(dir);
    fs.appendFileSync(receiptsFile(), `${JSON.stringify({ receiptId: "tr-0-00000000", phase: "x", pad: "x".repeat(TOOL_RUN_CAPS.receiptsBytes) })}\n`);
    for (let i = 0; i < 2; i++) startToolRun(dir, { kind: "lint", command: "one more" }).finish({ status: "pass", exitCode: 0 });
    expect(fs.statSync(receiptsFile()).size).toBeLessThan(TOOL_RUN_CAPS.receiptsBytes);
    const all = readRecentToolRunsReadonly(dir, { limit: 500 });
    expect(all.map((r) => r.receiptId)).toEqual(expect.arrayContaining([newest.receiptId, first.receiptId!]));
    expect(all.find((r) => r.receiptId === first.receiptId)!.status).toBe("running");
    first.finish({ status: "pass", exitCode: 0 });
  });

  test.skipIf(isRoot)("where nothing can be written, or a symlink leads away, the tests run all the same", async () => {
    withTool('console.log("fine");');
    const outside = path.join(sandbox, "outside");
    fs.mkdirSync(outside);
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.symlinkSync(outside, path.join(stateDir(), "tool-logs"));
    expect(await runToolCapability(dir, "test_runner")).toMatchObject({ ok: true, outputTail: "fine", receiptId: null, logPath: null });
    fs.rmSync(path.join(stateDir(), "tool-logs"));
    write("target.txt", "mine", outside);
    fs.symlinkSync(path.join(outside, "target.txt"), receiptsFile());
    expect(await runToolCapability(dir, "test_runner")).toMatchObject({ ok: true, receiptId: null });
    expect(readRecentToolRunsReadonly(dir)).toEqual([]);
    expect([filesIn(outside), fs.readFileSync(path.join(outside, "target.txt"), "utf8")]).toEqual([["target.txt"], "mine"]);
    fs.rmSync(receiptsFile());
    fs.chmodSync(stateDir(), 0o555);
    try {
      expect(await runToolCapability(dir, "test_runner")).toMatchObject({ ok: true, receiptId: null });
    } finally {
      fs.chmodSync(stateDir(), 0o755);
    }
    // Without git the state folder is in the project, which could be a symlink too
    const plain = path.join(sandbox, "plain");
    write(".sdd/tools.yaml", JSON.stringify({ capabilities: { test_runner: { kind: "cli", command: "echo fine" } } }), plain);
    fs.symlinkSync(outside, path.join(plain, ".sdd/.runtime"));
    expect(await runToolCapability(plain, "test_runner")).toMatchObject({ ok: true, receiptId: null });
    expect(filesIn(outside)).toEqual(["target.txt"]);
  });
});

// --- Test runners -----------------------------------------------------------------------------------------------------

describe("A test runner has to say what it ran", () => {
  const counts = (executed: number | null, passed: number | null = executed, failed: number | null = executed === null ? null : 0, skipped: number | null = executed === null ? null : 0) => ({ recognizedRunner: true, hasSummary: true, executed, passed, failed, skipped });
  test.each([
    ["bun test", "a.test.ts:\n\n 3 pass\n 1 skip\n 1 todo\n 2 fail\n 9 expect() calls\nRan 7 tests across 2 files. [8.00ms]\n", counts(5, 3, 2, 2)],
    ["bun test", " 5 pass\n 0 fail\nRan 5 tests across 1 file. [1.00ms]\nprinted by a test\n 0 pass\n 0 fail\nRan 0 tests across 1 file. [6.00ms]\n", counts(0)],
    ["CI=1 bun test --timeout 5000 (2 of 3 test files, affected by 1 changed file)", "\u001b[32m 1 pass\u001b[0m\n 0 fail\nRan 1 test across 1 file. [6.00ms]\n", counts(1)],
    ["cd x && uv run --group dev pytest -q", "...F\n1 failed, 3 passed, 2 skipped, 1 xfailed, 1 warning in 0.12s\n", counts(5, 4, 1, 2)],
    ["python3 -m pytest", "===== no tests ran in 0.01s =====\n", counts(0)],
    ["npx jest --ci", "Test Suites: 1 passed, 1 total\nTests:       1 failed, 2 skipped, 5 passed, 8 total\n", counts(6, 5, 1, 2)],
    ["pnpm exec vitest run", " Test Files  2 passed (2)\n      Tests  5 passed | 1 skipped (6)\n", counts(5, 5, 0, 1)],
    ["go test ./...", "ok  \tacme/a\t0.1s\n?   \tacme/b\t[no test files]\n", counts(null)],
    ["go test ./...", "?   \tacme/b\t[no test files]\nok  \tacme/a\t0.1s [no tests to run]\n", counts(0)],
    ["go test -v ./...", "--- PASS: TestA (0.00s)\n    --- SKIP: TestA/x (0.00s)\nPASS\nok  \tacme/a\t0.1s\n", counts(1, 1, 0, 1)],
    ["cargo test", "test result: ok. 4 passed; 0 failed; 1 ignored; 0 measured\n\ntest result: ok. 0 passed; 0 failed; 0 ignored\n", counts(4, 4, 0, 1)],
    ["sh -c 'bun test && pytest'", " 1 pass\n 0 fail\nRan 1 test across 1 file. [1ms]\n2 passed in 0.1s\n", counts(3)],
  ])("%s", (command, output, expected) => {
    expect(parseTestRunnerSummary(command, output)).toMatchObject({ ...expected, summaryLine: expect.any(String) });
  });

  test("silence is no summary, and a script owes none", () => {
    for (const command of ["bun test", "pytest", "bunx vitest", "jest", "go test", "cargo test", "bun test && pytest"]) expect(parseTestRunnerSummary(command, "hello\n")).toEqual({ recognizedRunner: true, hasSummary: false, executed: null, passed: null, failed: null, skipped: null });
    expect(parseTestRunnerSummary("bun test && pytest", " 1 pass\n 0 fail\nRan 1 test across 1 file.\n").hasSummary).toBe(false); // Of the second one
    for (const command of ["true", 'node -e "process.exit(0)"', "npm test", "bun run test", "echo bun test", "bun echo.ts test", "constructor", ""]) expect(parseTestRunnerSummary(command, "").recognizedRunner).toBe(false);
    expect(parseTestRunnerSummary("./run-tests.sh", "2 passed in 0.1s\n")).toMatchObject({ recognizedRunner: false, hasSummary: true, executed: 2 });
  });

  const EMPTY = "Test runner exited 0 with no test summary / 0 executed tests (log: ";
  test("one that ran nothing has not passed", async () => {
    withCommand("bun test ./only.test.ts");
    write("only.test.ts", "export {};\n");
    const none = await runToolCapability(dir, "test_runner");
    expect(none).toMatchObject({ ran: true, ok: false, exitCode: 0, summaryMissing: true, parsedCounts: { executed: 0 } });
    expect(none.outputTail).toStartWith(`${EMPTY}${none.logPath})`);
    expect(readRecentToolRunsReadonly(dir)).toMatchObject([{ status: "empty_summary", summaryMissing: true, exitCode: 0, logPath: none.logPath! }]);

    withCommand("bun test ./only.test.ts > /dev/null 2>&1");
    expect(await runToolCapability(dir, "test_runner")).toMatchObject({ ok: false, summaryMissing: true });

    write("only.test.ts", 'import { test } from "bun:test";\ntest("a", () => {});\n');
    withCommand("bun test ./only.test.ts");
    expect(await runToolCapability(dir, "test_runner")).toMatchObject({ ok: true, summaryMissing: false, parsedCounts: { executed: 1, passed: 1, failed: 0, skipped: 0 } });
    expect(readRecentToolRunsReadonly(dir)[0]).toMatchObject({ status: "pass", counts: { executed: 1 }, summary: expect.stringContaining("1 pass, 0 fail. Ran 1 test across 1 file.") });

    for (const command of ["true", `${process.execPath} -e "process.exit(0)"`]) {
      withCommand(command);
      expect(await runToolCapability(dir, "test_runner")).toMatchObject({ ok: true, summaryMissing: false });
    }
  });

  test("runs that go on from a checkpoint are written down too, and a file without tests is never remembered as passed", async () => {
    const root = path.join(sandbox, "suite");
    write("package.json", "{}", root);
    write("a.test.ts", 'import { test } from "bun:test";\ntest("a", () => {});\n', root);
    write("empty.test.ts", "export {};\n", root);
    const go = (files: string[], timeoutMs?: number) => runBunTestsWithCheckpoint(root, files, { checkpointPath: path.join(sandbox, "checkpoint.json"), timeoutMs });
    const last = () => readRecentToolRunsReadonly(root)[0];
    for (let time = 0; time < 2; time++) {
      expect(await go(["empty.test.ts"])).toMatchObject({ ok: false, summaryMissing: true, exitCode: 0, ran: ["empty.test.ts"], skipped: [] });
      expect(last()).toMatchObject({ kind: "bun_test_checkpoint", status: "empty_summary" });
    }
    const first = await go(["a.test.ts"]);
    expect(first).toMatchObject({ ok: true, counts: { executed: 1, passed: 1 }, summaryMissing: false });
    expect(last()).toMatchObject({ receiptId: first.receiptId!, status: "pass", logPath: first.logPath!, counts: { executed: 1 } });
    expect(await go(["a.test.ts"])).toMatchObject({ ok: true, ran: [], skipped: ["a.test.ts"], summaryMissing: false });
    expect(last()).toMatchObject({ status: "pass", summary: expect.stringContaining("not run again: passed before") });
    write("slow.test.ts", 'import { test } from "bun:test";\nconsole.log("slow one began");\ntest("s", () => Bun.sleep(20_000), 30_000);\n', root);
    const slow = await go(["slow.test.ts"], 900);
    expect(slow).toMatchObject({ ok: false, timedOut: true });
    expect(last()).toMatchObject({ status: "timeout", exitCode: 124 });
    expect(fs.readFileSync(slow.logPath!, "utf8")).toContain("slow one began");
  }, 30_000);

  test("test_runner with a checkpoint has one receipt, not two", async () => {
    write("a.test.ts", 'import { test } from "bun:test";\ntest("a", () => {});\n');
    withCommand("bun test");
    const run = await runToolCapability(dir, "test_runner", { resumeCheckpoint: true });
    expect(run).toMatchObject({ ok: true, parsedCounts: { executed: 1 } });
    expect(lines().map((line) => [line.receiptId, line.phase])).toEqual([[run.receiptId, "started"], [run.receiptId, "finished"]]);
  });
});

// --- Goals ------------------------------------------------------------------------------------------------------------

const projectId = () => loadProject(dir).config.project.id;
function inStore<T>(work: (store: GoalStore) => T, goalId = GOAL): T {
  const store = new GoalStore(dir, projectId(), goalId, () => new Date(NOW));
  try {
    return work(store);
  } finally {
    store.close();
  }
}
const runRecord = (over: Partial<GoalRunRecord> = {}): GoalRunRecord => ({
  goalId: GOAL, runId: RUN, specSha: "spec", verificationPlanSha: "checks", planRevision: 1, baseBranch: "main", baseSha: sha("0"), candidateSha: sha("a"), candidateTreeSha: "tree", verifiedBaseSha: null,
  initiativeId: "goal-g", worktreeDir: null, branchName: null, status: "EXECUTING", repairsUsed: 0, baseRefreshesUsed: 0, spentUsd: 1.5, limitUsd: 10, problemCode: null, problemDetail: null, createdAt: NOW, updatedAt: NOW, ...over,
});
const groupRecord = (groupId: string, over: Partial<GoalGroupRecord> = {}): Omit<GoalGroupRecord, "updatedAt"> => ({
  runId: RUN, planRevision: 1, groupId, groupHash: `hash-${groupId}`, engine: "direct-fix", initiativeId: `init-${groupId}`, status: "executing", baseSha: sha("0"), headSha: sha("1"), treeSha: null, repairsUsed: 0, ...over,
});
const proof = (outcomeId: string, over: Partial<OutcomeProofRecord> = {}): OutcomeProofRecord => ({
  proofKey: `key-${outcomeId}-${over.treeSha ?? "tree"}`, outcomeId, candidateSha: sha("a"), treeSha: "tree", checkerBlobsSha: "c", verificationPlanSha: "checks", allowlistedEnvDigest: "e", verdict: "FAIL", testsExecuted: 4, testsPassed: 3, testsFailed: 1,
  testsSkipped: 0, metricValue: null, reusedFromCache: false, summary: "Command exited with code 1.", details: {}, verifiedAt: NOW, ...over,
});
const scaffold = (goalId = GOAL, title = "Totals are right") =>
  initGoalScaffold(dir, { id: goalId, title, goal: "G", outcomes: [{ id: "OUT-A", description: "d", verification_kind: "command" }] });
/** A halted goal with a secret wherever somebody could have written one. */
const halted = () => {
  scaffold(GOAL, `Totals Bearer ${SECRET}`);
  inStore((store) => {
    store.upsertRun(runRecord({ status: "WAITING_FOR_HUMAN", problemCode: "repair-gave-up", problemDetail: `Diagnosis: Cookie: sid=${SECRET}`, repairsUsed: 2, deliveryMode: "mode_a_prs", deliveryPhase: "groups_active" }));
    store.upsertGroup(groupRecord("a", { deliveryPhase: "pr_open", prId: "7", prUrl: `https://bob:${SECRET}@github.com/acme/repo/pull/7`, prBaseBranch: "main", deliveryProblemCode: "PR_CLOSED", deliveryProblemDetail: `Diagnosis: password=${SECRET}` }));
    store.saveProof(proof("OUT-A", { summary: `Diagnosis: Authorization: Bearer ${SECRET}`, details: { stderrTail: "Expected: 20\nReceived: 1\n(fail) adds\n" } }));
    store.saveProof(proof("OUT-A", { treeSha: "older", verdict: "PASS", summary: "PASS", verifiedAt: "2026-12-02T00:00:00.000Z" }));
    store.saveProof(proof("OUT-B", { verdict: "PASS", testsFailed: 0, summary: "PASS" }));
    store.addSteeringNote({ goalId: GOAL, runId: RUN, groupId: "a", actor: "lead", note: "Steering-text" });
  });
};
const versionTo = (version: number) => {
  const db = new Database(resolveGoalDbPathReadonly(dir, projectId(), GOAL));
  for (const table of ["goal_friction_events", "evidence_recordings", "goal_delivery_history", "goal_steering_notes", "goal_observer_events"]) db.exec(`DROP TABLE ${table};`);
  if (version < 2) for (const table of ["goal_groups", "plan_approvals", "settled_findings"]) db.exec(`DROP TABLE ${table};`);
  db.exec(`PRAGMA user_version = ${version};`);
  db.close();
};

describe("Goals as they are in their databases", () => {
  test("a halted goal has its groups, proofs of the current files and its dossier, without a secret", () => {
    halted();
    const [goal, ...others] = collectWorkspaceGoalsReadonly(dir);
    expect(others).toEqual([]);
    expect(goal).toMatchObject({
      projectId: projectId(), projectRelPath: ".", goalId: GOAL, status: "WAITING_FOR_HUMAN", halted: true, deliveryMode: "mode_a_prs", deliveryPhase: "groups_active", planRevision: 1, baseBranch: "main", candidateSha: "aaaaaaaa",
      spentUsd: 1.5, limitUsd: 10, repairsUsed: 2, problemCode: "repair-gave-up", updatedAt: NOW, steeringNotesCount: 1, observerEventsCount: 0, recordingsCount: 0,
      groups: [{ groupId: "a", engine: "direct-fix", status: "executing", deliveryPhase: "pr_open", prId: "7", prBaseBranch: "main", deliveryProblemCode: "PR_CLOSED" }],
      outcomes: [{ outcomeId: "OUT-A", verdict: "FAIL", testsExecuted: 4, testsFailed: 1 }, { outcomeId: "OUT-B", verdict: "PASS" }],
      dossier: { passedOutcomes: ["OUT-B"], remainingOutcomes: ["OUT-A"], nextActions: expect.arrayContaining(["sdd goal reopen g --group a", "sdd goal resume g"]) },
    });
    expect(goal.dossier!.clusters[0]).toMatchObject({ category: "assertion", failureLayer: "verification", preventableAt: "spec" });
    expect(JSON.stringify(goal)).not.toContain(SECRET);
    expect(JSON.stringify(goal)).not.toContain("Steering-text");
  });

  test("only a halted goal has a dossier, and approvals are counted where one is waited for", () => {
    scaffold();
    expect(collectWorkspaceGoalsReadonly(dir)).toMatchObject([{ status: "NOT_STARTED", title: "Totals are right", dossier: null }]);
    expect(fs.existsSync(stateDir())).toBe(false);
    const as = (over: Partial<GoalRunRecord>) => {
      inStore((store) => store.upsertRun(runRecord(over)));
      return collectWorkspaceGoalsReadonly(dir)[0];
    };
    expect(as({})).toMatchObject({ status: "EXECUTING", dossier: null, pendingApprovalsCount: 0 });
    expect(as({ status: "PLAN_GATE" })).toMatchObject({ status: "PLAN_GATE", dossier: null, pendingApprovalsCount: 1 }); // Not what was read before
    expect(collectWorkspaceGoalsReadonly(dir, { initiativeFilter: "GOAL-G" })).toHaveLength(1);
    expect(collectWorkspaceGoalsReadonly(dir, { initiativeFilter: "other" })).toEqual([]);
  });

  test.each([1, 4, 8])("a database of version %d is read as it is", (version) => {
    halted();
    versionTo(version);
    expect(collectWorkspaceGoalsReadonly(dir)).toMatchObject([{ status: "WAITING_FOR_HUMAN", steeringNotesCount: 0, groups: version < 2 ? [] : [{ groupId: "a" }], dossier: { remainingOutcomes: ["OUT-A"] } }]);
    const db = new Database(resolveGoalDbPathReadonly(dir, projectId(), GOAL), { readonly: true });
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: version });
    db.close();
  });

  test.skipIf(isRoot)("nothing is made or changed, also in folders that nobody may write to, and no lock is waited for", () => {
    halted();
    const store = new GoalStore(dir, projectId(), GOAL, () => new Date(NOW));
    const lock = store.acquireOwnerLock();
    const folder = path.dirname(resolveGoalDbPathReadonly(dir, projectId(), GOAL));
    const all = () => filesIn(dir).map((file) => [file, fs.lstatSync(path.join(dir, file)).mtimeMs]);
    const files = all();
    fs.chmodSync(folder, 0o555);
    try {
      expect(collectWorkspaceGoalsReadonly(dir)).toMatchObject([{ status: "WAITING_FOR_HUMAN", dossier: {} }]);
      expect(all()).toEqual(files);
    } finally {
      fs.chmodSync(folder, 0o755);
      lock.release();
      store.close();
    }
  });

  test("a damaged database is shown as such, and hides no other goal", () => {
    halted();
    scaffold("broken");
    const file = resolveGoalDbPathReadonly(dir, projectId(), "broken");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "no database ".repeat(100));
    const goals = collectWorkspaceGoalsReadonly(dir);
    expect(goals).toMatchObject([{ goalId: GOAL, status: "WAITING_FOR_HUMAN" }, { goalId: "broken", status: "UNREADABLE", unreadableReason: expect.any(String), dossier: null }]);
  });

  test("the newest goals of a project are kept", () => {
    for (let i = 0; i < UI_CAPS.maxGoalsPerProduct + 3; i++) scaffold(`g${i}`);
    scaffold("z-last");
    inStore((store) => store.upsertRun(runRecord({ goalId: "z-last" })), "z-last");
    const goals = collectWorkspaceGoalsReadonly(dir);
    expect(goals).toHaveLength(UI_CAPS.maxGoalsPerProduct);
    expect(goals[0]).toMatchObject({ goalId: "z-last", status: "EXECUTING" });
  });

  test("the dossier leads to the logs of the runs that did not pass, and only to those of this goal", async () => {
    halted();
    inStore((store) => store.upsertRun({ ...store.getRun(GOAL)!, createdAt: new Date(Date.now() - 60_000).toISOString() }));
    withTool('console.log("x"); await Bun.sleep(20_000);');
    const slow = await runToolCapability(dir, "test_runner", { timeoutMs: 500, goalId: GOAL });
    await runArgvAllowlisted(dir, ["true"], { rootDir: dir, goalId: GOAL });
    await runArgvAllowlisted(dir, ["false"], { rootDir: dir, goalId: "another" });
    const dossier = buildEscalationDossier({ rootDir: dir, projectId: projectId(), goalId: GOAL });
    expect(dossier.toolRuns).toMatchObject([{ status: "timeout", receiptId: slow.receiptId!, logPath: slow.logPath!, exitCode: 124 }, { status: "pass", command: "true" }]);
    expect(renderEscalationDossier(dossier)).toContain(`timeout test_runner: bun tool.ts — Timed out after 500ms | log: ${slow.logPath}`);
    expect(summarizeEscalation(dossier).join("\n")).toContain(`log: ${slow.logPath}`);
    expect(collectWorkspaceGoalsReadonly(dir)[0].dossier!.toolRuns).toMatchObject([{ status: "timeout", logPath: slow.logPath! }]);
  });
});

// --- The dashboard ----------------------------------------------------------------------------------------------------

describe("Goals and runs in the dashboard", () => {
  test("the snapshot has both, and a file for others has no text about what went wrong", async () => {
    halted();
    inStore((store) => store.upsertRun({ ...store.getRun(GOAL)!, createdAt: new Date(Date.now() - 60_000).toISOString() }));
    write("tool.ts", 'console.log("Diagnosis: it broke"); process.exit(1);');
    write(".sdd/tools.yaml", JSON.stringify({ capabilities: { test_runner: { kind: "cli", command: "bun tool.ts --customer Acme" } } }));
    const run = await runToolCapability(dir, "test_runner");
    const own = buildFactoryUiSnapshot(dir);
    expect(own.goals).toMatchObject([{ goalId: GOAL, dossier: {} }]);
    expect(own.toolRuns).toMatchObject([{ projectId: projectId(), status: "fail", command: "bun tool.ts --customer Acme", logPath: run.logPath!, outputTail: "Diagnosis: it broke" }]);
    expect(JSON.stringify(own)).not.toContain(SECRET);

    const { snapshot, outPath } = exportFactoryUiSnapshot(dir, path.join(sandbox, "out.html"));
    expect(snapshot.goals).toMatchObject([{ goalId: GOAL, status: "WAITING_FOR_HUMAN", dossier: null, problemDetail: null, outcomes: [{ outcomeId: "OUT-A", verdict: "FAIL", summary: "" }, {}], groups: [{ groupId: "a", prUrl: null, deliveryProblemDetail: null }] }]);
    expect(snapshot.toolRuns).toMatchObject([{ status: "fail", exitCode: 1, command: "", logPath: null, summary: "", outputTail: "" }]);
    const html = fs.readFileSync(outPath, "utf8");
    const passedOn = renderProblemSummary(summarizeProblems(dir, loadProject(dir), { days: 30, now: Date.now() }));
    for (const text of [html, passedOn]) for (const word of [SECRET, "Diagnosis", "Steering-text", "customer Acme", "tool-logs/tr-", "acme/repo"]) expect(text).not.toContain(word);
    expect(html).toContain("renderGoalsPanel");
    expect(html).not.toMatch(/<script[^>]+src=/i);
  });

  test("the live server shows them, and a change of a database or of the receipts comes as the next revision", async () => {
    scaffold();
    inStore((store) => store.upsertRun(runRecord()));
    const server = startFactoryUiServer({ workspaceRoot: dir, port: 0, ssePollIntervalMs: 100, disableFsWatch: true });
    const stop = new AbortController();
    try {
      const headers = { Cookie: `sdd_ui_session=${server.sessionToken}` };
      const get = (route: string, init: RequestInit = { headers }) => fetch(`${server.url}${route}`, init);
      const module = await get("modules/goals.js");
      expect([module.status, module.headers.get("content-type")]).toEqual([200, "application/javascript; charset=utf-8"]);
      const policy = module.headers.get("content-security-policy")!;
      expect(policy).toContain("style-src 'self';");
      expect(policy).toContain("script-src 'self';");
      expect(await (await get("")).text()).toContain('<script src="/modules/goals.js"></script>');
      expect((await get("modules/goals.js", {})).status).toBe(401);
      expect((await get("modules/other.js")).status).toBe(404);
      expect((await get("api/snapshot", { headers, method: "POST" })).status).toBe(405);
      expect((await get("api/snapshot", { headers: { ...headers, Origin: "https://evil.example.com" } })).status).toBe(403);
      const snapshot = async () => (await get("api/snapshot")).json() as Promise<ReturnType<typeof buildFactoryUiSnapshot>>;
      expect(await snapshot()).toMatchObject({ mode: "readonly", goals: [{ goalId: GOAL, status: "EXECUTING" }], toolRuns: [] });

      const reader = (await get("api/events", { headers, signal: stop.signal })).body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      const revisions = () => [...text.matchAll(/"revision":(\d+)/g)].map(([, n]) => Number(n));
      const next = async () => {
        for (const seen = revisions().length; revisions().length <= seen; ) text += decoder.decode((await reader.read()).value, { stream: true });
        return revisions().at(-1)!;
      };
      const first = await next();
      inStore((store) => store.upsertRun(runRecord({ status: "PLAN_GATE" })));
      const second = await next();
      expect(second).toBeGreaterThan(first);
      expect((await snapshot()).goals[0].status).toBe("PLAN_GATE");
      const run = startToolRun(dir, { kind: "test_runner", command: "bun test" });
      expect(await next()).toBeGreaterThan(second);
      while ((await snapshot()).toolRuns[0]?.status !== "running") await next();
      run.finish({ status: "pass", exitCode: 0, counts: { executed: 2, passed: 2, failed: 0, skipped: 0 } });
      while ((await snapshot()).toolRuns[0].status !== "pass") await next();
      expect(revisions()).toEqual([...new Set(revisions())].sort((a, b) => a - b));
    } finally {
      stop.abort();
      server.stop();
    }
  }, 30_000);

  test("without a goal the server makes no folder for them", async () => {
    const server = startFactoryUiServer({ workspaceRoot: dir, port: 0, ssePollIntervalMs: 100 });
    const stop = new AbortController();
    try {
      const events = await fetch(`${server.url}api/events`, { headers: { Cookie: `sdd_ui_session=${server.sessionToken}` }, signal: stop.signal });
      await events.body!.getReader().read();
      for (const name of ["goals", "tool-logs", "tool-runs.jsonl"]) expect(fs.existsSync(path.join(stateDir(), name))).toBe(false);
    } finally {
      stop.abort();
      server.stop();
    }
  });

  test("the tab is made of elements and texts only", () => {
    const assets = path.join(REPO_ROOT, "assets/factory-ui");
    const source = fs.readFileSync(path.join(assets, "modules/goals.js"), "utf8");
    expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\bstyle\b\s*[:=]|setAttribute|\beval\b/);
    const index = fs.readFileSync(path.join(assets, "index.html"), "utf8");
    for (const part of ['data-tab="goals"', 'id="panel-goals"', 'id="tab-goals-count"']) expect(index).toContain(part);
    expect(index).not.toMatch(/\sstyle=/);
  });

  test("the tab draws every kind of goal and run, and only a clean https address becomes a link", async () => {
    halted();
    scaffold("broken");
    write("state.sqlite", "nothing ".repeat(100), path.dirname(resolveGoalDbPathReadonly(dir, projectId(), "broken")));
    scaffold("new");
    startToolRun(dir, { kind: "test_runner", command: "<img src=x>" });
    const snapshot = buildFactoryUiSnapshot(dir);
    type Node = { tag: string; attrs: Record<string, unknown>; children: Array<Node | string> };
    const el = (tag: string, attrs: Record<string, unknown> | null, children: Array<Node | string | null> = []): Node => ({ tag, attrs: attrs ?? {}, children: children.filter((child) => child !== null) });
    const draw = (snap: unknown): Node => {
      const panel = { ...el("section", {}), appendChild: (child: Node) => panel.children.push(child) };
      const window = {} as { SddUiModules: { renderGoalsPanel: (panel: unknown, snap: unknown, helpers: unknown) => void } };
      new Function("window", "URL", fs.readFileSync(path.join(REPO_ROOT, "assets/factory-ui/modules/goals.js"), "utf8"))(window, URL);
      window.SddUiModules.renderGoalsPanel(panel, snap, { el, clear: () => {}, copyCmdBox: (text: string) => el("code", { text }), fmtMs: (ms: number) => `${ms}ms` });
      return panel;
    };
    const all = (node: Node): Node[] => [node, ...node.children.flatMap((child) => (typeof child === "string" ? [] : all(child)))];
    const textIn = (node: Node) => all(node).flatMap((n) => [n.attrs.text, ...n.children.filter((child) => typeof child === "string")]).filter(Boolean).join("\n");
    const text = textIn(draw(snapshot));
    for (const said of ["WAITING FOR HUMAN", "Why it stopped", "layer: verification", "preventable at: spec", "sdd goal resume g", "OUT-A FAIL (3/4)", "Its database cannot be read", "It has not been run yet.", "running", "<img src=x>"]) expect(text).toContain(said);
    const linksFor = (prUrl: string) => {
      const goals = snapshot.goals.map((goal) => ({ ...goal, groups: goal.groups.map((g) => ({ ...g, prUrl })) }));
      return all(draw({ ...snapshot, goals })).filter((n) => n.tag === "a").map((n) => n.attrs.href);
    };
    expect(linksFor("https://github.com/acme/repo/pull/7")).toEqual(["https://github.com/acme/repo/pull/7"]);
    for (const bad of ["javascript:alert(1)", "http://github.com/a", "https://a:b@github.com/a", "local"]) expect(linksFor(bad)).toEqual([]);
    expect(textIn(draw({}))).toContain("No goal yet.");
  });

  test("Slice 3.3 P0 closures: symlinked git sdd-state, oversized unfinished secret lines, quoted password argv, versioned runners, Vitest skipped-only, and per-file skipped checkpoints", async () => {
    // P0 #1: symlinked Git sdd-state directory must be rejected (zero writes outside repo)
    const outside = path.join(sandbox, "outside-state");
    fs.mkdirSync(outside, { recursive: true });
    fs.rmSync(stateDir(), { recursive: true, force: true });
    fs.symlinkSync(outside, stateDir());
    const rejected = startToolRun(dir, { kind: "test_runner", command: "bun test" });
    expect(rejected.receiptId).toBeNull();
    expect(fs.readdirSync(outside)).toEqual([]);
    fs.rmSync(stateDir(), { force: true });

    // P0 #2: oversized unfinished password= line interleaved with stderr never leaks secret value
    const ev = startToolRun(dir, { kind: "test_runner", command: "bun test" });
    ev.write(`password=${"x".repeat(70_000)}`, "stdout");
    ev.write("intervening stderr line\n", "stderr");
    ev.write("S3cr3tTailValue\nnormal line\n", "stdout");
    ev.finish({ status: "pass", exitCode: 0, summary: "done" });
    const logContent = fs.readFileSync(ev.logPath!, "utf8");
    expect(logContent).not.toContain("S3cr3tTailValue");
    expect(logContent).toContain("[oversized line truncated]");
    expect(logContent).toContain("normal line");

    // P0 #3: quoted argv `--password=correct horse battery staple` is fully redacted before quoting
    const res = await runArgvAllowlisted(dir, [process.execPath, "-e", "process.exit(0)", "--password=correct horse battery staple"], { rootDir: dir });
    expect(res.ok).toBe(true);
    const receipts = readRecentToolRunsReadonly(dir, { limit: 5 });
    const latest = receipts.find((r) => r.receiptId === res.receiptId)!;
    expect(latest.command).not.toContain("correct");
    expect(latest.command).not.toContain("horse battery staple");
    expect(latest.command).toContain("[REDACTED:secret-field]");

    // P0 #4 & #5: version-qualified npx/bunx runners & Vitest skipped-only output fail closed as empty_summary
    expect(parseTestRunnerSummary("npx jest@29 --passWithNoTests", "No tests found")).toMatchObject({ recognizedRunner: true, hasSummary: false });
    expect(parseTestRunnerSummary("bunx vitest@latest run --passWithNoTests", "Test Files  1 skipped (1)\n")).toMatchObject({ recognizedRunner: true, hasSummary: false });

    // P0 #6: entirely skipped test file alongside a passing file is NEVER checkpointed as passed
    const suiteDir = path.join(sandbox, "skip-suite");
    fs.mkdirSync(suiteDir, { recursive: true });
    fs.writeFileSync(path.join(suiteDir, "package.json"), "{}");
    fs.writeFileSync(path.join(suiteDir, "a.test.ts"), 'import { test } from "bun:test"; test("ok", () => {});\n');
    fs.writeFileSync(path.join(suiteDir, "b.test.ts"), 'import { test } from "bun:test"; test.skip("sk", () => {});\n');
    const cp = path.join(sandbox, "skip-cp.json");
    const first = await runBunTestsWithCheckpoint(suiteDir, ["a.test.ts", "b.test.ts"], { checkpointPath: cp });
    expect(first.ok).toBe(true);
    const second = await runBunTestsWithCheckpoint(suiteDir, ["b.test.ts"], { checkpointPath: cp });
    expect(second.ran).toEqual(["b.test.ts"]);
    expect(second.ok).toBe(false);
    expect(second.summaryMissing).toBe(true);
  });
});
