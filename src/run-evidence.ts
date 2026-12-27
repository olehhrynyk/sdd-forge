import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWriteFileSync, locateRepoStateDir, withFileLockSync } from "./factory/concurrency.ts";
import { RunError } from "./factory/problems.ts";
import { redactSecrets } from "./factory/ui-model.ts";
import { runCommand } from "./run-command.ts";

/**
 * What is kept of every command that tests or checks a project: a line in `tool-runs.jsonl` before it starts, another one when
 * it has ended, and what it printed in `tool-logs/<receipt>.log`. Both are in the state folder of the repository. A run that
 * was killed together with this program still has its first line and most of its log. Keeping them never makes a run fail:
 * where nothing can be written, nothing is kept.
 */

const RECEIPTS_FILE = "tool-runs.jsonl";
const LOGS_DIR = "tool-logs";
export const TOOL_RUN_CAPS = {
  /** In the memory of this program, for each of stdout and stderr. */
  memoryChars: 64 * 1024,
  logBytes: 512 * 1024,
  logs: 50,
  outputTailChars: 1_200,
  /** Above this the oldest receipts go. */
  receiptsBytes: 512 * 1024,
  receiptsKept: 100,
} as const;

const RECEIPT_ID_RE = /^tr-[a-z0-9]{1,16}-[a-f0-9]{8}$/;
const LOG_NAME_RE = /^tr-[a-z0-9]{1,16}-[a-f0-9]{8}\.log$/;
/** A receipt of another computer that shares the folder says nothing about a process here. After this long it is given up. */
const FOREIGN_RUN_MS = 24 * 60 * 60_000;

export const FINISHED_TOOL_RUN_STATUSES = ["pass", "fail", "timeout", "missing_binary", "empty_summary", "crashed"] as const;
export type FinishedToolRunStatus = (typeof FINISHED_TOOL_RUN_STATUSES)[number];
export type ToolRunStatus = FinishedToolRunStatus | "running";

export interface ToolRunCounts {
  executed: number;
  passed: number;
  failed: number;
  skipped: number;
}

export interface ToolRunReceipt {
  receiptId: string;
  /** The capability in `.sdd/tools.yaml`, `bun_test_checkpoint` or `verification`. */
  kind: string;
  command: string;
  /** From the root of the repository, so it is the same in every worktree. */
  cwd: string;
  /** The goal it ran for, when it was told. */
  goalId: string | null;
  /** `crashed`: something ended it from outside, or the program that started it is gone without a word. */
  status: ToolRunStatus;
  startedAt: string;
  finishedAt: string | null;
  /** Of the program that started it. */
  pid: number;
  exitCode: number | null;
  durationMs: number | null;
  summary: string;
  counts: ToolRunCounts | null;
  summaryMissing: boolean;
  /** Null when there is none, or not any more. */
  logPath: string | null;
  outputTail: string;
}

// --- Output -----------------------------------------------------------------------------------------------------------

/** The beginning and the end of a text. What is left out between them is whole lines, so no secret is cut off from its name. */
export class BoundedText {
  private head = "";
  private tail = "";
  private total = 0;
  private readonly headMax: number;
  private readonly tailMax: number;

  constructor(maxChars: number) {
    this.headMax = Math.floor(maxChars / 4);
    this.tailMax = maxChars - this.headMax;
  }

  append(text: string): void {
    this.total += text.length;
    const free = this.tail === "" ? this.headMax - this.head.length : 0;
    this.head += text.slice(0, free);
    this.tail += text.slice(free);
    if (this.tail.length > 2 * this.tailMax) this.tail = this.tail.slice(-this.tailMax);
  }

  toString(): string {
    if (this.total <= this.headMax + this.tailMax) return this.head + this.tail;
    const head = this.head.slice(0, this.head.lastIndexOf("\n") + 1);
    const cut = this.tail.slice(-this.tailMax);
    const start = /[\r\n]/.exec(cut) ?? /\s/.exec(cut);
    const tail = start ? cut.slice(start.index + 1) : cut;
    return `${head}[... ${this.total - head.length - tail.length} characters left out ...]\n${tail}`;
  }
}

export interface CapturedRun {
  exitCode: number;
  /** Something else than the time limit ended it. */
  signalCode: string | null;
  timedOut: boolean;
  /** Of each at most `TOOL_RUN_CAPS.memoryChars`. */
  stdout: string;
  stderr: string;
}

