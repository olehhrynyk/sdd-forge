import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveWorktreesDir } from "../src/factory/concurrency.ts";
import { runFactory, type RunFactoryOptions } from "../src/factory/orchestrator.ts";
import { checkIfChanged } from "../src/factory/reliability.ts";
import { approveGate, persistContext } from "../src/factory/state-machine.ts";
import { readTrustOutcomes } from "../src/factory/trust-ledger.ts";
import type { WorkerBrief, WorkerResult } from "../src/factory/types.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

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
  return proc.stdout.toString().trimEnd();
}

const ID = "orders-mart";
const SPEC = `.sdd/specs/${ID}/spec.md`;

/** A repository with one product in a subfolder, like ours. Its main initiative has one task left to build. */
function makeRepo(options: { rung?: "draft"; tools?: string } = {}): { repo: string; product: string } {
  const starter = createTempStarterRepo("sdd-own-folder-");
  const repo = `${starter}-repo`;
  tempDirs.push(repo);
  const product = path.join(repo, "data-products/shop/orders");
  fs.mkdirSync(path.dirname(product), { recursive: true });
  fs.renameSync(starter, product);

  const { config, context } = loadProject(product);
  config.governance.profile = "strict";
  config.factory = {
    ...config.factory,
    driver: "mock",
    worktree_isolation: true,
    review_every_phase: false,
    vcs: { provider: "local-git", base_branch: "main", auto_merge_on_approve: true },
    ...(options.rung ? { autonomy_rung: options.rung } : {}),
  };
  write(product, ".sdd/config.yaml", Bun.YAML.stringify(config, null, 2));
  if (options.tools) write(product, ".sdd/tools.yaml", options.tools);
  context.initiative.id = ID;
  context.stage = { ...context.stage, current: "implementation", status: "in_progress" };
  context.artifacts = { ...context.artifacts, spec_path: SPEC };
  for (const gate of ["gate_2_requirements", "gate_3_spec", "gate_4_plan"]) context.gates[gate].status = "approved";
  context.tasks = [
    { id: "T-01", title: "Build orders mart", slice_type: "vertical_slice", seam: "mart", status: "ready", blocked_by: [], output_paths: ["src/mart.ts"], spec_refs: ["REQ-01"] },
  ];
  persistContext(product, context);
  write(product, SPEC, "# Spec\n\n## Requirements\n\n- **REQ-01**: A mart.\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "baseline");
  return { repo, product };
}

async function run(product: string, options: Partial<RunFactoryOptions> = {}, onBrief: (brief: WorkerBrief) => void = () => {}) {
  const events: string[] = [];
  const briefs: WorkerBrief[] = [];
  const result = await runFactory({
    rootDir: product,
    driverId: "mock",
    enforceStageGatekeepers: false,
    onEvent: (e) => events.push(e),
    mockHandler: (brief) => {
      briefs.push(brief);
      onBrief(brief);
      if (brief.role === "implementer") write(brief.cwd, "src/mart.ts", "export const mart = 1;\n");
      return { ok: true, summary: "PASS", durationMs: 1, issues: [] };
    },
    ...options,
  });
  return { result, events, briefs };
}
const approve = (product: string) => approveGate(product, "gate_6_promote", "Ann");
const worktrees = (repo: string) => git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)!.length;

