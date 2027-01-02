import fs from "node:fs";
import path from "node:path";
import { validateOdpsFile } from "../../skills/packs/open-data-product/scripts/validate-odps.ts";
import { commandHint } from "../framework.ts";
import { scanContentForSecrets } from "../secret-scanner.ts";
import type { LoadedProject } from "../types.ts";
import { type DeadExportReport, findDeadExports } from "./dead-exports.ts";
import { type CleanupSuggestion, GARDEN_PROPOSALS_DIR, proposeGardenRules, type RuleProposal, suggestCleanups } from "./garden-proposals.ts";
import { activeGardenRules, runGardenRules, SCORED_RULE_IDS, type SkippedRule } from "./garden-rules.ts";
import type { UndoCostTier } from "./reliability.ts";
import { writeConfinedFileAtomic } from "./safe-write.ts";
import { collectSourceFiles, hasSeamTestReference } from "./source-files.ts";

/**
 * `sdd factory garden`: what in a project is untidy, for nothing and without an agent. It only reads. With `--emit-plan` it
 * writes small cleanup tasks, and with `--propose-rules` drafts of rules, both for a person to look at.
 */

export interface GardenFinding {
  id: string;
  category: "unmapped_req" | "missing_seam_test" | "dead_or_missing_file" | "hygiene_slop" | "contract_drift" | "docs_drift" | "dead_export" | "garden_rule";
  severity: "high" | "medium" | "low";
  undoTier: UndoCostTier;
  target: string;
  description: string;
  suggestedTaskTitle: string;
  ruleId: string;
  /** Of the first place, from 1. */
  line?: number;
  /** Of a dead export: the names. */
  symbols?: string[];
}

export interface CodeGardenReport {
  projectId: string;
  scannedAt: string;
  /** From the checks that have always counted. Dead exports, newer rules and rules of the project are advice and leave it as it is. */
  healthScore: number;
  findings: GardenFinding[];
  /** Rules that were not looked at, or not everywhere. That is not the same as clean. */
  skippedRules: SkippedRule[];
  deadExports: Omit<DeadExportReport, "dead">;
  /** Files below src/, scripts/ and tests/ that were not read: symlinks, and what is too large. */
  unreadFiles: string[];
  emittedPlanPath?: string;
  /** Only with `proposeRules`. */
  ruleProposals?: RuleProposal[];
  cleanupSuggestions?: CleanupSuggestion[];
}

export interface CodeGardenOptions {
  emitPlan?: boolean;
  proposeRules?: boolean;
  /** `--ast-grep`. Without it, rules with an `ast_grep` pattern are skipped, and the report says so. */
  allowAstGrep?: boolean;
  /** The policy of the computer and the project wants everything in containers. Then no other program is started here. */
  contained?: boolean;
  /** For tests: where `ast-grep` is looked for. */
  astGrepSearchPath?: string;
}

/** More than the score has ever looked at, for rules of the project. */
const RULE_DIRS = ["src", "scripts", "tests", "lib", "app", "pages", "components", "server", "assets", "evals", "e2e"];
const RULE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".sql", ".go", ".rs"];
const LEGACY_RE = /^(?:src|scripts|tests)\/.*\.(?:ts|js|py|sql|go|rs)$/;

const MAX_PLAN_TASKS = 20;
const MAX_SHOWN_EXPORTS = 8;
const MAX_SHOWN_DEAD_FILES = 20;
const PLAN_PATH = ".sdd/audit/garden-tasks.yaml";

const isScored = (f: GardenFinding): boolean => f.category !== "dead_export" && f.category !== "garden_rule" && (f.category !== "hygiene_slop" || f.ruleId === "hardcoded-secret" || SCORED_RULE_IDS.has(f.ruleId));

