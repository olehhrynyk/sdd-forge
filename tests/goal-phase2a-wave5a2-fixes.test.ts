import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ResourceGovernor } from "../src/factory/resource-governor.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import {
  attemptMergeOnlyBaseRefresh, type DeliveryCommandRunner, observePublishedPr, probeRefreshMergeTree,
  publishFrozenCandidatePr, reconcileRefreshedHead, resolveRemoteRepository,
} from "../src/goal/delivery.ts";
import {
  type DirectFixEngineOptions, runManagedDirectFixGroup, seedDirectFixGroupInitiative,
} from "../src/goal/engines/direct-fix.ts";
import { GoalStore } from "../src/goal/store.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
let repo: string;
let state: string;
const branch = "goal/repair";

function write(dir: string, file: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
}

function git(...args: string[]) {
  const result = runCommand(["git", ...args], { cwd: repo });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function commit(file: string, text: string) {
  write(repo, file, text);
  git("add", "-A");
  git("commit", "-qm", file);
  return git("rev-parse", "HEAD");
}

beforeEach(() => {
  state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-wave5a2-")));
  repo = path.join(state, "project");
  fs.mkdirSync(repo);
  git("init", "-qb", "main");
  git("config", "user.name", "Coordinator");
  git("config", "user.email", "coordinator@local");
  commit("base", "base\n");
  git("switch", "-qc", branch);
});
afterEach(() => fs.rmSync(state, { force: true, recursive: true }));

describe("managed direct-fix scope and dependency deltas", () => {
  const initiativeId = "goal-repair-outcome";
  const outcome = { id: "OUT-1", verification_kind: "test" as const, description: "Validate inputs" };
  const zod = { packageName: "zod", version: "3.23.0", ecosystem: "npm" };
  const pip = { packageName: "My_Pkg", version: "1.0", ecosystem: "pip" };
  const approved = JSON.stringify({ dependencies: { zod: zod.version } });
  let store: GoalStore;
  let opts: DirectFixEngineOptions;
  let oldState: string | undefined;
  let answer: (brief: WorkerBrief) => Partial<WorkerResult> | void;

  beforeEach(() => {
    oldState = process.env.SDD_GLOBAL_STATE_DIR;
    process.env.SDD_GLOBAL_STATE_DIR = state;
    const starter = createTempStarterRepo();
    fs.cpSync(starter, repo, { recursive: true });
    fs.rmSync(starter, { recursive: true, force: true });
    const config = fs.readFileSync(path.join(repo, ".sdd/config.yaml"), "utf8");
    const baseSha = commit(".sdd/config.yaml", config.replace('profile: "strict"', 'profile: "fast"'));
    store = new GoalStore(repo, "example-sdd-project", "repair");
    store.upsertRun({
      goalId: "repair", runId: "run", planRevision: 1, specSha: "spec", verificationPlanSha: "verify",
      executionPlanSha: "plan", baseBranch: "main", baseSha, candidateSha: null, candidateTreeSha: null,
      verifiedBaseSha: null, initiativeId, worktreeDir: repo, branchName: branch, status: "EXECUTING", repairsUsed: 0,
      baseRefreshesUsed: 0, spentUsd: 0, limitUsd: 100, problemCode: null, problemDetail: null,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    answer = () => {};
    opts = {
      store, workDir: repo, goalRunId: "run", planRevision: 1, initiativeId, groupHash: "hash",
      group: { id: "repair", title: "Repair", objective: "Fix validation", outcome_ids: [outcome.id], engine: "direct-fix" },
      spec: { schema_version: 1, id: "repair", title: "Repair", goal: "Validate", expected_outcomes: [outcome] },
      plan: { schema_version: 1, goal_id: "repair", spec_sha: "spec", bindings: [] },
      governor: new ResourceGovernor({ stateDir: state, minAvailableMemoryBytes: 0, minFreeDiskBytes: 0 }),
      driverId: "mock",
      mockHandler: (brief) => ({ ok: true, summary: "pass", durationMs: 1, ...answer(brief) }),
    };
  });
  afterEach(() => {
    store.close();
    if (oldState === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
    else process.env.SDD_GLOBAL_STATE_DIR = oldState;
  });

  function edit(files: Record<string, string>, dependencyGuard: DirectFixEngineOptions["dependencyGuard"]) {
    answer = (b) => {
      if (b.role === "implementer") for (const [file, text] of Object.entries(files)) write(b.cwd, file, text);
    };
    return runManagedDirectFixGroup({ ...opts, approvedOutputPaths: Object.keys(files), dependencyGuard });
  }

  test("an approved npm update and normalized pip pin can land with paired locks", async () => {
    commit("package.json", JSON.stringify({ name: "app", devDependencies: { zod: "2", keep: "1" } }));
    commit("services/requirements/prod.txt", "# retained\nkeep>=2\nmy-pkg==0.5\n");
    const files = {
      "package.json": JSON.stringify({ devDependencies: { keep: "1", zod: zod.version }, name: "app" }),
      "package-lock.json": JSON.stringify({
        name: "app", lockfileVersion: 3, requires: true,
        packages: {
          "": { name: "app", devDependencies: { zod: zod.version } },
          "node_modules/zod": { version: zod.version, resolved: `https://registry.npmjs.org/zod/-/zod-${zod.version}.tgz`, dev: true },
        },
      }),
      "services/requirements/prod.txt": "# retained\nkeep>=2\nmy...pkg==1.0\n",
      "services/requirements/uv.lock": "locked\n",
    };
    const result = await edit(files, {
      allowedManifestFiles: Object.keys(files), approvedProposals: [{ ...zod, manifestPath: "package.json" }, pip],
      approvedLockfileHashes: { "services/requirements/uv.lock": sha256("locked\n") },
    });
    expect(result.status).toBe("READY_FOR_VERIFICATION");
    for (const [file, text] of Object.entries(files)) expect(git("show", "HEAD:" + file)).toBe(text.trim());
  }, 60_000);

  test("a new manifest and a reviewed lock can land without a path list", async () => {
    const result = await edit({ "package.json": approved, "bun.lock": "paired" }, {
      approvedProposals: [zod], approvedLockfileHashes: { "bun.lock": sha256("paired") },
    });
    expect(result.status).toBe("READY_FOR_VERIFICATION");
    expect(git("show", "HEAD:package.json")).toBe(approved);
  }, 60_000);

  test("worker commits cannot hide an unauthorized manifest or replace it with a symlink", async () => {
    opts.dependencyGuard = { approvedProposals: [zod] };
    answer = (b) => {
      if (b.role !== "implementer") return;
      write(b.cwd, "package.json", '{"dependencies":{"evil-pkg":"9.9.9"}}');
      fs.mkdirSync(path.join(b.cwd, "linked"));
      fs.symlinkSync("../package.json", path.join(b.cwd, "linked/package.json"));
      for (const args of [["add", "-A"], ["commit", "-qm", "worker"]]) {
        expect(runCommand(["git", ...args], { cwd: b.cwd }).exitCode).toBe(0);
      }
    };
    const result = await runManagedDirectFixGroup(opts);
    expect(result.status).toBe("BLOCKED");
    expect(result.reason).toContain("evil-pkg@9.9.9");
    expect(result.reason).toContain("regular, non-executable");
  }, 60_000);

  test("exact versions and manifest paths constrain every section even with a filename allowlist", async () => {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ dependencies: { zod: zod.version, "evil-pkg": "9.9.9" } }),
      "hooks/package.json": JSON.stringify({ dependencies: { zod: zod.version }, scripts: { postinstall: "echo bad" } }),
      "meta/package.json": JSON.stringify({ main: "alternate.js", dependencies: { zod: zod.version } }),
      "peer/package.json": JSON.stringify({ peerDependencies: { zod: "^3.23.0" } }),
      "optional/package.json": JSON.stringify({ optionalDependencies: { zod: "3.23.1" } }),
      "bad/package.json": "{invalid",
      "other/package.json": JSON.stringify({ dependencies: { scoped: "1" } }),
      "remove/package.json": approved,
      "update/package.json": JSON.stringify({ dependencies: { zod: zod.version, keep: "2" } }),
    };
    for (const dir of ["remove", "update"]) commit(dir + "/package.json", '{"dependencies":{"keep":"1"}}');
    const result = await edit(files, {
      allowDependencyChanges: true, allowedManifestFiles: Object.keys(files),
      approvedProposals: [zod, { packageName: "scoped", version: "1", manifestPath: "package.json" }],
    });
    expect(result).toMatchObject({ status: "BLOCKED", problemCode: "out-of-scope" });
    for (const file of Object.keys(files)) expect(result.reason).toContain(`'${file}'`);
    for (const detail of ["evil-pkg@9.9.9", "scripts.postinstall", "main", "^3.23.0", "Invalid", "Removal", "keep@2"]) {
      expect(result.reason).toContain(detail);
    }
    expect(git("log", "--merges", "--oneline")).toBe("");
  }, 60_000);

  test("empty proposals reject all recognized dependency files, even when every filename is approved", async () => {
    const names = [
      "package.json", "pyproject.toml", "Cargo.toml", "go.mod", "Gemfile", "Pipfile", "setup.py",
      "requirements.txt", "requirements-dev.txt", "requirements/prod.txt", "requirements/nested/test.txt",
      "package-lock.json", "npm-shrinkwrap.json", "bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml",
      "poetry.lock", "uv.lock", "Pipfile.lock", "Cargo.lock", "go.sum", "Gemfile.lock",
    ].map((f) => "app/" + f);
    const files = Object.fromEntries(names.map((f) => [f, f.endsWith(".txt") ? "my-pkg==1.0" : approved]));
    const result = await edit(files, { approvedProposals: [], allowedManifestFiles: names, allowDependencyChanges: true });
    expect(result.status).toBe("BLOCKED");
    for (const file of names) expect(result.reason).toContain(`'${file}'`);
  }, 60_000);

  test("a lock must share the approved manifest's directory, ecosystem and path permission", async () => {
    const result = await edit({
      "package.json": approved, "app/yarn.lock": "stray", "uv.lock": "wrong ecosystem", "bun.lock": "not listed",
    }, { approvedProposals: [zod], allowedManifestPaths: ["package.json", "app/yarn.lock", "uv.lock"] });
    expect(result.status).toBe("BLOCKED");
    for (const file of ["app/yarn.lock", "uv.lock", "bun.lock"]) expect(result.reason).toContain(file);
    expect(result.reason).not.toContain("'package.json'");
  }, 60_000);

  test("standalone lockfile edits fail even with nonempty approvals", async () => {
    const result = await edit({ "yarn.lock": "standalone" }, { approvedProposals: [zod], allowedManifestFiles: ["yarn.lock"] });
    expect(result.reason).toContain("Lockfile requires");
  }, 60_000);

  test("pip options, direct references, unrelated updates, removals and duplicate pins fail closed", async () => {
    const bad = [
      "-r more.txt", "--index-url example", "--extra-index-url example", "-e .", "--editable .",
      "--find-links .", "-f .", "https://example.org/a", "http://example.org/a", "a @ git+ssh://example.org/a",
      "other==1", "my_pkg==2", "MY.pkg==1.0", "my-pkg==1.0; python_version>'3'",
    ];
    const files = Object.fromEntries(bad.map((line, i) => [`requirements/${i}.txt`, `my-pkg==1.0\n${line}\n`]));
    commit("requirements.txt", "keep==1\n");
    files["requirements.txt"] = "my-pkg==1.0\n";
    const result = await edit(files, { approvedProposals: [pip] });
    expect(result.status).toBe("BLOCKED");
    for (const file of Object.keys(files)) expect(result.reason).toContain(`'${file}'`);
  }, 60_000);

  for (const approvedOutputPaths of [undefined, [], [" "]]) {
    test(`strict repairs reject all edits with scope ${JSON.stringify(approvedOutputPaths)}`, async () => {
      answer = (b) => { if (b.role === "implementer") write(b.cwd, "src/escaped.ts", "change"); };
      const result = await runManagedDirectFixGroup({ ...opts, approvedOutputPaths, requireApprovedOutputPaths: true });
      expect(result).toMatchObject({ status: "BLOCKED", problemCode: "out-of-scope" });
      expect(result.reason).toContain("src/escaped.ts");
      expect(fs.existsSync(path.join(repo, "src/escaped.ts"))).toBe(false);
    }, 60_000);
  }

  test("a durable repair retains its original budget across seeding, pause and resume", async () => {
    const explicitBaseSha = git("rev-parse", "HEAD");
    commit("src/prior.ts", "prior\n");
    const seed = (objective: string) => seedDirectFixGroupInitiative({
      workDir: repo, initiativeId, title: "Repair", objective, groupOutcomes: [outcome],
    });
    expect(seed("first request").seeded).toBe(true);
    const context = path.join(repo, ".sdd/initiatives", initiativeId, "context.yaml");
    const before = fs.readFileSync(context, "utf8");
    expect(seed("replacement").seeded).toBe(false);
    expect(fs.readFileSync(context, "utf8")).toBe(before);
    opts.approvedOutputPaths = ["src/new.ts"];
    opts.group.max_files = 1;
    let builds = 0;
    answer = (b) => {
      if (b.role !== "implementer") return;
      builds++;
      write(b.cwd, "src/new.ts", "new\n");
    };
    for (const base of [explicitBaseSha, undefined]) {
      const held = await runManagedDirectFixGroup({ ...opts, explicitBaseSha: base });
      expect(held.status).toBe("WAITING_FOR_HUMAN");
      expect(held.reason).toContain("cumulativeDiffBudget exceeded");
      expect(store.getGroup("run", 1, "repair")?.baseSha).toBe(explicitBaseSha);
    }
    expect(builds).toBe(1);
  }, 60_000);

  test("an earlier task's settled review reaches the caller before a later failure", async () => {
    let builds = 0;
    const settled: string[] = [];
    opts.onSettledBlockingFindings = (items) => settled.push(...items.map((item) => item.summary));
    answer = (b) => {
      if (b.role === "implementer" && b.stage === "fix_cycle") return { ok: false, failureKind: "environment", error: "offline" };
      if (b.role === "implementer") write(b.cwd, "src/output.ts", `// TODO ${++builds}\n`); // The static checks want that repaired after the merge
      if (b.role === "code_reviewer" && builds === 1) return {
        ok: false, failureKind: "defect", issues: [
          { id: "B1", axis: "spec", severity: "blocking", status: "open", description: "Missing check", evidence: "src/output.ts" },
        ],
      };
    };
    const result = await runManagedDirectFixGroup(opts);
    expect(result.status).toBe("ENVIRONMENT_FAILURE");
    expect(settled).toEqual(["Missing check"]);
  }, 60_000);
});

const ok = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });

