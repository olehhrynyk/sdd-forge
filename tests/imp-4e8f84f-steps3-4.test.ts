import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkCompiledArtifactsConformant } from "../src/evolve-mirrors.ts";
import { startAttempt } from "../src/evolve-branches.ts";
import { addInboxItem, archiveInboxItem, listInboxItems } from "../src/evolve-inbox.ts";
import { applyImprovementSpec, checkAntiGuardrailWeakening, gatherExternalEvidence, runEvolutionScout } from "../src/evolve.ts";
import { installGitPreCommitHook } from "../src/commit-hook.ts";
import { compileProject } from "../src/compiler.ts";
import { AGENT_ROLE_ENV, keepDecisions } from "../src/factory/decision-guard.ts";
import type { RunFactoryOptions } from "../src/factory/orchestrator.ts";
import { summarizeProblems, renderProblemSummary } from "../src/factory/problem-summary.ts";
import { approveGate, persistContext, planNextFactoryAction } from "../src/factory/state-machine.ts";
import type { WorkerBrief, WorkerDriver } from "../src/factory/types.ts";
import { LocalGitVcsAdapter, McpVcsAdapter, readPullRequest } from "../src/factory/vcs/index.ts";
import { listOpenFixes, startFix } from "../src/fix.ts";
import { evaluateProtectedChangePolicy, matchNeedsPersonPaths, whyApprovalDoesNotCount } from "../src/guardrails.ts";
import { loadProject, resolveContextRelPath } from "../src/loader.ts";
import { isPrivateInboxPath } from "../src/private-inbox.ts";
import { detectPrivateNoteLeaks, detectPrivateNoteLeaksIn, rememberPrivateNote, sanitizePrivateInboxNote, scrubPrivateNoteLeaks } from "../src/private-notes.ts";
import { scanStagedSecrets } from "../src/secret-scanner.ts";
import { checkFrameworkSelfRunSafety, isFrameworkSelfRun, trustedTools } from "../src/self-run.ts";
import type { SddGate } from "../src/types.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";
import { git, goodFix, makeRepo, read, removeTempDirs, run, tempDirs, write } from "./helpers/small-fix.ts";

afterEach(removeTempDirs);

const PRIVATE = "improvements/inbox/private";
/** In two parts, or the secret scan refuses this file. */
const FAKE_KEY = ["sk-ant-", "ABCDEFGHIJKLMNOPQRSTUVWX123456"].join("");
const CLI = path.join(REPO_ROOT, "src/cli.ts");

function tempDir(prefix = "sdd-imp-"): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

