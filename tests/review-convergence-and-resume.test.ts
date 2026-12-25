import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findFlagProblems, readEmptyValue, readTieBreakerFlag } from "../src/cli-flags.ts";
import { computeTestClosureDigests, planResumableTestRun, resolveTestCheckpointPath, runBunTestsWithCheckpoint, selectAffectedTestsForRepo } from "../src/affected-tests.ts";
import { type CoordinatorManagedOptions, runFactory } from "../src/factory/orchestrator.ts";
import { RunError } from "../src/factory/problems.ts";
import { ResourceGovernor } from "../src/factory/resource-governor.ts";
import { cameToVerdict, citedFiles, classifyReviewConvergence, type ReviewConvergenceOptions, runReviewTieBreaker, type ReviewTieBreakerOptions } from "../src/factory/review-convergence.ts";
import { BLOCKER_CALIBRATION } from "../src/factory/review-rules.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { openNotes, startFix } from "../src/fix.ts";
import { approveGoalPlan, runGoal } from "../src/goal/coordinator.ts";
import { type DirectFixEngineOptions, runManagedDirectFixGroup } from "../src/goal/engines/direct-fix.ts";
import { injectedFor, runManagedFactoryEngine } from "../src/goal/engines/factory.ts";
import { saveExecutionPlan } from "../src/goal/plan.ts";
import { initGoalScaffold, loadGoalBundle, pinCheckerBlobs, saveVerificationPlan } from "../src/goal/spec.ts";
import { GoalStore } from "../src/goal/store.ts";
import type { GoalPolicyConfig } from "../src/goal/types.ts";
import { loadProject } from "../src/loader.ts";
import { SpendLimitReached } from "../src/spend/limit.ts";
import { runToolCapability } from "../src/tools-runner.ts";
import type { ReviewIssue } from "../src/types.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";
import { git, goodFix, makeRepo, read, removeTempDirs, run, tempDirs, write } from "./helpers/small-fix.ts";

const SLOW = 60_000;
/**
 * A run of the Factory starts hundreds of git processes, one after another. So each one runs in a process of its own, next to
 * the others: with its name in this variable, the file runs only that one, and here.
 */
