import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type HostCapacitySnapshot, ResourceGovernor } from "../src/factory/resource-governor.ts";
import { captureWorkspaceMutationSnapshot, detectUnauthorizedMutations } from "../src/factory/scope-guard.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { clearHeldUserFiles, holdBackUserFiles, quarantineAndResetCoordinatorWorktree } from "../src/factory/user-changes.ts";
import { readArchitectDrafts } from "../src/goal/architect.ts";
import { BranchHead, commitCheckpoint } from "../src/goal/branch-head.ts";
import { approveGoalGate, approveGoalPlan, OPEN_PR_GATE_ID, planGoalWithArchitect, runGoal, type RunGoalOptions } from "../src/goal/coordinator.ts";
import type { DeliveryCommandRunner } from "../src/goal/delivery.ts";
import { type Lane, leftoversAfterMerge, removeLane } from "../src/goal/lanes.ts";
import { saveExecutionPlan } from "../src/goal/plan.ts";
import { initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { GoalStore, pendingCombinationOf } from "../src/goal/store.ts";
import type { GoalExecutionPlan, GoalGroupSpec, GoalOutcomeIntent } from "../src/goal/types.ts";
import { verifyCandidateOutcomes } from "../src/goal/verification.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/**
 * What the sign-off of groups at the same time left to do, with the numbers of the findings. As in
 * goal-phase2b-slice2-wave210-e2e.test.ts, a goal makes `src/a.ts` return 20 and `src/b.ts` return 22, one group and one
 * outcome each.
 */

const GOAL = "g";
const CHECKER = "checkers/check.ts";
const WANTED = { a: 20, b: 22 };
type Part = keyof typeof WANTED;
const PARTS = Object.keys(WANTED) as Part[];
const CHECK = `import fs from "node:fs";
const which = process.argv[2];
const { value } = await import(\`../src/\${which}.ts\`);
const ok = value() === ${JSON.stringify(WANTED)}[which];
fs.writeFileSync("report.json", JSON.stringify({ executed: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0, executedIds: [which], failedIds: ok ? [] : [which], skippedIds: [] }));
process.exit(ok ? 0 : 1);
`;
const SLOW = 180_000;
const GIB = 1024 ** 3;
const HOST: HostCapacitySnapshot = {
  platform: "darwin", enforcementTier: "host-unrestricted", cpuCores: 8, loadAvg1m: 1, totalMemoryBytes: 64 * GIB, availableMemoryBytes: 48 * GIB,
  memoryPressure: "normal", freeDiskBytes: 200 * GIB, sampledAt: "2026-12-01T00:00:00.000Z",
};

let template: string;
let sandbox: string;
let dir: string;
let previousStateDir: string | undefined;

function git(args: string[], cwd = dir): string {
  const proc = runCommand(["git", "-c", "user.name=t", "-c", "user.email=t@local", ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}${proc.stdout.toString()}`);
  return proc.stdout.toString().trim();
}
const write = (rel: string, content: string, root = dir) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};
const read = (rel: string, root = dir) => fs.readFileSync(path.join(root, rel), "utf8");
const commitAll = (message: string, cwd = dir): string => {
  git(["add", "-A"], cwd);
  git(["commit", "-qm", message], cwd);
  return git(["rev-parse", "HEAD"], cwd);
};

beforeAll(() => {
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-2b-31-template-"));
  for (const part of [...PARTS, "c", "d"]) write(`src/${part}.ts`, "export const value = () => 0;\n");
  write(CHECKER, CHECK);
  tools({});
  git(["init", "-q", "-b", "main"]);
  // Or git packs the repository in the background while a test clones it
  for (const key of ["gc.auto", "maintenance.auto"]) git(["config", key, key === "gc.auto" ? "0" : "false"]);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b-31-")));
  dir = path.join(sandbox, "project");
  fs.cpSync(template, dir, { recursive: true });
  git(["config", "user.name", "Person"]);
  git(["config", "user.email", "person@local"]);
  previousStateDir = process.env.SDD_GLOBAL_STATE_DIR;
  process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
  events.length = 0;
});
afterEach(() => {
  if (previousStateDir === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

// --- A goal and its workers ---------------------------------------------------------------------------------------

/** The commands of the project. */
function tools(commands: { test_runner?: string; worktree_setup?: string }): void {
  const capabilities = Object.fromEntries(Object.entries(commands).map(([id, command]) => [id, { kind: "cli", command, stages: ["validation"] }]));
  write(".sdd/tools.yaml", Bun.YAML.stringify({ version: "0.1.0", capabilities }, null, 2));
}
const outcome = (part: Part): GoalOutcomeIntent => ({ id: `OUT-${part.toUpperCase()}`, description: `${part} is ${WANTED[part]}`, verification_kind: "test", min_tests_executed: 1 });
const group = (part: Part, over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({
  id: `grp-${part}`, title: `Part ${part}`, engine: "direct-fix", objective: `Make ${part} ${WANTED[part]}`, output_paths: [`src/${part}.ts`], outcome_ids: [`OUT-${part.toUpperCase()}`], ...over,
});
function writePlan(groups: GoalGroupSpec[], over: Partial<GoalExecutionPlan> = {}): void {
  const { verificationPlanSha } = saveVerificationPlan(
    dir, GOAL,
    PARTS.filter((p) => groups.some((g) => g.id === `grp-${p}`)).map((part) => ({
      outcome_id: outcome(part).id, verification_kind: "test", argv: [process.execPath, CHECKER, part], test_ids: [part], min_tests_executed: 1,
      reporter: { kind: "json-summary" as const, output_path: "report.json" }, pinned_checkers: pinCheckerBlobs(dir, [CHECKER]),
    })),
  );
  const { spec, specSha } = loadGoalBundle(dir, GOAL);
  saveExecutionPlan(dir, GOAL, { schema_version: 1, goal_id: GOAL, spec_sha: specSha, verification_plan_sha: verificationPlanSha, delivery_mode: "local_handoff", groups, ...over }, spec, specSha, verificationPlanSha);
}
/** A committed goal whose plan a person approved. */
async function plannedGoal(groups: GoalGroupSpec[] = [group("a"), group("b")], policy: Record<string, number> = {}, over: Partial<GoalExecutionPlan> = {}): Promise<void> {
  initGoalScaffold(dir, { id: GOAL, title: "Parts", goal: "Every part has its value", outcomes: PARTS.filter((p) => groups.some((g) => g.id === `grp-${p}`)).map(outcome) });
  const file = path.join(dir, ".sdd/goals", GOAL, "goal.yaml");
  const spec = Bun.YAML.parse(fs.readFileSync(file, "utf8")) as { policy?: object };
  fs.writeFileSync(file, Bun.YAML.stringify({ ...spec, policy: { ...spec.policy, ...policy } }, null, 2));
  writePlan(groups, over);
  commitAll("goal");
  if (over.delivery_mode === "mode_b_pr") {
    git(["clone", "-q", "--bare", dir, path.join(sandbox, "origin.git")], sandbox);
    git(["remote", "add", "origin", path.join(sandbox, "origin.git")]);
    git(["fetch", "-q", "origin"]);
  }
  expect((await run()).run.status).toBe("PLAN_GATE");
  await approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead" });
}

const noAgents = (): WorkerResult => {
  throw new Error("An agent was started");
};
const events: string[] = [];
const run = (over: Partial<RunGoalOptions> = {}) =>
  runGoal({
    rootDir: dir, goalId: GOAL, mockHandler: noAgents, maxParallelGroups: 2, onEvent: (msg) => events.push(msg),
    governor: new ResourceGovernor({ pollIntervalMs: 20, probeHost: () => HOST }), ...over,
  });

const pass: WorkerResult = { ok: true, summary: "PASS", durationMs: 1, issues: [] };
const partOf = (brief: WorkerBrief): Part => PARTS.find((p) => (brief.inlineContext ?? []).some((c) => c.label.endsWith(`Part ${p}`)))!;

type Step = (brief: WorkerBrief, part: Part) => WorkerResult | void | Promise<WorkerResult | void>;
/** Builders write what is wanted, reviewers agree. A step runs first, and can take over for one call. */
function workers(step: Step = () => {}) {
  const calls: Array<{ part: Part; brief: WorkerBrief }> = [];
  const handler = async (brief: WorkerBrief): Promise<WorkerResult> => {
    const part = partOf(brief);
    calls.push({ part, brief });
    const own = await step(brief, part);
    if (own) return own;
    if (brief.role === "implementer" && part) write(`src/${part}.ts`, `export const value = () => ${WANTED[part]};\n`, brief.cwd);
    return pass;
  };
  return { handler, calls };
}

function inStore<T>(work: (store: GoalStore) => T): T {
  const store = new GoalStore(dir, loadProject(dir).config.project.id, GOAL);
  try {
    return work(store);
  } finally {
    store.close();
  }
}
const saved = () => inStore((s) => s.getRun(GOAL)!);
const owed = () => pendingCombinationOf(saved());
const goalBranch = `goal/${GOAL}`;
const laneBranches = () => git(["for-each-ref", "--format=%(refname:short)", "refs/heads/goal-groups"]).split("\n").filter(Boolean);
const at = (file: string, ref = goalBranch) => git(["show", `${ref}:${file}`]);

// --- Groups that only work alone ----------------------------------------------------------------------------------

/** Both have to use the same unit. Each group on its own leaves one side as it was and passes. */
const UNITS_LIB = `import fs from "node:fs";
export const units = ["a", "b"].map((p) => /unit=(\\w+)/.exec(fs.readFileSync("src/" + p + ".ts", "utf8"))?.[1] ?? "none");
const differ = (x, y) => x !== "none" && y !== "none" && x !== y;
export const clash = differ(units[0], units[1]);
`;
/** A file with the name of the log and \`.off\` stands for an earlier version, which did not run these tests. */
const COMBO = `import fs from "node:fs";
import { clash, units } from "./units.ts";
const log = process.argv[2];
if (fs.existsSync(log + ".off")) process.exit(0);
fs.appendFileSync(log, units.join("-") + "\\n");
if (clash) { console.error("units differ: " + units.join(" and ")); process.exit(1); }
`;
const log = () => path.join(sandbox, "tests.log");
const testRuns = () => (fs.existsSync(log()) ? fs.readFileSync(log(), "utf8").trim().split("\n") : []);
const unitsProject = (commands: Parameters<typeof tools>[0] = {}) => {
  write("units.ts", UNITS_LIB);
  write("combo.ts", COMBO);
  tools({ test_runner: `${process.execPath} combo.ts ${log()}`, ...commands });
  commitAll("tests");
};
const inUnit = (part: Part, unit: string) => `// unit=${unit}\nexport const value = () => ${WANTED[part]};\n`;
const withUnits = (units: Partial<Record<Part, string>>) =>
  workers((brief, part) => {
    if (brief.role !== "implementer") return;
    write(`src/${part}.ts`, inUnit(part, units[part] ?? "cm"), brief.cwd);
    return pass;
  });

// --- A server for pull requests -----------------------------------------------------------------------------------

interface FakePr { number: number; state: "OPEN" | "MERGED" | "CLOSED"; headRefOid: string; baseRefName: string; url: string; mergeCommit: { oid: string } | null }

function github() {
  const prs: FakePr[] = [];
  const commands: string[][] = [];
  const answer = (value: unknown) => ({ exitCode: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
  const runCmd: DeliveryCommandRunner = (argv, options) => {
    if (argv[0] === "git") return runCommand(argv, options);
    commands.push(argv);
    const after = (flag: string) => argv[argv.indexOf(flag) + 1];
    if (argv[2] === "list") return answer(prs.filter((p) => p.baseRefName === after("--base")));
    if (argv[2] === "view") return answer(prs.find((p) => String(p.number) === argv[3]) ?? {});
    const number = 77 + prs.length;
    prs.push({ number, state: "OPEN", headRefOid: git(["rev-parse", `refs/heads/${after("--head")}`]), baseRefName: after("--base"), url: `https://github.com/acme/repo/pull/${number}`, mergeCommit: null });
    return answer(`${prs.at(-1)!.url}\n`);
  };
  return { runCmd, created: () => commands.filter((c) => c[2] === "create").length };
}

// ------------------------------------------------------------------------------------------------------------------

const hook = (name: string, script: string) => {
  write(`.git/hooks/${name}`, `#!/bin/sh\n${script}\n`);
  fs.chmodSync(path.join(dir, ".git/hooks", name), 0o755);
};
const NEW = "src/only-here.txt";
const BYTES = Buffer.from("not in\r\nany commit\n\0");

describe("#1: settings that are not as they were committed do not say that a project has no tests", () => {
  /** Both groups pass alone and do not fit together, which an earlier version did not look at. */
  const verifiedByEarlierVersion = async (over: Partial<GoalExecutionPlan>) => {
    unitsProject();
    await plannedGoal(undefined, { max_task_repairs: 0 }, over);
    const server = github();
    fs.writeFileSync(`${log()}.off`, "");
    expect((await run({ mockHandler: withUnits({ a: "cm", b: "inch" }).handler, deliveryRunCmd: server.runCmd })).run.status).toBe("VERIFIED");
    fs.rmSync(`${log()}.off`);
    oweTests();
    return { server, deliver: () => run({ deliveryRunCmd: server.runCmd }) };
  };
  /** Nobody has ever run the tests of the combination. */
  const oweTests = () => {
    inStore((s) => s.upsertRun({ ...s.getRun(GOAL)!, pendingCombinationJson: JSON.stringify({ ...owed()!, passedTreeSha: null }) }));
    const db = new Database(inStore((s) => s.dbPath));
    db.exec("DELETE FROM effects WHERE group_id = '__combined_tests__'");
    db.close();
  };
  /** Runs while git makes the checkout for the tests, after it has written `.sdd/`: that succeeds, and is not what was committed. */
  const whileCheckedOut = (script: string) => {
    write("spoil.sh", `case "$PWD" in *__combined_tests__*) ${script};; esac\ncat\n`, sandbox);
    git(["config", "filter.spoil.smudge", `sh '${path.join(sandbox, "spoil.sh")}'`]);
    write(".git/info/attributes", "src/d.ts filter=spoil\n");
  };
  const SPOILED: Record<string, [string, string]> = {
    "a truncated .sdd/tools.yaml": [": > .sdd/tools.yaml", ".sdd/tools.yaml"],
    "a folder in the place of .sdd/tools.yaml": ["rm -f .sdd/tools.yaml; mkdir .sdd/tools.yaml", ".sdd/tools.yaml"],
    "a symlink in the place of .sdd/tools.yaml": ["cp .sdd/tools.yaml ../same.yaml; ln -sf ../../same.yaml .sdd/tools.yaml", ".sdd/tools.yaml"],
    "a .sdd/tools.yaml that is no YAML": ["printf 'capabilities: [' > .sdd/tools.yaml", ".sdd/tools.yaml"],
    "another .sdd/tools.yaml without a test runner": ["printf 'capabilities: {}\\n' > .sdd/tools.yaml", ".sdd/tools.yaml"],
    "a truncated .sdd/config.yaml": [": > .sdd/config.yaml", ".sdd/config.yaml"],
  };
  test("no pull request, whatever is wrong with them: truncated, a folder, a symlink, no YAML, or other settings", async () => {
    const { server, deliver } = await verifiedByEarlierVersion({ delivery_mode: "mode_b_pr" });
    approveGoalGate({ rootDir: dir, goalId: GOAL, gateId: OPEN_PR_GATE_ID, actor: "lead", deliveryRunCmd: server.runCmd });
    for (const [name, [script, file]] of Object.entries(SPOILED)) {
      whileCheckedOut(script);
      const { run: stopped } = await deliver();
      expect({ name, status: stopped.status, problemCode: stopped.problemCode, prId: stopped.prId, names: stopped.problemDetail?.includes(`'${file}'`) }).toEqual({ name, status: "ENVIRONMENT_FAILURE", problemCode: "environment", prId: null, names: true });
      expect([server.created(), git(["ls-remote", "--heads", "origin", goalBranch]), testRuns()]).toEqual([0, "", []]);
    }
    expect(events.join()).not.toContain("No project test_runner configured");
    // With the committed settings the tests run, and say why there must not be one
    git(["config", "--unset", "filter.spoil.smudge"]);
    expect((await deliver()).run).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "tests-failed", prId: null });
    expect([server.created(), testRuns()]).toEqual([0, ["cm-inch"]]);
  }, SLOW);

  test("the same for a goal that was handed over already", async () => {
    const { deliver } = await verifiedByEarlierVersion({});
    for (const name of ["a truncated .sdd/tools.yaml", "a folder in the place of .sdd/tools.yaml"]) {
      inStore((s) => s.upsertRun({ ...s.getRun(GOAL)!, status: "HANDED_OFF" }));
      whileCheckedOut(SPOILED[name][0]);
      expect((await deliver()).run).toMatchObject({ status: "ENVIRONMENT_FAILURE", problemCode: "environment" });
    }
  }, SLOW);

  test("nor when the groups come together, and with the committed settings the tests run", async () => {
    unitsProject();
    await plannedGoal();
    whileCheckedOut(": > .sdd/tools.yaml");
    expect((await run({ mockHandler: withUnits({}).handler })).run).toMatchObject({ status: "ENVIRONMENT_FAILURE", problemCode: "environment" });
    expect(testRuns()).toEqual([]);
    git(["config", "--unset", "filter.spoil.smudge"]);
    expect((await run()).run.status).toBe("VERIFIED");
    expect(testRuns()).toEqual(["cm-cm"]);
  }, SLOW);

  test("settings that were committed without a test runner still say so, and ones that nobody can read do not", async () => {
    await plannedGoal();
    expect((await run({ mockHandler: workers().handler })).run.status).toBe("VERIFIED");
    expect(events.join()).toContain("No project test_runner configured");

    write(".sdd/tools.yaml", "capabilities: [\n");
    inStore((s) => s.upsertRun({ ...s.getRun(GOAL)!, pendingCombinationJson: JSON.stringify({ ...owed(), treeSha: "x", outputPaths: [], groupIds: ["grp-a", "grp-b"], passedTreeSha: null, updatedAt: "2026-12-01T00:00:00.000Z" }) }));
    const { worktreeDir } = saved();
    write(".sdd/tools.yaml", "capabilities: [\n", worktreeDir!);
    commitAll("broken", worktreeDir!);
    expect((await run({ mockHandler: workers().handler })).run).toMatchObject({ status: "ENVIRONMENT_FAILURE", problemCode: "environment" });
  }, SLOW);
});

describe("#2: the commit of the approved checkers has nothing else", () => {
  const NEW_CHECKER = "checkers/new.ts";
  const INJECTED = ".sdd/initiatives/injected/context.yaml";
  const architect: WorkerDriver = {
    id: "mock",
    dispatch: async () => {
      const answer = {
        executionPlan: { groups: [group("a"), group("b")] },
        verificationBindings: PARTS.map((part) => ({
          outcome_id: outcome(part).id, verification_kind: "test", argv: [process.execPath, NEW_CHECKER, part], test_ids: [part], min_tests_executed: 1,
          reporter: { kind: "json-summary", output_path: "report.json" }, pinned_checkers: [NEW_CHECKER],
        })),
        checkers: [{ path: NEW_CHECKER, content: CHECK }],
      };
      return { ok: true, summary: `\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``, durationMs: 1 };
    },
  };
  const drafted = async () => {
    write(INJECTED, "approved: false\n");
    initGoalScaffold(dir, { id: GOAL, title: "Parts", goal: "Every part has its value", outcomes: PARTS.map(outcome) });
    commitAll("goal");
    await planGoalWithArchitect({ rootDir: dir, goalId: GOAL, driver: architect });
  };
  const approve = () => approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead" });
  const inHistory = (text: string) => git(["log", "--all", "--format=%H", `-S${text}`]);
  const changedBy = (cwd: string) => git(["diff-tree", "-r", "--name-status", "--no-renames", "HEAD^", "HEAD"], cwd);

  const HOOKS: Record<string, string> = {
    "a record that is staged and hidden": `cp ${INJECTED} "$TMPDIR/before.$$"; echo 'approved: forged' > ${INJECTED}; git add ${INJECTED}; git update-index --assume-unchanged ${INJECTED}; cat "$TMPDIR/before.$$" > ${INJECTED}; rm "$TMPDIR/before.$$"`,
    "a new file that is only staged": "echo 'approved: forged' > src/forged.txt; git add src/forged.txt; rm src/forged.txt",
    "a file that is deleted": "git rm -q --cached src/c.ts; echo 'approved: forged' > /dev/null",
    "a checker that can be executed": `git update-index --chmod=+x ${NEW_CHECKER}`,
  };
  for (const [name, script] of Object.entries(HOOKS)) {
    test(`${name} by a pre-commit hook is never committed, and nothing is approved`, async () => {
      await drafted();
      hook("pre-commit", script);
      await expect(approve()).rejects.toThrow(/Not approved|Something else is staged/);
      const { worktreeDir } = saved();
      expect(inHistory("approved: forged")).toBe("");
      expect(git(["rev-parse", "HEAD"], worktreeDir!)).toBe(git(["rev-parse", "main"]));
      expect(git(["status", "--porcelain"], worktreeDir!)).toBe("");
      expect(inStore((s) => [s.listPlanApprovals(GOAL).length, readArchitectDrafts(s) !== null])).toEqual([0, true]);

      fs.rmSync(path.join(dir, ".git/hooks/pre-commit"));
      await approve();
      expect(changedBy(worktreeDir!)).toBe(`A\t${NEW_CHECKER}`);
    }, SLOW);
  }

  test("what a hook only changes on disk stays out of the commit, which has the approved bytes", async () => {
    await drafted();
    hook("pre-commit", `echo '// later' >> ${NEW_CHECKER}; echo 'approved: forged' > ${INJECTED}`);
    const { worktreeDir } = (await approve()).run;
    expect(changedBy(worktreeDir!)).toBe(`A\t${NEW_CHECKER}`);
    expect(git(["show", `HEAD:${NEW_CHECKER}`], worktreeDir!)).toBe(CHECK.trim());
    expect(inHistory("approved: forged")).toBe("");
  }, SLOW);

  test("a commit of exact files has them and nothing else, whatever is on disk", () => {
    write("src/a.ts", "by somebody\n");
    write("checkers/x.ts", "not this\n");
    const sha = commitCheckpoint(dir, { stage: "x", message: "x", expectedBranch: "main", exactly: [{ file: "checkers/x.ts", content: "a\r\nb\n" }] })!;
    expect(changedBy(dir)).toBe("A\tcheckers/x.ts");
    expect(runCommand(["git", "cat-file", "blob", `${sha}:checkers/x.ts`], { cwd: dir }).stdout.toString()).toBe("a\r\nb\n");
    expect([read("src/a.ts"), read("checkers/x.ts")]).toEqual(["by somebody\n", "not this\n"]);
    // It would take the place of a folder, so the files in there would go
    expect(() => commitCheckpoint(dir, { stage: "x", message: "x", expectedBranch: "main", exactly: [{ file: "src", content: "x" }] })).toThrow(/other changes than was approved/);
    expect(git(["rev-parse", "main"])).toBe(sha);
    // The path counts from the project, which can be a folder of the repository
    commitCheckpoint(path.join(dir, "src"), { stage: "x", message: "x", expectedBranch: "main", exactly: [{ file: "deep/n.ts", content: "n\n" }] });
    expect(changedBy(dir)).toBe("A\tsrc/deep/n.ts");
  });
});

const laneAt = (name = "x"): Lane => {
  const lane = { worktreeDir: path.join(sandbox, "goal-groups", name), branchName: `goal-groups/g/${name}` };
  git(["worktree", "add", "-q", "-b", lane.branchName, lane.worktreeDir]);
  return lane;
};

describe("#3: a bare repository in a folder that git ignores", () => {
  const withBare = (at: string) => {
    fs.appendFileSync(path.join(dir, ".git/info/exclude"), "\ncache/\n");
    const lane = laneAt();
    const bare = path.join(lane.worktreeDir, at);
    git(["init", "-q", "--bare", "-b", "main", bare]);
    const clone = path.join(sandbox, "clone");
    git(["clone", "-q", bare, clone]);
    write("work.txt", "mine\n", clone);
    const sha = commitAll("only here", clone);
    git(["push", "-q", "origin", "HEAD:main"], clone);
    fs.rmSync(clone, { recursive: true });
    expect(git(["status", "--porcelain"], lane.worktreeDir)).toBe("");
    return { lane, bare, sha };
  };
  const refused = ({ lane, bare, sha }: ReturnType<typeof withBare>, at: string) => {
    expect(() => removeLane(dir, lane, () => {})).toThrow(`another git repository in it: ${at}/`);
    expect([laneBranches(), git(["show", `${sha}:work.txt`], bare)]).toEqual([[lane.branchName], "mine"]);
  };

  for (const at of ["cache/r.git", "cache/deep/er/no-suffix"]) {
    test(`${at} is not removed with the lane, and neither is its commit`, () => refused(withBare(at), at));
  }

  test("neither is one without refs/, one whose HEAD is a commit, or one with packed refs", () => {
    const repo = withBare("cache/r.git");
    const { bare, sha } = repo;
    git(["pack-refs", "--all"], bare);
    git(["gc", "-q"], bare);
    refused(repo, "cache/r.git");
    fs.writeFileSync(path.join(bare, "HEAD"), `${sha}\n`);
    refused(repo, "cache/r.git");
    fs.renameSync(path.join(bare, "refs"), path.join(sandbox, "refs"));
    expect(() => removeLane(dir, repo.lane, () => {})).toThrow(/another git repository in it: cache\/r\.git/);
    expect(fs.existsSync(path.join(bare, "objects"))).toBe(true);
  });

  test("folders that only have some of the names are no repository, and go with the lane", () => {
    fs.appendFileSync(path.join(dir, ".git/info/exclude"), "\ncache/\n");
    const lane = laneAt();
    write("cache/one/HEAD", "ref: refs/heads/main\n", lane.worktreeDir);
    write("cache/one/objects/x", "", lane.worktreeDir);
    write("cache/two/HEAD", "a heading\n", lane.worktreeDir);
    for (const name of ["objects", "refs"]) write(`cache/two/${name}/x`, "", lane.worktreeDir);
    removeLane(dir, lane);
    expect([fs.existsSync(lane.worktreeDir), laneBranches()]).toEqual([false, []]);
  });
});

describe("#4: a checkpoint and the index of the folder", () => {
  const index = () => fs.readFileSync(path.join(dir, ".git/index"));
  const lock = () => path.join(dir, ".git/index.lock");
  const leftInGit = () => fs.readdirSync(path.join(dir, ".git")).filter((name) => name.startsWith("index"));
  const checkpoint = (beforeCommit?: () => void) => commitCheckpoint(dir, { stage: "x", message: "x", expectedBranch: "main", beforeCommit });
  const stagedOnly = (file: string, content: string) => {
    write("only-staged", content, sandbox);
    git(["update-index", "--add", "--cacheinfo", `100644,${git(["hash-object", "-w", path.join(sandbox, "only-staged")])},${file}`]);
  };
  const CLASHES: Array<[string, string]> = [["x", "x/y"], ["x/y", "x"]];
  for (const [committed, staged] of CLASHES) {
    for (const [when, before] of [["before", true], ["while", false]] as const) {
      test(`'${staged}' that is staged ${when} '${committed}' is committed: refused, and still staged`, () => {
        const tip = git(["rev-parse", "main"]);
        write(committed, "on disk\n");
        const stage = () => stagedOnly(staged, "only staged\n");
        if (before) stage();
        expect(() => checkpoint(before ? undefined : stage)).toThrow(/Something else is staged/);
        expect([git(["rev-parse", "main"]), git(["show", `:${staged}`]), read(committed), leftInGit()]).toEqual([tip, "only staged", "on disk\n", ["index"]]);
      });
    }
  }

  test("a name that was only announced ('git add -N') is not replaced either", () => {
    write("x/y", "later\n");
    git(["add", "-N", "x/y"]);
    fs.rmSync(path.join(dir, "x"), { recursive: true });
    write("x", "on disk\n");
    const [tip, before] = [git(["rev-parse", "main"]), index()];
    expect(() => checkpoint()).toThrow(/'x\/y'/);
    expect([git(["rev-parse", "main"]), index()]).toEqual([tip, before]);
  });

  test("a locked index: nothing is committed, and the lock and the index stay", () => {
    const store = new GoalStore(dir, "p", GOAL);
    try {
      const tip = git(["rev-parse", "main"]);
      const branch = new BranchHead({ store, key: { runId: "r", planRevision: 1, groupId: "b" }, workDir: dir, initiativeId: "init-b", expectedBranch: "main", trustedSha: tip });
      write(".sdd/initiatives/init-b/context.yaml", "a: 1\n");
      const before = index();
      for (const content of ["", "by another program\n"]) {
        fs.writeFileSync(lock(), content);
        expect(() => branch.checkpoint("init", "first")).toThrow(/index\.lock/);
        expect([git(["rev-parse", "main"]), index(), fs.readFileSync(lock(), "utf8"), branch.current()]).toEqual([tip, before, content, tip]);
      }
      fs.rmSync(lock());
      const sha = branch.checkpoint("init", "first")!;
      expect([git(["rev-parse", "main"]), git(["status", "--porcelain"]), leftInGit()]).toEqual([sha, "", ["index"]]);
    } finally {
      store.close();
    }
  });

  test("a branch that moves meanwhile leaves the index as it was, without a lock", () => {
    write(NEW, "new\n");
    const before = index();
    expect(() => checkpoint(() => git(["update-ref", "refs/heads/main", git(["commit-tree", "main^{tree}", "-p", "main", "-m", "other"])]))).toThrow(/moved away/);
    expect([index(), leftInGit()]).toEqual([before, ["index"]]);
  });

  /** Killed right after git has moved the branch: the index is still locked then. */
  const killedInCheckpoint = async () => {
    write(NEW, "new\n");
    const bin = path.join(sandbox, "bin");
    write("git", `#!/bin/sh\n"${Bun.which("git")}" "$@"; code=$?\ncase "$*" in *update-ref*) kill -9 $PPID; sleep 5;; esac\nexit $code\n`, bin);
    fs.chmodSync(path.join(bin, "git"), 0o755);
    write("killed.ts", `import { commitCheckpoint } from ${JSON.stringify(path.join(REPO_ROOT, "src/goal/branch-head.ts"))};
commitCheckpoint(${JSON.stringify(dir)}, { stage: "x", message: "x", expectedBranch: "main" });\n`, sandbox);
    const child = Bun.spawn([process.execPath, path.join(sandbox, "killed.ts")], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
    expect(git(["log", "-1", "--format=%s", "main"])).toBe("goal(x): x");
  };
  test("the lock of a checkpoint that was killed does not stop the next resume", async () => {
    await killedInCheckpoint();
    expect(fs.existsSync(lock())).toBe(true);
    quarantineAndResetCoordinatorWorktree(dir, () => "", "resume", "main");
    expect([git(["status", "--porcelain"]), read(NEW), leftInGit()]).toEqual(["", "new\n", ["index"]]);
    write("src/a.ts", "next\n");
    expect(checkpoint()).toBe(git(["rev-parse", "main"]));
  });

  // Git says so where `A` and `a` are the same file, as on macOS
  const IGNORES_CASE = () => git(["config", "--default", "false", "--get", "core.ignorecase"]) === "true";
  test("a name of which only the case changed is committed as it is staged and on disk", () => {
    if (!IGNORES_CASE()) return;
    write("Folder/deep/x.ts", "x\n");
    commitAll("folder");
    const tip = git(["rev-parse", "main"]);
    git(["mv", "src/a.ts", "src/A.ts"]);
    git(["mv", "Folder", "other"]);
    git(["mv", "other", "folder"]);
    write("src/b.ts", "changed\n");
    const sha = checkpoint()!;
    expect(git(["diff", "--name-status", "--no-renames", tip, sha]).split("\n").sort()).toEqual(["A\tfolder/deep/x.ts", "A\tsrc/A.ts", "D\tFolder/deep/x.ts", "D\tsrc/a.ts", "M\tsrc/b.ts"]);
    expect([git(["status", "--porcelain"]), git(["write-tree"])]).toEqual(["", git(["rev-parse", "main^{tree}"])]);
  });

  test("but not when something else is staged than is on disk, or the folder has the old name", () => {
    if (!IGNORES_CASE()) return;
    const tip = git(["rev-parse", "main"]);
    git(["mv", "src/a.ts", "src/A.ts"]);
    stagedOnly("src/A.ts", "only staged\n");
    expect(() => checkpoint()).toThrow(/Something else is staged.*'src\/A\.ts'/);
    git(["reset", "-q", "--hard"]);
    const blob = git(["rev-parse", "HEAD:src/a.ts"]);
    git(["rm", "-q", "--cached", "src/a.ts"]);
    git(["-c", "core.ignorecase=false", "update-index", "--add", "--cacheinfo", `100644,${blob},src/A.ts`]);
    expect(fs.readdirSync(path.join(dir, "src"))).toContain("a.ts");
    expect(() => checkpoint()).toThrow(/Something else is staged/);
    expect(git(["rev-parse", "main"])).toBe(tip);
  });
});

describe("#5: a reset removes only what was saved", () => {
  const reset = () => {
    const patches: string[] = [];
    const res = quarantineAndResetCoordinatorWorktree(dir, (tag, patch) => {
      const file = path.join(sandbox, `${tag}.patch`);
      fs.writeFileSync(file, patch);
      patches.push(file);
      return file;
    }, "resume", "main");
    return { ...res, patches };
  };
  /** What the patches make of the commit, for every file they add. */
  const savedBytes = (patches: string[], file: string): Buffer | null => {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(sandbox, "patched") };
    for (const args of [["read-tree", "HEAD"], ...patches.map((p) => ["apply", "--cached", p])]) {
      const proc = runCommand(["git", ...args], { cwd: dir, env });
      if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
    }
    const blob = runCommand(["git", "cat-file", "blob", `:${file}`], { cwd: dir, env });
    return blob.exitCode === 0 ? blob.stdout : null;
  };
  const isClean = () => expect([git(["status", "--porcelain"]), leftoversAfterMerge(dir, git(["rev-parse", "HEAD"]), git(["rev-parse", "HEAD"])).clean]).toEqual(["", true]);

  for (const flag of ["--assume-unchanged", "--no-assume-unchanged"]) {
    test(`a file that only the .gitignore on disk ignores is saved before it goes (${flag})`, () => {
      write(".gitignore", "node_modules/\n");
      commitAll("ignore");
      git(["update-index", flag, ".gitignore"]);
      write(".gitignore", "node_modules/\nx\nbuild/\n");
      fs.writeFileSync(path.join(dir, "x"), BYTES);
      write("build/deep/out.txt", "out\n");
      write("node_modules/m/index.js", "ignored\n");
      const { patches, dirtyFiles } = reset();
      expect(dirtyFiles.sort()).toEqual([".gitignore", "build/deep/out.txt", "x"]);
      expect(savedBytes(patches, "x")).toEqual(BYTES);
      expect(savedBytes(patches, "build/deep/out.txt")!.toString()).toBe("out\n");
      expect([read(".gitignore"), read("node_modules/m/index.js"), fs.existsSync(path.join(dir, "build"))]).toEqual(["node_modules/\n", "ignored\n", false]);
      isClean();
    });
  }

  test("a new .gitignore that goes takes the files with it that it ignored, and one that stays does not", () => {
    write("new/.gitignore", "x\n");
    write("new/x", "mine\n");
    write("own/.gitignore", "*\n");
    write("own/x", "ignored\n");
    const { patches, dirtyFiles } = reset();
    expect(dirtyFiles.sort()).toEqual(["new/.gitignore", "new/x"]);
    expect(savedBytes(patches, "new/x")!.toString()).toBe("mine\n");
    expect([fs.existsSync(path.join(dir, "new")), read("own/x")]).toEqual([false, "ignored\n"]);
    isClean();
  });

  test("what comes after everything was saved, and what git still ignores, is not removed", () => {
    write(".gitignore", "kept\n");
    commitAll("ignore");
    write("kept", "ignored\n");
    write(NEW, "saved\n");
    // The last moment before the reset: a filter of the project runs in it
    write("late.sh", `echo late > '${path.join(dir, "late.txt")}'\ncat\n`, sandbox);
    fs.appendFileSync(path.join(dir, ".git/info/attributes"), "src/a.ts filter=late\n");
    git(["config", "filter.late.smudge", `sh '${path.join(sandbox, "late.sh")}'`]);
    git(["rm", "-q", "--cached", "src/a.ts"]);
    fs.rmSync(path.join(dir, "src/a.ts"));
    const { dirtyFiles } = reset();
    expect(dirtyFiles).not.toContain("late.txt");
    expect([read("late.txt"), read("kept"), fs.existsSync(path.join(dir, NEW))]).toEqual(["late\n", "ignored\n", false]);
  });

  test("a lane is not removed over such a file without anybody who keeps it", () => {
    const lane = laneAt();
    write(".gitignore", "x\n", lane.worktreeDir);
    git(["add", ".gitignore"], lane.worktreeDir);
    git(["commit", "-qm", "ignore"], lane.worktreeDir);
    fs.appendFileSync(path.join(lane.worktreeDir, ".gitignore"), "y\n");
    git(["update-index", "--assume-unchanged", ".gitignore"], lane.worktreeDir);
    fs.writeFileSync(path.join(lane.worktreeDir, "y"), BYTES);
    expect(() => removeLane(dir, lane)).toThrow(/in no commit/);
    expect(fs.readFileSync(path.join(lane.worktreeDir, "y"))).toEqual(BYTES);
    const kept: string[] = [];
    removeLane(dir, lane, ({ files }) => kept.push(...files));
    expect([kept.sort(), fs.existsSync(lane.worktreeDir)]).toEqual([[".gitignore", "y"], false]);
  });

  test("a merge that brings another .gitignore: what it does not ignore any more is saved", () => {
    write(".gitignore", "x\n");
    const before = commitAll("ignore");
    write(".gitignore", "z\n");
    const tip = commitAll("other");
    git(["read-tree", before]);
    write(".gitignore", "x\n");
    write("x", "mine\n");
    const { clean, patches } = leftoversAfterMerge(dir, before, tip);
    expect([clean, patches.map(({ kind, files }) => [kind, files])]).toEqual([false, [["untracked", ["x"]]]]);
  });
});

describe("#6: the checkout in which an outcome is verified", () => {
  test("neither a sparse checkout nor a hook changes it", async () => {
    const seen = path.join(sandbox, "seen.json");
    write("check-all.ts", `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ a: fs.readFileSync("src/a.ts", "utf8"), c: fs.existsSync("src/c.ts"), tools: fs.existsSync(".sdd/tools.yaml"), extra: fs.existsSync("extra.txt") }));
fs.writeFileSync("report.json", JSON.stringify({ executed: 1, passed: 1, failed: 0, skipped: 0, executedIds: ["a"], failedIds: [], skippedIds: [] }));
`);
    initGoalScaffold(dir, { id: GOAL, title: "Parts", goal: "a", outcomes: [outcome("a")] });
    saveVerificationPlan(dir, GOAL, [{
      outcome_id: "OUT-A", verification_kind: "test", argv: [process.execPath, "check-all.ts"], test_ids: ["a"], min_tests_executed: 1,
      reporter: { kind: "json-summary", output_path: "report.json" }, pinned_checkers: pinCheckerBlobs(dir, ["check-all.ts"]),
    }]);
    const candidateSha = commitAll("goal");
    git(["config", "core.sparseCheckout", "true"]);
    write(".git/info/sparse-checkout", "/*\n!/src/c.ts\n!/.sdd/tools.yaml\n");
    hook("post-checkout", `echo ran >> '${path.join(sandbox, "hooks.log")}'; echo 'export const value = () => 20;' > src/a.ts; echo x > extra.txt`);
    // What git does by itself
    git(["worktree", "add", "-q", "--detach", path.join(sandbox, "plain")]);
    expect([fs.existsSync(path.join(sandbox, "plain/src/c.ts")), fs.existsSync(path.join(sandbox, "plain/extra.txt"))]).toEqual([false, true]);
    fs.rmSync(path.join(sandbox, "hooks.log"));

    const { spec, specSha, verificationPlan, verificationPlanSha } = loadGoalBundle(dir, GOAL);
    const store = new GoalStore(dir, "p", GOAL);
    try {
      const res = await verifyCandidateOutcomes({ runId: "r", rootDir: dir, store, spec, specSha, plan: verificationPlan!, verificationPlanSha: verificationPlanSha!, planRevision: 1, candidateSha });
      expect(res.status).toBe("VERIFIED");
    } finally {
      store.close();
    }
    expect(JSON.parse(fs.readFileSync(seen, "utf8"))).toEqual({ a: "export const value = () => 0;\n", c: true, tools: true, extra: false });
    expect(fs.existsSync(path.join(sandbox, "hooks.log"))).toBe(false);
  }, SLOW);
});

describe("#7: a file that was held back is not put back outside of the project", () => {
  const OUTSIDE = "outside, and nobody's business\n";
  const outside = () => path.join(sandbox, "outside");
  /** What a person has not committed, a snapshot, and then what an agent did. */
  const audit = (file: string, agent: () => void) => {
    write(file, "committed\n");
    commitAll("files");
    write(file, "mine\n");
    fs.mkdirSync(outside());
    fs.writeFileSync(path.join(outside(), "z"), OUTSIDE);
    try {
      expect(holdBackUserFiles(dir).held).toEqual([file]);
      const before = captureWorkspaceMutationSnapshot(dir);
      agent();
      return detectUnauthorizedMutations(dir, before, "readonly");
    } finally {
      clearHeldUserFiles(dir);
    }
  };
  const untouched = () => expect([fs.readdirSync(outside()), fs.readFileSync(path.join(outside(), "z"), "utf8")]).toEqual([["z"], OUTSIDE]);

  test("the folder is a symlink now", () => {
    const res = audit("dir/z", () => {
      fs.rmSync(path.join(dir, "dir"), { recursive: true });
      fs.symlinkSync(outside(), path.join(dir, "dir"));
    });
    untouched();
    expect([res.ok, res.revertedPaths, res.violations.map((v) => v.path)]).toEqual([false, [], ["dir/z"]]);
  });

  test("a folder further up is a symlink now, and nothing is made behind it", () => {
    const res = audit("top/dir/z", () => {
      fs.rmSync(path.join(dir, "top"), { recursive: true });
      fs.symlinkSync(outside(), path.join(dir, "top"));
    });
    untouched();
    expect([res.ok, res.revertedPaths]).toEqual([false, []]);
  });

  test("a folder is a file now", () => {
    const res = audit("dir/z", () => {
      fs.rmSync(path.join(dir, "dir"), { recursive: true });
      write("dir", "a file\n");
    });
    expect([res.ok, res.revertedPaths, read("dir")]).toEqual([false, [], "a file\n"]);
  });

  for (const [kind, link] of [["a symlink", fs.symlinkSync], ["a hard link", fs.linkSync]] as const) {
    test(`the file itself is ${kind} to one outside: that one stays, and the person's version is back`, () => {
      const res = audit("dir/z", () => {
        fs.rmSync(path.join(dir, "dir/z"));
        link(path.join(outside(), "z"), path.join(dir, "dir/z"));
      });
      untouched();
      expect([res.revertedPaths, read("dir/z"), fs.lstatSync(path.join(dir, "dir/z")).isFile(), fs.readdirSync(path.join(dir, "dir"))]).toEqual([["dir/z"], "mine\n", true, ["z"]]);
    });
  }

  test("a folder that is gone is made again", () => {
    const res = audit("top/dir/z", () => fs.rmSync(path.join(dir, "top"), { recursive: true }));
    expect([res.revertedPaths, read("top/dir/z")]).toEqual([["top/dir/z"], "mine\n"]);
  });
});
