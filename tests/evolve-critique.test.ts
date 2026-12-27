import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyImprovementSpec,
  checkAntiGuardrailWeakening,
  runEvolutionScout,
} from "../src/evolve.ts";
import {
  buildCritiqueDossier,
  checkProtectedInvariantTouch,
  countEvalCases,
  evaluateSubtractivePitchContract,
  formatCritiqueDossierMarkdown,
} from "../src/evolve-critique.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";

const tempDirs: string[] = [];

function runGit(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

function makeFrameworkFixture(prefix: string, withGit = true): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.mkdirSync(path.join(dir, "skills/core/sdd-start"), { recursive: true });
  fs.mkdirSync(path.join(dir, "skills/upstream/pstack/security"), { recursive: true });
  fs.mkdirSync(path.join(dir, "adapters/runtimes"), { recursive: true });
  fs.mkdirSync(path.join(dir, "evals/cases"), { recursive: true });
  fs.mkdirSync(path.join(dir, "improvements/inbox"), { recursive: true });
  fs.mkdirSync(path.join(dir, "improvements/proposals"), { recursive: true });
  fs.mkdirSync(path.join(dir, "improvements/adopted"), { recursive: true });
  fs.mkdirSync(path.join(dir, "improvements/rejected"), { recursive: true });

  fs.writeFileSync(path.join(dir, "src/legacy-helper.ts"), "export const unusedLegacy = () => 1;\nexport const active = () => 2;\n", "utf8");
  fs.writeFileSync(path.join(dir, "src/cost-tracker.ts"), "export const PRICING = {};\n", "utf8");
  fs.writeFileSync(path.join(dir, "tests/legacy-helper.test.ts"), "export const ok = true;\n", "utf8");
  fs.writeFileSync(path.join(dir, "skills/core/sdd-start/SKILL.md"), "# sdd-start\nStep 1.\n", "utf8");
  fs.writeFileSync(path.join(dir, "skills/upstream/pstack/security/SKILL.md"), "# security\nCheck inputs.\n", "utf8");
  fs.writeFileSync(
    path.join(dir, "skills/upstream/.upstream-lock.json"),
    JSON.stringify(
      {
        sources: {
          pstack: {
            source: "poteto/pstack",
            commit: "abcdef1234567890",
            files: [{ local_path: "skills/upstream/pstack/security/SKILL.md", sha256: "deadbeef" }],
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "adapters/runtimes/codex.yaml"), "id: codex\n", "utf8");
  fs.writeFileSync(
    path.join(dir, "evals/cases/routing.yaml"),
    "cases:\n  - id: route-1\n    input: a\n  - id: route-2\n    input: b\n",
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "improvements/sources.yaml"), "version: 1\nsources: []\n", "utf8");
  fs.writeFileSync(path.join(dir, "improvements/README.md"), "# Improvements\n", "utf8");

  if (withGit) {
    runGit(["init", "-b", "main"], dir);
    runGit(["config", "user.name", "Test User"], dir);
    runGit(["config", "user.email", "test@local"], dir);
    runGit(["add", "-A"], dir);
    runGit(["commit", "-m", "init framework fixture"], dir);
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("IMP-014: Evidence-Gated Subtractive Evolution and Harness-Shedding Mode", () => {
  test("1. buildCritiqueDossier is deterministic, captures upstream provenance and eval counts, and works without Git", () => {
    const dir = makeFrameworkFixture("sdd-critique-dossier-", false);
    const d1 = buildCritiqueDossier(dir);
    const d2 = buildCritiqueDossier(dir);

    expect(d1).toEqual(d2);
    expect(d1.upstreamLockCount).toBe(1);
    expect(d1.evalCaseCount).toBe(2);
    const upstreamEntry = d1.entries.find((e) => e.path === "skills/upstream/pstack/security/SKILL.md");
    expect(upstreamEntry?.upstreamSource).toBe("poteto/pstack");
    expect(upstreamEntry?.upstreamCommit).toBe("abcdef123456");
    const helperEntry = d1.entries.find((e) => e.path === "src/legacy-helper.ts");
    expect(helperEntry?.relatedTests).toContain("tests/legacy-helper.test.ts");
    expect(d1.entries.some((e) => e.category === "cost_model" && e.path === "src/cost-tracker.ts")).toBe(true);

    const md = formatCritiqueDossierMarkdown(d1);
    expect(md).toContain("Deterministic Subtractive Critique Dossier");
    expect(md).toContain("File age alone NEVER qualifies something as stale");
    expect(md).toContain("poteto/pstack@abcdef123456");
  });

  test("2. evaluateSubtractivePitchContract enforces subtractive fields, fixed profiles, protected-path map, and rejects age-only claims", () => {
    // Valid subtractive pitch passes
    const valid = evaluateSubtractivePitchContract({
      change_kind: "simplify",
      target_paths: ["src/legacy-helper.ts"],
      preserved_invariants: ["active() continues returning 2"],
      rollback_path: "Revert the single commit removing unusedLegacy() in src/legacy-helper.ts.",
      verification_profile: "full",
      evidence: "src/legacy-helper.ts:1 exports unusedLegacy with zero callers.",
    });
    expect(valid.ok).toBe(true);
    expect(valid.protectedTouch.touchesProtected).toBe(false);

    // Rejects additive pitch, arbitrary shell command, missing rollback/invariants, and age-only claim
    const bad = evaluateSubtractivePitchContract({
      change_kind: "add",
      target_paths: [],
      preserved_invariants: [],
      rollback_path: "none",
      verification_profile: "rm -rf /",
      evidence: "This is an old file that is 6 months old and hasn't been touched.",
    });
    expect(bad.ok).toBe(false);
    expect(bad.reasons.some((r) => r.includes("change_kind"))).toBe(true);
    expect(bad.reasons.some((r) => r.includes("target_paths"))).toBe(true);
    expect(bad.reasons.some((r) => r.includes("preserved_invariants"))).toBe(true);
    expect(bad.reasons.some((r) => r.includes("rollback_path"))).toBe(true);
    expect(bad.reasons.some((r) => r.includes("verification_profile"))).toBe(true);
    expect(bad.reasons.some((r) => r.includes("Age-only staleness claim"))).toBe(true);

    // Protected invariant map detects every protected category
    const prot = checkProtectedInvariantTouch([
      "src/secret-scanner.ts",
      "src/inputs-hygiene.ts",
      "src/factory/scope-guard.ts",
      "src/test-integrity-check.ts",
      "src/factory/trust-ledger.ts",
      "evals/cases/routing.yaml",
    ]);
    expect(prot.touchesProtected).toBe(true);
    expect(prot.matchedCategories).toEqual([
      "constitution_and_evals",
      "pii_and_inputs_hygiene",
      "scope_wall",
      "secret_scanning",
      "test_integrity",
      "trust_and_no_undo",
    ]);
  });

  test("3. evolve scout --critique rejects age-only pitches mechanically, serializes subtractive metadata, and refuses auto-apply on protected paths", async () => {
    const dir = makeFrameworkFixture("sdd-critique-scout-", true);
    let sawDossierInAdvocate = false;

    const res = await runEvolutionScout({
      frameworkRoot: dir,
      driverId: "mock",
      skepticDriverId: "mock",
      offline: true,
      critique: true,
      applyTop: true,
      mockHandler: (brief) => {
        if (brief.role === "evolve_advocate") {
          sawDossierInAdvocate = brief.objective.includes("Deterministic Subtractive Critique Dossier");
          return {
            ok: true,
            durationMs: 5,
            summary: JSON.stringify({
              candidates: [
                {
                  title: "Simplify secret scanner regex table",
                  slug: "simplify-secret-scanner",
                  change_kind: "simplify",
                  supersedes: "IMP-002",
                  target_paths: ["src/secret-scanner.ts"],
                  expected_reduction: "-40 lines",
                  preserved_invariants: ["All secret rules still block credentials"],
                  rollback_path: "Revert commit on sdd/evolve branch cleanly.",
                  verification_profile: "full",
                  scope: "framework",
                  layer: "Harness",
                  problem: "Redundant regex patterns in src/secret-scanner.ts:10.",
                  evidence: "Verified duplicate pattern in src/secret-scanner.ts:10.",
                  sources: ["src/secret-scanner.ts"],
                  design: "Deduplicate identical regex entries.",
                  fix_level: 1,
                  files_to_touch: ["src/secret-scanner.ts"],
                  acceptance_criteria: ["All secret tests pass"],
                  test_plan: ["bun run check:all"],
                  doc_updates: [],
                  scores: { real_impact: 5, novelty_vs_codebase: 5, simplicity_fit: 5, pillar_alignment: 5, evidence_strength: 5 },
                },
                {
                  title: "Drop old file just because it is old",
                  slug: "age-only-drop",
                  change_kind: "deprecate",
                  target_paths: ["src/legacy-helper.ts"],
                  expected_reduction: "-2 lines",
                  preserved_invariants: ["none broken"],
                  rollback_path: "Revert branch commit cleanly.",
                  verification_profile: "full",
                  scope: "framework",
                  layer: "Loop",
                  problem: "Old file.",
                  evidence: "This is an old file that is 12 months old and hasn't been touched.",
                  sources: [],
                  design: "Delete it.",
                  fix_level: 1,
                  files_to_touch: ["src/legacy-helper.ts"],
                  acceptance_criteria: ["Deleted"],
                  test_plan: ["bun test"],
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
                candidate_slug: "simplify-secret-scanner",
                veto: false,
                critique: "Valid simplification",
                scores: { real_impact: 4, novelty_vs_codebase: 4, simplicity_fit: 5, pillar_alignment: 5, evidence_strength: 4 },
              },
              {
                candidate_slug: "age-only-drop",
                veto: false,
                critique: "Even if skeptic didn't veto, deterministic judge must reject age-only claim",
                scores: { real_impact: 4, novelty_vs_codebase: 4, simplicity_fit: 5, pillar_alignment: 5, evidence_strength: 4 },
              },
            ],
          }),
        };
      },
    });

    expect(sawDossierInAdvocate).toBe(true);
    // Age-only pitch was mechanically rejected!
    expect(res.rejected.some((r) => r.slug === "age-only-drop" && r.reasons.some((x) => x.includes("Age-only")))).toBe(true);
    expect(res.winners.length).toBe(1);
    expect(res.winners[0].slug).toBe("simplify-secret-scanner");

    // Spec serialized subtractive fields and protected flag
    const specText = runGit(["show", `${res.winners[0].branch}:${res.winners[0].specPath}`], dir);
    expect(specText).toContain("change_kind: simplify");
    expect(specText).toContain('supersedes: "IMP-002"');
    expect(specText).toContain("verification_profile: full");
    expect(specText).toContain("touches_protected_invariants: true");

    // Automatic `scout --critique --apply` MUST REFUSE protected safety paths!
    expect(res.draftPr?.verified).toBe(false);
    expect(res.draftPr?.error).toContain("Refused automatic scout --apply");
    expect(res.draftPr?.error).toContain("secret_scanning");
    expect(fs.existsSync(path.join(dir, ".sdd/prs/PR-1.md"))).toBe(false);
  });

  test("4. Subtractive apply runs baseline + post-change verification, blocks eval-case shrinkage, and aborts cleanly on baseline/post regression", async () => {
    const dir = makeFrameworkFixture("sdd-critique-apply-", true);
    const specRel = "improvements/proposals/IMP-001-prune-unused-helper.md";
    fs.writeFileSync(
      path.join(dir, specRel),
      `---\nid: IMP-001\nslug: prune-unused-helper\ntitle: "Prune unused legacy helper"\norigin: external-scout\nlayer: Loop\nstatus: proposed\nchange_kind: simplify\nverification_profile: evolve\ntarget_paths: ["src/legacy-helper.ts"]\ntouches_protected_invariants: false\narena_score: 22\n---\n# IMP-001\nRemove unusedLegacy from src/legacy-helper.ts.\n`,
      "utf8",
    );
    runGit(["add", specRel], dir);
    runGit(["commit", "-m", "add IMP-001"], dir);
    const mainHeadBefore = runGit(["rev-parse", "HEAD"], dir);

    const passReviewer: WorkerDriver = {
      id: "codex-cli",
      async dispatch(): Promise<WorkerResult> {
        return { ok: true, summary: "LGTM", durationMs: 5, issues: [] };
      },
    };

    // (a) Unhealthy baseline -> fails BEFORE implementer even runs!
    let implRanOnBadBaseline = false;
    const badBaseRes = await applyImprovementSpec({
      frameworkRoot: dir,
      specId: "IMP-001",
      driver: {
        id: "claude-cli",
        async dispatch(): Promise<WorkerResult> {
          implRanOnBadBaseline = true;
          return { ok: true, summary: "ok", durationMs: 5 };
        },
      },
      skepticDriver: passReviewer,
      verificationCommand: ["false"],
    });
    expect(badBaseRes.ok).toBe(false);
    expect(badBaseRes.summary).toContain("Baseline verification failed");
    expect(implRanOnBadBaseline).toBe(false);

    // (b) Eval-case count reduction is mechanically blocked by checkAntiGuardrailWeakening
    const evalShrinkRes = await applyImprovementSpec({
      frameworkRoot: dir,
      specId: "IMP-001",
      driver: {
        id: "claude-cli",
        async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
          // Shrink evals/cases/routing.yaml from 2 cases -> 1 case
          fs.writeFileSync(path.join(brief.cwd, "evals/cases/routing.yaml"), "cases:\n  - id: route-1\n    input: a\n", "utf8");
          return { ok: true, summary: "Shrank eval cases", durationMs: 5 };
        },
      },
      skepticDriver: passReviewer,
      verificationCommand: ["true"],
    });
    expect(evalShrinkRes.ok).toBe(false);
    expect(evalShrinkRes.guardrailCheck.ok).toBe(false);
    expect(evalShrinkRes.guardrailCheck.violations.some((v) => v.includes("Reduced offline eval case count"))).toBe(true);

    // (c) Valid safe deletion runs verification TWICE (baseline + post-change) and opens Draft PR without touching main!
    const counterFile = path.join(os.tmpdir(), `sdd-verify-count-${Date.now()}.txt`);
    const verifyScript = `echo run >> ${JSON.stringify(counterFile)}`;
    const cleanApply = await applyImprovementSpec({
      frameworkRoot: dir,
      specId: "IMP-001",
      driver: {
        id: "claude-cli",
        async dispatch(brief: WorkerBrief): Promise<WorkerResult> {
          fs.writeFileSync(path.join(brief.cwd, "src/legacy-helper.ts"), "export const active = () => 2;\n", "utf8");
          return { ok: true, summary: "Removed unusedLegacy cleanly", durationMs: 5 };
        },
      },
      skepticDriver: passReviewer,
      vcsProvider: "local-git",
      verificationCommand: ["bash", "-lc", verifyScript],
    });
    expect(cleanApply.ok).toBe(true);
    expect(cleanApply.pr?.status).toBe("open");
    const verifyRuns = fs.readFileSync(counterFile, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
    fs.rmSync(counterFile, { force: true });
    expect(verifyRuns).toBe(2); // Once on untouched baseline, once after subtractive edit!
    expect(runGit(["rev-parse", "HEAD"], dir)).toBe(mainHeadBefore);
    expect(countEvalCases(dir)).toBe(2);
    expect(checkAntiGuardrailWeakening(dir, "HEAD", { baselineEvalCount: 2 }).ok).toBe(true);
  });
});
