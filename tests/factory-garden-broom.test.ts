import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findFlagProblems, readGardenSwitches } from "../src/cli-flags.ts";
import { findDeadExports } from "../src/factory/dead-exports.ts";
import { type CodeGardenReport, formatGardenReport, runCodeGardenSweep } from "../src/factory/garden.ts";
import { GARDEN_PROPOSALS_DIR, suggestCleanups } from "../src/factory/garden-proposals.ts";
import { activeGardenRules, findAstGrep, inspectRegex, loadProjectGardenRules, runGardenRules, validateGardenRule, viewsOf } from "../src/factory/garden-rules.ts";
import * as operations from "../src/factory/operations.ts";
import { writeConfinedFileAtomic } from "../src/factory/safe-write.ts";
import { collectSourceFiles, MAX_GARDEN_FILE_BYTES } from "../src/factory/source-files.ts";
import { initGoalScaffold } from "../src/goal/spec.ts";
import { GoalStore, type SettledFindingInput } from "../src/goal/store.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { inContainedRun } from "../src/sandbox/host-guard.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/** `sdd factory garden`: unused exports, rules as data, ast-grep, and what it writes. */

let sandbox: string;
let dir: string;
const before = { SDD_STATE_DIR: process.env.SDD_STATE_DIR, SDD_GLOBAL_STATE_DIR: process.env.SDD_GLOBAL_STATE_DIR, SDD_FACTORY_ROLE: process.env.SDD_FACTORY_ROLE };
const write = (rel: string, content: string, root = dir) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};
const read = (rel: string): string => fs.readFileSync(path.join(dir, rel), "utf8");
const filesIn = (folder: string): string[] => (fs.existsSync(folder) ? (fs.readdirSync(folder, { recursive: true }) as string[]).sort() : []);

beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-broom-")));
  dir = path.join(sandbox, "project");
  fs.mkdirSync(dir);
  delete process.env.SDD_STATE_DIR;
  delete process.env.SDD_FACTORY_ROLE;
  process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
});
afterEach(() => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});
/** A whole project, for what needs its settings. */
const starter = () => {
  fs.rmSync(dir, { recursive: true });
  fs.renameSync(createTempStarterRepo("sdd-broom-starter-"), dir);
  for (const folder of ["src", "tests"]) fs.mkdirSync(path.join(dir, folder), { recursive: true });
};
const sweep = (options?: Parameters<typeof runCodeGardenSweep>[2]): CodeGardenReport => runCodeGardenSweep(dir, loadProject(dir), options);

// --- Unused exports ---------------------------------------------------------------------------------------------------

