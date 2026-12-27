import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git, listRunsWithoutWinner, newImprovementId, startAttempt, withIdeaLock } from "../src/evolve-branches.ts";
import { addInboxItem } from "../src/evolve-inbox.ts";
import { evaluateImprovementOutcomes } from "../src/evolve-outcomes.ts";
import { applyImprovementSpec, listImprovementSpecs, readImprovementSpec, runEvolutionScout } from "../src/evolve.ts";
import type { WorkerBrief, WorkerDriver } from "../src/factory/types.ts";
import { createVcsAdapter } from "../src/factory/vcs/index.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "evolve-branches-test-")));
  dirs.push(dir);
  for (const folder of ["src", "tests", "improvements/proposals", "improvements/inbox"]) fs.mkdirSync(path.join(dir, folder), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/app.ts"), "export const version = 1;\n");
  fs.writeFileSync(path.join(dir, "improvements/README.md"), "# Improvements\n");
  git(["init", "-q", "-b", "main"], dir);
  git(["config", "user.email", "t@example.com"], dir);
  git(["config", "user.name", "T"], dir);
  commitAll(dir, "init");
  return dir;
}
function commitAll(dir: string, message: string) {
  git(["add", "-A"], dir);
  expect(git(["commit", "-q", "-m", message], dir).ok).toBe(true);
}
const show = (dir: string, ref: string, file: string) => git(["show", `${ref}:${file}`], dir);
const filesOn = (dir: string, ref: string) => git(["ls-tree", "-r", "--name-only", ref], dir).stdout.split("\n");
const branches = (dir: string) => git(["for-each-ref", "--format=%(refname:short)", "refs/heads"], dir).stdout.split("\n");
const worktrees = (dir: string) => git(["worktree", "list"], dir).stdout.split("\n").length;

const scores = { real_impact: 5, novelty_vs_codebase: 5, simplicity_fit: 5, pillar_alignment: 5, evidence_strength: 5 };
const pitch = (slug: string) => ({ title: slug, slug, scope: "framework", layer: "Loop", problem: "p", evidence: "e", design: `design of ${slug}`, fix_level: 1, scores });
const says = (out: unknown, onBrief?: (brief: WorkerBrief) => unknown): WorkerDriver => ({
  id: "mock",
  async dispatch(brief) {
    await onBrief?.(brief);
    const text = typeof out === "string" ? out : JSON.stringify(out);
    return { ok: true, summary: text, rawOutput: text, durationMs: 1 };
  },
});
const scout = (dir: string, slugs: string[], opts: { veto?: boolean; from?: string; onBrief?: (b: WorkerBrief) => unknown; events?: string[] } = {}) =>
  runEvolutionScout({
    frameworkRoot: dir,
    offline: true,
    sourcesPath: "none.yaml",
    from: opts.from,
    advocateDriver: says({ candidates: slugs.map(pitch) }, opts.onBrief),
    skepticDriver: says({ reviews: slugs.map((s) => ({ candidate_slug: s, veto: Boolean(opts.veto), critique: "because", scores })) }),
    onEvent: (msg) => opts.events?.push(msg),
  });
/** An implementer that writes these files. */
const writes = (files: Record<string, string>, onBrief?: (brief: WorkerBrief) => void): WorkerDriver =>
  says("done", (brief) => {
    onBrief?.(brief);
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(brief.cwd, file), text);
  });
const apply = (dir: string, specId: string, driver: WorkerDriver, over: Partial<Parameters<typeof applyImprovementSpec>[0]> = {}) =>
  applyImprovementSpec({ frameworkRoot: dir, specId, driver, skepticDriver: says("fine"), verificationCommand: ["true"], ...over });

