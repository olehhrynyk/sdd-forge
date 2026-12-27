import crypto from "node:crypto";
import fs from "node:fs";
import { isBuiltin } from "node:module";
import os from "node:os";
import path from "node:path";
import { atomicWriteFileSync, gitRevParse } from "./factory/concurrency.ts";
import { runCommand } from "./run-command.ts";
import { countsOf, parseTestRunnerSummary, runCaptured, startToolRun, type ToolRunCounts, type ToolRunEvidence } from "./run-evidence.ts";

export interface AffectedTestSelection {
  /** Relative to the root, sorted. After a fallback: every test file. */
  tests: string[];
  /** It cannot be told which tests are affected, so all of them have to run. */
  fallbackFull: boolean;
  reason: string;
  /** All test files of the repository, to tell whether `tests` are fewer. */
  totalTests: number;
}

/** What Bun runs as a script, and so also what `bun test` looks through. */
const CODE_FILE = /\.[cm]?[jt]sx?$/;
const TEST_FILE = /[._](test|spec)\.[cm]?[jt]sx?$/;
/** Tests and what is only there for them. */
const ON_TEST_SIDE = /(^|\/)(tests?|__tests__)\/|[._](test|spec)\.[cm]?[jt]sx?$/;
const SLOW_E2E_TEST = /(?:^|[-/])e2e(?:s?[-.]|$)|multi-pr-concurrency-and-trust/i;
/** Folders with what was installed or built. Folders that start with a dot are left out too. */
const SKIPPED_FOLDERS = new Set(["node_modules", "dist", "build", "out", "coverage", "vendor", "target"]);
const GLOBAL_TRIGGER = /^(package\.json|tsconfig\.json|bunfig\.toml|\.sdd\/tools\.yaml)$|^(tests?|__tests__)\/helpers\//;
/** Written by SDD itself while it works. No test of a project depends on it. */
const SDD_RECORD = /^\.sdd\/((initiatives|audit|goals|prs|cache|graph|worktrees|\.runtime)\/|(context\.yaml|spend\.tsv)$)|^factory-runs\.tsv$/;
/** Text for people. The rules that agents follow are Markdown too, but they decide how a project behaves. */
const RULE_FILE = /^(\.sdd\/(constitution|truth-map)\.md$|skills\/)/;
const isDocumentation = (file: string): boolean => !CODE_FILE.test(file) && !RULE_FILE.test(file) && (file.startsWith("docs/") || /\.mdx?$/i.test(file));
/** Only in SDD Forge itself: nothing imports them, but the names of the tests say what reads them. */
const CONTRACT_FOLDERS = ["skills", "adapters", "schemas"];
const CONTRACT_TEST = /(adapter|compile|guard|schema|skill|validate|cli|upstream)/i;
const RESOLVED_ENDINGS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js", "/index.jsx", "/index.mjs"];

/** Starts whole pipelines. Left out with `noE2e`. */
export const isSlowTest = (file: string): boolean => SLOW_E2E_TEST.test(path.posix.basename(file));

const toPosix = (file: string): string => file.replaceAll("\\", "/").replace(/^\.\//, "");

function listCode(rootDir: string, dir = "", out: string[] = [], skipped = SKIPPED_FOLDERS): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(rootDir, dir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || skipped.has(entry.name)) continue;
    const file = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) listCode(rootDir, file, out, skipped);
    else if (entry.isFile() && CODE_FILE.test(entry.name)) out.push(file);
  }
  return out;
}

function resolveImport(fromFile: string, specifier: string, files: Set<string>): string | null {
  if (!/^\.\.?(\/|$)/.test(specifier)) return null;
  const base = path.posix.join(path.posix.dirname(fromFile), specifier).replace(/\/$/, "");
  // TypeScript lets `./a.js` stand for a.ts
  const withoutJs = base.replace(/\.([cm]?)jsx?$/, "");
  for (const stem of withoutJs === base ? [base] : [base, withoutJs]) {
    const found = RESOLVED_ENDINGS.map((ending) => stem + ending).find((file) => files.has(file));
    if (found) return found;
  }
  return null;
}

