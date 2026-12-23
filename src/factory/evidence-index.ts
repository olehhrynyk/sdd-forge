import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { discoverProjects } from "../loader.ts";
import {
  readSanitizedQaFindingsReport,
  redactQaText,
  resolveConfinedRepoPath,
  type QaEvidenceArtifactKind,
  type QaFindingsReport,
} from "../qa-findings.ts";

export interface UiEvidenceArtifactEntry {
  id: string;
  projectId: string;
  projectRelPath: string;
  source: "qa" | "factory";
  runTag: string;
  findingId?: string;
  kind: QaEvidenceArtifactKind;
  label: string;
  relPath: string;
  bytes: number;
  sha256: string;
  redaction: "text-redacted" | "unredactable-pixels";
  /** Copy-able CLI hint (e.g. `npx playwright show-trace <path>`) for download/offline-only artifacts. */
  cliHint?: string;
}

export interface UiQaReportSummary {
  projectId: string;
  projectRelPath: string;
  generatedAt: string;
  environment: string;
  verifiedCount: number;
  blockingCount: number;
  flakyCount: number;
  disclaimer?: string;
  findings: Array<{
    id: string;
    status: string;
    severity: string;
    surface: string;
    adapter: string;
    title: string;
    target: string;
    expected: string;
    actual: string;
    reproSummary: string;
    evidence: string[];
    artifactIds: string[];
  }>;
}

export interface ResolvedEvidencePayload {
  entry: UiEvidenceArtifactEntry;
  absPath: string;
  contentType: string;
  /** For `.cast` files: parsed, redacted asciicast v2 events so the UI renders via `textContent` with zero HTML execution. */
  castEvents?: Array<{ tSec: number; text: string }>;
  castHeader?: { version: number; title?: string; width?: number; height?: number };
}

const MAX_CAST_BYTES = 2 * 1024 * 1024;
const MAX_WEBM_BYTES = 50 * 1024 * 1024;

function makeOpaqueEvidenceId(projectId: string, relPath: string): string {
  return crypto
    .createHash("sha256")
    .update(`${projectId}\0${relPath.replaceAll("\\", "/")}`, "utf8")
    .digest("hex")
    .slice(0, 20);
}

function safeFileStat(absPath: string): { size: number; isFile: boolean } | null {
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return { size: st.size, isFile: true };
  } catch {
    return null;
  }
}

function sha256File(absPath: string, maxBytes: number): string {
  const st = safeFileStat(absPath);
  if (!st || st.size > maxBytes) return "";
  return crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
}

function scanProjectEvidence(
  projectId: string,
  projectRelPath: string,
  projectRootAbs: string,
): { qaReports: UiQaReportSummary[]; artifacts: Array<{ entry: UiEvidenceArtifactEntry; absPath: string }> } {
  const qaReports: UiQaReportSummary[] = [];
  const artifacts: Array<{ entry: UiEvidenceArtifactEntry; absPath: string }> = [];
  const seenIds = new Set<string>();

  // 1. Scan QA findings reports (.sdd/audit/qa/qa-findings.json and .qa-reports/qa-findings.json)
  const reportRoots = [
    path.join(projectRootAbs, ".sdd/audit/qa"),
    path.join(projectRootAbs, ".qa-reports"),
  ];
  for (const reportRoot of reportRoots) {
    const jsonPath = path.join(reportRoot, "qa-findings.json");
    const st = safeFileStat(jsonPath);
    if (!st) continue;
    let parsed: QaFindingsReport;
    try {
      parsed = readSanitizedQaFindingsReport(jsonPath);
    } catch {
      continue;
    }

    const mappedFindings: UiQaReportSummary["findings"] = [];
    for (const f of parsed.findings.slice(0, 50)) {
      const artifactIds: string[] = [];
      for (const art of f.artifacts ?? []) {
        if (!art.path.startsWith("evidence/")) continue;
        // Skip replay.html from inline serving; UI renders redacted `.cast` natively via textContent
        if (art.kind === "html-replay") continue;
        const confined = resolveConfinedRepoPath(reportRoot, art.path, "qa evidence artifact");
        if (!confined.ok) continue;
        const fileStat = safeFileStat(confined.absPath);
        if (!fileStat) continue;

        const relFromProj = path.relative(projectRootAbs, confined.absPath).replaceAll("\\", "/");
        const id = makeOpaqueEvidenceId(projectId, relFromProj);
        if (seenIds.has(id)) {
          artifactIds.push(id);
          continue;
        }
        seenIds.add(id);
        artifactIds.push(id);

        const parts = art.path.split("/");
        const runTag = parts[1] ?? "run";
        const cliHint =
          art.kind === "playwright-trace"
            ? `npx playwright show-trace ${relFromProj}`
            : undefined;
        artifacts.push({
          absPath: confined.absPath,
          entry: {
            id,
            projectId,
            projectRelPath,
            source: "qa",
            runTag,
            findingId: f.id,
            kind: art.kind,
            label: `${f.id} (${art.kind})`,
            relPath: relFromProj,
            bytes: fileStat.size,
            sha256: art.sha256,
            redaction: art.redaction,
            cliHint,
          },
        });
      }

      mappedFindings.push({
        id: f.id,
        status: f.status,
        severity: f.severity,
        surface: f.surface,
        adapter: f.adapter,
        title: f.title,
        target: f.target,
        expected: f.expected,
        actual: f.actual,
        reproSummary: f.repro.summary,
        evidence: f.evidence.slice(0, 6),
        artifactIds,
      });
    }

    qaReports.push({
      projectId,
      projectRelPath,
      generatedAt: parsed.generatedAt,
      environment: parsed.environment,
      verifiedCount: parsed.summary.verified,
      blockingCount: parsed.summary.blockingCount,
      flakyCount: parsed.summary.flaky,
      disclaimer: parsed.evidencePolicy?.disclaimer,
      findings: mappedFindings,
    });
  }

  // 2. Scan Factory failure replays (.sdd/audit/evidence/<runId>/repro.cast)
  const factoryEvidenceRoot = path.join(projectRootAbs, ".sdd/audit/evidence");
  if (fs.existsSync(factoryEvidenceRoot)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(factoryEvidenceRoot, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const dirEntry of entries.slice(0, 20)) {
      if (!dirEntry.isDirectory() || dirEntry.isSymbolicLink() || dirEntry.name.startsWith(".")) continue;
      const castConfined = resolveConfinedRepoPath(
        factoryEvidenceRoot,
        path.join(dirEntry.name, "repro.cast"),
        "factory repro.cast",
      );
      if (!castConfined.ok) continue;
      const st = safeFileStat(castConfined.absPath);
      if (!st || st.size > MAX_CAST_BYTES) continue;
      const relFromProj = path.relative(projectRootAbs, castConfined.absPath).replaceAll("\\", "/");
      const id = makeOpaqueEvidenceId(projectId, relFromProj);
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      artifacts.push({
        absPath: castConfined.absPath,
        entry: {
          id,
          projectId,
          projectRelPath,
          source: "factory",
          runTag: dirEntry.name,
          kind: "cast",
          label: `Factory Failure Replay (${dirEntry.name})`,
          relPath: relFromProj,
          bytes: st.size,
          sha256: sha256File(castConfined.absPath, MAX_CAST_BYTES),
          redaction: "text-redacted",
        },
      });
    }
  }

  return { qaReports, artifacts };
}

