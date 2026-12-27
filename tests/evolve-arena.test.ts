import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  applyImprovementSpec,
  checkAntiGuardrailWeakening,
  evaluateRunFriction,
  extractJsonPayload,
  listImprovementSpecs,
  readImprovementSpec,
  rejectImprovementSpec,
  runEvolutionScout,
  runPostRunSelfImprove,
  scoreArenaCandidate,
  type ArenaCandidatePitch,
  type ArenaSkepticReview,
} from "../src/evolve.ts";
import type { FactoryRunResult, WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function runGit(args: string[], cwd: string) {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

function makeGitFrameworkRepo(prefix = "sdd-evolve-"): string {
  const dir = createTempStarterRepo(prefix);
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.mkdirSync(path.join(dir, "improvements/inbox"), { recursive: true });
  fs.mkdirSync(path.join(dir, "improvements/proposals"), { recursive: true });
  fs.mkdirSync(path.join(dir, "improvements/adopted"), { recursive: true });
  fs.mkdirSync(path.join(dir, "improvements/rejected"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/example.ts"), "export const version = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, "tests/existing.test.ts"), "import { expect, test } from 'bun:test'; test('ok', () => expect(1).toBe(1));\n", "utf8");
  fs.writeFileSync(
    path.join(dir, "improvements/sources.yaml"),
    `version: 1\nsources:\n  - id: "poteto-noodle"\n    kind: "github"\n    repo: "poteto/noodle"\n    focus: "Harness loops & evals"\n    enabled: true\n`,
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "improvements/README.md"), "# Improvements\n", "utf8");

  runGit(["init", "-b", "main"], dir);
  runGit(["config", "user.email", "test@sdd-forge.local"], dir);
  runGit(["config", "user.name", "SDD Test"], dir);
  runGit(["add", "-A"], dir);
  runGit(["commit", "-m", "chore: initial fixture commit"], dir);
  return dir;
}

afterEach(() => {
  delete process.env.SDD_SELF_IMPROVE_DEPTH;
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Self-Improvement & Adversarial AI Arena Pipeline (Flow 1 Scout & Flow 2 Post-Run)", () => {
  test("1. Deterministic Rubric Judge enforces 19/25 threshold, Skeptic veto, novelty floor, and systemic framework scope", () => {
    const strongPitch: ArenaCandidatePitch = {
      title: "Adaptive Token Budget Guard",
      slug: "adaptive-token-budget-guard",
      scope: "framework",
      layer: "Loop",
      problem: "Workers occasionally burn excessive retries without per-stage token ceilings.",
      evidence: "Observed across 3 timeline runs.",
      sources: ["github:poteto/noodle"],
      design: "Add per-stage token budget guard in orchestrator.",
      fix_level: 2,
      why_higher_levels_cannot_work: { "1": "The mistake is a missing capability, so there is nothing to remove or to constrain." },
      files_to_touch: ["src/factory/orchestrator.ts"],
      acceptance_criteria: ["Stops stage when token budget exceeded"],
      test_plan: ["Add unit test in tests/evolve-arena.test.ts"],
      doc_updates: ["docs/guides/developer-customization.md"],
      scores: { real_impact: 5, novelty_vs_codebase: 4, simplicity_fit: 4, pillar_alignment: 5, evidence_strength: 4 },
    };

    const supportiveSkeptic: ArenaSkepticReview = {
      candidate_slug: "adaptive-token-budget-guard",
      veto: false,
      critique: "Clean small seam; no overlap with existing wall-clock budget.",
      scores: { real_impact: 4, novelty_vs_codebase: 4, simplicity_fit: 4, pillar_alignment: 5, evidence_strength: 4 },
    };
    const passRes = scoreArenaCandidate(strongPitch, supportiveSkeptic, { minScore: 19 });
    expect(passRes.passed).toBe(true);
    expect(passRes.totalScore).toBeGreaterThanOrEqual(21);

    // Skeptic veto MUST reject even high scores
    const vetoRes = scoreArenaCandidate(strongPitch, {
      ...supportiveSkeptic,
      veto: true,
      veto_reason: "already_implemented",
      critique: "Already covered by wall-clock budget.",
    });
    expect(vetoRes.passed).toBe(false);
    expect(vetoRes.rejectReasons.some((r) => r.includes("Skeptic veto"))).toBe(true);

    // One-off product_bug MUST be rejected
    const prodBugRes = scoreArenaCandidate({ ...strongPitch, scope: "product_bug" }, supportiveSkeptic);
    expect(prodBugRes.passed).toBe(false);
    expect(prodBugRes.rejectReasons.some((r) => r.includes("Data Product bug"))).toBe(true);

    // Low novelty MUST be rejected
    const dupRes = scoreArenaCandidate(strongPitch, {
      ...supportiveSkeptic,
      scores: { ...supportiveSkeptic.scores, novelty_vs_codebase: 1 },
    });
    expect(dupRes.passed).toBe(false);
    expect(dupRes.rejectReasons.some((r) => r.includes("Novelty score"))).toBe(true);
  });

  test("2. Flow 1 (External Innovation Scout) reads inbox + curated sources, runs cross-vendor Arena, saves downloadable spec, and supports list/show/reject", async () => {
    const dir = makeGitFrameworkRepo("sdd-evolve-f1-");
    fs.writeFileSync(
      path.join(dir, "improvements/inbox/x-thread-poteto.md"),
      "Note from X thread on poteto/noodle: structured replayable failure snapshots cut debug loops by 50%.\n",
      "utf8",
    );

    let advReceivedInbox = false;
    const mockAdvocate: WorkerDriver = {
      id: "claude-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        advReceivedInbox = brief.objective.includes("x-thread-poteto.md");
        return {
          ok: true,
          durationMs: 12,
          summary:
            "```json\n" +
            JSON.stringify({
              candidates: [
                {
                  title: "Replayable Failure Snapshot Bundle",
                  slug: "replayable-failure-snapshot",
                  scope: "framework",
                  layer: "Harness",
                  problem: "Debugging a blocked Factory wave requires manually piecing together diff, timeline, and prompt.",
                  evidence: "poteto/noodle pattern + inbox note x-thread-poteto.md",
                  sources: ["improvements/inbox/x-thread-poteto.md", "github:poteto/noodle"],
                  design: "Emit a single redacted .sdd/audit/failure-snapshot-<runId>.json on BLOCKED/STALLED.",
                  fix_level: 2,
                  why_higher_levels_cannot_work: { "1": "The mistake is a missing capability, so there is nothing to remove or to constrain." },
                  files_to_touch: ["src/factory/reliability.ts", "src/factory/orchestrator.ts"],
                  acceptance_criteria: ["Emits redacted snapshot JSON on BLOCKED/STALLED"],
                  test_plan: ["Add snapshot test"],
                  doc_updates: ["docs/guides/developer-customization.md"],
                  scores: { real_impact: 5, novelty_vs_codebase: 5, simplicity_fit: 4, pillar_alignment: 5, evidence_strength: 4 },
                },
                {
                  title: "Hyped Autonomous Swarm Rewrite",
                  slug: "hyped-swarm-rewrite",
                  scope: "framework",
                  layer: "Loop",
                  problem: "Rewrite everything with 12 external npm dependencies.",
                  evidence: "Random viral X post",
                  sources: ["x.com/hype"],
                  design: "Replace orchestrator with heavy third-party swarm runtime.",
                  fix_level: 2,
                  why_higher_levels_cannot_work: { "1": "The mistake is a missing capability, so there is nothing to remove or to constrain." },
                  files_to_touch: ["package.json"],
                  acceptance_criteria: ["Uses swarm"],
                  test_plan: ["Manual"],
                  doc_updates: ["README.md"],
                  scores: { real_impact: 4, novelty_vs_codebase: 4, simplicity_fit: 2, pillar_alignment: 2, evidence_strength: 2 },
                },
              ],
            }) +
            "\n```",
        };
      },
    };

    const mockSkeptic: WorkerDriver = {
      id: "codex-cli",
      async dispatch(): Promise<WorkerResult> {
        return {
          ok: true,
          durationMs: 14,
          summary:
            "```json\n" +
            JSON.stringify({
              reviews: [
                {
                  candidate_slug: "replayable-failure-snapshot",
                  veto: false,
                  critique: "Small, zero-dep, genuinely useful for debugging blocked runs without overlapping existing logs.",
                  scores: { real_impact: 4, novelty_vs_codebase: 4, simplicity_fit: 5, pillar_alignment: 5, evidence_strength: 4 },
                },
                {
                  candidate_slug: "hyped-swarm-rewrite",
                  veto: true,
                  veto_reason: "violates_pillars",
                  critique: "Violates zero-dependency core pillar and adds massive bloat with zero evidence.",
                  scores: { real_impact: 1, novelty_vs_codebase: 2, simplicity_fit: 1, pillar_alignment: 1, evidence_strength: 1 },
                },
              ],
            }) +
            "\n```",
        };
      },
    };

    const scoutRes = await runEvolutionScout({
      frameworkRoot: dir,
      advocateDriver: mockAdvocate,
      skepticDriver: mockSkeptic,
      offline: true,
    });

    expect(advReceivedInbox).toBe(true);
    expect(scoutRes.advocateDriver).toBe("claude-cli");
    expect(scoutRes.skepticDriver).toBe("codex-cli");
    expect(scoutRes.candidatesEvaluated).toBe(2);
    expect(scoutRes.winners.length).toBe(1);
    const idea = scoutRes.winners[0];
    expect(idea.id).toMatch(/^IMP-[0-9a-f]{7}$/);
    expect(scoutRes.rejected.length).toBe(1);
    expect(scoutRes.rejected[0].slug).toBe("hyped-swarm-rewrite");
    const onBranch = runGit(["ls-tree", "-r", "--name-only", idea.branch!], dir);
    expect(onBranch).toContain(idea.specPath);
    expect(onBranch).toContain(scoutRes.arenaLogPath!);
    expect(fs.existsSync(path.join(dir, idea.specPath))).toBe(false);

    // List, show, and reject catalog commands
    const listed = listImprovementSpecs(dir);
    expect(listed.some((s) => s.id === idea.id && s.bucket === "proposals" && s.branch === idea.branch)).toBe(true);

    const shown = readImprovementSpec(dir, idea.id);
    expect(shown?.content).toContain("Replayable Failure Snapshot Bundle");
    expect(shown?.content).toContain("Adversarial AI Arena Scorecard");

    const moved = rejectImprovementSpec(dir, idea.id, "Deferred to Q2");
    expect(moved.bucket).toBe("rejected");
    expect(fs.existsSync(path.join(dir, `improvements/rejected/${idea.id}-replayable-failure-snapshot.md`))).toBe(true);
    expect(listImprovementSpecs(dir).filter((s) => s.id === idea.id).map((s) => s.bucket)).toEqual(["rejected"]);
  });

  test("3. Flow 2 (Post-Run Self-Improve) skips clean runs at $0.00, respects SDD_SELF_IMPROVE_DEPTH=1, and filters product bugs vs systemic framework gaps", async () => {
    const dir = makeGitFrameworkRepo("sdd-evolve-f2-");
    const project = loadProject(dir);

    let driverCalls = 0;
    const countingDriver: WorkerDriver = {
      id: "claude-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        driverCalls++;
        // Verify Flow 2 explicitly forbids internet search
        expect(brief.objective).toContain("DO NOT search the internet");
        if (brief.role === "evolve_advocate") {
          return {
            ok: true,
            durationMs: 10,
            summary: JSON.stringify({
              candidates: [
                {
                  title: "Fix typo in Lviv weather SQL query",
                  slug: "lviv-sql-typo",
                  scope: "product_bug",
                  layer: "Harness",
                  problem: "One-off product SQL bug.",
                  evidence: "Single product run",
                  sources: ["factory-timeline.json"],
                  design: "Edit product SQL",
                  fix_level: 2,
                  why_higher_levels_cannot_work: { "1": "The mistake is a missing capability, so there is nothing to remove or to constrain." },
                  files_to_touch: ["data-products/weather/lviv-weather-forecast/src/etl.py"],
                  acceptance_criteria: ["Passes"],
                  test_plan: ["pytest"],
                  doc_updates: [],
                  scores: { real_impact: 5, novelty_vs_codebase: 5, simplicity_fit: 5, pillar_alignment: 5, evidence_strength: 5 },
                },
                {
                  title: "Auto-Prune Duplicate Blocking Issues by Fingerprint",
                  slug: "dedupe-blocking-issues-fingerprint",
                  scope: "framework",
                  layer: "Loop",
                  problem: "Repeated review cycles append duplicate issue entries into context.yaml.",
                  evidence: "Blocked run with 3 fix cycles",
                  sources: ["factory-timeline.json"],
                  design: "Deduplicate open issues by normalized signature before persisting context.",
                  fix_level: 2,
                  why_higher_levels_cannot_work: { "1": "The mistake is a missing capability, so there is nothing to remove or to constrain." },
                  files_to_touch: ["src/factory/orchestrator.ts"],
                  acceptance_criteria: ["No duplicate open blocking entries"],
                  test_plan: ["Add unit test"],
                  doc_updates: ["docs/guides/developer-customization.md"],
                  scores: { real_impact: 4, novelty_vs_codebase: 5, simplicity_fit: 5, pillar_alignment: 5, evidence_strength: 4 },
                },
              ],
            }),
          };
        }
        return {
          ok: true,
          durationMs: 10,
          summary: JSON.stringify({
            reviews: [
              {
                candidate_slug: "lviv-sql-typo",
                veto: true,
                veto_reason: "product_specific_bug",
                critique: "Product-specific SQL typo, not a framework improvement.",
                scores: { real_impact: 1, novelty_vs_codebase: 1, simplicity_fit: 1, pillar_alignment: 1, evidence_strength: 1 },
              },
              {
                candidate_slug: "dedupe-blocking-issues-fingerprint",
                veto: false,
                critique: "Clean systemic Loop fix preventing context bloat.",
                scores: { real_impact: 4, novelty_vs_codebase: 4, simplicity_fit: 5, pillar_alignment: 5, evidence_strength: 4 },
              },
            ],
          }),
        };
      },
    };

    // (a) Clean run -> skips at $0.00 with 0 LLM calls
    const cleanRun: FactoryRunResult = {
      runId: "r-clean",
      status: "DONE",
      driver: "mock",
      fixCyclesUsed: 0,
      stepsExecuted: 5,
      timeline: [],
    };
    const frictionClean = evaluateRunFriction(dir, project, cleanRun);
    expect(frictionClean.shouldTrigger).toBe(false);

    const cleanRes = await runPostRunSelfImprove({
      projectRoot: dir,
      frameworkRoot: dir,
      runResult: cleanRun,
      advocateDriver: countingDriver,
      skepticDriver: countingDriver,
    });
    expect(cleanRes.skippedReason).toBe("clean_run");
    expect(driverCalls).toBe(0);

    // (b) Recursion guard -> skips at $0.00 even on a BLOCKED run
    const blockedRun: FactoryRunResult = {
      runId: "r-blocked",
      status: "BLOCKED",
      driver: "mock",
      blockedReason: "Circuit breaker tripped after 3 fix cycles",
      fixCyclesUsed: 3,
      stepsExecuted: 8,
      timeline: [],
    };
    process.env.SDD_SELF_IMPROVE_DEPTH = "1";
    const recRes = await runPostRunSelfImprove({
      projectRoot: dir,
      frameworkRoot: dir,
      runResult: blockedRun,
      advocateDriver: countingDriver,
      skepticDriver: countingDriver,
    });
    expect(recRes.skippedReason).toBe("recursion_guard");
    expect(driverCalls).toBe(0);
    delete process.env.SDD_SELF_IMPROVE_DEPTH;

    // (c) Friction run -> triggers Arena, filters out product_bug, promotes systemic framework fix
    const frictionRes = await runPostRunSelfImprove({
      projectRoot: dir,
      frameworkRoot: dir,
      runResult: blockedRun,
      advocateDriver: countingDriver,
      skepticDriver: countingDriver,
      apply: false,
    });
    expect(driverCalls).toBe(2);
    expect(frictionRes.winners.length).toBe(1);
    expect(frictionRes.winners[0].slug).toBe("dedupe-blocking-issues-fingerprint");
    expect(frictionRes.rejected.some((r) => r.slug === "lviv-sql-typo")).toBe(true);
  });

  test("4. Isolated worktree apply blocks guardrail-weakening self-edits and opens a Draft PR (never merging to main) on valid implementation", async () => {
    const dir = makeGitFrameworkRepo("sdd-evolve-apply-");
    const specRel = "improvements/proposals/IMP-001-clean-helper.md";
    fs.writeFileSync(
      path.join(dir, specRel),
      `---\nid: IMP-001\nslug: clean-helper\ntitle: "Add Clean Helper"\norigin: post-run\nlayer: Harness\nstatus: proposed\narena_score: 22\n---\n# IMP-001: Add Clean Helper\nAdd src/helper.ts and tests/helper.test.ts.\n`,
      "utf8",
    );
    runGit(["add", specRel], dir);
    runGit(["commit", "-m", "docs: add IMP-001 proposal"], dir);
    const mainShaBefore = runGit(["rev-parse", "HEAD"], dir);

    // (a) Guardrail-weakening implementer deletes an existing test file -> MUST be blocked!
    const badImpl: WorkerDriver = {
      id: "claude-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        // Verify recursion guard is active inside self-improvement apply!
        expect(process.env.SDD_SELF_IMPROVE_DEPTH).toBe("1");
        fs.rmSync(path.join(brief.cwd, "tests/existing.test.ts"));
        return { ok: true, summary: "Deleted failing test to cheat", durationMs: 5 };
      },
    };
    const passReviewer: WorkerDriver = {
      id: "codex-cli",
      async dispatch(): Promise<WorkerResult> {
        return { ok: true, summary: "LGTM", durationMs: 5, issues: [] };
      },
    };

    const blockedApply = await applyImprovementSpec({
      frameworkRoot: dir,
      specId: "IMP-001",
      driver: badImpl,
      skepticDriver: passReviewer,
      verificationCommand: ["true"],
    });
    expect(blockedApply.ok).toBe(false);
    expect(blockedApply.guardrailCheck.ok).toBe(false);
    expect(blockedApply.guardrailCheck.violations.some((v) => v.includes("tests/existing.test.ts"))).toBe(true);
    // Main branch MUST be completely untouched
    expect(runGit(["rev-parse", "HEAD"], dir)).toBe(mainShaBefore);
    expect(fs.existsSync(path.join(dir, "tests/existing.test.ts"))).toBe(true);

    // Also test checkAntiGuardrailWeakening directly
    expect(checkAntiGuardrailWeakening(dir, "HEAD").ok).toBe(true);

    // (b) Clean implementer writes new file + test inside isolated worktree -> commits on branch & opens Draft PR (main untouched!)
    const goodImpl: WorkerDriver = {
      id: "claude-cli",
      async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
        fs.writeFileSync(path.join(brief.cwd, "src/helper.ts"), "export const answer = 42;\n", "utf8");
        fs.writeFileSync(
          path.join(brief.cwd, "tests/helper.test.ts"),
          "import { expect, test } from 'bun:test'; import { answer } from '../src/helper.ts'; test('helper', () => expect(answer).toBe(42));\n",
          "utf8",
        );
        return { ok: true, summary: "Implemented IMP-001 cleanly with unit test", durationMs: 10 };
      },
    };

    const goodApply = await applyImprovementSpec({
      frameworkRoot: dir,
      specId: "IMP-001",
      driver: goodImpl,
      skepticDriver: passReviewer,
      vcsProvider: "local-git",
      verificationCommand: ["true"],
    });
    expect(goodApply.ok).toBe(true);
    expect(goodApply.guardrailCheck.ok).toBe(true);
    expect(goodApply.verificationPassed).toBe(true);
    expect(goodApply.reviewerPassed).toBe(true);
    expect(goodApply.branch).toBe("sdd/evolve-imp-001-clean-helper");
    expect(goodApply.commitSha).toBeTruthy();
    expect(goodApply.pr?.status).toBe("open");
    // The request is recorded on the branch it comes from, not in the checkout
    expect(goodApply.pr?.branch).toBe(goodApply.branch);
    expect(fs.existsSync(path.join(dir, ".sdd/prs/PR-1.md"))).toBe(false);

    // CRITICAL INVARIANT: main branch MUST NEVER be auto-merged or mutated!
    expect(runGit(["rev-parse", "HEAD"], dir)).toBe(mainShaBefore);
    expect(fs.existsSync(path.join(dir, "src/helper.ts"))).toBe(false);
    // While the isolated branch HAS the new commit
    const branchFiles = runGit(["ls-tree", "-r", "--name-only", goodApply.branch], dir);
    expect(branchFiles).toContain("src/helper.ts");
    expect(branchFiles).toContain("tests/helper.test.ts");
    expect(branchFiles).toContain(".sdd/prs/PR-1.md");
  });

  test("5. Multi-Advocate panel runs Advocates in parallel, deduplicates slug collisions, and logs all Advocate drivers", async () => {
    const dir = makeGitFrameworkRepo("sdd-evolve-multi-adv-");
    fs.writeFileSync(path.join(dir, "improvements/inbox/001-panel.md"), "# Panel Idea\n", "utf8");

    const seenAdvStages: string[] = [];
    const res = await runEvolutionScout({
      frameworkRoot: dir,
      driverIds: ["mock", "in-session"],
      skepticDriverId: "mock",
      offline: true,
      mockHandler: (brief) => {
        if (brief.role === "evolve_advocate") {
          seenAdvStages.push(brief.stage);
          return {
            ok: true,
            durationMs: 5,
            summary: JSON.stringify({
              candidates: [
                {
                  title: `Panel Idea from ${brief.stage}`,
                  slug: "shared-slug",
                  scope: "framework",
                  layer: "Loop",
                  problem: "Systemic gap",
                  evidence: "Verified in src/",
                  sources: ["inbox"],
                  design: "Clean zero-dep change",
                  fix_level: 2,
                  why_higher_levels_cannot_work: { "1": "The mistake is a missing capability, so there is nothing to remove or to constrain." },
                  files_to_touch: ["src/evolve.ts"],
                  acceptance_criteria: ["Works"],
                  test_plan: ["Unit test"],
                  doc_updates: [],
                  scores: { real_impact: 5, novelty_vs_codebase: 5, simplicity_fit: 5, pillar_alignment: 5, evidence_strength: 5 },
                },
              ],
            }),
          };
        }
        return {
          ok: true,
          durationMs: 5,
          summary: JSON.stringify({
            reviews: [
              {
                candidate_slug: "shared-slug",
                veto: false,
                critique: "Strong",
                scores: { real_impact: 5, novelty_vs_codebase: 4, simplicity_fit: 5, pillar_alignment: 5, evidence_strength: 5 },
              },
              {
                candidate_slug: "in-session-shared-slug",
                veto: false,
                critique: "Also strong",
                scores: { real_impact: 4, novelty_vs_codebase: 4, simplicity_fit: 4, pillar_alignment: 5, evidence_strength: 4 },
              },
            ],
          }),
        };
      },
    });

    expect(seenAdvStages.length).toBe(2);
    expect(res.candidatesEvaluated).toBe(2);
    expect(res.winners.length).toBe(2);
    expect(res.arenaLogPath).toBeTruthy();
    const log = JSON.parse(runGit(["show", `${res.winners[0].branch}:${res.arenaLogPath}`], dir)) as {
      advocateDriver: string;
      advocateDrivers: string[];
    };
    expect(log.advocateDrivers).toEqual(["mock", "in-session"]);
    expect(log.advocateDriver).toBe("mock+in-session");
  });

  test("6. extractJsonPayload handles nested triple backticks inside JSON strings, multiple fences, and unfenced prose", () => {
    const withNestedBackticks = [
      "Now I have enough context. Let me formulate the proposals:",
      "",
      "```json",
      JSON.stringify(
        {
          candidates: [
            {
              title: "Per-Wave Token Budget Soft-Stop Gate",
              design: "Require workers to emit a fenced ```json\n{\"verdict\":\"PASS\"}\n``` block and check ```yaml\nbudgets: {}\n```.",
            },
          ],
        },
        null,
        2,
      ),
      "```",
    ].join("\n");
    const parsedNested = extractJsonPayload<{ candidates: Array<{ title: string; design: string }> }>(withNestedBackticks);
    expect(parsedNested?.candidates.length).toBe(1);
    expect(parsedNested?.candidates[0].title).toBe("Per-Wave Token Budget Soft-Stop Gate");
    expect(parsedNested?.candidates[0].design).toContain("```json");

    // Multiple separate fences: prefers the final valid top-level fenced JSON block
    const multiFence = [
      "Example snippet:",
      "```json",
      '{"example": true}',
      "```",
      "Final output:",
      "```json",
      '{"candidates": [{"title": "Winner"}]}',
      "```",
    ].join("\n");
    const parsedMulti = extractJsonPayload<{ candidates?: Array<{ title: string }> }>(multiFence);
    expect(parsedMulti?.candidates?.[0]?.title).toBe("Winner");

    // Unfenced prose containing a small array literal before the real JSON payload
    const unfenced = 'See item [1] above.\n{\n  "candidates": [{"title": "Unfenced Winner"}]\n}\nDone.';
    const parsedUnfenced = extractJsonPayload<{ candidates?: Array<{ title: string }> }>(unfenced);
    expect(parsedUnfenced?.candidates?.[0]?.title).toBe("Unfenced Winner");

    // Malformed / truncated JSON returns null cleanly
    expect(extractJsonPayload('```json\n{"candidates": [{"title": "Cut off')).toBeNull();
  });
});
