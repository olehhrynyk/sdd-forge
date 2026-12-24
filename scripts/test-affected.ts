#!/usr/bin/env bun
/**
 * Runs only the Bun test files statically affected by current git changes.
 *
 * Usage:
 *   bun scripts/test-affected.ts [--base <ref>] [--no-e2e] [--list] [--changed <a,b,...>]
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const SOURCE_ROOTS = ["src", "scripts", "tests"] as const;
const CODE_EXTS = new Set([".ts", ".tsx", ".mts", ".js", ".mjs"]);
const GLOBAL_TRIGGERS = new Set(["package.json", "tsconfig.json", "bunfig.toml"]);
const SLOW_E2E_PATTERN = /(?:^|[-/])e2e(?:s?[-.]|$)|multi-pr-concurrency-and-trust/i;

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile() && CODE_EXTS.has(path.extname(entry.name))) {
      out.push(toPosix(path.relative(ROOT, full)));
    }
  }
  return out;
}

function gitLines(args: string[]): string[] {
  const proc = Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) return [];
  return proc.stdout
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function resolveImport(fromFile: string, specifier: string, knownFiles: Set<string>): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = toPosix(path.normalize(path.join(path.dirname(fromFile), specifier)));
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.mjs`,
    `${base}.js`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.js`,
  ];
  for (const candidate of candidates) {
    if (knownFiles.has(candidate)) return candidate;
  }
  return null;
}

function isTestFile(relPath: string): boolean {
  return relPath.startsWith("tests/") && relPath.endsWith(".test.ts");
}

function isSlowE2eTest(relPath: string): boolean {
  return SLOW_E2E_PATTERN.test(path.basename(relPath));
}

export function selectAffectedTests(options: {
  changedFiles: string[];
  noE2e?: boolean;
}): { tests: string[]; reason: string } {
  const allCode = SOURCE_ROOTS.flatMap((dir) => walkFiles(path.join(ROOT, dir)));
  const knownFiles = new Set(allCode);
  const allTests = allCode.filter(isTestFile).sort();
  const changed = [...new Set(options.changedFiles.map(toPosix).filter(Boolean))];

  const filterE2e = (files: string[]): string[] =>
    options.noE2e ? files.filter((f) => !isSlowE2eTest(f)) : files;

  if (changed.length === 0) return { tests: [], reason: "no changed files" };

  // Global config or shared test helper changes fall back to all tests
  const globalHit = changed.find((f) => GLOBAL_TRIGGERS.has(f) || f.startsWith("tests/helpers/"));
  if (globalHit) {
    return { tests: filterE2e(allTests), reason: `global trigger (${globalHit})` };
  }

  // Build reverse import graph: importedFile -> Set<importerFile>
  const reverseDeps = new Map<string, Set<string>>();
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const cliSpawningTests = new Set<string>();

  for (const file of allCode) {
    let source: string;
    try {
      source = fs.readFileSync(path.join(ROOT, file), "utf8");
    } catch {
      continue;
    }
    if (isTestFile(file) && source.includes("src/cli.ts")) {
      cliSpawningTests.add(file);
    }
    let imports: Array<{ path: string }>;
    try {
      imports = transpiler.scanImports(source);
    } catch {
      continue;
    }
    for (const imp of imports) {
      const target = resolveImport(file, imp.path, knownFiles);
      if (!target) continue;
      let set = reverseDeps.get(target);
      if (!set) {
        set = new Set();
        reverseDeps.set(target, set);
      }
      set.add(file);
    }
  }

  // BFS from changed files across reverse static imports
  const visited = new Set<string>(changed);
  const queue = [...changed];
  const selected = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (isTestFile(current) && knownFiles.has(current)) selected.add(current);
    const importers = reverseDeps.get(current);
    if (!importers) continue;
    for (const importer of importers) {
      if (visited.has(importer)) continue;
      visited.add(importer);
      queue.push(importer);
    }
  }

  // Direct CLI entry/flag changes also trigger subprocess CLI tests
  if (changed.includes("src/cli.ts") || changed.includes("src/cli-flags.ts")) {
    for (const t of cliSpawningTests) selected.add(t);
  }

  // Skills / adapters / schemas changes trigger relevant contract/compile tests
  if (changed.some((f) => f.startsWith("skills/") || f.startsWith("adapters/") || f.startsWith("schemas/"))) {
    for (const t of allTests) {
      if (/(adapter|compile|guard|schema|skill|validate|cli|upstream)/i.test(path.basename(t))) {
        selected.add(t);
      }
    }
  }

  const ordered = filterE2e([...selected].sort());
  return { tests: ordered, reason: `import graph from ${changed.length} changed file(s)` };
}

function collectGitChangedFiles(baseRef: string): string[] {
  const hasBase = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", baseRef], { cwd: ROOT }).exitCode === 0;
  const committed = hasBase ? gitLines(["diff", "--name-only", `${baseRef}...HEAD`]) : [];
  const unstaged = gitLines(["diff", "--name-only"]);
  const staged = gitLines(["diff", "--cached", "--name-only"]);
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
  const proc = Bun.spawnSync(["bun", "test", "--timeout", "60000", "--parallel", ...tests], {
    cwd: ROOT,
    stdio: ["inherit", "inherit", "inherit"],
    env: process.env,
  });
  process.exit(proc.exitCode ?? 1);
}

if (import.meta.main) {
  main();
}
