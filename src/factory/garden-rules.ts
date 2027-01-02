import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isContainedRun } from "../sandbox/host-guard.ts";
import { runCommand } from "../run-command.ts";
import { stripStringsAndCommentsPreserveLines } from "../test-integrity-check.ts";
import { RunError } from "./problems.ts";
import { readSourceFile, type SourceFile } from "./source-files.ts";

/**
 * The rules of `sdd factory garden`: what is built in, and what a project declares in `.sdd/garden-rules/<id>.yaml`. A rule
 * is data and never a program. Its regular expression sees one line at a time and is refused when it could take for ever;
 * an `ast_grep` pattern runs only when the operator asks for it.
 */

export type GardenSeverity = "high" | "medium" | "low";
/** `code`: without comments and texts. `comments`: only these. `raw`: the line as it is. */
export type MatchTarget = "code" | "comments" | "raw";
export const GARDEN_RULES_DIR = ".sdd/garden-rules";

const AST_LANGUAGES: Record<string, readonly string[]> = {
  typescript: [".ts", ".mts", ".cts"], tsx: [".tsx"], javascript: [".js", ".jsx", ".mjs", ".cjs"], python: [".py"], go: [".go"], rust: [".rs"],
};

export type GardenMatch = { regex: string; in: MatchTarget } | { ast_grep: { language: string; pattern: string } };
export interface GardenRule {
  id: string;
  severity: GardenSeverity;
  message: string;
  fix: string;
  paths: string[];
  exclude: string[];
  match: GardenMatch;
  source: "builtin" | "project";
  /** Of a built-in rule only: a line with a comment says why it is so. */
  unlessCommented?: boolean;
}

export const RULE_LIMITS = { files: 200, fileBytes: 16 * 1024, patternChars: 256, lineChars: 4_096, globs: 20, textChars: 300, millisPerRule: 2_000 } as const;
/** The most steps that a regular expression may take on the longest line that it is shown, as far as that can be foretold. */
const MAX_STEPS = 1e8;
/** A rule that could only be shown less of a line than this is refused. */
const MIN_LINE_CHARS = 80;

const refuse = (message: string): never => {
  throw new RunError("settings", message);
};

// --- Regular expressions that cannot take for ever ----------------------------------------------------------------------------

/**
 * How much of a line a pattern may be shown, or why it is refused. JavaScript tries every way to split a text among the
 * repeats of a pattern. So a repeat inside of a repeat is refused, and so is a choice inside of one, because both can take
 * more steps than anybody can wait for. What is left grows with a power of the length of the line: each open repeat is one
 * more. The longest line for which that stays below `MAX_STEPS` is what the pattern gets to see.
 */
