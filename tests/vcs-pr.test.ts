import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { setProjectStack } from "../src/compiler.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { createVcsAdapter, listPullRequests, readPullRequest } from "../src/factory/vcs/index.ts";
import { initInitiative, loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function git(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return new TextDecoder().decode(proc.stdout).trim();
}

function createVcsTestRepo(mergeStrategy: "merge" | "squash" | "ff-only" = "merge"): string {
  const tmp = createTempStarterRepo("sdd-vcs-pr-");
  tempDirs.push(tmp);
  setProjectStack({ rootDir: tmp, factory: "headless" });

  const proj = loadProject(tmp);
  proj.config.governance.profile = "strict";
  proj.config.factory = {
    ...(proj.config.factory ?? {}),
    driver: "mock",
    worktree_isolation: false,
    max_fix_cycles: 3,
    vcs: {
      provider: "local-git",
      base_branch: "main",
      branch_prefix: "sdd/",
      merge_strategy: mergeStrategy,
      auto_merge_on_approve: true,
      auto_init_git: true,
      prs_dir: ".sdd/prs",
    },
  };
  fs.writeFileSync(path.join(tmp, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");

  const ctx = proj.context;
  ctx.stage.current = "implementation";
  ctx.stage.status = "in_progress";
  ctx.gates.gate_2_requirements.status = "approved";
  ctx.gates.gate_3_spec.status = "approved";
  ctx.gates.gate_4_plan.status = "approved";
  ctx.gates.gate_5_review.status = "pending";
  ctx.gates.gate_6_promote.status = "pending";
  ctx.tasks = [
    {
      id: "T-01",
      title: "Build orders mart",
      slice_type: "vertical_slice",
      seam: "orders_mart",
      status: "ready",
      blocked_by: [],
      output_paths: ["src/orders_mart.ts"],
      spec_refs: ["REQ-01"],
    },
  ];
  persistContext(tmp, ctx);
  return tmp;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Pluggable VCS / Pull Request Workflow (Change = Branch+PR, Review = Comment, Approve = Merge)", () => {
  test("local-git opens change branch & PR-1, posts FAIL+PASS review comments, records approvals, and merges to main", async () => {
    const tmp = createVcsTestRepo("merge");
    let reviewCycle = 0;

    const authorDriver: WorkerDriver = {
      id: "claude-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        if (brief.stage === "implementation") {
          fs.mkdirSync(path.join(brief.cwd, "src"), { recursive: true });
          fs.writeFileSync(path.join(brief.cwd, "src/orders_mart.ts"), "export const v = 1;\n", "utf8");
          return { ok: true, summary: "Implemented src/orders_mart.ts", durationMs: 2 };
        }
        if (brief.stage === "fix_cycle") {
          fs.writeFileSync(path.join(brief.cwd, "src/orders_mart.ts"), "export const v = 2; // fixed\n", "utf8");
          return { ok: true, summary: "Fixed review issue", durationMs: 2 };
        }
        return { ok: true, summary: `Completed ${brief.stage}`, durationMs: 2 };
      },
    };

    const reviewDriver: WorkerDriver = {
      id: "codex-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        if (brief.role === "reviewer_standards") {
          reviewCycle++;
          if (reviewCycle === 1) {
            return {
              ok: false,
              summary: "Missing null guard on discount_cents",
              durationMs: 2,
              issues: [
                {
                  id: "STD-1",
                  axis: "standards",
                  severity: "blocking",
                  description: "Add COALESCE(discount_cents, 0)",
                  evidence: "src/orders_mart.ts:1",
                  status: "open",
                },
              ],
            };
          }
        }
        return { ok: true, summary: `Review PASS (${brief.role})`, durationMs: 2 };
      },
    };

    const res = await runFactory({
      rootDir: tmp,
      driver: authorDriver,
      driverId: "claude-cli",
      roleDrivers: {
        reviewer_standards: "codex-cli",
        reviewer_spec: "codex-cli",
        verifier: "codex-cli",
      },
      roleDriverInstances: {
        reviewer_standards: reviewDriver,
        reviewer_spec: reviewDriver,
        verifier: reviewDriver,
      },
      autonomous: true,
      enforceStageGatekeepers: false,
    });

    expect(res.status).toBe("DONE");
    expect(res.pullRequest).toBeDefined();
    expect(res.pullRequest?.id).toBe("PR-1");
    expect(res.pullRequest?.branch).toBe("sdd/example-sdd-project");
    expect(res.pullRequest?.base_branch).toBe("main");
    expect(res.pullRequest?.status).toBe("merged");
    expect(res.pullRequest?.merge_commit).toBeTruthy();

    // Verify real local Git state: back on main, change file merged in, merge commit in log!
    expect(git(["branch", "--show-current"], tmp)).toBe("main");
    expect(fs.readFileSync(path.join(tmp, "src/orders_mart.ts"), "utf8")).toContain("fixed");
    const log = git(["log", "--oneline", "-n", "10"], tmp);
    expect(log).toContain("Merge PR-1:");

    // Verify PR ledger persisted with FAIL comment, PASS comments, gate approvals, and MERGED comment
    const pr = readPullRequest(tmp, "PR-1");
    expect(pr).not.toBeNull();
    expect(pr!.comments.some((c) => c.verdict === "FAIL" && c.issues?.[0]?.id === "STD-1")).toBe(true);
    expect(pr!.comments.some((c) => c.role === "verifier" && c.verdict === "PASS")).toBe(true);
    expect(pr!.comments.some((c) => c.verdict === "MERGED")).toBe(true);
    expect(pr!.approvals.map((a) => a.gate_id)).toEqual(["gate_5_review", "gate_6_promote"]);
    expect(fs.existsSync(path.join(tmp, ".sdd/prs/PR-1.md"))).toBe(true);

    // Verify CLI `pr list` and `pr view PR-1`
    const cliList = Bun.spawnSync([process.execPath, path.resolve(import.meta.dir, "../src/cli.ts"), "pr", "list", "--root", tmp], {
      stdout: "pipe",
    });
    expect(cliList.exitCode).toBe(0);
    expect(new TextDecoder().decode(cliList.stdout)).toContain("PR-1 [MERGED] sdd/example-sdd-project -> main");

    const cliView = Bun.spawnSync(
      [process.execPath, path.resolve(import.meta.dir, "../src/cli.ts"), "pr", "view", "PR-1", "--root", tmp],
      { stdout: "pipe" },
    );
    expect(cliView.exitCode).toBe(0);
    expect(new TextDecoder().decode(cliView.stdout)).toContain("STD-1");
  });

  test("each change initiative gets its own branch and sequential PR (PR-1, PR-2) with squash merge support", async () => {
    const tmp = createVcsTestRepo("squash");

    // Create two separate initiatives
    initInitiative(tmp, { id: "feat-alpha", title: "Add Alpha Flag" });
    initInitiative(tmp, { id: "feat-beta", title: "Add Beta Metric" });

    for (const [initId, outFile] of [
      ["feat-alpha", "src/alpha.ts"],
      ["feat-beta", "src/beta.ts"],
    ] as const) {
      const p = loadProject(tmp, { initiativeId: initId });
      p.context.stage.current = "implementation";
      p.context.gates.gate_3_spec.status = "approved";
      p.context.gates.gate_4_plan.status = "approved";
      p.context.tasks = [
        {
          id: "T-01",
          title: `Implement ${initId}`,
          slice_type: "vertical_slice",
          seam: initId,
          status: "ready",
          blocked_by: [],
          output_paths: [outFile],
          spec_refs: ["REQ-01"],
        },
      ];
      persistContext(tmp, p.context, p.contextPath);

      const r = await runFactory({
        rootDir: tmp,
        initiativeId: initId,
        autonomous: true,
        enforceStageGatekeepers: false,
        mockHandler: async (brief) => {
          if (brief.stage === "implementation") {
            fs.mkdirSync(path.join(brief.cwd, "src"), { recursive: true });
            fs.writeFileSync(path.join(brief.cwd, outFile), `export const name = "${initId}";\n`, "utf8");
          }
          return { ok: true, summary: `done ${brief.stage}`, durationMs: 1 };
        },
      });
      expect(r.status).toBe("DONE");
      expect(r.pullRequest?.branch).toBe(`sdd/${initId}`);
      expect(r.pullRequest?.status).toBe("merged");
    }

    const prs = listPullRequests(tmp);
    expect(prs.map((p) => `${p.id}:${p.branch}:${p.status}`)).toEqual([
      "PR-1:sdd/feat-alpha:merged",
      "PR-2:sdd/feat-beta:merged",
    ]);
    expect(git(["branch", "--show-current"], tmp)).toBe("main");
    expect(fs.existsSync(path.join(tmp, "src/alpha.ts"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, "src/beta.ts"))).toBe(true);
    expect(git(["log", "--oneline", "-n", "10"], tmp)).toContain("(squash)");
  }, 60_000);

  test("createVcsAdapter supports configurable disabled, local-git, github, and gitlab providers", () => {
    expect(createVcsAdapter({ provider: "disabled" }).id).toBe("disabled");
    expect(createVcsAdapter({ provider: "local-git" }).id).toBe("local-git");
    expect(createVcsAdapter({ provider: "github" }).id).toBe("github");
    expect(createVcsAdapter({ provider: "gitlab" }).id).toBe("gitlab");
  });

  test("commitStage fails loudly and rolls back completed_action_ids when a pre-commit hook refuses", () => {
    const tmp = createVcsTestRepo("merge");
    const vcs = createVcsAdapter({ provider: "local-git", base_branch: "main", auto_init_git: true });
    const pr = vcs.ensureChangePr({ rootDir: tmp, initiativeId: "hook-refuse", title: "Hook test" });
    expect(pr).toBeTruthy();

    // Install a refusing pre-commit hook
    const hookPath = path.join(tmp, ".git/hooks/pre-commit");
    fs.writeFileSync(hookPath, "#!/bin/sh\necho 'hook refused commit' >&2\nexit 1\n", { mode: 0o755 });

    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src/new_file.ts"), "export const x = 1;\n", "utf8");
    const headBefore = git(["rev-parse", "HEAD"], tmp);

    expect(() =>
      vcs.commitStage({ rootDir: tmp, pr: pr!, stage: "implementation", message: "try commit", actionId: "act-hook-1" }),
    ).toThrow(/git commit failed.*hook refused commit/);

    // HEAD did not move, index was reset, and actionId was rolled back (not marked completed)
    expect(git(["rev-parse", "HEAD"], tmp)).toBe(headBefore);
    const reloaded = readPullRequest(tmp, pr!.id);
    expect(reloaded?.completed_action_ids ?? []).not.toContain("act-hook-1");
  });
});