describe("evolve scout: every run on its own branch", () => {
  test("five runs at once: five ideas, five ids, five logs, and the checkout stays as it was", async () => {
    const dir = makeRepo();
    fs.writeFileSync(path.join(dir, "src/app.ts"), "export const version = 2; // not committed\n");
    const before = git(["status", "--porcelain"], dir).stdout;
    const runs = await Promise.all(
      [1, 2, 3, 4, 5].map(async (n) => {
        const proc = Bun.spawn([process.execPath, path.join(REPO_ROOT, "tests/fixtures/evolve/scout.ts"), dir, String(n)], { stdout: "pipe", stderr: "pipe" });
        const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        expect({ code: await proc.exited, err }).toMatchObject({ code: 0 });
        return JSON.parse(out) as { winner: { id: string; branch: string; specPath: string }; log: string; events: string[] };
      }),
    );
    expect(new Set(runs.map((r) => r.winner.id)).size).toBe(5);
    expect(new Set(runs.map((r) => r.log)).size).toBe(5);
    for (const [i, run] of runs.entries()) {
      expect(show(dir, run.winner.branch, run.winner.specPath).stdout).toContain(`Idea ${i + 1}`);
      expect(show(dir, run.winner.branch, run.log).ok).toBe(true);
      expect(run.events.join("\n")).toContain("Not included: 1 uncommitted file(s), such as src/app.ts");
    }
    expect(git(["status", "--porcelain"], dir).stdout).toBe(before);
    expect(git(["rev-list", "--count", "main"], dir).stdout).toBe("1");
    expect(worktrees(dir)).toBe(1);
    expect(listImprovementSpecs(dir)).toHaveLength(5);
  }, 60_000);

  test("two winners get a branch each; the brief is answered on both and not asked again", async () => {
    const dir = makeRepo();
    const brief = addInboxItem(dir, { title: "Watch the agents", text: "Please design an observer." }).item;
    const seen: string[] = [];
    const first = await scout(dir, ["alpha", "beta"], { onBrief: (b) => seen.push(b.objective) });
    expect(seen[0]).toContain("Please design an observer.");
    expect(first.winners.map((w) => w.branch)).toEqual(first.winners.map((w) => `sdd/evolve-${w.id.toLowerCase()}-${w.slug}`));
    for (const w of first.winners) {
      const files = filesOn(dir, w.branch!).filter((f) => f.startsWith("improvements/") && !f.endsWith("README.md"));
      expect(files.sort()).toEqual([first.arenaLogPath!, `improvements/inbox/archive/${brief.filename}`, w.specPath].sort());
    }

    const events: string[] = [];
    await scout(dir, ["gamma"], { onBrief: (b) => seen.push(b.objective), events });
    expect(seen[1]).not.toContain("Please design an observer.");
    expect(events.join("\n")).toContain(`Skipping the brief ${brief.filename}: it already has a proposal on sdd/evolve-imp-`);
    // Later runs are told about ideas that are only on branches
    expect(seen[1]).toContain(`${first.winners[0].id}:alpha`);

    // Merged and tidied up, while the brief was never committed and is still in the inbox
    git(["merge", "-q", "--no-ff", "--no-edit", first.winners[0].branch!], dir);
    for (const w of first.winners) git(["branch", "-D", w.branch!], dir);
    expect(fs.existsSync(path.join(dir, brief.relPath))).toBe(true);
    await scout(dir, ["delta"], { onBrief: (b) => seen.push(b.objective) });
    expect(seen[2]).not.toContain("Please design an observer.");
  });

  test("a brief that another run is working on is left alone", async () => {
    const dir = makeRepo();
    addInboxItem(dir, { title: "One at a time", text: "Only once." });
    const events: string[] = [];
    const seen: string[] = [];
    await scout(dir, ["outer"], {
      onBrief: () => scout(dir, ["inner"], { events, onBrief: (b) => seen.push(b.objective) }),
    });
    expect(events.join("\n")).toContain("another run is working on it");
    expect(seen[0]).not.toContain("Only once.");
  });

  test("a run without a winner keeps its log on a branch, and the next run can build on it", async () => {
    const dir = makeRepo();
    addInboxItem(dir, { title: "Hard one", text: "Try this." });
    const lost = await scout(dir, ["weak"], { veto: true });
    expect(lost.winners).toEqual([]);
    expect(listRunsWithoutWinner(dir).map((b) => b.name)).toEqual([lost.runBranch!]);

    fs.writeFileSync(path.join(dir, "src/later.ts"), "export {};\n");
    commitAll(dir, "main moves on");
    let sawLog = false;
    let sawLater = false;
    const next = await scout(dir, ["strong"], {
      from: lost.runBranch!.slice("sdd/evolve-run-".length),
      onBrief: (b) => {
        sawLog = fs.existsSync(path.join(b.cwd, lost.arenaLogPath!));
        sawLater = fs.existsSync(path.join(b.cwd, "src/later.ts"));
      },
    });
    expect([sawLog, sawLater]).toEqual([true, true]);
    expect(filesOn(dir, next.winners[0].branch!)).toContain(lost.arenaLogPath!);
    await expect(scout(dir, ["x"], { from: "nope" })).rejects.toThrow("No evolve branch for 'nope'");
  });

  test("without Git the files go to improvements/ as before", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evolve-no-git-"));
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, "improvements"));
    const res = await scout(dir, ["alpha"]);
    expect(res.winners[0].branch).toBeUndefined();
    expect(fs.existsSync(path.join(dir, res.winners[0].specPath))).toBe(true);
    expect(fs.existsSync(path.join(dir, res.arenaLogPath!))).toBe(true);
  });
});

