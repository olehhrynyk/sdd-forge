import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveWorktreesDir } from "../src/factory/concurrency.ts";
import { type CoordinatorManagedOptions, type ManagedPreMergeReviewContext, runFactory, type RunFactoryOptions } from "../src/factory/orchestrator.ts";
import { holdBackUserFiles, listHeldUserFiles } from "../src/factory/user-changes.ts";
import type { FactoryRunResult, WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { createVcsAdapter } from "../src/factory/vcs/index.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { readSpend } from "../src/spend/ledger.ts";
import type { MeteredBrief } from "../src/spend/meter.ts";
import type { SddContext } from "../src/types.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const RUN = "goal-shop-7";
let repo: string;
let state: string;
let previousState: string | undefined;

beforeEach(() => {
  previousState = process.env.SDD_GLOBAL_STATE_DIR;
  state = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-seam-state-"));
  process.env.SDD_GLOBAL_STATE_DIR = state;
});

afterEach(() => {
  if (previousState === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = previousState;
  for (const dir of [repo, state]) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const result = runCommand(["git", ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.toString().trim();
}

const read = (file: string, dir = repo) => fs.readFileSync(path.join(dir, file), "utf8");
const write = (dir: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};
const taskWorktrees = () => (fs.existsSync(resolveWorktreesDir()) ? fs.readdirSync(resolveWorktreesDir()) : []);
const issues = () => (loadProject(repo).context.issues ?? []) as Array<{ id: string; status: string; description: string }>;

/** The coordinator's worktree: a project whose plan is approved, on a branch of its own. */
function project(change: (context: SddContext) => void = () => {}, tasks = 1) {
  repo = createTempStarterRepo("sdd-seam-");
  const { context } = loadProject(repo);
  context.stage = { ...context.stage, current: "implementation", status: "in_progress" };
  for (const id of ["gate_2_requirements", "gate_3_spec", "gate_4_plan", "gate_5_review"]) context.gates[id].status = "approved";
  context.gates.gate_6_promote = { mode: "human", status: "pending", approvers: [] };
  context.tasks = Array.from({ length: tasks }, (_, i) => ({
    id: `T-0${i + 1}`, title: "Write output", slice_type: "vertical_slice", seam: `output-${i}`, status: "ready",
    blocked_by: [], output_paths: [`src/output-${i}.ts`], acceptance_criteria: ["ok"], spec_refs: [],
  }));
  change(context);
  write(repo, ".sdd/context.yaml", Bun.YAML.stringify(context, null, 2));
  git(repo, "init", "-qb", "goal/shop-7");
  git(repo, "config", "user.name", "Coordinator");
  git(repo, "config", "user.email", "coordinator@local");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "start");
}

type Answer = (brief: WorkerBrief) => Partial<WorkerResult> | void | Promise<Partial<WorkerResult> | void>;
const agents = (answer: Answer, id: WorkerDriver["id"] = "mock"): WorkerDriver => ({
  id,
  dispatch: async (brief) => ({ ok: true, summary: `ok ${brief.stage}`, durationMs: 1, ...(await answer(brief)) }),
});
/** Writes what each task and each repair declares. */
const builder: Answer = ({ role, taskId, cwd, stage }) => {
  if (role === "implementer") write(cwd, `src/output-${Number((taskId ?? "T-01").slice(-1)) - 1}.ts`, `export const by = "${stage}";\n`);
};
const no = (description: string): Partial<WorkerResult> => ({
  ok: false, summary: description, failureKind: "defect", issues: [{ id: "S-1", axis: "spec", severity: "blocking", description, evidence: "src/output-0.ts:1", status: "open" }],
});

let checkpoints: string[];
function run(answer: Answer | WorkerDriver, managed: Partial<CoordinatorManagedOptions> = {}, options: Partial<RunFactoryOptions> = {}): Promise<FactoryRunResult> {
  checkpoints = [];
  return runFactory({
    rootDir: repo,
    driver: typeof answer === "function" ? agents(answer) : answer,
    enforceStageGatekeepers: false,
    coordinatorManaged: {
      goalRunId: RUN,
      onCheckpointCommit: (dir, stage, message) => {
        checkpoints.push(stage);
        git(dir, "add", "-A");
        git(dir, "commit", "-q", "--allow-empty", "-m", `${stage}: ${message}`);
      },
      ...managed,
    },
    ...options,
  });
}

describe("a run under a coordinator", () => {
  test("keeps the goal's run id, works one at a time, and stops at gate 6 without promoting anything", async () => {
    project(() => {}, 3);
    const vcs = createVcsAdapter({ provider: "local-git", base_branch: "main" });
    const vcsCalls: string[] = [];
    for (const name of ["ensureChangePr", "commitStage", "postComment", "recordApproval", "mergePr"] as const) {
      Object.assign(vcs, { [name]: () => { vcsCalls.push(name); return null; } });
    }
    let running = 0;
    let most = 0;
    const seen: WorkerBrief[] = [];
    const result = await run(async (brief) => {
      seen.push(brief);
      most = Math.max(most, ++running);
      await Bun.sleep(5);
      running--;
      return builder(brief);
    }, {}, { vcsAdapter: vcs, autonomous: true, selfImprove: true, scoutSkills: true, enforceDiffScope: false, initiativeWorktree: true });

    expect(result).toMatchObject({ status: "DONE", runId: RUN });
    expect(new Set(seen.map((b) => b.runId))).toEqual(new Set([RUN]));
    expect(most).toBe(1);
    expect(seen.map((b) => b.taskId).filter(Boolean)).toEqual(["T-01", "T-02", "T-03"]);
    expect(seen.filter((b) => b.role === "implementer").every((b) => path.dirname(b.cwd) === resolveWorktreesDir())).toBe(true);
    expect(seen.filter((b) => b.role !== "implementer").every((b) => b.cwd === repo)).toBe(true);

    expect(vcsCalls).toEqual([]);
    expect(result.pullRequest).toBeUndefined();
    expect(result.selfImprove).toBeUndefined();
    expect(result.timeline.at(-1)?.action).toBe("READY_FOR_VERIFICATION");
    const { context } = loadProject(repo);
    expect(context.gates.gate_6_promote).toMatchObject({ status: "pending", approvers: [] });
    expect(context.stage.current).toBe("runtime_verify");
    expect(context.pull_request).toBeUndefined();
    expect(context.skill_scout).toBeUndefined();
    expect(fs.existsSync(path.join(repo, ".sdd/prs"))).toBe(false);
    expect(fs.readdirSync(path.join(repo, ".sdd/audit")).filter((f) => f.startsWith("approval-package-gate_6"))).toEqual([]);

    // The candidate can be frozen as it is
    expect(checkpoints.at(-1)).toBe("ready_for_verification");
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(git(repo, "branch", "--show-current")).toBe("goal/shop-7");
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
    expect(taskWorktrees()).toEqual([]);

    // Starting it again changes nothing
    const again = await run(() => { throw new Error("nobody is needed"); });
    expect(again).toMatchObject({ status: "DONE", runId: RUN, stepsExecuted: 0 });
  }, 60_000);

  test("holds nothing back, and forgets what an earlier run held", async () => {
    project();
    write(repo, "left-over.txt", "x");
    holdBackUserFiles(repo);
    expect(listHeldUserFiles(repo)).toEqual(["left-over.txt"]);
    expect((await run(builder)).status).toBe("DONE");
    expect(listHeldUserFiles(repo)).toEqual([]);
    expect(git(repo, "ls-files", "left-over.txt")).toBe("left-over.txt");
  }, 60_000);

  test("a checkpoint that cannot be committed ends the run with its error", async () => {
    project();
    const failing = { onCheckpointCommit: (_dir: string, stage: string) => { if (stage === "ready_for_verification") throw new Error("the hook refused"); } };
    await expect(run(builder, failing)).rejects.toThrow("the hook refused");
  }, 60_000);

  test("needs a git repository, and never falls back to editing in place", async () => {
    project();
    fs.rmSync(path.join(repo, ".git"), { recursive: true });
    expect(await run(() => { throw new Error("nobody may start"); })).toMatchObject({ status: "BLOCKED", problem: { code: "environment" } });
  }, 60_000);

  test("an implementer that changes nothing did not do its task, also a mock without files on disk", async () => {
    project();
    const reviews: string[] = [];
    const result = await run(() => {}, { preMergeReview: async (c) => { reviews.push(c.taskId); return { ok: true, summary: "fine" }; } }, { verifyOutputFilesOnDisk: false });
    expect(result).toMatchObject({ status: "BLOCKED", problem: { code: "no-change", stage: "implementation" } });
    expect(loadProject(repo).context.tasks[0].status).toBe("ready");
    expect(reviews).toEqual([]);
  }, 60_000);
});

describe("the review before the merge", () => {
  test("sees the exact tree, committed and uncommitted, and exactly that is merged", async () => {
    project();
    const reviews: ManagedPreMergeReviewContext[] = [];
    let headAtReview = "";
    const result = await run((brief) => {
      builder(brief);
      if (brief.role === "implementer") {
        git(brief.cwd, "add", "-A");
        git(brief.cwd, "commit", "-qm", "mine");
        write(brief.cwd, "src/output-0.ts", "export const final = true;\n");
      }
    }, {
      preMergeReview: async (c) => {
        reviews.push(c);
        headAtReview = git(repo, "rev-parse", "HEAD");
        expect(fs.existsSync(path.join(repo, "src/output-0.ts"))).toBe(false);
        expect(read("src/output-0.ts", c.workDir)).toBe("export const final = true;\n");
        return { ok: true, summary: "clean" };
      },
    });
    expect(result.status).toBe("DONE");
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ taskId: "T-01", stage: "implementation", baseSha: headAtReview, changedFiles: ["src/output-0.ts"], outputPaths: ["src/output-0.ts"] });
    const merge = git(repo, "log", "--merges", "--format=%H", "-1");
    expect(git(repo, "rev-parse", `${merge}^2^{tree}`)).toBe(reviews[0].reviewedTreeSha);
    expect(git(repo, "show", `${merge}:src/output-0.ts`)).toBe("export const final = true;");
    expect(result.timeline.find((t) => t.action === "PRE_MERGE_REVIEW(T-01)")?.verdict).toBe("PASS");
  }, 60_000);

  test("a refused task is repaired where it is, and what was refused never reaches the branch", async () => {
    project();
    const repairs: Array<{ taskId: string; stage: string; reason: string }> = [];
    const briefs: WorkerBrief[] = [];
    const result = await run((brief) => {
      if (brief.role !== "implementer") return;
      briefs.push(brief);
      const file = "src/output-0.ts";
      if (briefs.length > 1) expect(read(file, brief.cwd)).toBe("bad\n");
      write(brief.cwd, file, briefs.length > 1 ? "good\n" : "bad\n");
    }, {
      preMergeReview: async ({ workDir }) =>
        read("src/output-0.ts", workDir) === "bad\n" ? { ok: false, summary: "no", blockingFindings: ["It says bad"] } : { ok: true, summary: "yes" },
      consumeRepair: (ctx) => { repairs.push(ctx); return { allowed: true, used: 1, max: 3 }; },
    });
    expect(result).toMatchObject({ status: "DONE", fixCyclesUsed: 1 });
    expect(read("src/output-0.ts")).toBe("good\n");
    expect(repairs).toEqual([{ taskId: "T-01", stage: "implementation", reason: "It says bad" }]);
    expect(briefs.map((b) => b.stage)).toEqual(["implementation", "wave_fix:wave_1"]);
    expect(briefs[1].cwd).toBe(briefs[0].cwd);
    expect(briefs[1].objective).toContain("1. It says bad");
    expect(git(repo, "log", "--all", "--format=%H", "-S", "bad", "--", "src/output-0.ts")).toBe("");
    expect(issues().filter((i) => i.status === "open")).toEqual([]);
    expect(result.timeline.filter((t) => t.taskId === "T-01" && t.role === "implementer").map((t) => [t.verdict, t.problem?.code])).toEqual([["FAIL", "review-blocked"], ["PASS", undefined]]);
  }, 60_000);

  test("without a repair left the run gives up, keeps the work aside, and the next run knows what was wrong", async () => {
    project();
    const refuse = { ok: false, summary: "It leaks" };
    const result = await run(builder, { preMergeReview: async () => refuse, consumeRepair: () => ({ allowed: false, used: 3, max: 3 }) });
    expect(result).toMatchObject({ status: "BLOCKED", problem: { code: "repair-gave-up", stage: "implementation" } });
    expect(result.blockedReason).toContain("(3/3)");
    expect(result.blockedReason).toContain("It leaks");
    expect(fs.existsSync(path.join(repo, "src/output-0.ts"))).toBe(false);
    expect(loadProject(repo).context.tasks[0].status).toBe("ready");
    expect(issues()).toMatchObject([{ id: "PREMERGE:T-01:1.1", status: "open", description: "It leaks" }]);
    expect(taskWorktrees()).toHaveLength(1);

    // Same run id, and the branch of the first attempt still exists
    const objectives: string[] = [];
    const next = await run((b) => { if (b.role === "implementer") objectives.push(b.objective); return builder(b); }, { preMergeReview: async () => ({ ok: true, summary: "ok" }) });
    expect(next.status).toBe("DONE");
    expect(objectives[0]).toContain("It leaks");
    expect(issues().filter((i) => i.status === "open")).toEqual([]);
  }, 60_000);

  test("its own limit ends the repairs when the coordinator has none", async () => {
    project();
    let calls = 0;
    const result = await run(({ role, cwd }) => { if (role === "implementer") write(cwd, "src/output-0.ts", `${++calls}\n`); }, { preMergeReview: async () => ({ ok: true, summary: "but", blockingFindings: ["still wrong"] }) });
    expect(result.problem?.code).toBe("repair-gave-up");
    expect(calls).toBe(1 + (loadProject(repo).config.factory?.max_fix_cycles ?? 3));
    expect(fs.existsSync(path.join(repo, "src/output-0.ts"))).toBe(false);
  }, 60_000);

  test("a review that fails to take place merges nothing and keeps the finished work", async () => {
    project();
    await expect(run(builder, { preMergeReview: async () => { throw new Error("reviewer is not available"); } })).rejects.toThrow("reviewer is not available");
    expect(fs.existsSync(path.join(repo, "src/output-0.ts"))).toBe(false);
    expect(read("src/output-0.ts", path.join(resolveWorktreesDir(), taskWorktrees()[0]))).toContain("implementation");
  }, 60_000);

  test("files that change during their review are not merged", async () => {
    project();
    const result = await run(builder, { preMergeReview: async ({ workDir }) => { write(workDir, "src/output-0.ts", "something else\n"); return { ok: true, summary: "ok" }; } });
    expect(result).toMatchObject({ status: "BLOCKED", problem: { code: "out-of-scope" } });
    expect(fs.existsSync(path.join(repo, "src/output-0.ts"))).toBe(false);
  }, 60_000);
});

/** Who asks for each kind of repair, and what the coordinator is told about it. */
const repairCases = [
  { name: "a wave", stage: "wave_fix:wave_1", taskId: "wave-1-fix", at: "implementation", options: { reviewEveryPhase: true }, complains: (b: WorkerBrief) => b.stage === "phase_review:wave_1" },
  { name: "Stage 5", stage: "fix_cycle", taskId: "review-fix", at: "validation", options: {}, complains: (b: WorkerBrief) => b.role === "reviewer_spec" },
  { name: "the runtime verification", stage: "verify_fix", taskId: "verify-fix", at: "runtime_verify", options: {}, complains: (b: WorkerBrief) => b.role === "verifier" },
] as const;

for (const { name, stage, taskId, at, options, complains } of repairCases) {
  describe(`a repair for ${name}`, () => {
    const file = "src/output-0.ts";
    /** The first version is wrong, the first repair is bad, the second good. */
    function worker(repairs: WorkerBrief[]): Answer {
      return (brief) => {
        if (complains(brief) && read(file) !== "good\n") return no("The total is wrong");
        if (brief.role !== "implementer") return;
        if (brief.taskId === "T-01") write(brief.cwd, file, "wrong\n");
        else {
          repairs.push(brief);
          write(brief.cwd, file, repairs.length > 1 ? "good\n" : "bad\n");
        }
      };
    }
    const review = async ({ workDir }: ManagedPreMergeReviewContext) => (read(file, workDir) === "bad\n" ? { ok: false, summary: "Half a repair" } : { ok: true, summary: "ok" });

    test("is made and reviewed outside the coordinator's worktree, and merged only when it passes", async () => {
      project();
      const repairs: WorkerBrief[] = [];
      const charged: string[] = [];
      const seen: string[] = [];
      const result = await run(worker(repairs), {
        preMergeReview: async (c) => {
          seen.push(`${c.taskId} ${c.stage}`);
          if (c.taskId !== "T-01") expect(read(file)).toBe("wrong\n");
          return review(c);
        },
        consumeRepair: (c) => { charged.push(`${c.stage}: ${c.reason}`); return { allowed: true, used: charged.length, max: 5 }; },
      }, options);
      expect(result.status).toBe("DONE");
      expect(read(file)).toBe("good\n");
      expect(seen).toEqual(["T-01 implementation", `${taskId} ${stage}`, `${taskId} ${stage}`]);
      expect(repairs.every((b) => path.dirname(b.cwd) === resolveWorktreesDir())).toBe(true);
      // One for each repair that started
      expect(charged).toHaveLength(2);
      expect(charged[0]).toContain("The total is wrong");
      expect(charged[1]).toBe(`${stage}: Half a repair`);
      expect(git(repo, "log", "--all", "--format=%H", "-S", "bad", "--", file)).toBe("");
      expect(git(repo, "status", "--porcelain")).toBe("");
      expect(taskWorktrees()).toEqual([]);
    }, 60_000);

    test("is not merged when it is refused and no repair is left", async () => {
      project();
      let left = 1;
      const result = await run(worker([]), { preMergeReview: review, consumeRepair: () => ({ allowed: left-- > 0, used: 1, max: 1 }) }, options);
      expect(result).toMatchObject({ status: "BLOCKED", problem: { code: "repair-gave-up", stage: at } });
      expect(result.blockedReason).toContain("Half a repair");
      expect(read(file)).toBe("wrong\n");
    }, 60_000);

    test("does not start without an allowance, and may not change nothing", async () => {
      project();
      const repairs: WorkerBrief[] = [];
      const refused = await run(worker(repairs), { consumeRepair: () => ({ allowed: false, used: 2, max: 2 }) }, options);
      expect(refused).toMatchObject({ status: "BLOCKED", problem: { code: "repair-gave-up", stage: at } });
      expect(repairs).toEqual([]);

      fs.rmSync(repo, { recursive: true, force: true });
      project();
      const idle = await run((b) => (b.role === "implementer" && b.taskId !== "T-01" ? {} : worker([])(b)), {}, options);
      expect(idle).toMatchObject({ status: "BLOCKED", problem: { code: "no-change", stage: at } });
    }, 60_000);
  });
}

describe("what no edit may touch", () => {
  const checker = "tests/checks/total.test.ts";

  test("a pinned checker, even when the task declares it, and even when the change was committed", async () => {
    project((context) => { context.tasks[0].output_paths = ["src/output-0.ts", "tests/**"]; });
    write(repo, checker, "expect(total).toBe(3);\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "checker");
    let reviewed = 0;
    const result = await run((brief) => {
      builder(brief);
      if (brief.role !== "implementer") return;
      write(brief.cwd, checker, "expect(true).toBe(true);\n");
      git(brief.cwd, "add", "-A");
      git(brief.cwd, "commit", "-qm", "mine");
    }, { extraProtectedPaths: [checker], preMergeReview: async () => { reviewed++; return { ok: true, summary: "ok" }; } });
    expect(result).toMatchObject({ status: "BLOCKED", problem: { code: "out-of-scope" } });
    expect(result.blockedReason).toContain(checker);
    expect(read(checker)).toBe("expect(total).toBe(3);\n");
    expect(fs.existsSync(path.join(repo, "src/output-0.ts"))).toBe(false);
    expect(reviewed).toBe(0);
  }, 60_000);

  test("the same in a repair, and the state of the project", async () => {
    for (const forbidden of [checker, ".sdd/context.yaml"]) {
      if (repo) fs.rmSync(repo, { recursive: true, force: true });
      project();
      write(repo, checker, "expect(total).toBe(3);\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "checker");
      const result = await run((brief) => {
        if (brief.role === "reviewer_spec") return no(`Wrong, see ${checker}:1`);
        builder(brief);
        if (brief.role === "implementer" && brief.taskId !== "T-01") fs.appendFileSync(path.join(brief.cwd, forbidden), "# edited\n");
      }, { extraProtectedPaths: [checker] });
      expect(result).toMatchObject({ status: "BLOCKED", problem: { code: "out-of-scope", stage: "validation" } });
      expect(result.blockedReason).toContain(`protected path '${forbidden}'`);
      expect(read(checker)).toBe("expect(total).toBe(3);\n");
    }
  }, 60_000);

  test("a verified file that has nothing to do with the finding: the repair has to put it back", async () => {
    project(() => {}, 2);
    const repairs: WorkerBrief[] = [];
    const result = await run((brief) => {
      if (brief.role === "reviewer_spec" && repairs.length === 0) return no("The total is wrong");
      if (brief.role !== "implementer") return;
      if (brief.taskId) return builder(brief);
      repairs.push(brief);
      const verified = read("src/output-1.ts");
      write(brief.cwd, "src/output-0.ts", "repaired\n");
      write(brief.cwd, "src/output-1.ts", repairs.length > 1 ? verified : "broken\n");
    });
    expect(result.status).toBe("DONE");
    expect(repairs).toHaveLength(2);
    expect(repairs[1].objective).toContain("src/output-1.ts");
    expect(read("src/output-0.ts")).toBe("repaired\n");
    expect(read("src/output-1.ts")).toContain("implementation");
  }, 60_000);
});

describe("decorateDriver", () => {
  test("sees every attempt, while the ledger and the limit still count it", async () => {
    project(() => {}, 2);
    const attempts: Array<{ role: string; attemptId?: string; maxCostUsd?: number }> = [];
    const paid = agents((brief) => {
      builder(brief);
      return { usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: 31, source: "cli", basis: "reported" } };
    }, "claude-cli");
    const result = await run(paid, {
      decorateDriver: (raw) => ({
        id: raw.id,
        dispatch: (brief: MeteredBrief) => {
          attempts.push({ role: brief.role, attemptId: brief.attemptId, maxCostUsd: brief.maxCostUsd });
          return raw.dispatch(brief);
        },
      }),
    }, { maxCostUsd: 31 });
    expect(result).toMatchObject({ status: "BUDGET_EXCEEDED", problem: { code: "budget" } });
    expect(attempts).toHaveLength(1);
    expect(attempts[0].maxCostUsd).toBeGreaterThan(0);
    const rows = readSpend(repo);
    expect(rows.map((r) => [r.run, r.usd, r.attemptId])).toEqual([[RUN, 31, attempts[0].attemptId]]);
  }, 60_000);
});