export function inspectRegex(pattern: string): { ok: true; maxLineChars: number } | { ok: false; error: string } {
  const no = (error: string) => ({ ok: false as const, error });
  if (!pattern) return no("it is empty");
  if (pattern.length > RULE_LIMITS.patternChars) return no(`it has more than ${RULE_LIMITS.patternChars} characters`);
  if (/[\r\n]/.test(pattern)) return no("it is compared with one line at a time, so it cannot have a line end");
  try {
    if (new RegExp(pattern).test("")) return no("it also matches an empty line");
  } catch {
    return no("it is no valid regular expression");
  }

  interface Group {
    /** Whether something in it can be repeated in more than one way, or is a choice. */
    varies: boolean;
    choices: number;
  }
  const groups: Group[] = [{ varies: false, choices: 1 }];
  let openRepeats = 0;
  let ways = 1;
  /** What a repeat after the current place would repeat. Null: nothing. */
  let last: Group | "atom" | null = null;
  for (let i = 0; i < pattern.length; ) {
    const ch = pattern[i];
    if (ch === "\\") {
      const next = pattern[i + 1] ?? "";
      if (/[1-9k]/.test(next)) return no("it refers back to a group");
      // `\u{1F600}` and `\p{L}` have braces that are no repeat
      const long = /^\\(?:[pPu]\{[^}]*\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|c[A-Za-z]|.)/.exec(pattern.slice(i));
      i += long?.[0].length ?? 2;
      last = "atom";
    } else if (ch === "[") {
      let end = i + 1;
      while (end < pattern.length && pattern[end] !== "]") end += pattern[end] === "\\" ? 2 : 1;
      i = end + 1;
      last = "atom";
    } else if (ch === "(") {
      const opening = /^\((?:\?(?::|=|!|<=|<!|<[A-Za-z_$][\w$]*>))?/.exec(pattern.slice(i))![0];
      if (opening === "(" && pattern[i + 1] === "?") return no("it has a kind of group that is not supported");
      groups.push({ varies: false, choices: 1 });
      i += opening.length;
      last = null;
    } else if (ch === ")") {
      const closed = groups.pop()!;
      ways *= closed.choices;
      if (closed.varies) groups.at(-1)!.varies = true;
      last = closed;
      i++;
    } else if (ch === "|") {
      groups.at(-1)!.varies = true;
      groups.at(-1)!.choices++;
      last = null;
      i++;
    } else {
      const repeat = /^(?:[*+?]|\{(\d+)(,(\d*))?\})\??/.exec(pattern.slice(i));
      if (!repeat) {
        last = "atom";
        i++;
        continue;
      }
      i += repeat[0].length;
      const sign = repeat[0][0];
      const min = sign === "{" ? Number(repeat[1]) : sign === "+" ? 1 : 0;
      const max = sign === "?" ? 1 : sign !== "{" ? Infinity : repeat[2] === undefined ? min : repeat[3] === "" ? Infinity : Number(repeat[3]);
      if (max > 1 && last !== null && last !== "atom" && last.varies) return no("it has a repeat or a choice inside of a repeat, which can take for ever");
      if (max > min) {
        groups.at(-1)!.varies = true;
        if (max === Infinity || max - min > 100) openRepeats++;
        else ways *= max - min + 1;
      } else if (max > 1_000) return no("it repeats something too often");
      last = null;
    }
  }
  // Of n characters: where it begins, and where each open repeat ends, in order. That is n^k/k!
  const beginsAnywhere = !pattern.startsWith("^") || groups[0].choices > 1;
  const power = Math.max(1, openRepeats + Number(beginsAnywhere));
  const factorial = Array.from({ length: power }, (_, i) => i + 1).reduce((a, b) => a * b, 1);
  const maxLineChars = Math.min(RULE_LIMITS.lineChars, Math.floor(((MAX_STEPS * factorial) / ways) ** (1 / power)));
  return maxLineChars < MIN_LINE_CHARS ? no("it has too many repeats, which can take for ever") : { ok: true, maxLineChars };
}

// --- The built-in rules -------------------------------------------------------------------------------------------------------

const CODE = "**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}";
/** Where the first three have always looked. The health score counts them, so it has to stay that. */
const SCORED_PATHS = ["{src,scripts,tests}/**/*.{ts,js,py,sql,go,rs}"];
const builtin = (rule: Omit<GardenRule, "source" | "exclude">): GardenRule => ({ ...rule, exclude: [], source: "builtin" });

export const BUILTIN_GARDEN_RULES: readonly GardenRule[] = [
  builtin({ id: "todo-marker", severity: "low", message: "TODO/FIXME marker", fix: "Do it, or write it down where the work is planned.", paths: SCORED_PATHS, match: { regex: String.raw`^\s*(?:\/\/|#|--|\/\*)\s*(?:TODO|FIXME|XXX)\b`, in: "comments" } }),
  builtin({ id: "unchecked-any", severity: "medium", message: "unchecked `any` cast/annotation", fix: "Name the type, or use `unknown` and check it.", paths: SCORED_PATHS, match: { regex: String.raw`:\s*any\b|\bas\s+any\b`, in: "code" } }),
  builtin({ id: "type-or-lint-suppression", severity: "medium", message: "type/lint suppression (@ts-ignore / eslint-disable)", fix: "Correct what the checker found.", paths: SCORED_PATHS, match: { regex: String.raw`(?:\/\/|\/\*|^\s*\*)[\s*]*(?:@ts-ignore|@ts-nocheck|eslint-disable)`, in: "comments" } }),
  builtin({ id: "no-empty-catch", severity: "low", message: "error that is caught and dropped without a word", fix: "Handle it, or say in a comment why it does not matter.", paths: [CODE], match: { regex: String.raw`\bcatch ?(?:\([^()]*\) ?)?\{\s*\}`, in: "code" }, unlessCommented: true }),
  builtin({ id: "no-debugger", severity: "medium", message: "`debugger` statement", fix: "Take it out.", paths: [CODE], match: { regex: String.raw`(?:^|[;{}])\s*debugger\s*(?:;|$)`, in: "code" } }),
  builtin({ id: "no-bare-except", severity: "low", message: "bare `except:`, which also catches Ctrl-C", fix: "Name the exceptions.", paths: ["**/*.py"], match: { regex: String.raw`^\s*except\s*:`, in: "code" } }),
];
/** The rules that the health score has always counted. */
export const SCORED_RULE_IDS: ReadonlySet<string> = new Set(["todo-marker", "unchecked-any", "type-or-lint-suppression"]);

// --- The rules of a project ---------------------------------------------------------------------------------------------------

const RULE_ID_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const KEYS = ["version", "id", "status", "severity", "message", "fix", "paths", "exclude", "match"];
const SEVERITIES: readonly GardenSeverity[] = ["high", "medium", "low"];
const TARGETS: readonly MatchTarget[] = ["code", "comments", "raw"];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const unknownKeys = (value: Record<string, unknown>, known: string[]): string[] => Object.keys(value).filter((key) => !known.includes(key));
const shown = (value: unknown): string => JSON.stringify(typeof value === "string" ? value.slice(0, 60) : value) ?? "nothing";

/** Throws with the first thing that is wrong. `stem` is the name of its file without `.yaml`. */
export function validateGardenRule(raw: unknown, stem: string): GardenRule {
  const wrong = (what: string): never => refuse(`${GARDEN_RULES_DIR}/${stem}.yaml: ${what}`);
  if (!isRecord(raw)) return wrong("it must be a mapping.");
  const unknown = unknownKeys(raw, KEYS);
  if (unknown.length > 0) wrong(`unknown key '${unknown[0]}'. Known: ${KEYS.join(", ")}.`);
  if (raw.version !== 1) wrong(`version must be 1, not ${shown(raw.version)}.`);
  const id = typeof raw.id === "string" && RULE_ID_RE.test(raw.id) ? raw.id : wrong("id must be small letters, digits and '-'.");
  if (id !== stem) wrong(`id '${id}' must be the name of the file.`);
  if (raw.status === "draft") wrong("it is a draft. A person has to fill in 'match' and set 'status: active' before it is put here.");
  if (raw.status !== "active") wrong(`status must be 'active', not ${shown(raw.status)}.`);
  const severity = SEVERITIES.find((s) => s === raw.severity) ?? wrong(`severity must be one of ${SEVERITIES.join(", ")}.`);
  const text = (key: "message" | "fix"): string => {
    const value = raw[key];
    return typeof value === "string" && value.trim() && value.length <= RULE_LIMITS.textChars && !/[\x00-\x1f\x7f]/.test(value.trim()) ? value.trim() : wrong(`${key} must be one line of at most ${RULE_LIMITS.textChars} characters.`);
  };
  const globs = (key: "paths" | "exclude"): string[] => {
    const value = raw[key];
    if (!Array.isArray(value) || (key === "paths" && value.length === 0) || value.length > RULE_LIMITS.globs) return wrong(`${key} must be a list of 1 to ${RULE_LIMITS.globs} patterns, for example ["src/**/*.ts"].`);
    return value.map((glob: unknown) => {
      const isFine = typeof glob === "string" && glob.trim() === glob && glob.length > 0 && glob.length <= 200 && !/[\\\0]/.test(glob) && !/^[!/]/.test(glob) && !glob.split("/").includes("..");
      return isFine ? glob : wrong(`${key} has ${shown(glob)}, which is no pattern for files below the root of the project.`);
    });
  };
  return {
    id, severity, message: text("message"), fix: text("fix"), paths: globs("paths"), exclude: raw.exclude === undefined ? [] : globs("exclude"), match: validateMatch(raw.match, wrong), source: "project",
  };
}

function validateMatch(raw: unknown, wrong: (what: string) => never): GardenMatch {
  const example = "either { regex: \"...\", in: code } or { ast_grep: { language: typescript, pattern: \"...\" } }";
  if (!isRecord(raw)) return wrong(`match must be ${example}.`);
  const [unknown] = unknownKeys(raw, ["regex", "in", "ast_grep"]);
  if (unknown !== undefined) wrong(`unknown key 'match.${unknown}'.`);
  const hasRegex = Object.hasOwn(raw, "regex");
  if (hasRegex === Object.hasOwn(raw, "ast_grep")) wrong(`match must have exactly one of them: ${example}.`);
  if (hasRegex) {
    const regex = typeof raw.regex === "string" ? raw.regex : wrong("match.regex must be a text.");
    const inspected = inspectRegex(regex);
    if (!inspected.ok) wrong(`match.regex is refused: ${inspected.error}.`);
    return { regex, in: TARGETS.find((t) => t === raw.in) ?? wrong(`match.in must be one of ${TARGETS.join(", ")}.`) };
  }
  if (Object.hasOwn(raw, "in")) wrong("match.in goes only with match.regex.");
  const ast = isRecord(raw.ast_grep) ? raw.ast_grep : wrong("match.ast_grep must have 'language' and 'pattern'.");
  const [other] = unknownKeys(ast, ["language", "pattern"]);
  if (other !== undefined) wrong(`unknown key 'match.ast_grep.${other}'.`);
  const language = typeof ast.language === "string" && Object.hasOwn(AST_LANGUAGES, ast.language) ? ast.language : wrong(`match.ast_grep.language must be one of ${Object.keys(AST_LANGUAGES).join(", ")}.`);
  const { pattern } = ast;
  if (typeof pattern !== "string" || !pattern.trim() || pattern.length > 1_000 || pattern.includes("\0")) return wrong("match.ast_grep.pattern must be a text of at most 1000 characters.");
  return { ast_grep: { language, pattern } };
}

/** The rules of the project. One that is wrong is an error: a check that silently does not run looks like a clean project. */
export function loadProjectGardenRules(rootDir: string): GardenRule[] {
  let folder = rootDir;
  for (const part of GARDEN_RULES_DIR.split("/")) {
    folder = path.join(folder, part);
    const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (!stat) return [];
    if (stat.isSymbolicLink()) refuse(`${GARDEN_RULES_DIR} is behind a symlink, so no rule is read from there.`);
    if (!stat.isDirectory()) refuse(`${GARDEN_RULES_DIR} must be a folder.`);
  }
  const names = fs.readdirSync(folder).filter((name) => !name.startsWith(".") && name !== "README.md").sort();
  if (names.length > RULE_LIMITS.files) refuse(`${GARDEN_RULES_DIR} has more than ${RULE_LIMITS.files} files.`);
  return names.map((name) => {
    const at = `${GARDEN_RULES_DIR}/${name}`;
    const read = name.endsWith(".yaml") ? readSourceFile(path.join(folder, name), RULE_LIMITS.fileBytes) : refuse(`${at}: a rule is a file '<id>.yaml', and nothing else belongs there.`);
    if ("skipped" in read) return refuse(`${at}: ${{ symlink: "a symlink is not read", too_large: `it has more than ${RULE_LIMITS.fileBytes} bytes`, unreadable: "it cannot be read" }[read.skipped]}.`);
    let raw: unknown;
    try {
      raw = Bun.YAML.parse(read.content);
    } catch {
      return refuse(`${at}: it is no valid YAML.`);
    }
    return validateGardenRule(raw, name.slice(0, -".yaml".length));
  });
}

/** What is built in, and what the project declares. A rule of the project replaces a built-in one with the same id. */
export function activeGardenRules(rootDir: string): GardenRule[] {
  const own = loadProjectGardenRules(rootDir);
  const byId = new Map(own.map((rule) => [rule.id, rule]));
  return [...BUILTIN_GARDEN_RULES.map((rule) => byId.get(rule.id) ?? rule), ...own.filter((rule) => !BUILTIN_GARDEN_RULES.some((b) => b.id === rule.id))];
}

// --- Looking at files ---------------------------------------------------------------------------------------------------------

/** SQL, Go and Rust, as far as comments and texts go. */
function blankCLike(content: string, { lineComment, backslash, raw }: { lineComment: string; backslash: boolean; raw: string }, onComment: (start: number, end: number) => void): string {
  const out = content.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  for (let i = 0; i < content.length; ) {
    const ch = content[i];
    let end = i + 1;
    if (content.startsWith(lineComment, i) || content.startsWith("/*", i)) {
      const isBlock = ch === "/" && content[i + 1] === "*";
      const found = content.indexOf(isBlock ? "*/" : "\n", i + 2);
      end = found === -1 ? content.length : isBlock ? found + 2 : found;
      onComment(i, end);
      blank(i, end);
    } else if (raw && ch === raw) {
      const found = content.indexOf(raw, i + 1);
      end = found === -1 ? content.length : found + 1;
      blank(i, end);
    } else if (ch === '"' || (ch === "'" && (!backslash || /^'(?:\\[^\n]{1,8}?|[^\\\n])'/u.test(content.slice(i, i + 12))))) { // `'a` is a lifetime in Rust
      while (end < content.length && content[end] !== ch) end += backslash && content[end] === "\\" ? 2 : 1;
      end = Math.min(end + 1, content.length);
      blank(i, end);
    }
    i = end;
  }
  return out.join("");
}

/** The lines of a file for each `in` of a rule, all with the same numbers. */
export function viewsOf({ rel, content }: SourceFile): Record<MatchTarget, string[]> {
  const marks: Array<[start: number, end: number]> = [];
  const onComment = (start: number, end: number) => marks.push([start, end]);
  const ext = path.posix.extname(rel);
  const code =
    ext === ".sql" ? blankCLike(content, { lineComment: "--", backslash: false, raw: "" }, onComment)
    : ext === ".go" ? blankCLike(content, { lineComment: "//", backslash: true, raw: "`" }, onComment)
    : ext === ".rs" ? blankCLike(content, { lineComment: "//", backslash: true, raw: "" }, onComment)
    : stripStringsAndCommentsPreserveLines(content, ext === ".py", onComment);
  let comments = "";
  let at = 0;
  const blank = (text: string): string => text.replace(/[^\n]/g, " ");
  for (const [start, end] of marks) {
    comments += blank(content.slice(at, start)) + content.slice(start, end);
    at = end;
  }
  comments += blank(content.slice(at));
  const lines = (text: string): string[] => text.split("\n").map((line) => line.replace(/\r$/, ""));
  return { code: lines(code), comments: lines(comments), raw: lines(content) };
}

export interface RuleHit {
  ruleId: string;
  rel: string;
  /** Of the first place, from 1. */
  line: number;
  count: number;
}
export interface SkippedRule {
  ruleId: string;
  reason: string;
}
export interface RuleRun {
  hits: RuleHit[];
  /** Rules that were not, or not fully, looked at. Nobody may take that for clean. */
  skippedRules: SkippedRule[];
}

const appliesTo = (rule: GardenRule): ((rel: string) => boolean) => {
  const [paths, exclude] = [rule.paths, rule.exclude].map((globs) => globs.map((glob) => new Bun.Glob(glob)));
  return (rel) => paths.some((glob) => glob.match(rel)) && !exclude.some((glob) => glob.match(rel));
};

export interface AstGrepOptions {
  /** `--ast-grep`: only the operator can say that. */
  allowed: boolean;
  /** The project or the computer wants everything in containers. */
  contained: boolean;
  /** For tests. */
  searchPath?: string;
  timeoutMs?: number;
}

export function runGardenRules(rootDir: string, rules: GardenRule[], files: SourceFile[], astGrep: AstGrepOptions, clock: () => number = () => performance.now()): RuleRun {
  const run: RuleRun = { hits: [], skippedRules: [] };
  const views = new Map<string, ReturnType<typeof viewsOf>>();
  const viewOf = (file: SourceFile) => {
    const known = views.get(file.rel) ?? viewsOf(file);
    views.set(file.rel, known);
    return known;
  };
  for (const rule of rules) {
    const isFor = appliesTo(rule);
    const wanted = files.filter((file) => isFor(file.rel));
    if ("ast_grep" in rule.match) {
      const result = runAstGrep(rootDir, rule.id, rule.match.ast_grep, wanted, astGrep);
      run.hits.push(...result.hits);
      if (result.skipped) run.skippedRules.push({ ruleId: rule.id, reason: result.skipped });
      continue;
    }
    const { regex: source, in: target } = rule.match;
    const inspected = inspectRegex(source);
    if (!inspected.ok) {
      run.skippedRules.push({ ruleId: rule.id, reason: `its regular expression is refused: ${inspected.error}` });
      continue;
    }
    const regex = new RegExp(source);
    const until = clock() + RULE_LIMITS.millisPerRule;
    let cutLines = 0;
    let isLate = false;
    for (const file of wanted) {
      if (isLate) break;
      const { [target]: lines, comments } = viewOf(file);
      let hit: RuleHit | null = null;
      for (const [i, line] of lines.entries()) {
        if (clock() > until) {
          isLate = true;
          break;
        }
        const visible = line.length > inspected.maxLineChars ? line.slice(0, inspected.maxLineChars) : line;
        if (visible.length < line.length && line.slice(visible.length).trim()) cutLines++;
        if (!regex.test(visible) || (rule.unlessCommented && comments[i]?.trim())) continue;
        hit ??= { ruleId: rule.id, rel: file.rel, line: i + 1, count: 0 };
        hit.count++;
      }
      if (hit) run.hits.push(hit);
    }
    if (isLate) run.skippedRules.push({ ruleId: rule.id, reason: `it took more than ${RULE_LIMITS.millisPerRule} ms, so some files were not looked at` });
    else if (cutLines > 0 && rule.source === "project") run.skippedRules.push({ ruleId: rule.id, reason: `of ${cutLines} long line(s) only the first ${inspected.maxLineChars} characters were looked at` });
  }
  return run;
}

// --- ast-grep -----------------------------------------------------------------------------------------------------------------

const MAX_AST_OUTPUT_BYTES = 8 * 1024 * 1024;
const AST_TIMEOUT_MS = 30_000;
const AST_BATCH = 200;

const realOrSame = (file: string): string => {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
};
const isBelow = (file: string, folder: string): boolean => file === folder || file.startsWith(folder + path.sep);

/** The project, and the repository around it. Nothing in there may decide which program is started. */
function projectFolders(rootDir: string): string[] {
  const root = realOrSame(rootDir);
  for (let at = root; ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, ".git"))) return [root, at];
    if (at === path.dirname(at)) return [root];
  }
}