const transpilers = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) };
/** Throws when the source cannot be parsed. Imports of types alone are left out, as they are when it runs. */
const importsOf = (file: string, source: string): string[] =>
  transpilers[/\.[cm]?ts$/.test(file) ? "ts" : "tsx"].scanImports(source.replace(/^#!.*/, "")).map((found) => found.path); // Bun cannot scan a `#!` line

/**
 * The test files that reach a changed file through relative imports. It does not see imports by package name or alias, or of a
 * computed path, so it is for a quick answer while somebody works. Before a change is accepted, all tests have to run.
 */
export function selectAffectedTestsForRepo(rootDir: string, opts: { changedFiles: string[]; noE2e?: boolean }): AffectedTestSelection {
  const code = listCode(rootDir);
  const existing = new Set(code);
  const allTests = code.filter((file) => TEST_FILE.test(file)).sort();
  const select = (files: string[], fallbackFull: boolean, reason: string): AffectedTestSelection => ({
    tests: opts.noE2e ? files.filter((file) => !isSlowTest(file)) : files,
    fallbackFull,
    reason,
    totalTests: allTests.length,
  });

  const changed = [...new Set(opts.changedFiles.map(toPosix))].filter((file) => file && !SDD_RECORD.test(file));
  if (changed.length === 0) return select([], false, "no changed files");
  if (allTests.length === 0) return select([], true, "no JS/TS test files");
  const trigger = changed.find((file) => GLOBAL_TRIGGER.test(file));
  if (trigger) return select(allTests, true, `global trigger (${trigger})`);

  const isForge = CONTRACT_FOLDERS.every((dir) => fs.existsSync(path.join(rootDir, dir)));
  const isContract = (file: string): boolean => isForge && CONTRACT_FOLDERS.some((dir) => file.startsWith(`${dir}/`));
  const untraceable = changed.find((file) => !isContract(file) && !isDocumentation(file) && (!CODE_FILE.test(file) || (!existing.has(file) && fs.existsSync(path.join(rootDir, file)))));
  if (untraceable) return select(allTests, true, `not traceable through imports (${untraceable})`);

  // Deleted files count as well: what still imports them is affected most of all
  const files = new Set([...code, ...changed]);
  const importers = new Map<string, Set<string>>();
  const cliTests: string[] = [];
  const documents = changed.filter((file) => !isContract(file) && isDocumentation(file));
  const imports = (target: string, file: string) => importers.set(target, (importers.get(target) ?? new Set()).add(file));
  for (const file of code) {
    try {
      const source = fs.readFileSync(path.join(rootDir, file), "utf8");
      if (TEST_FILE.test(file)) {
        if (source.includes("src/cli.ts")) cliTests.push(file);
        for (const document of documents) if (source.includes(document)) imports(document, file); // It may well read it
      }
      for (const specifier of importsOf(file, source)) {
        const target = resolveImport(file, specifier, files);
        if (target) imports(target, file);
      }
    } catch {
      // It cannot be read or parsed. A test that needs it says so when it runs
    }
  }

  const reached = new Set(changed);
  for (const file of reached) for (const importer of importers.get(file) ?? []) reached.add(importer); // Also visits what it adds
  // These tests start the CLI as a program of its own instead of importing it
  if (changed.includes("src/cli.ts") || changed.includes("src/cli-flags.ts")) for (const file of cliTests) reached.add(file);
  const contractChanged = changed.some(isContract);
  const affected = allTests.filter((file) => reached.has(file) || (contractChanged && CONTRACT_TEST.test(path.posix.basename(file))));
  return select(affected, false, `import graph from ${changed.length} changed file(s)`);
}

// --- Going on where the last run of the tests stopped ---------------------------------------------------------------

/** All that `bun test` finds without being told any files. Unlike the selection above, it must not miss one. */
export const listTestFiles = (rootDir: string): string[] =>
  listCode(rootDir, "", [], new Set(["node_modules"])).filter((file) => TEST_FILE.test(file)).sort();

const sha256 = (data: string | Uint8Array): string => crypto.createHash("sha256").update(data).digest("hex");

function digestOfFile(rootDir: string, file: string): string {
  const full = path.join(rootDir, file);
  try {
    return sha256(fs.readFileSync(full));
  } catch {
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    return stat?.isSymbolicLink() ? `link:${fs.readlinkSync(full)}` : stat?.isDirectory() ? "folder" : "missing";
  }
}

/** Every file that belongs to the project: what git tracks or would track, or without git what is there. */
function listProjectFiles(rootDir: string): string[] {
  const listed = runCommand(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: rootDir });
  if (listed.exitCode === 0) return [...new Set(listed.stdout.toString().split("\0").filter(Boolean))];
  return fs
    .readdirSync(rootDir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => toPosix(path.relative(rootDir, path.join(entry.parentPath, entry.name))))
    .filter((file) => !/(^|\/)(node_modules|\.git)\//.test(file));
}

/**
 * Where an import by name leads, such as an alias in tsconfig.json or a package of the project itself: a file of the project,
 * "" for something installed, or null for code outside the project that can change without anything here changing.
 */
function resolveByName(rootDir: string, fromFile: string, specifier: string): string | null {
  if (isBuiltin(specifier) || /^bun(:|$)/.test(specifier)) return "";
  let found: string;
  try {
    found = Bun.resolveSync(specifier, path.join(rootDir, path.dirname(fromFile)));
  } catch {
    return ""; // Not installed, so whoever imports it does without
  }
  if (!path.isAbsolute(found) || found.split(path.sep).includes("node_modules")) return "";
  const file = toPosix(path.relative(fs.realpathSync(rootDir), found));
  return file.startsWith("../") || path.isAbsolute(file) ? null : file;
}

export interface TestClosureDigests {
  /** Of the version of Bun and of everything that cannot be traced to single tests. */
  globalDigest: string;
  /** By test file: of the test, of all it imports, and of `globalDigest`. */
  digests: Map<string, string>;
  /** Some tests have no digest, because their imports cannot be followed. They always have to run. */
  fallbackFull: boolean;
}

/**
 * Tells whether a test could end differently than last time. Like `selectAffectedTestsForRepo` it follows relative imports,
 * and what cannot be traced counts for all tests. A file that a test names in a text, like a program that it starts, counts as
 * an import. It does not see programs that the tested code starts, computed paths, ignored files, the environment and the
 * clock, so a last check has to run all tests.
 */
export function computeTestClosureDigests(rootDir: string, testFiles: string[]): TestClosureDigests {
  const all = [...new Set([...listProjectFiles(rootDir), ...listCode(rootDir), ...testFiles.map(toPosix)])].sort();
  const files = new Set(all);
  const isForge = CONTRACT_FOLDERS.every((dir) => fs.existsSync(path.join(rootDir, dir)));
  const isContract = (file: string): boolean => isForge && CONTRACT_FOLDERS.some((dir) => file.startsWith(`${dir}/`));
  const known = new Map<string, string>();
  const digestOf = (file: string): string => {
    if (!known.has(file)) known.set(file, digestOfFile(rootDir, file));
    return known.get(file)!;
  };
  const digestAll = (seed: string, list: Iterable<string>): string => sha256([seed, ...[...list].sort().map((file) => `${file}\0${digestOf(file)}`)].join("\n"));

  const forAll = all.filter((file) => !SDD_RECORD.test(file) && (GLOBAL_TRIGGER.test(file) || (!CODE_FILE.test(file) && (isContract(file) || !isDocumentation(file)))));
  const globalDigest = digestAll([Bun.version, process.platform, process.arch].join(" "), forAll);

  /** What a file needs, or null when nobody can tell. */
  const needs = new Map<string, string[] | null>();
  const needsOf = (file: string): string[] | null => {
    if (needs.has(file)) return needs.get(file)!;
    let found: string[] | null = [];
    try {
      if (CODE_FILE.test(file)) {
        const source = fs.readFileSync(path.join(rootDir, file), "utf8");
        for (const specifier of importsOf(file, source)) {
          const target = resolveImport(file, specifier, files) ?? (/^\.\.?(\/|$)/.test(specifier) ? "" : resolveByName(rootDir, file, specifier));
          if (target === null) found = null;
          else if (target) found?.push(target);
        }
        if (ON_TEST_SIDE.test(file)) found?.push(...namedIn(source, file, files));
      }
    } catch {
      found = null;
    }
    needs.set(file, found);
    return found;
  };
  const closureOf = (roots: string[]): Set<string> | null => {
    const reached = new Set(roots);
    for (const file of reached) { // Also visits what it adds
      const next = needsOf(file);
      if (!next) return null;
      for (const target of next) reached.add(target);
    }
    return reached;
  };

  const preloaded = files.has("bunfig.toml") ? namedIn(fs.readFileSync(path.join(rootDir, "bunfig.toml"), "utf8"), "bunfig.toml", files) : [];
  const digests = new Map<string, string>();
  for (const test of testFiles) {
    const closure = closureOf([toPosix(test), ...preloaded]);
    if (closure) digests.set(test, digestAll(globalDigest, closure));
  }
  return { globalDigest, digests, fallbackFull: digests.size < new Set(testFiles).size };
}

/** Files of the project that are written out in a text, from the root or from the folder of the file that names them. */
function namedIn(source: string, file: string, files: Set<string>): string[] {
  const found = [...source.matchAll(/["'`]([\w@.\-/[\]]+\.\w{1,10})["'`]/g)].flatMap(([, name]) => [path.posix.normalize(name), path.posix.join(path.posix.dirname(file), name)]);
  return [...new Set(found)].filter((name) => name !== file && files.has(name));
}

interface TestCheckpoint {
  version: 1;
  bunVersion: string;
  globalDigest: string;
  /** Digest by test file, from when it passed. */
  passed: Record<string, string>;
  failed: string[];
  updatedAt: string;
}

/** Shared by all worktrees of a repository. That is safe, because a pass counts only for exactly the same files. */
export function resolveTestCheckpointPath(rootDir: string): string {
  const root = path.resolve(rootDir);
  const common = gitRevParse("--git-common-dir", root);
  if (!common) return path.join(os.tmpdir(), `sdd-test-checkpoint-${sha256(root).slice(0, 12)}.json`);
  // Several projects in one repository can have test files of the same name
  const folder = path.relative(fs.realpathSync(gitRevParse("--show-toplevel", root) || root), fs.realpathSync(root));
  return path.join(path.resolve(root, common), `sdd-test-checkpoint${folder ? `-${sha256(toPosix(folder)).slice(0, 12)}` : ""}.json`);
}

/** Null when there is none, or none that says anything about these files. */
function readCheckpoint(file: string, globalDigest: string): TestCheckpoint | null {
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<TestCheckpoint> | null;
    const { passed, failed } = saved ?? {};
    const isReadable =
      saved?.version === 1 && saved.bunVersion === Bun.version && saved.globalDigest === globalDigest &&
      typeof passed === "object" && passed !== null && !Array.isArray(passed) && Object.values(passed).every((digest) => typeof digest === "string") &&
      Array.isArray(failed) && failed.every((name) => typeof name === "string");
    return isReadable ? (saved as TestCheckpoint) : null;
  } catch {
    return null;
  }
}

export interface ResumableTestPlan {
  /** Those that failed last time come first. */
  toRun: string[];
  /** They passed with exactly the files that are there now. */
  skippedPassed: string[];
  failedFirst: string[];
  digests: Map<string, string>;
  globalDigest: string;
}

export function planResumableTestRun(rootDir: string, testFiles: string[], opts: { checkpointPath?: string; noCache?: boolean } = {}): ResumableTestPlan {
  const { digests, globalDigest } = computeTestClosureDigests(rootDir, testFiles);
  const saved = opts.noCache ? null : readCheckpoint(opts.checkpointPath ?? resolveTestCheckpointPath(rootDir), globalDigest);
  const failed = new Set(saved?.failed);
  const passed = new Map(Object.entries(saved?.passed ?? {}));
  const wanted = [...new Set(testFiles)];
  const failedFirst = wanted.filter((file) => failed.has(file));
  const skippedPassed = wanted.filter((file) => !failed.has(file) && digests.has(file) && passed.get(file) === digests.get(file));
  const settled = new Set([...failedFirst, ...skippedPassed]);
  return { toRun: [...failedFirst, ...wanted.filter((file) => !settled.has(file))], skippedPassed, failedFirst, digests, globalDigest };
}

/** So many files per `bun test`: when it is stopped, only what the last one did is lost. */
const FILES_PER_RUN = 40;
/** Kept of what the tests print. */
const MAX_OUTPUT_CHARS = 50_000;
/** With these, a file that passes was not tested completely, or its result ends up somewhere else. */
const PARTIAL_RUN_FLAG = /^(-t|--test-name-pattern|--only|--todo|--shard|--changed|--reporter|--reporter-outfile|--preload|-r|--path-ignore-patterns|--cwd|--coverage)(=|$)/;

/** Whether what `bun test` with these flags says about a file can be kept, and all test files are the ones listed here. */
export function canResumeTests(rootDir: string, flags: string[]): boolean {
  if (flags.some((flag) => PARTIAL_RUN_FLAG.test(flag))) return false;
  const bunfig = path.join(rootDir, "bunfig.toml");
  return !fs.existsSync(bunfig) || !/^\s*(coverage|root|pathIgnorePatterns)/m.test(fs.readFileSync(bunfig, "utf8"));
}

/** The files in a JUnit report of Bun, whether anything in them failed, and how many tests actually executed (excluding skipped). */
function readJunit(xml: string): Map<string, { failed: boolean; executed: number }> {
  const perFile = new Map<string, { failed: boolean; executed: number }>();
  const unescape = (text: string) => text.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" })[name] ?? "");
  for (const [, attributes] of xml.matchAll(/<testsuite ([^>]*)>/g)) {
    const attribute = (name: string) => new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attributes)?.[1];
    const file = toPosix(unescape(attribute("file") ?? attribute("name") ?? ""));
    const tests = Number(attribute("tests") ?? 0);
    const skipped = Number(attribute("skipped") ?? 0);
    const failures = Number(attribute("failures") ?? 0);
    const errors = Number(attribute("errors") ?? 0);
    const executed = Math.max(0, (Number.isFinite(tests) ? tests : 0) - (Number.isFinite(skipped) ? skipped : 0));
    const failed = (Number.isFinite(failures) ? failures > 0 : attribute("failures") !== "0") || (Number.isFinite(errors) && errors > 0);
    const prev = perFile.get(file);
    perFile.set(file, {
      failed: (prev?.failed ?? false) || failed,
      executed: Math.max(prev?.executed ?? 0, executed),
    });
  }
  return perFile;
}

export interface CheckpointedTestRun {
  ok: boolean;
  /** The files that ran, in their order. Fewer than planned when an earlier failure is still there or the time is up. */
  ran: string[];
  /** Not run again, because they had passed with the same files. */
  skipped: string[];
  failed: string[];
  exitCode: number;
  timedOut: boolean;
  /** The end of what was printed. */
  output: string;
  /** Tests ran without an error, but there were none, or `bun test` does not say how many. Then `ok` is false. */
  summaryMissing: boolean;
  /** Of all that ran. Left out when nothing had to run. */
  counts?: ToolRunCounts;
  /** Of the receipt in `tool-runs.jsonl`. Null when nothing could be written. */
  receiptId: string | null;
  logPath: string | null;
}

interface CheckpointedTestOptions {
  /** Flags for `bun test`. */
  extraArgs?: string[];
  /** Tests at once inside a file, unless `extraArgs` says it. */
  maxConcurrency?: number;
  checkpointPath?: string;
  /** Runs all of these files, whatever is known about them, and forgets that. */
  noCache?: boolean;
  /** Left out: the environment of this program. */
  env?: Record<string, string>;
  /** For all files together. */
  timeoutMs?: number;
  /** Gets what the tests print while they run. */
  onOutput?: (text: string) => void;
  /** Of a run that was already written down. Left out: this one gets a receipt of its own. */
  evidence?: ToolRunEvidence;
}

/**
 * Runs test files and remembers for each whether it passed, so that the next run needs only those that failed or changed.
 * What failed last time runs first, and while it fails nothing else does. Throws when `bun` cannot be started.
 */
export async function runBunTestsWithCheckpoint(rootDir: string, testFiles: string[], opts: CheckpointedTestOptions = {}): Promise<CheckpointedTestRun> {
  const root = path.resolve(rootDir);
  const flags = [...(opts.extraArgs ?? [])];
  if (opts.maxConcurrency !== undefined && !flags.some((flag) => /^--max-concurrency(=|$)/.test(flag))) flags.push(`--max-concurrency=${opts.maxConcurrency}`);
  if (!canResumeTests(root, flags)) throw new Error(`These tests cannot be resumed: bun test ${flags.join(" ")}`);
  const checkpointPath = opts.checkpointPath ?? resolveTestCheckpointPath(root);
  const plan = planResumableTestRun(root, testFiles, { checkpointPath, noCache: opts.noCache });
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-junit-"));
  const evidence = opts.evidence ?? startToolRun(root, { kind: "bun_test_checkpoint", command: ["bun test", ...flags, `(${plan.toRun.length} of ${testFiles.length} test files)`].join(" ") });
  const result: CheckpointedTestRun = { ok: true, ran: [], skipped: plan.skippedPassed, failed: [], exitCode: 0, timedOut: false, output: "", summaryMissing: false, receiptId: evidence.receiptId, logPath: evidence.logPath };
  let hasSummaries = true;
  const deadline = opts.timeoutMs === undefined ? undefined : performance.now() + opts.timeoutMs;

  const save = (passed: string[], failed: string[], forget: string[]) => {
    // Read again, because another worktree can have written meanwhile
    const before = readCheckpoint(checkpointPath, plan.globalDigest);
    const digests = new Map(Object.entries(before?.passed ?? {}));
    const failing = new Set(before?.failed);
    for (const file of forget) {
      digests.delete(file);
      failing.delete(file);
    }
    for (const file of passed) {
      failing.delete(file);
      const digest = plan.digests.get(file);
      if (digest) digests.set(file, digest);
    }
    for (const file of failed) {
      digests.delete(file);
      failing.add(file);
    }
    const next: TestCheckpoint = { version: 1, bunVersion: Bun.version, globalDigest: plan.globalDigest, passed: Object.fromEntries(digests), failed: [...failing], updatedAt: new Date().toISOString() };
    try {
      atomicWriteFileSync(checkpointPath, `${JSON.stringify(next, null, 2)}\n`);
    } catch {
      // The tests ran all the same. The next run only cannot go on from here
    }
  };

  try {
    for (const batch of [...inBatches(plan.failedFirst), ...inBatches(plan.toRun.slice(plan.failedFirst.length))]) {
      const isFirstTry = plan.failedFirst.includes(batch[0]);
      if (!isFirstTry && result.failed.some((file) => plan.failedFirst.includes(file))) break;
      const report = path.join(reportDir, `${result.ran.length}.xml`);
      // With ./ it is a file and not a pattern
      const argv = ["bun", "test", ...flags, "--reporter=junit", `--reporter-outfile=${report}`, ...batch.map((file) => `./${toPosix(file)}`)];
      const run = await spawnTests(argv, {
        cwd: root, env: opts.env ?? process.env, timeoutMs: deadline === undefined ? undefined : Math.max(1, deadline - performance.now()),
        onOutput: (text, from) => {
          evidence.write(text, from);
          opts.onOutput?.(text);
        },
      });
      const summary = parseTestRunnerSummary("bun test", run.output);
      const counts = countsOf(summary);
      if (counts) result.counts = addCounts(result.counts, counts);
      if (!summary.hasSummary) hasSummaries = false;
      const reported = fs.existsSync(report) ? readJunit(fs.readFileSync(report, "utf8")) : new Map<string, { failed: boolean; executed: number }>();
      const isGood = run.exitCode === 0 && !run.timedOut;
      let failed = batch.filter((file) => reported.get(toPosix(file))?.failed ?? !isGood);
      if (!isGood && failed.length === 0) failed = batch; // It says that something failed, but not what
      // An error outside a test is in no report, so a file that looks good can have one
      const isTold = isGood || !/^\s*\d+ errors?$/m.test(Bun.stripANSI(run.output));
      const now = computeTestClosureDigests(root, batch).digests;
      // Require positive per-file JUnit execution counts so an entirely skipped file next to a passing file is NEVER checkpointed as passed!
      const passed = batch.filter((file) => {
        const entry = reported.get(toPosix(file));
        return isTold && !failed.includes(file) && entry !== undefined && entry.executed > 0 && now.get(file) === plan.digests.get(file);
      });
      save(passed, failed, opts.noCache && result.ran.length === 0 ? plan.toRun : []);

      result.ran.push(...batch);
      result.failed.push(...failed);
      result.output = `${result.output}${run.output}`.slice(-MAX_OUTPUT_CHARS);
      if (!isGood) Object.assign(result, { ok: false, exitCode: run.timedOut ? 124 : run.exitCode, timedOut: run.timedOut });
      if (run.timedOut) break;
    }
    // What passed before with the same files has been counted then
    if (result.ok && result.ran.length > 0 && (!hasSummaries || (result.counts?.executed === 0 && result.skipped.length === 0))) Object.assign(result, { ok: false, summaryMissing: true });
    const { counts, summaryMissing } = result;
    evidence.finish({
      status: result.timedOut ? "timeout" : summaryMissing ? "empty_summary" : result.ok ? "pass" : "fail", exitCode: result.exitCode, counts, summaryMissing,
      summary: [
        ...(result.timedOut ? [`Timed out after ${opts.timeoutMs}ms`] : []), ...(summaryMissing ? ["Exited 0 with no test summary / 0 executed tests"] : []), ...(counts ? [`${counts.passed} pass, ${counts.failed} fail, ${counts.skipped} skip`] : []),
        ...(result.skipped.length > 0 ? [`${result.skipped.length} test file(s) not run again: passed before with the same files`] : []),
      ].join(". "),
    });
  } catch (err) {
    evidence.finish({ status: /ENOENT|not found/i.test(String(err)) ? "missing_binary" : "crashed", exitCode: null, summary: err instanceof Error ? err.message : String(err) });
    throw err;
  } finally {
    fs.rmSync(reportDir, { recursive: true, force: true });
  }
  return result;
}

const inBatches = (files: string[]): string[][] => Array.from({ length: Math.ceil(files.length / FILES_PER_RUN) }, (_, i) => files.slice(i * FILES_PER_RUN, (i + 1) * FILES_PER_RUN));

const addCounts = (a: ToolRunCounts | undefined, b: ToolRunCounts): ToolRunCounts =>
  a ? { executed: a.executed + b.executed, passed: a.passed + b.passed, failed: a.failed + b.failed, skipped: a.skipped + b.skipped } : b;

/** `output` has stdout and stderr in the order in which they were printed. */
async function spawnTests(argv: string[], opts: { cwd: string; env: Record<string, string | undefined>; timeoutMs?: number; onOutput: (text: string, from: "stdout" | "stderr") => void }): Promise<{ exitCode: number; timedOut: boolean; output: string }> {
  let output = "";
  const { exitCode, timedOut } = await runCaptured(argv, {
    ...opts,
    onOutput: (text, from) => {
      output = `${output}${text}`.slice(-MAX_OUTPUT_CHARS);
      opts.onOutput(text, from);
    },
  });
  return { exitCode, timedOut, output };
}