describe("Exports that nothing uses", () => {
  test("only what no other file and not even its own says is dead", () => {
    write("src/a.ts", `
/** deadOne is described here, and that is no use. */
export function deadOne() { return 1; }
export const ownOnly = 2;
export const usedHere = () => ownOnly + 1;
export const testOnly = 3;
export const evalOnly = 3;
export const viaText = 4;
export const viaJson = 5;
export const viaHtml = 6;
export const viaPackage = 7;
export interface OnlyAType { a: string }
export type AlsoAType = string;
const hidden = 8;
export { hidden as renamed };
export default function main() {}
`);
    write("src/b.ts", `import { usedHere } from "./a.ts";\nusedHere();\nconst lazy = (await import("./a.ts"))["viaText"];\n`);
    write("tests/a.test.ts", `import { testOnly, deadTwo } from "../src/a.ts";\n`);
    write("evals/run.ts", `import { evalOnly } from "../src/a.ts";\n`);
    write("settings/x.json", `{ "handler": "viaJson" }`);
    write("assets/index.html", `<script>viaHtml()</script>`);
    write("package.json", JSON.stringify({ scripts: { go: "bun -e 'viaPackage()'" } }));
    const report = findDeadExports(dir);
    expect(report.dead).toEqual([{ rel: "src/a.ts", names: ["deadOne", "renamed"] }]);
    expect(report).toMatchObject({ usedOnlyInOwnFile: 1, usedOnlyInTests: 2 });
    expect(report.notes.join(" ")).toMatch(/types alone.*Python.*line numbers/);
  });

  test("the way in of a package, settings, routes and generated files are left out", () => {
    write("package.json", JSON.stringify({ bin: { x: "./src/cli.ts" }, main: "./dist/index.js", exports: { "./more": { import: "./src/more.ts" }, "./all/*": "./src/all/*.ts" } }));
    for (const rel of ["src/cli.ts", "src/index.ts", "src/more.ts", "src/all/deep/one.ts"]) write(rel, `export const ${rel.replace(/\W/g, "_")} = 1;\n`);
    fs.appendFileSync(path.join(dir, "src/index.ts"), `export * from "./passed-on";\n`);
    write("src/passed-on.ts", "export const passedOn = 1;\n");
    write("src/vite.config.ts", "export const setting = 1;\n");
    write("app/users/route.ts", "export async function GET() {}\n");
    write("src/made.ts", "// @generated by a tool\nexport const made = 1;\n");
    write("src/types.d.ts", "export const declared: number;\n");
    write("src/tested.test.ts", "export const helper = 1;\n");
    expect(findDeadExports(dir).dead).toEqual([]);
  });

  test("a bundle that has every name in it uses none of them", () => {
    write("src/a.ts", "export const inBundle = 1;\n");
    write("skills/x.js", "// GENERATED BUNDLE — DO NOT HAND-EDIT.\nconst inBundle = 1;\n");
    expect(findDeadExports(dir).dead).toEqual([{ rel: "src/a.ts", names: ["inBundle"] }]);
  });

  test("what was not read is said, and a project that is too large is not judged at all", () => {
    write("src/a.ts", "export const a1 = 1;\nexport const b1 = 1;\n");
    write("src/broken.ts", "export const = ;;;{");
    write("data/big.json", " ".repeat(MAX_GARDEN_FILE_BYTES + 1));
    fs.symlinkSync(path.join(dir, "src"), path.join(dir, "linked"));
    const { dead, notes } = findDeadExports(dir);
    expect(dead).toEqual([{ rel: "src/a.ts", names: ["a1", "b1"] }]);
    expect(notes.join(" ")).toMatch(/2 file\(s\) were not read \(symlinks: 1, over 1 MiB: 1.*1 file\(s\) could not be parsed/);
    expect(findDeadExports(dir, { files: 1, totalBytes: 1e9 })).toMatchObject({ dead: [], exportsChecked: 0, notes: [expect.any(String), expect.stringContaining("too large")] });
  });
});

describe("The files that are looked at", () => {
  test("neither a folder nor a file behind a symlink, and nothing over the limit", () => {
    const outside = path.join(sandbox, "outside");
    write("secret.ts", "export const stolen = 1;\n", outside);
    write("src/ok.ts", "1;\n");
    write("src/big.ts", "x".repeat(MAX_GARDEN_FILE_BYTES + 1));
    write("src/full.ts", "x".repeat(MAX_GARDEN_FILE_BYTES));
    fs.symlinkSync(path.join(outside, "secret.ts"), path.join(dir, "src/link.ts"));
    fs.symlinkSync(outside, path.join(dir, "src/folder"));
    fs.symlinkSync(outside, path.join(dir, "scripts"));
    const skipped: string[] = [];
    const files = collectSourceFiles(dir, ["src", "scripts", "scripts/deeper", "nowhere"], undefined, { onSkip: (rel, reason) => skipped.push(`${rel}: ${reason}`) });
    expect(files.map((f) => f.rel)).toEqual(["src/full.ts", "src/ok.ts"]);
    expect(skipped.sort()).toEqual(["scripts/deeper: symlink", "scripts: symlink", "src/big.ts: too_large", "src/folder: symlink", "src/link.ts: symlink"]);
  });
});

// --- Rules ------------------------------------------------------------------------------------------------------------

const rule = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ version: 1, id: "no-console", status: "active", severity: "medium", message: "console output", fix: "Use the logger.", paths: ["src/**/*.ts"], match: { regex: String.raw`\bconsole\.log\(`, in: "code" }, ...over });
const ruleFile = (over: Record<string, unknown> = {}, name = String(over.id ?? "no-console")) => write(`.sdd/garden-rules/${name}.yaml`, Bun.YAML.stringify(rule(over), null, 2));
const noAst = { allowed: false, contained: false };
const hitsOf = (files: Record<string, string>, ids?: string[]) => {
  const run = runGardenRules(dir, activeGardenRules(dir).filter((r) => !ids || ids.includes(r.id)), Object.entries(files).map(([rel, content]) => ({ rel, content })), noAst);
  return run.hits.map((h) => `${h.ruleId} ${h.rel}:${h.line}${h.count > 1 ? ` x${h.count}` : ""}`);
};

