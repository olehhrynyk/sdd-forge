import fs from "node:fs";
import path from "node:path";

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
const SLOW_E2E_TEST = /(?:^|[-/])e2e(?:s?[-.]|$)|multi-pr-concurrency-and-trust/i;
/** Folders with what was installed or built. Folders that start with a dot are left out too. */
const SKIPPED_FOLDERS = new Set(["node_modules", "dist", "build", "out", "coverage", "vendor", "target"]);
const GLOBAL_TRIGGER = /^(package\.json|tsconfig\.json|bunfig\.toml|\.sdd\/tools\.yaml)$|^(tests?|__tests__)\/helpers\//;
/** Written by SDD itself while it works. No test of a project depends on it. */
const SDD_RECORD = /^\.sdd\/(initiatives|audit|goals)\//;
/** Only in SDD Forge itself: nothing imports them, but the names of the tests say what reads them. */
const CONTRACT_FOLDERS = ["skills", "adapters", "schemas"];
const CONTRACT_TEST = /(adapter|compile|guard|schema|skill|validate|cli|upstream)/i;
const RESOLVED_ENDINGS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js", "/index.jsx", "/index.mjs"];

const toPosix = (file: string): string => file.replaceAll("\\", "/").replace(/^\.\//, "");

function listCode(rootDir: string, dir = "", out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(rootDir, dir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || SKIPPED_FOLDERS.has(entry.name)) continue;
    const file = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) listCode(rootDir, file, out);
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

/**
 * The test files that reach a changed file through relative imports. It does not see imports by package name or alias, or of a
 * computed path, so it is for a quick answer while somebody works. Before a change is accepted, all tests have to run.
 */
export function selectAffectedTestsForRepo(rootDir: string, opts: { changedFiles: string[]; noE2e?: boolean }): AffectedTestSelection {
  const code = listCode(rootDir);
  const existing = new Set(code);
  const allTests = code.filter((file) => TEST_FILE.test(file)).sort();
  const select = (files: string[], fallbackFull: boolean, reason: string): AffectedTestSelection => ({
    tests: opts.noE2e ? files.filter((file) => !SLOW_E2E_TEST.test(path.posix.basename(file))) : files,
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
  const untraceable = changed.find((file) => !isContract(file) && (!CODE_FILE.test(file) || (!existing.has(file) && fs.existsSync(path.join(rootDir, file)))));
  if (untraceable) return select(allTests, true, `not traceable through imports (${untraceable})`);

  // Deleted files count as well: what still imports them is affected most of all
  const files = new Set([...code, ...changed]);
  const importers = new Map<string, Set<string>>();
  const cliTests: string[] = [];
  const transpilers = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) };
  for (const file of code) {
    try {
      const source = fs.readFileSync(path.join(rootDir, file), "utf8");
      if (TEST_FILE.test(file) && source.includes("src/cli.ts")) cliTests.push(file);
      for (const imported of transpilers[/\.[cm]?ts$/.test(file) ? "ts" : "tsx"].scanImports(source)) {
        const target = resolveImport(file, imported.path, files);
        if (target) importers.set(target, (importers.get(target) ?? new Set()).add(file));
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