export function runCodeGardenSweep(rootDir: string, project: LoadedProject, options: CodeGardenOptions = {}): CodeGardenReport {
  const findings: GardenFinding[] = [];
  const add = (finding: Omit<GardenFinding, "id">) => findings.push({ id: `GARDEN-${findings.length + 1}`, ...finding });

  // 1. Unmapped REQ-* IDs in spec.md
  const specReqs = [...new Set([...project.specMd.matchAll(/\b(REQ-\d+)\b/g)].map((m) => m[1]))];
  const mappedReqs = new Set((project.context.tasks ?? []).flatMap((t) => t.spec_refs ?? []));
  for (const req of specReqs) {
    if (mappedReqs.has(req)) continue;
    add({
      category: "unmapped_req", ruleId: "unmapped-req", severity: "medium", undoTier: "CLEANUP_UNDO",
      target: project.context.artifacts?.tasks_path ?? ".sdd/context.yaml",
      description: `Requirement ${req} in spec.md is not mapped to any task spec_refs.`,
      suggestedTaskTitle: `Map ${req} to a vertical-slice task & seam test`,
    });
  }

  // 2. Missing seam tests for completed tasks (polyglot: TS/JS/Python/Go/Rust)
  const unreadFiles: string[] = [];
  const ruleFiles = collectSourceFiles(rootDir, RULE_DIRS, RULE_EXTENSIONS, { onSkip: (rel, reason) => unreadFiles.push(`${rel} (${reason.replace("_", " ")})`) });
  const testFiles = ruleFiles.filter((f) => f.rel.startsWith("tests/") && LEGACY_RE.test(f.rel));
  const allTestsText = testFiles.map((f) => f.content).join("\n");
  for (const t of project.context.tasks ?? []) {
    if (t.status !== "done" || !t.seam) continue;
    const seamToken = t.seam.split("(")[0].trim();
    if (seamToken && !hasSeamTestReference(t.seam, allTestsText, testFiles, t.output_paths)) {
      add({
        category: "missing_seam_test", ruleId: "missing-seam-test", severity: "medium", undoTier: "ONE_CLICK_UNDO", target: "tests/",
        description: `Completed task ${t.id} declares public seam '${seamToken}' with no matching test reference in tests/.`,
        suggestedTaskTitle: `Add focused seam test covering ${seamToken}`,
      });
    }
    // Check declared output_paths actually exist on disk
    for (const outRel of t.output_paths ?? []) {
      if (fs.existsSync(path.join(rootDir, outRel))) continue;
      add({
        category: "dead_or_missing_file", ruleId: "missing-output-path", severity: "high", undoTier: "CLEANUP_UNDO", target: outRel,
        description: `Task ${t.id} is marked done, but declared output_path '${outRel}' does not exist on disk.`,
        suggestedTaskTitle: `Reconcile missing output artifact ${outRel}`,
      });
    }
  }

  // 3. Rules, and secrets
  const rules = activeGardenRules(rootDir);
  const byId = new Map(rules.map((rule) => [rule.id, rule]));
  const { hits, skippedRules } = runGardenRules(rootDir, rules, ruleFiles, { allowed: options.allowAstGrep === true, contained: options.contained === true, searchPath: options.astGrepSearchPath });
  for (const { rel, ...hit } of [...hits].sort((a, b) => a.rel.localeCompare(b.rel))) {
    const rule = byId.get(hit.ruleId)!;
    const isOwn = rule.source === "project" && !SCORED_RULE_IDS.has(rule.id);
    add({
      category: isOwn ? "garden_rule" : "hygiene_slop", ruleId: rule.id, severity: rule.severity, undoTier: rel.startsWith("tests/") ? "ONE_CLICK_UNDO" : "CLEANUP_UNDO", target: rel, line: hit.line,
      description: isOwn ? `${rule.message} [${rule.id}] in ${rel}:${hit.line}${hit.count > 1 ? ` and ${hit.count - 1} more` : ""}. ${rule.fix}` : `Found ${rule.message} in ${rel}:${hit.line}${hit.count > 1 ? ` and ${hit.count - 1} more` : ""}.`,
      suggestedTaskTitle: isOwn ? `Fix [${rule.id}] in ${rel}` : `Remove ${rule.message} in ${rel}`,
    });
  }
  for (const f of ruleFiles.filter(({ rel }) => LEGACY_RE.test(rel))) {
    for (const sec of scanContentForSecrets(f.rel, f.content)) {
      add({
        category: "hygiene_slop", ruleId: "hardcoded-secret", severity: "high", undoTier: "NO_UNDO", target: f.rel,
        description: `Potential secret [${sec.rule}] in ${f.rel}: ${sec.message}`,
        suggestedTaskTitle: `Remove hardcoded secret from ${f.rel}`,
      });
    }
  }

  // 4. ODPS / ODCS contract check
  const odpsPath = path.join(rootDir, "odps.yaml");
  if (fs.existsSync(odpsPath)) {
    const check = validateOdpsFile(odpsPath);
    if (!check.ok) {
      add({
        category: "contract_drift", ruleId: "contract-drift", severity: "high", undoTier: "NO_UNDO", target: "odps.yaml",
        description: `ODPS/ODCS validation error(s): ${check.errors.join("; ")}`,
        suggestedTaskTitle: `Repair ODPS / ODCS contract validation errors`,
      });
    }
  }

  // 5. Architecture docs & ADR freshness check
  const confirmedDecisions = (project.context.decisions ?? []).filter((d) => d.status === "confirmed");
  const missingAdrs = confirmedDecisions.filter((d) => !d.adr_ref || !fs.existsSync(path.join(rootDir, d.adr_ref)));
  if (missingAdrs.length > 0) {
    add({
      category: "docs_drift", ruleId: "missing-adr", severity: "low", undoTier: "ONE_CLICK_UNDO", target: ".sdd/adr/",
      description: `${missingAdrs.length} confirmed decision(s) lack a persisted ADR file (${missingAdrs.map((d) => d.id).join(", ")}).`,
      suggestedTaskTitle: commandHint(`Sync missing ADR files via \`bun run docs\``),
    });
  }
  if (!fs.existsSync(path.join(rootDir, "docs/SOLUTION-ARCHITECTURE.md"))) {
    add({
      category: "docs_drift", ruleId: "missing-architecture-doc", severity: "low", undoTier: "ONE_CLICK_UNDO", target: "docs/SOLUTION-ARCHITECTURE.md",
      description: "Solution Architecture Document (docs/SOLUTION-ARCHITECTURE.md) has not been generated yet.",
      suggestedTaskTitle: commandHint(`Generate docs/SOLUTION-ARCHITECTURE.md via \`bun run docs\``),
    });
  }

  // 6. Exports that nothing uses
  const { dead, ...deadExports } = findDeadExports(rootDir);
  for (const { rel, names } of dead) {
    const shown = names.slice(0, MAX_SHOWN_EXPORTS).join(", ") + (names.length > MAX_SHOWN_EXPORTS ? ` and ${names.length - MAX_SHOWN_EXPORTS} more` : "");
    add({
      category: "dead_export", ruleId: "dead-export", severity: "low", undoTier: "CLEANUP_UNDO", target: rel, symbols: names,
      description: `Nothing uses ${names.length} export(s) of ${rel}: ${shown}.`,
      suggestedTaskTitle: `Look at ${names.length} unused export(s) in ${rel}`,
    });
  }

  // Compute 0-100 health score
  const penalty = findings.filter(isScored).reduce((sum, f) => sum + (f.severity === "high" ? 20 : f.severity === "medium" ? 8 : 3), 0);
  const report: CodeGardenReport = {
    projectId: project.config.project.id, scannedAt: new Date().toISOString(), healthScore: Math.max(0, 100 - penalty), findings, skippedRules, deadExports, unreadFiles,
  };
  // First what an agent may not do, so that it leaves nothing half done
  if (options.proposeRules) {
    report.ruleProposals = proposeGardenRules(rootDir, project.config.project.id);
    report.cleanupSuggestions = suggestCleanups(hits);
  }
  if (options.emitPlan) report.emittedPlanPath = writeGardenPlan(rootDir, report);
  return report;
}

