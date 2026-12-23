import fs from "node:fs";
import path from "node:path";
import { validateOdpsFile } from "../skills/packs/open-data-product/scripts/validate-odps.ts";
import { analyzeAiSource, runAiCheck } from "./ai-check.ts";
import { runCommentPolicyCheck } from "./comment-check.ts";
import { analyzeEtlSource, runEtlCheck } from "./etl-check.ts";
import { classifyDiffUndoTier } from "./factory/reliability.ts";
import {
  detectWaveOutputPathCollisions,
  evaluatePrSizeBudget,
  measureGitDiffBudget,
} from "./factory/scope-guard.ts";
import { evaluateTrustCalibration } from "./factory/trust-ledger.ts";
import { contentBeforeChange } from "./fix.ts";
import { checkInputsHygiene } from "./inputs-hygiene.ts";
import { computeTaskWaves, loadProject, resolveEffectiveGates } from "./loader.ts";
import { scanContentForSecrets } from "./secret-scanner.ts";
import { checkSqlAndDataModel } from "./sql-check.ts";
import { checkTestIntegrity } from "./test-integrity-check.ts";
import type { LoadedProject, SddContext } from "./types.ts";

export type GatekeeperStage = "inputs" | "explainer" | "interviewer" | "spec" | "planner" | "code" | "review" | "etl" | "ai";

export interface StageCheckResult {
  stage: GatekeeperStage;
  ok: boolean;
  failures: string[];
  warnings: string[];
}

/** The line `sdd check --stage` prints. */
export const stageCheckVerdict = ({ stage, ok, failures }: StageCheckResult): string =>
  ok ? `PASS: Stage '${stage}' gatekeeper verified.` : `FAIL: Stage '${stage}' gatekeeper failed (${failures.length} failure(s)):`;

/** What the state file keeps of a check: also which command repeats it and what that prints. */
export function stageCheckRecord(check: StageCheckResult, options: { verifyOutputFilesOnDisk: boolean }): SddContext["checks"][string] {
  return {
    status: check.ok ? "pass" : "fail",
    ran_at: new Date().toISOString(),
    command: `sdd check --stage ${check.stage}${options.verifyOutputFilesOnDisk ? "" : " --skip-disk"}`,
    result: [stageCheckVerdict(check), ...check.failures].join(" "),
    failures: check.failures,
  };
}

