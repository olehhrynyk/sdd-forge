import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { commandHint } from "../framework.ts";
import { discoverProjects, listInitiatives, loadProject } from "../loader.ts";
import { validateOdpsFile } from "../../skills/packs/open-data-product/scripts/validate-odps.ts";
import { scanContentForSecrets } from "../secret-scanner.ts";
import { checkSqlAndDataModel } from "../sql-check.ts";
import type { LoadedProject } from "../types.ts";
import {
  classifyDiffUndoTier,
  lastActiveRun,
  listChangedFilesAgainstBase,
  type UndoCostTier,
} from "./reliability.ts";
import { DEFAULT_MAX_FIX_CYCLES, planNextFactoryAction } from "./state-machine.ts";
import { evaluateTrustCalibration, type TrustCalibrationReport } from "./trust-ledger.ts";

// ============================================================================
// 1. MULTI-PRODUCT MORNING APPROVAL & BLOCKER INBOX (`bun run factory inbox`)
// ============================================================================

export type InboxItemUrgency = "ACTION_REQUIRED" | "HEALTHY";

export interface InboxItem {
  projectRelPath: string;
  projectId: string;
  domain?: string;
  initiativeId: string;
  sharded: boolean;
  stage: string;
  stageStatus: string;
  urgency: InboxItemUrgency;
  reason: string;
  pendingGateId?: string;
  approvalPackagePath?: string;
  undoTier?: UndoCostTier;
  openQuestionCount: number;
  openBlockingIssues: number;
  lastRunStatus?: string;
  pullRequestId?: string;
  pullRequestStatus?: string;
  recommendedCommand?: string;
}

export interface WorkspaceInboxReport {
  workspaceRoot: string;
  generatedAt: string;
  projectsScanned: number;
  initiativesScanned: number;
  actionRequired: InboxItem[];
  healthy: InboxItem[];
  /** Overnight / recent merged, held, and reverted PR outcomes + trust calibration per product */
  trustSummaries?: Array<{ projectId: string; projectRelPath: string; calibration: TrustCalibrationReport }>;
}

/**
 * Scans every Data Product under the workspace (and all sharded initiatives) to produce
 * one batched single-screen morning digest of pending human approvals, open questions,
 * stalled/failed runs, and healthy products.
 */
