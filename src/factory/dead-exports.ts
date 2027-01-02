import path from "node:path";
import { stripStringsAndCommentsPreserveLines } from "../test-integrity-check.ts";
import { collectSourceFiles, IGNORED_WALK_DIRS, type SkippedFileReason, type SourceFile } from "./source-files.ts";

/**
 * Exports of TypeScript and JavaScript that nothing uses. It starts no program and costs nothing: `Bun.Transpiler` says what
 * a file exports, and every other file of the repository is searched for that name as a word, also in texts, JSON and HTML.
 * So a name that is put together at run time in an import, a template or a setting counts as used. It would rather miss a dead
 * export than call a living one dead.
 */

const CODE = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
/** Where a name can be used. */
const TEXT = [...CODE, ".json", ".jsonc", ".html", ".htm", ".yaml", ".yml", ".vue", ".svelte", ".astro", ".mdx", ".py", ".sh", ".toml"];
/** Where an export is looked at. Others are examples, tools and generated files. */
const DEFINES_RE = /^(?:src|lib|app|pages|components|server|scripts|assets)\//;
const TEST_RE = /(?:^|\/)(?:tests?|__tests__|evals?|e2e|spec|fixtures|__mocks__)\/|\.(?:test|spec|e2e|stories)\.[cm]?[jt]sx?$/i;
const CONFIG_RE = /(?:^|\/)[^/]*\.config\.[cm]?[jt]sx?$/;
const GENERATED_RE = /@generated\b|\bauto-?generated\b|\bdo not (?:hand-)?edit\b|\bGENERATED\b[^\n]{0,80}\b(?:BUNDLE|FILE|CODE|BY)\b/i;
/** Files that a framework finds by their place and calls by these names. */
const ROUTE_RE = /(?:^|\/)(?:app|pages|routes|api)\/|(?:^|\/)(?:middleware|proxy|instrumentation(?:-client)?|entry\.(?:client|server)|root|hooks\.(?:client|server))\.[cm]?[jt]sx?$|(?:^|\/)(?:page|layout|route|loading|error|not-found|template|default|\+(?:page|layout|server|error)(?:\.server)?)\.[cm]?[jt]sx?$/;
const IGNORED_DIRS: ReadonlySet<string> = new Set([...IGNORED_WALK_DIRS, "dist", "build", "out", "coverage", "vendor", ".next", ".nuxt", ".svelte-kit", ".output", ".turbo", ".cache", ".codegraph", ".graphify", "worktrees", "audit", ".runtime", "logs", ".qa-reports", ".reconcile"]);
const WORD_RE = /[A-Za-z_$][\w$]*/g;

export interface DeadExportFile {
  rel: string;
  /** Nothing uses them, not even their own file. */
  names: string[];
}
export interface DeadExportReport {
  dead: DeadExportFile[];
  exportsChecked: number;
  /** The `export` can go, the code cannot. */
  usedOnlyInOwnFile: number;
  usedOnlyInTests: number;
  /** What this cannot see, and what was left out this time. */
  notes: string[];
}

export const DEAD_EXPORT_LIMITS = { files: 20_000, totalBytes: 256 * 1024 * 1024 } as const;
const SCOPE_NOTE = "Exports of types alone and Python are not looked at, and no line numbers are known.";