describe("Rules", () => {
  test("code is looked at without comments and texts, and comments alone", () => {
    const code = [
      "// Left out: any. And as any word",
      'const text = ": any as any @ts-ignore TODO";',
      "const re = /: any/; /* as any */",
      "const t = `: any ${(x as any).y} : any`;",
      "return /[\"']: any/.test(x);",
      "  // TODO: later",
      "  // see the TODO above, and @ts-ignore is a word here",
      "  // @ts-ignore",
      "/* eslint-disable no-console */",
    ].join("\n");
    expect(hitsOf({ "src/a.ts": code })).toEqual(["todo-marker src/a.ts:6", "unchecked-any src/a.ts:4", "type-or-lint-suppression src/a.ts:8 x2"]);
    const { code: lines, comments, raw } = viewsOf({ rel: "src/a.ts", content: code });
    expect([lines.length, comments.length]).toEqual([raw.length, raw.length]);
  });

  test("its own sources do not break its own rules", () => {
    const files = ["garden.ts", "garden-rules.ts", "garden-proposals.ts", "operations.ts", "dead-exports.ts"].map((name) => [`src/factory/${name}`, fs.readFileSync(path.join(REPO_ROOT, "src/factory", name), "utf8")]);
    expect(hitsOf(Object.fromEntries(files))).toEqual([]);
  });

  test("other languages have comments and texts of their own", () => {
    expect(hitsOf({
      "src/a.py": "# TODO: x\ns = '# TODO: no'\ntry:\n  x()\nexcept:\n  pass\n",
      "src/b.sql": "-- TODO: x\nselect '-- TODO: no';\n",
      "src/c.go": "s := `// TODO: no`\n// TODO: x\n",
      "src/d.rs": "fn f<'a>(x: &'a str) { let c = '\"'; }\n// TODO: x\nlet s = \"// TODO: no\";\n",
    })).toEqual(["todo-marker src/a.py:1", "todo-marker src/b.sql:1", "todo-marker src/c.go:2", "todo-marker src/d.rs:2", "no-bare-except src/a.py:5"]);
  });

  test("the newer ones: an error that is dropped without a word, and debugger", () => {
    expect(hitsOf({ "lib/a.ts": "try { a(); } catch {}\ntry { a(); } catch (e) { }\ntry { a(); } catch { /* it is gone already */ }\ntry { a(); } catch (e) { log(e); }\n  debugger;\nconst debuggerName = 1;\n" })).toEqual(["no-empty-catch lib/a.ts:1 x2", "no-debugger lib/a.ts:5"]);
  });

  test("a rule of the project runs where it says, and replaces a built-in one with the same id", () => {
    ruleFile({ exclude: ["src/cli/**"] });
    ruleFile({ id: "todo-marker", severity: "high", match: { regex: "HACK", in: "comments" } });
    expect(hitsOf({ "src/a.ts": "console.log(1); // console.log(\n// HACK\n// TODO: x\nconst s = 'console.log(';\n", "src/cli/b.ts": "console.log(1);", "lib/c.ts": "console.log(1);" })).toEqual(["todo-marker src/a.ts:2", "no-console src/a.ts:1"]);
    expect(activeGardenRules(dir).filter((r) => r.id === "todo-marker")).toMatchObject([{ source: "project", severity: "high" }]);
  });

  test.each<[string, Record<string, unknown>, string]>([
    ["a draft", { status: "draft" }, "draft"],
    ["another status", { status: "on" }, "status must be 'active'"],
    ["an unknown key", { evidence: {} }, "unknown key 'evidence'"],
    ["an unknown key in match", { match: { regex: "a", in: "code", flags: "g" } }, "unknown key 'match.flags'"],
    ["another version", { version: 2 }, "version must be 1"],
    ["an id that is not the file", { id: "other" }, "must be the name of the file"],
    ["an id with a path", { id: "../x" }, "small letters"],
    ["both kinds of match", { match: { regex: "a", in: "code", ast_grep: { language: "typescript", pattern: "a" } } }, "exactly one"],
    ["no match", { match: {} }, "exactly one"],
    ["nowhere to look", { match: { regex: "a" } }, "match.in must be one of"],
    ["a path out of the project", { paths: ["../**"] }, "no pattern for files below the root"],
    ["an absolute path", { paths: ["/etc/*"] }, "no pattern for files below the root"],
    ["no paths", { paths: [] }, "paths must be a list"],
    ["an unknown language", { match: { ast_grep: { language: "cobol", pattern: "a" } } }, "language must be one of"],
    ["no valid expression", { match: { regex: "(", in: "code" } }, "no valid regular expression"],
    ["a repeat in a repeat", { match: { regex: "(a+)+$", in: "code" } }, "inside of a repeat"],
  ])("%s is refused", (_name, over, why) => {
    expect(() => validateGardenRule(rule(over), "no-console")).toThrow(why);
  });

  test("a wrong rule stops the sweep, and nothing is read through a symlink", () => {
    starter();
    ruleFile({ status: "draft" });
    expect(() => sweep()).toThrow("it is a draft");
    fs.rmSync(path.join(dir, ".sdd/garden-rules"), { recursive: true });
    const outside = path.join(sandbox, "outside");
    write("no-console.yaml", Bun.YAML.stringify(rule()), outside);
    fs.mkdirSync(path.join(dir, ".sdd/garden-rules"));
    fs.symlinkSync(path.join(outside, "no-console.yaml"), path.join(dir, ".sdd/garden-rules/no-console.yaml"));
    expect(() => loadProjectGardenRules(dir)).toThrow("a symlink is not read");
    fs.rmSync(path.join(dir, ".sdd/garden-rules"), { recursive: true });
    fs.symlinkSync(outside, path.join(dir, ".sdd/garden-rules"));
    expect(() => loadProjectGardenRules(dir)).toThrow("behind a symlink");
    fs.rmSync(path.join(dir, ".sdd/garden-rules"));
    write(".sdd/garden-rules/no-console.yaml", `${Bun.YAML.stringify(rule())}\n#${"x".repeat(20_000)}`);
    expect(() => loadProjectGardenRules(dir)).toThrow("bytes");
    write(".sdd/garden-rules/no-console.yaml", "a: [");
    expect(() => loadProjectGardenRules(dir)).toThrow("no valid YAML");
    write(".sdd/garden-rules/no-console.yaml", Bun.YAML.stringify(rule()));
    write(".sdd/garden-rules/notes.txt", "x");
    expect(() => loadProjectGardenRules(dir)).toThrow("nothing else belongs there");
  });
});

