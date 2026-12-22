import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { estimateRemainingRunCost } from "../src/cost-tracker.ts";
import { type RunFactoryOptions, runFactory } from "../src/factory/orchestrator.ts";
import { approveGate } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import { finishFix } from "../src/fix-finish.ts";
import { listOpenFixes, startFix } from "../src/fix.ts";
import { initInitiative, loadProject, resolveContextRelPath } from "../src/loader.ts";
import { onboardProject } from "../src/onboard.ts";
import { validateProjectSchemas } from "../src/typed-validator.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const write = (dir: string, rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
};
const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), "utf8");
function git(dir: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString();
}

const TOTAL = `// TODO: support other currencies
export const total = (prices: number[]) => Math.floor(prices.reduce((sum, p) => sum + p * 100, 0)) / 100;
`;
const TEST_FILE = `import { expect, test } from "bun:test";
import { total } from "../src/total.ts";
test("adds", () => expect(total([1, 2])).toBe(3));
`;

/** An ordinary repository on `trunk` (there is no `main`), onboarded and committed. */
function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-fix-"));
  tempDirs.push(dir);
  write(dir, "src/total.ts", TOTAL);
  write(dir, "tests/total.test.ts", TEST_FILE);
  write(dir, "package.json", JSON.stringify({ name: "shop", scripts: { test: "bun test" } }));
  write(dir, "bun.lock", "");
  git(dir, "init", "-q", "-b", "trunk");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  onboardProject(REPO_ROOT, { target: dir, packs: [], factory: { driver: "claude-cli", reviewer_driver: "claude-cli" } });
  // As in projects whose settings still name a branch that does not exist
  write(dir, ".sdd/config.yaml", read(dir, ".sdd/config.yaml").replace('base_branch: "trunk"', 'base_branch: "main"'));
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "sdd");
  return dir;
}

const goodFix = (cwd: string) => {
  write(cwd, "src/total.ts", read(cwd, "src/total.ts").replace("Math.floor", "Math.round"));
  write(cwd, "tests/total.test.ts", `${read(cwd, "tests/total.test.ts")}test("rounds", () => expect(total([1.005, 1.005])).toBe(2.01));\n`);
};

/** Runs the Factory on a fix with `implement` standing in for the implementer. Reviewers pass unless told otherwise. */
async function run(
  dir: string,
  id: string,
  implement: (cwd: string, brief: WorkerBrief) => void,
  options: Partial<RunFactoryOptions> & { review?: (brief: WorkerBrief) => Partial<WorkerResult> } = {},
) {
  const { review, ...runOptions } = options;
  const briefs: WorkerBrief[] = [];
  const result = await runFactory({
    rootDir: dir,
    initiativeId: id,
    driverId: "mock",
    autonomyRung: "draft",
    enforceDiffScope: true,
    runTestGate: true,
    ...runOptions,
    mockHandler: async (brief) => {
      briefs.push(brief);
      // A real agent stops when a file it is told to read is missing
      expect(brief.pointers.filter((p) => !fs.existsSync(path.join(brief.cwd, p)))).toEqual([]);
      if (brief.role === "implementer") implement(brief.cwd, brief);
      return { ok: true, summary: `${brief.role} done`, durationMs: 1, ...(brief.role.startsWith("reviewer") ? review?.(brief) : {}) };
    },
  });
  return { result, briefs };
}