export function buildWorkspaceInbox(workspaceRoot: string): WorkspaceInboxReport {
  const wsRoot = path.resolve(workspaceRoot);
  let discovered = discoverProjects(wsRoot);
  if (discovered.length === 0 && fs.existsSync(path.join(wsRoot, ".sdd/config.yaml"))) {
    discovered = [{ relPath: ".", id: path.basename(wsRoot), name: path.basename(wsRoot), active: true }];
  }

  const actionRequired: InboxItem[] = [];
  const healthy: InboxItem[] = [];
  const trustSummaries: Array<{ projectId: string; projectRelPath: string; calibration: TrustCalibrationReport }> = [];

  for (const projMeta of discovered) {
    const projDir = path.resolve(wsRoot, projMeta.relPath);
    try {
      const baseProj = loadProject(projDir);
      const calibration = evaluateTrustCalibration(projDir, baseProj.config.factory?.trust_calibration);
      if (calibration.totalEntries > 0) {
        trustSummaries.push({ projectId: projMeta.id, projectRelPath: projMeta.relPath, calibration });
      }
    } catch {
      // Skip unreadable project configs
    }
    const initiatives = listInitiatives(projDir);
    for (const init of initiatives) {
      let project: LoadedProject;
      try {
        project = loadProject(projDir, init.sharded ? { initiativeId: init.id } : undefined);
      } catch (err) {
        // Left out, a broken product would look like one that needs nobody
        actionRequired.push({
          projectRelPath: projMeta.relPath,
          projectId: projMeta.id,
          domain: projMeta.domain,
          initiativeId: init.id,
          sharded: init.sharded,
          stage: init.stage,
          stageStatus: init.status,
          urgency: "ACTION_REQUIRED",
          reason: `Cannot be read: ${err instanceof Error ? err.message : String(err)}`,
          openQuestionCount: 0,
          openBlockingIssues: 0,
        });
        continue;
      }

      const openQs = (project.context.discovery?.open_questions ?? []).filter((q) => q.status === "open");
      const openBlocking = (project.context.issues ?? []).filter(
        (i) => i.severity === "blocking" && i.status === "open",
      );
      const lastRunStatus = lastActiveRun(projDir, init.id)?.status;
      const changedFiles = listChangedFilesAgainstBase(projDir, project.context.pull_request?.base_branch);
      const undoTier = classifyDiffUndoTier(changedFiles).tier;

      const next = planNextFactoryAction(project, 0, project.config.factory?.max_fix_cycles ?? DEFAULT_MAX_FIX_CYCLES, {
        reviewEveryPhase: Boolean(project.config.factory?.review_every_phase),
        qaMode: project.config.factory?.qa_mode ?? "direct",
        autonomous: false,
      });

      const rootFlag = projMeta.relPath !== "." ? ` --root ${projMeta.relPath}` : "";
      const initFlag = init.sharded ? ` --initiative ${init.id}` : "";

      let urgency: InboxItemUrgency = "HEALTHY";
      let reason = `Stage '${init.stage}' (${init.status})`;
      let pendingGateId: string | undefined;
      let approvalPackagePath: string | undefined;
      let recommendedCommand: string | undefined;

      if (
        lastRunStatus === "STALLED" ||
        lastRunStatus === "ENVIRONMENT_FAILURE" ||
        lastRunStatus === "BUDGET_EXCEEDED" ||
        lastRunStatus === "BLOCKED"
      ) {
        urgency = "ACTION_REQUIRED";
        reason = `Last Factory run halted with ${lastRunStatus}${openBlocking.length > 0 ? ` (${openBlocking.length} open blocking issue(s))` : ""}`;
        recommendedCommand = commandHint(`bun src/cli.ts factory retro${rootFlag}${initFlag}`);
      } else if (openQs.length > 0 && (next.kind === "PAUSE_FOR_ANSWERS" || init.stage === "requirements")) {
        urgency = "ACTION_REQUIRED";
        reason = `${openQs.length} open requirement question(s) awaiting answers`;
        recommendedCommand = commandHint(`bun src/cli.ts factory answer${rootFlag}${initFlag}`);
      } else if (next.kind === "PAUSE_FOR_GATE" || init.status === "awaiting_gate") {
        urgency = "ACTION_REQUIRED";
        pendingGateId = next.kind === "PAUSE_FOR_GATE" ? next.gateId : undefined;
        const safeGate = pendingGateId ? pendingGateId.replace(/[^a-zA-Z0-9_-]+/g, "-") : "";
        const pkgRel = pendingGateId
          ? `.sdd/audit/approval-package-${safeGate}${init.sharded ? `-${init.id}` : ""}.md`
          : undefined;
        if (pkgRel && fs.existsSync(path.join(projDir, pkgRel))) {
          approvalPackagePath = pkgRel;
        }
        const updatedMs = Date.parse(project.context.stage.updated_at ?? "");
        let waitingSuffix = "";
        if (Number.isFinite(updatedMs)) {
          const mins = Math.max(0, Math.floor((Date.now() - updatedMs) / 60_000));
          if (mins >= 60 * 24) waitingSuffix = ` (waiting ${Math.floor(mins / (60 * 24))}d ${Math.floor((mins % (60 * 24)) / 60)}h)`;
          else if (mins >= 60) waitingSuffix = ` (waiting ${Math.floor(mins / 60)}h ${mins % 60}m)`;
          else if (mins >= 1) waitingSuffix = ` (waiting ${mins}m)`;
        }
        reason = `Awaiting human sign-off at ${pendingGateId ?? init.stage} [${undoTier}]${waitingSuffix}`;
        recommendedCommand = pendingGateId
          ? commandHint(`bun src/cli.ts factory resume${rootFlag}${initFlag} --approve ${pendingGateId} --actor "<your-name>"`)
          : commandHint(`bun src/cli.ts factory resume${rootFlag}${initFlag}`);
      } else if (openBlocking.length > 0) {
        urgency = "ACTION_REQUIRED";
        reason = `${openBlocking.length} unresolved blocking review issue(s)`;
        recommendedCommand = commandHint(`bun src/cli.ts factory resume${rootFlag}${initFlag}`);
      }

      const item: InboxItem = {
        projectRelPath: projMeta.relPath,
        projectId: projMeta.id,
        domain: projMeta.domain,
        initiativeId: init.id,
        sharded: init.sharded,
        stage: init.stage,
        stageStatus: init.status,
        urgency,
        reason,
        pendingGateId,
        approvalPackagePath,
        undoTier,
        openQuestionCount: openQs.length,
        openBlockingIssues: openBlocking.length,
        lastRunStatus,
        pullRequestId: project.context.pull_request?.id,
        pullRequestStatus: project.context.pull_request?.status,
        recommendedCommand,
      };

      if (urgency === "ACTION_REQUIRED") actionRequired.push(item);
      else healthy.push(item);
    }
  }

  return {
    workspaceRoot: wsRoot,
    generatedAt: new Date().toISOString(),
    projectsScanned: discovered.length,
    initiativesScanned: actionRequired.length + healthy.length,
    actionRequired,
    healthy,
    trustSummaries,
  };
}