describe("A regular expression that could take for ever", () => {
  test.each(["(a+)+$", "(a*)*b", "(?:a|aa)+$", "(a|b)*c", "(\\w+\\s?)*$", "([a-z]+)*=", "((a?)b?){2,}", "(.*a){12}", "(x+x+)+y", "(a)\\1", "(?<n>a)\\k<n>", "a".repeat(257), "a*", "x|", "a{5000}", `${"a?".repeat(40)}${"a".repeat(40)}`, `${"(a|a)".repeat(40)}b`, ".*a.*b.*c.*d.*e.*f", "(?i)a"])("%s is refused", (pattern) => {
    expect(inspectRegex(pattern)).toMatchObject({ ok: false, error: expect.any(String) });
  });

  test.each(["\\bconsole\\.log\\(", ":\\s*any\\b", "^\\s*import .* from", "(?:foo|bar)\\s*\\(", "[(a+)+]x", "\\(a+\\)", "a{2,4}b", "(?:\\.only)?\\(", "\\p{Lu}x", "(?<!\\.)fetch\\(", "(ab){3}"])("%s is fine", (pattern) => {
    expect(inspectRegex(pattern)).toMatchObject({ ok: true });
  });

  test("what is allowed ends in time on the worst line that it gets to see", () => {
    for (const [pattern, line] of [["a.*a.*b", "a"], ["\\s+\\s+x", " "], [".*=.*;", "="], ["(?:a?)(?:a?)(?:a?)(?:a?)aaaab", "a"]] as const) {
      const inspected = inspectRegex(pattern);
      if (!inspected.ok) throw new Error(`${pattern}: ${inspected.error}`);
      const started = performance.now();
      new RegExp(pattern).test(line.repeat(inspected.maxLineChars));
      expect(performance.now() - started).toBeLessThan(3_000);
    }
  });

  test("a rule whose time is up, or that did not see whole lines, is not clean", () => {
    ruleFile({ match: { regex: "x.*y", in: "raw" } });
    const rules = activeGardenRules(dir).filter((r) => r.id === "no-console");
    let time = 0;
    const late = runGardenRules(dir, rules, [{ rel: "src/a.ts", content: "1\n2\n3\n" }, { rel: "src/b.ts", content: "xy" }], noAst, () => (time += 1_500));
    expect(late).toEqual({ hits: [], skippedRules: [{ ruleId: "no-console", reason: expect.stringContaining("took more than") }] });
    expect(runGardenRules(dir, rules, [{ rel: "src/a.ts", content: `${" ".repeat(5_000)}xy` }], noAst)).toEqual({ hits: [], skippedRules: [{ ruleId: "no-console", reason: expect.stringContaining("1 long line") }] });
  });
});

// --- ast-grep ---------------------------------------------------------------------------------------------------------

