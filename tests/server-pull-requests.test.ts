import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { changeGitHub, mergeOnGitHub, readGitHub } from "../e2e/lib/fake-gh.ts";
import type { RunFactoryOptions } from "../src/factory/orchestrator.ts";
import { withoutLocalPaths } from "../src/factory/local-paths.ts";
import { approveGate } from "../src/factory/state-machine.ts";
import { GitLabCliVcsAdapter } from "../src/factory/vcs/index.ts";
import { listOpenFixes, startFix } from "../src/fix.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";
import { git, goodFix, makeRepo, read, removeTempDirs, run, tempDirs, TOTAL, write } from "./helpers/small-fix.ts";

const PATH = process.env.PATH;
let bin: string;
beforeEach(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-bin-"));
  tempDirs.push(bin);
  process.env.PATH = `${bin}:${PATH}`;
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\nexec '${process.execPath}' '${REPO_ROOT}/e2e/lib/fake-gh.ts' "$@"\n`, { mode: 0o755 });
});
afterEach(() => {
  process.env.PATH = PATH;
  removeTempDirs();
});

/** A clone of a repository on a simulated GitHub, with an open fix and an uncommitted file. */
function setup() {
  const dir = makeRepo();
  const server = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-hub-"));
  tempDirs.push(server);
  const hub = path.join(server, "shop.git");
  git(dir, "init", "-q", "--bare", hub);
  git(dir, "remote", "add", "origin", hub);
  git(dir, "push", "-q", "origin", "trunk");
  write(dir, "notes.txt", "mine\n");
  const { id } = startFix(dir, { what: "Totals drop half a cent" });
  const events: string[] = [];
  const github = (implement: (cwd: string) => unknown = goodFix, options: Parameters<typeof run>[3] = {}) =>
    run(dir, id, implement, { vcsProvider: "github", onEvent: (e) => events.push(e), ...options } as Partial<RunFactoryOptions>);
  const approve = async () => {
    approveGate(dir, "gate_6_promote", "Ann", "ok", id);
    return (await github()).result;
  };
  return { dir, hub, id, events, github, approve, onServer: () => git(hub, "show", "trunk:src/total.ts"), status: () => git(dir, "status", "--porcelain") };
}

describe("A fix with a pull request on GitHub", () => {
  test("opens one, reports the reviews in it, merges it there and updates the checkout", async () => {
    const { dir, hub, id, events, github, approve, onServer, status } = setup();
    let reviews = 0;
    const { result } = await github(goodFix, {
      review: (brief) =>
        brief.role === "reviewer_spec" && ++reviews === 1
          ? { ok: false, summary: "Not yet", issues: [{ id: "R-1", axis: "spec", severity: "blocking", description: "Refunds are still wrong", evidence: `${fs.realpathSync(brief.cwd)}/src/total.ts:2`, status: "open" }] }
          : {},
    });
    const [pull] = readGitHub(hub).pulls;
    expect(result).toMatchObject({ status: "PAUSED_AT_GATE", pullRequest: { url: pull.url } });
    expect(pull).toMatchObject({ state: "OPEN", baseRefName: "trunk", headRefName: `sdd/${id}` });
    expect(pull.comments.map((c) => c.body).join("\n")).toContain("- Refunds are still wrong (`src/total.ts:2`)");
    // What is on the server is what gets approved
    expect(git(hub, "show", `sdd/${id}:src/total.ts`)).toContain("Math.round");
    expect(onServer()).toBe(TOTAL);

    expect((await approve()).status).toBe("DONE");
    expect(readGitHub(hub).pulls).toMatchObject([{ state: "MERGED" }]);
    expect(onServer()).toContain("Math.round");
    expect(events.join("\n")).toContain(`[VCS] Merged ${pull.url}`);
    expect([git(dir, "rev-parse", "trunk"), status()]).toEqual([git(hub, "rev-parse", "trunk"), "?? notes.txt\n"]);
    expect(listOpenFixes(dir)).toEqual([]);
  }, 60_000);

  test("a refusal of the server is final: nothing is merged locally, and approving again works once it is allowed", async () => {
    const { dir, hub, github, approve, onServer } = setup();
    await github();
    changeGitHub(hub, { protected: true });
    const refused = await approve();
    expect(refused.status).toBe("BLOCKED");
    expect(refused.blockedReason).toContain("the base branch policy prohibits the merge");
    expect([read(dir, "src/total.ts"), onServer()]).toEqual([TOTAL, TOTAL]);
    expect(readGitHub(hub).pulls).toMatchObject([{ state: "OPEN" }]);
    expect(listOpenFixes(dir)).toMatchObject([{ stage: "runtime_verify", status: "awaiting_gate" }]); // Or nobody could try again

    changeGitHub(hub, { protected: false });
    expect((await approve()).status).toBe("DONE");
    expect(readGitHub(hub).pulls).toMatchObject([{ state: "MERGED" }]);
    expect(read(dir, "src/total.ts")).toContain("Math.round");
  }, 60_000);

  test("merged by someone on the server: approving afterwards closes it, and colleagues do not see an open fix", async () => {
    const { dir, hub, github, approve, status } = setup();
    await github();
    mergeOnGitHub(hub, 1, "--squash");
    const colleague = path.join(path.dirname(hub), "colleague");
    git(dir, "clone", "-q", "--branch", "trunk", hub, colleague);
    expect(listOpenFixes(colleague)).toEqual([]);

    expect(listOpenFixes(dir)).toHaveLength(1);
    expect((await approve()).status).toBe("DONE");
    expect(readGitHub(hub).pulls).toHaveLength(1);
    expect(read(dir, "src/total.ts")).toContain("Math.round");
    expect([listOpenFixes(dir), status()]).toEqual([[], "?? notes.txt\n"]);
  }, 60_000);

  test("waiting for checks is not reported as merged, and a checkout with commits of its own is left alone", async () => {
    const { dir, hub, events, github, approve, onServer } = setup();
    write(dir, ".sdd/config.yaml", read(dir, ".sdd/config.yaml").replace("provider: ", "merge_queue:\n      mode: provider-native\n    provider: "));
    git(dir, "commit", "-qam", "queue");
    git(dir, "push", "-q", "origin", "trunk");
    await github();
    changeGitHub(hub, { checking: true });
    expect((await approve()).status).toBe("DONE");
    expect([onServer(), readGitHub(hub).pulls[0].state]).toEqual([TOTAL, "OPEN"]);
    expect(events.filter((e) => /\[VCS\] (Merged|https)/.test(e))).toEqual(["[VCS] https://github.invalid/ann/shop/pull/1 is accepted and merges by itself when its checks have passed."]);
  }, 60_000);

  test("local commits of the person are not touched by the merge", async () => {
    const { dir, events, github, approve, onServer } = setup();
    await github();
    write(dir, "own.txt", "x\n");
    git(dir, "add", "own.txt");
    git(dir, "commit", "-qm", "own work");
    const own = git(dir, "rev-parse", "HEAD");
    expect((await approve()).status).toBe("DONE");
    expect([git(dir, "rev-parse", "HEAD"), onServer().includes("Math.round")]).toEqual([own, true]);
    expect(events.join("\n")).toContain("Your local 'trunk' does not have it yet");
  }, 60_000);

  test("what is missing is said before an agent is paid", async () => {
    const { dir, hub, id, github } = setup();
    fs.renameSync(hub, `${hub}.gone`);
    let started = 0;
    await expect(github(() => started++)).rejects.toThrow(/Could not push 'sdd\/.*' to 'origin'[\s\S]*--vcs local-git/);
    expect(started).toBe(0);

    const sdd = (env: Record<string, string>) =>
      Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "fix", "Another one", "--vcs", "github", "--driver", "mock", "--yes"], { cwd: dir, env: { ...process.env, ...env }, stdin: "ignore", stderr: "pipe" }).stderr.toString();
    git(dir, "remote", "remove", "origin");
    expect(sdd({})).toContain("there is no git remote 'origin'");
    const without = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-nogh-"));
    tempDirs.push(without);
    fs.symlinkSync(Bun.which("git")!, path.join(without, "git"));
    expect(sdd({ PATH: without })).toContain("which needs 'gh'. Install it and log in");
    expect(listOpenFixes(dir).map((f) => f.id)).toEqual([id]);
  }, 60_000);
});

test("folders of this machine do not get into what agents report", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-paths-")));
  tempDirs.push(dir);
  const report = (text: string) => withoutLocalPaths({ ok: true, durationMs: 1, summary: text }, [dir]).summary;
  expect(report(`Fixed [total.ts](${dir}/src/total.ts:5) in ${dir}.`)).toBe("Fixed [total.ts](src/total.ts:5) in ..");
  expect(report(`${dir}-old/a.ts and ${os.homedir()}/.codex/config.toml`)).toBe(`${dir}-old/a.ts and ~/.codex/config.toml`);
  expect(report("Nothing to shorten")).toBe("Nothing to shorten");
});

test("GitLab gets the same steps in its own commands", () => {
  const { dir, hub } = setup();
  const log = path.join(bin, "glab.log");
  // Answers like glab: no merge request at first, open after `create`, merged after `merge`
  fs.writeFileSync(
    path.join(bin, "glab"),
    `#!/bin/sh\necho "$*" >> '${log}'\ncase "$2" in\n view) [ -f '${bin}/state' ] || exit 1; printf '{"web_url":"https://gitlab.invalid/shop/-/merge_requests/1","state":"%s","merge_commit_sha":"abcdef1234"}' "$(cat '${bin}/state')";;\n create) printf opened > '${bin}/state'; echo "https://gitlab.invalid/shop/-/merge_requests/1";;\n merge) printf merged > '${bin}/state';;\nesac\n`,
    { mode: 0o755 },
  );
  const vcs = new GitLabCliVcsAdapter({ base_branch: "trunk", merge_strategy: "squash" });
  const pr = vcs.ensureChangePr({ rootDir: dir, initiativeId: "x", title: "X" });
  expect(fs.existsSync(log)).toBe(false); // Nothing to show yet
  goodFix(dir);
  vcs.commitStage({ rootDir: dir, pr, stage: "code", message: "x" });
  expect(pr.url).toBe("https://gitlab.invalid/shop/-/merge_requests/1");
  expect(git(hub, "show", "sdd/x:src/total.ts")).toContain("Math.round");
  expect(vcs.mergePr({ rootDir: dir, pr, actor: "Ann" })).toMatchObject({ status: "merged", merge_commit: "abcdef1" });
  const commands = fs.readFileSync(log, "utf8");
  expect(commands).toContain("mr create --source-branch sdd/x --target-branch trunk");
  expect(commands).toMatch(/mr merge sdd\/x --squash --sha [0-9a-f]{40} --auto-merge=false --yes/);
}, 60_000);
