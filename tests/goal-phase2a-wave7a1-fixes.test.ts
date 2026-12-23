import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ResourceGovernor } from "../src/factory/resource-governor.ts";
import {
  type DeliveryCommandRunner, observePublishedPr, publishFrozenCandidatePr, resolveEffectiveRemoteIdentity, resolveRemoteRepository,
} from "../src/goal/delivery.ts";
import { type DirectFixEngineOptions, runManagedDirectFixGroup } from "../src/goal/engines/direct-fix.ts";
import { GoalStore } from "../src/goal/store.ts";
import { runCommand } from "../src/run-command.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

let repo: string;
let state: string;
const branch = "goal/deliver";

function write(dir: string, file: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
}

function gitIn(cwd: string, ...args: string[]) {
  const result = runCommand(["git", ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}
const git = (...args: string[]) => gitIn(repo, ...args);

function commit(files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) write(repo, file, text);
  git("add", "-A");
  git("commit", "-qm", "change");
  return git("rev-parse", "HEAD");
}

function bare(name: string) {
  const dir = path.join(state, name);
  git("init", "--bare", "-q", dir);
  return dir;
}

beforeEach(() => {
  state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-wave7a1-")));
  repo = path.join(state, "project");
  fs.mkdirSync(repo);
  runCommand(["git", "init", "-qb", "main"], { cwd: repo });
  git("config", "user.name", "Coordinator");
  git("config", "user.email", "coordinator@local");
  commit({ base: "base\n" });
  git("switch", "-qc", branch);
});
afterEach(() => fs.rmSync(state, { force: true, recursive: true }));

const ok = (value: unknown) => ({ exitCode: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });

describe("one remote is one repository", () => {
  test("the host is part of the identity, in one form for every kind of URL", () => {
    git("remote", "add", "origin", "https://github.com/owner/repo");
    for (const [url, expected] of [
      ["https://GitHub.com/owner/repo.git", "github.com/owner/repo"],
      ["https://user:secret@github.com/owner/repo.git/", "github.com/owner/repo"],
      ["git@GITHUB.com:owner/repo.git", "github.com/owner/repo"],
      ["ssh://git@github.com:22/owner/repo.git", "github.com/owner/repo"],
      ["https://evil.example/owner/repo", "evil.example/owner/repo"],
      ["git@gitlab.example.com:group/sub/repo.git", "gitlab.example.com/group/sub/repo"],
      ["https://gitlab.example.com:8443/group/repo", "gitlab.example.com:8443/group/repo"],
    ]) {
      git("remote", "set-url", "origin", url);
      expect(resolveRemoteRepository(repo)).toBe(expected);
    }
  });

  test("a URL that Git and this parser could read differently is refused, and its token is not repeated", () => {
    git("remote", "add", "origin", "https://github.com/owner/repo");
    for (const url of [
      "https://token@github.com\\@evil.example/owner/repo", "https://token@github.com/owner/repo?x=1", "https://token@github.com/owner/repo#x",
      "git@evil.example@github.com:owner/repo", "git@github.com:owner/../evil/repo", "https://token@github.com/", "ext::sh -c token",
      "ext::token", "ftp://token@github.com/owner/repo", "[::1:token",
    ]) {
      git("config", "remote.origin.url", url);
      let message = "";
      try {
        resolveRemoteRepository(repo);
      } catch (err) {
        message = String(err);
      }
      expect({ url, refused: message.includes("Cannot identify the repository of remote 'origin'"), leaked: message.includes("token") })
        .toEqual({ url, refused: true, leaked: false });
    }
  });

  test("every effective push URL counts: pushurl, a second pushurl, a second url and pushInsteadOf", () => {
    const reset = () => {
      runCommand(["git", "remote", "remove", "origin"], { cwd: repo });
      git("remote", "add", "origin", "https://github.com/owner/repo.git");
    };
    reset();
    git("remote", "set-url", "--push", "origin", "git@github.com:owner/repo.git");
    expect(resolveEffectiveRemoteIdentity(repo)).toBe("github.com/owner/repo");
    git("remote", "set-url", "--add", "--push", "origin", "git@github.com:other/repo.git");
    expect(() => resolveEffectiveRemoteIdentity(repo)).toThrow("pushes to 'github.com/other/repo'");
    reset();
    git("remote", "set-url", "--push", "origin", "https://evil.example/owner/repo.git");
    expect(() => resolveRemoteRepository(repo)).toThrow("pushes to 'evil.example/owner/repo'");
    reset();
    git("config", "--add", "remote.origin.url", "https://github.com/other/repo");
    expect(() => resolveRemoteRepository(repo)).toThrow("pushes to 'github.com/other/repo'");
    reset();
    git("config", "url.https://evil.example/.pushInsteadOf", "https://github.com/");
    expect(() => resolveRemoteRepository(repo)).toThrow("pushes to 'evil.example/owner/repo'");
  });

  test("a provider's PR URL has to be on the approved host", () => {
    const expectedHeadSha = "a".repeat(40);
    const observe = (url: unknown, expectedRepo = "github.com/owner/repo") => observePublishedPr({
      workDir: repo, provider: "github", prId: "1", expectedHeadSha, expectedRepo,
      runCmd: () => ok({ state: "OPEN", headRefOid: expectedHeadSha, url }),
    }).state;
    expect(observe("https://github.com/owner/repo/pull/1")).toBe("open");
    for (const url of [
      "https://evil.example/owner/repo/pull/1", "https://github.com@evil.example/owner/repo/pull/1", "https://github.com.evil.example/owner/repo/pull/1",
      "ftp://github.com/owner/repo/pull/1", "not a URL", undefined,
    ]) expect(observe(url)).toBe("target_mismatch");
    expect(observe("https://git.example:8443/o/r/pull/1", "git.example/o/r")).toBe("open");
    expect(observe("https://git.example:9000/o/r/pull/1", "git.example:8443/o/r")).toBe("target_mismatch");
  });
});

describe("publication", () => {
  const publish = (candidateSha: string, runCmd: DeliveryCommandRunner, over: Partial<Parameters<typeof publishFrozenCandidatePr>[0]> = {}) =>
    publishFrozenCandidatePr({ workDir: repo, branchName: branch, candidateSha, baseBranch: "main", provider: "github", title: "Fix", body: "Fix", runCmd, ...over });
  const heads = (dir: string) => gitIn(dir, "for-each-ref", "--format=%(refname)");

  test("a push URL to another repository stops it before the push, also when it is set while the provider answers", () => {
    const [approved, other] = [bare("a.git"), bare("b.git")];
    git("remote", "add", "origin", approved);
    const candidateSha = commit({ change: "candidate" });
    const redirect = () => git("remote", "set-url", "--push", "origin", other);
    for (const during of [false, true]) {
      const pushes: string[][] = [];
      if (during) git("config", "--unset", "remote.origin.pushurl");
      else redirect();
      expect(() => publish(candidateSha, (argv, options) => {
        if (argv[1] === "push") pushes.push(argv);
        if (argv[0] === "git") return runCommand(argv, options);
        expect({ argv: argv.slice(0, 3), during }).toEqual({ argv: ["gh", "pr", "list"], during: true });
        redirect();
        return ok([]);
      }, { expectedRepo: approved })).toThrow(`pushes to '${other}'`);
      expect(pushes).toEqual([]);
      expect([heads(approved), heads(other)]).toEqual(["", ""]);
    }
  });

  test("the same owner and repository on another host is not the approved one", () => {
    git("remote", "add", "origin", "https://evil.example/owner/repo");
    expect(() => publish(git("rev-parse", "HEAD"), (argv, options) => {
      expect(argv[0]).toBe("git");
      expect(argv[1]).not.toBe("push");
      return runCommand(argv, options);
    }, { expectedRepo: "github.com/owner/repo" })).toThrow("expected 'github.com/owner/repo', got 'evil.example/owner/repo'");
  });

  for (const provider of ["github", "gitlab"] as const) {
    const github = provider === "github";
    const host = `${provider}.com`;
    const pr = (id: number, prState: string, sha: string) => github
      ? { number: id, url: `https://${host}/owner/repo/pull/${id}`, state: prState.toUpperCase(), headRefOid: sha, baseRefName: "main" }
      : { iid: id, web_url: `https://${host}/owner/repo/-/merge_requests/${id}`, state: prState === "open" ? "opened" : prState, sha, target_branch: "main" };

    test(`${provider}: closed, merged and superseded requests are left alone, and a new one is opened`, () => {
      git("remote", "add", "origin", `git@${host}:owner/repo.git`);
      const candidateSha = git("rev-parse", "HEAD");
      const listed: unknown[] = [pr(7, "closed", candidateSha), pr(6, "closed", "0".repeat(40)), pr(5, "merged", candidateSha), pr(4, "open", candidateSha)];
      const calls: string[][] = [];
      const runCmd: DeliveryCommandRunner = (argv, options) => {
        if (argv[1] === "ls-remote") return ok(`${candidateSha}\trefs/heads/${branch}`);
        if (argv[0] === "git") return runCommand(argv, options);
        calls.push(argv);
        if (argv[2] === "list") return ok(listed);
        if (argv[2] === "create") return ok(github ? `https://${host}/owner/repo/pull/8\n` : `https://${host}/owner/repo/-/merge_requests/8\n`);
        return ok(pr(8, "open", candidateSha));
      };
      const over = { provider, expectedRepo: `${host}/owner/repo`, expectedTargetBranch: "main" };
      expect(publish(candidateSha, runCmd, { ...over, supersededPrIds: ["4"] })).toMatchObject({ prId: "8", reusedExisting: false, prRepo: `${host}/owner/repo` });
      expect(calls.map((argv) => argv[2])).toEqual(["list", "create", "view"]);
      // glab lists open requests by default and knows no --state
      expect(calls[0].includes("--all")).toBe(false);
      expect(calls[0].join(" ").includes("--state open")).toBe(github);
      for (const argv of calls) expect(argv[argv.indexOf("--repo") + 1]).toBe(github ? "github.com/owner/repo" : "https://gitlab.com/owner/repo");

      // Without the list of superseded ones, the open request is this one
      expect(publish(candidateSha, runCmd, over)).toMatchObject({ prId: "4", reusedExisting: true });
      listed.splice(0, listed.length, pr(9, "open", "0".repeat(40)));
      expect(() => publish(candidateSha, runCmd, over)).toThrow("Expected " + candidateSha);
    });
  }

  test("a failed provider call stays an error, so a delivery is not reopened on a guess", () => {
    const fail = () => ({ exitCode: 1, stdout: "", stderr: "offline" });
    expect(observePublishedPr({ workDir: repo, provider: "github", prId: "1", expectedHeadSha: "a", expectedRepo: "github.com/o/r", runCmd: fail }))
      .toMatchObject({ state: "error", detail: expect.stringContaining("offline") });
  });
});

describe("lockfiles", () => {
  type Json = Record<string, unknown>;
  const zod = { packageName: "zod", version: "3.23.0", ecosystem: "npm" };
  const registry = "https://registry.npmjs.org";
  /** A new package.json may hold dependencies only. */
  const manifest = JSON.stringify({ dependencies: { zod: zod.version } });
  const pkg = (name: string, version: string, over: Json = {}, from = registry): Json =>
    ({ version, resolved: `${from}/${name}/-/${name.split("/").at(-1)}-${version}.tgz`, integrity: `sha512-${name}`, ...over });
  /** The lockfile of the approved change. `packages` adds or replaces places in the tree. */
  const lock = (packages: Json = {}, over: Json = {}) => JSON.stringify({
    name: "app", lockfileVersion: 3, requires: true,
    packages: { "": { name: "app", dependencies: { zod: zod.version } }, "node_modules/zod": pkg("zod", zod.version), ...packages }, ...over,
  });
  const sha256 = (text: string | Buffer) => crypto.createHash("sha256").update(text).digest("hex");
  let store: GoalStore;
  let oldState: string | undefined;

  beforeEach(() => {
    oldState = process.env.SDD_GLOBAL_STATE_DIR;
    process.env.SDD_GLOBAL_STATE_DIR = state;
    const starter = createTempStarterRepo();
    fs.cpSync(starter, repo, { recursive: true });
    fs.rmSync(starter, { recursive: true, force: true });
    const config = fs.readFileSync(path.join(repo, ".sdd/config.yaml"), "utf8");
    commit({ ".sdd/config.yaml": config.replace('profile: "strict"', 'profile: "fast"') });
    store = new GoalStore(repo, "example-sdd-project", "repair");
  });
  afterEach(() => {
    store.close();
    if (oldState === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
    else process.env.SDD_GLOBAL_STATE_DIR = oldState;
  });

  /** Runs one repair whose implementer writes `files`. */
  function edit(files: Record<string, string>, dependencyGuard: DirectFixEngineOptions["dependencyGuard"] = { approvedProposals: [zod] }) {
    store.upsertRun({
      goalId: "repair", runId: "run", planRevision: 1, specSha: "spec", verificationPlanSha: "verify", executionPlanSha: "plan",
      baseBranch: "main", baseSha: git("rev-parse", "HEAD"), candidateSha: null, candidateTreeSha: null, verifiedBaseSha: null,
      initiativeId: "goal-repair-outcome", worktreeDir: repo, branchName: branch, status: "EXECUTING", repairsUsed: 0, baseRefreshesUsed: 0,
      spentUsd: 0, limitUsd: 100, problemCode: null, problemDetail: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    return runManagedDirectFixGroup({
      store, workDir: repo, goalRunId: "run", planRevision: 1, initiativeId: "goal-repair-outcome", groupHash: "hash",
      group: { id: "repair", title: "Repair", objective: "Fix", outcome_ids: ["OUT-1"], engine: "direct-fix", max_files: 50 },
      spec: { schema_version: 1, id: "repair", title: "Repair", goal: "Fix", expected_outcomes: [{ id: "OUT-1", verification_kind: "test", description: "Fix" }] },
      plan: { schema_version: 1, goal_id: "repair", spec_sha: "spec", bindings: [] },
      governor: new ResourceGovernor({ stateDir: state, minAvailableMemoryBytes: 0, minFreeDiskBytes: 0 }),
      driverId: "mock", approvedOutputPaths: Object.keys(files), dependencyGuard,
      mockHandler: (brief) => {
        if (brief.role === "implementer") for (const [file, text] of Object.entries(files)) write(brief.cwd, file, text);
        return { ok: true, summary: "pass", durationMs: 1 };
      },
    });
  }

  /** Each case is a folder of its own with an approved package.json, so one run checks them all. */
  async function refused(cases: Record<string, { lock: string; before?: string; manifestBefore?: string; reason: string }>) {
    const old: Record<string, string> = {};
    const files: Record<string, string> = {};
    for (const [dir, c] of Object.entries(cases)) {
      old[`${dir}/package.json`] = c.manifestBefore ?? '{"name":"app"}';
      if (c.before) old[`${dir}/package-lock.json`] = c.before;
      const before = JSON.parse(c.manifestBefore ?? '{"name":"app"}') as { dependencies?: Json };
      files[`${dir}/package.json`] = JSON.stringify({ ...before, dependencies: { ...before.dependencies, zod: zod.version } });
      files[`${dir}/package-lock.json`] = c.lock;
    }
    commit(old);
    const result = await edit(files);
    expect(result).toMatchObject({ status: "BLOCKED", problemCode: "out-of-scope" });
    for (const [dir, { reason }] of Object.entries(cases)) {
      const start = result.reason!.indexOf(`'${dir}/package-lock.json': `);
      expect({ dir, found: start >= 0 }).toEqual({ dir, found: true });
      const own = result.reason!.slice(start).split("; dependencyGuard:")[0];
      expect({ dir, own }).toEqual({ dir, own: expect.stringContaining(reason) });
    }
    expect(result.reason).not.toContain("package.json'");
    expect(git("log", "--merges", "--oneline")).toBe("");
  }

  test("a paired and approved package.json does not let anything else into package-lock.json", async () => {
    await refused({
      unrelated: { lock: lock({ "node_modules/evil-pkg": pkg("evil-pkg", "9.9.9") }), reason: "'node_modules/evil-pkg@9.9.9': no approved package needs it" },
      direct: { lock: lock({ "": { name: "app", dependencies: { zod: zod.version, "evil-pkg": "9.9.9" } } }), reason: "evil-pkg@9.9.9" },
      version: { lock: lock({ "node_modules/zod": pkg("zod", "3.23.1") }), reason: "locked at '3.23.1'" },
      misplaced: {
        lock: lock({ "node_modules/zod": pkg("zod", zod.version, { dependencies: { left: "^1.0.0" } }), "node_modules/left": pkg("left", "1.0.0"), "node_modules/left/node_modules/evil-pkg": pkg("evil-pkg", "1.0.0") }),
        reason: "evil-pkg@1.0.0': no approved package needs it",
      },
      range: { lock: lock({ "node_modules/zod": pkg("zod", zod.version, { dependencies: { left: "^1.0.0" } }), "node_modules/left": pkg("left", "6.6.6") }), reason: "left@6.6.6" },
      tag: { lock: lock({ "node_modules/zod": pkg("zod", zod.version, { dependencies: { left: "https://evil.example/left.tgz" } }), "node_modules/left": pkg("left", "1.0.0") }), reason: "left@1.0.0" },
      renamed: { lock: lock({ "node_modules/zod": pkg("evil-pkg", zod.version, { name: "evil-pkg" }) }), reason: "'zod' is locked at" },
      unlocked: { lock: lock({ "node_modules/zod": pkg("zod", zod.version, { dependencies: { left: "^1.0.0" } }) }), reason: "'left', which" },
      linked: { lock: lock({ "node_modules/zod": { version: zod.version, link: true } }), reason: "local package" },
      workspace: { lock: lock({ "tools/evil": { version: "1.0.0" } }), reason: "local package 'tools/evil'" },
      traversal: { lock: lock({ "node_modules/../../zod": pkg("zod", zod.version) }), reason: "local package" },
      scripts: { lock: lock({ "": { name: "app", dependencies: { zod: zod.version }, scripts: { postinstall: "x" } } }), reason: "field 'scripts'" },
      topfield: { lock: lock({}, { overrides: {} }), reason: "field 'overrides'" },
      empty: { lock: "{}", reason: "Unsupported lockfileVersion" },
      array: { lock: "[]", reason: "Invalid lockfile" },
      invalid: { lock: "{", reason: "Invalid JSON in package-lock.json" },
      nopackages: { lock: JSON.stringify({ lockfileVersion: 3 }), reason: "Missing 'packages'" },
      legacyonly: { lock: lock({}, { lockfileVersion: 2, dependencies: { zod: pkg("zod", zod.version), "evil-pkg": pkg("evil-pkg", "9.9.9") } }), reason: "node_modules/evil-pkg' in 'dependencies' differs" },
      legacyneeds: { lock: lock({}, { lockfileVersion: 2, dependencies: { zod: pkg("zod", zod.version, { requires: { "evil-pkg": "*" } }) } }), reason: "node_modules/zod' in 'dependencies' differs" },
      v1: { lock: JSON.stringify({ name: "app", lockfileVersion: 1, requires: true, dependencies: { zod: pkg("zod", zod.version), "evil-pkg": pkg("evil-pkg", "9.9.9") } }), reason: "evil-pkg@9.9.9" },
    });
  }, 60_000);

  test("each download comes from the npm registry or one the lockfile used before, and is the package it says", async () => {
    const at = (resolved: unknown) => lock({ "node_modules/zod": { version: zod.version, resolved } });
    const reason = "Unapproved download location";
    const urls = [
      "https://evil.example/zod.tgz", "https://evil.example/zod/-/zod-3.23.0.tgz", "http://registry.npmjs.org/zod/-/zod-3.23.0.tgz",
      "git+https://github.com/colinhacks/zod.git#abc", "file:../zod-3.23.0.tgz", `${registry}/evil-pkg/-/evil-pkg-3.23.0.tgz`,
      `${registry}/zod/-/zod-3.22.0.tgz`, `${registry}/@evil/zod/-/zod-3.23.0.tgz`, `${registry}@evil.example/zod/-/zod-3.23.0.tgz`,
      `${registry}:8443/zod/-/zod-3.23.0.tgz`, `${registry}/zod/-/zod-3.23.0.tgz?from=evil`, "https://evil.example\\@registry.npmjs.org/zod/-/zod-3.23.0.tgz", null,
    ];
    // Places in the old lockfile that are no registry do not become one
    const odd = JSON.stringify({ name: "app", lockfileVersion: 3, packages: { "": { name: "app" }, "node_modules/odd": { version: "1.0.0", resolved: "https://evil.example/odd.tgz" } } });
    await refused({
      ...Object.fromEntries(urls.map((url, i) => [`url${i}`, { lock: at(url), reason }])),
      odd: {
        before: odd, reason,
        lock: JSON.stringify({ ...JSON.parse(odd), packages: { "": { name: "app", dependencies: { zod: zod.version } }, "node_modules/odd": JSON.parse(odd).packages["node_modules/odd"], "node_modules/zod": pkg("zod", zod.version, {}, "https://evil.example") } }),
      },
    });
  }, 60_000);

  test("what was locked before stays as it was", async () => {
    const keep = pkg("keep", "1.0.0", { dependencies: { low: "^1.0.0" } });
    const low = pkg("low", "1.0.0");
    const manifestBefore = JSON.stringify({ name: "app", dependencies: { keep: "1" } });
    const root = { name: "app", dependencies: { keep: "1", zod: zod.version } };
    const before = JSON.stringify({ name: "app", lockfileVersion: 3, requires: true, packages: { "": { name: "app", dependencies: { keep: "1" } }, "node_modules/keep": keep, "node_modules/low": low } });
    const now = (packages: Json, over: Json = {}) => lock({ "": root, "node_modules/keep": keep, "node_modules/low": low, ...packages }, over);
    const needsLow = { "node_modules/zod": pkg("zod", zod.version, { dependencies: { low: "^1.0.0" } }) };
    const base = { before, manifestBefore };
    await refused({
      swapped: { ...base, lock: now({ "node_modules/keep": { ...keep, integrity: "sha512-other" } }), reason: "node_modules/keep@1.0.0': no approved package needs it" },
      integrity: { ...base, lock: now({ ...needsLow, "node_modules/low": { ...low, integrity: "sha512-other" } }), reason: "change to 'integrity'" },
      grown: { ...base, lock: now({ ...needsLow, "node_modules/low": { ...low, dependencies: { "evil-pkg": "*" } }, "node_modules/evil-pkg": pkg("evil-pkg", "1.0.0") }), reason: "change to 'dependencies'" },
      dropped: { ...base, lock: lock({ "": root, "node_modules/keep": keep }), reason: "Removal of 'low'" },
      undeclared: { ...base, lock: now({ "": { name: "app", dependencies: { zod: zod.version } } }), reason: "Removal of 'keep'" },
      downgraded: { ...base, lock: now({}, { lockfileVersion: 2 }), reason: "field 'lockfileVersion'" },
      retitled: { ...base, lock: now({ "": { ...root, engines: { node: "*" } } }), reason: "field 'engines'" },
    });
  }, 60_000);

  test("exactly the approved package and what it needs can land, new or as an update", async () => {
    const mirror = "https://npm.example/api/npm";
    const oldZod = pkg("zod", "2.0.0", { dependencies: { gone: "1.0.0" } }, mirror);
    commit({
      "update/package.json": JSON.stringify({ name: "app", dependencies: { zod: "2.0.0" } }),
      "update/package-lock.json": lock({ "": { name: "app", dependencies: { zod: "2.0.0" } }, "node_modules/zod": oldZod, "node_modules/gone": pkg("gone", "1.0.0", {}, mirror), "node_modules/shared": pkg("shared", "1.2.0", { dev: true }, mirror) }),
    });
    const files = {
      "alone/package.json": manifest,
      "alone/package-lock.json": lock(),
      "tree/package.json": manifest,
      "tree/npm-shrinkwrap.json": lock({
        "node_modules/zod": pkg("zod", zod.version, {
          dependencies: { "@scope/a": "^1.0.0 || ^2.0.0", "b-cjs": "npm:b@~4.2.0" }, optionalDependencies: { native: "1.x" }, peerDependencies: { host: ">=1.0.0 <3" },
        }),
        "node_modules/@scope/a": pkg("@scope/a", "2.1.0", { dependencies: { c: "*" } }),
        "node_modules/@scope/a/node_modules/c": pkg("c", "1.0.0"),
        "node_modules/b-cjs": pkg("b", "4.2.3", { name: "b" }),
        "node_modules/native": pkg("native", "1.9.0", { optional: true, os: ["linux"] }),
        "node_modules/host": pkg("host", "2.0.0", { peer: true }),
      }),
      "old/package.json": manifest,
      "old/package-lock.json": JSON.stringify({
        name: "app", lockfileVersion: 1, requires: true,
        dependencies: { zod: pkg("zod", zod.version, { requires: { "b-cjs": "npm:b@^4.2.0" }, dependencies: { "b-cjs": { ...pkg("b", "4.2.3"), version: "npm:b@4.2.3" } } }) },
      }),
      "both/package.json": manifest,
      "both/package-lock.json": lock({}, { lockfileVersion: 2, dependencies: { zod: pkg("zod", zod.version) } }),
      "update/package.json": JSON.stringify({ name: "app", dependencies: { zod: zod.version } }),
      "update/package-lock.json": lock({
        "node_modules/zod": pkg("zod", zod.version, { dependencies: { shared: "^1.0.0" } }, mirror), "node_modules/shared": pkg("shared", "1.2.0", {}, mirror),
      }),
    };
    const result = await edit(files);
    expect({ status: result.status, reason: result.reason }).toMatchObject({ status: "READY_FOR_VERIFICATION" });
    for (const [file, text] of Object.entries(files)) expect(git("show", `HEAD:${file}`)).toBe(text);
  }, 60_000);

  const unreadable = {
    npm: ["bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml"], pip: ["uv.lock", "poetry.lock", "Pipfile.lock"], other: ["Cargo.lock", "go.sum", "Gemfile.lock"],
  };
  const lockfiles = Object.values(unreadable).flat();
  const contents = Object.fromEntries([["package.json", manifest], ["requirements.txt", "my-pkg==1.0\n"], ...lockfiles.map((file) => [file, `${file} evil-pkg\n`])]);
  const proposals = [zod, { packageName: "my-pkg", version: "1.0", ecosystem: "pip" }];
  const hashes = Object.fromEntries(lockfiles.map((file) => [file, sha256(contents[file])]));

  test("a lockfile without a parser is refused, also with the hash of another content or another file", async () => {
    const result = await edit(contents, {
      approvedProposals: proposals, allowedManifestFiles: Object.keys(contents),
      approvedLockfileHashes: { "bun.lock": sha256("reviewed"), "yarn.lock": hashes["uv.lock"], "app/uv.lock": hashes["uv.lock"] },
    });
    expect(result).toMatchObject({ status: "BLOCKED", problemCode: "out-of-scope" });
    expect(result.reason).not.toContain("'package.json'");
    for (const file of lockfiles) expect(result.reason).toContain(`'${file}': `);
    for (const file of [...unreadable.npm, ...unreadable.pip]) expect(result.reason).toContain(`approve its SHA-256 (${hashes[file]})`);
  }, 60_000);

  test("the exact reviewed content is accepted, and a reviewed package-lock.json as well", async () => {
    const files: Record<string, string> = { ...contents, "package-lock.json": lock({ "node_modules/reviewed": pkg("reviewed", "1.0.0") }) };
    const result = await edit(files, {
      approvedProposals: proposals, approvedLockfileHashes: { ...hashes, "package-lock.json": sha256(files["package-lock.json"]) },
    });
    expect({ status: result.status, reason: result.reason }).toMatchObject({ status: "READY_FOR_VERIFICATION" });
    expect(git("show", "HEAD:bun.lockb")).toBe(contents["bun.lockb"].trim());
  }, 60_000);

  test("a hash does not lift the list of allowed files, and is not ignored without proposals", async () => {
    const files = { "yarn.lock": "reviewed\n", "bun.lock": "changed after the review\n" };
    const approvedLockfileHashes = { "yarn.lock": sha256(files["yarn.lock"]), "bun.lock": sha256("reviewed\n") };
    const result = await edit(files, { allowedManifestFiles: ["bun.lock"], approvedLockfileHashes });
    expect(result.status).toBe("BLOCKED");
    expect(result.reason).toContain("'yarn.lock': Unapproved dependency file");
    expect(result.reason).toContain("'bun.lock': Lockfile requires");
  }, 60_000);
});