describe("ast-grep", () => {
  const astRule = () => ruleFile({ match: { ast_grep: { language: "typescript", pattern: "console.log($A)" } } });
  const skippedIn = (options?: Parameters<typeof runCodeGardenSweep>[2]) => sweep(options).skippedRules;
  /** Writes down how it was called, and finds something on the second line of the first file. */
  const install = (folder: string, name = "ast-grep", answer = 'JSON.stringify(files.slice(0, 1).map((file) => ({ file, text: "SECRET", range: { start: { line: 1 } } })))') => {
    const file = path.join(folder, name);
    write(name, `#!${process.execPath}
import fs from "node:fs";
const files = process.argv.slice(2).filter((a) => !a.startsWith("--") && a !== "run");
fs.writeFileSync(${JSON.stringify(path.join(sandbox, "called.json"))}, JSON.stringify({ program: process.argv[1], args: process.argv.slice(2), cwd: process.cwd(), files: fs.readdirSync("."), env: Object.keys(process.env).sort() }));
process.stdout.write(${answer});
`, folder);
    fs.chmodSync(file, 0o755);
    return folder;
  };
  const called = () => (fs.existsSync(path.join(sandbox, "called.json")) ? (JSON.parse(fs.readFileSync(path.join(sandbox, "called.json"), "utf8")) as { args: string[]; cwd: string; files: string[]; env: string[] }) : null);

  test("runs only when it is asked for, and a rule that did not run is never clean", () => {
    starter();
    astRule();
    write("src/a.ts", "1;\nconsole.log(1);\n");
    const astGrepSearchPath = install(path.join(sandbox, "bin"));
    const report = sweep({ astGrepSearchPath });
    expect(report.skippedRules).toEqual([{ ruleId: "no-console", reason: expect.stringContaining("only with --ast-grep") }]);
    expect(formatGardenReport(report)).toContain("[RULE SKIPPED] no-console");
    expect(formatGardenReport({ ...report, findings: [] })).not.toContain("Clean!");
    expect(called()).toBeNull();

    const ran = sweep({ astGrepSearchPath, allowAstGrep: true });
    expect(ran.skippedRules).toEqual([]);
    expect(ran.findings).toContainEqual(expect.objectContaining({ category: "garden_rule", ruleId: "no-console", target: "src/a.ts", line: 2 }));
    expect(JSON.stringify(ran)).not.toContain("SECRET");
    const call = called()!;
    expect(call.args).toEqual(["run", "--pattern=console.log($A)", "--lang=typescript", "--json=compact", path.join(dir, "src/a.ts")]);
    expect(call.files).toEqual([]); // An empty folder, where no sgconfig.yml is
    expect(call.cwd.startsWith(dir)).toBe(false);
    expect(fs.existsSync(call.cwd)).toBe(false);
    expect(call.env.filter((name) => !name.startsWith("__"))).toEqual(["HOME", "LANG", "NO_COLOR", "PATH", "TMPDIR"]);
  });

  test("never where everything has to be in containers, whoever asks", async () => {
    starter();
    astRule();
    write("src/a.ts", "1;\n");
    const astGrepSearchPath = install(path.join(sandbox, "bin"));
    const contained = [{ ruleId: "no-console", reason: expect.stringContaining("containers only") }];
    expect(skippedIn({ astGrepSearchPath, allowAstGrep: true, contained: true })).toEqual(contained);
    expect(await inContainedRun(true, async () => skippedIn({ astGrepSearchPath, allowAstGrep: true }))).toEqual(contained);
    expect(called()).toBeNull();
  });

  test("never one that the project brings, never `sg`, and it says so when there is none", () => {
    starter();
    astRule();
    write("src/a.ts", "1;\n");
    fs.mkdirSync(path.join(dir, ".git"));
    const own = install(path.join(dir, "node_modules/.bin"));
    const inRepo = install(path.join(dir, "tools"));
    const elsewhere = install(path.join(sandbox, "other/node_modules/.bin"));
    const sg = install(path.join(sandbox, "sg"), "sg");
    const linked = path.join(sandbox, "linked");
    fs.mkdirSync(linked);
    fs.symlinkSync(path.join(inRepo, "ast-grep"), path.join(linked, "ast-grep"));
    const searchPath = ["", ".", "node_modules/.bin", own, inRepo, elsewhere, sg, linked].join(path.delimiter);
    expect(findAstGrep(dir, searchPath)).toBeNull();
    expect(findAstGrep(path.join(dir, "src"), searchPath)).toBeNull(); // A project inside of the repository
    expect(skippedIn({ astGrepSearchPath: searchPath, allowAstGrep: true })).toEqual([{ ruleId: "no-console", reason: expect.stringContaining("not installed") }]);
    const good = install(path.join(sandbox, "bin"));
    expect(findAstGrep(dir, `${searchPath}${path.delimiter}${good}`)).toBe(path.join(good, "ast-grep"));
  });

  test("an answer that makes no sense is no answer", () => {
    starter();
    astRule();
    write("src/a.ts", "1;\n");
    for (const answer of ['"oops"', '"{}"', 'JSON.stringify([{ file: "/etc/passwd", range: { start: { line: 1 } } }])', 'JSON.stringify([{ file: files[0] }])']) {
      expect([answer, skippedIn({ astGrepSearchPath: install(path.join(sandbox, "bin"), "ast-grep", answer), allowAstGrep: true }).length]).toEqual([answer, 1]);
    }
    expect(skippedIn({ astGrepSearchPath: install(path.join(sandbox, "bin"), "ast-grep", '"[]"'), allowAstGrep: true })).toEqual([]);
  });
});

// --- The sweep and its plan -------------------------------------------------------------------------------------------

describe("The sweep", () => {
  test("keeps its old way in, and advice leaves the score as it is", () => {
    expect(operations.runCodeGardenSweep).toBe(runCodeGardenSweep);
    expect(operations.formatGardenReport).toBe(formatGardenReport);
    starter();
    write("docs/SOLUTION-ARCHITECTURE.md", "x");
    const base = sweep().healthScore;
    ruleFile();
    write("src/a.ts", "export const unusedThing = 1;\nconsole.log(1);\ntry { x(); } catch {}\n");
    const report = sweep();
    expect(report.findings.map((f) => f.category)).toEqual(expect.arrayContaining(["dead_export", "garden_rule", "hygiene_slop"]));
    expect(report.healthScore).toBe(base);
    expect(formatGardenReport(report)).toContain("3 of them advice");
    write("src/b.ts", "export const x = 1 as any;\n");
    expect(sweep().healthScore).toBe(base - 8);
  });

  test("the plan has one task for each rule and file, the most urgent first, and never more than 20", () => {
    starter();
    for (let i = 0; i < 25; i++) write(`src/f${i}.ts`, `export const unused${i} = 1;\nexport const more${i} = 1;\n`);
    write("src/z.ts", "const a = 1 as any; const b = 2 as any;\n");
    const report = sweep({ emitPlan: true });
    expect(report.emittedPlanPath).toBe(".sdd/audit/garden-tasks.yaml");
    const plan = Bun.YAML.parse(read(report.emittedPlanPath!)) as { omitted: number; note: string; health_score: number; tasks: Array<Record<string, unknown>> };
    expect(plan.tasks).toHaveLength(20);
    expect(plan.omitted).toBe(report.findings.length - 20);
    expect(plan.note).toContain("A person has to approve before anything is deleted");
    expect(plan.health_score).toBe(report.healthScore);
    expect(plan.tasks.find((t) => t.target === "src/z.ts")).toMatchObject({ rule_id: "unchecked-any", allowed_paths: ["src/z.ts"], severity: "medium", undo_tier: "CLEANUP_UNDO", done_when: expect.stringContaining("unchecked-any"), command: expect.stringContaining("garden") });
    const dead = plan.tasks.filter((t) => t.rule_id === "dead-export");
    expect(new Set(dead.map((t) => t.target)).size).toBe(dead.length);
    expect(dead[0]).toMatchObject({ needs_approval: expect.stringContaining("A person has to confirm") });
    for (const task of plan.tasks) expect(Object.keys(task)).toEqual(expect.arrayContaining(["id", "title", "category", "severity", "undo_tier", "target", "description"]));
  });
});