describe("A small fix through the Factory", () => {
  test("takes four agent calls, starts from the repository's own branch and merges only the change and its record", async () => {
    const dir = makeRepo();
    const { id, title } = startFix(dir, { what: "DATA-42: Totals drop half a cent\n\nSeen in invoice 7.", files: ["src/total.ts"] });
    expect({ id, title }).toEqual({ id: "data-42", title: "DATA-42: Totals drop half a cent" });
    expect(validateProjectSchemas(dir, { schemasDir: path.join(REPO_ROOT, "schemas") }).ok).toBe(true);
    const estimate = estimateRemainingRunCost(loadProject(dir, { initiativeId: id }), "claude-cli");
    expect(estimate.steps.map((s) => s.role)).toEqual(["implementer", "reviewer_standards", "reviewer_spec", "verifier"]);
    // A live run of a fix this size cost $0.47; people decide on this number
    expect(estimate.estimatedCostUsd).toBeGreaterThan(0.35);
    expect(estimate.estimatedCostUsd).toBeLessThan(0.7);

    write(dir, "notes.txt", "mine\n");
    const { result, briefs } = await run(dir, id, goodFix);
    expect(result).toMatchObject({ status: "PAUSED_AT_GATE", pausedGate: { gateId: "gate_6_promote" } });
    expect(briefs.map((b) => b.role).sort()).toEqual(["implementer", "reviewer_spec", "reviewer_standards", "verifier"]);
    expect(result.timeline.some((t) => t.action.startsWith("TEST_RUNNER_GATE") && t.verdict === "PASS")).toBe(true);

    // The implementer works from the person's own words, the reviewers from the change itself
    const [implementer] = briefs;
    const told = implementer.inlineContext![0].content;
    for (const part of ["Totals drop half a cent", "Seen in invoice 7.", "Start looking in: `src/total.ts`"]) expect(told).toContain(part);
    expect(implementer.pointers).toEqual([".sdd/initiatives/data-42/context.yaml"]);
    for (const reviewer of briefs.filter((b) => b.role.startsWith("reviewer"))) {
      expect(reviewer.inlineContext![0].content).toContain("+export const total = (prices: number[]) => Math.round");
    }

    const merged = await runFactoryAfterApproval(dir, id);
    expect(merged).toMatchObject({ status: "DONE", pullRequest: { base_branch: "trunk", status: "merged" } });
    expect(read(dir, "src/total.ts")).toContain("Math.round");
    // Nothing is left for the person to clean up or commit
    expect(git(dir, "status", "--porcelain")).toBe("?? notes.txt\n");
    const mergedFiles = git(dir, "diff", "--name-only", "HEAD~1^1", "HEAD~1").trim().split("\n");
    expect(mergedFiles).toEqual([
      ".sdd/audit/data-42.tsv",
      ".sdd/initiatives/data-42/context.yaml",
      ".sdd/initiatives/data-42/spec.md",
      "src/total.ts",
      "tests/total.test.ts",
    ]);
    expect(loadProject(dir, { initiativeId: id }).context).toMatchObject({
      stage: { current: "done", status: "completed" },
      tasks: [{ status: "done", output_paths: ["src/total.ts", "tests/total.test.ts"] }],
    });
    expect(listOpenFixes(dir)).toEqual([]);
  }, 30_000);

  test("without a VCS provider, the implementer gets the record as text instead of a file it does not have", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const { briefs } = await run(dir, id, goodFix, { vcsProvider: "disabled" });
    expect(briefs[0].pointers).toEqual([]);
    expect(briefs[0].inlineContext?.map((c) => c.label)).toEqual(["Task Spec Slice (T-01)", `.sdd/initiatives/${id}/context.yaml`]);
  }, 30_000);

  test("a fix that grew too large waits for a person even on full autopilot", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const big = (cwd: string) => {
      goodFix(cwd);
      for (let i = 0; i < 10; i++) write(cwd, `src/extra-${i}.ts`, "export {};\n");
    };
    const { result } = await run(dir, id, big, { autonomyRung: "full-autopilot" });
    expect(result.status).toBe("PAUSED_AT_GATE");
    expect(result.pausedGate?.escalatedBy.join()).toContain("larger than a small fix: 12 file(s)");
    expect(read(dir, "src/total.ts")).toBe(TOTAL);
  }, 30_000);

  test("a review finding goes back to the implementer, and what it then changes is reviewed again", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    let reviews = 0;
    const { result, briefs } = await run(
      dir,
      id,
      (cwd, brief) => (brief.stage === "fix_cycle" ? write(cwd, "src/round.ts", "export {};\n") : goodFix(cwd)),
      {
        review: (brief) =>
          brief.role === "reviewer_spec" && ++reviews === 1
            ? { ok: false, issues: [{ id: "R-1", axis: "spec", severity: "blocking", description: "Refunds still wrong", evidence: "src/total.ts:2", status: "open" }] }
            : {},
      },
    );
    expect(result.status).toBe("PAUSED_AT_GATE");
    expect(briefs.filter((b) => b.role === "reviewer_spec")[1].inlineContext![0].content).toContain("src/round.ts");
    expect(loadProject(dir, { initiativeId: id }).context.tasks[0].output_paths).toEqual(["src/round.ts", "src/total.ts", "tests/total.test.ts"]);
  }, 30_000);

  test("an implementer that changes nothing stops the run before reviews are paid for, and it can be continued", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const first = await run(dir, id, () => {});
    expect(first.result).toMatchObject({ status: "BLOCKED" });
    expect(first.result.blockedReason).toContain("The implementer changed no files. It said: implementer done");
    expect(first.briefs).toHaveLength(1);
    expect((await run(dir, id, goodFix)).result.status).toBe("PAUSED_AT_GATE");
  }, 30_000);

  test("an old TODO in the file is not held against the fix, a new one is", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const sloppy = (cwd: string, brief: WorkerBrief) => {
      if (brief.stage === "fix_cycle") write(cwd, "src/total.ts", read(cwd, "src/total.ts").replace("// TODO: later\n", ""));
      else {
        goodFix(cwd);
        write(cwd, "src/total.ts", `// TODO: later\n${read(cwd, "src/total.ts")}`);
      }
    };
    const { result, briefs } = await run(dir, id, sloppy);
    expect(briefs.map((b) => b.stage)).toEqual(["implementation", "fix_cycle", "validation", "validation", "runtime_verify"]);
    expect(result.status).toBe("PAUSED_AT_GATE");
  }, 30_000);
});