const HERE = "SDD_TEST_SCENARIO";
function scenario(name: string, body: () => Promise<void>): void {
  const own = process.env[HERE];
  if (own !== undefined) {
    if (own === name) test(name, body, SLOW);
    return;
  }
  test.concurrent(name, async () => {
    const pattern = `${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
    const proc = Bun.spawn([process.execPath, "test", import.meta.path, "-t", pattern], { cwd: REPO_ROOT, env: { ...process.env, [HERE]: name, NO_COLOR: "1", SDD_GLOBAL_STATE_DIR: "" }, stdout: "ignore", stderr: "pipe" });
    const said = await new Response(proc.stderr).text();
    if ((await proc.exited) !== 0 || !said.includes(" 1 pass")) throw new Error(said);
  }, 2 * SLOW);
}
const stateBefore = process.env.SDD_GLOBAL_STATE_DIR;
const stores: GoalStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  process.env.SDD_GLOBAL_STATE_DIR = stateBefore;
  removeTempDirs();
});

function tempDir(files: Record<string, string> = {}): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-converge-")));
  tempDirs.push(dir);
  for (const [file, content] of Object.entries(files)) write(dir, file, content);
  return dir;
}

const issue = (description: string, evidence: string, over: Partial<ReviewIssue> = {}): ReviewIssue => ({ id: "R-1", axis: "standards", severity: "blocking", description, evidence, status: "open", ...over });
const refuses = (...issues: ReviewIssue[]): Partial<WorkerResult> => ({ ok: false, summary: "blocked", failureKind: "defect", issues });
const verdict = (id: string, classification: string, reason = "It is only about style"): Partial<WorkerResult> => ({ rawOutput: `\`\`\`json\n${JSON.stringify({ verdicts: [{ id, classification, reason }] })}\n\`\`\`` });

describe("classifyReviewConvergence", () => {
  const classify = (issues: ReviewIssue[], over: Partial<ReviewConvergenceOptions> = {}) => {
    const result = classifyReviewConvergence({ cycle: 2, issues, priorBlockingIssues: [], changedSinceLastReview: ["src/total.ts"], ...over });
    return { ...result, blocks: result.blocking.map((i) => i.description), reasons: result.downgradedToWarning.map((d) => d.reason) };
  };
  const naming = issue("Rename the helper so that it says what it does", "src/other.ts:4");

  test("the first review may block for anything", () => {
    const issues = [naming, issue("The total ignores refunds", "src/total.ts:1"), issue("Only a remark", "src/x.ts:1", { severity: "warning" })];
    expect(classify(issues, { cycle: 1, changedSinceLastReview: [] })).toMatchObject({ blocking: issues.slice(0, 2), downgradedToWarning: [], repeatedFingerprints: [] });
  });

  test("a repeat review finds nothing new in files that nobody touched", () => {
    const { blocking, downgradedToWarning, reasons, impossibleDemands } = classify([naming]);
    expect([blocking, impossibleDemands]).toEqual([[], []]);
    expect(downgradedToWarning[0].issue).toEqual({ ...naming, severity: "warning" });
    expect(reasons).toEqual(["moving-goalposts: new finding on untouched file(s) in cycle 2"]);
    expect(classify([naming], { changedSinceLastReview: [] }).blocking).toEqual([naming]); // Nobody can tell what changed
  });

  test.each<[string, ReviewIssue]>([
    ["what is not settled yet", issue("Refunds are still ignored in the total", "src/other.ts:9")],
    ["what is not settled yet, somewhere else", issue("The total still ignores refunds here", "src/report.ts:2")],
    ["a regression in a changed file", issue("Rename this", "src/total.ts:3")],
    ["a regression that a changed file causes", issue("src/total.ts now returns text, which breaks this caller", "src/caller.ts:3")],
    ["a security hole", issue("SQL injection through the name", "src/db.ts:3")],
    ["an unauthenticated destructive endpoint", issue("Unauthenticated callers can delete any account.", "src/accounts.ts:14")],
    ["security evidence on an untouched file", issue("Rename guard check", "src/auth.ts:12 (unauthenticated delete)")],
    ["an ambiguous behavioral finding on an untouched file", issue("Discount is applied twice on retry", "src/other.ts:8")],
    ["a spec-axis nit on an untouched file", issue("Cleanup total rounding", "src/other.ts:4", { axis: "spec" })],
    ["a crash", issue("Crash on an empty list", "src/list.ts:3")],
    ["a requirement that is not met", issue("REQ-03 is not implemented", "src/list.ts:3")],
    ["a finding that refers to the spec", issue("Refund rounding does not follow the spec", ".sdd/initiatives/x/spec.md:12", { axis: "spec" })],
    ["a finding that names no file", issue("The reviewer said no", "structured-verdict")],
  ])("%s keeps blocking in a repeat review", (_name, kept) => {
    expect(classify([kept], { priorBlockingIssues: [issue("The total ignores refunds", "src/other.ts:1")], protectedPaths: [".sdd/initiatives/x/spec.md"] }).blocking).toEqual([kept]);
  });

  test("nobody is sent back for what the implementer may not do", () => {
    const scope = { cycle: 1, changedSinceLastReview: [], allowedOutputPaths: ["src/total.ts"], protectedPaths: ["tests/pinned.test.ts"] };
    const pinned = issue("Covers no refunds", "tests/pinned.test.ts:8");
    const outside = issue("Add a test for refunds", "tests/refunds.test.ts");
    const rules = issue("Update .sdd/constitution.md to allow this", ".sdd/constitution.md:3");
    const result = classify([pinned, outside, rules], scope);
    expect(result.blocking).toEqual([]);
    expect(result.impossibleDemands).toEqual(result.downgradedToWarning);
    expect(result.impossibleDemands.map((d) => [d.issue.severity, d.reason.split(":")[0]])).toEqual(Array(3).fill(["warning", "out-of-scope/immutable demand"]));
  });

  test("a finding about the work itself is no impossible demand", () => {
    const scope = { cycle: 1, allowedOutputPaths: ["src/total.ts"], protectedPaths: ["tests/pinned.test.ts"] };
    const kept = [
      issue("Add a test, src/total.ts has none for refunds", "tests/refunds.test.ts"), // Names a file that may change
      issue("The new signature breaks this caller", "src/caller.ts:4"),
      issue("Breaks the rule about personal data", ".sdd/constitution.md:12"),
      issue("Data loss when the file exists", "tests/pinned.test.ts:3"),
    ];
    expect(classify(kept, scope).blocking).toEqual(kept);
  });

  test("a finding that comes back in the same words is noticed", () => {
    const repeated = issue("The total ignores refunds (line 12)", "src/total.ts:12", { id: "R-7" });
    const { blocking, repeatedFingerprints } = classify([repeated, issue("Negative prices are accepted", "src/total.ts:3")], { priorBlockingIssues: [issue("The total ignores refunds (line 9)", "src/total.ts:9")] });
    expect(blocking).toHaveLength(2);
    expect(repeatedFingerprints).toEqual(["src/total.ts|total ignores refunds line"]);
  });

  test("files are found in the ways reviewers write them", () => {
    expect(citedFiles("`src/a.ts:12-14`, ./lib/b.test.tsx#L3 and total.ts:9 (see https://x.io/c.ts)")).toEqual(["src/a.ts", "lib/b.test.tsx", "total.ts"]);
    for (const text of ["and/or e.g. Node.js crashes", "exit=1", "REV-1"]) expect(citedFiles(text)).toEqual([]);
    expect(citedFiles("total.ts")).toEqual(["total.ts"]);
  });
});

describe("runReviewTieBreaker", () => {
  const nit = issue("Name is unclear", "src/a.ts:1");
  const brief = { runId: "r", stage: "s", model: "m", effort: "e", cwd: "/", workerPreamblePath: "p", pointers: [], timeoutMs: 1 };
  const ask = async (answer: Partial<WorkerResult> | Error, over: Partial<ReviewTieBreakerOptions> = {}) => {
    const asked: WorkerBrief[] = [];
    const driver: WorkerDriver = {
      id: "mock",
      dispatch: async (b) => {
        asked.push(b);
        if (answer instanceof Error) throw answer;
        return { ok: true, summary: "", durationMs: 1, ...answer };
      },
    };
    return { asked, ...(await runReviewTieBreaker({ cycle: 2, blocking: [nit], driver, brief, diff: "+const x", ...over })) };
  };

  test("only a clear nit becomes a warning", async () => {
    const real = issue("Refunds are ignored", "src/a.ts:2", { id: "R-1" }); // The other reviewer counts from 1 as well
    const said = { verdicts: [{ id: "R-1", classification: "nit", reason: "Style" }, { id: "R-1#2", classification: "real_defect", reason: "Wrong total" }] };
    const { asked, blocking, downgraded } = await ask({ summary: JSON.stringify(said) }, { blocking: [nit, real] });
    expect(blocking).toEqual([real]);
    expect(downgraded).toEqual([{ issue: { ...nit, severity: "warning" }, reason: "Style" }]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ role: "tie_breaker", accessMode: "readonly" });
    expect(JSON.stringify(asked[0].inlineContext)).toContain("+const x");
  });

  test.each<[string, Partial<WorkerResult> | Error]>([
    ["no JSON", { summary: "All of them are nits" }],
    ["another shape", { summary: '{"verdicts":{"R-1":"nit"}}' }],
    ["an unknown class", verdict("R-1", "maybe")],
    ["no reason", verdict("R-1", "nit", " ")],
    ["both", { summary: JSON.stringify({ verdicts: [{ id: "R-1", classification: "nit", reason: "x" }, { id: "R-1", classification: "real_defect", reason: "y" }] }) }],
    ["a failed call", { ...verdict("R-1", "nit"), ok: false, error: "offline" }],
    ["no money", new SpendLimitReached("Spent it all")],
  ])("%s: everything keeps blocking", async (_name, answer) => {
    expect(await ask(answer)).toMatchObject({ blocking: [nit], downgraded: [] });
  });

  test("it is asked only when it is its turn, and never about security", async () => {
    const severe = issue("Auth bypass for guests", "src/a.ts:1");
    for (const over of [{ tieBreakerEnabled: false }, { cycle: 1 }, { blocking: [severe] }, { driver: null }]) {
      const { asked, blocking } = await ask(verdict("R-1", "nit"), over);
      expect([asked, blocking]).toEqual([[], over.blocking ?? [nit]]);
    }
    await expect(ask(new RunError("merge-refused", "Somebody changed the records"))).rejects.toThrow("Somebody");
  });
});