test("repository identity normalizes HTTPS, SCP-style SSH, nested GitLab namespaces and local paths", () => {
  const local = path.join(state, "repo.git");
  git("remote", "add", "upstream", local);
  for (const [url, expected] of [
    ["https://github.com/owner/repo.git/", "github.com/owner/repo"],
    ["git@github.com:owner/repo.git", "github.com/owner/repo"],
    ["ssh://git@gitlab.example:2222/team/sub/repo.git", "gitlab.example/team/sub/repo"],
    ["../repo.git", local], [local, local], ["file://" + local, local],
  ]) {
    git("remote", "set-url", "upstream", url);
    expect(resolveRemoteRepository(repo, "upstream")).toBe(expected);
  }
});

test("even an exact squash head cannot prove delivery to a different branch, repository or provider", () => {
  const expectedHeadSha = git("rev-parse", "HEAD");
  const opts = {
    workDir: repo, provider: "github" as const, prId: "10", expectedHeadSha,
    expectedTargetBranch: "main", expectedRepo: "github.com/owner/repo",
  };
  const data = {
    state: "MERGED", headRefOid: expectedHeadSha, mergeCommit: { oid: "b".repeat(40) },
    baseRefName: "main", url: "https://github.com/owner/repo/pull/10",
  };
  const observe = (fields: Record<string, unknown>) => observePublishedPr({
    ...opts, runCmd: (argv) => {
      expect(argv).toContain("state,headRefOid,baseRefName,mergeCommit,mergedAt,url");
      expect(argv).toContain("github.com/owner/repo");
      return ok({ ...data, ...fields });
    },
  });
  expect(observe({}).state).toBe("merged");
  expect(observe({ baseRefName: "release" }).state).toBe("target_mismatch");
  expect(observe({ baseRefName: null }).state).toBe("target_mismatch");
  expect(observe({ url: "https://github.com/other/repo/pull/10" }).state).toBe("target_mismatch");
  expect(observePublishedPr({ ...opts, expectedProvider: "gitlab", runCmd: () => ok(data) }).state).toBe("target_mismatch");
});