/**
 * Runs a command and reads what it prints while it runs. So nothing is lost when the time is up, or when something that it
 * started outlives it and still holds the pipe. Throws when it cannot be started.
 */
export async function runCaptured(
  argv: string[],
  opts: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number; killAfterMs?: number; onOutput?: (text: string, from: "stdout" | "stderr") => void },
): Promise<CapturedRun> {
  const proc = Bun.spawn(argv, { cwd: opts.cwd, env: opts.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const kept = { stdout: new BoundedText(TOOL_RUN_CAPS.memoryChars), stderr: new BoundedText(TOOL_RUN_CAPS.memoryChars) };
  const readers: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
  let isOver = false;
  const read = async (from: "stdout" | "stderr") => {
    const reader = (proc[from] as ReadableStream<Uint8Array>).getReader();
    readers.push(reader);
    const decoder = new TextDecoder();
    const take = (text: string) => {
      if (isOver || text === "") return;
      kept[from].append(text);
      opts.onOutput?.(text, from);
    };
    try {
      for (let part = await reader.read(); !part.done; part = await reader.read()) take(decoder.decode(part.value, { stream: true }));
    } finally {
      take(decoder.decode());
    }
  };
  const drained = Promise.allSettled([read("stdout"), read("stderr")]);

  let timedOut = false;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const after = (ms: number, act: () => void) => void timers.push(setTimeout(act, ms));
  const kill = (signal: NodeJS.Signals) => {
    try {
      proc.kill(signal);
    } catch {
      // It has ended meanwhile
    }
  };
  if (opts.timeoutMs !== undefined) {
    after(opts.timeoutMs, () => {
      timedOut = true;
      kill("SIGTERM");
      after(opts.killAfterMs ?? 150, () => kill("SIGKILL"));
    });
  }
  try {
    const exitCode = await proc.exited;
    for (const timer of timers.splice(0)) clearTimeout(timer); // The time counts for the command, and not for reading the rest
    const drainMs = timedOut ? 200 : 2_000;
    await Promise.race([drained, new Promise<void>((resolve) => after(drainMs, resolve))]);
    for (const reader of readers) reader.cancel().catch(() => {});
    await Promise.race([drained, new Promise<void>((resolve) => after(50, resolve))]); // The last part of a character
    return { exitCode: timedOut ? 124 : exitCode, signalCode: timedOut ? null : proc.signalCode, timedOut, stdout: kept.stdout.toString(), stderr: kept.stderr.toString() };
  } finally {
    isOver = true;
    for (const timer of timers) clearTimeout(timer);
  }
}

// --- What a test runner says at the end -------------------------------------------------------------------------------

export interface TestRunnerSummary {
  /** The command starts a test runner that always says at its end how many tests it ran. */
  recognizedRunner: boolean;
  hasSummary: boolean;
  /** Passed and failed, without skipped ones. Null when the runner does not say how many, like `go test` without `-v`. */
  executed: number | null;
  passed: number | null;
  failed: number | null;
  skipped: number | null;
  summaryLine?: string;
}
type RunnerSummary = Omit<TestRunnerSummary, "recognizedRunner">;

const RUNNERS = ["bun", "pytest", "jest", "vitest", "go", "cargo"] as const;
type Runner = (typeof RUNNERS)[number];

/** The words of each command in a line of shell: `a "b c" && d` is `[["a", "b c"], ["d"]]`. */
function commandsIn(line: string): string[][] {
  const commands: string[][] = [[]];
  let word = "";
  let isWord = false;
  let quote = "";
  const endWord = () => {
    if (isWord) commands.at(-1)!.push(word);
    word = "";
    isWord = false;
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && quote !== "'") {
      word += line[++i] ?? "";
      isWord = true;
    } else if (quote ? ch === quote : ch === "'" || ch === '"') {
      quote = quote ? "" : ch;
      isWord = true;
    } else if (quote) word += ch;
    else if (/[\n|&;()`]/.test(ch)) {
      endWord();
      commands.push([]);
    } else if (/\s/.test(ch)) endWord();
    else {
      word += ch;
      isWord = true;
    }
  }
  endWord();
  return commands.filter((words) => words.length > 0);
}

/** What only starts the command after it, and which word has to come first. */
const WRAPPERS: Record<string, RegExp | null> = {
  env: null, "cross-env": null, time: null, nice: null, nohup: null, exec: null, command: null, npx: null, bunx: null, pnpx: null, uvx: null, "xvfb-run": null,
  bun: /^(x|run)$/, npm: /^exec$/, pnpm: /^(exec|dlx)$/, yarn: /^(exec|dlx|run)$/, uv: /^run$/, poetry: /^run$/, pdm: /^run$/, pipenv: /^run$/, hatch: /^run$/, rye: /^run$/,
};
/** Options of these whose value is the next word. */
const VALUE_OPTIONS = new Set(["--cwd", "--config", "--env-file", "--with", "--with-editable", "--with-requirements", "--group", "--only-group", "--extra", "--python", "--package", "--project", "--directory", "--filter", "-F", "-C", "-n", "-p", "-u"]);
const programOf = (word: string): string => path.posix.basename(word.replaceAll("\\", "/")).replace(/\.(exe|cmd|m?js)$/, "");

/** The words without the variables and options in front. */
function withoutOptions(words: string[]): string[] {
  let at = 0;
  while (at < words.length && (/^[A-Za-z_]\w*=/.test(words[at]) || words[at].startsWith("-"))) at += VALUE_OPTIONS.has(words[at]) ? 2 : 1;
  return words.slice(at);
}

const stripPackageVersion = (word: string): string => word.replace(/^(@[^/@]+\/)?([^@]+)@.+$/, "$1$2");

function runnersOf(words: string[]): Runner[] {
  const [first = "", ...rest] = withoutOptions(words);
  const name = stripPackageVersion(programOf(first));
  const [verb = "", ...others] = withoutOptions(rest);
  if (/^(ba|da|z)?sh$/.test(name)) {
    const script = rest.findIndex((word) => /^-[a-z]*c$/.test(word));
    return script >= 0 ? commandsIn(rest[script + 1] ?? "").flatMap(runnersOf) : [];
  }
  if (name === "bun" && verb === "test") return ["bun"];
  if (name === "go" && verb === "test") return ["go"];
  if (name === "cargo" && (verb === "test" || (verb.startsWith("+") && others[0] === "test"))) return ["cargo"];
  if (name === "pytest" || name === "py.test") return ["pytest"];
  if (/^((python|pypy)[\d.]*|coverage)$/.test(name)) return rest.some((word, i) => word === "-m" && rest[i + 1] === "pytest") ? ["pytest"] : [];
  const js = [name, ...(/^(node|yarn|pnpm)$/.test(name) ? [stripPackageVersion(programOf(verb))] : [])].find((word) => word === "jest" || word === "vitest");
  if (js) return [js as Runner];
  if (!Object.hasOwn(WRAPPERS, name)) return [];
  const wrapped = WRAPPERS[name];
  return wrapped === null ? runnersOf(rest) : wrapped.test(verb) ? runnersOf(others) : [];
}

const NO_SUMMARY: RunnerSummary = { hasSummary: false, executed: null, passed: null, failed: null, skipped: null };
const total = (matches: Iterable<RegExpMatchArray>): number => [...matches].reduce((sum, [, count]) => sum + Number(count), 0);
const summaryOf = (passed: number, failed: number, skipped: number, summaryLine: string): RunnerSummary => ({ hasSummary: true, executed: passed + failed, passed, failed, skipped, summaryLine: summaryLine.trim().slice(0, 300) });
const lastMatch = (text: string, pattern: RegExp): RegExpMatchArray | undefined => [...text.matchAll(pattern)].at(-1);

/** Each one looks for the summary that the runner itself printed last, because a test can print one too. */
const SUMMARIES: Record<Runner, (output: string) => RunnerSummary> = {
  bun: (output) => {
    const ran = lastMatch(output, /^[ \t]*Ran (\d+) tests? across \d+ files?.*$/gm);
    const lastCount = lastMatch(output, /^[ \t]*\d+ (?:pass|fail)[ \t]*$/gm);
    if (!ran && !lastCount) return NO_SUMMARY;
    // The numbers stand right above it, one on each line
    const above = output.slice(0, ran ? ran.index : lastCount!.index! + lastCount![0].length).trimEnd().split(/\r?\n/).slice(-12);
    const block = above.slice(above.findLastIndex((line) => !/^\s*\d+ (pass|fail|skip|todo|filtered out|errors?|expect\(\) calls?|snapshots?\b.*)\s*$/.test(line)) + 1);
    const count = (what: string) => Number(block.map((line) => new RegExp(`^\\s*(\\d+) ${what}\\s*$`).exec(line)?.[1]).find(Boolean) ?? 0);
    if (block.length === 0) return { ...NO_SUMMARY, hasSummary: true, executed: Number(ran![1]), summaryLine: ran![0].trim() };
    return summaryOf(count("pass"), count("fail"), count("skip") + count("todo"), `${block.map((line) => line.trim()).filter((line) => /(pass|fail|skip|todo)$/.test(line)).join(", ")}${ran ? `. ${ran[0].trim()}` : ""}`);
  },
  pytest: (output) => {
    const line = lastMatch(output, /^[= ]*((?:\d+ [a-z]+(?:, )?)+|no tests ran) in [\d.]+ ?s.*$/gm);
    if (!line) return NO_SUMMARY;
    const count = (what: string) => total(line[1].matchAll(new RegExp(`(\\d+) (?:${what})\\b`, "g")));
    return summaryOf(count("passed|xpassed|xfailed"), count("failed|errors?"), count("skipped"), line[0].replace(/^[= ]+|[= ]+$/g, ""));
  },
  jest: (output) => {
    const line = lastMatch(output, /^[ \t]*Tests:[ \t]+(.*\d+ total.*)$/gm);
    if (!line) return NO_SUMMARY;
    const count = (what: string) => total(line[1].matchAll(new RegExp(`(\\d+) ${what}\\b`, "g")));
    return summaryOf(count("passed"), count("failed"), count("skipped") + count("todo"), line[0]);
  },
  vitest: (output) => {
    const line = lastMatch(output, /^[ \t]*Tests[ \t]+(.*\d+ (?:passed|failed|skipped|todo).*)$/gm);
    if (!line && /^[ \t]*Tests[ \t]+no tests/m.test(output)) return summaryOf(0, 0, 0, "Tests no tests");
    // Require an explicit `Tests` count line before accepting Vitest success (never pass `Test Files 1 skipped (1)` with 0 executed tests!)
    if (!line) return NO_SUMMARY;
    const count = (what: string) => total(line[1].matchAll(new RegExp(`(\\d+) ${what}\\b`, "g")));
    return summaryOf(count("passed"), count("failed"), count("skipped") + count("todo"), line[0]);
  },
  go: (output) => {
    // With -json each line of the usual output is a text in an object
    const packages = [...output.matchAll(/^(?:\{.*"Output":")?(ok|FAIL|\?)(?:[ \t]|\\t)+[^\s\\]+.*$/gm)];
    if (packages.length === 0) return NO_SUMMARY;
    const count = (what: string) => [...output.matchAll(new RegExp(`^(?:\\{.*"Output":")?\\s*--- ${what}: `, "gm"))].length;
    const [passed, failed, skipped] = [count("PASS"), count("FAIL"), count("SKIP")];
    const withTests = packages.filter(([line, word]) => word !== "?" && !/\[no tests? (files|to run)\]/.test(line));
    const summaryLine = `${packages.filter(([, word]) => word === "ok").length} package(s) ok, ${packages.filter(([, word]) => word === "FAIL").length} failed`;
    if (passed + failed + skipped > 0) return summaryOf(passed, failed, skipped, summaryLine);
    return withTests.length > 0 ? { ...NO_SUMMARY, hasSummary: true, summaryLine } : summaryOf(0, 0, 0, "no tests to run");
  },
  cargo: (output) => {
    // One for each binary of tests, and one for the examples in the documentation
    const results = [...output.matchAll(/^[ \t]*test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed(?:; (\d+) ignored)?.*$/gm)];
    if (results.length === 0) return NO_SUMMARY;
    const sum = (at: number) => results.reduce((all, result) => all + Number(result[at] ?? 0), 0);
    return summaryOf(sum(1), sum(2), sum(3), results.length === 1 ? results[0][0] : `${sum(1)} passed; ${sum(2)} failed; ${sum(3)} ignored in ${results.length} results`);
  },
};

const addUp = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a + b);

/**
 * How many tests ran, as the runner itself says. A command that starts several needs the summary of each. For a command that
 * is no known runner, like a script, a summary in its output is read as well, but it owes none.
 */
export function parseTestRunnerSummary(command: string, output: string): TestRunnerSummary {
  const text = Bun.stripANSI(output);
  const runners = [...new Set(commandsIn(command).flatMap(runnersOf))];
  if (runners.length === 0) {
    const found = RUNNERS.map((runner) => SUMMARIES[runner](text)).find((summary) => summary.hasSummary && summary.executed !== null);
    return { recognizedRunner: false, ...(found ?? NO_SUMMARY) };
  }
  const summaries = runners.map((runner) => SUMMARIES[runner](text));
  const said = summaries.filter((summary) => summary.hasSummary);
  if (said.length < summaries.length) return { recognizedRunner: true, ...NO_SUMMARY };
  const all = said.reduce((a, b) => ({
    hasSummary: true, executed: addUp(a.executed, b.executed), passed: addUp(a.passed, b.passed), failed: addUp(a.failed, b.failed), skipped: addUp(a.skipped, b.skipped), summaryLine: `${a.summaryLine}; ${b.summaryLine}`,
  }));
  return { recognizedRunner: true, ...all };
}

export const countsOf = ({ executed, passed, failed, skipped }: Pick<TestRunnerSummary, "executed" | "passed" | "failed" | "skipped">): ToolRunCounts | undefined =>
  executed === null ? undefined : { executed, passed: passed ?? 0, failed: failed ?? 0, skipped: skipped ?? 0 };

/** What a captured run came to, for its receipt. `isEmpty`: a test runner that ended well and yet ran nothing, or does not say so. */
export function judgeRun(command: string, run: CapturedRun, opts: { isTest: boolean; timeoutMs?: number }): { outcome: ToolRunOutcome; isEmpty: boolean } {
  const parsed = parseTestRunnerSummary(command, `${run.stdout}\n${run.stderr}`);
  const counts = opts.isTest || parsed.recognizedRunner ? countsOf(parsed) : undefined;
  const isEmpty = opts.isTest && parsed.recognizedRunner && run.exitCode === 0 && (!parsed.hasSummary || parsed.executed === 0);
  const status = run.timedOut ? "timeout" : isEmpty ? "empty_summary" : run.exitCode === 0 ? "pass" : run.exitCode === 127 ? "missing_binary" : run.signalCode ? "crashed" : "fail";
  const said = counts || parsed.recognizedRunner ? (parsed.summaryLine ?? "") : "";
  const summary = run.timedOut ? `Timed out after ${opts.timeoutMs}ms` : isEmpty ? "Exited 0 with no test summary / 0 executed tests" : run.signalCode ? `Ended by ${run.signalCode}` : said || `Exited ${run.exitCode}`;
  return { outcome: { status, exitCode: run.exitCode, summary, counts, summaryMissing: isEmpty }, isEmpty };
}

/** For a runner that ended well and yet ran nothing, or does not say so. */
export const emptySummaryText = (logPath: string | null): string => `Test runner exited 0 with no test summary / 0 executed tests (log: ${logPath ?? "not saved"})`;

// --- Receipts ---------------------------------------------------------------------------------------------------------

const stateFolderOf = (rootDir: string): string | null => {
  const dir = locateRepoStateDir(rootDir);
  // Reject symlinked state directory for BOTH git-backed (`<git>/sdd-state`) and non-git (`.sdd/.runtime`) paths!
  if (isSymlink(dir)) return null;
  const inProject = path.join(path.resolve(rootDir), ".sdd");
  if (dir === path.join(inProject, ".runtime") && isSymlink(inProject)) return null;
  return dir;
};
const isSymlink = (file: string): boolean => fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
const isPlainFile = (file: string): boolean => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/** The folder as the repository has it, without asking git: `.` at its root, and also where there is no repository. */
export function repoRelativeDir(dir: string): string {
  let start = path.resolve(dir);
  try {
    start = fs.realpathSync(start);
  } catch {
    // It is gone
  }
  for (let at = start; ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, ".git"))) return path.relative(at, start).replaceAll(path.sep, "/") || ".";
    if (path.dirname(at) === at) return ".";
  }
}

/** Whether a receipt with this `cwd` is about the project in that folder of the repository. */
export const isRunOfProject = (cwd: string, projectDir: string): boolean => cwd === projectDir || cwd.startsWith(`${projectDir}/`);

function appendReceipt(file: string, receipt: Record<string, unknown>): void {
  const append = () => {
    if (fs.existsSync(file) ? !isPlainFile(file) : isSymlink(file)) throw new Error(`${file} is not a file`);
    const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | NO_FOLLOW, 0o600);
    try {
      // After a crash in the middle of a line, this one still gets a line of its own
      const { size } = fs.fstatSync(fd);
      const last = Buffer.alloc(1);
      const isCut = size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
      fs.writeSync(fd, `${isCut ? "\n" : ""}${JSON.stringify(receipt)}\n`);
    } finally {
      fs.closeSync(fd);
    }
  };
  const appendAndTidy = () => {
    append();
    if (fs.statSync(file).size > TOOL_RUN_CAPS.receiptsBytes) dropOldReceipts(file);
  };
  try {
    withFileLockSync(`${file}.lock`, appendAndTidy, { timeoutMs: 2_000, ttlMs: 10_000, owner: "tool-runs" });
  } catch (err) {
    if (!(err instanceof RunError) || err.problem !== "busy") throw err;
    append(); // A single write to the end, so it does not need the lock
  }
}