test("only the findings of a reviewer that came to a verdict can become warnings", () => {
  const found = refuses(issue("Add a test for refunds", "tests/total.test.ts:3")) as WorkerResult;
  expect(cameToVerdict(found)).toBe(true);
  for (const stopped of [{ error: "Timed out", failureKind: "timeout" as const }, { failureKind: "environment" as const }, { unreadable: true }]) expect(cameToVerdict({ ...found, ...stopped })).toBe(false);
});

test("--review-tie-breaker and policy.review_tie_breaker are read exactly, and left out they say nothing", () => {
  expect([{}, { "review-tie-breaker": true }, { "review-tie-breaker": "true" }, { "review-tie-breaker": "false" }].map((flags) => readTieBreakerFlag(flags as Record<string, string | boolean>))).toEqual([undefined, true, true, false]);
  for (const command of ["goal", "fix", "factory"]) {
    expect(findFlagProblems(command, { "review-tie-breaker": "false" })).toEqual([]);
    expect(findFlagProblems(command, { "review-tie-breaker": "off" })).toEqual([expect.stringContaining("Invalid --review-tie-breaker 'off'")]);
  }
  expect(readEmptyValue("fix", "review-tie-breaker")).toBe(""); // Not "on"
  const dir = tempDir();
  const policy = (value: unknown) => {
    write(dir, ".sdd/goals/g/goal.yaml", Bun.YAML.stringify({ schema_version: 1, id: "g", title: "t", goal: "g", expected_outcomes: [{ id: "OUT-1", description: "d", verification_kind: "test" }], policy: { review_tie_breaker: value } }));
    return loadGoalBundle(dir, "g").spec.policy?.review_tie_breaker;
  };
  expect(policy(false)).toBe(false);
  expect(() => policy("no")).toThrow("policy.review_tie_breaker must be true or false");
});