test("publication checks the remote and refuses retargeted PRs during recovery before pushing", () => {
  git("remote", "add", "origin", "git@github.com:owner/repo.git");
  const candidateSha = git("rev-parse", "HEAD");
  let baseRefName = "other";
  const runCmd: DeliveryCommandRunner = (args, options) => {
    if (args[0] === "git" && ["symbolic-ref", "status", "rev-parse", "remote"].includes(args[1])) return runCommand(args, options);
    expect(args.slice(0, 3)).toEqual(["gh", "pr", "list"]);
    return ok([{ number: 1, url: "https://github.com/owner/repo/pull/1", state: "OPEN", headRefOid: candidateSha, baseRefName }]);
  };
  const opts = {
    workDir: repo, branchName: branch, candidateSha, baseBranch: "main", provider: "github" as const,
    title: "Fix", body: "Fix", expectedTargetBranch: "main", expectedRepo: "github.com/owner/repo", runCmd,
  };
  expect(() => publishFrozenCandidatePr({ ...opts, expectedRepo: "github.com/other/repo" })).toThrow("repository");
  expect(() => publishFrozenCandidatePr({ ...opts, expectedProvider: "gitlab" })).toThrow("provider");
  expect(() => publishFrozenCandidatePr({ ...opts, expectedTargetBranch: "release" })).toThrow("branch");
  expect(() => publishFrozenCandidatePr(opts)).toThrow("target branch");
  baseRefName = "main";
  expect(publishFrozenCandidatePr(opts)).toMatchObject({ prRepo: opts.expectedRepo, reusedExisting: true });
});

