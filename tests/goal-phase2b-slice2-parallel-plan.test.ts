import { describe, expect, test } from "bun:test";
import path from "node:path";
import { ALL_FLAGS, findFlagProblems, readGoalFlags } from "../src/cli-flags.ts";
import { isGroupParallelEligible, isParallelUnsafePattern, nextBatch, outputPathsMayOverlap, topologicalSortGroups } from "../src/goal/plan.ts";
import { validateGoalSpec } from "../src/goal/spec.ts";
import type { GoalGroupDependency, GoalGroupSpec } from "../src/goal/types.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";

const group = (id: string, over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({
  id, title: id, engine: "direct-fix", objective: `Build ${id}`, output_paths: [`src/${id}/**`], outcome_ids: ["OUT-1"], ...over,
});
const dep = (from: string, reason: GoalGroupDependency["reason"], ref: string): GoalGroupDependency => ({ from, reason, ref });
const ids = (groups: GoalGroupSpec[]) => groups.map((g) => g.id);
const batch = (groups: GoalGroupSpec[], done: string[] = [], max = 4, opts?: Parameters<typeof nextBatch>[3]) => ids(nextBatch(groups, new Set(done), max, opts));

describe("outputPathsMayOverlap", () => {
  const overlap = (a: string[], b: string[]) => {
    const result = outputPathsMayOverlap(a, b);
    expect(outputPathsMayOverlap(b, a)).toBe(result); // The order never matters
    return result;
  };

  test.each([
    ["a folder and a file in it", "src/a", "src/a/b.ts"],
    ["the same file", "src/a.ts", "src/a.ts"],
    ["a glob and a file in it", "src/**", "src/x.ts"],
    ["another case", "src/A.ts", "src/a.ts"],
    ["another case in a folder", "SRC/a", "src/a/b.ts"],
    ["NFC and NFD", "café/a.ts", "café/a.ts"],
    ["a wildcard within a name", "src/a*", "src/ab"],
    ["a one-character wildcard", "src/a?.ts", "src/ab.ts"],
    ["a folder and a glob of all in it", "src/a", "src/a/**"],
    ["a folder and a glob further down", "src", "src/a/*.ts"],
    ["globs that differ only after the wildcard", "src/*.ts", "src/*.sql"],
    ["other spellings of a path", "./src//a/", "src\\a"],
    ["a dot segment", "src/./a", "src/a"],
  ])("%s may overlap", (_name, a, b) => expect(overlap([a], [b])).toBe(true));

  test.each([
    ["names with the same start", "src/a", "src/ab"],
    ["files with the same start", "src/a.ts", "src/a.tsx"],
    ["globs in different folders", "src/a/**", "src/b/**"],
    ["a glob and a file elsewhere", "src/a/**", "src/ab.ts"],
    ["a wildcard within a name and another name", "src/a*", "src/b.ts"],
  ])("%s do not overlap", (_name, a, b) => expect(overlap([a], [b])).toBe(false));

  test.each([
    "", " ", ".", "./", "/", "/etc/x", "../x", "src/../x", "*.ts", "?.ts", "**", "**/*.ts", "./**", "src/{a,b}.ts", "src/[x].ts", "!x", "src/!x",
    ".sdd", ".sdd/foo", ".SDD/foo", ".sdd/", "app/.sdd/foo", ".s*", ".*",
    "package.json", "apps/web/Package.json", "packages/*/package.json", "bun.lock", "sub/yarn.lock", "Cargo.toml", "Cargo.lock", "go.mod", "go.sum", "Gemfile", "Pipfile",
    "pyproject.toml", "setup.py", "requirements.txt", "requirements-dev.txt", "requirements/base.txt", "requirements*.txt",
  ])("%p overlaps everything", (pattern) => {
    expect(isParallelUnsafePattern(pattern)).toBe(true);
    expect(overlap([pattern], ["docs/other.md"])).toBe(true);
  });

  test("ordinary paths are comparable", () => {
    for (const p of ["src/a", "src/**", "docs/requirements.md", "src/package.json.ts", ".github/workflows/ci.yml", ".github/*"]) expect(isParallelUnsafePattern(p)).toBe(false);
  });

  test("a list without entries may be anything, and one clash in a list is enough", () => {
    expect(overlap([], ["src/a"])).toBe(true);
    expect(overlap([], [])).toBe(true);
    expect(overlap(["src/a", "docs/x.md"], ["src/b", "docs/X.md"])).toBe(true);
    expect(overlap(["src/a", "docs/x.md"], ["src/b", "docs/y.md"])).toBe(false);
    expect(overlap(["src/a", "package.json"], ["src/b"])).toBe(true);
  });
});

describe("isGroupParallelEligible", () => {
  test("only a small fix that names comparable files and can be undone", () => {
    expect(isGroupParallelEligible(group("a"))).toBe(true);
    expect(isGroupParallelEligible(group("a", { undo_tier: "ONE_CLICK_UNDO" }))).toBe(true);
    for (const over of [{ engine: "sdd-full" }, { undo_tier: "NO_UNDO" }, { output_paths: undefined }, { output_paths: [] }, { output_paths: ["src/a", "bun.lock"] }, { id: "__repair_1__" }] as const) {
      expect(isGroupParallelEligible(group("a", over as Partial<GoalGroupSpec>))).toBe(false);
    }
  });
});

describe("nextBatch", () => {
  const abc = [group("a"), group("b"), group("c")];

  test("takes independent groups in the order of the plan, up to the limit", () => {
    expect(batch(abc)).toEqual(["a", "b", "c"]);
    expect(batch(abc, [], 2)).toEqual(["a", "b"]);
    expect(batch(abc, ["a", "b"], 2)).toEqual(["c"]);
    expect(batch(abc, ["b"], 2)).toEqual(["a", "c"]);
    expect(batch(abc, ["a", "b", "c"])).toEqual([]);
    expect(batch([])).toEqual([]);
  });

  test("a limit of 1, or one that is no limit, is serial", () => {
    for (const max of [1, 0, -1, 1.5, Number.NaN]) expect(batch(abc, [], max)).toEqual(["a"]);
    expect(batch(abc, [], 2.5)).toEqual(["a", "b"]);
  });

  test.each([
    ["sdd-full", { engine: "sdd-full" }],
    ["NO_UNDO", { undo_tier: "NO_UNDO" }],
    ["no output_paths", { output_paths: undefined }],
    ["a manifest", { output_paths: ["src/b/x.ts", "package.json"] }],
    ["a leading wildcard", { output_paths: ["**/*.ts"] }],
  ] as Array<[string, Partial<GoalGroupSpec>]>)("%s is built alone, and nothing passes it", (_name, over) => {
    const groups = [group("a"), group("b", over), group("c"), group("d")];
    expect(batch(groups)).toEqual(["a"]);
    expect(batch(groups, ["a"])).toEqual(["b"]);
    expect(batch(groups, ["a", "b"])).toEqual(["c", "d"]);
  });

  test("a repair is built alone", () => {
    expect(batch(abc, [], 4, { repairGroupIds: new Set(["a"]) })).toEqual(["a"]);
    expect(batch(abc, [], 4, { repairGroupIds: new Set(["b"]) })).toEqual(["a"]);
    expect(batch([group("__repair_1__", { output_paths: ["src/r"] }), ...abc])).toEqual(["__repair_1__"]);
  });

  test("files that two groups write are written one after another, also when the groups are not neighbours", () => {
    expect(batch([group("a"), group("b", { output_paths: ["src/A/x.ts"] })])).toEqual(["a"]);
    expect(batch([group("a"), group("b"), group("c", { output_paths: ["src/a/x.ts"] })])).toEqual(["a", "b"]);
  });

  test.each(["artifact", "mutex", "approval"] as const)("a dependency for '%s' ends the batch until it is integrated", (reason) => {
    const groups = [group("a"), group("b", { depends_on: [dep("a", reason, "src/a/x.ts")] }), group("c")];
    expect(batch(groups)).toEqual(["a"]);
    expect(batch(groups, ["a"])).toEqual(["b", "c"]);
  });

  test("an indirect dependency ends the batch too", () => {
    const groups = topologicalSortGroups([group("c", { depends_on: [dep("b", "mutex", "db")] }), group("a"), group("b", { depends_on: [dep("a", "approval", "ok")] })]);
    expect(ids(groups)).toEqual(["a", "b", "c"]);
    expect(batch(groups)).toEqual(["a"]);
    expect(batch(groups, ["a"])).toEqual(["b"]);
  });

  describe("what one group reads and another writes", () => {
    const run = (z: Partial<GoalGroupSpec>, ref: string, writes: string) => {
      const reader = group("b", { depends_on: [dep("z", "artifact", ref)] });
      const writer = group("a", { output_paths: [writes] });
      const results = [[writer, reader], [reader, writer]].map((pair) => batch([group("z", z), ...pair], ["z"]).length);
      expect(results[0]).toBe(results[1]); // Whichever of them comes first
      return results[0];
    };

    test("a file", () => {
      expect(run({ output_paths: ["src/schema.ts"] }, "src/schema.ts", "src/schema.ts")).toBe(1);
      expect(run({ output_paths: ["src/schema.ts"] }, "src/schema.ts", "src/other.ts")).toBe(2);
      expect(run({ engine: "sdd-full", output_paths: undefined }, "src/schema.ts", "src/schema.ts")).toBe(1);
      expect(run({ engine: "sdd-full", output_paths: undefined }, "src/schema.ts", "src/other.ts")).toBe(2);
      // Only the file is read, not all its group made
      expect(run({ output_paths: ["src/z/**"] }, "src/z/schema.ts", "src/z/other.ts")).toBe(2);
      expect(run({ output_paths: ["src/z/**"] }, "src/z", "src/z/other.ts")).toBe(1);
    });

    test("a name stands for all its group made", () => {
      expect(run({ output_paths: ["src/schema.ts"] }, "schema", "src/schema.ts")).toBe(1);
      expect(run({ output_paths: ["src/schema.ts"] }, "schema", "src/other.ts")).toBe(2);
      // It is a folder when there is one with that name
      expect(run({ output_paths: ["src/schema.ts"] }, "contracts", "contracts/x.yaml")).toBe(1);
      // A dot does not make it a path
      expect(run({ output_paths: ["src/schema.ts"] }, "schema-v1.2", "src/schema.ts")).toBe(1);
      expect(run({ output_paths: ["src/schema.ts"] }, "the API, v1.2", "src/schema.ts")).toBe(1);
    });

    test("a name of a group without output_paths can be anything", () => {
      expect(run({ engine: "sdd-full", output_paths: undefined }, "schema", "docs/x.md")).toBe(1);
    });

    test("allGroups has the groups that are not in the list", () => {
      const pair = [group("a", { output_paths: ["src/schema.ts"] }), group("b", { depends_on: [dep("z", "artifact", "schema")] })];
      const z = group("z", { output_paths: ["src/schema.ts"] });
      expect(batch(pair, ["z"])).toEqual(["a"]);
      expect(batch(pair, ["z"], 4, { allGroups: [z, ...pair] })).toEqual(["a"]);
      expect(batch(pair, ["z"], 4, { allGroups: [{ ...z, output_paths: ["src/z.ts"] }, ...pair] })).toEqual(["a", "b"]);
    });
  });
});

describe("policy.max_parallel_groups", () => {
  const spec = (policy?: Record<string, unknown>) =>
    validateGoalSpec({ id: "g", title: "G", goal: "Do it", expected_outcomes: [{ id: "OUT-1", description: "Done", verification_kind: "command" }], ...(policy ? { policy } : {}) });

  test("takes whole numbers from 1 to 32, and may be left out", () => {
    for (const n of [1, 2, 32]) expect(spec({ max_parallel_groups: n }).policy?.max_parallel_groups).toBe(n);
    expect(spec().policy).toBeUndefined();
    expect(spec({ max_task_repairs: 1 }).policy?.max_parallel_groups).toBeUndefined();
  });

  test.each([0, -1, 1.5, 33, "2", true, null, Number.NaN, Number.POSITIVE_INFINITY, [2]].map((v) => [v]))("refuses %p", (value) => {
    expect(() => spec({ max_parallel_groups: value })).toThrow("policy.max_parallel_groups must be a whole number from 1 to 32");
  });
});

describe("--max-parallel", () => {
  test("is read as a number", () => {
    expect(ALL_FLAGS.has("max-parallel")).toBe(true);
    for (const n of [1, 3, 32]) {
      expect(findFlagProblems("goal", { "max-parallel": String(n) })).toEqual([]);
      expect(readGoalFlags({ "max-parallel": String(n) }).maxParallelGroups).toBe(n);
    }
    expect(readGoalFlags({}).maxParallelGroups).toBeUndefined();
  });

  test.each(["0", "-1", "-2", "abc", "1.5", "true", "33", "99", "100", "03", "1e1", ""])("refuses %p", (raw) => {
    expect(findFlagProblems("goal", { "max-parallel": raw })).toEqual([`Invalid --max-parallel '${raw}'. Expected: a whole number from 1 to 32.`]);
    expect(() => readGoalFlags({ "max-parallel": raw })).toThrow("Invalid --max-parallel");
  });

  test("needs a value, and belongs to 'goal'", () => {
    expect(findFlagProblems("goal", { "max-parallel": true })).toEqual(["Option '--max-parallel' needs a value."]);
    expect(findFlagProblems("fix", { "max-parallel": "2" })[0]).toContain("Unknown option '--max-parallel'");
  });

  test("the CLI refuses a wrong value before it does anything, and takes a right one", () => {
    const run = (value: string) => {
      const res = Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "goal", "run", "--id", "no-such-goal", "--max-parallel", value], { stdout: "pipe", stderr: "pipe" });
      expect(res.exitCode).toBe(1);
      return res.stderr.toString();
    };
    for (const value of ["0", "-2", "abc", "true", "100"]) expect(run(value)).toContain("--max-parallel");
    const accepted = run("3");
    expect(accepted).not.toContain("--max-parallel");
    expect(accepted).toContain("no-such-goal");
  });
});