describe("the final reviews of a small fix", () => {
  /** `src/round-<n>.ts` is what the n-th repair changes. */
  async function fix(review: (brief: WorkerBrief, round: number) => Partial<WorkerResult>, options: { judge?: Partial<WorkerResult>; reviewTieBreaker?: boolean } = {}) {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const events: string[] = [];
    let round = 0;
    const done = await run(dir, id, (cwd, brief) => (brief.stage === "fix_cycle" ? write(cwd, `src/round-${++round}.ts`, "export {};\n") : goodFix(cwd)), {
      review: (brief) => (brief.role === "reviewer_spec" ? review(brief, round) : {}),
      other: (brief) => (brief.role === "tie_breaker" ? (options.judge ?? {}) : {}),
      onEvent: (event) => events.push(event),
      reviewTieBreaker: options.reviewTieBreaker,
    });
    const { context } = loadProject(dir, { initiativeId: id });
    return { ...done, context, events, judged: done.briefs.filter((b) => b.role === "tie_breaker") };
  }

  scenario("a new finding about an untouched file no longer stops the second one, and a person still sees it", async () => {
    const { result, briefs, context, events, judged } = await fix((_brief, round) =>
      round === 0 ? refuses(issue("Half cents are cut", "src/total.ts:2")) : refuses(issue("Rename the package", "package.json:1")));
    expect(result).toMatchObject({ status: "PAUSED_AT_GATE", fixCyclesUsed: 1 });
    expect(judged).toEqual([]);
    expect(events.filter((e) => e.startsWith("[CONVERGENCE]"))).toEqual([expect.stringContaining("Downgraded [R-1] to warning (final review): moving-goalposts")]);
    expect(context.issues).toContainEqual(expect.objectContaining({ description: "Rename the package", severity: "warning", status: "open", downgraded_because: expect.stringContaining("cycle 2") }));
    expect(openNotes(context)).toContain("Rename the package (package.json:1)");
    for (const role of ["reviewer_standards", "reviewer_spec"]) expect(briefs.find((b) => b.role === role)!.objective).toContain(BLOCKER_CALIBRATION);
  });

  scenario("what a reviewer found before it was stopped keeps blocking", async () => {
    const { result, events } = await fix((_brief, round) =>
      round === 0 ? refuses(issue("Half cents are cut", "src/total.ts:2")) : { ...refuses(issue("Rename the package", "package.json:1")), failureKind: "timeout", error: "Timed out" });
    expect(result.status).toBe("BLOCKED");
    expect(events.filter((e) => /CONVERGENCE|TIE-BREAKER/.test(e))).toEqual([]);
  });

  const again = () => refuses(issue("The name says too little", "src/total.ts:2"));
  scenario("the second refusal in a row goes to the tie-breaker", async () => {
    const { result, judged, events, context } = await fix(again, { judge: verdict("R-1", "nit") });
    expect(result).toMatchObject({ status: "PAUSED_AT_GATE", fixCyclesUsed: 1 });
    expect(judged).toHaveLength(1);
    expect(events).toContain("[TIE-BREAKER] Downgraded [R-1] to warning: It is only about style");
    expect(result.timeline.find((t) => t.role === "tie_breaker")).toMatchObject({ action: "TIE_BREAKER(final review)", verdict: "PASS" });
    expect(openNotes(context)).toContain("The name says too little (src/total.ts:2)");
  });

  scenario("a real defect keeps blocking", async () => {
    const real = await fix(again, { judge: verdict("R-1", "real_defect") });
    expect(real.result).toMatchObject({ status: "BLOCKED", problem: { code: "repair-gave-up" } });
    expect(real.judged).toHaveLength(2);
  });

  scenario("switched off, the tie-breaker is not asked", async () => {
    const off = await fix(again, { judge: verdict("R-1", "nit"), reviewTieBreaker: false });
    expect(off.result).toMatchObject({ status: "BLOCKED", problem: { code: "repair-gave-up" } });
    expect(off.judged).toEqual([]);
  });
});