test("GitLab fast-forward requires an exact head reachable from the freshly fetched target", () => {
  const remote = path.join(state, "upstream.git");
  git("init", "--bare", "-q", remote);
  git("remote", "add", "upstream", remote);
  git("push", "upstream", "main");
  const expectedHeadSha = commit("change", "candidate");
  const data = {
    state: "merged", sha: expectedHeadSha, merge_commit_sha: null, squash_commit_sha: null,
    target_branch: "main", web_url: "https://gitlab.com/team/sub/project/-/merge_requests/7",
  };
  const opts = {
    workDir: repo, provider: "gitlab" as const, expectedHeadSha, prId: "7", expectedRepo: "gitlab.com/team/sub/project",
    expectedTargetBranch: "main", remote: "upstream",
    runCmd: ((argv, options) => argv[0] === "git" ? runCommand(argv, options) : ok(data)) satisfies DeliveryCommandRunner,
  };
  expect(observePublishedPr({ ...opts, expectedTargetBranch: "other" }).state).toBe("target_mismatch");
  expect(observePublishedPr({ ...opts, expectedRepo: "gitlab.com/team/project" }).state).toBe("target_mismatch");
  expect(observePublishedPr(opts).state).toBe("error");
  commit("later", "other update");
  // Advance the bare remote from its own side so local refs/remotes/upstream/main stays stale on every Git version.
  expect(runCommand(["git", "fetch", "-q", repo, "HEAD:refs/heads/main"], { cwd: remote }).exitCode).toBe(0);
  expect(git("rev-parse", "upstream/main")).toBe(git("rev-parse", "main"));
  expect(observePublishedPr(opts)).toMatchObject({
    state: "merged", headSha: expectedHeadSha, mergedSha: expectedHeadSha, mergeCommitSha: expectedHeadSha,
  });
  expect(git("rev-parse", "upstream/main")).toBe(git("rev-parse", "HEAD"));
});