async function runFactoryAfterApproval(dir: string, id: string) {
  approveGate(dir, "gate_6_promote", "Ann", undefined, id);
  return (await run(dir, id, () => {})).result;
}

describe("A small fix made in a session", () => {
  test("closes only when something changed and the tests pass, and records who did it", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    expect((await finishFix(dir, { actor: "Ann" })).problems).toEqual(["Nothing changed since this fix was opened."]);

    write(dir, "src/total.ts", "export const total = () => 0;\n");
    const broken = await finishFix(dir, { actor: "Ann" });
    expect(broken.ok).toBe(false);
    expect(broken.problems[0]).toContain("'bun run test' failed");
    expect(listOpenFixes(dir)).toHaveLength(1);

    git(dir, "checkout", "--", "src/total.ts");
    goodFix(dir);
    write(dir, "src/unrelated.ts", "export {};\n");
    const done = await finishFix(dir, { actor: "Ann", files: ["total.ts", "../tests/total.test.ts"] }, path.join(dir, "src"));
    expect(done).toMatchObject({ id, ok: true, files: ["src/total.ts", "tests/total.test.ts"] });
    const { context } = loadProject(dir, { initiativeId: id });
    expect(context.stage.current).toBe("done");
    expect(context.gates.gate_5_review.status).toBe("skipped");
    expect(read(dir, `.sdd/audit/${id}.tsv`)).toContain("\tAnn\tsdd fix --done\tPASS\t");
  });

  test("asks which fix is meant when several are open", async () => {
    const dir = makeRepo();
    startFix(dir, { what: "ABC-1: First" });
    startFix(dir, { what: "ABC-2: Second" });
    await expect(finishFix(dir, { actor: "Ann" })).rejects.toThrow(/Which fix.*\n.*abc-1: ABC-1: First\n.*abc-2/);
    await expect(finishFix(dir, { actor: "Ann", id: "ABC-3" })).rejects.toThrow("No open fix 'ABC-3'");
  });
});

describe("Ids of fixes and initiatives", () => {
  test("ticket keys work as typed and stay readable in titles", () => {
    const dir = makeRepo();
    const open = (what: string, id?: string) => startFix(dir, { what, id });
    expect(open("[SHOP-7] Wrong label")).toMatchObject({ id: "shop-7", title: "SHOP-7: Wrong label" });
    expect(open("Wrong label", "SHOP-8")).toMatchObject({ id: "shop-8", title: "SHOP-8: Wrong label" });
    expect(open("UTF-8 names break the export")).toMatchObject({ id: "fix-utf-8-names-break-the-export", title: "UTF-8 names break the export" });
    expect(open("Сума округлена неправильно").id).toBe("fix");
    expect(() => open("Again", "SHOP-8")).toThrow(/'SHOP-8' is already open/);
    expect(() => startFix(dir, { what: "x", files: ["../other/a.ts"] })).toThrow(/outside this project/);

    expect(initInitiative(dir, { id: "DATA-42", title: "Refunds" })).toMatchObject({ id: "data-42", contextPath: ".sdd/initiatives/data-42/context.yaml" });
    expect(loadProject(dir, { initiativeId: "DATA-42" }).context.initiative.title).toBe("DATA-42: Refunds");
    expect(() => resolveContextRelPath("../escape")).toThrow("Invalid initiative id");
  });
});