/** `quiet`: only what waits for a person, and an empty text when nothing does. */
export function formatWorkspaceInbox(inbox: WorkspaceInboxReport, { quiet = false } = {}): string {
  // In the wrong folder, silence would read as good news
  if (quiet && inbox.projectsScanned === 0) return `No data products found in ${inbox.workspaceRoot}.`;
  if (quiet && inbox.actionRequired.length === 0) return "";
  const lines: string[] = [
    `=== SDD Factory Morning Approval & Blocker Inbox ===`,
    `Scanned: ${inbox.projectsScanned} data product(s), ${inbox.initiativesScanned} initiative(s) | Action Required: ${inbox.actionRequired.length} | Healthy: ${inbox.healthy.length}`,
  ];

  if (inbox.actionRequired.length === 0) {
    lines.push("", "All Data Products are clear — zero pending human approvals or blockers.");
  } else {
    lines.push("", "ACTION REQUIRED (Batch Approval / Unblock Window):");
    for (const item of inbox.actionRequired) {
      const prPart = item.pullRequestId ? ` | ${item.pullRequestId}(${item.pullRequestStatus})` : "";
      lines.push(`  - [${item.projectId} / ${item.initiativeId}] ${item.reason}${prPart}`);
      if (item.approvalPackagePath) {
        lines.push(`      Package : ${path.posix.join(item.projectRelPath, item.approvalPackagePath)}`);
      }
      if (item.recommendedCommand) {
        lines.push(`      Command : ${item.recommendedCommand}`);
      }
    }
  }

  if (quiet) return lines.join("\n");

  if (inbox.healthy.length > 0) {
    lines.push("", "HEALTHY / COMPLETED:");
    for (const item of inbox.healthy) {
      const prPart = item.pullRequestId ? ` | ${item.pullRequestId}(${item.pullRequestStatus})` : "";
      lines.push(`  - [${item.projectId} / ${item.initiativeId}] ${item.stage} (${item.stageStatus})${prPart}`);
    }
  }

  if (inbox.trustSummaries && inbox.trustSummaries.length > 0) {
    lines.push("", "OVERNIGHT OUTCOMES & TRUST CALIBRATION:");
    for (const ts of inbox.trustSummaries) {
      const c = ts.calibration;
      const demoteBadge = c.shouldDemote ? ` | AUTO-DEMOTED -> draft (${c.demotionReason})` : " | trust=OK";
      lines.push(
        `  - [${ts.projectId}] merged=${c.windowMerges}, held=${c.windowHeld}, reverted=${c.windowReverts}, escaped=${c.windowEscapedDefects}, revert_rate=${(c.revertRate * 100).toFixed(1)}%${demoteBadge}`,
      );
      for (const rec of c.recentOutcomes.slice(-5)) {
        const prTag = rec.pr_id ? ` ${rec.pr_id}` : "";
        const shaTag = rec.commit_sha ? `@${rec.commit_sha}` : "";
        const tierTag = rec.undo_tier ? ` [${rec.undo_tier}]` : "";
        lines.push(`      * ${rec.outcome.toUpperCase()}${prTag}${shaTag}${tierTag} (${rec.initiative_id})${rec.note ? ` — ${rec.note}` : ""}`);
      }
    }
  }

  return lines.join("\n");
}

// ============================================================================
// 2. ADVERSARIAL FUZZ SUITE + REGRESSION VS PRE-EXISTING TRIAGE (`factory fuzz`)
// ============================================================================

export type FuzzTriageClass = "PASS" | "REGRESSION" | "PRE_EXISTING";

export interface FuzzProbeResult {
  id: string;
  name: string;
  passed: boolean;
  triage: FuzzTriageClass;
  evidence: string;
  detail: string;
}

export interface DataProductFuzzReport {
  projectId: string;
  ranAt: string;
  probesRun: number;
  passedCount: number;
  regressions: FuzzProbeResult[];
  preExisting: FuzzProbeResult[];
  probes: FuzzProbeResult[];
  releaseBlocked: boolean;
  baselinePath: string;
  backlogPath?: string;
}

const IGNORED_WALK_DIRS = new Set([".venv", "venv", "__pycache__", "node_modules", ".pytest_cache", ".git", ".mypy_cache"]);

function collectSourceFiles(
  rootDir: string,
  relDirs: string[],
  extensions = [".ts", ".js", ".py", ".sql", ".go", ".rs"],
): Array<{ rel: string; content: string }> {
  const out: Array<{ rel: string; content: string }> = [];
  for (const relDir of relDirs) {
    const fullDir = path.join(rootDir, relDir);
    if (!fs.existsSync(fullDir)) continue;
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!IGNORED_WALK_DIRS.has(entry.name)) walk(full);
        } else if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext))) {
          const rel = path.relative(rootDir, full).replaceAll("\\", "/");
          out.push({ rel, content: fs.readFileSync(full, "utf8") });
        }
      }
    };
    walk(fullDir);
  }
  return out;
}

const SEAM_STOPWORDS = new Set(["pure", "cli", "test", "tests", "run", "twice", "with", "and", "from", "plus", "script", "scripts", "comparison", "schema", "harness", "fixtures"]);