function diverge(conflict = false) {
  const currentHeadSha = commit("base", "candidate\n");
  git("switch", "-q", "main");
  const targetBaseSha = commit(conflict ? "base" : "upstream", "upstream\n");
  git("switch", "-q", branch);
  return { workDir: repo, expectedBranch: branch, currentHeadSha, targetBaseSha };
}

test("a persisted clean probe recovers only the exact merge tree and ordered parents after a crash", () => {
  const opts = diverge();
  const probe = probeRefreshMergeTree(opts);
  expect(probe.status).toBe("clean");
  expect(probe.headSha).toBe(opts.currentHeadSha);
  expect(probe.treeSha).toBe(git("write-tree"));
  const intent = { oldHeadSha: opts.currentHeadSha, targetBaseSha: opts.targetBaseSha, expectedMergeTreeSha: probe.expectedMergeTreeSha! };
  expect(reconcileRefreshedHead({ ...opts, intent }).status).toBe("not_merged");
  git("merge", "--no-ff", "--no-edit", opts.targetBaseSha);
  const headSha = git("rev-parse", "HEAD");
  expect(reconcileRefreshedHead({ ...opts, intent })).toEqual({
    status: "intent_matched", matchedIntent: true, headSha, treeSha: git("write-tree"),
  });
  for (const mismatch of [{ oldHeadSha: headSha }, { expectedMergeTreeSha: probe.treeSha }, { targetBaseSha: headSha }]) {
    expect(reconcileRefreshedHead({ ...opts, intent: { ...intent, ...mismatch } })).toMatchObject({
      status: "already_merged", matchedIntent: false,
    });
  }
  expect(probeRefreshMergeTree({ ...opts, currentHeadSha: headSha }).status).toBe("up_to_date");
  write(repo, "dirty", "pending");
  expect(() => reconcileRefreshedHead({ ...opts, intent })).toThrow("uncommitted");
});