/**
 * Collects sanitized QA reports and opaque-ID evidence entries across all discovered workspace projects.
 */
export function collectWorkspaceQaAndEvidence(
  workspaceRoot: string,
  projectFilter?: string,
): { qaReports: UiQaReportSummary[]; evidence: UiEvidenceArtifactEntry[] } {
  const absWorkspace = path.resolve(workspaceRoot);
  const discovered = discoverProjects(absWorkspace).filter((p) => {
    if (!projectFilter) return true;
    return p.id === projectFilter || p.relPath === projectFilter;
  });

  const qaReports: UiQaReportSummary[] = [];
  const evidence: UiEvidenceArtifactEntry[] = [];
  for (const proj of discovered.slice(0, 50)) {
    const projRootAbs = path.resolve(absWorkspace, proj.relPath);
    const res = scanProjectEvidence(proj.id, proj.relPath, projRootAbs);
    qaReports.push(...res.qaReports);
    for (const a of res.artifacts) {
      evidence.push(a.entry);
    }
  }
  return { qaReports, evidence };
}

/**
 * Resolves an opaque evidence artifact ID strictly through allowlisted project evidence roots,
 * refusing symlinks, path traversal, and oversized files.
 */
export function resolveEvidenceArtifactById(
  workspaceRoot: string,
  evidenceId: string,
): ResolvedEvidencePayload | null {
  if (!/^[a-f0-9]{16,32}$/.test(evidenceId)) return null;
  const absWorkspace = path.resolve(workspaceRoot);
  const discovered = discoverProjects(absWorkspace);

  for (const proj of discovered.slice(0, 50)) {
    const projRootAbs = path.resolve(absWorkspace, proj.relPath);
    const res = scanProjectEvidence(proj.id, proj.relPath, projRootAbs);
    const match = res.artifacts.find((a) => a.entry.id === evidenceId);
    if (!match) continue;

    const { entry, absPath } = match;
    if (entry.kind === "cast") {
      if (entry.bytes > MAX_CAST_BYTES) return null;
      const raw = fs.readFileSync(absPath, "utf8");
      const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
      let header: ResolvedEvidencePayload["castHeader"] = { version: 2 };
      const events: Array<{ tSec: number; text: string }> = [];
      for (let i = 0; i < Math.min(lines.length, 400); i++) {
        try {
          const parsed = JSON.parse(lines[i]!);
          if (i === 0 && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            header = {
              version: Number(parsed.version) || 2,
              title: typeof parsed.title === "string" ? redactQaText(parsed.title, 160) : undefined,
              width: Number(parsed.width) || 100,
              height: Number(parsed.height) || 28,
            };
          } else if (Array.isArray(parsed) && parsed.length >= 3) {
            events.push({
              tSec: Number(parsed[0]) || 0,
              text: redactQaText(String(parsed[2] ?? ""), 600),
            });
          }
        } catch {
          // Skip malformed lines safely
        }
      }
      return {
        entry,
        absPath,
        contentType: "application/json; charset=utf-8",
        castHeader: header,
        castEvents: events,
      };
    }

    if (entry.kind === "playwright-video") {
      if (entry.bytes > MAX_WEBM_BYTES) return null;
      return {
        entry,
        absPath,
        contentType: "video/webm",
      };
    }

    if (entry.kind === "playwright-trace") {
      // Never serve raw trace.zip inline; return metadata + copyable CLI command only
      return {
        entry,
        absPath,
        contentType: "application/json; charset=utf-8",
      };
    }
  }

  return null;
}
