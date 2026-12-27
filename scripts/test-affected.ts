#!/usr/bin/env bun
/**
 * Runs only the Bun test files statically affected by current git changes.
 *
 * Usage:
 *   bun scripts/test-affected.ts [--base <ref>] [--no-e2e] [--list] [--changed <a,b,...>] [--all] [--resume] [--no-cache]
 *
 * --all       every test file instead of the affected ones
 * --resume    first what failed last time, and nothing that passed with exactly the same files
 * --no-cache  with --resume: forgets what is known and starts anew
 */
import path from "node:path";
import { isSlowTest, listTestFiles, planResumableTestRun, runBunTestsWithCheckpoint, selectAffectedTestsForRepo } from "../src/affected-tests.ts";
import { emptySummaryText } from "../src/run-evidence.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const USAGE = "Usage: bun scripts/test-affected.ts [--base <ref>] [--no-e2e] [--list] [--changed <a,b,...>] [--all] [--resume] [--no-cache]";
const BUN_FLAGS = ["--timeout", "60000", "--parallel=4", "--max-concurrency=4"];

function gitLines(args: string[]): string[] {
  const proc = Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) return [];
  return proc.stdout
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function selectAffectedTests(options: { changedFiles: string[]; noE2e?: boolean }): { tests: string[]; reason: string } {
  const { tests, reason } = selectAffectedTestsForRepo(ROOT, options);
  return { tests, reason };
}

function collectGitChangedFiles(baseRef: string): string[] {
  const hasBase = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", baseRef], { cwd: ROOT }).exitCode === 0;
  const committed = hasBase ? gitLines(["diff", "--name-only", "--no-renames", `${baseRef}...HEAD`]) : [];
  const unstaged = gitLines(["diff", "--name-only", "--no-renames"]);
  const staged = gitLines(["diff", "--cached", "--name-only", "--no-renames"]);
  const untracked = gitLines(["ls-files", "--others", "--exclude-standard"]);
  return [...new Set([...committed, ...unstaged, ...staged, ...untracked])];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let baseRef = "main";
  let noE2e = false;
  let listOnly = false;
  let all = false;
  let resume = false;
  let noCache = false;
  let explicitChanged: string[] | null = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--no-e2e") noE2e = true;
    else if (arg === "--list") listOnly = true;
    else if (arg === "--all") all = true;
    else if (arg === "--resume") resume = true;
    else if (arg === "--no-cache") noCache = true;
    else if (arg === "--base" && args[i + 1]) baseRef = args[++i]!;
    else if (arg === "--changed" && args[i + 1]) explicitChanged = args[++i]!.split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }

  if (noCache && !resume) {
    console.error("--no-cache is only for --resume.");
    process.exit(2);
  }

  const changedFiles = explicitChanged ?? collectGitChangedFiles(baseRef);
  const selected = all ? { tests: listTestFiles(ROOT).filter((file) => !noE2e || !isSlowTest(file)), reason: "--all" } : selectAffectedTests({ changedFiles, noE2e });
  const { reason } = selected;
  const plan = resume ? planResumableTestRun(ROOT, selected.tests, { noCache }) : undefined;
  const tests = plan?.toRun ?? selected.tests;
  const kind = all ? "test" : "affected test";
  if (plan) console.log(`# ${plan.skippedPassed.length} of ${selected.tests.length} test file(s) passed with the same files and are left out, ${plan.failedFirst.length} failed last time and come first`);

  if (listOnly) {
    console.log(`# ${tests.length} ${kind} file(s) (${reason}${noE2e ? ", --no-e2e" : ""})`);
    for (const file of tests) console.log(file);
    return;
  }

  if (tests.length === 0) {
    console.log(`No ${plan ? "" : "affected "}test files to run (${reason}${noE2e ? ", --no-e2e" : ""}).`);
    return;
  }

  console.log(`Running ${tests.length} ${kind} file(s) (${reason}${noE2e ? ", --no-e2e" : ""}):`);
  for (const file of tests) console.log(`  - ${file}`);
  if (resume) {
    const run = await runBunTestsWithCheckpoint(ROOT, selected.tests, { extraArgs: BUN_FLAGS, noCache, onOutput: (text) => void process.stderr.write(text) });
    console.log(run.ok ? `\nAll ${run.ran.length} test file(s) passed.` : `\n${run.failed.length} test file(s) failed, and the next --resume starts with them:`);
    for (const file of run.failed) console.log(`  - ${file}`);
    const left = tests.length - run.ran.length;
    if (left > 0) console.log(`${left} more were not run, because what failed last time still fails.`);
    if (run.summaryMissing) console.log(emptySummaryText(run.logPath));
    process.exit(run.ok ? 0 : run.exitCode || 1);
  }
  const proc = Bun.spawnSync(["bun", "test", ...BUN_FLAGS, ...tests], {
    cwd: ROOT,
    stdio: ["inherit", "inherit", "inherit"],
    env: process.env,
  });
  process.exit(proc.exitCode ?? 1);
}

if (import.meta.main) {
  await main();
}