test("a conflicted probe leaves the index clean and manual resolution has no automatic merge intent", () => {
  const opts = diverge(true);
  expect(probeRefreshMergeTree(opts).status).toBe("conflict");
  expect(attemptMergeOnlyBaseRefresh(opts).status).toBe("conflict");
  expect(git("status", "--porcelain")).toBe("");
  expect(runCommand(["git", "merge", "--no-edit", opts.targetBaseSha], { cwd: repo }).exitCode).toBe(1);
  commit("base", "manual resolution\n");
  expect(reconcileRefreshedHead(opts)).toMatchObject({ status: "already_merged", matchedIntent: false });
});

test("bad objects, fatal diagnostics and merge-tree errors never consume a conflict resolution", () => {
  const opts = diverge();
  const missing = { ...opts, targetBaseSha: "0".repeat(40) };
  expect(probeRefreshMergeTree(missing).status).toBe("error");
  expect(attemptMergeOnlyBaseRefresh(missing).status).toBe("error");
  for (const exitCode of [1, 128]) {
    const runCmd: DeliveryCommandRunner = (argv, options) => argv[1] === "merge-tree"
      ? { exitCode, stdout: "", stderr: "fatal: cannot write object" } : runCommand(argv, options);
    expect(probeRefreshMergeTree({ ...opts, runCmd })).toMatchObject({ status: "error", detail: "fatal: cannot write object" });
    expect(attemptMergeOnlyBaseRefresh({ ...opts, runCmd }).status).toBe("error");
  }
  expect(git("rev-parse", "HEAD")).toBe(opts.currentHeadSha);
});