const SLOP_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "leftover TODO/FIXME marker", regex: /\b(?:TODO|FIXME|XXX|HACK)\b/ },
  { label: "type-suppression escape hatch (@ts-ignore / @ts-nocheck)", regex: /@ts-(?:ignore|nocheck)/ },
  { label: "linter suppression escape hatch (eslint-disable)", regex: /eslint-disable/ },
  { label: "debug console.log leftover", regex: /console\.log\(\s*["']debug/i },
];

const RAW_SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "OpenAI-style secret key", regex: /\bsk-[A-Za-z0-9]{20,}\b/ },
  { label: "GitHub PAT", regex: /\bghp_[A-Za-z0-9]{20,}\b/ },
  { label: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
];

const RAW_EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

function extractReqIds(specMd: string): string[] {
  const ids = new Set<string>();
  for (const m of specMd.matchAll(/\b(REQ-\d+)\b/g)) {
    ids.add(m[1]);
  }
  return [...ids].sort();
}

export function evaluateStageGate(
  project: LoadedProject,
  stage: GatekeeperStage,
  options?: { verifyOutputFilesOnDisk?: boolean },
): StageCheckResult {
  const failures: string[] = [];
  const warnings: string[] = [];
  const verifyDisk = options?.verifyOutputFilesOnDisk ?? true;
  const effectiveGates = resolveEffectiveGates(project.config, project.context, project.activePacks);

  if (stage === "inputs") {
    const hygiene = checkInputsHygiene(project.rootDir, project.config.governance?.inputs_hygiene);
    for (const e of hygiene.errors) {
      failures.push(`[${e.rule}] ${e.file}${e.line ? `:${e.line}` : ""}: ${e.message}`);
    }
    for (const w of hygiene.warnings) {
      warnings.push(`[${w.rule}] ${w.file}${w.line ? `:${w.line}` : ""}: ${w.message}`);
    }
  }

  if (stage === "explainer") {
    if (verifyDisk) {
      const hygiene = checkInputsHygiene(project.rootDir, project.config.governance?.inputs_hygiene);
      for (const e of hygiene.errors) {
        failures.push(`Inputs hygiene violation [${e.rule}] ${e.file}${e.line ? `:${e.line}` : ""}: ${e.message}`);
      }
      for (const w of hygiene.warnings) {
        warnings.push(`Inputs hygiene warning [${w.rule}] ${w.file}${w.line ? `:${w.line}` : ""}: ${w.message}`);
      }
    }
    const entities = project.context.discovery?.entities ?? [];
    const seams = project.context.discovery?.seams ?? [];
    if (entities.length === 0) {
      failures.push("discovery.entities is empty; run /sdd-explainer to map entities before interviewing.");
    }
    if (seams.length === 0) {
      failures.push("discovery.seams is empty; identify at least one public testing seam.");
    }
    for (const scanRel of project.context.artifacts?.scan_results ?? []) {
      const full = path.join(project.rootDir, scanRel);
      if (fs.existsSync(full)) {
        const text = fs.readFileSync(full, "utf8");
        if (RAW_EMAIL_PATTERN.test(text)) {
          failures.push(`Raw email PII detected in scan artifact '${scanRel}'; scan artifacts must hold metadata only.`);
        }
      }
    }
  }

  if (stage === "interviewer") {
    const openQs = (project.context.discovery?.open_questions ?? []).filter((q) => q.status === "open");
    if (openQs.length > 0) {
      failures.push(`Unresolved open_questions remain: ${openQs.map((q) => q.id).join(", ")}`);
    }
    const confirmedTopics = new Set(
      (project.context.decisions ?? []).filter((d) => d.status === "confirmed").map((d) => d.topic),
    );
    for (const pack of project.activePacks) {
      for (const topic of pack.stage_hooks?.requirements?.mandatory_topics ?? []) {
        if (!confirmedTopics.has(topic)) {
          failures.push(`Missing confirmed decision for mandatory ${pack.id} pack topic '${topic}'`);
        }
      }
    }
  }

  if (stage === "spec") {
    if (!project.context.artifacts?.spec_path || !project.specMd.trim()) {
      failures.push("Canonical spec_path is missing or empty; run /sdd-spec.");
    } else {
      if (!project.specMd.includes("## Assumptions")) {
        failures.push("spec.md is missing required '## Assumptions' section.");
      }
      if (extractReqIds(project.specMd).length === 0) {
        failures.push("spec.md contains zero traceable requirement IDs (REQ-01, REQ-02, ...).");
      }
      const combinedSpecDesign = `${project.specMd}\n${project.designMd}`;
      if (!combinedSpecDesign.includes("## Public Testing Seams")) {
        failures.push("spec.md / design.md must define '## Public Testing Seams'.");
      }
      for (const pack of project.activePacks) {
        for (const section of pack.stage_hooks?.specification?.required_sections ?? []) {
          if (!project.specMd.includes(`## ${section}`)) {
            failures.push(`spec.md missing required ${pack.id} pack section '## ${section}'`);
          }
        }
      }

      // Spec size & complexity budgets (prevents "lost-in-the-middle" degradation on giant specs)
      const budget = project.config.governance.token_budget ?? {};
      const softMaxLines = budget.spec_max_lines ?? 350;
      const hardMaxLines = budget.spec_hard_max_lines ?? 800;
      const softMaxReqs = budget.spec_max_reqs ?? 25;
      const specLines = project.specMd.split(/\r?\n/).length;
      const reqCount = extractReqIds(project.specMd).length;

      if (specLines > hardMaxLines) {
        failures.push(
          `spec.md exceeds hard line budget (${specLines} > ${hardMaxLines} lines); split via Phase 0 Capability Map or hierarchical sub-specs.`,
        );
      } else if (specLines > softMaxLines) {
        warnings.push(
          `spec.md is large (${specLines} > ${softMaxLines} lines); consider splitting into hierarchical sub-specs or moving schema/SLA rules into ODCS/ODPS.`,
        );
      }
      if (reqCount > softMaxReqs) {
        warnings.push(
          `spec.md declares ${reqCount} requirements (> ${softMaxReqs} soft limit); consider decomposing via Phase 0 Capability Map or sharded initiatives.`,
        );
      }

      if (verifyDisk) {
        const odpsPath = path.join(project.rootDir, "odps.yaml");
        if (fs.existsSync(odpsPath)) {
          const odpsCheck = validateOdpsFile(odpsPath);
          if (!odpsCheck.ok) {
            failures.push(`ODPS 4.0 / ODCS v3.1 validation failed: ${odpsCheck.errors.join("; ")}`);
          }
        } else if (project.activePacks.some((p) => p.id === "open-data-product")) {
          warnings.push(
            "Active 'open-data-product' pack expects 'odps.yaml' (ODPS 4.0) + linked ODCS v3.1 contract before Stage 5 review.",
          );
        }
        const ctxFull = path.join(project.rootDir, project.contextPath);
        if (fs.existsSync(ctxFull)) {
          const ctxLines = fs.readFileSync(ctxFull, "utf8").split(/\r?\n/).length;
          const ctxMaxLines = budget.context_max_lines ?? 400;
          if (ctxLines > ctxMaxLines) {
            warnings.push(
              `${project.contextPath} is large (${ctxLines} > ${ctxMaxLines} lines); consider archiving resolved issues and older spec_versions.`,
            );
          }
        }
      }
    }
  }

  if (stage === "planner") {
    const tasks = project.context.tasks ?? [];
    if (tasks.length === 0) {
      failures.push("context.yaml#tasks is empty; run /sdd-planner.");
    } else {
      const dag = computeTaskWaves(tasks);
      if (!dag.valid) {
        failures.push(...dag.errors);
      } else {
        const waveCollisions = detectWaveOutputPathCollisions(dag.waves);
        for (const col of waveCollisions.collisions) {
          failures.push(
            `Parallel wave ${col.waveIndex} output_paths collision on '${col.path}' between sibling tasks [${col.taskIds.join(", ")}] — serialize with blocked_by or assign disjoint files.`,
          );
        }
      }
      for (const t of tasks) {
        if (!t.seam) failures.push(`Task ${t.id} missing public 'seam'`);
        if (!t.output_paths || t.output_paths.length === 0) {
          failures.push(`Task ${t.id} missing explicit 'output_paths'`);
        }
        if (!t.acceptance_criteria || t.acceptance_criteria.length === 0) {
          failures.push(`Task ${t.id} missing 'acceptance_criteria'`);
        }
        if (!t.spec_refs || t.spec_refs.length === 0) {
          failures.push(`Task ${t.id} missing 'spec_refs' traceability`);
        }
      }
      if (tasks.length > 1 && !tasks.some((t) => t.slice_type === "vertical_slice")) {
        failures.push("Horizontal-slicing violation: multi-task plan has zero 'vertical_slice' tasks.");
      }
      const specReqs = extractReqIds(project.specMd);
      const specReqSet = new Set(specReqs);
      const coveredReqs = new Set(tasks.flatMap((t) => t.spec_refs ?? []));
      for (const reqId of specReqs) {
        if (!coveredReqs.has(reqId)) {
          failures.push(`Spec requirement '${reqId}' is not mapped to any task in spec_refs.`);
        }
      }
      if (specReqs.length > 0) {
        for (const t of tasks) {
          for (const ref of t.spec_refs ?? []) {
            if (/^REQ-\d+$/.test(ref) && !specReqSet.has(ref)) {
              failures.push(`Task ${t.id} references unknown spec_ref '${ref}' not found in spec.md.`);
            }
          }
        }
      }
      const prSizeCfg = project.config.quality_checks?.pr_size;
      if (prSizeCfg && prSizeCfg.mode !== "off") {
        const distinctPlannedOutputs = new Set(tasks.flatMap((t) => t.output_paths ?? []).filter(Boolean));
        const maxFiles = Math.max(1, prSizeCfg.max_changed_files ?? 20);
        if (distinctPlannedOutputs.size > maxFiles) {
          warnings.push(
            `Planned initiative declares ${distinctPlannedOutputs.size} distinct output_paths (pr_size.max_changed_files=${maxFiles}); consider splitting into smaller vertical-slice initiatives.`,
          );
        }
      }
    }
  }

  if (stage === "code") {
    for (const gateId of ["gate_3_spec", "gate_4_plan"]) {
      const eff = effectiveGates[gateId];
      const state = project.context.gates[gateId]?.status ?? "pending";
      if (eff?.mode === "human" && state !== "approved") {
        failures.push(`Cannot complete Stage 4 implementation while human gate '${gateId}' is '${state}' (must be 'approved').`);
      }
    }
    const doneTasks = (project.context.tasks ?? []).filter((t) => t.status === "done");
    if (verifyDisk) {
      for (const t of doneTasks) {
        for (const outRel of t.output_paths ?? []) {
          const full = path.join(project.rootDir, outRel);
          if (!fs.existsSync(full)) {
            failures.push(`Task ${t.id} marked 'done' but declared output_path '${outRel}' does not exist on disk.`);
          }
        }
      }
    }
  }

  if (stage === "review") {
    const blockingIssues = (project.context.issues ?? []).filter(
      (i) => i.severity === "blocking" && i.status === "open",
    );
    if (blockingIssues.length > 0) {
      failures.push(`${blockingIssues.length} unresolved blocking issue(s) remain in context.yaml#issues.`);
    }

    const auditRel = project.context.artifacts?.audit_trail_path;
    if (auditRel && verifyDisk) {
      const auditFull = path.join(project.rootDir, auditRel);
      if (!fs.existsSync(auditFull)) {
        warnings.push(`Audit trail '${auditRel}' not yet generated.`);
      } else {
        const auditText = fs.readFileSync(auditFull, "utf8");
        if (!auditText.includes("\tPASS\t")) {
          failures.push(`Audit trail '${auditRel}' contains zero verified PASS evidence entries.`);
        }
      }
    }

    // Deterministic anti-slop, secret, & SQL/Data-Model static scan on declared output_paths on disk
    if (verifyDisk) {
      const staticRes = evaluateStaticReviewArtifacts(project);
      failures.push(...staticRes.failures);
      warnings.push(...staticRes.warnings);
    }
  }

  if (stage === "etl") {
    const etlRes = runEtlCheck(project.rootDir, { config: project.config.quality_checks?.etl });
    for (const e of etlRes.errors) {
      failures.push(`[${e.engine}/${e.rule}] ${e.file}${e.line ? `:${e.line}` : ""}: ${e.message}`);
    }
    for (const w of etlRes.warnings) {
      warnings.push(`[${w.engine}/${w.rule}] ${w.file}${w.line ? `:${w.line}` : ""}: ${w.message}`);
    }
  }

  if (stage === "ai") {
    const aiRes = runAiCheck(project.rootDir, { config: project.config.quality_checks?.ai });
    for (const e of aiRes.errors) {
      failures.push(`[${e.engine}/${e.rule}] ${e.file}${e.line ? `:${e.line}` : ""}: ${e.message}`);
    }
    for (const w of aiRes.warnings) {
      warnings.push(`[${w.engine}/${w.rule}] ${w.file}${w.line ? `:${w.line}` : ""}: ${w.message}`);
    }
  }

  return {
    stage,
    ok: failures.length === 0,
    failures,
    warnings,
  };
}

/** Findings minus those already present before, ignoring that lines moved. */
function withoutKnown(findings: string[], known: string[]): string[] {
  const key = (finding: string) => finding.replace(/:\d+/g, "");
  const left = known.map(key);
  return findings.filter((finding) => {
    const at = left.indexOf(key(finding));
    if (at === -1) return true;
    left.splice(at, 1);
    return false;
  });
}

/**
 * Pure deterministic static review artifact checks (anti-slop, secrets, SQL/ETL/AI checks,
 * test integrity, comment policy, PR diff-size budget, ODPS/ODCS validation).
 * Used both as a $0.00 pre-review gate before Stage 5 LLM reviewers and inside `evaluateStageGate(..., "review")`.
 */
export function evaluateStaticReviewArtifacts(
  project: LoadedProject,
): { failures: string[]; warnings: string[] } {
  const failures: string[] = [];
  const warnings: string[] = [];
  const hasDataPack = project.activePacks.some(
    (p) => p.id === "data-engineering" || p.id === "open-data-product",
  );
  const piiCandidates = (project.context.discovery?.entities ?? []).flatMap((e) =>
    Array.isArray(e.pii_candidates) ? e.pii_candidates.map(String) : [],
  );
  const inspectFile = (outRel: string, content: string): { failures: string[]; warnings: string[] } => {
    const failures: string[] = [];
    const warnings: string[] = [];
    for (const pat of SLOP_PATTERNS) {
      // One finding per place, so that a small fix is blamed for a new TODO but not for an old one
      for (const _ of content.matchAll(new RegExp(pat.regex.source, `${pat.regex.flags.replace("g", "")}g`))) {
        failures.push(`Anti-slop violation in '${outRel}': ${pat.label}`);
      }
    }
    for (const sec of scanContentForSecrets(outRel, content)) {
      failures.push(`Secret leak violation in '${outRel}' [${sec.rule}]: ${sec.message}`);
    }
    if (hasDataPack) {
      const sqlRes = checkSqlAndDataModel(outRel, content, { piiCandidates });
      for (const f of sqlRes.findings) {
        if (f.severity === "error") {
          failures.push(`SQL/Data-Model violation in '${outRel}' [${f.rule}]: ${f.message}`);
        } else {
          warnings.push(`SQL/Data-Model warning in '${outRel}' [${f.rule}]: ${f.message}`);
        }
      }
    }
    const etlCfg = project.config.quality_checks?.etl;
    const etlEnabled = etlCfg?.enabled ?? hasDataPack;
    if (etlEnabled) {
      const etlRes = analyzeEtlSource(content, outRel, etlCfg);
      for (const e of etlRes.errors) {
        failures.push(`ETL violation in '${outRel}' [${e.rule}]: ${e.message}`);
      }
      for (const w of etlRes.warnings) {
        warnings.push(`ETL warning in '${outRel}' [${w.rule}]: ${w.message}`);
      }
    }
    const aiCfg = project.config.quality_checks?.ai;
    const hasAiPack = project.activePacks.some((p) => p.id === "ai-data-product");
    const aiEnabled = aiCfg?.enabled ?? hasAiPack;
    if (aiEnabled) {
      const aiRes = analyzeAiSource(content, outRel, aiCfg);
      for (const e of aiRes.errors) {
        failures.push(`AI Data Product violation in '${outRel}' [${e.rule}]: ${e.message}`);
      }
      for (const w of aiRes.warnings) {
        warnings.push(`AI Data Product warning in '${outRel}' [${w.rule}]: ${w.message}`);
      }
    }
    const testIntCfg = project.config.quality_checks?.test_integrity;
    if (testIntCfg?.enabled !== false) {
      const testRes = checkTestIntegrity(outRel, content, testIntCfg);
      for (const e of testRes.errors) {
        failures.push(`Test integrity violation in '${outRel}:${e.line}' [${e.rule}]: ${e.message}`);
      }
      for (const w of testRes.warnings) {
        warnings.push(`Test integrity warning in '${outRel}:${w.line}' [${w.rule}]: ${w.message}`);
      }
    }
    return { failures, warnings };
  };
  const checkedPaths = new Set<string>();
  for (const t of project.context.tasks ?? []) {
    for (const outRel of t.output_paths ?? []) {
      if (checkedPaths.has(outRel)) continue;
      checkedPaths.add(outRel);
      const full = path.join(project.rootDir, outRel);
      if (!fs.existsSync(full)) continue;
      const found = inspectFile(outRel, fs.readFileSync(full, "utf8"));
      // A change answers for what it added, not for what was already in the file
      const before = contentBeforeChange(project.rootDir, project.context, outRel);
      const known = before === null ? { failures: [], warnings: [] } : inspectFile(outRel, before);
      failures.push(...new Set(withoutKnown(found.failures, known.failures)));
      warnings.push(...new Set(known.failures.filter((f) => f.startsWith("Secret leak")).map((f) => `${f} (already there before this change)`)));
      warnings.push(...withoutKnown(found.warnings, known.warnings));
    }
  }

  // Configurable diff-scoped code comment policy (`quality_checks.comments` — default off)
  const commentCfg = project.config.quality_checks?.comments;
  if (commentCfg && commentCfg.mode && commentCfg.mode !== "off") {
    const validSpecReqIds = new Set(extractReqIds(project.specMd));
    const commentReport = runCommentPolicyCheck(project.rootDir, [...checkedPaths], commentCfg, {
      baseRef: project.context.pull_request?.base_branch,
      validSpecReqIds,
    });
    for (const e of commentReport.errors) {
      failures.push(`Comment policy violation in '${e.file}:${e.line}' [${e.rule}]: ${e.message}`);
    }
    for (const w of commentReport.warnings) {
      warnings.push(`Comment policy warning in '${w.file}:${w.line}' [${w.rule}]: ${w.message}`);
    }
  }

  // Configurable small-PR diff-size budget (`quality_checks.pr_size` — warn/error, halves on NO_UNDO or trust demotion)
  const prSizeCfg = project.config.quality_checks?.pr_size;
  if (prSizeCfg && prSizeCfg.mode !== "off") {
    const baseRef = project.context.pull_request?.base_branch;
    const diffMeasurement = measureGitDiffBudget(project.rootDir, {
      baseRef,
      exclude: prSizeCfg.exclude,
    });
    const undoTier = diffMeasurement.available
      ? classifyDiffUndoTier(diffMeasurement.files.map((f) => f.path)).tier
      : undefined;
    const trustDemoted = evaluateTrustCalibration(
      project.rootDir,
      project.config.factory?.trust_calibration,
    ).shouldDemote;
    const taskWaivers = (project.context.tasks ?? [])
      .filter((t) => typeof t.size_exception === "string" && t.size_exception.trim().length > 0)
      .map((t) => ({ taskId: t.id, reason: t.size_exception!.trim() }));
    const prSizeEval = evaluatePrSizeBudget(diffMeasurement, prSizeCfg, {
      undoTier,
      trustDemoted,
      taskWaivers,
    });
    for (const e of prSizeEval.errors) failures.push(`PR size budget violation: ${e}`);
    for (const w of prSizeEval.warnings) warnings.push(`PR size budget warning: ${w}`);
  }
  if (project.activePacks.some((p) => p.id === "open-data-product") || fs.existsSync(path.join(project.rootDir, "odps.yaml"))) {
    const odpsPath = path.join(project.rootDir, "odps.yaml");
    if (!fs.existsSync(odpsPath)) {
      failures.push("Active 'open-data-product' pack requires 'odps.yaml' (ODPS 4.0) + linked ODCS v3.1 contract before Gate 5 review.");
    } else {
      const odpsCheck = validateOdpsFile(odpsPath);
      if (!odpsCheck.ok) {
        failures.push(`ODPS 4.0 / ODCS v3.1 validation failed: ${odpsCheck.errors.join("; ")}`);
      }
    }
  }

  return { failures, warnings };
}

export function checkStage(
  rootDir: string,
  stage: GatekeeperStage,
  options?: { verifyOutputFilesOnDisk?: boolean; initiativeId?: string },
): StageCheckResult {
  const project = loadProject(rootDir, { initiativeId: options?.initiativeId });
  return evaluateStageGate(project, stage, options);
}