describe("A Factory run without --initiative", () => {
  test("works in its own folder: the shared one keeps its branch, and only the merge changes it", async () => {
    const { repo, product } = makeRepo();
    write(repo, "data-products/shop/other/wip.ts", "someone else's work\n");
    write(product, "src/staged.ts", "staged, not committed\n");
    git(repo, "add", "data-products/shop/orders/src/staged.ts");

    const { result, briefs } = await run(product, { autonomous: true }, () => expect(git(repo, "branch", "--show-current")).toBe("main"));

    expect(result).toMatchObject({ status: "DONE", pullRequest: { status: "merged", branch: `sdd/${ID}` } });
    expect(briefs.length).toBeGreaterThan(1);
    expect(briefs.every((b) => !b.cwd.startsWith(fs.realpathSync(repo)) && !b.cwd.startsWith(repo))).toBe(true);
    expect(git(repo, "branch", "--show-current")).toBe("main");
    expect(read(product, "src/mart.ts")).toContain("mart = 1");
    // The record of the merge belongs to the product, not to the top of the repository
    expect(fs.existsSync(path.join(product, `.sdd/prs/${result.pullRequest!.id}.yaml`))).toBe(true);
    expect(fs.existsSync(path.join(repo, ".sdd"))).toBe(false);
    expect(git(repo, "diff", "--cached", "--name-only")).toBe("data-products/shop/orders/src/staged.ts");
    expect(git(repo, "log", "--all", "--format=%H", "--", "data-products/shop/other", "data-products/shop/orders/src/staged.ts")).toBe("");
    expect(loadProject(product).context.stage.current).toBe("done");
    expect(worktrees(repo)).toBe(1);
  }, 60_000);

  test("waits for approval outside the temporary folder, and takes the approval along", async () => {
    const { repo, product } = makeRepo({ rung: "draft" });
    const first = await run(product);
    expect(first.result).toMatchObject({ status: "PAUSED_AT_GATE", pausedGate: { gateId: "gate_6_promote" } });
    expect(git(repo, "worktree", "list")).toContain(fs.realpathSync(resolveWorktreesDir()));
    expect(git(repo, "branch", "--show-current")).toBe("main");
    expect(fs.existsSync(path.join(product, "src/mart.ts"))).toBe(false);
    // What people look at in their own folder shows where it stands
    expect(loadProject(product).context.gates.gate_6_promote.status).toBe("pending");
    expect(checkIfChanged(product, loadProject(product)).changed).toBe(false);

    approve(product);
    const second = await run(product);
    expect(second.result).toMatchObject({ status: "DONE", pullRequest: { status: "merged" } });
    expect(read(product, "src/mart.ts")).toContain("mart = 1");
    expect(loadProject(product).context.gates.gate_6_promote).toMatchObject({ status: "approved", approvers: [expect.objectContaining({ actor: "Ann" })] });
    expect(worktrees(repo)).toBe(1);
  }, 60_000);

  test("takes an uncommitted spec along once, and never puts the old version over a newer one", async () => {
    const { repo, product } = makeRepo({ rung: "draft" });
    const mine = `${read(product, SPEC)}- **REQ-02**: Uncommitted.\n`;
    write(product, SPEC, mine);
    write(product, "contracts/odcs/new.odcs.yaml", "mine: true\n");
    const first = await run(product, {}, (brief) => expect(read(brief.cwd, "contracts/odcs/new.odcs.yaml")).toBe("mine: true\n"));
    expect(first.events.join("\n")).toContain(`Using your uncommitted ${SPEC}, contracts/odcs/new.odcs.yaml`);
    expect(git(repo, "show", `sdd/${ID}:data-products/shop/orders/${SPEC}`)).toContain("REQ-02");
    expect(read(product, SPEC)).toBe(mine);

    // Someone settles it further on the branch while the run waits
    const folder = git(repo, "worktree", "list", "--porcelain").match(/^worktree (.+sdd-init-.+)$/m)![1];
    write(path.join(folder, "data-products/shop/orders"), SPEC, `${mine}- **REQ-03**: Newer.\n`);
    git(folder, "commit", "-qam", "newer spec");
    approve(product);
    const second = await run(product, { enforceDiffScope: false });
    expect(second.events.join("\n")).not.toContain("Using your uncommitted");
    expect(git(repo, "show", `sdd/${ID}:data-products/shop/orders/${SPEC}`)).toContain("REQ-03");
  }, 60_000);

  test("stays where it is when that folder already has the branch, so an agent's own worktree is not doubled", async () => {
    const { repo, product } = makeRepo({ rung: "draft" });
    git(repo, "switch", "-qc", `sdd/${ID}`);
    const { result, events } = await run(product);
    expect(result.status).toBe("PAUSED_AT_GATE");
    expect(events.join("\n")).not.toContain("[ISOLATION]");
    expect(read(product, "src/mart.ts")).toContain("mart = 1");
  }, 60_000);

  test("stops before paying anyone when a task would write to a file with uncommitted changes where it is merged", async () => {
    const { product } = makeRepo();
    write(product, "src/mart.ts", "half-finished\n");
    const { result, briefs } = await run(product, { autonomous: true });
    expect(result.status).toBe("BLOCKED");
    expect(result.blockedReason).toContain("src/mart.ts (T-01)");
    expect(briefs).toEqual([]);
    expect(read(product, "src/mart.ts")).toBe("half-finished\n");
  }, 60_000);
});