const URGENCY = { high: 0, medium: 1, low: 2 } as const;

const GARDEN_PLAN_MARKER = "# GENERATED BY sdd factory garden --emit-plan\n";

/** Small tasks for `--rung draft`, the most urgent first. Nothing here is done by itself. */
function writeGardenPlan(rootDir: string, { projectId, healthScore, findings, scannedAt }: CodeGardenReport): string {
  const sorted = [...findings].sort((a, b) => URGENCY[a.severity] - URGENCY[b.severity]);
  const command = commandHint("bun run factory garden");
  const plan = {
    generated_at: scannedAt,
    project_id: projectId,
    health_score: healthScore,
    note: commandHint("Isolated code-gardening micro-tasks generated by `bun run factory garden -- --emit-plan`. Run safely under `--rung draft`. A person has to approve before anything is deleted."),
    omitted: Math.max(0, sorted.length - MAX_PLAN_TASKS),
    tasks: sorted.slice(0, MAX_PLAN_TASKS).map((f) => ({
      id: f.id,
      title: f.suggestedTaskTitle,
      category: f.category,
      severity: f.severity,
      undo_tier: f.undoTier,
      target: f.target,
      description: f.description,
      rule_id: f.ruleId,
      allowed_paths: [f.target],
      done_when: `The command below no longer reports '${f.ruleId}' for ${f.target}, and the tests of the project pass.`,
      command,
      ...(f.category === "dead_export" ? { needs_approval: "A person has to confirm each name before it is deleted: it can be used from outside of this repository." } : {}),
    })),
  };
  return writeConfinedFileAtomic({
    rootDir,
    relPath: PLAN_PATH,
    content: `${GARDEN_PLAN_MARKER}${Bun.YAML.stringify(plan, null, 2)}`,
    label: "--emit-plan",
    forbidAgent: true,
    ownMarker: GARDEN_PLAN_MARKER,
  });
}

