import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ResourceGovernor } from "../src/factory/resource-governor.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import {
  attemptMergeOnlyBaseRefresh, checkCandidateAlreadyMerged, type DeliveryCommandRunner, observePublishedPr,
  publishFrozenCandidatePr, resolveDeliveryBase,
} from "../src/goal/delivery.ts";
import {
  type DirectFixEngineOptions, groupOversizeApproval, installWorktreeLocalExcludes,
  runManagedDirectFixGroup, seedDirectFixGroupInitiative,
} from "../src/goal/engines/direct-fix.ts";
import { freezeCleanCandidate } from "../src/goal/engines/factory.ts";
import { GoalStore } from "../src/goal/store.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const branch = "goal/totals";
const initiativeId = "goal-totals-round-123abc";
const output = "src/total.ts";
const outcome = { id: "OUT-1", description: "Preserve zero balances", verification_kind: "test" as const };
let repo: string;
let state: string;
let oldState: string | undefined;

function write(dir: string, file: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
}

function gitIn(cwd: string, ...args: string[]): string {
  const result = runCommand(["git", ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}
const git = (...args: string[]) => gitIn(repo, ...args);

function commit(file: string, content: string) {
  write(repo, file, content);
  git("add", "-A");
  git("commit", "-qm", file);
  return git("rev-parse", "HEAD");
}

beforeEach(() => {
  oldState = process.env.SDD_GLOBAL_STATE_DIR;
  state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-delivery-state-")));
  process.env.SDD_GLOBAL_STATE_DIR = state;
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-delivery-")));
  git("init", "-qb", "main");
  git("config", "user.name", "Coordinator");
  git("config", "user.email", "coordinator@local");
  commit("base.txt", "base\n");
  git("switch", "-qc", branch);
});

afterEach(() => {
  if (oldState === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = oldState;
  for (const dir of [repo, state]) fs.rmSync(dir, { recursive: true, force: true });
});

const noise = [
  ".sdd/prs/1.yaml", ".sdd/cache/index", ".sdd/graph/nodes", ".sdd/audit/slices/test/file.md",
  ...["json", "jsonl", "txt", "md"].map((ext) => `.sdd/audit/report.${ext}`),
  ".sdd/spend.tsv", ".sdd/audit/factory-runs.tsv", "factory-runs.tsv",
];

test("the local block is idempotent and keeps only Factory noise out of checkpoints", () => {
  const exclude = path.join(repo, ".git/info/exclude");
  fs.appendFileSync(exclude, "\nlocal-only.txt");
  const frozen = freezeCleanCandidate(repo);
  installWorktreeLocalExcludes(repo);
  installWorktreeLocalExcludes(repo);
  expect(fs.readFileSync(exclude, "utf8").match(/# sdd-goal-local-exclude-start/g)).toHaveLength(1);
  for (const file of [...noise, "local-only.txt"]) write(repo, file, "local");
  expect(git("status", "--porcelain")).toBe("");
  expect(freezeCleanCandidate(repo)).toEqual(frozen);
  commit(".sdd/audit/totals.tsv", "record");
  expect(git("diff", "--name-only", frozen.candidateSha)).toBe(".sdd/audit/totals.tsv");
});

test("a linked worktree does not hide files in its sibling", () => {
  const linked = path.join(state, "linked");
  git("worktree", "add", "-q", linked, "main");
  installWorktreeLocalExcludes(linked);
  for (const dir of [repo, linked]) write(dir, ".sdd/prs/test", "local");
  expect(git("status", "--porcelain", "-uall")).toContain(".sdd/prs/test");
  expect(gitIn(linked, "status", "--porcelain")).toBe("");
  expect(freezeCleanCandidate(linked).candidateSha).toBe(git("rev-parse", "main"));
});

describe("direct fix", () => {
  let store: GoalStore;
  let opts: DirectFixEngineOptions;
  let calls: WorkerBrief[];
  let answer: (brief: WorkerBrief) => Partial<WorkerResult> | void;

  beforeEach(() => {
    const starter = createTempStarterRepo("sdd-direct-fix-");
    fs.cpSync(starter, repo, { recursive: true });
    fs.rmSync(starter, { recursive: true, force: true });
    const config = fs.readFileSync(path.join(repo, ".sdd/config.yaml"), "utf8");
    const baseSha = commit(".sdd/config.yaml", config.replace('profile: "strict"', 'profile: "fast"'));
    store = new GoalStore(repo, "example-sdd-project", "totals");
    store.upsertRun({
      goalId: "totals", runId: "run1", planRevision: 1, specSha: "spec", verificationPlanSha: "verification",
      executionPlanSha: "execution", baseBranch: "main", baseSha, candidateSha: null, candidateTreeSha: null,
      verifiedBaseSha: null, initiativeId, worktreeDir: repo, branchName: branch, status: "EXECUTING", repairsUsed: 0,
      baseRefreshesUsed: 0, spentUsd: 0, limitUsd: 100, problemCode: null, problemDetail: null,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    calls = [];
    answer = () => {};
    opts = {
      store, goalRunId: "run1", planRevision: 1, workDir: repo, initiativeId, groupHash: "123abc",
      group: { id: "round", title: "Round", objective: "Round to cents", outcome_ids: [outcome.id], engine: "direct-fix", output_paths: [output] },
      spec: { schema_version: 1, id: "totals", title: "Totals", goal: "Calculate totals", expected_outcomes: [outcome] },
      plan: { schema_version: 1, goal_id: "totals", spec_sha: "spec", bindings: [] },
      governor: new ResourceGovernor({ stateDir: state, minAvailableMemoryBytes: 0, minFreeDiskBytes: 0 }),
      driverId: "mock",
      mockHandler: (brief) => {
        calls.push(brief);
        return { ok: true, summary: "pass", durationMs: 1, ...answer(brief) };
      },
    };
  });
  afterEach(() => store.close());

  test("seeds one checkpoint with the outcomes, file hints and approved task paths", () => {
    const seed = () => seedDirectFixGroupInitiative({
      workDir: repo, initiativeId, title: "round", objective: "Round to cents", fileHints: [output],
      approvedOutputPaths: [output], groupOutcomes: [outcome],
    });
    const first = seed();
    expect(first.seeded).toBe(true);
    expect(seed()).toEqual({ ...first, seeded: false });
    expect(first.startingSha).toBe(freezeCleanCandidate(repo).candidateSha);
    const context = loadProject(repo, { initiativeId }).context;
    expect(context.tasks[0].output_paths).toEqual([output]);
    const spec = git("show", `HEAD:.sdd/initiatives/${initiativeId}/spec.md`);
    for (const string of [outcome.description, outcome.id, output, opts.group.objective]) expect(spec).toContain(string);
  });

  test("exhausted prior group spend stops before seeding or dispatch", async () => {
    store.recordEffectIntent({
      effectId: "prior", runId: "run1", planRevision: 1, groupId: "earlier", initiativeId: "earlier",
      stepId: "paid", attempt: 1, effectClass: "paid_llm", inputDigest: "digest", reservedUsd: 10,
    });
    store.settleEffect("prior", "completed", 10);
    const head = git("rev-parse", "HEAD");
    expect(await runManagedDirectFixGroup({ ...opts, cumulativeLimitUsd: 10 })).toMatchObject({ status: "BUDGET_EXCEEDED", spentUsd: 10 });
    expect(calls).toHaveLength(0);
    expect(freezeCleanCandidate(repo).candidateSha).toBe(head);
  });

  test("a repair after the merge cannot widen the original paths after recordFixChange", async () => {
    const allowed = [output, "tests/total.ts"];
    opts.group.output_paths = allowed;
    let builds = 0;
    answer = (brief) => {
      // The static checks refuse the TODO after the merge
      if (brief.role === "implementer") write(brief.cwd, ++builds === 1 ? output : "src/other.ts", "oops // TODO\n");
    };
    const result = await runManagedDirectFixGroup(opts);
    expect(result).toMatchObject({ status: "BLOCKED", problemCode: "out-of-scope" });
    expect(result.reason).toContain("src/other.ts");
    expect(builds).toBe(2);
    for (const b of calls.filter((b) => b.role === "implementer")) expect(b.outputPaths).toEqual(allowed);
    expect(loadProject(repo, { initiativeId }).context.tasks[0].output_paths).toEqual([output]);
    expect(fs.existsSync(path.join(repo, "src/other.ts"))).toBe(false);
  }, 60_000);

  test("a fix at the exact boundary can settle a review without budgeting Factory's own metadata", async () => {
    git("switch", "-q", "main");
    opts.workDir = path.join(state, "goal");
    git("worktree", "add", "-q", opts.workDir, branch);
    opts.group.max_files = 1;
    opts.group.max_lines = 1;
    const settled: string[] = [];
    opts.onSettledBlockingFindings = (items) => settled.push(...items.map((i) => i.summary));
    opts.settledFindingsContext = ["Previous lesson"];
    let builds = 0;
    answer = (b) => {
      if (b.role === "implementer") {
        write(b.cwd, output, `attempt ${++builds}\n`);
        for (const file of noise) write(b.cwd, file, "worker-local");
      }
      if (b.role === "code_reviewer" && builds === 1) return {
        ok: false, failureKind: "defect", summary: "blocked",
        issues: [{ id: "B1", axis: "spec", description: "Incorrect rounding", severity: "blocking", status: "open", evidence: output }],
      };
    };
    const done = await runManagedDirectFixGroup(opts);
    expect(done).toMatchObject({ status: "READY_FOR_VERIFICATION", repairsUsed: 1 });
    expect(builds).toBe(2);
    expect(freezeCleanCandidate(opts.workDir).candidateSha).toBe(done.candidateSha!);
    const changed = git("diff", "--name-only", "main", branch).split("\n");
    for (const file of noise) expect(changed).not.toContain(file);
    expect(settled).toEqual(["Incorrect rounding"]);
    for (const b of calls.filter((b) => b.role === "implementer" || b.role === "code_reviewer")) {
      expect(JSON.stringify(b.inlineContext)).toContain(outcome.description);
      expect(b.settledFindings?.includes("Previous lesson") ?? false).toBe(b.role === "implementer");
    }
  }, 60_000);

  test("a project-level needs_person flag still stops a completed Factory run", async () => {
    const config = fs.readFileSync(path.join(repo, ".sdd/config.yaml"), "utf8");
    commit(".sdd/config.yaml", config.replace("governance:", "governance:\n  fix_limits: { max_files: 1, max_lines: 1 }"));
    answer = (b) => {
      if (b.role === "implementer") write(b.cwd, output, "one\ntwo\n");
    };
    const held = await runManagedDirectFixGroup(opts);
    expect(held).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope" });
    expect(held.reason).toContain("larger than a small fix");
    expect(git("show", `HEAD:${output}`)).toBe("one\ntwo");
    store.recordApproval({ ...groupOversizeApproval(store.getRun("totals")!, opts.groupHash, held.candidateSha!), actor: "human" });
    expect((await runManagedDirectFixGroup(opts)).status).toBe("READY_FOR_VERIFICATION");
    expect(calls.filter((b) => b.role === "implementer")).toHaveLength(1);
  }, 60_000);

  test("a change to files that always need a person waits, and goes on only for the commit that was approved", async () => {
    const config = fs.readFileSync(path.join(repo, ".sdd/config.yaml"), "utf8");
    commit(".sdd/config.yaml", config.replace(/^factory:$/m, `factory:\n  needs_person_paths: ["${output}"]`));
    answer = (b) => {
      if (b.role === "implementer") write(b.cwd, output, "one\n");
    };
    const held = await runManagedDirectFixGroup(opts);
    expect(held).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope" });
    expect(held.reason).toContain(`files that always need a person: ${output}`);
    const binding = groupOversizeApproval(store.getRun("totals")!, opts.groupHash, held.candidateSha!);
    store.recordApproval({ ...binding, actor: "human", candidateSha: "other" });
    expect((await runManagedDirectFixGroup(opts)).status).toBe("WAITING_FOR_HUMAN");
    store.recordApproval({ ...binding, actor: "human", candidateSha: freezeCleanCandidate(repo).candidateSha });
    expect((await runManagedDirectFixGroup(opts)).status).toBe("READY_FOR_VERIFICATION");
  }, 60_000);

  for (const kind of ["files", "lines"]) {
    test(`oversize ${kind} waits before merge, then resumes the paid edit with a matching SQLite approval`, async () => {
      const files = kind === "files" ? Array.from({ length: 9 }, (_, i) => `src/file-${i}.ts`) : [output];
      opts.group.output_paths = files;
      answer = (b) => {
        if (b.role !== "implementer") return;
        for (const file of files) write(b.cwd, file, "line\n".repeat(kind === "lines" ? 301 : 1));
        return { usage: { costUsd: 1, totalTokens: 10, inputTokens: 5, outputTokens: 5, source: "cli", basis: "reported" } };
      };
      const held = await runManagedDirectFixGroup(opts);
      expect(held).toMatchObject({ status: "WAITING_FOR_HUMAN", problemCode: "out-of-scope", spentUsd: 1 });
      expect(held.reason).toContain("cumulativeDiffBudget exceeded");
      expect(git("log", "--merges", "--oneline")).toBe("");
      expect(fs.existsSync(path.join(repo, files[0]))).toBe(false);
      let head = freezeCleanCandidate(repo).candidateSha;
      expect(held.candidateSha).toBe(head);
      const run = store.getRun("totals")!;
      const binding = groupOversizeApproval(run, opts.groupHash, head);
      store.recordApproval({ ...binding, actor: "human", runId: "other" });
      store.recordApproval({ ...binding, actor: "human", candidateSha: "other" });
      store.recordApproval({ ...groupOversizeApproval(run, "other", head), actor: "human" });
      expect(await runManagedDirectFixGroup(opts)).toMatchObject({ status: "WAITING_FOR_HUMAN", spentUsd: 1 });
      expect(git("log", "--merges", "--oneline")).toBe("");
      head = freezeCleanCandidate(repo).candidateSha;
      store.recordApproval({ ...groupOversizeApproval(run, opts.groupHash, head), actor: "human" });
      const done = await runManagedDirectFixGroup(opts);
      expect(done).toMatchObject({ status: "READY_FOR_VERIFICATION", spentUsd: 1, ...freezeCleanCandidate(repo) });
      expect(calls.filter((b) => b.role === "implementer")).toHaveLength(1);
      expect(calls.filter((b) => b.role === "code_reviewer")).toHaveLength(1);
      expect(git("show", `HEAD:${files[0]}`)).toContain("line");
      expect(store.listEffects("run1").every((e) => e.initiativeId === initiativeId && e.groupId === opts.group.id)).toBe(true);
    }, 60_000);
  }
});

function addRemote() {
  const remote = path.join(state, "server.git");
  git("init", "--bare", "-q", remote);
  git("remote", "add", "origin", remote);
  return remote;
}

test("remote delivery fetches the server base while local handoff uses the local branch", () => {
  const remote = addRemote();
  const local = git("rev-parse", "main");
  git("push", "origin", "main");
  const advanced = commit("other", "upstream\n");
  // Advance the bare remote from its own side so local refs/remotes/origin/main stays stale on every Git version.
  gitIn(remote, "fetch", "-q", repo, "HEAD:refs/heads/main");
  expect(resolveDeliveryBase(repo, "main", "mode_b_pr", { fetchRemote: false }).baseSha).toBe(local);
  expect(resolveDeliveryBase(repo, "main", "mode_b_pr")).toEqual({ baseBranch: "main", baseRef: "origin/main", baseSha: advanced });
  expect(resolveDeliveryBase(repo, "main", "local_handoff")).toEqual({ baseBranch: "main", baseRef: "main", baseSha: local });
  expect(checkCandidateAlreadyMerged({ rootDir: repo, candidateSha: advanced, baseRef: "origin/main" })).toBe(true);
  expect(checkCandidateAlreadyMerged({ rootDir: repo, candidateSha: advanced, baseRef: "main" })).toBe(false);
  expect(() => checkCandidateAlreadyMerged({ rootDir: repo, candidateSha: advanced, baseRef: "missing" })).toThrow();
});

for (const conflict of [false, true]) {
  test(conflict ? "a conflicting probe leaves branch, HEAD, index and files untouched" : "refresh merges the base once, keeping both parents", () => {
    const currentHeadSha = commit("base.txt", "goal\n");
    git("switch", "-q", "main");
    const targetBaseSha = commit(conflict ? "base.txt" : "feature", "upstream\n");
    git("switch", "-q", branch);
    const treeSha = git("write-tree");
    const opts = { workDir: repo, expectedBranch: branch, currentHeadSha, targetBaseSha };
    const result = attemptMergeOnlyBaseRefresh(opts);
    expect(git("branch", "--show-current")).toBe(branch);
    expect(git("status", "--porcelain")).toBe("");
    expect(git("rev-parse", "HEAD")).toBe(result.headSha);
    expect(git("write-tree")).toBe(result.treeSha);
    expect(fs.readFileSync(path.join(repo, "base.txt"), "utf8")).toBe("goal\n");
    if (conflict) {
      expect(result).toMatchObject({ status: "conflict", headSha: currentHeadSha, treeSha });
      expect(result.detail).toContain("base.txt");
      expect(fs.existsSync(path.join(repo, ".git/MERGE_HEAD"))).toBe(false);
    } else {
      expect(result.status).toBe("merged");
      expect(result.headSha).not.toBe(currentHeadSha);
      expect(result.treeSha).not.toBe(treeSha);
      expect(git("show", "-s", "--format=%P", "HEAD")).toBe(`${currentHeadSha} ${targetBaseSha}`);
      expect(checkCandidateAlreadyMerged({ rootDir: repo, candidateSha: currentHeadSha, baseRef: branch })).toBe(true);
      expect(attemptMergeOnlyBaseRefresh({ ...opts, currentHeadSha: result.headSha })).toEqual({ ...result, status: "up_to_date" });
    }
  });
}

const ok = (value: unknown) => ({ exitCode: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
const error = () => ({ exitCode: 1, stdout: "", stderr: "provider unavailable" });

for (const provider of ["github", "gitlab"] as const) {
  const github = provider === "github";
  const prUrl = github ? "https://example.org/team/project/pull/7" : "https://example.org/team/project/-/merge_requests/7";
  const providerPr = (sha: string) => github
    ? { number: 7, url: prUrl, state: "OPEN", headRefOid: sha }
    : { iid: 7, web_url: prUrl, state: "opened", sha };

  test(`${provider} publishes the exact commit and reconciles after creation without rewriting the worktree`, () => {
    const remote = addRemote();
    installWorktreeLocalExcludes(repo);
    const candidateSha = commit(output, "rounded\n");
    const before = freezeCleanCandidate(repo);
    let created = 0;
    const pushes: string[][] = [];
    const runCmd: DeliveryCommandRunner = (args, options) => {
      if (args[0] === "git") {
        if (args[1] === "push") pushes.push(args);
        return runCommand(args, options);
      }
      expect(args.slice(0, 2)).toEqual(github ? ["gh", "pr"] : ["glab", "mr"]);
      if (args[2] === "list") return ok(created ? [providerPr(candidateSha)] : []);
      if (args[2] === "create") {
        created++;
        expect(gitIn(remote, "rev-parse", branch)).toBe(candidateSha);
        return ok(prUrl);
      }
      if (args[2] === "view") return ok(providerPr(candidateSha));
      throw new Error(`Unexpected provider call ${args.join(" ")}`);
    };
    const opts = { workDir: repo, branchName: branch, candidateSha, baseBranch: "main", provider, title: "Totals", body: "Fix", runCmd };
    const expected = { prRepo: remote, prId: "7", prUrl, prHeadSha: candidateSha };
    expect(publishFrozenCandidatePr(opts)).toEqual({ ...expected, reusedExisting: false });
    expect(publishFrozenCandidatePr(opts)).toEqual({ ...expected, reusedExisting: true });
    expect(created).toBe(1);
    expect(pushes).toEqual([["git", "push", "origin", `${candidateSha}:refs/heads/${branch}`]]);
    expect(freezeCleanCandidate(repo)).toEqual(before);
    expect(fs.existsSync(path.join(repo, ".sdd/prs"))).toBe(false);
  });

  test(`${provider} reconciles a push before creation and stops on lookup failures`, () => {
    addRemote();
    const candidateSha = commit(output, "rounded\n");
    git("push", "origin", branch);
    let failed = true;
    let created = 0;
    const runCmd: DeliveryCommandRunner = (args, options) => {
      if (args[0] === "git") {
        if (args[1] === "push") throw new Error("duplicate push");
        return runCommand(args, options);
      }
      if (args[2] === "list") return failed ? error() : ok([]);
      if (args[2] === "create") {
        created++;
        return ok(prUrl);
      }
      return ok(providerPr(candidateSha));
    };
    const opts = { workDir: repo, branchName: branch, candidateSha, baseBranch: "main", provider, title: "Totals", body: "Fix", runCmd };
    expect(() => publishFrozenCandidatePr(opts)).toThrow("provider unavailable");
    expect(created).toBe(0);
    failed = false;
    expect(publishFrozenCandidatePr(opts).prId).toBe("7");
    expect(created).toBe(1);
    write(repo, output, "dirty");
    expect(() => publishFrozenCandidatePr(opts)).toThrow("uncommitted");
    expect(created).toBe(1);
  });

  test(`${provider} checks the exact head before reporting merge or squash, and fails closed on provider errors`, () => {
    const expectedHeadSha = "a".repeat(40);
    const opts = { workDir: repo, provider, prId: "7", expectedHeadSha };
    const observe = (value: unknown) => observePublishedPr({ ...opts, runCmd: () => ok(value) });
    expect(observe(providerPr(expectedHeadSha)).state).toBe("open");
    expect(observe({ ...providerPr(expectedHeadSha), state: "closed" }).state).toBe("closed");
    for (const squash of [false, true]) {
      const mergeCommitSha = (squash ? "b" : "c").repeat(40);
      const merged = github
        ? { state: "MERGED", mergeCommit: { oid: mergeCommitSha } }
        : { state: "merged", [squash ? "squash_commit_sha" : "merge_commit_sha"]: mergeCommitSha };
      expect(observe({ ...providerPr(expectedHeadSha), ...merged })).toEqual({ state: "merged", headRefOid: expectedHeadSha, mergeCommitSha });
      expect(observe({ ...providerPr("old"), ...merged })).toMatchObject({ state: "head_mismatch", headRefOid: "old", mergeCommitSha: null });
    }
    expect(observe(providerPr("force-pushed")).state).toBe("head_mismatch");
    expect(observePublishedPr({ ...opts, runCmd: error })).toMatchObject({ state: "error", headRefOid: null, mergeCommitSha: null });
    expect(observe("bad json").state).toBe("error");
    expect(observe({ state: "merged" }).state).toBe("error");
  });
}