/** `ast-grep` as it is installed on this computer. Never `sg`, which is another program on Linux, and never one that the project brings. */
export function findAstGrep(rootDir: string, searchPath = process.env.PATH ?? ""): string | null {
  const own = projectFolders(rootDir);
  const isOwn = (file: string): boolean => own.some((folder) => isBelow(file, folder));
  for (const folder of searchPath.split(path.delimiter)) {
    if (!path.isAbsolute(folder) || /(?:^|[\\/])node_modules[\\/]\.bin[\\/]?$/.test(folder) || isOwn(realOrSame(folder))) continue;
    const found = Bun.which("ast-grep", { PATH: folder });
    if (found && !isOwn(realOrSame(found))) return realOrSame(found);
  }
  return null;
}

function runAstGrep(rootDir: string, ruleId: string, { language, pattern }: { language: string; pattern: string }, files: SourceFile[], opts: AstGrepOptions): { hits: RuleHit[]; skipped?: string } {
  const skipped = (reason: string) => ({ hits: [], skipped: reason });
  if (opts.contained || isContainedRun()) return skipped("ast-grep is not run: this project runs its tools in containers only");
  if (!opts.allowed) return skipped("it needs ast-grep, which runs only with --ast-grep");
  const program = findAstGrep(rootDir, opts.searchPath);
  if (!program) return skipped("ast-grep is not installed on this computer");
  const root = fs.realpathSync(rootDir);
  const known = new Map(files.filter((file) => AST_LANGUAGES[language].includes(path.posix.extname(file.rel))).map((file) => [path.join(root, file.rel), file.rel]));
  const found = new Map<string, RuleHit>();
  // An empty folder, so that no `sgconfig.yml` of a project is found, which can name libraries to load
  const empty = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-ast-grep-")));
  try {
    const all = [...known.keys()];
    for (let at = 0; at < all.length; at += AST_BATCH) {
      // It was read before, and can be something else by now
      const batch = all.slice(at, at + AST_BATCH).filter((file) => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile());
      if (batch.length === 0) continue;
      const proc = runCommand([program, "run", `--pattern=${pattern}`, `--lang=${language}`, "--json=compact", ...batch], {
        cwd: empty, env: { PATH: "/usr/bin:/bin", HOME: empty, TMPDIR: empty, LANG: "C.UTF-8", NO_COLOR: "1" }, stdin: "ignore", timeout: opts.timeoutMs ?? AST_TIMEOUT_MS, killSignal: "SIGKILL",
      });
      if (proc.timedOut) return skipped("ast-grep took too long");
      if (proc.stdout.length > MAX_AST_OUTPUT_BYTES) return skipped("ast-grep found too much to read");
      let matches: unknown;
      try {
        matches = JSON.parse(proc.stdout.toString("utf8"));
      } catch {
        matches = null;
      }
      // 1: nothing was found
      if (!Array.isArray(matches) || (proc.exitCode !== 0 && proc.exitCode !== 1)) return skipped(`ast-grep failed with exit code ${proc.exitCode}`);
      for (const match of matches as Array<{ file?: unknown; range?: { start?: { line?: unknown } } }>) {
        const rel = typeof match?.file === "string" ? known.get(match.file) : undefined;
        const line = match?.range?.start?.line;
        if (rel === undefined || typeof line !== "number" || !Number.isInteger(line)) return skipped("ast-grep gave an answer that cannot be read");
        const hit = found.get(rel) ?? { ruleId, rel, line: line + 1, count: 0 };
        found.set(rel, { ...hit, line: Math.min(hit.line, line + 1), count: hit.count + 1 });
      }
    }
  } catch (err) {
    return skipped(`ast-grep could not be started (${(err as NodeJS.ErrnoException).code ?? "unknown error"})`);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
  return { hits: [...found.values()].sort((a, b) => a.rel.localeCompare(b.rel)) };
}