// --- Proposals --------------------------------------------------------------------------------------------------------

describe("Rules that are proposed", () => {
  const TEXT = "S3cr3t-finding-text";
  const HASH = "0123456789abcdef";
  const finding = (over: Partial<SettledFindingInput> = {}): SettledFindingInput => ({ summary: TEXT, filePath: `src/${TEXT}.ts`, category: TEXT, rootCauseCategory: "assertion", preventableAt: "checker", rootCauseFingerprint: HASH, ...over });
  const found = (goalId: string, findings: SettledFindingInput[]) => {
    initGoalScaffold(dir, { id: goalId, title: goalId, goal: "G", outcomes: [{ id: "OUT-A", description: "d", verification_kind: "command" }] });
    const store = new GoalStore(dir, loadProject(dir).config.project.id, goalId);
    const at = new Date().toISOString();
    store.upsertRun({
      goalId, runId: `run-${goalId}`, specSha: "s", verificationPlanSha: "v", planRevision: 1, baseBranch: "main", baseSha: "0".repeat(40), candidateSha: null, candidateTreeSha: null, verifiedBaseSha: null, initiativeId: "i", worktreeDir: null, branchName: null,
      status: "EXECUTING", repairsUsed: 0, baseRefreshesUsed: 0, spentUsd: 0, limitUsd: null, problemCode: null, problemDetail: null, createdAt: at, updatedAt: at,
    });
    store.appendProvisionalFindings(`run-${goalId}`, 1, "a", "i", findings);
    store.close();
  };

  test("only what came back in another run, with no word of a finding, and never as a rule", () => {
    starter();
    found("g1", [finding(), finding({ summary: `${TEXT} 2` }), finding({ rootCauseFingerprint: "f".repeat(16), summary: "once" })]);
    found("g2", [finding(), finding({ rootCauseFingerprint: "e".repeat(16), summary: "other" })]);
    const databases = filesIn(path.join(dir, ".sdd/.runtime")).filter((f) => f.endsWith(".sqlite")).map((f) => [f, fs.statSync(path.join(dir, ".sdd/.runtime", f)).mtimeMs]);
    const report = sweep({ proposeRules: true });
    const ruleId = `recurring-assertion-checker-${HASH}`;
    expect(report.ruleProposals).toEqual([{ ruleId, rootCauseCategory: "assertion", preventableAt: "checker", fingerprint: HASH, runs: 2, findings: 3, path: `${GARDEN_PROPOSALS_DIR}/${ruleId}.yaml`, written: true }]);
    expect(filesIn(path.join(dir, GARDEN_PROPOSALS_DIR))).toEqual([".gitignore", `${ruleId}.yaml`]);
    expect(read(`${GARDEN_PROPOSALS_DIR}/.gitignore`)).toContain("\n*\n");
    const draft = read(`${GARDEN_PROPOSALS_DIR}/${ruleId}.yaml`);
    expect(Bun.YAML.parse(draft)).toMatchObject({ version: 1, id: ruleId, status: "draft", match: {} });
    for (const text of [draft, JSON.stringify(report.ruleProposals), formatGardenReport(report)]) expect(text).not.toContain(TEXT);
    expect(databases.every(([f, at]) => fs.statSync(path.join(dir, ".sdd/.runtime", String(f))).mtimeMs === at)).toBe(true);
    expect(fs.existsSync(path.join(dir, "improvements"))).toBe(false);

    // It is not a rule, also not when somebody puts it there as it is
    expect(activeGardenRules(dir).some((r) => r.id === ruleId)).toBe(false);
    write(`.sdd/garden-rules/${ruleId}.yaml`, draft);
    expect(() => activeGardenRules(dir)).toThrow("it is a draft");
    // Completed by a person it is one
    write(`.sdd/garden-rules/${ruleId}.yaml`, draft.replace("status: draft", "status: active").replace("match: {}", "match: { regex: 'foo\\(', in: code }"));
    expect(activeGardenRules(dir).some((r) => r.id === ruleId)).toBe(true);

    // What somebody has begun to fill in stays
    write(`${GARDEN_PROPOSALS_DIR}/${ruleId}.yaml`, "mine");
    expect(sweep({ proposeRules: true }).ruleProposals).toMatchObject([{ written: false }]);
    expect(read(`${GARDEN_PROPOSALS_DIR}/${ruleId}.yaml`)).toBe("mine");
  });

  test("a finding with a word that is on no list is left out", () => {
    starter();
    const odd = finding({ rootCauseCategory: TEXT as "assertion" });
    const noHash = finding({ rootCauseFingerprint: TEXT, summary: "x" });
    for (const goalId of ["g1", "g2"]) found(goalId, [odd, noHash]);
    const made = sweep({ proposeRules: true }).ruleProposals!;
    expect(JSON.stringify(made)).not.toContain(TEXT);
    expect(made.every((p) => /^[0-9a-f]+$/.test(p.fingerprint))).toBe(true);
  });

  test("a rule that many files break needs one cleanup, and no second rule", () => {
    const hit = (ruleId: string, n: number) => Array.from({ length: n }, (_, i) => ({ ruleId, rel: `src/${i}.ts`, line: 1, count: 1 }));
    expect(suggestCleanups([...hit("a", 2), ...hit("b", 3), ...hit("c", 40)])).toMatchObject([{ ruleId: "c", files: 40, task: expect.stringContaining("at most 20 file(s)") }, { ruleId: "b", files: 3 }]);
  });

  test("an agent of the Factory gets none, and nothing is written", () => {
    starter();
    for (const goalId of ["g1", "g2"]) found(goalId, [finding()]);
    process.env.SDD_FACTORY_ROLE = "implementer";
    const files = filesIn(dir);
    expect(() => sweep({ proposeRules: true, emitPlan: true })).toThrow("Nothing was written");
    expect(filesIn(dir)).toEqual(files);
  });
});