/** Only with the lock. What still runs stays, however old it is. */
function dropOldReceipts(file: string): void {
  const receipts = foldReceipts(fs.readFileSync(file, "utf8"));
  const kept = new Set(receipts.filter((receipt, i) => i < TOOL_RUN_CAPS.receiptsKept || receipt.finishedAt === null).slice(0, 2 * TOOL_RUN_CAPS.receiptsKept).map((r) => r.receiptId));
  const lines = fs.readFileSync(file, "utf8").split("\n").filter((line) => kept.has(parseLine(line)?.receiptId as string));
  atomicWriteFileSync(file, `${lines.join("\n")}\n`);
}

function parseLine(line: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(line) as Record<string, unknown> | null;
    return value && typeof value === "object" && typeof value.receiptId === "string" && RECEIPT_ID_RE.test(value.receiptId) ? value : null;
  } catch {
    return null; // Cut off
  }
}

const textOf = (value: unknown, max: number): string => (typeof value === "string" ? value.slice(0, max) : "");
const timeOf = (value: unknown): string | null => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null);
const numberOf = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
function readCounts(value: unknown): ToolRunCounts | null {
  if (!value || typeof value !== "object") return null;
  const { executed, passed, failed, skipped } = value as Record<string, unknown>;
  return numberOf(executed) === null ? null : { executed: numberOf(executed)!, passed: numberOf(passed) ?? 0, failed: numberOf(failed) ?? 0, skipped: numberOf(skipped) ?? 0 };
}