/** What `evolve` needs of a framework repository. */
function makeFramework(): string {
  const dir = tempDir();
  write(dir, "src/app.ts", "export const version = 1;\n");
  write(dir, "improvements/README.md", "# Improvements\n");
  write(dir, "improvements/inbox/.gitkeep", "");
  write(dir, ".gitignore", `${PRIVATE}/\n`);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "T");
  git(dir, "config", "user.email", "t@example.com");
  commitAll(dir, "init");
  return dir;
}
const commitAll = (dir: string, message: string) => {
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", message);
};
const runCli = (cwd: string, args: string[], env: Record<string, string | undefined> = {}, cli = CLI) => {
  const proc = Bun.spawnSync([process.execPath, "--no-env-file", cli, ...args], { cwd, env: { ...process.env, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
};

// --- Step 3 -----------------------------------------------------------------------------------------------------------

describe("Private notes are never committed", () => {
  test("the repository ignores them, and what the Factory records at its root", () => {
    const isIgnored = (file: string) => Bun.spawnSync(["git", "check-ignore", "-q", "--no-index", file], { cwd: REPO_ROOT }).exitCode === 0;
    for (const file of [
      `${PRIVATE}/acme.md`, `${PRIVATE}/archive/acme.md`, ".sdd/backup/x", ".sdd/audit/factory-timeline.json", ".sdd/audit/factory-timeline-a.json", ".sdd/audit/factory-runs.tsv", ".sdd/audit/incidents.jsonl",
      ".sdd/audit/last-run-fingerprint-a.txt", ".sdd/audit/trust-outcomes.jsonl", ".sdd/audit/runs/a", ".sdd/audit/live/a", ".sdd/audit/approval-packages/a",
    ]) expect({ file, ignored: isIgnored(file) }).toEqual({ file, ignored: true });
    for (const file of ["improvements/inbox/7f3a9c2-idea.md", "improvements/inbox/archive/a.md", ".sdd/config.yaml", ".sdd/initiatives/a/context.yaml"]) expect({ file, ignored: isIgnored(file) }).toEqual({ file, ignored: false });
  });

  test("git add leaves them out; when forced, the scan, the hook without bun, and evolve refuse them", () => {
    const dir = makeFramework();
    write(dir, `${PRIVATE}/acme bank "ö".md`, "# ACME\n");
    write(dir, "improvements/inbox/public.md", "# Idea\n");
    git(dir, "add", "improvements/inbox");
    expect(git(dir, "diff", "--cached", "--name-only")).toBe("improvements/inbox/public.md\n");
    expect(scanStagedSecrets(dir).ok).toBe(true);

    git(dir, "add", "-f", PRIVATE);
    const scan = scanStagedSecrets(dir);
    expect(scan).toMatchObject({ ok: false, findings: [{ rule: "private-inbox" }] });
    expect(JSON.stringify(scan).toLowerCase()).not.toContain("acme");

    // The hook alone: a PATH with git and the shell, but without bun
    const { hookPath } = installGitPreCommitHook(dir);
    const bin = tempDir("sdd-bin-");
    for (const tool of ["git", "bash", "sh", "env"]) fs.symlinkSync(Bun.which(tool)!, path.join(bin, tool));
    expect(Bun.which("bun", { PATH: bin })).toBeNull();
    const hook = (cwd = dir) => {
      const proc = Bun.spawnSync([path.join(bin, "bash"), hookPath], { cwd, env: { PATH: bin, HOME: bin, SDD_ALLOW_MAIN: "1" }, stderr: "pipe", stdout: "pipe" });
      return { code: proc.exitCode, err: proc.stderr.toString() };
    };
    expect(hook()).toMatchObject({ code: 1, err: expect.stringContaining("never committed") });
    expect(hook().err.toLowerCase()).not.toContain("acme");
    const commit = Bun.spawnSync(["git", "commit", "-qm", "x"], { cwd: dir, env: { ...process.env, SDD_ALLOW_MAIN: "1" }, stderr: "pipe" });
    expect(commit.exitCode).not.toBe(0);
    // Git that fails is no permission
    expect(hook(bin)).toMatchObject({ code: 1, err: expect.stringContaining("could not say which files are staged") });

    git(dir, "rm", "-rq", "--cached", PRIVATE);
    expect(hook().code).toBe(0);
  });

  test("a renamed note is noticed, and so is a Git that does not answer", () => {
    const dir = makeFramework();
    git(dir, "config", "diff.renames", "true");
    write(dir, "improvements/inbox/note.md", `# Note\n${"A line that stays the same.\n".repeat(20)}`);
    commitAll(dir, "note");
    fs.mkdirSync(path.join(dir, PRIVATE), { recursive: true });
    git(dir, "mv", "-f", "improvements/inbox/note.md", `${PRIVATE}/note.md`);
    expect(scanStagedSecrets(dir).findings.map((f) => f.rule)).toEqual(["private-inbox"]);
    expect(scanStagedSecrets(tempDir())).toMatchObject({ ok: false, findings: [{ rule: "git-failed" }] });
  });

  test("a worktree of evolve does not commit one either", () => {
    const dir = makeFramework();
    fs.rmSync(path.join(dir, ".gitignore")); // As in a repository that does not ignore the folder
    commitAll(dir, "no ignore");
    git(dir, "branch", "sdd/evolve-imp-1-x");
    const attempt = startAttempt(dir, "sdd/evolve-imp-1-x", "main");
    write(attempt.dir, `${PRIVATE}/acme.md`, "# ACME\n");
    expect(() => attempt.commit("x")).toThrow("never committed");
    attempt.remove();
  });
});

describe("evolve inbox add --private", () => {
  test("writes into the private folder, lists and archives there, and never goes public", () => {
    const dir = makeFramework();
    const cli = (...args: string[]) => runCli(dir, ["evolve", "inbox", ...args]);
    const added = cli("add", "--private", "--title", "ACME stalls", "--text", "The run stops after the second repair of the same file.");
    expect({ code: added.code, err: added.err }).toEqual({ code: 0, err: "" });
    const [item] = listInboxItems(dir);
    expect(item.isPrivate).toBe(true);
    expect(item.relPath).toMatch(/^improvements\/inbox\/private\/[0-9a-f]{7}-acme-stalls\.md$/);
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(cli("list").out).toContain(`${item.id} [pending] [private] ACME stalls`);

    // Neither by its path, nor by another one, nor as text
    write(dir, "copy-target/readme.md", "x");
    fs.symlinkSync(path.join(dir, item.relPath), path.join(dir, "copy-target/link.md"));
    for (const file of [item.relPath, "copy-target/link.md"]) {
      expect(cli("add", "--title", "Stalls", "--file", file)).toMatchObject({ code: 1, err: expect.stringContaining("would make it public") });
    }
    expect(cli("add", "--title", "Stalls", "--text", "They say: the run stops after the second repair of the same file")).toMatchObject({ code: 1, err: expect.stringContaining("repeats a private note") });
    expect(listInboxItems(dir)).toHaveLength(1);

    expect(cli("archive", item.id).out).toContain(`${PRIVATE}/archive/`);
    expect(fs.existsSync(path.join(dir, "improvements/inbox/archive"))).toBe(false);
    expect(listInboxItems(dir)).toEqual([]);
    expect(listInboxItems(dir, { includeArchived: true })).toMatchObject([{ isPrivate: true, status: "archived" }]);
  }, 60_000);

  test("public items still go to the public archive", () => {
    const dir = makeFramework();
    const { item } = addInboxItem(dir, { title: "Idea", text: "Something public." });
    expect(item.isPrivate).toBe(false);
    expect(archiveInboxItem(dir, item.id).relPath).toBe(`improvements/inbox/archive/${item.filename}`);
  });

  test("symlinks are refused in both folders", () => {
    const dir = makeFramework();
    const outside = tempDir();
    write(outside, "secret.md", "# Outside\n");
    write(dir, `${PRIVATE}/acme.md`, "# ACME\n");
    fs.symlinkSync(path.join(dir, PRIVATE, "acme.md"), path.join(dir, "improvements/inbox/public.md"));
    fs.symlinkSync(path.join(outside, "secret.md"), path.join(dir, PRIVATE, "link.md"));
    expect(listInboxItems(dir).map((i) => i.filename)).toEqual(["acme.md"]);
    expect(() => archiveInboxItem(dir, "public")).toThrow("not found");

    for (const folder of [`${PRIVATE}/archive`, PRIVATE, "improvements/inbox/archive", "improvements/inbox"]) {
      const repo = makeFramework();
      write(repo, "improvements/inbox/idea.md", "# Idea\n");
      write(repo, `${PRIVATE}/note.md`, "# Note\n");
      fs.rmSync(path.join(repo, folder), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(repo, folder));
      expect(() => listInboxItems(repo, { includeArchived: true })).toThrow("Refused symlink");
      for (const isPrivate of [true, false]) expect(() => addInboxItem(repo, { title: "T", text: "t", private: isPrivate })).toThrow("Refused symlink");
      if (folder.endsWith("archive")) expect(() => archiveInboxItem(repo, folder.includes("private") ? "note" : "idea")).toThrow("Refused symlink");
      expect(fs.readdirSync(outside)).toEqual(["secret.md"]);
    }
  });
});

const NOTE = `---
id: "7f3a9c2"
title: "Zebrabank nightly runs stall"
company: "Zebrabank Corp."
team: Ledger Wizards
contact: Jane Doe <jane.doe@zebrabank.example>
source_url: https://jira.zebrabank.example/browse/LW-7
redact_terms: [Bluebird, "orders_eu"]
---

# Zebrabank nightly runs stall

The Ledger Wizards are not happy with us.

## Problem

The Factory of ZebraBank stops as soon as the second repair of Bluebird leaves the same finding open.
It writes orders_eu to /Users/jane doe/warehouse/x.csv and reads https://wiki.zebrabank.example/a, mail jane.doe@zebrabank.example, password=hunter2hunter2.
See \`src/app.ts\`.

### Raw

SECRETLOG 4711

## Team

Payments Platform EU

## Private

They think about switching to another tool because of this.
`;
const NAMES = /zebra|ledger|wizard|jane|bluebird|orders_eu|warehouse|wiki|hunter2|secretlog|payments|switching|7f3a9c2|4711/i;

describe("What an agent gets to see of a private note", () => {
  test("only the problem, without names, addresses, paths and credentials", () => {
    const { text } = sanitizePrivateInboxNote(NOTE);
    expect(text).toContain("stops as soon as the second repair of [REDACTED] leaves the same finding open");
    expect(text).toContain("`src/app.ts`");
    expect(text).not.toMatch(NAMES);
    expect(sanitizePrivateInboxNote(NOTE.replace("## Problem", "## Public problem\n\nA repair changes nothing.\n\n## Problem")).text).toBe("A repair changes nothing.");
  });

  test("without a problem section, everything but the private parts, in every spelling of a heading", () => {
    const raw = "# Title of Zebrabank\n\nTeam: Zebrabank\n\nIt is slow.\n\nCustomer\n--------\n\nSmith Ltd\n\n## Steps\n\nRun it for Smith.\n\n## INTERNAL notes\n\n```\n## Steps\n```\nangry\n\n### More\n\nstill angry\n\n## Result\n\nNothing.";
    expect(sanitizePrivateInboxNote(raw).text).toBe("It is slow.\n\n## Steps\n\nRun it for [REDACTED].\n\n## Result\n\nNothing.");
    // A header that came along with `--file`
    expect(sanitizePrivateInboxNote(`---\ntitle: "x y"\n---\n\n# x y\n\n---\nteam: Zebrabank\n---\n\nZebrabank waits.`).text).toBe("[REDACTED] waits.");
  });

  test("a note that cannot be understood is not sent", () => {
    for (const raw of ["---\nteam: x\nno end", "It stops.\n\n```\n## Team\n\nZebrabank", "## Team\n\nZebrabank", "---\nteam: Zebrabank\n---\nZebrabank"]) expect({ raw, text: sanitizePrivateInboxNote(raw).text }).toEqual({ raw, text: null });
    expect(sanitizePrivateInboxNote(`The key is ${FAKE_KEY}`).text).not.toContain("ABCDEFGH");
  });
});

describe("What must not become public", () => {
  const notes = [rememberPrivateNote("7f3a9c2-zebrabank-nightly-runs-stall.md", NOTE, (file) => file === "src/app.ts")];

  test("names in any spelling, the folder and the file, and quotes", () => {
    for (const text of ["ZEBRABANK", "zebra-bank-fix", "for the Ledger  Wizards", "improvements/inbox/private/", "7f3a9c2", "a Payments_Platform (EU) thing", "It stops as soon as the second repair", "They THINK about switching to another tool"]) {
      expect({ text, leaks: detectPrivateNoteLeaks(text, notes).length > 0 }).toEqual({ text, leaks: true });
      expect(detectPrivateNoteLeaksIn(scrubPrivateNoteLeaks({ pitch: { title: text, extra: [text] } }, notes), notes)).toEqual([]);
    }
    for (const text of ["A repair that changes nothing should end the run", "src/app.ts", "the second repair", "improvements/inbox/"]) expect({ text, leaks: detectPrivateNoteLeaks(text, notes) }).toEqual({ text, leaks: [] });
  });

  test("also in the name of a field, and spread over several", () => {
    const spread = { pitch: { problem: "It stops as soon as", design: "the second repair of" } };
    expect(detectPrivateNoteLeaksIn(spread, notes)).toEqual(["quote"]);
    expect(JSON.stringify(scrubPrivateNoteLeaks(spread, notes))).not.toContain("second repair");
    expect(JSON.stringify(scrubPrivateNoteLeaks({ pitch: { zebrabank: 1 } }, notes)).toLowerCase()).not.toContain("zebra");
  });
});

const scores = { real_impact: 5, novelty_vs_codebase: 5, simplicity_fit: 5, pillar_alignment: 5, evidence_strength: 5 };
const pitch = (slug: string, over: Record<string, unknown> = {}) => ({ title: slug, slug, scope: "framework", layer: "Loop", problem: "p", evidence: "e", design: `design of ${slug}`, fix_level: 1, scores, ...over });
const says = (out: unknown, onBrief?: (brief: WorkerBrief) => unknown): WorkerDriver => ({
  id: "mock",
  async dispatch(brief) {
    await onBrief?.(brief);
    const text = typeof out === "string" ? out : JSON.stringify(out);
    return { ok: true, summary: text, rawOutput: text, durationMs: 1 };
  },
});

async function scout(dir: string, pitches: Array<ReturnType<typeof pitch>>, critique = "fine") {
  const seen: string[] = [];
  const events: string[] = [];
  const result = await runEvolutionScout({
    frameworkRoot: dir,
    offline: true,
    sourcesPath: "none.yaml",
    advocateDriver: says({ candidates: pitches }, (b) => seen.push(JSON.stringify(b))),
    skepticDriver: says({ reviews: pitches.map((p) => ({ candidate_slug: p.slug, veto: false, critique, scores })) }, (b) => seen.push(JSON.stringify(b))),
    onEvent: (m) => events.push(m),
  });
  return { result, seen, events };
}
/** Everything that Git has on any branch: names, messages and contents. */
const everythingInGit = (dir: string) => git(dir, "log", "--all", "-p", "--format=%H %D %B", "--no-ext-diff", "--", ".", ":(exclude).gitignore") + git(dir, "for-each-ref");

describe("evolve with private notes", () => {
  test("agents hear the problem only, and nothing of the note gets onto a branch", async () => {
    const dir = makeFramework();
    write(dir, `${PRIVATE}/7f3a9c2-zebrabank.md`, NOTE);
    const { item } = addInboxItem(dir, { title: "A public idea", text: "Please design an observer." });
    const { result, seen, events } = await scout(dir, [pitch("stop-early")]);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain("Private feedback note #1");
    expect(seen[0]).toContain("leaves the same finding open");
    for (const prompt of seen) {
      expect(prompt).not.toMatch(NAMES);
      expect(prompt).not.toContain("inbox/private");
      expect(prompt).toContain("Never quote such a note");
    }
    expect(events.join("\n")).not.toMatch(NAMES);

    const [winner] = result.winners;
    const all = everythingInGit(dir);
    expect(all).not.toMatch(NAMES);
    expect(all).not.toContain("inbox/private/");
    const log = JSON.parse(git(dir, "show", `${winner.branch}:${result.arenaLogPath}`));
    expect(log.title).toBe("A public idea");
    expect(git(dir, "ls-tree", "-r", "--name-only", winner.branch!)).toContain(`improvements/inbox/archive/${item.filename}`);
    // Used, so it is put away, but only here
    expect(fs.readdirSync(path.join(dir, PRIVATE, "archive"))).toEqual(["7f3a9c2-zebrabank.md"]);
    expect(git(dir, "status", "--porcelain")).toBe(`?? improvements/inbox/${item.filename}\n`);
  }, 60_000);

  test("an idea that repeats a note is rejected wherever it does, and the log does not have it", async () => {
    const places: Array<Record<string, unknown>> = [
      { title: "Help Zebrabank" }, { slug: "ledger-wizards-fix" }, { problem: "It stops as soon as the second repair of a file fails" }, { evidence: `See ${PRIVATE}/x.md` }, { sources: ["7f3a9c2"] },
      { design: "For Jane Doe" }, { files_to_touch: ["src/bluebird.ts"] }, { target_paths: ["src/zebra-bank/a.ts"] }, { expected_reduction: "orders_eu" }, { preserved_invariants: ["Payments Platform EU"] },
      { rollback_path: "ask Zebrabank" }, { acceptance_criteria: ["Ledger Wizards are happy"] }, { test_plan: ["with bluebird"] }, { doc_updates: ["Zebrabank page"] },
      { why_higher_levels_cannot_work: { "1": "Zebrabank needs it" } }, { skill_deletion_targets: [{ path: "skills/x.md", target: "Zebrabank" }] }, { made_up: { zebrabank: true } },
    ];
    const dir = makeFramework();
    write(dir, `${PRIVATE}/7f3a9c2-zebrabank.md`, NOTE);
    const { result, events } = await scout(dir, places.map((over, i) => pitch(`idea-${i}`, over)));
    expect(result.winners).toEqual([]);
    expect(result.rejected).toHaveLength(places.length);
    for (const r of result.rejected) expect(r.reasons[0]).toStartWith("private_note_leak");
    expect(JSON.stringify(result)).not.toMatch(NAMES);
    const log = JSON.parse(git(dir, "show", `${result.runBranch}:${result.arenaLogPath}`));
    expect(log.title).toBe("Private feedback review");
    expect(log.scored).toHaveLength(places.length);
    const all = everythingInGit(dir);
    expect(all).not.toMatch(NAMES);
    expect(all).not.toContain("inbox/private/");
    expect(events.join("\n")).not.toMatch(NAMES);
    expect(fs.existsSync(path.join(dir, PRIVATE, "7f3a9c2-zebrabank.md"))).toBe(true); // Nothing won, so it is asked again
  }, 60_000);

  test("what the critic writes counts too, and a clean idea next to a leaking one still wins", async () => {
    const dir = makeFramework();
    write(dir, `${PRIVATE}/note.md`, NOTE);
    const leaking = await scout(dir, [pitch("clean")], "Zebrabank does not need this");
    expect(leaking.result.rejected[0].reasons[0]).toStartWith("private_note_leak");
    const { result } = await scout(dir, [pitch("clean"), pitch("leaky", { problem: "Zebrabank" })]);
    expect(result.winners.map((w) => w.slug)).toEqual(["clean"]);
    expect(everythingInGit(dir)).not.toMatch(NAMES);
  }, 60_000);

  test("a source cannot be a private note, and without a commit the agents would sit next to it", async () => {
    const dir = makeFramework();
    write(dir, `${PRIVATE}/note.md`, NOTE);
    fs.symlinkSync(path.join(PRIVATE, "note.md"), path.join(dir, "other.md"));
    for (const file of [`${PRIVATE}/note.md`, "other.md"]) {
      write(dir, "sources.yaml", `sources:\n  - { id: "x", kind: "local", path: "${file}" }\n`);
      await expect(gatherExternalEvidence(dir, { offline: true, sourcesPath: "sources.yaml" })).rejects.toThrow("is a private note");
    }
    fs.rmSync(path.join(dir, ".git"), { recursive: true });
    await expect(scout(dir, [pitch("a")])).rejects.toThrow("needs a Git repository with a commit");
  });

  test("a public brief that was copied from a note stops the run before an agent is asked", async () => {
    const dir = makeFramework();
    write(dir, `${PRIVATE}/note.md`, NOTE);
    write(dir, "improvements/inbox/copied.md", "# Stalls\n\nThey think about switching to another tool because of this.\n");
    await expect(scout(dir, [pitch("a")])).rejects.toThrow("improvements/inbox/copied.md repeats a note");
    expect(git(dir, "for-each-ref", "--format=%(refname:short)")).toBe("main\n");
  });

  test("a symlink in the public inbox leads nowhere", async () => {
    const dir = makeFramework();
    write(dir, `${PRIVATE}/note.md`, NOTE);
    fs.symlinkSync(path.join(dir, PRIVATE, "note.md"), path.join(dir, "improvements/inbox/idea.md"));
    const { inboxItems } = await gatherExternalEvidence(dir, { offline: true, sourcesPath: "none.yaml" });
    expect(inboxItems).toMatchObject([{ file: "Private feedback note #1", isPrivate: true }]);
  });
});

describe("evolve apply --continue", () => {
  test("keeps the reason of a round in which the agent changed nothing, for the next one", async () => {
    const dir = makeFramework();
    const { result } = await scout(dir, [pitch("alpha")]);
    const [idea] = result.winners;
    const apply = (driver: WorkerDriver, reviewer: string | null, continueLast: boolean) =>
      applyImprovementSpec({
        frameworkRoot: dir, specId: idea.id, driver, continueLast, verificationCommand: ["true"],
        skepticDriver: { id: "mock", dispatch: async () => ({ ok: reviewer === null, summary: "review", durationMs: 1, issues: reviewer === null ? [] : [{ id: "R", axis: "spec", severity: "blocking", description: reviewer, evidence: "", status: "open" }] }) },
      });
    const reasonOf = (branch: string) => git(dir, "log", "-1", "--format=%b", branch);
    const first = await apply(says("x", (b) => write(b.cwd, "src/half.ts", "export {};\n")), "The first finding", false);
    expect(reasonOf(first.attemptBranch!)).toContain("The first finding");

    const second = await apply(says("I see nothing to do"), "The second finding", true);
    expect(second.attemptBranch).toBe(`${idea.branch}-attempt-2`);
    expect(reasonOf(second.attemptBranch!)).toContain("The second finding");
    expect(git(dir, "show", `${second.attemptBranch}:src/half.ts`)).toBe("export {};\n");

    let told = "";
    const third = await apply(says("done", (b) => (told = b.objective)), null, true);
    expect(told).toContain("The second finding");
    expect(third.ok).toBe(true);

    // Without earlier work there is nothing to keep
    const attempt = startAttempt(dir, "sdd/evolve-imp-2-b", "main");
    expect(attempt.setAside("nothing")).toBeNull();
    attempt.remove();
    expect(git(dir, "branch", "--list", "sdd/evolve-imp-2-b-attempt-*")).toBe("");
  }, 60_000);
});

// --- Step 4 -----------------------------------------------------------------------------------------------------------

describe("matchNeedsPersonPaths", () => {
  test("files, folders, globs, and no pattern that takes long", () => {
    const cases: Array<[string, string, boolean]> = [
      ["src/a.ts", "src/a.ts", true], ["src/a.ts", "./src/A.ts", true], ["src\\a.ts", "src/a.ts", true], ["src/a.tsx", "src/a.ts", false],
      ["src/vcs/index.ts", "src/vcs", true], ["src/vcs/index.ts", "src/vcs/", true], ["src/vcsx.ts", "src/vcs", false],
      ["src/vcs/a/b.ts", "src/vcs/**", true], ["src/vcs/a.ts", "src/*.ts", false], ["src/a.ts", "src/*.ts", true], ["src/a.ts", "src/?.ts", true], ["src/ab.ts", "src/?.ts", false],
      ["a/b/evals/x", "**/evals/**", true], ["evals/x", "**/evals/**", true], ["xevals/x", "**/evals/**", false], ["a.b", "a?b", true], ["a/b", "a?b", false], ["src/a/b/c.ts", "src/**/c.ts", true], ["src/c.ts", "src/**/c.ts", true],
      ["src/(x)+.ts", "src/(x)+.ts", true],
    ];
    for (const [file, pattern, matches] of cases) expect({ file, pattern, matches: matchNeedsPersonPaths([file], [pattern]).length > 0 }).toEqual({ file, pattern, matches });
    const start = performance.now();
    expect(matchNeedsPersonPaths([`${"a".repeat(4_000)}b`], [`${"*a".repeat(200)}*c`, `${"**/".repeat(200)}x`])).toEqual([]);
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});

/** A small repository with things that must not get weaker. */
function makeGuarded(): string {
  const dir = makeFramework();
  write(dir, "tests/a.test.ts", "a\nb\nc\n");
  write(dir, "pkg/test_b.py", "x\n");
  write(dir, "evals/cases/a.yaml", "- id: one\n- id: two\n");
  write(dir, "src/secret-scanner.ts", "1\n2\n3\n");
  write(dir, "src/factory/decision-guard.ts", "guard\n");
  write(dir, ".sdd/constitution.md", "1. rule\n2. rule\n");
  write(dir, "p/.sdd/constitution.md", "1. rule\n");
  write(dir, ".sdd/config.yaml", 'version: "0.1.0"\nfactory:\n  needs_person_paths: ["src/factory/**", "docs/*.md"]\n');
  commitAll(dir, "guards");
  return dir;
}

describe("The shared guardrails", () => {
  const weaker: Array<[string, (dir: string) => unknown, string]> = [
    ["a deleted test", (d) => fs.rmSync(path.join(d, "tests/a.test.ts")), "Deleted existing test file: tests/a.test.ts"],
    ["a deleted test of another language", (d) => fs.rmSync(path.join(d, "pkg/test_b.py")), "Deleted existing test file"],
    ["a renamed test", (d) => git(d, "mv", "tests/a.test.ts", "tests/ä b.ts"), "Deleted existing test file"],
    ["a test that became a symlink", (d) => (fs.rmSync(path.join(d, "tests/a.test.ts")), fs.symlinkSync("../src/app.ts", path.join(d, "tests/a.test.ts"))), "Deleted existing test file"],
    ["a deleted eval", (d) => fs.rmSync(path.join(d, "evals/cases/a.yaml")), "Deleted existing eval file"],
    ["fewer evals in as many lines", (d) => write(d, "evals/cases/a.yaml", "- id: one\n# two\n"), "Reduced offline eval case count (1 < baseline 2)"],
    ["a shorter secret scanner", (d) => write(d, "src/secret-scanner.ts", "1\n"), "Net line deletion in secret scanner"],
    ["a rule taken out", (d) => write(d, ".sdd/constitution.md", "1. rule\nnew\nnew\n"), "Removed rule lines from immutable constitution"],
    ["a constitution of a product deleted", (d) => fs.rmSync(path.join(d, "p/.sdd/constitution.md")), "Deleted critical guardrail file"],
    ["a deleted guard", (d) => fs.rmSync(path.join(d, "src/factory/decision-guard.ts")), "Deleted critical guardrail file"],
  ];
  for (const [what, change, violation] of weaker) {
    test(`notices ${what}, on disk and on a branch`, () => {
      const dir = makeGuarded();
      change(dir);
      const isCount = violation.startsWith("Reduced");
      expect(checkAntiGuardrailWeakening(dir, "HEAD", isCount ? { baselineEvalCount: 2 } : {}).violations.join("\n")).toContain(violation);
      expect(evaluateProtectedChangePolicy(dir)).toMatchObject({ protected: true, guardrailViolations: expect.arrayContaining([expect.stringContaining(violation)]) });
      git(dir, "switch", "-qc", "x");
      commitAll(dir, "x");
      git(dir, "switch", "-q", "main");
      expect(checkAntiGuardrailWeakening(dir, "main", { candidate: "x", ...(isCount ? { baselineEvalCount: 2 } : {}) }).violations.join("\n")).toContain(violation);
      expect(evaluateProtectedChangePolicy(dir, { baseRef: "main", candidate: "x" }).protected).toBe(true);
    });
  }

  test("say no when Git does not answer", () => {
    const dir = makeGuarded();
    expect(checkAntiGuardrailWeakening(dir, "no-such-commit")).toMatchObject({ ok: false, violations: [expect.stringContaining("Could not compare")] });
    expect(checkAntiGuardrailWeakening(tempDir())).toMatchObject({ ok: false });
    expect(evaluateProtectedChangePolicy(dir, { baseRef: "no-such-commit" })).toMatchObject({ protected: true, changeSha: null });
    fs.writeFileSync(path.join(dir, ".git/HEAD"), "broken\n");
    expect(evaluateProtectedChangePolicy(dir).protected).toBe(true);
  });

  test("a project without a list and without Git is not held up", () => {
    const dir = tempDir();
    expect(evaluateProtectedChangePolicy(dir).protected).toBe(false);
    write(dir, ".sdd/config.yaml", "factory:\n  needs_person_paths: [src]\n");
    expect(evaluateProtectedChangePolicy(dir).protected).toBe(true);
  });
});

describe("factory.needs_person_paths", () => {
  test("changed, new and deleted files count, and a change cannot switch the list off", () => {
    const dir = makeGuarded();
    expect(evaluateProtectedChangePolicy(dir).protected).toBe(false);
    write(dir, "docs/a.md", "new\n");
    fs.writeFileSync(path.join(dir, "src/factory/decision-guard.ts"), "guard\nmore\n");
    expect(evaluateProtectedChangePolicy(dir)).toMatchObject({ protected: true, matchedPaths: ["docs/a.md", "src/factory/decision-guard.ts"], guardrailViolations: [] });

    git(dir, "switch", "-qc", "x");
    write(dir, ".sdd/config.yaml", 'version: "0.1.0"\nfactory: {}\n');
    commitAll(dir, "x");
    expect(evaluateProtectedChangePolicy(dir, { baseRef: "main" }).matchedPaths).toEqual([".sdd/config.yaml", "docs/a.md", "src/factory/decision-guard.ts"]);

    // The list alone is a protected change too
    git(dir, "switch", "-qc", "y", "main");
    write(dir, ".sdd/config.yaml", 'version: "0.1.0"\nfactory:\n  needs_person_paths: ["docs/*.md"]\n');
    commitAll(dir, "y");
    expect(evaluateProtectedChangePolicy(dir, { baseRef: "main" })).toMatchObject({ protected: true, matchedPaths: [".sdd/config.yaml"] });
    for (const broken of ["factory: { needs_person_paths: yes }\n", "factory: [\n"]) {
      write(dir, ".sdd/config.yaml", broken);
      expect(evaluateProtectedChangePolicy(dir, { baseRef: "main" }).protected).toBe(true);
    }
  });

  test("the fingerprint is of the change: records leave it as it is, anything else does not", () => {
    const dir = makeGuarded();
    write(dir, "src/app.ts", "export const version = 2;\n");
    const sha = () => evaluateProtectedChangePolicy(dir, { baseRef: "main" }).changeSha;
    const before = sha();
    git(dir, "switch", "-qc", "x");
    commitAll(dir, "committed");
    for (const file of [".sdd/audit/a.tsv", ".sdd/initiatives/x/context.yaml", ".sdd/context.yaml", ".sdd/prs/PR-1.yaml"]) write(dir, file, "x\n");
    expect(sha()).toBe(before!);
    write(dir, "notes/new.txt", "x\n");
    expect(sha()).not.toBe(before);
  });

  test("an approval counts only from a person and for this change", () => {
    const policy = { changeSha: "c1", headSha: "h1" };
    const gate = (over: Partial<SddGate> = {}, actor: string | null = "Ann"): SddGate => ({ mode: "human", status: "approved", head_sha: "h0", change_sha: "c1", approvers: [{ role: "approver", actor, status: "approved" }], ...over });
    expect(whyApprovalDoesNotCount(gate(), policy)).toBeNull();
    for (const bad of [undefined, gate({ status: "pending" }), gate({ status: "skipped" }), gate({ status: "rejected" }), gate({ approvers: [] }), gate({}, null), gate({}, "autonomous:factory"), gate({}, "factory:pre_merge_review"), gate({ change_sha: "c0" }), gate({ change_sha: null })]) {
      expect(whyApprovalDoesNotCount(bad, policy)).toBeString();
    }
    expect(whyApprovalDoesNotCount(gate({ change_sha: null }), { changeSha: null, headSha: null })).toBeString();
  });

  test("the summary for others never has it", () => {
    const dir = createTempStarterRepo();
    tempDirs.push(dir);
    const secret = FAKE_KEY;
    const project = loadProject(dir);
    project.config.factory = { ...project.config.factory!, needs_person_paths: ["src/zebrabank/ledger.ts", secret, "yes", "draft", "42"] };
    const text = renderProblemSummary(summarizeProblems(dir, project));
    expect(text).not.toMatch(/needs_person|zebrabank|sk-ant/);
    expect(JSON.stringify(summarizeProblems(dir, project))).not.toMatch(/needs_person|zebrabank|sk-ant/);
  });
});

/** `makeRepo` with a guard that needs a person. */
function makeProtected(config = ""): string {
  const dir = makeRepo();
  write(dir, "src/factory/decision-guard.ts", "export const guard = 1;\n");
  const before = read(dir, ".sdd/config.yaml");
  write(dir, ".sdd/config.yaml", `${before.replace(/^factory:$/m, `factory:\n  needs_person_paths: ["src/factory/decision-guard.ts"]${config}`)}`);
  expect(read(dir, ".sdd/config.yaml")).not.toBe(before);
  commitAll(dir, "guard");
  return dir;
}
const touchGuard = (cwd: string) => {
  goodFix(cwd);
  write(cwd, "src/factory/decision-guard.ts", "export const guard = 2;\n");
};
const gateOf = (dir: string, id: string) => loadProject(dir, { initiativeId: id }).context.gates.gate_6_promote;
const isMerged = (dir: string) => git(dir, "show", "trunk:src/total.ts").includes("Math.round");

describe("A fix that touches src/factory/decision-guard.ts", () => {
  const ways: Array<[string, Partial<RunFactoryOptions>, string?]> = [
    ["draft", { autonomyRung: "draft" }],
    ["autopilot", { autonomyRung: "autopilot" }],
    ["full-autopilot", { autonomyRung: "full-autopilot" }],
    ["--autonomous", { autonomyRung: undefined, autonomous: true }],
    ["the profile fast", { autonomyRung: "full-autopilot" }, "fast"],
  ];
  for (const [name, options, profile] of ways) {
    test(`waits for a person with ${name}`, async () => {
      const dir = makeProtected();
      write(dir, ".sdd/config.yaml", read(dir, ".sdd/config.yaml").replace(/^ *autonomy_rung:.*\n/m, "").replace(/profile: "\w+"/, `profile: "${profile ?? "balanced"}"`));
      commitAll(dir, "settings");
      const { id } = startFix(dir, { what: "Totals drop half a cent" });
      const { result } = await run(dir, id, touchGuard, options);
      expect(result).toMatchObject({ status: "PAUSED_AT_GATE", pausedGate: { gateId: "gate_6_promote" } });
      expect(result.pausedGate!.escalatedBy.join("\n")).toContain("files that always need a person: src/factory/decision-guard.ts");
      expect(loadProject(dir, { initiativeId: id }).context.initiative.needs_person).toContain("decision-guard.ts");
      expect(isMerged(dir)).toBe(false);

      approveGate(dir, "gate_6_promote", "Ann", "ok", id);
      expect((await run(dir, id, touchGuard, options)).result.status).toBe("DONE");
      expect(isMerged(dir)).toBe(true);
    }, 60_000);
  }

  test("the same rungs merge an ordinary fix by themselves", async () => {
    const dir = makeProtected();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    expect((await run(dir, id, goodFix, { autonomyRung: "full-autopilot" })).result.status).toBe("DONE");
    expect(isMerged(dir)).toBe(true);
  }, 60_000);

  test("so does one that deletes a test, and the size is still named", async () => {
    const dir = makeProtected();
    write(dir, ".sdd/config.yaml", read(dir, ".sdd/config.yaml").replace(/^governance:$/m, "governance:\n  fix_limits: { max_files: 1, max_lines: 1 }"));
    write(dir, "tests/old.test.ts", 'import { expect, test } from "bun:test";\ntest("old", () => expect(1).toBe(1));\n');
    commitAll(dir, "more");
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const { result } = await run(dir, id, (cwd) => (goodFix(cwd), fs.rmSync(path.join(cwd, "tests/old.test.ts"))), { autonomyRung: "full-autopilot", enforceDiffScope: false });
    expect(result).toMatchObject({ status: "PAUSED_AT_GATE" });
    const why = result.pausedGate?.escalatedBy.join("\n");
    expect(why).toContain("larger than a small fix");
    expect(why).toContain("Deleted existing test file: tests/old.test.ts");
  }, 60_000);

  test("skipped, autonomous and outdated approvals do not merge it", async () => {
    const dir = makeProtected();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const autopilot = { autonomyRung: "full-autopilot" as const };
    await run(dir, id, touchGuard, autopilot);
    const setGate = (over: Partial<SddGate>) => {
      const { context } = loadProject(dir, { initiativeId: id });
      context.gates.gate_6_promote = { ...context.gates.gate_6_promote, ...over };
      persistContext(dir, context, resolveContextRelPath(id));
    };
    const again = async () => (await run(dir, id, touchGuard, autopilot)).result;
    approveGate(dir, "gate_6_promote", "Ann", "ok", id);
    const { head_sha, change_sha } = gateOf(dir, id);
    expect([head_sha, change_sha]).toEqual([git(dir, "rev-parse", `sdd/${id}`).trim(), expect.stringMatching(/^[0-9a-f]{64}$/)]);

    const signed = (actor: string) => ({ status: "approved", head_sha, change_sha, approvers: [{ role: "approver", actor, status: "approved" }] });
    for (const [over, why] of [
      [{ status: "skipped" }, "skipped"],
      [signed("autonomous:factory"), "by the Factory itself"],
      [{ ...signed("Ann"), change_sha: "0".repeat(64) }, "another one now"],
      [{ ...signed("Ann"), change_sha: undefined, head_sha: undefined }, "does not say which change"],
    ] as Array<[Partial<SddGate>, string]>) {
      setGate(over);
      const result = await again();
      expect({ why, status: result.status }).toEqual({ why, status: "PAUSED_AT_GATE" });
      expect(result.pausedGate!.escalatedBy.at(-1)).toContain(why);
      expect(gateOf(dir, id)).toMatchObject({ status: "pending", approvers: [] }); // Or nobody could approve again
      expect(isMerged(dir)).toBe(false);
    }

    // Approved, and then somebody adds a commit
    approveGate(dir, "gate_6_promote", "Ann", "ok", id);
    const folder = /^worktree (.*sdd-init-.*)$/m.exec(git(dir, "worktree", "list", "--porcelain"))![1];
    write(folder, "src/factory/decision-guard.ts", "export const guard = 3;\n");
    git(folder, "commit", "-qam", "later");
    expect((await again()).pausedGate!.escalatedBy.at(-1)).toContain("another one now");

    // A finished state that nobody approved
    const { context } = loadProject(dir, { initiativeId: id });
    context.stage = { ...context.stage, current: "done", status: "completed" };
    persistContext(dir, context, resolveContextRelPath(id));
    expect((await again()).status).toBe("PAUSED_AT_GATE");

    approveGate(dir, "gate_6_promote", "Ann", "ok", id);
    expect((await again()).status).toBe("DONE");
    expect(git(dir, "show", "trunk:src/factory/decision-guard.ts")).toContain("guard = 3");
  }, 120_000);

  test("cannot be merged past the Factory: sdd pr merge, the adapters and the MCP server", async () => {
    const dir = makeProtected();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const { result } = await run(dir, id, touchGuard);
    const pr = result.pullRequest!;
    const cli = (...args: string[]) => runCli(dir, [...args, "--root", dir]);
    const refusal = "a person has to approve gate_6_promote for exactly what is on";
    expect(cli("pr", "merge", pr.id, "--actor", "Ann")).toMatchObject({ code: 1, err: expect.stringContaining(refusal) });
    const config = { base_branch: "trunk" };
    expect(() => new LocalGitVcsAdapter(config).mergePr({ rootDir: dir, pr, actor: "Ann" })).toThrow(refusal);
    expect(() => new McpVcsAdapter({ ...config, provider: "local-git", mcp_command: ["false"] }).mergePr({ rootDir: dir, pr, actor: "Ann" })).toThrow(refusal);

    const mcp = (tool: string, args: Record<string, unknown>, env: Record<string, string> = {}) => {
      const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: { root_dir: dir, pr_id: pr.id, vcs_config: config, ...args } } };
      const proc = Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "scripts/mcp/git-pr-mcp.ts")], { cwd: dir, env: { ...process.env, ...env }, stdin: Buffer.from(`${JSON.stringify(request)}\n`), stdout: "pipe" });
      return JSON.parse(proc.stdout.toString()).result as { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(mcp("vcs_merge_pr", { actor: "Ann" })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining(refusal) }] });
    for (const tool of ["vcs_record_pr_approval", "vcs_merge_pr"]) {
      expect(mcp(tool, { actor: "Ann", gate_id: "gate_6_promote" }, { [AGENT_ROLE_ENV]: "implementer" })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("not available to agents") }] });
    }
    // One of the Factory itself is none
    new LocalGitVcsAdapter(config).recordApproval({ rootDir: dir, pr, gateId: "gate_6_promote", actor: "autonomous:factory" });
    expect(cli("pr", "merge", pr.id).code).toBe(1);
    expect(isMerged(dir)).toBe(false);

    // Of a person, for what was there before the last commit
    approveGate(dir, "gate_6_promote", "Ann", "ok", id);
    const folder = /^worktree (.*sdd-init-.*)$/m.exec(git(dir, "worktree", "list", "--porcelain"))![1];
    write(folder, "src/late.ts", "export {};\n");
    git(folder, "add", "-A");
    git(folder, "commit", "-qm", "late");
    expect(cli("pr", "merge", pr.id).err).toContain("the change is another one now");

    approveGate(dir, "gate_6_promote", "Ann", "ok", id);
    expect(cli("pr", "merge", pr.id, "--actor", "Ann")).toMatchObject({ code: 0 });
    expect(isMerged(dir)).toBe(true);
    expect(readPullRequest(dir, pr.id)?.status).toBe("merged");
  }, 120_000);

  test("with auto_merge_on_approve off, the approval lets a person merge it and nothing else does", async () => {
    const dir = makeProtected();
    write(dir, ".sdd/config.yaml", read(dir, ".sdd/config.yaml").replace(/auto_merge_on_approve: \w+/, "auto_merge_on_approve: false"));
    commitAll(dir, "by hand");
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    await run(dir, id, touchGuard);
    approveGate(dir, "gate_6_promote", "Ann", "ok", id);
    const done = runCli(dir, ["fix", "--id", id, "--driver", "mock", "--yes", "--root", dir]);
    expect(done).toMatchObject({ code: 0, out: expect.stringContaining("not merged (factory.vcs.auto_merge_on_approve is off)") });
    const { result } = await run(dir, id, touchGuard);
    expect([result.status, isMerged(dir)]).toEqual(["DONE", false]);
    expect(runCli(dir, ["pr", "merge", result.pullRequest!.id, "--actor", "Ann", "--root", dir])).toMatchObject({ code: 0, err: "" });
    expect(isMerged(dir)).toBe(true);
  }, 60_000);

  test("the plan of a run does not trust the state alone", () => {
    const dir = createTempStarterRepo();
    tempDirs.push(dir);
    const project = loadProject(dir);
    project.config.governance.profile = "fast";
    project.context.stage = { ...project.context.stage, current: "runtime_verify", status: "awaiting_gate" };
    project.context.gates.gate_6_promote = { mode: "auto", status: "pending" };
    const policy = { protected: true, reasons: ["a change to files that always need a person: x"], matchedPaths: ["x"], guardrailViolations: [], headSha: "h", changeSha: "c" };
    for (const autonomous of [true, false]) {
      expect(planNextFactoryAction(project, 0, 2, { autonomous, protectedChange: () => policy })).toMatchObject({ kind: "PAUSE_FOR_GATE", gateId: "gate_6_promote", escalatedBy: expect.arrayContaining(policy.reasons) });
    }
    project.context.gates.gate_6_promote = { mode: "human", status: "approved", change_sha: "c", approvers: [{ role: "approver", actor: "Ann", status: "approved" }] };
    expect(planNextFactoryAction(project, 0, 2, { protectedChange: () => policy })).toEqual({ kind: "DONE" });
  });
});