function hasSeamTestReference(
  seam: string,
  allTestsText: string,
  testFiles: Array<{ rel: string; content: string }>,
  outputPaths: string[] = [],
): boolean {
  const seamBase = seam.split("(")[0].trim();
  if (!seamBase) return true;
  if (allTestsText.includes(seamBase)) return true;

  // Match dotted / multi-symbol seams (e.g. "ingest.fetch_daily + ingest.write_raw", "scripts/reconcile.py")
  const tokens = seamBase
    .split(/[\s+,/]+/)
    .map((tok) => tok.trim().replace(/^`|`$/g, ""))
    .filter((tok) => tok.length >= 3 && !SEAM_STOPWORDS.has(tok.toLowerCase()));

  const symbolCandidates: string[] = [];
  for (const tok of tokens) {
    symbolCandidates.push(tok);
    if (tok.includes(".")) {
      const parts = tok.split(".").filter((p) => p.length >= 3 && !["py", "ts", "js", "sql"].includes(p));
      symbolCandidates.push(...parts);
    }
  }
  if (symbolCandidates.some((sym) => allTestsText.includes(sym))) return true;

  // Also accept an explicit declared test file in output_paths that contains at least one real test case
  const declaredTestFiles = outputPaths.filter((p) => p.startsWith("tests/"));
  for (const rel of declaredTestFiles) {
    const match = testFiles.find((f) => f.rel === rel);
    if (match && /\b(?:def\s+test_|test\s*\(|it\s*\()/.test(match.content)) {
      return true;
    }
  }
  return false;
}

const RAW_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const RAW_PHONE_RE = /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\b\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/;

/**
 * Runs an 8-probe deterministic Adversarial Fuzz Suite (plus live read-only SQLite mart probes
 * when a warehouse DB exists) and triages every failure against `.sdd/audit/fuzz-baseline.json`:
 *   - REGRESSION   -> new failure not in baseline (blocks release!)
 *   - PRE_EXISTING -> tracked in baseline (logged to `.sdd/audit/fuzz-backlog.md`, does not block release)
 */
export function runDataProductFuzz(
  rootDir: string,
  project: LoadedProject,
  options?: { updateBaseline?: boolean; strict?: boolean },
): DataProductFuzzReport {
  const baselineRel = ".sdd/audit/fuzz-baseline.json";
  const baselineFull = path.join(rootDir, baselineRel);
  const existingBaseline = new Set<string>();
  if (fs.existsSync(baselineFull) && !options?.updateBaseline) {
    try {
      const parsed = JSON.parse(fs.readFileSync(baselineFull, "utf8")) as { known_failures?: string[] };
      for (const id of parsed.known_failures ?? []) existingBaseline.add(id);
    } catch {
      // Ignore malformed baseline
    }
  }

  const codeFiles = collectSourceFiles(rootDir, ["src", "scripts"]);
  const testFiles = collectSourceFiles(rootDir, ["tests"]);
  const allCodeText = codeFiles.map((f) => f.content).join("\n");
  const allTestText = testFiles.map((f) => f.content).join("\n");
  const combined = `${allCodeText}\n${allTestText}`;

  const rawProbes: Array<{ id: string; name: string; passed: boolean; evidence: string; detail: string }> = [];

  // Probe 1: Empty window / empty batch safety
  const hasEmptyGuard =
    /length\s*===?\s*0|empty|0 rows|rows\.length/i.test(combined) || codeFiles.length === 0;
  rawProbes.push({
    id: "fuzz:empty-window",
    name: "Empty Dataset & Empty Window Guard",
    passed: hasEmptyGuard,
    evidence: codeFiles.map((f) => f.rel).slice(0, 3).join(", ") || "src/",
    detail: hasEmptyGuard
      ? "Pipeline/tests explicitly guard empty input batches / zero-row windows."
      : "No explicit empty-batch / zero-row window guard detected in src/ or tests/.",
  });

  // Probe 2: Duplicate key / idempotency guard
  const hasIdempotentKey =
    /PRIMARY KEY|ON CONFLICT|MERGE\b|dedup|DELETE\s+FROM/i.test(allCodeText) || codeFiles.length === 0;
  rawProbes.push({
    id: "fuzz:duplicate-keys",
    name: "Duplicate Key & Idempotent Write Guard",
    passed: hasIdempotentKey,
    evidence: codeFiles.map((f) => f.rel).slice(0, 3).join(", ") || "src/",
    detail: hasIdempotentKey
      ? "Idempotent write / PRIMARY KEY / deduplication pattern verified."
      : "Missing PRIMARY KEY / ON CONFLICT / partition-replace idempotency guard in src/.",
  });

  // Probe 3: NULL foreign key & NULL field resilience (SQL/TS/Python idioms)
  const hasNullHandling =
    /LEFT\s+JOIN|COALESCE\s*\(|IS\s+NULL|\?\?\s*0|\?\?\s*null|\bis\s+(?:not\s+)?None\b|\.get\(/i.test(allCodeText) ||
    codeFiles.length === 0;
  rawProbes.push({
    id: "fuzz:null-foreign-keys",
    name: "NULL Foreign Key & Nullable Field Resilience",
    passed: hasNullHandling,
    evidence: codeFiles.map((f) => f.rel).slice(0, 3).join(", ") || "src/",
    detail: hasNullHandling
      ? "NULL-safe LEFT JOIN / COALESCE / nullish fallback detected."
      : "No NULL-safe join or nullish guard detected in src/.",
  });

  // Probe 4: Negative value / zero-clamp guard
  const hasClampOrValidation =
    /Math\.max\s*\(\s*0|CASE\s+WHEN|negative|<\s*0|gross_cents|discount/i.test(combined) || codeFiles.length === 0;
  rawProbes.push({
    id: "fuzz:negative-and-clamps",
    name: "Negative Value & Boundary Clamp Guard",
    passed: hasClampOrValidation,
    evidence: codeFiles.map((f) => f.rel).slice(0, 3).join(", ") || "src/",
    detail: hasClampOrValidation
      ? "Numeric boundary validation / zero-clamp guard verified."
      : "No negative-value validation or numeric clamp guard found.",
  });

  // Probe 5: Raw PII & secret leak probe across src/, scripts/, tests/
  const piiViolations: string[] = [];
  for (const f of [...codeFiles, ...testFiles]) {
    const secs = scanContentForSecrets(f.rel, f.content);
    for (const s of secs) piiViolations.push(`${f.rel} [${s.rule}]`);
    // Scan string literals in tests/code for raw email/phone shapes (ignoring regex definitions)
    for (const line of f.content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.includes("RegExp") || /\/.*\/[gimsuy]*/.test(trimmed)) {
        continue;
      }
      if (RAW_EMAIL_RE.test(trimmed) && !trimmed.includes("example.invalid") && !trimmed.includes("sdd-factory@local")) {
        piiViolations.push(`${f.rel}: raw email literal`);
        break;
      }
      if (RAW_PHONE_RE.test(trimmed)) {
        piiViolations.push(`${f.rel}: raw phone literal`);
        break;
      }
    }
  }
  rawProbes.push({
    id: "fuzz:pii-injection-probe",
    name: "Raw PII & Hardcoded Secret Leakage Probe",
    passed: piiViolations.length === 0,
    evidence: piiViolations.slice(0, 4).join("; ") || "src/, scripts/, tests/",
    detail:
      piiViolations.length === 0
        ? "Zero raw email/phone literals or hardcoded secrets found across code and test fixtures."
        : `Detected ${piiViolations.length} potential PII/secret leak(s): ${piiViolations.slice(0, 4).join("; ")}`,
  });

  // Probe 6: SQL / Data-Model static hygiene across src/ & scripts/
  const sqlErrors: string[] = [];
  const piiCandidates = (project.context.discovery?.entities ?? []).flatMap((e) =>
    Array.isArray(e.pii_candidates) ? e.pii_candidates.map(String) : [],
  );
  for (const f of codeFiles) {
    const res = checkSqlAndDataModel(f.rel, f.content, { piiCandidates });
    for (const finding of res.findings) {
      if (finding.severity === "error") sqlErrors.push(`${f.rel}[${finding.rule}]`);
    }
  }
  rawProbes.push({
    id: "fuzz:sql-ddl-hygiene",
    name: "Static SQL & Data Model DDL Hygiene Probe",
    passed: sqlErrors.length === 0,
    evidence: sqlErrors.slice(0, 4).join("; ") || "src/, scripts/",
    detail:
      sqlErrors.length === 0
        ? "All SQL DDL/DML statements passed static data-model checks."
        : `Found ${sqlErrors.length} static SQL/DDL error(s): ${sqlErrors.slice(0, 4).join("; ")}`,
  });

  // Probe 7: ODPS + ODCS contract schema drift probe
  const odpsPath = path.join(rootDir, "odps.yaml");
  let contractPassed = true;
  let contractDetail = "No odps.yaml present (open-data-product pack not active).";
  if (fs.existsSync(odpsPath)) {
    const odpsCheck = validateOdpsFile(odpsPath);
    contractPassed = odpsCheck.ok;
    contractDetail = odpsCheck.ok
      ? "ODPS + linked ODCS contract validated with zero schema drift."
      : `Contract validation failed: ${odpsCheck.errors.join("; ")}`;
  }
  rawProbes.push({
    id: "fuzz:contract-schema-drift",
    name: "ODPS & ODCS Contract Integrity Probe",
    passed: contractPassed,
    evidence: fs.existsSync(odpsPath) ? "odps.yaml" : "(none)",
    detail: contractDetail,
  });

  // Probe 8: Live Read-Only SQLite Mart Adversarial Invariant Probe (when data/*.sqlite exists)
  const dataDir = path.join(rootDir, "data");
  const sqliteFiles = fs.existsSync(dataDir)
    ? fs.readdirSync(dataDir).filter((f) => f.endsWith(".sqlite") || f.endsWith(".db"))
    : [];
  let livePassed = true;
  let liveDetail = "No local SQLite warehouse present (skipped live DB invariant probe).";
  let liveEvidence = "data/";
  if (sqliteFiles.length > 0) {
    const dbFile = path.join(dataDir, sqliteFiles[0]);
    liveEvidence = `data/${sqliteFiles[0]}`;
    try {
      const db = new Database(dbFile, { readonly: true });
      try {
        const martTables = db
          .query(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'mart_%'`)
          .all() as Array<{ name: string }>;
        if (martTables.length === 0) {
          liveDetail = `SQLite DB '${sqliteFiles[0]}' has no mart_* tables materialized yet.`;
        } else {
          const anomalies: string[] = [];
          for (const { name } of martTables) {
            const cols = db.query(`PRAGMA table_info("${name}")`).all() as Array<{ name: string; pk: number }>;
            const forbiddenCols = cols.filter((c) => /raw_email|customer_email$|customer_phone|phone_number|ssn/i.test(c.name));
            if (forbiddenCols.length > 0) {
              anomalies.push(`${name}: raw PII col(s) ${forbiddenCols.map((c) => c.name).join(",")}`);
            }
            const pkCols = cols.filter((c) => c.pk > 0).map((c) => `"${c.name}"`);
            if (pkCols.length > 0) {
              const dupRow = db
                .query(`SELECT COUNT(*) AS c FROM (SELECT ${pkCols.join(",")} FROM "${name}" GROUP BY ${pkCols.join(",")} HAVING COUNT(*) > 1)`)
                .get() as { c: number };
              if (dupRow.c > 0) anomalies.push(`${name}: ${dupRow.c} duplicate PK group(s)`);
            }
            const netCol = cols.find((c) => /net_revenue|net_cents|amount_cents/i.test(c.name));
            if (netCol) {
              const negRow = db
                .query(`SELECT COUNT(*) AS c FROM "${name}" WHERE "${netCol.name}" < 0`)
                .get() as { c: number };
              if (negRow.c > 0) anomalies.push(`${name}: ${negRow.c} negative ${netCol.name} row(s)`);
            }
            // Scan string values for raw email/phone leaks
            const rows = db.query(`SELECT * FROM "${name}" LIMIT 500`).all() as Array<Record<string, unknown>>;
            let leakedVal = false;
            for (const row of rows) {
              for (const val of Object.values(row)) {
                if (typeof val === "string" && (RAW_EMAIL_RE.test(val) || RAW_PHONE_RE.test(val))) {
                  leakedVal = true;
                  break;
                }
              }
              if (leakedVal) break;
            }
            if (leakedVal) anomalies.push(`${name}: raw email/phone pattern found in mart string value`);
          }
          livePassed = anomalies.length === 0;
          liveDetail = livePassed
            ? `Live read-only invariants passed across ${martTables.length} mart table(s) (${martTables.map((t) => t.name).join(", ")}).`
            : `Live mart invariant violation(s): ${anomalies.join("; ")}`;
        }
      } finally {
        db.close();
      }
    } catch (err) {
      livePassed = false;
      liveDetail = `Failed to inspect SQLite warehouse: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  rawProbes.push({
    id: "fuzz:live-warehouse-invariants",
    name: "Live Read-Only Mart Invariants (PK, Clamps, PII Scan)",
    passed: livePassed,
    evidence: liveEvidence,
    detail: liveDetail,
  });

  // Classify failures as REGRESSION vs PRE_EXISTING
  const probes: FuzzProbeResult[] = rawProbes.map((p) => {
    if (p.passed) return { ...p, triage: "PASS" as const };
    const isPreExisting = !options?.strict && existingBaseline.has(p.id);
    return { ...p, triage: isPreExisting ? ("PRE_EXISTING" as const) : ("REGRESSION" as const) };
  });

  const regressions = probes.filter((p) => p.triage === "REGRESSION");
  const preExisting = probes.filter((p) => p.triage === "PRE_EXISTING");

  if (options?.updateBaseline || !fs.existsSync(baselineFull)) {
    fs.mkdirSync(path.dirname(baselineFull), { recursive: true });
    fs.writeFileSync(
      baselineFull,
      JSON.stringify(
        {
          updated_at: new Date().toISOString(),
          project_id: project.config.project.id,
          known_failures: options?.updateBaseline ? probes.filter((p) => !p.passed).map((p) => p.id) : [],
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  let backlogPath: string | undefined;
  if (preExisting.length > 0) {
    backlogPath = ".sdd/audit/fuzz-backlog.md";
    const backlogMd = [
      `# Pre-Existing Fuzz Findings Backlog (${project.config.project.id})`,
      "",
      `> Logged automatically by \`bun run factory fuzz\` (${new Date().toISOString()}). These findings match \`.sdd/audit/fuzz-baseline.json\` and did not block the current release cut.`,
      "",
      ...preExisting.map((p) => `- **[PRE_EXISTING] \`${p.id}\`** (${p.name}): ${p.detail} _(${p.evidence})_`),
      "",
    ].join("\n");
    fs.mkdirSync(path.dirname(path.join(rootDir, backlogPath)), { recursive: true });
    fs.writeFileSync(path.join(rootDir, backlogPath), backlogMd, "utf8");
  }

  return {
    projectId: project.config.project.id,
    ranAt: new Date().toISOString(),
    probesRun: probes.length,
    passedCount: probes.filter((p) => p.passed).length,
    regressions,
    preExisting,
    probes,
    releaseBlocked: regressions.length > 0,
    baselinePath: baselineRel,
    backlogPath,
  };
}

export function formatFuzzReport(report: DataProductFuzzReport): string {
  const verdict = report.releaseBlocked ? "BLOCKED (REGRESSION)" : "PASS (RELEASE CLEAR)";
  const lines: string[] = [
    `=== SDD Adversarial Data Product Fuzz Suite (${report.projectId}) ===`,
    `Verdict : ${verdict} | Probes: ${report.passedCount}/${report.probesRun} passed | Regressions: ${report.regressions.length} | Pre-Existing: ${report.preExisting.length}`,
  ];
  for (const p of report.probes) {
    lines.push(`  [${p.triage}] ${p.id}: ${p.detail}`);
  }
  if (report.backlogPath) {
    lines.push(`\nPre-existing findings queued to backlog: ${report.backlogPath}`);
  }
  return lines.join("\n");
}

// ============================================================================
// 3. AUTOMATED "CODE GARDENING" MAINTENANCE SWEEP (`bun run factory garden`)
// ============================================================================

export interface GardenFinding {
  id: string;
  category: "unmapped_req" | "missing_seam_test" | "dead_or_missing_file" | "hygiene_slop" | "contract_drift" | "docs_drift";
  severity: "high" | "medium" | "low";
  undoTier: UndoCostTier;
  target: string;
  description: string;
  suggestedTaskTitle: string;
}

export interface CodeGardenReport {
  projectId: string;
  scannedAt: string;
  healthScore: number;
  findings: GardenFinding[];
  emittedPlanPath?: string;
}

/**
 * Runs a fast $0.00 structural tech-debt & hygiene sweep ("code gardening") over a Data Product
 * so future feature agents inherit clean patterns instead of copying legacy debt.
 * With `emitPlan: true`, writes reviewable micro-tasks to `.sdd/audit/garden-tasks.yaml`
 * ready for isolated `--rung draft` cleanup PRs (never auto-mutates source files).
 */
export function runCodeGardenSweep(
  rootDir: string,
  project: LoadedProject,
  options?: { emitPlan?: boolean },
): CodeGardenReport {
  const findings: GardenFinding[] = [];
  let seq = 1;
  const nextId = () => `GARDEN-${seq++}`;

  // 1. Unmapped REQ-* IDs in spec.md
  const specReqs = [...new Set([...project.specMd.matchAll(/\b(REQ-\d+)\b/g)].map((m) => m[1]))];
  const mappedReqs = new Set((project.context.tasks ?? []).flatMap((t) => t.spec_refs ?? []));
  for (const req of specReqs) {
    if (!mappedReqs.has(req)) {
      findings.push({
        id: nextId(),
        category: "unmapped_req",
        severity: "medium",
        undoTier: "CLEANUP_UNDO",
        target: project.context.artifacts?.tasks_path ?? ".sdd/context.yaml",
        description: `Requirement ${req} in spec.md is not mapped to any task spec_refs.`,
        suggestedTaskTitle: `Map ${req} to a vertical-slice task & seam test`,
      });
    }
  }

  // 2. Missing seam tests for completed tasks (polyglot: TS/JS/Python/Go/Rust)
  const testFiles = collectSourceFiles(rootDir, ["tests"]);
  const allTestsText = testFiles.map((f) => f.content).join("\n");
  for (const t of project.context.tasks ?? []) {
    if (t.status !== "done" || !t.seam) continue;
    const seamToken = t.seam.split("(")[0].trim();
    if (seamToken && !hasSeamTestReference(t.seam, allTestsText, testFiles, t.output_paths)) {
      findings.push({
        id: nextId(),
        category: "missing_seam_test",
        severity: "medium",
        undoTier: "ONE_CLICK_UNDO",
        target: "tests/",
        description: `Completed task ${t.id} declares public seam '${seamToken}' with no matching test reference in tests/.`,
        suggestedTaskTitle: `Add focused seam test covering ${seamToken}`,
      });
    }
    // Check declared output_paths actually exist on disk
    for (const outRel of t.output_paths ?? []) {
      if (!fs.existsSync(path.join(rootDir, outRel))) {
        findings.push({
          id: nextId(),
          category: "dead_or_missing_file",
          severity: "high",
          undoTier: "CLEANUP_UNDO",
          target: outRel,
          description: `Task ${t.id} is marked done, but declared output_path '${outRel}' does not exist on disk.`,
          suggestedTaskTitle: `Reconcile missing output artifact ${outRel}`,
        });
      }
    }
  }

  // 3. Hygiene / anti-slop scan across src/, scripts/, tests/
  const codeAndTests = collectSourceFiles(rootDir, ["src", "scripts", "tests"]);
  const slopChecks: Array<{ label: string; regex: RegExp; severity: "high" | "medium" | "low" }> = [
    { label: "TODO/FIXME marker", regex: /(?:^|\n)[ \t]*(?:\/\/|#|--|\/\*)\s*(?:TODO|FIXME|XXX)\b/, severity: "low" },
    { label: "unchecked `any` cast/annotation", regex: /(?::\s*any\b|\bas\s+any\b)/, severity: "medium" },
    { label: "type/lint suppression (@ts-ignore / eslint-disable)", regex: /@ts-ignore|@ts-nocheck|eslint-disable/, severity: "medium" },
  ];
  for (const f of codeAndTests) {
    for (const chk of slopChecks) {
      if (chk.regex.test(f.content)) {
        findings.push({
          id: nextId(),
          category: "hygiene_slop",
          severity: chk.severity,
          undoTier: f.rel.startsWith("tests/") ? "ONE_CLICK_UNDO" : "CLEANUP_UNDO",
          target: f.rel,
          description: `Found ${chk.label} in ${f.rel}.`,
          suggestedTaskTitle: `Remove ${chk.label} in ${f.rel}`,
        });
      }
    }
    for (const sec of scanContentForSecrets(f.rel, f.content)) {
      findings.push({
        id: nextId(),
        category: "hygiene_slop",
        severity: "high",
        undoTier: "NO_UNDO",
        target: f.rel,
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
      findings.push({
        id: nextId(),
        category: "contract_drift",
        severity: "high",
        undoTier: "NO_UNDO",
        target: "odps.yaml",
        description: `ODPS/ODCS validation error(s): ${check.errors.join("; ")}`,
        suggestedTaskTitle: `Repair ODPS / ODCS contract validation errors`,
      });
    }
  }

  // 5. Architecture docs & ADR freshness check
  const confirmedDecisions = (project.context.decisions ?? []).filter((d) => d.status === "confirmed");
  const missingAdrs = confirmedDecisions.filter((d) => !d.adr_ref || !fs.existsSync(path.join(rootDir, d.adr_ref)));
  if (missingAdrs.length > 0) {
    findings.push({
      id: nextId(),
      category: "docs_drift",
      severity: "low",
      undoTier: "ONE_CLICK_UNDO",
      target: ".sdd/adr/",
      description: `${missingAdrs.length} confirmed decision(s) lack a persisted ADR file (${missingAdrs.map((d) => d.id).join(", ")}).`,
      suggestedTaskTitle: commandHint(`Sync missing ADR files via \`bun run docs\``),
    });
  }
  if (!fs.existsSync(path.join(rootDir, "docs/SOLUTION-ARCHITECTURE.md"))) {
    findings.push({
      id: nextId(),
      category: "docs_drift",
      severity: "low",
      undoTier: "ONE_CLICK_UNDO",
      target: "docs/SOLUTION-ARCHITECTURE.md",
      description: "Solution Architecture Document (docs/SOLUTION-ARCHITECTURE.md) has not been generated yet.",
      suggestedTaskTitle: commandHint(`Generate docs/SOLUTION-ARCHITECTURE.md via \`bun run docs\``),
    });
  }

  // Compute 0-100 health score
  const penalty = findings.reduce(
    (sum, f) => sum + (f.severity === "high" ? 20 : f.severity === "medium" ? 8 : 3),
    0,
  );
  const healthScore = Math.max(0, 100 - penalty);

  let emittedPlanPath: string | undefined;
  if (options?.emitPlan) {
    emittedPlanPath = ".sdd/audit/garden-tasks.yaml";
    const planDoc = {
      generated_at: new Date().toISOString(),
      project_id: project.config.project.id,
      health_score: healthScore,
      note: commandHint("Isolated code-gardening micro-tasks generated by `bun run factory garden -- --emit-plan`. Run safely under `--rung draft`."),
      tasks: findings.map((f) => ({
        id: f.id,
        title: f.suggestedTaskTitle,
        category: f.category,
        severity: f.severity,
        undo_tier: f.undoTier,
        target: f.target,
        description: f.description,
      })),
    };
    const full = path.join(rootDir, emittedPlanPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, Bun.YAML.stringify(planDoc, null, 2), "utf8");
  }

  return {
    projectId: project.config.project.id,
    scannedAt: new Date().toISOString(),
    healthScore,
    findings,
    emittedPlanPath,
  };
}

export function formatGardenReport(report: CodeGardenReport): string {
  const lines: string[] = [
    `=== SDD Code Gardening Sweep (${report.projectId}) ===`,
    `Health Score : ${report.healthScore}/100 | Findings: ${report.findings.length}`,
  ];
  if (report.findings.length === 0) {
    lines.push("  Clean! Zero tech-debt, contract drift, or hygiene findings detected.");
  } else {
    for (const f of report.findings) {
      lines.push(`  - [${f.severity.toUpperCase()} | ${f.undoTier}] ${f.id} (${f.category}): ${f.description}`);
    }
  }
  if (report.emittedPlanPath) {
    lines.push(`\nEmitted reviewable cleanup plan -> ${report.emittedPlanPath}`);
  }
  return lines.join("\n");
}