/** Both lines of each run put together, the newest first. `host` tells whose `pid` it is. */
function foldReceipts(text: string): Array<ToolRunReceipt & { host: string }> {
  const receipts = new Map<string, ToolRunReceipt & { host: string }>();
  for (const line of text.split("\n")) {
    const raw = parseLine(line);
    const startedAt = timeOf(raw?.startedAt);
    if (!raw || !startedAt) continue;
    const receiptId = raw.receiptId as string;
    const isFinished = raw.phase === "finished";
    if (receipts.get(receiptId)?.finishedAt) continue;
    const status = FINISHED_TOOL_RUN_STATUSES.find((known) => known === raw.status);
    receipts.set(receiptId, {
      receiptId, kind: textOf(raw.kind, 80), command: textOf(raw.command, 500), cwd: textOf(raw.cwd, 300) || ".", goalId: textOf(raw.goalId, 120) || null,
      status: isFinished ? (status ?? "crashed") : "running", startedAt, finishedAt: isFinished ? (timeOf(raw.finishedAt) ?? startedAt) : null,
      pid: numberOf(raw.pid) ?? 0, host: textOf(raw.host, 255), exitCode: numberOf(raw.exitCode), durationMs: numberOf(raw.durationMs),
      summary: textOf(raw.summary, 500), counts: readCounts(raw.counts), summaryMissing: raw.summaryMissing === true, logPath: null, outputTail: textOf(raw.outputTail, TOOL_RUN_CAPS.outputTailChars),
    });
  }
  return [...receipts.values()].reverse().sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** Whether the program that started a run is still the same one. Its number can belong to another one meanwhile. */
function isStillThere({ pid, host, startedAt }: { pid: number; host: string; startedAt: string }): boolean {
  if (host && host !== os.hostname()) return Date.now() - Date.parse(startedAt) < FOREIGN_RUN_MS;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const slackMs = 2_000;
  if (pid === process.pid) return Date.parse(startedAt) >= Date.now() - process.uptime() * 1_000 - slackMs;
  try {
    process.kill(pid, 0);
  } catch {
    return false; // Also when it belongs to somebody else: this program could not have started it
  }
  if (process.platform === "win32") return true;
  try {
    const began = Date.parse(`${runCommand(["ps", "-o", "lstart=", "-p", String(pid)], { timeout: 2_000, env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).stdout.toString().trim()} UTC`);
    return !(began > Date.parse(startedAt) + slackMs);
  } catch {
    return true; // Small Linux images have no `ps`
  }
}

/** The last part of the file, from the beginning of a line. */
function readEnd(file: string, maxBytes: number): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | NO_FOLLOW);
  try {
    const { size } = fs.fstatSync(fd);
    const bytes = Buffer.alloc(Math.min(size, maxBytes));
    const read = fs.readSync(fd, bytes, 0, bytes.length, size - bytes.length);
    const text = bytes.toString("utf8", 0, read);
    return size > maxBytes ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

/** The runs of all worktrees of the repository, the newest first. Makes no folder and no file, and whatever is wrong with them, it is no error. */
export function readRecentToolRunsReadonly(rootDir: string, { limit = 20 }: { limit?: number } = {}): ToolRunReceipt[] {
  try {
    const stateDir = stateFolderOf(rootDir);
    const file = stateDir && path.join(stateDir, RECEIPTS_FILE);
    if (!file || !isPlainFile(file)) return [];
    const logs = path.join(stateDir, LOGS_DIR);
    const hasLogs = !isSymlink(logs);
    return foldReceipts(readEnd(file, 2 * TOOL_RUN_CAPS.receiptsBytes))
      .slice(0, Math.min(500, Math.max(0, Math.floor(limit))))
      .map(({ host, ...receipt }) => {
        // Made from the id and never read from the receipt, so it cannot lead anywhere else
        const log = path.join(logs, `${receipt.receiptId}.log`);
        const isLost = receipt.status === "running" && !isStillThere({ ...receipt, host });
        return { ...receipt, ...(isLost ? { status: "crashed" as const, summary: "The program that started it ended before it did." } : {}), logPath: hasLogs && isPlainFile(log) ? log : null };
      });
  } catch {
    return [];
  }
}

// --- Keeping a run ----------------------------------------------------------------------------------------------------

export interface ToolRunOutcome {
  status: FinishedToolRunStatus;
  exitCode: number | null;
  summary?: string;
  counts?: ToolRunCounts;
  summaryMissing?: boolean;
}

export interface ToolRunEvidence {
  /** Null when nothing can be written, and then the other methods do nothing. */
  receiptId: string | null;
  logPath: string | null;
  write: (text: string, from?: "stdout" | "stderr") => void;
  /** Only the first call counts, so it can be called again in a `finally`. */
  finish: (outcome: ToolRunOutcome) => void;
}

/** The log of one run. Each stream is redacted independently by complete lines so interleaved stderr or oversized unfinished lines can never split a secret from its label. */
class RunLog {
  private readonly text = new BoundedText(Math.floor(TOOL_RUN_CAPS.logBytes * 0.75));
  /** The unfinished line of each stream, kept apart so the two never tear a line apart. */
  private readonly pending = { stdout: "", stderr: "" };
  /** True while discarding the rest of an oversized (>64 KiB) unfinished line up to its next newline delimiter. */
  private readonly droppingOversized = { stdout: false, stderr: false };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private nextFlushAt = 0;
  private readonly fd: number;

  constructor(readonly file: string) {
    this.fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW, 0o600);
  }

  write(chunk: string, from: "stdout" | "stderr"): void {
    let text = chunk;
    if (this.droppingOversized[from]) {
      const nl = text.search(/[\r\n]/);
      if (nl === -1) return; // Still inside oversized line — discard safely
      this.droppingOversized[from] = false;
      text = text.slice(nl + 1);
      if (!text) return;
    }
    const all = this.pending[from] + text;
    const lastBreak = Math.max(all.lastIndexOf("\n"), all.lastIndexOf("\r"));
    let appended = false;
    if (lastBreak >= 0) {
      this.text.append(redactSecrets(all.slice(0, lastBreak + 1)));
      this.pending[from] = all.slice(lastBreak + 1);
      appended = true;
    } else {
      this.pending[from] = all;
    }
    if (this.pending[from].length > 64 * 1024) {
      // Never flush an unfinished >64 KiB line that could separate a `password=` label from its secret value
      this.pending[from] = "";
      this.droppingOversized[from] = true;
      this.text.append("[oversized line truncated]\n");
      appended = true;
    }
    if (!appended) return;
    const wait = this.nextFlushAt - Date.now();
    if (wait <= 0) this.flush();
    else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), wait);
      this.timer.unref?.();
    }
  }

  private flush(): string {
    clearTimeout(this.timer);
    this.timer = undefined;
    const startedAt = performance.now();
    const redacted = redactSecrets(this.text.toString());
    try {
      let bytes = Buffer.from(redacted, "utf8");
      if (bytes.length > TOOL_RUN_CAPS.logBytes) bytes = bytes.subarray(bytes.length - TOOL_RUN_CAPS.logBytes);
      // First over the old text and then cut, so that there is always something to read
      for (let at = 0; at < bytes.length; ) at += fs.writeSync(this.fd, bytes, at, bytes.length - at, at);
      fs.ftruncateSync(this.fd, bytes.length);
    } catch {
      // The disk is full. The run itself goes on
    }
    this.nextFlushAt = Date.now() + Math.max(1_000, 20 * (performance.now() - startedAt)); // At most a twentieth of the time
    return redacted;
  }

  discard(): void {
    try {
      fs.closeSync(this.fd);
      fs.rmSync(this.file, { force: true });
    } catch {
      // It stays, and is empty
    }
  }

  /** Gives back the end of what is in the log. */
  close(): string {
    const stdout = this.pending.stdout ? redactSecrets(this.pending.stdout) : "";
    const stderr = this.pending.stderr ? redactSecrets(this.pending.stderr) : "";
    this.pending.stdout = "";
    this.pending.stderr = "";
    this.text.append(stdout && stderr ? `${stdout}\n${stderr}` : stdout + stderr);
    try {
      return this.flush().trim().slice(-TOOL_RUN_CAPS.outputTailChars);
    } finally {
      fs.closeSync(this.fd);
    }
  }
}