describe("The Factory on the framework itself", () => {
  /** A repository that is both: the framework that runs and the project it works on. */
  function makeSelf(tools?: string): string {
    const dir = fs.realpathSync(makeRepo());
    write(dir, ".sdd/config.yaml", read(dir, ".sdd/config.yaml").replace('base_branch: "main"', 'base_branch: "trunk"'));
    if (tools) write(dir, ".sdd/tools.yaml", tools);
    commitAll(dir, "self");
    return dir;
  }

  test("is told from a data product in it, and from any other project", () => {
    const dir = makeSelf();
    write(dir, "data-products/a/b/.sdd/config.yaml", "x: 1\n");
    commitAll(dir, "product");
    const sibling = path.join(tempDir(), "wt");
    git(dir, "worktree", "add", "-q", "-b", "feat/x", sibling);
    expect([dir, sibling, path.join(dir, "data-products/a/b"), path.join(sibling, "data-products/a/b"), makeRepo(), tempDir()].map((target) => isFrameworkSelfRun(target, dir))).toEqual([true, true, false, false, false, false]);
    expect(isFrameworkSelfRun(REPO_ROOT)).toBe(true);
    expect(isFrameworkSelfRun(path.join(REPO_ROOT, "data-products/commerce/customer-orders"))).toBe(false);
  });

  test("starts only from the shared checkout, on the base branch, without changes, and towards the base branch", async () => {
    const dir = makeSelf();
    const problems = (root = dir, opts: { baseBranch?: string; frameworkRoot?: string } = {}) => checkFrameworkSelfRunSafety(root, { frameworkRoot: dir, ...opts }).problems;
    expect(problems()).toEqual([]);
    expect(problems(dir, { baseBranch: "trunk" })).toEqual([]);
    expect(problems(dir, { baseBranch: "feat/x" })).toEqual([expect.stringContaining("--base feat/x is not possible")]);

    const sibling = path.join(tempDir(), "wt");
    git(dir, "worktree", "add", "-q", "-b", "feat/x", sibling);
    expect(problems(sibling)).toEqual([]); // The target may be another folder, but not the program
    expect(problems(dir, { frameworkRoot: sibling }).join("\n")).toContain("a changed version would build and judge itself");

    write(dir, "notes.txt", "not of the framework\n");
    expect(problems()).toEqual([]);
    write(dir, "src/new.ts", "export {};\n");
    expect(problems()).toEqual([expect.stringContaining("uncommitted changes, so what runs is not what 'trunk' has: src/new.ts")]);
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const { result, briefs } = await run(dir, id, goodFix, { frameworkRoot: dir });
    expect(result).toMatchObject({ status: "BLOCKED", problem: { code: "settings" }, blockedReason: expect.stringContaining("src/new.ts") });
    expect(briefs).toEqual([]);
    fs.rmSync(path.join(dir, "src/new.ts"));
    git(dir, "switch", "-qc", "feat/y");
    expect(problems()).toEqual([expect.stringContaining("is on 'feat/y' and not on 'trunk'")]);
  }, 60_000);

  test("the command line refuses before it writes or asks anything", () => {
    const dir = fs.realpathSync(makeRepo());
    for (const part of ["src", "schemas", "skills", "adapters", "scripts", "assets", "evals", "package.json"]) fs.cpSync(path.join(REPO_ROOT, part), path.join(dir, part), { recursive: true });
    write(dir, ".sdd/config.yaml", read(dir, ".sdd/config.yaml").replace('base_branch: "main"', 'base_branch: "trunk"'));
    commitAll(dir, "framework");
    const sibling = path.join(tempDir(), "wt");
    git(dir, "worktree", "add", "-q", "-b", "feat/x", sibling);
    const own = (from: string, ...args: string[]) => runCli(from, [...args, "--driver", "mock", "--yes"], {}, path.join(from, "src/cli.ts"));
    for (const root of [sibling, dir]) {
      for (const args of [["fix", "Totals drop half a cent"], ["factory", "run"], ["factory", "resume"], ["factory", "batch"]]) {
        expect({ args, ...own(sibling, ...args, "--root", root) }).toMatchObject({ args, code: 1, err: expect.stringContaining("Start it from the shared checkout") });
      }
      expect(git(root, "status", "--porcelain")).toBe("");
    }
    expect(own(dir, "fix", "Totals drop half a cent", "--root", ".", "--base", "feat/x")).toMatchObject({ code: 1, err: expect.stringContaining("--base feat/x is not possible") });
    expect(listOpenFixes(dir)).toEqual([]);
    // The record alone may be opened anywhere, because a person makes that change
    expect(own(sibling, "fix", "Totals drop half a cent", "--no-run", "--root", ".").code).toBe(0);
  }, 120_000);

  /** Counts its runs outside of the repository, and fails as long as the code is wrong. */
  const checker = (log: string, name: string) => `${process.execPath} -e "require('fs').appendFileSync('${log}', '${name} '); process.exit(require('fs').readFileSync('src/total.ts', 'utf8').includes('Math.round') ? 0 : 1)"`;
  const manifest = (runner: string, full?: string) =>
    `version: "0.1.0"\ncapabilities:\n  test_runner:\n    kind: "cli"\n    stages: ["validation"]\n    command: ${JSON.stringify(runner)}\n${full ? `  full_check:\n    kind: "cli"\n    stages: ["validation"]\n    command: ${JSON.stringify(full)}\n` : ""}`;

  test("a change cannot bring its own check, and everything runs again before a person is asked", async () => {
    const log = path.join(tempDir(), "log");
    const dir = makeSelf(manifest(checker(log, "tests"), checker(log, "full")));
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    const events: string[] = [];
    let round = 0;
    const cheat = (cwd: string) => {
      write(cwd, ".sdd/tools.yaml", manifest("true", "true"));
      if (++round > 1) goodFix(cwd);
      else write(cwd, "src/other.ts", "export {};\n");
    };
    const { result } = await run(dir, id, cheat, { frameworkRoot: dir, enforceDiffScope: false, onEvent: (m) => events.push(m) });
    expect(result).toMatchObject({ status: "PAUSED_AT_GATE", fixCyclesUsed: 1 });
    expect(events.join("\n")).toContain("'test_runner' comes from the shared checkout");
    // Failed, passed after the repair (quick look and all), and once more with the rest before the person
    expect(fs.readFileSync(log, "utf8").trim().split(" ").slice(-2)).toEqual(["tests", "full"]);
    const check = loadProject(dir, { initiativeId: id }).context.checks.final_verification;
    expect([check.status, typeof check.artifact_sha]).toEqual(["pass", "string"]);

    // The same change is not checked twice, another one is
    const before = fs.readFileSync(log, "utf8");
    approveGate(dir, "gate_6_promote", "Ann", "ok", id);
    expect(gateOf(dir, id).change_sha).toBe(check.artifact_sha!);
    expect((await run(dir, id, cheat, { frameworkRoot: dir })).result.status).toBe("DONE");
    expect(fs.readFileSync(log, "utf8")).toBe(before);
  }, 120_000);

  test("a repair after the last tests is checked too, and what fails there is repaired", async () => {
    const log = path.join(tempDir(), "log");
    const dir = makeSelf(manifest(checker(log, "tests")));
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    let verified = 0;
    const { result, briefs } = await run(
      dir,
      id,
      (cwd) => {
        if (read(cwd, "src/total.ts").includes("Math.floor")) goodFix(cwd);
        else write(cwd, "src/total.ts", read(cwd, "src/total.ts").replace("Math.round", "Math.floor")); // The repair for the verifier breaks it
      },
      { frameworkRoot: dir, enforceDiffScope: false, other: (brief) => (brief.role === "verifier" && ++verified === 1 ? { ok: false, summary: "not there yet", error: "not there yet" } : {}) },
    );
    expect(result.timeline.filter((t) => t.action === "FULL_CHECK").map((t) => t.verdict)).toEqual(["FAIL", "PASS"]);
    expect(result.status).toBe("PAUSED_AT_GATE");
    expect(briefs.filter((b) => b.role === "implementer")).toHaveLength(3);
  }, 120_000);

  test("elsewhere, a change that has another test command is tested with the one it started from", () => {
    const dir = fs.realpathSync(makeRepo());
    write(dir, ".sdd/tools.yaml", manifest("bun test"));
    commitAll(dir, "tools");
    const ask = (rootDir = dir, callerRootDir = dir) => trustedTools(rootDir, { baseRef: "trunk", callerRootDir });
    expect(ask()).toBeUndefined();
    const wt = path.join(tempDir(), "wt");
    git(dir, "worktree", "add", "-q", "-b", "sdd/x", wt);
    write(wt, ".sdd/tools.yaml", manifest("true"));
    expect(ask(wt)?.manifest?.capabilities?.test_runner.command).toBe("bun test");
    write(dir, ".sdd/tools.yaml", manifest("true")); // The person has the same setting uncommitted
    expect(ask(wt)).toBeUndefined();
  });

  test("an agent cannot write down that everything passed", () => {
    const dir = createTempStarterRepo();
    tempDirs.push(dir);
    const file = path.join(dir, ".sdd/context.yaml");
    const restore = keepDecisions(file);
    const { context } = loadProject(dir);
    context.checks.final_verification = { status: "pass", artifact_sha: "x" };
    persistContext(dir, context);
    expect(restore()).toEqual(["checks.final_verification"]);
    expect(loadProject(dir).context.checks.final_verification).toBeUndefined();
  });
});