export function formatGardenReport(report: CodeGardenReport): string {
  const { findings, skippedRules, deadExports, ruleProposals, cleanupSuggestions = [], unreadFiles } = report;
  const isAdvice = findings.filter((f) => !isScored(f)).length;
  const lines: string[] = [
    `=== SDD Code Gardening Sweep (${report.projectId}) ===`,
    `Health Score : ${report.healthScore}/100 | Findings: ${findings.length}${isAdvice > 0 ? ` (${isAdvice} of them advice that the score does not count)` : ""}`,
  ];
  if (findings.length === 0 && skippedRules.length === 0 && unreadFiles.length === 0) lines.push("  Clean! Zero tech-debt, contract drift, or hygiene findings detected.");
  const dead = findings.filter((f) => f.category === "dead_export");
  for (const f of [...findings.filter((f) => f.category !== "dead_export"), ...dead.slice(0, MAX_SHOWN_DEAD_FILES)]) {
    lines.push(`  - [${f.severity.toUpperCase()} | ${f.undoTier}] ${f.id} (${f.category}): ${f.description}`);
  }
  if (dead.length > MAX_SHOWN_DEAD_FILES) lines.push(`  - and ${dead.length - MAX_SHOWN_DEAD_FILES} more file(s) with unused exports: --json has all of them`);
  for (const { ruleId, reason } of skippedRules) lines.push(`  - [RULE SKIPPED] ${ruleId}: ${reason}`);
  if (unreadFiles.length > 0) lines.push(`  - [NOT READ] ${unreadFiles.slice(0, 5).join(", ")}${unreadFiles.length > 5 ? ` and ${unreadFiles.length - 5} more` : ""}`);
  if (deadExports.exportsChecked > 0) {
    lines.push("", `Exports      : ${deadExports.exportsChecked} looked at, ${dead.reduce((sum, f) => sum + (f.symbols?.length ?? 0), 0)} unused, ${deadExports.usedOnlyInOwnFile} used only in their own file, ${deadExports.usedOnlyInTests} used only in tests`, ...deadExports.notes.map((note) => `               ${note}`));
  }
  if (report.emittedPlanPath) lines.push(`\nEmitted reviewable cleanup plan -> ${report.emittedPlanPath}`);
  if (ruleProposals) {
    lines.push("", ruleProposals.length === 0 ? "Rule proposals: no kind of finding came back in another run." : `Rule proposals in ${GARDEN_PROPOSALS_DIR}/, for a person to complete:`);
    for (const p of ruleProposals) lines.push(`  - ${p.ruleId}.yaml: ${p.findings} finding(s) in ${p.runs} runs${p.written ? "" : " (was there already, and was left as it is)"}`);
    for (const { task } of cleanupSuggestions) lines.push(`  - ${task}`);
  }
  return lines.join("\n");
}