const transpilers = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) };
const withoutShebang = (source: string): string => source.replace(/^#!.*/, "");
/** Null when it cannot be parsed. */
function exportsOf({ rel, content }: SourceFile): string[] | null {
  try {
    return transpilers[/\.[cm]?ts$/.test(rel) ? "ts" : "tsx"].scan(withoutShebang(content)).exports;
  } catch {
    return null;
  }
}

const isGenerated = ({ rel, content }: SourceFile): boolean => /\.(?:min|bundle|generated|gen)\.[cm]?[jt]sx?$/.test(rel) || GENERATED_RE.test(content.slice(0, 600).split("\n").filter((line) => /^\s*(?:\/\/|\/?\*|#|<!--)/.test(line)).join("\n"));

/** Without comments, but with its texts: a name in a text can be how it is found. */
function withoutComments(content: string): string {
  let out = "";
  let at = 0;
  stripStringsAndCommentsPreserveLines(content, false, (start, end) => {
    out += `${content.slice(at, start)} `;
    at = end;
  });
  return out + content.slice(at);
}

/** How often a file says a name itself, without where it is defined and where it is only exported. */
function usesItself(content: string, name: string): boolean {
  const body = withoutComments(content).replace(/\bexport\s*(?:type\s*)?\{[^}]*\}/g, " ");
  const all = (body.match(WORD_RE) ?? []).filter((word) => word === name).length;
  const definesIt = new RegExp(String.raw`\b(?:function\s*\*?|class|const|let|var|enum|namespace)\s+${name.replaceAll("$", "\\$")}(?![\w$])|[{,\[]\s*${name.replaceAll("$", "\\$")}\s*[,}\]]`).test(body);
  return all > (definesIt ? 1 : 0);
}

/** What `package.json` files name as the way in: what these export is for other people. */
function entryPoints(files: SourceFile[]): Set<string> {
  const byRel = new Map(files.map((file) => [file.rel, file]));
  const resolve = (from: string, target: string): string | undefined => {
    const base = path.posix.normalize(path.posix.join(from, target));
    const stem = base.replace(/\.[cm]?jsx?$/, "");
    return [base, ...CODE.map((ext) => stem + ext), ...CODE.map((ext) => `${base}/index${ext}`)].find((rel) => byRel.has(rel));
  };
  const queue: string[] = [];
  const texts = (value: unknown): string[] => (typeof value === "string" ? [value] : typeof value === "object" && value !== null ? Object.values(value).flatMap(texts) : []);
  for (const file of files.filter(({ rel }) => path.posix.basename(rel) === "package.json")) {
    try {
      const { bin, main, module, browser, exports } = JSON.parse(file.content) as Record<string, unknown>;
      for (const target of texts([bin, main, module, browser, exports])) {
        const from = path.posix.dirname(file.rel);
        // What is built is not in the repository, and its source is the way in then
        for (const way of [target, target.replace(/^(?:\.\/)?(?:dist|build|out|lib)\//, "src/")]) {
          const [start, end] = path.posix.normalize(path.posix.join(from, way)).split("*");
          if (end === undefined) queue.push(resolve(from, way) ?? "");
          // There a `*` also stands for folders
          else queue.push(...files.filter(({ rel }) => rel.startsWith(start) && rel.replace(/\.[cm]?[jt]sx?$/, "").endsWith(end.replace(/\.[cm]?[jt]sx?$/, ""))).map(({ rel }) => rel));
        }
      }
    } catch {
      // Somebody is editing it
    }
  }
  const entries = new Set<string>();
  for (let rel = queue.pop(); rel !== undefined; rel = queue.pop()) {
    const file = byRel.get(rel);
    if (!file || entries.has(rel)) continue;
    entries.add(rel);
    // `export * from "./x"` passes on all of it
    for (const [, target] of file.content.matchAll(/\bexport\s*\*\s*(?:as\s+[\w$]+\s*)?from\s*["']([^"']+)["']/g)) queue.push(resolve(path.posix.dirname(rel), target) ?? "");
  }
  return entries;
}

export function findDeadExports(rootDir: string, limits: { files: number; totalBytes: number } = DEAD_EXPORT_LIMITS): DeadExportReport {
  const skipped = { symlink: 0, too_large: 0, unreadable: 0 } satisfies Record<SkippedFileReason, number>;
  const files = collectSourceFiles(rootDir, ["."], TEXT, { ignoredDirs: IGNORED_DIRS, onSkip: (_rel, reason) => skipped[reason]++ });
  const report: DeadExportReport = { dead: [], exportsChecked: 0, usedOnlyInOwnFile: 0, usedOnlyInTests: 0, notes: [SCOPE_NOTE] };
  const totalBytes = files.reduce((sum, file) => sum + file.content.length, 0);
  if (files.length > limits.files || totalBytes > limits.totalBytes) {
    return { ...report, notes: [...report.notes, "The project is too large for this check, so no export was looked at."] };
  }
  const unread = skipped.symlink + skipped.too_large + skipped.unreadable;
  if (unread > 0) report.notes.push(`${unread} file(s) were not read (symlinks: ${skipped.symlink}, over 1 MiB: ${skipped.too_large}, unreadable: ${skipped.unreadable}). A name could be used there.`);

  // A bundle has every name of its sources in it, and uses none of them
  const written = files.filter((file) => !isGenerated(file));
  const entries = entryPoints(files);
  const definers = written.filter(({ rel }) => CODE.includes(path.posix.extname(rel)) && DEFINES_RE.test(rel) && !/\.d\.[cm]?ts$/.test(rel) && !TEST_RE.test(rel) && !CONFIG_RE.test(rel) && !ROUTE_RE.test(rel) && !entries.has(rel));

  const wanted = new Map<string, SourceFile[]>();
  let unparsed = 0;
  for (const file of definers) {
    const names = exportsOf(file);
    if (!names) unparsed++;
    for (const name of new Set(names ?? [])) {
      if (name === "default" || !/^[A-Za-z_$][\w$]*$/.test(name)) continue;
      wanted.set(name, [...(wanted.get(name) ?? []), file]);
      report.exportsChecked++;
    }
  }
  if (unparsed > 0) report.notes.push(`${unparsed} file(s) could not be parsed, so their exports were not looked at.`);

  const usedIn = new Map<string, Set<string>>([...wanted.keys()].map((name) => [name, new Set<string>()]));
  for (const { rel, content } of written) for (const [word] of content.matchAll(WORD_RE)) usedIn.get(word)?.add(rel);

  const dead = new Map<string, string[]>();
  for (const [name, places] of wanted) {
    for (const { rel, content } of places) {
      const others = [...usedIn.get(name)!].filter((other) => other !== rel);
      if (others.some((other) => !TEST_RE.test(other))) continue;
      if (others.length > 0) report.usedOnlyInTests++;
      else if (usesItself(content, name)) report.usedOnlyInOwnFile++;
      else dead.set(rel, [...(dead.get(rel) ?? []), name]);
    }
  }
  report.dead = [...dead].map(([rel, names]) => ({ rel, names: names.sort() })).sort((a, b) => a.rel.localeCompare(b.rel));
  return report;
}