// --- Writing ----------------------------------------------------------------------------------------------------------

describe("Writing a generated file", () => {
  const go = (relPath: string, over: Partial<Parameters<typeof writeConfinedFileAtomic>[0]> = {}) => writeConfinedFileAtomic({ rootDir: dir, relPath, content: "new", label: "--write", env: {}, ...over });

  test("makes the folders, replaces the file as a whole, and leaves nothing else", () => {
    expect(go("./docs/deep/board.md")).toBe("docs/deep/board.md");
    expect([read("docs/deep/board.md"), fs.statSync(path.join(dir, "docs/deep/board.md")).mode & 0o777]).toEqual(["new", 0o600]);
    go("docs/deep/board.md", { content: "newer" });
    expect([read("docs/deep/board.md"), filesIn(path.join(dir, "docs/deep"))]).toEqual(["newer", ["board.md"]]);
  });

  test.each([".git/config", ".GIT/hooks/pre-commit", "sub/.git/config", ".sdd/config.yaml", ".sdd/Context.yaml", ".sdd/goals/g/goal.yaml", ".sdd/garden-rules/x.yaml", "src/a.ts", "SRC/a.ts", "skills/a.md", "adapters/a", "schemas/a", "scripts/a.sh", "src"])("%s is protected", (rel) => {
    expect(() => go(rel)).toThrow("is protected");
    expect(filesIn(dir)).toEqual([]);
  });

  test.each(["../out.md", "/tmp/out.md", "a/../../out.md", "", "a\\b", "a\0b"])("%j is no path in the project", (rel) => {
    expect(() => go(rel)).toThrow();
    expect(filesIn(sandbox)).toEqual(["project"]);
  });

  test("never through a symlink, also one that leads nowhere", () => {
    const outside = path.join(sandbox, "outside");
    write("x.md", "theirs", outside);
    fs.symlinkSync(outside, path.join(dir, "docs"));
    fs.symlinkSync(path.join(outside, "x.md"), path.join(dir, "link.md"));
    fs.symlinkSync(path.join(outside, "missing.md"), path.join(dir, "dangling.md"));
    for (const rel of ["docs/board.md", "docs/a/b.md", "link.md", "dangling.md"]) expect(() => go(rel)).toThrow(/symlink/i);
    expect([filesIn(outside), fs.readFileSync(path.join(outside, "x.md"), "utf8")]).toEqual([["x.md"], "theirs"]);
  });

  test("with a marker only a file of its own is replaced, and a folder never", () => {
    write("notes.md", "mine");
    write("empty.md", "");
    fs.mkdirSync(path.join(dir, "folder"));
    for (const rel of ["notes.md", "empty.md", "folder"]) expect(() => go(rel, { ownMarker: "<!-- OURS" })).toThrow("left as it is");
    expect(read("notes.md")).toBe("mine");
    write("board.md", "<!-- OURS --> old");
    go("board.md", { ownMarker: "<!-- OURS" });
    expect(read("board.md")).toBe("new");
  });

  test("an agent is refused before a folder is made", () => {
    const env = { SDD_FACTORY_ROLE: "implementer" };
    expect(() => go("docs/board.md", { forbidAgent: true, env })).toThrow("implementer");
    expect(filesIn(dir)).toEqual([]);
    expect(go("docs/plan.yaml", { env })).toBe("docs/plan.yaml");
  });
});

// --- The command ------------------------------------------------------------------------------------------------------