describe("evolve apply: continues on the idea's branch", () => {
  test("code, adopted spec and request end up on that one branch, on top of the current main", async () => {
    const dir = makeRepo();
    const idea = (await scout(dir, ["alpha"])).winners[0];
    fs.writeFileSync(path.join(dir, "src/later.ts"), "export {};\n");
    commitAll(dir, "main moves on");
    let reviewed = "";
    const res = await apply(dir, idea.id, writes({ "src/new.ts": "export const added = 1;\n" }), {
      skepticDriver: says("fine", (b) => (reviewed = (b.inlineContext ?? []).map((c) => c.content).join("\n"))),
    });
    expect(res).toMatchObject({ ok: true, branch: idea.branch, pr: { branch: idea.branch, base_branch: "main" } });
    const files = filesOn(dir, idea.branch!);
    for (const file of ["src/new.ts", "src/later.ts", ".sdd/prs/PR-1.yaml", `improvements/adopted/${path.basename(idea.specPath)}`]) expect(files).toContain(file);
    expect(files).not.toContain(idea.specPath);
    // A read-only reviewer cannot run git diff, so it gets the changes, new files included
    expect(reviewed).toContain("+export const added = 1;");
    expect(reviewed).not.toContain("later.ts");

    expect(git(["status", "--porcelain"], dir).stdout).toBe("");
    expect(branches(dir).sort()).toEqual(["main", idea.branch!]);
    expect(worktrees(dir)).toBe(1);
    // Adopted for everyone only after the merge
    expect(readImprovementSpec(dir, idea.id)?.summary).toMatchObject({ bucket: "proposals", status: "implemented" });
    await expect(apply(dir, idea.id, writes({}))).rejects.toThrow("already implemented on");
    expect(git(["merge", "-q", "--no-ff", "--no-edit", idea.branch!], dir).ok).toBe(true);
    expect(readImprovementSpec(dir, idea.id)?.summary).toMatchObject({ bucket: "adopted", status: "adopted" });
    expect(readImprovementSpec(dir, idea.id)?.summary.branch).toBeUndefined();
    // Counted from the merge, however long the branch waited
    Bun.spawnSync(["git", "commit", "-q", "--amend", "--no-edit"], { cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: "2030-01-02T03:04:05+00:00" } });
    const outcome = evaluateImprovementOutcomes({ frameworkRoot: dir, specs: listImprovementSpecs(dir) }).outcomes[0];
    expect(outcome.adoptedAt).toBe(git(["log", "-1", "--format=%cI"], dir).stdout);
  });

  test("work that does not pass is kept, stays off the idea's branch, and can be continued", async () => {
    const dir = makeRepo();
    const idea = (await scout(dir, ["alpha"])).winners[0];
    const tip = git(["rev-parse", idea.branch!], dir).stdout;
    const failed = await apply(dir, idea.id, writes({ "src/half.ts": "export const half = 1;\n" }), {
      verificationCommand: ["bash", "-c", "echo 'half.ts is not finished'; exit 1"],
    });
    expect(failed).toMatchObject({ ok: false, attemptBranch: `${idea.branch}-attempt-1` });
    expect(show(dir, failed.attemptBranch!, "src/half.ts").stdout).toContain("half = 1");
    expect(git(["rev-parse", idea.branch!], dir).stdout).toBe(tip);
    expect(listImprovementSpecs(dir)).toHaveLength(1);

    let fresh: string[] = [];
    await apply(dir, idea.id, says("no idea", (b) => (fresh = fs.readdirSync(path.join(b.cwd, "src")))));
    expect(fresh).toEqual(["app.ts"]);

    let told = "";
    const passed = await apply(dir, idea.id, writes({ "src/rest.ts": "export {};\n" }, (b) => (told = b.objective)), { continueLast: true });
    expect(told).toContain("half.ts is not finished");
    expect(passed.ok).toBe(true);
    for (const file of ["src/half.ts", "src/rest.ts"]) expect(filesOn(dir, idea.branch!)).toContain(file);
  });

  test("an agent that commits by itself cannot put failed work on the idea's branch", async () => {
    const dir = makeRepo();
    const idea = (await scout(dir, ["alpha"])).winners[0];
    const tip = git(["rev-parse", idea.branch!], dir).stdout;
    const res = await apply(
      dir,
      idea.id,
      says("done", (b) => {
        fs.writeFileSync(path.join(b.cwd, "src/own.ts"), "export {};\n");
        commitAll(b.cwd, "my own commit");
      }),
      { verificationCommand: ["false"] },
    );
    expect(filesOn(dir, res.attemptBranch!)).toContain("src/own.ts");
    expect(git(["rev-parse", idea.branch!], dir).stdout).toBe(tip);
  });

  test("a crash loses nothing: thrown errors and folders of dead runs are both kept", async () => {
    const dir = makeRepo();
    const idea = (await scout(dir, ["alpha"])).winners[0];
    const crashing = says("x", (b) => {
      fs.writeFileSync(path.join(b.cwd, "src/crash.ts"), "export {};\n");
      throw new Error("driver crashed");
    });
    await expect(apply(dir, idea.id, crashing)).rejects.toThrow("driver crashed");
    expect(filesOn(dir, `${idea.branch}-attempt-1`)).toContain("src/crash.ts");

    const dead = startAttempt(dir, idea.branch!, "main"); // Killed: nobody cleans up
    fs.writeFileSync(path.join(dead.dir, "src/killed.ts"), "export {};\n");
    const events: string[] = [];
    const res = await apply(dir, idea.id, writes({ "src/ok.ts": "export {};\n" }), { onEvent: (m) => events.push(m) });
    expect(res.ok).toBe(true);
    expect(events.join("\n")).toContain(`Its work is kept on ${idea.branch}-attempt-2`);
    expect(filesOn(dir, `${idea.branch}-attempt-2`)).toContain("src/killed.ts");
    expect(filesOn(dir, idea.branch!)).not.toContain("src/killed.ts");
    expect(worktrees(dir)).toBe(1);
  });

  test("two runs cannot work on the same idea", async () => {
    const dir = makeRepo();
    const idea = (await scout(dir, ["alpha"])).winners[0];
    await withIdeaLock(dir, idea.id, async () => {
      await expect(apply(dir, idea.id, writes({ "src/a.ts": "" }))).rejects.toThrow(`Another run is already working on ${idea.id}`);
    });
    // A person's own folder is never taken for the leftover of a dead run, whatever its name
    const own = path.join(dir, "sdd-evolve-mine");
    git(["worktree", "add", "-q", own, idea.branch!], dir);
    fs.writeFileSync(path.join(own, "notes.txt"), "mine\n");
    await expect(apply(dir, idea.id, writes({ "src/a.ts": "" }))).rejects.toThrow("Switch that folder to another branch first");
    expect(fs.readFileSync(path.join(own, "notes.txt"), "utf8")).toBe("mine\n");
  });

  test("an idea is built on its own branch, also when another idea carries its proposal", async () => {
    const dir = makeRepo();
    const first = (await scout(dir, ["alpha"])).winners[0];
    const second = (await scout(dir, ["beta"], { from: first.id })).winners[0];
    expect(readImprovementSpec(dir, first.id)?.summary.branch).toBe(first.branch);
    git(["branch", "-D", first.branch!], dir);
    const tip = git(["rev-parse", second.branch!], dir).stdout;
    const res = await apply(dir, first.id, writes({ "src/a.ts": "export {};\n" }));
    expect(res).toMatchObject({ ok: true, branch: first.branch });
    expect(git(["rev-parse", second.branch!], dir).stdout).toBe(tip);
  });

  test("secrets are never committed, and the work is not deleted either", async () => {
    const dir = makeRepo();
    const idea = (await scout(dir, ["alpha"])).winners[0];
    const events: string[] = [];
    const key = ["sk-ant-", "ABCDEFGHIJKLMNOPQRSTUVWX123456"].join("");
    await expect(apply(dir, idea.id, writes({ "src/key.ts": `export const key = "${key}";\n` }), { onEvent: (m) => events.push(m) })).rejects.toThrow("contains secrets");
    const folder = /stays in (\S+)\. /.exec(events.join("\n"))![1];
    expect(fs.existsSync(path.join(folder, "src/key.ts"))).toBe(true);
    expect(git(["log", "--all", "--format=%H", "-S", key], dir).stdout).toBe("");
    git(["worktree", "remove", "--force", folder], dir);
  });

  test("the checks run as they would for a person: no chosen model, no recursion guard", async () => {
    const dir = makeRepo();
    const idea = (await scout(dir, ["alpha"])).winners[0];
    const before = process.env.SDD_CLAUDE_MODEL;
    process.env.SDD_CLAUDE_MODEL = "claude-haiku-5-5";
    try {
      const res = await apply(dir, idea.id, writes({ "src/a.ts": "" }), {
        verificationCommand: ["sh", "-c", 'test -z "$SDD_CLAUDE_MODEL$SDD_SELF_IMPROVE_DEPTH"'],
      });
      expect(res.ok).toBe(true);
    } finally {
      if (before === undefined) delete process.env.SDD_CLAUDE_MODEL;
      else process.env.SDD_CLAUDE_MODEL = before;
    }
  });

  test("an implementer that changes nothing has not implemented it", async () => {
    const dir = makeRepo();
    const idea = (await scout(dir, ["alpha"])).winners[0];
    const res = await apply(dir, idea.id, says("All done, tests pass!"));
    expect(res).toMatchObject({ ok: false, attemptBranch: undefined });
    expect(res.summary).toContain("changed nothing");
    expect(branches(dir).sort()).toEqual(["main", idea.branch!]);
  });

  test("a proposal that is only in the checkout still works, committed or not", async () => {
    const dir = makeRepo();
    const file = "improvements/proposals/IMP-007-by-hand.md";
    fs.writeFileSync(path.join(dir, file), `---\nid: IMP-007\nslug: by-hand\ntitle: "By hand"\nstatus: proposed\n---\n# By hand\n`);
    const res = await apply(dir, "IMP-007", writes({ "src/new.ts": "export {};\n" }));
    expect(res).toMatchObject({ ok: true, branch: "sdd/evolve-imp-007-by-hand" });
    expect(filesOn(dir, res.branch)).toContain("improvements/adopted/IMP-007-by-hand.md");
    expect(fs.existsSync(path.join(dir, file))).toBe(true);
  });

  test("a server gets the branch with the code, and its record", async () => {
    const dir = makeRepo();
    const server = fs.mkdtempSync(path.join(os.tmpdir(), "evolve-server-"));
    dirs.push(server);
    git(["init", "-q", "--bare"], server);
    git(["remote", "add", "origin", server], dir);
    git(["push", "-q", "origin", "main"], dir);
    const gh = path.join(server, "gh");
    fs.writeFileSync(gh, `#!/bin/sh\necho "$@" >> "${server}/calls"\n[ "$2" = create ] && echo https://example.com/pull/7\n[ "$2" != view ]\n`, { mode: 0o755 });
    const idea = (await scout(dir, ["alpha"])).winners[0];
    const oldPath = process.env.PATH;
    process.env.PATH = `${server}:${oldPath}`;
    try {
      const res = await apply(dir, idea.id, writes({ "src/new.ts": "export {};\n" }), { vcsProvider: "github" });
      expect(res).toMatchObject({ ok: true, pr: { url: "https://example.com/pull/7" } });
    } finally {
      process.env.PATH = oldPath;
    }
    expect(fs.readFileSync(path.join(server, "calls"), "utf8")).toContain(`pr create --base main --head ${idea.branch}`);
    expect(filesOn(server, idea.branch!)).toContain("src/new.ts");
    expect(show(server, idea.branch!, ".sdd/prs/PR-1.yaml").stdout).toContain("https://example.com/pull/7");
  });

  test("a request that cannot be opened does not cost the work", async () => {
    const dir = makeRepo();
    const idea = (await scout(dir, ["alpha"])).winners[0];
    const res = await apply(dir, idea.id, writes({ "src/new.ts": "export {};\n" }), { vcsAdapter: createVcsAdapter({ provider: "github" }) });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("the pull request could not be opened");
    expect(filesOn(dir, idea.branch!)).toContain("src/new.ts");
  });
});

describe("evolve ids", () => {
  test("random, and never one that is taken", () => {
    const ids = Array.from({ length: 200 }, () => newImprovementId([]));
    expect(new Set(ids).size).toBe(200);
    expect(ids.every((id) => /^IMP-[0-9a-f]{7}$/.test(id))).toBe(true);
  });

  test("a brief gets its id from its content, on any branch", () => {
    const [a, b] = [makeRepo(), makeRepo()];
    addInboxItem(a, { title: "Something else first", text: "other" });
    const add = (dir: string) => addInboxItem(dir, { title: "Same", text: "same text" }).item;
    expect(add(a).filename).toBe(add(b).filename);
    expect(add(a).id).not.toBe("002");
  });

  test("the guide that evolve tells its agents to read exists", () => {
    expect(fs.existsSync(path.join(REPO_ROOT, "improvements/worker.md"))).toBe(true);
  });
});