describe("What a new folder is missing", () => {
  const tools = (command: string) =>
    `version: "0.1.0"\ncapabilities:\n  worktree_setup:\n    kind: "cli"\n    stages: ["implementation"]\n    command: "${command}"\n`;

  test("worktree_setup installs it, in the folder of the run and of each task", async () => {
    const { product } = makeRepo({ rung: "draft", tools: tools("mkdir -p node_modules/dep") });
    const seen: boolean[] = [];
    const { events } = await run(product, {}, (brief) => seen.push(fs.existsSync(path.join(brief.cwd, "node_modules/dep"))));
    expect(events.join("\n")).toContain("Ran 'mkdir -p node_modules/dep'");
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every(Boolean)).toBe(true);
  }, 60_000);

  test("a failed setup stops the run and is tried again next time", async () => {
    const { repo, product } = makeRepo({ rung: "draft", tools: tools("ls missing-lockfile") });
    for (let i = 0; i < 2; i++) {
      const { result, briefs } = await run(product);
      expect(result.status).toBe("BLOCKED");
      expect(result.blockedReason).toContain("'ls missing-lockfile' (worktree_setup in .sdd/tools.yaml) failed");
      expect(briefs).toEqual([]);
      expect(worktrees(repo)).toBe(1);
    }
  }, 60_000);

  test("without it, the run says that node_modules is not there", async () => {
    const { repo, product } = makeRepo({ rung: "draft" });
    write(repo, ".git/info/exclude", "node_modules/\n");
    write(product, "node_modules/dep/index.js", "\n");
    expect((await run(product)).events.join("\n")).toContain("The new folder has no node_modules");
  }, 60_000);
});

describe("A scheduled run of a change that got stuck on its own branch", () => {
  const reviewSaysNo = (brief: WorkerBrief): WorkerResult =>
    brief.role === "reviewer_spec"
      ? { ok: false, summary: "no", durationMs: 1, issues: [{ id: "R-1", axis: "spec", severity: "blocking", description: "Wrong", evidence: "src/mart.ts:1", status: "open" }] }
      : { ok: true, summary: "PASS", durationMs: 1, issues: [] };

  async function makeStuckRepo() {
    const { repo, product } = makeRepo();
    const { result } = await run(product, {
      autonomous: true,
      mockHandler: (brief) => {
        if (brief.role === "implementer") write(brief.cwd, "src/mart.ts", "export const mart = 0;\n");
        return reviewSaysNo(brief);
      },
    });
    expect(result).toMatchObject({ status: "BLOCKED", problem: { code: "repair-gave-up" } });
    const changed = () => checkIfChanged(product, loadProject(product)).changed;
    expect(changed()).toBe(false);
    const folder = path.join(git(repo, "worktree", "list", "--porcelain").match(/^worktree (.+sdd-init-.+)$/m)![1], "data-products/shop/orders");
    return { repo, product, folder, changed };
  }

  test("work of others on main does not start it again", async () => {
    const { repo, product } = await makeStuckRepo();
    write(repo, "data-products/shop/other/README.md", "Another product\n");
    git(repo, "add", "data-products/shop/other");
    git(repo, "commit", "-qm", "another product");
    const { result, briefs } = await run(product, { autonomous: true, ifChanged: true });
    expect([result.status, briefs.length]).toEqual(["NO_CHANGE", 0]);
  }, 60_000);

  test("a repair on its branch does, committed or not", async () => {
    const { product, folder, changed } = await makeStuckRepo();
    write(folder, "app/new.ts", "export const fixed = 1;\n");
    expect(changed()).toBe(true);
    git(folder, "add", "-A");
    git(folder, "commit", "-qm", "repair");
    expect(changed()).toBe(true);
    expect((await run(product, { autonomous: true, ifChanged: true })).result.status).toBe("DONE");
  }, 60_000);

  test("so does a setting in the person's own folder", async () => {
    const { product, changed } = await makeStuckRepo();
    fs.appendFileSync(path.join(product, ".sdd/glossary.md"), "\n- **Mart**: A table.\n");
    expect(changed()).toBe(true);
  }, 60_000);
});

