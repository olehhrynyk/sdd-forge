import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildCommentPolicyPromptNote,
  checkFileComments,
  hasValidNonPlaceholderHttpsUrl,
  lexSourceComments,
  runCommentPolicyCheck,
} from "../src/comment-check.ts";
import {
  buildPrSizePromptNote,
  evaluatePrSizeBudget,
  measureGitDiffBudget,
} from "../src/factory/scope-guard.ts";
import { evaluateTrustCalibration, recordTrustOutcome } from "../src/factory/trust-ledger.ts";
import { evaluateStageGate } from "../src/gatekeeper.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(args: string[], cwd: string): void {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
}

function initGitRepo(dir: string): void {
  runGit(["init", "-b", "main"], dir);
  runGit(["config", "user.email", "test@sdd-forge.local"], dir);
  runGit(["config", "user.name", "SDD Test"], dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Arena Consensus: Comment Policy, Small-PR Diff Budget & Positive-Evidence Trust Gate", () => {
  test("1. Single-pass TS/JS, Python, and SQL lexers ignore strings/regexes/templates/dollar-quotes and catch real comments", () => {
    const tsCode = [
      "#!/usr/bin/env bun",
      "// SPDX-License-Identifier: MIT",
      'const endpoint = "https://api.stripe.com/v1 // not a comment";',
      "const tpl = `hello // not a comment ${1 + 2} /* also not */`;",
      "const re = /https:\\/\\/foo\\/[a-z/]+/gi;",
      "/** Exported API doc */",
      "export function compute(a: number, b: number) {",
      "  const ratio = a / b / 2;",
      "  // workaround for flaky upstream parser",
      "  // See https://github.com/oven-sh/bun/issues/1234",
      "  // Dummy https://example.com/fake-bypass",
      "  return ratio;",
      "}",
    ].join("\n");

    const lexedTs = lexSourceComments("src/math.ts", tsCode);
    expect(lexedTs?.inconclusive).toBeUndefined();
    // Should NOT match `//` inside string, template literal, or regex literal
    expect(lexedTs?.spans.some((s) => s.raw.includes("not a comment"))).toBe(false);
    expect(lexedTs?.spans.some((s) => s.raw.includes("also not"))).toBe(false);
    expect(lexedTs?.spans.find((s) => s.kind === "doc_block")?.isExportedDocBlock).toBe(true);

    // URL validation rejects dummy placeholder hosts while accepting real HTTPS URLs
    expect(hasValidNonPlaceholderHttpsUrl("https://github.com/oven-sh/bun/issues/1234")).toBe(true);
    expect(hasValidNonPlaceholderHttpsUrl("https://example.com/fake")).toBe(false);
    expect(hasValidNonPlaceholderHttpsUrl("http://github.com/insecure")).toBe(false);
    expect(hasValidNonPlaceholderHttpsUrl("https://localhost:3000/foo")).toBe(false);

    // Under `url_only`, shebang + SPDX license + exported JSDoc + real github URL pass;
    // narrating comment AND dummy example.com comment are flagged!
    const tsCheck = checkFileComments("src/math.ts", tsCode, {
      mode: "url_only",
      severity: "error",
      scope: "file",
    });
    expect(tsCheck.findings.map((f) => f.line)).toEqual([9, 11]);
    expect(tsCheck.findings[0].message).toContain("https://");

    // Python: `#` inside raw/triple/normal strings & docstrings ignored; real `#` comment caught
    const pyCode = [
      "#!/usr/bin/env python3",
      "# -*- coding: utf-8 -*-",
      '"""Module docstring with # not a comment"""',
      'msg = "hash # inside string"',
      'raw = r"another # inside raw string"',
      "# narrating comment incrementing x",
      "x = 1  # noqa: E501",
      "# tracked at https://github.com/org/repo/issues/99",
    ].join("\n");
    const pyCheck = checkFileComments("etl/job.py", pyCode, { mode: "url_only", severity: "error", scope: "file" });
    expect(pyCheck.findings.map((f) => f.line)).toEqual([6]);

    // SQL: `--` inside single-quoted string and Postgres `$tag$...$tag$` dollar quotes ignored; real `--` caught
    const sqlCode = [
      "SELECT 'keep -- inside string', $body$ -- inside dollar quote $body$ AS txt",
      "FROM orders",
      "-- quick hack to skip nulls",
      "/* https://github.com/org/repo/issues/42 */",
      "WHERE id IS NOT NULL;",
    ].join("\n");
    const sqlCheck = checkFileComments("sql/mart.sql", sqlCode, { mode: "url_only", severity: "error", scope: "file" });
    expect(sqlCheck.findings.map((f) => f.line)).toEqual([3]);

    // `req_link` allow category validates REQ-IDs against spec
    const reqCode = "// Implements REQ-001\n// Implements REQ-999\nexport const v = 1;\n";
    const reqCheck = checkFileComments(
      "src/feature.ts",
      reqCode,
      { mode: "url_only", severity: "error", scope: "file", allow: ["url", "req_link"] },
      { validSpecReqIds: new Set(["REQ-001"]) },
    );
    expect(reqCheck.findings.map((f) => f.line)).toEqual([2]);
  });

  test("2. Diff-scoped comment policy ignores legacy comments and flags only newly added lines in Git", () => {
    const repo = makeTempDir("sdd-comment-diff-");
    initGitRepo(repo);

    const target = path.join(repo, "src/app.ts");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "// legacy comment from before policy\nexport const a = 1;\n", "utf8");
    runGit(["add", "."], repo);
    runGit(["commit", "-m", "initial"], repo);

    // Append one new narrating comment without touching line 1
    fs.writeFileSync(
      target,
      "// legacy comment from before policy\nexport const a = 1;\n// newly added workaround\nexport const b = 2;\n",
      "utf8",
    );

    const diffReport = runCommentPolicyCheck(repo, ["src/app.ts"], {
      mode: "url_only",
      severity: "error",
      scope: "diff",
    });
    expect(diffReport.errors.length).toBe(1);
    expect(diffReport.errors[0].line).toBe(3);
    expect(buildCommentPolicyPromptNote({ mode: "url_only" })).toContain("url_only");
    expect(buildCommentPolicyPromptNote({ mode: "off" })).toBe("");
  });

  test("3. Small-PR diff budget excludes lockfiles/generated bundles, tightens 0.5x on NO_UNDO/trust-demotion, and honors size_exception waivers", () => {
    const repo = makeTempDir("sdd-pr-budget-");
    initGitRepo(repo);

    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(path.join(repo, "skills/standalone/black-box-qa/scripts"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/core.ts"), "export const x = 1;\n", "utf8");
    runGit(["add", "."], repo);
    runGit(["commit", "-m", "base"], repo);

    // Add 80 lines in src/core.ts PLUS 500 lines in excluded lockfile & generated bundle
    const bigSrc = Array.from({ length: 80 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
    fs.writeFileSync(path.join(repo, "src/core.ts"), bigSrc, "utf8");
    fs.writeFileSync(path.join(repo, "bun.lock"), "lockline\n".repeat(500), "utf8");
    fs.writeFileSync(path.join(repo, "skills/standalone/black-box-qa/scripts/qa.js"), "bundle\n".repeat(500), "utf8");

    const measured = measureGitDiffBudget(repo);
    expect(measured.available).toBe(true);
    expect(measured.changedFilesCount).toBe(1);
    expect(measured.excludedFiles).toContain("bun.lock");
    expect(measured.excludedFiles).toContain("skills/standalone/black-box-qa/scripts/qa.js");
    // 80 added + 1 deleted = 81 lines (excluded 1000 lines from lock/bundle do NOT count!)
    expect(measured.changedLinesCount).toBe(81);

    // Under normal budget (max_changed_lines=100) -> PASS
    const normalEval = evaluatePrSizeBudget(measured, {
      mode: "error",
      max_changed_lines: 100,
      max_changed_files: 10,
      halve_on_no_undo: true,
    });
    expect(normalEval.ok).toBe(true);
    expect(normalEval.tightenedByRisk).toBe(false);

    // Under NO_UNDO diff -> budget halves to 50 lines -> FAILS in error mode!
    const noUndoEval = evaluatePrSizeBudget(
      measured,
      { mode: "error", max_changed_lines: 100, max_changed_files: 10, halve_on_no_undo: true },
      { undoTier: "NO_UNDO" },
    );
    expect(noUndoEval.ok).toBe(false);
    expect(noUndoEval.tightenedByRisk).toBe(true);
    expect(noUndoEval.effectiveMaxLines).toBe(50);

    // With explicit per-task size_exception waiver -> downgraded to visible warning, not blocking error!
    const waivedEval = evaluatePrSizeBudget(
      measured,
      { mode: "error", max_changed_lines: 100, max_changed_files: 10, halve_on_no_undo: true },
      { undoTier: "NO_UNDO", taskWaivers: [{ taskId: "T-01", reason: "atomic schema migration" }] },
    );
    expect(waivedEval.ok).toBe(true);
    expect(waivedEval.warnings.some((w) => w.includes("atomic schema migration"))).toBe(true);
    expect(buildPrSizePromptNote({ mode: "warn", per_task_max_lines: 120, max_changed_lines: 350 })).toContain("120");
  });

  test("4. Trust calibration positive-evidence gate holds autonomy until N distinct clean merges and discounts reverted merges", () => {
    const repo = makeTempDir("sdd-trust-pos-");

    // 0 merges recorded with min_clean_merges_for_autonomy=2 -> holds autonomy
    const r0 = evaluateTrustCalibration(repo, { min_clean_merges_for_autonomy: 2 });
    expect(r0.shouldDemote).toBe(true);
    expect(r0.cleanDistinctMerges).toBe(0);
    expect(r0.demotionReason).toContain("trust_hold");

    // Record 2 distinct merges, then revert one of them -> only 1 clean merge remains -> still held!
    recordTrustOutcome(repo, { initiative_id: "init-1", pr_id: "PR-1", outcome: "merged", undo_tier: "ONE_CLICK_UNDO" });
    recordTrustOutcome(repo, { initiative_id: "init-2", pr_id: "PR-2", outcome: "merged", undo_tier: "ONE_CLICK_UNDO" });
    recordTrustOutcome(repo, { initiative_id: "init-2", pr_id: "PR-2", outcome: "reverted", undo_tier: "ONE_CLICK_UNDO" });
    const r1 = evaluateTrustCalibration(repo, { min_clean_merges_for_autonomy: 2, max_revert_rate: 1 });
    expect(r1.cleanDistinctMerges).toBe(1);
    expect(r1.shouldDemote).toBe(true);

    // Record a 2nd clean un-reverted distinct merge -> unlocks autonomy (when revert rate is within threshold)
    recordTrustOutcome(repo, { initiative_id: "init-3", pr_id: "PR-3", outcome: "merged", undo_tier: "ONE_CLICK_UNDO" });
    const r2 = evaluateTrustCalibration(repo, { min_clean_merges_for_autonomy: 2, max_revert_rate: 0.5 });
    expect(r2.cleanDistinctMerges).toBe(2);
    expect(r2.shouldDemote).toBe(false);
  });

  test("5. Gatekeeper enforces quality_checks.comments and quality_checks.pr_size end-to-end on planner and review stages", () => {
    const repo = createTempStarterRepo("sdd-gate-comment-pr-");
    tempDirs.push(repo);
    initGitRepo(repo);

    // Configure comments (url_only + error) and pr_size (max_changed_lines=20 + error) in .sdd/config.yaml
    const cfgPath = path.join(repo, ".sdd/config.yaml");
    const origCfg = fs.readFileSync(cfgPath, "utf8");
    fs.writeFileSync(
      cfgPath,
      `${origCfg}\nquality_checks:\n  comments:\n    mode: url_only\n    severity: error\n    scope: diff\n  pr_size:\n    mode: error\n    max_changed_files: 1\n    max_changed_lines: 20\n`,
      "utf8",
    );
    runGit(["add", "."], repo);
    runGit(["commit", "-m", "init starter"], repo);

    // Add an untracked source file with a narrating comment and 30 lines
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    const srcContent = [
      "// narrating comment without URL",
      ...Array.from({ length: 30 }, (_, i) => `export const n${i} = ${i};`),
    ].join("\n") + "\n";
    fs.writeFileSync(path.join(repo, "src/big.ts"), srcContent, "utf8");

    const project = loadProject(repo);
    project.context.tasks = [
      {
        id: "T-01",
        title: "Build feature",
        slice_type: "vertical_slice",
        status: "done",
        blocked_by: [],
        output_paths: ["src/big.ts"],
      },
    ];
    project.context.issues = [];
    const auditRel = project.context.artifacts?.audit_trail_path ?? ".sdd/audit/audit-trail.tsv";
    fs.mkdirSync(path.dirname(path.join(repo, auditRel)), { recursive: true });
    fs.writeFileSync(path.join(repo, auditRel), "2026-01-01\treview\tcheck\tsdd\tPASS\tok\n", "utf8");

    const reviewGate = evaluateStageGate(project, "review");
    expect(reviewGate.ok).toBe(false);
    expect(reviewGate.failures.some((f) => f.includes("Comment policy violation"))).toBe(true);
    expect(reviewGate.failures.some((f) => f.includes("PR size budget violation"))).toBe(true);
  });
});