describe("a group of a goal", () => {
  const initiativeId = "goal-totals-round";
  /** A goal with one group for `src/total.ts`, whose agents answer what `answer` says. */
  function engine(answer: (brief: WorkerBrief, builds: number) => Partial<WorkerResult> | void, over: { policy?: GoalPolicyConfig; instances?: Record<string, WorkerDriver["id"]> } = {}) {
    process.env.SDD_GLOBAL_STATE_DIR = tempDir();
    const dir = fs.realpathSync(makeRepo());
    git(dir, "switch", "-qc", "goal/totals");
    git(dir, "config", "user.name", "Coordinator");
    git(dir, "config", "user.email", "c@local");
    const store = new GoalStore(dir, loadProject(dir).config.project.id, "totals");
    stores.push(store);
    const now = new Date().toISOString();
    store.upsertRun({
      goalId: "totals", runId: "run1", planRevision: 1, specSha: "s", verificationPlanSha: "v", executionPlanSha: "e", baseBranch: "trunk", baseSha: git(dir, "rev-parse", "HEAD").trim(),
      candidateSha: null, candidateTreeSha: null, verifiedBaseSha: null, initiativeId, worktreeDir: dir, branchName: "goal/totals", status: "EXECUTING", repairsUsed: 0,
      baseRefreshesUsed: 0, spentUsd: 0, limitUsd: 100, problemCode: null, problemDetail: null, createdAt: now, updatedAt: now,
    });
    const calls: Array<{ brief: WorkerBrief; by: string }> = [];
    const events: string[] = [];
    let builds = 0;
    const agent = (by: string) => (brief: WorkerBrief): WorkerResult => {
      calls.push({ brief, by });
      if (brief.role === "implementer") {
        write(
          brief.cwd,
          "src/total.ts",
          `export const attempt = ${++builds};\nexport const total = (prices: number[]) => Math.round(prices.reduce((sum, p) => sum + p * 100, 0)) / 100;\n`,
        );
      }
      return { ok: true, summary: "pass", durationMs: 1, ...answer(brief, builds) };
    };
    const outcome = { id: "OUT-1", description: "Keeps half cents", verification_kind: "test" as const };
    const opts: DirectFixEngineOptions = {
      store, goalRunId: "run1", planRevision: 1, workDir: dir, initiativeId, groupHash: "123abc",
      group: { id: "round", title: "Round", objective: "Round to cents", outcome_ids: [outcome.id], engine: "direct-fix", output_paths: ["src/total.ts"] },
      spec: { schema_version: 1, id: "totals", title: "Totals", goal: "Calculate totals", expected_outcomes: [outcome], policy: over.policy },
      plan: { schema_version: 1, goal_id: "totals", spec_sha: "s", bindings: [{ outcome_id: "OUT-1", verification_kind: "test", pinned_checkers: [{ path: "tests/total.test.ts", blob_sha: "x" }] }] },
      governor: new ResourceGovernor({ stateDir: process.env.SDD_GLOBAL_STATE_DIR, minAvailableMemoryBytes: 0, minFreeDiskBytes: 0 }),
      driverId: "mock", mockHandler: agent("mock"), onEvent: (event) => events.push(event),
      roleDriverInstances: over.instances && Object.fromEntries(Object.entries(over.instances).map(([role, id]): [string, WorkerDriver] => [role, { id, dispatch: async (brief) => agent(role)(brief) }])),
    };
    return { dir, opts, calls, events, roles: () => calls.map((c) => c.brief.role), issues: () => loadProject(dir, { initiativeId }).context.issues ?? [] };
  }

  scenario("direct-fix: one review before the merge, and then only the proofs of the goal are missing", async () => {
    const { opts, roles, dir, calls } = engine(() => {});
    expect(await runManagedDirectFixGroup(opts)).toMatchObject({ status: "READY_FOR_VERIFICATION", repairsUsed: 0 });
    expect(roles()).toEqual(["implementer", "code_reviewer"]);
    expect(calls[1].brief.objective).toContain(BLOCKER_CALIBRATION);
    const { context } = loadProject(dir, { initiativeId });
    expect(context.gates.gate_5_review).toMatchObject({ status: "approved", approvers: [{ actor: "factory:pre_merge_review" }] });
    expect(context.stage).toMatchObject({ current: "runtime_verify", status: "awaiting_gate" });
    expect(await runManagedDirectFixGroup(opts)).toMatchObject({ status: "READY_FOR_VERIFICATION" });
    expect(calls).toHaveLength(2); // Going on from there needs nobody
  });

  scenario("sdd-full keeps its final reviews and the runtime verification", async () => {
    const { opts, roles, dir } = engine(() => {});
    startFix(dir, { id: initiativeId, what: "Round to cents" });
    const file = path.join(dir, ".sdd/initiatives", initiativeId, "context.yaml");
    const context = Bun.YAML.parse(fs.readFileSync(file, "utf8")) as { initiative: { change_tier: string }; tasks: Array<{ output_paths: string[] }>; checks: Record<string, unknown> };
    context.initiative.change_tier = "partial_rerun";
    context.tasks[0].output_paths = ["src/total.ts"];
    for (const check of ["explainer", "interviewer", "spec", "planner"]) context.checks[check] = { status: "pass", ran_at: "2026-01-01T00:00:00.000Z" };
    fs.writeFileSync(file, Bun.YAML.stringify(context, null, 2));
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "planned");
    expect(await runManagedFactoryEngine(opts)).toMatchObject({ status: "READY_FOR_VERIFICATION" });
    expect(roles().filter((role) => role !== "stage_reviewer")).toEqual(["implementer", "code_reviewer", "reviewer_standards", "reviewer_spec", "verifier"]);
  });

  const nitpicks = (brief: WorkerBrief) => (brief.role === "code_reviewer" ? refuses(issue("The name says too little", "src/total.ts:1")) : undefined);

  scenario("the reviewer's second refusal goes to an agent of the other vendor, and a nit is merged as a warning", async () => {
    const { opts, calls, issues, events } = engine((brief) => (brief.role === "tie_breaker" ? verdict("R-1", "nit") : nitpicks(brief)), { instances: { implementer: "claude-cli", code_reviewer: "codex-cli" } });
    expect(await runManagedDirectFixGroup(opts)).toMatchObject({ status: "READY_FOR_VERIFICATION", repairsUsed: 1 });
    expect(calls.map((c) => [c.brief.role, c.by])).toEqual([["implementer", "implementer"], ["code_reviewer", "code_reviewer"], ["implementer", "implementer"], ["code_reviewer", "code_reviewer"], ["tie_breaker", "implementer"]]);
    expect(JSON.stringify(calls[4].brief.inlineContext)).toContain("+export const attempt = 2;");
    expect(issues().map((i) => [i.id, i.severity, i.status])).toEqual([["PREMERGE:T-01:2.W1", "warning", "open"]]); // What was settled is in the archive
    expect(events).toContain("[TIE-BREAKER] Downgraded [R-1] to warning: It is only about style");
    expect(opts.store.listEffects("run1").map((e) => e.metadata.role)).toContain("tie_breaker"); // Counted like every call
  });

  test("injectedFor never returns an injected driver whose ID mismatches the selected vendor", () => {
    const stub = (id: WorkerDriver["id"]): WorkerDriver => ({ id, dispatch: async () => ({ ok: true, summary: "", durationMs: 1 }) });
    const codex = stub("codex-cli");
    const claude = stub("claude-cli");
    expect(injectedFor({ code_reviewer: codex, tie_breaker: codex }, "tie_breaker", "claude-cli")).toBeUndefined();
    expect(injectedFor({ implementer: claude, code_reviewer: codex, tie_breaker: codex }, "tie_breaker", "claude-cli")).toBe(claude);
    expect(injectedFor({ implementer: codex }, "implementer", "claude-cli")).toBeUndefined();
    expect(injectedFor({ tie_breaker: codex }, "tie_breaker", "codex-cli")).toBe(codex);
  });

  scenario("live role overrides with default mock driver still enforce the mechanical test gate", async () => {
    const { opts } = engine(
      (brief) => {
        if (brief.role === "implementer") write(brief.cwd, "src/total.ts", "export const broken = true;\n");
        return undefined;
      },
      { policy: { max_task_repairs: 0 }, instances: { implementer: "claude-cli", code_reviewer: "codex-cli" } },
    );
    const res = await runManagedDirectFixGroup(opts);
    expect(res.status).toBe("BLOCKED");
  });

  scenario("stage 5 forces an uncached full test run after a repair so glob-based regression tests cannot be skipped", async () => {
    const dir = makeRepo();
    write(
      dir,
      "tests/glob-guard.test.ts",
      `import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
test("no forbidden token in src/", () => {
  const srcDir = path.join(import.meta.dir, "../src");
  for (const file of fs.readdirSync(srcDir)) {
    const text = fs.readFileSync(path.join(srcDir, file), "utf8");
    expect(text).not.toContain("FORBIDDEN_SPAWN_SYNC");
  }
});
`,
    );
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "add glob guard");
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "fix");
    // Seed a warm passing checkpoint before the repair introduces a violation in src/total.ts
    const warm = await runToolCapability(dir, "test_runner", { resumeCheckpoint: true });
    expect(warm.ok).toBe(true);
    const managed: CoordinatorManagedOptions = {
      goalRunId: "goal-glob-guard",
      skipPostMergeStageReviews: true,
      preMergeReview: async () => ({ ok: true, summary: "fine" }),
      onCheckpointCommit: (cwd, stage) => void (git(cwd, "add", "-A"), git(cwd, "commit", "-q", "--allow-empty", "-m", stage)),
    };
    const result = await runFactory({
      rootDir: dir,
      initiativeId: id,
      driverId: "mock",
      autonomous: true,
      runTestGate: true,
      coordinatorManaged: managed,
      mockHandler: (brief) => {
        if (brief.stage === "implementation") {
          // Fails tests/total.test.ts so Stage 5 enters fix_cycle
          write(brief.cwd, "src/total.ts", "export const total = () => 0;\n");
        } else {
          // Fixes tests/total.test.ts, but violates tests/glob-guard.test.ts (which has no static import of src/total.ts)
          write(brief.cwd, "src/total.ts", 'export const note = "FORBIDDEN_SPAWN_SYNC";\nexport const total = (prices: number[]) => prices.reduce((sum, p) => sum + p, 0);\n');
        }
        return { ok: true, summary: "done", durationMs: 1 };
      },
    });
    expect(result.status).toBe("BLOCKED");
    expect(result.timeline.filter((t) => t.action.startsWith("TEST_RUNNER_GATE")).every((t) => t.verdict === "FAIL")).toBe(true);
  });

  scenario("policy.review_tie_breaker: false leaves the last word to the reviewer", async () => {
    const { opts, roles } = engine((brief) => (brief.role === "tie_breaker" ? verdict("R-1", "nit") : nitpicks(brief)), { policy: { review_tie_breaker: false, max_task_repairs: 1 } });
    expect(await runManagedDirectFixGroup(opts)).toMatchObject({ status: "BLOCKED", repairsUsed: 1 });
    expect(roles()).not.toContain("tie_breaker");
  });

  scenario("a demand to change a pinned checker is not sent to the implementer", async () => {
    const { opts, roles, issues } = engine((brief) => (brief.role === "code_reviewer" ? refuses(issue("Add a test for refunds", "tests/total.test.ts:3")) : undefined));
    expect(await runManagedDirectFixGroup(opts)).toMatchObject({ status: "READY_FOR_VERIFICATION", repairsUsed: 0 });
    expect(roles()).toEqual(["implementer", "code_reviewer"]);
    expect(issues()).toMatchObject([{ severity: "warning", downgraded_because: expect.stringContaining("out-of-scope/immutable demand") }]);
  });

  scenario("failed tests lead to a repair, which is reviewed before its merge as well", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "fix");
    const reviewed: string[] = [];
    const roles: string[] = [];
    const managed: CoordinatorManagedOptions = {
      goalRunId: "goal-1", skipPostMergeStageReviews: true,
      preMergeReview: async (ctx) => (reviewed.push(ctx.stage), { ok: true, summary: "fine" }),
      onCheckpointCommit: (cwd, stage) => void (git(cwd, "add", "-A"), git(cwd, "commit", "-q", "--allow-empty", "-m", stage)),
    };
    const result = await runFactory({
      rootDir: dir, initiativeId: id, driverId: "mock", autonomous: true, runTestGate: true, coordinatorManaged: managed,
      mockHandler: (brief) => {
        roles.push(brief.role);
        if (brief.stage === "implementation") write(brief.cwd, "src/total.ts", "export const total = () => 0;\n");
        else write(brief.cwd, "src/total.ts", "export const total = (prices: number[]) => prices.reduce((sum, p) => sum + p, 0);\n");
        return { ok: true, summary: "done", durationMs: 1 };
      },
    });
    expect(result).toMatchObject({ status: "DONE" });
    expect(roles).toEqual(["implementer", "implementer"]);
    expect(reviewed).toEqual(["implementation", "fix_cycle"]);
    expect(result.timeline.filter((t) => t.action.startsWith("TEST_RUNNER_GATE")).map((t) => t.verdict)).toEqual(["FAIL", "PASS"]);
  });

  scenario("a whole goal ends VERIFIED after one implementer and one reviewer", async () => {
    process.env.SDD_GLOBAL_STATE_DIR = tempDir();
    const dir = fs.realpathSync(makeRepo());
    git(dir, "config", "user.name", "Person");
    git(dir, "config", "user.email", "p@local");
    write(dir, "checks/total.ts", 'import { total } from "../src/total.ts";\nconst ok = total([1.005, 1.005]) === 2.01;\nawait Bun.write("report.json", JSON.stringify({ executed: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0, executedIds: ["total"], failedIds: ok ? [] : ["total"], skippedIds: [] }));\nprocess.exit(ok ? 0 : 1);\n');
    initGoalScaffold(dir, { id: "totals", title: "Totals", goal: "Keep half cents", baseBranch: "trunk", outcomes: [{ id: "OUT-1", description: "Keeps half cents", verification_kind: "test", min_tests_executed: 1 }] });
    const { verificationPlanSha } = saveVerificationPlan(dir, "totals", [{
      outcome_id: "OUT-1", verification_kind: "test", argv: [process.execPath, "checks/total.ts"], test_ids: ["total"], min_tests_executed: 1,
      reporter: { kind: "json-summary", output_path: "report.json" }, pinned_checkers: pinCheckerBlobs(dir, ["checks/total.ts"]),
    }]);
    const { spec, specSha } = loadGoalBundle(dir, "totals");
    saveExecutionPlan(dir, "totals", {
      schema_version: 1, goal_id: "totals", spec_sha: specSha, verification_plan_sha: verificationPlanSha, delivery_mode: "local_handoff",
      groups: [{ id: "round", title: "Round", engine: "direct-fix", objective: "Round to cents", output_paths: ["src/total.ts"], outcome_ids: ["OUT-1"] }],
    }, spec, specSha, verificationPlanSha);
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "goal");
    const roles: string[] = [];
    const go = () => runGoal({
      rootDir: dir, goalId: "totals", driverId: "mock", governor: new ResourceGovernor({ minAvailableMemoryBytes: 0, minFreeDiskBytes: 0 }),
      mockHandler: (brief) => {
        roles.push(brief.role);
        if (brief.role === "implementer") write(brief.cwd, "src/total.ts", read(brief.cwd, "src/total.ts").replace("Math.floor", "Math.round"));
        return { ok: true, summary: "pass", durationMs: 1, issues: [] };
      },
    });
    expect((await go()).run.status).toBe("PLAN_GATE");
    await approveGoalPlan({ rootDir: dir, goalId: "totals", actor: "lead" });
    expect((await go()).run).toMatchObject({ status: "VERIFIED", repairsUsed: 0 });
    expect(roles).toEqual(["implementer", "code_reviewer"]);
  });
});