function keepNewestLogs(logs: string): void {
  const files = fs
    .readdirSync(logs)
    .filter((name) => LOG_NAME_RE.test(name) && isPlainFile(path.join(logs, name)))
    .map((name) => ({ file: path.join(logs, name), at: fs.lstatSync(path.join(logs, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  for (const { file } of files.slice(TOOL_RUN_CAPS.logs)) fs.rmSync(file, { force: true });
}

const NOTHING_KEPT: ToolRunEvidence = { receiptId: null, logPath: null, write: () => {}, finish: () => {} };

/** Writes down that a command is about to run. Call it before the command starts, and `finish` whatever happens. Never throws. */
export function startToolRun(rootDir: string, run: { kind: string; command: string; cwd?: string; goalId?: string }): ToolRunEvidence {
  let log: RunLog | undefined;
  let file: string;
  const startedMs = performance.now();
  const receiptId = `tr-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
  const same = {
    kind: redactSecrets(run.kind).slice(0, 80), command: redactSecrets(run.command).slice(0, 500), cwd: repoRelativeDir(run.cwd ?? rootDir), ...(run.goalId ? { goalId: run.goalId } : {}),
    startedAt: new Date().toISOString(), pid: process.pid, host: os.hostname(),
  };
  try {
    const stateDir = stateFolderOf(rootDir);
    if (!stateDir) return NOTHING_KEPT;
    const logs = path.join(stateDir, LOGS_DIR);
    if (isSymlink(logs)) return NOTHING_KEPT;
    fs.mkdirSync(logs, { recursive: true });
    file = path.join(stateDir, RECEIPTS_FILE);
    log = new RunLog(path.join(logs, `${receiptId}.log`));
    keepNewestLogs(logs);
    appendReceipt(file, { receiptId, phase: "started", ...same });
  } catch {
    log?.discard();
    return NOTHING_KEPT;
  }

  let isFinished = false;
  return {
    receiptId,
    logPath: log.file,
    write: (text, from = "stdout") => {
      if (!isFinished) log.write(text, from);
    },
    finish: ({ status, exitCode, summary = "", counts, summaryMissing = false }) => {
      if (isFinished) return;
      isFinished = true;
      try {
        const outputTail = log.close();
        appendReceipt(file, {
          receiptId, phase: "finished", ...same, status, exitCode, durationMs: Math.round(performance.now() - startedMs), summary: redactSecrets(summary).slice(0, 500), ...(counts ? { counts } : {}), summaryMissing,
          logPath: isPlainFile(log.file) ? log.file : null, outputTail, finishedAt: new Date().toISOString(),
        });
      } catch {
        // The folder went away. Without this line the run counts as crashed once this program has ended
      }
    },
  };
}
