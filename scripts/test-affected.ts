#!/usr/bin/env bun
/**
 * Runs only the Bun test files statically affected by current git changes.
 *
 * Usage:
 *   bun scripts/test-affected.ts [--base <ref>] [--no-e2e] [--list] [--changed <a,b,...>]
 */
import path from "node:path";
import { selectAffectedTestsForRepo } from "../src/affected-tests.ts";

const ROOT = path.resolve(import.meta.dir, "..");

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

function main(): void {
  const args = process.argv.slice(2);
  let baseRef = "main";
  let noE2e = false;
  let listOnly = false;
  let explicitChanged: string[] | null = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--no-e2e") noE2e = true;
    else if (arg === "--list") listOnly = true;
    else if (arg === "--base" && args[i + 1]) baseRef = args[++i]!;
    else if (arg === "--changed" && args[i + 1]) explicitChanged = args[++i]!.split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: bun scripts/test-affected.ts [--base <ref>] [--no-e2e] [--list] [--changed <a,b,...>]");
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }

  const changedFiles = explicitChanged ?? collectGitChangedFiles(baseRef);
  const { tests, reason } = selectAffectedTests({ changedFiles, noE2e });

  if (listOnly) {
    console.log(`# ${tests.length} affected test file(s) (${reason}${noE2e ? ", --no-e2e" : ""})`);
    for (const file of tests) console.log(file);
    return;
  }

  if (tests.length === 0) {
    console.log(`No affected test files to run (${reason}${noE2e ? ", --no-e2e" : ""}).`);
    return;
  }

  console.log(`Running ${tests.length} affected test file(s) (${reason}${noE2e ? ", --no-e2e" : ""}):`);
  for (const file of tests) console.log(`  - ${file}`);
  const proc = Bun.spawnSync(["bun", "test", "--timeout", "60000", "--parallel=4", "--max-concurrency=4", ...tests], {
    cwd: ROOT,
    stdio: ["inherit", "inherit", "inherit"],
    env: process.env,
  });
  process.exit(proc.exitCode ?? 1);
}

if (import.meta.main) {
  main();
}