describe("tests that go on where they stopped", () => {
  const passes = 'test("ok", () => {});\n';
  const uses = (body: string, imports = "") => `${imports}import { expect, test } from "bun:test";\n${body}`;
  const A = "tests/a.test.ts";
  const B = "tests/b.test.ts";
  const C = "tests/c.test.ts";
  const SUITE = {
    "package.json": "{}",
    "src/lib.ts": "export const one = 1;\n",
    [A]: uses('test("a", () => expect(one).toBeGreaterThan(0));\n', 'import { one } from "../src/lib.ts";\n'),
    [B]: uses('test("b", () => expect(1).toBe(2));\n'),
    [C]: uses(passes),
  };
  const suite = (files: Record<string, string> = {}) => {
    const dir = tempDir({ ...SUITE, ...files });
    const checkpointPath = path.join(tempDir(), "checkpoint.json");
    return { dir, checkpointPath, go: (tests = [A, B, C], opts: { noCache?: boolean; timeoutMs?: number } = {}) => runBunTestsWithCheckpoint(dir, tests, { checkpointPath, ...opts }) };
  };

  test("only what failed or changed runs again", async () => {
    const { dir, checkpointPath, go } = suite();
    expect(await go()).toMatchObject({ ok: false, ran: [A, B, C], failed: [B], skipped: [], exitCode: 1 });
    const saved = JSON.parse(fs.readFileSync(checkpointPath, "utf8"));
    expect(saved).toMatchObject({ version: 1, bunVersion: Bun.version, failed: [B] });
    expect(Object.keys(saved.passed)).toEqual([A, C]);

    expect(await go()).toMatchObject({ ok: false, ran: [B], failed: [B], skipped: [A, C] });
    write(dir, B, uses(passes));
    expect(await go()).toMatchObject({ ok: true, ran: [B], failed: [], skipped: [A, C] });
    write(dir, "src/lib.ts", "export const one = 2;\n");
    expect(await go()).toMatchObject({ ok: true, ran: [A], skipped: [B, C] });
    expect(await go()).toMatchObject({ ok: true, ran: [], skipped: [A, B, C], output: "" });
    write(dir, "package.json", '{"name":"x"}');
    expect(await go()).toMatchObject({ ok: true, ran: [A, B, C], skipped: [] });
    expect(await go([A, B, C], { noCache: true })).toMatchObject({ ran: [A, B, C], skipped: [] });
  }, SLOW);

  test("while the old failure is still there, nothing else runs", async () => {
    const { dir, go } = suite();
    await go();
    write(dir, C, uses(`${passes}// changed\n`));
    expect(await go()).toMatchObject({ ok: false, ran: [B], skipped: [A] });
    write(dir, B, uses(passes));
    expect(await go()).toMatchObject({ ok: true, ran: [B, C], skipped: [A] });
  }, SLOW);

  test("a file that cannot be loaded, or that was stopped, has not passed", async () => {
    const { go, dir, checkpointPath } = suite({ [B]: 'import "./gone.ts";\n', [C]: uses('test("c", () => Bun.sleep(20_000), 30_000);\n') });
    expect(await go([A, B])).toMatchObject({ ok: false, failed: [B] });
    expect(await go([A], {})).toMatchObject({ ok: true }); // An error that belongs to no test leaves open whose it was
    expect(await go([C], { timeoutMs: 700 })).toMatchObject({ ok: false, timedOut: true, failed: [C], exitCode: 124 });
    expect(planResumableTestRun(dir, [A, B, C], { checkpointPath })).toMatchObject({ skippedPassed: [A], failedFirst: [B, C], toRun: [B, C] });
  }, SLOW);

  test("what depends on a test counts: named programs, aliases, data, and nothing written for people", () => {
    const { dir } = suite({
      "tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
      "tool.ts": '#!/usr/bin/env bun\nimport "./src/deep.ts";\n', "src/deep.ts": "export {};\n", "data/rows.json": "[]", "docs/foo.md": "# Foo\n",
      [B]: uses('test("b", () => void Bun.spawnSync(["bun", "tool.ts"]));\n'),
      [C]: uses('test("c", () => expect(one).toBe(1));\n', 'import { one } from "@/lib";\n'),
    });
    const digests = () => computeTestClosureDigests(dir, [A, B, C]);
    const changedBy = (file: string, content: string) => {
      const before = digests();
      expect(before.fallbackFull).toBe(false);
      write(dir, file, content);
      const after = digests();
      return [A, B, C].filter((test) => before.digests.get(test) !== after.digests.get(test));
    };
    expect(changedBy("docs/foo.md", "# Bar\n")).toEqual([]);
    expect(changedBy("src/deep.ts", "export const x = 1;\n")).toEqual([B]);
    expect(changedBy("src/lib.ts", "export const one = 3;\n")).toEqual([A, C]);
    expect(changedBy("data/rows.json", "[1]")).toEqual([A, B, C]);
    expect(changedBy("tests/helpers/db.ts", "export {};\n")).toEqual([A, B, C]);
  });

  test("a checkpoint that cannot be trusted is ignored, and it is kept outside the files of the project", async () => {
    const { dir, checkpointPath, go } = suite({ [B]: uses(passes) });
    await go();
    const saved = JSON.parse(fs.readFileSync(checkpointPath, "utf8"));
    for (const broken of ["{", "null", "[]", JSON.stringify({ ...saved, globalDigest: "other" }), JSON.stringify({ ...saved, bunVersion: "0" }), JSON.stringify({ ...saved, passed: [] })]) {
      fs.writeFileSync(checkpointPath, broken);
      expect(planResumableTestRun(dir, [A, B, C], { checkpointPath }).toRun).toEqual([A, B, C]);
    }
    expect(resolveTestCheckpointPath(dir)).toStartWith(os.tmpdir());
    git(dir, "init", "-q");
    expect(resolveTestCheckpointPath(dir)).toBe(path.join(dir, ".git/sdd-test-checkpoint.json"));
    expect(resolveTestCheckpointPath(path.join(dir, "src"))).toMatch(/\.git\/sdd-test-checkpoint-[0-9a-f]{12}\.json$/);
  }, SLOW);

  test("test_runner goes on from the checkpoint only when it is told to, and only for a plain `bun test`", async () => {
    const { dir } = suite({ [B]: uses(passes) });
    git(dir, "init", "-q");
    const gate = (command: string, opts: { resumeCheckpoint?: boolean; noCache?: boolean } = {}) => {
      write(dir, ".sdd/tools.yaml", JSON.stringify({ capabilities: { test_runner: { kind: "cli", command } } }));
      return runToolCapability(dir, "test_runner", opts);
    };
    const resumed = { resumeCheckpoint: true };
    expect((await gate("bun test", resumed)).outputTail).toContain("across 3 files");
    const again = await gate("bun test", resumed);
    expect(again).toMatchObject({ ran: true, ok: true, command: "bun test", outputTail: "3 test files not run again: passed before with the same files." });
    expect((await gate("bun test", { ...resumed, noCache: true })).outputTail).toContain("across 3 files");
    expect((await gate("bun test")).outputTail).toContain("across 3 files");
    for (const command of ["bun test -t ok", "bun test tests/a.test.ts", "bun test && true"]) {
      await gate(command, resumed);
      expect((await gate(command, resumed)).outputTail).not.toContain("not run again");
    }
  }, SLOW);

  test("a change of documentation does not run everything, but a rule for agents does", () => {
    const { dir } = suite({ "docs/foo.md": "", "docs/used.md": "", [B]: uses('test("b", () => void Bun.file("docs/used.md"));\n') });
    const select = (...changedFiles: string[]) => selectAffectedTestsForRepo(dir, { changedFiles });
    expect(select("docs/foo.md", "README.md", "CHANGELOG.md", "docs/img/a.png")).toMatchObject({ tests: [], fallbackFull: false });
    expect(select("docs/used.md")).toMatchObject({ tests: [B], fallbackFull: false });
    expect(select("docs/foo.md", "src/lib.ts")).toMatchObject({ tests: [A], fallbackFull: false });
    for (const rule of [".sdd/constitution.md", ".sdd/truth-map.md", "skills/x/SKILL.md"]) expect(select(rule).fallbackFull).toBe(true);
  });
});
