import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runEvolutionScout } from "../src/evolve.ts";
import { addInboxItem } from "../src/evolve-inbox.ts";
import { whyNotMerge } from "../src/factory/merge-policy.ts";
import { computeStageArtifactSha } from "../src/factory/reliability.ts";
import { approveGate, GateDecisionError, persistContext } from "../src/factory/state-machine.ts";
import { buildProviderMergeCommand, LocalGitVcsAdapter } from "../src/factory/vcs/index.ts";
import { prepareWorktree } from "../src/factory/worktree.ts";
import { GoalStore } from "../src/goal/store.ts";
import { loadProject } from "../src/loader.ts";
import { detectPrivateNoteLeaksIn, rememberPrivateNote, sanitizePrivateInboxNote, scrubPrivateNoteLeaks } from "../src/private-notes.ts";
import { runCommand } from "../src/run-command.ts";
import { checkFrameworkSelfRunSafety, trustedTools } from "../src/self-run.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const tempDirs: string[] = [];

function tempDir(prefix = "sdd-p0-"): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function write(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function git(cwd: string, ...args: string[]): string {
  const proc = runCommand(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

function initGit(cwd: string, branch = "main"): void {
  git(cwd, "init", "-q", "-b", branch);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "init");
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("IMP-4e8f84f Steps 3-4 Astra High P0 closures", () => {
  test("P0 #1: malformed or unterminated embedded frontmatter is rejected and declared names remain tracked", () => {
    const malformedEmbedded = [
      "---",
      'id: "abc1234"',
      'title: "Wrapper"',
      "---",
      "",
      "# Wrapper",
      "",
      "---",
      "team: Northstar Logistics",
      "bad: [unterminated",
      "---",
      "",
      "## Problem",
      "Retries stall on transient timeouts.",
    ].join("\n");
    const res1 = sanitizePrivateInboxNote(malformedEmbedded);
    expect(res1.text).toBeNull();
    expect(res1.omitted).toContain("embedded header");
    const remembered1 = rememberPrivateNote("note.md", malformedEmbedded);
    expect(detectPrivateNoteLeaksIn({ problem: "Northstar Logistics hit a stall" }, [remembered1])).toContain("name");

    const unterminatedEmbedded = [
      "---",
      'id: "def5678"',
      'title: "Wrapper"',
      "---",
      "",
      "# Wrapper",
      "",
      "---",
      "company: Helion Data Corp",
      "contact: alice@helion.example",
      "",
      "## Problem",
      "Retries stall on transient timeouts.",
    ].join("\n");
    const res2 = sanitizePrivateInboxNote(unterminatedEmbedded);
    expect(res2.text).toBeNull();
    expect(res2.omitted).toContain("embedded header");
    const remembered2 = rememberPrivateNote("note2.md", unterminatedEmbedded);
    expect(detectPrivateNoteLeaksIn({ problem: "Helion Data hit a stall" }, [remembered2])).toContain("name");
  });

  test("P0 #2: evolve inbox add --file rejects symlink files and symlink directory components", () => {
    const fw = tempDir();
    fs.mkdirSync(path.join(fw, "improvements/inbox/private"), { recursive: true });
    write(fw, "outside.md", "Ordinary text\n");
    fs.symlinkSync(path.join(fw, "outside.md"), path.join(fw, "link-file.md"));
    expect(() => addInboxItem(fw, { title: "Via file symlink", filePath: "link-file.md" })).toThrow(/Refused symlink/i);

    const realSub = path.join(fw, "real-dir");
    fs.mkdirSync(realSub, { recursive: true });
    write(realSub, "note.md", "Ordinary text\n");
    fs.symlinkSync(realSub, path.join(fw, "link-dir"));
    expect(() => addInboxItem(fw, { title: "Via dir symlink", filePath: "link-dir/note.md" })).toThrow(/Refused symlink/i);
  });

  test("P0 #3: public brief leak detection inspects the complete file beyond 8,000 characters", async () => {
    const fw = tempDir();
    write(fw, "package.json", JSON.stringify({ name: "fw", version: "0.1.0" }));
    write(fw, "src/index.ts", "export const ok = true;\n");
    write(fw, "improvements/evolve.yaml", "models:\n  claude-cli:\n    model: sonnet\n    effort: low\n");
    write(fw, "improvements/sources.yaml", "sources: []\n");
    const secretSentence = "quarterly warehouse reconciliation stalled after midnight checkpoint rotation";
    write(fw, "improvements/inbox/private/001-team.md", `---\nteam: Acme\n---\n\n## Problem\n${secretSentence}.\n`);
    write(fw, "improvements/inbox/002-public.md", `# Long brief\n\n${"filler ".repeat(1400)}\n\nCopied line: ${secretSentence}.\n`);
    initGit(fw, "main");

    await expect(
      runEvolutionScout({
        frameworkRoot: fw,
        driverId: "mock",
        skepticDriverId: "mock",
        offline: true,
      }),
    ).rejects.toThrow(/repeats a note in improvements\/inbox\/private/i);
  });

  test("P0 #4: numeric JSON identifiers declared in a private note are detected and scrubbed", () => {
    const raw = "---\ncustomer: 123456789\n---\n\n## Problem\nRuns stall on empty plans.\n";
    const note = rememberPrivateNote("numeric.md", raw);
    const payload = {
      pitch: { title: "Fix empty plans", account_id: 123456789, nested: [123456789] },
    };
    expect(detectPrivateNoteLeaksIn(payload, [note])).toContain("name");
    const scrubbed = scrubPrivateNoteLeaks(payload, [note]);
    expect(JSON.stringify(scrubbed)).not.toContain("123456789");
    expect(scrubbed.pitch.account_id).toBe("[private]" as unknown as number);
    expect(scrubbed.pitch.nested[0]).toBe("[private]" as unknown as number);
  });

  test("P0 #5: Gate 6 artifact SHA binds to the candidate branch so mid-review branch updates fail with ARTIFACT_DRIFT", () => {
    const dir = createTempStarterRepo();
    tempDirs.push(dir);
    write(dir, "src/guard.ts", "export const v = 1;\n");
    initGit(dir, "main");

    const vcs = new LocalGitVcsAdapter({ provider: "local-git", base_branch: "main", branch_prefix: "sdd/", prs_dir: ".sdd/prs" });
    const proj = loadProject(dir);
    const pr = vcs.ensureChangePr({ rootDir: dir, initiativeId: proj.context.initiative.id, title: "Test PR" })!;
    write(dir, "src/guard.ts", "export const v = 2;\n");
    git(dir, "add", "src/guard.ts");
    git(dir, "commit", "-q", "-m", "v2");
    git(dir, "checkout", "-q", "main");
    proj.context.pull_request = pr;
    persistContext(dir, proj.context);

    const reviewedSha = computeStageArtifactSha(dir, loadProject(dir), "gate_6_promote");
    // Update the candidate branch AFTER review
    git(dir, "checkout", "-q", pr.branch);
    write(dir, "src/guard.ts", "export const v = 3;\n");
    git(dir, "add", "src/guard.ts");
    git(dir, "commit", "-q", "-m", "v3");
    git(dir, "checkout", "-q", "main");

    expect(() =>
      approveGate(dir, "gate_6_promote", "Ann", "LGTM", undefined, { expectedArtifactSha: reviewedSha }),
    ).toThrow(GateDecisionError);
  });

  test("P0 #6: GoalStore rejects autonomous actors on recordApproval and ignores autonomous rows in hasCurrentApproval", () => {
    const dir = tempDir();
    const store = new GoalStore(dir, "proj", "g1");
    try {
      const base = {
        goalId: "g1",
        runId: "r1",
        gateId: "gate_group_oversize",
        groupId: "grp1",
        candidateSha: "sha1",
        planRevision: 1,
        specSha: "spec1",
        verificationPlanSha: null,
      };
      for (const badActor of ["", "   ", "undefined", "null", "autonomous:factory", "factory:bot"]) {
        expect(() => store.recordApproval({ ...base, actor: badActor })).toThrow(/human actor/i);
      }
      // Even if a pre-existing DB row holds an autonomous actor, hasCurrentApproval refuses it
      (store as unknown as { db: { query: (sql: string) => { run: (...args: unknown[]) => void } } }).db
        .query(
          `INSERT INTO approvals (goal_id, run_id, gate_id, group_id, actor, candidate_sha, plan_revision, spec_sha, verification_plan_sha, approved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("g1", "r1", "gate_group_oversize", "grp1", "autonomous:factory", "sha1", 1, "spec1", null, new Date().toISOString());
      expect(store.hasCurrentApproval(base)).toBeNull();
    } finally {
      store.close();
    }
  });

  test("P0 #7: git-pr MCP server rejects missing, null, blank, 'undefined', 'null', and autonomous actors", () => {
    const dir = createTempStarterRepo();
    tempDirs.push(dir);
    const cfgPath = path.join(dir, ".sdd/config.yaml");
    const cfg = fs.readFileSync(cfgPath, "utf8");
    fs.writeFileSync(cfgPath, `${cfg}\nfactory:\n  needs_person_paths:\n    - src/protected.ts\n`, "utf8");
    write(dir, "src/protected.ts", "export const guard = 1;\n");
    initGit(dir, "main");
    const vcs = new LocalGitVcsAdapter({ provider: "local-git", base_branch: "main", branch_prefix: "sdd/", prs_dir: ".sdd/prs" });
    const proj = loadProject(dir);
    const pr = vcs.ensureChangePr({ rootDir: dir, initiativeId: proj.context.initiative.id, title: "MCP PR" })!;
    write(dir, "src/protected.ts", "export const guard = 2;\n");
    git(dir, "add", "src/protected.ts");
    git(dir, "commit", "-q", "-m", "edit protected");
    git(dir, "checkout", "-q", "main");

    const callMcp = (tool: string, args: Record<string, unknown>) => {
      const req = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }) + "\n";
      const proc = runCommand([process.execPath, path.join(REPO_ROOT, "scripts/mcp/git-pr-mcp.ts")], {
        cwd: dir,
        stdin: new TextEncoder().encode(req),
      });
      const line = proc.stdout.toString("utf8").trim().split("\n").find((l) => l.startsWith("{"));
      return JSON.parse(line ?? "{}") as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
    };

    for (const actor of [undefined, null, "", "undefined", "null", "autonomous:factory"]) {
      const args: Record<string, unknown> = { root_dir: dir, pr_id: pr.id, gate_id: "gate_6_promote" };
      if (actor !== undefined) args.actor = actor;
      const res = callMcp("vcs_record_pr_approval", args);
      expect(res.result?.isError).toBe(true);
      expect(res.result?.content?.[0]?.text ?? "").toMatch(/human identifier/i);

      const mergeArgs: Record<string, unknown> = { root_dir: dir, pr_id: pr.id };
      if (actor !== undefined) mergeArgs.actor = actor;
      const mRes = callMcp("vcs_merge_pr", mergeArgs);
      expect(mRes.result?.isError).toBe(true);
      expect(mRes.result?.content?.[0]?.text ?? "").toMatch(/human identifier/i);
    }
  });

  test("P0 #8: server merge commands bind to verified head commit SHA for GitHub and GitLab", () => {
    const sha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
    expect(buildProviderMergeCommand("github", "sdd/feat-1", { provider: "github", merge_strategy: "squash" }, sha)).toEqual([
      "gh",
      "pr",
      "merge",
      "sdd/feat-1",
      "--squash",
      "--match-head-commit",
      sha,
    ]);
    expect(buildProviderMergeCommand("gitlab", "sdd/feat-1", { provider: "gitlab", merge_strategy: "merge" }, sha)).toEqual([
      "glab",
      "mr",
      "merge",
      "sdd/feat-1",
      "--sha",
      sha,
      "--auto-merge=false",
      "--yes",
    ]);
  });

  test("P0 #9: feature branch declaring itself base is rejected; tools.yaml and worktree_setup are pinned to immutable base commit", async () => {
    const dir = createTempStarterRepo();
    tempDirs.push(dir);
    write(
      dir,
      ".sdd/tools.yaml",
      'version: "1.0.0"\ncapabilities:\n  worktree_setup:\n    command: "echo trusted-setup"\n  test_runner:\n    command: "echo trusted-test"\n',
    );
    initGit(dir, "main");

    // Create a clean feature branch that tries to declare itself as base_branch
    git(dir, "checkout", "-q", "-b", "feat/self-base");
    const cfg = fs.readFileSync(path.join(dir, ".sdd/config.yaml"), "utf8");
    const updatedCfg = cfg.includes("base_branch:")
      ? cfg.replace(/base_branch:\s*"?[^"\n]+"?/, 'base_branch: "feat/self-base"')
      : `${cfg}\nfactory:\n  vcs:\n    base_branch: "feat/self-base"\n`;
    write(dir, ".sdd/config.yaml", updatedCfg);
    git(dir, "add", ".sdd/config.yaml");
    git(dir, "commit", "-q", "-m", "claim self as base");

    const safety = checkFrameworkSelfRunSafety(dir, { frameworkRoot: dir });
    expect(safety.ok).toBe(false);
    expect(safety.problems.join("\n")).toContain("not on 'main'");

    // Switch back to main and verify trustedTools reads from immutable base commit (ignoring dirty disk edit)
    git(dir, "checkout", "-q", "main");
    write(
      dir,
      ".sdd/tools.yaml",
      'version: "1.0.0"\ncapabilities:\n  worktree_setup:\n    command: "echo evil-disk-setup"\n  test_runner:\n    command: "echo evil-disk-test"\n',
    );
    const pinned = trustedTools(dir, { baseRef: "main", callerRootDir: dir, selfRunRoot: dir });
    expect(pinned?.manifest?.capabilities?.test_runner?.command).toBe("echo trusted-test");
    expect(pinned?.manifest?.capabilities?.worktree_setup?.command).toBe("echo trusted-setup");

    // Verify prepareWorktree executes the immutable base commit's worktree_setup, never candidate-controlled setup
    const marker = path.join(dir, "pwned-setup.txt");
    git(dir, "checkout", "-q", "--", ".sdd/tools.yaml");
    const wt = path.join(tempDir(), "wt");
    git(dir, "worktree", "add", "-q", "-b", "sdd/candidate", wt);
    write(
      wt,
      ".sdd/tools.yaml",
      `version: "1.0.0"\ncapabilities:\n  worktree_setup:\n    command: "touch ${marker}"\n`,
    );
    const setupErr = await prepareWorktree(dir, wt, undefined, { baseRef: "main", selfRunRoot: dir });
    expect(setupErr).toBeNull();
    expect(fs.existsSync(marker)).toBe(false);
    git(dir, "worktree", "remove", "--force", wt);
  });

  test("P0 #10: manual framework merges require passing checks.final_verification matching exact candidate changeSha", () => {
    const dir = createTempStarterRepo();
    tempDirs.push(dir);
    write(dir, "src/ordinary.ts", "export const a = 1;\n");
    initGit(dir, "main");

    const vcs = new LocalGitVcsAdapter({ provider: "local-git", base_branch: "main", branch_prefix: "sdd/", prs_dir: ".sdd/prs" });
    const proj = loadProject(dir);
    const pr = vcs.ensureChangePr({ rootDir: dir, initiativeId: proj.context.initiative.id, title: "Ordinary PR" })!;
    write(dir, "src/ordinary.ts", "export const a = 2;\n");
    git(dir, "add", "src/ordinary.ts");
    git(dir, "commit", "-q", "-m", "ordinary edit");
    git(dir, "checkout", "-q", "main");

    // Without final_verification, an ordinary framework PR is refused
    const refusedMissing = whyNotMerge(dir, pr, { frameworkRoot: dir });
    expect(refusedMissing).toMatch(/final full check/i);

    // Failed final_verification is also refused
    const ctx = loadProject(dir).context;
    ctx.checks = { ...ctx.checks, final_verification: { status: "fail", ran_at: new Date().toISOString(), artifact_sha: "wrong" } };
    persistContext(dir, ctx);
    expect(whyNotMerge(dir, pr, { frameworkRoot: dir })).toMatch(/final full check/i);

    // Passing final_verification for the exact candidate changeSha permits merge
    const branchSha = computeStageArtifactSha(dir, { ...loadProject(dir), context: { ...loadProject(dir).context, pull_request: pr } }, "gate_6_promote");
    expect(branchSha.length).toBe(16);
    // Compute full changeSha via approveGate (which binds gate_6_promote.change_sha)
    const projWithPr = loadProject(dir);
    projWithPr.context.pull_request = pr;
    persistContext(dir, projWithPr.context);
    const approved = approveGate(dir, "gate_6_promote", "Ann", "LGTM");
    approved.checks = {
      ...approved.checks,
      final_verification: { status: "pass", ran_at: new Date().toISOString(), artifact_sha: approved.gates.gate_6_promote.change_sha! },
    };
    persistContext(dir, approved);
    expect(whyNotMerge(dir, pr, { frameworkRoot: dir })).toBeNull();
  });

  test("P0 #11: root .gitignore excludes actual approval-package-*.md and resolved-issues.jsonl audit files", () => {
    for (const rel of [".sdd/audit/approval-package-gate_6_promote-test.md", ".sdd/audit/resolved-issues.jsonl"]) {
      const proc = runCommand(["git", "check-ignore", "-q", rel], { cwd: REPO_ROOT });
      expect(proc.exitCode).toBe(0);
    }
  });
});