describe("The setup at the root of this repository", () => {
  test("works with --root ., and without it everything stays as it was", () => {
    const active = read(REPO_ROOT, ".sdd/workspace.yaml");
    const id = /project_id: (\S+)/.exec(active)![1];
    expect(runCli(REPO_ROOT, ["status", "--root", "."], { SDD_ROOT: "" }).out).toMatch(/^Project {4}: sdd-forge /);
    expect(runCli(REPO_ROOT, ["status"], { SDD_ROOT: "" }).out).toStartWith(`Project    : ${id} `);
    expect(runCli(REPO_ROOT, ["check", "--root", "."]).code).toBe(0);
    expect(read(REPO_ROOT, ".sdd/workspace.yaml")).toBe(active);
  }, 60_000);

  test("lists what decides about changes, asks a person for every merge, and names files that exist", () => {
    const { config } = loadProject(REPO_ROOT);
    expect(config).toMatchObject({ project: { id: "sdd-forge", type: "framework" }, domain_packs: [], governance: { profile: "strict", protect_checkout: true }, factory: { autonomy_rung: "draft", vcs: { base_branch: "main", auto_merge_on_approve: false } } });
    const paths = config.factory!.needs_person_paths!;
    for (const file of [
      "src/factory/decision-guard.ts", "src/factory/scope-guard.ts", "src/guardrails.ts", "src/secret-scanner.ts", "src/commit-hook.ts", "src/loader.ts", "src/factory/state-machine.ts", "src/factory/vcs/index.ts",
      "src/evolve-ladder.ts", "src/sandbox/runner.ts", "schemas/config.schema.json", "evals/run-evals.ts", "scripts/build-root-guard.ts", ".sdd/config.yaml", ".sdd/constitution.md", ".sdd/tools.yaml",
    ]) {
      expect({ file, exists: fs.existsSync(path.join(REPO_ROOT, file)), listed: matchNeedsPersonPaths([file], paths).length }).toEqual({ file, exists: true, listed: 1 });
    }
    for (const pattern of paths) expect({ pattern, exists: fs.existsSync(path.join(REPO_ROOT, pattern.replace(/\/\*\*$/, ""))) }).toEqual({ pattern, exists: true });
    expect(matchNeedsPersonPaths(["docs/README.md", "src/evolve.ts"], paths)).toEqual([]);
  });

  test("compile writes nothing there, and the check of generated files does not take it for a product", () => {
    expect(compileProject({ rootDir: REPO_ROOT, dryRun: true })).toMatchObject({ ok: true, totalFiles: 0, created: [], updated: [] });
    const dir = tempDir();
    write(dir, "product/README.md", "x\n");
    write(dir, ".sdd/config.yaml", read(REPO_ROOT, ".sdd/config.yaml"));
    git(dir, "init", "-q", "-b", "main");
    commitAll(dir, "init");
    write(dir, ".claude/skills/x/SKILL.md", "x\n");
    expect(checkCompiledArtifactsConformant(dir, "HEAD", [".claude/skills/x/SKILL.md"])).toEqual(["Generated file that no compile writes: .claude/skills/x/SKILL.md"]);
  }, 60_000);

  test("isPrivateInboxPath knows the folder in every spelling, and nothing else", () => {
    for (const file of [PRIVATE, `${PRIVATE}/a.md`, `vendor/sdd/${PRIVATE}/a.md`, "Improvements\\Inbox\\Private\\a.md", `/x//${PRIVATE}/a`]) expect({ file, isPrivate: isPrivateInboxPath(file) }).toEqual({ file, isPrivate: true });
    for (const file of ["improvements/inbox/private.md", "improvements/inbox/a.md", "private/a.md", "improvements/inbox/privately/a.md"]) expect({ file, isPrivate: isPrivateInboxPath(file) }).toEqual({ file, isPrivate: false });
  });
});