test("a scheduled run notices that a merge was undone, although it skips a finished product", async () => {
  const { repo, product } = makeRepo();
  const { result } = await run(product, { autonomous: true });
  expect(result.pullRequest?.status).toBe("merged");
  expect((await run(product, { autonomous: true, ifChanged: true })).result.status).toBe("NO_CHANGE");

  const merge = git(repo, "log", "--merges", "-1", "--format=%H");
  // The Factory's own records changed after the merge, so Git asks what to do with them: keep them
  Bun.spawnSync(["git", "revert", "--no-commit", "-m", "1", merge], { cwd: repo });
  git(repo, "checkout", "HEAD", "--", "data-products/shop/orders/.sdd");
  git(repo, "commit", "-q", "--no-edit");
  expect(fs.existsSync(path.join(product, "src/mart.ts"))).toBe(false);
  expect((await run(product, { autonomous: true, ifChanged: true })).result.status).not.toBe("NO_CHANGE");
  expect(readTrustOutcomes(product).map((o) => o.outcome)).toContain("reverted");
}, 60_000);

describe("Whether there is a repository to make a folder from", () => {
  const WORKTREE = path.resolve(import.meta.dir, "../src/factory/worktree.ts");
  /** Asks in a process of its own, with a git that fails the first `failures` times. */
  function ask(dir: string, failures: number): string {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-git-"));
    tempDirs.push(bin);
    const count = path.join(bin, "count");
    fs.writeFileSync(count, "");
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\nif [ "$(wc -l < '${count}')" -lt ${failures} ]; then echo x >> '${count}'; echo 'cannot fork' >&2; exit 1; fi\nexec '${Bun.which("git")}' "$@"\n`,
      { mode: 0o755 },
    );
    const code = `import { isGitRepoWithCommit } from ${JSON.stringify(WORKTREE)}; try { console.log(isGitRepoWithCommit(${JSON.stringify(dir)})) } catch (e) { console.log(e.message) }`;
    return Bun.spawnSync([process.execPath, "-e", code], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "inherit" }).stdout.toString().trim();
  }

  test("a git that fails is not taken for 'no': the run would switch the branch in the person's folder", () => {
    const { repo, product } = makeRepo();
    expect(ask(product, 1)).toBe("true");
    expect(ask(product, 99)).toBe(`git does not answer in ${product}: cannot fork`);
    expect(ask(repo, 0)).toBe("true");
  }, 30_000);

  test("a folder without git and a repository without a commit are a clear 'no'", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-no-git-"));
    tempDirs.push(dir);
    expect(ask(dir, 0)).toBe("false");
    git(dir, "init", "-q");
    expect(ask(dir, 0)).toBe("false");
  }, 30_000);
});