describe("sdd factory garden", () => {
  const sdd = (args: string[], env: Record<string, string> = {}) => {
    const proc = runCommand([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "factory", "garden", ...args, "--root", dir], { cwd: dir, env: { ...process.env, HOME: path.join(sandbox, "home"), NO_COLOR: "1", ...env } });
    return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
  };

  test("its switches are on or off, and nothing else", () => {
    expect(readGardenSwitches({ "ast-grep": "false", json: true })).toEqual({ "ast-grep": false, "emit-plan": false, "propose-rules": false, json: true });
    expect(() => readGardenSwitches({ "ast-grep": "no" })).toThrow("Invalid --ast-grep");
    expect(findFlagProblems("factory", { "propose-rules": true, "ast-grep": true, "emit-plan": true, json: true })).toEqual([]);
  });

  test("prints JSON, respects a project that wants containers, and leaves proposals to a person", () => {
    starter();
    ruleFile({ match: { ast_grep: { language: "typescript", pattern: "a" } } });
    // P0 #1: CLI --isolation contained must disable host ast-grep even on a host-default project
    const cliContained = sdd(["--isolation", "contained", "--ast-grep", "--json"]);
    expect([cliContained.code, cliContained.err]).toEqual([0, ""]);
    expect(JSON.parse(cliContained.out)).toMatchObject({ skippedRules: [{ ruleId: "no-console", reason: expect.stringContaining("containers only") }] });

    const config = Bun.YAML.parse(read(".sdd/config.yaml")) as { factory?: Record<string, unknown> };
    write(".sdd/config.yaml", Bun.YAML.stringify({ ...config, factory: { ...config.factory, sandbox: { mode: "docker" } } }, null, 2));
    const { code, out, err } = sdd(["--ast-grep", "--json"]);
    expect([code, err]).toEqual([0, ""]);
    expect(JSON.parse(out)).toMatchObject({ healthScore: expect.any(Number), skippedRules: [{ ruleId: "no-console", reason: expect.stringContaining("containers only") }] });
    expect(sdd(["--propose-rules"], { SDD_FACTORY_ROLE: "implementer" })).toMatchObject({ code: 1, err: expect.stringContaining("Not available to you") });
    // P0 #2: Factory agent cannot invoke --emit-plan via CLI either
    expect(sdd(["--emit-plan"], { SDD_FACTORY_ROLE: "implementer" })).toMatchObject({ code: 1, err: expect.stringContaining("Not available to you") });
    expect(fs.existsSync(path.join(dir, ".sdd/audit/garden-tasks.yaml"))).toBe(false);
    expect(sdd([], { SDD_FACTORY_ROLE: "implementer" }).code).toBe(0);
  }, 60_000);

  test("refuses overwriting handwritten garden-tasks.yaml and proposals .gitignore without ownership markers", () => {
    starter();
    write("src/a.ts", "export const unused = 1;\n");
    write(".sdd/audit/garden-tasks.yaml", "handwritten: true\n");
    expect(() => sweep({ emitPlan: true })).toThrow("left as it is");
    expect(read(".sdd/audit/garden-tasks.yaml")).toBe("handwritten: true\n");

    fs.rmSync(path.join(dir, ".sdd/audit/garden-tasks.yaml"));
    const first = sweep({ emitPlan: true });
    expect(read(first.emittedPlanPath!)).toStartWith("# GENERATED BY sdd factory garden --emit-plan\n");
    // Re-emitting cleanly overwrites its own generated file
    expect(sweep({ emitPlan: true }).emittedPlanPath).toBe(".sdd/audit/garden-tasks.yaml");

    // Handwritten proposals .gitignore without our marker is also refused
    const goalFor = (goalId: string) => {
      initGoalScaffold(dir, { id: goalId, title: goalId, goal: "G", outcomes: [{ id: "OUT-A", description: "d", verification_kind: "command" }] });
      const store = new GoalStore(dir, loadProject(dir).config.project.id, goalId);
      const at = new Date().toISOString();
      store.upsertRun({
        goalId, runId: `run-${goalId}`, specSha: "s", verificationPlanSha: "v", planRevision: 1, baseBranch: "main", baseSha: "0".repeat(40), candidateSha: null, candidateTreeSha: null, verifiedBaseSha: null, initiativeId: "i", worktreeDir: null, branchName: null,
        status: "EXECUTING", repairsUsed: 0, baseRefreshesUsed: 0, spentUsd: 0, limitUsd: null, problemCode: null, problemDetail: null, createdAt: at, updatedAt: at,
      });
      store.appendProvisionalFindings(`run-${goalId}`, 1, "a", "i", [{ summary: "x", filePath: "src/x.ts", category: "assertion", rootCauseCategory: "assertion", preventableAt: "checker", rootCauseFingerprint: "0123456789abcdef" }]);
      store.close();
    };
    goalFor("g1");
    goalFor("g2");
    write(`${GARDEN_PROPOSALS_DIR}/.gitignore`, "handwritten-ignore\n");
    expect(() => sweep({ proposeRules: true })).toThrow("left as it is");
    expect(read(`${GARDEN_PROPOSALS_DIR}/.gitignore`)).toBe("handwritten-ignore\n");
  });
});