describe("Write guard", () => {
  const guard = (dir: string, file: string) => {
    const proc = Bun.spawnSync(["bash", ".claude/hooks/sdd-pre-tool-use.sh"], {
      cwd: dir,
      stdin: Buffer.from(JSON.stringify({ tool_name: "Edit", tool_input: { file_path: file, new_string: "x" } })),
      stderr: "pipe",
    });
    return { code: proc.exitCode, message: proc.stderr.toString() };
  };
  const setStatus = (dir: string, status: string) =>
    write(dir, ".sdd/context.yaml", read(dir, ".sdd/context.yaml").replace(/status: "?(not_started|in_progress)"?/, `status: ${status}`));

  test("leaves people alone until work starts, then points to the short path", () => {
    const dir = makeRepo();
    for (const file of ["src/total.ts", "tests/new.test.ts", "package.json"]) expect(guard(dir, file)).toEqual({ code: 0, message: "" });
    expect(guard(dir, ".env").code).toBe(2);

    setStatus(dir, "in_progress");
    const blocked = guard(dir, "src/total.ts");
    expect(blocked.code).toBe(2);
    expect(blocked.message).toContain("during pre-implementation stage discovery of initiative");
    expect(blocked.message).toContain('sdd fix "<what to fix>" --no-run');
    expect(guard(dir, "README.md").code).toBe(0);

    startFix(dir, { what: "Totals drop half a cent" });
    expect(guard(dir, "src/total.ts").code).toBe(0);
  });

  test("still holds a running task to its own files", () => {
    const dir = makeRepo();
    const project = loadProject(dir);
    project.context.stage = { current: "implementation", status: "in_progress" };
    for (const gate of ["gate_3_spec", "gate_4_plan"]) project.context.gates[gate].status = "approved";
    project.context.tasks = [{ id: "T-01", title: "a", slice_type: "vertical_slice", status: "ready", blocked_by: [], output_paths: ["src/total.ts"] }];
    write(dir, ".sdd/context.yaml", Bun.YAML.stringify(project.context, null, 2));
    expect(guard(dir, "src/total.ts").code).toBe(0);
    expect(guard(dir, "src/other.ts").message).toContain("outside active task output_paths");
  });
});

describe("sdd fix on the command line", () => {
  const sdd = (dir: string, ...args: string[]) => {
    const proc = Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), ...args], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
  };

  test("says what is missing before it opens a record or spends anything", () => {
    const dir = makeRepo();
    const refused = sdd(dir, "fix", "Wrong total", "--vcs", "disabled", "--yes");
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("Pass --vcs local-git");
    expect(sdd(dir, "fix", "Wrong total", "--base", "nope").out).toContain("No local branch 'nope'.");
    expect(sdd(dir, "fix", "Wrong total").out).toContain("Re-run with --yes"); // nobody there to confirm the cost
    expect(fs.existsSync(path.join(dir, ".sdd/initiatives/fix-wrong-total"))).toBe(false);

    expect(sdd(dir, "fix", "--no-run", "SHOP-9: Wrong total", "src/total.ts").out).toContain("Opened shop-9: SHOP-9: Wrong total");
    expect(sdd(dir, "fix", "--approve", "SHOP-9").out).toContain("'SHOP-9' is not ready to merge yet (implementation, in_progress)");
    expect(sdd(dir, "fix").out).toContain("- shop-9: SHOP-9: Wrong total (implementation, in_progress)");
    expect(sdd(dir, "fix", "--id", "SHOP-1").code).toBe(1);
    goodFix(dir);
    expect(sdd(dir, "fix", "--done")).toMatchObject({ code: 0, out: expect.stringContaining("Closed.") });
  }, 30_000);
});
