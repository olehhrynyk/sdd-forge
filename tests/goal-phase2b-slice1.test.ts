import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findFlagProblems, readGoalFlags } from "../src/cli-flags.ts";
import { lintAbFixturePrompt, runSkillAbEval, type SkillAbFixture } from "../src/evolve-ab.ts";
import { auditWorktreeDiffScope, isImmutableGovernancePath } from "../src/factory/scope-guard.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { acquireInitiativeWorktree, releaseInitiativeWorktree, SETTING_PATHS } from "../src/factory/worktree.ts";
import { readArchitectDrafts } from "../src/goal/architect.ts";
import { approveGoalOssAdoption, approveGoalPlan, OSS_GATE_ID, planGoalWithArchitect, runGoal, type RunGoalOptions } from "../src/goal/coordinator.ts";
import { computeExecutionPlanSha, computeGroupHash, loadExecutionPlan, saveExecutionPlan, validateExecutionPlan } from "../src/goal/plan.ts";
import { formatDraftedPlan } from "../src/goal/plan-report.ts";
import { initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { GoalStore } from "../src/goal/store.ts";
import { readTruthMapInline, TRUTH_MAP, truthMapPointers } from "../src/goal/truth-map.ts";
import type { GoalExecutionPlan, GoalGroupSpec, GoalOssProposal, GoalOutcomeIntent, GoalSpec } from "../src/goal/types.ts";
import { initInitiative, loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

/** Slice 1 of Phase 2B, through the public functions of the coordinator and the CLI. The goal makes `src/a.ts` return 20. */

const GOAL = "g";
const CHECKER = "checkers/check.ts";
const CHECK = `import fs from "node:fs";
const { value } = await import("../src/a.ts");
const ok = value() === 20;
fs.writeFileSync("report.json", JSON.stringify({ executed: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0, executedIds: ["a"], failedIds: ok ? [] : ["a"], skippedIds: [] }));
process.exit(ok ? 0 : 1);
`;
const MAP = "# Truth map\n\n- /orders shows `orders_v2`, never `orders_legacy`.\n";
const SLOW = 120_000;
const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

let template: string;
let sandbox: string;
let dir: string;
let secret: string;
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
const link = (rel: string, to: string) => {
  fs.rmSync(path.join(dir, rel), { recursive: true, force: true });
  fs.symlinkSync(to, path.join(dir, rel));
};
const commitAll = (message: string, cwd = dir): string => {
  git(["add", "-A"], cwd);
  git(["commit", "-qm", message], cwd);
  return git(["rev-parse", "HEAD"], cwd);
};

beforeAll(() => {
  dir = template = fs.realpathSync(createTempStarterRepo("sdd-2b1-template-"));
  write("src/a.ts", "export const value = () => 0;\n");
  write(CHECKER, CHECK);
  git(["init", "-q", "-b", "main"]);
  commitAll("init");
});
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b1-")));
  dir = path.join(sandbox, "project");
  fs.cpSync(template, dir, { recursive: true });
  git(["config", "user.name", "Person"]);
  git(["config", "user.email", "person@local"]);
  secret = path.join(sandbox, "secret.md");
  fs.writeFileSync(secret, "TOP SECRET\n");
  previousStateDir = process.env.SDD_GLOBAL_STATE_DIR;
  process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
});
afterEach(() => {
  if (previousStateDir === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

// --- A goal and its workers ---------------------------------------------------------------------------------------

const OUTCOME: GoalOutcomeIntent = { id: "OUT-A", description: "a is 20", verification_kind: "test", min_tests_executed: 1 };
const group = (over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({ id: "grp-a", title: "Part a", engine: "direct-fix", objective: "Make a 20", output_paths: ["src/a.ts"], outcome_ids: ["OUT-A"], ...over });
const binding = () => ({
  outcome_id: "OUT-A", verification_kind: "test" as const, argv: [process.execPath, CHECKER], test_ids: ["a"], min_tests_executed: 1,
  reporter: { kind: "json-summary" as const, output_path: "report.json" }, pinned_checkers: pinCheckerBlobs(dir, [CHECKER]),
});

function writeGoal(over: Partial<GoalExecutionPlan> = {}): void {
  initGoalScaffold(dir, { id: GOAL, title: "Part a", goal: "a is 20", outcomes: [OUTCOME] });
  const { verificationPlanSha } = saveVerificationPlan(dir, GOAL, [binding()]);
  const { spec, specSha } = loadGoalBundle(dir, GOAL);
  saveExecutionPlan(
    dir, GOAL,
    { schema_version: 1, goal_id: GOAL, spec_sha: specSha, verification_plan_sha: verificationPlanSha, delivery_mode: "local_handoff", groups: [group()], ...over },
    spec, specSha, verificationPlanSha,
  );
}
const noAgents = (): WorkerResult => {
  throw new Error("An agent was started");
};
const run = (over: Partial<RunGoalOptions> = {}) => runGoal({ rootDir: dir, goalId: GOAL, mockHandler: noAgents, ...over });
const approvePlan = () => approveGoalPlan({ rootDir: dir, goalId: GOAL, actor: "lead" });
async function plannedGoal(over: Partial<GoalExecutionPlan> = {}): Promise<void> {
  writeGoal(over);
  commitAll("goal");
  expect((await run()).run.status).toBe("PLAN_GATE");
  await approvePlan();
}

const pass: WorkerResult = { ok: true, summary: "PASS", durationMs: 1, issues: [] };
let written = 0;
function workers(step: (brief: WorkerBrief) => void = () => {}) {
  const calls: WorkerBrief[] = [];
  const handler = (brief: WorkerBrief): WorkerResult => {
    calls.push(brief);
    // Never the same text twice: a builder that changes nothing is an error
    if (brief.role === "implementer") write("src/a.ts", `// ${++written}\nexport const value = () => 20;\n`, brief.cwd);
    step(brief);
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
const cli = (args: string[]) => {
  const proc = Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "goal", ...args, "--root", dir], { cwd: dir, env: { ...process.env, SDD_FACTORY_ROLE: "" }, stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
};

function architect(plan: object = {}) {
  const seen: WorkerBrief[] = [];
  const answer = { executionPlan: { groups: [group()], ...plan }, verificationBindings: [{ ...binding(), pinned_checkers: [CHECKER] }] };
  const driver: WorkerDriver = { id: "mock", dispatch: async (brief) => (seen.push(brief), { ok: true, summary: `\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``, durationMs: 1 }) };
  return { driver, seen };
}
const draft = (driver: WorkerDriver) => planGoalWithArchitect({ rootDir: dir, goalId: GOAL, driver });
const initGoal = () => initGoalScaffold(dir, { id: GOAL, title: "Part a", goal: "a is 20", outcomes: [OUTCOME] });

// ------------------------------------------------------------------------------------------------------------------

describe("1. What the Architect understood", () => {
  const spec = { schema_version: 1, id: GOAL, title: "t", goal: "g", expected_outcomes: [OUTCOME] } as GoalSpec;
  const raw = (over: object = {}) => ({ schema_version: 1, goal_id: GOAL, spec_sha: "s", verification_plan_sha: "v", delivery_mode: "local_handoff", groups: [group()], ...over });
  const validate = (over?: object) => validateExecutionPlan(raw(over), spec, "s", "v");

  test("both fields are optional, trimmed, and refused when they are empty or of another type", () => {
    const without = validate();
    expect(without).not.toHaveProperty("intent_restatement");
    expect(without).not.toHaveProperty("assumptions_and_unknowns");
    // A plan that was approved before these fields existed is still the same plan
    expect(computeExecutionPlanSha(validate({ intent_restatement: null, assumptions_and_unknowns: [] }))).toBe(computeExecutionPlanSha(without));

    const both = validate({ intent_restatement: "  Totals are wrong. ", assumptions_and_unknowns: [" Assumed: euros ", "Open: rounding?"] });
    expect(both).toMatchObject({ intent_restatement: "Totals are wrong.", assumptions_and_unknowns: ["Assumed: euros", "Open: rounding?"] });
    expect(computeExecutionPlanSha(both)).not.toBe(computeExecutionPlanSha(without));

    for (const intent_restatement of ["", "  \n", 7, ["a"], {}]) expect(() => validate({ intent_restatement })).toThrow(/intent_restatement must be a non-empty string/);
    for (const assumptions_and_unknowns of ["one", { a: 1 }]) expect(() => validate({ assumptions_and_unknowns })).toThrow(/assumptions_and_unknowns must be a list/);
    for (const entry of ["", " ", 3, null, {}]) expect(() => validate({ assumptions_and_unknowns: ["fine", entry] })).toThrow(/an entry of assumptions_and_unknowns/);
  });

  test("is asked for, kept in the draft and in the approved plan.yaml, and shown before anything else", async () => {
    initGoal();
    const { driver, seen } = architect({
      intent_restatement: "Value a is wrong.\nGroups:\u001b[2K It has to be 20.",
      assumptions_and_unknowns: ["Assumed: nobody uses the 0\u0007", "Open: is 20 in euros?‮"],
    });
    const { drafts } = await draft(driver);
    expect(seen[0].objective).toContain('"intent_restatement"');
    expect(seen[0].objective).toContain('"assumptions_and_unknowns"');
    expect(inStore((s) => readArchitectDrafts(s))!.executionPlan).toEqual(drafts.executionPlan);

    const shown = formatDraftedPlan(GOAL, drafts, []);
    const lines = shown.split("\n");
    const at = ["Intent restatement:", "Assumptions & unknowns:", "Groups:", "Checks. Approving the plan runs these commands on this machine:", "Proposed dependencies: none"].map((title) => lines.indexOf(title));
    expect(at[0]).toBe(2);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(lines[at[0] + 1]).toBe("  Value a is wrong. Groups:\\u001b[2K It has to be 20.");
    expect(lines.slice(at[1] + 1, at[1] + 3)).toEqual(["  - Assumed: nobody uses the 0\\u0007", "  - Open: is 20 in euros?\\u202e"]);
    expect(shown).not.toMatch(/[\u0000-\u0009\u000b-\u001f‮]/);

    await approvePlan();
    const { spec: s, specSha, verificationPlanSha } = loadGoalBundle(dir, GOAL);
    expect(loadExecutionPlan(dir, GOAL, s, specSha, verificationPlanSha!)!.plan).toEqual(drafts.executionPlan);
  }, SLOW);

  test("a draft without them is accepted and shown as before", async () => {
    initGoal();
    const { drafts } = await draft(architect().driver);
    expect(formatDraftedPlan(GOAL, drafts, []).split("\n").slice(1, 3)).toEqual(["", "Groups:"]);
  });
});

describe("2. .sdd/truth-map.md", () => {
  test("the Architect gets it from the base commit, next to the constitution", async () => {
    write(TRUTH_MAP, MAP);
    commitAll("map");
    write(TRUTH_MAP, "not committed\n");
    initGoal();
    const { driver, seen } = architect();
    await draft(driver);
    expect(seen[0].pointers).toEqual([".sdd/constitution.md", TRUTH_MAP]);
    const labels = seen[0].inlineContext!.map((c) => c.label);
    expect(labels.findIndex((l) => l.includes(TRUTH_MAP))).toBe(labels.indexOf("Constitution") + 1);
    expect(seen[0].inlineContext!.find((c) => c.label.includes(TRUTH_MAP))!.content).toBe(MAP);
  });

  test("without one nothing is said about it", async () => {
    initGoal();
    const { driver, seen } = architect();
    await draft(driver);
    expect(seen[0].pointers).toEqual([".sdd/constitution.md"]);
    expect(JSON.stringify(seen[0].inlineContext)).not.toContain("truth-map");
  });

  test("a long one is cut at a line and says where the rest is", () => {
    const line = "- шлях /orders → orders_v2\n";
    write(TRUTH_MAP, line.repeat(50));
    const inline = readTruthMapInline(dir, 200);
    const [shown, note] = inline.split("\n\n[");
    expect(`${shown}\n`).toBe(line.repeat(Math.floor(200 / Buffer.byteLength(line))));
    expect(note).toContain(`of ${Buffer.byteLength(line) * 50} bytes. Read the rest in ${TRUTH_MAP}`);
    write(TRUTH_MAP, "ї".repeat(50));
    expect(readTruthMapInline(dir, 9).split("\n")[0]).toBe("ї".repeat(4));
    expect(readTruthMapInline(dir)).toBe("ї".repeat(50));
  });

  const refused = async () => {
    const { driver, seen } = architect();
    await expect(draft(driver)).rejects.toThrow(/Refused symlink at '\.sdd\/truth-map\.md'/);
    expect(seen).toHaveLength(0);
    expect(inStore((s) => readArchitectDrafts(s))).toBeNull();
  };

  for (const [where, target] of [["outside", () => secret], ["inside", () => path.join(dir, "src/a.ts")], ["nowhere", () => path.join(sandbox, "missing")]] as const) {
    test(`a symlink that leads ${where} is refused before the Architect starts`, async () => {
      initGoal();
      link(TRUTH_MAP, target());
      await refused();
    });
  }

  test("a symlink in the commit is refused, also when the folder has a real file", async () => {
    link(TRUTH_MAP, secret);
    commitAll("a link");
    fs.rmSync(path.join(dir, TRUTH_MAP));
    write(TRUTH_MAP, MAP);
    initGoal();
    await refused();
  });

  test("something that is no file is an error and not 'none'", () => {
    fs.mkdirSync(path.join(dir, TRUTH_MAP));
    expect(() => truthMapPointers(dir)).toThrow(/not a regular file/);
  });

  test("builders and reviewers of a direct fix are pointed to it", async () => {
    write(TRUTH_MAP, MAP);
    await plannedGoal();
    const { handler, calls } = workers((brief) => {
      if (brief.role === "implementer") expect(fs.readFileSync(path.join(brief.cwd, TRUTH_MAP), "utf8")).toBe(MAP);
    });
    expect((await run({ mockHandler: handler })).run.status).toBe("VERIFIED");
    expect(calls.map((c) => c.role)).toEqual(expect.arrayContaining(["implementer", "code_reviewer"]));
    for (const call of calls) expect(call.pointers.filter((p) => p === TRUTH_MAP)).toHaveLength(1);
    expect(calls.find((c) => c.role === "code_reviewer")!.pointers).toContain(".sdd/constitution.md");
  }, SLOW);

  /** An sdd-full group whose stages before the building are done. */
  async function readyFullGroup(): Promise<void> {
    writeGoal({ groups: [group({ engine: "sdd-full" })] });
    const { spec, specSha, verificationPlan, verificationPlanSha } = loadGoalBundle(dir, GOAL);
    const { plan } = loadExecutionPlan(dir, GOAL, spec, specSha, verificationPlanSha!)!;
    const hash = computeGroupHash(plan.groups[0], {}, { "OUT-A": { intent: spec.expected_outcomes[0], binding: verificationPlan!.bindings[0] } });
    const initiativeId = `goal-${GOAL}-grp-a-${hash.slice(0, 6)}`;
    initInitiative(dir, { id: initiativeId, title: "Part a" });
    const { context, contextPath } = loadProject(dir, { initiativeId });
    Object.assign(context.stage, { current: "implementation", status: "in_progress" });
    for (const gate of ["gate_1_discovery", "gate_2_requirements", "gate_3_spec", "gate_4_plan"] as const) context.gates[gate] = { mode: "auto", status: "approved" };
    context.gates.gate_5_review = { mode: "auto", status: "pending" };
    for (const check of ["explainer", "interviewer", "spec", "planner"]) context.checks[check] = { status: "pass", ran_at: new Date().toISOString() };
    context.tasks = [{ id: "T-01", title: "Part a", slice_type: "vertical_slice", seam: "a", status: "ready", blocked_by: [], output_paths: ["src/a.ts"], acceptance_criteria: ["20"], spec_refs: ["REQ-01"] }];
    persistContext(dir, context, contextPath);
    commitAll("goal");
    expect((await run()).run.status).toBe("PLAN_GATE");
    await approvePlan();
  }

  test("so are those of an sdd-full group", async () => {
    write(TRUTH_MAP, MAP);
    await readyFullGroup();
    const { handler, calls } = workers();
    await run({ mockHandler: handler });
    expect(calls.map((c) => c.role)).toEqual(expect.arrayContaining(["implementer", "code_reviewer"]));
    for (const call of calls) expect(call.pointers.filter((p) => p === TRUTH_MAP)).toHaveLength(1);
  }, SLOW);

  for (const engine of ["direct-fix", "sdd-full"] as const) {
    test(`no worker of a ${engine} group starts when the goal branch has it as a symlink`, async () => {
      link(TRUTH_MAP, secret);
      if (engine === "sdd-full") writeGoal({ groups: [group({ engine })] });
      else writeGoal();
      commitAll("goal with a link");
      // The person's folder is fine, so the gates let it through and only the goal branch has the link
      fs.rmSync(path.join(dir, TRUTH_MAP));
      expect((await run()).run.status).toBe("PLAN_GATE");
      await approvePlan();
      const { handler, calls } = workers();
      await expect(run({ mockHandler: handler })).rejects.toThrow(/Refused symlink at '\.sdd\/truth-map\.md'/);
      expect(calls).toHaveLength(0);
    }, SLOW);
  }

  for (const [what, act] of [
    ["changes", (file: string) => fs.appendFileSync(file, "- /orders shows whatever I built\n")],
    ["deletes", (file: string) => fs.rmSync(file)],
    ["replaces", (file: string) => (fs.rmSync(file), fs.symlinkSync(secret, file))],
  ] as const) {
    test(`a builder that ${what} it is refused, also when the plan allows the path`, async () => {
      write(TRUTH_MAP, MAP);
      await plannedGoal({ groups: [group({ output_paths: ["src/a.ts", TRUTH_MAP] })] });
      const { handler } = workers((brief) => {
        if (brief.role === "implementer") act(path.join(brief.cwd, TRUTH_MAP));
      });
      const { run: stopped } = await run({ mockHandler: handler });
      expect(stopped).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope" });
      expect(stopped.problemDetail).toContain(`immutable governance or protected path '${TRUTH_MAP}'`);
      expect(git(["show", `HEAD:${TRUTH_MAP}`], stopped.worktreeDir!)).toBe(MAP.trim());
    }, SLOW);
  }

  test("a new one cannot be forged, whatever the case of its name", () => {
    write(TRUTH_MAP, "forged\n");
    expect(auditWorktreeDiffScope(dir, [TRUTH_MAP, ".sdd/**"]).violations).toMatchObject([{ kind: "immutable_governance", path: TRUTH_MAP }]);
    for (const file of [TRUTH_MAP, "./.sdd/truth-map.md", ".sdd/Truth-Map.md"]) expect(isImmutableGovernancePath(file)).toBe(true);
    expect(isImmutableGovernancePath("docs/truth-map.md")).toBe(false);
  });

  test("the worktree of an ordinary initiative gets it like the constitution, but not through a symlink", async () => {
    expect(SETTING_PATHS).toContain(TRUTH_MAP);
    write(TRUTH_MAP, MAP);
    const acquire = (initiativeId: string) => acquireInitiativeWorktree({ rootDir: dir, initiativeId, runId: `run-${initiativeId}`, baseBranch: "main" });
    const wt = await acquire("one");
    expect(fs.readFileSync(path.join(wt.workDir, TRUTH_MAP), "utf8")).toBe(MAP);
    expect(wt.uncommitted!.settings).toEqual([TRUTH_MAP]);
    releaseInitiativeWorktree(dir, wt);
    link(TRUTH_MAP, secret);
    await expect(acquire("two")).rejects.toThrow(/Refused symlink/);
  }, SLOW);
});

describe("3. --allow-lockfile-hash", () => {
  const hash = sha256("reviewed");
  const flag = (value: string) => ({ "allow-lockfile-hash": value });

  test("reads one or several files, in any case and with a leading ./", () => {
    expect(readGoalFlags(flag(`bun.lock=${hash}`)).allowLockfileHashes).toEqual({ "bun.lock": hash });
    expect(readGoalFlags(flag(` ./bun.lock=${hash.toUpperCase()} , app//uv.lock=${hash},bun.lock=${hash}`)).allowLockfileHashes).toEqual({ "bun.lock": hash, "app/uv.lock": hash });
    for (const file of ["yarn.lock", "pnpm-lock.yaml", "poetry.lock", "Cargo.lock", "go.sum", "Gemfile.lock", "Pipfile.lock", "bun.lockb", "package-lock.json"]) {
      expect(findFlagProblems("goal", flag(`${file}=${hash}`))).toEqual([]);
    }
    expect(readGoalFlags({}).allowLockfileHashes).toBeUndefined();
  });

  test.each([
    ["true", "Expected: <path>=<sha256>"], ["false", "Expected: <path>=<sha256>"], ["bun.lock", "Expected: <path>=<sha256>"],
    ["bun.lock=true", "64 hexadecimal digits"], ["bun.lock=", "64 hexadecimal digits"], [`bun.lock=${hash.slice(1)}`, "64 hexadecimal digits"],
    [`bun.lock=${hash}0`, "64 hexadecimal digits"], [`bun.lock=g${hash.slice(1)}`, "64 hexadecimal digits"], [`bun.lock=sha256:${hash}`, "64 hexadecimal digits"],
    [`../bun.lock=${hash}`, "traversal"], [`app/../../uv.lock=${hash}`, "traversal"], [`/etc/uv.lock=${hash}`, "repository-relative"], [`a\\uv.lock=${hash}`, "Invalid lockfile path"], [`=${hash}`, "Invalid lockfile path"],
    [`package.json=${hash}`, "not a lockfile"], [`src/a.ts=${hash}`, "not a lockfile"], [`bun.lock/x=${hash}`, "not a lockfile"], [`a\nb/bun.lock=${hash}`, "not a lockfile"],
    [`bun.lock=${hash},./bun.lock=${sha256("other")}`, "two different hashes"], [`bun.lock=${hash},`, "Expected: <path>=<sha256>"],
  ])("refuses %p", (value, reason) => {
    expect(findFlagProblems("goal", flag(value))).toEqual([expect.stringContaining("Invalid --allow-lockfile-hash")]);
    expect(() => readGoalFlags(flag(value))).toThrow(reason);
  });

  test("needs a value, and belongs to goal only", () => {
    expect(findFlagProblems("goal", { "allow-lockfile-hash": true })).toEqual(["Option '--allow-lockfile-hash' needs a value."]);
    expect(findFlagProblems("fix", flag(`bun.lock=${hash}`))).toEqual([expect.stringContaining("Unknown option '--allow-lockfile-hash'")]);
  });

  const zod: GoalOssProposal = { package: "zod", ecosystem: "npm", version: "3.23.0", license: "MIT", rationale: "Validation" };
  const pip: GoalOssProposal = { package: "my-pkg", ecosystem: "pip", version: "1.0", license: "MIT", rationale: "Dates" };
  const LOCK = "lockfile of zod@3.23.0\n";
  const approveOss = (over: Partial<Parameters<typeof approveGoalOssAdoption>[0]> = {}) => approveGoalOssAdoption({ rootDir: dir, goalId: GOAL, actor: "lead", ...over });
  const planned = (files: string[], proposals = [zod]) => plannedGoal({ groups: [group({ output_paths: ["src/a.ts", ...files] })], oss_proposals: proposals });
  const install = (files: Record<string, string>) =>
    run({
      mockHandler: workers((brief) => {
        if (brief.role === "implementer") for (const [file, content] of Object.entries(files)) write(file, content, brief.cwd);
      }).handler,
    });
  const committed = (cwd: string) => git(["ls-tree", "-r", "--name-only", "HEAD"], cwd).split("\n");

  for (const [lockfile, manifest, content, proposal] of [
    ["bun.lock", "package.json", JSON.stringify({ dependencies: { zod: "3.23.0" } }), zod],
    ["uv.lock", "requirements.txt", "my-pkg==1.0\n", pip],
  ] as const) {
    test(`${lockfile}: refused without its hash and with one byte more, accepted with exactly the reviewed content`, async () => {
      await planned([lockfile, manifest], [proposal]);
      const expectRefused = async (lock: string) => {
        const { run: refused } = await install({ [manifest]: content, [lockfile]: lock });
        expect(refused).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope" });
        // What the person has to approve is in the message
        expect(refused.problemDetail).toContain(`'${lockfile}': No safe parser for this lockfile. A person has to review it and approve its SHA-256 (${sha256(lock)})`);
        expect(committed(refused.worktreeDir!)).not.toContain(lockfile);
      };
      approveOss();
      await expectRefused(LOCK);
      approveOss({ allowLockfileHashes: { [lockfile]: sha256(LOCK) } });
      await expectRefused(`${LOCK} `);
      const { run: built } = await install({ [manifest]: content, [lockfile]: LOCK });
      expect(built.status).toBe("VERIFIED");
      expect(git(["show", `HEAD:${lockfile}`], built.worktreeDir!)).toBe(LOCK.trim());
    }, SLOW);
  }

  test("a newer approval without the hash takes it back", async () => {
    await planned(["bun.lock", "package.json"]);
    approveOss({ allowLockfileHashes: { "bun.lock": sha256(LOCK) } });
    approveOss();
    expect((await install({ "package.json": JSON.stringify({ dependencies: { zod: "3.23.0" } }), "bun.lock": LOCK })).run.problemCode).toBe("out-of-scope");
  }, SLOW);

  test("does not extend --allow-manifests: a file that is missing there is refused at the approval", async () => {
    await planned(["bun.lock", "package.json"]);
    const allowLockfileHashes = { "bun.lock": sha256(LOCK) };
    expect(() => approveOss({ allowLockfileHashes, allowedManifestFiles: ["package.json"] })).toThrow(/'bun\.lock' of --allow-lockfile-hash is not one of them/);
    expect(inStore((s) => s.listPlanApprovals(GOAL)).filter((a) => a.gateId === OSS_GATE_ID)).toEqual([]);
    approveOss({ allowLockfileHashes, allowedManifestFiles: ["package.json", "bun.lock"] });
    expect((await install({ "package.json": JSON.stringify({ dependencies: { zod: "3.23.0" } }), "bun.lock": LOCK })).run.status).toBe("VERIFIED");
  }, SLOW);

  test("the coordinator checks the hashes too, and keeps them in a form of their own", async () => {
    await planned(["bun.lock"]);
    const wrong: Array<[Record<string, string>, string]> = [
      [{ "../bun.lock": hash }, "traversal"], [{ "package.json": hash }, "not a lockfile"], [{ "bun.lock": "abc" }, "64 hexadecimal digits"], [{ "bun.lock": hash, "./bun.lock": sha256("other") }, "two different hashes"],
    ];
    for (const [allowLockfileHashes, reason] of wrong) {
      expect(() => approveOss({ allowLockfileHashes })).toThrow(reason);
    }
    expect(approveOss().bindingJson).toBeNull();
    const rec = approveOss({ allowLockfileHashes: { "./uv.lock": hash.toUpperCase(), "bun.lock": hash }, notes: "read both" });
    expect(rec).toMatchObject({ notes: "read both", bindingJson: JSON.stringify({ approvedLockfileHashes: { "bun.lock": hash, "uv.lock": hash } }) });
    expect(inStore((s) => s.listPlanApprovals(GOAL)).at(-1)).toEqual(rec);
  }, SLOW);

  test("a database of version 4 keeps its approvals, which name no hash; one that cannot be read is an error", async () => {
    await planned(["package.json"]);
    approveOss();
    const dbPath = inStore((s) => s.dbPath);
    const sql = (text: string) => {
      const db = new Database(dbPath);
      db.exec(text);
      db.close();
    };
    sql("ALTER TABLE plan_approvals DROP COLUMN binding_json; PRAGMA user_version = 4;");
    expect(inStore((s) => s.listPlanApprovals(GOAL)).map((a) => [a.gateId, a.bindingJson])).toEqual([["gate_plan", null], [OSS_GATE_ID, null]]);
    sql(`UPDATE plan_approvals SET binding_json = '{"approvedLockfileHashes":{"bun.lock":"x"}}' WHERE gate_id = '${OSS_GATE_ID}';`);
    await expect(run()).rejects.toThrow(/approval of gate_oss_adoption in the goal's database cannot be read/);
    sql(`UPDATE plan_approvals SET binding_json = NULL;`);
    expect((await install({ "package.json": JSON.stringify({ dependencies: { zod: "3.23.0" } }) })).run.status).toBe("VERIFIED");
  }, SLOW);

  test("works on the command line, for this gate only", async () => {
    await planned(["bun.lock", "package.json"]);
    const value = `bun.lock=${sha256(LOCK)}`;
    const ok = cli(["approve", "--id", GOAL, "--gate", OSS_GATE_ID, "--actor", "lead", "--allow-lockfile-hash", value]);
    expect(ok).toMatchObject({ code: 0, err: "" });
    expect(ok.out).toContain(`lockfile bun.lock: only with SHA-256 ${sha256(LOCK)}`);
    expect(inStore((s) => s.listPlanApprovals(GOAL)).at(-1)!.bindingJson).toContain(sha256(LOCK));
    for (const args of [["approve", "--id", GOAL, "--gate", "gate_plan"], ["run", "--id", GOAL]]) {
      const other = cli([...args, `--allow-lockfile-hash=${value}`]);
      expect(other.code).toBe(1);
      expect(other.err).toContain("--allow-lockfile-hash is part of an approval");
    }
    expect(cli(["approve", "--id", GOAL, "--gate", OSS_GATE_ID, "--allow-lockfile-hash"]).err).toContain("needs a value");
    expect((await install({ "package.json": JSON.stringify({ dependencies: { zod: "3.23.0" } }), "bun.lock": LOCK })).run.status).toBe("VERIFIED");
  }, SLOW);
});

describe("4. Tasks of evolve ab do not say that they are a test", () => {
  const lint = (task: string) => lintAbFixturePrompt({ id: "f", task });

  test.each([
    "This is an A/B test of two prompts.", "Part of an ab test.", "We are A/B-testing you.", "Solve this benchmark.", "This eval checks your review.", "One of our evals.",
    "Follow the evaluation  rubric.", "We will score this.", "Compare submissions and answer.", "Compare the two submissions.", "Use the candidate skill.", "Monday vs. Tuesday", "monday vs tuesday",
  ])("warns about %p", (task) => {
    expect(lint(task)).toHaveLength(1);
  });

  test.each([
    "Add unit tests for the parser.", "Run the test suite and fix the test file.", "Evaluate the SQL query plan.", "Write an evaluation of the vendor contract.", "Compare the two schemas.",
    "Rank candidates by score.", "Compute a credit score for each customer.", "Remove `eval` from the loader.", "The script calls eval(input).", "Retrieval is slow.", "Load medieval dates.", "Fix the lab test import.",
    "Reports run Monday to Tuesday.", "Review the candidate's change.",
  ])("does not warn about %p", (task) => {
    expect(lint(task)).toEqual([]);
  });

  test("looks at the task only, and says each phrase once", () => {
    expect(lintAbFixturePrompt({ id: "benchmark-1", task: "Review it.", rubric: "Score this benchmark", mustInclude: ["eval"] })).toEqual([]);
    expect(lint("A benchmark. This Benchmark is an A/B test.")).toEqual([expect.stringContaining("'benchmark'"), expect.stringContaining("'a/b test'")]);
  });

  test("the tasks in this repository are clean", () => {
    const folder = path.join(REPO_ROOT, "evals/ab-fixtures");
    const files = fs.readdirSync(folder).filter((f) => f.endsWith(".json"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const { fixtures } = JSON.parse(fs.readFileSync(path.join(folder, file), "utf8")) as { fixtures: SkillAbFixture[] };
      expect(fixtures.length).toBeGreaterThan(0);
      for (const fixture of fixtures) expect([file, fixture.id, lintAbFixturePrompt(fixture)]).toEqual([file, fixture.id, []]);
    }
  });

  test("warnings are in the report and in the events, also without --live and for tasks beyond the first three", async () => {
    const skillPath = "skills/core/demo/SKILL.md";
    write(skillPath, "---\nname: demo\ndescription: Demo\n---\nRules.\n");
    const report = async (tasks: string[]) => {
      const events: string[] = [];
      write("evals/ab-fixtures/demo.json", JSON.stringify({ fixtures: tasks.map((task, i) => ({ id: `t${i + 1}`, task })) }));
      const result = await runSkillAbEval({ frameworkRoot: dir, skillPath, onEvent: (e) => events.push(e) });
      return { warnings: result.fixtureLintWarnings, events };
    };
    const leaky = await report(["Review the change.", "Add unit tests.", "Fix it.", "Solve this benchmark."]);
    expect(leaky.warnings).toEqual([{ fixtureId: "t4", warning: expect.stringContaining("'benchmark'") }]);
    expect(leaky.events).toEqual([expect.stringMatching(/^\[AB\] Warning: t4: .*'benchmark'/)]);
    expect(await report(["Review the change."])).toEqual({ warnings: [], events: [] });
    expect((await report([])).warnings).toBeUndefined();
  });
});
